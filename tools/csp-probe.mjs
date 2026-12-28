#!/usr/bin/env node
// CSP probe for the served app: loads index.html and anleitung.html in
// headless Chrome with a fresh profile, runs the demo analysis including OCR,
// imports a small HTML and SVG document, hands the diagram over to a local
// stand-in for draw.io and reports every Content-Security-Policy violation
// (page, sandboxed import frame and Tesseract worker) plus app start errors.
// The stand-in lives on another origin, so the probe also covers the
// Cross-Origin-Opener-Policy header the handover depends on.
//
// Usage: node tools/csp-probe.mjs [--base http://localhost:8017]
//                                 [--timeout 120] [--chrome /path/to/chrome]
// Exit code: 0 no violations, 1 violations or failures, 2 no Chrome.

import { createServer } from 'node:http';
import { findChrome, launchChrome, connect, openPage, sleep } from './cdp.mjs';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  args.splice(index, 2);
  return value;
};
const base = option('--base', 'http://localhost:8017').replace(/\/+$/, '');
const timeoutMs = Number(option('--timeout', '120')) * 1000;
const chromePath = findChrome(option('--chrome', process.env.CHROME_PATH || ''));
if (!chromePath) {
  console.error('Chrome not found. Give its path with --chrome or CHROME_PATH.');
  process.exit(2);
}

// Registered before any page script: collects violations of the document.
const VIOLATION_HOOK = `(() => {
  window.__cspViolations = [];
  document.addEventListener('securitypolicyviolation', event => window.__cspViolations.push(
    event.effectiveDirective + ' blocked ' + (event.blockedURI || 'inline') + ' @' + (event.sourceFile || '') + ':' + event.lineNumber));
})();`;

const HTML_SAMPLE = `<!doctype html><html><head><style>
  @font-face { font-family: Probe; src: url(data:font/woff2;base64,d09GMgABAAAAAAAA) format('woff2'); }
  .box { font-family: Probe, sans-serif; border: 2px solid #245846; padding: 12px; width: 160px; }
</style></head><body><div class="box" style="background:#dae8fc">Browser</div>
<div class="box">API Gateway</div><img src="https://example.invalid/tracker.png" alt=""></body></html>`;
const SVG_SAMPLE = `<svg xmlns="http://www.w3.org/2000/svg" width="300" height="120">
  <rect x="10" y="10" width="120" height="60" fill="#dae8fc" stroke="#6c8ebf"/>
  <text x="70" y="45" text-anchor="middle">Browser</text></svg>`;

// Behaves like draw.io in client mode: reports 'ready', takes one message.
const DRAWIO_STUB = `<!doctype html><title>waiting</title><script>
  addEventListener('message', event => { if (event.source === opener) document.title = 'cells:' + (String(event.data).match(/<mxCell/g) || []).length; });
  if (opener) opener.postMessage('ready', '*'); else document.title = 'no opener';
</script>`;

async function startStub() {
  const server = createServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    response.end(DRAWIO_STUB);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => server.close() };
}

async function handover(cdp, page, stubUrl) {
  const result = await page.evaluate(`window.App.flow.openInDrawio({ base: ${JSON.stringify(stubUrl)} })`, { timeoutMs: 60000 })
    .catch(error => error.message);
  await sleep(300);
  const { targetInfos } = await cdp.send('Target.getTargets');
  const received = Number((targetInfos.find(info => info.url.startsWith(stubUrl))?.title || '').match(/^cells:(\d+)$/)?.[1] || 0);
  return { ok: result === 'sent' && received > 2, result, received };
}

async function probe(cdp, url, { demo, app = true, stubUrl = null }) {
  const page = await openPage(cdp, 'about:blank');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: VIOLATION_HOOK }, page.sessionId);
  await cdp.send('Page.navigate', { url }, page.sessionId);
  const result = { url, ok: true, notes: [], violations: [] };
  const fail = note => { result.ok = false; result.notes.push(note); };
  const booted = app
    ? await page.waitFor('!!(window.App && window.__dromedraftDiagnostics)', 30000)
    : await page.waitFor('document.readyState === "complete"', 30000);
  if (!booted) fail(app ? 'app does not start' : 'page does not load');
  const csp = await page.evaluate(`fetch(location.href, { cache: 'no-store' })
    .then(response => response.headers.get('content-security-policy')
      || document.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content || '')`).catch(() => '');
  if (!csp) fail('no Content-Security-Policy, neither as a header nor in the page');
  if (booted && demo) {
    await page.evaluate(`document.querySelector('#btn-demo').click(), true`);
    const review = await page.waitFor(`!!document.querySelector('.modal-review')`, timeoutMs);
    if (!review) fail('check dialog does not appear (demo analysis)');
    else {
      await page.evaluate(`[...document.querySelectorAll('.modal-review button')]
        .find(button => /Geprüfte Objekte übernehmen/.test(button.textContent)).click(), true`);
      const text = await page.waitFor(`(() => {
        const xml = window.App.getXml && window.App.getXml();
        return xml && /vertex="1"/.test(xml) && !document.querySelector('.modal-review') ? xml : null;
      })()`, 30000);
      if (!text) fail('no cells after applying');
      else if (!/Browser/.test(text)) fail('OCR did not read "Browser"');
      else result.notes.push('Demo with OCR: "Browser" recognized');
    }
    const imported = await page.evaluate(`(async () => {
      const before = (window.App.getXml() || '').length;
      await window.App.handleIncomingBlob(new Blob([${JSON.stringify(HTML_SAMPLE)}], { type: 'text/html' }), 'probe.html');
      await window.App.handleIncomingBlob(new Blob([${JSON.stringify(SVG_SAMPLE)}], { type: 'image/svg+xml' }), 'probe.svg');
      await new Promise(resolve => setTimeout(resolve, 1500));
      document.querySelectorAll('.modal-review button, .modal button').forEach(button => {
        if (/übernehmen|Einfügen/i.test(button.textContent)) button.click();
      });
      await new Promise(resolve => setTimeout(resolve, 1500));
      return (window.App.getXml() || '').length - before;
    })()`).catch(error => `error:  ${error.message}`);
    result.notes.push(`HTML/SVG import: ${typeof imported === 'number' ? `+${imported} characters` : imported}`);
    const sent = await handover(cdp, page, stubUrl);
    if (sent.ok) result.notes.push(`handover to the draw.io stand-in: ${sent.received} cells arrived`);
    else fail(`handover to the draw.io stand-in: ${sent.result}, ${sent.received} cells`);
  } else {
    await sleep(1500);
  }
  const diagnostics = await page.evaluate('JSON.stringify(window.__dromedraftDiagnostics?.errors || [])').catch(() => '[]');
  if (diagnostics !== '[]') fail(`app errors: ${diagnostics}`);
  const own = await page.evaluate('window.__cspViolations || []').catch(() => []);
  // violations of workers and frames only reach the log
  const logged = page.log.filter(line => /Content Security Policy/i.test(line));
  result.violations = [...own, ...logged];
  // The HTML sample references a remote image on purpose: blocked by the
  // import sandbox's own policy, not a finding against the app policy.
  result.violations = result.violations.filter(line => !/example\.invalid/.test(line));
  if (result.violations.length) fail(`${result.violations.length} CSP violation(s)`);
  if (page.errors.length) result.notes.push(`console: ${page.errors.map(error => error.split('\n')[0]).join('; ')}`);
  result.csp = csp;
  await page.close();
  return result;
}

async function main() {
  const { endpoint, close } = await launchChrome({
    chromePath, watchdogMs: 3 * timeoutMs + 120000, extraArgs: ['--disable-popup-blocking'],
  });
  const stub = await startStub();
  const cdp = connect(endpoint);
  let ok = true;
  try {
    await cdp.ready;
    const runs = [];
    runs.push([`${base}/index.html`, { demo: true, stubUrl: stub.url }]);
    for (const manual of ['anleitung.html', 'manual.html']) runs.push([`${base}/${manual}`, { demo: false, app: false }]);
    for (const [url, options] of runs) {
      const result = await probe(cdp, url, options);
      ok = ok && result.ok;
      console.log(`${result.ok ? 'PASS' : 'FAIL'}  ${url}`);
      for (const note of result.notes) console.log(`      ${note}`);
      for (const violation of result.violations.slice(0, 20)) {
        console.log(`      CSP: ${violation.replace(/(data:[^,]*,)[A-Za-z0-9+/=.]{40,}/g, '$1…').slice(0, 300)}`);
      }
    }
  } finally {
    cdp.close();
    close();
    stub.close();
  }
  return ok;
}

main().then(ok => process.exit(ok ? 0 : 1)).catch(error => {
  console.error(`FAIL  csp-probe: ${error.message}`);
  process.exit(1);
});

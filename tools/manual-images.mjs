#!/usr/bin/env node
// Pictures of the manual, taken from the running application: numbered
// screenshots of the main window and the review dialog, and the steps of the
// recognition drawn over the built-in example, once per language. The results
// are embedded into anleitung.html and manual.html between
// <!-- picture:NAME --> and <!-- /picture -->.
//
//   python3 serve.py 8018            (another shell)
//   node tools/manual-images.mjs [--base http://localhost:8018]
//
// Needs Node 22+ and Chrome.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { launchChrome, connect, openPage, sleep } from './cdp.mjs';
import { recognitionSteps, STEP_STYLE } from './recognition-steps.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const base = arg('base', 'http://localhost:8018').replace(/\/+$/, '');
const MANUALS = [
  { language: 'de', file: 'anleitung.html', review: 'Der Prüf-Dialog mit nummerierten Bedienelementen', overview: 'Das Hauptfenster mit nummerierten Bereichen' },
  { language: 'en', file: 'manual.html', review: 'The review with numbered controls', overview: 'The main window with numbered parts' },
];
const W = 1360, H = 820;

const { endpoint, close } = await launchChrome({ watchdogMs: 100000 });
const cdp = connect(endpoint); await cdp.ready;

async function app(language) {
  const page = await openPage(cdp, 'about:blank');
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1.5, mobile: false }, page.sessionId);
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] }, page.sessionId);
  await cdp.send('Page.navigate', { url: `${base}/index.html?storage=memory&lang=${language}` }, page.sessionId);
  await until(page, 'window.App?.diagram?.ready');
  return page;
}
async function until(page, condition) {
  for (let i = 0; i < 300; i++) {
    if (await page.evaluate(`(() => { try { return !!(${condition}); } catch { return false; } })()`)) return;
    await sleep(100);
  }
  throw new Error('Timeout: ' + condition);
}

/** Screenshot with a numbered mark at each element. */
async function numbered(page, title, marks) {
  await sleep(300);
  const { data } = await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 80 }, page.sessionId);
  const spots = await page.evaluate(`(${JSON.stringify(marks)}).map(([selector, side]) => {
    const element = document.querySelector(selector);
    if (!element) throw new Error('missing: ' + selector);
    const box = element.getBoundingClientRect();
    const out = side.length === 1 ? 15 : 0; // beside an edge, or on a corner
    return { x: side.includes('l') ? box.left - out : side.includes('r') ? box.right + out : box.left + box.width / 2,
      y: side.includes('t') ? box.top - out : side.includes('b') ? box.bottom + out : box.top + box.height / 2 };
  })`);
  const clamp = (value, max) => Math.round(Math.min(max - 17, Math.max(17, value)));
  // JPEG: Chrome takes it over as it is when printing, WebP is encoded again on every page.
  return `<div class="shot"><img src="data:image/jpeg;base64,${data}" width="${W}" height="${H}" alt="${title}">`
    + `<svg class="ill" viewBox="0 0 ${W} ${H}" aria-hidden="true">`
    + spots.map((spot, index) => `<g class="mk" transform="translate(${clamp(spot.x, W)} ${clamp(spot.y, H)})"><circle r="15"/><text>${index + 1}</text></g>`).join('')
    + '</svg></div>';
}

for (const { language, file, review, overview } of MANUALS) {
  const manual = fileURLToPath(new URL('../app/' + file, import.meta.url));
  let html = readFileSync(manual, 'utf8');
  const place = (name, content) => {
    const pattern = new RegExp(`(<!-- picture:${name} -->)[\\s\\S]*?(<!-- /picture -->)`);
    if (!pattern.test(html)) throw new Error(`${file} has no place for "${name}"`);
    html = html.replace(pattern, (_, start, end) => start + content + end);
  };

  const page = await app(language);
  const steps = await recognitionSteps(page, language);
  place('step-style', `<style>${STEP_STYLE}</style>`);
  steps.forEach((step, index) => place(`step-${index + 1}`, step.svg));

  await page.evaluate(`document.querySelector('#btn-demo').click(), true`);
  await until(page, `document.querySelector('.review-fidelity') && !document.querySelector('.review-fidelity.is-pending')`);
  await page.evaluate(`document.activeElement?.blur(), true`);
  place('review', await numbered(page, review, [
    ['.review-summary', 'r'], ['.review-compare-modes', 'tl'], ['.review-fidelity', 'tr'], ['.review-geometry-toggle', 'l'], ['.review-connect', 'tr'],
    ['.review-legend', 'l'], ['.review-pane-source .review-preview', 'tl'], ['.review-pane-result .review-preview', 'tl'],
    ['.review-list .review-row', 'tl'], ['.review-row[data-role="edge"] .review-edge-repair', 'l'], ['.review-residual-toggle', 'r'],
    ['.modal-review .modal-actions .btn-primary', 'l'],
  ]));
  await page.evaluate(`document.querySelector('.modal-review .btn-primary').click(), true`);
  await until(page, `!document.querySelector('.modal') && document.querySelector('#view-canvas svg') && !document.querySelector('.view-panel.is-empty')`);
  await page.evaluate(`document.activeElement?.blur(), true`);
  await sleep(400);
  place('overview', await numbered(page, overview, [
    ['#btn-open', 'b'], ['#btn-export', 'b'], ['#status', 'bl'], ['#btn-theme', 'b'], ['#btn-capture', 'tr'], ['.card-text', 'tr'], ['.card-info', 'tr'],
    ['.view-zoom', 'l'], ['#view-canvas', 'tl'], ['#btn-drawio', 'l'],
  ]));
  writeFileSync(manual, html);
  console.log(`${file}: ${steps.length} steps, 2 screenshots, ${(html.length / 1024).toFixed(0)} KB`);
}
close(); process.exit(0);

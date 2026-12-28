#!/usr/bin/env node
// Smoke test for the single-file build (dist-html/dromedraft.html).
// Does NOT build: run `python3 tools/build_single.py` first. Opens the file over
// file:// in headless Chrome with a fresh profile (nothing is
// fetched from the network), then
//   1. waits for the app start and checks __dromedraftDiagnostics.errors,
//   2. clicks "Mit Beispielbild ausprobieren" (#btn-demo),
//   3. waits for the review dialog (.modal-review) and accepts it,
//   4. checks that the diagram now has cells and that OCR read "Browser".
//
// Usage: node tools/smoke-single.mjs [file.html] [--timeout 120]
//                                    [--chrome /path/to/chrome]
// Exit code: 0 PASS, 1 FAIL, 2 no Chrome / file missing.

import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findChrome, launchChrome, connect, openPage } from './cdp.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  args.splice(index, 2);
  return value;
};
const flag = name => {
  const index = args.indexOf(name);
  if (index >= 0) args.splice(index, 1);
  return index >= 0;
};
const timeoutMs = Number(option('--timeout', '120')) * 1000;
const chromePath = findChrome(option('--chrome', process.env.CHROME_PATH || ''));
const file = resolve(args[0] || resolve(ROOT, 'dist-html', 'dromedraft.html'));

if (!existsSync(file)) {
  console.error(`File missing: ${file} (run python3 tools/build_single.py first)`);
  process.exit(2);
}
if (!chromePath) {
  console.error('Chrome not found. Give its path with --chrome or CHROME_PATH.');
  process.exit(2);
}

const url = pathToFileURL(file).href;
const steps = [];
let pageErrors = [];
const step = (name, ok, detail = '') => {
  steps.push({ name, ok });
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
  return ok;
};

async function main() {
  const started = Date.now();
  const left = () => Math.max(1000, timeoutMs - (Date.now() - started));
  const { endpoint, close } = await launchChrome({ chromePath, watchdogMs: timeoutMs + 60000 });
  const cdp = connect(endpoint);
  let page = null;
  try {
    await cdp.ready;
    page = await openPage(cdp, url);
    const booted = await page.waitFor(`!!(window.App && window.__dromedraftDiagnostics
      && document.querySelector('#btn-demo'))`, Math.min(left(), 30000));
    if (!step('app starts', !!booted)) return false;
    // give asynchronous start-up work (storage, preview) a moment
    await page.waitFor('document.readyState === "complete"', 5000);
    const startErrors = await page.evaluate('JSON.stringify(window.__dromedraftDiagnostics.errors)');
    if (!step('no start errors', startErrors === '[]', startErrors === '[]' ? '' : startErrors)) return false;
    step('OCR engine embedded', await page.evaluate('!!(window.Tesseract && window.__TESS_INLINE)'));

    await page.evaluate(`document.querySelector('#btn-demo').click(), true`);
    const review = await page.waitFor(`!!document.querySelector('.modal-review')`, left());
    if (!step('check dialog appears', !!review)) return false;

    const accepted = await page.evaluate(`(() => {
      const button = [...document.querySelectorAll('.modal-review button')]
        .find(element => /Geprüfte Objekte übernehmen/.test(element.textContent));
      if (!button) return false;
      button.click();
      return true;
    })()`);
    if (!step('apply clicked', accepted)) return false;

    const cells = await page.waitFor(`(() => {
      if (document.querySelector('.modal-review')) return null;
      const xml = window.App.getXml && window.App.getXml();
      if (!xml) return null;
      const doc = new DOMParser().parseFromString(xml, 'text/xml');
      const vertices = [...doc.querySelectorAll('mxCell[vertex="1"]')];
      const edges = doc.querySelectorAll('mxCell[edge="1"]').length;
      if (!vertices.length) return null;
      return { vertices: vertices.length, edges, text: vertices.map(cell => cell.getAttribute('value') || '').join(' | ') };
    })()`, Math.min(left(), 30000));
    if (!step('cells in the diagram', !!cells, cells ? `${cells.vertices} shapes, ${cells.edges} edges` : '')) return false;
    step('OCR read "Browser"', /Browser/.test(cells.text), cells.text.replace(/<[^>]+>/g, ' ').slice(0, 120));

    // Per-shape OCR switches the page segmentation mode per call on the one
    // (blob) worker; concurrent calls must stay serialized and restore it.
    const modes = await page.evaluate(`(async () => {
      const word = text => {
        const c = document.createElement('canvas'); c.width = 360; c.height = 90;
        const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 360, 90);
        g.fillStyle = '#111'; g.font = '36px Arial'; g.textBaseline = 'middle'; g.fillText(text, 20, 45);
        return c;
      };
      const read = r => r.lines.map(line => line.text).join(' ');
      const [a, b, c] = await Promise.all([
        window.App.recognize(word('Rechnung'), { pageSegMode: '7' }),
        window.App.recognize(word('Lieferung'), { sparse: true }),
        window.App.recognize(word('Zahlung'), { pageSegMode: '6' }),
      ]);
      return [read(a), read(b), read(c)].join(' | ');
    })()`);
    step('OCR mode change in the blob worker (PSM 7/11/6)', /Rechnung.*Lieferung.*Zahlung/.test(modes || ''), modes || '');

    const endErrors = await page.evaluate('JSON.stringify(window.__dromedraftDiagnostics.errors)');
    step('no runtime errors', endErrors === '[]' && !page.errors.length,
      endErrors === '[]' ? page.errors.map(error => error.split('\n')[0]).join('; ') : endErrors);
    return steps.every(item => item.ok);
  } finally {
    if (page) {
      pageErrors = [...page.errors, ...page.log.filter(line => /^error\//.test(line))];
      await page.close();
    }
    cdp.close();
    close();
  }
}

main().then(ok => {
  if (!ok) for (const error of pageErrors.slice(0, 8)) console.log(`      JS: ${error.split('\n')[0]}`);
  console.log(`${ok ? 'PASS' : 'FAIL'}  smoke-single  ${file}`);
  process.exit(ok ? 0 : 1);
}).catch(error => {
  console.error(`FAIL  smoke-single: ${error.message}`);
  process.exit(1);
});

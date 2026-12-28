#!/usr/bin/env node
// Animations for the README and the first steps guide: a drawn mouse pointer
// uses the running application, every movement is a frame. Waiting times are
// set here and do not depend on the computer.
//
//   python3 serve.py 8018            (another shell)
//   node tools/readme-animations.mjs [--base http://localhost:8018] [--only tour,correct,text]
//
// Writes docs/images/*.gif and the still pictures of the guide. Needs Node 22+,
// Chrome and Python 3 with Pillow (python3 -m pip install pillow).
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome, connect, openPage, sleep } from './cdp.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const base = arg('base', 'http://localhost:8018').replace(/\/+$/, '');
const only = arg('only', 'tour,correct,text').split(',');
const root = fileURLToPath(new URL('..', import.meta.url)), images = join(root, 'docs/images');
const work = mkdtempSync(join(tmpdir(), 'dromedraft-animation-'));
const W = 1200, H = 750;

const run = (command, args) => { const r = spawnSync(command, args, { encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr || String(r.error)); };
const SCENE = 'drawio-claim';
for (const set of ['a', 'b']) run(process.execPath, [join(root, 'tools/scenes.mjs'), '--out', work, '--set', set, '--only', SCENE]);
const picture = 'data:image/png;base64,' + readFileSync(join(work, SCENE + '.png')).toString('base64');

// Instead of the system's picker the example picture is shared.
const SHARE = `navigator.mediaDevices.getDisplayMedia = async () => {
  const image = new Image(); image.src = ${JSON.stringify(picture)}; await image.decode();
  const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
  const paint = () => canvas.getContext('2d').drawImage(image, 0, 0); paint(); const timer = setInterval(paint, 100);
  const stream = canvas.captureStream(10); stream.getVideoTracks()[0].addEventListener('ended', () => clearInterval(timer)); return stream; };`;
const POINTER = `(() => { if (document.querySelector('#pointer')) return true;
  document.body.insertAdjacentHTML('beforeend', '<svg id="pointer" width="26" height="30" viewBox="0 0 26 30" style="position:fixed;left:0;top:0;z-index:9999;pointer-events:none"><circle r="0" cx="4" cy="4" fill="#3f9470" opacity=".45"/><path d="M4 3v20l5-4.6 3.4 7.6 3.8-1.7-3.4-7.4 6.8-.6z" fill="#11110f" stroke="#fff" stroke-width="1.8" stroke-linejoin="round"/></svg>');
  document.querySelector('#pointer').style.overflow = 'visible'; return true; })()`;

const { endpoint, close } = await launchChrome({ watchdogMs: 170000 });
const cdp = connect(endpoint); await cdp.ready;

/** The application with a pointer that is seen, and a recorder. */
async function stage(name) {
  const page = await openPage(cdp, 'about:blank', { followWorkers: false });
  const send = (method, params) => cdp.send(method, params, page.sessionId);
  await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false });
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: SHARE });
  await send('Page.navigate', { url: `${base}/index.html?storage=memory&lang=en` });
  const until = async (expression, ms = 60000) => { if (!await page.waitFor(`!!(${expression})`, ms, 80)) throw new Error('not seen: ' + expression); };
  await until('window.App?.diagram?.ready && !document.querySelector(".is-loading")'); await sleep(300);
  await page.evaluate(POINTER);

  const frames = []; let x = W * 0.62, y = H * 0.7;
  const place = () => page.evaluate(`document.querySelector('#pointer').style.transform = 'translate(${Math.round(x) - 4}px, ${Math.round(y) - 3}px)', true`);
  const frame = async ms => {
    const data = Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64');
    const file = join(work, `${name}-${String(frames.length).padStart(3, '0')}.png`); writeFileSync(file, data); frames.push([file, ms]);
  };
  const still = async file => { // without the pointer
    await page.evaluate(`document.querySelector('#pointer').style.display = 'none', true`);
    writeFileSync(join(images, file), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); console.log('docs/images/' + file);
    await page.evaluate(`document.querySelector('#pointer').style.display = '', true`);
  };
  const mouse = (type, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, ...extra });
  const glide = async (toX, toY, { steps = 6, held = false } = {}) => {
    const fromX = x, fromY = y;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps, ease = t * t * (3 - 2 * t); x = fromX + (toX - fromX) * ease; y = fromY + (toY - fromY) * ease;
      await mouse('mouseMoved', held ? { button: 'left', buttons: 1 } : {}); await place(); await frame(60);
    }
  };
  const spot = async (selector, text = null, at = [0.5, 0.5]) => {
    const find = `(() => { const top = [...document.querySelectorAll('.crop-overlay, .modal')].at(-1) || document;
      const e = [...top.querySelectorAll(${JSON.stringify(selector)})].find(e => e.getClientRects().length && (${JSON.stringify(text)} === null || e.textContent.includes(${JSON.stringify(text)})));
      if (!e) return null; e.scrollIntoView({ block: 'nearest', behavior: 'instant' }); const b = e.getBoundingClientRect(); return [b.x + b.width * ${at[0]}, b.y + b.height * ${at[1]}]; })()`;
    const found = await page.waitFor(find, 10000, 80); if (!found) throw new Error(`missing: ${selector} ${text ?? ''}`); return found;
  };
  await place();
  const ring = r => page.evaluate(`document.querySelector('#pointer circle').setAttribute('r', ${r}), true`);
  const press = async () => {
    await ring(13); await frame(120);
    await mouse('mousePressed', { button: 'left', buttons: 1, clickCount: 1 }); await mouse('mouseReleased', { button: 'left', clickCount: 1 }); await ring(0);
  };
  const click = async (selector, text, at) => { await sleep(250); await glide(...await spot(selector, text, at)); await press(); await sleep(150); };
  const type = async (text, size = 3) => { for (let i = 0; i < text.length; i += size) { await send('Input.insertText', { text: text.slice(i, i + size) }); await sleep(20); await frame(70); } };
  const selectAll = () => page.evaluate(`document.activeElement.select(), true`);
  const save = async () => {
    const list = join(work, name + '.json'), out = join(images, name + '.gif'); writeFileSync(list, JSON.stringify(frames));
    run('python3', [join(root, 'tools/frames-to-gif.py'), list, out]);
    console.log(`docs/images/${name}.gif ${frames.length} frames, ${(frames.reduce((sum, [, ms]) => sum + ms, 0) / 1000).toFixed(1)} s, ${(statSync(out).size / 1e6).toFixed(2)} MB`);
    await page.close();
  };
  const restart = () => { frames.length = 0; };
  return { page, until, restart, frame, still, glide, click, press, spot, type, selectAll, mouse, place, save };
}
const REVIEW = `document.querySelector('.review-fidelity') && !document.querySelector('.review-fidelity.is-pending')`;

/** Shares the picture, crops it and opens the review. */
async function capture(s, recorded) {
  await s.click('#btn-capture'); await s.until(`document.querySelector('.crop-stage canvas')`); await sleep(400);
  const [x, y, w, h] = await s.page.evaluate(`(() => { const b = document.querySelector('.crop-stage canvas').getBoundingClientRect(); return [b.x, b.y, b.width, b.height]; })()`);
  if (recorded) await s.frame(900);
  await s.glide(x + w * 0.02, y + h * 0.03); await s.mouse('mousePressed', { button: 'left', buttons: 1, clickCount: 1 });
  await s.glide(x + w * 0.98, y + h * 0.97, { steps: 12, held: true }); await s.mouse('mouseReleased', { button: 'left', clickCount: 1 }); await sleep(200);
  if (recorded) { await s.frame(700); await s.still('guide-crop.png'); }
  await s.click('button', 'Use selection'); await s.until(`document.querySelector('.modal-takeover')`); await sleep(400);
  if (recorded) { await s.frame(900); await s.still('guide-convert.png'); }
  await s.click('button', 'Convert to shapes'); await sleep(500);
  if (recorded) await s.frame(900);
  await s.until(REVIEW); await sleep(500);
}

if (only.includes('tour')) {
  const s = await stage('tour'); await s.frame(1000);
  await capture(s, true); await s.frame(2600);
  await s.click('button', 'Insert reviewed objects'); await s.until(`!document.querySelector('.modal') && /vertex="1"/.test(App.getXml())`);
  await sleep(9500); // the status message disappears
  await s.frame(2000); await s.glide(...await s.spot('button, a', 'Open in draw.io')); await s.frame(2800);
  await s.save();
}

if (only.includes('correct')) {
  const s = await stage('correct'); await capture(s, false);
  await s.glide(W * 0.4, H * 0.5, { steps: 1 }); s.restart(); // the recording begins in the review
  const row = async label => s.page.evaluate(`[...document.querySelectorAll('.review-row')].find(r => r.querySelector('input[type=text]')?.value === ${JSON.stringify(label)})?.dataset.objectId`);
  const id = await row('Payout SEPA'); if (!id) throw new Error('Payout SEPA was not read');
  await s.frame(1300);
  await s.click(`.review-row[data-object-id="${id}"] input[type=text]`); await s.selectAll(); await s.frame(400); await s.type('Bank transfer', 2); await sleep(400); await s.frame(1300);
  const edge = await s.page.evaluate(`[...document.querySelectorAll('.review-row[data-role=edge]')].find(r => r.querySelector('.review-reverse-edge'))?.dataset.objectId`);
  await s.click(`.review-row[data-object-id="${edge}"] .review-reverse-edge`); await sleep(400); await s.frame(1500);
  await s.click(`.review-row[data-object-id="${edge}"] .review-reverse-edge`); await sleep(400); await s.frame(900);
  await s.click('.review-compare-mode', 'Overlay'); await sleep(500); await s.frame(1800);
  await s.click('.review-compare-mode', 'Compare'); await sleep(400); await s.frame(1200);
  await s.save();
}

if (only.includes('text')) {
  const s = await stage('text'); await s.frame(700);
  await s.click('#text-input'); await s.type('Browser -> API Gateway: HTTPS\nAPI Gateway -> Order Service: REST\nAPI Gateway -> Catalog\nOrder Service -> Order DB: writes\nOrder Service -> Payment: charge', 5);
  await sleep(500); await s.frame(900); await s.click('#btn-text'); await s.until(`App.getXml().includes('Payment')`);
  await sleep(9500); await s.frame(3000); await s.still('guide-text.png'); await s.save();
}
rmSync(work, { recursive: true, force: true });
close(); process.exit(0);

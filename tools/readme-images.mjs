#!/usr/bin/env node
// Pictures for the README and the GitHub page, all made from own material:
// the scenes come from tools/scenes.mjs, the results are what the
// recognition returns for them, uncorrected.
//
//   python3 serve.py 8018            (another shell)
//   node tools/readme-images.mjs [--base http://localhost:8018] [--only app,steps,gallery,brand]
//
// Writes docs/images/*.png (README) and docs/brand/*.png (social
// preview, avatar). Needs Node 22+ and Chrome.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchChrome, connect, openPage, sleep } from './cdp.mjs';
import { recognitionSteps, STEP_STYLE } from './recognition-steps.mjs';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const base = arg('base', 'http://localhost:8018').replace(/\/+$/, '');
const only = arg('only', 'app,steps,gallery,brand').split(',');
const root = fileURLToPath(new URL('..', import.meta.url));
const images = join(root, 'docs/images'), brand = join(root, 'docs/brand');
mkdirSync(images, { recursive: true }); mkdirSync(brand, { recursive: true });

const GALLERY = [
  ['c4-model', 'c4-data'], ['cloud-architecture', 'aws-iot'], ['whiteboard', 'sketch-obs'],
  ['flowchart', 'mermaid-claim'], ['dark-theme', 'dark-sso'],
];
const APP_SCENE = 'drawio-claim';
const TEXT = 'Browser -> API Gateway: HTTPS\nAPI Gateway -> Order Service: REST\nAPI Gateway -> Catalog\nOrder Service -> Order DB: writes\nOrder Service -> Payment: charge';

const scenes = mkdtempSync(join(tmpdir(), 'dromedraft-scenes-'));
const wanted = [...GALLERY.map(([, scene]) => scene), APP_SCENE];
for (const set of ['a', 'b']) {
  const run = spawnSync(process.execPath, [join(root, 'tools/scenes.mjs'), '--out', scenes, '--set', set, '--only', wanted.join(',')], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(run.stderr);
}
const uri = file => 'data:image/png;base64,' + readFileSync(file).toString('base64');
const svgUri = file => 'data:image/svg+xml;base64,' + readFileSync(join(root, file)).toString('base64');

const { endpoint, close } = await launchChrome({ watchdogMs: 170000 });
const cdp = connect(endpoint); await cdp.ready;

async function shoot(page, file, width, height, scale = 1) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width, height, scale } }, page.sessionId);
  writeFileSync(file, Buffer.from(shot.data, 'base64'));
  console.log(file.replace(root, ''), `${width * scale} x ${height * scale}`);
}
const size = (page, width, height, deviceScaleFactor = 1) => cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor, mobile: false }, page.sessionId);
async function show(html, width, height, scale) {
  const page = await openPage(cdp, 'about:blank');
  await size(page, width, height, scale);
  await page.evaluate(`document.open(),document.write(${JSON.stringify(html)}),document.close(),Promise.all([...document.images].map(i=>i.decode())).then(()=>true)`);
  await sleep(150);
  return page;
}

// Runs in the app page: picture in, SVG of the recognised diagram out.
const RECOGNISE = `async source => {
  const [{ imageToShapes }, { recognize }, { renderDiagram }, { appendCells, emptyMxFile }] = await Promise.all(
    ['img2shapes', 'ocr', 'diagram-view', 'mxutil'].map(name => import('./js/' + name + '.js')));
  const image = new Image(); image.src = source; await image.decode();
  const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
  canvas.getContext('2d').drawImage(image, 0, 0);
  const result = await imageToShapes(canvas, { ocr: recognize, origin: { x: 0, y: 0 } });
  const fit = Math.min(1, 1600 / Math.max(canvas.width, canvas.height));
  const { svg } = await renderDiagram(await appendCells(emptyMxFile(), result.cells), document.createElement('div'), null,
    { viewBox: { x: 0, y: 0, w: canvas.width * fit, h: canvas.height * fit, pad: 0 } });
  svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg'); svg.setAttribute('width', canvas.width); svg.setAttribute('height', canvas.height);
  return { svg: new XMLSerializer().serializeToString(svg), width: canvas.width, height: canvas.height };
}`;

const FONT = `font-family:'Helvetica Neue',Helvetica,Arial,sans-serif`;
const CORNERS = '<i style="left:-3px;top:-3px;border-width:6px 0 0 6px"></i><i style="right:-3px;top:-3px;border-width:6px 6px 0 0"></i><i style="left:-3px;bottom:-3px;border-width:0 0 6px 6px"></i><i style="right:-3px;bottom:-3px;border-width:0 6px 6px 0"></i>';
const tile = (before, after, bg = '#fff') => `<!doctype html><style>*{box-sizing:border-box}body{margin:0;width:1200px;height:1060px;background:#efeeea;${FONT};color:#56544f;padding:44px}
  .p{position:relative;height:456px;border-radius:14px;background:${bg};display:flex;align-items:center;justify-content:center}.p~.p{margin-top:60px}
  .p img,.p pre{max-width:1064px;max-height:408px}.p i{position:absolute;width:56px;height:56px;border:0 solid #245846}
  svg.arrow{position:absolute;left:576px;top:506px}</style>
  <div class="p">${CORNERS}${before}</div><svg class="arrow" width="48" height="48" viewBox="0 0 48 48" fill="none" stroke="#245846" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"><path d="M24 6v34M10 27l14 14 14-14"/></svg>
  <div class="p">${after}</div>`;

if (only.includes('gallery')) {
  const app = await openPage(cdp, `${base}/accuracy-bench.html?n=0`);
  await app.waitFor('!!(window.__bench && window.__bench.done)', 30000);
  for (const [name, scene] of GALLERY) {
    const source = uri(join(scenes, scene + '.png'));
    const { svg } = await app.evaluate(`(${RECOGNISE})(${JSON.stringify(source)})`, { timeoutMs: 60000 });
    const after = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    const page = await show(tile(`<img src="${source}">`, `<img src="${after}">`, scene.startsWith('dark') ? '#0D1117' : '#fff'), 1200, 1060);
    await shoot(page, join(images, name + '.png'), 1200, 1060); await page.close();
  }
  const text = await app.evaluate(`(async () => {
    const [{ textToCells }, { renderDiagram }, { appendCells, emptyMxFile }] = await Promise.all(['text2diagram', 'diagram-view', 'mxutil'].map(name => import('./js/' + name + '.js')));
    const { cells } = textToCells(${JSON.stringify('flowchart LR\n' + TEXT.replace(/^(.+?) -> (.+?)(?:: (.+))?$/gm, (_, a, b, l) => `${a.replace(/ /g, '')}[${a}] -->${l ? `|${l}|` : ''} ${b.replace(/ /g, '')}[${b}]`))}, { x: 0, y: 0 });
    const { svg, viewBox } = await renderDiagram(await appendCells(emptyMxFile(), cells), document.createElement('div'), null, {});
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg'); svg.setAttribute('width', viewBox.w * 2); svg.setAttribute('height', viewBox.h * 2);
    return new XMLSerializer().serializeToString(svg);
  })()`);
  const mermaid = 'flowchart LR\n  Browser -->|HTTPS| Gateway[API Gateway]\n  Gateway -->|REST| Orders[Order Service]\n  Gateway --> Catalog\n  Orders -->|writes| DB[Order DB]\n  Orders -->|charge| Payment';
  const page = await show(tile(`<pre style="margin:0;font:500 38px/1.5 Menlo,Consolas,monospace;color:#11110f">${mermaid.replace(/</g, '&lt;')}</pre>`, `<img src="data:image/svg+xml;charset=utf-8,${encodeURIComponent(text)}">`), 1200, 1060);
  await shoot(page, join(images, 'plain-text.png'), 1200, 1060); await page.close(); await app.close();
}

if (only.includes('steps')) {
  const app = await openPage(cdp, `${base}/index.html?storage=memory&lang=en`);
  await app.waitFor('!!(window.App && App.diagram && App.diagram.ready)', 20000);
  const [picture, ...steps] = await recognitionSteps(app, 'en');
  const defs = picture.svg.match(/<defs>.*<\/defs>/)[0];
  for (const [index, name] of ['step-text', 'step-shapes', 'step-connections', 'step-result'].entries()) {
    const page = await show(`<!doctype html><style>${STEP_STYLE} body{margin:0;background:#fff} svg{display:block;width:1200px;height:560px}</style>${steps[index].svg.replace(/^[^>]*>/, tag => tag + defs)}`, 1200, 560);
    await shoot(page, join(images, name + '.png'), 1200, 560); await page.close();
  }
  await app.close();
}

if (only.includes('app')) {
  const app = await openPage(cdp, 'about:blank');
  await size(app, 1440, 900, 2);
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] }, app.sessionId);
  await cdp.send('Page.navigate', { url: `${base}/index.html?storage=memory&lang=en` }, app.sessionId);
  await app.waitFor('!!(window.App && App.diagram && App.diagram.ready)', 20000);
  await app.evaluate(`(async () => { const i = new Image(); i.src = ${JSON.stringify(uri(join(scenes, APP_SCENE + '.png')))}; await i.decode();
    const c = document.createElement('canvas'); c.width = i.naturalWidth; c.height = i.naturalHeight; c.getContext('2d').drawImage(i, 0, 0);
    App.detectShapesFromCanvas(c, true, 1, { profile: 'faithful' }); return true; })()`);
  await app.waitFor(`!!document.querySelector('[data-review="recognition"]')`, 60000);
  await app.waitFor(`!!document.querySelector('.review-fidelity') && !document.querySelector('.review-fidelity.is-pending')`, 30000);
  await app.evaluate(`document.activeElement.blur(), true`); await sleep(300);
  await shoot(app, join(images, 'check.png'), 1440, 900);
  await app.evaluate(`document.querySelector('.modal-actions .btn-primary').click()`);
  await app.waitFor(`!document.querySelector('.modal') && /vertex="1"/.test(App.getXml())`, 15000);
  await sleep(9000); // the status message disappears
  await app.evaluate(`document.activeElement.blur(), document.querySelector('#btn-view-fit').click()`); await sleep(300);
  await shoot(app, join(images, 'app.png'), 1440, 900);
}

if (only.includes('brand')) {
  const mark = svgUri('docs/brand/mark-light.svg'), logo = svgUri('docs/brand/logo-light.svg');
  const dashes = ['#3d6ea8', '#c4573c', '#e0a03a', '#3f9470', '#245846'].map(c => `<b style="display:inline-block;width:56px;height:8px;border-radius:4px;margin:0 5px;background:${c}"></b>`).join('');
  const card = (width, height) => `<!doctype html><body style="margin:0;width:${width}px;height:${height}px;background:#f5f5f3;${FONT};display:flex;flex-direction:column;align-items:center;justify-content:center">
    <img src="${logo}" style="width:880px"><div style="font-size:35px;color:#56544f;margin:34px 0 40px">Turn a picture of a diagram into one you can edit</div><div>${dashes}</div>`;
  for (const [name, width, height] of [['social-preview', 1280, 640], ['og-image', 1200, 630]]) {
    const page = await show(card(width, height), width, height); await shoot(page, join(brand, name + '.png'), width, height); await page.close();
  }
  const story = readFileSync(join(brand, 'before-after.svg'), 'utf8').replace(/^<svg /, '<svg style="width:1120px;height:525px;display:block" ');
  let page = await show(`<!doctype html><body style="margin:0;width:1280px;height:640px;background:#eeede8;${FONT}"><div style="position:absolute;left:80px;top:96px">${story}</div>
    <img src="${logo}" style="position:absolute;left:84px;top:36px;height:74px"><div style="position:absolute;right:84px;top:56px;font-size:27px;color:#56544f">Turn a picture of a diagram into one you can edit</div>`, 1280, 640);
  await shoot(page, join(brand, 'social-preview-before-after.png'), 1280, 640); await page.close();
  page = await show(`<!doctype html><body style="margin:0;width:512px;height:512px;background:#f5f5f3;display:flex;align-items:center;justify-content:center"><img src="${mark}" style="width:360px">`, 512, 512);
  await shoot(page, join(brand, 'avatar.png'), 512, 512); await page.close();
}
rmSync(scenes, { recursive: true, force: true });
close(); process.exit(0);

#!/usr/bin/env node
// End-to-end test: uses the application from the outside like a person does,
// with real mouse, keyboard, clipboard, dropped files and downloads. A click
// fails when something else covers the element.
//
//   python3 serve.py 8017            (another shell)
//   node tools/e2e.mjs [--base http://localhost:8017] [--only capture,files] [--jobs 3] [--shots DIR]
//   node tools/e2e.mjs --file dist-html/dromedraft.html      (the single file, without a server)
//
// Needs Node 22+ and Chrome. Exit code 1 when a scenario fails. Only two
// things are replaced: the system's picker for screen capture (a drawn
// picture is shared instead) and draw.io (a local page speaks its protocol).
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { launchChrome, connect, openPage, sleep } from './cdp.mjs';
import { ENGLISH } from '../app/js/lang/en.js';

const arg = (name, fallback) => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const single = arg('file') ? pathToFileURL(resolve(arg('file'))).href : null;
const base = single ? pathToFileURL(dirname(resolve(arg('file')))).href : arg('base', 'http://localhost:8017').replace(/\/+$/, '');
const address = path => (single ? path.replace(/^\/index\.html/, single) : base + path).replace(/^\/(?=anleitung|manual)/, base + '/');
const only = arg('only') ? arg('only').split(',') : null;
const shots = arg('shots'); if (shots) mkdirSync(shots, { recursive: true });
const root = fileURLToPath(new URL('..', import.meta.url));
const reference = name => join(root, 'test/fixtures/references', name);
const work = mkdtempSync(join(tmpdir(), 'dromedraft-e2e-'));
const MOD = process.platform === 'darwin' ? 4 : 2, SHIFT = 8, ALT = 1;
const REVIEW = '[data-review="recognition"]';
const READY = `!!document.querySelector('${REVIEW} .review-fidelity') && !document.querySelector('.review-fidelity.is-pending')`;

const check = (condition, message) => { if (!condition) throw new Error(message); };

/** One application window with the actions of a person. */
async function person(cdp, { path = '/index.html?storage=memory', size = [1440, 900], theme = 'light', before = '', config = null, offline = false, app = true } = {}) {
  const downloads = mkdtempSync(join(work, 'downloads-'));
  const page = await openPage(cdp, 'about:blank', { followWorkers: false });
  const send = (method, params) => cdp.send(method, params, page.sessionId);
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  const resize = (width, height) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
  const setTheme = value => send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value }] });
  if (!offline) { await send('Network.enable', {}); await send('Network.setBypassServiceWorker', { bypass: true }); }
  await resize(...size); await setTheme(theme);
  // Without the file picker the app uses file input and downloads: files on disk can be checked.
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `delete window.showOpenFilePicker; delete window.showSaveFilePicker;
    window.showOpenFilePicker = undefined; window.showSaveFilePicker = undefined; ${before}` });
  if (config) {
    await send('Fetch.enable', { patterns: [{ urlPattern: '*dromedraft.config.json*' }] });
    cdp.on(message => {
      if (message.sessionId !== page.sessionId || message.method !== 'Fetch.requestPaused') return;
      send('Fetch.fulfillRequest', { requestId: message.params.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/json' }], body: Buffer.from(JSON.stringify(config)).toString('base64') }).catch(() => {});
    });
  }
  const until = async (expression, what, ms = 15000) => {
    const end = Date.now() + ms;
    for (;;) {
      const value = await page.evaluate(`(() => { try { return (${expression}); } catch { return null; } })()`).catch(() => null);
      if (value) return value;
      if (Date.now() > end) throw new Error('not seen: ' + (what || expression));
      await sleep(60);
    }
  };
  const open = async (to = path) => {
    await send('Page.navigate', { url: address(to) }); await sleep(150);
    if (!app) { await until(`document.readyState === 'complete'`, 'page'); await sleep(200); return; }
    await until('window.App?.diagram?.ready', 'start of the application');
    await until('document.querySelector("#view-panel") && !document.querySelector(".is-loading")', 'view');
    await sleep(120);
  };
  // Finds a visible element by selector and text; dialogs on top come first.
  const FIND = `(selector, text) => {
    const top = [...document.querySelectorAll('.crop-overlay, .modal')].at(-1) || document;
    const fits = element => element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden'
      && (text === null || element.textContent.replace(/\\s+/g, ' ').trim() === text || element.textContent.includes(text));
    const all = [...top.querySelectorAll(selector)].filter(fits);
    return all.find(element => text !== null && element.textContent.replace(/\\s+/g, ' ').trim() === text) || all[0] || null;
  }`;
  const locate = async (selector, text = null, { at = [0.5, 0.5] } = {}) => {
    const end = Date.now() + 8000;
    for (;;) {
      const spot = await page.evaluate(`(async () => {
        const element = (${FIND})(${JSON.stringify(selector)}, ${JSON.stringify(text)});
        if (!element) return { problem: 'missing' };
        if (element.disabled) return { problem: 'disabled' };
        element.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        const early = element.getBoundingClientRect(); // a moving page would let the click miss
        await new Promise(resolve => setTimeout(resolve, 34));
        const box = element.getBoundingClientRect();
        if (Math.abs(box.left - early.left) + Math.abs(box.top - early.top) > 0.5) return { problem: 'moving' };
        const x = box.left + box.width * ${at[0]}, y = box.top + box.height * ${at[1]};
        const hit = document.elementFromPoint(x, y);
        if (!hit || !(hit === element || element.contains(hit) || hit.contains(element) || hit.closest('label')?.contains(element))) {
          return { problem: 'covered by ' + (hit ? hit.tagName.toLowerCase() + '.' + (hit.getAttribute('class') || '') : 'nothing') };
        }
        return { x, y };
      })()`);
      if (!spot.problem) return spot;
      if (Date.now() > end) throw new Error(`${selector}${text ? ` "${text}"` : ''}: ${spot.problem}`);
      await sleep(80);
    }
  };
  const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra });
  const move = (x, y) => send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  const press = async (x, y, extra = {}) => { await move(x, y); await mouse('mousePressed', x, y, extra); await mouse('mouseReleased', x, y, extra); };
  const click = async (selector, text = null, options = {}) => { const spot = await locate(selector, text, options); await press(spot.x, spot.y, { modifiers: options.modifiers || 0 }); await sleep(40); };
  const drag = async (from, to, steps = 8) => {
    await move(...from); await mouse('mousePressed', ...from);
    for (let i = 1; i <= steps; i++) await mouse('mouseMoved', from[0] + (to[0] - from[0]) * i / steps, from[1] + (to[1] - from[1]) * i / steps);
    await mouse('mouseReleased', ...to); await sleep(60);
  };
  const CODES = { Enter: 13, Escape: 27, Tab: 9, Delete: 46, ArrowRight: 39, ArrowLeft: 37, ArrowDown: 40, ArrowUp: 38, Home: 36, End: 35, ' ': 32 };
  const key = async (name, modifiers = 0, commands) => {
    const code = CODES[name] || name.toUpperCase().charCodeAt(0);
    const event = { key: name, code: /^[a-z]$/i.test(name) ? 'Key' + name.toUpperCase() : name, windowsVirtualKeyCode: code, modifiers, ...(commands ? { commands } : {}) };
    const text = name === 'Enter' ? '\r' : name.length === 1 && !(modifiers & ~SHIFT) ? name : undefined;
    await send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...event, ...(text ? { text } : {}) });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', ...event }); await sleep(40);
  };
  const type = async (selector, value) => { await click(selector); await key('a', MOD, ['selectAll']); await send('Input.insertText', { text: value }); await sleep(230); }; // feedback below the field has settled
  const choose = async (files, action = () => click('#btn-open')) => { // file dialog of the browser
    await send('Page.setInterceptFileChooserDialog', { enabled: true });
    const chosen = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('file dialog did not open')), 5000);
      cdp.on(message => { if (message.sessionId === page.sessionId && message.method === 'Page.fileChooserOpened') { clearTimeout(timer); resolve(message.params); } });
    });
    await action();
    await send('DOM.setFileInputFiles', { files, backendNodeId: (await chosen).backendNodeId });
    await send('Page.setInterceptFileChooserDialog', { enabled: false });
  };
  const wheel = async (selector, deltaY, modifiers = 0) => { const spot = await locate(selector); await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...spot, deltaX: 0, deltaY, modifiers }); await sleep(120); };
  const drop = async files => {
    const data = { items: [], files, dragOperationsMask: 1 }, spot = { x: size[0] * 0.6, y: size[1] * 0.6 };
    for (const step of ['dragEnter', 'dragOver', 'drop']) { await send('Input.dispatchDragEvent', { type: step, ...spot, data }); await sleep(40); }
  };
  const download = async (action, pattern) => {
    const known = new Set(readdirSync(downloads)); await action();
    for (let i = 0; i < 100; i++) {
      const name = readdirSync(downloads).find(file => !known.has(file) && pattern.test(file) && !file.endsWith('.crdownload') && statSync(join(downloads, file)).size > 0);
      if (name) return join(downloads, name);
      await sleep(80);
    }
    throw new Error('no download ' + pattern);
  };
  const xml = () => page.evaluate('App.getXml()');
  const count = () => page.evaluate(`(() => { const d = new DOMParser().parseFromString(App.getXml() || '<a/>', 'text/xml');
    const cells = [...d.querySelectorAll('mxCell')];
    return { shapes: cells.filter(c => c.getAttribute('vertex') === '1' && c.getAttribute('style') !== 'group').length,
      edges: cells.filter(c => c.getAttribute('edge') === '1').length, groups: cells.filter(c => c.getAttribute('style') === 'group').length }; })()`);
  const text = selector => page.evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent.replace(/\\s+/g, ' ').trim() ?? null`);
  const review = () => until(READY, 'review dialog', 60000);
  const accept = async (name = 'Geprüfte Objekte übernehmen') => { await click('button', name); await until(`!document.querySelector('.modal')`, 'closed review'); await sleep(250); };
  const shot = async name => { if (shots) writeFileSync(join(shots, name + '.png'), Buffer.from((await send('Page.captureScreenshot', { format: 'png' })).data, 'base64')); };
  await open();
  cdp.lastShot = () => shot(`failed-${Date.now()}`); // shows where a scenario stopped
  return { page, send, until, open, locate, click, drag, wheel, press, move, key, type, choose, drop, download, xml, count, text, review, accept, resize, setTheme, shot, evaluate: page.evaluate };
}

// ---------------------------------------------------------------------------
// Files for the import
// ---------------------------------------------------------------------------
const file = (name, content) => { const path = join(work, name); writeFileSync(path, content); return path; };
const cell = (id, label, x) => `<mxCell id="${id}" value="${label}" style="rounded=1;html=1;" vertex="1" parent="1"><mxGeometry x="${x}" y="40" width="120" height="60" as="geometry"/></mxCell>`;
const DRAWIO = `<mxfile><diagram id="d" name="Seite"><mxGraphModel><root><mxCell id="0"/><mxCell id="1" parent="0"/>${cell('a', 'Kunde', 40)}${cell('b', 'Lager', 260)}<mxCell id="c" value="Bestellung" edge="1" parent="1" source="a" target="b"><mxGeometry relative="1" as="geometry"/></mxCell></root></mxGraphModel></diagram></mxfile>`;
const HTML_FILE = '<!doctype html><style>div{position:absolute;top:40px;width:140px;height:60px;border:2px solid #246;background:#def}</style><div style="left:40px">Eingang</div><div style="left:260px">Ausgang</div>';
const PDF = (() => {
  const stream = '0.8 0.9 1 rg 60 600 160 70 re B 320 600 160 70 re B 220 635 m 320 635 l S BT /F1 14 Tf 0 g 90 630 Td (Einkauf) Tj ET BT /F1 14 Tf 350 630 Td (Verkauf) Tj ET';
  return `%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n4 0 obj<</Length ${stream.length}>>stream\n${stream}\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF`;
})();
function zip(entries) { // stored, without compression
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = buffer => { let c = 0xFFFFFFFF; for (const byte of buffer) c = table[(c ^ byte) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; };
  const parts = [], directory = []; let offset = 0;
  for (const [name, content] of entries) {
    const data = Buffer.from(content), title = Buffer.from(name), head = Buffer.alloc(30), entry = Buffer.alloc(46);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(20, 4); head.writeUInt32LE(crc(data), 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(data.length, 22); head.writeUInt16LE(title.length, 26);
    entry.writeUInt32LE(0x02014b50, 0); entry.writeUInt16LE(20, 4); entry.writeUInt16LE(20, 6); entry.writeUInt32LE(crc(data), 16); entry.writeUInt32LE(data.length, 20); entry.writeUInt32LE(data.length, 24); entry.writeUInt16LE(title.length, 28); entry.writeUInt32LE(offset, 42);
    parts.push(head, title, data); directory.push(entry, title); offset += 30 + title.length + data.length;
  }
  const list = Buffer.concat(directory), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(list.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, list, end]);
}
const slideBox = (id, label, x) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${label}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${x}" y="900000"/><a:ext cx="1800000" cy="800000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="DAE8FC"/></a:solidFill></p:spPr><p:txBody><a:bodyPr/><a:p><a:r><a:rPr sz="1400"/><a:t>${label}</a:t></a:r></a:p></p:txBody></p:sp>`;
const PPTX = zip([
  ['ppt/presentation.xml', '<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:sldSz cx="9144000" cy="5143500"/></p:presentation>'],
  ['ppt/slides/slide1.xml', `<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><p:cSld><p:spTree>${slideBox(2, 'Planung', 600000)}${slideBox(3, 'Umsetzung', 4200000)}<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="4" name="Pfeil"/><p:cNvCxnSpPr><a:stCxn id="2" idx="3"/><a:endCxn id="3" idx="1"/></p:cNvCxnSpPr><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm><a:off x="2400000" y="1300000"/><a:ext cx="1800000" cy="0"/></a:xfrm><a:prstGeom prst="straightConnector1"><a:avLst/></a:prstGeom><a:ln w="12700"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:tailEnd type="triangle"/></a:ln></p:spPr></p:cxnSp></p:spTree></p:cSld></p:sld>`],
]);

// Shares a picture instead of a real window.
const SHARE = name => `navigator.mediaDevices.getDisplayMedia = async () => {
  const image = new Image(); image.src = 'data:image/png;base64,${readFileSync(reference(name)).toString('base64')}'; await image.decode();
  const canvas = document.createElement('canvas'); canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
  const paint = () => canvas.getContext('2d').drawImage(image, 0, 0); paint(); const timer = setInterval(paint, 100);
  const stream = canvas.captureStream(10); window.__shared = stream; stream.getVideoTracks()[0].addEventListener('ended', () => clearInterval(timer)); return stream; };`;

const clipboardAllowed = cdp => cdp.send('Browser.grantPermissions', { ...(single ? {} : { origin: new URL(base).origin }), permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] });

// ---------------------------------------------------------------------------
// Scenarios that run once per language
// ---------------------------------------------------------------------------
/** Every view in every size, with nothing cut off or overlapping. */
async function layout(cdp, { language = 'de', themes }) {
  const problems = [];
  const LOOK = `(() => {
    const found = [], top = [...document.querySelectorAll('.crop-overlay, .modal')].at(-1) || document.body;
    if (document.documentElement.scrollWidth > innerWidth + 1) found.push('page is ' + (document.documentElement.scrollWidth - innerWidth) + ' px too wide');
    const box = top.getBoundingClientRect(); if (top !== document.body && (box.left < -1 || box.right > innerWidth + 1 || box.top < -1 || box.bottom > innerHeight + 1)) found.push('dialog leaves the window');
    for (const element of top.querySelectorAll('button, a.btn, h2, legend, label, .review-group')) {
      if (!element.getClientRects().length || element.closest('[inert], .review-legend')) continue;
      const name = element.textContent.trim().slice(0, 30) || element.id;
      if (element.scrollWidth > element.clientWidth + 2 && getComputedStyle(element).display !== 'inline') found.push('cut off: ' + name);
      const b = element.getBoundingClientRect(); if (b.right > innerWidth + 1 || b.left < -1) found.push('outside: ' + name);
    }
    const buttons = [...top.querySelectorAll('.modal-actions > button')].filter(b => b.getClientRects().length).map(b => b.getBoundingClientRect());
    for (const a of buttons) for (const b of buttons) if (a !== b && Math.abs(a.top - b.top) < 12 && Math.abs(a.height - b.height) > 1) found.push('buttons of different height');
    return [...new Set(found)];
  })()`;
  const say = text => (language === 'en' ? ENGLISH[text] : text);
  const p = await person(cdp, { path: `/index.html?storage=memory&lang=${language}` });
  for (const theme of themes) for (const [width, height] of [[1440, 900], [1024, 768], [760, 900], [390, 800]]) {
    const look = async state => { await sleep(120); await p.shot(`layout-${language}-${state}-${width}-${theme}`); for (const finding of await p.evaluate(LOOK)) problems.push(`${state} ${width}x${height} ${theme}: ${finding}`); };
    await p.resize(width, height); await p.setTheme(theme); await p.open(); await look('empty');
    await p.evaluate(`App.showImageActions(App.demoDiagramCanvas(), { sourceLabel: 'Bildschirmaufnahme', sourceFrame: App.demoDiagramCanvas() }), true`); await sleep(400); await look('takeover');
    await p.click('button', say('Anderen Ausschnitt wählen')); await look('crop'); await p.key('Escape'); await sleep(300); await p.click('.modal button', say('In Formen umwandeln'));
    await p.review(); await look('review'); await p.accept(say('Geprüfte Objekte übernehmen')); await look('diagram');
  }
  check(!problems.length, problems.join('\n      '));
  return `5 views, 4 sizes, ${themes.length === 1 ? '1 theme' : `${themes.length} themes`}`;
}

/** The manual, read and used like a visitor would. */
async function manual(cdp, { path, nothing, chapter, other }) {
  const p = await person(cdp, { app: false, path, size: [1280, 900] }); await clipboardAllowed(cdp);
  const chapters = await p.evaluate(`document.querySelectorAll('.chapter').length`);
  const pictures = await p.evaluate(`[...document.querySelectorAll('main svg image, main img')].map(i => i.getAttribute('href') || i.src).filter(Boolean)`);
  check(pictures.length >= 3 && pictures.every(source => source.startsWith('data:')), 'pictures are not part of the page');
  check(await p.evaluate(`Promise.all([...document.querySelectorAll('main svg image')].map(i => { const n = new Image(); n.src = i.getAttribute('href'); return n.decode(); })).then(() => true)`), 'broken picture');
  await p.key('/'); check(await p.evaluate(`document.activeElement.id`) === 'search', 'slash does not lead to the search');
  await p.send('Input.insertText', { text: 'Mermaid' }); await p.until(`document.querySelectorAll('mark.hit').length > 2`, 'hits');
  check(!(await p.evaluate(`!!document.querySelector('svg mark')`)), 'search changes pictures');
  await p.key('Enter'); await p.until(`document.querySelector('mark.is-current')`, 'first hit'); await p.key('Escape'); await p.until(`!document.querySelector('mark.hit') && !document.querySelector('[data-filtered]')`, 'cleared search');
  await p.type('#search', 'gibtesnicht'); await p.until(`document.body.textContent.includes('${nothing}')`, 'message without hits'); await p.key('Escape'); await p.evaluate(`document.activeElement.blur(), true`);
  await p.click('#toc a[href="#erkennung"]'); await p.until(`location.hash === '#erkennung' && Math.abs(document.querySelector('#erkennung').getBoundingClientRect().top) < 140`, 'jump to the chapter');
  await p.until(`document.querySelector('#toc .is-active, #toc [aria-current]')?.textContent.includes('${chapter}')`, 'chapter marked in the contents'); await p.shot('manual' + path.replace(/\W/g, '-'));
  const theme = () => p.evaluate(`document.documentElement.dataset.theme`), first = await theme(); await p.click('#theme-toggle'); check(await theme() !== first, 'theme'); await p.open(); check(await theme() !== first, 'theme is forgotten');
  const keys = () => p.evaluate(`document.querySelector('kbd[data-k=mod]').textContent`); const mine = await keys();
  await p.click(`[data-platform-choice="${mine === '⌘' ? 'pc' : 'mac'}"]`); check(await keys() !== mine, 'keys of the other system');
  await p.click('.code button'); const copied = await p.until(`navigator.clipboard.readText()`, 'copied code'); check(copied.length > 5, 'copied code is empty');
  const problems = [];
  for (const mode of ['light', 'dark']) for (const width of [1440, 1024, 760, 390]) {
    await p.resize(width, 900); await p.setTheme(mode); await sleep(250);
    const wide = await p.evaluate(`[document.documentElement.scrollWidth - innerWidth, [...document.querySelectorAll('main *')].filter(e => e.getClientRects().length && e.getBoundingClientRect().right > innerWidth + 1 && !e.closest('.fig-scroll, .table-wrap, pre, svg')).slice(0, 2).map(e => e.tagName + ' ' + e.textContent.trim().slice(0, 30))]`);
    if (wide[0] > 1 || wide[1].length) problems.push(`${width} ${mode}: ${wide[0]} px too wide, ${wide[1].join(' | ')}`); await p.shot(`manual-${path.slice(1, 3)}-${width}-${mode}`);
  }
  const begin = Date.now(), paper = await p.send('Page.printToPDF', { printBackground: true }); check(paper.data.length > 1e5 && Date.now() - begin < 15000, `printing took ${Date.now() - begin} ms`);
  await p.resize(390, 800); await sleep(200); await p.click('#nav-toggle'); await p.click('#toc a[href="#pruefen"]'); await p.until(`!document.documentElement.classList.contains('nav-open')`, 'contents close after a choice');
  check(!problems.length, problems.join('\n      '));
  await p.click('.lang-btn'); await p.click(`.lang-menu a[lang="${other[0]}"]`);
  await p.until(`location.pathname.endsWith('${other[1]}') && location.hash === '#pruefen' && document.documentElement.lang === '${other[0]}'`, 'same chapter in the other language');
  return `${chapters} chapters, pictures, search, contents, theme, keys, copying, 4 sizes, printing, other language`;
}

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------
const scenarios = {
  async start(cdp) {
    const p = await person(cdp);
    check(await p.evaluate(`!document.querySelector('#view-empty').hidden`), 'empty view is not shown');
    check(!(await p.evaluate(`document.querySelector('#btn-drawio').getClientRects().length`)), 'handover is offered without a diagram');
    const dark = () => p.evaluate(`document.documentElement.dataset.theme`);
    const first = await dark(); await p.click('#btn-theme'); const second = await dark();
    check(first !== second, 'theme does not change'); await p.open(); check(await dark() === second, 'theme is forgotten');
    const link = await p.evaluate(`document.querySelector('#view-empty .help-link').getAttribute('href')`);
    const manual = single ? readFileSync(new URL(base + '/' + link.split('#')[0]), 'utf8') : await (await fetch(`${base}/${link}`)).text();
    check(manual.includes(`id="${link.split('#')[1]}"`), 'help link leads nowhere');
    return 'empty view, theme kept, help link';
  },

  async review(cdp) {
    const p = await person(cdp);
    await p.click('#btn-demo');
    const steps = await p.until(`document.querySelectorAll('.progress-steps li').length`, 'steps of the recognition');
    check(steps >= 4, `${steps} steps`); await p.review(); await p.shot('review');
    check(/^6 Formen, 5 Verbindungen/.test(await p.text('.review-summary')), 'summary: ' + await p.text('.review-summary'));
    for (const [mode, visible] of [['Vorlage', 'source'], ['Ergebnis', 'result'], ['Differenz', 'diff'], ['Überlagern', 'overlay'], ['Vergleich', 'side']]) {
      await p.click('.review-compare-mode', mode);
      check(await p.evaluate(`document.querySelector('.review-panes').dataset.mode`) === visible, `view ${mode}`);
    }
    const row = async label => p.evaluate(`(() => { const row = [...document.querySelectorAll('.review-row')].find(r => r.querySelector('input[type=text]').value === ${JSON.stringify(label)}); return row && row.dataset.objectId; })()`);
    const katalog = await row('Katalog'), browser = await row('Browser'), database = await row('Datenbank');
    check(katalog && browser && database, 'labels were not read');
    await p.type(`.review-row[data-object-id="${katalog}"] input[type=text]`, 'Produktkatalog');
    await p.until(`document.querySelector('.review-result')?.textContent.includes('Produktkatalog')`, 'corrected label in the result');
    // Leave a shape out: its connection goes with it, Delete brings it back.
    await p.click(`.review-row[data-object-id="${browser}"] .review-enabled`);
    await p.until(`/^5 Formen, 4 Verbindungen/.test(document.querySelector('.review-summary').textContent)`, 'summary without the shape');
    await p.click(`.recognition-overlay rect[data-object-id="${browser}"]`, null, { at: [0.2, 0.3] });
    await p.key('Delete');
    await p.until(`/^6 Formen, 5 Verbindungen/.test(document.querySelector('.review-summary').textContent)`, 'shape brought back');
    // Turn a connection around
    const edge = await p.evaluate(`document.querySelector('.review-row[data-role=edge]').dataset.objectId`);
    const ends = () => p.evaluate(`[...document.querySelectorAll('.review-row[data-object-id="${edge}"] .review-terminal')].map(s => s.value).join()`);
    const before = await ends(); await p.click(`.review-row[data-object-id="${edge}"] .review-reverse-edge`);
    check(await ends() === before.split(',').reverse().join(), 'direction is not turned');
    await p.click(`.review-row[data-object-id="${edge}"] .review-reverse-edge`);
    // Move a shape with the mouse
    await p.click('.review-geometry-toggle');
    const box = () => p.evaluate(`(() => { const b = document.querySelector('.recognition-overlay rect[data-object-id="${database}"]').getBoundingClientRect(); return [b.x, b.y, b.width, b.height]; })()`);
    const [x, y, w, h] = await box(); await p.drag([x + w / 2, y + h / 2], [x + w / 2, y + h / 2 + 24]);
    const moved = await box(); check(Math.abs(moved[1] - y - 24) < 4, `shape moved by ${Math.round(moved[1] - y)} instead of 24 pixels`);
    await p.click('.review-reset-geometry'); check(Math.abs((await box())[1] - y) < 1, 'position is not reset');
    // Add a connection: source, then target
    await p.click('.review-connect');
    await p.click(`.recognition-overlay rect[data-object-id="${browser}"]`, null, { at: [0.2, 0.3] });
    await p.click(`.recognition-overlay rect[data-object-id="${katalog}"]`, null, { at: [0.2, 0.3] });
    await p.review(); await p.until(`/^6 Formen, 6 Verbindungen/.test(document.querySelector('.review-summary').textContent)`, 'added connection');
    check(await row('Produktkatalog'), 'correction lost after adding a connection');
    // Escape asks because of the corrections
    await p.key('Escape'); await p.click('.modal-confirm button', 'Weiter prüfen');
    check(await p.evaluate(`!!document.querySelector('${REVIEW}')`), 'review closed'); await sleep(400);
    await p.accept();
    const result = await p.count(); check(result.shapes === 6 && result.edges === 6 && result.groups === 1, 'diagram: ' + JSON.stringify(result));
    check((await p.xml()).includes('Produktkatalog'), 'corrected label is missing'); check(/Übernommen: 6 Formen, 6 Verbindungen/.test(await p.text('#status')), 'status: ' + await p.text('#status'));
    const zoom = parseInt(await p.text('#view-zoom-level'), 10); check(zoom > 30 && zoom <= 100, `zoom ${zoom} %`);
    await p.shot('diagram');
    await p.key('z', MOD); check((await p.count()).shapes === 0, 'undo'); await p.key('z', MOD | SHIFT); check((await p.count()).shapes === 6, 'redo');
    await p.click('#btn-view-remove'); check((await p.count()).shapes === 0, 'remove last insertion');
    await p.click('#btn-reopen-review'); await p.review(); check(await row('Produktkatalog'), 'reopened review lost the correction');
    await p.key('Escape'); await p.until(`!document.querySelector('.modal') || document.querySelector('.modal-confirm')`, 'closing');
    return 'views, label, selection, direction, position, new connection, undo, reopen';
  },

  async capture(cdp) {
    const p = await person(cdp, { before: SHARE('01-c4-model.png') });
    await p.click('#btn-capture'); await p.until(`document.querySelector('.crop-overlay canvas')`, 'crop view'); await sleep(200);
    check(await p.evaluate(`window.__shared.getTracks().every(track => track.readyState === 'ended')`), 'sharing goes on after the capture');
    await p.shot('crop');
    const frame = await p.evaluate(`(() => { const b = document.querySelector('.crop-stage canvas').getBoundingClientRect(); return [b.x, b.y, b.width, b.height]; })()`);
    await p.drag([frame[0] + 4, frame[1] + 4], [frame[0] + frame[2] - 4, frame[1] + frame[3] - 4]); await p.key('Enter');
    await p.until(`document.querySelector('.modal-takeover')`, 'takeover dialog'); await p.shot('takeover');
    await sleep(400); await p.click('button', 'Anderen Ausschnitt wählen'); await p.until(`document.querySelector('.crop-overlay')`, 'crop view'); await p.key('Escape');
    await p.until(`!document.querySelector('.crop-overlay') && document.querySelector('.modal-takeover')`, 'back in the dialog'); await sleep(400);
    await p.click('button', 'In Formen umwandeln'); await p.review(); await p.shot('review-c4'); await p.accept();
    const first = await p.count(); check(first.shapes >= 10 && first.edges >= 8, 'diagram: ' + JSON.stringify(first));
    // Another part of the same capture, this time as a picture
    await p.click('#btn-recrop'); await p.until(`document.querySelector('.crop-overlay')`, 'crop view'); await p.click('button', 'Ganzes Bild übernehmen');
    await sleep(500); await p.click('button', 'Als Bild einfügen'); await p.until(`/shape=image/.test(App.getXml())`, 'picture in the diagram');
    check((await p.count()).shapes === first.shapes + 1, 'picture is not one object');
    await p.click('#btn-recrop'); await p.until(`document.querySelector('.crop-overlay')`, 'crop view'); await p.click('button', 'Ganzes Bild übernehmen');
    await sleep(500); await p.click('button', 'Text ins Textfeld'); await p.until(`document.querySelector('#text-input').value.length > 40`, 'text in the text field', 40000);
    return `${first.shapes} shapes, ${first.edges} connections, picture, text`;
  },

  async files(cdp) {
    const p = await person(cdp);
    const has = async (...labels) => { for (const label of labels) await p.until(`App.getXml().includes(${JSON.stringify(label)})`, label); };
    const insert = async () => { await p.until(`document.querySelector('.modal')`, 'question'); await sleep(400); await p.click('.modal button', 'Einfügen'); await p.until(`!document.querySelector('.modal')`, 'closed question'); };
    await p.choose([file('plan.drawio', DRAWIO)]); await has('Kunde', 'Lager');
    check(await p.text('#doc-name-text') === 'plan.drawio', 'file name is not shown');
    await p.drop([file('zweites.xml', DRAWIO.replace('Kunde', 'Partner'))]); await insert(); await has('Partner', 'Kunde');
    await p.drop([file('seite.html', HTML_FILE)]); await insert(); await has('Eingang', 'Ausgang');
    await p.drop([file('blatt.pdf', PDF)]); await insert(); await has('Einkauf', 'Verkauf');
    await p.drop([file('folie.pptx', PPTX)]); await insert(); await has('Planung', 'Umsetzung');
    await p.drop([reference('structured-import.svg')]); await p.until(`document.querySelector('.modal')`, 'SVG dialog'); await sleep(400);
    const shapes = (await p.count()).shapes; await p.click('.modal .btn-primary'); await sleep(300); await insert(); await sleep(200);
    check((await p.count()).shapes > shapes, 'SVG adds nothing');
    for (const [name, content] of [['liste.txt', 'Antrag -> Prüfung'], ['liste.md', '# Haus\n- Dach\n- Keller']]) {
      await p.drop([file(name, content)]); await p.until(`document.querySelector('#text-input').value.includes(${JSON.stringify(content.slice(0, 5))})`, name);
    }
    const pictures = await p.evaluate(`(async () => { const c = App.demoDiagramCanvas(); return ['image/jpeg', 'image/webp'].map(type => c.toDataURL(type, 0.92).split(',')[1]); })()`);
    for (const path of [reference('04-flowchart.png'), file('bild.jpg', Buffer.from(pictures[0], 'base64')), file('bild.webp', Buffer.from(pictures[1], 'base64'))]) {
      await p.drop([path]); await p.until(`document.querySelector('.modal-takeover')`, 'takeover dialog for ' + path); await sleep(400); await p.click('button', 'Abbrechen'); await p.until(`!document.querySelector('.modal')`, 'closed dialog');
    }
    return 'drawio, xml, html, pdf, pptx, svg, txt, md, png, jpg, webp';
  },

  async text(cdp) {
    const p = await person(cdp);
    await p.type('#text-input', 'Browser -> API: HTTPS\nAPI -> Datenbank');
    await p.until(`/Pfeilnotation, 3 Formen, 2 Verbindungen/.test(document.querySelector('#text-feedback').textContent)`, 'feedback');
    await p.key('Enter', MOD); await p.until(`/Diagramm erzeugt/.test(document.querySelector('#status').textContent)`, 'diagram from text');
    check((await p.count()).shapes === 3, 'shapes from text'); await p.shot('text');
    await p.type('#text-input', 'Browser -> API\nAPI -> Datenbank\nAPI -> Archiv'); await p.click('.text-replace'); await p.click('#btn-text');
    await p.until(`App.getXml().includes('Archiv')`, 'second diagram'); await sleep(200);
    const replaced = await p.count(); check(replaced.shapes === 4 && replaced.groups === 1, 'not replaced: ' + JSON.stringify(replaced));
    await p.click('.text-examples summary');
    const examples = await p.evaluate(`document.querySelectorAll('.text-example').length`);
    for (let i = 0; i < examples; i++) {
      await p.click(`.text-example:nth-child(${i + 1})`);
      await p.until(`/^Erkannt/.test(document.querySelector('#text-feedback').textContent) && !document.querySelector('#text-feedback[data-state=error]')`, `example ${i + 1}`);
      const before = await p.xml(); await p.click('#btn-text'); await p.until(`App.getXml() !== ${JSON.stringify(before)}`, `diagram for example ${i + 1}`);
    }
    await p.type('#text-input', 'sequenceDiagram\n  A->>B: Hallo');
    await p.until(`document.querySelector('#text-feedback[data-state=error]')?.textContent.includes('nicht unterstützt')`, 'message for other Mermaid types');
    return `${examples} notations, replacing, error message`;
  },

  async clipboard(cdp) {
    const p = await person(cdp);
    await clipboardAllowed(cdp);
    const paste = async () => { await p.evaluate(`document.activeElement?.blur(), true`); await p.key('v', MOD, ['paste']); };
    await p.evaluate(`(async () => { const blob = await new Promise(resolve => App.demoDiagramCanvas().toBlob(resolve)); await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); return true; })()`);
    await paste(); await p.until(`document.querySelector('.modal-takeover')`, 'takeover dialog'); await sleep(400);
    await p.click('button', 'In Formen umwandeln'); await p.review(); await p.accept(); check((await p.count()).shapes === 6, 'pasted picture');
    await p.evaluate(`navigator.clipboard.writeText('Montag -> Dienstag').then(() => true)`); await paste();
    await p.until(`document.querySelector('#text-input').value === 'Montag -> Dienstag'`, 'pasted text');
    await p.click('#btn-export'); await p.click('[data-export="copy-xml"]'); await p.until(`navigator.clipboard.readText().then(() => true)`, 'clipboard');
    await sleep(300); const copied = await p.evaluate(`navigator.clipboard.readText()`); check(/mxGraphModel|mxfile/.test(copied), 'copied diagram data');
    await p.click('#btn-new'); await sleep(400); await p.click('.modal .btn-danger, .modal .btn-primary'); await p.until(`!document.querySelector('#view-empty').hidden`, 'empty view');
    await paste(); await p.until(`/vertex="1"/.test(App.getXml())`, 'pasted diagram'); check((await p.count()).shapes === 6, 'pasted diagram data');
    return 'picture, text, diagram data';
  },

  async saving(cdp) {
    const p = await person(cdp);
    await p.type('#text-input', 'Quelle -> Ziel: Daten'); await p.click('#btn-text'); await p.until(`/vertex="1"/.test(App.getXml())`, 'diagram'); await sleep(300);
    const saved = await p.download(() => p.key('s', MOD), /\.drawio$/); const content = readFileSync(saved, 'utf8');
    check(content.startsWith('<mxfile') && content.includes('Quelle'), 'saved file');
    const png = await p.download(async () => { await p.click('#btn-export'); await p.shot('export'); await p.click('[data-export="png"]'); }, /\.png$/);
    const svg = await p.download(async () => { await p.click('#btn-export'); await p.click('[data-export="svg"]'); }, /\.svg$/);
    check(readFileSync(svg, 'utf8').includes('<svg'), 'SVG file');
    const same = await p.count();
    for (const path of [saved, png, svg]) { // every file brings the diagram back
      await p.open(); await p.drop([path]);
      if (path !== saved) { await p.until(`document.querySelector('.modal')`, 'dialog'); await sleep(400); await p.click('.modal .btn-primary', 'Original-Diagramm übernehmen'); }
      await p.until(`/vertex="1"/.test(App.getXml())`, 'diagram from ' + path);
      const again = await p.count(); check(again.shapes === same.shapes && again.edges === same.edges, `${path}: ${JSON.stringify(again)}`);
    }
    return 'drawio, png and svg bring the diagram back';
  },

  async handover(cdp) {
    const received = [];
    const server = createServer((request, response) => {
      if (request.method === 'POST') { let body = ''; request.on('data', part => { body += part; }); request.on('end', () => { received.push(body); response.end(); }); return; }
      response.setHeader('Content-Type', 'text/html');
      response.end(`<script>addEventListener('message', event => fetch('/', { method: 'POST', body: typeof event.data === 'string' ? event.data : JSON.stringify(event.data) })); opener.postMessage('ready', '*');</script>`);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const target = `http://localhost:${server.address().port}`;
      const p = await person(cdp, single ? {} : { config: { drawioUrl: target, imprintUrl: 'impressum.html', privacyUrl: 'https://www.example.org/datenschutz' } });
      if (!single) { const links = await p.evaluate(`[...document.querySelectorAll('#site-links a')].filter(a => a.getClientRects().length).map(a => a.href)`); check(links.length === 2 && links[0] === base + '/impressum.html', 'imprint and privacy links: ' + links); }
      await p.type('#text-input', 'Start -> Ende'); await p.click('#btn-text'); await p.until(`/vertex="1"/.test(App.getXml())`, 'diagram'); await sleep(200);
      if (single) p.evaluate(`App.flow.openInDrawio({ base: '${target}' }).then(() => true)`); else await p.click('#btn-drawio');
      await p.until(`/an draw.io übergeben/.test(document.querySelector('#status').textContent)`, 'handover');
      for (let i = 0; i < 40 && !received.length; i++) await sleep(50);
      check(received.length === 1 && received[0].includes('Start') && received[0].includes('Ende'), `received ${received.length} messages`);
      await p.evaluate(`window.open = () => null, true`); await p.click('#btn-drawio');
      await p.until(`!document.querySelector('#flow-notice').hidden`, 'notice for blocked windows'); await p.shot('blocked');
      const saved = await p.download(() => p.click('#flow-notice button', 'Als Datei speichern'), /\.drawio$/); check(existsSync(saved), 'saved instead');
      if (single) return 'one message, blocked window';
      const off = await person(cdp, { config: { drawioUrl: false } }); await off.type('#text-input', 'Start -> Ende'); await off.click('#btn-text'); await sleep(400);
      check(!(await off.evaluate(`document.querySelector('#btn-drawio').getClientRects().length`)), 'switched off handover is visible');
      return 'one message, blocked window, switched off';
    } finally { server.close(); }
  },

  async errors(cdp) {
    const p = await person(cdp);
    for (const [name, content] of [['leer.drawio', ''], ['kaputt.drawio', '<mxfile><diagram>###</diagram></mxfile>'], ['kaputt.pdf', '%PDF-1.4 nichts'], ['kaputt.pptx', 'kein Archiv'], ['kaputt.png', 'kein Bild'], ['fremd.xyz', 'unbekannt']]) {
      await p.evaluate(`App.setStatus?.(''), document.querySelector('.status-close')?.click(), true`);
      await p.drop([file(name, content)]);
      const message = await p.until(`(document.querySelector('#status.is-error, #status.is-warning, #status[role=alert]')?.textContent || document.querySelector('.modal')?.textContent || '').trim()`, 'message for ' + name, 8000);
      check(!/undefined|\[object|null|TypeError|\b(the|could|cannot|failed|invalid|unexpected|image|source|not)\b/i.test(message), `${name}: "${message}"`);
      if (process.argv.includes('--messages')) console.log(`      ${name}: ${message}`);
      if (await p.evaluate(`!!document.querySelector('.modal')`)) { await sleep(400); await p.key('Escape'); await p.until(`!document.querySelector('.modal')`, 'closed dialog'); }
    }
    check((await p.count()).shapes === 0, 'broken file changed the diagram');
    for (const [reason, text, answer] of [['NotReadableError', 'Could not start video source', /Berechtigung/], ['NotAllowedError', 'Permission denied by system', /Berechtigung/], ['NotAllowedError', 'Permission denied', /abgebrochen/]]) {
      await p.evaluate(`navigator.mediaDevices.getDisplayMedia = () => Promise.reject(new DOMException('${text}', '${reason}')), document.querySelector('.status-close')?.click(), true`);
      await p.click('#btn-capture'); await p.until(`${answer}.test(document.querySelector('#status').textContent)`, 'message for ' + text);
    }
    await p.click('#btn-demo'); await p.until(`document.querySelector('.progress-steps')`, 'progress'); await p.click('button', 'Analyse abbrechen');
    await p.until(`/abgebrochen/.test(document.querySelector('#status').textContent)`, 'cancelled analysis');
    await p.click('#btn-demo'); await p.review(); await p.key('Escape'); await p.until(`!document.querySelector('.modal')`, 'closed review');
    return 'six broken files, refused capture, cancelled analysis';
  },

  async storage(cdp) {
    const p = await person(cdp, { path: '/index.html', offline: true });
    await p.type('#text-input', 'Morgen -> Abend'); await p.click('#btn-text'); await p.until(`/vertex="1"/.test(App.getXml())`, 'diagram'); await sleep(900);
    await p.open(); await p.until(`App.getXml().includes('Morgen')`, 'restored diagram');
    await p.click('#btn-new'); await sleep(400); await p.click('.modal .btn-danger, .modal .btn-primary'); await p.until(`!document.querySelector('#view-empty').hidden`, 'empty view'); await sleep(800);
    await p.open(); check(!(await p.xml() || '').includes('Morgen'), 'cleared diagram came back');
    if (single) { await p.click('#btn-demo'); await p.review(); return 'restored, cleared'; }
    // Offline start: the service worker holds the app and the text recognition
    await p.until(`navigator.serviceWorker.ready.then(r => !!r.active)`, 'service worker', 40000);
    await p.until(`caches.keys().then(async keys => { let n = 0; for (const key of keys) n += (await (await caches.open(key)).keys()).length; return n > 30; })`, 'offline copy', 60000);
    await p.open(); await p.until(`!!navigator.serviceWorker.controller`, 'controlled page');
    await p.send('Network.enable', {}); await p.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    await p.open(); await p.click('#btn-demo'); await p.review(); check(/^6 Formen/.test(await p.text('.review-summary')), 'recognition without network');
    return 'restored, cleared, started and recognised without network';
  },

  async keyboard(cdp) {
    const p = await person(cdp);
    const focus = () => p.evaluate(`(() => { const e = document.activeElement; return e.id || e.textContent.trim().slice(0, 30); })()`);
    const seen = []; for (let i = 0; i < 24; i++) { await p.key('Tab'); seen.push(await focus()); if (seen.at(-1) === 'btn-demo') break; }
    for (const id of ['btn-open', 'btn-save', 'btn-export', 'btn-language', 'btn-theme', 'btn-capture', 'text-input', 'btn-text', 'btn-demo']) check(seen.includes(id), `${id} cannot be reached with Tab: ${seen.join(', ')}`);
    const ring = await p.evaluate(`(() => { const s = getComputedStyle(document.activeElement); return s.outlineStyle !== 'none' && parseFloat(s.outlineWidth) > 0 || s.boxShadow !== 'none'; })()`); check(ring, 'focus is not visible');
    await p.key('Enter'); await p.review();
    for (let i = 0; i < 60; i++) { await p.key('Tab'); if (!(await p.evaluate(`!!document.activeElement.closest('.modal')`))) throw new Error('focus leaves the dialog'); }
    await p.key('Escape'); await p.until(`!document.querySelector('.modal')`, 'closed review'); check(await focus() === 'btn-demo', 'focus returns to ' + await focus()); await sleep(400);
    await p.type('#text-input', 'A -> B'); await p.key('Enter', MOD); await p.until(`/vertex="1"/.test(App.getXml())`, 'diagram'); await sleep(300);
    await p.evaluate(`document.querySelector('#view-canvas').focus(), true`); const zoom = async () => parseInt(await p.text('#view-zoom-level'), 10);
    const start = await zoom(); await p.key('+'); const more = await zoom(); await p.key('-'); await p.key('-'); const less = await zoom(); await p.key('0');
    check(more > start && less < more, `zoom ${start}, ${more}, ${less}`);
    await p.click('#btn-export'); await p.key('ArrowDown'); await p.key('Escape'); check(await focus() === 'btn-export', 'menu does not give the focus back');
    return `${seen.length} stops, dialog keeps the focus, zoom, menu`;
  },

  layout: cdp => layout(cdp, { themes: ['light', 'dark'] }),
  'layout-en': cdp => layout(cdp, { language: 'en', themes: ['light'] }),

  async language(cdp) {
    const p = await person(cdp), en = text => { check(ENGLISH[text], 'no English text for ' + text); return ENGLISH[text]; };
    // Everything readable on the page except for diagrams, typed text and the names of the languages
    const TEXTS = `(() => {
      const found = [], walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
      for (let node = walker.currentNode; node; node = walker.nextNode()) {
        const element = node.nodeType === 3 ? node.parentNode : node;
        if (element.closest('script, style, #view-canvas svg, #status, #language-menu [lang], .review-preview svg, .review-terminal, .recognition-overlay')) continue;
        if (node.nodeType === 3) { if (node.data.trim()) found.push(node.data.trim()); continue; }
        for (const name of ['title', 'aria-label', 'placeholder']) if (node.getAttribute(name)) found.push(node.getAttribute(name));
      }
      return found;
    })()`;
    const GERMAN = /[äöüß„]|\b(der|die|das|und|oder|nicht|wird|werden|kein|keine|mit|auf|aus|für|von|ist|eine?|Form(en)?|Bild|Datei|Verbindung(en)?|Vorlage|Ergebnis|Abbrechen|Speichern|Texte|Linien|Umfang|Strg|Umschalt)\b/;
    const english = async place => { const left = (await p.evaluate(TEXTS)).filter(text => GERMAN.test(text)); check(!left.length, `German in ${place}: ${left.slice(0, 4).join(' | ')}`); };
    const status = async place => { const text = await p.until(`document.querySelector('#status').textContent.trim()`, 'message: ' + place); check(!GERMAN.test(text) && !/undefined|\{\d\}/.test(text), `${place}: "${text}"`); return text; };
    const settled = () => sleep(400); // a new dialog accepts clicks after a moment
    const original = await p.evaluate(TEXTS);
    check(await p.evaluate(`document.documentElement.lang`) === 'de' && await p.text('#btn-language') === 'DE', 'the first visit is not German');

    // Change with the keyboard; diagram and history stay
    await p.type('#text-input', 'Start -> Ende'); await p.click('#btn-text'); await p.until(`/vertex="1"/.test(App.getXml())`, 'diagram'); await sleep(300);
    await p.evaluate(`document.querySelector('#btn-language').focus(), true`); await p.key('ArrowDown');
    check(await p.evaluate(`document.activeElement.lang + document.activeElement.getAttribute('aria-checked')`) === 'detrue', 'menu does not start at the current language');
    await p.shot('language-menu'); await p.key('ArrowDown'); await p.key('Enter'); await p.until(`document.documentElement.lang === 'en'`, 'change to English');
    check(await p.evaluate(`document.activeElement.id`) === 'btn-language', 'menu does not give the focus back'); check((await p.count()).shapes === 2, 'the change lost the diagram');
    check(await p.text('#view-summary') === '2 shapes, 1 connection', 'summary: ' + await p.text('#view-summary')); await english('main window');
    await p.key('z', MOD); await p.until(`!/vertex="1"/.test(App.getXml())`, 'undo after the change'); await english('empty view'); await p.shot('english');

    // Notations with their examples, feedback and errors
    await p.click('.text-examples summary');
    for (const id of await p.evaluate(`[...document.querySelectorAll('.text-example')].map(b => b.dataset.example)`)) {
      await p.click(`[data-example="${id}"]`); await status('example ' + id); await sleep(200); await english('feedback for ' + id);
      check(!GERMAN.test(await p.evaluate(`document.querySelector('#text-input').value`)), 'German example ' + id);
    }
    for (const text of ['gantt\n  title Plan', 'flowchart LR\n A --> B\n A --> B\n classDef x fill:red\n B -->\n lonely line', 'just some words that form no diagram at all, only a long sentence without any arrow', '@startgantt']) {
      await p.type('#text-input', text); await p.until(`!document.querySelector('#text-feedback').hidden`, 'feedback'); await english('feedback for ' + text.slice(0, 20));
    }
    await p.type('#text-input', 'Start -> End: go'); await p.click('#btn-text'); await p.until(`/vertex="1"/.test(App.getXml())`, 'diagram'); check(await status('text diagram') === 'Diagram created (Arrow notation): 2 shapes, 1 connection.', 'message for a text diagram');

    // Crop, insert dialog, recognition, review
    await p.evaluate(`App.showImageActions(App.demoDiagramCanvas(), { sourceLabel: 'example.png', sourceFrame: App.demoDiagramCanvas() }), true`); await settled(); await english('insert dialog');
    await p.click('button', en('Anderen Ausschnitt wählen')); await p.until(`document.querySelector('.crop-overlay')`, 'crop view'); await english('crop view'); await p.key('Escape'); await settled();
    await p.click('.modal button', en('In Formen umwandeln')); await p.until(`document.querySelector('.progress-steps')`, 'progress'); await english('progress'); await p.review(); await english('review'); await p.shot('review-english');
    const labels = await p.evaluate(`[...document.querySelectorAll('.review-row[data-role=shape] input[type=text]')].map(i => i.value).sort().join()`);
    check(labels === 'API Gateway,Browser,Catalog,Database,Orders,Web Shop', 'example was read as ' + labels);
    for (const mode of ['Vorlage', 'Ergebnis', 'Überlagern', 'Differenz', 'Vergleich']) { await p.click('.review-compare-mode', en(mode)); await english('view ' + mode); }
    await p.click('button', en('Verbindung ergänzen')); await english('new connection'); await p.click('button', en('Ergänzen beenden'));
    await p.click('.review-geometry-toggle input'); await english('edit positions'); await p.click('.review-geometry-toggle input');
    await p.click('.review-row[data-role=shape] .review-enabled'); await sleep(400); await english('deselected shape'); await p.until(READY, 'result');
    await p.key('Escape'); await p.until(`document.querySelectorAll('.modal').length > 1`, 'question'); await settled(); await english('question'); await p.click('button', en('Weiter prüfen')); await settled();
    await p.accept(en('Geprüfte Objekte übernehmen')); check(/^Inserted: \d+ shapes, \d+ connections/.test(await status('insertion')), 'message for an insertion');

    // Files, errors, dialogs, export menu
    await p.drop([file('second.drawio', DRAWIO)]); await p.until(`document.querySelector('.modal')`, 'question'); await settled(); await english('import dialog'); await p.click('.modal button', en('Einfügen')); await p.until(`!document.querySelector('.modal')`, 'closed question'); await status('import');
    for (const [name, content] of [['bad.drawio', '<mxfile><diagram>###</diagram></mxfile>'], ['bad.pdf', '%PDF-1.4 nothing'], ['bad.pptx', 'no archive'], ['bad.png', 'no picture'], ['other.xyz', 'unknown']]) {
      await p.evaluate(`document.querySelector('.status-close')?.click(), true`); await p.drop([file(name, content)]); await p.until(`document.querySelector('#status.is-error, #status.is-warning, .modal')`, 'message for ' + name, 8000);
      if (await p.evaluate(`!!document.querySelector('.modal')`)) { await settled(); await english('question for ' + name); await p.click('.modal button', en('Ersetzen')); await p.until(`document.querySelector('#status.is-error')`, 'message for ' + name); }
      await status(name);
    }
    await p.evaluate(`navigator.mediaDevices.getDisplayMedia = () => Promise.reject(new DOMException('Permission denied by system', 'NotAllowedError')), document.querySelector('.status-close')?.click(), true`);
    await p.click('#btn-capture'); check(/Screen Recording/.test(await status('refused capture')), 'message for a refused capture');
    await p.click('#btn-export'); await english('export menu'); await p.key('Escape'); await p.click('#btn-new'); await settled(); await english('new diagram');
    await p.click('.modal .btn-danger, .modal .btn-primary'); await p.until(`!document.querySelector('#view-empty').hidden`, 'empty view'); await p.evaluate(`document.querySelector('#text-input').value = '', true`);

    // The choice stays, links lead to the English manual, German comes back unchanged
    await p.open(); check(await p.text('#btn-new') === 'New' && await p.evaluate(`!('translating' in document.documentElement.dataset)`), 'the choice is forgotten');
    const links = await p.evaluate(`[...document.querySelectorAll('nav a, .help-link')].map(a => a.getAttribute('href')).join()`); check(links === 'manual.html,manual.html#erkennung', 'links to the manual: ' + links);
    await p.click('#btn-language'); await p.click('#language-menu [lang=de]'); await p.until(`document.documentElement.lang === 'de'`, 'change to German'); await sleep(300);
    const back = await p.evaluate(TEXTS), differs = original.findIndex((text, index) => text !== back[index]);
    check(differs < 0 && back.length === original.length, `German differs after the change: "${original[differs]}" and "${back[differs]}"`);
    await p.open('/index.html?storage=memory&lang=en'); check(await p.text('#btn-save') === 'Save', 'address with lang=en');
    return 'keyboard, diagram kept, notations, review, errors, dialogs, choice kept, back to German';
  },

  async options(cdp) {
    const p = await person(cdp, { before: SHARE('07-radial.png') });
    const choose = async (selector, value) => { await p.evaluate(`(() => { const s = document.querySelector(${JSON.stringify(selector)}); s.value = ${JSON.stringify(value)}; s.dispatchEvent(new Event('change', { bubbles: true })); return s.value; })()`); await sleep(150); };
    const summary = () => p.text('.review-summary');
    const whole = async () => { await p.until(`document.querySelector('.crop-overlay canvas')`, 'crop view'); await sleep(150); await p.click('button', 'Ganzes Bild übernehmen'); await p.until(`document.querySelector('.modal-takeover')`, 'takeover dialog'); await sleep(400); };
    // The shortcut starts the capture; uncertain objects can be left out at once
    await p.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'F', code: 'KeyF', windowsVirtualKeyCode: 70, modifiers: ALT | SHIFT }); await whole();
    await p.click('button', 'In Formen umwandeln'); await p.review(); await p.shot('uncertain');
    check(/unsicher/.test(await summary()), 'no uncertain object: ' + await summary());
    await p.click('.review-hide-uncertain'); await p.until(`!/unsicher/.test(document.querySelector('.review-summary').textContent)`, 'uncertain objects left out');
    // Back to the crop of the same picture
    await p.click('.modal-actions button', 'Erneut auswählen'); await p.until(`document.querySelector('.crop-overlay') || document.querySelector('.modal-confirm')`, 'way back');
    if (await p.evaluate(`!!document.querySelector('.modal-confirm')`)) await p.click('.modal-confirm .btn-danger');
    await whole(); await choose('.modal-takeover select', 'clean'); await p.click('button', 'In Formen umwandeln'); await p.review();
    check(await p.evaluate(`[...document.querySelectorAll('.review-group[data-group=check]')].length === 1 && !document.querySelector('.review-group[data-group=check] ~ .review-row .review-enabled').checked`), 'the tidy profile keeps uncertain objects');
    await p.click('.review-residual-toggle input'); await sleep(200); await p.accept();
    await p.until(`/id="residual-/.test(App.getXml())`, 'picture layer with the remaining details'); check(/Restdetails/.test(await p.text('#status')), 'status does not mention the layer');
    // Formatted text from the same capture
    const before = (await p.count()).shapes; await p.click('#btn-recrop'); await whole(); await p.click('button', 'Als formatierten Text einfügen');
    for (let i = 0; i < 200 && (await p.count()).shapes <= before; i++) await sleep(150); check((await p.count()).shapes > before, 'no text added');
    // The range of objects; form, source and a bend of a connection
    await p.drop([reference('02-cloud-icons.png')]); await p.until(`document.querySelector('.modal-takeover')`, 'takeover dialog'); await sleep(400);
    await p.click('button', 'In Formen umwandeln'); await p.review(); await p.shot('range'); const all = await summary();
    await p.click('.review-hypothesis', 'Hauptstruktur'); await p.until(`document.querySelector('.review-summary').textContent !== ${JSON.stringify(all)}`, 'smaller range');
    await p.click('.review-hypothesis', 'Vollständige Erkennung'); await p.until(`document.querySelector('.review-summary').textContent.startsWith(${JSON.stringify(all.split(', ')[0])})`, 'complete range');
    const shape = await p.evaluate(`document.querySelector('.review-row[data-role=shape] select').closest('.review-row').dataset.objectId`);
    await choose(`.review-row[data-object-id="${shape}"] select`, 'ellipse'); await p.until(`document.querySelector('.review-result ellipse')`, 'other form in the result');
    const edge = await p.evaluate(`document.querySelector('.review-row[data-role=edge]').dataset.objectId`);
    await choose(`.review-row[data-object-id="${edge}"] .review-terminal-source`, ''); check(await p.evaluate(`document.querySelector('.review-row[data-object-id="${edge}"] .review-terminal-source').value`) === '', 'open end');
    await p.click('.review-geometry-toggle'); await sleep(150);
    const points = () => p.evaluate(`document.querySelector('.recognition-overlay [data-object-id="${edge}"]').getAttribute('points').trim().split(/\\s+/).length`);
    const start = await points(), spot = await p.evaluate(`(() => { const e = document.querySelector('.recognition-overlay [data-object-id="${edge}"]'), q = e.getPointAtLength(e.getTotalLength() * 0.4).matrixTransform(e.getScreenCTM()); return [q.x, q.y]; })()`);
    await p.press(...spot); await p.press(...spot, { clickCount: 2 }); await sleep(150); check(await points() === start + 1, `bend added: ${start} to ${await points()} points`);
    await p.evaluate(`document.querySelector('.geometry-waypoint').focus(), true`); await p.key('ArrowRight', SHIFT); await p.evaluate(`document.querySelector('.geometry-waypoint').focus(), true`); await p.key('Delete'); check(await points() === start, 'bend removed');
    // Two quick clicks insert once
    const groups = (await p.count()).groups; await p.locate('button', 'Geprüfte Objekte übernehmen').then(async ({ x, y }) => { await p.press(x, y); await p.press(x, y, { clickCount: 2 }); });
    await p.until(`!document.querySelector('.modal')`, 'closed review'); await sleep(500); check((await p.count()).groups === groups + 1, 'inserted more than once');
    return 'shortcut, uncertain, crop again, tidy profile, remaining details, text, range, form, open end, bend';
  },

  async view(cdp) {
    const p = await person(cdp); await clipboardAllowed(cdp);
    const zoom = async () => parseInt(await p.text('#view-zoom-level'), 10), box = () => p.evaluate(`document.querySelector('#view-canvas svg').getAttribute('viewBox')`);
    await p.type('#text-input', 'A -> B: eins\nB -> C\nC -> D'); await p.click('#btn-text'); await p.until(`/vertex="1"/.test(App.getXml())`, 'diagram'); await sleep(300);
    const fit = await zoom(), whole = await box();
    await p.click('#btn-view-zoom-in'); check(await zoom() > fit, 'larger'); await p.click('#btn-view-zoom-out'); await p.click('#btn-view-zoom-out'); check(await zoom() < fit, 'smaller'); await p.click('#btn-view-fit'); await sleep(100); check(await box() === whole, 'fit');
    await p.wheel('#view-canvas', -240, 2); check(await zoom() > fit, 'wheel with Ctrl zooms'); const zoomed = await box();
    await p.wheel('#view-canvas', 120); check(await box() !== zoomed, 'wheel moves the view'); const moved = await box();
    const { x, y } = await p.locate('#view-canvas'); await p.drag([x, y], [x + 80, y + 40]); check(await box() !== moved, 'dragging moves the view'); await p.click('#btn-view-fit');
    await p.click('#btn-export'); await p.click('[data-export="copy-png"]'); await p.until(`/kopiert/i.test(document.querySelector('#status').textContent)`, 'copied picture');
    const image = await p.evaluate(`navigator.clipboard.read().then(async items => { const b = await createImageBitmap(await items[0].getType('image/png')); return [b.width, b.height]; })`); check(image[0] > 100 && image[1] > 100, 'copied picture is empty');
    const again = await p.download(() => p.click('#btn-save', null, { modifiers: SHIFT }), /\.drawio$/); check(existsSync(again), 'save as');
    await p.choose([file('tastatur.drawio', DRAWIO)], () => p.key('o', MOD)); await p.until(`document.querySelector('.modal')`, 'question'); await sleep(400); await p.click('.modal button', 'Ersetzen');
    await p.until(`App.getXml().includes('Kunde') && !App.getXml().includes('eins')`, 'replaced diagram'); check(await p.text('#doc-name-text') === 'tastatur.drawio', 'file name');
    await p.key('z', MOD); await sleep(200); check(await p.evaluate(`document.querySelector('#btn-view-undo').disabled`), 'undo reaches behind the opened file');
    return 'zoom, wheel, dragging, copied picture, save as, open with the keyboard, replace';
  },

  manual: cdp => manual(cdp, { path: '/anleitung.html', nothing: 'Keine Treffer', chapter: 'So liest', other: ['en', 'manual.html'] }),
  'manual-en': cdp => manual(cdp, { path: '/manual.html', nothing: 'No hits', chapter: 'How Dromedraft reads', other: ['de', 'anleitung.html'] }),
};

// ---------------------------------------------------------------------------
const wanted = Object.keys(scenarios).filter(name => !only || only.includes(name));
if (!wanted.length) { console.error('No such scenario. Available: ' + Object.keys(scenarios).join(', ')); process.exit(2); }
const LONG = ['layout-en', 'language', 'layout']; // the longest ones first
wanted.sort((a, b) => LONG.indexOf(b) - LONG.indexOf(a));
if (!single && !(await fetch(base + '/index.html').catch(() => null))?.ok) { console.error(`No application at ${base}. Start it with: python3 serve.py`); process.exit(2); }
let failed = 0; const queue = [...wanted], started = Date.now();
await Promise.all(Array.from({ length: Math.min(Number(arg('jobs', '4')), wanted.length) }, async () => {
  while (queue.length) {
    const name = queue.shift(), begin = Date.now();
    // Every scenario gets a browser of its own: clipboard, storage and downloads stay apart.
    const chrome = await launchChrome({ extraArgs: ['--disable-popup-blocking'] }), cdp = connect(chrome.endpoint); await cdp.ready;
    const trouble = []; cdp.on(({ method, params }) => { if (method === 'Runtime.exceptionThrown') trouble.push(params.exceptionDetails?.exception?.description?.split('\n')[0] || params.exceptionDetails?.text); });
    let timer;
    try {
      const note = await Promise.race([scenarios[name](cdp), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('took longer than two minutes')), 120000); })]);
      check(!trouble.length, 'error in the application: ' + trouble[0]);
      console.log(`PASS  ${name.padEnd(11)} ${((Date.now() - begin) / 1000).toFixed(0).padStart(3)} s  ${note}`);
    } catch (error) { await cdp.lastShot?.().catch(() => {}); failed++; console.log(`FAIL  ${name.padEnd(11)} ${((Date.now() - begin) / 1000).toFixed(0).padStart(3)} s  ${error.message}`); }
    clearTimeout(timer); chrome.close();
  }
}));
rmSync(work, { recursive: true, force: true });
console.log(`${wanted.length - failed}/${wanted.length} scenarios passed in ${((Date.now() - started) / 1000).toFixed(0)} s`);
process.exit(failed ? 1 : 0);

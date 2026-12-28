// Measures the recognition on drawn diagrams with known content: nodes, frames,
// connectors, directions and texts.
//   node tools/scenes.mjs --out DIR
//   node tools/scene-bench.mjs --dir DIR [--base URL] [--only name,name] [--scale F]
//     [--png DIR]   picture and result side by side
//     [--jobs N]    parallel Chromes (default 3)   [--out FILE]  all results as JSON
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { launchChrome, connect, openPage, sleep } from './cdp.mjs';

const arg = (name, fallback = '') => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };
const base = arg('base', 'http://localhost:8017'), png = arg('png');
if (!arg('dir')) { console.error('--dir is missing. Create pictures: node tools/scenes.mjs --out DIR'); process.exit(2); }
const dir = pathToFileURL(resolve(arg('dir')) + '/');
const truth = JSON.parse(readFileSync(new URL('truth.json', dir), 'utf8'));
const names = arg('only') ? arg('only').split(',') : Object.keys(truth);
const scale = Number(arg('scale', '1'));

const plain = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
const iou = (a, b) => {
  const x = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])), y = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  return x * y / ((a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - x * y || 1);
};

function score(name, r) {
  const t = truth[name], s = r.size[0] / t.size[0];
  const objects = r.shapes.map(o => ({ ...o, box: o.box.map(v => v / s) }));
  const match = (wanted, least) => {
    const out = {}, pairs = [];
    for (const [id, box] of Object.entries(wanted || {})) objects.forEach((o, k) => { const q = iou(box, o.box); if (q >= least) pairs.push([q, id, k]); });
    pairs.sort((a, b) => b[0] - a[0]);
    const used = new Set();
    for (const [, id, k] of pairs) if (!(id in out) && !used.has(k)) { out[id] = objects[k].id; used.add(k); }
    return out;
  };
  const nodes = match(t.nodes, 0.5), marks = match(t.marks, 0.45), frames = match(t.frames, 0.85);
  const known = { ...nodes, ...frames }, ids = new Set([...Object.values(known), ...Object.values(marks)]);
  const extra = objects.filter(o => !ids.has(o.id)).map(o => `${o.type}@${o.box.map(Math.round)}`);
  const left = r.edges.slice(), missing = [], wrong = [];
  let found = 0, directed = 0;
  for (const [a, b, way] of t.edges) {
    const A = a.split('|').map(x => known[x]).filter(Boolean), B = b.split('|').map(x => known[x]).filter(Boolean);
    const fits = left.map((e, i) => ({ e, i, same: A.includes(e.from) && B.includes(e.to), turned: B.includes(e.from) && A.includes(e.to) })).filter(x => x.same || x.turned);
    const dir = x => (way === '-' ? !x.e.end && !x.e.start : way === '<>' ? x.e.end && x.e.start : x.same ? x.e.end && !x.e.start : x.e.start && !x.e.end);
    const hit = fits.find(dir) || fits[0];
    if (!hit) { missing.push(`${a} ${way} ${b}`); continue; }
    found++; left.splice(hit.i, 1);
    if (dir(hit)) directed++; else wrong.push(`${a} ${way} ${b}`);
  }
  const all = [...r.shapes.map(o => o.label), ...r.edges.map(e => e.label), ...r.texts.map(x => x.label)].map(plain);
  const lost = t.texts.filter(x => !all.some(y => y.includes(plain(x))));
  const n = Object.keys(t.nodes).length, f = Object.keys(t.frames).length, m = Object.keys(t.marks || {}).length;
  return { name, ms: r.ms, nodes: `${Object.keys(nodes).length}/${n}`, frames: `${Object.keys(frames).length}/${f}`, marks: `${Object.keys(marks).length}/${m}`,
    edges: `${found}/${t.edges.length}`, directed: `${directed}/${t.edges.length}`, texts: `${t.texts.length - lost.length}/${t.texts.length}`, falseEdges: left.length, extra: extra.length, freeLines: r.free,
    detail: { nodes: Object.keys(t.nodes).filter(k => !nodes[k]), marks: Object.keys(t.marks || {}).filter(k => !marks[k]), frames: Object.keys(t.frames).filter(k => !frames[k]), missing, wrong, lost,
      falseEdges: left.map(e => { const nm = id => Object.keys({ ...known, ...marks }).find(k => ({ ...known, ...marks })[k] === id) || '?'; return `${nm(e.from)} > ${nm(e.to)}`; }), extra } };
}

const results = [], queue = names.slice();
await Promise.all(Array.from({ length: Math.min(Number(arg('jobs', '3')), names.length) }, async () => {
  const { endpoint, close } = await launchChrome({ watchdogMs: 540000 });
  const cdp = connect(endpoint); await cdp.ready;
  for (let name; (name = queue.shift());) results.push(await measure(name, cdp));
  close();
}));
async function measure(name, cdp) {
  const page = await openPage(cdp, `${base}/accuracy-bench.html?n=0`);
  await page.waitFor('window.__bench&&window.__bench.done', 30000, 200);
  const uri = 'data:image/png;base64,' + readFileSync(new URL(name + '.png', dir)).toString('base64');
  const r = await page.evaluate(`(async()=>{
    const {imageToShapes}=await import('./js/img2shapes.js');const {recognize}=await import('./js/ocr.js');
    const im=new Image();im.src=${JSON.stringify(uri)};await im.decode();
    const c=document.createElement('canvas');c.width=Math.round(im.width*${scale});c.height=Math.round(im.height*${scale});
    const g=c.getContext('2d');g.imageSmoothingQuality='high';g.drawImage(im,0,0,c.width,c.height);
    const t0=performance.now();const r=await imageToShapes(c,{ocr:recognize,origin:{x:0,y:0}});const ms=Math.round(performance.now()-t0);
    const k=r.scene.transform.scale, q=1600/Math.max(c.width,c.height)<1?1600/Math.max(c.width,c.height):1;
    window.__r=r;window.__c=c;window.__q=q;
    const box=b=>[b.x/q,b.y/q,(b.x+b.w)/q,(b.y+b.h)/q];
    return {ms,size:[c.width,c.height],free:r.stats.freeLines,stats:r.stats,
      shapes:r.scene.objects.filter(o=>o.role==='shape').map(o=>({id:o.id,type:o.shapeType,label:o.label,box:box(o.outputBox)})),
      texts:r.scene.objects.filter(o=>o.role==='text').map(o=>({label:o.label,box:box(o.outputBox),size:o.evidence.textStyle.fontSize})),
      edges:r.scene.objects.filter(o=>o.role==='edge').map(o=>({from:o.sourceId,to:o.targetId,label:o.label,start:!/startArrow=none/.test(o.xml)&&/startArrow=/.test(o.xml),end:!/endArrow=none/.test(o.xml)&&/endArrow=/.test(o.xml),size:+(o.xml.match(/fontSize=(\\d+)/)||[])[1]||null}))}})()`, { timeoutMs: 100000 });
  if (png) {
    await page.evaluate(`(async()=>{const {renderDiagram}=await import('./js/diagram-view.js');const {appendCells,emptyMxFile}=await import('./js/mxutil.js');const c=__c;
      document.body.innerHTML='<div id=v style="background:#fff;display:flex;gap:6px;width:1900px"><img style="width:940px;height:auto;align-self:start" src="'+c.toDataURL()+'"><div id=o style="width:940px;border:1px solid red"></div></div>';
      await renderDiagram(await appendCells(emptyMxFile(),__r.cells),document.getElementById('o'),null,{viewBox:{x:0,y:0,w:c.width*__q,h:c.height*__q,pad:0}});const v=document.querySelector('#o svg');v.style.width='100%';v.style.height='auto'})()`);
    await sleep(200);
    const h = await page.evaluate('document.getElementById("v").offsetHeight');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1910, height: h + 10, deviceScaleFactor: 1, mobile: false }, page.sessionId);
    const shot = await cdp.send('Page.captureScreenshot', { captureBeyondViewport: true, clip: { x: 0, y: 0, width: 1910, height: h + 10, scale: 1 } }, page.sessionId);
    writeFileSync(`${png}/${name}.png`, Buffer.from(shot.data, 'base64'));
  }
  await cdp.send('Target.closeTarget', { targetId: page.targetId }).catch(() => {});
  return score(name, r);
}
results.sort((a, b) => names.indexOf(a.name) - names.indexOf(b.name));
if (arg('out')) writeFileSync(arg('out'), JSON.stringify(results));
for (const { detail, ...row } of results) {
  console.log(Object.entries(row).map(([k, v]) => `${k} ${v}`).join('  '));
  for (const [k, v] of Object.entries(detail)) if (v.length && !process.argv.includes('--short')) console.log(`    ${k}: ${v.join(' | ')}`);
}
if (results.length > 3) {
  const sum = (list, k) => list.reduce((a, r) => { const [x, y] = String(r[k]).split('/').map(Number); return [a[0] + x, a[1] + (y || 0)]; }, [0, 0]);
  const line = (title, list) => console.log(title.padEnd(10), ['nodes', 'frames', 'edges', 'directed', 'texts'].map(k => { const [x, y] = sum(list, k); return `${k} ${y ? (100 * x / y).toFixed(1) : '-'}%`; }).join('  '), ` falseEdges ${sum(list, 'falseEdges')[0]}  extra ${sum(list, 'extra')[0]}  freeLines ${sum(list, 'freeLines')[0]}`);
  const groups = Object.groupBy(results, r => r.name.split('-')[0]);
  for (const [k, list] of Object.entries(groups)) line(k, list);
  line('total', results);
}
process.exit(0);

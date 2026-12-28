// Draws the diagrams of test/accuracy/diagram-scenes.js as PNG files with their
// known content (truth.json).
//   node tools/scenes.mjs --out DIR [--set a|b] [--only name,name]
import { mkdirSync, writeFileSync } from 'node:fs';
import { launchChrome, connect, openPage } from './cdp.mjs';
import { GRAPHS, LOOKS, build } from '../test/accuracy/diagram-scenes.js';

const arg = (name, fallback = '') => { const i = process.argv.indexOf('--' + name); return i < 0 ? fallback : process.argv[i + 1]; };

const dir = arg('out'); if (!dir) { console.error('--out DIR is missing'); process.exit(2); }
mkdirSync(dir, { recursive: true });
const set = GRAPHS[arg('set', 'a')], only = arg('only') ? arg('only').split(',') : null, truth = {};
const { endpoint, close } = await launchChrome({ watchdogMs: 110000 });
const cdp = connect(endpoint); await cdp.ready;
const page = await openPage(cdp, 'about:blank');
let i = 0;
for (const look of Object.keys(LOOKS)) for (const [g, graph] of Object.entries(set)) {
  const name = `${look}-${g}`, ratio = [1, 1.5, 2, 1.25][i++ % 4];
  if (only && !only.includes(name)) continue;
  const r = build(look, graph, i), z = v => v.map(x => Math.round(x * ratio * 10) / 10);
  const png = await page.evaluate(`(async()=>{const im=new Image();im.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(${JSON.stringify(r.svg)});await im.decode();const c=document.createElement('canvas');c.width=${Math.round(r.w * ratio)};c.height=${Math.round(r.h * ratio)};const g=c.getContext('2d');g.scale(${ratio},${ratio});g.drawImage(im,0,0);return c.toDataURL('image/png').split(',')[1]})()`);
  writeFileSync(`${dir}/${name}.png`, Buffer.from(png, 'base64'));
  const boxes = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, z(v)]));
  truth[name] = { size: [Math.round(r.w * ratio), Math.round(r.h * ratio)], nodes: boxes(r.truth.nodes), frames: boxes(r.truth.frames), edges: r.truth.edges, texts: [...new Set(r.truth.texts)] };
}
writeFileSync(`${dir}/truth.json`, JSON.stringify(truth));
close(); console.log(`${Object.keys(truth).length} pictures in ${dir}`); process.exit(0);

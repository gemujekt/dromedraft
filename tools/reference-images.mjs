// Draws the pictures of the reference test (test/fixtures/references). All of
// them are made here: six architecture diagrams from diagram-scenes.js and four
// drawings for the other kinds of pictures the recognition knows.
//   node tools/reference-images.mjs
import { writeFileSync } from 'node:fs';
import { launchChrome, connect, openPage } from './cdp.mjs';
import { GRAPHS, build } from '../test/accuracy/diagram-scenes.js';

const out = new URL('../test/fixtures/references/', import.meta.url);
const FONT = 'font-family="Arial, Helvetica, sans-serif"';
const text = (x, y, value, { size = 15, fill = '#1f2933', anchor = 'middle', bold = false } = {}) =>
  `<text x="${x}" y="${y + size * 0.35}" font-size="${size}" text-anchor="${anchor}" fill="${fill}"${bold ? ' font-weight="bold"' : ''}>${value}</text>`;
const svg = (w, h, body, bg = '#ffffff') => ({ w, h, svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" ${FONT}><rect width="${w}" height="${h}" fill="${bg}"/>${body}</svg>` });

function radial() {
  const cx = 450, cy = 430, inner = 130, outer = 380, gap = 0.012;
  const sectors = [['Strategy', '#245846'], ['Design', '#3f9470'], ['Develop', '#2f5d94'], ['Test', '#6b8fc0'], ['Release', '#a8772a'], ['Operate', '#c4573c'], ['Measure', '#8a5a83'], ['Learn', '#56544f']];
  const at = (r, a) => `${(cx + r * Math.cos(a)).toFixed(1)} ${(cy + r * Math.sin(a)).toFixed(1)}`;
  const body = sectors.map(([label, fill], i) => {
    const a0 = -Math.PI / 2 + i * Math.PI / 4 + gap, a1 = a0 + Math.PI / 4 - 2 * gap, m = (a0 + a1) / 2;
    return `<path d="M${at(inner, a0)}L${at(outer, a0)}A${outer} ${outer} 0 0 1 ${at(outer, a1)}L${at(inner, a1)}A${inner} ${inner} 0 0 0 ${at(inner, a0)}Z" fill="${fill}"/>`
      + text(cx + 262 * Math.cos(m), cy + 262 * Math.sin(m), label, { size: 25, fill: '#ffffff', bold: true });
  }).join('');
  return svg(900, 860, body + `<circle cx="${cx}" cy="${cy}" r="112" fill="#efeeea"/>` + text(cx, cy - 14, 'Product', { size: 27, bold: true }) + text(cx, cy + 20, 'Cycle', { size: 27, bold: true }));
}

function tiles() {
  const groups = [['Sales', '#dbe9e1', ['Leads', 'Quotes', 'Orders', 'Contracts', 'Renewals', 'Partners']], ['Finance', '#dde7f3', ['Ledger', 'Invoices', 'Payments', 'Taxes', 'Budget', 'Assets']],
    ['Supply', '#f6e7cc', ['Stock', 'Purchasing', 'Shipping', 'Returns', 'Suppliers', 'Quality']], ['People', '#f3dcd5', ['Hiring', 'Payroll', 'Training', 'Absence', 'Skills', 'Travel']]];
  let body = text(40, 38, 'Capability Map', { size: 26, anchor: 'start', bold: true });
  groups.forEach(([name, fill, items], g) => {
    const x = 40 + (g % 2) * 620, y = 76 + (g >> 1) * 372;
    body += `<rect x="${x}" y="${y}" width="600" height="352" fill="#ffffff" stroke="#8f8b80" stroke-width="1.5"/>` + text(x + 18, y + 26, name, { size: 19, anchor: 'start', bold: true });
    items.forEach((item, i) => { const tx = x + 18 + (i % 3) * 190, ty = y + 54 + (i / 3 | 0) * 146;
      body += `<rect x="${tx}" y="${ty}" width="176" height="130" fill="${fill}" stroke="#8f8b80"/>` + text(tx + 88, ty + 65, item, { size: 18 }); });
  });
  return svg(1300, 840, body);
}

function timeline() {
  const rows = [['Discovery', 0, 2, '#3d6ea8'], ['Architecture', 1, 3, '#3f9470'], ['Development', 3, 6, '#245846'], ['Testing', 5, 3, '#c4573c'], ['Migration', 7, 3, '#a8772a'], ['Rollout', 9, 3, '#8a5a83']];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'], x0 = 190, step = 86;
  let body = text(40, 40, 'Roadmap', { size: 26, anchor: 'start', bold: true }) + `<rect x="${x0}" y="78" width="${step * 12}" height="40" fill="#efeeea"/>`;
  months.forEach((m, i) => { body += text(x0 + step * (i + 0.5), 98, m, { size: 16, bold: true }); });
  rows.forEach(([name, from, length, fill], i) => { const y = 146 + i * 62;
    body += text(40, y + 20, name, { size: 17, anchor: 'start' }) + `<rect x="${x0 + from * step + 4}" y="${y}" width="${length * step - 8}" height="40" rx="6" fill="${fill}"/>` + text(x0 + (from + length / 2) * step, y + 20, `Phase ${i + 1}`, { size: 16, fill: '#ffffff', bold: true }); });
  return svg(1260, 540, body);
}

// Free outlines: the regions of a made-up country. Neighbours share their
// uneven border, a white gap separates them.
function regions() {
  let seed = 11; const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const cols = 7, rows = 5, shades = ['#245846', '#3f9470', '#7fb79c', '#a9cdb9', '#d9c48f', '#c99a4b'];
  const corner = Array.from({ length: rows + 1 }, (_, r) => Array.from({ length: cols + 1 }, (_, c) => [
    110 + c * 146 + (random() - 0.5) * 62 + Math.sin(r * 1.1) * 26, 70 + r * 140 + (random() - 0.5) * 54 + Math.sin(c * 0.9) * 30]));
  const borders = new Map();
  const border = (a, b) => { // the same uneven line for both neighbours
    const key = [a, b].sort().join('|');
    if (!borders.has(key)) borders.set(key, [1, 2, 3, 4, 5].map(k => [k / 6, (random() - 0.5) * 26]));
    const forward = key.startsWith(a), [p, q] = [a, b].map(id => { const [r, c] = id.split(',').map(Number); return corner[r][c]; });
    const length = Math.hypot(q[0] - p[0], q[1] - p[1]), list = borders.get(key).map(([t, off]) => forward ? [t, off] : [1 - t, -off]);
    if (!forward) list.reverse();
    return [p, ...list.map(([t, off]) => [p[0] + (q[0] - p[0]) * t - (q[1] - p[1]) / length * off, p[1] + (q[1] - p[1]) * t + (q[0] - p[0]) / length * off])];
  };
  const outside = new Set(['0,0', '0,1', '0,6', '1,6', '4,0', '4,5', '4,6']); let body = '';
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
    if (outside.has(`${r},${c}`)) continue;
    const ids = [[r, c], [r, c + 1], [r + 1, c + 1], [r + 1, c]].map(String), points = ids.flatMap((id, k) => border(id, ids[(k + 1) % 4]));
    body += `<path d="M${points.map(p => p.map(v => v.toFixed(1)).join(' ')).join('L')}Z" fill="${shades[(r * 5 + c * 2) % shades.length]}" stroke="#ffffff" stroke-width="5" stroke-linejoin="round"/>`;
  }
  return svg(1240, 860, body);
}

const PICTURES = {
  '01-c4-model': [build('c4', GRAPHS.a.cicd, 1), 1.75], '02-cloud-icons': [build('aws', GRAPHS.a.iot, 2), 1.25],
  '03-whiteboard': [build('sketch', GRAPHS.a.data, 3), 1.5], '04-flowchart': [build('mermaid', GRAPHS.b.claim, 4), 1.25],
  '05-dark-theme': [build('dark', GRAPHS.b.sso, 5), 1.6], '06-swimlanes': [build('drawio', GRAPHS.a.shop, 6), 1.5],
  '07-radial': [radial(), 1.3], '08-tiles': [tiles(), 1], '09-timeline': [timeline(), 1], '10-regions': [regions(), 1.2],
};
const { endpoint, close } = await launchChrome({ watchdogMs: 60000 });
const cdp = connect(endpoint); await cdp.ready;
const page = await openPage(cdp, 'about:blank');
for (const [name, [scene, scale]] of Object.entries(PICTURES)) {
  const png = await page.evaluate(`(async()=>{const im=new Image();im.src='data:image/svg+xml;charset=utf-8,'+encodeURIComponent(${JSON.stringify(scene.svg)});await im.decode();
    const c=document.createElement('canvas');c.width=${Math.round(scene.w * scale)};c.height=${Math.round(scene.h * scale)};c.getContext('2d').drawImage(im,0,0,c.width,c.height);return c.toDataURL('image/png').split(',')[1]})()`);
  writeFileSync(new URL(name + '.png', out), Buffer.from(png, 'base64'));
}
close(); console.log(`${Object.keys(PICTURES).length} pictures in test/fixtures/references`); process.exit(0);

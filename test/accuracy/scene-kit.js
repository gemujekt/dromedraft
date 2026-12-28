// scene-kit.js: scene model, SVG renderer, capture artifacts and evaluation
// against the known content for accuracy-bench.html. Runs in the browser only
// (DOMParser, canvas).

// ---------------------------------------------------------------------------
// Scene model helpers
// ---------------------------------------------------------------------------
// Node: {id,label,x,y,w,h,shape:'rect'|'ellipse'|'rhombus'|'cylinder',rounded,
//        fill,stroke,sw,fs,fc,bold,dashed,labelTop,ff}
// Edge: {from,to,label,via:[[x,y]],dashed,noArrow,both,head:'filled'|'open',
//        startHead:'diamond'|'filled'|'open'|null}
// Scene: {name,w,h,bg,nodes,edges,containers,texts,edgeColor,edgeWidth,
//         font,edgeLabelColor,edgeLabelSize,shadow}
export const P = {
  blue: ['#dae8fc', '#6c8ebf'], green: ['#d5e8d4', '#82b366'], orange: ['#ffe6cc', '#d79b00'],
  yellow: ['#fff2cc', '#d6b656'], red: ['#f8cecc', '#b85450'], purple: ['#e1d5e7', '#9673a6'],
  gray: ['#f5f5f5', '#666666'],
};
export const n = (id, label, x, y, w, h, o = {}) => ({ id, label, x, y, w, h, shape: 'rect', fill: '#ffffff', stroke: '#000000',
  sw: 1.5, fs: 14, fc: '#1a1a1a', bold: false, ...o });
export const pal = (key) => ({ fill: P[key][0], stroke: P[key][1] });
export const e = (from, to, o = {}) => ({ from, to, label: '', ...o });

// Expected arrowheads at the truth endpoints.
export function arrowSpec(ed) {
  if (ed.noArrow) return { atFrom: !!ed.startHead, atTo: false };
  if (ed.both) return { atFrom: true, atTo: true };
  return { atFrom: !!ed.startHead, atTo: true };
}

export const FONT = 'Helvetica, Arial, sans-serif';
const escXml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escAttr = s => escXml(s).replace(/"/g, '&quot;');
export const center = b => [b.x + b.w / 2, b.y + b.h / 2];

export function clip(node, [tx, ty]) {
  const [cx, cy] = center(node);
  const dx = tx - cx, dy = ty - cy;
  const a = node.w / 2, b = node.h / 2;
  let t;
  if (node.shape === 'ellipse') t = 1 / Math.sqrt((dx / a) ** 2 + (dy / b) ** 2);
  else if (node.shape === 'rhombus') t = 1 / (Math.abs(dx) / a + Math.abs(dy) / b);
  else t = Math.min(Math.abs(dx) > 1e-9 ? a / Math.abs(dx) : Infinity, Math.abs(dy) > 1e-9 ? b / Math.abs(dy) : Infinity);
  return [cx + dx * t, cy + dy * t];
}

function textSvg(label, cx, cy, fs, color, bold, anchor = 'middle', font = FONT) {
  const lines = label.split('\n');
  const lh = fs * 1.25;
  const y0 = cy - (lines.length - 1) * lh / 2;
  return lines.map((line, i) => `<text x="${cx}" y="${y0 + i * lh}" font-family="${escAttr(font)}" font-size="${i === 0 || lines.length === 1 ? fs : fs - 2}" `
    + `font-weight="${bold && i === 0 ? 700 : 400}" fill="${color}" text-anchor="${anchor}" dominant-baseline="central">${escXml(line)}</text>`).join('');
}

function nodeSvg(nd, scene) {
  const st = `fill="${nd.fill}" stroke="${nd.stroke}" stroke-width="${nd.stroke === 'none' ? 0 : nd.sw}"${nd.dashed ? ' stroke-dasharray="8 5"' : ''}`
    + (scene.shadow && !nd.labelTop ? ' filter="url(#sh)"' : '');
  const font = nd.ff || scene.font || FONT;
  let shape;
  if (nd.shape === 'ellipse') shape = `<ellipse cx="${nd.x + nd.w / 2}" cy="${nd.y + nd.h / 2}" rx="${nd.w / 2}" ry="${nd.h / 2}" ${st}/>`;
  else if (nd.shape === 'rhombus') shape = `<polygon points="${nd.x + nd.w / 2},${nd.y} ${nd.x + nd.w},${nd.y + nd.h / 2} ${nd.x + nd.w / 2},${nd.y + nd.h} ${nd.x},${nd.y + nd.h / 2}" ${st}/>`;
  else if (nd.shape === 'cylinder') {
    const ry = 12, { x, y, w, h } = nd;
    shape = `<path d="M${x},${y + ry} A${w / 2},${ry} 0 0 1 ${x + w},${y + ry} L${x + w},${y + h - ry} A${w / 2},${ry} 0 0 1 ${x},${y + h - ry} Z" ${st}/>`
      + `<path d="M${x},${y + ry} A${w / 2},${ry} 0 0 0 ${x + w},${y + ry}" fill="none" stroke="${nd.stroke}" stroke-width="${nd.sw}"/>`;
  } else shape = `<rect x="${nd.x}" y="${nd.y}" width="${nd.w}" height="${nd.h}" rx="${nd.rounded ? 10 : 0}" ${st}/>`;
  const [cx, cy] = center(nd);
  const text = nd.labelTop ? textSvg(nd.label, nd.x + 12, nd.y + 18, nd.fs, nd.fc, true, 'start', font)
    : textSvg(nd.label, cx, nd.shape === 'cylinder' ? cy + 6 : cy, nd.fs, nd.fc, nd.bold, 'middle', font);
  return shape + text;
}

export function edgePoints(scene, ed) {
  const byId = new Map([...(scene.nodes || []), ...(scene.containers || [])].map(x => [x.id, x]));
  const a = byId.get(ed.from), b = byId.get(ed.to);
  const via = ed.via || [];
  const first = via[0] || center(b), last = via[via.length - 1] || center(a);
  return [clip(a, first), ...via, clip(b, last)];
}

// Label anchor (scene units) of a truth edge: middle of its middle segment.
export function edgeLabelPos(scene, ed) {
  const pts = edgePoints(scene, ed);
  const mid = Math.floor((pts.length - 1) / 2);
  const [x0, y0] = pts[mid], [x1, y1] = pts[mid + 1];
  return [(x0 + x1) / 2, (y0 + y1) / 2];
}

const MARKER_IDS = { filled: 'ah', open: 'aho', diamond: 'ahd' };

function edgeSvg(scene, ed) {
  const color = scene.edgeColor || '#333333', width = scene.edgeWidth || 1.8;
  const pts = edgePoints(scene, ed);
  const endId = MARKER_IDS[ed.head || 'filled'];
  const startId = MARKER_IDS[ed.startHead || ed.head || 'filled'];
  const marker = ed.noArrow ? '' : ` marker-end="url(#${endId})"`;
  const start = ed.both || ed.startHead ? ` marker-start="url(#${startId})"` : '';
  let svg = `<polyline points="${pts.map(p => p.join(',')).join(' ')}" fill="none" stroke="${color}" stroke-width="${width}"${ed.dashed ? ' stroke-dasharray="7 5"' : ''}${marker}${start}/>`;
  if (ed.label) {
    const [mx, my] = edgeLabelPos(scene, ed);
    const lfs = scene.edgeLabelSize || 13;
    const tw = ed.label.length * 7.4 * (lfs / 13) + 10;
    const th = 22 * (lfs / 13);
    const lc = scene.edgeLabelColor || (scene.bg === '#1e1e1e' ? '#dddddd' : '#333333');
    svg += `<rect x="${mx - tw / 2}" y="${my - th / 2}" width="${tw}" height="${th}" fill="${scene.bg}"/>`
      + textSvg(ed.label, mx, my, lfs, lc, false, 'middle', scene.font || FONT);
  }
  return svg;
}

function markerDefs(scene) {
  const color = scene.edgeColor || '#333333';
  // Like draw.io, the head grows with the stroke width; otherwise a thick
  // line would cover a fixed-size head. Strokes up to 2.5 px are unchanged.
  const headSize = 7 * Math.max(1, (scene.edgeWidth || 1.8) / 2.5);
  let defs = `<marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="${headSize}" markerHeight="${headSize}" markerUnits="userSpaceOnUse" orient="auto-start-reverse">`
    + `<path d="M0,0 L10,5 L0,10 z" fill="${color}" transform="scale(1.4) translate(-3,-1.4)"/></marker>`;
  const used = new Set(scene.edges.flatMap(ed => [ed.head, ed.startHead]).filter(Boolean));
  if (used.has('open')) {
    defs += `<marker id="aho" viewBox="0 0 14 14" refX="13" refY="7" markerWidth="14" markerHeight="14" markerUnits="userSpaceOnUse" orient="auto-start-reverse">`
      + `<path d="M1,1 L13,7 L1,13" fill="none" stroke="${color}" stroke-width="1.6"/></marker>`;
  }
  if (used.has('diamond')) {
    defs += `<marker id="ahd" viewBox="0 0 20 10" refX="19" refY="5" markerWidth="20" markerHeight="10" markerUnits="userSpaceOnUse" orient="auto-start-reverse">`
      + `<path d="M1,5 L10,1 L19,5 L10,9 z" fill="${scene.bg}" stroke="${color}" stroke-width="1.4"/></marker>`;
  }
  if (scene.shadow) {
    defs += `<filter id="sh" x="-20%" y="-20%" width="140%" height="140%"><feDropShadow dx="2" dy="3" stdDeviation="2.5" flood-color="#000000" flood-opacity="0.28"/></filter>`;
  }
  return defs;
}

export function sceneSvg(scene) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${scene.w}" height="${scene.h}" viewBox="0 0 ${scene.w} ${scene.h}">`
    + `<defs>${markerDefs(scene)}</defs>`
    + `<rect width="100%" height="100%" fill="${scene.bg}"/>`
    + (scene.containers || []).map(c => nodeSvg(c, scene)).join('')
    + scene.edges.map(ed => edgeSvg(scene, ed)).join('')
    + scene.nodes.map(nd => nodeSvg(nd, scene)).join('')
    + (scene.texts || []).map(t => textSvg(t.label, t.x, t.y, t.fs, t.fc, t.bold, 'start', scene.font || FONT)).join('')
    + '</svg>';
}

export async function renderScene(scene, ratio = 2) {
  const url = URL.createObjectURL(new Blob([sceneSvg(scene)], { type: 'image/svg+xml' }));
  const img = new Image(); img.src = url; await img.decode();
  const canvas = document.createElement('canvas');
  canvas.width = scene.w * ratio; canvas.height = scene.h * ratio;
  canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
  URL.revokeObjectURL(url);
  return canvas;
}

// ---------------------------------------------------------------------------
// Capture artifacts (blur, JPEG round trip); shadows are rendered in SVG
// ---------------------------------------------------------------------------
export async function applyArtifacts(canvas, { blur = 0, jpeg = 0, ratio = 1 } = {}) {
  let out = canvas;
  if (blur > 0) {
    const c = document.createElement('canvas'); c.width = out.width; c.height = out.height;
    const g = c.getContext('2d');
    g.filter = `blur(${blur * ratio}px)`;
    g.drawImage(out, 0, 0);
    out = c;
  }
  if (jpeg > 0) {
    const blob = await new Promise(resolve => out.toBlob(resolve, 'image/jpeg', jpeg));
    const bitmap = await createImageBitmap(blob);
    const c = document.createElement('canvas'); c.width = out.width; c.height = out.height;
    c.getContext('2d').drawImage(bitmap, 0, 0);
    bitmap.close?.();
    out = c;
  }
  return out;
}

/** Renders a generated scene with its ratio and artifacts. */
/**
 * Real capture conditions around a rendered scene; the diagram keeps its
 * coordinates, so the same truth applies.
 *  border  window border and title edge     page  white page on a grey canvas
 *  grid    draw.io editor grid              small shared screen at 70 % size
 */
export function applyCapture(canvas, kind, { ratio = 1, bg = '#ffffff' } = {}) {
  if (!kind) return canvas;
  const W = canvas.width, H = canvas.height;
  const out = document.createElement('canvas'); out.width = W; out.height = H;
  const g = out.getContext('2d');
  if (kind === 'small') {
    const tiny = document.createElement('canvas'); tiny.width = Math.round(W * 0.7); tiny.height = Math.round(H * 0.7);
    const t = tiny.getContext('2d'); t.imageSmoothingQuality = 'high'; t.drawImage(canvas, 0, 0, tiny.width, tiny.height);
    g.imageSmoothingQuality = 'high'; g.drawImage(tiny, 0, 0, W, H);
    return out;
  }
  g.drawImage(canvas, 0, 0);
  if (kind === 'border') {
    g.strokeStyle = '#8e8e93'; g.lineWidth = 2 * ratio; g.strokeRect(0, 0, W, H);
  } else if (kind === 'page') {
    const m = 14 * ratio;
    g.fillStyle = /^#[0-6]/.test(bg) ? '#000000' : '#d4d6da';
    g.fillRect(0, 0, W, m); g.fillRect(0, H - m, W, m); g.fillRect(0, 0, m, H); g.fillRect(W - m, 0, m, H);
  } else if (kind === 'grid') {
    const dark = /^#[0-6]/.test(bg);
    // The editor draws its grid behind the shapes: only empty page shows it.
    const image = g.getImageData(0, 0, W, H), d = image.data;
    const rgb = [1, 3, 5].map(i => parseInt(bg.slice(i, i + 2), 16));
    const [minor, major] = dark ? [14, 24] : [-15, -31];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const gx = Math.floor(x / ratio), gy = Math.floor(y / ratio);
      if (gx % 10 && gy % 10) continue;
      const p = (y * W + x) * 4;
      if (Math.abs(d[p] - rgb[0]) + Math.abs(d[p + 1] - rgb[1]) + Math.abs(d[p + 2] - rgb[2]) > 9) continue;
      const shift = gx % 40 === 0 || gy % 40 === 0 ? major : minor;
      for (let k = 0; k < 3; k++) d[p + k] = Math.max(0, Math.min(255, rgb[k] + shift));
    }
    g.putImageData(image, 0, 0);
  }
  return out;
}

export async function renderBenchScene(scene) {
  const ratio = scene.ratio || 1;
  const canvas = await renderScene(scene, ratio);
  return applyArtifacts(canvas, { ...(scene.artifacts || {}), ratio });
}

// ---------------------------------------------------------------------------
// Evaluation against ground truth
// ---------------------------------------------------------------------------
const norm = s => String(s || '').toLowerCase().replace(/<br\s*\/?>/g, ' ').replace(/<[^>]+>/g, ' ')
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
  .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
function lev(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
export const sim = (a, b) => { a = norm(a); b = norm(b); if (!a && !b) return 1; return 1 - lev(a, b) / Math.max(a.length, b.length); };
const iou = (p, q) => {
  const ix = Math.max(0, Math.min(p.x + p.w, q.x + q.w) - Math.max(p.x, q.x));
  const iy = Math.max(0, Math.min(p.y + p.h, q.y + q.h) - Math.max(p.y, q.y));
  const inter = ix * iy; return inter / (p.w * p.h + q.w * q.h - inter);
};
const hex = s => { const m = /#([0-9a-f]{6})/i.exec(s || ''); return m ? [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16)) : null; };
const colorDist = (a, b) => { const x = hex(a), y = hex(b); return x && y ? Math.max(...x.map((v, i) => Math.abs(v - y[i]))) : Infinity; };
const styleOf = (s, k) => { const m = new RegExp('(?:^|;)' + k + '=([^;]*)').exec(s || ''); return m ? m[1] : null; };

export function parseCells(cellsXml) {
  const doc = new DOMParser().parseFromString('<r>' + cellsXml + '</r>', 'text/xml');
  const cells = [...doc.querySelectorAll('mxCell')];
  const byId = new Map(cells.map(c => [c.getAttribute('id'), c]));
  const abs = c => {
    const g = c.querySelector(':scope > mxGeometry'); if (!g) return null;
    let x = +g.getAttribute('x') || 0, y = +g.getAttribute('y') || 0;
    let p = byId.get(c.getAttribute('parent'));
    while (p && p.getAttribute('vertex') === '1') {
      const pg = p.querySelector(':scope > mxGeometry'); x += +pg?.getAttribute('x') || 0; y += +pg?.getAttribute('y') || 0;
      p = byId.get(p.getAttribute('parent'));
    }
    return { x, y, w: +g.getAttribute('width') || 0, h: +g.getAttribute('height') || 0 };
  };
  const vertices = [], edges = [], texts = [];
  for (const c of cells) {
    const style = c.getAttribute('style') || '';
    const id = c.getAttribute('id');
    if (c.getAttribute('vertex') === '1') {
      if (/^group$|(^|;)group(;|$)/.test(style) || id.startsWith('background')) continue;
      const box = abs(c); if (!box) continue;
      const item = { id, style, box, label: c.getAttribute('value') || '', parent: c.getAttribute('parent') };
      const isText = /(^|;)text(;|$)/.test(style) || (styleOf(style, 'fillColor') === 'none' && styleOf(style, 'strokeColor') === 'none');
      const edgeLabel = byId.get(item.parent)?.getAttribute('edge') === '1';
      if (edgeLabel) texts.push({ ...item, edgeParent: item.parent });
      else if (isText) texts.push(item); else vertices.push(item);
    } else if (c.getAttribute('edge') === '1') {
      edges.push({ id, style, source: c.getAttribute('source'), target: c.getAttribute('target'), label: c.getAttribute('value') || '' });
    }
  }
  return { vertices, edges, texts };
}

export function shapeKind(style) {
  if (/ellipse/.test(style)) return 'ellipse';
  if (/rhombus/.test(style)) return 'rhombus';
  if (/cylinder/.test(style)) return 'cylinder';
  return 'rect';
}

// Greedy IoU matching (>= 0.45) of truth nodes/containers to output vertices.
function matchVertices(scene, vertices) {
  const truthAll = [...scene.nodes.map(x => ({ ...x, kind: 'node' })), ...(scene.containers || []).map(x => ({ ...x, kind: 'container' }))];
  const pairs = [];
  for (const t of truthAll) for (const v of vertices) { const s = iou(t, v.box); if (s >= 0.45) pairs.push({ t, v, s }); }
  pairs.sort((a, b) => b.s - a.s);
  const tMatch = new Map(), vUsed = new Set();
  for (const p of pairs) if (!tMatch.has(p.t.id) && !vUsed.has(p.v.id)) { tMatch.set(p.t.id, p.v); vUsed.add(p.v.id); }
  const vToTruth = new Map([...tMatch].map(([tid, v]) => [v.id, tid]));
  return { tMatch, vToTruth };
}

const insideBox = (t, box) => { const [cx, cy] = center(box); return cx > t.x && cx < t.x + t.w && cy > t.y && cy < t.y + t.h; };

// Direction of an output edge relative to a truth edge.
function directionOk(te, hit, vToTruth) {
  const fwd = vToTruth.get(hit.source) === te.from;
  const endArrow = !/endArrow=none/.test(hit.style), startArrow = /startArrow=(?!none)/.test(hit.style);
  const want = arrowSpec(te);
  const atFrom = fwd ? startArrow : endArrow, atTo = fwd ? endArrow : startArrow;
  return atFrom === want.atFrom && atTo === want.atTo;
}

/**
 * Benchmark evaluation: raw counts per scene (summable across scenes).
 * Edges are matched one-to-one; an output edge is a true positive when both
 * ends sit on the matched shapes of a truth edge (either orientation).
 */
export function benchCounts(scene, cellsXml) {
  const { vertices, edges, texts } = parseCells(cellsXml);
  const { tMatch, vToTruth } = matchVertices(scene, vertices);
  const c = { N: scene.nodes.length, found: 0, shapeOk: 0, labelSum: 0, labelExact: 0, colorOk: 0, colorN: 0,
    E: scene.edges.length, out: edges.length, tp: 0, dirOk: 0, lblN: 0, lblOk: 0,
    C: (scene.containers || []).length, cFound: 0, extraV: 0, extraE: 0, extraT: 0, unbound: 0, effort: 0 };
  const issues = [];
  let effort = 0;
  const usedTexts = new Set();
  for (const t of scene.nodes) {
    const v = tMatch.get(t.id);
    if (!v) { effort += 2; issues.push(`Shape missing: ${t.label.replace(/\n/g, ' ')}`); continue; }
    c.found++;
    const inside = texts.filter(tx => !tx.edgeParent && insideBox(t, tx.box));
    inside.forEach(tx => usedTexts.add(tx.id));
    const label = [v.label, ...inside.map(x => x.label)].filter(Boolean).join(' ');
    const ls = sim(t.label, label);
    c.labelSum += ls;
    if (ls >= 0.95) c.labelExact++; else { effort++; issues.push(`Label: "${t.label.replace(/\n/g, ' ')}" -> "${norm(label)}"`); }
    if (shapeKind(v.style) === t.shape) c.shapeOk++;
    else { effort++; issues.push(`Shape type ${t.shape} -> ${shapeKind(v.style)}`); }
    const fillC = styleOf(v.style, 'fillColor'), strokeC = styleOf(v.style, 'strokeColor');
    if (t.fill !== 'none') { c.colorN++; if (colorDist(fillC, t.fill) <= 24) c.colorOk++; }
    c.colorN++;
    if (t.stroke !== 'none' ? colorDist(strokeC, t.stroke) <= 40
      : (!strokeC || strokeC === 'none' || colorDist(strokeC, t.fill) <= 30)) c.colorOk++;
  }
  for (const ct of scene.containers || []) {
    const v = tMatch.get(ct.id);
    if (v) c.cFound++; else { effort += 2; issues.push(`Container missing: ${ct.label}`); }
    texts.filter(tx => !tx.edgeParent && tx.box.y < ct.y + 40 && tx.box.x >= ct.x - 5 && tx.box.x < ct.x + ct.w
      && sim(ct.label, tx.label) >= 0.5).forEach(tx => usedTexts.add(tx.id));
  }
  // One-to-one edge matching.
  const usedEdges = new Set();
  for (const te of scene.edges) {
    const hit = edges.find(o => !usedEdges.has(o.id) && (() => {
      const s = vToTruth.get(o.source), t = vToTruth.get(o.target);
      return (s === te.from && t === te.to) || (s === te.to && t === te.from);
    })());
    if (hit) {
      usedEdges.add(hit.id); c.tp++;
      if (directionOk(te, hit, vToTruth)) c.dirOk++;
      else { effort++; issues.push(`Direction ${te.from}->${te.to}`); }
    } else { effort++; issues.push(`Edge missing ${te.from}->${te.to}`); }
    if (te.label) {
      c.lblN++;
      const [lx, ly] = edgeLabelPos(scene, te);
      const radius = Math.max(40, te.label.length * 4 + 20);
      // Accepted: label on the matched output edge, a label child of that
      // edge, or a free text near the truth label position.
      const own = texts.find(tx => !usedTexts.has(tx.id) && sim(te.label, tx.label) >= 0.8
        && (tx.edgeParent ? !!hit && tx.edgeParent === hit.id
          : Math.hypot(center(tx.box)[0] - lx, center(tx.box)[1] - ly) <= radius));
      if (own) usedTexts.add(own.id);
      const ok = (hit && sim(te.label, hit.label) >= 0.8) || !!own;
      if (ok) c.lblOk++; else { effort++; issues.push(`Edge text missing: ${te.label}`); }
    }
  }
  c.extraE = edges.filter(o => !usedEdges.has(o.id)).length;
  c.extraV = vertices.filter(v => !vToTruth.has(v.id)).length;
  // Stray texts: not inside a node/container title, not an edge label and not
  // similar to any truth text.
  const truthTexts = [...scene.nodes.map(x => x.label), ...scene.edges.map(x => x.label).filter(Boolean),
    ...(scene.containers || []).map(x => x.label), ...(scene.texts || []).map(x => x.label)];
  c.extraT = texts.filter(tx => !usedTexts.has(tx.id) && !tx.edgeParent && norm(tx.label)
    && !truthTexts.some(l => sim(l, tx.label) >= 0.5 || norm(l).includes(norm(tx.label)))).length;
  c.unbound = edges.filter(o => !vToTruth.has(o.source) || !vToTruth.has(o.target)).length;
  if (c.extraV + c.extraE + c.extraT) issues.push(`Extra: ${c.extraV} shapes, ${c.extraE} edges, ${c.extraT} texts`);
  effort += c.extraV + c.extraE + c.extraT;
  c.effort = effort;
  return { counts: c, issues };
}

/** Metrics from (summed) counts. */
export function metricsFromCounts(c, scenes = 1) {
  const r = (a, b) => (b ? a / b : null);
  const p = r(c.tp, c.out), rec = r(c.tp, c.E);
  return {
    nodeRecall: r(c.found, c.N), shapeAcc: r(c.shapeOk, c.found), labelAcc: r(c.labelSum, c.found),
    labelExact: r(c.labelExact, c.found), color: r(c.colorOk, c.colorN),
    edgeP: p ?? (c.E ? 0 : 1), edgeR: rec, edgeF1: p && rec ? 2 * p * rec / (p + rec) : 0,
    taken: r(c.taken, c.takeable),
    dir: r(c.dirOk, c.E), edgeLabels: r(c.lblOk, c.lblN), containers: r(c.cFound, c.C),
    extra: r(c.extraV + c.extraE + c.extraT, scenes), unbound: r(c.unbound, scenes),
    effort: r(c.effort, scenes), ms: r(c.ms || 0, scenes),
  };
}

export function sumCounts(list) {
  const s = {};
  for (const c of list) for (const [k, v] of Object.entries(c)) s[k] = (s[k] || 0) + v;
  return s;
}

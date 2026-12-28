// Symbols and dashed frames.
//
// Cloud and network diagrams consist of pictograms, not of boxes. Read as
// geometry, every pictogram falls apart into rhombi, line scraps and invented
// letters, and the dashed frames around them fuse with the connectors. This
// step runs before any other analysis: it finds pictograms and dashed frames,
// cuts them out of the working picture and hands them back as finished
// objects. What remains is lettering, plain nodes and connectors.
//
// All functions are pure and operate on plain arrays (testable without DOM).

import { flatBackgrounds, contrastMap } from './tracer.js';
import { peelZones, findSolidFrames, findFigures } from './areas.js';
import { clusterGlyphRows, glyphRunFromRow } from './glyphs.js';

const INK = 24;

const median = list => {
  if (!list.length) return 0;
  const s = list.slice().sort((a, b) => a - b);
  return s[s.length >> 1];
};
const tone = (px, i, c) => (Math.abs(px[i * 4] - c[0]) + Math.abs(px[i * 4 + 1] - c[1]) + Math.abs(px[i * 4 + 2] - c[2])) / 3;

/** Page colour plus the fills of large containers; bodies of nodes never count. */
function surfaces(px, W, H) {
  const all = flatBackgrounds(px, W, H, new Uint8Array(W * H), { minShare: 0.02, limit: 6 });
  return all.filter((c, k) => {
    if (k === 0) return true;
    // The largest connected patch of this colour must be container sized.
    const step = 3, w = Math.floor(W / step), h = Math.floor(H / step), seen = new Uint8Array(w * h);
    for (let s = 0; s < seen.length; s++) {
      if (seen[s] || tone(px, Math.floor(s / w) * step * W + (s % w) * step, c) > 6) continue;
      let x0 = w, x1 = 0, y0 = h, y1 = 0;
      const stack = [s]; seen[s] = 1;
      while (stack.length) {
        const i = stack.pop(), x = i % w, y = (i / w) | 0;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
          if (j < 0 || j >= seen.length || seen[j] || tone(px, Math.floor(j / w) * step * W + (j % w) * step, c) > 6) continue;
          seen[j] = 1; stack.push(j);
        }
      }
      if ((x1 - x0) * step > Math.max(180, W * 0.2) && (y1 - y0) * step > Math.max(130, H * 0.16)) return true;
    }
    return false;
  });
}

/** Connected components (8-neighbourhood) of a mask, optionally inside a box. */
function components(mask, W, H, box = { x0: 0, y0: 0, x1: W - 1, y1: H - 1 }) {
  const seen = new Uint8Array(W * H), out = [];
  for (let sy = box.y0; sy <= box.y1; sy++) for (let sx = box.x0; sx <= box.x1; sx++) {
    const s = sy * W + sx;
    if (seen[s] || !mask[s]) continue;
    const pixels = [s]; seen[s] = 1;
    let x0 = sx, x1 = sx, y0 = sy, y1 = sy;
    for (let k = 0; k < pixels.length; k++) {
      const x = pixels[k] % W, y = (pixels[k] / W) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < box.x0 || ny < box.y0 || nx > box.x1 || ny > box.y1) continue;
        const j = ny * W + nx;
        if (!seen[j] && mask[j]) { seen[j] = 1; pixels.push(j); }
      }
    }
    out.push({ pixels, x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1, area: pixels.length });
  }
  return out;
}

// --- dashed frames ------------------------------------------------------------

/** Rows (or columns) of regular short dashes: [{at, from, to, thickness, dash, gap}]. */
function dashedLines(ink, contrast, W, H, horizontal) {
  const n = horizontal ? H : W, m = horizontal ? W : H;
  const at = horizontal ? (k, j) => k * W + j : (k, j) => j * W + k;
  const found = [];
  const level = new Uint8Array(m);
  for (let k = 0; k < n; k++) {
    // Small dots blur into each other: a gap is what is clearly paler than
    // the dots right beside it, not only what is blank.
    let any = 0;
    for (let j = 0; j < m; j++) { level[j] = contrast[at(k, j)]; if (level[j] >= 18) any++; }
    if (any < 12) continue;
    const pale = j => {
      let left = 0, right = 0;
      for (let d = 1; d <= 5; d++) { left = Math.max(left, level[j - d] || 0); right = Math.max(right, level[j + d] || 0); }
      return level[j] < Math.min(left, right) * 0.74;
    };
    // Only ink that is thin across the line direction may be a dash.
    const thin = j => {
      if (!ink[at(k, j)] || pale(j)) return 0;
      let size = 1;
      for (let d = 1; d <= 7 && k - d >= 0 && ink[at(k - d, j)]; d++) size++;
      for (let d = 1; d <= 7 && k + d < n && ink[at(k + d, j)]; d++) size++;
      return size <= 6 ? size : 0;
    };
    let runs = [], start = -1, thick = 0;
    const chains = [];
    const flush = () => {
      if (runs.length >= 3) chains.push(runs);
      runs = [];
    };
    for (let j = 0; j <= m; j++) {
      const t = j < m ? thin(j) : 0;
      if (t) { if (start < 0) { start = j; thick = 0; } thick = Math.max(thick, t); continue; }
      if (start < 0) continue;
      const run = { from: start, to: j - 1, thick };
      start = -1;
      if (run.to - run.from + 1 > 30) { flush(); continue; }
      if (runs.length && run.from - runs.at(-1).to - 1 > 14) flush();
      runs.push(run);
    }
    flush();
    for (let chain of chains) {
      const near = (v, mid, slack) => Math.abs(v - mid) <= Math.max(1.5, mid * slack);
      const size = r => r.to - r.from + 1;
      // Lettering and crossings at the ends of a chain do not belong to it.
      // The typical dash is weighted by length: scraps are short.
      let dash = 0, gap = 0;
      for (;;) {
        dash = median(chain.flatMap(r => Array(size(r)).fill(size(r))));
        gap = median(chain.slice(1).map((r, i) => r.from - chain[i].to - 1));
        const odd = (r, space) => !near(size(r), dash, 0.45) || !near(space, gap, 0.6);
        if (chain.length < 4) break;
        if (odd(chain[0], chain[1].from - chain[0].to - 1)) { chain = chain.slice(1); continue; }
        if (odd(chain.at(-1), chain.at(-1).from - chain.at(-2).to - 1)) { chain = chain.slice(0, -1); continue; }
        break;
      }
      if (chain.length < (dash >= 11 ? 3 : dash >= 8 ? 4 : 6)) continue;
      const gaps = chain.slice(1).map((r, i) => r.from - chain[i].to - 1);
      const share = (list, mid, slack) => list.filter(v => near(v, mid, slack)).length / list.length;
      if (share(chain.map(size), dash, 0.4) < 0.72 || share(gaps, gap, 0.45) < 0.72) continue;
      const from = chain[0].from, to = chain.at(-1).to;
      if (to - from < 36) continue;
      found.push({ at: k, from, to, dash, gap, thickness: median(chain.map(r => r.thick)), hits: chain.reduce((sum, r) => sum + size(r), 0) });
    }
  }
  // The strokes of one line show up in neighbouring rows: keep the fullest.
  found.sort((a, b) => b.hits - a.hits);
  const lines = [];
  for (const line of found) {
    if (lines.some(o => Math.abs(o.at - line.at) <= 4 && Math.min(o.to, line.to) - Math.max(o.from, line.from) > 0)) continue;
    lines.push(line);
  }
  // Captions, symbols and crossing connectors interrupt a line.
  lines.sort((a, b) => a.from - b.from);
  const pieces = lines.map(l => ({ ...l }));
  for (let i = 0; i < lines.length; i++) for (let j = i + 1; j < lines.length; j++) {
    const a = lines[i], b = lines[j];
    if (Math.abs(a.at - b.at) > 1.5 || b.from - a.to > 45 || b.from < a.to - 4) continue;
    if (Math.abs(a.dash - b.dash) > Math.max(3, a.dash * 0.5)) continue;
    a.to = Math.max(a.to, b.to); a.hits += b.hits; a.joined = true; lines.splice(j, 1); j = i;
  }
  return [...lines, ...pieces.filter(p => lines.some(l => l.joined && Math.abs(l.at - p.at) <= 1.5 && l.from <= p.from && l.to >= p.to))];
}

/** Closed rectangles spelled out by dashed lines. */
export function findDashedFrames(px, W, H, contrast, page = [255, 255, 255]) {
  const ink = new Uint8Array(W * H);
  for (let i = 0; i < ink.length; i++) if (contrast[i] >= 18) ink[i] = 1;
  const rows = dashedLines(ink, contrast, W, H, true), columns = dashedLines(ink, contrast, W, H, false);
  const color = (line, horizontal) => {
    if (line.color) return line.color;
    const picks = [];
    for (let j = line.from; j <= line.to; j++) for (let d = -1; d <= 1; d++) {
      const i = horizontal ? (line.at + d) * W + j : j * W + line.at + d;
      if (contrast[i] >= 18) picks.push(i);
    }
    picks.sort((a, b) => contrast[b] - contrast[a]);
    const top = picks.slice(Math.floor(picks.length * 0.05), Math.max(3, Math.ceil(picks.length * 0.4)));
    line.color = [0, 1, 2].map(k => median(top.map(i => px[i * 4 + k])));
    return line.color;
  };
  // Anti-aliasing makes the sides of one frame differently pale. What they
  // share is the direction in which their colour leaves the page colour.
  const same = (a, b) => {
    const u = a.map((v, k) => v - page[k]), v = b.map((w, k) => w - page[k]);
    const m = Math.hypot(...u), n = Math.hypot(...v);
    return (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (m * n || 1) > 0.945 && Math.min(m, n) > Math.max(m, n) * 0.25;
  };
  const EDGE = 5, OVER = 24;
  const cover = (line, from, to) => (Math.min(line.to, to) - Math.max(line.from, from)) / (to - from)
    - (Math.max(0, from - line.from) + Math.max(0, line.to - to)) / 120;
  // Frames stand in a row: their sides line up, and the space between them passes
  // for the gap of a dash. Two lines that end there show where one frame ends
  // and the next begins.
  const apart = (lines, crossing, horizontal) => {
    for (const line of lines.slice()) {
      const ends = crossing.filter(c => (Math.abs(c.from - line.at) <= 14 || Math.abs(c.to - line.at) <= 14) && c.at > line.from + 30 && c.at < line.to - 30).sort((a, b) => a.at - b.at);
      let from = line.from;
      for (let i = 1; i < ends.length; i++) {
        const a = ends[i - 1].at, b = ends[i].at;
        if (b - a < 5 || b - a > 40 || Math.abs(ends[i].from - ends[i - 1].from) > 14 || Math.abs(ends[i].to - ends[i - 1].to) > 14) continue;
        let hits = 0;
        for (let j = a + 2; j <= b - 2; j++) if (ink[horizontal ? line.at * W + j : j * W + line.at]) hits++;
        if (hits > (b - a - 3) * 0.3) continue;
        lines.push({ ...line, from, to: a, color: null });
        from = b;
      }
      if (from > line.from) lines.push({ ...line, from, color: null });
    }
  };
  apart(columns, rows.slice(), false);
  apart(rows, columns.slice(), true);
  const candidates = [];
  for (const top of rows) for (const bottom of rows) {
    if (bottom.at - top.at < 36 || !same(color(top, true), color(bottom, true))) continue;
    const wide = Math.min(top.to, bottom.to) - Math.max(top.from, bottom.from);
    if (wide < 36) continue;
    const sides = columns.filter(c => c.from >= top.at - OVER && c.to <= bottom.at + OVER && same(color(c, false), color(top, true)));
    // A frame may be cut off by the picture edge: one side is missing there.
    const lefts = sides.slice(), rights = sides.slice();
    if (top.from <= EDGE && bottom.from <= EDGE) lefts.push({ at: 0, from: top.at, to: bottom.at, virtual: true });
    if (top.to >= W - 1 - EDGE && bottom.to >= W - 1 - EDGE) rights.push({ at: W - 1, from: top.at, to: bottom.at, virtual: true });
    for (const left of lefts) for (const right of rights) {
      if (right.at - left.at < 36 || (left.virtual && right.virtual)) continue;
      if (top.from < left.at - OVER || bottom.from < left.at - OVER || top.to > right.at + OVER || bottom.to > right.at + OVER) continue;
      const share = [cover(top, left.at, right.at), cover(bottom, left.at, right.at), cover(left, top.at, bottom.at), cover(right, top.at, bottom.at)];
      const sum = share.reduce((a, b) => a + Math.min(1, b), 0);
      if (Math.min(...share) < 0.5 || sum < 3.1) continue;
      candidates.push({ x0: left.at, y0: top.at, x1: right.at, y1: bottom.at, sum, parts: [top, bottom, left, right] });
    }
  }
  candidates.sort((a, b) => b.sum - a.sum);
  const used = new Set(), frames = [];
  for (const c of candidates) {
    // Pieces of one joined line may serve several frames, one stretch only one.
    if (c.parts.some(p => used.has(p)) || frames.some(f => Math.abs(f.x0 - c.x0) + Math.abs(f.x1 - c.x1) + Math.abs(f.y0 - c.y0) + Math.abs(f.y1 - c.y1) < 40)) continue;
    c.parts.forEach(p => { if (!p.virtual) used.add(p); });
    const real = c.parts.filter(p => !p.virtual);
    frames.push({ x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, color: real.map(p => color(p, p === c.parts[0] || p === c.parts[1])).sort((a, b) => Math.hypot(...b.map((v, k) => v - page[k])) - Math.hypot(...a.map((v, k) => v - page[k])))[0],
      thickness: median(real.map(p => p.thickness)), dash: median(real.map(p => p.dash)), gap: median(real.map(p => p.gap)) });
  }
  return frames;
}

/** Removes a frame outline; everything of another colour (crossing connectors) stays. */
function eraseFrame(px, W, H, frame, contrast, page) {
  const reach = Math.ceil(frame.thickness / 2) + 2, c = frame.color;
  const clean = (x, y, nx, ny) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return;
    const i = y * W + x;
    if (!contrast[i]) return;
    // Surface right beside the outline, on the side that carries no ink.
    let base = page;
    for (const side of [1, -1]) {
      const qx = x + nx * side * (reach + 3), qy = y + ny * side * (reach + 3);
      if (qx < 0 || qy < 0 || qx >= W || qy >= H) continue;
      const q = qy * W + qx;
      if (contrast[q] < 6) { base = [px[q * 4], px[q * 4 + 1], px[q * 4 + 2]]; break; }
    }
    const d = [c[0] - base[0], c[1] - base[1], c[2] - base[2]], d2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2] || 1;
    const v = [px[i * 4] - base[0], px[i * 4 + 1] - base[1], px[i * 4 + 2] - base[2]];
    const t = Math.max(0, Math.min(1.7, (v[0] * d[0] + v[1] * d[1] + v[2] * d[2]) / d2));
    if ((Math.abs(v[0] - d[0] * t) + Math.abs(v[1] - d[1] * t) + Math.abs(v[2] - d[2] * t)) / 3 > 27) return;
    for (let k = 0; k < 3; k++) px[i * 4 + k] = base[k];
    contrast[i] = 0;
  };
  // Lettering that touches the outline is taller than the outline is thick.
  const thin = (x, y, nx, ny) => {
    let size = 0, start = null;
    for (let d = -2; d <= 2 && start === null; d++) {
      const i = (y + ny * d) * W + x + nx * d;
      if (i >= 0 && i < contrast.length && contrast[i] >= INK) start = d;
    }
    if (start === null) return true;
    for (const step of [1, -1]) for (let d = start + (step > 0 ? 0 : -1); Math.abs(d) <= 12; d += step) {
      const qx = x + nx * d, qy = y + ny * d;
      if (qx < 0 || qy < 0 || qx >= W || qy >= H || contrast[qy * W + qx] < INK) break;
      size++;
    }
    return size <= frame.thickness + 3;
  };
  // Connectors that cross the outline continue on the other side.
  const crossings = [];
  const look = (x, y, nx, ny) => {
    const p = [x - nx * (reach + 1), y - ny * (reach + 1)];
    if (p[0] < 0 || p[1] < 0 || p[0] >= W || p[1] >= H) return;
    const i = p[1] * W + p[0];
    if (contrast[i] < INK) return;
    for (const slip of [0, 1, -1, 2, -2, 3, -3]) {
      const q = [x + nx * (reach + 1) + ny * slip, y + ny * (reach + 1) + nx * slip];
      if (q[0] < 0 || q[1] < 0 || q[0] >= W || q[1] >= H) continue;
      const j = q[1] * W + q[0];
      if (contrast[j] < INK || (Math.abs(px[i * 4] - px[j * 4]) + Math.abs(px[i * 4 + 1] - px[j * 4 + 1]) + Math.abs(px[i * 4 + 2] - px[j * 4 + 2])) / 3 > 34) continue;
      crossings.push([p, q, [px[i * 4], px[i * 4 + 1], px[i * 4 + 2]], contrast[i]]);
      return;
    }
  };
  for (const y0 of [frame.y0, frame.y1]) for (let x = frame.x0 + reach + 3; x < frame.x1 - reach - 3; x++) look(x, y0, 0, 1);
  for (const x0 of [frame.x0, frame.x1]) for (let y = frame.y0 + reach + 3; y < frame.y1 - reach - 3; y++) look(x0, y, 1, 0);
  for (const y0 of [frame.y0, frame.y1]) for (let x = frame.x0 - reach; x <= frame.x1 + reach; x++) {
    if (x < frame.x0 + reach || x > frame.x1 - reach || thin(x, y0, 0, 1)) for (let d = -reach; d <= reach; d++) clean(x, y0 + d, 0, 1);
  }
  for (const x0 of [frame.x0, frame.x1]) for (let y = frame.y0 - reach; y <= frame.y1 + reach; y++) {
    if (y < frame.y0 + reach || y > frame.y1 - reach || thin(x0, y, 1, 0)) for (let d = -reach; d <= reach; d++) clean(x0 + d, y, 1, 0);
  }
  // Rounded corners leave the straight sides.
  if (frame.radius) for (const [cx, sx] of [[frame.x0, 1], [frame.x1, -1]]) for (const [cy, sy] of [[frame.y0, 1], [frame.y1, -1]]) {
    for (let a = 0; a <= frame.radius + 3; a++) for (let b = 0; b <= frame.radius + 3; b++) clean(cx + sx * a, cy + sy * b, 0, 1);
  }
  for (const [p, q, rgb, level] of crossings) for (let k = 0; k <= 2 * reach + 2; k++) {
    const t = k / (2 * reach + 2), at = Math.round(p[1] + (q[1] - p[1]) * t) * W + Math.round(p[0] + (q[0] - p[0]) * t);
    if (contrast[at] >= level * 0.8) continue;
    for (let c2 = 0; c2 < 3; c2++) px[at * 4 + c2] = rgb[c2];
    contrast[at] = level;
  }
}

/** Closed loops of small dots (dotted ellipses). */
function findDottedEllipses(px, W, H, contrast) {
  const ink = new Uint8Array(W * H);
  for (let i = 0; i < ink.length; i++) if (contrast[i] >= 18) ink[i] = 1;
  const dots = components(ink, W, H).filter(c => c.w <= 6 && c.h <= 6 && c.area <= 26)
    .map(c => ({ x: (c.x0 + c.x1) / 2, y: (c.y0 + c.y1) / 2, c, seen: false }));
  const out = [];
  if (dots.length > 6000) return out;
  for (const start of dots) {
    if (start.seen) continue;
    const chain = [start]; start.seen = true;
    for (let k = 0; k < chain.length; k++) for (const d of dots) {
      if (!d.seen && Math.hypot(d.x - chain[k].x, d.y - chain[k].y) <= 16) { d.seen = true; chain.push(d); }
    }
    if (chain.length < 16) continue;
    const x0 = Math.min(...chain.map(d => d.x)), x1 = Math.max(...chain.map(d => d.x));
    const y0 = Math.min(...chain.map(d => d.y)), y1 = Math.max(...chain.map(d => d.y));
    if (x1 - x0 < 40 || y1 - y0 < 24) continue;
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, rx = (x1 - x0) / 2, ry = (y1 - y0) / 2;
    const on = chain.filter(d => Math.abs(Math.hypot((d.x - cx) / rx, (d.y - cy) / ry) - 1) < 0.1);
    const parts = new Set(on.map(d => Math.floor((Math.atan2((d.y - cy) / ry, (d.x - cx) / rx) / Math.PI + 1) * 6) % 12));
    if (on.length < chain.length * 0.8 || parts.size < 10) continue;
    const picks = on.flatMap(d => d.c.pixels).sort((a, b) => contrast[b] - contrast[a]);
    const top = picks.slice(0, Math.max(3, picks.length >> 2));
    out.push({ x0: Math.round(x0), y0: Math.round(y0), x1: Math.round(x1), y1: Math.round(y1),
      color: [0, 1, 2].map(k => median(top.map(i => px[i * 4 + k]))), thickness: 1, pixels: on.flatMap(d => d.c.pixels) });
  }
  return out;
}

// --- symbols --------------------------------------------------------------------

/** Share of the convex hull that a silhouette fills (rows of [min, max]). */
function solidity(rows, area) {
  const points = [];
  rows.forEach((r, y) => { if (r) points.push([r[0], y], [r[1] + 1, y], [r[0], y + 1], [r[1] + 1, y + 1]); });
  const hull = hullOf(points);
  let twice = 0;
  for (let i = 0; i < hull.length; i++) {
    const a = hull[i], b = hull[(i + 1) % hull.length];
    twice += a[0] * b[1] - a[1] * b[0];
  }
  return area / Math.max(1, Math.abs(twice) / 2);
}

/**
 * Decide whether a compact piece of ink is a pictogram. Plain nodes are flat
 * bodies (or outlines) that carry lettering; a pictogram carries a drawing,
 * several colours or an outline no primitive has.
 */
function classify(piece, px, W, H, T, page, painted = false, captioned = false) {
  const x0 = piece.x0 - 1, y0 = piece.y0 - 1, w = piece.w + 2, h = piece.h + 2;
  const own = new Uint8Array(w * h);
  for (const i of piece.pixels) own[(((i / W) | 0) - y0) * w + (i % W) - x0] = 1;
  // Silhouette: everything the outside cannot reach.
  const outside = new Uint8Array(w * h), stack = [0];
  outside[0] = 1;
  while (stack.length) {
    const i = stack.pop(), x = i % w;
    for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) {
      if (j >= 0 && j < outside.length && !outside[j] && !own[j]) { outside[j] = 1; stack.push(j); }
    }
  }
  const rows = Array.from({ length: h }, () => null);
  let area = 0, border = 0;
  for (let i = 0; i < outside.length; i++) if (!outside[i]) {
    area++;
    for (const j of [i - 1, i + 1, i - w, i + w]) if (outside[j]) border++;
    const x = i % w, y = (i / w) | 0;
    if (!rows[y]) rows[y] = [x, x]; else rows[y][1] = x;
  }
  const shape = { silhouette: outside, x0, y0, w, h, area, solid: solidity(rows, area) };
  // Primitives cross every row and column once; groups of figures do not.
  shape.vivid = false;
  const jagged = border / (2 * (piece.w + piece.h)) > 1.14;
  // Plain dark scraps are lettering or connectors; a mark is coloured or large.
  const around = [0, 1, 2].map(k => px[(Math.max(0, y0) * W + Math.max(0, x0)) * 4 + k]);
  const strong = piece.pixels.slice().sort((a, b) => tone(px, b, around) - tone(px, a, around)).slice(0, Math.max(4, Math.floor(piece.pixels.length * 0.35)));
  const vivid = median(strong.map(i => Math.max(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]) - Math.min(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]))) > 62;
  shape.vivid = vivid;
  if (!vivid && Math.min(piece.w, piece.h) < T * 1.8) return null;
  const markable = (vivid && piece.w <= piece.h * 1.9 && Math.max(piece.w, piece.h) >= T * 1.45) || Math.min(piece.w, piece.h) >= T * 1.8;
  if (painted && shape.solid < 0.84) return { ...shape, mark: true, overlay: true };
  if (shape.solid < 0.44 && !(piece.parts >= 3)) return null;
  // Drop shadows and pieces of an outline are thin crescents.
  if (shape.solid < 0.55 && (!vivid || Math.min(piece.w, piece.h) > T * 1.9) && !painted) return null;
  const density = area / (piece.w * piece.h);
  if (density < 0.22) return null;

  const inner = [];
  for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
    const i = y * w + x;
    if (outside[i] || outside[i - 2] || outside[i + 2] || outside[i - 2 * w] || outside[i + 2 * w]) continue;
    inner.push(i);
  }
  if (inner.length < 20) return markable && shape.solid < 0.8 && Math.max(piece.w, piece.h) >= T * 1.3 ? { ...shape, mark: true } : null;
  const source = i => (y0 + ((i / w) | 0)) * W + x0 + i % w;
  const bins = new Map();
  for (const i of inner) {
    const p = source(i) * 4, key = (px[p] >> 4) << 8 | (px[p + 1] >> 4) << 4 | px[p + 2] >> 4;
    const bin = bins.get(key) || [0, 0, 0, 0];
    bin[0]++; bin[1] += px[p]; bin[2] += px[p + 1]; bin[3] += px[p + 2];
    bins.set(key, bin);
  }
  const best = [...bins.values()].sort((a, b) => b[0] - a[0])[0];
  const fill = [best[1] / best[0], best[2] / best[0], best[3] / best[0]];
  const detail = new Uint8Array(w * h);
  let flat = 0, detailed = 0;
  for (const i of inner) {
    const d = tone(px, source(i), fill);
    if (d <= 14) flat++;
    if (d > 34) { detail[i] = 1; detailed++; }
  }
  const parts = components(detail, w, h).filter(c => c.area >= 3);
  const letters = clusterGlyphRows(parts.filter(c => c.h <= T * 1.5 && c.w <= T * 2))
    .map(row => glyphRunFromRow(row, { maxHeight: T * 1.5, enclosedBy: () => true })).filter(Boolean);
  const lettered = new Set(letters.flatMap(r => r.members));
  const glyphs = Math.max(0, ...letters.map(r => r.members.length));
  const letterArea = [...lettered].reduce((s, c) => s + c.area, 0);
  // Captions whose letters fused: flat strips of one colour, centred in the node.
  const depth = Math.max(3, Math.min(6, Math.round(Math.min(w, h) * 0.13)));
  const deepInside = i => [i - depth, i + depth, i - depth * w, i + depth * w].every(j => j >= 0 && j < outside.length && !outside[j]);
  const marks = parts.filter(c => !(c.w >= w * 0.72 && c.h <= T * 1.2) && c.pixels.filter(deepInside).length >= c.area * 0.5 && !(c.w >= w * 0.8 && c.h >= h * 0.7));
  if (marks.length) {
    const b = marks.reduce((q, c) => ({ x0: Math.min(q.x0, c.x0), x1: Math.max(q.x1, c.x1), y0: Math.min(q.y0, c.y0), y1: Math.max(q.y1, c.y1) }), { x0: 1e9, x1: 0, y0: 1e9, y1: 0 });
    const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
    // Lines of the caption: runs of rows with detail, each no taller than text.
    const busy = new Uint8Array(h);
    for (const c of marks) for (const i of c.pixels) busy[(i / w) | 0] = 1;
    let tallest = 0, run = 0;
    for (let y = 0; y < h; y++) { run = busy[y] ? run + 1 : 0; tallest = Math.max(tallest, run); }
    let same = 0, total = 0;
    const deep = marks.flatMap(c => c.pixels).sort((a, q) => tone(px, source(q), fill) - tone(px, source(a), fill));
    const key = source(deep[deep.length >> 4]) * 4, ref = [px[key], px[key + 1], px[key + 2]];
    const v = ref.map((q, k) => q - fill[k]), n2 = v[0] * v[0] + v[1] * v[1] + v[2] * v[2] || 1;
    for (const i of deep) {
      const p = source(i) * 4, d = [px[p] - fill[0], px[p + 1] - fill[1], px[p + 2] - fill[2]];
      const t = (d[0] * v[0] + d[1] * v[1] + d[2] * v[2]) / n2;
      total++;
      if ((Math.abs(d[0] - v[0] * t) + Math.abs(d[1] - v[1] * t) + Math.abs(d[2] - v[2] * t)) / 3 < 22) same++;
    }
    const ink = marks.reduce((sum, c) => sum + c.area, 0) / (bw * bh);
    // Rows that are inked from end to end draw a box or a bar, never letters.
    const drawn = marks.some(c => {
      if (c.w < T * 1.2 || c.h < 4) return false;
      const row = new Map(), here = new Set(c.pixels);
      // A fused word has many stems in a row, the outline of a figure two.
      let starts = 0;
      for (const i of c.pixels) if (!here.has(i - 1)) starts++;
      if (!vivid || starts > c.h * 2.6 || piece.w > piece.h * 1.25) return false;
      if (marks.length === 1 && c.w <= T * 2.6) return true;
      if (c.w < T * 1.5) return false;
      for (const i of c.pixels) { const y = (i / w) | 0; row.set(y, (row.get(y) || 0) + 1); }
      return [...row.values()].filter(n => n >= c.w * 0.8).length >= 2;
    });
    if (!drawn && tallest <= T * 1.6 && bw >= Math.min(bh, T) * 1.15 && ink < 0.82 && same >= total * 0.9
      && Math.abs(b.x0 + b.x1 - w) <= w * 0.3 && Math.abs(b.y0 + b.y1 - h) <= h * (piece.w >= T * 4.5 ? 0.6 : 0.3)
      && piece.w >= T * 2 && piece.h >= bh * 1.25) return null;
  }
  const drawing = parts.filter(c => !lettered.has(c) && c.h > T * 1.5 && c.w > T * 0.8 && c.area >= c.w * c.h * 0.12
    && !((c.w >= piece.w * 0.9 && c.h < T) || (c.h >= piece.h * 0.9 && c.w < T)));
  const hollow = tone(px, source(0), fill) < 8 || page.some(c => (Math.abs(c[0] - fill[0]) + Math.abs(c[1] - fill[1]) + Math.abs(c[2] - fill[2])) / 3 < 8);
  // One or two "letters" may as well be the figure itself; a wide one is a fused word.
  const wordy = [...lettered].some(c => c.w > c.h * 1.6);
  const rest = detailed - (glyphs >= 3 || wordy ? letterArea : 0);

  if (!hollow && shape.solid < 0.84 && border / (2 * (piece.w + piece.h)) > 1.6 && glyphs < 4 && Math.max(piece.w, piece.h) <= T * 5) return shape;
  if (glyphs >= 4 && letterArea > detailed * 0.3) return null;
  if (hollow) {
    // Ring with a drawing inside; an empty or captioned outline is a node.
    if (glyphs >= 3) return null;
    if (drawing.length && rest >= inner.length * 0.1) return shape;
    if (Math.max(piece.w, piece.h) <= T * 5 && parts.length >= 3 && rest >= inner.length * 0.15) return shape;
    return markable && shape.solid < 0.78 && rest >= inner.length * 0.2 && Math.max(piece.w, piece.h) >= T * 1.3 ? { ...shape, mark: true } : null;
  }
  if (drawing.length) return shape;
  // Low boxes and bars side by side or stacked: closed outlines wider than letters.
  const boxesIn = marks.filter(c => {
    if (c.w < T * 1.5 || c.w > w * 0.8 || c.h < T * 0.4 || c.area > c.w * c.h * 0.72) return false;
    const row = new Map(), here = new Set(c.pixels);
    for (const i of c.pixels) { const y = (i / w) | 0; row.set(y, (row.get(y) || 0) + 1); }
    return c.pixels.filter(i => !here.has(i - 1)).length <= c.h * 2.6 && [...row.values()].filter(n => n >= c.w * 0.75).length >= 2;
  });
  if (vivid && boxesIn.length && glyphs < 3 && w <= T * 7 && w <= h * 1.25 && h <= w * 1.25) return shape;
  if (glyphs >= 3) return null;
  const uneven = 1 - (flat + letterArea) / inner.length;
  const large = Math.max(piece.w, piece.h) > T * 5;
  // Several colours or a colour gradient that lettering does not explain.
  if (!large && uneven >= 0.3) return shape;
  if (!large && rest >= inner.length * 0.05) {
    // A single letter or number centred in a badge stays a labelled node.
    const box = parts.reduce((b, c) => ({ x0: Math.min(b.x0, c.x0), x1: Math.max(b.x1, c.x1), y0: Math.min(b.y0, c.y0), y1: Math.max(b.y1, c.y1) }), { x0: 1e9, x1: 0, y0: 1e9, y1: 0 });
    const centred = Math.abs(box.x0 + box.x1 - w) <= w * 0.24 && Math.abs(box.y0 + box.y1 - h) <= h * 0.24;
    const high = (box.y1 - box.y0 + 1) / piece.h;
    const badge = parts.length <= 3 && centred && high < 0.72 && parts.every(c => c.h >= (box.y1 - box.y0) * 0.7 && c.w <= c.h * 1.15 && c.area < c.w * c.h * 0.66);
    const beside = captioned && vivid && area >= w * h * 0.8;
    const lid = parts.every(c => c.w >= piece.w * 0.8 || c.h >= piece.h * 0.8); // cylinder rim, compartment line
    if ((!badge || beside) && !lid) return shape;
  }
  if (!large && markable && (shape.solid < 0.86 || jagged) && Math.max(piece.w, piece.h) >= T * 1.3) return { ...shape, mark: rest < inner.length * 0.05 };
  return null;
}

/** Usual height of a text line, from rows of small, equally high components. */
function captionHeight(comps, H) {
  const small = comps.filter(c => c.h >= 4 && c.h <= Math.max(26, H * 0.045) && c.w <= 40 && c.area >= 4);
  const runs = small.length > 4000 ? [] : clusterGlyphRows(small)
    .map(row => glyphRunFromRow(row, { maxHeight: 40 })).filter(r => r && r.members.length >= 4);
  const heights = runs.flatMap(r => Array(r.members.length).fill(r.y1 - r.y0 + 1));
  return heights.length >= 12 ? Math.max(9, Math.min(26, median(heights))) : 15;
}

function usualTextHeight(contrast, W, H) {
  const ink = new Uint8Array(W * H);
  for (let i = 0; i < ink.length; i++) if (contrast[i] >= INK) ink[i] = 1;
  const comps = components(ink, W, H);
  return comps.length > 9000 ? 15 : captionHeight(comps, H);
}

const toneOf = (a, b) => (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])) / 3;

export function findSymbols(px, W, H, contrast, page) {
  const ink = new Uint8Array(W * H);
  for (let i = 0; i < ink.length; i++) if (contrast[i] >= INK) ink[i] = 1;
  const comps = components(ink, W, H);
  if (comps.length > 9000) return { symbols: [], textHeight: 15 };
  const T = captionHeight(comps, H);
  const limit = Math.max(60, Math.min(200, T * 7.5)), least = T * 1.1;
  // Lettering of any size is no symbol, also when single letters look like one.
  // Blurred rims make bold letters fuse; their dark cores stay apart.
  const dark = new Uint8Array(W * H);
  for (let i = 0; i < dark.length; i++) if (contrast[i] >= 72) dark[i] = 1;
  const cores = components(dark, W, H);
  const rowsOf = list => clusterGlyphRows(list).map(row => glyphRunFromRow(row, { maxHeight: T * 4 })).filter(Boolean);
  const runs = rowsOf(cores.filter(c => c.h <= T * 1.5 && c.w <= T * 5 && c.area >= 3));
  const covered = new Set(runs.flatMap(r => r.members));
  // Headings: letters of one colour stand close together, pictograms do not.
  const shade = c => [0, 1, 2].map(k => median(c.pixels.filter((_, n) => n % 3 === 0).map(i => px[i * 4 + k])));
  for (const run of rowsOf(cores.filter(c => !covered.has(c) && c.h <= T * 4 && c.w <= T * 5 && c.area >= 3))) {
    const row = run.members.slice().sort((a, b) => a.x0 - b.x0);
    const shades = row.map(shade), one = shades[shades.length >> 1];
    if (shades.filter(c => (Math.abs(c[0] - one[0]) + Math.abs(c[1] - one[1]) + Math.abs(c[2] - one[2])) / 3 < 26).length < shades.length * 0.8) continue;
    if (median(row.slice(1).map((c, i) => c.x0 - row[i].x1 - 1)) <= run.lineH * 0.25) runs.push(run);
  }
  const lettered = new Uint8Array(W * H);
  for (const run of runs) for (const c of run.members) for (const i of c.pixels) lettered[i] = 1;
  const text = new Set(comps.filter(c => {
    let core = 0, own = 0;
    for (const i of c.pixels) if (dark[i]) { core++; if (lettered[i]) own++; }
    return core && own >= core * 0.6;
  }));
  const pieces = [];
  for (const c of comps) {
    if (text.has(c) || c.area < 8) continue;
    const compact = c.w <= limit && c.h <= limit;
    if (compact && Math.max(c.w, c.h) < T) { pieces.push(c); continue; }
    // Thick bodies survive an opening; connectors, outlines and lettering that
    // touch them do not.
    const member = new Set(c.pixels);
    const bodies = openBodies(c, W, H, Math.max(2, Math.min(4, Math.round(T * 0.13))), Math.max(160, T * T * 0.7)).filter(b => b.w <= limit * 1.05 && b.h <= limit * 1.05 && standsAlone(b, member, W, H)).map(b => withoutArrow(b, member, px, W, H));
    const covers = b => b.w >= c.w * 0.85 && b.h >= c.h * 0.85;
    const complete = compact && classify(c, px, W, H, T, page);
    const several = bodies.filter(b => Math.min(b.w, b.h) >= T * 0.85).length > 1;
    if (compact && !several && ((complete && complete.solid >= 0.9 && complete.area >= c.w * c.h * 0.6) || bodies.some(covers))) { pieces.push(c); continue; }
    const marks = marksIn(c, bodies, px, W, T).filter(m => m.area < c.area * 0.6);
    const apart = bodies.filter(b => !marks.some(m => m.area * 1.3 >= b.area && touches(b, m)));
    if (compact && !marks.length && !apart.some(b => classify(b, px, W, H, T, page))) { pieces.push(c); continue; }
    pieces.push(...apart.map(b => ({ ...b, body: c })), ...marks);
  }
  // Letters that no run covered: glyph sized with a similar neighbour in the
  // same row. Heads above the bodies of a group look alike but share its colour.
  const small = comps.filter(c => c.h >= T * 0.45 && c.h <= T * 1.4 && c.w <= T * 1.6);
  const average = c => [0, 1, 2].map(k => c.pixels.reduce((sum, i) => sum + px[i * 4 + k], 0) / c.pixels.length);
  const letterBeside = (c, partner) => {
    if (!(c.h <= T * 1.4 && c.h >= T * 0.45)) return false;
    const mates = small.some(o => !(o.x0 >= c.x0 && o.x1 <= c.x1 && o.y0 >= c.y0 && o.y1 <= c.y1) && Math.min(o.h, c.h) >= Math.max(o.h, c.h) * 0.6
      && Math.min(o.y1, c.y1) - Math.max(o.y0, c.y0) >= Math.min(o.h, c.h) * 0.6 && Math.max(o.x0 - c.x1, c.x0 - o.x1) <= T * 0.6);
    if (!mates) return false;
    const a = average(c), b = average(partner);
    return (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])) / 3 >= 48;
  };
  for (let i = pieces.length - 1; i >= 0; i--) if (pieces[i].h >= 6 && isArrowHead(pieces[i], px, W, H)) pieces.splice(i, 1);
  // Pictograms made of several parts (brackets with dots, groups of people).
  for (let i = 0; i < pieces.length; i++) for (let j = i + 1; j < pieces.length; j++) {
    const a = pieces[i], b = pieces[j];
    const gap = Math.max(a.x0 - b.x1, b.x0 - a.x1, a.y0 - b.y1, b.y0 - a.y1) - 1;
    if (gap > 6 || a.painted || b.painted || (a.body && a.body === b.body) || Math.max(a.h, b.h) < least || letterBeside(a, b) || letterBeside(b, a)) continue;
    const x = Math.max(a.x1, b.x1) - Math.min(a.x0, b.x0) + 1, y = Math.max(a.y1, b.y1) - Math.min(a.y0, b.y0) + 1;
    if (x > limit || y > limit) continue;
    // A thin stroke next to a body is a connector, not a part of it.
    const stroke = c => Math.min(c.w, c.h) <= 4 && Math.max(c.w, c.h) >= T * 0.8;
    if (stroke(a) || stroke(b)) continue;
    pieces[i] = { ...boxed([...a.pixels, ...b.pixels], W), parts: (a.parts || 1) + (b.parts || 1) };
    pieces.splice(j, 1); j = i;
  }
  const symbols = [];
  for (const piece of pieces) {
    if (Math.min(piece.w, piece.h) < T * 0.85 || Math.max(piece.w, piece.h) < least || piece.w > limit * 1.05 || piece.h > limit * 1.05) continue;
    if (Math.max(piece.w, piece.h) > Math.min(piece.w, piece.h) * 2.4) continue;
    if (isArrowHead(piece, px, W, H)) continue;
    // Icon at the beginning of a node: its caption stands right beside it.
    const captioned = [...text].filter(c => c.x0 > piece.x1 && c.x0 - piece.x1 <= T * 4 && c.y1 > piece.y0 && c.y0 < piece.y1).length >= 3;
    let found = classify(piece, px, W, H, T, page, piece.painted, captioned);
    // A character of a short heading ("C4") is flat and has an equal neighbour.
    if (found?.mark && !piece.painted && comps.some(o => !touches(o, piece) && Math.min(o.h, piece.h) >= Math.max(o.h, piece.h) * 0.8
      && Math.min(o.y1, piece.y1) - Math.max(o.y0, piece.y0) >= piece.h * 0.8 && Math.max(o.x0 - piece.x1, piece.x0 - o.x1) <= piece.h * 0.6
      && toneOf(average(o), average(piece)) < 24)) continue;
    // A pictogram stands on a plain surface; between the tiles of a map or
    // heat map every piece is surrounded by other pieces.
    if (found && !piece.painted) {
      let free = 0, ring = 0;
      for (const d of [4, 6]) for (let k = 0; k <= 24; k++) for (const [x, y] of [[piece.x0 + piece.w * k / 24, piece.y0 - d], [piece.x0 + piece.w * k / 24, piece.y1 + d],
        [piece.x0 - d, piece.y0 + piece.h * k / 24], [piece.x1 + d, piece.y0 + piece.h * k / 24]]) {
        const qx = Math.round(x), qy = Math.round(y);
        if (qx < 0 || qy < 0 || qx >= W || qy >= H) continue;
        ring++; if (contrast[qy * W + qx] < INK) free++;
      }
      if (free < ring * 0.55) continue;
    }
    if (found) symbols.push({ x0: piece.x0, y0: piece.y0, x1: piece.x1, y1: piece.y1, ...found, x0Mask: found.x0, y0Mask: found.y0 });
  }
  for (const s of symbols) { s.x0 = s.x0Mask + 1; s.y0 = s.y0Mask + 1; s.x1 = s.x0 + s.w - 3; s.y1 = s.y0 + s.h - 3; }
  return { symbols: symbols.filter(s => !symbols.some(o => o !== s && s.x0 >= o.x0 && s.y0 >= o.y0 && s.x1 <= o.x1 && s.y1 <= o.y1 && s.area < o.area)), textHeight: T };
}

/** Mask with enclosed holes up to `limit` pixels closed. */
function fillHoles(member, w, h, limit) {
  const out = member.slice(), seen = new Uint8Array(w * h);
  for (let s = 0; s < seen.length; s++) {
    if (seen[s] || member[s]) continue;
    const hole = [s]; seen[s] = 1;
    let open = false;
    for (let k = 0; k < hole.length; k++) {
      const i = hole[k], x = i % w, y = (i / w) | 0;
      if (!x || !y || x === w - 1 || y === h - 1) open = true;
      for (const j of [x ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i - w, i + w]) if (j >= 0 && j < seen.length && !seen[j] && !member[j]) { seen[j] = 1; hole.push(j); }
    }
    if (!open && hole.length <= limit) for (const i of hole) out[i] = 1;
  }
  return out;
}

/** An arrow head that touches a coloured pictogram is not part of it. */
function withoutArrow(body, member, px, W, H) {
  const plain = i => Math.max(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]) - Math.min(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]) < 36;
  const grey = body.pixels.filter(plain);
  if (grey.length < 30 || grey.length > body.pixels.length * 0.5) return body;
  const w = body.w, mask = new Uint8Array(w * body.h);
  for (const i of grey) mask[(((i / W) | 0) - body.y0) * w + (i % W) - body.x0] = 1;
  const head = components(mask, w, body.h).sort((a, b) => b.area - a.area)[0];
  const back = boxed(head.pixels.map(i => (((i / w) | 0) + body.y0) * W + (i % w) + body.x0), W);
  // The connector goes on behind the head; the stand of a monitor ends there.
  const cx = Math.round((back.x0 + back.x1) / 2), cy = Math.round((back.y0 + back.y1) / 2);
  const goesOn = (x, y, dx, dy) => [3, 5, 7].every(d => [-2, -1, 0, 1, 2].some(k => member.has((y + dy * d + dx * k) * W + x + dx * d + dy * k)));
  const shaft = (back.y0 <= body.y0 + 2 && goesOn(cx, back.y0, 0, -1)) || (back.y1 >= body.y1 - 2 && goesOn(cx, back.y1, 0, 1))
    || (back.x0 <= body.x0 + 2 && goesOn(back.x0, cy, -1, 0)) || (back.x1 >= body.x1 - 2 && goesOn(back.x1, cy, 1, 0));
  if (!shaft || !isArrowHead(back, px, W, H, 0.6)) return body;
  const gone = new Set(back.pixels), rest = body.pixels.filter(i => !gone.has(i) && !plain(i));
  return rest.length > 40 ? { ...boxed(rest, W), core: body.core } : body;
}

/** Parts of a component that are at least five pixels thick, with their rim. */
function openBodies(c, W, H, R = 2, holes = 220) {
  const w = c.w + 2, h = c.h + 2, member = new Uint8Array(w * h), core = new Uint8Array(w * h);
  const local = i => (((i / W) | 0) - c.y0 + 1) * w + (i % W) - c.x0 + 1;
  for (const i of c.pixels) member[local(i)] = 1;
  const solid = fillHoles(member, w, h, holes);
  for (let i = 0; i < solid.length; i++) {
    if (!solid[i]) continue;
    const x = i % w, y = (i / w) | 0;
    if (x < R || y < R || x >= w - R || y >= h - R) continue;
    let full = true;
    for (let dy = -R; dy <= R && full; dy++) for (let dx = -R; dx <= R; dx++) if (!solid[i + dy * w + dx]) { full = false; break; }
    if (full) core[i] = 1;
  }
  return components(core, w, h).map(k => {
    const grown = new Set(k.pixels);
    let edge = k.pixels;
    for (let step = 0; step < R + 1; step++) {
      const next = [];
      for (const i of edge) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const j = i + dy * w + dx;
        if (solid[j] && !grown.has(j)) { grown.add(j); next.push(j); }
      }
      edge = next;
    }
    const back = i => (((i / w) | 0) + c.y0 - 1) * W + (i % w) + c.x0 - 1;
    return { ...boxed([...grown].filter(i => member[i]).map(back), W), core: k.pixels.map(back) };
  });
}

/**
 * Lettering cuts a large filled node into fragments. Around such a fragment
 * the same component goes on; around a pictogram only a connector does.
 */
function standsAlone(body, member, W, H) {
  const own = new Set(body.pixels);
  let ring = 0, more = 0;
  for (const i of body.pixels) for (const [dx, dy] of [[4, 0], [-4, 0], [0, 4], [0, -4]]) {
    const x = i % W + dx, y = ((i / W) | 0) + dy, j = y * W + x;
    if (x < 0 || y < 0 || x >= W || y >= H || own.has(j)) continue;
    ring++; if (member.has(j)) more++;
  }
  return more <= ring * 0.18;
}

const touches = (a, b) => Math.min(a.x1, b.x1) >= Math.max(a.x0, b.x0) && Math.min(a.y1, b.y1) >= Math.max(a.y0, b.y0);

/** A connector of another colour leaves the mark on two opposite sides. */
function paintedOver(mark, member, px, W) {
  const own = [0, 1, 2].map(k => median(mark.pixels.map(i => px[i * 4 + k])));
  // A patch of a larger body of the same colour is no mark.
  const inside = new Set(mark.pixels);
  let ring = 0, alike = 0;
  for (const i of mark.pixels) for (const j of [i - 4, i + 4, i - 4 * W, i + 4 * W]) {
    if (inside.has(j)) continue;
    ring++; if (member.has(j) && tone(px, j, own) < 40) alike++;
  }
  if (alike > ring * 0.12) return false;
  const spots = (horizontal, sign) => {
    const out = [];
    for (let at = horizontal ? mark.x0 : mark.y0; at <= (horizontal ? mark.x1 : mark.y1); at++) for (const d of [3, 4, 5, 6]) {
      const x = horizontal ? at : (sign > 0 ? mark.x1 + d : mark.x0 - d), y = horizontal ? (sign > 0 ? mark.y1 + d : mark.y0 - d) : at;
      const i = y * W + x;
      if (x >= 0 && x < W && y >= 0 && member.has(i) && tone(px, i, own) > 40) out.push(at);
    }
    return out;
  };
  return [true, false].some(horizontal => {
    const a = spots(horizontal, -1), b = spots(horizontal, 1), size = horizontal ? mark.w : mark.h;
    // A stroke is narrow; the outline of a node runs along the whole side.
    if (!a.length || !b.length || new Set(a).size > size * 0.6 || new Set(b).size > size * 0.6) return false;
    return a.some(p => b.some(q => Math.abs(p - q) <= 2));
  });
}

/** Flat marks of another colour (ticks, crosses) painted onto connectors. */
function marksIn(c, bodies, px, W, T) {
  const w = c.w, h = c.h, classes = new Map();
  for (const i of c.pixels) {
    const [r, g, b] = [px[i * 4], px[i * 4 + 1], px[i * 4 + 2]], max = Math.max(r, g, b), min = Math.min(r, g, b);
    if (max - min < 60) continue;
    const hue = max === r ? ((g - b) / (max - min) + 6) % 6 : max === g ? (b - r) / (max - min) + 2 : (r - g) / (max - min) + 4;
    const key = Math.round(hue) % 6;
    if (!classes.has(key)) classes.set(key, new Uint8Array(w * h));
    classes.get(key)[(((i / W) | 0) - c.y0) * w + (i % W) - c.x0] = 1;
  }
  const out = [];
  for (const mask of classes.values()) for (const k of components(mask, w, h)) {
    if (Math.max(k.w, k.h) < T || Math.max(k.w, k.h) > T * 5 || k.area < Math.max(k.w, k.h) * 3.6) continue;
    const mark = boxed(k.pixels.map(i => (((i / w) | 0) + c.y0) * W + (i % w) + c.x0), W);
    if (bodies.some(b => b.area > mark.area * 1.3 && touches(b, mark))) continue;
    // Take the blurred rim along, but nothing of the connector underneath.
    const own = new Set(mark.pixels), member = new Set(c.pixels);
    for (const i of mark.pixels) for (const j of [i - 1, i + 1, i - W, i + W]) {
      if (member.has(j) && Math.max(px[j * 4], px[j * 4 + 1], px[j * 4 + 2]) - Math.min(px[j * 4], px[j * 4 + 1], px[j * 4 + 2]) > 22) own.add(j);
    }
    const full = boxed([...own], W);
    if (paintedOver(full, member, px, W)) out.push({ ...full, painted: true });
  }
  return out;
}

/** Convex hull of pixel centres. */
function hullOf(points) {
  const list = points.slice().sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const turn = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const half = seq => {
    const h = [];
    for (const p of seq) { while (h.length > 1 && turn(h.at(-2), h.at(-1), p) <= 0) h.pop(); h.push(p); }
    h.pop();
    return h;
  };
  return [...half(list), ...half(list.slice().reverse())];
}

/** Arrow heads: small bodies whose thick core is a triangle. */
function isArrowHead(piece, px, W, H, least = 0.74) {
  if (Math.max(piece.w, piece.h) > 36) return false;
  // A head may touch the outline of its target; only its own colour counts.
  const bins = new Map();
  for (const i of piece.pixels) {
    const key = (px[i * 4] >> 5) << 6 | (px[i * 4 + 1] >> 5) << 3 | px[i * 4 + 2] >> 5;
    if (!bins.has(key)) bins.set(key, []);
    bins.get(key).push(i);
  }
  const top = [...bins.values()].sort((a, b) => b.length - a.length)[0];
  const c = [0, 1, 2].map(k => top.reduce((sum, i) => sum + px[i * 4 + k], 0) / top.length);
  const own = piece.pixels.filter(i => tone(px, i, c) < 45);
  const body = openBodies(boxed(own, W), W, H, 1).sort((a, b) => b.core.length - a.core.length)[0];
  if (!body || body.core.length < 12) return false;
  const hull = hullOf(body.core.map(i => [i % W, (i / W) | 0]));
  let area = 0, best = 0;
  for (let i = 0; i < hull.length; i++) { const a = hull[i], b = hull[(i + 1) % hull.length]; area += a[0] * b[1] - a[1] * b[0]; }
  area = Math.abs(area) / 2;
  for (let i = 0; i < hull.length; i++) for (let j = i + 1; j < hull.length; j++) for (let k = j + 1; k < hull.length; k++) {
    const [a, b, c] = [hull[i], hull[j], hull[k]];
    best = Math.max(best, Math.abs((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2);
  }
  return body.core.length >= area * 0.85 && best >= area * least;
}

function boxed(pixels, W) {
  let x0 = Infinity, x1 = 0, y0 = Infinity, y1 = 0;
  for (const i of pixels) {
    const x = i % W, y = (i / W) | 0;
    if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  return { pixels, x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1, area: pixels.length };
}

/** Is the ink inside `box` nothing but an arrow head (with a bit of its line)? */
export function isLooseArrowHead(px, W, H, box, page) {
  if (Math.max(box.x1 - box.x0, box.y1 - box.y0) > 34) return false;
  const pixels = [];
  for (let y = Math.max(0, box.y0 - 1); y <= Math.min(H - 1, box.y1 + 1); y++) for (let x = Math.max(0, box.x0 - 1); x <= Math.min(W - 1, box.x1 + 1); x++) {
    const i = y * W + x;
    if (tone(px, i, page) >= INK) pixels.push(i);
  }
  return pixels.length >= 20 && isArrowHead(boxed(pixels, W), px, W, H);
}

/** Is (x, y) inside the silhouette, widened by `grow` pixels? */
export function insideSymbol(symbol, x, y, grow = 0) {
  for (let dy = -grow; dy <= grow; dy++) for (let dx = -grow; dx <= grow; dx++) {
    const lx = Math.round(x) + dx - symbol.x0Mask, ly = Math.round(y) + dy - symbol.y0Mask;
    if (lx >= 0 && ly >= 0 && lx < symbol.w && ly < symbol.h && !symbol.silhouette[ly * symbol.w + lx]) return true;
  }
  return false;
}

function eraseSymbol(px, W, H, symbol, contrast, page) {
  const pad = 6, votes = new Map();
  for (let y = symbol.y0 - pad; y <= symbol.y1 + pad; y++) for (let x = symbol.x0 - pad; x <= symbol.x1 + pad; x++) {
    if (x < 0 || y < 0 || x >= W || y >= H || insideSymbol(symbol, x, y, 3)) continue;
    const p = (y * W + x) * 4, key = `${px[p]},${px[p + 1]},${px[p + 2]}`;
    votes.set(key, (votes.get(key) || 0) + 1);
  }
  const base = votes.size ? [...votes.entries()].sort((a, b) => b[1] - a[1])[0][0].split(',').map(Number) : page;
  const at = (x, y) => (x >= 0 && y >= 0 && x < W && y < H && contrast[y * W + x] >= INK);
  for (let y = symbol.y0 - 3; y <= symbol.y1 + 3; y++) for (let x = symbol.x0 - 3; x <= symbol.x1 + 3; x++) {
    if (x < 0 || y < 0 || x >= W || y >= H || !insideSymbol(symbol, x, y, 2)) continue;
    const i = y * W + x;
    // Descenders of a caption may touch a coloured pictogram.
    if (symbol.vivid && contrast[i] > 60 && !insideSymbol(symbol, x, y)
      && Math.max(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]) - Math.min(px[i * 4], px[i * 4 + 1], px[i * 4 + 2]) < 24) continue;
    for (let k = 0; k < 3; k++) px[i * 4 + k] = base[k];
    contrast[i] = 0;
  }
  // A flat mark (tick, cross) painted over a connector interrupts it: ink
  // leaves on two opposite sides in one line.
  if (symbol.mark && !symbol.overlay) {
    const spots = (points) => points.filter(([x, y]) => at(x, y));
    const span = (a, b) => Array.from({ length: b - a + 1 }, (_, k) => a + k);
    const above = [1, 2, 3, 4].flatMap(d => spots(span(symbol.x0, symbol.x1).map(x => [x, symbol.y0 - 2 - d]))).map(p => p[0]);
    const below = [1, 2, 3, 4].flatMap(d => spots(span(symbol.x0, symbol.x1).map(x => [x, symbol.y1 + 2 + d]))).map(p => p[0]);
    const left = [1, 2, 3, 4].flatMap(d => spots(span(symbol.y0, symbol.y1).map(y => [symbol.x0 - 2 - d, y]))).map(p => p[1]);
    const right = [1, 2, 3, 4].flatMap(d => spots(span(symbol.y0, symbol.y1).map(y => [symbol.x1 + 2 + d, y]))).map(p => p[1]);
    const lined = (a, b) => a.some(p => b.some(q => Math.abs(p - q) <= 2));
    symbol.overlay = lined(above, below) || lined(left, right);
  }
}

/**
 * Finds dashed frames, dotted ellipses and pictograms and removes them from
 * `px`. Returns { frames, ellipses, symbols, textHeight }.
 */
export function peelScene(px, W, H) {
  let page = surfaces(px, W, H);
  if (!page.length) return { frames: [], ellipses: [], symbols: [], textHeight: 15 };
  let contrast = contrastMap(px, W, H, page);
  const usual = usualTextHeight(contrast, W, H);
  const { zones } = peelZones(px, W, H, usual);
  if (zones.length) { page = surfaces(px, W, H); contrast = contrastMap(px, W, H, page); }
  const frames = [];
  for (const z of zones) {
    const t = z.thickness, frame = { x0: z.x0 - (t + 1 >> 1), y0: z.y0 - (t + 1 >> 1), x1: z.x1 + (t + 1 >> 1), y1: z.y1 + (t + 1 >> 1),
      solid: true, fill: z.fill, color: z.stroke, thickness: Math.max(1, t), radius: z.radius, dash: 0, gap: 0 };
    if (z.stroke) eraseFrame(px, W, H, frame, contrast, page[0]);
    frames.push(frame);
  }
  const dashed = findDashedFrames(px, W, H, contrast, page[0]);
  for (const frame of dashed) eraseFrame(px, W, H, frame, contrast, page[0]);
  const solid = findSolidFrames(px, W, H, contrast, usual, page[0]);
  for (const frame of solid) eraseFrame(px, W, H, frame, contrast, page[0]);
  // The dashed outline of a filled zone and its fill are one frame.
  for (const frame of [...dashed, ...solid]) {
    const zone = frames.find(f => f.fill && Math.abs(f.x0 - frame.x0) + Math.abs(f.x1 - frame.x1) + Math.abs(f.y0 - frame.y0) + Math.abs(f.y1 - frame.y1) < 28);
    if (zone) Object.assign(zone, frame, { radius: zone.radius || frame.radius || 0 }); else frames.push(frame);
  }
  const figures = findFigures(contrast, W, H);
  for (const figure of figures) eraseSymbol(px, W, H, figure, contrast, page[0]);
  const ellipses = findDottedEllipses(px, W, H, contrast);
  for (const e of ellipses) for (const i of e.pixels) {
    const x = i % W, y = (i / W) | 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (x + dx < 0 || y + dy < 0 || x + dx >= W || y + dy >= H) continue;
      const j = (y + dy) * W + x + dx;
      for (let k = 0; k < 3; k++) px[j * 4 + k] = page[0][k];
      contrast[j] = 0;
    }
  }
  const { symbols, textHeight } = findSymbols(px, W, H, contrast, page);
  for (const symbol of symbols) eraseSymbol(px, W, H, symbol, contrast, page[0]);
  // Small pictograms that were attached to a large one stand alone now.
  if (symbols.length) {
    const more = findSymbols(px, W, H, contrast, page).symbols.filter(s => !symbols.some(o => touches(s, o) && s.area > o.area));
    for (const symbol of more) eraseSymbol(px, W, H, symbol, contrast, page[0]);
    symbols.push(...more);
  }
  symbols.push(...figures);
  return { frames, ellipses, symbols, textHeight };
}

/**
 * Copy of the pixels without long thin straight rules. Decorative lines and
 * connectors that run through lettering otherwise fuse with the letters.
 */
export function withoutRules(px, W, H, textHeight = 15) {
  const out = px.slice(), least = Math.max(34, textHeight * 2.4), bridge = Math.max(8, textHeight * 0.9);
  const diff = (i, j) => (Math.abs(px[i * 4] - px[j * 4]) + Math.abs(px[i * 4 + 1] - px[j * 4 + 1]) + Math.abs(px[i * 4 + 2] - px[j * 4 + 2])) / 3;
  let removed = 0;
  for (const vertical of [true, false]) {
    const n = vertical ? W : H, m = vertical ? H : W, step = vertical ? 1 : W;
    const at = vertical ? (k, j) => j * W + k : (k, j) => k * W + j;
    for (let k = 4; k < n - 4; k++) {
      let start = -1, last = -1, hits = 0, sum = [0, 0, 0], stretch = 0, longest = 0;
      const flush = () => {
        if (start >= 0 && last - start >= least && hits >= (last - start) * 0.55 && longest >= textHeight * 1.3) {
          const c = sum.map(v => v / hits);
          for (let j = Math.max(0, start - 1); j <= Math.min(m - 1, last + 1); j++) for (const d of [-1, 0, 1]) {
            const i = at(k + d, j);
            // Darker lettering on top of the rule stays; beside the rule only
            // its own blurred rim goes.
            const a = at(k - 3, j), b = at(k + 3, j);
            const own = Math.max(diff(i, a), diff(i, b)), rule = Math.max(tone(px, a, c), tone(px, b, c));
            if (own > (d ? rule * 0.88 : rule * 1.12 + 8)) continue;
            for (let q = 0; q < 3; q++) out[i * 4 + q] = Math.max(px[a * 4 + q], px[b * 4 + q]);
          }
          removed++;
        }
        start = -1; hits = 0; sum = [0, 0, 0]; stretch = 0; longest = 0;
      };
      for (let j = 0; j < m; j++) {
        const i = at(k, j), a = i - 3 * step, b = i + 3 * step;
        if (diff(a, b) < 14 && diff(i, a) > 14 && diff(i, a) >= diff(i - step, a) * 0.98 && diff(i, b) >= diff(i + step, b) * 0.98
          && (!hits || tone(px, i, sum.map(v => v / hits)) < 34)) {
          if (start < 0) start = j;
          // Stems of stacked lines also align; a rule runs on between them.
          stretch = last === j - 1 ? stretch + 1 : 1; longest = Math.max(longest, stretch);
          last = j; hits++; for (let q = 0; q < 3; q++) sum[q] += px[i * 4 + q];
        } else if (start >= 0 && j - last > bridge) flush();
      }
      flush();
    }
  }
  return removed ? out : px;
}

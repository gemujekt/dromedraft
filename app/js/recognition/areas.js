// Areas, solid frames and stick figures.
//
// Areas (filled lanes, zones, subgraphs) and solid frames hold other nodes.
// Measured like a node their outline is interrupted by everything that stands
// on it or crosses it, and they come out as ellipses, fuse with their content
// or vanish. Here they are found by what defines them: a plain surface or a
// closed rectangle with nodes inside. The fill is then replaced by the page
// colour, so that nodes and connectors inside read like those on the page.
//
// All functions are pure and operate on plain arrays (testable without DOM).

import { flatBackgrounds } from './tracer.js';

const gap3 = (px, i, c) => Math.abs(px[i * 4] - c[0]) + Math.abs(px[i * 4 + 1] - c[1]) + Math.abs(px[i * 4 + 2] - c[2]);
const mid = list => { const s = list.slice().sort((a, b) => a - b); return s[s.length >> 1] ?? 0; };

/** Connected patches (4-neighbourhood) of a mask: [{ pixels, x0, y0, x1, y1 }]. */
function patches(mask, W, H, least, box = { x0: 0, y0: 0, x1: W - 1, y1: H - 1 }) {
  const seen = new Uint8Array(W * H), out = [];
  for (let sy = box.y0; sy <= box.y1; sy++) for (let sx = box.x0; sx <= box.x1; sx++) {
    const s = sy * W + sx;
    if (seen[s] || !mask[s]) continue;
    const pixels = [s]; seen[s] = 1;
    let x0 = sx, x1 = sx, y0 = sy, y1 = sy;
    for (let k = 0; k < pixels.length; k++) {
      const i = pixels[k], x = i % W, y = (i / W) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > box.x0 && mask[i - 1] && !seen[i - 1]) { seen[i - 1] = 1; pixels.push(i - 1); }
      if (x < box.x1 && mask[i + 1] && !seen[i + 1]) { seen[i + 1] = 1; pixels.push(i + 1); }
      if (y > box.y0 && mask[i - W] && !seen[i - W]) { seen[i - W] = 1; pixels.push(i - W); }
      if (y < box.y1 && mask[i + W] && !seen[i + W]) { seen[i + W] = 1; pixels.push(i + W); }
    }
    if (pixels.length >= least) out.push({ pixels, x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1 });
  }
  return out;
}

/** Colour of the page: the flat colour that dominates the rim of the picture. */
function pageColour(px, W, H, flats) {
  const rim = [];
  const inset = Math.max(2, Math.round(Math.min(W, H) * 0.012));
  for (let x = inset; x < W - inset; x += 2) rim.push(inset * W + x, (H - 1 - inset) * W + x);
  for (let y = inset; y < H - inset; y += 2) rim.push(y * W + inset, y * W + W - 1 - inset);
  let best = null;
  for (const c of flats) {
    const n = rim.filter(i => gap3(px, i, c) <= 12).length;
    if (!best || n > best.n) best = { c, n };
  }
  return best && best.n >= rim.length * 0.5 ? best.c : null;
}

/**
 * Nodes standing inside a box on a surface: everything the surface cannot
 * reach from the rim, reduced to parts thicker than lettering and strokes.
 */
export function bodiesInside(surface, W, H, box, T) {
  const w = box.x1 - box.x0 + 1, h = box.y1 - box.y0 + 1, open = new Uint8Array(w * h), stack = [];
  const push = (x, y) => { const k = y * w + x; if (!open[k] && surface[(y + box.y0) * W + x + box.x0]) { open[k] = 1; stack.push(k); } };
  // The outermost rows may be the blurred rim of the surface.
  for (let d = 0; d < 4; d++) {
    for (let x = 0; x < w; x++) { push(x, d); push(x, h - 1 - d); }
    for (let y = 0; y < h; y++) { push(d, y); push(w - 1 - d, y); }
  }
  while (stack.length) {
    const k = stack.pop(), x = k % w, y = (k / w) | 0;
    if (x) push(x - 1, y); if (x < w - 1) push(x + 1, y); if (y) push(x, y - 1); if (y < h - 1) push(x, y + 1);
  }
  // Opening with a square: a summed-area table answers "completely covered?".
  const size = Math.max(9, Math.round(T * 1.15)), sum = new Uint32Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) { let row = 0; for (let x = 0; x < w; x++) { row += open[y * w + x] ? 0 : 1; sum[(y + 1) * (w + 1) + x + 1] = sum[y * (w + 1) + x + 1] + row; } }
  const core = new Uint8Array(w * h);
  for (let y = 0; y + size <= h; y++) for (let x = 0; x + size <= w; x++) {
    if (sum[(y + size) * (w + 1) + x + size] - sum[y * (w + 1) + x + size] - sum[(y + size) * (w + 1) + x] + sum[y * (w + 1) + x] === size * size) core[y * w + x] = 1;
  }
  return patches(core, w, h, 1).map(c => ({ x0: c.x0 + box.x0, y0: c.y0 + box.y0, x1: c.x1 + size - 1 + box.x0, y1: c.y1 + size - 1 + box.y0 }))
    .map(b => ({ ...b, w: b.x1 - b.x0 + 1, h: b.y1 - b.y0 + 1 })).filter(b => b.w >= T * 1.7 && b.h >= T * 1.5);
}

/** Enough content to be a zone: several nodes, or one real node with room around it. */
const holds = (bodies, box, T) => {
  const inner = bodies.filter(b => b.w <= (box.x1 - box.x0) * 0.94 || b.h <= (box.y1 - box.y0) * 0.8);
  return inner.length >= 2 || inner.some(b => b.w >= T * 4 && b.h >= T * 2 && b.w * b.h <= (box.x1 - box.x0) * (box.y1 - box.y0) * 0.6);
};

/** Filled zones. Mutates `px`: their fill becomes the page colour. */
export function peelZones(px, W, H, T) {
  const flats = flatBackgrounds(px, W, H, new Uint8Array(W * H), { minShare: 0.012, limit: 10 });
  const page = flats.length > 1 ? pageColour(px, W, H, flats) : null;
  if (!page) return { zones: [], page };
  const zones = [];
  const least = T * 5;
  for (const fill of flats) {
    if (fill === page) continue;
    const apart = Math.abs(fill[0] - page[0]) + Math.abs(fill[1] - page[1]) + Math.abs(fill[2] - page[2]);
    const slack = Math.min(9, apart * 0.45), mask = new Uint8Array(W * H);
    for (let i = 0; i < mask.length; i++) if (gap3(px, i, fill) <= slack) mask[i] = 1;
    // Connectors cut a surface into pieces: bridge strokes, then look at the whole.
    const bridged = mask.slice(), R = 3;
    for (let y = 0; y < H; y++) for (let x = 0, last = -99; x < W; x++) if (mask[y * W + x]) { if (x - last > 1 && x - last <= 2 * R + 1) for (let k = last + 1; k < x; k++) bridged[y * W + k] = 1; last = x; }
    for (let x = 0; x < W; x++) for (let y = 0, last = -99; y < H; y++) if (mask[y * W + x]) { if (y - last > 1 && y - last <= 2 * R + 1) for (let k = last + 1; k < y; k++) bridged[k * W + x] = 1; last = y; }
    // Two surfaces close together are not one: page colour runs all the way
    // between them, while a connector shows as ink.
    let split = false;
    for (const patch of patches(bridged, W, H, least * least * 0.5)) for (const horizontal of [true, false]) {
      const long = horizontal ? patch.w : patch.h, from = horizontal ? patch.y0 : patch.x0, to = horizontal ? patch.y1 : patch.x1;
      if (long < least) continue;
      for (let line = from + T; line <= to - T; line++) {
        let surface = 0, open = 0;
        const spot = k => (horizontal ? line * W + patch.x0 + k : (patch.y0 + k) * W + line);
        for (let k = 0; k < long; k++) { const i = spot(k); if (mask[i]) surface++; else if (gap3(px, i, page) <= slack) open++; }
        if (surface > long * 0.05 || open < long * 0.8) continue;
        for (let k = 0; k < long; k++) bridged[spot(k)] = 0;
        split = true;
      }
    }
    if (split) for (let i = 0; i < mask.length; i++) if (mask[i]) bridged[i] = 1;
    for (const patch of patches(bridged, W, H, least * least * 0.5)) {
      patch.pixels = patch.pixels.filter(i => mask[i]);
      if (patch.w < least || patch.h < least || patch.pixels.length < patch.w * patch.h * 0.12) continue;
      // A rectangle: its surface runs along all four sides, and only there it ends.
      const own = new Uint8Array(W * H);
      for (const i of patch.pixels) own[i] = 1;
      const side = (horizontal, at, sign) => {
        let on = 0, over = 0, n = 0;
        const from = horizontal ? patch.x0 : patch.y0, to = horizontal ? patch.x1 : patch.y1;
        for (let k = from + 3; k <= to - 3; k += 2) {
          n++;
          const spot = d => { const x = horizontal ? k : at + sign * d, y = horizontal ? at + sign * d : k; return x >= 0 && y >= 0 && x < W && y < H ? y * W + x : -1; };
          if ([1, 3, 5].some(d => spot(-d) >= 0 && own[spot(-d)])) on++;
          if (spot(5) >= 0 && gap3(px, spot(5), fill) <= slack) over++;
        }
        return { on: on / Math.max(1, n), over: over / Math.max(1, n) };
      };
      const sides = [side(true, patch.y0, -1), side(true, patch.y1, 1), side(false, patch.x0, -1), side(false, patch.x1, 1)];
      if (sides.some(s => s.on < 0.55 || s.over > 0.3) || sides.reduce((a, s) => a + s.on, 0) < 3) continue;
      const box = { x0: patch.x0, y0: patch.y0, x1: patch.x1, y1: patch.y1 };
      if (!holds(bodiesInside(own, W, H, box, T), box, T)) continue;
      // Plain nodes in page colour would vanish together with the fill.
      const plain = new Uint8Array(W * H);
      for (let y = box.y0; y <= box.y1; y++) for (let x = box.x0; x <= box.x1; x++) if (gap3(px, y * W + x, page) <= slack) plain[y * W + x] = 1;
      const merges = patches(plain, W, H, T * T * 3, box).some(p => {
        if (p.h < T * 2.3) return false; // the cleared ground of a caption
        let rim = 0, bare = 0;
        for (const i of p.pixels) {
          const x = i % W;
          if (x <= box.x0 || x >= box.x1 || !plain[i - 1] === false && !plain[i + 1] === false) continue;
          const step = plain[i - 1] ? 1 : -1;
          rim++;
          let outlined = false;
          for (let d = 1; d <= 4; d++) { const j = i + step * d, a = gap3(px, j, fill), b = gap3(px, j, page); if (a + b > apart * 1.35 + 14) { outlined = true; break; } }
          if (!outlined) bare++;
        }
        return rim && bare > rim * 0.6;
      });
      // Outline of the zone: ink of a third colour right outside the fill.
      const ring = [];
      let thickness = 0;
      for (const [horizontal, at, sign] of [[true, patch.y0, -1], [true, patch.y1, 1], [false, patch.x0, -1], [false, patch.x1, 1]]) {
        const from = horizontal ? patch.x0 : patch.y0, to = horizontal ? patch.x1 : patch.y1, widths = [];
        for (let k = from + 12; k <= to - 12; k += 3) {
          let peak = null, wide = 0;
          for (let d = 1; d <= 5; d++) {
            const x = horizontal ? k : at + sign * d, y = horizontal ? at + sign * d : k;
            if (x < 0 || y < 0 || x >= W || y >= H) break;
            const i = y * W + x, off = Math.min(gap3(px, i, page), gap3(px, i, fill)), third = gap3(px, i, page) + gap3(px, i, fill) > apart * 1.35 + 14;
            if (!third) { if (wide) break; continue; }
            wide++; if (!peak || off > peak.off) peak = { off, i };
          }
          widths.push(wide);
          if (peak && wide <= 4) ring.push([px[peak.i * 4], px[peak.i * 4 + 1], px[peak.i * 4 + 2]]);
        }
        thickness = Math.max(thickness, mid(widths));
      }
      const samples = 2 * ((patch.w - 24) + (patch.h - 24)) / 3;
      const stroke = thickness && ring.length >= samples * 0.5 ? [0, 1, 2].map(k => mid(ring.map(c => c[k]))) : null;
      // Lanes and tables share their lines: such a line runs on past the corner.
      if (stroke) {
        const off = i => gap3(px, i, page) > 45 && gap3(px, i, fill) > 45, m = Math.max(1, thickness);
        const runsOn = (x, y, dx, dy) => { for (let d = 8; d <= T * 3.2; d++) { let hit = false; for (let q = -m - 1; q <= m + 1; q++) { const qx = x + dx * d + (dy ? q : 0), qy = y + dy * d + (dx ? q : 0); if (qx >= 0 && qy >= 0 && qx < W && qy < H && off(qy * W + qx)) { hit = true; break; } } if (!hit) return false; } return true; };
        if ([[patch.x0 - 1, patch.y0 - 1, -1, -1], [patch.x1 + 1, patch.y0 - 1, 1, -1], [patch.x0 - 1, patch.y1 + 1, -1, 1], [patch.x1 + 1, patch.y1 + 1, 1, 1]]
          .some(([x, y, dx, dy]) => runsOn(x, y, dx, 0) || runsOn(x, y, 0, dy))) continue;
      }
      let radius = 0;
      while (radius < 24 && !own[(patch.y0 + 1 + radius) * W + patch.x0 + 1 + radius]) radius++;
      zones.push({ ...box, fill, stroke, thickness: stroke ? thickness : 0, radius: radius >= 2 && radius < 24 ? Math.round((radius - 1) / 0.29) : 0, merges, mask: own, apart });
    }
  }
  // A zone keeps its fill when nodes in page colour stand on it.
  const kept = zones.filter(z => !z.merges);
  for (const zone of kept) {
    const { fill, apart, thickness } = zone, grow = thickness + 1;
    const x0 = Math.max(0, zone.x0 - grow), x1 = Math.min(W - 1, zone.x1 + grow), y0 = Math.max(0, zone.y0 - grow), y1 = Math.min(H - 1, zone.y1 + grow);
    const slack = Math.min(9, apart * 0.45), flat = new Uint8Array(W * H);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) { const i = y * W + x; if (gap3(px, i, fill) <= slack) flat[i] = 1; }
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      const i = y * W + x;
      let share = flat[i] ? 1 : 0;
      if (!share && ((x > x0 && flat[i - 1]) || (x < x1 && flat[i + 1]) || (y > y0 && flat[i - W]) || (y < y1 && flat[i + W]))) share = Math.max(0, 1 - gap3(px, i, fill) / 240);
      if (!share) continue;
      if (share === 1) for (let k = 0; k < 3; k++) px[i * 4 + k] = page[k];
      else for (let k = 0; k < 3; k++) px[i * 4 + k] = Math.max(0, Math.min(255, px[i * 4 + k] + (page[k] - fill[k]) * share));
    }
  }
  for (const zone of zones) delete zone.mask;
  return { zones, page };
}

/** Long thin solid strokes in rows (or columns): [{ at, from, to, thickness }]. */
function solidLines(contrast, W, H, horizontal, least, level) {
  const n = horizontal ? H : W, m = horizontal ? W : H, found = [];
  const at = horizontal ? (k, j) => k * W + j : (k, j) => j * W + k;
  for (let k = 2; k < n - 2; k++) {
    let from = -1, last = -1, hits = 0, thick = [];
    const flush = () => {
      if (from >= 0 && last - from >= least && hits >= (last - from) * 0.8) found.push({ at: k, from, to: last, hits, thickness: mid(thick) });
      from = -1; hits = 0; thick = [];
    };
    for (let j = 0; j < m; j++) {
      const i = at(k, j);
      let on = contrast[i] >= level;
      if (on) {
        let size = 1;
        for (let d = 1; d <= 6 && k - d >= 0 && contrast[at(k - d, j)] >= level; d++) size++;
        for (let d = 1; d <= 6 && k + d < n && contrast[at(k + d, j)] >= level; d++) size++;
        // Where a stroke crosses, the line itself goes on.
        if (size > 5) { if (from >= 0) last = j; continue; }
        if (from < 0) from = j;
        last = j; hits++; if (thick.length < 60) thick.push(size);
      } else if (from >= 0 && j - last > 3) flush();
    }
    flush();
  }
  found.sort((a, b) => b.hits - a.hits);
  const lines = [];
  for (const line of found) if (!lines.some(o => Math.abs(o.at - line.at) <= 4 && Math.min(o.to, line.to) - Math.max(o.from, line.from) > 0)) lines.push(line);
  return lines;
}

/** Closed solid rectangles that hold nodes. */
export function findSolidFrames(px, W, H, contrast, T, page = [255, 255, 255], level = 18) {
  const least = T * 5, rows = solidLines(contrast, W, H, true, least, level), columns = solidLines(contrast, W, H, false, least, level);
  if (rows.length > 260 || columns.length > 260) return [];
  const colour = (line, horizontal) => line.colour ||= (() => {
    const picks = [];
    // The strongest pixel across the line: a neighbouring row may be its pale rim.
    for (let j = line.from; j <= line.to; j += 2) {
      let best = -1;
      for (let d = -2; d <= 2; d++) { const i = horizontal ? (line.at + d) * W + j : j * W + line.at + d; if (contrast[i] >= level && (best < 0 || contrast[i] > contrast[best])) best = i; }
      if (best >= 0) picks.push(best);
    }
    picks.sort((a, b) => contrast[b] - contrast[a]);
    const top = picks.slice(picks.length >> 2, Math.max(3, picks.length * 3 >> 2));
    return [0, 1, 2].map(k => mid(top.map(i => px[i * 4 + k])));
  })();
  // Anti-aliasing makes the sides differently pale: compare the direction in
  // which their colour leaves the page colour.
  const same = (a, b) => {
    const u = a.map((v, k) => v - page[k]), v = b.map((w, k) => w - page[k]), m = Math.hypot(...u), n = Math.hypot(...v);
    return (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (m * n || 1) > 0.93 && Math.min(m, n) > Math.max(m, n) * 0.3;
  };
  // Corners may be rounded; a line that runs on past a corner is a connector.
  // A badge in the corner of a frame covers the beginning of both lines.
  const solidBit = (line, horizontal, from, to) => {
    if (to - from > T * 4) return false;
    for (let j = from + 2; j < to; j++) if (contrast[horizontal ? line.at * W + j : j * W + line.at] < level) return false;
    return true;
  };
  const spans = (line, from, to, horizontal) => (line.from <= from + 16 || solidBit(line, horizontal, from, line.from)) && (line.to >= to - 16 || solidBit(line, horizontal, line.to, to))
    && line.from >= from - 6 && line.to <= to + 6;
  const alike = (a, b) => Math.abs(a.from - b.from) <= 14 || Math.abs(a.from - b.from) <= T * 4 && (solidBit(a, true, b.from, a.from) || solidBit(b, true, a.from, b.from));
  const found = [];
  for (const top of rows) for (const bottom of rows) {
    if (bottom.at - top.at < least || !alike(top, bottom) || Math.abs(top.to - bottom.to) > 14 || !same(colour(top, true), colour(bottom, true))) continue;
    const left = columns.find(c => Math.abs(c.at - Math.min(top.from, bottom.from)) <= 14 && spans(c, top.at, bottom.at, false) && same(colour(c, false), colour(top, true)));
    const right = left && columns.find(c => c !== left && Math.abs(c.at - Math.max(top.to, bottom.to)) <= 14 && spans(c, top.at, bottom.at, false) && same(colour(c, false), colour(top, true)));
    if (!right || right.at - left.at < least || !spans(top, left.at, right.at, true) || !spans(bottom, left.at, right.at, true)) continue;
    const miss = [left, right].reduce((a, c) => a + Math.abs(c.from - top.at) + Math.abs(c.to - bottom.at), 0);
    found.push({ x0: left.at, y0: top.at, x1: right.at, y1: bottom.at, miss, parts: [top, bottom, left, right],
      radius: Math.max(0, Math.min(top.from - left.at, bottom.from - left.at, right.at - top.to, right.at - bottom.to)) });
  }
  // Stacked lanes: the line of the neighbour nearly fits as well.
  found.sort((a, b) => a.miss - b.miss);
  for (let i = 0; i < found.length; i++) for (let j = found.length - 1; j > i; j--) {
    const a = found[i], b = found[j];
    if (Math.abs(a.x0 - b.x0) + Math.abs(a.x1 - b.x1) + Math.abs(a.y0 - b.y0) + Math.abs(a.y1 - b.y1) <= 28) found.splice(j, 1);
  }
  found.sort((a, b) => (b.x1 - b.x0) * (b.y1 - b.y0) - (a.x1 - a.x0) * (a.y1 - a.y0));
  const surface = new Uint8Array(W * H);
  for (let i = 0; i < surface.length; i++) if (contrast[i] < level) surface[i] = 1;
  return found.filter(f => {
    // Tables and classes: full-width dividers below the header zone.
    const divided = rows.some(r => r.at > f.y0 + T * 2.6 && r.at < f.y1 - 6 && spans(r, f.x0, f.x1, true));
    if (divided || columns.some(c => c.at > f.x0 + T * 2.6 && c.at < f.x1 - 6 && spans(c, f.y0, f.y1, false))) return false;
    const box = { x0: f.x0 + 4, y0: f.y0 + 4, x1: f.x1 - 4, y1: f.y1 - 4 };
    return holds(bodiesInside(surface, W, H, box, T).filter(b => b.y0 > box.y0 + 2 || b.h > T * 2.6), box, T);
  }).map(f => ({ x0: f.x0, y0: f.y0, x1: f.x1, y1: f.y1, radius: f.radius >= 4 ? f.radius : 0, solid: true, dash: 0, gap: 0, thickness: mid(f.parts.map(p => p.thickness)),
    color: [0, 1, 2].map(k => mid(f.parts.map((p, i) => colour(p, i < 2)[k]))) }));
}

/**
 * Stick figures: a round head on a stem with arms and two legs. Connectors
 * usually end at their arms, so they never stand alone as a component.
 */
export function findFigures(contrast, W, H, level = 24) {
  const ink = (x, y) => x >= 0 && y >= 0 && x < W && y < H && contrast[Math.round(y) * W + Math.round(x)] >= level;
  const near = (x, y, r = 1) => { for (let dx = -r; dx <= r; dx++) if (ink(x + dx, y)) return true; return false; };
  const blank = new Uint8Array(W * H);
  for (let i = 0; i < blank.length; i++) if (contrast[i] < level) blank[i] = 1;
  const seen = new Uint8Array(W * H), out = [];
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const s = y * W + x;
    if (!blank[s] || seen[s] || blank[s - W]) continue;
    const hole = [s]; seen[s] = 1;
    let closed = true, x0 = x, x1 = x, y0 = y, y1 = y;
    for (let k = 0; k < hole.length && closed; k++) {
      const i = hole[k], cx = i % W, cy = (i / W) | 0;
      if (hole.length > 1300 || cx < 1 || cy < 1 || cx >= W - 1 || cy >= H - 1) { closed = false; break; }
      x0 = Math.min(x0, cx); x1 = Math.max(x1, cx); y0 = Math.min(y0, cy); y1 = Math.max(y1, cy);
      for (const j of [i - 1, i + 1, i - W, i + W]) if (blank[j] && !seen[j]) { seen[j] = 1; hole.push(j); }
    }
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    if (!closed || w < 5 || h < 5 || w > 36 || Math.abs(w - h) > Math.max(2, w * 0.28) || hole.length < w * h * 0.62 || hole.length > w * h * 0.93) continue;
    const d = Math.max(w, h) + 3, cx = (x0 + x1) / 2;
    let ring = 0;
    while (ring < 6 && blank[Math.round(y1 + 1 + ring) * W + Math.round(cx)]) ring++;
    // Stem straight below the head.
    let end = y1 + 1, miss = 0;
    for (let yy = y1 + 1; yy < y1 + d * 4 && miss <= 1; yy++) if (near(cx, yy)) { end = yy; miss = 0; } else miss++;
    if (end - y1 < d * 0.6) continue;
    // Arms: ink on both sides at the same height along the stem.
    let arms = null;
    for (let yy = y1 + 3; yy <= Math.min(end + 1, y1 + d * 1.7); yy++) {
      const reach = sign => { let r = 0, m = 0; for (let k = 1; k <= d * 1.8 && m <= 1; k++) if (ink(cx + sign * k, yy) || ink(cx + sign * k, yy + 1)) { r = k; m = 0; } else m++; return r; };
      const a = reach(-1), b = reach(1);
      if (Math.min(a, b) >= d * 0.5 && (!arms || Math.min(a, b) > arms.reach)) arms = { reach: Math.min(a, b), y: yy };
    }
    if (!arms) continue;
    // Legs spread below the arms, evenly to both sides.
    const spread = yy => { for (let k = Math.ceil(d * 1.5); k >= 2; k--) if ([0, 1, -1, 2, -2].some(q => ink(cx - k + q, yy)) && [0, 1, -1, 2, -2].some(q => ink(cx + k + q, yy)) && !near(cx, yy, 0)) return k; return 0; };
    let foot = 0, wide = 0, steps = 0;
    for (let yy = arms.y + 3; yy < arms.y + d * 3.4; yy++) { const k = spread(yy); if (k && k >= wide - 1 && k <= wide + 6 + steps) { wide = k; foot = yy; steps++; } else if (steps > 3) break; }
    if (steps < 4 || wide < d * 0.3) continue;
    const half = Math.round(Math.max(wide + 1, Math.min(arms.reach, d * 1.25)));
    out.push({ x0: Math.max(0, Math.round(cx) - half), x1: Math.min(W - 1, Math.round(cx) + half), y0: Math.max(0, y0 - 3), y1: Math.min(H - 1, foot + 1) });
  }
  return out.map(b => {
    const w = b.x1 - b.x0 + 3, h = b.y1 - b.y0 + 3, silhouette = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (!x || !y || x === w - 1 || y === h - 1) silhouette[y * w + x] = 1;
    return { ...b, w, h, silhouette, x0Mask: b.x0 - 1, y0Mask: b.y0 - 1, area: (w - 2) * (h - 2), solid: 1, vivid: false, figure: true };
  });
}

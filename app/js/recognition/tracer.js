// Connector tracing.
//
// Connected components are the wrong unit for connectors: one crossing fuses
// two relations into one blob, a caption or a dash pattern splits one relation
// into many. This module works on straight stroke segments instead. A segment
// is grown along its own direction, straight through crossings, dash gaps and
// captions, until it reaches a node or its ink ends. Segments are then chained
// at corners and junctions, and every chain that joins two nodes is a relation.
//
// Ink is contrast against the dominant flat colours of the picture (page,
// containers, lanes), so connectors on filled containers and in dark mode are
// treated exactly like connectors on white paper.
//
// All functions are pure and operate on plain arrays (testable without DOM).

const NODE_BAND = 1.5;   // px outside a node outline that still belong to it
const TEXT_PAD = 5;      // captions interrupt their connector a little earlier
const SOLID_GAP = 3;     // anti-aliasing gap inside a solid stroke
const DASH_GAP = 13;     // largest gap between two dashes
const DASH_MAX = 26;     // longest run that still counts as a dash
const MAX_STROKE = 9;    // wider ink is a body, not a stroke

/** Dominant flat colours outside the nodes; strokes never qualify. */
export function flatBackgrounds(px, W, H, blocked, { minShare = 0.006, limit = 8 } = {}) {
  const bins = new Map();
  let total = 0;
  const reach = 3;
  const same = (p, q) => Math.abs(px[p] - px[q]) + Math.abs(px[p + 1] - px[q + 1]) + Math.abs(px[p + 2] - px[q + 2]) <= 18;
  for (let y = reach; y < H - reach; y += 2) {
    for (let x = reach; x < W - reach; x += 2) {
      const i = y * W + x;
      if (blocked[i]) continue;
      total++;
      const p = i * 4;
      if (!same(p, p + reach * 4) || !same(p, p - reach * 4)
          || !same(p, p + reach * W * 4) || !same(p, p - reach * W * 4)) continue;
      const key = (px[p] >> 3) << 10 | (px[p + 1] >> 3) << 5 | px[p + 2] >> 3;
      let bin = bins.get(key);
      if (!bin) bins.set(key, bin = { n: 0, r: 0, g: 0, b: 0 });
      bin.n++; bin.r += px[p]; bin.g += px[p + 1]; bin.b += px[p + 2];
    }
  }
  const colors = [];
  for (const bin of [...bins.values()].sort((a, b) => b.n - a.n)) {
    if (bin.n < total * minShare || colors.length >= limit) break;
    const c = [bin.r / bin.n, bin.g / bin.n, bin.b / bin.n];
    if (colors.every(o => Math.abs(o[0] - c[0]) + Math.abs(o[1] - c[1]) + Math.abs(o[2] - c[2]) > 18)) colors.push(c);
  }
  return colors;
}

/** Contrast (0..255) of every pixel to the nearest flat background colour. */
export function contrastMap(px, W, H, backgrounds) {
  const out = new Uint8Array(W * H);
  if (!backgrounds.length) return out;
  for (let i = 0, p = 0; i < out.length; i++, p += 4) {
    let best = 765;
    for (const c of backgrounds) {
      const d = Math.abs(px[p] - c[0]) + Math.abs(px[p + 1] - c[1]) + Math.abs(px[p + 2] - c[2]);
      if (d < best) best = d;
    }
    out[i] = Math.min(255, best / 3);
  }
  return out;
}

/** Fill small enclosed holes whose tip points at a node nearby. */
function closeHollowHeads(ink, contrast, node, text, W, H) {
  const seen = new Uint8Array(W * H), filled = [];
  const limit = 700;
  for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
    const start = y * W + x;
    // Holes begin right below an ink pixel; scanning those is enough.
    if (seen[start] || ink[start] || node[start] || text[start] === 2 || !ink[start - W]) continue;
    const hole = [start];
    seen[start] = 1;
    let closed = true, x0 = x, x1 = x, y0 = y, y1 = y;
    for (let k = 0; k < hole.length; k++) {
      const i = hole[k], cx = i % W, cy = (i / W) | 0;
      if (hole.length > limit || cx < 1 || cy < 1 || cx >= W - 1 || cy >= H - 1) { closed = false; break; }
      x0 = Math.min(x0, cx); x1 = Math.max(x1, cx); y0 = Math.min(y0, cy); y1 = Math.max(y1, cy);
      for (const j of [i - 1, i + 1, i - W, i + W]) {
        if (node[j] || text[j] === 2) { closed = false; break; }
        if (!seen[j] && !ink[j]) { seen[j] = 1; hole.push(j); }
      }
      if (!closed) break;
    }
    const w = x1 - x0 + 1, h = y1 - y0 + 1;
    if (!closed || hole.length < 12 || w < 4 || h < 4 || Math.max(w, h) > 40 || Math.max(w, h) > Math.min(w, h) * 2.6) continue;
    let near = false;
    for (let yy = Math.max(0, y0 - 12); yy <= Math.min(H - 1, y1 + 12) && !near; yy += 2) {
      for (let xx = Math.max(0, x0 - 12); xx <= Math.min(W - 1, x1 + 12); xx += 2) if (node[yy * W + xx]) { near = true; break; }
    }
    if (!near) continue;
    for (const i of hole) { ink[i] = 1; contrast[i] = Math.max(contrast[i], 160); filled.push(i); }
  }
  return filled;
}

/** A "caption" whose ink is one thin row is a stroke (dashes read as text). */
export function captionIsStroke(ink, W, H, t) {
  const x0 = Math.max(0, Math.floor(t.x0)), x1 = Math.min(W - 1, Math.ceil(t.x1));
  const y0 = Math.max(0, Math.floor(t.y0)), y1 = Math.min(H - 1, Math.ceil(t.y1));
  if (x1 - x0 < 8) return false;
  const rows = [];
  let total = 0;
  for (let y = y0; y <= y1; y++) {
    let n = 0;
    for (let x = x0; x <= x1; x++) n += ink[y * W + x];
    rows.push(n); total += n;
  }
  let band = 0;
  for (let i = 0; i < rows.length; i++) band = Math.max(band, rows[i] + (rows[i + 1] || 0) + (rows[i + 2] || 0));
  return total >= 6 && band >= total * 0.85;
}

/**
 * Trace all relations.
 *  px, W, H   RGBA pixels
 *  shapes     [{x0,y0,x1,y1, container?}] in source order
 *  distance   (shapeIndex, x, y) => signed distance to that outline
 *  texts      caption boxes [{x0,y0,x1,y1}]
 * Returns { lines, ink, segments }: every line carries route, startShape and
 * endShape (index or null), dashed, thickness, strokeRgb and support.
 */
export function traceConnectors({ px, W, H, shapes, distance, texts = [], inkThreshold = 26 }) {
  const N = W * H;
  // --- maps -----------------------------------------------------------------
  const node = new Int16Array(N); // shape index + 1 of the node covering a pixel
  const order = shapes.map((s, i) => i).filter(i => !shapes[i].container)
    .sort((a, b) => area(shapes[b]) - area(shapes[a]));
  for (const i of order) {
    const s = shapes[i];
    const x0 = Math.max(0, Math.floor(s.x0 - 3)), x1 = Math.min(W - 1, Math.ceil(s.x1 + 3));
    const y0 = Math.max(0, Math.floor(s.y0 - 3)), y1 = Math.min(H - 1, Math.ceil(s.y1 + 3));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
      if (distance(i, x + 0.5, y + 0.5) <= NODE_BAND) node[y * W + x] = i + 1;
    }
  }
  const backgrounds = flatBackgrounds(px, W, H, node);
  const contrast = contrastMap(px, W, H, backgrounds);
  const ink = new Uint8Array(N);
  for (let i = 0; i < N; i++) if (contrast[i] >= inkThreshold) ink[i] = 1;
  const strokeCaptions = texts.filter(t => captionIsStroke(ink, W, H, t));
  texts = texts.filter(t => !strokeCaptions.includes(t));
  const text = new Uint8Array(N); // 2 = caption, 1 = its margin
  for (const [pad, value] of [[TEXT_PAD, 1], [1, 2]]) {
    for (const t of texts) {
      // Caption boxes hug the capitals; accents and descenders stick out.
      const tall = Math.max(pad, (t.y1 - t.y0) * 0.22);
      const x0 = Math.max(0, Math.floor(t.x0 - pad)), x1 = Math.min(W - 1, Math.ceil(t.x1 + pad));
      const y0 = Math.max(0, Math.floor(t.y0 - tall)), y1 = Math.min(H - 1, Math.ceil(t.y1 + tall));
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) text[y * W + x] = value;
    }
  }
  // A connector may pass between two lines of its caption: that space is caption too.
  for (const t of texts) for (const o of texts) {
    const h = Math.min(t.y1 - t.y0, o.y1 - o.y0), x0 = Math.max(t.x0, o.x0), x1 = Math.min(t.x1, o.x1);
    if (o.y0 <= t.y0 || o.y0 - t.y1 > h * 0.9 || x1 - x0 < Math.min(t.x1 - t.x0, o.x1 - o.x0) * 0.6) continue;
    for (let y = Math.max(0, Math.floor(t.y1)); y <= Math.min(H - 1, Math.ceil(o.y0)); y++) {
      for (let x = Math.max(0, Math.floor(Math.min(t.x0, o.x0))); x <= Math.min(W - 1, Math.ceil(Math.max(t.x1, o.x1))); x++) text[y * W + x] = 2;
    }
  }
  // Hollow arrow heads (UML) split the stroke into two flanks. Closed they are
  // traced through the middle like filled ones; `ink` itself stays untouched
  // so the marker is still classified as hollow.
  const outlineInk = ink.slice();
  const markers = closeHollowHeads(ink, contrast, node, text, W, H);
  const free = i => ink[i] && !node[i] && text[i] !== 2;

  // Outlines of frames: a stroke may cross them but never follows them.
  const frames = shapes.map((shape, i) => i).filter(i => shapes[i].container && !shapes[i].erased);
  const followsFrame = (x, y) => frames.some(i => {
    const s = shapes[i];
    if (x < s.x0 - 5 || x > s.x1 + 5 || y < s.y0 - 5 || y > s.y1 + 5) return false;
    return onFrame(s, distance(i, x, y), x, y);
  });

  // --- segment growing --------------------------------------------------------
  /** Ink centre across the stroke at (x, y); null without ink. */
  const across = (x, y, nx, ny, reach, level) => {
    let sum = 0, mass = 0;
    for (let k = -reach; k <= reach; k++) {
      const qx = Math.floor(x + nx * k), qy = Math.floor(y + ny * k);
      if (qx < 0 || qy < 0 || qx >= W || qy >= H) continue;
      const i = qy * W + qx;
      if (contrast[i] < level) continue;
      sum += k * contrast[i]; mass += contrast[i];
    }
    return mass ? sum / mass : null;
  };
  /** March from (x, y) along (dx, dy); collects ink centres and stops at a node or when ink ends. */
  const march = (x, y, dx, dy, limit, samples = null, track = false, level = inkThreshold, half = 1) => {
    const nx = -dy, ny = dx;
    // `side` follows the stroke when the assumed direction is slightly off, so
    // a long line never slides out from under its own ray.
    let gap = 0, run = 0, hits = 0, captions = 0, end = 0, hitNode = 0, gaps = 0, side = 0, sideEnd = 0, afterCaption = false, stretch = 0, covered = 0;
    const runs = [];
    for (let t = 1; t <= limit; t++) {
      const qx = x + dx * t + nx * side, qy = y + dy * t + ny * side;
      const ix = Math.floor(qx), iy = Math.floor(qy);
      if (ix < 0 || iy < 0 || ix >= W || iy >= H) break;
      const i = iy * W + ix;
      if (node[i]) {
        hitNode = node[i];
        // A caption box that reaches up to the node hides the last stretch.
        if (afterCaption && hits && covered > end && t - covered <= 6) end = t - 1;
        break;
      }
      if (text[i] === 2) {
        // The space a caption clears around itself belongs to the caption.
        if (contrast[i] >= level) covered = t;
        captions += 1 + gap; gap = 0; afterCaption = true; continue;
      }
      let offset = across(qx, qy, nx, ny, 1, level);
      if (offset !== null && half > 1) offset = across(qx, qy, nx, ny, half, level) ?? offset;
      if (offset !== null) {
        if (afterCaption) { captions += gap; gap = 0; afterCaption = false; }
        if (gap > SOLID_GAP) run = 0;
        if (gap >= 2) { gaps++; runs.push(stretch); stretch = 0; }
        stretch++;
        gap = 0; run++; hits++; end = t;
        if (track) { side += Math.max(-0.12, Math.min(0.12, offset * 0.25)); sideEnd = side; }
        if (samples) samples.push(qx + nx * offset, qy + ny * offset);
      } else {
        if (text[i]) { captions++; continue; }
        gap++;
        if (gap > (run > DASH_MAX && !afterCaption ? SOLID_GAP : DASH_GAP)) break;
      }
    }
    // A node counts as reached only while the ink leads up to it.
    if (hitNode && gap > (gaps ? DASH_GAP : 6)) hitNode = 0;
    runs.push(stretch);
    return { end, hits, captions, hitNode, gaps, side: sideEnd, runs };
  };
  /** What a plain `march` scores (hits, less 0.15 per empty pixel), without its bookkeeping. */
  const probe = { score: 0, hitNode: 0 };
  const scan = (x, y, dx, dy, limit, level) => {
    let gap = 0, run = 0, hits = 0, captions = 0, end = 0, hitNode = 0, gaps = 0, afterCaption = false, covered = 0;
    for (let t = 1; t <= limit; t++) {
      const qx = x + dx * t, qy = y + dy * t;
      const ix = Math.floor(qx), iy = Math.floor(qy);
      if (ix < 0 || iy < 0 || ix >= W || iy >= H) break;
      const i = iy * W + ix;
      if (node[i]) {
        hitNode = node[i];
        if (afterCaption && hits && covered > end && t - covered <= 6) end = t - 1;
        break;
      }
      if (text[i] === 2) {
        if (contrast[i] >= level) covered = t;
        captions += 1 + gap; gap = 0; afterCaption = true; continue;
      }
      let on = contrast[i] >= level;
      if (!on) {
        const ax = Math.floor(qx + dy), ay = Math.floor(qy - dx);
        on = ax >= 0 && ay >= 0 && ax < W && ay < H && contrast[ay * W + ax] >= level;
      }
      if (!on) {
        const bx = Math.floor(qx - dy), by = Math.floor(qy + dx);
        on = bx >= 0 && by >= 0 && bx < W && by < H && contrast[by * W + bx] >= level;
      }
      if (on) {
        if (afterCaption) { captions += gap; gap = 0; afterCaption = false; }
        if (gap > SOLID_GAP) run = 0;
        if (gap >= 2) gaps++;
        gap = 0; run++; hits++; end = t;
      } else {
        if (text[i]) { captions++; continue; }
        gap++;
        if (gap > (run > DASH_MAX && !afterCaption ? SOLID_GAP : DASH_GAP)) break;
      }
    }
    if (hitNode && gap > (gaps ? DASH_GAP : 6)) hitNode = 0;
    probe.score = hits - 0.15 * Math.max(0, end - hits - captions);
    probe.hitNode = hitNode;
  };
  const fit = samples => {
    const n = samples.length / 2;
    let mx = 0, my = 0;
    for (let i = 0; i < samples.length; i += 2) { mx += samples[i]; my += samples[i + 1]; }
    mx /= n; my /= n;
    let xx = 0, xy = 0, yy = 0;
    for (let i = 0; i < samples.length; i += 2) {
      const a = samples[i] - mx, b = samples[i + 1] - my;
      xx += a * a; xy += a * b; yy += b * b;
    }
    const angle = 0.5 * Math.atan2(2 * xy, xx - yy);
    return { x: mx, y: my, dx: Math.cos(angle), dy: Math.sin(angle) };
  };
  /** All ink lies in the margin of captions: lettering that sticks out of its box. */
  const onlyBesideCaptions = samples => {
    for (let i = 0; i < samples.length; i += 2) if (!text[Math.floor(samples[i + 1]) * W + Math.floor(samples[i])]) return false;
    return true;
  };
  const ANGLES = Array.from({ length: 90 }, (_, k) => [Math.cos(k * Math.PI / 90), Math.sin(k * Math.PI / 90)]);
  const runWidth = (x, y, dx, dy) => {
    let width = 1;
    for (const sign of [1, -1]) {
      for (let k = 1; k <= MAX_STROKE + 2; k++) {
        const qx = Math.floor(x + dx * k * sign), qy = Math.floor(y + dy * k * sign);
        if (qx < 0 || qy < 0 || qx >= W || qy >= H || !ink[qy * W + qx]) break;
        width++;
      }
    }
    return width;
  };
  const grow = (sx, sy) => {
    let best = null, peak = 0;
    // What counts as a gap depends on the stroke itself: pale lines must not
    // break up, and the blurred space between dark dashes is still a gap.
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      const qx = Math.floor(sx) + dx, qy = Math.floor(sy) + dy;
      if (qx >= 0 && qy >= 0 && qx < W && qy < H) peak = Math.max(peak, contrast[qy * W + qx]);
    }
    const level = Math.max(inkThreshold * 0.6, Math.min(60, peak * 0.4));
    for (const [dx, dy] of ANGLES) {
      scan(sx, sy, dx, dy, 70, level);
      const ahead = probe.hitNode; let score = probe.score;
      scan(sx, sy, -dx, -dy, 70, level);
      score += probe.score;
      if (!best || score > best.score) best = { score, dx, dy, bridge: ahead && probe.hitNode && ahead !== probe.hitNode };
    }
    // Closely spaced nodes are joined by very short connectors.
    const least = best?.bridge ? 4 : 7;
    if (!best || best.score < least) return null;
    // Start in the middle of the stroke: on a thick line the seed may sit at
    // its edge, and two parallel readings of one stroke would follow.
    const width = Math.min(MAX_STROKE + 1, runWidth(sx, sy, -best.dy, best.dx));
    const half = Math.max(1, Math.ceil(width / 2));
    const shift = across(sx, sy, -best.dy, best.dx, width, level) ?? 0;
    let line = { x: sx - best.dy * shift, y: sy + best.dx * shift, dx: best.dx, dy: best.dy };
    for (const limit of [70, 180, 500, 4000]) {
      const samples = [line.x, line.y];
      march(line.x, line.y, line.dx, line.dy, limit, samples, true, level, half);
      march(line.x, line.y, -line.dx, -line.dy, limit, samples, true, level, half);
      if (samples.length < least * 2) return null;
      const next = fit(samples);
      if (next.dx * line.dx + next.dy * line.dy < 0) { next.dx = -next.dx; next.dy = -next.dy; }
      // Keep the anchor on ink: project the seed centre onto the fitted line.
      const t = (line.x - next.x) * next.dx + (line.y - next.y) * next.dy;
      line = { x: next.x + next.dx * t, y: next.y + next.dy * t, dx: next.dx, dy: next.dy };
    }
    const samples = [];
    const f = march(line.x, line.y, line.dx, line.dy, 4000, samples, true, level, half);
    const b = march(line.x, line.y, -line.dx, -line.dy, 4000, samples, true, level, half);
    // Started in a scrap beyond the end of a solid stroke, the ray bridges the
    // space between both like the gap of a dash. The scrap is cut off again.
    const spots = [];
    for (let i = 0; i < samples.length; i += 2) spots.push((samples[i] - line.x) * line.dx + (samples[i + 1] - line.y) * line.dy);
    spots.sort((p, q) => p - q);
    const stretches = [];
    for (const t of spots) { const last = stretches.at(-1); if (last && t - last[1] <= SOLID_GAP + 1.5) last[1] = t; else stretches.push([t, t]); }
    const clear = (p, q) => { for (let t = p + 1; t < q; t++) { const x = Math.floor(line.x + line.dx * t), y = Math.floor(line.y + line.dy * t); if (x < 0 || y < 0 || x >= W || y >= H || text[y * W + x]) return false; } return true; };
    const solidRun = stretches.reduce((best, r) => (!best || r[1] - r[0] > best[1] - best[0] ? r : best), null);
    if (stretches.length > 1 && stretches.length <= 4 && solidRun[1] - solidRun[0] > DASH_MAX * 1.4) {
      const k = stretches.indexOf(solidRun), size = r => r[1] - r[0];
      const scrap = (next, front) => next && size(next) <= 14 && (front ? next[0] - solidRun[1] : solidRun[0] - next[1]) > 5.5 && (front ? clear(solidRun[1], next[0]) : clear(next[1], solidRun[0]));
      const front = scrap(stretches[k + 1], true), back = scrap(stretches[k - 1], false);
      // A seed on the scrap itself says nothing about the stroke; another one will.
      if ((front || back) && (solidRun[0] > 0 || solidRun[1] < 0)) return null;
      if (front) { f.end = solidRun[1]; f.hitNode = 0; }
      if (back) { b.end = -solidRun[0]; b.hitNode = 0; }
      if (front || back) {
        for (let i = samples.length - 2; i >= 0; i -= 2) {
          const t = (samples[i] - line.x) * line.dx + (samples[i + 1] - line.y) * line.dy;
          if (t > f.end + 1 || t < -b.end - 1) samples.splice(i, 2);
        }
        f.hits = samples.length / 2; b.hits = 0;
      }
    }
    // Behind a caption a stroke continues as a stroke. What only lies across the
    // ray there is the edge of another line that passes by.
    const passing = (scrap, before) => {
      if (scrap[1] - scrap[0] > width + 1.5 || clear(Math.min(scrap[1], before[1]), Math.max(scrap[0], before[0]))) return false;
      const t = (scrap[0] + scrap[1]) / 2, x = line.x + line.dx * t, y = line.y + line.dy * t;
      return [-1, 1].some(side => [4, 5, 6, 7, 8].every(k => {
        const qx = Math.floor(x - line.dy * (k + width / 2) * side), qy = Math.floor(y + line.dx * (k + width / 2) * side);
        return qx >= 0 && qy >= 0 && qx < W && qy < H && contrast[qy * W + qx] >= level;
      }));
    };
    if (stretches.length > 1) {
      const beyond = !f.hitNode && passing(stretches.at(-1), stretches.at(-2)), ahead = !b.hitNode && passing(stretches[0], stretches[1]);
      if ((beyond && stretches.at(-1)[0] <= 0) || (ahead && stretches[0][1] >= 0)) return null;
      const from = ahead ? stretches[1][0] : -Infinity, to = beyond ? stretches.at(-2)[1] : Infinity;
      if (from > 0 || to < 0) return null;
      if (beyond) { f.end = to; f.captions = 0; }
      if (ahead) { b.end = -from; b.captions = 0; }
      if (beyond || ahead) {
        for (let i = samples.length - 2; i >= 0; i -= 2) {
          const t = (samples[i] - line.x) * line.dx + (samples[i + 1] - line.y) * line.dy;
          if (t > to + 1 || t < from - 1) samples.splice(i, 2);
        }
        f.hits = samples.length / 2; b.hits = 0;
      }
    }
    const length = f.end + b.end, hits = f.hits + b.hits;
    if (hits < least) return null;
    // Between two scraps of ink a slanted line fits through any caption.
    if (f.captions + b.captions > hits * 1.5) {
      if (Math.max(Math.abs(line.dx), Math.abs(line.dy)) < 0.995) return null;
      // So does a level one along the feet of brackets and descenders.
      if (!f.hitNode && !b.hitNode && onlyBesideCaptions(samples)) return null;
    }
    const widths = [];
    for (let i = 0; i < samples.length; i += Math.max(2, 2 * Math.floor(samples.length / 40))) {
      let sum = 0, peak = 0;
      for (let k = -5; k <= 5; k++) {
        const qx = Math.floor(samples[i] - line.dy * k), qy = Math.floor(samples[i + 1] + line.dx * k);
        if (qx < 0 || qy < 0 || qx >= W || qy >= H) continue;
        const c = contrast[qy * W + qx];
        if (c < 8) continue;
        sum += c; if (c > peak) peak = c;
      }
      if (peak) widths.push(sum / peak);
    }
    widths.sort((p, q) => p - q);
    const thickness = widths[widths.length >> 1] || 1;
    if (thickness > MAX_STROKE) return null;
    const visible = Math.max(1, length - f.captions - b.captions);
    const seg = {
      a: { x: line.x - line.dx * b.end + line.dy * b.side, y: line.y - line.dy * b.end - line.dx * b.side, node: b.hitNode },
      b: { x: line.x + line.dx * f.end - line.dy * f.side, y: line.y + line.dy * f.end + line.dx * f.side, node: f.hitNode },
      dx: line.dx, dy: line.dy, length, hits, thickness,
      support: Math.min(1, hits / visible), gaps: f.gaps + b.gaps, samples,
      dashed: hits / visible < 0.84 && isDashed([...f.runs.slice(1), ...b.runs.slice(1), f.runs[0] + b.runs[0]], hits),
    };
    const forward = [], backward = [];
    for (let i = 0; i < samples.length; i += 2) {
      const p = { x: samples[i], y: samples[i + 1] };
      ((p.x - line.x) * line.dx + (p.y - line.y) * line.dy > 0 ? forward : backward).push(p);
    }
    bend(seg, forward, backward, level, half);
    return seg;
  };
  /** Follow the stroke beyond a loose end along a gentle curve. */
  const follow = (points, level, half, dashed) => {
    const out = [];
    if (points.length < 8) return { out, node: 0 };
    let p = points.at(-1);
    const back = points[Math.max(0, points.length - 14)];
    let angle = Math.atan2(p.y - back.y, p.x - back.x), gap = 0, hidden = 0, framed = 0;
    p = { ...p };
    const headings = [];
    for (let step = 0; step < 3000; step++) {
      p.x += Math.cos(angle); p.y += Math.sin(angle);
      const ix = Math.floor(p.x), iy = Math.floor(p.y);
      if (ix < 0 || iy < 0 || ix >= W || iy >= H) break;
      const i = iy * W + ix;
      if (node[i]) return { out, node: gap <= 6 ? node[i] : 0 };
      if (text[i] === 2) { if (++hidden > 60) break; continue; }
      const nx = -Math.sin(angle), ny = Math.cos(angle);
      const offset = across(p.x, p.y, nx, ny, half + 1, level);
      if (offset === null) { if (++gap > (dashed || hidden ? DASH_GAP : SOLID_GAP)) break; continue; }
      gap = 0;
      angle += Math.max(-0.07, Math.min(0.07, offset * 0.09));
      p.x += nx * offset * 0.3; p.y += ny * offset * 0.3;
      out.push({ x: p.x, y: p.y });
      headings.push(angle);
      // A tight turn is a (rounded) corner between two strokes, not a curve.
      const past = Math.min(17, headings.length);
      if (Math.abs(angle - headings[headings.length - past]) > 0.75) { out.length = Math.max(0, out.length - past); break; }
      framed = frames.length && followsFrame(p.x, p.y) ? framed + 1 : 0;
      if (framed > 14) { out.length = Math.max(0, out.length - framed); break; }
    }
    return { out, node: 0 };
  };
  /**
   * Straight strokes that cross at a small angle look like one stroke with a
   * gentle turn. Where a leg runs straight on beyond the turn and the path
   * leaves it, that is a crossing: only the longest leg is kept, the others
   * are found on their own.
   */
  const cutAtCrossing = (seg, all, nodes) => {
    const corners = [0, all.length - 1];
    const split = (from, to) => {
      let k = 0, far = Math.max(2.6, seg.thickness);
      for (let i = from + 1; i < to; i++) { const d = pointSegment(all[i], all[from], all[to]).d; if (d > far) { far = d; k = i; } }
      if (!k) return;
      corners.push(k);
      if (corners.length < 7) { split(from, k); split(k, to); }
    };
    split(0, all.length - 1);
    if (corners.length < 3 || corners.length > 7) return false;
    corners.sort((a, b) => a - b);
    const runsOn = (from, turn, beyond) => {
      const len = dist(from, turn);
      if (len < 24) return false;
      const dx = (turn.x - from.x) / len, dy = (turn.y - from.y) / len;
      let on = 0;
      for (let t = 9; t <= 36; t++) if (across(turn.x + dx * t, turn.y + dy * t, -dy, dx, 3, inkThreshold) !== null) on++;
      const end = { x: turn.x + dx * 36, y: turn.y + dy * 36 };
      return on >= (seg.dashed ? 14 : 23) && beyond.every(p => dist(p, end) >= 6);
    };
    const crossing = corners.slice(1, -1).some((k, n) => runsOn(all[corners[n]], all[k], all.slice(k))
      || runsOn(all[corners[n + 2]], all[k], all.slice(0, k + 1)));
    if (!crossing) return false;
    let best = 0;
    for (let n = 1; n < corners.length - 1; n++) if (corners[n + 1] - corners[n] > corners[best + 1] - corners[best]) best = n;
    const points = all.slice(corners[best], corners[best + 1] + 1), from = points[0], to = points.at(-1), len = dist(from, to) || 1;
    seg.a = { x: from.x, y: from.y, node: best === 0 ? nodes.front : 0 };
    seg.b = { x: to.x, y: to.y, node: best === corners.length - 2 ? nodes.back : 0 };
    seg.dx = (to.x - from.x) / len; seg.dy = (to.y - from.y) / len;
    seg.support = Math.min(1, points.length / Math.max(1, len)); seg.length = len; seg.hits = points.length;
    seg.samples = points.flatMap(p => [p.x, p.y]);
    return true;
  };
  /** Turn a segment into a polyline when its stroke really bends. */
  const bend = (seg, forward, backward, level, half) => {
    const ahead = seg.b.node ? { out: [], node: seg.b.node } : follow([...backward.slice().reverse(), ...forward], level, half, seg.dashed);
    const behind = seg.a.node ? { out: [], node: seg.a.node } : follow([...forward.slice().reverse(), ...backward], level, half, seg.dashed);
    const all = [...behind.out.slice().reverse(), ...backward.slice().reverse(), ...forward, ...ahead.out];
    const extra = ahead.out.length + behind.out.length;
    // Straight strokes end where they end; only a stroke that already bends,
    // or whose continuation arrives at a node, is followed.
    const core = [...backward.slice().reverse(), ...forward];
    let bow = 0;
    if (core.length > 12) for (let i = 4; i < core.length - 4; i += 3) bow = Math.max(bow, pointSegment(core[i], core[2], core.at(-3)).d);
    const arrives = (!seg.a.node && behind.node && behind.out.length >= 6) || (!seg.b.node && ahead.node && ahead.out.length >= 6);
    if (bow < 1.3 && !arrives) return;
    if (all.length < 24) return;
    // The last pixels of a loose end may already lean into the next corner.
    if (!behind.node) all.splice(0, 5);
    if (!ahead.node) all.length -= 5;
    const first = all[0], last = all.at(-1);
    let deviation = 0;
    for (const p of all) deviation = Math.max(deviation, pointSegment(p, first, last).d);
    if (deviation <= Math.max(2.2, seg.thickness)) {
      if (extra < 6) return;
      seg.a = { x: first.x, y: first.y, node: behind.node }; seg.b = { x: last.x, y: last.y, node: ahead.node };
    } else {
      if (extra < 6 && deviation < 3.5) return;
      if (cutAtCrossing(seg, all, { front: behind.node, back: ahead.node })) return;
      const path = [];
      for (let i = 0; i < all.length; i += 6) {
        const part = all.slice(Math.max(0, i - 2), i + 3);
        path.push({ x: part.reduce((s, p) => s + p.x, 0) / part.length, y: part.reduce((s, p) => s + p.y, 0) / part.length });
      }
      path[0] = first; path.push(last);
      seg.path = path;
      const tangent = (p, q) => { const len = dist(p, q) || 1; return { dx: (p.x - q.x) / len, dy: (p.y - q.y) / len }; };
      seg.a = { x: first.x, y: first.y, node: behind.node, ...tangent(first, path[Math.min(2, path.length - 1)]) };
      seg.b = { x: last.x, y: last.y, node: ahead.node, ...tangent(last, path[Math.max(0, path.length - 3)]) };
    }
    const len = dist(seg.a, seg.b) || 1;
    seg.dx = (seg.b.x - seg.a.x) / len; seg.dy = (seg.b.y - seg.a.y) / len;
    seg.length += extra; seg.hits += extra;
    for (const p of [...behind.out, ...ahead.out]) seg.samples.push(p.x, p.y);
  };

  const used = new Uint8Array(N);
  // Strokes start on shafts, never on the outline of a marker.
  for (const i of markers) {
    const x = i % W, y = (i / W) | 0;
    for (let dy = -5; dy <= 5; dy++) for (let dx = -5; dx <= 5; dx++) {
      if (x + dx >= 0 && x + dx < W && y + dy >= 0 && y + dy < H) used[(y + dy) * W + x + dx] = 1;
    }
  }
  const claim = (seg) => {
    const reach = Math.ceil(seg.thickness / 2) + 1;
    for (let i = 0; i < seg.samples.length; i += 2) {
      for (let k = -reach; k <= reach; k++) for (const bent of seg.path ? [true, false] : [false]) {
        const qx = Math.floor(seg.samples[i] - (bent ? seg.dx : seg.dy) * k), qy = Math.floor(seg.samples[i + 1] + (bent ? -seg.dy : seg.dx) * k);
        if (qx >= 0 && qy >= 0 && qx < W && qy < H) used[qy * W + qx] = 1;
      }
    }
    // Arrow heads are wider than the shaft; their ink belongs to this stroke.
    for (const [end, sign] of [[seg.a, 1], [seg.b, -1]]) {
      for (let t = -1; t <= Math.min(18, seg.length / 3); t++) {
        for (const side of [1, -1]) {
          for (let k = 0; k <= 11; k++) {
            const qx = Math.floor(end.x + seg.dx * t * sign - seg.dy * k * side);
            const qy = Math.floor(end.y + seg.dy * t * sign + seg.dx * k * side);
            if (qx < 0 || qy < 0 || qx >= W || qy >= H || !ink[qy * W + qx]) break;
            used[qy * W + qx] = 1;
          }
        }
      }
    }
  };
  const known = seg => segments.some(o => Math.abs(o.dx * seg.dy - o.dy * seg.dx) < 0.1 && o.length >= seg.length * 0.95
    && [seg.a, seg.b].every(p => strokeDistance(p, o) <= 3));
  const segments = [];
  const seeds = [];
  for (let i = 0; i < N; i++) if (free(i)) seeds.push(i);
  const tried = new Uint8Array(N);
  // Long strokes first: a short stroke never claims ink of a long one.
  for (const minLength of [60, 24, 9]) {
    let budget = 9000;
    tried.fill(0);
    for (let s = 0; s < seeds.length && budget > 0; s++) {
      const i = seeds[(s * 7919) % seeds.length];
      if (used[i] || tried[i]) continue;
      const x = (i % W) + 0.5, y = ((i / W) | 0) + 0.5;
      if (Math.min(runWidth(x, y, 1, 0), runWidth(x, y, 0, 1),
        runWidth(x, y, 0.707, 0.707), runWidth(x, y, 0.707, -0.707)) > MAX_STROKE) { used[i] = 1; continue; }
      budget--;
      const seg = grow(x, y);
      if (seg && (seg.length >= minLength || (minLength === 9 && seg.a.node && seg.b.node && seg.thickness <= 4)) && !known(seg) && (seg.support >= 0.86 || (seg.gaps >= 2 && seg.support >= 0.35) || seg.length < 40)) {
        segments.push(seg); claim(seg);
      } else {
        const ix = i % W;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const j = i + dy * W + dx;
          if (j >= 0 && j < N && ix + dx >= 0 && ix + dx < W) tried[j] = 1;
        }
      }
    }
  }
  const strokeOf = seg => strokeColor(seg, px, W, H, contrast);
  const lines = linkSegments({ segments, shapes, distance, texts, px, W, H, ink, contrast });
  lines.push(...hiddenConnectors({ lines, texts, node, ink, W, H, strokeOf }));
  return { segments, node, frames: findFrames(segments, W, H), strokeOf, ink: outlineInk, contrast, backgrounds, strokeCaptions, lines };
}

/**
 * Short connectors almost completely covered by their caption: only stubs
 * between the caption and the two nodes on either side are visible.
 */
function hiddenConnectors({ lines, texts, node, ink, W, H, strokeOf }) {
  const out = [];
  for (const box of mergeBoxes(texts.filter(t => t.text && t.text.length > 2), 8)) {
    const w = box.x1 - box.x0, h = box.y1 - box.y0;
    for (const horizontal of [true, false]) {
      const from = horizontal ? [box.x0, box.x1] : [box.y0, box.y1], mid = horizontal ? (box.y0 + box.y1) / 2 : (box.x0 + box.x1) / 2;
      const look = (start, sign, line) => {
        let hits = 0, wide = 0, last = null, broken = false;
        for (let t = 1; t <= 26; t++) {
          const x = Math.round(horizontal ? start + sign * t : line), y = Math.round(horizontal ? line : start + sign * t);
          if (x < 1 || y < 1 || x >= W - 1 || y >= H - 1) return null;
          if (node[y * W + x]) return hits >= Math.max(3, t * 0.22) ? { node: node[y * W + x], x, y, hits, wide, last, broken: broken || (hits < 14 && t > hits + 5) } : null;
          let across = 0;
          for (let k = -8; k <= 8; k++) if (ink[(horizontal ? y + k : y) * W + (horizontal ? x : x + k)]) across++;
          if (ink[y * W + x]) { if (last && Math.abs(last.x - x) + Math.abs(last.y - y) > 2) broken = true; hits++; last = { x, y }; if (across >= 5 && across <= 15) wide++; }
        }
        return null;
      };
      let best = null;
      for (let d = 0; d <= Math.min(10, (horizontal ? h : w) / 2); d++) for (const line of d ? [mid - d, mid + d] : [mid]) {
        const a = look(from[0], -1, line), b = look(from[1], 1, line);
        if (a && b && a.node !== b.node && (!best || a.hits + b.hits > best.score)) best = { a, b, score: a.hits + b.hits };
      }
      if (!best) continue;
      const { a, b } = best;
      const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
      if (lines.some(l => (l.startShape === a.node - 1 && l.endShape === b.node - 1) || (l.startShape === b.node - 1 && l.endShape === a.node - 1))) continue;
      if (lines.some(l => l.route.some((p, i) => i && pointSegment({ x: cx, y: cy }, l.route[i - 1], p).d <= 8 && l.length < Math.hypot(a.x - b.x, a.y - b.y) * 1.6))) continue;
      const samples = [];
      for (const s of [a, b]) for (let k = -4; k <= 4; k++) samples.push(s.last.x + (horizontal ? k : 0), s.last.y + (horizontal ? 0 : k));
      const dx = horizontal ? 1 : 0, dy = horizontal ? 0 : 1;
      out.push({ route: [{ x: a.x, y: a.y }, { x: b.x, y: b.y }], length: Math.hypot(a.x - b.x, a.y - b.y), startShape: a.node - 1, endShape: b.node - 1,
        fixed: true, dashed: a.broken || b.broken, startHead: a.wide >= 4, endHead: b.wide >= 4, thickness: 1.6, support: 1,
        strokeRgb: strokeOf({ a: { x: a.x, y: a.y }, b: { x: b.x, y: b.y }, dx, dy, samples, thickness: 1.6 }) });
      break;
    }
  }
  return out;
}

/** Dashes are many short runs of similar length; gaps inside a hollow arrow head are not. */
function isDashed(runs, hits) {
  const real = runs.filter(r => r > 1);
  if (real.length < 3) return false;
  if (Math.max(...real) > Math.max(16, hits * 0.42) || hits / real.length > DASH_MAX) return false;
  // A pattern is regular; a thin line that merely breaks up in places is not.
  const median = real.slice().sort((a, b) => a - b)[real.length >> 1];
  return real.filter(r => r >= median * 0.45 && r <= median * 2.1).length >= real.length * 0.65;
}

/** Ink clearly wider than the shaft just before a line end: some marker sits there. */
function headAt(end, from, thickness, ink, W, H) {
  const len = dist(end, from) || 1, dx = (from.x - end.x) / len, dy = (from.y - end.y) / len;
  let wide = 0;
  for (let t = 1; t <= Math.min(16, len); t++) {
    let width = 0;
    for (let k = -9; k <= 9; k++) {
      const qx = Math.floor(end.x + dx * t - dy * k), qy = Math.floor(end.y + dy * t + dx * k);
      if (qx >= 0 && qy >= 0 && qx < W && qy < H && ink[qy * W + qx]) width++;
    }
    if (width >= thickness + 3) wide++;
  }
  return wide >= 3;
}

/** On the outline of a frame; rounded corners run inside the bounding box corner. */
function onFrame(s, d, x, y) {
  if (Math.abs(d) <= 3.5) return true;
  const dx = Math.min(Math.abs(x - s.x0), Math.abs(x - s.x1)), dy = Math.min(Math.abs(y - s.y0), Math.abs(y - s.y1));
  return d < 0 && Math.max(dx, dy) <= 26 && Math.abs(d) <= 9;
}

/**
 * Frames (lanes, boundaries) spelled out by long axis-aligned strokes: a top
 * and a bottom line of the same extent plus both sides.
 */
export function findFrames(segments, W, H) {
  const straight = segments.filter(s => !s.path);
  const rows = straight.filter(s => Math.abs(s.dy) < 0.02 && s.length >= Math.max(120, W * 0.12))
    .map(s => ({ s, y: (s.a.y + s.b.y) / 2, x0: Math.min(s.a.x, s.b.x), x1: Math.max(s.a.x, s.b.x) })).sort((a, b) => a.y - b.y);
  const columns = straight.filter(s => Math.abs(s.dx) < 0.02 && s.length >= 24)
    .map(s => ({ x: (s.a.x + s.b.x) / 2, y0: Math.min(s.a.y, s.b.y), y1: Math.max(s.a.y, s.b.y) }));
  const side = (x, y0, y1) => {
    let covered = 0;
    for (let y = y0; y <= y1; y += 2) if (columns.some(c => Math.abs(c.x - x) <= 5 && y >= c.y0 - 4 && y <= c.y1 + 4)) covered++;
    return covered / Math.max(1, Math.floor((y1 - y0) / 2) + 1);
  };
  const frames = [];
  for (let i = 0; i < rows.length; i++) {
    const top = rows[i];
    for (let j = i + 1; j < rows.length; j++) {
      const bottom = rows[j];
      if (bottom.y - top.y < 40 || Math.abs(bottom.x0 - top.x0) > 9 || Math.abs(bottom.x1 - top.x1) > 9) continue;
      const x0 = (top.x0 + bottom.x0) / 2, x1 = (top.x1 + bottom.x1) / 2;
      if (side(x0, top.y, bottom.y) >= 0.85 && side(x1, top.y, bottom.y) >= 0.85) {
        frames.push({ x0: Math.round(x0), y0: Math.round(top.y), x1: Math.round(x1), y1: Math.round(bottom.y), dashed: top.s.dashed, stroke: top.s });
      }
      break; // the next line below closes this lane
    }
  }
  return frames;
}

const area = s => (s.x1 - s.x0 + 1) * (s.y1 - s.y0 + 1);
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const pointSegment = (p, a, b) => {
  const dx = b.x - a.x, dy = b.y - a.y, len2 = dx * dx + dy * dy || 1;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len2));
  return { t, d: Math.hypot(p.x - a.x - dx * t, p.y - a.y - dy * t) };
};

/** Nine points along a stroke. */
const samplePoints = seg => Array.from({ length: 9 }, (_, k) => (seg.path ? seg.path[Math.round((seg.path.length - 1) * k / 8)]
  : { x: seg.a.x + (seg.b.x - seg.a.x) * k / 8, y: seg.a.y + (seg.b.y - seg.a.y) * k / 8 }));

const strokeDistance = (p, seg) => {
  if (!seg.path) return pointSegment(p, seg.a, seg.b).d;
  let best = Infinity;
  for (let i = 1; i < seg.path.length; i++) best = Math.min(best, pointSegment(p, seg.path[i - 1], seg.path[i]).d);
  return best;
};

/**
 * Captions on connectors that no reading covers yet: stretches where the ink
 * around a route is as tall as lettering. Returns boxes in pixels.
 */
export function findRouteCaptions(lines, ink, W, H, { covered, node, maxHeight = 30 }) {
  const at = (x, y) => x >= 0 && y >= 0 && x < W && y < H && ink[y * W + x];
  const boxes = [];
  for (const line of lines) {
    const thick = Math.max(1, line.thickness);
    for (let i = 1; i < line.route.length; i++) {
      const a = line.route[i - 1], b = line.route[i], len = dist(a, b) || 1;
      const dx = (b.x - a.x) / len, dy = (b.y - a.y) / len;
      let run = null;
      const flush = () => {
        if (run && run.n >= 5) boxes.push({ x: (run.x0 + run.x1) / 2, y: (run.y0 + run.y1) / 2, horizontal: Math.abs(dx) > 0.8, thick });
        run = null;
      };
      for (let t = 12; t <= len - 12; t++) {
        const x = a.x + dx * t, y = a.y + dy * t;
        let count = 0;
        for (let k = -9; k <= 9; k++) if (Math.abs(k) > thick / 2 + 1 && at(Math.floor(x - dy * k), Math.floor(y + dx * k))) count++;
        if (count >= 2 && !covered(x, y)) {
          if (!run) run = { n: 0, miss: 0, x0: x, y0: y, x1: x, y1: y };
          run.n++; run.miss = 0; run.x1 = x; run.y1 = y;
        } else if (run && ++run.miss > 7) flush();
      }
      flush();
    }
  }
  // Grow each find to its text line: rows first, then columns with lettering.
  const out = [];
  for (const seed of boxes) {
    const letters = (x, y0, y1) => {
      let n = 0, first = -1, last = -1;
      for (let y = y0; y <= y1; y++) if (at(x, y)) { n++; if (first < 0) first = y; last = y; }
      return n && last - first + 1 > seed.thick + 1.5 ? n : 0;
    };
    const cx = Math.round(seed.x), cy = Math.round(seed.y);
    const rowInk = y => { let n = 0; for (let x = cx - 14; x <= cx + 14; x++) if (at(x, y)) n++; return n; };
    let y0 = cy, y1 = cy;
    const minimum = seed.horizontal ? 1 : 3; // a vertical connector alone gives 1 to 2
    for (let gap = 0, y = cy; y > cy - maxHeight && gap <= 1; y--) if (rowInk(y) > minimum + (seed.horizontal ? 0 : seed.thick)) { y0 = y; gap = 0; } else gap++;
    for (let gap = 0, y = cy; y < cy + maxHeight && gap <= 1; y++) if (rowInk(y) > minimum + (seed.horizontal ? 0 : seed.thick)) { y1 = y; gap = 0; } else gap++;
    const h = y1 - y0 + 1;
    if (h < 6 || h > maxHeight) continue;
    let x0 = cx, x1 = cx;
    for (let gap = 0, x = cx; x > 0 && gap <= Math.max(6, h * 0.8); x--) if (node[cy * W + x]) break; else if (letters(x, y0, y1)) { x0 = x; gap = 0; } else gap++;
    for (let gap = 0, x = cx; x < W - 1 && gap <= Math.max(6, h * 0.8); x++) if (node[cy * W + x]) break; else if (letters(x, y0, y1)) { x1 = x; gap = 0; } else gap++;
    const box = { x0: x0 - 1, y0: y0 - 1, x1: x1 + 1, y1: y1 + 1 };
    if (x1 - x0 < h * 1.2 || x1 - x0 > h * 24) continue;
    if (out.some(o => Math.min(o.x1, box.x1) - Math.max(o.x0, box.x0) > 0 && Math.min(o.y1, box.y1) - Math.max(o.y0, box.y0) > 0)) continue;
    out.push(box);
  }
  return out;
}

/** Chain segments into relations. Exported for tests. */
export function linkSegments({ segments, shapes, distance, texts = [], px, W, H, ink, contrast }) {
  // Strokes along a container outline are that outline, not a connector.
  const containers = shapes.map((s, i) => i).filter(i => shapes[i].container);
  // Frames that were cut out of the picture beforehand have no strokes left.
  const drawn = containers.filter(i => !shapes[i].erased);
  let segs = segments.filter(seg => !drawn.some(i => {
    const n = 16;
    let on = 0;
    for (let k = 0; k <= n; k++) {
      const p = seg.path ? seg.path[Math.round((seg.path.length - 1) * k / n)]
        : { x: seg.a.x + (seg.b.x - seg.a.x) * k / n, y: seg.a.y + (seg.b.y - seg.a.y) * k / n };
      if (onFrame(shapes[i], distance(i, p.x, p.y), p.x, p.y)) on++;
    }
    return on >= n * 0.8;
  }));
  // Drop duplicates that lie on a longer stroke.
  segs = segs.sort((p, q) => q.length - p.length).filter((seg, i, all) => {
    const points = samplePoints(seg), allowed = seg.path ? 2 : 1;
    for (let k = 0; k < i; k++) {
      const o = all[k];
      if (!(o.path || seg.path || Math.abs(o.dx * seg.dy - o.dy * seg.dx) < 0.12)) continue;
      const near = Math.max(2.2, o.thickness * 0.6 + 1.2) * (seg.path ? 1.6 : 1);
      let off = 0;
      for (const p of points) if (strokeDistance(p, o) > near && ++off > allowed) break;
      if (off <= allowed) return false;
    }
    return true;
  });

  // On curves neighbouring chords overlap. A loose end is cut back to where
  // its stroke is not explained by a longer one, so chords meet end to end.
  segs = segs.map(seg => ({ ...seg, a: { ...seg.a }, b: { ...seg.b } })).filter((seg, i, all) => {
    if (seg.path) return true;
    const longer = [];
    for (let k = 0; k < i; k++) if (Math.abs(all[k].dx * seg.dy - all[k].dy * seg.dx) < 0.5) longer.push(all[k]);
    for (const [key, sign] of [['a', 1], ['b', -1]]) {
      const end = seg[key];
      if (end.node) continue;
      let cut = 0;
      while (cut < seg.length) {
        const p = { x: end.x + seg.dx * cut * sign, y: end.y + seg.dy * cut * sign };
        const covered = longer.some(o => strokeDistance(p, o) <= o.thickness * 0.6 + 2);
        if (!covered) break;
        cut += 2;
      }
      end.x += seg.dx * cut * sign; end.y += seg.dy * cut * sign;
      seg.length -= cut;
    }
    return seg.length >= 7 || (seg.a.node && seg.b.node);
  });

  // A bus with rounded corners leans a little at both ends; it is straight.
  for (const seg of segs) {
    if (!seg.path || Math.max(Math.abs(seg.dx), Math.abs(seg.dy)) < 0.997) continue;
    if (seg.path.every(p => pointSegment(p, seg.a, seg.b).d <= 3.6)) {
      seg.path = null;
      for (const end of [seg.a, seg.b]) { delete end.dx; delete end.dy; }
    }
  }

  // --- vertices ---------------------------------------------------------------
  const vertices = []; // {x, y, node}
  const ends = [], bridges = [];
  segs.forEach((seg, s) => {
    for (const key of ['a', 'b']) {
      const p = seg[key], sign = key === 'b' ? 1 : -1;
      ends.push({ s, key, x: p.x, y: p.y, dx: p.dx ?? seg.dx * sign, dy: p.dy ?? seg.dy * sign, node: p.node, v: -1 });
    }
  });
  const vertex = v => { vertices.push(v); return vertices.length - 1; };
  // Arrows stop short of pictograms; the picture keeps that gap.
  const reachOf = (e, i, t) => (shapes[i].erased ? { x: e.x, y: e.y, node: i + 1 } : { x: e.x + e.dx * t, y: e.y + e.dy * t, node: i + 1 });
  for (const e of ends) if (e.node) e.v = vertex({ x: e.x, y: e.y, node: e.node });

  /** Node hit by extending a free end; `marker` demands ink beside the ray. */
  const nodeAhead = (e, reach, marker) => {
    let beside = 0;
    for (let t = 1; t <= reach; t++) {
      const x = e.x + e.dx * t, y = e.y + e.dy * t;
      if (inkNear(ink, W, H, x, y, 1) || [4, 7, 10].some(k => inkNear(ink, W, H, x - e.dy * k, y + e.dx * k, 1)
        && inkNear(ink, W, H, x + e.dy * k, y - e.dx * k, 1))) beside++;
      for (let i = 0; i < shapes.length; i++) {
        if (shapes[i].container || distance(i, x, y) > NODE_BAND + 1.5) continue;
        return !marker || beside >= t * 0.6 ? { t, i } : null;
      }
    }
    return null;
  };
  // Large or hollow arrow heads end the shaft early; the node lies straight
  // ahead behind the marker, and the marker's wings must not become corners.
  for (const e of ends) {
    if (e.v >= 0 || segs[e.s].length < 16) continue;
    const hit = nodeAhead(e, 40, true);
    if (hit) e.v = vertex(reachOf(e, hit.i, hit.t));
  }
  // A caption painted over a bend hides the part where both strokes meet.
  const besides = (p, t) => Math.hypot(Math.max(t.x0 - p.x, 0, p.x - t.x1), Math.max(t.y0 - p.y, 0, p.y - t.y1));
  for (const t of mergeBoxes(texts, 9)) {
    const open = ends.filter(e => e.v < 0 && segs[e.s].length >= 12 && !shapes.some((shape, i) => shape.erased && Math.abs(distance(i, e.x, e.y)) <= 9) && besides(e, t) <= 15
      && besides({ x: e.x + e.dx * 14, y: e.y + e.dy * 14 }, t) <= besides(e, t) + 4);
    if (open.length !== 2 || open[0].s === open[1].s) continue;
    const [p, q] = open;
    if (p.dx * q.dx + p.dy * q.dy > 0.2) continue;
    // Keep both ends: the hidden stretch becomes a link of its own.
    p.v = vertex({ x: p.x, y: p.y, node: 0 }); q.v = vertex({ x: q.x, y: q.y, node: 0 });
    bridges.push([p.v, q.v, p.s]);
  }

  // A caption set into its connector leaves a space on both sides that grows
  // with the lettering. Two halves on one line that face each other across a
  // single caption are one connector.
  for (const t of mergeBoxes(texts, 9)) {
    const reach = Math.max(15, Math.min(28, (t.y1 - t.y0) * 2));
    const open = ends.filter(e => e.v < 0 && segs[e.s].length >= 12 && besides(e, t) <= reach
      && besides({ x: e.x + e.dx * reach, y: e.y + e.dy * reach }, t) <= 2);
    if (open.length !== 2 || open[0].s === open[1].s) continue;
    const [p, q] = open, x = q.x - p.x, y = q.y - p.y;
    if (p.dx * q.dx + p.dy * q.dy > -0.97 || x * p.dx + y * p.dy <= 0 || Math.abs(x * p.dy - y * p.dx) > 3) continue;
    p.v = vertex({ x: p.x, y: p.y, node: 0 }); q.v = vertex({ x: q.x, y: q.y, node: 0 });
    bridges.push([p.v, q.v, p.s]);
  }

  // Where a frame was cut out of the picture, every connector that crosses it
  // is interrupted. Two halves on one line, one on either side, are one
  // connector; so are two strokes that end square on the same frame line when
  // the stretch between them ran along that line. A half with a head at the
  // frame really ends there.
  const cutFrames = shapes.filter(shape => shape.erased && shape.container);
  const atCut = e => {
    let best = null;
    for (const s of cutFrames) {
      const inX = e.x > s.x0 - 14 && e.x < s.x1 + 14, inY = e.y > s.y0 - 14 && e.y < s.y1 + 14;
      for (const [d, level, flat] of [[Math.abs(e.y - s.y0), s.y0, true], [Math.abs(e.y - s.y1), s.y1, true], [Math.abs(e.x - s.x0), s.x0, false], [Math.abs(e.x - s.x1), s.x1, false]]) {
        if ((flat ? inX : inY) && d <= 14 && (!best || d < best.d)) best = { d, level, flat };
      }
    }
    return best;
  };
  // Ink that is connected to the stroke; letters beside it are no head.
  const headed = (e, thickness) => {
    let wide = 0;
    for (let t = 0; t <= 16; t++) {
      let width = 0;
      for (const side of [1, -1]) for (let k = side > 0 ? 0 : 1; k <= 9; k++) {
        const x = Math.floor(e.x - e.dx * t - e.dy * k * side), y = Math.floor(e.y - e.dy * t + e.dx * k * side);
        if (x < 0 || y < 0 || x >= W || y >= H || !ink[y * W + x]) break;
        width++;
      }
      if (width >= thickness + 3) wide++;
    }
    return wide >= 3;
  };
  if (cutFrames.length) {
    const cut = ends.filter(e => e.v < 0 && segs[e.s].length >= 12)
      .map(e => ({ e, at: atCut(e), size: segs[e.s].thickness }))
      .filter(c => c.at && !headed(c.e, c.size));
    const joins = [];
    cut.forEach((p, i) => cut.slice(i + 1).forEach(q => {
      if (p.e.s === q.e.s || p.e.dx * q.e.dx + p.e.dy * q.e.dy > -0.97) return;
      const x = q.e.x - p.e.x, y = q.e.y - p.e.y, ahead = x * p.e.dx + y * p.e.dy, off = Math.abs(x * p.e.dy - y * p.e.dx);
      if (ahead > 0 && ahead <= 44 && off <= 3 + ahead * 0.06) joins.push({ p: p.e, q: q.e, cost: off * 4 + ahead });
    }));
    joins.sort((a, b) => a.cost - b.cost);
    for (const { p, q } of joins) if (p.v < 0 && q.v < 0) p.v = q.v = vertex({ x: (p.x + q.x) / 2, y: (p.y + q.y) / 2, node: 0 });
    const square = cut.filter(c => c.e.v < 0 && Math.abs(c.at.flat ? c.e.dy : c.e.dx) > 0.95);
    for (const p of square) {
      const mates = square.filter(q => q !== p && q.at.flat === p.at.flat && Math.abs(q.at.level - p.at.level) <= 9);
      if (mates.length !== 1 || p.e.v >= 0 || mates[0].e.v >= 0) continue;
      const q = mates[0], level = (p.at.level + q.at.level) / 2;
      const bend = e => vertex(p.at.flat ? { x: e.x, y: level, node: 0 } : { x: level, y: e.y, node: 0 });
      p.e.v = bend(p.e); q.e.v = bend(q.e);
      bridges.push([p.e.v, q.e.v, p.e.s]);
    }
  }

  // Corners: two free ends meet, directly or through a rounded bend.
  const pairs = [];
  for (let i = 0; i < ends.length; i++) {
    const p = ends[i];
    if (p.v >= 0) continue;
    for (let j = i + 1; j < ends.length; j++) {
      const q = ends[j];
      if (q.v >= 0 || p.s === q.s) continue;
      const d = dist(p, q);
      if (d > 30) continue;
      const slack = 3.5 + (segs[p.s].thickness + segs[q.s].thickness) / 2;
      const cross = p.dx * q.dy - p.dy * q.dx, dot = p.dx * q.dx + p.dy * q.dy;
      if (dot > 0.5) continue; // acute return: the flank of an arrow head
      if (d <= slack) { pairs.push({ i, j, cost: d, x: null }); continue; }
      if (Math.abs(cross) < 0.15) {
        // Collinear continuation (line jump, erased crossing).
        const off = Math.abs((q.x - p.x) * p.dy - (q.y - p.y) * p.dx);
        const ahead = (q.x - p.x) * p.dx + (q.y - p.y) * p.dy;
        if (dot < 0 && off <= 2.5 && ahead > 0 && ahead <= 16
            && Math.min(segs[p.s].length, segs[q.s].length) >= 14) pairs.push({ i, j, cost: 8 + d, x: null });
        continue;
      }
      const t = ((q.x - p.x) * q.dy - (q.y - p.y) * q.dx) / cross;
      const u = ((q.x - p.x) * p.dy - (q.y - p.y) * p.dx) / cross;
      if (t < -4 || u < -4 || t > 24 || u > 24) continue;
      const x = { x: p.x + p.dx * t, y: p.y + p.dy * t };
      let on = 0;
      for (let k = 1; k < 10; k++) {
        const w = k / 10, a = (1 - w) * (1 - w), b = 2 * w * (1 - w), c = w * w;
        const cx = a * p.x + b * x.x + c * q.x, cy = a * p.y + b * x.y + c * q.y;
        if (inkNear(ink, W, H, cx, cy, 2)) on++;
      }
      if (on >= 7) pairs.push({ i, j, cost: 4 + d, x });
    }
  }
  pairs.sort((a, b) => a.cost - b.cost);
  for (const { i, j, x } of pairs) {
    const p = ends[i], q = ends[j];
    if (p.v >= 0 && q.v >= 0) continue;
    if (p.v >= 0 || q.v >= 0) {
      // A third stroke meeting an existing corner makes it a junction.
      const have = p.v >= 0 ? p : q, open = p.v >= 0 ? q : p;
      // With rounded corners the two halves of a bus leave the trunk apart.
      const halves = x && ends.some(o => o !== open && o.v === have.v && o.dx * open.dx + o.dy * open.dy < -0.97);
      if (dist(vertices[have.v], open) <= (halves ? 16 : 6)) open.v = have.v;
      continue;
    }
    p.v = q.v = vertex(x ? { ...x, node: 0 } : cornerPoint(p, q));
  }
  // A connector may run along a lane border for a while; there its stroke is
  // indistinguishable from the border. Two strokes that end square on the same
  // border line are the two halves of that connector.
  const onBorder = [];
  for (const e of ends) {
    if (e.v >= 0 || segs[e.s].length < 8) continue;
    for (const i of drawn) {
      const s = shapes[i];
      const flat = Math.abs(e.dy) > 0.95 && e.x > s.x0 + 6 && e.x < s.x1 - 6;
      const at = flat ? [s.y0, s.y1].find(y => Math.abs(y - e.y) <= 7) : null;
      if (at == null) continue;
      onBorder.push({ e, at });
      break;
    }
  }
  for (const p of onBorder) {
    const mates = onBorder.filter(q => q !== p && Math.abs(q.at - p.at) <= 9);
    if (mates.length !== 1 || p.e.v >= 0 || mates[0].e.v >= 0) continue;
    const q = mates[0];
    p.e.v = vertex({ x: p.e.x, y: p.at, node: 0 }); q.e.v = vertex({ x: q.e.x, y: p.at, node: 0 });
    bridges.push([p.e.v, q.e.v, p.e.s]);
  }

  // Remaining free ends: node outline just ahead, else a junction on a stroke.
  const splits = segs.map(() => []);
  for (const e of ends) {
    if (e.v >= 0) continue;
    let best = null;
    for (let i = 0; i < shapes.length; i++) {
      if (shapes[i].container) continue;
      for (let t = 0; t <= 12; t += 2) {
        const d = distance(i, e.x + e.dx * t, e.y + e.dy * t);
        if (d <= NODE_BAND + 1.5) { if (!best || t < best.t) best = { t, i }; break; }
      }
    }
    if (best) { e.v = vertex(reachOf(e, best.i, best.t)); continue; }
    let hit = null;
    segs.forEach((seg, s) => {
      if (s === e.s || seg.path) return;
      for (const t of [0, 3, 6]) {
        const p = { x: e.x + e.dx * t, y: e.y + e.dy * t };
        const near = pointSegment(p, seg.a, seg.b);
        if (near.d > 2.5 + seg.thickness / 2) continue;
        if (Math.abs(seg.dx * e.dy - seg.dy * e.dx) < 0.17) continue;
        if (!hit || near.d + t < hit.cost) hit = { cost: near.d + t, s, t: near.t };
        break;
      }
      // A trunk that forks into two rounded corners ends short of the bus.
      if (!hit && segs[e.s].length >= 12 && Math.abs(seg.dx * e.dy - seg.dy * e.dx) > 0.95) for (const t of [9, 12, 15, 18, 21]) {
        const p = { x: e.x + e.dx * t, y: e.y + e.dy * t }, near = pointSegment(p, seg.a, seg.b);
        if (near.d > 2.5 + seg.thickness / 2) continue;
        let arcs = 0;
        for (const way of [1, -1]) {
          let on = 0;
          for (let k = 1; k < 8; k++) {
            const w = k / 8, q = { x: p.x + seg.dx * t * way, y: p.y + seg.dy * t * way }, a = (1 - w) * (1 - w), b = 2 * w * (1 - w), c = w * w;
            if (inkNear(ink, W, H, a * e.x + b * p.x + c * q.x, a * e.y + b * p.y + c * q.y, 2)) on++;
          }
          if (on >= 5) arcs++;
        }
        if (arcs === 2) hit = { cost: near.d + t, s, t: near.t };
        break;
      }
    });
    if (hit) {
      const seg = segs[hit.s];
      const at = { x: seg.a.x + (seg.b.x - seg.a.x) * hit.t, y: seg.a.y + (seg.b.y - seg.a.y) * hit.t, node: 0 };
      const existing = splits[hit.s].find(sp => dist(vertices[sp.v], at) <= 4);
      e.v = existing ? existing.v : vertex(at);
      if (!existing) splits[hit.s].push({ t: hit.t, v: e.v });
      continue;
    }
    // Arrows to a dashed frame or a pictogram stop short of it. The end stays
    // where the stroke ends, so the picture keeps its gap.
    if (segs[e.s].length >= 6) {
      let near = null;
      shapes.forEach((shape, i) => {
        if (!shape.erased) return;
        if (Math.abs(distance(i, e.x, e.y)) <= 6 && (!near || near.t > 0)) near = { t: 0, i };
        if (shape.inner && distance(i, e.x, e.y) < 0 && !near) near = { t: 23, i };
        const inside = distance(i, e.x, e.y) < 0, reach = segs[e.s].length < 12 ? 8 : shape.container ? 24 : 46;
        for (let t = 2; t <= reach && (!near || t < near.t); t += 2) {
          const d = distance(i, e.x + e.dx * t, e.y + e.dy * t);
          if (shape.container ? (d < 0) !== inside : d <= NODE_BAND) { near = { t, i }; break; }
        }
      });
      if (near) { e.v = vertex({ x: e.x, y: e.y, node: near.i + 1 }); continue; }
    }
    for (const i of drawn) {
      if (Math.abs(distance(i, e.x, e.y)) <= 6) { e.v = vertex({ x: e.x, y: e.y, node: i + 1 }); break; }
    }
    if (e.v < 0 && segs[e.s].length >= 24) {
      // One end is docked already: the other may stop well short of its node.
      const docked = ends.some(o => o.s === e.s && o !== e && o.v >= 0 && vertices[o.v].node);
      const far = nodeAhead(e, docked ? Math.min(60, segs[e.s].length * 0.6) : 36, false);
      if (far) e.v = vertex(reachOf(e, far.i, far.t));
    }
    if (e.v < 0) e.v = vertex({ x: e.x, y: e.y, node: 0, loose: true });
  }

  // Bus bar: a straight trunk that runs through a bus is drawn exactly
  // like a crossing. It is a junction when every branch of the bus turns to
  // the same side as the trunk continues and ends on the same level.
  segs.forEach((bus, b) => {
    if (bus.path) return;
    if (Math.max(Math.abs(bus.dx), Math.abs(bus.dy)) < 0.995) return;
    const legs = [], on = new Set([...ends.filter(o => o.s === b), ...splits[b]].map(o => o.v));
    for (const e of ends) {
      if (e.s === b || !on.has(e.v)) continue;
      const other = ends.find(o => o.s === e.s && o !== e);
      legs.push({ side: Math.sign((other.x - e.x) * -bus.dy + (other.y - e.y) * bus.dx),
        reach: Math.abs((other.x - e.x) * -bus.dy + (other.y - e.y) * bus.dx), node: vertices[other.v]?.node });
    }
    const corners = ends.filter(e => e.s === b).filter(e => !vertices[e.v].node && !vertices[e.v].loose);
    if (corners.length < 2 || legs.length < 2 || legs.some(l => !l.node)) return;
    segs.forEach((trunk, t) => {
      if (t === b || trunk.path || Math.abs(trunk.dx * bus.dx + trunk.dy * bus.dy) > 0.1) return;
      if (!trunk.a.node || !trunk.b.node) return;
      const cross = pointSegment(intersect(trunk, bus), bus.a, bus.b), on = pointSegment(intersect(trunk, bus), trunk.a, trunk.b);
      if (cross.d > 2 || on.d > 2 || cross.t < 0.01 || cross.t > 0.99 || on.t < 0.05 || on.t > 0.95) return;
      const x = intersect(trunk, bus);
      const depth = p => (p.x - x.x) * -bus.dy + (p.y - x.y) * bus.dx;
      const reachA = depth(trunk.a), reachB = depth(trunk.b);
      const onSide = side => legs.filter(l => l.side === side);
      for (const [child, parent] of [[reachA, reachB], [reachB, reachA]]) {
        const same = onSide(Math.sign(child)), opposite = onSide(Math.sign(parent));
        if (same.length < 2 || opposite.length) continue;
        if (same.filter(l => Math.abs(l.reach - Math.abs(child)) <= Math.max(14, l.reach * 0.35)).length < 2) continue;
        const v = vertex({ x: x.x, y: x.y, node: 0 });
        splits[b].push({ t: cross.t, v }); splits[t].push({ t: on.t, v });
        break;
      }
    });
  });

  // --- graph --------------------------------------------------------------------
  const links = [], at = vertices.map(() => []);
  segs.forEach((seg, s) => {
    const from = ends.find(e => e.s === s && e.key === 'a').v, to = ends.find(e => e.s === s && e.key === 'b').v;
    const stops = [{ v: from, t: 0 }, ...splits[s].sort((p, q) => p.t - q.t), { v: to, t: 1 }];
    for (let k = 1; k < stops.length; k++) {
      if (stops[k].v === stops[k - 1].v) continue;
      const id = links.push({ a: stops[k - 1].v, b: stops[k].v, s, path: stops.length === 2 ? seg.path : null, length: dist(vertices[stops[k - 1].v], vertices[stops[k].v]) }) - 1;
      at[stops[k - 1].v].push(id); at[stops[k].v].push(id);
    }
  });
  for (const [a, b, s] of bridges) {
    const id = links.push({ a, b, s, length: dist(vertices[a], vertices[b]) }) - 1;
    at[a].push(id); at[b].push(id);
  }
  const lines = [], seen = new Set();
  const emit = (vs, ls) => {
    const points = [{ x: vertices[vs[0]].x, y: vertices[vs[0]].y }];
    ls.forEach((l, k) => {
      const { path, a } = links[l];
      if (path) points.push(...(a === vs[k] ? path.slice(1, -1) : path.slice(1, -1).reverse()));
      points.push({ x: vertices[vs[k + 1]].x, y: vertices[vs[k + 1]].y });
    });
    const route = simplify(points);
    const parts = ls.map(l => segs[links[l].s]);
    const weight = parts.reduce((sum, p) => sum + p.length, 0) || 1;
    const long = parts.reduce((p, q) => (q.length > p.length ? q : p));
    let length = 0;
    for (let k = 1; k < route.length; k++) length += dist(route[k - 1], route[k]);
    lines.push({
      route, length,
      startShape: vertices[vs[0]].node ? vertices[vs[0]].node - 1 : null,
      endShape: vertices[vs.at(-1)].node ? vertices[vs.at(-1)].node - 1 : null,
      dashed: long.dashed && length >= 26,
      startHead: headAt(route[0], route[1], long.thickness, ink, W, H),
      endHead: headAt(route.at(-1), route.at(-2), long.thickness, ink, W, H),
      thickness: long.thickness,
      support: parts.reduce((sum, p) => sum + p.support * p.length, 0) / weight,
      strokeRgb: strokeColor(long, px, W, H, contrast, parts),
    });
  };
  for (let start = 0; start < vertices.length; start++) {
    if (seen.has(start) || !at[start].length) continue;
    const comp = [], stack = [start]; seen.add(start);
    while (stack.length) {
      const v = stack.pop(); comp.push(v);
      if (vertices[v].node) { if (v !== start && at[v].length < 2) continue; }
      for (const l of at[v]) {
        const o = links[l].a === v ? links[l].b : links[l].a;
        if (!seen.has(o)) { seen.add(o); stack.push(o); }
      }
    }
    const terminals = comp.filter(v => vertices[v].node);
    const paths = root => {
      const prev = new Map([[root, null]]), queue = [root];
      while (queue.length) {
        const v = queue.shift();
        if (v !== root && vertices[v].node) continue;
        for (const l of at[v]) {
          const o = links[l].a === v ? links[l].b : links[l].a;
          if (!prev.has(o)) { prev.set(o, { v, l }); queue.push(o); }
        }
      }
      return target => {
        if (!prev.has(target)) return null;
        const vs = [target], ls = [];
        for (let step = prev.get(target); step; step = prev.get(step.v)) { vs.push(step.v); ls.push(step.l); }
        return [vs.reverse(), ls.reverse()];
      };
    };
    if (terminals.length >= 2) {
      const root = terminals.length === 2 ? terminals[0] : hubTerminal(terminals, vertices, at, links, segs, ink, W, H);
      const to = paths(root);
      for (const t of terminals) {
        const p = t === root ? null : to(t);
        if (!p) continue;
        // Strokes that touch frames can fuse into one large tree. A relation
        // that wanders through it with many bends and a long detour is none.
        const length = p[1].reduce((sum, l) => sum + links[l].length, 0);
        const direct = dist(vertices[root], vertices[t]);
        if (terminals.length > 2 && p[0].length >= 9 && length > Math.max(120, direct * 2.2)) continue;
        emit(...p);
      }
    } else {
      // Loose chain: longest path between its ends.
      const leaves = comp.filter(v => at[v].length === 1 || vertices[v].node);
      const root = terminals[0] ?? leaves[0] ?? comp[0];
      const to = paths(root);
      let best = null;
      for (const t of leaves) {
        if (t === root) continue;
        const p = to(t);
        if (!p) continue;
        const length = p[1].reduce((sum, l) => sum + links[l].length, 0);
        if (!best || length > best.length) best = { length, p };
      }
      if (best) emit(...best.p);
    }
  }
  return lines;
}

function intersect(p, q) {
  const cross = p.dx * q.dy - p.dy * q.dx || 1e-9;
  const t = ((q.a.x - p.a.x) * q.dy - (q.a.y - p.a.y) * q.dx) / cross;
  return { x: p.a.x + p.dx * t, y: p.a.y + p.dy * t };
}

/** Lines of one caption act as one obstacle. */
function mergeBoxes(boxes, gap) {
  const out = [];
  for (const b of boxes) {
    let box = { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 };
    for (let i = out.length - 1; i >= 0; i--) {
      const o = out[i];
      if (o.x0 - gap > box.x1 || box.x0 - gap > o.x1 || o.y0 - gap > box.y1 || box.y0 - gap > o.y1) continue;
      box = { x0: Math.min(o.x0, box.x0), y0: Math.min(o.y0, box.y0), x1: Math.max(o.x1, box.x1), y1: Math.max(o.y1, box.y1) };
      out.splice(i, 1);
      i = out.length;
    }
    out.push(box);
  }
  return out;
}

function cornerPoint(p, q) {
  const cross = p.dx * q.dy - p.dy * q.dx;
  if (Math.abs(cross) > 0.2) {
    const t = ((q.x - p.x) * q.dy - (q.y - p.y) * q.dx) / cross;
    if (Math.abs(t) <= 8) return { x: p.x + p.dx * t, y: p.y + p.dy * t, node: 0 };
  }
  return { x: (p.x + q.x) / 2, y: (p.y + q.y) / 2, node: 0 };
}

function inkNear(ink, W, H, x, y, r) {
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
    const qx = Math.floor(x) + dx, qy = Math.floor(y) + dy;
    if (qx >= 0 && qy >= 0 && qx < W && qy < H && ink[qy * W + qx]) return true;
  }
  return false;
}

/** Undirected or mixed trees: the terminal that differs from all others owns the trunk. */
function hubTerminal(terminals, vertices, at, links, segs, ink, W, H) {
  const info = terminals.map(v => {
    const link = links[at[v][0]], o = vertices[link.a === v ? link.b : link.a], p = vertices[v];
    const len = dist(p, o) || 1, dx = (o.x - p.x) / len, dy = (o.y - p.y) / len;
    let widest = 0;
    for (let t = 2; t <= Math.min(12, len); t++) {
      let width = 0;
      for (let k = -8; k <= 8; k++) {
        const qx = Math.floor(p.x + dx * t - dy * k), qy = Math.floor(p.y + dy * t + dx * k);
        if (qx >= 0 && qy >= 0 && qx < W && qy < H && ink[qy * W + qx]) width++;
      }
      widest = Math.max(widest, width);
    }
    return { v, dx, dy, head: widest >= segs[link.s].thickness + 3.5 };
  });
  const heads = info.filter(t => t.head), plain = info.filter(t => !t.head);
  if (plain.length === 1) return plain[0].v;
  if (heads.length === 1) return heads[0].v;
  const against = info.map(t => info.filter(o => o !== t && o.dx * t.dx + o.dy * t.dy < -0.5).length);
  const most = Math.max(...against);
  const candidates = info.filter((t, i) => against[i] === most);
  return candidates.reduce((p, q) => (vertices[q.v].y < vertices[p.v].y - 2 ? q : p)).v;
}

function simplify(points) {
  // Ramer-Douglas-Peucker: keeps corners and enough points on curves.
  if (points.length < 3) return points;
  let far = 0, at = 0;
  for (let i = 1; i < points.length - 1; i++) {
    const d = pointSegment(points[i], points[0], points.at(-1)).d;
    if (d > far) { far = d; at = i; }
  }
  if (far <= 1.8) return [points[0], points.at(-1)];
  return [...simplify(points.slice(0, at + 1)).slice(0, -1), ...simplify(points.slice(at))];
}

/**
 * Core stroke colour. Thin strokes are mixed with the page colour by
 * anti-aliasing; the solid inside of their arrow head is not.
 */
function strokeColor(seg, px, W, H, contrast, parts = [seg]) {
  const at = (x, y) => (x >= 0 && y >= 0 && x < W && y < H ? Math.floor(y) * W + Math.floor(x) : -1);
  const picks = [];
  for (let i = 0; i < seg.samples.length; i += 2) {
    const q = at(seg.samples[i], seg.samples[i + 1]);
    if (q >= 0) picks.push(q);
  }
  picks.sort((a, b) => contrast[b] - contrast[a]);
  const mid = list => [0, 1, 2].map(k => { const v = list.map(q => px[q * 4 + k]).sort((a, b) => a - b); return v[v.length >> 1] ?? 0; });
  const line = mid(picks.slice(0, Math.max(1, Math.ceil(picks.length / 3))));
  if (seg.thickness > 2.6) return line;
  // Ink right at both ends that is solid in every direction.
  const solid = [];
  for (const part of parts) for (const end of [part.a, part.b]) for (let dy = -14; dy <= 14; dy++) for (let dx = -14; dx <= 14; dx++) {
    const q = at(end.x + dx, end.y + dy);
    if (q < W * 2 + 2 || q >= W * (H - 2) - 2) continue;
    const off = Math.abs(dx * part.dy - dy * part.dx);
    if (off > 6) continue;
    let same = true;
    for (const j of [q - 1, q + 1, q - W, q + W]) {
      if (contrast[j] < contrast[q] * 0.9 || contrast[q] < 40 || Math.abs(px[j * 4] - px[q * 4]) + Math.abs(px[j * 4 + 1] - px[q * 4 + 1]) + Math.abs(px[j * 4 + 2] - px[q * 4 + 2]) > 30) { same = false; break; }
    }
    if (same) solid.push(q);
  }
  if (solid.length < 6) return line;
  const head = mid(solid);
  // Same hue, only stronger: the line is a paler mix of this colour.
  const page = 255, u = line.map(v => page - v), v = head.map(w => page - w), m = Math.hypot(...u), n = Math.hypot(...v);
  const alike = (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (m * n || 1);
  return alike > 0.97 && n > m ? head : line;
}

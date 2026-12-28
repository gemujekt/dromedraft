// arrowheads.js: arrow-head classification at line ends (pure functions).
//
// A line end is resampled into a canonical frame aligned with the line
// direction: u = distance back from the tip along the shaft, v = signed
// offset across it. The ink connected to the shaft end (flood fill in that
// frame, shape outlines excluded) forms the observed end patch. Its width
// profile decides whether a head exists at all (a head is markedly wider
// than the shaft close to the tip); the head is then compared with
// synthetically generated templates of the draw.io marker types (block,
// classic, open, diamond, oval; filled or outlined) at several sizes around
// the measured head length/width. The template with the best overlap (IoU)
// wins; the confidence reflects its margin over the plain-shaft template.
//
// Everything works on a binary foreground mask (Uint8Array, 1 = ink), so the
// same code serves light and dark backgrounds, 1x and 2x captures (after the
// caller's normalization) and JPEG noise (bilinear resampling + tolerant
// IoU matching).

const STEP = 0.5;

/** Template catalogue (draw.io marker names). */
export const ARROW_TEMPLATES = Object.freeze([
  { type: 'block', fill: true },
  { type: 'classic', fill: true },
  { type: 'open', fill: false },
  { type: 'diamond', fill: true },
  { type: 'diamond', fill: false },
  { type: 'oval', fill: true },
  { type: 'oval', fill: false },
]);

const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));
const clamp01 = value => clamp(value, 0, 1);

/**
 * True if the canonical point (u back from the tip, v across) is ink of the
 * given marker template. `length`/`width` describe the head, `strokeWidth`
 * the shaft (and outline strokes of open/hollow heads).
 */
export function arrowTemplateCovers(spec, u, v) {
  const { type, fill = true } = spec;
  const L = Math.max(1, spec.length || 1), hw = Math.max(0.5, (spec.width || 1) / 2);
  const sw = Math.max(0.6, spec.strokeWidth || 1), h = sw / 2;
  const av = Math.abs(v);
  if (u < 0) return false;
  if (type === 'none') return av <= h;
  // Shaft behind the head; it reaches into the pointed back of closed heads.
  if (u >= L || ((type === 'diamond' || type === 'oval') && u >= L - sw && av <= h)) return av <= h;
  switch (type) {
    case 'block':
      return av <= h || av <= hw * u / L;
    case 'classic':
      // Swept-back barbs: the back edge is notched to 3/4 of the length.
      return av <= h || (av <= hw * u / L && u <= L - 0.25 * L * (1 - av / hw));
    case 'open': {
      if (av <= h) return true;
      const t = clamp((u * L + av * hw) / (L * L + hw * hw), 0, 1);
      return Math.hypot(u - t * L, av - t * hw) <= h;
    }
    case 'diamond': {
      const a = L / 2;
      if (Math.abs(u - a) / a + av / hw > 1) return false;
      if (fill) return true;
      const k = sw * 1.3;
      const ia = Math.max(0.5, a - k), ih = Math.max(0.5, hw - k);
      return Math.abs(u - a) / ia + av / ih > 1;
    }
    case 'oval': {
      const a = L / 2;
      const d = ((u - a) / a) ** 2 + (av / hw) ** 2;
      if (d > 1) return false;
      if (fill) return true;
      const ia = Math.max(0.5, a - sw), ih = Math.max(0.5, hw - sw);
      return ((u - a) / ia) ** 2 + (av / ih) ** 2 > 1;
    }
    default:
      return false;
  }
}

/**
 * Rasterize a straight line with optional heads into a binary mask (4x4
 * supersampling, coverage >= 0.5). Used to generate synthetic test scenes.
 * heads: { end: {type, fill, length, width}, start: {...} } (either optional).
 */
export function rasterizeArrow({
  width, height, from, to, strokeWidth = 1.5, end = null, start = null,
  dash = null, // [on, off] in px, measured from `from`
}) {
  const mask = new Uint8Array(width * height);
  const dx = to.x - from.x, dy = to.y - from.y;
  const len = Math.hypot(dx, dy) || 1;
  const ux = dx / len, uy = dy / len;
  const inkAt = (x, y) => {
    // coordinates relative to `from` along/across the line
    const rx = x - from.x, ry = y - from.y;
    const along = rx * ux + ry * uy, across = -rx * uy + ry * ux;
    const heads = [];
    if (end) heads.push({ spec: end, u: len - along });
    if (start) heads.push({ spec: start, u: along });
    for (const { spec, u } of heads) {
      const L = spec.length || 10;
      if (u >= 0 && u < L && arrowTemplateCovers({ ...spec, strokeWidth }, u, across)) return true;
    }
    // shaft: stops at the back of closed heads, reaches the tip otherwise
    const cut = spec => !spec ? 0 : spec.type === 'open' ? 0
      : spec.type === 'diamond' || spec.type === 'oval'
        ? Math.max(0, (spec.length || 10) - strokeWidth) : (spec.length || 10) * 0.5;
    if (along < cut(start) || along > len - cut(end)) return false;
    if (Math.abs(across) > strokeWidth / 2) return false;
    if (dash && dash[0] > 0) {
      const inHeadZone = (end && len - along < (end.length || 10))
        || (start && along < (start.length || 10));
      if (!inHeadZone && (along % (dash[0] + dash[1])) > dash[0]) return false;
    }
    return true;
  };
  const S = 4;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let hit = 0;
      for (let sy = 0; sy < S; sy++) for (let sx = 0; sx < S; sx++) {
        if (inkAt(x + (sx + 0.5) / S, y + (sy + 0.5) / S)) hit++;
      }
      if (hit * 2 >= S * S) mask[y * width + x] = 1;
    }
  }
  return mask;
}

// Bilinear coverage of the binary mask at a sub-pixel position (pixel
// centres at integer + 0.5), thresholded at 0.5.
function inkSample(fg, W, H, x, y) {
  const fx = x - 0.5, fy = y - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const ax = fx - x0, ay = fy - y0;
  const at = (xx, yy) => (xx >= 0 && yy >= 0 && xx < W && yy < H && fg[yy * W + xx]) ? 1 : 0;
  const value = (1 - ax) * (1 - ay) * at(x0, y0) + ax * (1 - ay) * at(x0 + 1, y0)
    + (1 - ax) * ay * at(x0, y0 + 1) + ax * ay * at(x0 + 1, y0 + 1);
  return value >= 0.5;
}

function quantile(values, q) {
  if (!values.length) return NaN;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * q)))];
}

/**
 * Classify one line end.
 *  fg, W, H     binary foreground mask
 *  end          route end point (roughly at the tip or at the shaft end)
 *  prev         a point further back on the line (defines the direction)
 *  strokeWidth  expected shaft width in mask pixels
 *  dashed       allow dash gaps while searching the tip
 *  blocked      optional (x, y) => bool: shape outlines/interiors to ignore
 *  wings        look for an open head whose tip lies under the outline
 * Returns {type, fill, confidence, tip, length, width, shaftWidth, observed}.
 * type 'none' = plain end; confidence 0 = end not observable.
 */
export function classifyArrowEnd({
  fg, width: W, height: H, end, prev, strokeWidth = 1.5, dashed = false, blocked = null,
  wings = false,
}) {
  const unknown = { type: 'none', fill: false, confidence: 0, tip: end, length: 0, width: 0,
    shaftWidth: strokeWidth, observed: false };
  if (!fg || !end || !prev) return unknown;
  let dx = end.x - prev.x, dy = end.y - prev.y;
  const segLen = Math.hypot(dx, dy);
  if (segLen < 3) return unknown;
  dx /= segLen; dy /= segLen;
  const px = -dy, py = dx; // perpendicular
  const sw0 = clamp(strokeWidth || 1.5, 0.8, 8);
  const R = clamp(3.2 * sw0 + 6, 8, 22);
  const headMax = clamp(5 * sw0 + 14, 16, 40);
  const back = clamp(segLen - 1, 3, headMax + 10);
  const ahead = Math.max(24, 4 * sw0) + (dashed ? 10 : 0);
  const gapMax = dashed ? 12 : 2.5;
  const isBlocked = (x, y) => !!(blocked && blocked(x, y));
  const pointAt = (s, v) => ({ x: end.x + dx * s + px * v, y: end.y + dy * s + py * v });
  const ink = (s, v) => {
    const p = pointAt(s, v);
    if (isBlocked(p.x, p.y)) return false;
    return inkSample(fg, W, H, p.x, p.y);
  };

  // 1) March along the axis from the shaft towards (and past) the end point.
  let vOff = 0, lastInk = null, gap = 0, wallAt = null, calibrated = false;
  const axisTol = Math.max(1, sw0 * 0.75);
  for (let s = -back; s <= ahead; s += STEP) {
    const c = pointAt(s, vOff);
    if (isBlocked(c.x, c.y)) { if (lastInk != null) { wallAt = s; break; } continue; }
    // Nearest ink sample to the axis (within the tolerance).
    let hitV = null;
    for (let k = 0; k <= axisTol + 1e-9 && hitV == null; k += STEP) {
      if (ink(s, vOff - k)) hitV = vOff - k;
      else if (k && ink(s, vOff + k)) hitV = vOff + k;
    }
    if (hitV == null && !calibrated && s < -back + 6) {
      // Initial lateral search: the route may be offset by a few pixels.
      for (let k = axisTol; k <= 4 && hitV == null; k += STEP) {
        if (ink(s, vOff - k)) hitV = vOff - k;
        else if (ink(s, vOff + k)) hitV = vOff + k;
      }
    }
    if (hitV == null) {
      if (lastInk != null) {
        gap += STEP;
        if (gap > gapMax) {
          // Ink well before the route end followed by a gap is an occluding
          // label or a glyph, not the line end: restart the search.
          if (lastInk < -4) { lastInk = null; gap = 0; calibrated = false; vOff = 0; continue; }
          break;
        }
      }
      continue;
    }
    // Run across the axis through hitV.
    let lo = hitV, hi = hitV;
    while (lo - STEP >= vOff - R && ink(s, lo - STEP)) lo -= STEP;
    while (hi + STEP <= vOff + R && ink(s, hi + STEP)) hi += STEP;
    const run = hi - lo + STEP;
    if (run >= 2 * R - STEP) {
      if (lastInk != null) { wallAt = s; break; }
      continue;
    }
    if (run <= 2 * sw0 + 1.5) {
      const center = (lo + hi) / 2;
      vOff += (calibrated ? 0.3 : 1) * (center - vOff);
      calibrated = true;
    }
    lastInk = s; gap = 0;
  }
  if (lastInk == null) return unknown;

  // 2) Canonical grid around the anchor; flood the ink connected to it.
  const sHi = wallAt != null ? wallAt - STEP : lastInk + headMax;
  const sLo = Math.max(-back - 2, lastInk - headMax - 12);
  const NS = Math.max(1, Math.round((sHi - sLo) / STEP) + 1);
  const NV = Math.round((2 * R) / STEP) + 1;
  const grid = new Uint8Array(NS * NV); // 1 ink, 0 empty
  const blk = new Uint8Array(NS * NV);  // 1 = excluded (shape outline band): unknown, not empty
  for (let i = 0; i < NS; i++) {
    const s = sLo + i * STEP;
    for (let j = 0; j < NV; j++) {
      const p = pointAt(s, vOff - R + j * STEP);
      if (isBlocked(p.x, p.y)) blk[i * NV + j] = 1;
      else if (inkSample(fg, W, H, p.x, p.y)) grid[i * NV + j] = 1;
    }
  }
  const seedI = Math.round((lastInk - sLo) / STEP);
  const comp = new Uint8Array(NS * NV);
  const stack = [];
  const jAxis = Math.round(R / STEP);
  for (let j = Math.max(0, jAxis - Math.ceil(axisTol / STEP)); j <= Math.min(NV - 1, jAxis + Math.ceil(axisTol / STEP)); j++) {
    for (let i = Math.max(0, seedI - 2); i <= Math.min(NS - 1, seedI); i++) {
      const id = i * NV + j;
      if (grid[id] && !comp[id]) { comp[id] = 1; stack.push(id); }
    }
  }
  // The tip of an open head may lie under the outline of its node. What is left
  // are two wings beside the shaft that lean towards it at the node.
  if (wings && wallAt != null) {
    const nearest = (i, way) => {
      for (let k = Math.ceil(axisTol / STEP) + 1; k <= 8 / STEP; k++) if (grid[i * NV + jAxis + way * k]) return k;
      return 0;
    };
    const first = Math.max(0, seedI - 3), lower = seedI - Math.round(5 / STEP);
    for (let i = seedI; i >= first && lower > 0; i--) {
      const l = nearest(i, -1), r = nearest(i, 1), l2 = nearest(lower, -1), r2 = nearest(lower, 1);
      if (!l || !r || Math.abs(l - r) > 2 / STEP || l2 < l + 1 / STEP || r2 < r + 1 / STEP || Math.abs(l2 - r2) > 3 / STEP) continue;
      for (const id of [i * NV + jAxis - l, i * NV + jAxis + r]) if (!comp[id]) { comp[id] = 1; stack.push(id); }
      break;
    }
  }
  while (stack.length) {
    const id = stack.pop();
    const i = (id / NV) | 0, j = id % NV;
    for (let di = -1; di <= 1; di++) for (let dj = -1; dj <= 1; dj++) {
      const ni = i + di, nj = j + dj;
      if (ni < 0 || nj < 0 || ni >= NS || nj >= NV) continue;
      const nid = ni * NV + nj;
      if (grid[nid] && !comp[nid]) { comp[nid] = 1; stack.push(nid); }
    }
  }
  // Rows touching the lateral window border belong to walls/crossings:
  // cut the component at the first such row on either side of the anchor.
  const touches = i => comp[i * NV] || comp[i * NV + NV - 1];
  let iMax = NS - 1, iMin = 0;
  for (let i = seedI; i < NS; i++) if (touches(i)) { iMax = i - 1; break; }
  for (let i = Math.min(seedI, iMax); i >= 0; i--) if (touches(i)) { iMin = i + 1; break; }
  let tipI = -1;
  for (let i = iMax; i >= iMin && tipI < 0; i--) {
    for (let j = 0; j < NV; j++) if (comp[i * NV + j]) { tipI = i; break; }
  }
  if (tipI < 0) return unknown;
  const tipS = sLo + tipI * STEP;
  // Refine the axis to the centre of the ink near the tip-most rows.
  const rows = []; // index u → {min, max, count} (v in grid units)
  const rowBlocked = []; // excluded samples close to the axis: partially unobservable row
  const nearAxis = Math.round(Math.max(6, 2.5 * sw0) / STEP);
  for (let i = tipI; i >= iMin; i--) {
    let min = Infinity, max = -Infinity, count = 0, blocked = false;
    for (let j = 0; j < NV; j++) {
      if (comp[i * NV + j]) { count++; if (j < min) min = j; if (j > max) max = j; }
      if (blk[i * NV + j] && Math.abs(j - jAxis) <= nearAxis) blocked = true;
    }
    rows.push(count ? { min, max, count } : null);
    rowBlocked.push(blocked);
  }
  const NU = rows.length;
  const U = (NU - 1) * STEP;
  const extentOf = r => r ? (r.max - r.min + 1) * STEP : 0;
  // Shaft width: the narrow rows (lower quantile of the row counts).
  const widths = rows.filter(r => r && r.count).map(r => r.count * STEP);
  const tailRows = rows.slice(Math.floor(NU * 0.55)).filter(Boolean).map(r => r.count * STEP);
  let shaft = tailRows.length >= 6 ? quantile(tailRows, 0.5) : quantile(widths, 0.3);
  if (!Number.isFinite(shaft)) shaft = sw0;
  shaft = clamp(shaft, Math.min(sw0 * 0.5, 1), Math.max(sw0 * 2, sw0 + 1.5));
  const thr = 1.8;

  // 3) Head rows: markedly wider than the shaft, starting near the tip.
  const headRows = [];
  for (let k = 0; k < NU; k++) {
    const u = k * STEP;
    if (u < 1.25) continue;
    if (extentOf(rows[k]) - shaft >= thr) headRows.push(k);
  }
  let headEnd = -1;
  if (headRows.length) {
    let prevK = headRows[0];
    if (headRows[0] * STEP <= Math.max(5, sw0 * 3)) {
      headEnd = headRows[0];
      for (const k of headRows) {
        if ((k - prevK) * STEP > 1.5) break;
        headEnd = k; prevK = k;
      }
    }
  }
  const headLength = headEnd >= 0 ? headEnd * STEP + STEP : 0;
  let headWidth = 0;
  for (let k = 0; k <= headEnd; k++) headWidth = Math.max(headWidth, extentOf(rows[k]));
  const inkRowsNearTip = rows.slice(0, Math.min(NU, Math.round(12 / STEP))).filter(Boolean).length;
  const coverage = inkRowsNearTip / Math.max(1, Math.min(NU, Math.round(12 / STEP)));
  const tip = pointAt(tipS, vOff);
  const base = { tip, shaftWidth: shaft, observed: true, observedLength: U };
  const headPlausible = headEnd >= 0 && headLength >= Math.max(2, 0.6 * shaft)
    && headLength <= headMax + 2 && headWidth <= 2 * R - 1
    && headWidth / headLength <= 4 && headWidth / headLength >= 0.25;
  if (!headPlausible) {
    let maxExcess = 0;
    for (let k = Math.round(1.25 / STEP); k < Math.min(NU, Math.round(8 / STEP)); k++) {
      maxExcess = Math.max(maxExcess, extentOf(rows[k]) - shaft);
    }
    const flat = 1 - clamp01(maxExcess / (thr * 1.4));
    const enough = clamp01(U / 6);
    // Rows near the tip that are partly hidden by an excluded outline band
    // (shallow approach angles) could hide one barb: weaker evidence.
    const nearRows = rowBlocked.slice(0, Math.min(NU, Math.round(8 / STEP)));
    const hidden = nearRows.filter(Boolean).length / Math.max(1, nearRows.length);
    const confidence = clamp01((0.35 + 0.6 * coverage * flat) * enough * (1 - 0.6 * hidden));
    return { ...base, type: 'none', fill: false, confidence, length: 0, width: 0 };
  }

  // 4) Template matching around the measured head size.
  const compAt = (u, v) => {
    const k = Math.round(u / STEP);
    if (k < 0 || k >= NU) return 0;
    const i = tipI - k, j = Math.round((v + R) / STEP);
    if (i < iMin || j < 0 || j >= NV) return 0;
    if (blk[i * NV + j]) return -1;
    return comp[i * NV + j] ? 1 : 0;
  };
  // Lateral centre of the head (tolerates a slightly offset axis).
  let centerSum = 0, centerN = 0;
  for (let k = 0; k <= headEnd; k++) {
    const r = rows[k];
    if (r) { centerSum += ((r.min + r.max) / 2) * STEP - R; centerN++; }
  }
  const vc = centerN ? centerSum / centerN : 0;
  const iou = (spec, uMax, vMax, shift) => {
    let inter = 0, union = 0;
    for (let u = 0; u <= uMax; u += STEP) {
      for (let v = -vMax; v <= vMax; v += STEP) {
        const b = compAt(u, v + vc);
        if (b < 0) continue; // hidden by an outline band: no evidence either way
        const a = arrowTemplateCovers(spec, u + shift, v);
        if (a || b) { union++; if (a && b) inter++; }
      }
    }
    return union ? inter / union : 0;
  };
  // Full head length: until the profile is back at shaft width (the width
  // threshold clips the pointed ends of diamonds and ovals).
  let fullEnd = headEnd;
  while (fullEnd + 1 < NU && extentOf(rows[fullEnd + 1]) > shaft + 0.75) fullEnd++;
  const fullLength = fullEnd * STEP + STEP;
  const lengths = [...new Set([headLength - 0.5, headLength + 0.5, headLength * 1.2 + 1,
    fullLength, fullLength + 1].map(value => Math.round(value * 2) / 2))];
  const headWidths = [headWidth - 0.5, headWidth + 0.5, headWidth + 1.5];
  const evaluate = (template, L, Wd, shift) => {
    const spec = { ...template, length: Math.max(1.5, L), width: Math.max(1.5, Wd), strokeWidth: shaft };
    const uMax = Math.max(L, headLength) + 3, vMax = Math.max(Wd, headWidth) / 2 + 1.5;
    return { spec, score: iou(spec, uMax, vMax, shift) };
  };
  // Frequency prior: plain triangles dominate real diagrams, and small heads
  // (a few pixels) cannot separate a triangle from a disc or rhombus by shape
  // alone. The prior shrinks as the head gets larger and better resolved.
  const priorScale = clamp(8 / Math.max(1, headWidth), 0.5, 2);
  const PRIOR = { block: 0.03, classic: 0.03, open: 0.025, diamond: -0.02, oval: -0.03 };
  const prior = template => (PRIOR[template.type] || 0) * priorScale;
  // Coarse pass (no tip shift) over all templates and sizes, then a finer
  // pass for the three best types: sub-pixel tips vanish in rasterization,
  // so the template tip may lie up to ~1.5 px ahead of the observed one.
  // Fill ratio of the head rows separates solid heads from open/outlined
  // ones before any shape comparison (robust against clipped or tiny heads).
  let inkSum = 0, spanSum = 0;
  for (let k = Math.round(1.25 / STEP); k <= headEnd; k++) {
    const r = rows[k];
    if (r) { inkSum += r.count; spanSum += r.max - r.min + 1; }
  }
  const fillRatio = spanSum ? inkSum / spanSum : 1;
  const candidates = ARROW_TEMPLATES.filter(template => fillRatio >= 0.86 ? template.fill
    : fillRatio <= 0.7 ? !template.fill : true);
  const coarse = candidates.map(template => {
    let top = null;
    for (const L of lengths) for (const Wd of headWidths) {
      const entry = evaluate(template, L, Wd, 0);
      if (!top || entry.score > top.score) top = entry;
    }
    return { template, ...top };
  }).sort((a, b) => b.score - a.score);
  const ranked = coarse.map((entry, index) => {
    if (index >= 3) return entry;
    let top = entry;
    for (const dL of [0, 1, 2]) for (const shift of [-0.5, 0.5, 1, 1.5, 2, 2.5]) {
      const refined = evaluate(entry.template, entry.spec.length + dL, entry.spec.width, shift);
      if (refined.score > top.score) top = { template: entry.template, ...refined };
    }
    return top;
  }).map(entry => ({ ...entry, rank: entry.score + prior(entry.template) }))
    .sort((a, b) => b.rank - a.rank);
  const best = ranked[0], second = ranked[1];
  const triangleScore = Math.max(0, ...ranked.filter(r => r.template.fill && /^(block|classic)$/.test(r.template.type)).map(r => r.score));
  const window = { uMax: Math.max(best.spec.length, headLength) + 3,
    vMax: Math.max(best.spec.width, headWidth) / 2 + 1.5 };
  const noneScore = iou({ type: 'none', strokeWidth: shaft }, window.uMax, window.vMax, 0);
  const margin = best.score - noneScore;
  const touchesWall = iMax < NS - 1 && (iMax - tipI) * STEP < 1;
  // Ink beside the shaft band along the head, per side: arrowheads are
  // symmetric, a joining line or a junction is one-sided. This carries the
  // evidence for heads that are small relative to a thick shaft, where the
  // IoU margin over the plain-shaft template stays small.
  const band = shaft / 2 + 0.25;
  const lateral = Math.round((headWidth / 2 + 1) / STEP);
  const jc = Math.round((vc + R) / STEP);
  const hiddenRow = k => {
    const i = tipI - k;
    for (let j = Math.max(0, jc - lateral); j <= Math.min(NV - 1, jc + lateral); j++) if (blk[i * NV + j]) return true;
    return false;
  };
  const measureSides = skipHidden => {
    let a = 0, b = 0, used = 0;
    for (let k = 0; k <= Math.min(NU - 1, headEnd + 2); k++) {
      if (skipHidden && hiddenRow(k)) continue;
      used++;
      const i = tipI - k;
      for (let j = 0; j < NV; j++) {
        if (!comp[i * NV + j]) continue;
        const v = j * STEP - R - vc;
        if (v > band) a += STEP * STEP; else if (v < -band) b += STEP * STEP;
      }
    }
    return { a, b, used };
  };
  // Rows where an outline band hides part of the head width cannot show
  // symmetry; use the fully visible rows, or all rows without the symmetry
  // requirement when the whole head grazes an outline.
  let sides = measureSides(true);
  const symmetryKnown = sides.used >= 3 && (sides.a + sides.b) > 0.5;
  if (!symmetryKnown) sides = measureSides(false);
  const sideA = sides.a, sideB = sides.b;
  const symmetry = symmetryKnown
    ? Math.min(sideA, sideB) / Math.max(1e-6, Math.max(sideA, sideB)) : null;
  const areaConfidence = symmetryKnown
    ? clamp01(0.3 + 0.5 * clamp01((Math.min(sideA, sideB) - 0.75) / 2) + 0.2 * symmetry)
    : clamp01(0.3 + 0.4 * clamp01((Math.max(sideA, sideB) - 1) / 3));
  let confidence = Math.max(clamp01(0.35 + margin * 1.2), areaConfidence) * clamp01(best.score / 0.55);
  if (symmetryKnown && symmetry < 0.35) confidence *= 0.6;
  if (touchesWall && tipI === iMax && headLength < 3) confidence *= 0.6;
  return {
    ...base,
    type: best.template.type, fill: !!best.template.fill,
    confidence, length: best.spec.length, width: best.spec.width,
    score: best.score, noneScore, symmetry, fillRatio, triangleScore,
    runnerUp: second ? { type: second.template.type, fill: second.template.fill, score: second.score } : null,
  };
}

// Direction at a route end: the last segment, extended backwards while the
// route stays nearly collinear (short last segments of polylines, arrowhead
// wings bending the traced end).
function endDirectionPoint(route, fromEnd) {
  const pts = fromEnd ? route.slice().reverse() : route.slice();
  const endPoint = pts[0];
  let prev = null;
  for (let i = 1; i < pts.length; i++) {
    const d = Math.hypot(pts[i].x - endPoint.x, pts[i].y - endPoint.y);
    if (d < 3) continue;
    if (!prev) { prev = pts[i]; if (d >= 14) break; continue; }
    const a = Math.atan2(prev.y - endPoint.y, prev.x - endPoint.x);
    const b = Math.atan2(pts[i].y - endPoint.y, pts[i].x - endPoint.x);
    let diff = Math.abs(a - b); if (diff > Math.PI) diff = 2 * Math.PI - diff;
    if (diff > 0.35 || d > 40) break;
    prev = pts[i];
    if (d >= 14) break;
  }
  return { end: endPoint, prev };
}

/**
 * Classify both ends of a line.
 *  line: { route?: [{x,y}...], e1?, e2?, thickness?, dashed? }, `start`
 *        refers to route[0] / e1, `end` to route.at(-1) / e2.
 *  opts: { blocked?: (x, y) => bool, strokeWidth? }
 * Returns { start, end, direction, arrows } where direction is
 *  'forward' (head only at end), 'backward' (head only at start), 'both',
 *  'none' (both ends observed plain) or null (undecided); `minConfidence`
 *  (default 0.5) gates the decision.
 */
export function classifyLineEnds(line, fg, W, H, opts = {}) {
  const route = line?.route?.length >= 2 ? line.route : (line?.e1 && line?.e2 ? [line.e1, line.e2] : null);
  const empty = { type: 'none', fill: false, confidence: 0, observed: false };
  if (!route) return { start: empty, end: empty, direction: null };
  const strokeWidth = opts.strokeWidth ?? line.thickness ?? 1.5;
  const common = { fg, width: W, height: H, strokeWidth, dashed: !!line.dashed, blocked: opts.blocked || null };
  // A small blurred triangle scores almost the same as a dot or a diamond.
  // In a near tie the arrow wins: diagrams practically always mean it.
  const settle = r => (r.fill && (r.type === 'oval' || r.type === 'diamond') && Math.max(r.length || 0, r.width || 0) < 15
    && (r.triangleScore ?? 0) >= r.score - 0.12 ? { ...r, type: 'block' } : r);
  const s = endDirectionPoint(route, false), e = endDirectionPoint(route, true);
  const classify = at => {
    const seen = classifyArrowEnd({ ...common, end: at.end, prev: at.prev });
    if (seen.type !== 'none' || !common.blocked) return settle(seen);
    const winged = classifyArrowEnd({ ...common, end: at.end, prev: at.prev, wings: true });
    return winged.type === 'open' && winged.confidence >= 0.6 ? winged : seen;
  };
  const start = s.prev ? classify(s) : empty, end = e.prev ? classify(e) : empty;
  return { start, end, direction: arrowDirection(start, end, opts.minConfidence ?? 0.5) };
}

/**
 * Combine two end classifications into a direction decision (see above).
 * A weak head (confidence >= 0.6 * minConfidence) still decides when the
 * opposite end is clearly plain: the comparison between the ends is more
 * reliable than either absolute score.
 */
export function arrowDirection(start, end, minConfidence = 0.5) {
  const head = r => r && r.type !== 'none' && r.confidence >= minConfidence;
  const weakHead = r => r && r.type !== 'none' && r.confidence >= minConfidence * 0.6;
  const plain = r => r && r.type === 'none' && r.confidence >= minConfidence;
  const clearlyPlain = r => r && r.type === 'none' && r.confidence >= Math.min(0.95, minConfidence * 1.4);
  const hs = head(start), he = head(end);
  if (hs && he) return 'both';
  // A small head scores low; a visible plain end on the other side settles it.
  const settled = (a, b) => weakHead(a) && (clearlyPlain(b) || (plain(b) && a.confidence + b.confidence >= minConfidence * 2));
  if (he || settled(end, start)) return 'forward';
  if (hs || settled(start, end)) return 'backward';
  if (plain(start) && plain(end)) return 'none';
  return null;
}

/**
 * draw.io style fragment for one marker end ('end' or 'start'). Filled
 * triangles (block and classic differ only by the small notch, which rarely
 * survives rasterization) are emitted as draw.io's default 'classic'.
 */
export function arrowStyle(which, result) {
  if (!result || result.type === 'none') return `${which}Arrow=none;`;
  const name = result.type === 'block' ? 'classic' : result.type;
  return `${which}Arrow=${name};${which}Fill=${result.fill ? 1 : 0};`;
}

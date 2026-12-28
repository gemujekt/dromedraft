// shape-ocr.js: per-shape text recognition helpers (pure functions).
//
// The page-wide OCR pass reads small captions poorly: at 10-12 px the glyphs
// are a few pixels high, and Tesseract's layout analysis drops labels inside
// boxes. Once the shapes are known, each node interior (and each container's
// title zone) is examined on its own:
//
//   1. glyph evidence: pixels that differ clearly from the interior's fill
//      (polarity-free, so dark fills with light text work the same way);
//      a horizontal projection splits them into text lines;
//   2. only regions whose glyph ink is not already explained by a confident
//      page-wide reading are re-read (runtime stays bounded);
//   3. the crop is resampled so the capital height is about 30 px and
//      contrast-normalized to black on white along the fill→ink colour axis;
//   4. the caller runs Tesseract (PSM 7 for one line, PSM 6 for several) and
//      chooseShapeReading() decides between the new and the existing reading.

import { scalePixels } from './resample.js';

function medianOf(values) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[(sorted.length - 1) >> 1];
}

/**
 * Interior text region of a shape (box in pixel coordinates, inclusive), or
 * null when the shape is too small to hold a caption.
 */
export function shapeTextRegion(shape) {
  const w = shape.x1 - shape.x0 + 1, h = shape.y1 - shape.y0 + 1;
  let ix, iy;
  if (shape.kind === 'ellipse') { ix = w * 0.146 + 1; iy = h * 0.146 + 1; }
  else if (shape.kind === 'rhombus') { ix = w * 0.22 + 1; iy = h * 0.22 + 1; }
  else {
    const inset = Math.max(3, Math.min(w, h) * 0.06) + Math.min(6, (shape.cornerR || 0) * 0.3);
    ix = inset; iy = inset;
  }
  const box = {
    x0: Math.ceil(shape.x0 + ix), y0: Math.ceil(shape.y0 + iy),
    x1: Math.floor(shape.x1 - ix), y1: Math.floor(shape.y1 - iy),
  };
  if (box.x1 - box.x0 < 10 || box.y1 - box.y0 < 6) return null;
  return box;
}

/**
 * Glyph evidence inside a region. `exclude(x, y)` masks pixels that belong
 * to something else (nested shapes inside a container title zone).
 * Returns { count, fill:[r,g,b], ink:[r,g,b], bbox, bands:[{y0,y1,x0,x1,count}] }
 * or null when there is no usable contrast.
 */
export function glyphEvidence(px, W, H, region, { exclude = null, minContrast = 42, title = false } = {}) {
  const x0 = Math.max(0, Math.ceil(region.x0)), y0 = Math.max(0, Math.ceil(region.y0));
  const x1 = Math.min(W - 1, Math.floor(region.x1)), y1 = Math.min(H - 1, Math.floor(region.y1));
  if (x1 - x0 < 4 || y1 - y0 < 4) return null;
  // Fill colour: channel medians over a sparse grid.
  const rs = [], gs = [], bs = [];
  const step = Math.max(1, Math.round(Math.sqrt((x1 - x0 + 1) * (y1 - y0 + 1) / 900)));
  for (let y = y0; y <= y1; y += step) for (let x = x0; x <= x1; x += step) {
    if (exclude && exclude(x, y)) continue;
    const p = (y * W + x) * 4;
    rs.push(px[p]); gs.push(px[p + 1]); bs.push(px[p + 2]);
  }
  if (rs.length < 8) return null;
  const fill = [medianOf(rs), medianOf(gs), medianOf(bs)];
  const rowCount = new Int32Array(y1 - y0 + 1);
  const inkSum = [0, 0, 0];
  let count = 0, bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
  const mask = new Uint8Array((x1 - x0 + 1) * (y1 - y0 + 1));
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    if (exclude && exclude(x, y)) continue;
    const p = (y * W + x) * 4;
    const d = Math.max(Math.abs(px[p] - fill[0]), Math.abs(px[p + 1] - fill[1]), Math.abs(px[p + 2] - fill[2]));
    if (d < minContrast) continue;
    mask[(y - y0) * (x1 - x0 + 1) + (x - x0)] = 1;
    rowCount[y - y0]++; count++;
    if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
  }
  // Strokes crossing the region (connectors through a title zone, frame
  // borders) are no glyphs: drop columns/rows with ink along most of the
  // region. Letters never span 85 % of a region that is taller/wider than
  // one text line.
  const rw0 = x1 - x0 + 1, rh0 = y1 - y0 + 1;
  let hidden = null; // long thin pieces that were taken out
  // The curved lid of a cylinder or a dividing line is one long thin piece.
  // Letters are not connected over such a width.
  if (rw0 >= 40) {
    const seen = new Uint8Array(mask.length);
    for (let start = 0; start < mask.length; start++) {
      if (!mask[start] || seen[start]) continue;
      const piece = [start];
      let left = rw0, right = 0, top = rh0, bottom = 0;
      seen[start] = 1;
      for (let n = 0; n < piece.length; n++) {
        const i = piece[n], x = i % rw0, y = (i / rw0) | 0;
        left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const j = i + dy * rw0 + dx;
          if (x + dx < 0 || x + dx >= rw0 || y + dy < 0 || y + dy >= rh0 || !mask[j] || seen[j]) continue;
          seen[j] = 1; piece.push(j);
        }
      }
      const wide = right - left + 1, tall = bottom - top + 1;
      if (piece.length / wide > 4.5 || wide < 9) continue;
      // Letters of a soft picture may run together, but their outline jumps.
      const high = new Int32Array(wide).fill(-1), low = new Int32Array(wide);
      for (const i of piece) {
        const x = i % rw0 - left, y = (i / rw0) | 0;
        if (high[x] < 0 || y < high[x]) high[x] = y;
        low[x] = Math.max(low[x], y);
      }
      let steady = 0;
      for (let x = 1; x < wide; x++) if (Math.abs(high[x] - high[x - 1]) <= 1 && Math.abs(low[x] - low[x - 1]) <= 1) steady++;
      if (steady < (wide - 1) * 0.9 || medianOf(Array.from(high, (y, x) => low[x] - y + 1)) > 4) continue;
      // Cut off by the edge of the region it is only part of such a line.
      const cut = !title && (left <= 1 || right >= rw0 - 2);
      if (!(wide >= Math.max(24, rw0 * 0.3) && wide >= tall * 3) && !(cut && wide >= tall * 1.6)) continue;
      hidden ||= new Uint8Array(mask.length);
      for (const i of piece) {
        mask[i] = 0; rowCount[(i / rw0) | 0]--; count--;
        const x = i % rw0, y = (i / rw0) | 0;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
          if (x + dx >= 0 && x + dx < rw0 && y + dy >= 0 && y + dy < rh0) hidden[i + dy * rw0 + dx] = 1;
        }
      }
    }
  }
  if (rh0 >= 16) {
    for (let x = x0; x <= x1; x++) {
      let c = 0;
      for (let y = y0; y <= y1; y++) if (mask[(y - y0) * rw0 + (x - x0)]) c++;
      if (c < rh0 * 0.85) continue;
      for (let xx = Math.max(x0, x - 1); xx <= Math.min(x1, x + 1); xx++) {
        for (let y = y0; y <= y1; y++) {
          const id = (y - y0) * rw0 + (xx - x0);
          if (mask[id]) { mask[id] = 0; rowCount[y - y0]--; count--; }
        }
      }
    }
  }
  if (rw0 >= 40) {
    for (let y = y0; y <= y1; y++) {
      if (rowCount[y - y0] < rw0 * 0.85) continue;
      for (let yy = Math.max(y0, y - 1); yy <= Math.min(y1, y + 1); yy++) {
        for (let x = x0; x <= x1; x++) {
          const id = (yy - y0) * rw0 + (x - x0);
          if (mask[id]) { mask[id] = 0; rowCount[yy - y0]--; count--; }
        }
      }
    }
  }
  if (title) {
    // Title zones: a (dashed) frame border along the top edge is no text,
    // and only the first glyph cluster from the left is the title; edge
    // labels or connectors further right belong to other objects.
    const clear = id => { if (mask[id]) { mask[id] = 0; rowCount[(id / rw0) | 0]--; count--; } };
    for (let y = y0; y <= Math.min(y1, y0 + 4); y++) {
      if (rowCount[y - y0] >= rw0 * 0.3) for (let x = x0; x <= x1; x++) clear((y - y0) * rw0 + (x - x0));
    }
    const colCount = new Int32Array(rw0);
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (mask[(y - y0) * rw0 + (x - x0)]) colCount[x - x0]++;
    let first = -1, last = -1, gapRun = 0;
    for (let c = 0; c < rw0; c++) {
      if (colCount[c]) { if (first < 0) first = c; last = c; gapRun = 0; }
      else if (first >= 0 && ++gapRun >= 16) break;
    }
    if (first >= 0) {
      for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
        if (x - x0 < first || x - x0 > last) clear((y - y0) * rw0 + (x - x0));
      }
    }
  }
  if (count < 12) return null;
  // Soft edges are paler than the letters; the darker half shows their colour.
  const strengths = [];
  const strength = (x, y) => { const p = (y * W + x) * 4; return Math.abs(px[p] - fill[0]) + Math.abs(px[p + 1] - fill[1]) + Math.abs(px[p + 2] - fill[2]); };
  for (let i = 0; i < mask.length; i++) if (mask[i]) strengths.push(strength(x0 + i % rw0, y0 + ((i / rw0) | 0)));
  const core = medianOf(strengths);
  let solid = 0;
  bx0 = Infinity; by0 = Infinity; bx1 = -Infinity; by1 = -Infinity;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    if (!mask[(y - y0) * rw0 + (x - x0)]) continue;
    const p = (y * W + x) * 4;
    if (strength(x, y) >= core) { solid++; inkSum[0] += px[p]; inkSum[1] += px[p + 1]; inkSum[2] += px[p + 2]; }
    if (x < bx0) bx0 = x; if (x > bx1) bx1 = x; if (y < by0) by0 = y; if (y > by1) by1 = y;
  }
  // Text lines: runs of rows with ink, split at empty gaps of >= 2 rows.
  const bands = [];
  let start = -1, gap = 0;
  for (let r = 0; r <= y1 - y0 + 2; r++) {
    const has = r <= y1 - y0 && rowCount[r] > 0;
    if (has) { if (start < 0) start = r; gap = 0; continue; }
    if (start < 0) continue;
    gap++;
    if (gap >= 2 || r > y1 - y0) {
      const end = r - gap;
      bands.push({ y0: y0 + start, y1: y0 + end });
      start = -1; gap = 0;
    }
  }
  const rw = x1 - x0 + 1;
  for (const band of bands) {
    let c = 0, minX = Infinity, maxX = -Infinity;
    for (let y = band.y0; y <= band.y1; y++) for (let x = x0; x <= x1; x++) {
      if (!mask[(y - y0) * rw + (x - x0)]) continue;
      c++; if (x < minX) minX = x; if (x > maxX) maxX = x;
    }
    Object.assign(band, { x0: minX, x1: maxX, count: c });
  }
  // Glyph lines are at least ~4 px high and carry some ink; single-pixel
  // specks (antialiasing of a border) are dropped.
  const textBands = bands.filter(band => band.y1 - band.y0 + 1 >= 4 && band.count >= 8
    && band.x1 - band.x0 + 1 >= 3);
  if (!textBands.length) return null;
  return {
    count, fill, ink: inkSum.map(v => v / solid),
    bbox: { x0: bx0, y0: by0, x1: bx1, y1: by1 },
    bands: textBands,
    /** Lines taken out above, with a margin. */
    hidden: hidden && ((x, y) => x >= x0 && x <= x1 && y >= y0 && y <= y1 && hidden[(y - y0) * rw0 + (x - x0)] === 1),
  };
}

/** Fraction of glyph pixels inside the given label boxes (padded). */
export function glyphCoverage(px, W, H, evidence, boxes, { pad = 2, minContrast = 42 } = {}) {
  if (!evidence) return 1;
  let inside = 0, total = 0;
  for (const band of evidence.bands) {
    for (let y = band.y0; y <= band.y1; y++) for (let x = band.x0; x <= band.x1; x++) {
      const p = (y * W + x) * 4;
      const d = Math.max(Math.abs(px[p] - evidence.fill[0]), Math.abs(px[p + 1] - evidence.fill[1]),
        Math.abs(px[p + 2] - evidence.fill[2]));
      if (d < minContrast) continue;
      total++;
      if (boxes.some(b => x >= b.x0 - pad && x <= b.x1 + pad && y >= b.y0 - pad && y <= b.y1 + pad)) inside++;
    }
  }
  return total ? inside / total : 1;
}

/**
 * Smallest share of a text line covered by readings, counted in columns with
 * ink. A line that lost its first letters covers almost all glyph pixels of
 * the shape, but not of itself. Only gaps of a letter or more count.
 */
export function wordCoverage(px, W, H, evidence, boxes, { minContrast = 42 } = {}) {
  let least = 1;
  for (const band of evidence?.bands || []) {
    const lineH = band.y1 - band.y0 + 1;
    let columns = 0, open = 0, run = 0, lost = 0;
    const flush = () => { if (run >= Math.max(3, lineH * 0.45)) lost += run; run = 0; };
    for (let x = band.x0; x <= band.x1; x++) {
      let ink = false;
      for (let y = band.y0; y <= band.y1 && !ink; y++) {
        const p = (y * W + x) * 4;
        ink = Math.max(Math.abs(px[p] - evidence.fill[0]), Math.abs(px[p + 1] - evidence.fill[1]), Math.abs(px[p + 2] - evidence.fill[2])) >= minContrast;
      }
      const middle = (band.y0 + band.y1) / 2;
      const read = boxes.some(b => x >= b.x0 - 1.5 && x <= b.x1 + 1.5 && middle >= b.y0 - 2 && middle <= b.y1 + 2);
      if (read) { flush(); if (ink) columns++; open = 0; continue; }
      if (ink) { columns++; run++; open = 0; } else if (run && ++open > lineH) flush();
    }
    flush();
    if (columns) least = Math.min(least, 1 - lost / columns);
  }
  return least;
}

/**
 * Contrast-normalized, upscaled crop (grayscale RGBA, black ink on white,
 * white margin). The ink/fill axis comes from the glyph evidence, so dark
 * fills with light lettering are inverted automatically.
 * Returns { data, width, height, scale, originX, originY, pad }.
 */
export function prepareOcrCrop(px, W, H, box, evidence, { targetCap = 30, pad = 12, exclude = null, fine = null } = {}) {
  const heights = evidence.bands.map(band => band.y1 - band.y0 + 1);
  // A band spans ascenders to descenders; the capital height is ~0.8 of it.
  const cap = Math.max(3, medianOf(heights) * 0.8);
  const scale = Math.max(1.5, Math.min(6, targetCap / cap));
  const bw = box.x1 - box.x0 + 1, bh = box.y1 - box.y0 + 1;
  const inner = { w: Math.round(bw * scale), h: Math.round(bh * scale) };
  const width = inner.w + pad * 2, height = inner.h + pad * 2;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  const fill = evidence.fill, ink = evidence.ink;
  const axis = [ink[0] - fill[0], ink[1] - fill[1], ink[2] - fill[2]];
  const axisLen2 = Math.max(1, axis[0] ** 2 + axis[1] ** 2 + axis[2] ** 2);
  // `fine` is the capture itself where it has more pixels than px.
  const from = fine || { px, W, H, kx: 1, ky: 1 };
  const left = Math.round(box.x0 * from.kx), top = Math.round(box.y0 * from.ky);
  const w = Math.max(1, Math.min(from.W - left, Math.round(bw * from.kx))), h = Math.max(1, Math.min(from.H - top, Math.round(bh * from.ky)));
  const plain = new Uint8ClampedArray(w * h * 4).fill(255);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const wx = Math.floor((left + x + 0.5) / from.kx), wy = Math.floor((top + y + 0.5) / from.ky);
    if (exclude?.(wx, wy) || evidence.hidden?.(wx, wy)) continue;
    const p = ((top + y) * from.W + left + x) * 4, o = (y * w + x) * 4;
    // Projection onto the fill→ink axis: 0 = fill, 1 = ink.
    const t = ((from.px[p] - fill[0]) * axis[0] + (from.px[p + 1] - fill[1]) * axis[1] + (from.px[p + 2] - fill[2]) * axis[2]) / axisLen2;
    plain[o] = plain[o + 1] = plain[o + 2] = Math.round(255 * (1 - Math.max(0, Math.min(1, (t - 0.05) / 0.95))));
  }
  const large = scalePixels(plain, w, h, inner.w, inner.h);
  for (let y = 0; y < inner.h; y++) data.set(large.subarray(y * inner.w * 4, (y + 1) * inner.w * 4), ((y + pad) * width + pad) * 4);
  return { data, width, height, scale, originX: box.x0, originY: box.y0, pad };
}

const normText = value => String(value || '').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/** Share of letters/digits; readings of borders or specks are mostly symbols. */
export function textPlausibility(text) {
  const raw = String(text || '').replace(/\s+/g, '');
  if (!raw.length) return 0;
  const alnum = (raw.match(/[\p{L}\p{N}]/gu) || []).length;
  return alnum / raw.length;
}

/** Length of the longest common subsequence of two short texts. */
function sharedLetters(a, b) {
  let row = new Uint16Array(b.length + 1);
  for (const letter of a) {
    const next = new Uint16Array(b.length + 1);
    for (let k = 1; k <= b.length; k++) next[k] = letter === b[k - 1] ? row[k - 1] + 1 : Math.max(row[k], next[k - 1]);
    row = next;
  }
  return row[b.length];
}

/**
 * Decide between the existing page-wide reading of a region and a new
 * per-shape reading. Both are arrays of {text, conf}. Returns 'new' or 'old'.
 */
export function chooseShapeReading(existing, fresh, { coverage = 1 } = {}) {
  // Reading order: from top to bottom, within a line from left to right.
  const joined = list => list.slice().sort((a, b) => (Math.abs((a.y0 + a.y1) - (b.y0 + b.y1)) > ((a.y1 - a.y0) + (b.y1 - b.y0)) / 2
    ? (a.y0 + a.y1) - (b.y0 + b.y1) : a.x0 - b.x0) || 0).map(item => item.text).join(' ');
  const weightedConf = list => {
    let sum = 0, weight = 0;
    for (const item of list) {
      const n = Math.max(1, normText(item.text).length);
      sum += (item.conf ?? 0) * n; weight += n;
    }
    return weight ? sum / weight : 0;
  };
  const freshText = normText(joined(fresh));
  if (!freshText.length) return 'old';
  const freshConf = weightedConf(fresh);
  const freshPlausible = textPlausibility(joined(fresh));
  if (freshPlausible < 0.6 || freshConf < 50) return 'old';
  if (!existing.length) {
    const letters = freshText.length;
    return freshConf >= (letters <= 2 ? 80 : 55) ? 'new' : 'old';
  }
  const oldConf = weightedConf(existing);
  // Page-wide readings of small captions often repeat a word (clean and
  // direct pass both kept) or carry 1-2 letter debris from borders and arrow
  // tips ("n start zz"). Compare against the cleaned token list.
  const freshTokens = new Set(joined(fresh).toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean));
  const oldTokens = joined(existing).toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const cleaned = [];
  for (const token of oldTokens) {
    if (cleaned.includes(token) && freshTokens.has(token)) continue; // repeated word
    if (token.length <= 2 && !freshTokens.has(token) && !/^\d+$/.test(token)) continue; // debris
    cleaned.push(token);
  }
  if (cleaned.join('') === freshText && cleaned.length < oldTokens.length && freshConf >= 70) return 'new';
  // Every old word is part of the new reading, which adds more (a missed
  // line or word between two read ones).
  const freshList = [...joined(fresh).toLocaleLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)];
  const covers = cleaned.every(token => {
    const at = freshList.indexOf(token);
    if (at < 0) return false;
    freshList.splice(at, 1);
    return true;
  });
  if (covers && cleaned.length && freshList.some(token => token.length >= 3) && freshConf >= 65) return 'new';
  const oldText = normText(joined(existing));
  if (oldText === freshText) return freshConf > oldConf + 4 ? 'new' : 'old';
  // The old reading is the new one with letters missing or torn apart.
  if (freshConf >= 80 && freshText.length >= oldText.length && sharedLetters(oldText, freshText) >= oldText.length * 0.85) return 'new';
  // The new reading extends the old one (a missed word or line).
  if (freshText.includes(oldText) && freshText.length > oldText.length && freshConf >= 60) return 'new';
  // The old reading extends the new one: keep the more complete text unless
  // the new one is far more confident and the old one explains little ink.
  if (oldText.includes(freshText)) return coverage < 0.5 && freshConf >= oldConf + 15 ? 'new' : 'old';
  if (freshConf >= oldConf + 8 && freshText.length >= oldText.length * 0.7) return 'new';
  if (coverage < 0.6 && freshConf >= 65 && freshText.length > oldText.length) return 'new';
  return 'old';
}

// Capture normalisation.
//
// Screenshots rarely consist of the diagram alone. A one pixel window border,
// a blurred edge or the grey canvas around a white page would be sampled as
// background, and every shape would then look like part of the foreground.
// This step finds the real page colour and paints everything outside the page
// with it. Coordinates stay unchanged.

const near = (px, p, c, tolerance) => Math.abs(px[p] - c[0]) + Math.abs(px[p + 1] - c[1]) + Math.abs(px[p + 2] - c[2]) <= tolerance * 3;

/** Most frequent colour (averaged inside its bin) of an index generator. */
function modeColor(px, indices) {
  const bins = new Map();
  for (const i of indices) {
    const p = i * 4, key = (px[p] >> 3) << 10 | (px[p + 1] >> 3) << 5 | px[p + 2] >> 3;
    const bin = bins.get(key) || [0, 0, 0, 0];
    bin[0]++; bin[1] += px[p]; bin[2] += px[p + 1]; bin[3] += px[p + 2];
    bins.set(key, bin);
  }
  let best = null;
  for (const bin of bins.values()) if (!best || bin[0] > best[0]) best = bin;
  return best ? [best[1] / best[0], best[2] / best[0], best[3] / best[0]] : [255, 255, 255];
}

/**
 * Paints window frames and the canvas around a page with the page colour.
 * Mutates `px`; returns null when nothing had to change, otherwise
 * { page: {x0,y0,x1,y1}, color, kind: 'frame' | 'page' }.
 */
export function normalizeCaptureFrame(px, W, H) {
  if (W < 60 || H < 60) return null;
  const bands = clearEdgeBands(px, W, H);
  return clearSurroundings(px, W, H) || bands;
}

/**
 * Stripes of a neighbouring window along single edges (a dark sidebar, a
 * title bar): narrow, plain and clearly different from the page.
 */
function clearEdgeBands(px, W, H) {
  const all = [];
  for (let y = 1; y < H; y += 3) for (let x = 1; x < W; x += 3) all.push(y * W + x);
  const page = modeColor(px, all);
  // Without a dominant page (posters, heat maps) edges belong to the picture.
  if (all.filter(i => near(px, i * 4, page, 8)).length < all.length * 0.4) return null;
  const box = { x0: 0, y0: 0, x1: W - 1, y1: H - 1 };
  const plain = (horizontal, at) => {
    const line = [];
    for (let k = 0; k < (horizontal ? W : H); k += 2) line.push(horizontal ? at * W + k : k * W + at);
    const own = modeColor(px, line);
    if (Math.abs(own[0] - page[0]) + Math.abs(own[1] - page[1]) + Math.abs(own[2] - page[2]) < 150 || Math.max(...own) - Math.min(...own) > 60) return false;
    return line.filter(i => near(px, i * 4, own, 16)).length >= line.length * 0.93;
  };
  let found = false;
  for (const [key, horizontal, step, size] of [['y0', true, 1, H], ['y1', true, -1, H], ['x0', false, 1, W], ['x1', false, -1, W]]) {
    let depth = 0;
    const most = Math.floor(size * 0.06);
    while (depth <= most && plain(horizontal, box[key] + step * depth)) depth++;
    if (!depth || depth > most) continue;
    box[key] += step * (depth + 1); found = true;
  }
  if (!found) return null;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1) continue;
    const p = (y * W + x) * 4;
    px[p] = page[0]; px[p + 1] = page[1]; px[p + 2] = page[2]; px[p + 3] = 255;
  }
  return { page: box, color: page, kind: 'band' };
}

function clearSurroundings(px, W, H) {
  const rim = [];
  for (let x = 0; x < W; x += 2) rim.push(x, (H - 1) * W + x);
  for (let y = 0; y < H; y += 2) rim.push(y * W, y * W + W - 1);
  const outer = modeColor(px, rim);
  const all = [];
  for (let y = 1; y < H; y += 3) for (let x = 1; x < W; x += 3) all.push(y * W + x);
  const page = modeColor(px, all);
  if (Math.abs(outer[0] - page[0]) + Math.abs(outer[1] - page[1]) + Math.abs(outer[2] - page[2]) <= 24) return null;
  let outerShare = 0, pageShare = 0;
  for (const i of all) {
    if (near(px, i * 4, outer, 10)) outerShare++;
    else if (near(px, i * 4, page, 8)) pageShare++;
  }
  outerShare /= all.length; pageShare /= all.length;
  if (pageShare < 0.4) return null;

  // Advance from every side while a line is not predominantly page colour.
  const pageLine = (horizontal, at, from, to) => {
    let hit = 0, n = 0;
    for (let k = from; k <= to; k += 2) {
      n++;
      if (near(px, (horizontal ? at * W + k : k * W + at) * 4, page, 10)) hit++;
    }
    return hit >= n * 0.75;
  };
  const box = { x0: 0, y0: 0, x1: W - 1, y1: H - 1 };
  const frame = outerShare < 0.02;
  // A thin frame is a few pixels deep; a page may sit anywhere on its canvas.
  const reach = frame ? 12 : Math.floor(Math.min(W, H) * 0.45);
  const midX = [Math.floor(W * 0.3), Math.floor(W * 0.7)], midY = [Math.floor(H * 0.3), Math.floor(H * 0.7)];
  while (box.y0 < reach && !pageLine(true, box.y0, ...midX)) box.y0++;
  while (H - 1 - box.y1 < reach && !pageLine(true, box.y1, ...midX)) box.y1--;
  while (box.x0 < reach && !pageLine(false, box.x0, ...midY)) box.x0++;
  while (W - 1 - box.x1 < reach && !pageLine(false, box.x1, ...midY)) box.x1--;
  if (box.x1 - box.x0 < W * 0.4 || box.y1 - box.y0 < H * 0.4) return null;
  if (!frame) {
    // The canvas outside must be empty, otherwise the "page" is a container
    // of the diagram and has to stay one.
    if ((outer[0] + outer[1] + outer[2]) >= (page[0] + page[1] + page[2])) return null;
    if (Math.max(...outer) - Math.min(...outer) > 24) return null;
    let outside = 0, plain = 0;
    for (const i of all) {
      const x = i % W, y = (i / W) | 0;
      if (x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1) continue;
      outside++; if (near(px, i * 4, outer, 14)) plain++;
    }
    if (outside && plain < outside * 0.9) return null;
  }
  // One extra pixel removes the anti-aliased transition.
  const inset = { x0: box.x0 ? box.x0 + 1 : 0, y0: box.y0 ? box.y0 + 1 : 0,
    x1: box.x1 < W - 1 ? box.x1 - 1 : W - 1, y1: box.y1 < H - 1 ? box.y1 - 1 : H - 1 };
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    if (x >= inset.x0 && x <= inset.x1 && y >= inset.y0 && y <= inset.y1) continue;
    const p = (y * W + x) * 4;
    px[p] = page[0]; px[p + 1] = page[1]; px[p + 2] = page[2]; px[p + 3] = 255;
  }
  return { page: inset, color: page, kind: frame ? 'frame' : 'page' };
}

/**
 * Erases an editor grid (draw.io, Visio, whiteboards): faint, evenly spaced
 * lines across the whole picture. A pixel belongs to the grid when it differs
 * slightly from equal surfaces on both sides of the line; it takes the colour
 * of those surfaces, so pastel nodes and lanes are never touched.
 * Returns { count, level }: removed grid lines and their strongest contrast.
 */
export function removeGrid(px, W, H) {
  const SIDE = 3, FAINT = 52;
  const diff = (i, j) => (Math.abs(px[i * 4] - px[j * 4]) + Math.abs(px[i * 4 + 1] - px[j * 4 + 1]) + Math.abs(px[i * 4 + 2] - px[j * 4 + 2])) / 3;
  /** Contrast of pixel i to its two sides, or -1 where the sides differ. */
  const ridge = (i, step) => (diff(i - step * SIDE, i + step * SIDE) > 4 ? -1 : diff(i, i - step * SIDE));
  const find = horizontal => {
    const n = horizontal ? H : W, m = horizontal ? W : H, step = horizontal ? W : 1;
    const hits = [];
    for (let k = SIDE; k < n - SIDE; k++) {
      let faint = 0, flat = 0, sum = 0;
      for (let j = 0; j < m; j += 2) {
        const d = ridge(horizontal ? k * W + j : j * W + k, step);
        if (d < 0 || d > FAINT) continue;
        if (d >= 3) { faint++; sum += d; } else flat++;
      }
      if (faint < m / 2 * 0.12 || faint < (faint + flat) * 0.3) continue;
      const level = sum / faint;
      if (hits.length && k - hits.at(-1).to <= 1) { hits.at(-1).to = k; hits.at(-1).level = Math.max(hits.at(-1).level, level); }
      else hits.push({ from: k, to: k, level });
    }
    const lines = hits.filter(h => h.to - h.from <= 3);
    if (lines.length < 6) return [];
    const gaps = lines.slice(1).map((h, i) => (h.from + h.to) / 2 - (lines[i].from + lines[i].to) / 2);
    const sorted = gaps.slice().sort((a, b) => a - b), pitch = sorted[sorted.length >> 1];
    if (pitch < 5) return [];
    // Covered lines leave gaps of several steps; all gaps fit one raster.
    const regular = gaps.filter(g => Math.abs(g / pitch - Math.round(g / pitch)) * pitch <= 1.2 && g >= pitch * 0.8).length;
    if (regular < gaps.length * 0.75) return [];
    // Lines hidden behind many shapes were too weak to be found: complete the raster.
    const middle = h => (h.from + h.to) / 2, level = Math.max(...lines.map(l => l.level));
    const steps = gaps.reduce((s, g) => s + Math.round(g / pitch), 0);
    const exact = (middle(lines.at(-1)) - middle(lines[0])) / Math.max(1, steps);
    const all = lines.slice();
    for (let at = middle(lines[0]) % exact; at < n; at += exact) {
      if (!all.some(l => Math.abs(middle(l) - at) <= 1.5)) all.push({ from: Math.floor(at), to: Math.ceil(at), level });
    }
    return all;
  };
  const erase = (lines, horizontal) => {
    const m = horizontal ? W : H, step = horizontal ? W : 1;
    for (const line of lines) {
      for (let k = Math.max(SIDE, line.from - 1); k <= Math.min((horizontal ? H : W) - 1 - SIDE, line.to + 1); k++) {
        for (let j = 0; j < m; j++) {
          const i = horizontal ? k * W + j : j * W + k, d = ridge(i, step);
          if (d <= 0 || d > Math.min(FAINT, line.level * 2 + 8)) continue;
          for (let c = 0; c < 3; c++) px[i * 4 + c] = (px[(i - step * SIDE) * 4 + c] + px[(i + step * SIDE) * 4 + c]) >> 1;
        }
      }
    }
  };
  const rows = find(true), columns = find(false);
  if (!rows.length || !columns.length) return { count: 0, level: 0 };
  erase(rows, true); erase(columns, false); erase(rows, true);
  // The outermost pixels have no second side; continue the cleaned surface.
  const copy = (to, from) => { for (let c = 0; c < 3; c++) px[to * 4 + c] = px[from * 4 + c]; };
  for (let k = 0; k < SIDE; k++) {
    for (let x = 0; x < W; x++) { copy(k * W + x, SIDE * W + x); copy((H - 1 - k) * W + x, (H - 1 - SIDE) * W + x); }
    for (let y = 0; y < H; y++) { copy(y * W + k, y * W + SIDE); copy(y * W + W - 1 - k, y * W + W - 1 - SIDE); }
  }
  return { count: rows.length + columns.length, level: Math.max(...[...rows, ...columns].map(l => l.level)) };
}

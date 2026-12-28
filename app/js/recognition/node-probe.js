// Node probe.
//
// Reads one node from the inside out: starting beside its caption, the flat
// interior is flooded up to the outline, and the top/bottom profile of that
// interior decides the primitive. This is independent of how connectors dock
// onto the outline from outside, which is what breaks contour based typing
// (cylinders split into cap and body, ellipses read as boxes, nodes lost).
//
// Pure functions on plain arrays (testable without DOM).

/**
 * Flood the flat interior around `seedBox` (a caption or a shape core).
 * Returns { x0, y0, x1, y1, area, top, bottom, left, right, rgb } or null when
 * the surface is not enclosed (reaches the picture border or `maxArea`).
 */
export function floodInterior(px, W, H, seedBox, { maxArea = W * H * 0.3, tolerance = 14, scratch = null } = {}) {
  const seeds = [];
  const add = (x, y) => {
    x = Math.round(x); y = Math.round(y);
    if (x > 0 && y > 0 && x < W - 1 && y < H - 1) seeds.push(y * W + x);
  };
  const cx = (seedBox.x0 + seedBox.x1) / 2, cy = (seedBox.y0 + seedBox.y1) / 2;
  for (const pad of [2, 4]) {
    for (let k = 0; k <= 8; k++) {
      const x = seedBox.x0 + (seedBox.x1 - seedBox.x0) * k / 8;
      add(x, seedBox.y0 - pad); add(x, seedBox.y1 + pad);
    }
    add(seedBox.x0 - pad, cy); add(seedBox.x1 + pad, cy); add(cx, cy);
  }
  if (seeds.length < 6) return null;
  // Majority colour of the seeds: single seeds may sit on lettering.
  let base = -1, votes = 0;
  for (const s of seeds) {
    const p = s * 4;
    let n = 0;
    for (const o of seeds) if (diff(px, p, o * 4) <= tolerance) n++;
    if (n > votes) { votes = n; base = p; }
  }
  if (votes < seeds.length * 0.4) return null;
  const br = px[base], bg = px[base + 1], bb = px[base + 2];
  const from = i => (Math.abs(px[i * 4] - br) + Math.abs(px[i * 4 + 1] - bg) + Math.abs(px[i * 4 + 2] - bb)) / 3;
  const seen = scratch || new Uint8Array(W * H);
  const visited = [];
  const stack = [];
  for (const s of seeds) if (!seen[s] && from(s) <= tolerance) { seen[s] = 1; stack.push(s); visited.push(s); }
  let ok = true;
  while (stack.length) {
    const i = stack.pop(), x = i % W, y = (i / W) | 0;
    if (x <= 0 || y <= 0 || x >= W - 1 || y >= H - 1 || visited.length > maxArea) { ok = false; break; }
    for (const j of [i - 1, i + 1, i - W, i + W]) {
      if (seen[j]) continue;
      const d = from(j);
      // Gentle gradients continue from pixel to pixel; outlines are steps.
      if (d > tolerance && !(d <= 75 && diff(px, i * 4, j * 4) <= 2.5)) continue;
      seen[j] = 1; stack.push(j); visited.push(j);
    }
  }
  let result = null;
  if (ok && visited.length >= 60) {
    let x0 = W, y0 = H, x1 = 0, y1 = 0, r = 0, g = 0, b = 0;
    for (const i of visited) {
      const x = i % W, y = (i / W) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      r += px[i * 4]; g += px[i * 4 + 1]; b += px[i * 4 + 2];
    }
    const top = new Int32Array(x1 - x0 + 1).fill(1e6), bottom = new Int32Array(x1 - x0 + 1).fill(-1);
    const left = new Int32Array(y1 - y0 + 1).fill(1e6), right = new Int32Array(y1 - y0 + 1).fill(-1);
    for (const i of visited) {
      const x = i % W - x0, y = ((i / W) | 0) - y0;
      if (y < top[x]) top[x] = y; if (y > bottom[x]) bottom[x] = y;
      if (x < left[y]) left[y] = x; if (x > right[y]) right[y] = x;
    }
    const n = visited.length;
    result = { x0, y0, x1, y1, area: n, top, bottom, left, right, rgb: [r / n, g / n, b / n] };
  }
  if (scratch) for (const i of visited) scratch[i] = 0;
  return result;
}

const diff = (px, p, q) => (Math.abs(px[p] - px[q]) + Math.abs(px[p + 1] - px[q + 1]) + Math.abs(px[p + 2] - px[q + 2])) / 3;

/**
 * Primitive whose outline explains the interior profile best.
 * Returns { kind: 'rect'|'ellipse'|'rhombus'|'cylinder'|'cloud'|'person'|
 * 'parallelogram'|'hexagon', error, sag } with
 * error in px (robust mean deviation), or null for free-form surfaces.
 */
export function classifyInterior(region) {
  const w = region.x1 - region.x0 + 1, h = region.y1 - region.y0 + 1;
  if (w < 14 || h < 10) return null;
  const at = [];
  for (let k = 1; k < 24; k++) {
    const x = Math.min(w - 1, Math.floor(w * k / 24));
    at.push({ s: (x + 0.5) / w, u: Math.abs((x + 0.5) / w * 2 - 1), top: region.top[x], bottom: h - 1 - region.bottom[x] });
  }
  const mid = at.filter(p => p.u < 0.12), side = at.filter(p => p.u > 0.86 && p.u < 0.95);
  const mean = (list, key) => list.reduce((s, p) => s + p[key], 0) / Math.max(1, list.length);
  // Trimmed mean: a docked arrow or leftover lettering disturbs few columns.
  const error = model => {
    const e = at.map(p => {
      const [t, b] = model(p.u, p.s);
      return Math.abs(p.top - t) + Math.abs(p.bottom - b);
    }).sort((p, q) => p - q);
    const keep = e.slice(0, Math.ceil(e.length * 0.85));
    return keep.reduce((s, v) => s + v, 0) / keep.length / 2;
  };
  const arc = u => Math.sqrt(Math.max(0, 1 - u * u));
  const candidates = [
    { kind: 'rect', error: error(u => (u > 0.85 ? [Math.min(h * 0.12, 3), Math.min(h * 0.12, 3)] : [0, 0])) },
    { kind: 'ellipse', error: error(u => [h / 2 * (1 - arc(u)), h / 2 * (1 - arc(u))]) },
    { kind: 'rhombus', error: error(u => [h / 2 * u, h / 2 * u]) },
  ];
  // Cylinder body: both the cap line above and the floor below sag downwards.
  const sagTop = (mean(mid, 'top') - mean(side, 'top')) / (1 - arc(0.905));
  const sagBottom = (mean(side, 'bottom') - mean(mid, 'bottom')) / (1 - arc(0.905));
  if (sagTop > 2 && sagBottom > 2) {
    const sag = (sagTop + sagBottom) / 2;
    // The outline hides the corners, so the surface starts below the lid's middle.
    const drop = mean(side, 'top') - sagTop * arc(0.905);
    candidates.push({ kind: 'cylinder', sag, drop, error: error(u => [sag * arc(u), sag * (1 - arc(u))]) });
  }
  // Special symbols differ from a basic shape only at their sides, exactly
  // where the trimmed error looks away. They compete on the full profile and
  // must explain it clearly better.
  const full = model => at.reduce((sum, p) => {
    const [t, b] = model(p.u, p.s);
    return sum + Math.abs(p.top - t) + Math.abs(p.bottom - b);
  }, 0) / at.length / 2;
  const basic = Math.min(full(() => [0, 0]), full(u => [h / 2 * (1 - arc(u)), h / 2 * (1 - arc(u))]), full(u => [h / 2 * u, h / 2 * u]));
  // Pill: straight top and bottom, half circles at both ends.
  const pill = full(u => { const x = (1 - u) * w / 2, r = Math.min(w, h) / 2, d = x < r ? r - Math.sqrt(Math.max(0, r * r - (r - x) * (r - x))) : 0; return [d, d]; });
  const cylindric = candidates.some(c => c.kind === 'cylinder' && c.error <= Math.max(1.8, Math.min(w, h) * 0.07));
  if (!cylindric && basic > Math.max(1.4, h * 0.022)) {
    const person = personProfile(region, w, h);
    if (person) return person;
    const special = [{ kind: 'cloud', error: cloudError(at, h) }];
    for (let inset = 0.08; inset <= 0.34; inset += 0.02) {
      special.push({ kind: 'hexagon', inset, model: u => {
        const out = Math.max(0, (u - (1 - inset * 2)) / (inset * 2));
        return [h / 2 * out, h / 2 * out];
      } });
      special.push({ kind: 'parallelogram', inset, model: (u, s) => [Math.max(0, 1 - s / inset) * h, Math.max(0, 1 - (1 - s) / inset) * h] });
    }
    for (const c of special) if (c.model) c.error = full(c.model);
    special.sort((p, q) => p.error - q.error);
    if (special[0].error <= Math.max(1.2, h * 0.045) && special[0].error < basic * 0.5 && !(special[0].kind === 'hexagon' && pill <= special[0].error * 1.15)) {
      return { kind: special[0].kind, inset: special[0].inset && Math.round(special[0].inset * 100) / 100, error: special[0].error };
    }
  }
  candidates.sort((a, b) => a.error - b.error);
  const best = candidates[0];
  return best.error <= Math.max(1.8, Math.min(w, h) * 0.07) ? best : null;
}

/** Top and bottom of draw.io's cloud per column (0..1), sampled from its curves. */
const CLOUD = (() => {
  const curves = [[0.25, 0.25, 0.05, 0.25, 0, 0.5, 0.16, 0.55], [0.16, 0.55, 0, 0.66, 0.18, 0.9, 0.31, 0.8],
    [0.31, 0.8, 0.4, 1, 0.7, 1, 0.8, 0.8], [0.8, 0.8, 1, 0.8, 1, 0.6, 0.875, 0.5],
    [0.875, 0.5, 1, 0.3, 0.8, 0.1, 0.625, 0.2], [0.625, 0.2, 0.5, 0.05, 0.3, 0.05, 0.25, 0.25]];
  const points = [];
  for (const c of curves) for (let i = 0; i <= 60; i++) {
    const t = i / 60, a = (1 - t) ** 3, b = 3 * t * (1 - t) ** 2, d = 3 * t * t * (1 - t), e = t ** 3;
    points.push([a * c[0] + b * c[2] + d * c[4] + e * c[6], a * c[1] + b * c[3] + d * c[5] + e * c[7]]);
  }
  const range = k => { const v = points.map(p => p[k]); return [Math.min(...v), Math.max(...v)]; };
  const [x0, x1] = range(0), [y0, y1] = range(1);
  return Array.from({ length: 40 }, (_, k) => {
    const near = points.filter(p => Math.abs((p[0] - x0) / (x1 - x0) - (k + 0.5) / 40) <= 0.02).map(p => (p[1] - y0) / (y1 - y0));
    return [Math.min(...near), Math.max(...near)];
  });
})();

/**
 * Mean distance between a profile and the cloud. Its lobes are so steep at the
 * sides that a shift by one pixel moves top and bottom by many, so every
 * column may match anything between its neighbours in the model.
 */
function cloudError(columns, h) {
  const outside = (value, bounds) => Math.max(0, Math.min(...bounds) - value, value - Math.max(...bounds));
  return columns.reduce((sum, p) => {
    const k = Math.min(CLOUD.length - 1, Math.floor(p.s * CLOUD.length));
    const near = CLOUD.slice(Math.max(0, k - 1), k + 2);
    return sum + outside(p.top, near.map(c => c[0] * h)) + outside(p.bottom, near.map(c => (1 - c[1]) * h));
  }, 0) / columns.length / 2;
}

/** Head above shoulders: a narrow round part centred on a full-width body. */
function personProfile(region, w, h) {
  const width = y => region.right[y] - region.left[y] + 1;
  let shoulders = 0;
  while (shoulders < h && width(shoulders) < w * 0.85) shoulders++;
  if (shoulders < h * 0.14 || shoulders > h * 0.6) return null;
  let head = 0, centred = 0, rows = 0, narrow = 0;
  for (let y = 0; y < shoulders; y++) {
    head = Math.max(head, y < shoulders * 0.75 ? width(y) : 0);
    centred += Math.abs((region.left[y] + region.right[y]) / 2 - w / 2); rows++;
    if (width(y) <= w * 0.66) narrow++;
  }
  if (head < w * 0.16 || head > w * 0.66 || centred / rows > w * 0.05 || narrow < rows * 0.6) return null;
  // The head bulges and tapers again towards the neck, or sits on the body.
  if (width(0) > head * 0.85) return null;
  for (let y = shoulders; y < h * 0.9; y++) if (width(y) < w * 0.8) return null;
  return { kind: 'person', error: 1 };
}

/**
 * Lettering enclosed by the surface: ink islands around its centre. A node
 * carries a caption there, the empty pocket between connectors does not.
 */
export function enclosesLettering(region, px, W) {
  const w = region.x1 - region.x0 + 1, h = region.y1 - region.y0 + 1;
  // 1 = ink inside, 2 = visited. Letters are islands; a stroke that crosses
  // the surface reaches its edge and does not count.
  const map = new Uint8Array(w * h);
  const inside = (x, y, margin) => x >= region.left[y] + margin && x <= region.right[y] - margin
    && y >= region.top[x] + margin && y <= region.bottom[x] - margin;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!inside(x, y, 0)) continue;
    const p = ((region.y0 + y) * W + region.x0 + x) * 4;
    if ((Math.abs(px[p] - region.rgb[0]) + Math.abs(px[p + 1] - region.rgb[1]) + Math.abs(px[p + 2] - region.rgb[2])) / 3 > 40) map[y * w + x] = 1;
  }
  let ink = 0, islands = 0, sx = 0, sy = 0, x0 = w, x1 = 0, y0 = h, y1 = 0;
  for (let start = 0; start < map.length; start++) {
    if (map[start] !== 1) continue;
    const stack = [start], part = [];
    map[start] = 2;
    let island = true;
    while (stack.length) {
      const i = stack.pop(), x = i % w, y = (i / w) | 0;
      part.push(i);
      if (!inside(x, y, 2)) island = false;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const qx = x + dx, qy = y + dy;
        if (qx < 0 || qy < 0 || qx >= w || qy >= h || map[qy * w + qx] !== 1) continue;
        map[qy * w + qx] = 2; stack.push(qy * w + qx);
      }
    }
    if (!island || part.length < 3) continue;
    islands++; ink += part.length;
    for (const i of part) { const x = i % w, y = (i / w) | 0; sx += x; sy += y; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  }
  // Blurred letters may fuse into one word shaped island.
  if ((islands < 2 && x1 - x0 < (y1 - y0) * 1.4) || ink < 14 || y1 - y0 > h * 0.75) return false;
  return Math.abs(sx / ink - w / 2) <= w * 0.18 && Math.abs(sy / ink - h / 2) <= h * 0.28;
}

/** Outline just outside the interior: { rgb, width } or null for plain fills. */
export function measureOutline(px, W, H, region) {
  const colors = [], widths = [];
  const w = region.x1 - region.x0 + 1, h = region.y1 - region.y0 + 1;
  // A stroke is whatever cannot be a blend of the fill and the colour outside:
  // anti-aliasing always lies on the straight line between those two.
  const probe = (x, y, dx, dy) => {
    const at = k => {
      const qx = x + dx * k, qy = y + dy * k;
      if (qx < 0 || qy < 0 || qx >= W || qy >= H) return null;
      const p = (qy * W + qx) * 4;
      return [px[p], px[p + 1], px[p + 2]];
    };
    const outside = at(7);
    if (!outside) return;
    const mix = outside.map((v, i) => v - region.rgb[i]), len2 = mix.reduce((s, v) => s + v * v, 0) || 1;
    let best = 0, rgb = null, sum = 0;
    for (let k = 1; k <= 6; k++) {
      const c = at(k), rel = c.map((v, i) => v - region.rgb[i]);
      const t = Math.max(0, Math.min(1, rel.reduce((s, v, i) => s + v * mix[i], 0) / len2));
      const off = Math.hypot(...rel.map((v, i) => v - mix[i] * t)) / Math.sqrt(3);
      sum += off;
      if (off > best) { best = off; rgb = c; }
    }
    if (best < 14) return;
    colors.push(rgb); widths.push(sum / best);
  };
  for (let k = 2; k <= 10; k++) {
    const x = Math.floor(w * k / 12), y = Math.floor(h * k / 12);
    if (region.bottom[x] >= 0) probe(region.x0 + x, region.y0 + region.bottom[x], 0, 1);
    if (region.left[y] < 1e6) probe(region.x0 + region.left[y], region.y0 + y, -1, 0);
    if (region.right[y] >= 0) probe(region.x0 + region.right[y], region.y0 + y, 1, 0);
  }
  if (colors.length < 8) return null;
  const med = list => list.sort((a, b) => a - b)[list.length >> 1];
  return { rgb: [0, 1, 2].map(i => med(colors.map(c => c[i]))), width: Math.max(1, Math.min(6, med(widths))) };
}

/**
 * A cylinder whose lid line is hardly darker than the fill: the flood runs
 * across it and finds one surface that bulges up and down. The faint curve of
 * the lid at the expected place tells it from a rounded box.
 */
export function lidInside(region, px, W) {
  const w = region.x1 - region.x0 + 1, h = region.y1 - region.y0 + 1;
  if (w < 24 || h < 24) return null;
  const arc = u => Math.sqrt(Math.max(0, 1 - u * u));
  const columns = [];
  for (let k = 1; k < 32; k++) {
    const x = Math.floor(w * k / 32), u = (x + 0.5) / w * 2 - 1;
    columns.push({ x, bulge: 1 - arc(u), top: region.top[x], bottom: h - 1 - region.bottom[x] });
  }
  const weight = columns.reduce((sum, c) => sum + 2 * c.bulge * c.bulge, 0);
  const sag = columns.reduce((sum, c) => sum + c.bulge * (c.top + c.bottom), 0) / weight;
  if (sag < 4 || sag > h * 0.3) return null;
  const errors = columns.map(c => Math.abs(c.top - sag * c.bulge) + Math.abs(c.bottom - sag * c.bulge)).sort((a, b) => a - b);
  const kept = errors.slice(0, Math.ceil(errors.length * 0.85));
  const error = kept.reduce((sum, e) => sum + e, 0) / kept.length / 2;
  if (error > 1.2) return null;
  const grey = (x, y) => {
    const p = ((region.y0 + y) * W + region.x0 + x) * 4;
    return (px[p] + px[p + 1] + px[p + 2]) / 3;
  };
  // Every column shows the line at the same height, with plain fill around it.
  let best = 0;
  for (let shift = -2; shift <= 2; shift++) {
    let seen = 0, n = 0;
    for (const c of columns) {
      if (c.bulge > 0.6) continue;
      const y = Math.round(sag * (2 - c.bulge)) + shift;
      const above = grey(c.x, y - 4), below = grey(c.x, y + 4);
      n++;
      const line = Math.max(...[-1, 0, 1].map(d => Math.min(Math.abs(grey(c.x, y + d) - above), Math.abs(grey(c.x, y + d) - below))));
      if (line >= 6 && line >= Math.abs(above - below) * 2) seen++;
    }
    best = Math.max(best, seen / n);
  }
  return best >= 0.75 ? { kind: 'cylinder', sag, error, lid: true } : null;
}

/** Height of the upper outline of a cylinder, read from the picture beside its middle. */
function lidTop(px, W, region, { sag, drop = 0 }, outline) {
  const middle = region.y0 + Math.max(-sag, Math.min(0, drop)), w = region.x1 - region.x0;
  const off = (x, y) => { const p = (y * W + x) * 4; return (Math.abs(px[p] - region.rgb[0]) + Math.abs(px[p + 1] - region.rgb[1]) + Math.abs(px[p + 2] - region.rgb[2])) / 3; };
  const level = outline ? Math.max(12, region.rgb.reduce((sum, v, k) => sum + Math.abs(v - outline.rgb[k]), 0) / 6) : 12;
  const tops = [];
  // Connectors usually dock in the middle, so that column is left out.
  for (const u of [-0.68, -0.55, -0.42, -0.3, 0.3, 0.42, 0.55, 0.68]) {
    const x = Math.round(region.x0 + w * (u + 1) / 2), arc = sag * Math.sqrt(1 - u * u);
    for (let y = Math.round(middle - arc * 0.2); y > Math.max(1, middle - arc - 12); y--) {
      if (off(x, y) < level) continue;
      tops.push(y + 0.5 - (outline ? outline.width - 1 : 0) / 2 + arc - sag);
      break;
    }
  }
  if (tops.length < 5) return middle - sag;
  tops.sort((a, b) => a - b);
  const top = tops[tops.length >> 1];
  return Math.abs(top - (middle - sag)) <= 12 ? top : middle - sag;
}

/**
 * Probe one node. `box` in the result covers the outer outline; a cylinder
 * includes its cap, which is a separate surface above the body.
 */
export function probeNode(px, W, H, seedBox, options = {}) {
  const region = floodInterior(px, W, H, seedBox, options);
  if (!region) return null;
  const type = lidInside(region, px, W) || classifyInterior(region);
  if (!type) return null;
  const outline = measureOutline(px, W, H, region);
  const wall = outline ? Math.max(1, Math.round(outline.width)) : 0;
  const box = { x0: region.x0 - wall, y0: region.y0 - wall, x1: region.x1 + wall, y1: region.y1 + wall };
  if (type.kind === 'cylinder' && !type.lid) box.y0 = Math.round(lidTop(px, W, region, type, outline) - wall / 2);
  return { kind: type.kind, error: type.error, sag: type.sag || 0, inset: type.inset, lettering: enclosesLettering(region, px, W), region, outline, box };
}

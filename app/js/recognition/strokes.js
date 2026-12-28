// Colours and widths as drawn.
//
// Thin lines and small letters mostly consist of soft edge pixels: mixtures of
// their colour and the surface. A typical pixel is therefore paler than the
// line. These measurements look for the pixels that show the colour itself and
// derive the width from the total amount of ink across the line. They run on
// the capture in full resolution where the working copy is smaller.
//
// Pure functions on plain arrays (testable without DOM).

const at = (view, x, y) => {
  const ix = Math.floor(x), iy = Math.floor(y);
  return ix < 0 || iy < 0 || ix >= view.W || iy >= view.H ? -1 : (iy * view.W + ix) * 4;
};
const gap = (a, b) => (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])) / 3;
const middle = list => list.slice().sort((a, b) => a - b)[list.length >> 1];
const mean = list => [0, 1, 2].map(k => list.reduce((sum, c) => sum + c[k], 0) / list.length);

/**
 * Colour of the letters in `box` (working coordinates of the view), or null.
 * `view` is { px, W, H, kx, ky }.
 */
export function letterColour(view, box) {
  const x0 = Math.max(0, Math.floor(box.x0 * view.kx)), x1 = Math.min(view.W - 1, Math.ceil((box.x1 + 1) * view.kx));
  const y0 = Math.max(0, Math.floor(box.y0 * view.ky)), y1 = Math.min(view.H - 1, Math.ceil((box.y1 + 1) * view.ky));
  const bins = new Map();
  const step = Math.max(1, Math.floor(Math.sqrt((x1 - x0 + 1) * (y1 - y0 + 1) / 12000)));
  const pixels = [];
  for (let y = y0; y <= y1; y += step) for (let x = x0; x <= x1; x += step) {
    const p = (y * view.W + x) * 4, c = [view.px[p], view.px[p + 1], view.px[p + 2]];
    pixels.push(c);
    const key = (c[0] >> 4) << 8 | (c[1] >> 4) << 4 | c[2] >> 4;
    if (!bins.has(key)) bins.set(key, []);
    bins.get(key).push(c);
  }
  if (pixels.length < 12) return null;
  const surface = mean([...bins.values()].reduce((a, b) => (b.length > a.length ? b : a)));
  const ink = pixels.filter(c => gap(c, surface) >= 30);
  if (ink.length < 6) return null;
  // Most ink pixels lie between surface and letter colour. Their common
  // direction separates the letters from a coloured line that crosses them.
  const unit = c => { const d = c.map((v, k) => v - surface[k]), n = Math.hypot(...d) || 1; return d.map(v => v / n); };
  const units = ink.map(unit), main = [0, 1, 2].map(k => middle(units.map(u => u[k])));
  const norm = Math.hypot(...main) || 1;
  const own = ink.filter((c, i) => units[i].reduce((sum, v, k) => sum + v * main[k], 0) / norm > 0.93);
  if (own.length < 6) return null;
  own.sort((a, b) => gap(b, surface) - gap(a, surface));
  const strongest = own.slice(0, Math.max(4, Math.ceil(own.length * 0.12)));
  return { ink: [0, 1, 2].map(k => middle(strongest.map(c => c[k]))), surface };
}

/**
 * Colour, width and surface of a line along `route` (working coordinates).
 * `width` comes back in working pixels. Null when too little is visible.
 */
export function lineInk(view, route, thickness, blocked = null) {
  const reach = Math.ceil(thickness * view.kx / 2 + 2 * view.kx), samples = [];
  for (let i = 1; i < route.length; i++) {
    const a = route[i - 1], b = route[i], length = Math.hypot(b.x - a.x, b.y - a.y) * view.kx;
    if (length < 6) continue;
    const dx = (b.x - a.x) * view.kx / length, dy = (b.y - a.y) * view.ky / length;
    // Arrow heads and corners are wider than the line.
    const from = i === 1 ? Math.min(length * 0.3, 16 * view.kx) : 4, to = i === route.length - 1 ? Math.max(length * 0.7, length - 16 * view.kx) : length - 4;
    const step = Math.max(1, (to - from) / 160);
    for (let t = from; t <= to; t += step) {
      const x = a.x * view.kx + dx * t, y = a.y * view.ky + dy * t;
      if (blocked?.(x / view.kx, y / view.ky)) continue;
      const sides = [-1, 1].map(way => at(view, x - dy * (reach + 2) * way, y + dx * (reach + 2) * way));
      if (sides.some(p => p < 0)) continue;
      const [p, q] = sides.map(s => [view.px[s], view.px[s + 1], view.px[s + 2]]);
      if (gap(p, q) > 12) continue; // a border or another object on one side
      const surface = [0, 1, 2].map(k => (p[k] + q[k]) / 2);
      let best = 0, rgb = null, mass = 0, clean = true;
      for (let k = -reach; k <= reach; k++) {
        const o = at(view, x - dy * k, y + dx * k);
        if (o < 0) { clean = false; break; }
        const c = [view.px[o], view.px[o + 1], view.px[o + 2]], g = gap(c, surface);
        if (g < 6) continue;
        mass += g;
        if (g > best) { best = g; rgb = c; }
        if (Math.abs(k) === reach && g > 20) clean = false;
      }
      if (clean && best >= 14) samples.push({ best, rgb, mass, surface });
    }
  }
  if (samples.length < 5) return null;
  samples.sort((a, b) => b.best - a.best);
  // Skip the very strongest: there another line may cross.
  const strong = samples.slice(Math.floor(samples.length * 0.08), Math.max(5, Math.ceil(samples.length * 0.3)));
  const surface = [0, 1, 2].map(k => middle(samples.map(s => s.surface[k])));
  const rgb = [0, 1, 2].map(k => middle(strong.map(s => s.rgb[k])));
  const seen = samples.filter(s => s.best >= strong[0].best * 0.35);
  return { rgb, surface, mass: middle(seen.map(s => s.mass)) / view.kx, contrast: gap(rgb, surface), length: samples.length };
}

/**
 * Lines of one picture usually share a few colours. A line between two pixel
 * rows shows only a mixture; when a stronger colour of the same tone exists
 * and explains its ink with a plausible width, that colour is taken.
 * Changes `rgb` of the given measurements and adds `width`.
 */
export function settleLines(lines) {
  const order = lines.slice().sort((a, b) => b.contrast - a.contrast);
  const tone = (rgb, surface) => { const d = rgb.map((v, k) => v - surface[k]), n = Math.hypot(...d) || 1; return d.map(v => v / n); };
  const settled = [];
  for (const line of order) {
    const u = tone(line.rgb, line.surface);
    // The other line may run on another ground: what counts is how its colour
    // would look on this one.
    const like = settled.find(o => {
      const full = gap(o.rgb, line.surface), width = line.mass / Math.max(1, full);
      return gap(o.surface, line.surface) < 40 && tone(o.rgb, line.surface).reduce((sum, v, k) => sum + v * u[k], 0) > 0.985
        && (line.contrast >= full * 0.88 || (width >= 0.8 && Math.abs(width - o.width) <= Math.max(0.35, o.width * 0.3)));
    });
    if (like) { line.rgb = like.rgb; line.contrast = gap(like.rgb, line.surface); }
    line.width = line.mass / Math.max(1, line.contrast);
    if (!like) settled.push(line);
  }
  return lines;
}

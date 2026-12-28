// refine.js: post-recognition polish. Turns raw measured geometry into
// clean, hand-drawn-looking output:
//
//   - unify near-identical widths/heights (a human draws equal boxes equal)
//   - align near-identical edge positions into exact rows and columns
//   - snap positions and sizes to a 5px grid
//   - cluster near-identical fill/stroke colors, corner radii, font sizes
//     and stroke widths onto shared values
//   - derive a readable font color from the fill luminance
//   - assign fixed connection ports (exit/entry) from the measured endpoints
//   - merge stacked free text lines into single text blocks
//
// Works on OUTPUT-space objects prepared by img2shapes; mutates in place.

// ---------------------------------------------------------------------------
// generic 1-D value clustering
// ---------------------------------------------------------------------------

/**
 * Cluster numeric entries {value, apply(v)} greedily; entries within `tol`
 * (or `relTol` times the larger value, if given) of a cluster's running mean
 * join it. Clusters with 2+ members get their median applied to every member.
 */
function unifyValues(entries, tol, relTol = 0) {
  const clusters = [];
  for (const e of entries) {
    let best = null, bestD = Infinity;
    for (const c of clusters) {
      const limit = Math.max(tol, relTol * Math.max(e.value, c.mean));
      const d = Math.abs(e.value - c.mean);
      if (d <= limit && d < bestD) { bestD = d; best = c; }
    }
    if (best) {
      best.items.push(e);
      best.sum += e.value;
      best.mean = best.sum / best.items.length;
    } else {
      clusters.push({ items: [e], sum: e.value, mean: e.value });
    }
  }
  for (const c of clusters) {
    if (c.items.length < 2) continue;
    const sorted = c.items.map(i => i.value).sort((a, b) => a - b);
    const median = sorted[(sorted.length / 2) | 0];
    for (const i of c.items) i.apply(median);
  }
}

// ---------------------------------------------------------------------------
// color clustering
// ---------------------------------------------------------------------------

function hexToRgb(hex) {
  return [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
}

function rgbToHex(r, g, b) {
  const h = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return '#' + h(r) + h(g) + h(b);
}

/** Cluster colors (mean abs RGB distance ≤ tol) and apply the cluster mean. */
function unifyColors(entries, tol = 18) {
  const clusters = [];
  for (const e of entries) {
    if (!e.value || e.value[0] !== '#') continue;
    const rgb = hexToRgb(e.value);
    let best = null, bestD = tol;
    for (const c of clusters) {
      const d = (Math.abs(rgb[0] - c.mean[0]) + Math.abs(rgb[1] - c.mean[1]) + Math.abs(rgb[2] - c.mean[2])) / 3;
      if (d <= bestD) { bestD = d; best = c; }
    }
    if (best) {
      best.items.push(e);
      for (let k = 0; k < 3; k++) best.sum[k] += rgb[k];
      const n = best.items.length;
      best.mean = [best.sum[0] / n, best.sum[1] / n, best.sum[2] / n];
    } else {
      clusters.push({ items: [e], sum: [...rgb], mean: [...rgb] });
    }
  }
  for (const c of clusters) {
    if (c.items.length < 2) continue;
    const hex = rgbToHex(c.mean[0], c.mean[1], c.mean[2]);
    for (const i of c.items) i.apply(hex);
  }
}

function luma(hex) {
  const [r, g, b] = hexToRgb(hex);
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

// ---------------------------------------------------------------------------
// main entry
// ---------------------------------------------------------------------------

/**
 * @param shapes    [{ox,oy,ow,oh, kind, hollow, fillHex, strokeHex, strokeOut, cornerR, fontSize, labels}]
 * @param edges     [{source, target, sourcePt:{x,y}, targetPt:{x,y}, strokeHex, sw}]
 * @param freeLines [{x1,y1,x2,y2, strokeHex, sw}]
 * @param texts     [{ox,oy,ow,oh, text, fontSize, align}]
 */
export function refineLayout({
  shapes = [], edges = [], freeLines = [], texts = [], preserveMeasured = false,
}) {
  const alignTol = 8;
  const grid = 5;
  // Pixel-traced contours already encode deliberate, source-faithful bounds.
  // Treating two similarly sized countries/sectors as "equal boxes" would
  // distort the path. Primitive diagram shapes still benefit from cleanup.
  const regularShapes = shapes.filter(s => s.kind !== 'contour');

  // 1. Unify sizes: equal-looking boxes become exactly equal. Relative
  //    tolerance so large panels do not swallow small buttons.
  if (!preserveMeasured) {
    unifySizes(regularShapes, 'ow', 'ox');
    unifySizes(regularShapes, 'oh', 'oy');

  // 2. Align rows and columns via edge clustering.
    unifyValues(regularShapes.map(s => ({ value: s.oy, apply: (v) => { s.oy = v; } })), alignTol);
    unifyValues(regularShapes.map(s => ({ value: s.ox, apply: (v) => { s.ox = v; } })), alignTol);
  // Centers, for stacked layouts that share no edge.
    unifyValues(regularShapes.map(s => ({
      value: s.ox + s.ow / 2,
      apply: (v) => { s.ox = v - s.ow / 2; },
    })), alignTol * 0.75);
    unifyValues(regularShapes.map(s => ({
      value: s.oy + s.oh / 2,
      apply: (v) => { s.oy = v - s.oh / 2; },
    })), alignTol * 0.75);

  // 3. Snap to a 5px grid (positions and sizes).
    for (const s of shapes) {
      const shapeGrid = s.kind === 'contour' ? 1 : grid;
      s.ox = Math.round(s.ox / shapeGrid) * shapeGrid;
      s.oy = Math.round(s.oy / shapeGrid) * shapeGrid;
      s.ow = Math.max(shapeGrid, Math.round(s.ow / shapeGrid) * shapeGrid);
      s.oh = Math.max(shapeGrid, Math.round(s.oh / shapeGrid) * shapeGrid);
    }
    for (const t of texts) {
      t.ox = Math.round(t.ox);
      t.oy = Math.round(t.oy);
    }

  // 4. Unify corner radii, font sizes, edge stroke widths.
    unifyValues(shapes.filter(s => s.cornerR > 0).map(s => ({
      value: s.cornerR, apply: (v) => { s.cornerR = Math.round(v); },
    })), 4);
  // Font sizes: OCR line heights jitter with ascenders/descenders, so the
  // tolerance is relative. Shape labels and free texts cluster separately;
  // captions and body copy must not be flattened onto each other.
    unifyValues(
      shapes.filter(s => s.fontSize).map(s => ({ value: s.fontSize, apply: (v) => { s.fontSize = Math.round(v); } })),
      2.5, 0.26);
    unifyValues(
      texts.filter(t => t.fontSize).map(t => ({ value: t.fontSize, apply: (v) => { t.fontSize = Math.round(v); } })),
      2.5, 0.26);
    unifyValues(
      edges.map(e => ({ value: e.sw, apply: (v) => { e.sw = Math.max(1, Math.round(v)); } }))
        .concat(freeLines.map(l => ({ value: l.sw, apply: (v) => { l.sw = Math.max(1, Math.round(v)); } }))),
      1.2);
    unifyValues(shapes.filter(s => s.strokeOut).map(s => ({
      value: s.strokeOut, apply: (v) => { s.strokeOut = Math.max(1, Math.round(v * 2) / 2); },
    })), 0.75);

  // 5. Unify colors (fills together, strokes/lines together).
    unifyColors(shapes.map(s => ({ value: s.fillHex, apply: (v) => { s.fillHex = v; } })));
    unifyColors(
      shapes.map(s => ({ value: s.strokeHex, apply: (v) => { s.strokeHex = v; } }))
        .concat(edges.map(e => ({ value: e.strokeHex, apply: (v) => { e.strokeHex = v; } })))
        .concat(freeLines.map(l => ({ value: l.strokeHex, apply: (v) => { l.strokeHex = v; } }))));
  }

  // 6. Readable label color on dark fills. An unfilled frame shows the
  //    surface behind it (backdropHex), so that color decides instead.
  for (const s of shapes) {
    const surface = s.fillHex === 'none' ? s.backdropHex : s.fillHex;
    if (s.labels && s.labels.length && surface && surface[0] === '#' && luma(surface) < 140) {
      s.fontColor = '#ffffff';
    }
  }

  // 7. Fixed connection ports from the measured endpoints.
  for (const e of edges) {
    if (e.source && e.sourcePt) e.exit = portFor(e.sourcePt, e.source, !preserveMeasured);
    if (e.target && e.targetPt) e.entry = portFor(e.targetPt, e.target, !preserveMeasured);
    // A connector between ports on facing sides at the same height/column
    // reads best as a straight line; make near-aligned ports exact.
    if (!preserveMeasured && e.exit && e.entry) {
      if (e.exit.X === 1 && e.entry.X === 0 && Math.abs(e.exit.Y - e.entry.Y) <= 0.25) {
        const y = (e.exit.Y + e.entry.Y) / 2;
        e.exit.Y = e.entry.Y = Math.round(y * 4) / 4;
      }
      if (e.exit.Y === 1 && e.entry.Y === 0 && Math.abs(e.exit.X - e.entry.X) <= 0.25) {
        const x = (e.exit.X + e.entry.X) / 2;
        e.exit.X = e.entry.X = Math.round(x * 4) / 4;
      }
    }
  }
}

/** Size clustering with relative tolerance (4% or 6px, whichever is larger). */
function unifySizes(shapes, sizeKey, posKey) {
  const clusters = [];
  for (const s of shapes) {
    const v = s[sizeKey];
    let best = null;
    for (const c of clusters) {
      const tol = Math.max(6, 0.04 * Math.max(v, c.mean));
      if (Math.abs(v - c.mean) <= tol) { best = c; break; }
    }
    if (best) {
      best.items.push(s);
      best.sum += v;
      best.mean = best.sum / best.items.length;
    } else {
      clusters.push({ items: [s], sum: v, mean: v });
    }
  }
  for (const c of clusters) {
    if (c.items.length < 2) continue;
    const sorted = c.items.map(s => s[sizeKey]).sort((a, b) => a - b);
    const median = sorted[(sorted.length / 2) | 0];
    for (const s of c.items) {
      s[posKey] += (s[sizeKey] - median) / 2; // keep the center in place
      s[sizeKey] = median;
    }
  }
}

/** Fractional port position (0..1, snapped to quarters) on the nearest side. */
function portFor(pt, box, snapToQuarters = true) {
  const dl = Math.abs(pt.x - box.ox);
  const dr = Math.abs(pt.x - (box.ox + box.ow));
  const dt = Math.abs(pt.y - box.oy);
  const db = Math.abs(pt.y - (box.oy + box.oh));
  const m = Math.min(dl, dr, dt, db);
  const snap = (v) => Math.min(1, Math.max(0,
    snapToQuarters ? Math.round(v * 4) / 4 : Math.round(v * 10000) / 10000));
  if (m === dl) return { X: 0, Y: snap((pt.y - box.oy) / box.oh) };
  if (m === dr) return { X: 1, Y: snap((pt.y - box.oy) / box.oh) };
  if (m === dt) return { X: snap((pt.x - box.ox) / box.ow), Y: 0 };
  return { X: snap((pt.x - box.ox) / box.ow), Y: 1 };
}

// ---------------------------------------------------------------------------
// free text merging
// ---------------------------------------------------------------------------

/**
 * Merge stacked OCR text lines (same column, regular line spacing) into
 * multi-line blocks. Input/output: [{x0,y0,x1,y1,lineH,text}] in any
 * consistent coordinate space. Returns new array with `lines` joined by \n
 * and an `align` hint ('left' | 'center').
 */
export function mergeTextBlocks(lines) {
  const sorted = lines.slice().sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
  const blocks = [];
  for (const t of sorted) {
    let placed = false;
    for (const b of blocks) {
      const last = b.lines[b.lines.length - 1];
      const sameScope = t.scope == null || b.scope == null || t.scope === b.scope;
      const gap = t.y0 - last.y1;
      const hRatio = t.lineH / Math.max(1, last.lineH);
      const xOverlap = Math.min(t.x1, b.x1) - Math.max(t.x0, b.x0);
      if (sameScope && gap >= -3 && gap <= Math.max(6, last.lineH * 0.85)
          && hRatio > 0.55 && hRatio < 1.8
          && xOverlap > 0.5 * Math.min(t.x1 - t.x0, b.x1 - b.x0)) {
        b.lines.push(t);
        b.x0 = Math.min(b.x0, t.x0); b.x1 = Math.max(b.x1, t.x1);
        b.y0 = Math.min(b.y0, t.y0); b.y1 = Math.max(b.y1, t.y1);
        placed = true;
        break;
      }
    }
    if (!placed) blocks.push({ lines: [t], x0: t.x0, x1: t.x1, y0: t.y0, y1: t.y1, scope: t.scope });
  }
  return blocks.map(b => {
    const ems = b.lines.map(l => l.emPx).filter(v => Number.isFinite(v) && v > 0).sort((p, q) => p - q);
    let align = 'center';
    if (b.lines.length > 1) {
      const lefts = b.lines.map(l => l.x0);
      const centers = b.lines.map(l => (l.x0 + l.x1) / 2);
      const spread = (vals) => Math.max(...vals) - Math.min(...vals);
      align = spread(lefts) * 1.5 < spread(centers) ? 'left' : 'center';
    }
    return {
      x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1,
      lineH: b.lines[0].lineH,
      // Glyph-measured em size; the median keeps one misread line from
      // resizing the whole block.
      emPx: ems.length ? ems[(ems.length - 1) >> 1] : null,
      text: b.lines.map(l => l.text).join('\n'),
      align, scope: b.scope, members: b.lines.slice(),
    };
  });
}

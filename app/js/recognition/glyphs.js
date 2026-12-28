// Lettering mask without (or beyond) OCR.
//
// Small captions that the OCR does not read are still unmistakably text:
// many small components of similar height, similar stroke width, tight
// horizontal spacing, usually inside a node. Left unmasked they become
// wiggly "connectors" and letter-sized "shapes". This module finds such
// glyph runs from component geometry alone, so they can be excluded from
// line/shape analysis and handed to a targeted OCR pass.
//
// Pure functions: inputs are plain component records
// ({ x0, y0, x1, y1, w, h, area, lbl }) and are never mutated.

function median(values) {
  if (!values.length) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[(sorted.length - 1) >> 1];
}

/** Group components into horizontal rows (same rule as the text clusterer). */
export function clusterGlyphRows(components) {
  const sorted = components.slice().sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1) || a.x0 - b.x0);
  const groups = [];
  for (const c of sorted) {
    let placed = null;
    for (const g of groups) {
      const overlap = Math.min(c.y1, g.y1) - Math.max(c.y0, g.y0);
      const minH = Math.min(c.h, g.y1 - g.y0);
      const gapX = Math.max(g.x0 - c.x1, c.x0 - g.x1, 0);
      if (overlap > minH * 0.4 && gapX < Math.max(6, (g.y1 - g.y0) * 1.2)) { placed = g; break; }
    }
    if (placed) {
      placed.members.push(c);
      placed.x0 = Math.min(placed.x0, c.x0); placed.x1 = Math.max(placed.x1, c.x1);
      placed.y0 = Math.min(placed.y0, c.y0); placed.y1 = Math.max(placed.y1, c.y1);
    } else {
      groups.push({ members: [c], x0: c.x0, x1: c.x1, y0: c.y0, y1: c.y1 });
    }
  }
  // Order-independent result: rows that grew next to each other are one row.
  let merged = true;
  while (merged) {
    merged = false;
    for (let i = 0; i < groups.length && !merged; i++) {
      for (let j = i + 1; j < groups.length; j++) {
        const a = groups[i], b = groups[j];
        const overlap = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
        const minH = Math.min(a.y1 - a.y0, b.y1 - b.y0);
        const gapX = Math.max(a.x0 - b.x1, b.x0 - a.x1, 0);
        if (overlap > minH * 0.4 && gapX < Math.max(6, Math.max(a.y1 - a.y0, b.y1 - b.y0) * 1.2)) {
          a.members.push(...b.members);
          a.x0 = Math.min(a.x0, b.x0); a.x1 = Math.max(a.x1, b.x1);
          a.y0 = Math.min(a.y0, b.y0); a.y1 = Math.max(a.y1, b.y1);
          groups.splice(j, 1);
          merged = true;
          break;
        }
      }
    }
  }
  return groups;
}

/**
 * Score a row of components as lettering. Returns null or
 * { x0, y0, x1, y1, lineH, members, enclosed }.
 * `enclosedBy(box)` optionally reports whether ink surrounds the row on
 * all four sides (a caption inside a node); it relaxes the member count.
 */
export function glyphRunFromRow(row, { maxHeight = 28, isDashRun = null, enclosedBy = null } = {}) {
  const heights = row.members.map(m => m.h);
  const lineH = median(heights);
  if (lineH < 4 || lineH > maxHeight) return null;
  const glyphs = row.members.filter(m => m.h >= lineH * 0.45);
  if (glyphs.length < 2) return null;
  if (isDashRun && isDashRun(row)) return null;
  const consistent = glyphs.filter(m => m.h <= lineH * 1.6).length;
  if (consistent < glyphs.length * 0.7) return null;
  const width = row.x1 - row.x0 + 1, height = row.y1 - row.y0 + 1;
  if (width < lineH * 1.2) return null;
  // Lettering is open ink: solid blocks (legend swatches, bullets) are not.
  const solid = glyphs.filter(m => m.area / Math.max(1, m.w * m.h) > 0.85 && Math.min(m.w, m.h) >= 5).length;
  if (solid > glyphs.length * 0.3) return null;
  const inkDensity = row.members.reduce((sum, m) => sum + m.area, 0) / Math.max(1, width * height);
  if (inkDensity < 0.1 || inkDensity > 0.68) return null;
  // Uniform stroke width: ink per bbox span stays small and similar.
  const strokes = glyphs.map(m => m.area / Math.max(1, m.w + m.h));
  const strokeMedian = median(strokes);
  if (strokeMedian > lineH * 0.42) return null;
  if (strokes.filter(value => value <= strokeMedian * 2.2).length < glyphs.length * 0.75) return null;
  // Letter spacing is tight relative to the glyph height.
  const ordered = glyphs.slice().sort((a, b) => a.x0 - b.x0);
  const gaps = ordered.slice(1).map((m, i) => Math.max(0, m.x0 - ordered[i].x1 - 1));
  if (gaps.length && median(gaps) > lineH * 0.5) return null;
  const box = { x0: row.x0, y0: row.y0, x1: row.x1, y1: row.y1 };
  const enclosed = enclosedBy ? !!enclosedBy(box) : false;
  if (glyphs.length < 3 && !enclosed) return null;
  return { ...box, lineH, members: row.members, enclosed };
}

/**
 * Find glyph runs among candidate components.
 * `candidates` must already exclude recognised text, strokes and bodies.
 */
export function detectGlyphRuns(candidates, options = {}) {
  const runs = [];
  for (const row of clusterGlyphRows(candidates)) {
    const run = glyphRunFromRow(row, options);
    if (run) runs.push(run);
  }
  return runs;
}

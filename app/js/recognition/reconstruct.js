// Global candidate construction and selection.
// The first solver pass focuses on a high-impact ambiguity: strokes that may
// either be independent lines/connectors or one partially occluded container.

function clamp01(value) { return Math.max(0, Math.min(1, value)); }

function boxArea(box) { return Math.max(0, box.w) * Math.max(0, box.h); }

function centerInside(outer, inner, margin = 0) {
  const x = inner.x + inner.w / 2, y = inner.y + inner.h / 2;
  return x >= outer.x + margin && x <= outer.x + outer.w - margin
    && y >= outer.y + margin && y <= outer.y + outer.h - margin;
}

function expandedContains(box, point, padding = 0) {
  return point.x >= box.x - padding && point.x <= box.x + box.w + padding
    && point.y >= box.y - padding && point.y <= box.y + box.h + padding;
}

function distanceToBoxBoundary(point, box) {
  const inside = point.x >= box.x && point.x <= box.x + box.w
    && point.y >= box.y && point.y <= box.y + box.h;
  if (inside) return Math.min(point.x - box.x, box.x + box.w - point.x,
    point.y - box.y, box.y + box.h - point.y);
  const dx = Math.max(box.x - point.x, 0, point.x - box.x - box.w);
  const dy = Math.max(box.y - point.y, 0, point.y - box.y - box.h);
  return Math.hypot(dx, dy);
}

function color(value) {
  const match = String(value || '').match(/^#([0-9a-f]{6})$/i);
  if (!match) return null;
  const number = parseInt(match[1], 16);
  return { r: number >> 16, g: (number >> 8) & 255, b: number & 255 };
}

function compatibleStyle(a, b) {
  const aw = Math.max(0.5, a?.style?.strokeWidth || 1);
  const bw = Math.max(0.5, b?.style?.strokeWidth || 1);
  if (!!a?.style?.dashed !== !!b?.style?.dashed || Math.max(aw, bw) / Math.min(aw, bw) > 2.5) return false;
  const ca = color(a?.style?.stroke), cb = color(b?.style?.stroke);
  return !ca || !cb
    || (Math.abs(ca.r - cb.r) + Math.abs(ca.g - cb.g) + Math.abs(ca.b - cb.b)) / 3 <= 55;
}

function boxDistance(a, b) {
  const dx = Math.max(a.x - b.x - b.w, b.x - a.x - a.w, 0);
  const dy = Math.max(a.y - b.y - b.h, b.y - a.y - a.h, 0);
  return Math.hypot(dx, dy);
}

function boundsOf(strokes) {
  const points = strokes.flatMap(stroke => stroke.path || []);
  if (points.length < 2) return null;
  const xs = points.map(point => point.x), ys = points.map(point => point.y);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y };
}

function pathSamples(path, step) {
  const samples = [];
  for (let index = 0; index < path.length - 1; index++) {
    const a = path[index], b = path[index + 1];
    const length = Math.hypot(b.x - a.x, b.y - a.y);
    const count = Math.max(1, Math.ceil(length / step));
    for (let sample = 0; sample <= count; sample++) samples.push({
      x: a.x + (b.x - a.x) * sample / count,
      y: a.y + (b.y - a.y) * sample / count,
    });
  }
  return samples;
}

function perimeterEvidence(strokes, candidateBox, occluders, band) {
  const bin = Math.max(3, band * 0.7);
  const sides = [
    { name: 'top', length: candidateBox.w, point: value => ({ x: candidateBox.x + value, y: candidateBox.y }) },
    { name: 'right', length: candidateBox.h, point: value => ({ x: candidateBox.x + candidateBox.w, y: candidateBox.y + value }) },
    { name: 'bottom', length: candidateBox.w, point: value => ({ x: candidateBox.x + value, y: candidateBox.y + candidateBox.h }) },
    { name: 'left', length: candidateBox.h, point: value => ({ x: candidateBox.x, y: candidateBox.y + value }) },
  ].map(side => ({ ...side, bins: new Uint8Array(Math.max(2, Math.ceil(side.length / bin))) }));
  const samples = strokes.flatMap(stroke => pathSamples(stroke.path || [], Math.max(2, band * 0.45)));
  let nearPerimeter = 0;
  for (const point of samples) {
    const distances = [
      Math.abs(point.y - candidateBox.y),
      Math.abs(point.x - candidateBox.x - candidateBox.w),
      Math.abs(point.y - candidateBox.y - candidateBox.h),
      Math.abs(point.x - candidateBox.x),
    ];
    let sideIndex = 0;
    for (let index = 1; index < distances.length; index++) if (distances[index] < distances[sideIndex]) sideIndex = index;
    if (distances[sideIndex] > band) continue;
    const side = sides[sideIndex];
    const coordinate = sideIndex % 2 === 0 ? point.x - candidateBox.x : point.y - candidateBox.y;
    side.bins[Math.max(0, Math.min(side.bins.length - 1, Math.floor(coordinate / bin)))] = 1;
    nearPerimeter++;
  }
  const details = sides.map(side => {
    let visible = 0, effective = 0, occluded = 0;
    for (let index = 0; index < side.bins.length; index++) {
      const measured = side.bins[index] === 1;
      const point = side.point((index + 0.5) * side.length / side.bins.length);
      const hidden = !measured && occluders.some(box => expandedContains(box, point, band * 0.8));
      if (measured) visible++;
      if (measured || hidden) effective++;
      if (hidden) occluded++;
    }
    return {
      name: side.name,
      visible: visible / side.bins.length,
      effective: effective / side.bins.length,
      occluded: occluded / side.bins.length,
    };
  });
  const totalBins = sides.reduce((sum, side) => sum + side.bins.length, 0);
  const visibleCoverage = details.reduce((sum, side, index) => sum + side.visible * sides[index].bins.length, 0) / totalBins;
  const effectiveCoverage = details.reduce((sum, side, index) => sum + side.effective * sides[index].bins.length, 0) / totalBins;
  return {
    sides: details,
    visibleCoverage,
    effectiveCoverage,
    perimeterFit: nearPerimeter / Math.max(1, samples.length),
  };
}

function inferredCornerRadius(strokes, box, band) {
  const points = strokes.flatMap(stroke => pathSamples(stroke.path || [], Math.max(2, band * 0.45)));
  const top = points.filter(point => Math.abs(point.y - box.y) <= band).map(point => point.x).sort((a, b) => a - b);
  const bottom = points.filter(point => Math.abs(point.y - box.y - box.h) <= band).map(point => point.x).sort((a, b) => a - b);
  const left = points.filter(point => Math.abs(point.x - box.x) <= band).map(point => point.y).sort((a, b) => a - b);
  const right = points.filter(point => Math.abs(point.x - box.x - box.w) <= band).map(point => point.y).sort((a, b) => a - b);
  if (![top, right, bottom, left].every(side => side.length >= 2)) return 0;
  const offsets = [
    top[0] - box.x, left[0] - box.y,
    box.x + box.w - top.at(-1), right[0] - box.y,
    box.x + box.w - bottom.at(-1), box.y + box.h - right.at(-1),
    bottom[0] - box.x, box.y + box.h - left.at(-1),
  ].filter(value => value >= band * 0.45 && value <= Math.min(box.w, box.h) * 0.32)
    .sort((a, b) => a - b);
  if (offsets.length < 6) return 0;
  const median = offsets[(offsets.length / 2) | 0];
  const consistent = offsets.filter(value => value >= median * 0.42 && value <= median * 2.1).length;
  return consistent >= 6 ? median : 0;
}

function candidateFromComponent(component, graph, strokeGraph) {
  const strokeById = new Map(graph.evidence.strokes.map(stroke => [stroke.id, stroke]));
  const strokes = component.strokeIds.map(id => strokeById.get(id)).filter(Boolean);
  if (!strokes.length || strokes.some(stroke => stroke.features.arrowEvidenceStrong)) return null;
  const box = boundsOf(strokes); if (!box) return null;
  const sourceArea = graph.source.width * graph.source.height;
  const candidateArea = boxArea(box);
  const minDimension = Math.min(graph.source.width, graph.source.height);
  if (box.w < Math.max(34, minDimension * 0.08) || box.h < Math.max(28, minDimension * 0.06)
      || candidateArea < sourceArea * 0.025 || candidateArea > sourceArea * 0.96) return null;

  // Nodes that straddle the stroke perimeter (sitting on its corners) are
  // the terminals of a ring of connectors, not children of a frame.
  const straddle = Math.max(5, minDimension * 0.008) * 1.5;
  const containedShapes = graph.evidence.shapes.filter(shape => shape.box
    && boxArea(shape.box) < candidateArea * 0.62 && centerInside(box, shape.box, -2)
    && shape.box.x >= box.x - straddle && shape.box.y >= box.y - straddle
    && shape.box.x + shape.box.w <= box.x + box.w + straddle
    && shape.box.y + shape.box.h <= box.y + box.h + straddle);
  const containedTexts = graph.evidence.texts.filter(text => text.box && centerInside(box, text.box, -2));
  const occluders = [...containedShapes.map(shape => shape.box), ...containedTexts.map(text => text.box)];
  if (containedShapes.length + containedTexts.length < 2) return null;
  const meanStroke = strokes.reduce((sum, stroke) => sum + (stroke.style.strokeWidth || 1), 0) / strokes.length;
  const band = Math.max(5, meanStroke * 2.8, minDimension * 0.008);
  const perimeter = perimeterEvidence(strokes, box, occluders, band);
  const cornerRadius = inferredCornerRadius(strokes, box, band);
  const effectiveSides = perimeter.sides.filter(side => side.effective >= 0.42).length;
  const visibleSides = perimeter.sides.filter(side => side.visible >= 0.12).length;
  if (effectiveSides < 4 || visibleSides < 3 || perimeter.visibleCoverage < 0.34
      || perimeter.effectiveCoverage < 0.58 || perimeter.perimeterFit < 0.62) return null;

  const endpoints = strokes.flatMap(stroke => [stroke.path[0], stroke.path.at(-1)]);
  const innerAttachments = endpoints.filter(point => containedShapes.some(shape =>
    distanceToBoxBoundary(point, shape.box) <= band
      && distanceToBoxBoundary(point, box) > band * 1.5)).length;
  if (innerAttachments >= Math.max(2, strokes.length)) return null;
  const weakArrowEvidence = strokes.filter(stroke => stroke.features.arrowEvidence).length;

  const occlusionSupport = Math.max(0, perimeter.effectiveCoverage - perimeter.visibleCoverage);
  const childSupport = clamp01((containedShapes.length * 1.25 + containedTexts.length * 0.35) / 4);
  const closureSupport = clamp01((effectiveSides + visibleSides * 0.45) / 5.8);
  const score = clamp01(0.29 * perimeter.visibleCoverage
    + 0.25 * perimeter.effectiveCoverage
    + 0.18 * perimeter.perimeterFit
    + 0.15 * childSupport
    + 0.13 * closureSupport
    + Math.min(0.05, occlusionSupport * 0.2)
    - Math.min(0.22, innerAttachments * 0.08)
    - Math.min(0.12, weakArrowEvidence * 0.04));
  if (score < 0.66) return null;

  const styles = strokes.map(stroke => stroke.style);
  const style = styles.sort((a, b) => (b.strokeWidth || 0) - (a.strokeWidth || 0))[0] || {};
  return Object.freeze({
    id: `container:${component.id}`,
    role: 'shape', shapeType: 'rect', interpretation: 'container', score,
    box: Object.freeze(box),
    cornerRadius,
    style: Object.freeze({ stroke: style.stroke || '#000000', strokeWidth: style.strokeWidth || 1, dashed: !!style.dashed }),
    supportStrokeIds: Object.freeze(strokes.map(stroke => stroke.id)),
    containedShapeIds: Object.freeze(containedShapes.map(shape => shape.id)),
    containedTextIds: Object.freeze(containedTexts.map(text => text.id)),
    evidence: Object.freeze({
      visibleCoverage: perimeter.visibleCoverage,
      effectiveCoverage: perimeter.effectiveCoverage,
      perimeterFit: perimeter.perimeterFit,
      occlusionSupport,
      weakArrowEvidence,
      sides: Object.freeze(perimeter.sides.map(Object.freeze)),
      graphLinks: strokeGraph.links.filter(link =>
        strokes.some(stroke => link.from.startsWith(`${stroke.id}:`) || link.to.startsWith(`${stroke.id}:`))).length,
    }),
  });
}

function expandedComponentGroups(graph, strokeGraph) {
  const strokeById = new Map(graph.evidence.strokes.map(stroke => [stroke.id, stroke]));
  const minDimension = Math.min(graph.source.width, graph.source.height);
  const pathLength = group => group.strokeIds.reduce((sum, id) => {
    const stroke = strokeById.get(id);
    if (!stroke) return sum;
    if (stroke.features.pathLength) return sum + stroke.features.pathLength;
    return sum + (stroke.path || []).slice(1).reduce((length, point, index) => length
      + Math.hypot(point.x - stroke.path[index].x, point.y - stroke.path[index].y), 0);
  }, 0);
  const initial = strokeGraph.components
    .filter(group => group.strokeIds.some(id => pathLength({ strokeIds: [id] }) >= minDimension * 0.045))
    .sort((a, b) => pathLength(b) - pathLength(a)).slice(0, 48)
    .map(group => ({ id: group.id, strokeIds: [...group.strokeIds] }));
  const groups = [...initial], seen = new Set(groups.map(group => [...group.strokeIds].sort().join('|')));

  const viablePartial = group => {
    const strokes = group.strokeIds.map(id => strokeById.get(id)).filter(Boolean);
    if (!strokes.length || strokes.some(stroke => stroke.features.arrowEvidenceStrong)) return false;
    if (!strokes.every(stroke => compatibleStyle(strokes[0], stroke))) return false;
    const box = boundsOf(strokes); if (!box) return false;
    if (box.w < minDimension * 0.06 || box.h < minDimension * 0.05) return false;
    const meanStroke = strokes.reduce((sum, stroke) => sum + (stroke.style.strokeWidth || 1), 0) / strokes.length;
    const band = Math.max(5, meanStroke * 2.8, minDimension * 0.008);
    const perimeter = perimeterEvidence(strokes, box, [], band);
    return perimeter.perimeterFit >= 0.62
      && perimeter.sides.filter(side => side.visible >= 0.1).length >= 2;
  };

  // Agglomerate complementary open components. Keeping partial two-/three-
  // side groups is essential: no individual fragment needs to be a valid
  // container before the union closes the perimeter.
  let frontier = [...initial];
  for (let round = 0; round < 3 && groups.length < 160; round++) {
    const additions = [];
    for (const left of frontier) {
      const leftStrokes = left.strokeIds.map(id => strokeById.get(id)).filter(Boolean);
      const leftBox = boundsOf(leftStrokes); if (!leftBox) continue;
      for (const right of initial) {
        if (left.strokeIds.some(id => right.strokeIds.includes(id))) continue;
        const rightStrokes = right.strokeIds.map(id => strokeById.get(id)).filter(Boolean);
        if (!rightStrokes.length || !compatibleStyle(leftStrokes[0], rightStrokes[0])) continue;
        const rightBox = boundsOf(rightStrokes); if (!rightBox) continue;
        if (boxDistance(leftBox, rightBox) > Math.max(70, minDimension * 0.16)) continue;
        const strokeIds = [...new Set([...left.strokeIds, ...right.strokeIds])].sort();
        if (strokeIds.length > 10) continue;
        const key = strokeIds.join('|'); if (seen.has(key)) continue;
        const group = { id: `composite:${key}`, strokeIds };
        if (!viablePartial(group)) continue;
        seen.add(key); groups.push(group); additions.push(group);
        if (groups.length >= 160) break;
      }
      if (groups.length >= 160) break;
    }
    frontier = additions;
    if (!frontier.length) break;
  }
  return groups.map(group => Object.freeze({ id: group.id, strokeIds: Object.freeze(group.strokeIds) }));
}

/** Construct alternatives and greedily choose a consistent explanation. */
export function reconstructEvidence(graph, strokeGraph) {
  const candidates = expandedComponentGroups(graph, strokeGraph)
    .map(component => candidateFromComponent(component, graph, strokeGraph)).filter(Boolean)
    .sort((left, right) => right.score - left.score);
  const selected = [], claimedStrokes = new Set(), conflicts = [];
  for (const candidate of candidates) {
    const shared = candidate.supportStrokeIds.filter(id => claimedStrokes.has(id));
    if (shared.length) {
      conflicts.push(Object.freeze({ candidateId: candidate.id, reason: 'shared-stroke', evidenceIds: Object.freeze(shared) }));
      continue;
    }
    selected.push(candidate);
    candidate.supportStrokeIds.forEach(id => claimedStrokes.add(id));
  }
  const explainedStrokes = claimedStrokes.size;
  return Object.freeze({
    schemaVersion: 1,
    candidates: Object.freeze(candidates),
    selected: Object.freeze(selected),
    conflicts: Object.freeze(conflicts),
    metrics: Object.freeze({
      candidateCount: candidates.length,
      selectedCount: selected.length,
      explainedStrokes,
      strokeExplanationRatio: graph.evidence.strokes.length
        ? explainedStrokes / graph.evidence.strokes.length : 0,
    }),
  });
}

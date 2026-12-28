// Global connector endpoint assignment.
//
// A stroke endpoint is not snapped to the first nearby rectangle. Instead we
// keep several shape attachments, score complete endpoint pairs and only emit
// a global decision when the winner is sufficiently supported. This avoids
// the common nested-container failure where both ends attach to a large frame.

function clamp01(value) { return Math.max(0, Math.min(1, value)); }

function boxOf(shape) {
  const x = Number(shape.x ?? shape.x0) || 0, y = Number(shape.y ?? shape.y0) || 0;
  const w = Math.max(0, Number(shape.w) || (Number(shape.x1) - x + 1) || 0);
  const h = Math.max(0, Number(shape.h) || (Number(shape.y1) - y + 1) || 0);
  return { x, y, w, h };
}

function center(box) { return { x: box.x + box.w / 2, y: box.y + box.h / 2 }; }

function unit(dx, dy) {
  const length = Math.hypot(dx, dy) || 1;
  return { x: dx / length, y: dy / length };
}

function boundaryDistance(point, box) {
  if (point.x >= box.x && point.x <= box.x + box.w
      && point.y >= box.y && point.y <= box.y + box.h) {
    return Math.min(point.x - box.x, box.x + box.w - point.x,
      point.y - box.y, box.y + box.h - point.y);
  }
  return Math.hypot(
    Math.max(box.x - point.x, 0, point.x - box.x - box.w),
    Math.max(box.y - point.y, 0, point.y - box.y - box.h),
  );
}

function containsBox(outer, inner, padding = 0) {
  return inner.x >= outer.x - padding && inner.y >= outer.y - padding
    && inner.x + inner.w <= outer.x + outer.w + padding
    && inner.y + inner.h <= outer.y + outer.h + padding;
}

function routeLength(route) {
  return (route || []).slice(1).reduce((sum, point, index) => sum
    + Math.hypot(point.x - route[index].x, point.y - route[index].y), 0);
}

function pointInside(point, box, inset = 0) {
  return point.x > box.x + inset && point.x < box.x + box.w - inset
    && point.y > box.y + inset && point.y < box.y + box.h - inset;
}

function routeCrossings(route, shapes, excluded, terminals = []) {
  let crossings = 0;
  for (const shape of shapes) {
    if (excluded.has(shape.index)) continue;
    // A frame around either terminal (cluster, swimlane, group) is no
    // obstacle: relations between its children, or from outside into it,
    // necessarily run inside or across it.
    if (terminals.some(box => containsBox(shape.box, box, 2))) continue;
    const inset = Math.max(2, Math.min(7, Math.min(shape.box.w, shape.box.h) * 0.08));
    let inside = 0;
    for (let segment = 0; segment < route.length - 1; segment++) {
      const a = route[segment], b = route[segment + 1];
      const length = Math.hypot(b.x - a.x, b.y - a.y);
      const samples = Math.max(2, Math.min(18, Math.ceil(length / 8)));
      for (let step = 1; step < samples; step++) {
        const point = { x: a.x + (b.x - a.x) * step / samples, y: a.y + (b.y - a.y) * step / samples };
        if (pointInside(point, shape.box, inset) && ++inside >= 2) break;
      }
      if (inside >= 2) break;
    }
    if (inside >= 2) crossings++;
  }
  return crossings;
}

function endpointCandidates(point, neighbour, shapes, tolerance, sourceArea) {
  const outward = unit(point.x - neighbour.x, point.y - neighbour.y);
  const candidates = [];
  for (const shape of shapes) {
    let distance = boundaryDistance(point, shape.box), extension = 0;
    if (distance > tolerance) {
      for (let step = 4; step <= tolerance * 1.6; step += 4) {
        const projected = { x: point.x + outward.x * step, y: point.y + outward.y * step };
        if (boundaryDistance(projected, shape.box) <= 4) {
          distance = step + 4; extension = step; break;
        }
      }
    }
    if (distance > tolerance * 1.65) continue;
    const shapeCenter = center(shape.box);
    const towardCenter = unit(shapeCenter.x - point.x, shapeCenter.y - point.y);
    const alignment = outward.x * towardCenter.x + outward.y * towardCenter.y;
    if (extension && alignment < 0.12) continue;
    const distanceScore = clamp01(1 - distance / (tolerance * 1.65));
    const alignmentScore = clamp01((alignment + 0.35) / 1.35);
    const semanticScore = shape.labeled ? 1 : shape.childCount ? 0.32 : 0.58;
    const relativeArea = shape.box.w * shape.box.h / Math.max(1, sourceArea);
    const specificity = clamp01(1 - Math.sqrt(relativeArea) * 1.45);
    const containerPenalty = shape.childCount >= 2 ? Math.min(0.3, 0.1 + shape.childCount * 0.035) : 0;
    const score = clamp01(distanceScore * 0.5 + alignmentScore * 0.23
      + semanticScore * 0.16 + specificity * 0.11 - containerPenalty);
    if (score >= 0.26) candidates.push(Object.freeze({
      shapeIndex: shape.index, score, distance, extension, alignment,
    }));
  }
  return candidates.sort((a, b) => b.score - a.score).slice(0, 5);
}

/**
 * Return serializable candidate pairs and conservative global selections.
 * Inputs are detector-owned and never mutated.
 */
export function solveConnectorTopology({ width, height, shapes = [], lines = [] }) {
  const sourceArea = Math.max(1, width * height);
  const minDimension = Math.max(1, Math.min(width, height));
  const described = shapes.map((shape, index) => ({
    index, shape, box: boxOf(shape),
    labeled: !!(shape.labels?.length || String(shape.label || '').trim()),
  }));
  // Filled nodes are frequently segmented once as a full card and again as a
  // same-width title/description band. Such embedded bands are evidence about
  // the parent label, never independent connector terminals. Genuine nested
  // diagram nodes retain gutters in both dimensions and are not excluded.
  for (const item of described) {
    item.nestedBand = described.some(parent => parent !== item
      && !parent.shape.hollow && !parent.shape.dashedFrame
      && parent.box.w * parent.box.h > item.box.w * item.box.h * 1.35
      && containsBox(parent.box, item.box, 3)
      && ((item.box.w / Math.max(1, parent.box.w) >= 0.7
          && item.box.h / Math.max(1, parent.box.h) <= 0.62)
        || (item.box.h / Math.max(1, parent.box.h) >= 0.7
          && item.box.w / Math.max(1, parent.box.w) <= 0.62)));
  }
  const eligible = described.filter(item => item.shape.structuralRole !== 'annotation'
    && !item.shape.rebuiltContainer && !item.shape.dashedFrame
    && !item.nestedBand
    && item.box.w >= Math.max(18, minDimension * 0.018)
    && item.box.h >= Math.max(14, minDimension * 0.014)
    && item.box.w * item.box.h <= sourceArea * 0.55);
  for (const item of eligible) {
    item.childCount = eligible.filter(other => other !== item
      && other.box.w * other.box.h < item.box.w * item.box.h * 0.72
      && containsBox(item.box, other.box, 2)).length;
  }

  const candidates = [], selected = [], unresolved = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex];
    const route = line.route?.length >= 2 ? line.route.map(point => ({ x: point.x, y: point.y }))
      : line.e1 && line.e2 ? [{ x: line.e1.x, y: line.e1.y }, { x: line.e2.x, y: line.e2.y }] : [];
    if (route.length < 2 || routeLength(route) < Math.max(16, minDimension * 0.025)) continue;
    const tolerance = Math.max(24, minDimension * 0.038, (line.thickness || 1) * 7);
    const start = endpointCandidates(route[0], route[1], eligible, tolerance, sourceArea);
    const end = endpointCandidates(route.at(-1), route.at(-2), eligible, tolerance, sourceArea);
    const pairs = [];
    for (const startCandidate of start) for (const endCandidate of end) {
      if (startCandidate.shapeIndex === endCandidate.shapeIndex) continue;
      const startShape = described[startCandidate.shapeIndex], endShape = described[endCandidate.shapeIndex];
      if (containsBox(startShape.box, endShape.box, 2) || containsBox(endShape.box, startShape.box, 2)) continue;
      const crossings = routeCrossings(route, eligible,
        new Set([startCandidate.shapeIndex, endCandidate.shapeIndex]), [startShape.box, endShape.box]);
      const measuredSupport = clamp01(routeLength(route) / Math.max(40, minDimension * 0.35));
      const score = clamp01(startCandidate.score * 0.44 + endCandidate.score * 0.44
        + measuredSupport * 0.12 - Math.min(0.42, crossings * 0.2));
      pairs.push(Object.freeze({
        id: `connector:${lineIndex}:${startCandidate.shapeIndex}:${endCandidate.shapeIndex}`,
        lineIndex, startShapeIndex: startCandidate.shapeIndex, endShapeIndex: endCandidate.shapeIndex,
        score, crossings,
        endpointScores: Object.freeze([startCandidate.score, endCandidate.score]),
        endpointDistances: Object.freeze([startCandidate.distance, endCandidate.distance]),
        route: Object.freeze(route.map(Object.freeze)),
        hasArrow: !!line.hasArrowEvidence,
        arrowAtStart: !!line.hasArrowEvidence && !!line.arrowAtE1Evidence,
      }));
    }
    pairs.sort((a, b) => b.score - a.score);
    candidates.push(...pairs.slice(0, 8));
    const best = pairs[0], runnerUp = pairs[1];
    const margin = best ? best.score - (runnerUp?.score || 0) : 0;
    const directlyMeasured = best && best.endpointDistances.every(distance => distance <= Math.max(10, tolerance * 0.34));
    if (!best || best.score < 0.5 || (margin < 0.035 && !directlyMeasured)) {
      unresolved.push(Object.freeze({
        lineIndex, reason: !best ? 'no-distinct-endpoints'
          : best.score < 0.5 ? 'weak-support' : 'ambiguous-endpoints',
        bestScore: best?.score || 0, margin,
      }));
      continue;
    }
    const sourceShapeIndex = best.hasArrow && best.arrowAtStart
      ? best.endShapeIndex : best.startShapeIndex;
    const targetShapeIndex = best.hasArrow && best.arrowAtStart
      ? best.startShapeIndex : best.endShapeIndex;
    selected.push(Object.freeze({
      ...best, sourceShapeIndex, targetShapeIndex, directionKnown: best.hasArrow,
      ambiguityMargin: margin,
    }));
  }
  return Object.freeze({
    schemaVersion: 1,
    candidates: Object.freeze(candidates),
    selected: Object.freeze(selected),
    unresolved: Object.freeze(unresolved),
    metrics: Object.freeze({
      candidateCount: candidates.length, selectedCount: selected.length,
      unresolvedCount: unresolved.length,
      attachmentRatio: lines.length ? selected.length / lines.length : 1,
    }),
  });
}

// Immutable, serializable source evidence.
//
// Detectors are deliberately allowed to disagree. A stroke may support both a
// connector and a container candidate until the global reconstruction chooses
// one explanation. The original raster remains the authority; sourceRef points
// back to the detector-owned data instead of copying large pixel lists.

function finite(value, fallback = 0) {
  return Number.isFinite(value) ? value : fallback;
}

function point(value) {
  return Object.freeze({ x: finite(value?.x), y: finite(value?.y) });
}

function box(value) {
  if (!value) return null;
  const x = finite(value.x ?? value.x0);
  const y = finite(value.y ?? value.y0);
  const w = Math.max(0, finite(value.w, finite(value.x1) - x + 1));
  const h = Math.max(0, finite(value.h, finite(value.y1) - y + 1));
  return Object.freeze({ x, y, w, h });
}

function route(value) {
  const points = value?.route?.length >= 2
    ? value.route : value?.e1 && value?.e2 ? [value.e1, value.e2] : [];
  return Object.freeze(points.map(point));
}

function styleOf(value) {
  return Object.freeze({
    stroke: value?.strokeHex || null,
    fill: value?.fillHex || null,
    strokeWidth: Math.max(0, finite(value?.sw, finite(value?.thickness, 1))),
    dashed: !!value?.dashed,
  });
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
  return value;
}

/**
 * Build a detector-neutral evidence graph. Input objects are never mutated and
 * large detector pixel arrays are referenced by index rather than duplicated.
 */
export function createEvidenceGraph({ width, height, shapes = [], strokes = [], texts = [] }) {
  const shapeEvidence = shapes.map((shape, index) => ({
    id: `shape:${index}`,
    kind: 'region',
    sourceRef: { detector: 'shape-component', index },
    box: box(shape),
    primitive: shape.kind || 'unknown',
    style: styleOf(shape),
    features: {
      hollow: !!shape.hollow,
      fromRegion: !!shape.fromRegion,
      fromContour: !!shape.fromContour,
      dashedFrame: !!shape.dashedFrame,
      sourceDensity: shape.sourceDensity ?? null,
      outlineSupport: shape.outlineSupport ?? null,
      structuralRole: shape.structuralRole || 'diagram',
    },
  }));
  const strokeEvidence = strokes.map((stroke, index) => ({
    id: `stroke:${index}`,
    kind: 'stroke',
    sourceRef: { detector: 'stroke-component', index },
    path: route(stroke),
    box: box(stroke),
    style: styleOf(stroke),
    features: {
      pixelCount: stroke.pixels?.length || 0,
      pathLength: finite(stroke.pathLen),
      routeKind: stroke.routeKind || 'unknown',
      arrowEvidence: !!stroke.hasArrowEvidence,
      arrowEvidenceStrong: !!stroke.arrowEvidenceConfirmed,
      arrowMassRatio: finite(stroke.arrowEvidenceRatio, 1),
      bridgeFragment: !!stroke.bridgeFragment,
    },
  }));
  const textEvidence = texts.map((text, index) => ({
    id: `text:${index}`,
    kind: 'text',
    sourceRef: { detector: 'ocr', index },
    box: box(text),
    text: String(text.text || ''),
    confidence: Math.max(0, Math.min(1, finite(text.conf, 0) / 100)),
    features: { source: text.source || 'derived', lineHeight: finite(text.lineH) },
  }));
  return deepFreeze({
    schemaVersion: 2,
    source: { width: Math.max(1, finite(width, 1)), height: Math.max(1, finite(height, 1)) },
    evidence: {
      shapes: shapeEvidence,
      strokes: strokeEvidence,
      texts: textEvidence,
    },
  });
}

export function evidenceSummary(graph) {
  return Object.freeze({
    schemaVersion: graph?.schemaVersion || 0,
    shapes: graph?.evidence?.shapes?.length || 0,
    strokes: graph?.evidence?.strokes?.length || 0,
    texts: graph?.evidence?.texts?.length || 0,
  });
}

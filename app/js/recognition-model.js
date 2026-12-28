// Recognition quality model shared by conversion, review dialog and reference test.
// It deliberately scores evidence, not reference-specific colors or layouts.

import { tr } from './i18n.js';

const clamp01 = (v) => Math.max(0, Math.min(1, v));

function mean(values, fallback = 0) {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : fallback;
}

function labelConfidence(labels) {
  return mean((labels || []).map(label => (label.conf ?? 72) / 100), 0.58);
}

function covers(parent, child) {
  const ix = Math.max(0, Math.min(parent.x1, child.x1) - Math.max(parent.x0, child.x0) + 1);
  const iy = Math.max(0, Math.min(parent.y1, child.y1) - Math.max(parent.y0, child.y0) + 1);
  return (ix * iy) / Math.max(1, child.w * child.h);
}

/** Infer a containment tree without changing draw.io parentage. */
export function inferRecognitionHierarchy(shapes) {
  const hierarchy = [];
  for (const child of shapes) {
    let parent = null;
    for (const candidate of shapes) {
      if (candidate === child || candidate.w * candidate.h <= child.w * child.h * 1.18) continue;
      if (!(candidate.hollow || candidate.dashedFrame || candidate.w * candidate.h > child.w * child.h * 2.2)) continue;
      if (covers(candidate, child) < 0.92) continue;
      if (!parent || candidate.w * candidate.h < parent.w * parent.h) parent = candidate;
    }
    child.parentId = parent ? parent.cellId : null;
    if (parent) hierarchy.push({ parentId: parent.cellId, childId: child.cellId });
  }
  return hierarchy;
}

// How often a reading is right at the confidence Tesseract reports, measured
// on 150 drawn scenes: from about 94 on nearly always, at 75 two times in three.
const READING_CURVE = [[0, 0.3], [60, 0.45], [75, 0.58], [80, 0.68], [85, 0.82], [90, 0.92], [94, 0.98], [100, 1]];

function lineReading(line) {
  const conf = Math.max(0, Math.min(100, Number.isFinite(line.conf) ? line.conf : 60));
  const right = READING_CURVE.findIndex(([at]) => at >= conf) || 1;
  const [x0, y0] = READING_CURVE[right - 1], [x1, y1] = READING_CURVE[right];
  let value = y0 + (y1 - y0) * (conf - x0) / (x1 - x0);
  const text = String(line.text || '').replace(/[\s()[\]{}<>«»]/gu, '');
  const letters = (text.match(/[\p{L}\p{N}]/gu) || []).length;
  // One or two characters are often a speck or an arrow tip.
  if (letters <= 2 && conf < 92) value *= 0.7;
  // Leftovers of lines and borders are mostly signs, not letters.
  if (letters < text.length * 0.6) value = Math.min(value, 0.5);
  return value;
}

/** How certain the text of an object was read (0..1), null without text. The weakest line counts. */
export function readingConfidence(lines) {
  const read = (lines || []).filter(line => String(line?.text || '').trim());
  return read.length ? Math.min(...read.map(lineReading)) : null;
}

/** Below this an object counts as uncertain. */
export const UNCERTAIN_BELOW = 0.62;

/**
 * The confidence people see: the object itself and its text, the weaker one
 * counts. `confidence` alone says whether the object exists and decides what is
 * preselected, so a badly read label never removes a well measured shape.
 * A label corrected by hand needs no doubt any more.
 */
export function shownConfidence(object, decision = null) {
  const own = object?.confidence ?? 0;
  const corrected = decision?.label !== undefined && decision.label !== String(object?.label || '').replace(/\s*\n\s*/g, ' ');
  return corrected || !Number.isFinite(object?.labelConfidence) ? own : Math.min(own, object.labelConfidence);
}

function scoreShape(shape, imageArea, mode) {
  let score = 0.55;
  const relativeArea = shape.w * shape.h / Math.max(1, imageArea);
  if (shape.kind === 'contour') score = shape.preserveContour ? 0.92 : 0.7;
  else if (shape.dashedFrame) score = 0.84;
  else {
    if (shape.kind === 'rect') score += 0.12;
    if (shape.reclassifiedRect) score += 0.08;
    if (shape.hollow) score += 0.07;
    if ((shape.sourceDensity || 0) >= 0.72) score += 0.08;
    if (shape.fromRegion) score += 0.04;
    if ((shape.kind === 'ellipse' || shape.kind === 'rhombus') && !(shape.labels || []).length) score -= 0.12;
    if (mode === 'diagram' && shape.fromContour && !shape.preserveContour) score -= 0.1;
  }
  if ((shape.labels || []).length) score += 0.08 + 0.08 * labelConfidence(shape.labels);
  if (relativeArea < 0.00025) score -= 0.2;
  if (relativeArea > 0.8) score -= 0.25;
  return clamp01(score);
}

function scoreEdge(edge) {
  let score = edge.inferredAt ? 0.44 : 0.78;
  if (edge.hasArrow) score += 0.08;
  if (edge.directionFromBoundaryInk) score += 0.03;
  if (edge.label) score += 0.05;
  if (edge.route && edge.route.length >= 2) score += 0.05;
  if (edge.source && edge.target && edge.source !== edge.target) score += 0.05;
  return clamp01(score);
}

function recognitionStructureMetrics(shapes, edges, freeLines, texts, mode) {
  const diagramShapes = shapes.filter(shape => shape.structuralRole !== 'annotation');
  const shapeSet = new Set(diagramShapes);
  const diagramEdges = edges.filter(edge => shapeSet.has(edge.source) && shapeSet.has(edge.target));
  const connectorAssignment = diagramEdges.length || freeLines.length
    ? diagramEdges.length / Math.max(1, diagramEdges.length + freeLines.length) : 1;
  const arrowCoverage = diagramEdges.length
    ? diagramEdges.filter(edge => edge.hasArrow).length / diagramEdges.length : 1;
  const measuredTopology = diagramEdges.length
    ? diagramEdges.filter(edge => !edge.inferredAt).length / diagramEdges.length : 1;
  const labelFit = mean(diagramShapes.map(shape => shape.labelFit ?? 1), 1);

  const adjacency = new Map(diagramShapes.map(shape => [shape, new Set()]));
  for (const edge of diagramEdges) {
    adjacency.get(edge.source)?.add(edge.target);
    adjacency.get(edge.target)?.add(edge.source);
  }
  let largest = diagramShapes.length ? 1 : 0;
  const visited = new Set();
  for (const shape of diagramShapes) {
    if (visited.has(shape)) continue;
    const stack = [shape]; let size = 0;
    while (stack.length) {
      const current = stack.pop();
      if (visited.has(current)) continue;
      visited.add(current); size++;
      for (const neighbour of adjacency.get(current) || []) if (!visited.has(neighbour)) stack.push(neighbour);
    }
    largest = Math.max(largest, size);
  }
  const connectedCoverage = diagramEdges.length && diagramShapes.length > 1
    ? largest / diagramShapes.length : 1;
  const ownedLabels = diagramShapes.filter(shape => (shape.labels || []).length).length
    + diagramEdges.filter(edge => edge.label).length;
  const textOwnership = ownedLabels || texts.length
    ? ownedLabels / Math.max(1, ownedLabels + texts.length) : 1;
  const structuralIntegrity = mode === 'diagram'
    ? 0.22 * connectorAssignment + 0.18 * connectedCoverage
      + 0.16 * arrowCoverage + 0.18 * measuredTopology
      + 0.14 * labelFit + 0.12 * textOwnership
    : 0.75 * labelFit + 0.25 * connectorAssignment;
  return {
    connectorAssignment: clamp01(connectorAssignment),
    connectedCoverage: clamp01(connectedCoverage),
    arrowCoverage: clamp01(arrowCoverage),
    measuredTopology: clamp01(measuredTopology),
    labelFit: clamp01(labelFit),
    textOwnership: clamp01(textOwnership),
    structuralIntegrity: clamp01(structuralIntegrity),
    inferredEdgeRatio: diagramEdges.length ? 1 - measuredTopology : 0,
    diagramShapeCount: diagramShapes.length,
    diagramEdgeCount: diagramEdges.length,
  };
}

function scoreFreeLine(line) {
  let score = 0.62;
  if (line.hasArrow) score += 0.1;
  if (line.dashed) score += 0.05;
  if (line.route && line.route.length >= 2) score += 0.05;
  return clamp01(score);
}

function scoreText(text) {
  const sourceLines = text.lines || [];
  const conf = sourceLines.length
    ? mean(sourceLines.map(line => (line.conf ?? 60) / 100), 0.6)
    : (text.conf ?? 62) / 100;
  const lengthBonus = Math.min(0.08, ((text.text || '').match(/[\p{L}\p{N}]/gu) || []).length * 0.004);
  return clamp01(0.12 + conf * 0.82 + lengthBonus);
}

/**
 * Mutates entities only by attaching confidence and parentId metadata.
 * The returned summary is serializable and safe to expose to the review UI.
 */
export function assessRecognition({
  shapes, edges, freeLines, texts, mode, imageArea,
  ocrRequested = false, ocrUsed = false,
}) {
  const hierarchy = inferRecognitionHierarchy(shapes);
  for (const shape of shapes) shape.confidence = scoreShape(shape, imageArea, mode);
  for (const edge of edges) edge.confidence = scoreEdge(edge);
  for (const line of freeLines) line.confidence = scoreFreeLine(line);
  for (const text of texts) text.confidence = scoreText(text);

  const weighted = [
    ...shapes.map(entity => ({ role: 'shape', entity,
      weight: entity.structuralRole === 'annotation' ? 0.45 : 1.2 })),
    ...edges.map(entity => ({ role: 'edge', entity, weight: 1.1 })),
    ...freeLines.map(entity => ({ role: 'line', entity, weight: 0.7 })),
    ...texts.map(entity => ({ role: 'text', entity, weight: 0.9 })),
  ];
  const weightTotal = weighted.reduce((sum, item) => sum + item.weight, 0);
  const evidenceScore = weightTotal
    ? weighted.reduce((sum, item) => sum + item.entity.confidence * item.weight, 0) / weightTotal
    : 0;
  const metrics = recognitionStructureMetrics(shapes, edges, freeLines, texts, mode);
  const score = evidenceScore * 0.58 + metrics.structuralIntegrity * 0.42;
  const uncertain = weighted.filter(item => item.entity.confidence < UNCERTAIN_BELOW);
  // The warning counts like the review dialog, badly read texts included.
  const doubtful = weighted.filter(({ entity }) => shownConfidence({ confidence: entity.confidence,
    labelConfidence: readingConfidence(entity.labels || entity.labelParts || entity.lines) }) < UNCERTAIN_BELOW).length / Math.max(1, weighted.length);
  const uncertainRatio = weighted.length ? uncertain.length / weighted.length : 1;
  const warnings = [];
  if (ocrRequested && !ocrUsed) warnings.push({ code: 'ocr-unavailable', message: tr('Texterkennung war angefordert, konnte aber nicht verwendet werden.') });
  if (doubtful > 0.25) warnings.push({ code: 'many-uncertain', message: tr`${Math.round(doubtful * 100)} % der Objekte sind unsicher und sollten geprüft werden.` });
  if (shapes.length > 45) warnings.push({ code: 'dense-scene', message: tr('Dichtes Diagramm: Bereiche und Verbindungen bitte prüfen.') });
  if (freeLines.length > Math.max(8, edges.length * 0.75)) warnings.push({ code: 'many-free-lines', message: tr('Viele Linien ließen sich keiner Start- und Zielform sicher zuordnen.') });
  if (mode === 'diagram' && metrics.structuralIntegrity < 0.68) warnings.push({ code: 'low-structural-integrity', message: tr('Der Zusammenhang der Formen ist unsicher. Verbindungen und Beschriftungen bitte prüfen.') });
  if (metrics.inferredEdgeRatio > 0.35) warnings.push({ code: 'inferred-topology', message: tr`${Math.round(metrics.inferredEdgeRatio * 100)} % der Verbindungen sind aus der Lage der Formen abgeleitet, nicht aus einer durchgehenden Linie.` });
  if (metrics.diagramEdgeCount >= 2 && metrics.arrowCoverage < 0.75) warnings.push({ code: 'direction-uncertain', message: tr('Bei einigen Verbindungen ist die Pfeilrichtung unsicher.') });
  if (metrics.labelFit < 0.9) warnings.push({ code: 'label-overflow', message: tr('Mindestens eine Beschriftung ist breiter als ihre Form.') });

  return {
    score: clamp01(score), uncertainRatio,
    uncertainCount: uncertain.length, objectCount: weighted.length,
    evidenceScore: clamp01(evidenceScore), metrics, hierarchy, warnings,
  };
}

function sourceBounds(object, scene) {
  if (object.sourceBox) return {
    x0: object.sourceBox.x, y0: object.sourceBox.y,
    x1: object.sourceBox.x + object.sourceBox.w,
    y1: object.sourceBox.y + object.sourceBox.h,
  };
  const scale = scene.transform?.scale || 1;
  const origin = scene.transform?.origin || { x: 0, y: 0 };
  const sourcePoint = point => ({
    x: (point.x - origin.x) / scale,
    y: (point.y - origin.y) / scale,
  });
  if (object.outputBox) {
    const a = sourcePoint({ x: object.outputBox.x, y: object.outputBox.y });
    const b = sourcePoint({
      x: object.outputBox.x + object.outputBox.w,
      y: object.outputBox.y + object.outputBox.h,
    });
    return { x0: a.x, y0: a.y, x1: b.x, y1: b.y };
  }
  if (object.outputPath?.length) {
    const points = object.outputPath.map(sourcePoint);
    return {
      x0: Math.min(...points.map(point => point.x)),
      y0: Math.min(...points.map(point => point.y)),
      x1: Math.max(...points.map(point => point.x)),
      y1: Math.max(...points.map(point => point.y)),
    };
  }
  return null;
}

function closeDependencies(objects, ids) {
  const closed = new Set(ids);
  let changed = true;
  while (changed) {
    changed = false;
    for (const object of objects) {
      if (!closed.has(object.id)) continue;
      if (object.role === 'edge'
          && (!closed.has(object.sourceId) || !closed.has(object.targetId))) {
        closed.delete(object.id); changed = true;
      }
    }
  }
  return closed;
}

function hypothesisRecord(id, name, description, objects, ids, { rationale = [], recommended = false } = {}) {
  const selected = objects.filter(object => ids.has(object.id));
  const counts = { shape: 0, edge: 0, line: 0, text: 0 };
  for (const object of selected) counts[object.role] = (counts[object.role] || 0) + 1;
  const confidence = mean(selected.map(object => object.confidence ?? 0.5), 0);
  return {
    id, name, description, recommended,
    score: clamp01(confidence), objectIds: selected.map(object => object.id),
    counts, omittedCount: objects.length - selected.length, rationale,
  };
}

/**
 * Derive selectable structure interpretations from topology and confidence.
 * References, text values and colors are intentionally not consulted.
 */
export function buildStructureHypotheses(scene) {
  const objects = scene.objects || [];
  if (!objects.length) return [];
  const allIds = new Set(objects.map(object => object.id));
  const hypotheses = [];
  const shapes = objects.filter(object => object.role === 'shape');
  const edges = objects.filter(object => object.role === 'edge');
  const shapeById = new Map(shapes.map(shape => [shape.id, shape]));
  const adjacency = new Map(shapes.map(shape => [shape.id, new Set()]));
  for (const edge of edges) {
    if (!shapeById.has(edge.sourceId) || !shapeById.has(edge.targetId)) continue;
    adjacency.get(edge.sourceId).add(edge.targetId);
    adjacency.get(edge.targetId).add(edge.sourceId);
  }

  const visited = new Set();
  const components = [];
  for (const shape of shapes) {
    if (visited.has(shape.id)) continue;
    const stack = [shape.id], shapeIds = new Set();
    while (stack.length) {
      const id = stack.pop();
      if (visited.has(id)) continue;
      visited.add(id); shapeIds.add(id);
      for (const neighbour of adjacency.get(id) || []) if (!visited.has(neighbour)) stack.push(neighbour);
    }
    const componentEdges = edges.filter(edge => shapeIds.has(edge.sourceId) && shapeIds.has(edge.targetId));
    const members = shapes.filter(candidate => shapeIds.has(candidate.id));
    const labeled = members.filter(candidate => candidate.label?.trim()).length;
    const confidence = mean([
      ...members.map(candidate => candidate.confidence ?? 0.5),
      ...componentEdges.map(candidate => candidate.confidence ?? 0.5),
    ], 0);
    const structuralScore = componentEdges.length * 4 + labeled * 2.5 + members.length + confidence * 2;
    components.push({ shapeIds, edges: componentEdges, members, structuralScore, confidence });
  }
  components.sort((a, b) => b.structuralScore - a.structuralScore);
  const structural = components.filter(component => component.members.length >= 2 && component.edges.length >= 1);

  const componentSelection = component => {
    const ids = new Set([
      ...component.shapeIds,
      ...objects.filter(object => object.role === 'background').map(object => object.id),
    ]);
    for (const edge of component.edges) ids.add(edge.id);
    // Containment is evidence that a frame belongs to the same interpretation.
    let addedParent = true;
    while (addedParent) {
      addedParent = false;
      for (const relation of scene.hierarchy || []) {
        if (ids.has(relation.childId) && !ids.has(relation.parentId)) {
          ids.add(relation.parentId); addedParent = true;
        }
      }
    }
    const memberBounds = objects.filter(object => ids.has(object.id))
      .map(object => sourceBounds(object, scene)).filter(Boolean);
    if (!memberBounds.length) return closeDependencies(objects, ids);
    const box = {
      x0: Math.min(...memberBounds.map(bounds => bounds.x0)),
      y0: Math.min(...memberBounds.map(bounds => bounds.y0)),
      x1: Math.max(...memberBounds.map(bounds => bounds.x1)),
      y1: Math.max(...memberBounds.map(bounds => bounds.y1)),
    };
    const margin = Math.max(14, Math.min(scene.source.width, scene.source.height) * 0.025);
    for (const object of objects) {
      if (ids.has(object.id) || !['text', 'line'].includes(object.role)) continue;
      const bounds = sourceBounds(object, scene);
      if (!bounds) continue;
      const cx = (bounds.x0 + bounds.x1) / 2, cy = (bounds.y0 + bounds.y1) / 2;
      if (cx >= box.x0 - margin && cx <= box.x1 + margin
          && cy >= box.y0 - margin && cy <= box.y1 + margin
          && (object.confidence ?? 0.5) >= 0.55) ids.add(object.id);
    }
    return closeDependencies(objects, ids);
  };

  let mainIds = null;
  if (structural.length) mainIds = componentSelection(structural[0]);
  const omittedByMain = mainIds ? objects.length - mainIds.size : 0;
  const mainPlausible = !!mainIds
    && mainIds.size >= Math.max(3, Math.ceil(objects.length * 0.2));
  const mainDominates = structural.length > 0 && (structural.length === 1
    || structural[0].structuralScore >= structural[1].structuralScore * 1.35);
  // A preselection must never lose content silently: an unconnected node is
  // still part of the diagram. Only legends and unlabelled scraps may be left out.
  const losesNodes = !!mainIds && shapes.some(shape => !mainIds.has(shape.id) && (shape.label?.trim() || shape.evidence?.measuredObject)
    && shape.evidence?.structuralRole !== 'annotation');
  const preferMain = mainPlausible && !losesNodes && omittedByMain >= 2 && mainDominates
    && structural[0].members.length >= 3 && structural[0].edges.length >= 2;

  hypotheses.push(hypothesisRecord(
    'complete', tr('Vollständige Erkennung'),
    tr('Alle erkannten Formen, Verbindungen, Linien und Texte.'),
    objects, allIds, {
      rationale: ['Maximale Abdeckung des Bildinhalts'], recommended: !preferMain,
    },
  ));

  if (mainPlausible && omittedByMain > 0) {
    hypotheses.push(hypothesisRecord(
      'main-structure', tr('Hauptstruktur'),
      tr('Der am stärksten zusammenhängende Diagrammbereich ohne unabhängige Nebenbereiche.'),
      objects, mainIds, {
        rationale: [`${structural[0].members.length} verbundene Knoten`, `${structural[0].edges.length} interne Verbindungen`],
        recommended: preferMain,
      },
    ));
  }

  const confidentIds = closeDependencies(objects, new Set(objects
    .filter(object => (object.confidence ?? 0.5) >= UNCERTAIN_BELOW)
    .map(object => object.id)));
  if (confidentIds.size > 0 && confidentIds.size < objects.length
      && !hypotheses.some(hypothesis => hypothesis.objectIds.length === confidentIds.size
        && hypothesis.objectIds.every(id => confidentIds.has(id)))) {
    hypotheses.push(hypothesisRecord(
      'confident', tr('Nur sichere Erkennung'),
      tr('Objekte unterhalb der Sicherheitsgrenze sind zunächst deaktiviert und einzeln zuschaltbar.'),
      objects, confidentIds, { rationale: ['Konfidenz mindestens 62 %'] },
    ));
  }

  for (let index = 1; mainPlausible && index < Math.min(structural.length, 3); index++) {
    const component = structural[index];
    if (component.structuralScore < structural[0].structuralScore * 0.38) continue;
    const ids = componentSelection(component);
    if (!ids.size || hypotheses.some(hypothesis => hypothesis.objectIds.length === ids.size
        && hypothesis.objectIds.every(id => ids.has(id)))) continue;
    hypotheses.push(hypothesisRecord(
      `structure-${index + 1}`, tr`Strukturbereich ${index + 1}`,
      tr('Ein eigenständiger, ebenfalls plausibler Diagrammbereich im Bild.'),
      objects, ids, {
        rationale: [`${component.members.length} verbundene Knoten`, `${component.edges.length} interne Verbindungen`],
      },
    ));
  }

  const recommended = hypotheses.find(hypothesis => hypothesis.recommended) || hypotheses[0];
  for (const hypothesis of hypotheses) hypothesis.recommended = hypothesis === recommended;
  return hypotheses;
}

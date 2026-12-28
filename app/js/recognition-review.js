// Pure helpers for the recognition review UI.

import { msg, percent, tr } from './i18n.js';
import { UNCERTAIN_BELOW, shownConfidence } from './recognition-model.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

const ROLE_LABELS = Object.freeze({
  background: msg('Hintergrund'), shape: msg('Form'), edge: msg('Verbindung'), line: msg('Linie'), text: msg('Text'),
});

/** Display name of a scene role (UI text, aria labels). */
export function roleLabel(role) {
  return tr(ROLE_LABELS[role] || String(role || msg('Objekt')));
}

/** Accessible name of an overlay object: role, label and confidence. */
export function overlayObjectLabel(object, decision = null) {
  const label = String(decision?.label ?? object?.label ?? '').replace(/\s+/g, ' ').trim();
  return `${roleLabel(object?.role)}: ${label ? label.slice(0, 80) : tr('ohne Beschriftung')}, `
    + tr`Sicherheit ${percent(shownConfidence(object, decision))}`;
}

function escapeHtml(value) {
  return String(value || '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function reviewedStyle(style, shapeType) {
  let next = String(style || '')
    .replace(/(^|;)ellipse;/g, '$1')
    .replace(/(^|;)rhombus;/g, '$1')
    .replace(/(^|;)shape=(cylinder3|cloud|actor|hexagon|parallelogram);/g, '$1')
    .replace(/(^|;)(perimeter=[^;]+|fixedSize=[01]);/g, '$1')
    .replace(/(^|;)(boundedLbl|backgroundOutline)=1;/g, '$1')
    .replace(/(^|;)size=[^;]+;/g, '$1')
    .replace(/(^|;)rounded=[01];/g, '$1')
    .replace(/(^|;)absoluteArcSize=1;/g, '$1')
    .replace(/(^|;)arcSize=[^;]+;/g, '$1');
  if (shapeType === 'ellipse') next = 'ellipse;' + next;
  else if (shapeType === 'rhombus') next = 'rhombus;' + next;
  else if (shapeType === 'cylinder') next = 'shape=cylinder3;boundedLbl=1;backgroundOutline=1;size=10;' + next;
  else if (shapeType === 'cloud') next = 'ellipse;shape=cloud;' + next;
  else if (shapeType === 'person') next = 'shape=actor;' + next;
  else if (shapeType === 'hexagon') next = 'shape=hexagon;perimeter=hexagonPerimeter2;fixedSize=0;size=0.2;' + next;
  else if (shapeType === 'parallelogram') next = 'shape=parallelogram;perimeter=parallelogramPerimeter;fixedSize=0;size=0.2;' + next;
  else next = 'rounded=0;' + next;
  return next.replace(/;;+/g, ';');
}

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object || {}, key);
}

function reviewedBox(object, decision = {}) {
  const box = decision.outputBox || object.outputBox;
  return box ? { x: box.x, y: box.y, w: box.w, h: box.h } : null;
}

function reviewedPath(object, decision = {}) {
  const path = decision.outputPath || object.outputPath;
  return path ? path.map(point => ({ x: point.x, y: point.y })) : null;
}

function reviewedTerminal(object, decision, key) {
  return hasOwn(decision, key) ? decision[key] : (object[key] || null);
}

function rewriteConnectionStyle(style, sourcePoint, sourceBox, targetPoint, targetBox) {
  const keys = new Set(['exitX', 'exitY', 'exitDx', 'exitDy', 'entryX', 'entryY', 'entryDx', 'entryDy', 'exitPerimeter', 'entryPerimeter']);
  const parts = String(style || '').split(';').filter(part => part && !keys.has(part.split('=')[0]));
  // Connectors may keep a distance to their node (arrows that stop short of a
  // pictogram or start below its caption); larger distances mean a re-dock.
  const port = (point, box) => {
    const x = Math.max(0, Math.min(1, (point.x - box.x) / Math.max(1, box.w)));
    const y = Math.max(0, Math.min(1, (point.y - box.y) / Math.max(1, box.h)));
    const dx = Math.round(point.x - box.x - x * box.w), dy = Math.round(point.y - box.y - y * box.h);
    const keep = Math.hypot(dx, dy) <= 90 && Math.hypot(dx, dy) >= 2;
    return { x, y, dx: keep ? dx : 0, dy: keep ? dy : 0 };
  };
  if (sourcePoint && sourceBox) {
    const p = port(sourcePoint, sourceBox);
    parts.push(`exitX=${p.x.toFixed(4)}`, `exitY=${p.y.toFixed(4)}`, `exitDx=${p.dx}`, `exitDy=${p.dy}`);
    if (p.dx || p.dy) parts.push('exitPerimeter=0');
  }
  if (targetPoint && targetBox) {
    const p = port(targetPoint, targetBox);
    parts.push(`entryX=${p.x.toFixed(4)}`, `entryY=${p.y.toFixed(4)}`, `entryDx=${p.dx}`, `entryDy=${p.dy}`);
    if (p.dx || p.dy) parts.push('entryPerimeter=0');
  }
  return parts.join(';') + (parts.length ? ';' : '');
}

function appendPoint(doc, geometry, as, point) {
  const node = doc.createElement('mxPoint');
  node.setAttribute('as', as);
  node.setAttribute('x', String(Math.round(point.x * 100) / 100));
  node.setAttribute('y', String(Math.round(point.y * 100) / 100));
  geometry.appendChild(node);
}

function applyReviewedGeometry(doc, cell, object, decision, scene, decisions) {
  const geometry = cell.querySelector('mxGeometry');
  if (!geometry) return;
  const box = reviewedBox(object, decision);
  if ((object.role === 'shape' || object.role === 'text') && box) {
    geometry.setAttribute('x', String(Math.round(box.x * 100) / 100));
    geometry.setAttribute('y', String(Math.round(box.y * 100) / 100));
    geometry.setAttribute('width', String(Math.round(box.w * 100) / 100));
    geometry.setAttribute('height', String(Math.round(box.h * 100) / 100));
    return;
  }
  if (object.role !== 'edge' && object.role !== 'line') return;
  const path = reviewedPath(object, decision);
  if (!path || path.length < 2) return;
  const sourceId = reviewedTerminal(object, decision, 'sourceId');
  const targetId = reviewedTerminal(object, decision, 'targetId');
  if (sourceId) cell.setAttribute('source', sourceId); else cell.removeAttribute('source');
  if (targetId) cell.setAttribute('target', targetId); else cell.removeAttribute('target');

  for (const node of [...geometry.querySelectorAll('mxPoint[as="sourcePoint"], mxPoint[as="targetPoint"], Array[as="points"]')]) {
    node.remove();
  }
  geometry.setAttribute('relative', '1');
  if (!sourceId) appendPoint(doc, geometry, 'sourcePoint', path[0]);
  if (!targetId) appendPoint(doc, geometry, 'targetPoint', path.at(-1));
  if (path.length > 2) {
    const points = doc.createElement('Array'); points.setAttribute('as', 'points');
    for (const point of path.slice(1, -1)) appendPoint(doc, points, '', point);
    // draw.io waypoint points have no `as` attribute.
    for (const point of points.querySelectorAll('mxPoint[as=""]')) point.removeAttribute('as');
    geometry.appendChild(points);
  }
  const objectById = new Map((scene.objects || []).map(item => [item.id, item]));
  const boxForId = id => {
    const terminal = objectById.get(id);
    return terminal ? reviewedBox(terminal, decisions.get(id) || {}) : null;
  };
  cell.setAttribute('style', rewriteConnectionStyle(
    cell.getAttribute('style'), sourceId ? path[0] : null, sourceId ? boxForId(sourceId) : null,
    targetId ? path.at(-1) : null, targetId ? boxForId(targetId) : null,
  ));
}

/** Build cell XML after enable/label/type edits from the review dialog. */
export function reviewedCells(scene, decisions = new Map()) {
  const enabled = new Set();
  for (const object of scene.objects || []) {
    const decision = decisions.get(object.id);
    if (!decision || decision.enabled !== false) enabled.add(object.id);
  }
  let xml = '';
  const appendObject = (object, { checkDependencies = true } = {}) => {
    const decision = decisions.get(object.id) || {};
    if (decision.enabled === false) return;
    const sourceId = reviewedTerminal(object, decision, 'sourceId');
    const targetId = reviewedTerminal(object, decision, 'targetId');
    if (checkDependencies && (object.role === 'edge' || object.role === 'line')
        && ((sourceId && !enabled.has(sourceId)) || (targetId && !enabled.has(targetId)))) return;
    const doc = new DOMParser().parseFromString(`<review>${object.xml}</review>`, 'text/xml');
    const cell = doc.querySelector('mxCell');
    if (!cell || doc.querySelector('parsererror')) return;
    if (decision.label !== undefined) {
      cell.setAttribute('value', escapeHtml(decision.label).replace(/\n/g, '<br>'));
    }
    if (object.role === 'shape' && object.shapeType !== 'contour' && decision.shapeType) {
      cell.setAttribute('style', reviewedStyle(cell.getAttribute('style'), decision.shapeType));
    }
    applyReviewedGeometry(doc, cell, object, decision, scene, decisions);
    xml += new XMLSerializer().serializeToString(cell);
  };
  for (const object of scene.objects || []) {
    if (!enabled.has(object.id)) continue;
    const decision = decisions.get(object.id) || {};
    if (object.evidence?.reconstruction && decision.reconstructionMode === 'lines') continue;
    appendObject(object);
  }
  for (const group of scene.reconstruction?.alternatives || []) {
    const containerDecision = decisions.get(group.containerObjectId) || {};
    if (!enabled.has(group.containerObjectId) || containerDecision.reconstructionMode !== 'lines') continue;
    for (const object of group.objects || []) appendObject(object, { checkDependencies: false });
  }
  return xml;
}

function sourcePoint(scene, point) {
  const scale = scene.transform?.scale || 1;
  const origin = scene.transform?.origin || { x: 0, y: 0 };
  return { x: (point.x - origin.x) / scale, y: (point.y - origin.y) / scale };
}

function outputPoint(scene, point) {
  const scale = scene.transform?.scale || 1;
  const origin = scene.transform?.origin || { x: 0, y: 0 };
  return { x: origin.x + point.x * scale, y: origin.y + point.y * scale };
}

function sourceBox(scene, object, decision, useOutput) {
  const box = useOutput ? reviewedBox(object, decision) : null;
  if (box) {
    const a = sourcePoint(scene, { x: box.x, y: box.y });
    const b = sourcePoint(scene, { x: box.x + box.w, y: box.y + box.h });
    return { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
  }
  return object.sourceBox || null;
}

function contourPathData(scene, object, decision, useOutput = false) {
  if (!object.sourcePaths?.length || !object.sourceBox) return '';
  const target = sourceBox(scene, object, decision, useOutput) || object.sourceBox;
  const base = object.sourceBox;
  const sx = target.w / Math.max(1e-6, base.w);
  const sy = target.h / Math.max(1e-6, base.h);
  const transform = point => ({
    x: target.x + (point.x - base.x) * sx,
    y: target.y + (point.y - base.y) * sy,
  });
  return object.sourcePaths.filter(path => path?.length >= 3).map(path => {
    const points = path.map(transform);
    return `M ${points.map(point => `${point.x} ${point.y}`).join(' L ')} Z`;
  }).join(' ');
}

function pointSegmentDistance(point, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const lengthSq = dx * dx + dy * dy;
  const t = lengthSq ? Math.max(0, Math.min(1,
    ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSq)) : 0;
  const projected = { x: a.x + t * dx, y: a.y + t * dy };
  return { distance: Math.hypot(point.x - projected.x, point.y - projected.y), projected };
}

/**
 * Create a source-coordinate SVG overlay. With `decisions`, the same overlay
 * becomes a geometry editor: vertices/texts can be moved, connector handles
 * change endpoints/waypoints and endpoint drops update shape bindings.
 */
export function recognitionOverlay(scene, {
  decisions = null, editable = false, onSelect = null, onChange = null,
} = {}) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.classList.add('recognition-overlay');
  svg.setAttribute('viewBox', `0 0 ${scene.source.width} ${scene.source.height}`);
  svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
  const alternativeGroups = scene.reconstruction?.alternatives || [];
  const alternativeObjects = alternativeGroups.flatMap(group => group.objects || []);
  const allObjects = [...(scene.objects || []), ...alternativeObjects];
  const alternativeParent = new Map(alternativeGroups.flatMap(group =>
    (group.objects || []).map(object => [object.id, group.containerObjectId])));
  const objectById = new Map(allObjects.map(object => [object.id, object]));
  const nodeById = new Map();
  const hitById = new Map(); // wide invisible strokes: thin lines stay easy to hit
  const handleLayer = document.createElementNS(SVG_NS, 'g');
  handleLayer.classList.add('geometry-handles');
  let editMode = !!editable;
  let selectedId = null;
  let drag = null;

  const defs = document.createElementNS(SVG_NS, 'defs');
  const markerId = `review-arrow-${Math.random().toString(36).slice(2)}`;
  const marker = document.createElementNS(SVG_NS, 'marker');
  marker.setAttribute('id', markerId); marker.setAttribute('viewBox', '0 0 10 10');
  marker.setAttribute('refX', '9'); marker.setAttribute('refY', '5');
  marker.setAttribute('markerWidth', '5'); marker.setAttribute('markerHeight', '5');
  marker.setAttribute('orient', 'auto-start-reverse'); marker.setAttribute('markerUnits', 'strokeWidth');
  const arrow = document.createElementNS(SVG_NS, 'path');
  arrow.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z'); arrow.classList.add('overlay-arrow');
  marker.appendChild(arrow); defs.appendChild(marker); svg.appendChild(defs);

  const decisionFor = object => decisions?.get(object.id) || {};
  const ensureDecision = object => {
    if (!decisions) return {};
    if (!decisions.has(object.id)) decisions.set(object.id, {});
    return decisions.get(object.id);
  };
  const currentPath = object => reviewedPath(object, decisionFor(object));
  const currentBox = object => reviewedBox(object, decisionFor(object));
  const currentTerminal = (object, key) => reviewedTerminal(object, decisionFor(object), key);
  const markEdited = decision => { decision.geometryEdited = true; };
  const isVisible = object => {
    const parentId = alternativeParent.get(object.id);
    if (parentId) {
      const parentDecision = decisions?.get(parentId) || {};
      return parentDecision.enabled !== false && parentDecision.reconstructionMode === 'lines';
    }
    if (object.evidence?.reconstruction) {
      return decisionFor(object).reconstructionMode !== 'lines';
    }
    return true;
  };

  const updateNodeGeometry = object => {
    const node = nodeById.get(object.id);
    if (!node) return;
    node.style.display = isVisible(object) ? '' : 'none';
    if (object.role === 'shape' || object.role === 'text') {
      const box = sourceBox(scene, object, decisionFor(object), !!decisions);
      if (!box) return;
      if (node.tagName.toLowerCase() === 'path') {
        node.setAttribute('d', contourPathData(scene, object, decisionFor(object), !!decisions));
      } else if (node.tagName.toLowerCase() === 'ellipse') {
        node.setAttribute('cx', box.x + box.w / 2); node.setAttribute('cy', box.y + box.h / 2);
        node.setAttribute('rx', box.w / 2); node.setAttribute('ry', box.h / 2);
      } else {
        node.setAttribute('x', box.x); node.setAttribute('y', box.y);
        node.setAttribute('width', box.w); node.setAttribute('height', box.h);
      }
    } else {
      const path = currentPath(object);
      if (!path?.length) return;
      const points = path.map(point => {
        const source = sourcePoint(scene, point);
        return `${source.x},${source.y}`;
      }).join(' ');
      node.setAttribute('points', points);
      const hit = hitById.get(object.id);
      if (hit) { hit.setAttribute('points', points); hit.style.display = node.style.display; }
    }
  };

  const eventOutputPoint = event => {
    const point = svg.createSVGPoint(); point.x = event.clientX; point.y = event.clientY;
    const matrix = svg.getScreenCTM();
    const source = matrix ? point.matrixTransform(matrix.inverse()) : point;
    return outputPoint(scene, source);
  };
  const clampPoint = point => {
    const origin = scene.transform?.origin || { x: 0, y: 0 };
    const scale = scene.transform?.scale || 1;
    return {
      x: Math.max(origin.x, Math.min(origin.x + scene.source.width * scale, point.x)),
      y: Math.max(origin.y, Math.min(origin.y + scene.source.height * scale, point.y)),
    };
  };
  const closestBoxPoint = (point, box, shapeType) => {
    if (shapeType === 'ellipse') {
      const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
      const dx = point.x - cx, dy = point.y - cy;
      if (Math.abs(dx) + Math.abs(dy) < 1e-6) return { x: box.x + box.w, y: cy };
      const denom = Math.sqrt((dx * dx) / Math.max(1, box.w * box.w / 4)
        + (dy * dy) / Math.max(1, box.h * box.h / 4));
      return { x: cx + dx / denom, y: cy + dy / denom };
    }
    const x = Math.max(box.x, Math.min(box.x + box.w, point.x));
    const y = Math.max(box.y, Math.min(box.y + box.h, point.y));
    const inside = point.x >= box.x && point.x <= box.x + box.w
      && point.y >= box.y && point.y <= box.y + box.h;
    if (!inside) return { x, y };
    const sides = [
      { x: box.x, y: point.y, d: point.x - box.x },
      { x: box.x + box.w, y: point.y, d: box.x + box.w - point.x },
      { x: point.x, y: box.y, d: point.y - box.y },
      { x: point.x, y: box.y + box.h, d: box.y + box.h - point.y },
    ];
    sides.sort((a, b) => a.d - b.d);
    return { x: sides[0].x, y: sides[0].y };
  };
  const snapTarget = point => {
    const scale = scene.transform?.scale || 1;
    let best = null;
    for (const shape of allObjects) {
      if (shape.role !== 'shape' || decisionFor(shape).enabled === false) continue;
      const box = currentBox(shape); if (!box) continue;
      const snapped = closestBoxPoint(point, box, shape.shapeType);
      const distance = Math.hypot(point.x - snapped.x, point.y - snapped.y);
      if (distance > Math.max(18, 28 * scale)) continue;
      if (!best || distance < best.distance - 0.5
          || (Math.abs(distance - best.distance) <= 0.5 && box.w * box.h < best.box.w * best.box.h)) {
        best = { shape, box, distance, snapped };
      }
    }
    return best;
  };
  const clearSnapTarget = () => {
    for (const node of nodeById.values()) node.classList.remove('is-snap-target');
  };

  const refreshHandles = () => {
    handleLayer.replaceChildren();
    if (!editMode || !selectedId) return;
    const object = objectById.get(selectedId); if (!object) return;
    if (!isVisible(object)) return;
    const decision = decisionFor(object); if (decision.enabled === false) return;
    if (object.role === 'shape' || object.role === 'text') {
      const box = sourceBox(scene, object, decision, true); if (!box) return;
      const handle = document.createElementNS(SVG_NS, 'circle');
      handle.classList.add('geometry-handle', 'geometry-move-handle');
      handle.setAttribute('cx', box.x + box.w / 2); handle.setAttribute('cy', box.y + box.h / 2);
      handle.setAttribute('r', '8'); handle.setAttribute('tabindex', '0');
      handle.setAttribute('aria-label', object.role === 'shape' ? tr('Form verschieben') : tr('Text verschieben'));
      handle.addEventListener('pointerdown', event => beginBoxDrag(event, object));
      handle.addEventListener('keydown', event => nudgeBox(event, object));
      handleLayer.appendChild(handle);
      return;
    }
    const path = currentPath(object) || [];
    path.forEach((point, index) => {
      const source = sourcePoint(scene, point);
      const handle = document.createElementNS(SVG_NS, 'circle');
      handle.classList.add('geometry-handle', index === 0 || index === path.length - 1
        ? 'geometry-endpoint' : 'geometry-waypoint');
      handle.setAttribute('cx', source.x); handle.setAttribute('cy', source.y);
      handle.setAttribute('r', index === 0 || index === path.length - 1 ? '8' : '6');
      handle.setAttribute('tabindex', '0'); handle.dataset.pointIndex = String(index);
      handle.setAttribute('aria-label', index === 0 ? tr('Startpunkt verschieben')
        : index === path.length - 1 ? tr('Endpunkt verschieben') : tr`Wegpunkt ${index} verschieben`);
      handle.addEventListener('pointerdown', event => beginPointDrag(event, object, index));
      handle.addEventListener('keydown', event => nudgePoint(event, object, index));
      handleLayer.appendChild(handle);
    });
  };

  const refresh = () => {
    for (const object of allObjects) updateNodeGeometry(object);
    for (const [id, node] of nodeById) node.classList.toggle('is-selected', id === selectedId);
    refreshHandles();
  };
  const notifyChange = object => {
    refresh();
    if (onChange) onChange(object, decisionFor(object));
  };
  const selectObject = id => {
    if (!objectById.has(id)) return;
    selectedId = id; refresh();
    if (onSelect) onSelect(objectById.get(id));
  };

  function beginBoxDrag(event, object) {
    if (!editMode) return;
    event.preventDefault(); event.stopPropagation(); selectObject(object.id);
    const box = currentBox(object); if (!box) return;
    const links = allObjects.filter(candidate => candidate.role === 'edge' || candidate.role === 'line')
      .filter(candidate => currentTerminal(candidate, 'sourceId') === object.id
        || currentTerminal(candidate, 'targetId') === object.id)
      .map(candidate => ({ object: candidate, path: currentPath(candidate) }));
    drag = { kind: 'box', pointerId: event.pointerId, object, start: eventOutputPoint(event), box, links };
    svg.setPointerCapture?.(event.pointerId);
  }

  function beginPointDrag(event, object, index) {
    if (!editMode) return;
    event.preventDefault(); event.stopPropagation(); selectObject(object.id);
    drag = { kind: 'point', pointerId: event.pointerId, object, index, path: currentPath(object) || [] };
    svg.setPointerCapture?.(event.pointerId);
  }

  function setBoxPosition(object, x, y, linked = null) {
    const decision = ensureDecision(object), box = currentBox(object); if (!box) return;
    const origin = scene.transform?.origin || { x: 0, y: 0 };
    const scale = scene.transform?.scale || 1;
    const next = {
      ...box,
      x: Math.max(origin.x, Math.min(origin.x + scene.source.width * scale - box.w, x)),
      y: Math.max(origin.y, Math.min(origin.y + scene.source.height * scale - box.h, y)),
    };
    const dx = next.x - box.x, dy = next.y - box.y;
    decision.outputBox = next; markEdited(decision);
    for (const link of linked || []) {
      if (!link.path?.length) continue;
      const edgeDecision = ensureDecision(link.object);
      const path = link.path.map(point => ({ ...point }));
      if (currentTerminal(link.object, 'sourceId') === object.id) {
        path[0].x += dx; path[0].y += dy;
      }
      if (currentTerminal(link.object, 'targetId') === object.id) {
        path[path.length - 1].x += dx; path[path.length - 1].y += dy;
      }
      edgeDecision.outputPath = path; markEdited(edgeDecision);
    }
    notifyChange(object);
  }

  function setPathPoint(object, index, point, { snap = false } = {}) {
    const decision = ensureDecision(object), path = currentPath(object) || [];
    if (!path[index]) return;
    path[index] = clampPoint(point);
    if (snap && (index === 0 || index === path.length - 1)) {
      const target = snapTarget(path[index]);
      const key = index === 0 ? 'sourceId' : 'targetId';
      if (target) {
        path[index] = target.snapped;
        decision[key] = target.shape.id;
      } else {
        decision[key] = null;
      }
    }
    decision.outputPath = path; markEdited(decision); notifyChange(object);
  }

  function nudgeBox(event, object) {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const step = event.shiftKey ? 10 : 1, box = currentBox(object); if (!box) return;
    const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
    const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
    const links = allObjects.filter(candidate => candidate.role === 'edge' || candidate.role === 'line')
      .filter(candidate => currentTerminal(candidate, 'sourceId') === object.id
        || currentTerminal(candidate, 'targetId') === object.id)
      .map(candidate => ({ object: candidate, path: currentPath(candidate) }));
    setBoxPosition(object, box.x + dx, box.y + dy, links);
  }

  function nudgePoint(event, object, index) {
    if (event.key === 'Delete' && index > 0 && index < (currentPath(object)?.length || 0) - 1) {
      event.preventDefault();
      const decision = ensureDecision(object), path = currentPath(object); path.splice(index, 1);
      decision.outputPath = path; markEdited(decision); notifyChange(object); return;
    }
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return;
    event.preventDefault();
    const step = event.shiftKey ? 10 : 1, path = currentPath(object), point = path?.[index]; if (!point) return;
    setPathPoint(object, index, {
      x: point.x + (event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0),
      y: point.y + (event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0),
    }, { snap: index === 0 || index === path.length - 1 });
  }

  for (const object of allObjects) {
    let node = null;
    if (object.role === 'shape' && object.sourceBox) {
      const box = object.sourceBox;
      if (object.shapeType === 'contour' && object.sourcePaths?.length) {
        node = document.createElementNS(SVG_NS, 'path');
        node.setAttribute('d', contourPathData(scene, object, decisionFor(object), !!decisions));
        node.setAttribute('fill-rule', 'nonzero');
      } else if (object.shapeType === 'ellipse') {
        node = document.createElementNS(SVG_NS, 'ellipse');
        node.setAttribute('cx', box.x + box.w / 2); node.setAttribute('cy', box.y + box.h / 2);
        node.setAttribute('rx', box.w / 2); node.setAttribute('ry', box.h / 2);
      } else {
        node = document.createElementNS(SVG_NS, 'rect');
        node.setAttribute('x', box.x); node.setAttribute('y', box.y);
        node.setAttribute('width', box.w); node.setAttribute('height', box.h);
      }
    } else if ((object.role === 'edge' || object.role === 'line') && object.outputPath?.length >= 2) {
      node = document.createElementNS(SVG_NS, 'polyline');
      node.setAttribute('points', object.outputPath.map(point => {
        const source = sourcePoint(scene, point);
        return `${source.x},${source.y}`;
      }).join(' '));
    } else if (object.role === 'text' && object.outputBox) {
      const p0 = sourcePoint(scene, { x: object.outputBox.x, y: object.outputBox.y });
      const p1 = sourcePoint(scene, { x: object.outputBox.x + object.outputBox.w, y: object.outputBox.y + object.outputBox.h });
      node = document.createElementNS(SVG_NS, 'rect');
      node.setAttribute('x', p0.x); node.setAttribute('y', p0.y);
      node.setAttribute('width', p1.x - p0.x); node.setAttribute('height', p1.y - p0.y);
    }
    if (!node) continue;
    node.dataset.objectId = object.id;
    node.dataset.role = object.role;
    if (object.evidence?.reconstruction) node.dataset.reconstructed = 'true';
    if (alternativeParent.has(object.id)) node.dataset.reconstructionAlternative = 'true';
    const confidence = shownConfidence(object, decisionFor(object));
    node.dataset.confidence = String(confidence);
    if (confidence < UNCERTAIN_BELOW) node.classList.add('is-uncertain');
    if (object.role === 'edge' || object.role === 'line') {
      for (const end of ['start', 'end']) {
        const head = new RegExp(`\\b${end}Arrow=(\\w+)`).exec(object.xml || '')?.[1];
        if (head && head !== 'none') node.setAttribute(`marker-${end}`, `url(#${markerId})`);
      }
    }
    node.setAttribute('tabindex', '0');
    node.setAttribute('role', 'button');
    node.setAttribute('aria-label', overlayObjectLabel(object, decisionFor(object)));
    node.addEventListener('click', event => { event.stopPropagation(); selectObject(object.id); });
    // Enter/Space select the object; they must never reach dialog-level
    // shortcuts (Enter would otherwise accept the whole review).
    node.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault(); event.stopPropagation(); selectObject(object.id);
    });
    if (object.role === 'shape' || object.role === 'text') {
      node.addEventListener('pointerdown', event => beginBoxDrag(event, object));
      node.addEventListener('keydown', event => nudgeBox(event, object));
    } else {
      const hit = document.createElementNS(SVG_NS, 'polyline');
      hit.classList.add('overlay-hit');
      hit.addEventListener('click', event => { event.stopPropagation(); selectObject(object.id); });
      hit.addEventListener('dblclick', event => node.dispatchEvent(new MouseEvent('dblclick', event)));
      hitById.set(object.id, hit); svg.appendChild(hit);
      node.addEventListener('dblclick', event => {
        if (!editMode) return;
        event.preventDefault(); event.stopPropagation(); selectObject(object.id);
        const path = currentPath(object) || []; if (path.length < 2) return;
        const point = eventOutputPoint(event);
        let best = { index: 0, distance: Infinity, projected: point };
        for (let index = 0; index < path.length - 1; index++) {
          const candidate = pointSegmentDistance(point, path[index], path[index + 1]);
          if (candidate.distance < best.distance) best = { index, ...candidate };
        }
        const decision = ensureDecision(object);
        path.splice(best.index + 1, 0, best.projected);
        decision.outputPath = path; markEdited(decision); notifyChange(object);
      });
    }
    nodeById.set(object.id, node);
    svg.appendChild(node);
  }
  svg.appendChild(handleLayer);

  svg.addEventListener('pointermove', event => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.preventDefault();
    const point = eventOutputPoint(event);
    if (drag.kind === 'box') {
      const dx = point.x - drag.start.x, dy = point.y - drag.start.y;
      const decision = ensureDecision(drag.object);
      const origin = scene.transform?.origin || { x: 0, y: 0 };
      const scale = scene.transform?.scale || 1;
      const next = {
        ...drag.box,
        x: Math.max(origin.x, Math.min(origin.x + scene.source.width * scale - drag.box.w, drag.box.x + dx)),
        y: Math.max(origin.y, Math.min(origin.y + scene.source.height * scale - drag.box.h, drag.box.y + dy)),
      };
      decision.outputBox = next; markEdited(decision);
      for (const link of drag.links) {
        if (!link.path?.length) continue;
        const edgeDecision = ensureDecision(link.object);
        const path = link.path.map(item => ({ ...item }));
        if (currentTerminal(link.object, 'sourceId') === drag.object.id) {
          path[0].x += next.x - drag.box.x; path[0].y += next.y - drag.box.y;
        }
        if (currentTerminal(link.object, 'targetId') === drag.object.id) {
          path[path.length - 1].x += next.x - drag.box.x;
          path[path.length - 1].y += next.y - drag.box.y;
        }
        edgeDecision.outputPath = path; markEdited(edgeDecision);
      }
      refresh();
    } else {
      const decision = ensureDecision(drag.object), path = drag.path.map(item => ({ ...item }));
      path[drag.index] = clampPoint(point); decision.outputPath = path; markEdited(decision);
      clearSnapTarget();
      if (drag.index === 0 || drag.index === path.length - 1) {
        const target = snapTarget(path[drag.index]);
        if (target) nodeById.get(target.shape.id)?.classList.add('is-snap-target');
      }
      refresh();
    }
  });
  const finishDrag = event => {
    if (!drag || drag.pointerId !== event.pointerId) return;
    const completed = drag; drag = null; clearSnapTarget();
    if (completed.kind === 'point') {
      const path = currentPath(completed.object) || [];
      setPathPoint(completed.object, completed.index, path[completed.index], {
        snap: completed.index === 0 || completed.index === path.length - 1,
      });
    } else {
      notifyChange(completed.object);
    }
    svg.releasePointerCapture?.(event.pointerId);
  };
  svg.addEventListener('pointerup', finishDrag);
  svg.addEventListener('pointercancel', finishDrag);
  svg.addEventListener('click', event => {
    if (event.target === svg) { selectedId = null; refresh(); }
  });

  svg.setEditable = value => {
    editMode = !!value; svg.classList.toggle('is-editing', editMode); refresh();
  };
  svg.selectObject = id => selectObject(id);
  svg.clearSelection = role => {
    if (!role || objectById.get(selectedId)?.role === role) {
      selectedId = null; refresh();
    }
  };
  svg.resetGeometry = (id = null) => {
    if (!decisions) return;
    for (const object of allObjects) {
      if (id && object.id !== id) continue;
      const decision = decisions.get(object.id); if (!decision) continue;
      delete decision.outputBox; delete decision.outputPath;
      delete decision.sourceId; delete decision.targetId; delete decision.geometryEdited;
    }
    refresh(); if (onChange) onChange(null, null);
  };
  svg.geometryEditCount = () => decisions
    ? [...decisions.values()].filter(decision => decision.geometryEdited).length : 0;
  svg.moveObject = (id, dx, dy) => {
    const object = objectById.get(id), box = object && currentBox(object); if (!object || !box) return;
    const links = allObjects.filter(candidate => candidate.role === 'edge' || candidate.role === 'line')
      .filter(candidate => currentTerminal(candidate, 'sourceId') === id
        || currentTerminal(candidate, 'targetId') === id)
      .map(candidate => ({ object: candidate, path: currentPath(candidate) }));
    setBoxPosition(object, box.x + dx, box.y + dy, links);
  };
  svg.movePathPoint = (id, index, point, options = {}) => {
    const object = objectById.get(id); if (object) setPathPoint(object, index, point, options);
  };
  svg.refreshGeometry = refresh;
  svg.setEditable(editMode);
  return svg;
}

// ---------------------------------------------------------------------------
// Residual detail layer
// ---------------------------------------------------------------------------

function residualCanvas(width, height) {
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  return canvas;
}

function pixelsAt(source, width, height) {
  if (source?.width === width && source?.height === height && typeof source.getContext === 'function') {
    const context = source.getContext('2d', { willReadFrequently: true });
    if (context) return context.getImageData(0, 0, width, height).data;
  }
  const context = residualCanvas(width, height).getContext('2d', { willReadFrequently: true });
  context.imageSmoothingEnabled = true; context.imageSmoothingQuality = 'high';
  context.drawImage(source, 0, 0, width, height);
  return context.getImageData(0, 0, width, height).data;
}

function pixelDelta(a, i, b, j) {
  return Math.max(
    (Math.abs(a[i] - b[j]) + Math.abs(a[i + 1] - b[j + 1]) + Math.abs(a[i + 2] - b[j + 2])) / 3,
    Math.abs(a[i + 3] - b[j + 3]),
  );
}

function clearBoxes(mask, width, height, boxes) {
  for (const box of boxes) {
    const x0 = Math.max(0, Math.floor(box.x)), y0 = Math.max(0, Math.floor(box.y));
    const x1 = Math.min(width, Math.ceil(box.x + box.w)), y1 = Math.min(height, Math.ceil(box.y + box.h));
    for (let y = y0; y < y1; y++) mask.fill(0, y * width + x0, y * width + Math.max(x0, x1));
  }
}

/**
 * Pixels of `source` that the vector result does not explain, as a
 * transparent patch. Differences are only counted when they survive a
 * one-pixel shift in both directions (anti-aliasing seams along contours),
 * `exclusions` (text boxes, canvas px) are never patched, specks smaller than
 * `minComponent` pixels are dropped and kept details regain their soft edge.
 */
export function computeResidualPatch(source, rendered, {
  width = source.width, height = source.height, threshold = 24, exclusions = [], minComponent = 4,
} = {}) {
  const s = pixelsAt(source, width, height);
  const r = pixelsAt(rendered, width, height);
  const total = width * height;
  const mask = new Uint8Array(total);
  const soft = new Uint8Array(total);
  const softThreshold = threshold * 0.4;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x, i = p * 4;
      const direct = pixelDelta(s, i, r, i);
      if (direct < softThreshold) continue;
      soft[p] = 1;
      if (direct < threshold) continue;
      // Shift tolerance: is the source pixel present in the rendered 3x3
      // neighbourhood (and vice versa)? Then it is a seam, not a detail.
      let sourceMiss = direct, renderedMiss = direct;
      for (let dy = -1; dy <= 1 && (sourceMiss >= threshold || renderedMiss >= threshold); dy++) {
        const yy = y + dy; if (yy < 0 || yy >= height) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx; if (xx < 0 || xx >= width || (!dx && !dy)) continue;
          const j = (yy * width + xx) * 4;
          if (sourceMiss >= threshold) sourceMiss = Math.min(sourceMiss, pixelDelta(s, i, r, j));
          if (renderedMiss >= threshold) renderedMiss = Math.min(renderedMiss, pixelDelta(r, i, s, j));
        }
      }
      if (sourceMiss >= threshold || renderedMiss >= threshold) mask[p] = 1;
    }
  }
  clearBoxes(mask, width, height, exclusions);

  // Drop isolated specks (8-connected components below minComponent).
  if (minComponent > 1) {
    const seen = new Uint8Array(total);
    const stack = new Int32Array(total);
    const component = [];
    for (let start = 0; start < total; start++) {
      if (!mask[start] || seen[start]) continue;
      let top = 0; stack[top++] = start; seen[start] = 1; component.length = 0;
      while (top) {
        const p = stack[--top]; component.push(p);
        const x = p % width, y = (p - x) / width;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = y + dy; if (yy < 0 || yy >= height) continue;
          for (let dx = -1; dx <= 1; dx++) {
            const xx = x + dx; if (xx < 0 || xx >= width) continue;
            const q = yy * width + xx;
            if (mask[q] && !seen[q]) { seen[q] = 1; stack[top++] = q; }
          }
        }
      }
      if (component.length < minComponent) for (const p of component) mask[p] = 0;
    }
  }

  // Soft edge: grow kept details by one pixel into weaker differences.
  const kept = mask.slice();
  for (let p = 0; p < total; p++) {
    if (!kept[p]) continue;
    const x = p % width, y = (p - x) / width;
    for (let dy = -1; dy <= 1; dy++) {
      const yy = y + dy; if (yy < 0 || yy >= height) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx; if (xx < 0 || xx >= width) continue;
        const q = yy * width + xx;
        if (soft[q]) mask[q] = 1;
      }
    }
  }
  clearBoxes(mask, width, height, exclusions);

  const canvas = residualCanvas(width, height);
  const context = canvas.getContext('2d');
  const patch = context.createImageData(width, height);
  let pixels = 0;
  for (let p = 0; p < total; p++) {
    if (!mask[p]) continue;
    const i = p * 4;
    patch.data[i] = s[i]; patch.data[i + 1] = s[i + 1]; patch.data[i + 2] = s[i + 2]; patch.data[i + 3] = s[i + 3];
    pixels++;
  }
  context.putImageData(patch, 0, 0);
  return { canvas, pixels, ratio: pixels / Math.max(1, total), width, height };
}

let measureContext = null;
function textWidth(text, font, fontSize) {
  const fallback = String(text).length * fontSize * 0.6;
  try {
    measureContext = measureContext || residualCanvas(1, 1).getContext('2d');
    measureContext.font = '10px serif';
    measureContext.font = font;
    if (measureContext.font === '10px serif') return fallback;
    return measureContext.measureText(String(text)).width;
  } catch {
    return fallback;
  }
}

function rotatedBounds(box, transform) {
  const match = /rotate\(\s*(-?[\d.]+)(?:[\s,]+(-?[\d.]+)[\s,]+(-?[\d.]+))?\s*\)/.exec(transform || '');
  if (!match) return box;
  const angle = Number(match[1]) * Math.PI / 180;
  const cx = match[2] !== undefined ? Number(match[2]) : 0, cy = match[3] !== undefined ? Number(match[3]) : 0;
  const cos = Math.cos(angle), sin = Math.sin(angle);
  const points = [[box.x, box.y], [box.x + box.w, box.y], [box.x, box.y + box.h], [box.x + box.w, box.y + box.h]]
    .map(([x, y]) => [cx + (x - cx) * cos - (y - cy) * sin, cy + (x - cx) * sin + (y - cy) * cos]);
  const xs = points.map(point => point[0]), ys = points.map(point => point[1]);
  return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
}

/** Text boxes of a rendered SVG in its own (diagram) coordinates. */
export function renderedTextBoxes(svg) {
  const boxes = [];
  for (const text of svg?.querySelectorAll?.('text') || []) {
    const fontSize = Number.parseFloat(text.getAttribute('font-size')) || 13;
    const anchor = text.getAttribute('text-anchor') || 'start';
    const font = `${text.getAttribute('font-style') || 'normal'} ${text.getAttribute('font-weight') || '400'} `
      + `${fontSize}px ${text.getAttribute('font-family') || 'sans-serif'}`;
    const spans = [...text.querySelectorAll('tspan')];
    let bounds = null;
    for (const line of spans.length ? spans : [text]) {
      const content = (line.textContent || '').replace(/ /g, ' ');
      if (!content.trim()) continue;
      const width = textWidth(content, font, fontSize);
      const x = Number.parseFloat(line.getAttribute('x') ?? text.getAttribute('x')) || 0;
      const y = Number.parseFloat(line.getAttribute('y') ?? text.getAttribute('y')) || 0;
      const x0 = anchor === 'middle' ? x - width / 2 : anchor === 'end' ? x - width : x;
      const box = { x0, y0: y - fontSize, x1: x0 + width, y1: y + fontSize * 0.32 };
      bounds = bounds ? {
        x0: Math.min(bounds.x0, box.x0), y0: Math.min(bounds.y0, box.y0),
        x1: Math.max(bounds.x1, box.x1), y1: Math.max(bounds.y1, box.y1),
      } : box;
    }
    if (!bounds) continue;
    boxes.push({
      ...rotatedBounds({ x: bounds.x0, y: bounds.y0, w: bounds.x1 - bounds.x0, h: bounds.y1 - bounds.y0 },
        text.getAttribute('transform')),
      lineHeight: fontSize,
    });
  }
  return boxes;
}

const normalizeText = value => String(value || '').toLocaleLowerCase().replace(/\s+/g, ' ').trim();

/**
 * Canvas-pixel boxes the residual layer must leave empty: every label that is
 * output as editable text (rendered position) plus the source glyphs it
 * replaces (OCR boxes, free text boxes), each slightly dilated. Shapes and
 * texts the user moved in the review also release their original area.
 */
export function residualExclusionBoxes(scene, decisions = new Map(), { svg = null, width, height } = {}) {
  const sourceWidth = scene?.source?.width || width, sourceHeight = scene?.source?.height || height;
  const sx = width / Math.max(1, sourceWidth), sy = height / Math.max(1, sourceHeight);
  const toCanvas = box => ({ x: box.x * sx, y: box.y * sy, w: box.w * sx, h: box.h * sy });
  const dilate = (box, lineHeight = box.h) => {
    const pad = Math.max(2, Math.min(lineHeight, 64 * sy) * 0.24);
    return { x: box.x - pad, y: box.y - pad, w: box.w + pad * 2, h: box.h + pad * 2 };
  };
  const intersects = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  const decisionFor = object => decisions.get(object.id) || {};
  const enabled = object => decisionFor(object).enabled !== false;
  const outputLabel = object => {
    const decision = decisionFor(object);
    return String(decision.label !== undefined ? decision.label : object.label || '').trim();
  };

  const rendered = [];
  if (svg) {
    const viewBox = String(svg.getAttribute('viewBox') || '').split(/[\s,]+/).map(Number);
    if (viewBox.length === 4 && viewBox[2] > 0 && viewBox[3] > 0) {
      const fx = width / viewBox[2], fy = height / viewBox[3];
      for (const box of renderedTextBoxes(svg)) {
        rendered.push(dilate({
          x: (box.x - viewBox[0]) * fx, y: (box.y - viewBox[1]) * fy, w: box.w * fx, h: box.h * fy,
        }, box.lineHeight * fy));
      }
    }
  }

  const sources = [];
  const objects = scene?.objects || [];
  for (const object of objects) {
    if (!enabled(object) || !object.sourceBox || object.role === 'background') continue;
    const decision = decisionFor(object);
    if (object.role === 'text' && outputLabel(object)) sources.push(dilate(toCanvas(object.sourceBox)));
    // A moved object is rendered elsewhere; its original pixels are explained.
    if ((object.role === 'shape' || object.role === 'text') && decision.geometryEdited && decision.outputBox) {
      const moved = object.outputBox && (Math.abs(decision.outputBox.x - object.outputBox.x) > 0.5
        || Math.abs(decision.outputBox.y - object.outputBox.y) > 0.5
        || Math.abs(decision.outputBox.w - object.outputBox.w) > 0.5
        || Math.abs(decision.outputBox.h - object.outputBox.h) > 0.5);
      if (moved) sources.push(dilate(toCanvas(object.sourceBox), 6 * sy));
    }
  }
  const labelledShapes = objects.filter(object => object.role === 'shape' && object.sourceBox
    && enabled(object) && outputLabel(object))
    .map(object => ({ box: toCanvas(object.sourceBox), text: normalizeText(object.label) }));
  const connectorLabels = objects.filter(object => (object.role === 'edge' || object.role === 'line')
    && enabled(object) && outputLabel(object)).map(object => normalizeText(object.label));
  const textBoxes = [...sources];
  for (const candidate of scene?.ocrCandidates || []) {
    if (!candidate?.sourceBox) continue;
    const box = toCanvas(candidate.sourceBox);
    const text = normalizeText(candidate.text);
    const cx = box.x + box.w / 2, cy = box.y + box.h / 2;
    const ownedByShape = !!text && labelledShapes.some(shape => cx >= shape.box.x && cx <= shape.box.x + shape.box.w
      && cy >= shape.box.y && cy <= shape.box.y + shape.box.h && shape.text.includes(text));
    const ownedByConnector = !!text && connectorLabels.some(label => label.includes(text));
    const grown = dilate(box);
    if (ownedByShape || ownedByConnector || rendered.some(other => intersects(grown, other))
        || textBoxes.some(other => intersects(grown, other))) {
      sources.push(grown);
    }
  }
  return [...rendered, ...sources];
}

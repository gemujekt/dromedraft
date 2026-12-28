// Local, deterministic semantic repairs for the recognition review.
// A user correction updates one connector and its terminal geometry only; it
// never reruns OCR or mutates the immutable recognition result.

function hasOwn(object, key) {
  return Object.prototype.hasOwnProperty.call(object || {}, key);
}

function boxFor(object, decisions) {
  const decision = decisions?.get(object.id) || {};
  return decision.outputBox || object.outputBox || null;
}

function terminal(object, decision, key) {
  return hasOwn(decision, key) ? decision[key] : (object[key] || null);
}

function boundaryPoint(box, toward) {
  if (!box) return toward;
  const center = { x: box.x + box.w / 2, y: box.y + box.h / 2 };
  const dx = toward.x - center.x, dy = toward.y - center.y;
  if (Math.hypot(dx, dy) < 0.001) return center;
  const sx = dx > 0 ? box.w / 2 / dx : dx < 0 ? -box.w / 2 / dx : Infinity;
  const sy = dy > 0 ? box.h / 2 / dy : dy < 0 ? -box.h / 2 / dy : Infinity;
  const scale = Math.min(sx > 0 ? sx : Infinity, sy > 0 ? sy : Infinity);
  return Number.isFinite(scale)
    ? { x: center.x + dx * scale, y: center.y + dy * scale } : center;
}

/** Return a new decision object; neither scene, connector nor input decision is mutated. */
export function repairConnectorDecision(scene, connector, decision = {}, change = {}, decisions = new Map()) {
  if (!connector || connector.role !== 'edge') throw new Error('Only connections can be repaired semantically.');
  const objects = new Map((scene?.objects || []).map(object => [object.id, object]));
  let sourceId = terminal(connector, decision, 'sourceId');
  let targetId = terminal(connector, decision, 'targetId');
  let path = (decision.outputPath || connector.outputPath || []).map(point => ({ x: point.x, y: point.y }));
  if (path.length < 2) path = [{ x: 0, y: 0 }, { x: 1, y: 1 }];

  if (change.reverse) {
    [sourceId, targetId] = [targetId, sourceId];
    path.reverse();
  }
  if (hasOwn(change, 'sourceId')) sourceId = change.sourceId || null;
  if (hasOwn(change, 'targetId')) targetId = change.targetId || null;
  if (sourceId && sourceId === targetId) {
    if (hasOwn(change, 'sourceId')) sourceId = null;
    else targetId = null;
  }

  const source = sourceId ? objects.get(sourceId) : null;
  const target = targetId ? objects.get(targetId) : null;
  if (sourceId && (!source || source.role !== 'shape')) throw new Error('Invalid source node.');
  if (targetId && (!target || target.role !== 'shape')) throw new Error('Invalid target node.');
  if (source) path[0] = boundaryPoint(boxFor(source, decisions), path[1] || path.at(-1));
  if (target) path[path.length - 1] = boundaryPoint(boxFor(target, decisions), path.at(-2) || path[0]);

  return {
    ...decision,
    sourceId, targetId, outputPath: path,
    geometryEdited: true,
    repairTrace: {
      kind: 'local-connector', reverse: !!change.reverse,
      sourceChanged: hasOwn(change, 'sourceId'), targetChanged: hasOwn(change, 'targetId'),
    },
  };
}

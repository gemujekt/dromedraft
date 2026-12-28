// Turn independent stroke observations into a graph.
// Connections are based on measured endpoint continuity. Wider gaps are only
// bridged when an observed shape/text box explains the occlusion.

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function unit(dx, dy) {
  const length = Math.hypot(dx, dy) || 1;
  return { x: dx / length, y: dy / length };
}

function dot(a, b) {
  return a.x * b.x + a.y * b.y;
}

function color(value) {
  const match = String(value || '').match(/^#([0-9a-f]{6})$/i);
  if (!match) return null;
  const number = parseInt(match[1], 16);
  return { r: number >> 16, g: (number >> 8) & 255, b: number & 255 };
}

function colorDistance(a, b) {
  const ca = color(a), cb = color(b);
  if (!ca || !cb) return 0;
  return (Math.abs(ca.r - cb.r) + Math.abs(ca.g - cb.g) + Math.abs(ca.b - cb.b)) / 3;
}

function compatibleStyle(a, b) {
  const aw = Math.max(0.5, a.style?.strokeWidth || 1);
  const bw = Math.max(0.5, b.style?.strokeWidth || 1);
  return !!a.style?.dashed === !!b.style?.dashed
    && Math.max(aw, bw) / Math.min(aw, bw) <= 2.5
    && colorDistance(a.style?.stroke, b.style?.stroke) <= 55;
}

function expandedContains(box, point, padding = 0) {
  return point.x >= box.x - padding && point.x <= box.x + box.w + padding
    && point.y >= box.y - padding && point.y <= box.y + box.h + padding;
}

function segmentOccluded(a, b, boxes, padding) {
  const length = distance(a, b);
  const steps = Math.max(2, Math.ceil(length / Math.max(3, padding / 2)));
  let covered = 0;
  for (let index = 1; index < steps; index++) {
    const point = {
      x: a.x + (b.x - a.x) * index / steps,
      y: a.y + (b.y - a.y) * index / steps,
    };
    if (boxes.some(box => expandedContains(box, point, padding))) covered++;
  }
  return covered / Math.max(1, steps - 1) >= 0.45;
}

function endpoint(stroke, atStart) {
  const path = stroke.path || [];
  if (path.length < 2) return null;
  const point = atStart ? path[0] : path.at(-1);
  const neighbour = atStart ? path[1] : path.at(-2);
  return {
    id: `${stroke.id}:${atStart ? 'start' : 'end'}`,
    strokeId: stroke.id,
    atStart,
    point,
    outward: unit(point.x - neighbour.x, point.y - neighbour.y),
  };
}

class UnionFind {
  constructor(size) { this.parent = Array.from({ length: size }, (_, index) => index); }
  find(index) {
    let root = index;
    while (this.parent[root] !== root) root = this.parent[root];
    while (this.parent[index] !== index) {
      const next = this.parent[index]; this.parent[index] = root; index = next;
    }
    return root;
  }
  union(a, b) {
    const ar = this.find(a), br = this.find(b);
    if (ar !== br) this.parent[br] = ar;
  }
}

export function buildStrokeGraph(evidenceGraph, {
  joinTolerance = null,
  occlusionGap = null,
} = {}) {
  const source = evidenceGraph.source;
  const minDimension = Math.min(source.width, source.height);
  const join = joinTolerance ?? Math.max(7, minDimension * 0.012);
  const maxGap = occlusionGap ?? Math.max(36, minDimension * 0.12);
  const strokes = evidenceGraph.evidence.strokes.filter(stroke => stroke.path?.length >= 2);
  const boxes = [
    ...evidenceGraph.evidence.shapes.map(item => item.box),
    ...evidenceGraph.evidence.texts.map(item => item.box),
  ].filter(Boolean);
  const endpoints = strokes.flatMap(stroke => [endpoint(stroke, true), endpoint(stroke, false)]).filter(Boolean);
  const endpointIndex = new Map(endpoints.map((item, index) => [item.id, index]));
  const strokeById = new Map(strokes.map(stroke => [stroke.id, stroke]));
  const union = new UnionFind(endpoints.length);
  const links = [];

  for (let left = 0; left < endpoints.length; left++) {
    for (let right = left + 1; right < endpoints.length; right++) {
      const a = endpoints[left], b = endpoints[right];
      if (a.strokeId === b.strokeId) continue;
      const strokeA = strokeById.get(a.strokeId), strokeB = strokeById.get(b.strokeId);
      if (!compatibleStyle(strokeA, strokeB)) continue;
      const gap = distance(a.point, b.point);
      let kind = null;
      if (gap <= join) {
        kind = 'measured';
      } else if (gap <= maxGap) {
        const toward = unit(b.point.x - a.point.x, b.point.y - a.point.y);
        const tangentFit = Math.min(dot(a.outward, toward), dot(b.outward, { x: -toward.x, y: -toward.y }));
        if (tangentFit >= 0.58 && segmentOccluded(a.point, b.point, boxes, join * 0.7)) kind = 'occluded';
      }
      if (!kind) continue;
      union.union(left, right);
      links.push(Object.freeze({ from: a.id, to: b.id, kind, gap }));
    }
  }

  const nodeMap = new Map();
  endpoints.forEach((item, index) => {
    const root = union.find(index);
    if (!nodeMap.has(root)) nodeMap.set(root, []);
    nodeMap.get(root).push(item);
  });
  const nodes = [...nodeMap.values()].map((members, index) => Object.freeze({
    id: `junction:${index}`,
    x: members.reduce((sum, item) => sum + item.point.x, 0) / members.length,
    y: members.reduce((sum, item) => sum + item.point.y, 0) / members.length,
    endpointIds: Object.freeze(members.map(item => item.id)),
    measured: members.length > 1,
  }));
  const nodeByEndpoint = new Map();
  for (const node of nodes) for (const id of node.endpointIds) nodeByEndpoint.set(id, node.id);

  const strokeAdjacency = new Map(strokes.map(stroke => [stroke.id, new Set()]));
  for (const node of nodes) {
    const members = [...new Set(node.endpointIds.map(id => endpoints[endpointIndex.get(id)]?.strokeId).filter(Boolean))];
    for (const a of members) for (const b of members) if (a !== b) strokeAdjacency.get(a)?.add(b);
  }
  const components = [];
  const visited = new Set();
  for (const stroke of strokes) {
    if (visited.has(stroke.id)) continue;
    const stack = [stroke.id], ids = [];
    while (stack.length) {
      const id = stack.pop();
      if (visited.has(id)) continue;
      visited.add(id); ids.push(id);
      for (const next of strokeAdjacency.get(id) || []) if (!visited.has(next)) stack.push(next);
    }
    components.push(Object.freeze({ id: `stroke-component:${components.length}`, strokeIds: Object.freeze(ids) }));
  }

  return Object.freeze({
    schemaVersion: 1,
    tolerances: Object.freeze({ join, occlusionGap: maxGap }),
    nodes: Object.freeze(nodes),
    links: Object.freeze(links),
    components: Object.freeze(components),
    nodeByEndpoint: Object.freeze(Object.fromEntries(nodeByEndpoint)),
  });
}


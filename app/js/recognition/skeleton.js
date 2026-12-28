// Stroke skeleton and line-tree decomposition.
//
// A connector component is not always one line. Organisation charts, buses
// and fan-outs draw several relations as one connected tree of strokes; a
// crossing draws two relations through one pixel blob. The longest pixel
// path (diameter) of such a component describes none of them. This module
// thins a stroke mask to a one-pixel skeleton (Zhang-Suen), turns it into a
// graph of endpoints, junctions and branches, removes arrowhead/antialiasing
// spurs and decomposes a tree that joins k terminals into k-1 relations
// that share the physical trunk.
//
// All functions are pure and operate on plain arrays, so they can be tested
// without a canvas. Coordinates are pixel centres.

const NEIGHBOURS = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];

/**
 * Zhang-Suen thinning of a binary mask (1 = ink) in place.
 * The mask must have a background border of at least one pixel.
 */
export function thinMask(mask, width, height, maxIterations = 200) {
  const remove = [];
  const at = (x, y) => mask[y * width + x];
  // Iterate over ink only: connector masks are sparse inside their bbox.
  let ink = [];
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) if (mask[y * width + x]) ink.push(y * width + x);
  }
  for (let iteration = 0; iteration < maxIterations; iteration++) {
    let changed = false;
    for (let pass = 0; pass < 2; pass++) {
      remove.length = 0;
      for (const index of ink) {
        {
          const x = index % width, y = (index / width) | 0;
          if (!mask[index]) continue;
          const p2 = at(x, y - 1), p3 = at(x + 1, y - 1), p4 = at(x + 1, y), p5 = at(x + 1, y + 1);
          const p6 = at(x, y + 1), p7 = at(x - 1, y + 1), p8 = at(x - 1, y), p9 = at(x - 1, y - 1);
          const b = p2 + p3 + p4 + p5 + p6 + p7 + p8 + p9;
          if (b < 2 || b > 6) continue;
          const a = (!p2 && p3) + (!p3 && p4) + (!p4 && p5) + (!p5 && p6)
            + (!p6 && p7) + (!p7 && p8) + (!p8 && p9) + (!p9 && p2);
          if (a !== 1) continue;
          if (pass === 0 ? (p2 && p4 && p6) || (p4 && p6 && p8) : (p2 && p4 && p8) || (p2 && p6 && p8)) continue;
          remove.push(y * width + x);
        }
      }
      if (remove.length) {
        changed = true;
        for (const index of remove) mask[index] = 0;
      }
    }
    if (!changed) break;
    ink = ink.filter(index => mask[index]);
  }
  // Remove redundant staircase pixels so every skeleton pixel of a simple
  // run has exactly two neighbours (keeps 8-connectivity).
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      if (!at(x, y)) continue;
      const n = at(x, y - 1), e = at(x + 1, y), s = at(x, y + 1), w = at(x - 1, y);
      const ne = at(x + 1, y - 1), se = at(x + 1, y + 1), sw = at(x - 1, y + 1), nw = at(x - 1, y - 1);
      const count = n + e + s + w + ne + se + sw + nw;
      if (count !== 2) continue;
      if ((n && e && !sw && !s && !w) || (e && s && !nw && !n && !w)
          || (s && w && !ne && !n && !e) || (w && n && !se && !s && !e)) {
        mask[y * width + x] = 0;
      }
    }
  }
  return mask;
}

function crossingNumber(mask, width, x, y) {
  let transitions = 0;
  for (let k = 0; k < 8; k++) {
    const [ax, ay] = NEIGHBOURS[k], [bx, by] = NEIGHBOURS[(k + 1) & 7];
    if (!mask[(y + ay) * width + x + ax] && mask[(y + by) * width + x + bx]) transitions++;
  }
  return transitions;
}

function neighbourCount(mask, width, x, y) {
  let count = 0;
  for (const [dx, dy] of NEIGHBOURS) count += mask[(y + dy) * width + x + dx] ? 1 : 0;
  return count;
}

function pathLength(points) {
  let length = 0;
  for (let i = 1; i < points.length; i++) {
    length += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return length;
}

/**
 * Graph of a thinned mask: nodes are endpoints (degree 1) and junction
 * clusters (degree >= 3); branches are the pixel runs between them.
 * Spurs shorter than `spurLength` (arrowhead wings, stroke-end artefacts)
 * are pruned; junctions closer than `mergeLength` are contracted.
 */
export function skeletonGraph(mask, width, height, {
  spurLength = 8, mergeLength = 4, offsetX = 0, offsetY = 0, maxJunctions = 48,
} = {}) {
  const kind = new Int8Array(width * height); // 0 none, 1 regular, 2 end, 3 junction
  const skeleton = [];
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const index = y * width + x;
      if (!mask[index]) continue;
      const cn = crossingNumber(mask, width, x, y);
      const count = neighbourCount(mask, width, x, y);
      kind[index] = count === 0 ? 0 : count >= 3 ? 3 : cn <= 1 ? 2 : 1;
      if (kind[index]) skeleton.push(index);
    }
  }
  // Junction pixels that touch each other form one junction node.
  const nodeOf = new Int32Array(width * height).fill(-1);
  const nodes = [];
  for (const start of skeleton) {
    if (kind[start] < 2 || nodeOf[start] >= 0) continue;
    const id = nodes.length;
    const members = [start];
    nodeOf[start] = id;
    if (kind[start] === 3) {
      for (let cursor = 0; cursor < members.length; cursor++) {
        const index = members[cursor], x = index % width, y = (index / width) | 0;
        for (const [dx, dy] of NEIGHBOURS) {
          const next = (y + dy) * width + x + dx;
          if (kind[next] === 3 && nodeOf[next] < 0) { nodeOf[next] = id; members.push(next); }
        }
      }
    }
    const x = members.reduce((sum, index) => sum + index % width, 0) / members.length;
    const y = members.reduce((sum, index) => sum + ((index / width) | 0), 0) / members.length;
    nodes.push({ id, kind: kind[start] === 3 ? 'junction' : 'end', x, y, members, alive: true });
  }
  const visited = new Uint8Array(width * height);
  const branches = [];
  const directLinks = new Set();
  const point = index => ({ x: index % width, y: (index / width) | 0 });
  for (const node of nodes) {
    for (const origin of node.members) {
      const ox = origin % width, oy = (origin / width) | 0;
      // 4-neighbours first gives cleaner starts at junction clusters.
      const order = [0, 2, 4, 6, 1, 3, 5, 7];
      for (const k of order) {
        const [dx, dy] = NEIGHBOURS[k];
        const first = (oy + dy) * width + ox + dx;
        if (!kind[first] || nodeOf[first] === node.id) continue;
        if (nodeOf[first] >= 0) {
          const other = nodeOf[first];
          const key = node.id < other ? `${node.id}:${other}` : `${other}:${node.id}`;
          if (directLinks.has(key)) continue;
          directLinks.add(key);
          branches.push({ a: node.id, b: other, points: [point(origin), point(first)] });
          continue;
        }
        if (visited[first]) continue;
        const pixels = [origin, first];
        visited[first] = 1;
        let previous = origin, current = first, end = -1;
        for (;;) {
          const cx = current % width, cy = (current / width) | 0;
          let next = -1, nodeHit = -1;
          for (const kk of order) {
            const [ndx, ndy] = NEIGHBOURS[kk];
            const candidate = (cy + ndy) * width + cx + ndx;
            if (candidate === previous || !kind[candidate]) continue;
            if (nodeOf[candidate] >= 0) {
              if (nodeOf[candidate] !== node.id || pixels.length > 3) { nodeHit = candidate; break; }
              continue;
            }
            if (!visited[candidate] && next < 0) next = candidate;
          }
          if (nodeHit >= 0) { pixels.push(nodeHit); end = nodeOf[nodeHit]; break; }
          if (next < 0) break;
          visited[next] = 1;
          pixels.push(next);
          previous = current; current = next;
        }
        if (end < 0) {
          // Run ended without reaching a node (dangling regular pixels):
          // promote its last pixel to an endpoint.
          const id = nodes.length;
          const last = pixels.at(-1);
          nodeOf[last] = id;
          nodes.push({ id, kind: 'end', x: last % width, y: (last / width) | 0, members: [last], alive: true });
          end = id;
        }
        branches.push({ a: node.id, b: end, points: pixels.map(point) });
      }
    }
  }
  // Lattices, hatching and lettering are no connector trees; bail out before
  // the quadratic simplification instead of spending time on them.
  if (nodes.filter(node => node.kind === 'junction').length > maxJunctions || branches.length > maxJunctions * 4) {
    return { nodes: [], branches: [], tooComplex: true };
  }
  const graph = { nodes, branches: branches.map((branch, id) => ({ ...branch, id, alive: true })) };
  for (const branch of graph.branches) branch.length = pathLength(branch.points);
  simplifyGraph(graph, { spurLength, mergeLength });
  // Translate to caller coordinates and drop dead elements.
  const liveNodes = graph.nodes.filter(node => node.alive);
  const remap = new Map(liveNodes.map((node, index) => [node.id, index]));
  const outNodes = liveNodes.map((node, index) => ({
    id: index, x: node.x + offsetX, y: node.y + offsetY, degree: 0,
  }));
  const outBranches = [];
  for (const branch of graph.branches) {
    if (!branch.alive || !remap.has(branch.a) || !remap.has(branch.b)) continue;
    const a = remap.get(branch.a), b = remap.get(branch.b);
    outNodes[a].degree++; outNodes[b].degree++;
    outBranches.push({
      id: outBranches.length, a, b, length: branch.length,
      points: branch.points.map(p => ({ x: p.x + offsetX, y: p.y + offsetY })),
    });
  }
  for (const node of outNodes) node.kind = node.degree === 1 ? 'end' : node.degree >= 3 ? 'junction' : 'pass';
  return { nodes: outNodes, branches: outBranches };
}

function simplifyGraph(graph, { spurLength, mergeLength }) {
  const degree = id => graph.branches.filter(branch => branch.alive && (branch.a === id || branch.b === id))
    .reduce((sum, branch) => sum + (branch.a === branch.b ? 2 : 1), 0);
  const incident = id => graph.branches.filter(branch => branch.alive && (branch.a === id || branch.b === id));
  const dissolve = node => {
    // A degree-2 node is no node: concatenate its two branches.
    const [left, right] = incident(node.id);
    if (!left || !right || left === right) return;
    const leftPoints = left.b === node.id ? left.points : left.points.slice().reverse();
    const rightPoints = right.a === node.id ? right.points : right.points.slice().reverse();
    const start = left.b === node.id ? left.a : left.b;
    const end = right.a === node.id ? right.b : right.a;
    left.points = leftPoints.concat(rightPoints.slice(1));
    left.a = start; left.b = end; left.length = pathLength(left.points);
    right.alive = false; node.alive = false;
  };
  let changed = true;
  let guard = 0;
  while (changed && guard++ < 500) {
    changed = false;
    // 1. contract short junction-junction branches
    for (const branch of graph.branches) {
      if (!branch.alive || branch.a === branch.b || branch.length > mergeLength) continue;
      const a = graph.nodes[branch.a], b = graph.nodes[branch.b];
      if (!a.alive || !b.alive || a.kind !== 'junction' || b.kind !== 'junction') continue;
      for (const other of graph.branches) {
        if (!other.alive || other === branch) continue;
        if (other.a === b.id) other.a = a.id;
        if (other.b === b.id) other.b = a.id;
      }
      a.x = (a.x + b.x) / 2; a.y = (a.y + b.y) / 2;
      b.alive = false; branch.alive = false; changed = true;
      break;
    }
    if (changed) continue;
    // 2. prune the shortest spur at a junction of degree >= 3
    let spur = null;
    for (const branch of graph.branches) {
      if (!branch.alive || branch.length >= spurLength) continue;
      const a = graph.nodes[branch.a], b = graph.nodes[branch.b];
      const leaf = a.kind === 'end' && degree(a.id) === 1 ? a : b.kind === 'end' && degree(b.id) === 1 ? b : null;
      const hub = leaf === a ? b : a;
      if (!leaf || leaf === hub || degree(hub.id) < 3) continue;
      if (!spur || branch.length < spur.branch.length) spur = { branch, leaf, hub };
    }
    if (spur) {
      spur.branch.alive = false; spur.leaf.alive = false; changed = true;
      if (degree(spur.hub.id) === 2) dissolve(spur.hub);
      continue;
    }
    // 3. dissolve pass-through junction clusters left by the above
    for (const node of graph.nodes) {
      if (node.alive && node.kind === 'junction' && degree(node.id) === 2) {
        dissolve(node); changed = true; break;
      }
    }
  }
}

function outwardAt(points, fromStart, reach = 12) {
  const origin = fromStart ? points[0] : points.at(-1);
  let target = origin;
  const count = points.length;
  for (let step = 1; step < count; step++) {
    const candidate = fromStart ? points[step] : points[count - 1 - step];
    target = candidate;
    if (Math.hypot(candidate.x - origin.x, candidate.y - origin.y) >= reach) break;
  }
  const dx = origin.x - target.x, dy = origin.y - target.y;
  const length = Math.hypot(dx, dy) || 1;
  return { x: dx / length, y: dy / length };
}

function orientedPoints(branch, fromNode) {
  return branch.a === fromNode ? branch.points : branch.points.slice().reverse();
}

/**
 * Split an X crossing into its two straight relations. A four-way node is a
 * crossing only when both opposite pairs are straight AND each through-path
 * ends in opposite directions; a bus (org chart) has parallel far ends.
 */
function resolveCrossings(graph) {
  const branches = graph.branches.map(branch => ({ ...branch, alive: true }));
  const work = { nodes: graph.nodes.map(node => ({ ...node })), branches };
  const incident = id => branches.filter(branch => branch.alive && (branch.a === id || branch.b === id));
  // Ends of the branches at a node; a self-loop contributes both of its ends.
  const endsAt = id => incident(id).flatMap(branch => branch.a === branch.b
    ? [{ branch, reversed: false }, { branch, reversed: true }]
    : [{ branch, reversed: branch.b === id }]);
  const leaving = end => (end.reversed ? end.branch.points.slice().reverse() : end.branch.points);
  const endDirection = end => {
    const out = outwardAt(leaving(end), true);
    return { x: -out.x, y: -out.y };
  };
  const farDirection = (end, nodeId) => {
    const far = end.reversed ? end.branch.a : end.branch.b;
    if (far !== nodeId && work.nodes[far].degree === 1) return outwardAt(leaving(end), false);
    return endDirection(end);
  };
  let crossings = 0;
  for (const node of work.nodes) {
    const ends = endsAt(node.id);
    if (ends.length !== 4) continue;
    const loops = new Set(ends.filter(end => end.branch.a === end.branch.b).map(end => end.branch));
    if (loops.size > 1) continue;
    const dirs = ends.map(endDirection);
    const pairings = [[[0, 1], [2, 3]], [[0, 2], [1, 3]], [[0, 3], [1, 2]]];
    let chosen = null, chosenScore = Infinity;
    for (const pairing of pairings) {
      // A self-loop may only pair with itself (a ring through the node).
      if (loops.size && !pairing.some(([i, j]) => ends[i].branch === ends[j].branch)) continue;
      const dots = pairing.map(([i, j]) => dirs[i].x * dirs[j].x + dirs[i].y * dirs[j].y);
      if (!dots.every(dot => dot < -0.8)) continue;
      // Shallow crossings admit two straight pairings; keep the straightest.
      const score = dots[0] + dots[1];
      if (score >= chosenScore) continue;
      const through = pairing.every(([i, j]) => {
        if (ends[i].branch === ends[j].branch) return true;
        const fi = farDirection(ends[i], node.id), fj = farDirection(ends[j], node.id);
        return fi.x * fj.x + fi.y * fj.y < -0.3;
      });
      if (through) { chosen = pairing; chosenScore = score; }
    }
    if (!chosen) continue;
    for (const [i, j] of chosen) {
      const left = ends[i], right = ends[j];
      if (left.branch === right.branch) { left.branch.alive = false; continue; } // closed ring, no terminals
      const leftPoints = leaving(left).slice().reverse();
      const rightPoints = leaving(right);
      const start = left.reversed ? left.branch.a : left.branch.b;
      const finish = right.reversed ? right.branch.a : right.branch.b;
      const merged = left.branch;
      merged.via = (merged.via || []).concat(right.branch.via || [], [left.branch.id, right.branch.id]);
      merged.points = leftPoints.concat(rightPoints.slice(1));
      merged.a = start; merged.b = finish; merged.length = pathLength(merged.points);
      right.branch.alive = false;
    }
    crossings++;
  }
  const live = branches.filter(branch => branch.alive);
  for (const node of work.nodes) node.degree = 0;
  for (const branch of live) { work.nodes[branch.a].degree++; work.nodes[branch.b].degree++; }
  return { graph: { nodes: work.nodes, branches: live }, crossings };
}

function graphComponents(graph) {
  const adjacency = new Map(graph.nodes.map(node => [node.id, []]));
  for (const branch of graph.branches) {
    adjacency.get(branch.a).push(branch);
    if (branch.b !== branch.a) adjacency.get(branch.b).push(branch);
  }
  const seen = new Set(), components = [];
  for (const node of graph.nodes) {
    if (seen.has(node.id) || !adjacency.get(node.id).length) continue;
    const stack = [node.id], nodes = [], branchSet = new Set();
    seen.add(node.id);
    while (stack.length) {
      const id = stack.pop();
      nodes.push(id);
      for (const branch of adjacency.get(id)) {
        branchSet.add(branch);
        const other = branch.a === id ? branch.b : branch.a;
        if (!seen.has(other)) { seen.add(other); stack.push(other); }
      }
    }
    components.push({ nodes, branches: [...branchSet], adjacency });
  }
  return components;
}

function shortestPaths(component, from) {
  const distance = new Map([[from, 0]]), previous = new Map();
  const queue = [from];
  while (queue.length) {
    queue.sort((a, b) => distance.get(a) - distance.get(b));
    const id = queue.shift();
    for (const branch of component.adjacency.get(id)) {
      const other = branch.a === id ? branch.b : branch.a;
      const next = distance.get(id) + branch.length;
      if (next < (distance.get(other) ?? Infinity)) {
        distance.set(other, next); previous.set(other, { id, branch });
        if (!queue.includes(other)) queue.push(other);
      }
    }
  }
  return { distance, previous };
}

function tracePath(paths, from, to) {
  const chain = [];
  let cursor = to;
  while (cursor !== from) {
    const step = paths.previous.get(cursor);
    if (!step) return null;
    chain.push({ branch: step.branch, from: step.id });
    cursor = step.id;
  }
  chain.reverse();
  let points = [];
  const branchIds = [];
  for (const { branch, from: start } of chain) {
    const oriented = orientedPoints(branch, start);
    points = points.length ? points.concat(oriented.slice(1)) : oriented.slice();
    branchIds.push(branch.id, ...(branch.via || []));
  }
  return { points, branchIds };
}

/**
 * Continuity tracing through a stroke network: from every terminal follow the
 * branch that continues the current direction best (crossing strokes keep
 * their heading) until another terminal is reached. Terminals whose stroke
 * ends in a junction without straight continuation are merged into the
 * junction's continuing stroke (a T: arrow or bus touching a line).
 */
function traceThroughPaths(component, graph, leafIds) {
  const paths = [], seen = new Set();
  const maxSteps = component.branches.length + 2;
  for (const start of leafIds) {
    let node = start, branch = component.adjacency.get(start)[0];
    let points = [], branchIds = [], steps = 0, end = null;
    while (branch && steps++ < maxSteps) {
      const oriented = orientedPoints(branch, node);
      points = points.length ? points.concat(oriented.slice(1)) : oriented.slice();
      branchIds.push(branch.id, ...(branch.via || []));
      const next = branch.a === node ? branch.b : branch.a;
      if (graph.nodes[next].degree === 1) { end = next; break; }
      const arrival = outwardAt(oriented, false);
      let best = null, bestDot = 0.72;
      for (const candidate of component.adjacency.get(next)) {
        if (candidate === branch || candidate.a === candidate.b) continue;
        const out = outwardAt(orientedPoints(candidate, next), true);
        const dot = -(arrival.x * out.x + arrival.y * out.y);
        if (dot > bestDot) { bestDot = dot; best = candidate; }
      }
      if (!best) break;
      node = next; branch = best;
    }
    if (end === null) continue;
    const key = start < end ? `${start}:${end}` : `${end}:${start}`;
    if (seen.has(key)) continue;
    seen.add(key);
    paths.push({ points, branchIds, hub: null, reason: 'continuity' });
  }
  return paths;
}

/**
 * Choose the terminal that all other terminals relate to.
 * 1. Arrow evidence: the single terminal without (fan-out) or with (fan-in)
 *    an arrowhead. 2. Docking geometry: the single terminal whose stroke
 *    leaves in the direction opposite to all others (org-chart trunk).
 * 3. Graph median: the terminal with the smallest summed path length.
 */
export function chooseTreeHub(leaves, { masses = null } = {}) {
  if (masses && masses.length === leaves.length) {
    const baseline = Math.max(1, Math.min(...masses));
    const arrowed = masses.map(mass => mass >= baseline * 1.45);
    const withArrow = arrowed.filter(Boolean).length;
    if (withArrow === leaves.length - 1) return { index: arrowed.indexOf(false), reason: 'arrow-fan-out' };
    if (withArrow === 1 && leaves.length >= 3) return { index: arrowed.indexOf(true), reason: 'arrow-fan-in' };
  }
  const opposite = leaves.map((leaf, i) => {
    let peers = 0, against = 0;
    leaves.forEach((other, j) => {
      if (i === j) return;
      const dot = leaf.out.x * other.out.x + leaf.out.y * other.out.y;
      if (dot > 0.7) peers++;
      if (dot < -0.5) against++;
    });
    return peers === 0 && against === leaves.length - 1;
  });
  if (opposite.filter(Boolean).length === 1) return { index: opposite.indexOf(true), reason: 'docking-side' };
  let best = 0;
  leaves.forEach((leaf, i) => { if (leaf.pathSum < leaves[best].pathSum) best = i; });
  return { index: best, reason: 'graph-median' };
}

/**
 * Decompose a skeleton graph into relations.
 * Returns { kind: 'simple' | 'tree' | 'crossing' | 'mixed', paths:
 * [{ points, branchIds, hub, terminal, reason }] } or kind 'simple' with a
 * single path when the stroke has exactly two terminals.
 */
export function decomposeStrokeGraph(graph, { leafMass = null, minLeafBranch = 0 } = {}) {
  const { graph: resolved, crossings } = resolveCrossings(graph);
  const paths = [];
  let trees = 0, traced = 0;
  for (const component of graphComponents(resolved)) {
    const leafIds = component.nodes.filter(id => resolved.nodes[id].degree === 1);
    if (leafIds.length < 2) continue;
    // Terminals joined through a cycle (unresolved crossings, a connector
    // loop) have no unique tree path; follow stroke continuity instead.
    if (component.branches.length >= component.nodes.length) {
      paths.push(...traceThroughPaths(component, resolved, leafIds));
      traced++;
      continue;
    }
    if (leafIds.length === 2) {
      const route = tracePath(shortestPaths(component, leafIds[0]), leafIds[0], leafIds[1]);
      if (route) paths.push({ ...route, hub: null, reason: 'simple' });
      continue;
    }
    // Every terminal of a relation tree is a real stroke end; glyphs touching
    // a connector add many short twigs instead.
    if (leafIds.some(id => component.adjacency.get(id)[0].length < minLeafBranch)) {
      return { kind: 'cluttered', paths: [], crossings, trees: 0 };
    }
    trees++;
    const distances = leafIds.map(id => shortestPaths(component, id));
    const leaves = leafIds.map((id, index) => {
      const branch = component.adjacency.get(id)[0];
      return {
        id, point: resolved.nodes[id],
        out: outwardAt(orientedPoints(branch, branch.a === id ? branch.b : branch.a), false),
        pathSum: leafIds.reduce((sum, other) => sum + (distances[index].distance.get(other) ?? 1e9), 0),
      };
    });
    const masses = leafMass ? leaves.map(leaf => leafMass(leaf.point)) : null;
    const hub = chooseTreeHub(leaves, { masses });
    const hubLeaf = leaves[hub.index];
    for (const leaf of leaves) {
      if (leaf === hubLeaf) continue;
      const route = tracePath(distances[hub.index], hubLeaf.id, leaf.id);
      if (route) paths.push({ ...route, hub: { x: hubLeaf.point.x, y: hubLeaf.point.y }, reason: hub.reason });
    }
  }
  const kind = trees || traced ? (crossings || traced ? 'mixed' : 'tree') : crossings ? 'crossing' : 'simple';
  return { kind, paths, crossings, trees, traced };
}

/** Snap nearly axis-parallel segments of a polyline to exact orthogonals. */
export function orthogonalizeRoute(route, tolerance = 0.18) {
  if (!route || route.length < 3) return route ? route.map(p => ({ x: p.x, y: p.y })) : [];
  const out = route.map(p => ({ x: p.x, y: p.y }));
  for (let i = 1; i < out.length; i++) {
    const a = out[i - 1], b = out[i];
    const dx = Math.abs(b.x - a.x), dy = Math.abs(b.y - a.y);
    if (dy <= Math.max(2, dx * tolerance)) {
      const y = i === 1 ? a.y : i === out.length - 1 ? b.y : (a.y + b.y) / 2;
      a.y = y; b.y = y;
    } else if (dx <= Math.max(2, dy * tolerance)) {
      const x = i === 1 ? a.x : i === out.length - 1 ? b.x : (a.x + b.x) / 2;
      a.x = x; b.x = x;
    }
  }
  // Drop collinear interior points created by snapping.
  return out.filter((p, i) => {
    if (i === 0 || i === out.length - 1) return true;
    const a = out[i - 1], b = out[i + 1];
    return !((a.x === p.x && p.x === b.x) || (a.y === p.y && p.y === b.y));
  });
}

/** Direction changes per length: glyph strokes turn every few pixels. */
export function turnDensity(route, { minAngle = Math.PI / 3 } = {}) {
  if (!route || route.length < 3) return { turns: 0, length: pathLength(route || []), density: 0 };
  let turns = 0;
  for (let i = 1; i < route.length - 1; i++) {
    const ax = route[i].x - route[i - 1].x, ay = route[i].y - route[i - 1].y;
    const bx = route[i + 1].x - route[i].x, by = route[i + 1].y - route[i].y;
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    if (!la || !lb) continue;
    const cos = Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb)));
    if (Math.acos(cos) >= minAngle) turns++;
  }
  const length = pathLength(route);
  return { turns, length, density: turns / Math.max(1, length) };
}

/**
 * Full analysis of one stroke component given as flat pixel indices of an
 * image with row width `imageWidth`. Returns null for a plain two-terminal
 * stroke (callers keep their existing single-line handling), otherwise the
 * decomposed relations with the source pixels that belong to each.
 */
export function analyzeStrokeComponent(pixels, imageWidth, {
  thickness = 2, maxArea = 1_500_000, leafMass = null, report = null,
} = {}) {
  const reject = reason => { if (report) report.reason = reason; return null; };
  if (!pixels || pixels.length < 12) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
  for (const index of pixels) {
    const x = index % imageWidth, y = (index / imageWidth) | 0;
    if (x < x0) x0 = x; if (x > x1) x1 = x;
    if (y < y0) y0 = y; if (y > y1) y1 = y;
  }
  const width = x1 - x0 + 3, height = y1 - y0 + 3;
  if (width * height > maxArea) return reject('too-large');
  const mask = new Uint8Array(width * height);
  for (const index of pixels) {
    mask[((index / imageWidth | 0) - y0 + 1) * width + (index % imageWidth) - x0 + 1] = 1;
  }
  const original = mask.slice();
  thinMask(mask, width, height);
  // Stroke width from ink per skeleton length; the caller's diameter-based
  // estimate is inflated for branched or looped components.
  let skeletonPixels = 0;
  for (let i = 0; i < mask.length; i++) skeletonPixels += mask[i];
  const strokeWidth = Math.min(thickness, pixels.length / Math.max(1, skeletonPixels));
  const spurLength = Math.max(9, strokeWidth * 4.2);
  const graph = skeletonGraph(mask, width, height, {
    spurLength, mergeLength: Math.max(4, strokeWidth * 3.2), offsetX: x0 - 1, offsetY: y0 - 1,
  });
  if (graph.tooComplex) return reject('too-complex');
  if (!graph.nodes.some(node => node.degree >= 3)) return reject('no-junction');
  const result = decomposeStrokeGraph(graph, { leafMass, minLeafBranch: Math.max(14, strokeWidth * 5) });
  if (!['tree', 'crossing', 'mixed'].includes(result.kind) || result.paths.length < 2) return reject(result.kind);
  // A relation never detours around a frame: a path that is several times
  // longer than its chord follows border strokes, not a connector.
  const detour = result.paths.some(path => {
    const a = path.points[0], b = path.points.at(-1);
    const chord = Math.hypot(b.x - a.x, b.y - a.y);
    return pathLength(path.points) > Math.max(chord * 3, chord + 150);
  });
  if (detour) return reject('detour');
  // Geodesic nearest-skeleton assignment of every source pixel to a branch.
  const owner = new Int32Array(width * height).fill(-2);
  const queue = [];
  for (const branch of graph.branches) {
    for (const p of branch.points) {
      const index = (p.y - y0 + 1) * width + (p.x - x0 + 1);
      if (original[index] && owner[index] === -2) { owner[index] = branch.id; queue.push(index); }
    }
  }
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const index = queue[cursor], x = index % width, y = (index / width) | 0;
    for (const [dx, dy] of NEIGHBOURS) {
      const next = (y + dy) * width + x + dx;
      if (next < 0 || next >= owner.length || !original[next] || owner[next] !== -2) continue;
      owner[next] = owner[index]; queue.push(next);
    }
  }
  const byBranch = new Map();
  for (const index of pixels) {
    const local = ((index / imageWidth | 0) - y0 + 1) * width + (index % imageWidth) - x0 + 1;
    const id = owner[local];
    if (!byBranch.has(id)) byBranch.set(id, []);
    byBranch.get(id).push(index);
  }
  const used = new Set(result.paths.flatMap(path => path.branchIds));
  const unusedPixels = [...byBranch].filter(([id]) => !used.has(id)).flatMap(([, list]) => list);
  return {
    kind: result.kind, crossings: result.crossings, trees: result.trees,
    graph, strokeWidth, unusedPixels,
    paths: result.paths.map(path => ({
      ...path,
      length: pathLength(path.points),
      pixels: [...new Set(path.branchIds)].flatMap(id => byBranch.get(id) || []),
    })),
  };
}

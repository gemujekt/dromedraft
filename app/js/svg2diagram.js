// Source-aware SVG import. Unlike raster recognition this reads explicit SVG
// geometry, styles and transforms and therefore does not need to rediscover
// shapes that are already present in the source document.

import { uid, vertexXml, edgeXml, lineXml, stencilVertexXml, labelHtml, styleValue } from './mxutil.js';
import { tr } from './i18n.js';

const IDENTITY = [1, 0, 0, 1, 0, 0];

function finite(value, fallback = 0) {
  const number = Number.parseFloat(value);
  return Number.isFinite(number) ? number : fallback;
}

function multiply(a, b) {
  return [
    a[0] * b[0] + a[2] * b[1],
    a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4],
    a[1] * b[4] + a[3] * b[5] + a[5],
  ];
}

function transformPoint(matrix, point) {
  return {
    x: matrix[0] * point.x + matrix[2] * point.y + matrix[4],
    y: matrix[1] * point.x + matrix[3] * point.y + matrix[5],
  };
}

function transformMatrix(value) {
  let matrix = IDENTITY;
  const pattern = /([a-z]+)\s*\(([^)]*)\)/gi;
  for (const match of String(value || '').matchAll(pattern)) {
    const values = match[2].trim().split(/[\s,]+/).filter(Boolean).map(Number);
    let next = IDENTITY;
    if (match[1].toLowerCase() === 'matrix' && values.length >= 6) next = values.slice(0, 6);
    else if (match[1].toLowerCase() === 'translate') next = [1, 0, 0, 1, values[0] || 0, values[1] || 0];
    else if (match[1].toLowerCase() === 'scale') next = [values[0] || 1, 0, 0, values[1] ?? values[0] ?? 1, 0, 0];
    else if (match[1].toLowerCase() === 'rotate') {
      const radians = (values[0] || 0) * Math.PI / 180;
      const rotation = [Math.cos(radians), Math.sin(radians), -Math.sin(radians), Math.cos(radians), 0, 0];
      if (values.length >= 3) {
        next = multiply(multiply([1, 0, 0, 1, values[1], values[2]], rotation),
          [1, 0, 0, 1, -values[1], -values[2]]);
      } else next = rotation;
    } else if (match[1].toLowerCase() === 'skewx') {
      next = [1, 0, Math.tan((values[0] || 0) * Math.PI / 180), 1, 0, 0];
    } else if (match[1].toLowerCase() === 'skewy') {
      next = [1, Math.tan((values[0] || 0) * Math.PI / 180), 0, 1, 0, 0];
    }
    matrix = multiply(matrix, next);
  }
  return matrix;
}

function parseStyle(node, inherited = {}) {
  const inline = Object.fromEntries(String(node.getAttribute('style') || '').split(';')
    .map(part => part.split(':')).filter(parts => parts.length >= 2)
    .map(([key, ...value]) => [key.trim(), value.join(':').trim()]));
  const read = (name, fallback) => node.getAttribute(name) ?? inline[name] ?? inherited[name] ?? fallback;
  return {
    fill: read('fill', '#ffffff'),
    stroke: read('stroke', 'none'),
    'stroke-width': read('stroke-width', '1'),
    'stroke-dasharray': read('stroke-dasharray', ''),
    'marker-end': read('marker-end', ''),
    opacity: read('opacity', '1'),
    display: read('display', 'inline'),
    visibility: read('visibility', 'visible'),
    'font-size': read('font-size', '16'),
    'font-family': read('font-family', 'Arial'),
    'font-weight': read('font-weight', '400'),
    'font-style': read('font-style', 'normal'),
    'text-anchor': read('text-anchor', 'start'),
  };
}

function color(value, fallback) {
  const input = String(value || '').trim();
  if (!input || input === 'none' || input.startsWith('url(')) return input === 'none' ? 'none' : fallback;
  const short = input.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i);
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`.toLowerCase();
  if (/^#[0-9a-f]{6}$/i.test(input)) return input.toLowerCase();
  const rgb = input.match(/^rgba?\(\s*([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)/i);
  if (rgb) return '#' + rgb.slice(1, 4).map(value => Math.max(0, Math.min(255, Math.round(+value)))
    .toString(16).padStart(2, '0')).join('');
  const names = {
    black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff',
    gray: '#808080', grey: '#808080', yellow: '#ffff00', orange: '#ffa500', purple: '#800080',
  };
  return names[input.toLowerCase()] || fallback;
}

function bounds(points) {
  if (!points.length) return null;
  const xs = points.map(point => point.x), ys = points.map(point => point.y);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, w: Math.max(1, Math.max(...xs) - x), h: Math.max(1, Math.max(...ys) - y) };
}

function pointsAttribute(value) {
  const values = String(value || '').trim().split(/[\s,]+/).filter(Boolean).map(Number);
  const points = [];
  for (let index = 0; index + 1 < values.length; index += 2) {
    if (Number.isFinite(values[index]) && Number.isFinite(values[index + 1])) {
      points.push({ x: values[index], y: values[index + 1] });
    }
  }
  return points;
}

function simplePath(value) {
  const tokens = String(value || '').match(/[MLHVZmlhvz]|[-+]?(?:\d*\.\d+|\d+\.?)(?:e[-+]?\d+)?/g);
  if (!tokens?.length) return null;
  const points = []; let command = null, index = 0, current = { x: 0, y: 0 }, start = null, closed = false;
  const number = () => Number(tokens[index++]);
  while (index < tokens.length) {
    if (/^[a-z]$/i.test(tokens[index])) command = tokens[index++];
    if (!command || !/[MLHVZ]/i.test(command)) return null;
    const relative = command === command.toLowerCase();
    if (/z/i.test(command)) { closed = true; if (start) points.push({ ...start }); command = null; continue; }
    if (/h/i.test(command)) {
      const x = number(); if (!Number.isFinite(x)) return null;
      current = { x: relative ? current.x + x : x, y: current.y };
    } else if (/v/i.test(command)) {
      const y = number(); if (!Number.isFinite(y)) return null;
      current = { x: current.x, y: relative ? current.y + y : y };
    } else {
      const x = number(), y = number(); if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      current = { x: relative ? current.x + x : x, y: relative ? current.y + y : y };
      if (/m/i.test(command)) command = relative ? 'l' : 'L';
    }
    if (!start) start = { ...current };
    points.push({ ...current });
  }
  return points.length >= 2 ? { points, closed } : null;
}

function transformedPrimitiveBox(matrix, x, y, w, h) {
  const center = transformPoint(matrix, { x: x + w / 2, y: y + h / 2 });
  const width = Math.max(1, w * Math.hypot(matrix[0], matrix[1]));
  const height = Math.max(1, h * Math.hypot(matrix[2], matrix[3]));
  return { x: center.x - width / 2, y: center.y - height / 2, w: width, h: height };
}

function shapeStyle(record) {
  const base = `whiteSpace=wrap;html=1;fillColor=${record.fill};strokeColor=${record.stroke};strokeWidth=${record.strokeWidth};`
    + (record.dashed ? 'dashed=1;' : '')
    + (record.opacity < 1 ? `opacity=${Math.round(record.opacity * 100)};` : '')
    + (record.rotation ? `rotation=${Math.round(record.rotation * 100) / 100};` : '');
  if (record.type === 'ellipse') return 'ellipse;' + base;
  if (record.cornerRadius > 0) return `rounded=1;absoluteArcSize=1;arcSize=${Math.round(record.cornerRadius)};` + base;
  return 'rounded=0;' + base;
}

function lineStyle(record) {
  return `${record.routeKind === 'orthogonal' ? 'edgeStyle=orthogonalEdgeStyle;rounded=0;' : 'edgeStyle=none;'}`
    + `html=1;strokeColor=${record.stroke};strokeWidth=${record.strokeWidth};fillColor=none;`
    + (record.dashed ? 'dashed=1;' : '')
    + (record.hasArrow ? 'endArrow=classic;endFill=1;' : 'endArrow=none;');
}

function boxContains(outer, point, margin = 0) {
  return point.x >= outer.x - margin && point.x <= outer.x + outer.w + margin
    && point.y >= outer.y - margin && point.y <= outer.y + outer.h + margin;
}

function boundaryDistance(box, point) {
  if (boxContains(box, point)) return Math.min(point.x - box.x, box.x + box.w - point.x,
    point.y - box.y, box.y + box.h - point.y);
  const dx = Math.max(box.x - point.x, 0, point.x - box.x - box.w);
  const dy = Math.max(box.y - point.y, 0, point.y - box.y - box.h);
  return Math.hypot(dx, dy);
}

/** Convert explicit SVG primitives into editable draw.io cells. */
export async function svgToDiagram(svgText, { origin = { x: 0, y: 0 }, maxDimension = 1800 } = {}) {
  const doc = new DOMParser().parseFromString(String(svgText || ''), 'image/svg+xml');
  const root = doc.documentElement;
  if (!root || root.localName !== 'svg' || doc.querySelector('parsererror')) throw new Error(tr('Ungültiges SVG.'));
  const viewBox = String(root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  const minX = viewBox.length === 4 ? viewBox[0] : 0, minY = viewBox.length === 4 ? viewBox[1] : 0;
  const width = viewBox.length === 4 ? viewBox[2] : finite(root.getAttribute('width'), 800);
  const height = viewBox.length === 4 ? viewBox[3] : finite(root.getAttribute('height'), 600);
  const scale = Math.min(1, maxDimension / Math.max(1, width, height));
  const baseMatrix = [scale, 0, 0, scale, origin.x - minX * scale, origin.y - minY * scale];
  const shapes = [], lines = [], texts = [], unsupported = [];
  let candidateElements = 0;

  const walk = (node, parentMatrix, inheritedStyle) => {
    if (node.nodeType !== 1) return;
    const name = node.localName.toLowerCase();
    const style = parseStyle(node, inheritedStyle);
    if (style.display === 'none' || style.visibility === 'hidden' || finite(style.opacity, 1) <= 0) return;
    const matrix = multiply(parentMatrix, transformMatrix(node.getAttribute('transform')));
    if (['svg', 'g', 'a', 'switch'].includes(name)) {
      for (const child of node.children) walk(child, matrix, style);
      return;
    }
    if (['defs', 'clipPath', 'mask', 'marker', 'style', 'title', 'desc', 'metadata'].includes(name)) return;
    candidateElements++;
    const common = {
      order: candidateElements,
      fill: color(style.fill, '#ffffff'), stroke: color(style.stroke, 'none'),
      strokeWidth: Math.max(0.5, finite(style['stroke-width'], 1) * Math.hypot(matrix[0], matrix[1])),
      dashed: !!style['stroke-dasharray'] && style['stroke-dasharray'] !== 'none',
      opacity: Math.max(0, Math.min(1, finite(style.opacity, 1))),
      rotation: Math.atan2(matrix[1], matrix[0]) * 180 / Math.PI,
    };
    if (name === 'rect') {
      const x = finite(node.getAttribute('x')), y = finite(node.getAttribute('y'));
      const w = finite(node.getAttribute('width')), h = finite(node.getAttribute('height'));
      if (w <= 0 || h <= 0) return;
      shapes.push({ id: uid('svg-v'), type: 'rect', box: transformedPrimitiveBox(matrix, x, y, w, h), ...common,
        cornerRadius: Math.max(finite(node.getAttribute('rx')), finite(node.getAttribute('ry'))) * scale, labels: [] });
      return;
    }
    if (name === 'circle' || name === 'ellipse') {
      const cx = finite(node.getAttribute('cx')), cy = finite(node.getAttribute('cy'));
      const rx = name === 'circle' ? finite(node.getAttribute('r')) : finite(node.getAttribute('rx'));
      const ry = name === 'circle' ? rx : finite(node.getAttribute('ry'));
      if (rx <= 0 || ry <= 0) return;
      shapes.push({ id: uid('svg-v'), type: 'ellipse',
        box: transformedPrimitiveBox(matrix, cx - rx, cy - ry, rx * 2, ry * 2),
        ...common, cornerRadius: 0, labels: [] });
      return;
    }
    if (name === 'line' || name === 'polyline' || name === 'polygon' || name === 'path') {
      let points = [], closed = name === 'polygon';
      if (name === 'line') points = [
        { x: finite(node.getAttribute('x1')), y: finite(node.getAttribute('y1')) },
        { x: finite(node.getAttribute('x2')), y: finite(node.getAttribute('y2')) },
      ];
      else if (name === 'polyline' || name === 'polygon') points = pointsAttribute(node.getAttribute('points'));
      else {
        const parsed = simplePath(node.getAttribute('d'));
        if (!parsed) { unsupported.push({ tag: name, reason: 'complex-path' }); return; }
        points = parsed.points; closed = parsed.closed;
      }
      points = points.map(point => transformPoint(matrix, point));
      if (points.length < 2) return;
      if (closed && points.length >= 3) {
        shapes.push({ id: uid('svg-v'), type: 'polygon', box: bounds(points), points, ...common, cornerRadius: 0, labels: [] });
      } else {
        const marker = node.getAttribute('marker-end') || style['marker-end'];
        const orthogonal = points.slice(1).every((point, index) =>
          Math.abs(point.x - points[index].x) < 0.5 || Math.abs(point.y - points[index].y) < 0.5);
        lines.push({ id: uid('svg-e'), path: points, ...common,
          hasArrow: !!marker && marker !== 'none', routeKind: orthogonal ? 'orthogonal' : 'straight' });
      }
      return;
    }
    if (name === 'text') {
      const value = String(node.textContent || '').replace(/\s+/g, ' ').trim();
      if (!value) return;
      const anchor = transformPoint(matrix, {
        x: finite(String(node.getAttribute('x') || '').split(/[\s,]+/)[0]),
        y: finite(String(node.getAttribute('y') || '').split(/[\s,]+/)[0]),
      });
      const fontSize = Math.max(6, finite(style['font-size'], 16) * Math.hypot(matrix[0], matrix[1]));
      const estimatedWidth = Math.max(fontSize, value.length * fontSize * 0.58);
      const align = style['text-anchor'] === 'middle' ? 'center' : style['text-anchor'] === 'end' ? 'right' : 'left';
      const x = align === 'center' ? anchor.x - estimatedWidth / 2 : align === 'right' ? anchor.x - estimatedWidth : anchor.x;
      texts.push({
        id: uid('svg-t'), value, order: candidateElements,
        box: { x, y: anchor.y - fontSize, w: estimatedWidth, h: fontSize * 1.35 },
        fontSize, fontFamily: style['font-family'], bold: /bold|[6-9]00/.test(style['font-weight']),
        italic: style['font-style'] === 'italic', align,
        color: color(style.fill, color(style.stroke, '#000000')),
      });
      return;
    }
    unsupported.push({ tag: name, reason: 'unsupported-element' });
  };
  walk(root, baseMatrix, {});

  // Assign a text element to the innermost containing shape. This preserves
  // explicit geometry while avoiding duplicate free labels in common SVG
  // exports from diagram and presentation tools.
  const freeTexts = [];
  for (const text of texts) {
    const center = { x: text.box.x + text.box.w / 2, y: text.box.y + text.box.h / 2 };
    const owner = shapes.filter(shape => boxContains(shape.box, center, 3))
      .sort((a, b) => a.box.w * a.box.h - b.box.w * b.box.h)[0];
    if (owner) owner.labels.push(text); else freeTexts.push(text);
  }

  let cells = '';
  for (const shape of shapes.sort((a, b) => a.order - b.order)) {
    const label = shape.labels.sort((a, b) => a.box.y - b.box.y).map(text => labelHtml(text.value)).join('<br>');
    if (shape.type === 'polygon') {
      const local = shape.points.map(point => ({ x: point.x - shape.box.x, y: point.y - shape.box.y }));
      cells += await stencilVertexXml({
        id: shape.id, value: label, paths: [local],
        x: shape.box.x, y: shape.box.y, w: shape.box.w, h: shape.box.h,
        viewW: shape.box.w, viewH: shape.box.h,
        fill: shape.fill, stroke: shape.stroke, strokeWidth: shape.strokeWidth,
      });
    } else {
      const firstLabel = shape.labels[0];
      cells += vertexXml({
        id: shape.id, value: label,
        style: shapeStyle(shape)
          + (firstLabel ? `fontSize=${Math.round(firstLabel.fontSize)};fontColor=${firstLabel.color};`
            + (firstLabel.bold ? 'fontStyle=1;' : '') : ''),
        x: shape.box.x, y: shape.box.y, w: shape.box.w, h: shape.box.h,
      });
    }
  }
  for (const line of lines.sort((a, b) => a.order - b.order)) {
    let source = null, target = null;
    const start = line.path[0], end = line.path.at(-1);
    const snap = point => shapes.map(shape => ({ shape, distance: boundaryDistance(shape.box, point) }))
      .filter(item => item.distance <= Math.max(7, line.strokeWidth * 3))
      .sort((a, b) => a.distance - b.distance)[0]?.shape || null;
    source = snap(start); target = snap(end);
    if (source && target && source !== target) {
      cells += edgeXml({ id: line.id, style: lineStyle(line), source: source.id, target: target.id,
        points: line.path.slice(1, -1) });
    } else {
      cells += lineXml({
        id: line.id, style: lineStyle(line),
        x1: start.x, y1: start.y, x2: end.x, y2: end.y,
        points: line.path.slice(1, -1), source: source?.id || null, target: target?.id || null,
      });
    }
  }
  for (const text of freeTexts.sort((a, b) => a.order - b.order)) {
    cells += vertexXml({
      id: text.id, value: labelHtml(text.value),
      style: `text;html=1;whiteSpace=wrap;align=${text.align};verticalAlign=middle;fillColor=none;strokeColor=none;`
        + `fontSize=${Math.round(text.fontSize)};fontColor=${text.color};fontFamily=${styleValue(text.fontFamily)};`
        + (text.bold ? 'fontStyle=1;' : text.italic ? 'fontStyle=2;' : ''),
      x: text.box.x, y: text.box.y, w: text.box.w, h: text.box.h,
    });
  }
  const supportedElements = shapes.length + lines.length + texts.length;
  return {
    cells,
    stats: {
      mode: 'structured-svg', shapes: shapes.length, edges: lines.length,
      texts: texts.length, unsupported: unsupported.length,
      candidateElements,
      coverage: candidateElements ? supportedElements / candidateElements : 0,
    },
    unsupported,
    source: { width, height, scale },
  };
}

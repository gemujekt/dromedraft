// Local diagram view: renders the current diagram XML as SVG, for the
// preview and for exports. Also hosts its tools: snapshot history (undo/redo),
// viewport (zoom/pan) and small XML helpers for removing or locating
// inserted groups.

import {
  cellsFromMxFile, decompressDiagram, normalizeToMxFile, parseXml, serializeXml, firstModel,
} from './mxutil.js';
import { count, tr } from './i18n.js';

const SVG_NS = 'http://www.w3.org/2000/svg';
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
let renderSerial = 0;

function styleMap(value) {
  return Object.fromEntries(String(value || '').split(';').filter(Boolean).map(part => {
    const index = part.indexOf('=');
    return index < 0 ? [part, '1'] : [part.slice(0, index), part.slice(index + 1)];
  }));
}

function label(value) {
  const markup = String(value || '')
    .replace(/<br\s*\/?\s*>/gi, '\n')
    .replace(/<\/(?:div|p|li|tr)>/gi, '\n');
  const doc = new DOMParser().parseFromString(`<body>${markup}</body>`, 'text/html');
  return (doc.body.textContent || '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function geometry(cell) {
  const node = cell.querySelector(':scope > mxGeometry');
  if (!node) return null;
  return {
    x: Number(node.getAttribute('x')) || 0,
    y: Number(node.getAttribute('y')) || 0,
    w: Number(node.getAttribute('width')) || 0,
    h: Number(node.getAttribute('height')) || 0,
    node,
  };
}

function absoluteGeometry(cell, cellsById, memo, visiting = new Set()) {
  const id = cell.getAttribute('id');
  if (memo.has(id)) return memo.get(id);
  const box = geometry(cell);
  if (!box || visiting.has(id)) return box;
  visiting.add(id);
  const parent = cellsById.get(cell.getAttribute('parent'));
  const parentBox = parent?.getAttribute('vertex') === '1'
    ? absoluteGeometry(parent, cellsById, memo, visiting) : null;
  const absolute = parentBox ? { ...box, x: box.x + parentBox.x, y: box.y + parentBox.y } : box;
  visiting.delete(id);
  memo.set(id, absolute);
  return absolute;
}

function svgElement(name, attributes = {}) {
  const node = document.createElementNS(SVG_NS, name);
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined && value !== null) node.setAttribute(key, String(value));
  }
  return node;
}

function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function percentOpacity(style, key, fallback = 1) {
  if (!hasOwn(style, key)) return fallback;
  return Math.max(0, Math.min(1, finiteNumber(style[key], fallback * 100) / 100));
}

function paint(style, key, fallback) {
  if (!hasOwn(style, key)) return fallback;
  const value = String(style[key] ?? '').trim();
  if (!value || value.toLowerCase() === 'none') return 'none';
  return value.toLowerCase() === 'default' ? fallback : value;
}

function setIfNonDefault(node, name, value, defaultValue = 1) {
  if (Math.abs(value - defaultValue) > 0.0001) node.setAttribute(name, String(value));
}

async function stencilElement(cell, box, fill, stroke, strokeWidth) {
  const match = String(cell.getAttribute('style') || '').match(/(?:^|;)shape=stencil\(([^)]+)\)/);
  if (!match) return null;
  try {
    const source = await decompressDiagram(match[1]);
    const doc = new DOMParser().parseFromString(source, 'application/xml');
    const shape = doc.documentElement;
    if (!shape || shape.localName !== 'shape' || doc.querySelector('parsererror')) return null;
    const viewW = Math.max(1, Number(shape.getAttribute('w')) || box.w || 1);
    const viewH = Math.max(1, Number(shape.getAttribute('h')) || box.h || 1);
    const x = value => box.x + finiteNumber(value) / viewW * box.w;
    const y = value => box.y + finiteNumber(value) / viewH * box.h;
    const commands = [];
    for (const path of shape.querySelectorAll('path')) {
      for (const command of path.children) {
        if (command.localName === 'move') commands.push(`M${x(command.getAttribute('x'))} ${y(command.getAttribute('y'))}`);
        else if (command.localName === 'line') commands.push(`L${x(command.getAttribute('x'))} ${y(command.getAttribute('y'))}`);
        else if (command.localName === 'quad') commands.push(`Q${x(command.getAttribute('x1'))} ${y(command.getAttribute('y1'))} ${x(command.getAttribute('x2'))} ${y(command.getAttribute('y2'))}`);
        else if (command.localName === 'curve') commands.push(`C${x(command.getAttribute('x1'))} ${y(command.getAttribute('y1'))} ${x(command.getAttribute('x2'))} ${y(command.getAttribute('y2'))} ${x(command.getAttribute('x3'))} ${y(command.getAttribute('y3'))}`);
        else if (command.localName === 'close') commands.push('Z');
      }
    }
    if (!commands.length) return null;
    return svgElement('path', {
      d: commands.join(' '), fill, stroke, 'stroke-width': strokeWidth,
      'fill-rule': 'nonzero',
    });
  } catch {
    return null;
  }
}

function embeddedImageElement(style, box) {
  let href = style.image || '';
  if (/^data:[^;,]+,/i.test(href)) href = href.replace(/^data:([^,]+),/i, 'data:$1;base64,');
  if (!/^(?:data:|blob:)/i.test(href)) return null;
  return svgElement('image', {
    x: box.x, y: box.y, width: box.w, height: box.h, href,
    preserveAspectRatio: style.imageAspect === '0' ? 'none' : 'xMidYMid meet',
  });
}

function approximateTextWidth(value, fontSize) {
  let units = 0;
  for (const character of String(value || '')) {
    if (/\s/.test(character)) units += 0.32;
    else if (/[ilI1|.,:;'!]/.test(character)) units += 0.3;
    else if (/[MW@%&#]/.test(character)) units += 0.86;
    else if (/[A-Z0-9]/.test(character)) units += 0.62;
    else units += 0.54;
  }
  return units * fontSize;
}

function splitLongWord(word, maxWidth, fontSize) {
  const chunks = [];
  let chunk = '';
  for (const character of String(word || '')) {
    if (chunk && approximateTextWidth(chunk + character, fontSize) > maxWidth) {
      chunks.push(chunk);
      chunk = character;
    } else chunk += character;
  }
  if (chunk || !chunks.length) chunks.push(chunk);
  return chunks;
}

function wrapLine(line, maxWidth, fontSize) {
  if (!line || maxWidth <= fontSize || approximateTextWidth(line, fontSize) <= maxWidth) return [line];
  const words = line.split(/\s+/).filter(Boolean);
  if (!words.length) return [''];
  const lines = [];
  let current = '';
  for (const word of words) {
    const pieces = approximateTextWidth(word, fontSize) > maxWidth
      ? splitLongWord(word, maxWidth, fontSize) : [word];
    for (const piece of pieces) {
      const candidate = current ? `${current} ${piece}` : piece;
      if (current && approximateTextWidth(candidate, fontSize) > maxWidth) {
        lines.push(current);
        current = piece;
      } else current = candidate;
    }
  }
  if (current) lines.push(current);
  return lines.length ? lines : [''];
}

function textLayout(value, box, style = {}) {
  const fontSize = positiveNumber(style.fontSize, 13);
  const spacing = finiteNumber(style.spacing, 0);
  const spacingLeft = spacing + finiteNumber(style.spacingLeft, 0);
  const spacingRight = spacing + finiteNumber(style.spacingRight, 0);
  const spacingTop = spacing + finiteNumber(style.spacingTop, 0);
  const spacingBottom = spacing + finiteNumber(style.spacingBottom, 0);
  const rawLineHeight = positiveNumber(style.lineHeight, 1.16);
  const lineHeight = fontSize * (rawLineHeight > 4 ? rawLineHeight / 100 : rawLineHeight);
  const sourceLines = String(value || '').split('\n');
  const maxTextWidth = Math.max(fontSize, box.w - spacingLeft - spacingRight);
  const shouldWrap = style.whiteSpace === 'wrap' && style.overflow !== 'fill';
  const lines = sourceLines.flatMap(line => shouldWrap ? wrapLine(line, maxTextWidth, fontSize) : [line]);
  if (!lines.length) lines.push('');

  const align = ['left', 'right', 'center'].includes(style.align) ? style.align : 'center';
  const anchor = align === 'left' ? 'start' : align === 'right' ? 'end' : 'middle';
  const x = align === 'left' ? box.x + spacingLeft
    : align === 'right' ? box.x + box.w - spacingRight : box.x + box.w / 2;
  const totalHeight = Math.max(fontSize, (lines.length - 1) * lineHeight + fontSize);
  const vertical = ['top', 'bottom', 'middle'].includes(style.verticalAlign) ? style.verticalAlign : 'middle';
  const firstBaseline = vertical === 'top' ? box.y + spacingTop + fontSize * 0.82
    : vertical === 'bottom' ? box.y + box.h - spacingBottom - totalHeight + fontSize * 0.82
      : box.y + (box.h - totalHeight) / 2 + fontSize * 0.82;
  const widest = Math.max(fontSize * 0.3, ...lines.map(line => approximateTextWidth(line, fontSize)));
  const textX = anchor === 'start' ? x : anchor === 'end' ? x - widest : x - widest / 2;
  return {
    lines, fontSize, lineHeight, anchor, x, firstBaseline,
    bounds: { x: textX, y: firstBaseline - fontSize * 0.82, w: widest, h: totalHeight },
  };
}

/** Captions whose lines carry their own size and weight. */
function richLines(markup) {
  if (!/<span style="font-size/.test(markup || '')) return null;
  return String(markup).split(/<br\s*\/?>/i).map(line => ({
    text: label(line),
    size: positiveNumber((line.match(/font-size:\s*([\d.]+)px/) || [])[1], 12),
    bold: /font-weight:\s*(?:700|bold)/.test(line),
  }));
}

function textNode(value, box, style = {}, rich = null) {
  const layout = textLayout(value, box, style);
  const fontStyle = Math.max(0, Math.trunc(finiteNumber(style.fontStyle, 0)));
  const decorations = [];
  if (fontStyle & 4) decorations.push('underline');
  if (fontStyle & 8) decorations.push('line-through');
  const text = svgElement('text', {
    'text-anchor': layout.anchor,
    fill: paint(style, 'fontColor', '#1a1a1a'),
    'font-size': layout.fontSize,
    'font-family': style.fontFamily || 'system-ui, sans-serif',
    'font-weight': fontStyle & 1 ? '700' : '400',
    'font-style': fontStyle & 2 ? 'italic' : 'normal',
    'text-decoration': decorations.join(' ') || 'none',
    'xml:space': 'preserve',
  });
  if (style.textDirection === 'rtl') text.setAttribute('direction', 'rtl');
  setIfNonDefault(text, 'opacity', percentOpacity(style, 'textOpacity'));
  if (rich) {
    const total = rich.reduce((sum, line) => sum + line.size * 1.2, 0);
    let y = style.verticalAlign === 'top' ? box.y + finiteNumber(style.spacingTop, 0)
      : style.verticalAlign === 'bottom' ? box.y + box.h - total - finiteNumber(style.spacingBottom, 0) : box.y + (box.h - total) / 2;
    for (const line of rich) {
      const span = svgElement('tspan', { x: layout.x, y: y + line.size * 0.98, 'font-size': line.size, 'font-weight': line.bold ? '700' : '400' });
      span.textContent = line.text || '\u00a0';
      text.appendChild(span);
      y += line.size * 1.2;
    }
    return text;
  }
  layout.lines.forEach((line, index) => {
    const span = svgElement('tspan', {
      x: layout.x,
      y: layout.firstBaseline + index * layout.lineHeight,
    });
    span.textContent = line || '\u00a0';
    text.appendChild(span);
  });
  return text;
}

function center(box) {
  return { x: box.x + box.w / 2, y: box.y + box.h / 2 };
}

function boundaryPoint(box, toward, terminalStyle = {}) {
  const origin = center(box);
  const dx = toward.x - origin.x;
  const dy = toward.y - origin.y;
  if ((!dx && !dy) || box.w <= 0 || box.h <= 0) return origin;
  const rx = box.w / 2;
  const ry = box.h / 2;
  let distance;
  if ('ellipse' in terminalStyle || terminalStyle.shape === 'ellipse') {
    distance = 1 / Math.sqrt((dx * dx) / (rx * rx) + (dy * dy) / (ry * ry));
  } else if ('rhombus' in terminalStyle || terminalStyle.shape === 'rhombus') {
    distance = 1 / (Math.abs(dx) / rx + Math.abs(dy) / ry);
  } else {
    distance = Math.min(rx / Math.max(0.0001, Math.abs(dx)), ry / Math.max(0.0001, Math.abs(dy)));
  }
  return { x: origin.x + dx * distance, y: origin.y + dy * distance };
}

function anchoredTerminal(box, edgeStyle, prefix, toward, terminalStyle) {
  const xKey = prefix === 'source' ? 'exitX' : 'entryX';
  const yKey = prefix === 'source' ? 'exitY' : 'entryY';
  if (hasOwn(edgeStyle, xKey) && hasOwn(edgeStyle, yKey)) {
    return {
      x: box.x + finiteNumber(edgeStyle[xKey], 0.5) * box.w + finiteNumber(edgeStyle[prefix === 'source' ? 'exitDx' : 'entryDx'], 0),
      y: box.y + finiteNumber(edgeStyle[yKey], 0.5) * box.h + finiteNumber(edgeStyle[prefix === 'source' ? 'exitDy' : 'entryDy'], 0),
    };
  }
  return boundaryPoint(box, toward, terminalStyle);
}

function pointAlongPolyline(points, fraction) {
  if (!points.length) return { point: { x: 0, y: 0 }, tangent: { x: 1, y: 0 } };
  if (points.length === 1) return { point: points[0], tangent: { x: 1, y: 0 } };
  const lengths = [];
  let total = 0;
  for (let index = 1; index < points.length; index++) {
    const dx = points[index].x - points[index - 1].x;
    const dy = points[index].y - points[index - 1].y;
    const length = Math.hypot(dx, dy);
    lengths.push(length);
    total += length;
  }
  let remaining = Math.max(0, Math.min(1, fraction)) * total;
  for (let index = 0; index < lengths.length; index++) {
    const length = lengths[index];
    if (remaining <= length || index === lengths.length - 1) {
      const start = points[index], end = points[index + 1];
      const ratio = length ? Math.max(0, Math.min(1, remaining / length)) : 0;
      return {
        point: { x: start.x + (end.x - start.x) * ratio, y: start.y + (end.y - start.y) * ratio },
        tangent: { x: end.x - start.x, y: end.y - start.y },
      };
    }
    remaining -= length;
  }
  return { point: points.at(-1), tangent: { x: 1, y: 0 } };
}

function edgeLabelBox(cell, geo, style, points) {
  const value = label(cell.getAttribute('value'));
  if (!value) return null;
  const fontSize = positiveNumber(style.fontSize, 13);
  const lines = value.split('\n');
  const width = Math.max(24, ...lines.map(line => approximateTextWidth(line, fontSize))) + 10;
  const height = Math.max(fontSize * 1.35, lines.length * fontSize * 1.16 + 6);
  const relativeX = geo?.node.hasAttribute('x') ? finiteNumber(geo.node.getAttribute('x')) : 0;
  const along = pointAlongPolyline(points, (relativeX + 1) / 2);
  const tangentLength = Math.hypot(along.tangent.x, along.tangent.y) || 1;
  const normal = { x: -along.tangent.y / tangentLength, y: along.tangent.x / tangentLength };
  const orthogonal = geo?.node.hasAttribute('y') ? finiteNumber(geo.node.getAttribute('y')) : 0;
  const offsetNode = geo?.node.querySelector('mxPoint[as="offset"]');
  const offset = {
    x: finiteNumber(offsetNode?.getAttribute('x')),
    y: finiteNumber(offsetNode?.getAttribute('y')),
  };
  const x = along.point.x + normal.x * orthogonal + offset.x;
  const y = along.point.y + normal.y * orthogonal + offset.y;
  return { value, x: x - width / 2, y: y - height / 2, w: width, h: height };
}

function buildEdgeRecord(cell, boxes, cellsById, absoluteBoxes) {
  const style = styleMap(cell.getAttribute('style'));
  const geo = geometry(cell);
  const sourceBox = boxes.get(cell.getAttribute('source'));
  const targetBox = boxes.get(cell.getAttribute('target'));
  const parent = cellsById.get(cell.getAttribute('parent'));
  const parentBox = parent?.getAttribute('vertex') === '1'
    ? absoluteGeometry(parent, cellsById, absoluteBoxes) : null;
  const offset = parentBox ? { x: parentBox.x, y: parentBox.y } : { x: 0, y: 0 };
  const sourcePoint = geo?.node.querySelector('mxPoint[as="sourcePoint"]');
  const targetPoint = geo?.node.querySelector('mxPoint[as="targetPoint"]');
  const sourceCenter = sourceBox ? center(sourceBox) : null;
  const targetCenter = targetBox ? center(targetBox) : null;
  const freeStart = {
    x: finiteNumber(sourcePoint?.getAttribute('x')) + offset.x,
    y: finiteNumber(sourcePoint?.getAttribute('y')) + offset.y,
  };
  const freeEnd = {
    x: finiteNumber(targetPoint?.getAttribute('x')) + offset.x,
    y: finiteNumber(targetPoint?.getAttribute('y')) + offset.y,
  };
  const waypoints = [...(geo?.node.querySelectorAll('Array[as="points"] mxPoint') || [])]
    .map(point => ({
      x: finiteNumber(point.getAttribute('x')) + offset.x,
      y: finiteNumber(point.getAttribute('y')) + offset.y,
    }));
  const startToward = waypoints[0] || targetCenter || freeEnd;
  const endToward = waypoints.at(-1) || sourceCenter || freeStart;
  const sourceCell = cellsById.get(cell.getAttribute('source'));
  const targetCell = cellsById.get(cell.getAttribute('target'));
  const start = sourceBox
    ? anchoredTerminal(sourceBox, style, 'source', startToward, styleMap(sourceCell?.getAttribute('style')))
    : freeStart;
  const end = targetBox
    ? anchoredTerminal(targetBox, style, 'target', endToward, styleMap(targetCell?.getAttribute('style')))
    : freeEnd;
  const points = [start, ...waypoints, end];
  return { cell, style, geo, points, labelBox: edgeLabelBox(cell, geo, style, points) };
}

function rotatedBoxPoints(box, degrees = 0) {
  const points = [
    { x: box.x, y: box.y }, { x: box.x + box.w, y: box.y },
    { x: box.x + box.w, y: box.y + box.h }, { x: box.x, y: box.y + box.h },
  ];
  if (!degrees) return points;
  const origin = center(box);
  const radians = degrees * Math.PI / 180;
  const cosine = Math.cos(radians), sine = Math.sin(radians);
  return points.map(point => {
    const dx = point.x - origin.x, dy = point.y - origin.y;
    return { x: origin.x + dx * cosine - dy * sine, y: origin.y + dx * sine + dy * cosine };
  });
}

function diagramViewBox(vertices, edges, options = {}) {
  const requested = options?.viewBox;
  if (requested && Number.isFinite(Number(requested.w)) && Number(requested.w) > 0
    && Number.isFinite(Number(requested.h)) && Number(requested.h) > 0) {
    const pad = Math.max(0, finiteNumber(requested.pad, 0));
    return {
      x: finiteNumber(requested.x) - pad,
      y: finiteNumber(requested.y) - pad,
      w: Number(requested.w) + pad * 2,
      h: Number(requested.h) + pad * 2,
    };
  }
  const points = [];
  for (const vertex of vertices) {
    points.push(...rotatedBoxPoints(vertex.box, finiteNumber(vertex.style.rotation)));
    const value = label(vertex.cell.getAttribute('value'));
    if (value) {
      const textBounds = textLayout(value, vertex.box, vertex.style).bounds;
      points.push(...rotatedBoxPoints(textBounds, finiteNumber(vertex.style.rotation)));
    }
  }
  for (const edge of edges) {
    points.push(...edge.points);
    if (edge.labelBox) points.push(...rotatedBoxPoints(edge.labelBox, finiteNumber(edge.style.rotation)));
  }
  if (!points.length) return { x: -50, y: -50, w: 900, h: 700 };
  const minX = Math.min(...points.map(point => point.x));
  const minY = Math.min(...points.map(point => point.y));
  const maxX = Math.max(...points.map(point => point.x));
  const maxY = Math.max(...points.map(point => point.y));
  const pad = 50;
  return {
    x: minX - pad,
    y: minY - pad,
    w: Math.max(200, maxX - minX + pad * 2),
    h: Math.max(160, maxY - minY + pad * 2),
  };
}

function transformCellGroup(group, box, style) {
  const transforms = [];
  const origin = center(box);
  const rotation = finiteNumber(style.rotation);
  if (rotation) transforms.push(`rotate(${rotation} ${origin.x} ${origin.y})`);
  const flipH = style.flipH === '1', flipV = style.flipV === '1';
  if (flipH || flipV) {
    transforms.push(`translate(${origin.x} ${origin.y}) scale(${flipH ? -1 : 1} ${flipV ? -1 : 1}) translate(${-origin.x} ${-origin.y})`);
  }
  if (transforms.length) group.setAttribute('transform', transforms.join(' '));
  setIfNonDefault(group, 'opacity', percentOpacity(style, 'opacity'));
}

function decorateStroke(node, style) {
  setIfNonDefault(node, 'fill-opacity', percentOpacity(style, 'fillOpacity'));
  setIfNonDefault(node, 'stroke-opacity', percentOpacity(style, 'strokeOpacity'));
  node.setAttribute('stroke-linecap', style.lineCap || (style.rounded === '1' ? 'round' : 'butt'));
  node.setAttribute('stroke-linejoin', style.lineJoin || (style.rounded === '1' ? 'round' : 'miter'));
  if (style.dashed === '1') {
    const pattern = String(style.dashPattern || '').trim().replace(/\s+/g, ' ');
    node.setAttribute('stroke-dasharray', pattern || '7 5');
  }
}

function shapeElement(style, box, fill, stroke, strokeWidth) {
  if (('ellipse' in style && style.shape !== 'cloud') || style.shape === 'ellipse') {
    return svgElement('ellipse', {
      cx: box.x + box.w / 2, cy: box.y + box.h / 2,
      rx: box.w / 2, ry: box.h / 2, fill, stroke, 'stroke-width': strokeWidth,
    });
  }
  if ('rhombus' in style || style.shape === 'rhombus') {
    return svgElement('polygon', {
      points: `${box.x + box.w / 2},${box.y} ${box.x + box.w},${box.y + box.h / 2} ${box.x + box.w / 2},${box.y + box.h} ${box.x},${box.y + box.h / 2}`,
      fill, stroke, 'stroke-width': strokeWidth,
    });
  }
  const outline = d => svgElement('path', { d, fill, stroke, 'stroke-width': strokeWidth });
  const at = (px, py) => `${box.x + box.w * px} ${box.y + box.h * py}`;
  if (style.shape === 'cloud') {
    return outline(`M${at(0.25, 0.25)} C${at(0.05, 0.25)} ${at(0, 0.5)} ${at(0.16, 0.55)} C${at(0, 0.66)} ${at(0.18, 0.9)} ${at(0.31, 0.8)} `
      + `C${at(0.4, 1)} ${at(0.7, 1)} ${at(0.8, 0.8)} C${at(1, 0.8)} ${at(1, 0.6)} ${at(0.875, 0.5)} C${at(1, 0.3)} ${at(0.8, 0.1)} ${at(0.625, 0.2)} `
      + `C${at(0.5, 0.05)} ${at(0.3, 0.05)} ${at(0.25, 0.25)} Z`);
  }
  if (style.shape === 'actor') {
    return outline(`M${at(0, 1)} C${at(0, 0.6)} ${at(0, 0.4)} ${at(0.5, 0.4)} C${at(1 / 6, 0.4)} ${at(1 / 6, 0)} ${at(0.5, 0)} `
      + `C${at(5 / 6, 0)} ${at(5 / 6, 0.4)} ${at(0.5, 0.4)} C${at(1, 0.4)} ${at(1, 0.6)} ${at(1, 1)} Z`);
  }
  if (style.shape === 'hexagon' || style.shape === 'parallelogram') {
    const raw = finiteNumber(style.size, 0.2), inset = Math.min(0.5, raw > 1 ? raw / Math.max(1, box.w) : raw);
    return outline(style.shape === 'hexagon'
      ? `M${at(inset, 0)} L${at(1 - inset, 0)} L${at(1, 0.5)} L${at(1 - inset, 1)} L${at(inset, 1)} L${at(0, 0.5)} Z`
      : `M${at(inset, 0)} L${at(1, 0)} L${at(1 - inset, 1)} L${at(0, 1)} Z`);
  }
  if (/^cylinder/.test(style.shape || '')) {
    const cap = Math.min(box.h / 2, positiveNumber(style.size, 15));
    const { x, y, w, h } = box, r = w / 2;
    return svgElement('path', {
      d: `M${x} ${y + cap} A${r} ${cap} 0 0 1 ${x + w} ${y + cap} V${y + h - cap} A${r} ${cap} 0 0 1 ${x} ${y + h - cap} Z `
        + `M${x + w} ${y + cap} A${r} ${cap} 0 0 1 ${x} ${y + cap}`,
      fill, stroke, 'stroke-width': strokeWidth,
    });
  }
  let radius = 0;
  if (style.rounded === '1') {
    radius = style.absoluteArcSize === '1'
      ? Math.min(box.w / 2, box.h / 2, positiveNumber(style.arcSize, 20) / 2)
      : Math.min(box.w / 2, box.h / 2, Math.min(box.w, box.h) * positiveNumber(style.arcSize, 15) / 100);
  }
  return svgElement('rect', {
    x: box.x, y: box.y, width: box.w, height: box.h, rx: radius,
    fill, stroke, 'stroke-width': strokeWidth,
  });
}

function markerShape(marker, arrow, filled, color) {
  const normalized = String(arrow || '').toLowerCase();
  const common = { stroke: color, 'stroke-width': 1.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' };
  if (normalized.includes('oval')) {
    marker.appendChild(svgElement('circle', { cx: 5, cy: 0, r: 3.4, ...common, fill: filled ? color : 'none' }));
  } else if (normalized.includes('diamond')) {
    marker.appendChild(svgElement('path', { d: 'M0 0 L5 -4 L10 0 L5 4 Z', ...common, fill: filled ? color : 'none' }));
  } else if (normalized.includes('open')) {
    marker.appendChild(svgElement('path', { d: 'M0 -4 L9 0 L0 4', ...common, fill: 'none' }));
  } else {
    marker.appendChild(svgElement('path', { d: 'M0 -4 L9 0 L0 4 Z', ...common, fill: filled ? color : 'none' }));
  }
}

function appendEdge(edge, svg, markerFor) {
  const { cell, style, points, labelBox } = edge;
  const group = svgElement('g', { 'data-cell-id': cell.getAttribute('id') || '' });
  setIfNonDefault(group, 'opacity', percentOpacity(style, 'opacity'));
  const stroke = paint(style, 'strokeColor', '#667085');
  const strokeWidth = positiveNumber(style.strokeWidth, 2);
  const line = svgElement('polyline', {
    points: points.map(point => `${point.x},${point.y}`).join(' '),
    fill: 'none', stroke, 'stroke-width': strokeWidth,
  });
  decorateStroke(line, style);
  const startArrow = String(style.startArrow || '').trim();
  // draw.io draws a connector without these settings with an arrow at its end
  // and a white label background.
  const endArrow = hasOwn(style, 'endArrow') ? String(style.endArrow).trim() : 'classic';
  if (stroke !== 'none' && startArrow && startArrow !== 'none') {
    line.setAttribute('marker-start', `url(#${markerFor(
      startArrow, style.startFill !== '0', stroke, style.startSize, percentOpacity(style, 'strokeOpacity'),
    )})`);
  }
  if (stroke !== 'none' && endArrow && endArrow !== 'none') {
    line.setAttribute('marker-end', `url(#${markerFor(
      endArrow, style.endFill !== '0', stroke, style.endSize, percentOpacity(style, 'strokeOpacity'),
    )})`);
  }
  group.appendChild(line);
  if (labelBox) {
    const background = paint(style, 'labelBackgroundColor', '#ffffff');
    const border = paint(style, 'labelBorderColor', 'none');
    if (background !== 'none' || border !== 'none') {
      // Close to the letters: a label beside its line must not cover the line.
      const tight = Math.min(labelBox.h, labelBox.value.split('\n').length * positiveNumber(style.fontSize, 13) * 1.16);
      group.appendChild(svgElement('rect', {
        x: labelBox.x + 3, y: labelBox.y + (labelBox.h - tight) / 2, width: labelBox.w - 6, height: tight,
        rx: 2, fill: background, stroke: border, 'stroke-width': border === 'none' ? 0 : 1,
      }));
    }
    const text = textNode(labelBox.value, labelBox, { ...style, align: style.align || 'center', verticalAlign: 'middle' });
    if (finiteNumber(style.rotation)) {
      const origin = center(labelBox);
      text.setAttribute('transform', `rotate(${finiteNumber(style.rotation)} ${origin.x} ${origin.y})`);
    }
    group.appendChild(text);
  }
  svg.appendChild(group);
}

/** Captions of a pictogram stand outside its box, those of a cylinder below the lid. */
function captionBox(box, style) {
  if (/^cylinder/.test(style.shape || '') && style.boundedLbl === '1' && style.direction !== 'south') {
    const cap = Math.min(box.h / 2, positiveNumber(style.size, 15)), top = Math.min(box.h * 0.6, cap * 2);
    return { x: box.x, w: box.w, y: box.y + top, h: Math.max(1, box.h - top - cap * 0.3) };
  }
  const side = style.verticalLabelPosition;
  if (side !== 'bottom' && side !== 'top') return box;
  return { x: box.x, w: box.w, h: 0, y: side === 'bottom' ? box.y + box.h : box.y };
}

async function appendVertex(vertex, svg) {
  const { cell, box, style } = vertex;
  const isText = 'text' in style || style.shape === 'text';
  const fill = paint(style, 'fillColor', isText ? 'none' : '#ffffff');
  const stroke = paint(style, 'strokeColor', isText ? 'none' : '#94a3b8');
  const strokeWidth = positiveNumber(style.strokeWidth, 1.5);
  const group = svgElement('g', { 'data-cell-id': cell.getAttribute('id') || '' });
  transformCellGroup(group, box, style);
  let shape = await stencilElement(cell, box, fill, stroke, strokeWidth);
  if (!shape && style.shape === 'image') shape = embeddedImageElement(style, box);
  if (!shape) shape = shapeElement(style, box, fill, stroke, strokeWidth);
  decorateStroke(shape, style);
  group.appendChild(shape);
  const value = label(cell.getAttribute('value'));
  if (value) group.appendChild(textNode(value, captionBox(box, style), style, richLines(cell.getAttribute('value'))));
  svg.appendChild(group);
}

/**
 * Render mxGraph XML into a self-contained local SVG preview.
 *
 * `options.viewBox` can pin the coordinate frame for before/after comparisons:
 * `{ x, y, w, h, pad? }`. Existing three-argument callers remain compatible.
 */
export async function renderDiagram(xml, target, summary = null, options = {}) {
  const cellsXml = await cellsFromMxFile(xml);
  const doc = new DOMParser().parseFromString(`<root>${cellsXml}</root>`, 'application/xml');
  const cells = [...doc.querySelectorAll('mxCell')];
  const cellsById = new Map(cells.map(cell => [cell.getAttribute('id'), cell]));
  const absoluteBoxes = new Map();
  const allVertices = cells.filter(cell => cell.getAttribute('vertex') === '1' && geometry(cell));
  const boxes = new Map(allVertices.map(cell => [
    cell.getAttribute('id'), absoluteGeometry(cell, cellsById, absoluteBoxes),
  ]));
  const vertices = allVertices
    .filter(cell => !/(^|;)group(;|$)/.test(cell.getAttribute('style') || ''))
    .map(cell => ({ cell, box: boxes.get(cell.getAttribute('id')), style: styleMap(cell.getAttribute('style')) }));
  const edges = cells.filter(cell => cell.getAttribute('edge') === '1')
    .map(cell => buildEdgeRecord(cell, boxes, cellsById, absoluteBoxes));
  const vertexByCell = new Map(vertices.map(vertex => [vertex.cell, vertex]));
  const edgeByCell = new Map(edges.map(edge => [edge.cell, edge]));
  const frame = diagramViewBox(vertices, edges, options);
  const svg = svgElement('svg', {
    viewBox: `${frame.x} ${frame.y} ${frame.w} ${frame.h}`,
    preserveAspectRatio: options?.preserveAspectRatio || 'xMidYMid meet',
    role: 'img',
    'aria-label': options?.ariaLabel || tr('Diagrammvorschau'),
  });
  const defs = svgElement('defs');
  svg.appendChild(defs);

  const markerPrefix = `arrow-${Date.now().toString(36)}-${++renderSerial}`;
  const markers = new Map();
  const markerFor = (arrow, filled, color, requestedSize, opacity = 1) => {
    const size = Math.max(4, Math.min(14, positiveNumber(requestedSize, 7)));
    const key = `${arrow}|${filled ? 1 : 0}|${color}|${size}|${opacity}`;
    if (markers.has(key)) return markers.get(key);
    const id = `${markerPrefix}-${markers.size}`;
    const marker = svgElement('marker', {
      id, viewBox: '0 -5 10 10', refX: 9, refY: 0,
      markerWidth: size, markerHeight: size, markerUnits: 'strokeWidth',
      orient: 'auto-start-reverse',
    });
    setIfNonDefault(marker, 'opacity', opacity);
    markerShape(marker, arrow, filled, color);
    defs.appendChild(marker);
    markers.set(key, id);
    return id;
  };

  // The cell order is the paint order; overlays and layers depend on it.
  for (const cell of cells) {
    const vertex = vertexByCell.get(cell);
    if (vertex) await appendVertex(vertex, svg);
    else {
      const edge = edgeByCell.get(cell);
      if (edge) appendEdge(edge, svg, markerFor);
    }
  }

  if (target?.replaceChildren) target.replaceChildren(svg);
  if (summary) {
    // Texts and the page behind a recognised diagram are no shapes.
    const texts = vertices.filter(({ style }) => 'text' in style || style.shape === 'text').length;
    const shapes = vertices.filter(({ cell }) => !/^background-/.test(cell.getAttribute('id') || '')).length - texts;
    summary.textContent = [count(shapes, 'Form', 'Formen'), count(edges.length, 'Verbindung', 'Verbindungen'),
      ...(texts ? [count(texts, 'Text', 'Texte')] : [])].join(', ');
  }
  return {
    shapes: vertices.length,
    edges: edges.length,
    svg,
    viewBox: { ...frame },
  };
}

// ---------------------------------------------------------------------------
// XML helpers for inserted groups (shared by the view tools and text replacement)
// ---------------------------------------------------------------------------

function cellListDocument(cellsXml) {
  try { return parseXml(`<cells>${cellsXml || ''}</cells>`); } catch { return null; }
}

// Wrapper-aware id: draw.io stores labelled cells as <object|UserObject id>.
function elementId(element) {
  return element.getAttribute('id') || element.querySelector(':scope > mxCell')?.getAttribute('id') || '';
}

function elementCell(element) {
  return element.localName === 'mxCell' ? element : element.querySelector(':scope > mxCell');
}

/** Ids of the top-level cells (parent="1" or no parent in the list). */
export function topLevelIds(cellsXml) {
  const doc = cellListDocument(cellsXml);
  if (!doc) return [];
  const elements = [...doc.documentElement.children];
  const ids = new Set(elements.map(elementId));
  return elements.filter(element => {
    const parent = elementCell(element)?.getAttribute('parent');
    return !parent || parent === '1' || !ids.has(parent);
  }).map(elementId).filter(Boolean);
}

/**
 * Bounding box of the top-level cells of a cell list in diagram coordinates
 * ({ x, y, width, height }), or null when nothing is positioned.
 */
export function cellsBounds(cellsXml) {
  const doc = cellListDocument(cellsXml);
  if (!doc) return null;
  const top = new Set(topLevelIds(cellsXml));
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  const extend = (x, y, w = 0, h = 0) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    minX = Math.min(minX, x); minY = Math.min(minY, y);
    maxX = Math.max(maxX, x + Math.max(0, w)); maxY = Math.max(maxY, y + Math.max(0, h));
  };
  for (const element of doc.documentElement.children) {
    if (!top.has(elementId(element))) continue;
    const geo = elementCell(element)?.querySelector(':scope > mxGeometry');
    if (!geo) continue;
    if (elementCell(element).getAttribute('edge') === '1') {
      for (const point of geo.getElementsByTagName('mxPoint')) {
        if (point.getAttribute('as') === 'offset') continue;
        extend(parseFloat(point.getAttribute('x')), parseFloat(point.getAttribute('y')));
      }
    } else {
      extend(parseFloat(geo.getAttribute('x')) || 0, parseFloat(geo.getAttribute('y')) || 0,
        parseFloat(geo.getAttribute('width')) || 0, parseFloat(geo.getAttribute('height')) || 0);
    }
  }
  if (!Number.isFinite(minX)) return null;
  return { x: minX, y: minY, width: Math.max(1, maxX - minX), height: Math.max(1, maxY - minY) };
}

async function modelRoot(xml) {
  const doc = parseXml(await normalizeToMxFile(xml));
  return { doc, root: firstModel(doc).getElementsByTagName('root')[0] || null };
}

/** Absolute geometry { x, y, width, height } of a top-level cell, or null. */
export async function cellGeometry(xml, id) {
  const { root } = await modelRoot(xml);
  if (!root) return null;
  for (const element of root.children) {
    if (elementId(element) !== id) continue;
    const geo = elementCell(element)?.querySelector(':scope > mxGeometry');
    if (!geo) return null;
    return {
      x: parseFloat(geo.getAttribute('x')) || 0, y: parseFloat(geo.getAttribute('y')) || 0,
      width: parseFloat(geo.getAttribute('width')) || 0, height: parseFloat(geo.getAttribute('height')) || 0,
    };
  }
  return null;
}

/** True when all given ids exist in the first page of `xml`. */
export async function hasCells(xml, ids) {
  if (!ids?.length || !xml) return false;
  const { root } = await modelRoot(xml);
  if (!root) return false;
  const present = new Set([...root.children].map(elementId));
  return ids.every(id => present.has(id));
}

/**
 * Remove cells by id together with their descendants and every edge that
 * would dangle afterwards. Returns { xml, removed } (removed = cell count).
 */
export async function removeCells(xml, ids) {
  const { doc, root } = await modelRoot(xml);
  if (!root) return { xml, removed: 0 };
  const elements = [...root.children];
  const doomed = new Set(ids);
  let grew = true;
  while (grew) {
    grew = false;
    for (const element of elements) {
      const id = elementId(element);
      if (doomed.has(id)) continue;
      const cell = elementCell(element);
      if (!cell) continue;
      if (doomed.has(cell.getAttribute('parent'))
        || (cell.getAttribute('edge') === '1'
          && (doomed.has(cell.getAttribute('source')) || doomed.has(cell.getAttribute('target'))))) {
        doomed.add(id); grew = true;
      }
    }
  }
  let removed = 0;
  for (const element of elements) {
    const id = elementId(element);
    if (id === '0' || id === '1' || !doomed.has(id)) continue;
    element.remove();
    removed++;
  }
  return { xml: removed ? serializeXml(doc) : xml, removed };
}

/**
 * Stable content signature (ids of all user cells in document order), used
 * to recognise a just-opened file after it went through import and editor.
 */
export async function diagramFingerprint(xml) {
  try {
    const { root } = await modelRoot(xml);
    if (!root) return '';
    return [...root.children].map(elementId).filter(id => id && id !== '0' && id !== '1').join('|');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Snapshot history (undo/redo)
// ---------------------------------------------------------------------------

// Splits "…<root>CELLS</root>…" into head, top-level cell strings (each with
// its leading whitespace) and tail, so decode(encode(xml)) === xml. Returns
// null for anything unusual; such states are stored whole.
function splitRootCells(xml) {
  const open = /<root(?:\s[^>]*)?>/.exec(xml);
  if (!open || open[0].endsWith('/>')) return null;
  const bodyStart = open.index + open[0].length;
  const close = xml.indexOf('</root>', bodyStart);
  if (close < 0) return null;
  const body = xml.slice(bodyStart, close);
  const tag = /<(\/?)([A-Za-z_][\w:.-]*)(?:\s+[^\s=>/]+\s*=\s*(?:"[^"]*"|'[^']*'))*\s*(\/?)>/g;
  const cells = [];
  let depth = 0, start = 0, last = 0, match;
  while ((match = tag.exec(body))) {
    if (depth === 0) {
      if (body.slice(last, match.index).trim()) return null;
      start = last;
    }
    if (match[1]) depth--; else if (!match[3]) depth++;
    if (depth < 0) return null;
    if (depth === 0) cells.push(body.slice(start, tag.lastIndex));
    last = tag.lastIndex;
  }
  if (depth !== 0 || body.slice(last).trim()) return null;
  return { head: xml.slice(0, bodyStart), cells, tail: body.slice(last) + xml.slice(close) };
}

// V8 keeps substrings as views into their parent string; a flat copy stops a
// snapshot from pinning the whole document it was cut from.
function detachString(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Bounded undo/redo stack of full diagram states. Memory-saving: states are
 * split into cells and identical cells are shared between snapshots, so an
 * embedded screenshot that stays in 30 states is held once.
 */
export function createHistory({ limit = 30, maxChars = 32 * 1024 * 1024 } = {}) {
  let entries = [];
  let index = -1;
  let pool = new Map();
  let uniqueChars = 0;
  const intern = (value) => {
    const hit = pool.get(value);
    if (hit !== undefined) return hit;
    const copy = detachString(value);
    pool.set(copy, copy);
    return copy;
  };
  const encode = (xml) => {
    const parts = splitRootCells(xml);
    if (!parts) return { whole: detachString(xml) };
    return { head: intern(parts.head), cells: parts.cells.map(intern), tail: intern(parts.tail) };
  };
  const decode = entry => (entry.whole !== undefined ? entry.whole : entry.head + entry.cells.join('') + entry.tail);
  const rebuildPool = () => {
    const next = new Map();
    uniqueChars = 0;
    const keep = (value) => { if (!next.has(value)) { next.set(value, value); uniqueChars += value.length; } };
    for (const entry of entries) {
      if (entry.whole !== undefined) { uniqueChars += entry.whole.length; continue; }
      keep(entry.head); keep(entry.tail); entry.cells.forEach(keep);
    }
    pool = next;
  };
  const trim = () => {
    let dropped = Math.max(0, entries.length - limit);
    entries.splice(0, dropped);
    index -= dropped;
    rebuildPool();
    // Very large diagrams: give up the oldest states before memory runs away.
    while (uniqueChars > maxChars && entries.length > 2 && index > 0) {
      entries.shift(); index--; dropped++;
      rebuildPool();
    }
    return dropped;
  };
  return {
    /** Start over with `xml` as the only (current) state. */
    reset(xml = null) {
      entries = []; index = -1; pool = new Map(); uniqueChars = 0;
      if (xml) { entries.push(encode(xml)); index = 0; rebuildPool(); }
    },
    /** Record a new current state; drops the redo branch. False if unchanged. */
    push(xml) {
      if (!xml) return false;
      if (index >= 0 && decode(entries[index]) === xml) return false;
      entries.splice(index + 1);
      entries.push(encode(xml));
      index = entries.length - 1;
      trim();
      return true;
    },
    undo() {
      if (index <= 0) return null;
      index--;
      return decode(entries[index]);
    },
    redo() {
      if (index >= entries.length - 1) return null;
      index++;
      return decode(entries[index]);
    },
    current() { return index >= 0 ? decode(entries[index]) : null; },
    get canUndo() { return index > 0; },
    get canRedo() { return index >= 0 && index < entries.length - 1; },
    get size() { return entries.length; },
    /** Memory figures for diagnostics: stored vs. naive character count. */
    stats() {
      const naive = entries.reduce((sum, entry) => sum + decode(entry).length, 0);
      return { states: entries.length, position: index, storedChars: uniqueChars, naiveChars: naive };
    },
  };
}

// ---------------------------------------------------------------------------
// Viewport: fit, zoom (buttons, keys, Ctrl + wheel),
// pan (drag, wheel, arrow keys) by rewriting the SVG viewBox.
// ---------------------------------------------------------------------------

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

/**
 * Attach zoom and pan to `container` (the element holding the rendered SVG).
 * After every render call `attach(svg, contentFrame)`; the view survives
 * re-renders unless a fit or focus was requested in between.
 */
export function createViewport(container, {
  maxFitScale = 1, minScale = 0.05, maxScale = 8, onChange = null,
} = {}) {
  let svg = null;
  let content = null;
  let view = null; // { cx, cy, scale } in diagram units / CSS px per unit
  let pending = 'fit';
  let drag = null;

  const size = () => {
    const rect = (svg && svg.isConnected ? svg : container).getBoundingClientRect();
    return { left: rect.left, top: rect.top, w: Math.max(1, rect.width), h: Math.max(1, rect.height) };
  };
  const frameView = (frame, border = 0) => {
    const { w, h } = size();
    const scale = clamp(Math.min(
      w / Math.max(1, frame.width + border * 2), h / Math.max(1, frame.height + border * 2), maxFitScale,
    ), minScale, maxScale);
    return { cx: frame.x + frame.width / 2, cy: frame.y + frame.height / 2, scale };
  };
  const contentBox = () => content && { x: content.x, y: content.y, width: content.w, height: content.h };
  const apply = () => {
    if (!svg || !view) return;
    const { w, h } = size();
    const vw = w / view.scale, vh = h / view.scale;
    svg.setAttribute('viewBox', `${view.cx - vw / 2} ${view.cy - vh / 2} ${vw} ${vh}`);
    svg.setAttribute('preserveAspectRatio', 'xMidYMid meet');
    if (onChange) onChange(api.state());
  };

  const api = {
    attach(nextSvg, frame) {
      svg = nextSvg;
      content = frame || null;
      if (pending === 'fit' || !view) view = content ? frameView(contentBox()) : null;
      else if (pending?.bounds) view = frameView(pending.bounds, pending.border);
      pending = null;
      apply();
    },
    /** Show the whole diagram now (or at the next attach). */
    fit() {
      if (!svg || !content) { pending = 'fit'; return; }
      view = frameView(contentBox());
      apply();
    },
    requestFit() { pending = 'fit'; },
    /** Center `bounds` ({x, y, width, height}); applied at the next attach. */
    requestFocus(bounds, border = 40) {
      if (bounds) pending = { bounds, border };
    },
    focus(bounds, border = 40) {
      if (!bounds) return;
      if (!svg) { pending = { bounds, border }; return; }
      view = frameView(bounds, border);
      apply();
    },
    zoomBy(factor, clientX = null, clientY = null) {
      if (!view) return;
      const { left, top, w, h } = size();
      const next = clamp(view.scale * factor, minScale, maxScale);
      if (next === view.scale) return;
      const ox = clientX == null ? 0 : clientX - (left + w / 2);
      const oy = clientY == null ? 0 : clientY - (top + h / 2);
      // Keep the diagram point under the pointer in place.
      const px = view.cx + ox / view.scale, py = view.cy + oy / view.scale;
      view = { cx: px - ox / next, cy: py - oy / next, scale: next };
      apply();
    },
    panBy(dx, dy) {
      if (!view) return;
      view = { ...view, cx: view.cx - dx / view.scale, cy: view.cy - dy / view.scale };
      apply();
    },
    state() {
      return view ? { cx: view.cx, cy: view.cy, scale: view.scale, percent: Math.round(view.scale * 100) } : null;
    },
    destroy() {
      container.removeEventListener('wheel', onWheel);
      container.removeEventListener('pointerdown', onPointerDown);
      container.removeEventListener('pointermove', onPointerMove);
      container.removeEventListener('pointerup', onPointerUp);
      container.removeEventListener('pointercancel', onPointerUp);
      container.removeEventListener('keydown', onKey);
      resize?.disconnect();
    },
  };

  const onWheel = (event) => {
    if (!view) return;
    event.preventDefault();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? size().h : 1;
    if (event.ctrlKey || event.metaKey) {
      // Trackpad pinch arrives as ctrl + wheel with small deltas.
      api.zoomBy(Math.exp(-event.deltaY * unit * 0.0022), event.clientX, event.clientY);
    } else if (event.shiftKey && !event.deltaX) {
      api.panBy(-event.deltaY * unit, 0);
    } else {
      api.panBy(-event.deltaX * unit, -event.deltaY * unit);
    }
  };
  const onPointerDown = (event) => {
    if (event.button !== 0 || !view || event.target.closest?.('button, a, input, select, textarea')) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
    container.setPointerCapture?.(event.pointerId);
    container.classList.add('is-panning');
  };
  const onPointerMove = (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    api.panBy(event.clientX - drag.x, event.clientY - drag.y);
    drag.x = event.clientX; drag.y = event.clientY;
  };
  const onPointerUp = (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    drag = null;
    container.classList.remove('is-panning');
  };
  const onKey = (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.target !== container) return;
    const step = event.shiftKey ? 160 : 48;
    const actions = {
      '+': () => api.zoomBy(1.25), '=': () => api.zoomBy(1.25),
      '-': () => api.zoomBy(0.8), '_': () => api.zoomBy(0.8),
      0: () => api.fit(),
      ArrowLeft: () => api.panBy(step, 0), ArrowRight: () => api.panBy(-step, 0),
      ArrowUp: () => api.panBy(0, step), ArrowDown: () => api.panBy(0, -step),
    };
    const action = actions[event.key];
    if (!action) return;
    event.preventDefault();
    action();
  };
  container.addEventListener('wheel', onWheel, { passive: false });
  container.addEventListener('pointerdown', onPointerDown);
  container.addEventListener('pointermove', onPointerMove);
  container.addEventListener('pointerup', onPointerUp);
  container.addEventListener('pointercancel', onPointerUp);
  container.addEventListener('keydown', onKey);
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => apply()) : null;
  resize?.observe(container);
  return api;
}

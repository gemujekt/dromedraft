// Lightweight, backend-free PDF vector importer for ordinary page/content
// streams. It intentionally reports unsupported constructs instead of hiding
// them behind raster/OCR. Complex/object-stream PDFs remain eligible for the
// existing screen-capture fallback.

import { uid, vertexXml, lineXml, stencilVertexXml, labelHtml, inflateLimited, inflateBudget, inflateLimitError } from './mxutil.js';
import { currentLanguage, tr } from './i18n.js';

// Work limits per document. Content streams are tokenized into one object
// per operand (~25x the stream size in memory): a 300 KB file inflating to
// 150 MB, still inside the generic 200 MB inflate budget, exhausted the tab.
// Decoded content (inflated or stored) is therefore capped at 16 MB, and
// edge/label snapping (lines x shapes, texts x shapes per page) at 10,000
// drawable objects; a diagram beyond that is no editable import anymore.
export const PDF_CONTENT_LIMIT_BYTES = 16 * 1024 * 1024;
export const PDF_MAX_OBJECTS = 10000;

function latin1(bytes) {
  let output = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    output += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return output;
}

function multiply(a, b) {
  return [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1],
    a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3],
    a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
}

function transform(matrix, point) {
  return { x: matrix[0] * point.x + matrix[2] * point.y + matrix[4],
    y: matrix[1] * point.x + matrix[3] * point.y + matrix[5] };
}

function color(values) {
  const hex = value => Math.round(Math.max(0, Math.min(1, Number(value) || 0)) * 255).toString(16).padStart(2, '0');
  return `#${hex(values[0])}${hex(values[1])}${hex(values[2])}`;
}

function tokenize(content) {
  const tokens = [];
  for (let index = 0; index < content.length;) {
    const char = content[index];
    if (/\s/.test(char)) { index++; continue; }
    if (char === '%') { while (index < content.length && !/[\r\n]/.test(content[index])) index++; continue; }
    if (char === '(') {
      let value = '', depth = 1; index++;
      while (index < content.length && depth) {
        const next = content[index++];
        if (next === '\\') {
          const escaped = content[index++];
          const mapped = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[escaped];
          if (mapped) value += mapped;
          else if (/[0-7]/.test(escaped || '')) {
            let octal = escaped;
            while (octal.length < 3 && /[0-7]/.test(content[index] || '')) octal += content[index++];
            value += String.fromCharCode(parseInt(octal, 8));
          } else value += escaped || '';
        } else if (next === '(') { depth++; value += next; }
        else if (next === ')') { if (--depth) value += next; }
        else value += next;
      }
      tokens.push({ type: 'string', value }); continue;
    }
    if (char === '<' && content[index + 1] !== '<') {
      const end = content.indexOf('>', index + 1);
      if (end < 0) break;
      const hex = content.slice(index + 1, end).replace(/\s/g, '');
      let value = '';
      for (let offset = 0; offset < hex.length; offset += 2) value += String.fromCharCode(parseInt(hex.slice(offset, offset + 2).padEnd(2, '0'), 16));
      tokens.push({ type: 'string', value }); index = end + 1; continue;
    }
    if (char === '[' || char === ']') { tokens.push({ type: 'bracket', value: char }); index++; continue; }
    let end = index + 1;
    while (end < content.length && !/[\s\[\]()<>%]/.test(content[end])) end++;
    const raw = content.slice(index, end);
    tokens.push(Number.isFinite(Number(raw)) && raw !== '' ? { type: 'number', value: Number(raw) }
      : { type: raw.startsWith('/') ? 'name' : 'word', value: raw });
    index = end;
  }
  const nested = [], stack = [];
  for (const token of tokens) {
    if (token.type === 'bracket' && token.value === '[') stack.push([]);
    else if (token.type === 'bracket' && token.value === ']') {
      const array = stack.pop() || [];
      (stack.length ? stack.at(-1) : nested).push({ type: 'array', value: array });
    } else (stack.length ? stack.at(-1) : nested).push(token);
  }
  return nested;
}

function objectsFromPdf(bytes) {
  const source = latin1(bytes);
  const objects = [];
  // (?<!\d): a long digit run outside obj/endobj (padding, damaged or
  // appended data) is not rescanned from every inner digit (quadratic).
  const matcher = /(?<!\d)(\d+)\s+(\d+)\s+obj\b/g;
  let match;
  while ((match = matcher.exec(source))) {
    const start = matcher.lastIndex, end = source.indexOf('endobj', start);
    if (end < 0) break;
    objects.push({ id: match[1], generation: match[2], source: source.slice(start, end), offset: match.index });
    matcher.lastIndex = end + 6;
  }
  return { source, objects, byId: new Map(objects.map(object => [object.id, object])) };
}

async function streamText(object, budget = null) {
  const marker = object.source.match(/stream\r?\n/);
  if (!marker) return object.source;
  const start = marker.index + marker[0].length;
  let end = object.source.lastIndexOf('endstream');
  if (end < start) return '';
  // The EOL before "endstream" is not stream data (strict inflaters reject it).
  if (object.source[end - 1] === '\n') end--;
  if (object.source[end - 1] === '\r') end--;
  let bytes = Uint8Array.from(object.source.slice(start, end), char => char.charCodeAt(0) & 255);
  if (/\/FlateDecode\b/.test(object.source.slice(0, marker.index))) {
    bytes = await inflateLimited(bytes, 'deflate', { budget, label: tr('Der PDF-Inhalt') });
  } else if (/\/Filter\b/.test(object.source.slice(0, marker.index))) {
    throw new Error(tr('PDF-Stream verwendet einen nicht unterstützten Filter.'));
  }
  return latin1(bytes);
}

function inheritedMediaBox(page, byId) {
  let current = page;
  for (let depth = 0; current && depth < 12; depth++) {
    const match = current.source.match(/\/MediaBox\s*\[\s*([\d.+-]+)\s+([\d.+-]+)\s+([\d.+-]+)\s+([\d.+-]+)/);
    if (match) return match.slice(1, 5).map(Number);
    const parent = current.source.match(/\/Parent\s+(\d+)\s+\d+\s+R/);
    current = parent ? byId.get(parent[1]) : null;
  }
  return [0, 0, 612, 792];
}

/** Numeric operand or null: strings, arrays and overflowing words ("1e999")
 *  would otherwise reach styles as strokeWidth=NaN / fontSize=Infinity. */
function finiteOperand(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// NaN fails the comparison too. Beyond +-1e6 pt a coordinate is no drawing
// (and x*100 in the XML rounding overflows to Infinity near 1e306).
const COORD_LIMIT = 1e6;
const finitePoint = point => Math.abs(point.x) <= COORD_LIMIT && Math.abs(point.y) <= COORD_LIMIT;

function parseContent(content) {
  const primitives = [], texts = [], operands = [], stateStack = [];
  let state = { matrix: [1, 0, 0, 1, 0, 0], stroke: '#000000', fill: '#ffffff', width: 1, dashed: false,
    fontSize: 12, textX: 0, textY: 0, leading: 14 };
  let paths = [], current = null, supported = 0, unsupported = 0;
  const copyState = value => ({ ...value, matrix: [...value.matrix] });
  const take = count => operands.splice(Math.max(0, operands.length - count), count).map(item => item.value);
  const paint = (stroke, fill, close = false) => {
    if (close && current) current.closed = true;
    for (const path of paths) if (path.points.length >= (fill ? 3 : 2)) {
      primitives.push({ ...path, stroke: stroke ? state.stroke : 'none', fill: fill ? state.fill : 'none',
        width: state.width, dashed: state.dashed });
      supported++;
    }
    paths = []; current = null;
  };
  const showText = value => {
    const text = String(value || '').replace(/[\x00-\x08\x0e-\x1f]/g, '').trim();
    if (text) { texts.push({ text, point: transform(state.matrix, { x: state.textX, y: state.textY }),
      size: state.fontSize * (state.textScale || 1), fill: state.fill === '#ffffff' ? state.stroke : state.fill }); supported++; }
  };
  const operators = new Set(['q','Q','cm','w','d','RG','rg','G','g','m','l','c','v','y','h','re','S','s','f','F','f*','B','B*','b','b*','n',
    'BT','ET','Tf','Td','TD','Tm','T*','Tj','TJ',"'",'"','W','W*','J','j','M','gs','Do','sh','BI','ID','EI','Tc','Tw','Tz','TL','Tr','Ts']);
  for (const token of tokenize(content)) {
    if (token.type !== 'word' || !operators.has(token.value)) { operands.push(token); continue; }
    const op = token.value;
    try {
      if (op === 'q') stateStack.push(copyState(state));
      else if (op === 'Q') state = stateStack.pop() || state;
      else if (op === 'cm') state.matrix = multiply(state.matrix, take(6));
      else if (op === 'w') state.width = Math.max(0.2, finiteOperand(take(1)[0]) || 1);
      else if (op === 'd') { const values = take(2); state.dashed = Array.isArray(values[0]) && values[0].length > 0; }
      else if (op === 'RG') state.stroke = color(take(3));
      else if (op === 'rg') state.fill = color(take(3));
      else if (op === 'G') { const gray = take(1)[0]; state.stroke = color([gray, gray, gray]); }
      else if (op === 'g') { const gray = take(1)[0]; state.fill = color([gray, gray, gray]); }
      else if (op === 'm') { const [x, y] = take(2); current = { points: [transform(state.matrix, { x, y })], closed: false }; paths.push(current); }
      else if (op === 'l' && current) { const [x, y] = take(2); current.points.push(transform(state.matrix, { x, y })); }
      else if (['c','v','y'].includes(op) && current) { const values = take(op === 'c' ? 6 : 4); current.points.push(transform(state.matrix,
        { x: values.at(-2), y: values.at(-1) })); current.curved = true; }
      else if (op === 'h' && current) current.closed = true;
      else if (op === 're') { const [x, y, w, h] = take(4); const corners = [[x,y],[x+w,y],[x+w,y+h],[x,y+h]]
        .map(([px,py]) => transform(state.matrix, { x: px, y: py })); current = { points: corners, closed: true, rectangle: true }; paths.push(current); }
      else if (op === 'S') paint(true, false);
      else if (op === 's') paint(true, false, true);
      else if (['f','F','f*'].includes(op)) paint(false, true);
      else if (['B','B*'].includes(op)) paint(true, true);
      else if (['b','b*'].includes(op)) paint(true, true, true);
      else if (op === 'n') { paths = []; current = null; }
      else if (op === 'Tf') { const values = take(2); state.fontSize = Math.abs(finiteOperand(values[1]) || 0) || state.fontSize; }
      // Each text block starts at the origin; offsets follow the scale of its matrix.
      else if (op === 'BT') { state.textX = 0; state.textY = 0; state.textScale = 1; }
      else if (op === 'Td' || op === 'TD') {
        const [x, y] = take(2), scale = state.textScale || 1;
        state.textX += x * scale; state.textY += y * scale;
        if (op === 'TD') state.leading = -y;
      }
      else if (op === 'Tm') { const values = take(6); state.textX = values[4]; state.textY = values[5]; state.textScale = Math.hypot(values[2], values[3]) || 1; }
      else if (op === 'T*') state.textY -= (state.leading || state.fontSize * 1.2) * (state.textScale || 1);
      else if (op === 'Tj') showText(take(1)[0]);
      else if (op === 'TJ') { const array = operands.pop()?.value || []; showText(array.filter(item => item.type === 'string').map(item => item.value).join('')); }
      else if (op === "'") { state.textY -= (state.leading || state.fontSize * 1.2) * (state.textScale || 1); showText(take(1)[0]); }
      else if (['Do','sh','BI'].includes(op)) unsupported++;
    } finally { operands.length = 0; }
  }
  return { primitives, texts, supported, unsupported };
}

function bounds(points) {
  // Loops, not Math.min(...xs): a spread of a long path (>~100k points,
  // e.g. a plotted curve) exceeds the call stack.
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const point of points) {
    if (point.x < x0) x0 = point.x; if (point.x > x1) x1 = point.x;
    if (point.y < y0) y0 = point.y; if (point.y > y1) y1 = point.y;
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

function boundaryDistance(point, box) {
  if (point.x >= box.x && point.x <= box.x + box.w && point.y >= box.y && point.y <= box.y + box.h) {
    return Math.min(point.x - box.x, box.x + box.w - point.x, point.y - box.y, box.y + box.h - point.y);
  }
  return Math.hypot(Math.max(box.x - point.x, 0, point.x - box.x - box.w),
    Math.max(box.y - point.y, 0, point.y - box.y - box.h));
}

export async function pdfToDiagram(arrayBuffer, { origin = { x: 40, y: 40 }, pageGap = 50, maxInflateBytes } = {}) {
  // One budget for all content streams of the document: inflated bytes, and
  // decoded content in total (stored streams, and streams shared by pages).
  const contentLimit = maxInflateBytes ?? PDF_CONTENT_LIMIT_BYTES;
  const budget = inflateBudget(contentLimit);
  let contentBytes = 0, objectCount = 0;
  const bytes = new Uint8Array(arrayBuffer);
  if (!latin1(bytes.subarray(0, 8)).startsWith('%PDF-')) throw new Error(tr('Keine gültige PDF-Datei.'));
  const parsed = objectsFromPdf(bytes);
  const pages = parsed.objects.filter(object => /\/Type\s*\/Page\b/.test(object.source)
    && !/\/Type\s*\/Pages\b/.test(object.source)).sort((a, b) => a.offset - b.offset);
  if (!pages.length) throw new Error(tr('Die PDF-Datei enthält keine lesbaren Seiten.'));
  let cells = '', shapeCount = 0, edgeCount = 0, lineCount = 0, textCount = 0, supported = 0, unsupported = 0;
  let pageY = origin.y;
  for (let pageIndex = 0; pageIndex < pages.length; pageIndex++) {
    const page = pages[pageIndex], media = inheritedMediaBox(page, parsed.byId);
    const pageWidth = Math.abs(media[2] - media[0]), pageHeight = Math.abs(media[3] - media[1]);
    const refs = [];
    const array = page.source.match(/\/Contents\s*\[([^\]]+)\]/);
    if (array) for (const match of array[1].matchAll(/(?<!\d)(\d+)\s+\d+\s+R/g)) refs.push(match[1]);
    else {
      const ref = page.source.match(/\/Contents\s+(\d+)\s+\d+\s+R/); if (ref) refs.push(ref[1]);
    }
    let content = '';
    for (const ref of refs) {
      const object = parsed.byId.get(ref); if (!object) { unsupported++; continue; }
      let text;
      try {
        text = await streamText(object, budget);
      } catch (error) {
        if (error?.code === 'INFLATE_LIMIT') throw error;
        unsupported++;
        continue;
      }
      contentBytes += text.length;
      if (contentBytes > contentLimit) throw inflateLimitError(tr('Der PDF-Inhalt'), contentLimit);
      content += text + '\n';
    }
    const result = parseContent(content); supported += result.supported; unsupported += result.unsupported;
    objectCount += result.primitives.length + result.texts.length;
    if (objectCount > PDF_MAX_OBJECTS) {
      throw new Error(tr`Die PDF enthält mehr als ${PDF_MAX_OBJECTS.toLocaleString(currentLanguage().locale)} Vektorformen und Texte, zu viele für einen editierbaren Import. Bitte die Seite öffnen und über „Fenster / Tab aufnehmen“ übernehmen.`);
    }
    const toOutput = point => ({ x: origin.x + point.x - media[0], y: pageY + media[3] - point.y });
    const shapeRecords = [];
    const lineRecords = [];
    for (const primitive of result.primitives) {
      const points = primitive.points.map(toOutput);
      // NaN/overflowing operands (cm with strings, 1e308 coordinates) never
      // reach the XML as NaN/Infinity geometry.
      if (!points.every(finitePoint)) { unsupported++; supported--; continue; }
      const box = bounds(points);
      if (primitive.closed && primitive.fill !== 'none' && box.w >= 8 && box.h >= 8
          && box.w * box.h < pageWidth * pageHeight * 0.96) shapeRecords.push({ primitive, points, box, id: uid('pdf-shape'), labels: [] });
      else if (primitive.stroke !== 'none' && points.length >= 2) lineRecords.push({ primitive, points });
    }
    for (const text of result.texts) {
      const point = toOutput(text.point);
      if (!finitePoint(point)) { unsupported++; supported--; continue; }
      const textBox = { x: point.x, y: point.y - text.size, w: Math.max(12, text.text.length * text.size * 0.55), h: text.size * 1.3 };
      const owner = shapeRecords.filter(shape => textBox.x + textBox.w / 2 >= shape.box.x
        && textBox.x + textBox.w / 2 <= shape.box.x + shape.box.w
        && textBox.y + textBox.h / 2 >= shape.box.y && textBox.y + textBox.h / 2 <= shape.box.y + shape.box.h)
        .sort((a,b) => a.box.w * a.box.h - b.box.w * b.box.h)[0];
      if (owner) owner.labels.push(text);
      else {
        cells += vertexXml({ id: uid('pdf-text'), value: labelHtml(text.text),
          style: `text;html=1;whiteSpace=wrap;fillColor=none;strokeColor=none;fontColor=${text.fill || '#000000'};fontSize=${text.size};`,
          ...textBox });
      }
      textCount++;
    }
    for (const shape of shapeRecords) {
      const label = labelHtml(shape.labels.map(item => item.text).join('\n'));
      if (shape.primitive.rectangle) {
        cells += vertexXml({ id: shape.id, value: label,
          style: `rounded=0;whiteSpace=wrap;html=1;fillColor=${shape.primitive.fill};strokeColor=${shape.primitive.stroke};strokeWidth=${shape.primitive.width};`,
          ...shape.box });
      } else {
        const local = shape.points.map(point => ({ x: point.x - shape.box.x, y: point.y - shape.box.y }));
        cells += await stencilVertexXml({ id: shape.id, paths: [local], value: label,
          x: shape.box.x, y: shape.box.y, w: shape.box.w, h: shape.box.h,
          fill: shape.primitive.fill, stroke: shape.primitive.stroke, strokeWidth: shape.primitive.width });
      }
      shapeCount++;
    }
    for (const line of lineRecords) {
      const start = line.points[0], end = line.points.at(-1), tolerance = Math.max(10, line.primitive.width * 4);
      const nearest = point => shapeRecords.map(shape => ({ shape, distance: boundaryDistance(point, shape.box) }))
        .filter(item => item.distance <= tolerance).sort((a,b) => a.distance - b.distance)[0]?.shape || null;
      const source = nearest(start), target = nearest(end);
      cells += lineXml({ id: uid('pdf-line'),
        style: `edgeStyle=none;html=1;strokeColor=${line.primitive.stroke};strokeWidth=${line.primitive.width};endArrow=none;`
          + (line.primitive.dashed ? 'dashed=1;' : ''),
        x1: start.x, y1: start.y, x2: end.x, y2: end.y,
        points: line.points.slice(1, -1), source: source?.id, target: target?.id });
      if (source && target && source !== target) edgeCount++; else lineCount++;
    }
    pageY += pageHeight + pageGap;
  }
  const total = supported + unsupported;
  return {
    cells,
    stats: { pages: pages.length, shapes: shapeCount, edges: edgeCount, lines: lineCount, texts: textCount,
      unsupported, coverage: total ? supported / total : 0 },
    warnings: unsupported ? [tr`${unsupported} PDF-Inhalte benötigen Raster-Fallback oder eine vollständigere PDF-Engine.`] : [],
  };
}

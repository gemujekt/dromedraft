// Structure-preserving, fully local PowerPoint (.pptx) import.
// OOXML geometry, text, styles and connector bindings are read directly from
// the ZIP package. No slide rasterization, OCR or backend is involved.

import { uid, vertexXml, lineXml, labelHtml } from './mxutil.js';
import { openZip } from './zip.js';
import { tr } from './i18n.js';

const EMU_PER_POINT = 12700;
const SCHEME_COLORS = {
  dk1: '#000000', lt1: '#ffffff', dk2: '#1f2937', lt2: '#f3f4f6',
  accent1: '#4472c4', accent2: '#ed7d31', accent3: '#a5a5a5',
  accent4: '#ffc000', accent5: '#5b9bd5', accent6: '#70ad47',
  hlink: '#0563c1', folHlink: '#954f72',
};

function children(node, localName) {
  return [...(node?.children || [])].filter(child => child.localName === localName);
}

function child(node, localName) { return children(node, localName)[0] || null; }

function descendants(node, localName) {
  return node ? [...node.getElementsByTagNameNS('*', localName)] : [];
}

function descendant(node, localName) { return descendants(node, localName)[0] || null; }

function numberAttr(node, name, fallback = 0) {
  const value = Number(node?.getAttribute(name));
  return Number.isFinite(value) ? value : fallback;
}

function xmlDocument(text, label) {
  const doc = new DOMParser().parseFromString(String(text || ''), 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error(tr`${label} enthält ungültiges XML.`);
  return doc;
}

function rgbColor(node, fallback) {
  const srgb = descendant(node, 'srgbClr');
  if (srgb?.getAttribute('val')?.match(/^[0-9a-f]{6}$/i)) return `#${srgb.getAttribute('val').toLowerCase()}`;
  const scheme = descendant(node, 'schemeClr')?.getAttribute('val');
  return SCHEME_COLORS[scheme] || fallback;
}

function shapeStyle(spPr, preset, rotation) {
  const noFill = !!descendant(spPr, 'noFill');
  const fill = noFill ? 'none' : rgbColor(descendant(spPr, 'solidFill'), '#ffffff');
  const line = descendant(spPr, 'ln');
  const stroke = line && !descendant(line, 'noFill') ? rgbColor(line, '#666666') : 'none';
  const strokeWidth = line ? Math.max(0.5, numberAttr(line, 'w', 12700) / EMU_PER_POINT) : 1;
  const dash = descendant(line, 'prstDash')?.getAttribute('val');
  let primitive = 'rounded=0;';
  if (preset === 'roundRect') primitive = 'rounded=1;arcSize=12;';
  else if (['ellipse', 'arc', 'pie', 'donut'].includes(preset)) primitive = 'ellipse;';
  else if (preset === 'diamond') primitive = 'rhombus;';
  else if (preset === 'hexagon') primitive = 'shape=hexagon;perimeter=hexagonPerimeter2;';
  else if (preset === 'parallelogram') primitive = 'shape=parallelogram;perimeter=parallelogramPerimeter;';
  else if (preset === 'cloud') primitive = 'ellipse;sketch=0;';
  else if (preset === 'triangle') primitive = 'triangle;';
  return primitive + `whiteSpace=wrap;html=1;fillColor=${fill};strokeColor=${stroke};strokeWidth=${strokeWidth.toFixed(2)};`
    + (dash && dash !== 'solid' ? 'dashed=1;' : '')
    + (rotation ? `rotation=${rotation.toFixed(2)};` : '');
}

function textOf(node) {
  const body = descendant(node, 'txBody');
  if (!body) return '';
  return descendants(body, 'p').map(paragraph => descendants(paragraph, 't')
    .map(text => text.textContent || '').join('')).join('\n').trim();
}

function textStyle(node) {
  const body = descendant(node, 'txBody');
  const runProperties = descendant(body, 'rPr') || descendant(body, 'defRPr');
  const paragraphProperties = descendant(body, 'pPr');
  const size = numberAttr(runProperties, 'sz', 0) / 100;
  const bold = runProperties?.getAttribute('b') === '1';
  const italic = runProperties?.getAttribute('i') === '1';
  const align = { ctr: 'center', r: 'right', just: 'justify' }[paragraphProperties?.getAttribute('algn')] || 'left';
  const color = rgbColor(runProperties, null);
  return `align=${align};verticalAlign=middle;` + (size ? `fontSize=${size};` : '')
    + (bold ? 'fontStyle=1;' : '') + (italic ? 'fontStyle=2;' : '')
    + (color ? `fontColor=${color};` : '');
}

function xfrmOf(node, propertyName = 'spPr') {
  const properties = child(node, propertyName) || descendant(node, propertyName);
  const xfrm = child(properties, 'xfrm') || descendant(properties, 'xfrm');
  if (!xfrm) return null;
  const off = child(xfrm, 'off'), ext = child(xfrm, 'ext');
  if (!off || !ext) return null;
  return {
    x: numberAttr(off, 'x'), y: numberAttr(off, 'y'),
    w: numberAttr(ext, 'cx'), h: numberAttr(ext, 'cy'),
    rotation: numberAttr(xfrm, 'rot') / 60000,
    flipH: xfrm.getAttribute('flipH') === '1', flipV: xfrm.getAttribute('flipV') === '1',
  };
}

function identity(point) { return point; }

function mappedBox(transform, mapper, slideOffset) {
  const a = mapper({ x: transform.x, y: transform.y });
  const b = mapper({ x: transform.x + transform.w, y: transform.y + transform.h });
  return {
    x: slideOffset.x + Math.min(a.x, b.x) / EMU_PER_POINT,
    y: slideOffset.y + Math.min(a.y, b.y) / EMU_PER_POINT,
    w: Math.abs(b.x - a.x) / EMU_PER_POINT,
    h: Math.abs(b.y - a.y) / EMU_PER_POINT,
  };
}

function groupMapper(group, parentMapper) {
  const properties = child(group, 'grpSpPr');
  const xfrm = child(properties, 'xfrm') || descendant(properties, 'xfrm');
  if (!xfrm) return parentMapper;
  const off = child(xfrm, 'off'), ext = child(xfrm, 'ext');
  const childOff = child(xfrm, 'chOff'), childExt = child(xfrm, 'chExt');
  if (!off || !ext || !childOff || !childExt) return parentMapper;
  const ox = numberAttr(off, 'x'), oy = numberAttr(off, 'y');
  const sx = numberAttr(ext, 'cx', 1) / Math.max(1, numberAttr(childExt, 'cx', 1));
  const sy = numberAttr(ext, 'cy', 1) / Math.max(1, numberAttr(childExt, 'cy', 1));
  const cx = numberAttr(childOff, 'x'), cy = numberAttr(childOff, 'y');
  return point => parentMapper({ x: ox + (point.x - cx) * sx, y: oy + (point.y - cy) * sy });
}

function originalId(node) {
  return descendant(node, 'cNvPr')?.getAttribute('id') || null;
}

function collectTree(node, mapper, records) {
  for (const item of node?.children || []) {
    if (item.localName === 'sp') records.push({ kind: 'shape', node: item, mapper });
    else if (item.localName === 'cxnSp') records.push({ kind: 'connector', node: item, mapper });
    else if (item.localName === 'grpSp') collectTree(item, groupMapper(item, mapper), records);
    else if (['pic', 'graphicFrame'].includes(item.localName)) records.push({ kind: 'unsupported', node: item, mapper });
  }
}

function connectorEnds(node) {
  const properties = descendant(node, 'cNvCxnSpPr');
  return {
    start: child(properties, 'stCxn')?.getAttribute('id') || descendant(properties, 'stCxn')?.getAttribute('id') || null,
    end: child(properties, 'endCxn')?.getAttribute('id') || descendant(properties, 'endCxn')?.getAttribute('id') || null,
  };
}

export async function pptxToDiagram(arrayBuffer, { origin = { x: 40, y: 40 }, slideGap = 50, limits = {} } = {}) {
  // Lazy ZIP access: only presentation.xml and the slides are inflated,
  // within the archive's byte budget (media files are never unpacked).
  const zip = openZip(arrayBuffer, limits);
  const presentationText = await zip.text('ppt/presentation.xml');
  if (!presentationText) throw new Error(tr('Die Datei enthält keine PowerPoint-Präsentation.'));
  const presentation = xmlDocument(presentationText, 'presentation.xml');
  const slideSize = descendant(presentation, 'sldSz');
  const slideWidth = numberAttr(slideSize, 'cx', 12192000) / EMU_PER_POINT;
  const slideHeight = numberAttr(slideSize, 'cy', 6858000) / EMU_PER_POINT;
  const slideNames = zip.names.filter(name => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => Number(a.match(/\d+/)?.[0]) - Number(b.match(/\d+/)?.[0]));
  if (!slideNames.length) throw new Error(tr('Die Präsentation enthält keine Folien.'));

  let cells = '', shapeCount = 0, edgeCount = 0, textCount = 0, unsupported = 0;
  const warnings = [];
  for (let slideIndex = 0; slideIndex < slideNames.length; slideIndex++) {
    const slide = xmlDocument(await zip.text(slideNames[slideIndex]), slideNames[slideIndex]);
    const tree = descendant(slide, 'spTree');
    const records = [];
    collectTree(tree, identity, records);
    const slideOffset = { x: origin.x, y: origin.y + slideIndex * (slideHeight + slideGap) };
    const idMap = new Map();
    for (const record of records.filter(item => item.kind === 'shape')) {
      const transform = xfrmOf(record.node);
      if (!transform || transform.w <= 0 || transform.h <= 0) { unsupported++; continue; }
      const box = mappedBox(transform, record.mapper, slideOffset);
      const id = uid(`pptx-s${slideIndex + 1}`), sourceId = originalId(record.node);
      if (sourceId) idMap.set(sourceId, id);
      const spPr = child(record.node, 'spPr') || descendant(record.node, 'spPr');
      const preset = descendant(spPr, 'prstGeom')?.getAttribute('prst') || 'rect';
      const label = textOf(record.node);
      cells += vertexXml({
        id, value: labelHtml(label),
        style: shapeStyle(spPr, preset, transform.rotation) + textStyle(record.node),
        ...box,
      });
      shapeCount++; if (label) textCount++;
    }
    for (const record of records.filter(item => item.kind === 'connector')) {
      const transform = xfrmOf(record.node);
      if (!transform) { unsupported++; continue; }
      const box = mappedBox(transform, record.mapper, slideOffset);
      let start = { x: box.x, y: box.y }, end = { x: box.x + box.w, y: box.y + box.h };
      if (transform.flipH) [start.x, end.x] = [end.x, start.x];
      if (transform.flipV) [start.y, end.y] = [end.y, start.y];
      const line = descendant(child(record.node, 'spPr'), 'ln') || descendant(record.node, 'ln');
      const stroke = line && !descendant(line, 'noFill') ? rgbColor(line, '#666666') : '#666666';
      const strokeWidth = Math.max(0.5, numberAttr(line, 'w', 12700) / EMU_PER_POINT);
      const head = descendant(line, 'headEnd')?.getAttribute('type');
      const tail = descendant(line, 'tailEnd')?.getAttribute('type');
      const dash = descendant(line, 'prstDash')?.getAttribute('val');
      const ends = connectorEnds(record.node);
      const source = idMap.get(ends.start) || null, target = idMap.get(ends.end) || null;
      const label = textOf(record.node);
      const style = `edgeStyle=none;html=1;strokeColor=${stroke};strokeWidth=${strokeWidth.toFixed(2)};`
        + (dash && dash !== 'solid' ? 'dashed=1;' : '')
        + (head && head !== 'none' ? 'startArrow=classic;startFill=1;' : 'startArrow=none;')
        + (tail && tail !== 'none' ? 'endArrow=classic;endFill=1;' : 'endArrow=none;');
      cells += lineXml({ id: uid(`pptx-edge-s${slideIndex + 1}`), style,
        x1: start.x, y1: start.y, x2: end.x, y2: end.y, source, target });
      if (label) warnings.push(tr`Connector-Beschriftung „${label}“ wurde als Linienmetadatum erkannt.`);
      edgeCount++;
    }
    unsupported += records.filter(item => item.kind === 'unsupported').length;
  }
  const total = shapeCount + edgeCount + unsupported;
  return {
    cells,
    stats: {
      slides: slideNames.length, shapes: shapeCount, edges: edgeCount, texts: textCount,
      unsupported, coverage: total ? (shapeCount + edgeCount) / total : 0,
      slideWidth, slideHeight,
    },
    warnings,
  };
}

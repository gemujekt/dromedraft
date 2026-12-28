// mxutil.js: helpers for building, parsing and transforming draw.io (mxGraph) XML.
// Everything runs locally in the browser; compression uses the native
// CompressionStream/DecompressionStream APIs (no external libraries).

import { currentLanguage, tr } from './i18n.js';

let idCounter = 0;

/** Generate a collision-safe cell id. */
export function uid(prefix = 'n') {
  idCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${idCounter}-${Math.floor(Math.random() * 1e6).toString(36)}`;
}

/** Escape a string for use inside an XML attribute. */
export function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Plain text → label markup for html=1 cells: HTML-escaped, line breaks as
 * <br>. Imported text must never become markup (no <img> beacons, and
 * "Map<String>" must stay visible).
 */
export function labelHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\r\n?|\n/g, '<br>');
}

/**
 * Untrusted value → safe draw.io style value: strips the style separators
 * ";" and "=" plus control characters and caps the length, so a value can
 * never smuggle extra keys like "shape=image;image=https://…".
 */
export function styleValue(value, { maxLength = 120 } = {}) {
  return String(value ?? '')
    .replace(/[;=\u0000-\u001f\u007f-\u009f]/g, '')
    .trim()
    .slice(0, maxLength);
}

/**
 * Untrusted colour → '#rrggbb' / '#rrggbbaa' / 'none'. Accepts hex and
 * rgb()/rgba() forms only; everything else yields `fallback`.
 */
export function styleColor(value, fallback = 'none') {
  const input = String(value ?? '').trim().toLowerCase();
  if (input === 'none' || input === 'transparent') return 'none';
  const short = input.match(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/);
  if (short) return `#${short[1]}${short[1]}${short[2]}${short[2]}${short[3]}${short[3]}`;
  if (/^#(?:[0-9a-f]{6}|[0-9a-f]{8})$/.test(input)) return input;
  const rgb = input.match(/^rgba?\(\s*(\d{1,3}(?:\.\d+)?)\s*[, ]\s*(\d{1,3}(?:\.\d+)?)\s*[, ]\s*(\d{1,3}(?:\.\d+)?)\s*(?:[,/]\s*(\d*\.?\d+%?)\s*)?\)$/);
  if (rgb) {
    const alpha = rgb[4] == null ? 1 : rgb[4].endsWith('%') ? parseFloat(rgb[4]) / 100 : parseFloat(rgb[4]);
    if (alpha <= 0) return 'none';
    return '#' + rgb.slice(1, 4).map(part => Math.max(0, Math.min(255, Math.round(Number(part))))
      .toString(16).padStart(2, '0')).join('');
  }
  return fallback;
}

/**
 * Serialize async tasks: each task starts after the previous one settled.
 * A failing task rejects only its own promise and never blocks the chain.
 */
export function createSerialQueue(initial = Promise.resolve()) {
  let tail = Promise.resolve(initial).catch(() => {});
  return function enqueue(task) {
    const result = tail.then(() => task());
    tail = result.catch(() => {});
    return result;
  };
}

/**
 * Fit an image into a pixel budget (long edge and total pixels), keeping the
 * aspect ratio. Returns { width, height, scale } with scale <= 1.
 */
export function fitImageSize(width, height, { maxEdge = 8192, maxPixels = 40e6 } = {}) {
  const w = Math.max(1, Math.round(Number(width) || 1));
  const h = Math.max(1, Math.round(Number(height) || 1));
  const scale = Math.min(1, maxEdge / Math.max(w, h), Math.sqrt(maxPixels / (w * h)));
  if (scale >= 1) return { width: w, height: h, scale: 1 };
  const edge = Math.floor(maxEdge);
  let outW = Math.max(1, Math.min(edge, Math.round(w * scale)));
  let outH = Math.max(1, Math.min(edge, Math.round(h * scale)));
  if (outW * outH > maxPixels) {
    outW = Math.max(1, Math.floor(w * scale));
    outH = Math.max(1, Math.floor(h * scale));
  }
  return { width: outW, height: outH, scale };
}

/** An empty draw.io file (A4 landscape page). */
export function emptyMxFile() {
  return '<mxfile host="dromedraft" modified="" agent="dromedraft" version="1.0" type="embed">'
    + '<diagram id="page-1" name="Seite 1">'
    + '<mxGraphModel dx="1000" dy="700" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" '
    + 'arrows="1" fold="1" page="1" pageScale="1" pageWidth="1169" pageHeight="826" math="0" shadow="0">'
    + '<root><mxCell id="0"/><mxCell id="1" parent="0"/></root>'
    + '</mxGraphModel></diagram></mxfile>';
}

/** Build XML for a vertex cell. `value` may contain HTML markup (html=1 styles). */
export function vertexXml({ id, value = '', style, x, y, w, h, parent = '1' }) {
  return `<mxCell id="${esc(id)}" value="${esc(value)}" style="${esc(style)}" vertex="1" parent="${esc(parent)}">`
    + `<mxGeometry x="${round2(x)}" y="${round2(y)}" width="${round2(w)}" height="${round2(h)}" as="geometry"/>`
    + '</mxCell>';
}

/** Build XML for an edge cell between two cells (floating connection). */
export function edgeXml({ id, value = '', style, source, target, parent = '1', points = null, labelOffset = null }) {
  let geo = '<mxGeometry relative="1" as="geometry">';
  if (points && points.length) {
    geo += '<Array as="points">' + points.map(p => `<mxPoint x="${round2(p.x)}" y="${round2(p.y)}"/>`).join('') + '</Array>';
  }
  // Caption position relative to the middle of the connector.
  if (labelOffset) geo += `<mxPoint x="${round2(labelOffset.x)}" y="${round2(labelOffset.y)}" as="offset"/>`;
  geo += '</mxGeometry>';
  return `<mxCell id="${esc(id)}" value="${esc(value)}" style="${esc(style)}" edge="1" parent="${esc(parent)}" `
    + `source="${esc(source)}" target="${esc(target)}">` + geo + '</mxCell>';
}

/** Build XML for a free-floating line/edge with absolute endpoints (no attached cells). */
export function lineXml({ id, style, x1, y1, x2, y2, points = null, source = null, target = null }) {
  let geo = '<mxGeometry relative="1" as="geometry">'
    + `<mxPoint as="sourcePoint" x="${round2(x1)}" y="${round2(y1)}"/>`
    + `<mxPoint as="targetPoint" x="${round2(x2)}" y="${round2(y2)}"/>`;
  if (points && points.length) {
    geo += '<Array as="points">' + points.map(p => `<mxPoint x="${round2(p.x)}" y="${round2(p.y)}"/>`).join('') + '</Array>';
  }
  geo += '</mxGeometry>';
  const terminals = (source ? ` source="${esc(source)}"` : '')
    + (target ? ` target="${esc(target)}"` : '');
  return `<mxCell id="${esc(id)}" value="" style="${esc(style)}" edge="1" parent="1"${terminals}>`
    + geo + '</mxCell>';
}

/** Build XML for an image cell from a data URI. */
export function imageXml({ id, dataUri, x, y, w, h }) {
  // draw.io stores data URIs in styles without the ";base64" marker, because
  // ";" is the style separator. The editor understands this form natively.
  const styleUri = dataUri.replace(';base64,', ',');
  const style = 'shape=image;verticalLabelPosition=bottom;labelBackgroundColor=default;verticalAlign=top;'
    + 'aspect=fixed;imageAspect=0;image=' + styleUri + ';';
  return `<mxCell id="${esc(id)}" value="" style="${esc(style)}" vertex="1" parent="1">`
    + `<mxGeometry x="${round2(x)}" y="${round2(y)}" width="${round2(w)}" height="${round2(h)}" as="geometry"/>`
    + '</mxCell>';
}

/**
 * Build an editable draw.io custom-shape cell from one or more closed paths.
 *
 * `paths` are arrays of points in the local 0..w / 0..h coordinate system.
 * Multiple paths are intentionally placed into one stencil path so their
 * winding direction can describe holes (the same non-zero fill rule as SVG).
 * draw.io stores inline stencils as URI-encoded, raw-deflated base64.
 */
export async function stencilVertexXml({
  id, paths, value = '', x, y, w, h,
  fill = '#ffffff', stroke = 'none', strokeWidth = 1,
  parent = '1', aspect = 'variable', viewW = w, viewH = h,
}) {
  const usable = (paths || []).filter(path => path && path.length >= 3);
  if (!usable.length) throw new Error(tr('Custom-Shape benötigt mindestens einen geschlossenen Pfad.'));

  const coord = (n) => round2(Math.max(-100000, Math.min(100000, Number(n) || 0)));
  let pathXml = '<path>';
  for (const path of usable) {
    pathXml += `<move x="${coord(path[0].x)}" y="${coord(path[0].y)}"/>`;
    for (let i = 1; i < path.length; i++) {
      pathXml += `<line x="${coord(path[i].x)}" y="${coord(path[i].y)}"/>`;
    }
    pathXml += '<close/>';
  }
  pathXml += '</path>';

  const stencil = `<shape name="Traced region" w="${coord(viewW)}" h="${coord(viewH)}" aspect="${esc(aspect)}" strokewidth="inherit">`
    + `<background>${pathXml}</background><foreground><fillstroke/></foreground></shape>`;
  const compressed = await compressDiagram(stencil);
  const style = `shape=stencil(${compressed});whiteSpace=wrap;html=1;fillColor=${fill};strokeColor=${stroke};strokeWidth=${round2(strokeWidth)};`;
  return vertexXml({ id, value, style, x, y, w, h, parent });
}

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

// ---------------------------------------------------------------------------
// deflate helpers (draw.io compresses <diagram> payloads with raw deflate)
// ---------------------------------------------------------------------------

function bufToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function pipeThrough(bytes, TransformCtor, type) {
  const stream = new Blob([bytes]).stream().pipeThrough(new TransformCtor(type));
  return new Response(stream).arrayBuffer();
}

/** draw.io style compression: encodeURIComponent → raw deflate → base64. */
export async function compressDiagram(xml) {
  const data = new TextEncoder().encode(encodeURIComponent(xml));
  const buf = await pipeThrough(data, CompressionStream, 'deflate-raw');
  return bufToBase64(buf);
}

// Decompression budget: inflated output is counted chunk by chunk and the
// stream is cancelled as soon as it exceeds the budget, so a small crafted
// input (zip bomb: 10 MB → 10 GB) can never exhaust the tab's memory.
export const INFLATE_LIMIT_BYTES = 200 * 1024 * 1024;
const INFLATE_INPUT_SLICE = 16 * 1024;

/** Shared byte budget for several decompressions (one import, one file). */
export function inflateBudget(limit = INFLATE_LIMIT_BYTES) {
  return { limit, used: 0 };
}

function megabytes(bytes) {
  const mb = bytes / (1024 * 1024);
  return mb.toLocaleString(currentLanguage().locale, { useGrouping: false, maximumFractionDigits: mb >= 10 ? 0 : 1 });
}

export function inflateLimitError(label, limit) {
  const error = new Error(tr`${label} wäre entpackt größer als ${megabytes(limit)} MB. Der Import wurde abgebrochen.`);
  error.name = 'InflateLimitError';
  error.code = 'INFLATE_LIMIT';
  return error;
}

/**
 * Streaming inflate with a hard output limit. `format` is a
 * DecompressionStream format ('deflate-raw' | 'deflate' | 'gzip').
 */
export async function inflateLimited(bytes, format = 'deflate-raw', {
  maxBytes = INFLATE_LIMIT_BYTES, budget = null, label = tr('Der komprimierte Inhalt'),
} = {}) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error(tr('Dieser Browser kann komprimierte Inhalte nicht lokal entpacken.'));
  }
  const remaining = budget ? Math.max(0, budget.limit - budget.used) : Infinity;
  const cap = Math.min(maxBytes, remaining);
  const reportedLimit = remaining < maxBytes ? budget.limit : maxBytes;
  // Feed the input in small slices: DecompressionStream inflates a whole
  // input chunk at once, so one large chunk could expand to gigabytes
  // before the first read. 16 KB of deflate yields at most ~16.5 MB.
  const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let inputOffset = 0;
  const source = new ReadableStream({
    pull(controller) {
      if (inputOffset >= input.length) { controller.close(); return; }
      controller.enqueue(input.slice(inputOffset, inputOffset + INFLATE_INPUT_SLICE));
      inputOffset += INFLATE_INPUT_SLICE;
    },
  });
  const reader = source.pipeThrough(new DecompressionStream(format)).getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      reader.cancel().catch(() => {});
      throw inflateLimitError(label, reportedLimit);
    }
    chunks.push(value);
  }
  if (budget) budget.used += total;
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength; }
  return out;
}

/** Inverse of compressDiagram. Throws if input is not valid deflate data. */
export async function decompressDiagram(b64, { maxBytes = INFLATE_LIMIT_BYTES, budget = null } = {}) {
  const bytes = base64ToBytes(b64.replace(/\s+/g, ''));
  const buf = await inflateLimited(bytes, 'deflate-raw', { maxBytes, budget, label: tr('Das Diagramm') });
  return decodeURIComponent(new TextDecoder().decode(buf));
}

async function inflateZlib(bytes, { budget = null } = {}) {
  const buf = await inflateLimited(bytes, 'deflate', { budget, label: tr('Das eingebettete Diagramm') });
  return new TextDecoder().decode(buf);
}

// ---------------------------------------------------------------------------
// Parsing / normalizing draw.io files
// ---------------------------------------------------------------------------

export function parseXml(str) {
  const doc = new DOMParser().parseFromString(str, 'text/xml');
  if (doc.getElementsByTagName('parsererror').length) {
    throw new Error(tr('XML kann nicht gelesen werden.'));
  }
  return doc;
}

export function serializeXml(doc) {
  return new XMLSerializer().serializeToString(doc);
}

/**
 * Normalize any draw.io-ish XML string into a full <mxfile> string with
 * uncompressed <diagram> payloads. Accepts <mxfile>, <mxGraphModel> or
 * compressed diagram content.
 */
export async function normalizeToMxFile(xmlString) {
  const trimmed = xmlString.trim();
  let doc = parseXml(trimmed);
  const rootName = doc.documentElement.nodeName;

  if (rootName === 'mxGraphModel') {
    return '<mxfile host="dromedraft"><diagram id="page-1" name="Seite 1">'
      + serializeXml(doc.documentElement) + '</diagram></mxfile>';
  }
  if (rootName !== 'mxfile') throw new Error(tr('Die Datei enthält kein draw.io-Diagramm.'));

  const diagrams = Array.from(doc.getElementsByTagName('diagram'));
  if (!diagrams.length) throw new Error(tr('Die Datei enthält keine Diagrammseite.'));

  const budget = inflateBudget(); // all pages of one file share the limit
  for (const d of diagrams) {
    if (d.getElementsByTagName('mxGraphModel').length) continue; // already plain
    const text = (d.textContent || '').trim();
    if (!text) continue;
    const modelXml = await decompressDiagram(text, { budget });
    const modelDoc = parseXml(modelXml);
    d.textContent = '';
    d.appendChild(doc.importNode(modelDoc.documentElement, true));
  }
  return serializeXml(doc);
}

/** Return the first <mxGraphModel> element of a parsed mxfile document. */
export function firstModel(doc) {
  const model = doc.getElementsByTagName('mxGraphModel')[0];
  if (!model) throw new Error(tr('Die Datei enthält kein draw.io-Diagramm.'));
  return model;
}

/** Uncompressed <mxGraphModel> of the first page, e.g. for the clipboard. */
export async function firstModelXml(xmlString) {
  return serializeXml(firstModel(parseXml(await normalizeToMxFile(xmlString))));
}

/** True if the file has no user cells (only the two structural root cells). */
export async function isEmptyDiagram(xmlString) {
  try {
    const doc = parseXml(await normalizeToMxFile(xmlString));
    const root = firstModel(doc).getElementsByTagName('root')[0];
    return !root || root.children.length <= 2;
  } catch {
    return false;
  }
}

/** Bounding box of all positioned cells in the first page. Null if empty. */
export async function contentBounds(xmlString) {
  const doc = parseXml(await normalizeToMxFile(xmlString));
  const root = firstModel(doc).getElementsByTagName('root')[0];
  if (!root) return null;
  let b = null;
  const cells = Array.from(root.children);
  // Children of a group are positioned relative to it and lie inside of it.
  const placed = new Set(cells.filter(cell => cell.querySelector(':scope > mxGeometry')).map(cell => cell.getAttribute('id')));
  for (const cell of cells) {
    const geo = cell.querySelector(':scope > mxGeometry');
    if (!geo || geo.getAttribute('relative') === '1' || placed.has(cell.getAttribute('parent'))) continue;
    const x = parseFloat(geo.getAttribute('x'));
    const y = parseFloat(geo.getAttribute('y'));
    const w = parseFloat(geo.getAttribute('width')) || 0;
    const h = parseFloat(geo.getAttribute('height')) || 0;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (!b) b = { minX: x, minY: y, maxX: x + w, maxY: y + h };
    else {
      b.minX = Math.min(b.minX, x); b.minY = Math.min(b.minY, y);
      b.maxX = Math.max(b.maxX, x + w); b.maxY = Math.max(b.maxY, y + h);
    }
  }
  return b;
}

/**
 * Append a string of <mxCell> elements to the first page of an mxfile.
 * Returns the new mxfile XML string.
 */
export async function appendCells(mxfileXml, cellsXml) {
  const doc = parseXml(await normalizeToMxFile(mxfileXml));
  const root = firstModel(doc).getElementsByTagName('root')[0];
  const frag = parseXml('<cells>' + cellsXml + '</cells>');
  for (const cell of Array.from(frag.documentElement.children)) {
    root.appendChild(doc.importNode(cell, true));
  }
  return serializeXml(doc);
}

/**
 * Extract the user cells of the first page of `xmlString` (mxfile or
 * mxGraphModel) as a standalone cell-list string. Ids are remapped to fresh
 * ones to avoid collisions; top-level cells get parent="1".
 */
export async function cellsFromMxFile(xmlString) {
  const doc = parseXml(await normalizeToMxFile(xmlString));
  const root = firstModel(doc).getElementsByTagName('root')[0];
  const cells = Array.from(root.children).filter(c => c.getAttribute('id') !== '0' && c.getAttribute('id') !== '1');
  const idMap = new Map();
  for (const cell of cells) {
    const oldId = cell.getAttribute('id');
    if (oldId != null) idMap.set(oldId, uid('m'));
  }
  const out = [];
  for (const cell of cells) {
    const clone = cell.cloneNode(true);
    const oldId = clone.getAttribute('id');
    if (oldId != null && idMap.has(oldId)) clone.setAttribute('id', idMap.get(oldId));
    for (const attr of ['parent', 'source', 'target']) {
      const v = clone.getAttribute(attr);
      if (v != null && idMap.has(v)) clone.setAttribute(attr, idMap.get(v));
    }
    // Checked against the ORIGINAL parent id (the clone is already remapped).
    const parent = cell.getAttribute('parent');
    if (!parent || parent === '0' || !idMap.has(parent)) clone.setAttribute('parent', '1');
    out.push(new XMLSerializer().serializeToString(clone));
  }
  return out.join('');
}

/**
 * Wrap a flat cell-list string into a single movable draw.io group.
 * Children are re-parented onto the group and shifted to group-relative
 * coordinates. Pass `at` to place the group somewhere other than the
 * bounding box of its content. Returns a new cell-list string
 * (group first, then children); single cells are returned unchanged.
 */
export function groupCells(cellsXml, { at = null } = {}) {
  const doc = parseXml('<cells>' + cellsXml + '</cells>');
  const cells = Array.from(doc.documentElement.children);
  if (cells.length <= 1 && !at) return cellsXml;

  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  // Wrapped cells (<object>/<UserObject>) carry parent and geometry on their mxCell.
  const cellOf = (cell) => (cell.localName === 'mxCell' ? cell : cell.querySelector(':scope > mxCell') || cell);
  const geoOf = (cell) => cellOf(cell).querySelector(':scope > mxGeometry');
  // Only top-level cells are absolute; nested ones (children of a group or
  // container in the list) stay relative to their parent and are not moved.
  const ids = new Set(cells.map(cell => cell.getAttribute('id') || cellOf(cell).getAttribute('id')));
  const isTop = (cell) => {
    const parent = cellOf(cell).getAttribute('parent');
    return !parent || parent === '1' || !ids.has(parent);
  };
  // Positions along an edge and label offsets are relative and never shifted.
  const isRelative = geo => geo.getAttribute('relative') === '1';
  const absolutePoints = geo => Array.from(geo.getElementsByTagName('mxPoint')).filter(pt => pt.getAttribute('as') !== 'offset');
  for (const cell of cells) {
    const geo = isTop(cell) ? geoOf(cell) : null;
    if (!geo) continue;
    const x = parseFloat(geo.getAttribute('x'));
    const y = parseFloat(geo.getAttribute('y'));
    const w = parseFloat(geo.getAttribute('width')) || 0;
    const h = parseFloat(geo.getAttribute('height')) || 0;
    if (!isRelative(geo) && Number.isFinite(x) && Number.isFinite(y)) {
      minX = Math.min(minX, x); minY = Math.min(minY, y);
      maxX = Math.max(maxX, x + w); maxY = Math.max(maxY, y + h);
    }
    for (const pt of absolutePoints(geo)) {
      const px = parseFloat(pt.getAttribute('x'));
      const py = parseFloat(pt.getAttribute('y'));
      if (Number.isFinite(px) && Number.isFinite(py)) {
        minX = Math.min(minX, px); minY = Math.min(minY, py);
        maxX = Math.max(maxX, px); maxY = Math.max(maxY, py);
      }
    }
  }
  if (!Number.isFinite(minX)) return cellsXml;

  const gid = uid('grp');
  for (const cell of cells) {
    if (!isTop(cell)) continue;
    if (cellOf(cell).getAttribute('parent') === '1') cellOf(cell).setAttribute('parent', gid);
    const geo = geoOf(cell);
    if (!geo) continue;
    const x = parseFloat(geo.getAttribute('x'));
    const y = parseFloat(geo.getAttribute('y'));
    if (!isRelative(geo)) {
      if (Number.isFinite(x)) geo.setAttribute('x', String(round2(x - minX)));
      if (Number.isFinite(y)) geo.setAttribute('y', String(round2(y - minY)));
    }
    for (const pt of absolutePoints(geo)) {
      const px = parseFloat(pt.getAttribute('x'));
      const py = parseFloat(pt.getAttribute('y'));
      if (Number.isFinite(px)) pt.setAttribute('x', String(round2(px - minX)));
      if (Number.isFinite(py)) pt.setAttribute('y', String(round2(py - minY)));
    }
  }
  const gx = at ? at.x : minX;
  const gy = at ? at.y : minY;
  const groupXml = `<mxCell id="${esc(gid)}" value="" style="group" vertex="1" connectable="0" parent="1">`
    + `<mxGeometry x="${round2(gx)}" y="${round2(gy)}" width="${round2(maxX - minX)}" height="${round2(maxY - minY)}" as="geometry"/>`
    + '</mxCell>';
  const ser = new XMLSerializer();
  return groupXml + cells.map(c => ser.serializeToString(c)).join('');
}

// ---------------------------------------------------------------------------
// Extracting embedded draw.io XML from exported PNG / SVG files
// ---------------------------------------------------------------------------

/**
 * draw.io PNG exports embed the diagram XML in a tEXt/zTXt/iTXt chunk with
 * keyword "mxfile" or "mxGraphModel". Returns the XML string or null.
 */
export async function extractXmlFromPng(arrayBuffer) {
  const dv = new DataView(arrayBuffer);
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (dv.byteLength < 16) return null;
  for (let i = 0; i < 8; i++) if (dv.getUint8(i) !== sig[i]) return null;

  const bytes = new Uint8Array(arrayBuffer);
  const budget = inflateBudget();
  let off = 8;
  while (off + 12 <= dv.byteLength) {
    const len = dv.getUint32(off);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const dataStart = off + 8;
    if (dataStart + len > dv.byteLength) break;
    if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const data = bytes.subarray(dataStart, dataStart + len);
      const nul = data.indexOf(0);
      if (nul > 0) {
        const keyword = latin1(data.subarray(0, nul));
        if (keyword === 'mxfile' || keyword === 'mxGraphModel') {
          let value = null;
          try {
            if (type === 'tEXt') {
              value = latin1(data.subarray(nul + 1));
            } else if (type === 'zTXt') {
              value = await inflateZlib(data.subarray(nul + 2), { budget }); // skip compression method byte
            } else { // iTXt: compFlag(1) compMethod(1) lang\0 translated\0 text
              const compFlag = data[nul + 1];
              let p = nul + 3;
              while (p < data.length && data[p] !== 0) p++; p++;      // language tag
              while (p < data.length && data[p] !== 0) p++; p++;      // translated keyword
              const payload = data.subarray(p);
              value = compFlag === 1 ? await inflateZlib(payload, { budget }) : new TextDecoder().decode(payload);
            }
          } catch { value = null; }
          if (value) {
            try { value = decodeURIComponent(value); } catch { /* keep raw */ }
            if (value.includes('<mxfile') || value.includes('<mxGraphModel')) return value;
          }
        }
      }
    }
    if (type === 'IEND') break;
    off = dataStart + len + 4; // skip CRC
  }
  return null;
}

function latin1(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

let crcTable = null;
function crc32(bytes) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Embed draw.io XML into a PNG the way draw.io does it: a tEXt chunk with
 * keyword "mxfile" and the URI-encoded document (pure ASCII, so tEXt's
 * Latin-1 contract holds). Existing mxfile chunks are replaced; the result
 * round-trips through extractXmlFromPng and opens in draw.io as a diagram.
 */
export function embedXmlInPng(arrayBuffer, xml) {
  const bytes = new Uint8Array(arrayBuffer);
  const dv = new DataView(arrayBuffer);
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (bytes.length < 16 || sig.some((value, i) => bytes[i] !== value)) throw new Error(tr('Keine PNG-Datei.'));
  const payload = new TextEncoder().encode('mxfile\0' + encodeURIComponent(xml));
  const chunk = new Uint8Array(12 + payload.length);
  const chunkView = new DataView(chunk.buffer);
  chunkView.setUint32(0, payload.length);
  chunk.set([0x74, 0x45, 0x58, 0x74], 4); // "tEXt"
  chunk.set(payload, 8);
  chunkView.setUint32(8 + payload.length, crc32(chunk.subarray(4, 8 + payload.length)));
  const parts = [bytes.subarray(0, 8)];
  let off = 8;
  let inserted = false;
  while (off + 12 <= bytes.length) {
    const len = dv.getUint32(off);
    const type = String.fromCharCode(bytes[off + 4], bytes[off + 5], bytes[off + 6], bytes[off + 7]);
    const end = off + 12 + len;
    if (end > bytes.length) throw new Error(tr('PNG-Datei ist beschädigt.'));
    const data = bytes.subarray(off + 8, off + 8 + len);
    const nul = data.indexOf(0);
    const keyword = nul > 0 ? latin1(data.subarray(0, nul)) : '';
    const isDiagramText = /^(tEXt|zTXt|iTXt)$/.test(type) && (keyword === 'mxfile' || keyword === 'mxGraphModel');
    if (type === 'IEND' && !inserted) { parts.push(chunk); inserted = true; }
    if (!isDiagramText) parts.push(bytes.subarray(off, end));
    off = end;
    if (type === 'IEND') break;
  }
  if (!inserted) throw new Error(tr('PNG-Datei ohne Abschluss-Chunk.'));
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out.buffer;
}

/**
 * draw.io SVG exports carry the diagram in the root element's "content"
 * attribute. Returns the XML string or null.
 */
export function extractXmlFromSvg(svgText) {
  try {
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    const content = doc.documentElement && doc.documentElement.getAttribute('content');
    if (content && (content.includes('<mxfile') || content.includes('<mxGraphModel'))) return content;
  } catch { /* not an svg */ }
  return null;
}

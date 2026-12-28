// Safe, local HTML/DOM source import. The document is rendered without script
// execution or network access, then CSS boxes and explicit data relationships
// are translated into editable draw.io cells.

import { uid, vertexXml, edgeXml, labelHtml } from './mxutil.js';
import { svgToDiagram } from './svg2diagram.js';
import { tr } from './i18n.js';

function colorToHex(value, fallback = 'none') {
  const match = String(value || '').match(/rgba?\(\s*(\d+(?:\.\d+)?)\D+(\d+(?:\.\d+)?)\D+(\d+(?:\.\d+)?)(?:\D+([\d.]+))?/i);
  if (!match || (match[4] != null && Number(match[4]) < 0.04)) return fallback;
  return '#' + [match[1], match[2], match[3]].map(component =>
    Math.max(0, Math.min(255, Math.round(Number(component)))).toString(16).padStart(2, '0')).join('');
}

function normalizedText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function safeHtmlSource(html) {
  const doc = new DOMParser().parseFromString(String(html || ''), 'text/html');
  doc.querySelectorAll('script,iframe,frame,object,embed,applet,form,link[rel="preload"],link[rel="modulepreload"]')
    .forEach(node => node.remove());
  doc.querySelectorAll('link[href]').forEach(node => node.remove());
  doc.querySelectorAll('[src],[href]').forEach(node => {
    for (const attribute of ['src', 'href']) {
      const value = node.getAttribute(attribute);
      if (value && !/^(?:data:|blob:|#)/i.test(value)) node.removeAttribute(attribute);
    }
  });
  doc.querySelectorAll('*').forEach(node => {
    for (const attribute of [...node.attributes]) {
      if (/^on/i.test(attribute.name)) node.removeAttribute(attribute.name);
    }
  });
  const csp = doc.createElement('meta');
  csp.httpEquiv = 'Content-Security-Policy';
  csp.content = "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:";
  doc.head.prepend(csp);
  return '<!doctype html>' + doc.documentElement.outerHTML;
}

function directMeaningfulText(element) {
  const own = [...element.childNodes].filter(node => node.nodeType === Node.TEXT_NODE)
    .map(node => node.textContent).join(' ');
  return normalizedText(own);
}

function shapeStyle(style) {
  const fill = colorToHex(style.backgroundColor, 'none');
  const borderWidths = [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth]
    .map(value => parseFloat(value) || 0);
  const borderWidth = Math.max(...borderWidths);
  const stroke = borderWidth > 0 && style.borderTopStyle !== 'none'
    ? colorToHex(style.borderTopColor, '#666666') : 'none';
  const radius = Math.max(parseFloat(style.borderTopLeftRadius) || 0,
    parseFloat(style.borderTopRightRadius) || 0, parseFloat(style.borderBottomLeftRadius) || 0,
    parseFloat(style.borderBottomRightRadius) || 0);
  const dashed = [style.borderTopStyle, style.borderRightStyle, style.borderBottomStyle, style.borderLeftStyle]
    .some(value => value === 'dashed' || value === 'dotted');
  return `${radius > 0 ? 'rounded=1;' : 'rounded=0;'}whiteSpace=wrap;html=1;`
    + `fillColor=${fill};strokeColor=${stroke};strokeWidth=${Math.max(1, borderWidth).toFixed(2)};`
    + (dashed ? 'dashed=1;' : '')
    + `fontColor=${colorToHex(style.color, '#1a1a1a')};fontSize=${Math.max(8, parseFloat(style.fontSize) || 12).toFixed(1)};`
    + (Number(style.fontWeight) >= 600 || style.fontWeight === 'bold' ? 'fontStyle=1;' : '')
    + ({ center: 'center', right: 'right', justify: 'justify' }[style.textAlign] ? `align=${style.textAlign};` : 'align=left;');
}

function textStyle(style) {
  return `text;html=1;whiteSpace=wrap;strokeColor=none;fillColor=none;verticalAlign=middle;`
    + `fontColor=${colorToHex(style.color, '#1a1a1a')};fontSize=${Math.max(8, parseFloat(style.fontSize) || 12).toFixed(1)};`
    + (Number(style.fontWeight) >= 600 || style.fontWeight === 'bold' ? 'fontStyle=1;' : '')
    + `align=${['center', 'right', 'justify'].includes(style.textAlign) ? style.textAlign : 'left'};`;
}

function visuallyDistinct(element, style) {
  const fill = colorToHex(style.backgroundColor, 'none');
  const parentStyle = element.parentElement
    ? element.ownerDocument.defaultView.getComputedStyle(element.parentElement) : null;
  const parentFill = parentStyle ? colorToHex(parentStyle.backgroundColor, 'none') : 'none';
  const border = [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth]
    .some(value => (parseFloat(value) || 0) > 0);
  const shadow = style.boxShadow && style.boxShadow !== 'none';
  return element.hasAttribute('data-diagram-shape') || border || shadow || (fill !== 'none' && fill !== parentFill);
}

export async function htmlToDiagram(html, {
  origin = { x: 40, y: 40 }, viewport = { width: 1440, height: 900 },
} = {}) {
  if (typeof document === 'undefined') throw new Error(tr('HTML-Import benötigt eine Browser-DOM.'));
  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-same-origin');
  iframe.setAttribute('aria-hidden', 'true');
  Object.assign(iframe.style, {
    position: 'fixed', left: '-10000px', top: '0', width: `${viewport.width}px`, height: `${viewport.height}px`,
    visibility: 'hidden', pointerEvents: 'none', border: '0',
  });
  document.body.appendChild(iframe);
  try {
    const loaded = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(tr('HTML-Layout konnte nicht geladen werden.'))), 5000);
      iframe.addEventListener('load', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    iframe.srcdoc = safeHtmlSource(html);
    await loaded;
    const doc = iframe.contentDocument;
    if (!doc?.body) throw new Error(tr('HTML-Dokument konnte nicht isoliert gerendert werden.'));
    const bodyRect = doc.body.getBoundingClientRect();
    const visible = [...doc.body.querySelectorAll('*')].filter(element => {
      if (element.closest('svg') || ['STYLE', 'META', 'TITLE', 'NOSCRIPT', 'TEMPLATE'].includes(element.tagName)) return false;
      const style = iframe.contentWindow.getComputedStyle(element), rect = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) > 0.02
        && rect.width >= 6 && rect.height >= 6;
    });
    // Positioned content does not stretch the body: then the scroll area counts.
    const root = doc.documentElement;
    const pageArea = Math.max(1, bodyRect.height >= 14 ? bodyRect.width * bodyRect.height : root.scrollWidth * root.scrollHeight);
    const shapeElements = visible.filter(element => {
      const style = iframe.contentWindow.getComputedStyle(element), rect = element.getBoundingClientRect();
      return rect.width >= 20 && rect.height >= 14 && rect.width * rect.height < pageArea * 0.94
        && visuallyDistinct(element, style);
    });
    const generatedIds = new Map();
    let cells = '', shapeCount = 0, textCount = 0, edgeCount = 0;
    const records = shapeElements.map(element => {
      const rect = element.getBoundingClientRect(), style = iframe.contentWindow.getComputedStyle(element);
      const id = uid('html'), sourceId = element.getAttribute('data-diagram-id') || element.id || null;
      if (sourceId) generatedIds.set(sourceId, id);
      return { element, rect, style, id };
    });
    for (const record of records) {
      const hasChildShape = records.some(other => other !== record && record.element.contains(other.element));
      const label = normalizedText(hasChildShape ? directMeaningfulText(record.element) : record.element.innerText);
      cells += vertexXml({
        id: record.id, value: labelHtml(label),
        style: shapeStyle(record.style),
        x: origin.x + record.rect.left - bodyRect.left,
        y: origin.y + record.rect.top - bodyRect.top,
        w: record.rect.width, h: record.rect.height,
      });
      shapeCount++; if (label) textCount++;
    }
    const coveredText = new Set(records.flatMap(record => [...record.element.querySelectorAll('*'), record.element]));
    for (const element of visible) {
      if (coveredText.has(element) || element.children.length || visuallyDistinct(element, iframe.contentWindow.getComputedStyle(element))) continue;
      const label = normalizedText(element.innerText); if (!label) continue;
      const rect = element.getBoundingClientRect(), style = iframe.contentWindow.getComputedStyle(element);
      cells += vertexXml({ id: uid('html-text'), value: labelHtml(label), style: textStyle(style),
        x: origin.x + rect.left - bodyRect.left, y: origin.y + rect.top - bodyRect.top,
        w: rect.width, h: Math.max(16, rect.height) });
      textCount++;
    }
    for (const element of visible.filter(item => item.hasAttribute('data-diagram-source')
      && item.hasAttribute('data-diagram-target'))) {
      const source = generatedIds.get(element.getAttribute('data-diagram-source'));
      const target = generatedIds.get(element.getAttribute('data-diagram-target'));
      if (!source || !target || source === target) continue;
      cells += edgeXml({ id: uid('html-edge'), value: labelHtml(element.getAttribute('data-diagram-label') || ''),
        style: 'edgeStyle=orthogonalEdgeStyle;rounded=1;html=1;endArrow=classic;endFill=1;', source, target });
      edgeCount++;
    }
    let svgCount = 0, unsupportedSvg = 0;
    for (const svg of doc.body.querySelectorAll('svg')) {
      try {
        const rect = svg.getBoundingClientRect();
        const result = await svgToDiagram(svg.outerHTML, {
          origin: { x: origin.x + rect.left - bodyRect.left, y: origin.y + rect.top - bodyRect.top },
        });
        cells += result.cells; svgCount++;
        shapeCount += result.stats.shapes; textCount += result.stats.texts; edgeCount += result.stats.edges;
        unsupportedSvg += result.unsupported.length;
      } catch { unsupportedSvg++; }
    }
    return {
      cells,
      stats: {
        shapes: shapeCount, edges: edgeCount, texts: textCount, svgs: svgCount,
        unsupported: unsupportedSvg,
        coverage: shapeCount + edgeCount + textCount ? 1 : 0,
        viewport: { width: Math.max(bodyRect.width, viewport.width), height: Math.max(bodyRect.height, viewport.height) },
      },
      security: { scriptsExecuted: false, networkAllowed: false },
    };
  } finally {
    iframe.remove();
  }
}

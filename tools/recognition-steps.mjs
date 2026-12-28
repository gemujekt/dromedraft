// The steps of the recognition as SVG pictures, drawn over the built-in
// example from what the recognition really returns. Used for the manual and
// the README.

export const STEP_STYLE = `
.step-pic .t { fill: rgba(124, 58, 237, 0.10); stroke: #7c3aed; stroke-width: 2.5; }
.step-pic .r { stroke-dasharray: 7 5; }
.step-pic .s { fill: rgba(37, 99, 235, 0.07); stroke: #2563eb; stroke-width: 3.5; }
.step-pic .e { fill: none; stroke: #15803d; stroke-width: 5; stroke-linejoin: round; }
.step-pic .d { fill: #15803d; }
.step-pic .c { fill: #14532d; }
.step-pic .n { fill: #fff; font: 600 19px system-ui, sans-serif; text-anchor: middle; dominant-baseline: central; }
`.replace(/\n/g, '');

const TITLES = {
  de: ['Das Beispielbild als Vorlage', 'Gelesene Texte: durchgezogen im ganzen Bild gelesen, gestrichelt erst in der vergrößerten Form', 'Gefundene Formen mit blauem Umriss',
    'Verfolgte Verbindungen in Grün mit Start, Ziel und Richtung', 'Das Ergebnis mit der Sicherheit je Form'],
  en: ['The example image as the original', 'Texts that were read: solid in the whole image, dashed only in the enlarged shape', 'Shapes that were found, with a blue outline',
    'Traced connections in green with start, target and direction', 'The result with the confidence of every shape'],
};

/** page: the opened application. Returns [{ title, svg }]. */
export async function recognitionSteps(page, language = 'de') {
  const titles = TITLES[language];
  const data = await page.evaluate(`(async () => {
    const [{ recognize }, { renderDiagram }, { appendCells, emptyMxFile }] = await Promise.all(
      ['ocr', 'diagram-view', 'mxutil'].map(name => import('./js/' + name + '.js')));
    const canvas = App.demoDiagramCanvas(), size = { w: canvas.width, h: canvas.height };
    const read = await recognize(canvas);
    const result = await App.imageToShapes(canvas, { ocr: recognize, origin: { x: 0, y: 0 } });
    // Words of the first pass, then the captions read inside their shapes.
    const labels = result.scene.objects.map(o => String(o.label || '')).filter(Boolean);
    const words = read.words.map(({ text, bbox }) => ({ text: text.trim(), x: bbox.x0, y: bbox.y0, x1: bbox.x1, y1: bbox.y1 }));
    const texts = [];
    for (const label of new Set(labels)) { // a label of several words gets one frame
      const parts = label.split(' '), first = words.findIndex((_, i) => parts.every((part, n) => words[i + n]?.text === part));
      if (first < 0) continue;
      const own = words.slice(first, first + parts.length);
      texts.push({ text: label, x: Math.min(...own.map(w => w.x)), y: Math.min(...own.map(w => w.y)), x1: Math.max(...own.map(w => w.x1)), y1: Math.max(...own.map(w => w.y1)) });
    }
    const pen = document.createElement('canvas').getContext('2d'); pen.font = App.demo.font;
    for (const node of App.demo.nodes) {
      if (texts.some(({ text }) => text === node.text) || !labels.includes(node.text)) continue;
      const half = pen.measureText(node.text).width / 2, x = node.x + node.w / 2, y = node.y + node.h / 2;
      texts.push({ text: node.text, x: x - half, y: y - 9, x1: x + half, y1: y + 9, again: true });
    }
    const box = b => b && { x: b.x, y: b.y, w: b.w, h: b.h };
    const { svg } = await renderDiagram(await appendCells(emptyMxFile(), result.cells), document.createElement('div'), null,
      { viewBox: { x: 0, y: 0, ...size, pad: 0 } });
    return {
      size, picture: canvas.toDataURL('image/webp', 0.9),
      words: texts,
      shapes: result.scene.objects.filter(o => o.role === 'shape').map(o => ({ ...box(o.sourceBox), confidence: o.confidence })),
      edges: result.scene.objects.filter(o => o.role === 'edge').map(o => o.outputPath),
      result: svg.innerHTML,
    };
  })()`);
  const { w, h } = data.size;
  const picture = opacity => `<use href="#example-picture"${opacity < 1 ? ` opacity="${opacity}"` : ''}/>`;
  const frame = (index, content) => ({
    title: titles[index],
    svg: `<svg class="ill step-pic" viewBox="0 0 ${w} ${h}" role="img" aria-label="${titles[index]}">${content}</svg>`,
  });
  const round = value => Math.round(value * 10) / 10;
  const outline = (kind, b, grow = 0) => `<rect class="${kind}" x="${round(b.x - grow)}" y="${round(b.y - grow)}" width="${round(b.w + 2 * grow)}" height="${round(b.h + 2 * grow)}" rx="4"/>`;
  const head = ([px, py], [x, y]) => {
    const angle = Math.atan2(y - py, x - px), at = (along, across) => `${round(x + Math.cos(angle) * along - Math.sin(angle) * across)} ${round(y + Math.sin(angle) * along + Math.cos(angle) * across)}`;
    return `<path class="d" d="M${at(2, 0)}L${at(-22, 11)}L${at(-22, -11)}z"/>`;
  };
  return [
    frame(0, `<defs><image id="example-picture" href="${data.picture}" width="${w}" height="${h}"/></defs>${picture(1)}`),
    frame(1, picture(0.55) + data.words.map(word => outline(word.again ? 't r' : 't', { x: word.x, y: word.y, w: word.x1 - word.x, h: word.y1 - word.y }, 5)).join('')),
    frame(2, picture(0.55) + data.shapes.map(shape => outline('s', shape)).join('')),
    frame(3, picture(0.4) + data.edges.map(path => {
      const points = path.map(point => [round(point.x), round(point.y)]);
      return `<polyline class="e" points="${points.map(point => point.join(',')).join(' ')}"/><circle class="d" cx="${points[0][0]}" cy="${points[0][1]}" r="8"/>${head(points.at(-2), points.at(-1))}`;
    }).join('')),
    frame(4, data.result + data.shapes.map(shape => `<g transform="translate(${round(shape.x + shape.w - 34)} ${round(shape.y)})"><rect class="c" x="-30" y="-15" width="60" height="30" rx="15"/><text class="n">${Math.round(shape.confidence * 100)}${language === 'en' ? '%' : ' %'}</text></g>`).join('')),
  ];
}

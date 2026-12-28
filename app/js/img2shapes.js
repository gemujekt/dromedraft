// img2shapes.js: heuristic, fully local conversion of a raster image
// (screenshot of a diagram or web page) into editable draw.io cells.
//
// Two segmentation channels feed the shape list:
//
//   Channel 1 (stroke graphics): color distance to the page background +
//   Otsu threshold → connected components. Hole-based extraction turns every
//   big enclosed interior into a shape (rect/ellipse/rhombus via diagonal ray
//   probing); pixels left over after carving the shapes out (arrows docking
//   onto boxes) are re-segmented into connectors. Filled bodies are isolated
//   with an erosion core (integral image) so docked lines split off cleanly.
//
//   Channel 2 (flat surfaces): region growing over the full image with a
//   running-mean color tolerance. This finds cards, buttons and panels that
//   barely differ from the background (light UI, dark mode) which a global
//   threshold can never see. Regions that duplicate channel-1 shapes are
//   dropped via bbox IoU.
//
// On top of that: corner-radius measurement (rounded rectangles), dashed-line
// reconstruction (collinear chaining of small segments), arrow-head detection,
// endpoint snapping to shapes, colors from the source pixels and OCR labels.

import { uid, vertexXml, edgeXml, lineXml, stencilVertexXml } from './mxutil.js';
import { refineLayout, mergeTextBlocks } from './refine.js';
import { assessRecognition, buildStructureHypotheses, readingConfidence } from './recognition-model.js';
import { createEvidenceGraph, evidenceSummary } from './recognition/evidence.js';
import { buildStrokeGraph } from './recognition/stroke-graph.js';
import { reconstructEvidence } from './recognition/reconstruct.js';
import { solveConnectorTopology } from './recognition/connectors.js';
import { classifyLineEnds, arrowDirection, arrowStyle } from './recognition/arrowheads.js';
import { shapeTextRegion, glyphEvidence, glyphCoverage, wordCoverage, prepareOcrCrop, chooseShapeReading, textPlausibility } from './recognition/shape-ocr.js';
import { analyzeStrokeComponent, orthogonalizeRoute, turnDensity } from './recognition/skeleton.js';
import { detectGlyphRuns } from './recognition/glyphs.js';
import { traceConnectors, findRouteCaptions } from './recognition/tracer.js';
import { normalizeCaptureFrame, removeGrid } from './recognition/capture-frame.js';
import { probeNode } from './recognition/node-probe.js';
import { letterColour, lineInk, settleLines } from './recognition/strokes.js';
import { detailOf, scaledCanvas, scalePixels } from './recognition/resample.js';
import { peelScene, insideSymbol, isLooseArrowHead, withoutRules } from './recognition/symbols.js';
import { tr } from './i18n.js';

export async function imageToShapes(sourceCanvas, {
  ocr = null,            // async (canvas) => {words:[], lines:[]} | null
  origin = { x: 40, y: 40 },
  maxWorkDim = 1400,
  maxOutputDim = 1600,
  mode = 'full',         // 'full' → shapes+lines+texts, 'text' → formatted text only
  pixelRatio = 1,        // capture device pixel ratio; normalizes Retina input to 1x
  profile = 'faithful',  // review policy only; recognition itself stays reference-agnostic
  onProgress = null,     // ({ phase, value }) => void
  signal = null,
} = {}) {
  const progress = (phase, value) => {
    if (signal?.aborted) {
      const err = new Error(tr('Analyse abgebrochen.'));
      err.name = 'AbortError';
      throw err;
    }
    if (onProgress) onProgress({ phase, value });
  };
  progress('Preparation', 0.02);
  const srcW = sourceCanvas.width, srcH = sourceCanvas.height;
  if (!srcW || !srcH) throw new Error(tr('Leeres Bild.'));

  // --- working copy ---------------------------------------------------------
  // All feature thresholds (stroke widths, text heights, dash sizes) are
  // calibrated for 1x screenshots; a known device pixel ratio scales the
  // working copy back to point size so they stay valid on Retina captures.
  const dpiScale = 1 / Math.max(1, pixelRatio);
  const workScale = Math.min(dpiScale, maxWorkDim / Math.max(srcW, srcH));
  const W = Math.max(1, Math.round(srcW * workScale));
  const H = Math.max(1, Math.round(srcH * workScale));
  const work = document.createElement('canvas');
  work.width = W; work.height = H;
  const ctx = work.getContext('2d', { willReadFrequently: true });
  let original = null;
  if (W === srcW && H === srcH) ctx.drawImage(sourceCanvas, 0, 0);
  else {
    original = sourceCanvas.getContext('2d').getImageData(0, 0, srcW, srcH).data;
    ctx.putImageData(new ImageData(scalePixels(original, srcW, srcH, W, H), W, H), 0, 0);
  }
  const img = ctx.getImageData(0, 0, W, H);
  const px = img.data;
  const N = W * H;
  const untouched = original && srcW >= W * 1.15 ? px.slice() : null;
  const captureFrame = normalizeCaptureFrame(px, W, H);
  const grid = removeGrid(px, W, H);
  const uncut = mode === 'full' && !captureFrame && !grid.count ? px.slice() : null;
  // Pictograms and dashed frames are cut out first and return as finished
  // objects; what remains is lettering, plain nodes and connectors.
  const peeled = mode !== 'full' ? null : peelScene(px, W, H);
  const cutOut = !!peeled && peeled.symbols.length + peeled.frames.length + peeled.ellipses.length > 0;
  if (captureFrame || grid.count || cutOut) ctx.putImageData(img, 0, 0); // OCR crops read the canvas
  // Small letters lose detail in the working copy. Where the capture has more
  // pixels, they are read from there, without the parts cut out here.
  // Colours are measured where nothing has been painted over yet.
  const genuine = !cutOut || !uncut ? null
    : untouched ? { px: original.slice(), W: srcW, H: srcH, kx: srcW / W, ky: srcH / H } : { px: uncut, W, H, kx: 1, ky: 1 };
  const fine = untouched ? detailOf(original, srcW, srcH, untouched, px, W, H) : null;
  const cutout = (box, w, h) => (fine ? fine.view(box, w, h) : scaledCanvas(work, w, h, box));
  progress('Preprocessing', 0.08);

  // output coordinate transform: work px → draw.io units
  const outputScale = Math.min(dpiScale, maxOutputDim / Math.max(srcW, srcH));
  const f = outputScale / workScale;
  const tx = (x) => origin.x + x * f;
  const ty = (y) => origin.y + y * f;

  // --- channel 1: background distance mask ---------------------------------
  const textPx = withoutRules(px, W, H, peeled?.textHeight);
  const bg = estimateBackground(px, W, H);
  // Soft edges make the outermost pixels translucent; the page itself decides
  // whether the picture is opaque.
  if ((bg[3] ?? 255) < 245) {
    const alphas = [];
    for (let i = 0; i < N; i += Math.max(1, Math.floor(N / 4000))) alphas.push(px[i * 4 + 3]);
    if (median(alphas) >= 250) bg[3] = 255;
  }
  const score = new Uint8Array(N);
  for (let i = 0, p = 0; i < N; i++, p += 4) {
    const d = Math.abs(px[p] - bg[0]) + Math.abs(px[p + 1] - bg[1]) + Math.abs(px[p + 2] - bg[2]);
    score[i] = d > 765 ? 255 : (d / 3) | 0;
  }
  const T = Math.max(24, Math.min(48, otsu(score)));
  const fg = new Uint8Array(N);
  for (let i = 0; i < N; i++) if (score[i] >= T) fg[i] = 1;

  // Integral image over fg → O(1) "is this window fully foreground" checks,
  // used for erosion-based core extraction of filled shapes.
  const IW = W + 1;
  const integ = new Uint32Array(IW * (H + 1));
  for (let y = 0; y < H; y++) {
    let rowSum = 0;
    for (let x = 0; x < W; x++) {
      rowSum += fg[y * W + x];
      integ[(y + 1) * IW + (x + 1)] = integ[y * IW + (x + 1)] + rowSum;
    }
  }
  const windowFull = (x, y, r) => {
    const x0 = x - r, y0 = y - r, x1 = x + r, y1 = y + r;
    if (x0 < 0 || y0 < 0 || x1 >= W || y1 >= H) return false;
    const s = integ[(y1 + 1) * IW + (x1 + 1)] - integ[y0 * IW + (x1 + 1)]
            - integ[(y1 + 1) * IW + x0] + integ[y0 * IW + x0];
    return s === (2 * r + 1) * (2 * r + 1);
  };
  const fgSumInBox = (b) => integ[(b.y1 + 1) * IW + (b.x1 + 1)] - integ[b.y0 * IW + (b.x1 + 1)]
    - integ[(b.y1 + 1) * IW + b.x0] + integ[b.y0 * IW + b.x0];

  // --- channel 1: connected components --------------------------------------
  const { labels, comps } = connectedComponents(fg, W, H);
  // Photographic/noisy input can explode into tens of thousands of specks;
  // keep the largest components so the analysis stays fast and clean.
  if (comps.length > 4000) {
    comps.sort((a, b) => b.area - a.area);
    comps.length = 4000;
  }
  progress('Recognizing components', 0.20);

  // --- tuning constants -----------------------------------------------------
  const minShape = Math.max(10, Math.round(Math.min(W, H) * 0.012));
  const noiseArea = 25;
  const smallH = Math.max(20, H * 0.03);
  const textHMax = Math.max(28, H * 0.045); // max height of a text line
  const lineThicknessMax = Math.max(8, Math.min(W, H) * 0.012);
  const maxWall = Math.ceil(lineThicknessMax * 2.5);

  // --- OCR (optional) -------------------------------------------------------
  // Two tricks make Tesseract work on diagrams:
  //  1. It discards text enclosed by boxes/lines (table filter), so we feed it
  //     a cleaned image containing only text-sized components; letter-shaped
  //     holes of solid shapes are painted black (inverted labels).
  //  2. Small screenshot text reads poorly, so the cleaned image is upscaled.
  let ocrUsed = false, ocrError = null, globalOcrMs = 0;
  const textLabels = []; // {text, x0,y0,x1,y1, lineH}
  if (ocr) {
    progress('Recognizing texts', 0.25);
    try {
      // Dash patterns are the most expensive and most misread "lettering" of a
      // diagram: every dash is text sized. They are hidden from both passes.
      const dashes = dashRunComponents(comps);
      for (const c of comps) {
        if (c.h > textHMax || c.w > textHMax || c.area < 12) continue;
        // Arrow heads and the short links between two pictograms are no letters either.
        const bar = c.w <= 7 && c.h >= 6 && c.area >= c.w * c.h * 0.8 && (peeled?.symbols || []).some(s => (c.x0 + c.x1) / 2 > s.x0 && (c.x0 + c.x1) / 2 < s.x1
          && Math.min(Math.abs(c.y0 - s.y1), Math.abs(s.y0 - c.y1)) <= 8)
          // The I and l of a caption right below stand beside other letters.
          && !comps.some(o => o !== c && o.h <= textHMax && o.h >= c.h * 0.5 && Math.min(o.y1, c.y1) - Math.max(o.y0, c.y0) >= c.h * 0.4 && Math.max(o.x0 - c.x1, c.x0 - o.x1) <= Math.max(4, c.h * 0.5));
        if (bar) dashes.add(c);
      }
      // Stubs of connectors beside their caption read as dashes and brackets
      // and pull the caption and the next node into one line.
      if (peeled) for (const c of comps) if (isConnectorStub(c, W, peeled.textHeight)) {
        // An l or a fused rt stands close to other letters of its word.
        const reach = c.h > c.w ? Math.max(3, c.h * 0.4) : 3;
        const lettered = comps.some(o => o !== c && o.area >= 6 && o.h <= textHMax * 1.6 && o.h >= Math.min(c.h, peeled.textHeight) * 0.45 && o.w <= o.h * 4
          && Math.min(o.y1, c.y1) - Math.max(o.y0, c.y0) >= Math.min(o.h, c.h) * 0.5 && Math.max(o.x0 - c.x1, c.x0 - o.x1) - 1 <= reach);
        if (!lettered) dashes.add(c);
      }
      // Tall letters of a large line (Q, J, brackets) exceed the limit for text
      // height. They stand in a row with at least two letters that do not.
      const inTextRow = c => {
        if (c.h > textHMax * 1.6 || c.w > textHMax * 1.6) return false;
        const row = comps.filter(o => o !== c && o.h <= textHMax && o.h >= c.h * 0.4 && o.w <= textHMax * 1.6
          && Math.min(o.y1, c.y1) - Math.max(o.y0, c.y0) >= o.h * 0.8);
        return [o => o.x0 - c.x1, o => c.x0 - o.x1].some(gap => row.some(o => gap(o) >= -2 && gap(o) <= c.h * 0.3)
          && row.filter(o => gap(o) >= -2 && gap(o) <= c.h * 1.4).length >= 2);
      };
      const clean = ctx.createImageData(W, H);
      const cd = clean.data;
      cd.fill(255); // opaque white
      for (const c of comps) {
        if (dashes.has(c)) continue;
        if ((c.h <= textHMax && c.w <= W * 0.5) || inTextRow(c)) {
          // keep text-sized component incl. a 1px anti-aliasing rim
          for (const idx of c.pixels) {
            const x = idx % W, y = (idx / W) | 0;
            for (let dy = -1; dy <= 1; dy++) {
              const ny = y + dy;
              if (ny < 0 || ny >= H) continue;
              for (let dx = -1; dx <= 1; dx++) {
                const nx = x + dx;
                if (nx < 0 || nx >= W) continue;
                const p = (ny * W + nx) * 4;
                cd[p] = px[p]; cd[p + 1] = px[p + 1]; cd[p + 2] = px[p + 2];
              }
            }
          }
        } else {
          // Rebuild inverted labels (light text on filled shapes) from their
          // letter-compact holes. The glyph luminance is normalized against
          // the surrounding fill: glyph → black, fill → white, anti-aliasing
          // in between, so letters keep soft edges AND blend seamlessly
          // into the white OCR canvas (a raw invert leaves a gray halo that
          // makes Tesseract's binarization clump the letters together).
          const lumaAt = (p) => 0.299 * px[p] + 0.587 * px[p + 1] + 0.114 * px[p + 2];
          for (const hole of holeRegions(c, labels, W, { collectAll: true })) {
            const hw = hole.x1 - hole.x0 + 1, hh = hole.y1 - hole.y0 + 1;
            if (!hole.allPixels) continue;
            const letterCompact = hh <= textHMax && hw <= textHMax * 1.3;
            // Giant knocked-out glyphs (logo lettering) qualify as well when
            // they are embedded in massive fill; hollow-box interiors are
            // bordered by a thin ring only and must stay untouched.
            const giantGlyph = !letterCompact && hh <= H * 0.6
              && holeRingFill(c, hole, labels, W, H) > 0.55;
            if (!(letterCompact || giantGlyph)) continue;
            let gSum = 0, sSum = 0, sN = 0;
            for (const idx of hole.allPixels) {
              gSum += lumaAt(idx * 4);
              const x = idx % W, y = (idx / W) | 0;
              for (let k = 0; k < 4; k++) {
                const nx = x + (k === 0 ? 1 : k === 1 ? -1 : 0);
                const ny = y + (k === 2 ? 1 : k === 3 ? -1 : 0);
                if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
                if (labels[ny * W + nx] === c.lbl) { sSum += lumaAt((ny * W + nx) * 4); sN++; }
              }
            }
            const gl = gSum / hole.allPixels.length;
            const sl = sN ? sSum / sN : 0;
            if (Math.abs(gl - sl) < 30) continue; // no usable contrast
            for (const idx of hole.allPixels) {
              const x = idx % W, y = (idx / W) | 0;
              for (let dy = -1; dy <= 1; dy++) {
                const ny = y + dy;
                if (ny < 0 || ny >= H) continue;
                for (let dx = -1; dx <= 1; dx++) {
                  const nx = x + dx;
                  if (nx < 0 || nx >= W) continue;
                  const p = (ny * W + nx) * 4;
                  let t = (lumaAt(p) - sl) / (gl - sl);
                  t = Math.max(0, Math.min(1, t));
                  const out = Math.round(255 * (1 - t));
                  cd[p] = out; cd[p + 1] = out; cd[p + 2] = out;
                }
              }
            }
          }

          // Dark or contrasting lettering on a filled region: text and
          // box merge into one component, so the text is neither a small
          // component nor a hole. Pixels deviating strongly from the fill
          // color, away from the outer border zone, are the lettering; paint
          // them contrast-normalized so the OCR sees black-on-white glyphs.
          if (c.area >= 400) {
            const fillHexC = medianColor(samplePixels(c.pixels, 300), px);
            const fr = parseInt(fillHexC.slice(1, 3), 16);
            const fgc = parseInt(fillHexC.slice(3, 5), 16);
            const fb = parseInt(fillHexC.slice(5, 7), 16);
            const glyphIdx = [];
            for (const idx of c.pixels) {
              const p = idx * 4;
              const d = (Math.abs(px[p] - fr) + Math.abs(px[p + 1] - fgc) + Math.abs(px[p + 2] - fb)) / 3;
              if (d > 55) {
                const x = idx % W, y = (idx / W) | 0;
                // Skip the component's border zone twice over (bbox strip +
                // full-window test): a box border painted into the OCR image
                // would trigger Tesseract's table filter and kill the text.
                if (x >= c.x0 + 6 && x <= c.x1 - 6 && y >= c.y0 + 6 && y <= c.y1 - 6
                    && windowFull(x, y, 2)) glyphIdx.push(idx);
              }
            }
            if (glyphIdx.length >= 30 && glyphIdx.length <= c.area * 0.4) {
              for (const idx of glyphIdx) {
                const x = idx % W, y = (idx / W) | 0;
                for (let dy = -1; dy <= 1; dy++) {
                  const ny = y + dy;
                  if (ny < 0 || ny >= H) continue;
                  for (let dx = -1; dx <= 1; dx++) {
                    const nx = x + dx;
                    if (nx < 0 || nx >= W) continue;
                    const p = (ny * W + nx) * 4;
                    const d = (Math.abs(px[p] - fr) + Math.abs(px[p + 1] - fgc) + Math.abs(px[p + 2] - fb)) / 3;
                    const t = Math.max(0, Math.min(1, (d - 12) / 70));
                    const out = Math.round(255 * (1 - t));
                    if (out < cd[p]) { cd[p] = out; cd[p + 1] = out; cd[p + 2] = out; }
                  }
                }
              }
            }
          }
        }
      }
      const cleanCanvas = document.createElement('canvas');
      cleanCanvas.width = W; cleanCanvas.height = H;
      cleanCanvas.getContext('2d').putImageData(clean, 0, 0);

      const k = Math.max(1, Math.min(2, 2200 / Math.max(W, H)));
      let ocrCanvas = cleanCanvas;
      if (k > 1.05) ocrCanvas = scaledCanvas(cleanCanvas, Math.round(W * k), Math.round(H * k));
      const ocrStarted = performance.now();
      const res = await ocr(ocrCanvas, { sparse: true, signal });
      progress('Checking the text layout', 0.42);
      const back = ocrCanvas === cleanCanvas ? 1 : 1 / k;

      // A second, layout-aware pass on the original pixels complements the
      // component-cleaned sparse pass. The cleaned image is best for captions
      // inside boxes; the original preserves text on irregular colored areas
      // (radial sectors, maps, posters). Word boxes are re-clustered locally
      // so unrelated columns never become one interleaved OCR line.
      const kd = k > 1.05 ? k : 1; // enlarged reading view
      let source = fine ? fine.view({ x: 0, y: 0, w: W, h: H }, Math.round(W * kd), Math.round(H * kd)) : work;
      if (dashes.size) {
        if (!fine) { source = document.createElement('canvas'); source.width = W; source.height = H; }
        const sctx = source.getContext('2d');
        if (fine) sctx.scale(kd, kd); else sctx.drawImage(work, 0, 0);
        for (const c of dashes) {
          // Surface colour right beside the dash (page, lane or container).
          const x = Math.min(W - 1, c.w >= c.h ? c.x0 : c.x1 + 4), y = Math.min(H - 1, c.w >= c.h ? c.y1 + 4 : c.y0);
          const p = (y * W + x) * 4;
          sctx.fillStyle = `rgb(${px[p]},${px[p + 1]},${px[p + 2]})`;
          sctx.fillRect(c.x0 - 2, c.y0 - 2, c.w + 4, c.h + 4);
        }
      }
      let directCanvas = source;
      if (k > 1.05 && !fine) directCanvas = scaledCanvas(source, Math.round(W * k), Math.round(H * k));
      let directRes = null;
      // The original image also uses sparse layout. Page-layout mode treats
      // diagram nodes as tables/illustrations and routinely drops isolated
      // labels inside colored boxes. Sparse mode keeps those labels while the
      // cleaned pass still supplies a low-noise independent reading.
      try { directRes = await ocr(directCanvas, { sparse: true, signal }); } catch { /* cleaned OCR still works */ }
      // Third reading without long rules, only where rules cross lettering: a
      // connector or decorative line through a caption fuses with its letters.
      let ruleRes = null;
      const crossed = textPx === px ? [] : captionsOnRules(px, textPx, W, H, [
        ...((res && res.words) || []).map(w => scaledBox(w.bbox, back)), ...((directRes && directRes.words) || []).map(w => scaledBox(w.bbox, back))]);
      if (crossed.length) {
        const view = document.createElement('canvas'); view.width = W; view.height = H;
        const vc = view.getContext('2d');
        vc.fillStyle = `rgb(${bg[0] | 0},${bg[1] | 0},${bg[2] | 0})`; vc.fillRect(0, 0, W, H);
        const image = new ImageData(textPx, W, H);
        for (const b of crossed) vc.putImageData(image, 0, 0, b.x0, b.y0, b.x1 - b.x0 + 1, b.y1 - b.y0 + 1);
        const large = scaledCanvas(view, Math.round(W * k), Math.round(H * k));
        try { ruleRes = await ocr(large, { sparse: true, signal }); } catch { /* the first readings stay */ }
      }
      globalOcrMs = performance.now() - ocrStarted;
      progress('Merging texts', 0.56);

      const candidates = [];
      // Ink of a long stroke (connector, arrow head, box border) inside a box.
      const compByLabel = new Map(comps.map(component => [component.lbl, component]));
      const strokeInkIn = (box, lineH) => {
        const x0 = Math.max(0, Math.floor(box.x0)), x1 = Math.min(W - 1, Math.ceil(box.x1));
        const y0 = Math.max(0, Math.floor(box.y0)), y1 = Math.min(H - 1, Math.ceil(box.y1));
        const checked = new Set();
        for (let y = y0; y <= y1; y++) {
          for (let x = x0; x <= x1; x++) {
            const id = labels[y * W + x];
            if (id < 0 || checked.has(id)) continue;
            checked.add(id);
            const component = compByLabel.get(id);
            if (component && Math.max(component.w, component.h) >= Math.max(40, lineH * 3)) return true;
          }
        }
        return false;
      };
      const addLine = (rawLine, scaleBack, source) => {
        const line = trimArrowGlyphs(rawLine, box => strokeInkIn({
          x0: box.x0 * scaleBack, y0: box.y0 * scaleBack, x1: box.x1 * scaleBack, y1: box.y1 * scaleBack,
        }, (rawLine.bbox.y1 - rawLine.bbox.y0) * scaleBack));
        if (!line?.text || !line.text.trim() || (line.conf ?? 0) < 22 || !line.bbox) return;
        if (!/[\p{L}\p{N}]/u.test(line.text)) return;
        const b = { ...line.bbox };
        if (line.words?.length > 1) {
          // One arrow head read along makes the whole line box too tall.
          const middle = list => list.slice().sort((p, q) => p - q)[list.length >> 1];
          const tall = middle(line.words.map(w => w.bbox.y1 - w.bbox.y0));
          if (b.y1 - b.y0 > tall * 1.7) {
            const at = middle(line.words.map(w => (w.bbox.y0 + w.bbox.y1) / 2));
            b.y0 = Math.max(b.y0, at - tall * 0.6); b.y1 = Math.min(b.y1, at + tall * 0.6);
          }
        }
        candidates.push({
          text: repairTerms(line.text.trim().replace(/^(\S{1,2}) \1 /u, '$1 ')), conf: line.conf, source,
          x0: b.x0 * scaleBack, y0: b.y0 * scaleBack,
          x1: b.x1 * scaleBack, y1: b.y1 * scaleBack,
          lineH: (b.y1 - b.y0) * scaleBack,
          fontSize: Number.isFinite(line.fontSize) ? line.fontSize * scaleBack : null,
          emPx: Number.isFinite(line.emPx) ? line.emPx * scaleBack : null,
          bold: !!line.bold, italic: !!line.italic,
        });
      };
      // Captions below neighbouring pictograms stand closer together than columns.
      const parts = line => splitAtWalls(line, px, W, H, back).flatMap(part => (peeled?.symbols.length ? splitBelowSymbols(part, peeled.symbols, back) : [part]));
      for (const line of (res && res.lines) || []) for (const part of parts(line)) addLine(part, back, 'clean');
      for (const line of clusterOcrWords((directRes && directRes.words) || [])) for (const part of parts(line)) addLine(part, back, 'direct');
      for (const line of clusterOcrWords((ruleRes && ruleRes.words) || [])) for (const part of parts(line)) addLine(part, back, 'no-rules');

      // Resolve only true spatial duplicates; distinct stacked lines survive.
      // Confidence dominates, with a small reward for coherent multi-word
      // readings and for the clean pass inside complex diagrams.
      // The rule-free view only completes what the picture itself did not give.
      candidates.sort((a, b) => (a.source === 'no-rules') - (b.source === 'no-rules') || ocrLineQuality(b) - ocrLineQuality(a));
      for (const cand of candidates) {
        const dup = textLabels.find(t => {
          const ix = Math.min(cand.x1, t.x1) - Math.max(cand.x0, t.x0) + 1;
          const iy = Math.min(cand.y1, t.y1) - Math.max(cand.y0, t.y0) + 1;
          if (ix <= 0 || iy <= 0) return false;
          const vertical = iy / Math.max(1, Math.min(cand.lineH, t.lineH));
          const smaller = Math.min((cand.x1 - cand.x0 + 1) * cand.lineH,
            (t.x1 - t.x0 + 1) * t.lineH);
          return vertical >= 0.55 && (ix * iy) / Math.max(1, smaller) >= 0.38;
        });
        if (!dup) textLabels.push(cand);
        // A reading with letters missing (a connector hid them) loses against
        // the complete one, even when it is the more confident of the two.
        else if ((cand.conf ?? 0) >= 68 && completes(cand.text, dup.text)) {
          Object.assign(dup, { text: cand.text, conf: cand.conf, source: cand.source, emPx: cand.emPx ?? dup.emPx,
            x0: Math.min(dup.x0, cand.x0), x1: Math.max(dup.x1, cand.x1), y0: Math.min(dup.y0, cand.y0), y1: Math.max(dup.y1, cand.y1) });
        }
        // Glyph metrics come from the unprocessed pixels when available: the
        // clean pass contrast-stretches lettering on fills, which thickens it.
        else if (cand.source === 'direct' && dup.source !== 'direct' && Number.isFinite(cand.emPx)) {
          dup.emPx = cand.emPx;
        }
      }
      // Sub-pixel glyph measurement on the source pixels beats OCR boxes,
      // which are padded and quantized on the upscaled OCR canvas.
      for (const t of textLabels) {
        const em = measureTextEm(px, W, H, t, t.text);
        if (em) t.emPx = em;
      }
      dropGiantReadings(textLabels);
      ocrUsed = true;
    } catch (err) {
      if (err?.name === 'AbortError' && signal?.aborted) throw err;
      ocrError = err?.message || String(err);
      console.warn('OCR failed, continuing without text recognition:', err);
    }
  }
  progress('Analyzing the structure', 0.60);
  // --- formatted-text-only mode --------------------------------------------
  // Emit the recognized text as positioned draw.io text cells that mirror the
  // source: original placement, size, alignment and measured ink color.
  if (mode === 'text') {
    if (!ocrUsed) throw new Error(tr('Texterkennung ist nicht verfügbar.') + (ocrError ? ` ${ocrError}` : ''));
    const usable = textLabels.filter(t => t.conf === undefined || t.conf >= 30);
    if (!usable.length) throw new Error(tr('Kein Text erkannt.'));
    const texts = mergeTextBlocks(usable).map(b => {
      // Ink color: dark text on light ground is foreground; light text on a
      // filled surface is the NON-foreground inside a mostly-filled block.
      const bx0 = Math.max(0, Math.round(b.x0)), by0 = Math.max(0, Math.round(b.y0));
      const bx1 = Math.min(W - 1, Math.round(b.x1)), by1 = Math.min(H - 1, Math.round(b.y1));
      let fgN = 0, totalN = 0;
      for (let y = by0; y <= by1; y += 2) {
        for (let x = bx0; x <= bx1; x += 2) { totalN++; if (fg[y * W + x]) fgN++; }
      }
      const inverted = totalN > 0 && fgN / totalN > 0.6;
      const sample = [];
      for (let y = by0; y <= by1 && sample.length < 400; y++) {
        for (let x = bx0; x <= bx1 && sample.length < 400; x++) {
          const idx = y * W + x;
          if (inverted ? !fg[idx] : fg[idx]) sample.push(idx);
        }
      }
      return {
        ox: tx(b.x0) - 2, oy: ty(b.y0) - 2,
        ow: (b.x1 - b.x0 + 1) * f + 8, oh: Math.max(18, (b.y1 - b.y0 + 1) * f + 6),
        text: b.text, align: b.align,
        fontSize: labelFontSize(b, f),
        fontColor: sample.length >= 8 ? medianColor(sample, px) : null,
      };
    });
    refineLayout({ shapes: [], edges: [], freeLines: [], texts, preserveMeasured: profile === 'faithful' });
    let textCells = '';
    for (const t of texts) {
      textCells += vertexXml({
        id: uid('t'), value: escapeHtml(t.text).replace(/\n/g, '<br>'),
        style: `text;html=1;align=${t.align};verticalAlign=middle;whiteSpace=wrap;fontSize=${t.fontSize};`
          + (t.fontColor ? `fontColor=${t.fontColor};` : ''),
        x: t.ox, y: t.oy, w: t.ow, h: t.oh,
      });
    }
    progress('Finished', 1);
    return {
      cells: textCells,
      stats: { shapes: 0, edges: 0, freeLines: 0, texts: texts.length, labels: texts.length, ocr: true },
    };
  }

  // A straight dash row can also arrive as one OCR word.  Accept that
  // reinterpretation only when almost every underlying component is a solid,
  // elongated, equally oriented bar with regular spacing.  Glyph bounding
  // boxes alone are insufficient here: words such as "Sends" also consist of
  // similarly high components but their pixels are not solid stroke bars.
  const strictDashRunInside = t => {
    const members = comps.filter(c => {
      const cx = (c.x0 + c.x1) / 2, cy = (c.y0 + c.y1) / 2;
      return cx >= t.x0 - 3 && cx <= t.x1 + 3 && cy >= t.y0 - 3 && cy <= t.y1 + 3;
    });
    if (members.length < 6) return false;
    const bars = members.filter(c => {
      const len = Math.max(c.w, c.h), thick = Math.min(c.w, c.h);
      const density = c.area / Math.max(1, c.w * c.h);
      return len >= 4 && len <= 24 && thick <= 5 && len / Math.max(1, thick) >= 2.2
        && density >= 0.78;
    });
    if (bars.length / members.length < 0.92) return false;
    const centers = bars.map(c => ({ x: (c.x0 + c.x1) / 2, y: (c.y0 + c.y1) / 2 }));
    const rangeX = Math.max(...centers.map(p => p.x)) - Math.min(...centers.map(p => p.x));
    const rangeY = Math.max(...centers.map(p => p.y)) - Math.min(...centers.map(p => p.y));
    const horizontal = rangeX >= rangeY;
    if (bars.filter(c => horizontal ? c.w >= c.h * 2.2 : c.h >= c.w * 2.2).length / bars.length < 0.95) {
      return false;
    }
    centers.sort((a, b) => horizontal ? a.x - b.x : a.y - b.y);
    const first = centers[0], last = centers.at(-1);
    if (Math.max(...centers.map(p => pointSegDist(p.x, p.y, first, last))) > 3.5) return false;
    const gaps = centers.slice(1).map((point, index) => Math.hypot(
      point.x - centers[index].x, point.y - centers[index].y,
    )).sort((a, b) => a - b);
    const lengths = bars.map(c => Math.max(c.w, c.h)).sort((a, b) => a - b);
    return gaps.at(-1) / Math.max(1, gaps[0]) <= 1.7
      && lengths.at(-1) / Math.max(1, lengths[0]) <= 1.35;
  };
  for (let i = textLabels.length - 1; i >= 0; i--) {
    if (strictDashRunInside(textLabels[i])) textLabels.splice(i, 1);
  }

  // Tesseract occasionally reads a curved/diagonal dash row as a sequence of
  // high-confidence compact boxes. Remove them only when either a dense
  // geometric sequence or a physically connected thin stroke proves that
  // OCR sampled a dash/arrow rather than lettering. Isolated A/B/C node
  // labels and short branch labels remain legitimate text.
  const compactOcr = textLabels.filter(t => {
    const alnum = (t.text.match(/[\p{L}\p{N}]/gu) || []).length;
    if (/^\p{L}{2,3}$/u.test(t.text.trim()) && (t.conf ?? 0) >= 80) return false;
    if (/^\p{Lu}{1,2}\p{N}$/u.test(t.text.trim()) && (t.conf ?? 0) >= 80) return false; // VM3, S3, EC2
    return alnum <= 3 && !/\s/.test(t.text.trim());
  });
  const connectedStrokeArtifacts = new Set(compactOcr.filter(t => {
    if ((t.text.match(/[\p{L}\p{N}]/gu) || []).length !== 1) return false;
    const lineH = Math.max(1, t.lineH || t.y1 - t.y0 + 1);
    return comps.some(component => {
      const ix = Math.min(component.x1, t.x1 + 2) - Math.max(component.x0, t.x0 - 2) + 1;
      const iy = Math.min(component.y1, t.y1 + 2) - Math.max(component.y0, t.y0 - 2) + 1;
      if (ix <= 0 || iy <= 0) return false;
      const span = Math.max(component.w, component.h);
      const massPerSpan = component.area / Math.max(1, span);
      const protrusion = Math.max(
        t.x0 - component.x0, component.x1 - t.x1,
        t.y0 - component.y0, component.y1 - t.y1,
      );
      return span >= lineH * 2.4 && protrusion >= lineH * 1.2
        && massPerSpan <= Math.max(7, lineH * 0.48);
    });
  }));
  const tinyOcr = compactOcr.filter(t => {
    const cy = (t.y0 + t.y1) / 2;
    const lineH = Math.max(1, t.lineH || t.y1 - t.y0 + 1);
    const accompanied = textLabels.some(other => other !== t
      && (other.text.match(/[\p{L}\p{N}]/gu) || []).length >= 3
      && Math.abs((other.y0 + other.y1) / 2 - cy) <= lineH * 0.45
      && Math.max(0, Math.max(other.x0 - t.x1, t.x0 - other.x1)) <= lineH * 0.9);
    return !accompanied;
  });
  const dashOcrArtifacts = new Set(connectedStrokeArtifacts);
  for (const seed of tinyOcr) {
    const seedH = Math.max(1, seed.lineH || seed.y1 - seed.y0 + 1);
    const neighbourhood = tinyOcr.filter(candidate => {
      const h = Math.max(1, candidate.lineH || candidate.y1 - candidate.y0 + 1);
      const d = Math.hypot((candidate.x0 + candidate.x1 - seed.x0 - seed.x1) / 2,
        (candidate.y0 + candidate.y1 - seed.y0 - seed.y1) / 2);
      return h / seedH >= 0.55 && h / seedH <= 1.8 && d <= seedH * 7;
    });
    const multiCharacterLabels = textLabels.filter(label =>
      (label.text.match(/[\p{L}\p{N}]/gu) || []).length >= 3);
    const physicalPieces = comps.filter(component => {
      const len = Math.max(component.w, component.h), thick = Math.min(component.w, component.h);
      const cx = (component.x0 + component.x1) / 2, cy = (component.y0 + component.y1) / 2;
      const distance = Math.hypot(cx - (seed.x0 + seed.x1) / 2, cy - (seed.y0 + seed.y1) / 2);
      const massPerSpan = component.area / Math.max(1, len);
      const thinByMass = massPerSpan <= Math.max(7, seedH * 0.48);
      if (distance > seedH * 8 || len < 3 || len > seedH * 8
          || (thick > Math.max(7, seedH * 0.48) && !thinByMass)) return false;
      const density = component.area / Math.max(1, component.w * component.h);
      const strokeLike = len / Math.max(1, thick) >= 1.35
        || (len <= 10 && component.area <= 45) || thinByMass;
      if (!strokeLike || (!thinByMass && density < 0.4)) return false;
      return !multiCharacterLabels.some(label => cx >= label.x0 - 2 && cx <= label.x1 + 2
        && cy >= label.y0 - 2 && cy <= label.y1 + 2);
    });
    if (neighbourhood.length < 4 && physicalPieces.length < 3) continue;
    const samples = [
      ...neighbourhood.map(candidate => ({
        x: (candidate.x0 + candidate.x1) / 2,
        y: (candidate.y0 + candidate.y1) / 2,
        candidate,
      })),
      ...physicalPieces.map(component => ({
        x: (component.x0 + component.x1) / 2,
        y: (component.y0 + component.y1) / 2,
        component,
      })),
    ];
    const pairSamples = neighbourhood.length >= 4
      ? samples.filter(sample => sample.candidate) : samples;
    let bestPair = null, bestDistance = 0;
    for (let a = 0; a < pairSamples.length; a++) for (let b = a + 1; b < pairSamples.length; b++) {
      const d = Math.hypot(pairSamples[a].x - pairSamples[b].x, pairSamples[a].y - pairSamples[b].y);
      if (d > bestDistance) { bestDistance = d; bestPair = [pairSamples[a], pairSamples[b]]; }
    }
    if (!bestPair || bestDistance < seedH * 2.4) continue;
    const tolerance = seedH * 0.55;
    const seedCenter = { x: (seed.x0 + seed.x1) / 2, y: (seed.y0 + seed.y1) / 2 };
    if (pointSegDist(seedCenter.x, seedCenter.y, bestPair[0], bestPair[1]) > tolerance) continue;
    const aligned = samples.filter(sample =>
      pointSegDist(sample.x, sample.y, bestPair[0], bestPair[1]) <= tolerance);
    const alignedInk = aligned.filter(sample => sample.component).length;
    if (aligned.length >= 4 && (alignedInk >= 3 || neighbourhood.length >= 4
        || (alignedInk >= 2 && neighbourhood.length >= 2))) {
      aligned.filter(sample => sample.candidate)
        .forEach(sample => dashOcrArtifacts.add(sample.candidate));
    }
  }
  const discardedDashOcrZones = [...dashOcrArtifacts].map(label => ({
    x0: label.x0, y0: label.y0, x1: label.x1, y1: label.y1,
    lineH: Math.max(1, label.lineH || label.y1 - label.y0 + 1),
  }));
  for (let i = textLabels.length - 1; i >= 0; i--) {
    if (dashOcrArtifacts.has(textLabels[i])) textLabels.splice(i, 1);
  }

  // OCR boxes normally hug the cap height and can miss antialiasing,
  // descenders and punctuation by several pixels.  Treat a slightly expanded
  // box as protected text ink.  The padding scales with the measured line
  // height, so it works for tiny captions and large slide headings alike.
  const textProtectionZones = textLabels.map(t => {
    const lineH = Math.max(1, t.lineH || (t.y1 - t.y0 + 1));
    const padX = Math.max(4, Math.min(12, lineH * 0.24));
    const padY = Math.max(5, Math.min(15, lineH * 0.42));
    return {
      label: t,
      x0: t.x0 - padX, y0: t.y0 - padY,
      x1: t.x1 + padX, y1: t.y1 + padY,
    };
  });
  const insideProtectedText = (x, y) => textProtectionZones.some(zone =>
    x >= zone.x0 && x <= zone.x1 && y >= zone.y0 && y <= zone.y1);

  if (textLabels.length) {
    for (const c of comps) {
      const cx = (c.x0 + c.x1) / 2, cy = (c.y0 + c.y1) / 2;
      for (const zone of textProtectionZones) {
        const t = zone.label;
        const ix = Math.min(c.x1, zone.x1) - Math.max(c.x0, zone.x0) + 1;
        const iy = Math.min(c.y1, zone.y1) - Math.max(c.y0, zone.y0) + 1;
        const overlap = ix > 0 && iy > 0 ? (ix * iy) / Math.max(1, c.w * c.h) : 0;
        const centerInside = cx >= zone.x0 && cx <= zone.x1 && cy >= zone.y0 && cy <= zone.y1;
        const cSpan = Math.max(c.w, c.h);
        const textSized = c.h <= Math.max(18, t.lineH * 3.4)
          && c.w <= Math.max(W * 0.55, (t.x1 - t.x0) * 1.5);
        const mixedThinStroke = c.area / Math.max(1, cSpan) <= Math.max(8, lineThicknessMax * 1.5)
          && cSpan >= 12;
        // A thin component enclosed by a real multi-character OCR line is
        // much more likely to be a glyph stem than a connector.  Connected
        // text+connector components are marked as text as well; the residual
        // pass below removes only the protected glyph zone and keeps the two
        // physical stroke ends.
        // A component that closes a ring AROUND the label is its container
        // (a bordered node, possibly fused with docked connectors), never
        // lettering: marking it as text would shred the border into strokes.
        if ((textSized || mixedThinStroke) && (centerInside || overlap >= 0.18)
            && !componentEnclosesBox(c, t, labels, W)) {
          c.kind = 'text'; break;
        }
      }
    }
  }
  const recognizedTextCount = textLabels.length;

  // --- channel 1 extraction -------------------------------------------------
  const outShapes = []; // {x0..y1,w,h, kind, hollow, fillSample, strokeSample, isInside, cornerR, labels[], cellId}
  const outLines = [];  // {pixels?, e1, e2, pathLen, thickness, strokeSample?, strokeHex?, dashed}
  const dashSegs = [];  // small thin components → dashed-line candidates
  let strokeTreeCounter = 0; // ids of decomposed line trees (skeleton.js)
  const connectorLoopZones = []; // background regions enclosed only by relations
  const glyphZones = []; // bboxes of dropped knocked-out lettering; shapes inside are letter debris
  let flatRegions = [];
  let flatRegionLabels = null; // retained for text-to-region ownership later
  let detectedMode = 'diagram';
  let bridgeFragmentsPromoted = 0, lineFragmentsMerged = 0;

  const isDashSegment = (c) => {
    const len = Math.max(c.w, c.h), thick = Math.min(c.w, c.h);
    return c.area >= 4 && c.area <= 500 && thick <= 7 && len >= 3 && len <= 22
      && (len / Math.max(1, thick) >= 1.6
        || (len <= 8 && thick <= 3)
        || (len <= 9 && c.area <= 40)); // L-shaped corner pieces of dashed rects
  };

  // Long thin strokes (arrows, connectors). area/length approximates the
  // stroke width, which stays small even when an arrow head inflates the bbox.
  const looksLikeLine = (c) => c.area / Math.max(c.w, c.h) <= 5 && Math.max(c.w, c.h) >= 40;

  // B4: lettering the OCR did not read is masked before line/shape analysis.
  // Glyph runs are recognised from component geometry (row of small, equally
  // high, open components with uniform stroke width and tight spacing) and
  // offered to a targeted OCR pass later; they never become strokes/shapes.
  const glyphRuns = [];
  if (ocrUsed) {
    const candidates = comps.filter(c => c.kind !== 'text' && c.area >= 3
      && c.h <= textHMax && c.w <= textHMax * 1.6 && !looksLikeLine(c));
    if (candidates.length && candidates.length <= 3000) {
      const compOfLabel = new Map(comps.map(c => [c.lbl, c]));
      const enclosedBy = box => {
        const cx = Math.round((box.x0 + box.x1) / 2), cy = Math.round((box.y0 + box.y1) / 2);
        const reach = Math.max(60, (box.x1 - box.x0) * 3);
        const hits = [[-1, 0, box.x0 - 1], [1, 0, box.x1 + 1], [0, -1, box.y0 - 1], [0, 1, box.y1 + 1]]
          .map(([dx, dy, start]) => {
            for (let k = 0; k < reach; k++) {
              const x = dx ? start + dx * k : cx, y = dy ? start + dy * k : cy;
              if (x < 0 || y < 0 || x >= W || y >= H) return false;
              const id = labels[y * W + x];
              if (id >= 0 && (compOfLabel.get(id)?.h || 0) > textHMax) return true;
            }
            return false;
          });
        return hits.every(Boolean);
      };
      for (const run of detectGlyphRuns(candidates, {
        maxHeight: textHMax, isDashRun: groupIsDashRun, enclosedBy,
      })) {
        // Recognised OCR text already protects its components.
        for (const m of run.members) m.kind = 'glyph';
        glyphRuns.push({ x0: run.x0, y0: run.y0, x1: run.x1, y1: run.y1, lineH: run.lineH, enclosed: run.enclosed });
      }
    }
  }
  /** Lettering found later (glyph-like strokes) joins/extends a glyph run. */
  function addGlyphZone(box) {
    const lineH = box.y1 - box.y0 + 1;
    const row = glyphRuns.find(run => {
      const overlap = Math.min(run.y1, box.y1) - Math.max(run.y0, box.y0) + 1;
      const gap = Math.max(run.x0 - box.x1, box.x0 - run.x1, 0);
      return overlap >= Math.min(lineH, run.y1 - run.y0 + 1) * 0.5 && gap <= Math.max(6, lineH);
    });
    if (row) {
      row.x0 = Math.min(row.x0, box.x0); row.x1 = Math.max(row.x1, box.x1);
      row.y0 = Math.min(row.y0, box.y0); row.y1 = Math.max(row.y1, box.y1);
    } else {
      glyphRuns.push({ x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1, lineH, enclosed: false, fromStrokes: true });
    }
  }
  const insideGlyphRun = (x, y, pad = 2) => glyphRuns.some(run =>
    x >= run.x0 - pad && x <= run.x1 + pad && y >= run.y0 - pad && y <= run.y1 + pad);

  const pseudoTextComps = [];
  for (const c of comps) {
    if (c.kind === 'glyph') continue;
    if (c.kind === 'text') {
      // A connector label can be painted directly on its line, making the
      // glyphs and the stroke one connected component. Dropping the whole
      // component destroys the connector. Erase only the OCR rectangles and
      // re-segment what remains; genuine glyphs disappear, while line pieces
      // on either side survive for path merging below.
      const residual = c.pixels.filter(idx => {
        const x = idx % W, y = (idx / W) | 0;
        return !insideProtectedText(x, y);
      });
      if (residual.length >= 4) {
        for (const sub of subComponents(residual, W)) {
          if (sub.area < 4) continue;
          sub.lbl = c.lbl;
          sub.fromTextResidual = true;
          if (isDashSegment(sub)) dashSegs.push(sub);
          else if (sub.area >= noiseArea) tryAsLine(sub, { fromTextResidual: true });
        }
      }
      continue;
    }
    // With OCR, text components are already marked, so thin fragments can go
    // straight to the dash pool. Without OCR they must pass through the line
    // clustering first, otherwise narrow letters (l, t, i) would be chained
    // into fake dashed lines.
    if (ocrUsed && isDashSegment(c)) { dashSegs.push(c); continue; }
    // Letters of larger captions exceed the small-text height. Such a glyph
    // (text-line height, open/non-solid ink) competes as text only by joining
    // a row of further glyphs below; alone it is extracted as before.
    const tallGlyph = !ocrUsed && c.h > smallH && c.h <= textHMax && c.w <= textHMax * 2
      && c.area >= noiseArea && c.area <= c.w * c.h * 0.7;
    if (!ocrUsed && !looksLikeLine(c)
        && (isDashSegment(c) || tallGlyph
          || (c.h <= smallH && c.w <= W * 0.4 && c.h >= 4 && c.area >= noiseArea))) {
      if (tallGlyph) c.tallGlyph = true;
      pseudoTextComps.push(c);
      continue;
    }
    if (c.area < noiseArea || (c.w < 4 && c.h < 4)) continue;
    extractFromComponent(c);
  }
  if (pseudoTextComps.length) {
    const groups = clusterTextLines(pseudoTextComps);
    for (const g of groups) {
      if (groupIsDashRun(g)) {
        for (const m of g.members) dashSegs.push(m);
      } else if (g.members.length >= 2 || (g.members.length === 1
          && !g.members[0].tallGlyph && aspectLooksLikeText(g.members[0]))) {
        textLabels.push({
          text: 'Text', x0: g.x0, y0: g.y0, x1: g.x1, y1: g.y1, lineH: g.y1 - g.y0,
          emPx: measureTextEm(px, W, H, g) ?? glyphRunEm(g.members),
        });
      } else {
        for (const m of g.members) {
          if (isDashSegment(m)) dashSegs.push(m);
          else if (m.area >= noiseArea) extractFromComponent(m);
        }
      }
    }
  }

  /** A clustered group of small components that is a run of uniform thin
   *  dashes (equal thickness, regular spacing) rather than a text line. */
  function groupIsDashRun(g) {
    if (g.members.length < 3) return false;
    // corner pieces of a dashed rectangle are thicker; tolerate a few
    const thin = g.members.filter(m => Math.min(m.w, m.h) <= 4).length;
    if (thin < g.members.length * 0.8) return false;
    const lens = g.members.map(m => Math.max(m.w, m.h)).sort((a, b) => a - b);
    const lm = lens[(lens.length / 2) | 0];
    if (lm < 4 || lm > 22) return false;
    const xs = g.members.map(m => (m.x0 + m.x1) / 2).sort((a, b) => a - b);
    const gaps = [];
    for (let i = 1; i < xs.length; i++) gaps.push(xs[i] - xs[i - 1]);
    gaps.sort((a, b) => a - b);
    return gaps[gaps.length - 1] / Math.max(1, gaps[0]) < 2.4;
  }

  function classifyByCornersAndDensity(corners, density) {
    if (corners.every(v => v > 0.45)) return 'rect';
    // Rounded corners defeat the corner test; letter holes lower the density
    // of labeled fills, so the rect band starts well above the ellipse ratio
    // (pi/4 ~ 0.785) but below a perfect fill.
    if (density >= 0.85) return 'rect';
    if (density >= 0.62) return 'ellipse';
    if (density >= 0.3) return 'rhombus';
    return 'rect';
  }

  function classifyFilledBox(box, lbl) {
    const density = fgSumInBox(box) / (box.w * box.h);
    const corners = cornerFillBox(box, lbl, labels, W);
    return classifyByCornersAndDensity(corners, density);
  }

  /** Short stroke whose simplified path turns like handwriting/lettering. */
  function glyphStrokeLike(d, thickness) {
    if (d.dist > Math.max(80, textHMax * 3)) return false;
    const route = simplifyLineRoute(d.path, thickness);
    // A straight run longer than a glyph is a real stroke (a connector that
    // merely touches its caption), never lettering alone.
    for (let i = 1; i < route.length; i++) {
      if (Math.hypot(route[i].x - route[i - 1].x, route[i].y - route[i - 1].y) > Math.max(22, textHMax * 0.8)) return false;
    }
    const { turns } = turnDensity(route, { minAngle: Math.PI / 4 });
    return (turns >= 3 && d.dist / turns <= 14)
      || (turns >= 2 && d.dist <= 36 && d.dist / turns <= 18);
  }

  /**
   * Decompose a branched stroke component into one line per relation
   * (k terminals of a tree → k-1 lines sharing the trunk; X crossings →
   * two straight lines). Plain two-terminal strokes return false and keep
   * the established diameter handling.
   */
  function splitStrokeTree(sub, thickness, meta) {
    const radius = Math.max(7, thickness * 3);
    const analysis = analyzeStrokeComponent(sub.pixels, W, {
      thickness, leafMass: point => countNear(sub.pixels, { x: Math.round(point.x), y: Math.round(point.y) }, radius, W),
    });
    if (!analysis) return false;
    const minPart = Math.max(12, thickness * 4);
    const parts = analysis.paths.filter(path => path.length >= minPart && path.pixels.length >= 6);
    if (parts.length < 2) return false;
    const treeId = ++strokeTreeCounter;
    const width = Math.max(1, analysis.strokeWidth || thickness);
    for (const path of parts) {
      let route = simplifyLineRoute(path.points, width);
      let routeKind = classifyLineRoute(route);
      if (routeKind === 'orthogonal') route = orthogonalizeRoute(route);
      routeKind = classifyLineRoute(route);
      outLines.push({
        pixels: path.pixels, e1: route[0], e2: route.at(-1), pathLen: path.length, thickness: width,
        strokeSample: samplePixels(path.pixels, 300), dashed: false,
        route, routeKind,
        skeletonTreeId: treeId,
        skeletonTree: { kind: analysis.kind, relations: parts.length, hubReason: path.reason, hub: path.hub },
        ...(meta || {}),
      });
    }
    // Strokes outside every relation (frame rings crossed by connectors)
    // keep the established single-line treatment.
    if (analysis.unusedPixels.length >= noiseArea) {
      for (const rest of subComponents(analysis.unusedPixels, W)) {
        if (rest.area >= noiseArea) tryAsLine(rest, meta, false);
      }
    }
    return true;
  }

  function tryAsLine(sub, meta = null, allowSplit = true) {
    if (sub.area > 60000) return false;
    const density = sub.area / (sub.w * sub.h);
    if (density >= 0.6 && Math.min(sub.w, sub.h) > lineThicknessMax * 1.6) {
      return false;
    }
    const d = diameterOverPixels(sub.pixels, W);
    const thickness = sub.area / Math.max(d.dist, 1);
    if (thickness <= lineThicknessMax * 1.5 && d.dist >= Math.max(10, thickness * 2.5)) {
      // Glyph strokes (unread small lettering) turn every few pixels; a
      // connector does not. Such a component is neither line nor shape.
      if (!meta?.fromTextResidual && glyphStrokeLike(d, thickness)) {
        addGlyphZone(sub);
        return true;
      }
      // A connected tree of strokes (org chart bus, fan-out, crossing) holds
      // several relations; the diameter path would describe none of them.
      if (allowSplit && d.dist >= 40 && splitStrokeTree(sub, thickness, meta)) return true;
      const route = simplifyLineRoute(d.path, thickness);
      outLines.push({
        pixels: sub.pixels, e1: d.p1, e2: d.p2, pathLen: d.dist, thickness,
        strokeSample: samplePixels(sub.pixels, 300), dashed: false,
        route, routeKind: classifyLineRoute(route),
        ...(meta || {}),
      });
      return true;
    }
    return false;
  }

  /** Pixels of c outside all boxes → lines, or (recursively) more shapes. */
  function processRest(c, boxes, depth) {
    const rest = [];
    for (const idx of c.pixels) {
      const x = idx % W, y = (idx / W) | 0;
      let inside = false;
      for (const b of boxes) {
        if (x >= b.x0 - 1 && x <= b.x1 + 1 && y >= b.y0 - 1 && y <= b.y1 + 1) {
          // A container frame explains only its own outline. Connectors
          // between its children (or crossing its border) stay available.
          if (b.ringTest && !b.ringTest(x, y)) continue;
          inside = true; break;
        }
      }
      if (!inside) rest.push(idx);
    }
    if (rest.length < 20) return;
    for (const sub of subComponents(rest, W)) {
      if (isDashSegment(sub)) { dashSegs.push(sub); continue; }
      if (sub.area < noiseArea) continue;
      sub.lbl = c.lbl;
      if (tryAsLine(sub)) continue;
      if (depth < 2) processSolid(sub, depth + 1);
    }
  }

  function insideByLabel(lbl) {
    return (x, y) => labels[y * W + x] === lbl;
  }

  /** A component (or sub-component) without big holes: line, filled shape(s), or both. */
  function processSolid(c, depth) {
    if (tryAsLine(c)) return;
    if (c.w < minShape && c.h < minShape) return; // too small to be a shape

    // Erosion-based core extraction: filled bodies survive, thin docked
    // arrows/lines vanish and are re-collected from the rest afterwards.
    const r = Math.ceil(lineThicknessMax / 2) + 1;
    const core = [];
    for (const idx of c.pixels) {
      const x = idx % W, y = (idx / W) | 0;
      if (windowFull(x, y, r)) core.push(idx);
    }
    if (core.length >= noiseArea) {
      let boxes = [];
      for (const k of subComponents(core, W)) {
        if (k.area < noiseArea) continue;
        const box = {
          x0: Math.max(c.x0, k.x0 - r), y0: Math.max(c.y0, k.y0 - r),
          x1: Math.min(c.x1, k.x1 + r), y1: Math.min(c.y1, k.y1 + r),
        };
        box.w = box.x1 - box.x0 + 1; box.h = box.y1 - box.y0 + 1;
        const fillSample = [];
        const step = Math.max(1, (k.pixels.length / 400) | 0);
        for (let i = 0; i < k.pixels.length; i += step) fillSample.push(k.pixels[i]);
        box.fillSample = fillSample;
        box.contourSample = sampleContourInBox(c, box, labels, W, H);
        boxes.push(box);
      }
      // Inverted labels punch holes through the core, splitting one filled
      // body into fragments that sit flush next to each other. Merge boxes
      // separated by at most a hair's gap along one axis.
      let mergedAny = true;
      while (mergedAny) {
        mergedAny = false;
        for (let i = 0; i < boxes.length && !mergedAny; i++) {
          for (let j = i + 1; j < boxes.length; j++) {
            const a = boxes[i], b = boxes[j];
            const gapX = Math.max(b.x0 - a.x1 - 1, a.x0 - b.x1 - 1, 0);
            const gapY = Math.max(b.y0 - a.y1 - 1, a.y0 - b.y1 - 1, 0);
            const ovX = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) + 1;
            const ovY = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 1;
            const sideBySide = gapX <= 4 && ovY >= 0.6 * Math.min(a.h, b.h);
            const stacked = gapY <= 4 && ovX >= 0.6 * Math.min(a.w, b.w);
            if (sideBySide || stacked) {
              a.x0 = Math.min(a.x0, b.x0); a.y0 = Math.min(a.y0, b.y0);
              a.x1 = Math.max(a.x1, b.x1); a.y1 = Math.max(a.y1, b.y1);
              a.w = a.x1 - a.x0 + 1; a.h = a.y1 - a.y0 + 1;
              a.fillSample = a.fillSample.concat(b.fillSample);
              boxes.splice(j, 1);
              mergedAny = true;
              break;
            }
          }
        }
      }
      boxes = boxes.filter(b => b.w >= minShape || b.h >= minShape);
      for (const box of boxes) {
        const sourceDensity = fgSumInBox(box) / Math.max(1, box.w * box.h);
        outShapes.push({
          x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1, w: box.w, h: box.h,
          kind: classifyFilledBox(box, c.lbl), hollow: false,
          fillSample: box.fillSample, strokeSample: box.contourSample,
          isInside: insideByLabel(c.lbl), sourceDensity,
        });
      }
      if (boxes.length) { processRest(c, boxes, depth); return; }
    }

    // Fallback: small/thin solid component → classify as-is.
    const density = c.area / (c.w * c.h);
    const corners = cornerFill(c, labels, W);
    outShapes.push({
      x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, w: c.w, h: c.h,
      kind: classifyByCornersAndDensity(corners, density), hollow: false,
      fillSample: samplePixels(c.pixels, 400),
      strokeSample: sampleContour(c, labels, W, H),
      isInside: insideByLabel(c.lbl), sourceDensity: density,
    });
  }

  function extractFromComponent(c) {
    const holes = holeRegions(c, labels, W, { collectAll: true });
    const minHoleArea = Math.max(50, Math.round(minShape * minShape * 0.35));
    let bigHoles = holes.filter(h =>
      h.area >= minHoleArea && (h.x1 - h.x0 + 1) >= minShape * 0.6 && (h.y1 - h.y0 + 1) >= minShape * 0.6);

    // A letter-sized hole that covers only a sliver of its component is a
    // label glyph (e.g. one letter of an inverted caption), never an interior.
    bigHoles = bigHoles.filter(h => {
      const hw = h.x1 - h.x0 + 1, hh = h.y1 - h.y0 + 1;
      const letterSized = hh <= textHMax && hw <= textHMax * 2;
      return !letterSized || h.area >= 0.02 * (c.w * c.h);
    });

    // Letter-shaped holes: several small holes forming a horizontal run are
    // inverted text (e.g. white letters on a filled box), not shape interiors.
    const smallHoles = bigHoles.filter(h => (h.y1 - h.y0 + 1) <= textHMax);
    if (smallHoles.length >= 2) {
      const groups = clusterTextLines(smallHoles.map(h =>
        ({ x0: h.x0, x1: h.x1, y0: h.y0, y1: h.y1, h: h.y1 - h.y0 + 1, _hole: h })));
      const drop = new Set();
      for (const g of groups) {
        if (g.members.length >= 2) for (const m of g.members) drop.add(m._hole);
      }
      if (drop.size) bigHoles = bigHoles.filter(h => !drop.has(h));
    }

    // GIANT glyph runs (logo lettering): a row of big holes, each embedded in
    // massive fill, is knocked-out text, not a row of hollow shapes. A real
    // hollow box only has a thin contour ring around its interior, so the
    // ring-fill ratio separates the two cases cleanly.
    if (bigHoles.length >= 2) {
      const groups = clusterTextLines(bigHoles.map(h =>
        ({ x0: h.x0, x1: h.x1, y0: h.y0, y1: h.y1, h: h.y1 - h.y0 + 1, _hole: h })));
      const drop = new Set();
      for (const g of groups) {
        if (g.members.length < 2) continue;
        if (g.members.every(m => holeRingFill(c, m._hole, labels, W, H) > 0.5)) {
          for (const m of g.members) drop.add(m._hole);
        }
      }
      if (drop.size) {
        // The dropped run defines lettering zones: leftover embedded holes of
        // this component (i-dots, umlauts) belong to the lettering as well,
        // and any small shape found inside a zone later is letter debris.
        const maxRunArea = Math.max(...[...drop].map(h => h.area));
        for (const h of drop) glyphZones.push({ x0: h.x0, y0: h.y0, x1: h.x1, y1: h.y1 });
        bigHoles = bigHoles.filter(h => {
          if (drop.has(h)) return false;
          if (h.area <= maxRunArea * 1.2 && holeRingFill(c, h, labels, W, H) > 0.5) {
            glyphZones.push({ x0: h.x0, y0: h.y0, x1: h.x1, y1: h.y1 });
            return false;
          }
          return true;
        });
      }
    }

    if (!bigHoles.length) {
      processSolid(c, 0);
      return;
    }

    // Hole ownership map: which enclosed region a pixel of the component's
    // bbox belongs to (-1 = ink or open background).
    const holeMap = new Int32Array(c.w * c.h).fill(-1);
    bigHoles.forEach((hole, index) => {
      for (const idx of hole.allPixels || []) {
        holeMap[(((idx / W) | 0) - c.y0) * c.w + (idx % W) - c.x0] = index;
      }
    });
    const holeAt = (x, y) => (x < c.x0 || x > c.x1 || y < c.y0 || y > c.y1)
      ? -1 : holeMap[(y - c.y0) * c.w + x - c.x0];
    const inkAt = (x, y) => x >= 0 && y >= 0 && x < W && y < H && labels[y * W + x] === c.lbl;

    /**
     * Connector loop: an enclosed background region whose border is formed
     * by connectors, container frames and the outlines of OTHER nodes (a
     * ring of relations, the gap between two swimlane borders). Its corners
     * sit inside neighbouring node interiors (notches) or on strokes that
     * continue past the corner. A genuine node outline turns at its corners.
     */
    const connectorLoopHole = (hole, index, walls) => {
      if (bigHoles.length < 2) return false;
      const hw = hole.x1 - hole.x0 + 1, hh = hole.y1 - hole.y0 + 1;
      const fill = hole.area / Math.max(1, hw * hh);
      const sliver = Math.min(hw, hh) <= 16 && Math.max(hw, hh) >= Math.min(hw, hh) * 8;
      if (fill >= 0.93 && !sliver) return false;
      // Stacked compartments of one node (cylinder cap, class/pool header)
      // share a wall with an equally wide or high neighbouring interior.
      const compartment = bigHoles.some((o, j) => {
        if (j === index) return false;
        const ow = o.x1 - o.x0 + 1, oh = o.y1 - o.y0 + 1;
        if (Math.max(ow, oh) >= Math.min(ow, oh) * 8) return false;
        const alignedX = Math.abs(o.x0 - hole.x0) <= 4 && Math.abs(o.x1 - hole.x1) <= 4;
        const alignedY = Math.abs(o.y0 - hole.y0) <= 4 && Math.abs(o.y1 - hole.y1) <= 4;
        const gapY = Math.max(o.y0 - hole.y1, hole.y0 - o.y1);
        const gapX = Math.max(o.x0 - hole.x1, hole.x0 - o.x1);
        return (alignedX && gapY <= maxWall + 2) || (alignedY && gapX <= maxWall + 2);
      });
      let evidence = 0;
      const corners = [[hole.x0, hole.y0, -1, -1], [hole.x1, hole.y0, 1, -1],
        [hole.x1, hole.y1, 1, 1], [hole.x0, hole.y1, -1, 1]];
      for (const [cx, cy, sx, sy] of corners) {
        const other = holeAt(cx, cy);
        if (other >= 0 && other !== index) {
          const o = bigHoles[other];
          // A foreign node interior that reaches past BOTH sides of the
          // corner notches it (a cylinder cap only overlaps one side).
          const contains = o.x0 <= hole.x0 && o.y0 <= hole.y0 && o.x1 >= hole.x1 && o.y1 >= hole.y1;
          const pastX = sx < 0 ? o.x0 < hole.x0 : o.x1 > hole.x1;
          const pastY = sy < 0 ? o.y0 < hole.y0 : o.y1 > hole.y1;
          if (!contains && pastX && pastY) { evidence++; continue; }
        }
        if (compartment && !sliver) continue; // continuing side walls are expected there
        const wx = Math.max(1, Math.min(6, sx < 0 ? walls.l : walls.r));
        const wy = Math.max(1, Math.min(6, sy < 0 ? walls.t : walls.b));
        let horizontal = 0, vertical = 0;
        for (let d = wx + 2; d <= wx + 7; d++) {
          for (let k = 1; k <= wy + 1; k++) if (inkAt(cx + sx * d, cy + sy * k)) { horizontal++; break; }
        }
        for (let d = wy + 2; d <= wy + 7; d++) {
          for (let k = 1; k <= wx + 1; k++) if (inkAt(cx + sx * k, cy + sy * d)) { vertical++; break; }
        }
        if (horizontal >= 5 || vertical >= 5) evidence++;
      }
      return evidence >= (sliver && fill >= 0.93 ? 3 : 2);
    };

    // One shape per big hole; walls measured outward from the hole.
    const shapeBoxes = [];
    for (let holeIndex = 0; holeIndex < bigHoles.length; holeIndex++) {
      const hole = bigHoles[holeIndex];
      const walls = wallThickness(c, hole, labels, W, maxWall);
      if (connectorLoopHole(hole, holeIndex, walls)) {
        connectorLoopZones.push({ x0: hole.x0, y0: hole.y0, x1: hole.x1, y1: hole.y1, w: hole.x1 - hole.x0 + 1, h: hole.y1 - hole.y0 + 1 });
        continue;
      }
      const box = {
        x0: Math.max(c.x0, hole.x0 - walls.l), y0: Math.max(c.y0, hole.y0 - walls.t),
        x1: Math.min(c.x1, hole.x1 + walls.r), y1: Math.min(c.y1, hole.y1 + walls.b),
      };
      box.w = box.x1 - box.x0 + 1; box.h = box.y1 - box.y0 + 1;
      const t = diagonalHitBox(box, c.lbl, labels, W);
      let kind;
      if (t < 0.62) kind = 'rhombus';
      else if (t < 0.86) kind = 'ellipse';
      else kind = 'rect';
      const outlineSupport = primitiveOutlineSupport(box, kind, c.lbl, labels, W, H);
      if (outlineSupport < 0.48) continue;
      // Frames that enclose further nodes explain only their outline ring.
      const framesChildren = bigHoles.some(other => other !== hole
        && other.x0 > hole.x0 && other.y0 > hole.y0 && other.x1 < hole.x1 && other.y1 < hole.y1);
      if (framesChildren) {
        const reach = Math.max(2, Math.min(5, Math.ceil(Math.max(walls.l, walls.r, walls.t, walls.b) / 2) + 1));
        box.ringTest = (x, y) => {
          let nearHole = false, nearOutside = false;
          for (let dy = -reach; dy <= reach && !(nearHole && nearOutside); dy++) {
            for (let dx = -reach; dx <= reach; dx++) {
              const nx = x + dx, ny = y + dy;
              if (inkAt(nx, ny)) continue;
              if (holeAt(nx, ny) === holeIndex) nearHole = true; else nearOutside = true;
              if (nearHole && nearOutside) break;
            }
          }
          return nearHole && nearOutside;
        };
      }
      shapeBoxes.push(box);
      const strokeSample = [];
      { // component pixels inside the box → stroke color
        const step = Math.max(1, (c.pixels.length / 2500) | 0);
        for (let i = 0; i < c.pixels.length && strokeSample.length < 300; i += step) {
          const idx = c.pixels[i];
          const x = idx % W, y = (idx / W) | 0;
          if (x >= box.x0 && x <= box.x1 && y >= box.y0 && y <= box.y1) strokeSample.push(idx);
        }
      }
      outShapes.push({
        ...box, kind, hollow: true,
        fillSample: hole.samplePixels,
        strokeSample, isInside: insideByLabel(c.lbl), outlineSupport,
      });
    }

    // Leftover pixels (arrows docking onto the shapes, or further filled
    // bodies fused into the same component) → connectors / more shapes.
    processRest(c, shapeBoxes, 0);
  }

  progress('Areas and contours', 0.70);
  // --- channel 2: flat-surface regions --------------------------------------
  // Region growing with a running mean finds cards/buttons/panels whose color
  // barely differs from the background; a global threshold misses those.
  {
    // Contour eligibility is decided per region below. A whole-image switch
    // cannot represent mixed pages containing diagrams, artwork and text.
    const { regionLabels, regions } = segmentRegions(px, W, H, 12);
    flatRegionLabels = regionLabels; flatRegions = regions;
    const minRegionArea = Math.max(140, minShape * minShape * 1.5);
    const insideByRegion = (id) => (x, y) => regionLabels[y * W + x] === id;
    const tracedRegions = [];

    const regionMatchesText = (reg) => {
      const rw = reg.x1 - reg.x0 + 1, rh = reg.y1 - reg.y0 + 1;
      const cx = (reg.x0 + reg.x1) / 2, cy = (reg.y0 + reg.y1) / 2;
      if (rh <= textHMax * 1.2 && insideGlyphRun(cx, cy, 3)
          && glyphRuns.some(run => reg.x0 >= run.x0 - 4 && reg.x1 <= run.x1 + 4)) return true;
      return textLabels.some(t => cx >= t.x0 - 4 && cx <= t.x1 + 4
        && cy >= t.y0 - 4 && cy <= t.y1 + 4
        && rh <= Math.max(textHMax * 2.6, t.lineH * 3.2)
        && rw <= Math.max(textHMax * 3.5, (t.x1 - t.x0) * 0.75));
    };

    // Radial/donut diagrams are recognized by topology, not by a square
    // canvas or a fixed sector count: several substantial irregular regions
    // must share one compact union and approach its common centre. This also
    // works when the chart is padded or cropped into a non-square screenshot.
    const enclosedPage = (reg, tolerance) => hexDistToRgb(rgbHex(reg.mr, reg.mg, reg.mb), bg) < tolerance;
    const radialPool = regions.filter(reg => {
      if (reg.borderTouch > 0.04 * (2 * (W + H))
          || reg.area < N * 0.008 || reg.area > N * 0.3) return false;
      if (enclosedPage(reg, 6)) return false;
      const rw = reg.x1 - reg.x0 + 1, rh = reg.y1 - reg.y0 + 1;
      const compactness = reg.area / Math.max(1, rw * rh);
      return rw >= minShape * 3 && rh >= minShape * 3
        && compactness >= 0.07 && compactness < 0.84;
    });
    const fullSpanRadial = radialPool.filter(reg =>
      (reg.x1 - reg.x0 + 1) > W * 0.9 && (reg.y1 - reg.y0 + 1) > H * 0.9);
    const radialExteriorId = fullSpanRadial.length
      ? fullSpanRadial.reduce((a, b) => a.area > b.area ? a : b).id : null;
    const radialCoreRegions = radialPool.filter(reg => reg.id !== radialExteriorId);
    let radialAffinity = 0, radialCoverage = 0, radialUnionAspect = 0;
    if (radialCoreRegions.length) {
      const ux0 = Math.min(...radialCoreRegions.map(r => r.x0));
      const uy0 = Math.min(...radialCoreRegions.map(r => r.y0));
      const ux1 = Math.max(...radialCoreRegions.map(r => r.x1));
      const uy1 = Math.max(...radialCoreRegions.map(r => r.y1));
      const uw = ux1 - ux0 + 1, uh = uy1 - uy0 + 1;
      const ucx = (ux0 + ux1) / 2, ucy = (uy0 + uy1) / 2;
      const centreTolerance = 0.15 * Math.min(uw, uh);
      radialAffinity = radialCoreRegions.filter(r => {
        const dx = Math.max(r.x0 - ucx, 0, ucx - r.x1);
        const dy = Math.max(r.y0 - ucy, 0, ucy - r.y1);
        return Math.hypot(dx, dy) <= centreTolerance;
      }).length / radialCoreRegions.length;
      radialCoverage = radialCoreRegions.reduce((sum, r) => sum + r.area, 0) / N;
      radialUnionAspect = Math.min(uw, uh) / Math.max(uw, uh);
    }
    const radialLike = radialCoreRegions.length >= 4
      && radialAffinity >= 0.62 && radialCoverage >= 0.22 && radialUnionAspect >= 0.68;
    const radialRegionIds = new Set(radialCoreRegions.map(r => r.id));

    // General contour-artwork evidence: enough non-text, non-rectangular flat
    // regions must cover a meaningful part of the image. Counts alone would
    // overfit to resolution and mistake UML glyphs for countries/areas.
    const artworkRegions = regions.filter(reg => {
      if (reg.borderTouch > 0.04 * (2 * (W + H))
          || reg.area < Math.max(80, N * 0.0007) || reg.area > N * 0.22
          || regionMatchesText(reg)) return false;
      // Page background between connectors is empty space, not an area.
      if (enclosedPage(reg, 14)) return false;
      // Background pockets enclosed by connector rings are no artwork areas.
      if (connectorLoopZones.some(zone => bboxIoU(reg, zone) > 0.6)) return false;
      const rw = reg.x1 - reg.x0 + 1, rh = reg.y1 - reg.y0 + 1;
      const compactness = reg.area / Math.max(1, rw * rh);
      if (!(rw >= minShape && rh >= minShape && compactness >= 0.08 && compactness < 0.82)) return false;
      // Filled ellipses and diamonds are nodes; countries and icons fit neither.
      return compactness < 0.42 || !['ellipse', 'rhombus'].some(kind =>
        regionPrimitiveFit(regionLabels, reg.id, { x0: reg.x0, y0: reg.y0, x1: reg.x1, y1: reg.y1, w: rw, h: rh }, W, H, kind) >= 0.84);
    });
    const artworkCoverage = artworkRegions.reduce((sum, r) => sum + r.area, 0) / N;
    const vectorArtworkLike = !radialLike && artworkRegions.length >= 8
      && artworkCoverage >= 0.1
      && recognizedTextCount <= Math.max(20, artworkRegions.length * 0.6);
    const artworkRegionIds = new Set(artworkRegions.map(r => r.id));
    if (radialLike) detectedMode = 'radial';
    if (vectorArtworkLike) {
      detectedMode = 'vector-artwork';
      // Keep only strong OCR in artwork. Weak readings are usually coastlines,
      // hatching or decorative strokes; real annotations survive.
      for (let i = textLabels.length - 1; i >= 0; i--) {
        const t = textLabels[i];
        const conf = t.conf ?? 100;
        const alnum = (t.text.match(/[\p{L}\p{N}]/gu) || []).length;
        if (conf < 70 || (alnum < 3 && conf < 85)) textLabels.splice(i, 1);
      }
    }

    // A coarser color scale reconstructs softly graded surfaces that the
    // precise region channel intentionally splits into bands. Only compact,
    // non-background surfaces qualify, so maps/curves stay in the contour
    // channel and low-contrast page backgrounds cannot leak into cards.
    if (detectedMode === 'diagram') {
      const { regionLabels: surfaceLabels, regions: surfaceRegions } = segmentRegions(px, W, H, 28);
      for (const sr of surfaceRegions) {
        if (sr.borderTouch > 0.04 * (2 * (W + H))
            || sr.area < Math.max(minRegionArea, N * 0.0015) || sr.area > N * 0.32) continue;
        const sw = sr.x1 - sr.x0 + 1, sh = sr.y1 - sr.y0 + 1;
        if (sw < minShape * 2 || sh < minShape * 1.5
            || (sw > W * 0.88 && sh > H * 0.88)) continue;
        const density = sr.area / Math.max(1, sw * sh);
        if (density < 0.76) continue;
        const surfaceBox = { x0: sr.x0, y0: sr.y0, x1: sr.x1, y1: sr.y1, w: sw, h: sh };
        const fillHex = rgbHex(sr.mr, sr.mg, sr.mb);
        if (hexDistToRgb(fillHex, bg) < 9) continue;
        const isInside = (x, y) => surfaceLabels[y * W + x] === sr.id;

        // Prefer the more complete surface over channel-1 cores or precise
        // gradient bands describing the same bbox. Nested icons/text remain:
        // their overlap with the full surface is far below this threshold.
        let mergedSurface = null;
        for (let i = outShapes.length - 1; i >= 0; i--) {
          const s = outShapes[i];
          if (s.dashedFrame || s.hollow) continue;
          const iou = bboxIoU(surfaceBox, s);
          const scx = (s.x0 + s.x1) / 2, scy = (s.y0 + s.y1) / 2;
          const rcx = (sr.x0 + sr.x1) / 2, rcy = (sr.y0 + sr.y1) / 2;
          if (iou > 0.42 || (Math.hypot(scx - rcx, scy - rcy) < 0.08 * Math.max(sw, sh)
              && Math.abs(s.w - sw) < 0.2 * sw && Math.abs(s.h - sh) < 0.2 * sh)) {
            if (!mergedSurface) {
              // Upgrade the existing primitive in place so a genuine border
              // sample survives (important for C4/UML boxes).
              Object.assign(s, surfaceBox, {
                kind: 'rect', fillSample: null, fillHex,
                isInside, sourceDensity: density, fromSurface: true,
              });
              mergedSurface = s;
            } else {
              outShapes.splice(i, 1);
            }
          }
        }
        if (!mergedSurface) {
          outShapes.push({
            ...surfaceBox, kind: 'rect', hollow: false,
            fillSample: null, fillHex, strokeSample: null, strokeHex: 'none',
            isInside, sourceDensity: density, fromSurface: true,
          });
        }
      }
    }

    for (const reg of regions) {
      if (reg.borderTouch > 0.04 * (2 * (W + H))) continue; // page background
      if (reg.area > 0.6 * N) continue;                      // whole-page panel
      const w = reg.x1 - reg.x0 + 1, h = reg.y1 - reg.y0 + 1;
      const compact = reg.area / (w * h);
      const regionFillHex = rgbHex(reg.mr, reg.mg, reg.mb);
      const regionBox = { x0: reg.x0, y0: reg.y0, x1: reg.x1, y1: reg.y1, w, h };

      // OCR-recognised glyphs are also flat color regions. Never turn a large
      // title letter into a custom polygon merely because its silhouette is
      // irregular. Diagram regions are much larger than their contained text;
      // individual glyph regions sit almost completely inside an OCR line.
      const looksLikeRecognizedGlyph = regionMatchesText(reg);
      // Supplement the foreground channel with color-coherent open strokes.
      // Anti-aliased curved/orthogonal arrows often become too thick for the
      // global foreground mask once an arrow head is included. A filled open
      // stroke has one boundary; hollow boxes and table grids have multiple
      // boundaries and are deliberately excluded.
      const regionMassPerSpan = reg.area / Math.max(w, h);
      const possibleRegionLine = detectedMode === 'diagram'
        && !looksLikeRecognizedGlyph && reg.area >= 20 && reg.area < 60000
        && Math.max(w, h) >= 30
        && compact < 0.32 && regionMassPerSpan <= lineThicknessMax * 1.8
        && hexDistToRgb(regionFillHex, bg) >= 38
        && !outShapes.some(s => bboxIoU(regionBox, s) > 0.3);
      if (possibleRegionLine) {
        const boundaryPaths = traceRegionContours(regionLabels, reg.id,
          { x0: reg.x0, y0: reg.y0, x1: reg.x1, y1: reg.y1, w, h }, W, H,
          { tolerance: 1.2, maxPoints: 80 });
        if (boundaryPaths.length === 1) {
          const regionPixels = [];
          for (let ry = reg.y0; ry <= reg.y1; ry++) {
            for (let rx = reg.x0; rx <= reg.x1; rx++) {
              const idx = ry * W + rx;
              if (regionLabels[idx] === reg.id) regionPixels.push(idx);
            }
          }
          const d = diameterOverPixels(regionPixels, W);
          const thickness = reg.area / Math.max(1, d.dist);
          if (thickness <= lineThicknessMax * 1.8
              && d.dist >= Math.max(18, thickness * 3)) {
            const route = simplifyLineRoute(d.path, thickness);
            const candidate = {
              pixels: regionPixels, e1: d.p1, e2: d.p2, pathLen: d.dist,
              thickness, strokeSample: null, strokeHex: regionFillHex,
              dashed: false, route, routeKind: classifyLineRoute(route), fromRegionLine: true,
            };
            // A decomposed line tree already explains this stroke network when
            // both diameter ends are terminals of the same tree.
            const treeTerminal = (point, id) => outLines.some(existing => existing.skeletonTreeId === id
              && [existing.e1, existing.e2].some(end => Math.hypot(end.x - point.x, end.y - point.y) <= 18));
            const duplicateRegionLine = outLines.some(existing => sameLineEndpoints(existing, candidate, 18))
              || outLines.some(existing => existing.skeletonTreeId
                && treeTerminal(candidate.e1, existing.skeletonTreeId) && treeTerminal(candidate.e2, existing.skeletonTreeId));
            if (!duplicateRegionLine) {
              outLines.push(candidate);
            }
            continue;
          }
        }
      }

      if (reg.area < minRegionArea) continue;
      if (w < minShape || h < Math.max(10, minShape * 0.8)) continue;
      if (h <= textHMax * 0.8 && w / h > 6) continue;        // text-line highlight strip
      // The color outside a circular chart can be a large, non-border-touching
      // region when the source has a one-pixel frame. It encloses the chart
      // but is merely the canvas background, not an editable sector.
      if (radialLike && reg.id === radialExteriorId) continue;
      const majorRadialRegion = radialLike && radialRegionIds.has(reg.id);
      const majorArtworkRegion = vectorArtworkLike && artworkRegionIds.has(reg.id);
      if (looksLikeRecognizedGlyph && !majorRadialRegion && !majorArtworkRegion) {
        continue;
      }
      // Background enclosed by a ring of connectors was already rejected as a
      // node by the stroke channel; the flat-region channel must agree.
      if (!majorRadialRegion && hexDistToRgb(regionFillHex, bg) < 12
          && connectorLoopZones.some(zone => bboxIoU(regionBox, zone) > 0.6)) continue;

      // Skip regions that duplicate an already-found shape (bbox IoU), and
      // regions that lie almost entirely inside a channel-1 FILLED body:
      // gradient fills break the region growing into partial stripes which
      // must not become extra shapes. Hollow containers are exempt so real
      // child cards inside them survive.
      const box = regionBox;
      const insideDensePrimitive = outShapes.some(s => !s.hollow && !s.fromRegion && (s.sourceDensity || 0) >= 0.78
        && box.x0 >= s.x0 - 3 && box.x1 <= s.x1 + 3 && box.y0 >= s.y0 - 3 && box.y1 <= s.y1 + 3);
      const insideRegularPrimitive = outShapes.some(s => !s.fromRegion && s.kind === 'rect'
        && s.w * s.h > w * h * 1.25
        && box.x0 >= s.x0 - 3 && box.x1 <= s.x1 + 3
        && box.y0 >= s.y0 - 3 && box.y1 <= s.y1 + 3);
      const nearDensePrimitive = outShapes.some(s => {
        if (s.hollow || s.fromRegion || (s.sourceDensity || 0) < 0.78) return false;
        const ix = Math.min(box.x1, s.x1 + 18) - Math.max(box.x0, s.x0 - 18) + 1;
        const iy = Math.min(box.y1, s.y1 + 18) - Math.max(box.y0, s.y0 - 18) + 1;
        return ix > 0 && iy > 0 && (ix * iy) / Math.max(1, w * h) > 0.45;
      });
      const massPerSpan = reg.area / Math.max(w, h);
      const shadowLike = nearDensePrimitive && hexDistToRgb(regionFillHex, bg) < 115;
      const enclosedBackgroundHole = hexDistToRgb(regionFillHex, bg) < 8
        && outShapes.some(s => s.hollow && bboxIoU(box, s) > 0.58);

      // Concave silhouettes, ring sectors, map areas and other free-form flat
      // regions lose their meaning when collapsed to a bounding rectangle.
      // Preserve their actual boundary as an editable inline draw.io stencil.
      // A small erosion/core check rejects thin connector networks and shadows.
      const localContourCandidate = !radialLike
        && reg.area >= Math.max(minRegionArea, N * 0.0015)
        && !insideDensePrimitive && !insideRegularPrimitive && !shadowLike && !enclosedBackgroundHole
        && hexDistToRgb(regionFillHex, bg) >= 32
        && compact < 0.64 && massPerSpan > Math.max(6, lineThicknessMax * 0.9)
        && w >= minShape * 1.35 && h >= minShape * 1.35;
      const contourCandidate = majorRadialRegion || majorArtworkRegion || localContourCandidate;
      if (contourCandidate) {
        const coreFraction = regionCoreFraction(regionLabels, reg.id, box, W, H, 2);
        if (coreFraction >= (majorRadialRegion || majorArtworkRegion ? 0.08 : 0.18)) {
        const contours = traceRegionContours(regionLabels, reg.id, box, W, H, {
          tolerance: Math.max(0.85, Math.min(W, H) / 850),
          maxPoints: 900,
        });
        const useful = contours.filter(path => path.length >= 3);
        // Four-corner silhouettes are better represented by the native
        // rectangle/rhombus pipeline (and include most gradient fragments).
        // Custom stencils are reserved for genuinely richer boundaries.
        if (useful.length && Math.max(...useful.map(path => path.length)) >= 6) {
          const fillHex = regionFillHex;
          // A clean filled diamond/ellipse often has more than four traced
          // points because of antialiasing and text holes. Compare the entire
          // region mask with ideal primitives before falling back to a custom
          // contour. This is scale/color independent and prevents a decision
          // node from being emitted both as a contour and as a bbox artifact.
          if (!majorRadialRegion && !majorArtworkRegion) {
            const primitiveFits = ['rhombus', 'ellipse'].map(kind => ({
              kind, score: regionPrimitiveFit(regionLabels, reg.id, box, W, H, kind),
            })).sort((a, b) => b.score - a.score);
            if (primitiveFits[0].score >= 0.74
                && primitiveFits[0].score - primitiveFits[1].score >= 0.055) {
              outShapes.push({
                ...box, kind: primitiveFits[0].kind, hollow: false,
                fromRegion: true, primitiveFit: primitiveFits[0].score,
                fillSample: null, fillHex, strokeSample: null, strokeHex: 'none',
                isInside: insideByRegion(reg.id), sourceDensity: compact,
              });
              continue;
            }
          }
          const repeatedRectEvidence = !majorRadialRegion && !majorArtworkRegion
            && outShapes.filter(shape => shape.kind === 'rect' && !shape.fromContour
              && Math.abs(shape.w - w) <= Math.max(8, w * 0.14)
              && Math.abs(shape.h - h) <= Math.max(7, h * 0.16)).length >= 2;
          if (repeatedRectEvidence) {
            outShapes.push({
              ...box, kind: 'rect', hollow: false, fromRegion: true, repeatedRectEvidence: true,
              fillSample: null, fillHex, strokeSample: null, strokeHex: 'none',
              isInside: insideByRegion(reg.id), sourceDensity: compact,
              cornerR: Math.min(w, h) * 0.12,
            });
            continue;
          }
          const traced = {
            ...box, kind: 'contour', hollow: false, fromRegion: true, fromContour: true,
            fillSample: null, fillHex, strokeSample: null, strokeHex: 'none',
            isInside: insideByRegion(reg.id),
            contourPaths: useful.map(path => path.map(p => ({ x: p.x - box.x0, y: p.y - box.y0 }))),
            acceptLabels: false, radialMajor: majorRadialRegion,
            preserveContour: majorRadialRegion || majorArtworkRegion,
          };
          outShapes.push(traced);
          tracedRegions.push(traced);
          continue;
        }
        }
      }

      if (compact < 0.35) continue;                          // thin rings, shadows, line networks
      let dup = false;
      for (const s of outShapes) {
        if (bboxIoU(box, s) > 0.55) { dup = true; break; }
        if (!s.hollow && !s.fromRegion) {
          const ix = Math.min(box.x1, s.x1) - Math.max(box.x0, s.x0) + 1;
          const iy = Math.min(box.y1, s.y1) - Math.max(box.y0, s.y0) + 1;
          if (ix > 0 && iy > 0 && (ix * iy) / (w * h) > 0.85) { dup = true; break; }
        }
      }
      if (dup) continue;

      // Classify via density + corner occupancy on the region mask.
      const isInside = insideByRegion(reg.id);
      const corners = cornersByInside(box, isInside);
      const kind = classifyByCornersAndDensity(corners, compact);

      // Fill color from the region mean; stroke derived from it.
      const fillHex = rgbHex(reg.mr, reg.mg, reg.mb);
      outShapes.push({
        ...box, kind, hollow: false,
        fillSample: null, fillHex,
        strokeSample: null, strokeHex: 'none',
        isInside, fromRegion: true,
      });
    }

    // Channel 1 may already have approximated the same irregular color blob
    // as a rectangle/ellipse/rhombus. Prefer the contour only when geometry
    // and fill color both identify the same source region; unrelated nested
    // objects inside a contour's bounding box must survive.
    if (tracedRegions.length) {
      for (let i = outShapes.length - 1; i >= 0; i--) {
        const s = outShapes[i];
        if (s.fromContour || s.dashedFrame) continue;
        const sFill = s.fillHex || (s.fillSample && s.fillSample.length ? medianColor(s.fillSample, px) : null);
        if (!sFill || sFill[0] !== '#') continue;
        for (const tr of tracedRegions) {
          if (hexDistToHex(sFill, tr.fillHex) > 24) continue;
          const iou = bboxIoU(s, tr);
          const scx = (s.x0 + s.x1) / 2, scy = (s.y0 + s.y1) / 2;
          const tcx = (tr.x0 + tr.x1) / 2, tcy = (tr.y0 + tr.y1) / 2;
          const centersClose = Math.hypot(scx - tcx, scy - tcy) < 0.12 * Math.max(tr.w, tr.h);
          if (iou > 0.42 || (centersClose && Math.abs(s.w - tr.w) < 0.16 * tr.w && Math.abs(s.h - tr.h) < 0.16 * tr.h)) {
            outShapes.splice(i, 1);
            break;
          }
        }
      }
    }


    // Once a topology hypothesis has enough preserved regions, competing
    // bbox primitives and boundary-line interpretations are lower-quality
    // explanations of the same pixels and are removed. OCR remains as
    // independent positioned text, so annotated artwork still works.
    const contourHypothesisWins = (radialLike && tracedRegions.length >= 4)
      || (vectorArtworkLike && tracedRegions.length >= 8);
    if (contourHypothesisWins) {
      for (let i = outShapes.length - 1; i >= 0; i--) {
        if (!outShapes[i].fromContour) outShapes.splice(i, 1);
      }
      outLines.length = 0;
      dashSegs.length = 0;
    }
  }

  // Short stroke pieces immediately beside an OCR box are often the two ends
  // of a connector hidden by its label. Promote them temporarily so the
  // route merger can bridge the labelled gap; unmatched pieces are discarded
  // later and therefore cannot become stray lines or fake dash chains.
  for (let i = outShapes.length <= 60 ? dashSegs.length - 1 : -1; i >= 0; i--) {
    const seg = dashSegs[i];
    // Only fragments that were physically connected to recognized lettering
    // can be the two short ends exposed by erasing that label.  Promoting any
    // ordinary dash merely because a caption is nearby converts a genuine
    // dashed connector/frame into many solid fragments and lets the route
    // merger weave those fragments through the caption.
    if (!seg.fromTextResidual) continue;
    const cx = (seg.x0 + seg.x1) / 2, cy = (seg.y0 + seg.y1) / 2;
    const nearLabel = textLabels.some(t => {
      const dx = Math.max(t.x0 - cx, 0, cx - t.x1);
      const dy = Math.max(t.y0 - cy, 0, cy - t.y1);
      const inside = dx === 0 && dy === 0;
      return !inside && Math.hypot(dx, dy) <= Math.max(18, t.lineH * 1.25);
    });
    if (!nearLabel) continue;
    const d = diameterOverPixels(seg.pixels, W);
    if (d.dist < 5) continue;
    const thickness = seg.area / Math.max(1, d.dist);
    const route = simplifyLineRoute(d.path, thickness);
    outLines.push({
      pixels: seg.pixels, e1: d.p1, e2: d.p2, pathLen: d.dist, thickness,
      strokeSample: samplePixels(seg.pixels, 120), dashed: false,
      route, routeKind: classifyLineRoute(route), bridgeFragment: true,
    });
    bridgeFragmentsPromoted++;
    dashSegs.splice(i, 1);
  }

  // --- dashed lines from small collinear segments ---------------------------
  // Soft drop shadows fragment into small thin blobs along shape edges and
  // would chain into fake dashed lines; their color sits close to the page
  // background, real dashes do not.
  {
    // Chaining is quadratic; photographic speckle must not stall it.
    if (dashSegs.length > 800) dashSegs.length = 0;
    const chains = [];
    for (const chain of chainDashSegments(dashSegs, W, {
      shapes: outShapes, imageArea: N, textLabels,
    })) {
      const hex = medianColor(chain.colorSample, px);
      if (hexDistToRgb(hex, bg) < 50) continue;
      chain.strokeHex = hex;
      chains.push(chain);
    }
    // Four chains forming a closed rectangle are a dashed container frame
    // (C4 boundaries), emit one transparent dashed rect instead of loose lines.
    const { frames, rest } = extractDashedFrames(chains, {
      shapes: outShapes, imageArea: N, textLabels,
    });
    for (const fr of frames) {
      outShapes.push({
        x0: fr.x0, y0: fr.y0, x1: fr.x1, y1: fr.y1,
        w: fr.x1 - fr.x0 + 1, h: fr.y1 - fr.y0 + 1,
        kind: 'rect', hollow: true, dashedFrame: true,
        fillHex: 'none', strokeHex: fr.strokeHex,
        fillSample: null, strokeSample: null, isInside: null,
      });
    }
    for (const chain of rest) {
      // A dashed chain fully inside a filled body is lettering/gradient
      // debris, not a real dashed connector.
      const inFilled = outShapes.some(sh => !sh.hollow && !sh.dashedFrame
        && chain.e1.x >= sh.x0 - 2 && chain.e1.x <= sh.x1 + 2
        && chain.e1.y >= sh.y0 - 2 && chain.e1.y <= sh.y1 + 2
        && chain.e2.x >= sh.x0 - 2 && chain.e2.x <= sh.x1 + 2
        && chain.e2.y >= sh.y0 - 2 && chain.e2.y <= sh.y1 + 2);
      if (inFilled) continue;
      outLines.push({
        pixels: null, e1: chain.e1, e2: chain.e2,
        pathLen: chain.pathLen || Math.hypot(chain.e2.x - chain.e1.x, chain.e2.y - chain.e1.y),
        thickness: chain.thickness,
        strokeSample: chain.colorSample, strokeHex: chain.strokeHex, dashed: true,
        route: chain.route || [chain.e1, chain.e2],
        routeKind: classifyLineRoute(chain.route || [chain.e1, chain.e2]),
      });
    }
  }

  // Shapes sitting inside dropped lettering zones are letter debris (the
  // counters of a B, dots of an i), never real diagram objects.
  if (glyphZones.length) {
    for (let i = outShapes.length - 1; i >= 0; i--) {
      const s = outShapes[i];
      if (s.preserveContour) continue;
      const sArea = s.w * s.h;
      for (const z of glyphZones) {
        const zw = z.x1 - z.x0 + 1, zh = z.y1 - z.y0 + 1;
        const ix = Math.min(s.x1, z.x1) - Math.max(s.x0, z.x0) + 1;
        const iy = Math.min(s.y1, z.y1) - Math.max(s.y0, z.y0) + 1;
        if (ix > 0 && iy > 0 && (ix * iy) / sArea > 0.8 && sArea < zw * zh * 1.2) {
          outShapes.splice(i, 1);
          break;
        }
      }
    }
  }

  // --- corner radius for rectangles -----------------------------------------
  // Filled gradients can make the segmentation density look elliptical even
  // though the source has four continuous sides. Re-check the original
  // foreground evidence along each bbox side before committing to ellipse or
  // diamond semantics. Genuine curved/diagonal shapes lack this four-side
  // support and are unaffected.

  for (const s of outShapes) {
    if (s.kind === 'ellipse' || s.kind === 'rhombus') {
      s.rectEdgeEvidence = filledRectangleEdgeEvidence(s, fg, W, H);
      const rectThreshold = s.kind === 'rhombus' && s.hollow && s.w * s.h >= N * 0.012 ? 0.6 : 0.7;
      if (s.rectEdgeEvidence >= rectThreshold) { s.kind = 'rect'; s.reclassifiedRect = true; }
    }
  }
  for (const s of outShapes) {
    if (s.kind !== 'rect' || !s.isInside) continue;
    s.cornerR = measureCornerRadius(s, s.isInside, W, H);
    if (s.reclassifiedRect) s.cornerR = Math.min(s.cornerR, Math.min(s.w, s.h) * 0.18);
  }

  // --- colors ---------------------------------------------------------------
  // Global OCR engines frequently classify diagrams as illustrations/tables
  // and omit labels inside individual nodes. When coverage of substantial
  // shapes is low, re-read a bounded number of shape crops with PSM 6. This
  // is evidence-driven (coverage + geometry), never tied to a diagram type.
  if (ocr && ocrUsed && (detectedMode === 'diagram' || detectedMode === 'radial')) {
    const substantial = outShapes.filter(s => !s.dashedFrame
      && (s.acceptLabels !== false || s.preserveContour)
      && s.w * s.h >= N * 0.008 && s.w * s.h <= N * 0.22
      && s.w >= Math.max(36, minShape * 2.2) && s.h >= Math.max(24, minShape * 1.4));
    const hasUsableLabel = shape => textLabels.some(t => (t.conf ?? 0) >= 45
      && shapeContainsLabelCenter(shape, (t.x0 + t.x1) / 2, (t.y0 + t.y1) / 2, 2));
    const covered = substantial.filter(hasUsableLabel).length;
    const uncovered = substantial.filter(shape => !hasUsableLabel(shape));
    // Coverage is evaluated per object. A diagram with five well-recognised
    // nodes and one missed caption still needs that sixth crop checked; a
    // global percentage gate would skip exactly these isolated labels.
    if (uncovered.length) {
      progress('Checking node labels', 0.78);
      const targets = [];
      const targetPool = covered / Math.max(1, substantial.length) < 0.68
        ? substantial : uncovered;
      for (const candidate of targetPool.sort((a, b) => (b.w * b.h) - (a.w * a.h))) {
        if (!targets.some(existing => bboxIoU(candidate, existing) >= 0.72)) targets.push(candidate);
        if (targets.length >= 14) break;
      }
      for (const shape of targets) {
        if (signal?.aborted) progress('Checking node labels', 0.79);
        const marginX = Math.max(2, Math.round(shape.w * (shape.kind === 'rhombus' ? 0.18
          : shape.kind === 'ellipse' ? 0.14 : shape.kind === 'contour' ? 0.12 : 0.04)));
        const marginY = Math.max(2, Math.round(shape.h * (shape.kind === 'rhombus' ? 0.20
          : shape.kind === 'ellipse' ? 0.14 : shape.kind === 'contour' ? 0.19 : 0.06)));
        const sx = Math.max(0, shape.x0 + marginX), sy = Math.max(0, shape.y0 + marginY);
        const sw = Math.max(1, Math.min(W - sx, shape.w - marginX * 2));
        const sh = Math.max(1, Math.min(H - sy, shape.h - marginY * 2));
        if (sw < 20 || sh < 14) continue;
        const scale = Math.max(1.5, Math.min(3, 620 / sw));
        const crop = cutout({ x: sx, y: sy, w: sw, h: sh }, Math.max(1, Math.round(sw * scale)), Math.max(1, Math.round(sh * scale)));
        const cropCtx = crop.getContext('2d');
        if (shape.kind === 'contour' && /^#[0-9a-f]{6}$/i.test(shape.fillHex || '')) {
          const fill = [
            parseInt(shape.fillHex.slice(1, 3), 16),
            parseInt(shape.fillHex.slice(3, 5), 16),
            parseInt(shape.fillHex.slice(5, 7), 16),
          ];
          const cropImage = cropCtx.getImageData(0, 0, crop.width, crop.height);
          const cropPixels = cropImage.data;
          const contrast = new Uint8Array(crop.width * crop.height);
          for (let ci = 0, cp = 0; ci < contrast.length; ci++, cp += 4) {
            contrast[ci] = Math.min(255, (Math.abs(cropPixels[cp] - fill[0])
              + Math.abs(cropPixels[cp + 1] - fill[1])
              + Math.abs(cropPixels[cp + 2] - fill[2])) / 3);
          }
          const contrastThreshold = Math.max(12, Math.min(55, otsu(contrast)));
          for (let ci = 0, cp = 0; ci < contrast.length; ci++, cp += 4) {
            const ink = contrast[ci] >= contrastThreshold ? 0 : 255;
            cropPixels[cp] = ink; cropPixels[cp + 1] = ink; cropPixels[cp + 2] = ink;
            cropPixels[cp + 3] = 255;
          }
          cropCtx.putImageData(cropImage, 0, 0);
        }
        try {
          const local = await ocr(crop, { pageSegMode: '6', signal });
          for (const line of local.lines || []) {
            if (!line?.text?.trim() || (line.conf ?? 0) < 55 || !line.bbox
                || !/[\p{L}\p{N}]/u.test(line.text)) continue;
            const b = line.bbox;
            const cropEdgePad = Math.max(2, Math.min(crop.width, crop.height) * 0.008);
            if (b.x0 <= cropEdgePad || b.y0 <= cropEdgePad
                || b.x1 >= crop.width - cropEdgePad || b.y1 >= crop.height - cropEdgePad) continue;
            const targeted = {
              text: repairTerms(line.text.trim()), conf: line.conf, source: 'targeted',
              x0: sx + b.x0 / scale, y0: sy + b.y0 / scale,
              x1: sx + b.x1 / scale, y1: sy + b.y1 / scale,
              lineH: (b.y1 - b.y0) / scale,
              emPx: Number.isFinite(line.emPx) ? line.emPx / scale : null,
            };
            targeted.emPx = measureTextEm(px, W, H, targeted, targeted.text) ?? targeted.emPx;
            // A local OCR pass is deliberately permissive and can hallucinate
            // labels on flat fills (or replay coordinates from another crop).
            // Accept its result only when the corresponding source rectangle
            // contains real tonal variation that can physically form glyphs.
            // This is image evidence, not a vocabulary or diagram-specific
            // rule, and therefore also works for previously unseen labels.
            const bx0 = Math.max(0, Math.floor(targeted.x0));
            const by0 = Math.max(0, Math.floor(targeted.y0));
            const bx1 = Math.min(W - 1, Math.ceil(targeted.x1));
            const by1 = Math.min(H - 1, Math.ceil(targeted.y1));
            let lumMin = 255, lumMax = 0, lumSum = 0, lumSqSum = 0, lumCount = 0;
            for (let py = by0; py <= by1; py++) for (let pxX = bx0; pxX <= bx1; pxX++) {
              const pi = (py * W + pxX) * 4;
              const lum = 0.2126 * px[pi] + 0.7152 * px[pi + 1] + 0.0722 * px[pi + 2];
              lumMin = Math.min(lumMin, lum); lumMax = Math.max(lumMax, lum);
              lumSum += lum; lumSqSum += lum * lum; lumCount++;
            }
            const lumMean = lumSum / Math.max(1, lumCount);
            const lumStdDev = Math.sqrt(Math.max(0,
              lumSqSum / Math.max(1, lumCount) - lumMean * lumMean));
            if (lumCount < 8 || lumMax - lumMin < 14 || lumStdDev < 3.5) continue;
            const tcx = (targeted.x0 + targeted.x1) / 2;
            const tcy = (targeted.y0 + targeted.y1) / 2;
            const repeatsDiscardedDash = !clearlyLettering(targeted) && discardedDashOcrZones.some(zone => {
              const pad = Math.max(5, Math.min(zone.lineH, targeted.lineH || zone.lineH) * 0.55);
              return tcx >= zone.x0 - pad && tcx <= zone.x1 + pad
                && tcy >= zone.y0 - pad && tcy <= zone.y1 + pad;
            });
            if (!repeatsDiscardedDash) {
              mergeOcrCandidate(textLabels, targeted);
            }
          }
        } catch (error) {
          if (error?.name === 'AbortError') throw error;
        }
      }
    }
  }

  // B4: glyph runs that no OCR line covers yet (typically connector captions
  // outside nodes) get a single-line OCR pass on an upscaled crop.
  if (ocr && ocrUsed && glyphRuns.length) {
    // Captions inside nodes are read by the per-shape pass; this pass only
    // handles lettering outside nodes so no area is read twice.
    const insideNode = run => outShapes.some(shape => !shape.dashedFrame && !shape.rebuiltContainer
      && shape.w * shape.h < N * 0.25
      && shapeContainsLabelCenter(shape, (run.x0 + run.x1) / 2, (run.y0 + run.y1) / 2, 2));
    const uncovered = glyphRuns.filter(run => run.x1 - run.x0 + 1 >= run.lineH * 2.5
      && !insideNode(run) && !textLabels.some(t => {
      const ix = Math.min(run.x1, t.x1) - Math.max(run.x0, t.x0) + 1;
      const iy = Math.min(run.y1, t.y1) - Math.max(run.y0, t.y0) + 1;
      return ix > 0 && iy > 0 && ix * iy >= (run.x1 - run.x0 + 1) * (run.y1 - run.y0 + 1) * 0.4;
    }));
    if (uncovered.length && uncovered.length <= 24) {
      progress('Checking labels', 0.8);
      // Widest runs first: whole captions rather than stray letter groups.
      uncovered.sort((a, b) => (b.x1 - b.x0) - (a.x1 - a.x0));
      for (const run of uncovered.slice(0, 6)) {
        // Tight horizontal margin: connector stubs beside a caption would be
        // read as dashes or plus signs.
        const padX = Math.max(2, Math.round(run.lineH * 0.25));
        const padY = Math.max(3, Math.round(run.lineH * 0.6));
        const sx = Math.max(0, run.x0 - padX), sy = Math.max(0, run.y0 - padY);
        const sw = Math.min(W - sx, run.x1 - run.x0 + 1 + padX * 2);
        const sh = Math.min(H - sy, run.y1 - run.y0 + 1 + padY * 2);
        const scale = Math.max(2, Math.min(4, 30 / Math.max(1, run.lineH)));
        const crop = cutout({ x: sx, y: sy, w: sw, h: sh }, Math.max(1, Math.round(sw * scale)), Math.max(1, Math.round(sh * scale)));
        try {
          const local = await ocr(crop, { pageSegMode: '7', signal });
          for (const line of local.lines || []) {
            if (!line?.text?.trim() || (line.conf ?? 0) < 50 || !line.bbox
                || !/[\p{L}\p{N}]{2,}/u.test(line.text)) continue;
            const b = line.bbox;
            const text = repairTerms(line.text.trim().replace(/^[^\p{L}\p{N}([]+|[^\p{L}\p{N})\].!?]+$/gu, '').trim());
            if (!text) continue;
            const candidate = {
              text, conf: line.conf, source: 'glyph-run',
              x0: sx + b.x0 / scale, y0: sy + b.y0 / scale,
              x1: sx + b.x1 / scale, y1: sy + b.y1 / scale,
              lineH: (b.y1 - b.y0) / scale,
              emPx: Number.isFinite(line.emPx) ? line.emPx / scale : null,
            };
            candidate.emPx = measureTextEm(px, W, H, candidate, candidate.text) ?? candidate.emPx;
            mergeOcrCandidate(textLabels, candidate);
          }
        } catch (error) {
          if (error?.name === 'AbortError') throw error;
        }
      }
    }
  }

  for (const s of outShapes) {
    if (!s.fillHex) {
      s.fillHex = s.hollow
        ? (s.fillSample && s.fillSample.length ? medianColor(s.fillSample, px) : '#ffffff')
        : medianColor(s.fillSample, px);
    }
    if (!s.strokeHex) {
      if (s.hollow) {
        s.strokeHex = medianColor(s.strokeSample, px);
      } else {
        // A filled body gets a stroke only when its contour clearly differs
        // from the fill AND does not merely drift towards the page background
        // (that would be the anti-aliasing ring, not a real border).
        const contourHex = s.strokeSample && s.strokeSample.length ? medianColor(s.strokeSample, px) : null;
        if (contourHex && s.fillHex && s.fillHex[0] === '#'
            && hexDistToHex(contourHex, s.fillHex) > 28
            && hexDistToRgb(contourHex, bg) > hexDistToRgb(s.fillHex, bg) + 10) {
          s.strokeHex = contourHex;
        } else {
          s.strokeHex = 'none';
        }
      }
    }
  }
  for (const l of outLines) {
    if (!l.strokeHex) l.strokeHex = medianColor(l.strokeSample, px);
  }

  // --- evidence graph and global reconstruction ----------------------------
  // Preserve competing interpretations until this point. In particular, a
  // set of strokes may still be independent lines or one partially occluded
  // container. The global pass explains supported perimeter strokes exactly
  // once and leaves all non-selected evidence untouched for review/debugging.
  let evidenceGraph = null, strokeGraph = null, reconstruction = null;
  let connectorTopology = null;
  const reconstructedContainerLines = [];
  try {
    // Arrow evidence must participate in the candidate competition before
    // lines are converted to edges. A directed loop is never silently turned
    // into a container merely because its route encloses other objects.
    for (const line of outLines) {
      if (!line.pixels?.length || line.hasArrowEvidence !== undefined) continue;
      const radius = Math.max(7, line.thickness * 3);
      const atStart = countNear(line.pixels, line.e1, radius, W);
      const atEnd = countNear(line.pixels, line.e2, radius, W);
      const ratio = Math.max(atStart, atEnd) / Math.max(1, Math.min(atStart, atEnd));
      line.hasArrowEvidence = ratio >= 1.45;
      line.arrowEvidenceRatio = ratio;
      line.arrowAtE1Evidence = line.hasArrowEvidence && atStart > atEnd;
    }
    evidenceGraph = createEvidenceGraph({
      width: W, height: H, shapes: outShapes, strokes: outLines, texts: textLabels,
    });
    strokeGraph = buildStrokeGraph(evidenceGraph);
    reconstruction = reconstructEvidence(evidenceGraph, strokeGraph);

    const sourceLines = new Map(evidenceGraph.evidence.strokes.map(evidence => [
      evidence.id, outLines[evidence.sourceRef.index],
    ]));
    const claimedLines = new Set();
    for (const candidate of reconstruction.selected) {
      const reconstructed = {
        x0: candidate.box.x, y0: candidate.box.y,
        x1: candidate.box.x + candidate.box.w, y1: candidate.box.y + candidate.box.h,
        w: candidate.box.w + 1, h: candidate.box.h + 1,
        kind: 'rect', hollow: true, fillHex: 'none',
        strokeHex: candidate.style.stroke || '#000000',
        strokeSample: null, fillSample: null, isInside: null,
        cornerR: candidate.cornerRadius || 0,
        rebuiltContainer: true, acceptLabels: true,
        rebuiltEvidence: {
          candidateId: candidate.id, score: candidate.score,
          supportStrokeIds: [...candidate.supportStrokeIds],
          visibleCoverage: candidate.evidence.visibleCoverage,
          effectiveCoverage: candidate.evidence.effectiveCoverage,
          perimeterFit: candidate.evidence.perimeterFit,
          occlusionSupport: candidate.evidence.occlusionSupport,
          weakArrowEvidence: candidate.evidence.weakArrowEvidence,
        },
      };
      const duplicate = outShapes.find(shape => bboxIoU(shape, reconstructed) >= 0.72
        && shape.w * shape.h >= reconstructed.w * reconstructed.h * 0.68);
      if (duplicate) {
        duplicate.rebuiltContainer = true;
        duplicate.rebuiltEvidence = reconstructed.rebuiltEvidence;
        duplicate.cornerR = Math.max(duplicate.cornerR || 0, reconstructed.cornerR || 0);
      } else {
        outShapes.push(reconstructed);
      }
      for (const id of candidate.supportStrokeIds) {
        const line = sourceLines.get(id);
        if (line) {
          claimedLines.add(line);
          line.candidateId = candidate.id;
          reconstructedContainerLines.push(line);
        }
      }
    }
    if (claimedLines.size) {
      for (let index = outLines.length - 1; index >= 0; index--) {
        if (claimedLines.has(outLines[index])) outLines.splice(index, 1);
      }
    }
  } catch (error) {
    // The shapes and strokes found so far stand on their own: a failure here
    // must never keep the user from getting a result.
    console.warn('Global reconstruction skipped:', error);
    evidenceGraph = null; strokeGraph = null; reconstruction = null;
  }

  // --- assemble cells -------------------------------------------------------
  outShapes.sort((a, b) => (b.w * b.h) - (a.w * a.h)); // big containers first (behind)
  mergeDuplicateShapes(outShapes);
  // A filled node with a thin, uniformly colored outline is ONE object. The
  // outline is measured from perpendicular profiles, so the stroke gets its
  // core color (not an anti-aliasing mixture) and width, and the geometry
  // moves onto the stroke centre line exactly like draw.io's own geometry.
  if (detectedMode === 'diagram') {
    absorbBorderRings(outShapes, px, W, H, bg);
    // Ring pixels are explained now: strokes traced along an absorbed ring,
    // and reconstructed containers made only of such strokes, are no
    // independent objects.
    const rings = outShapes.filter(shape => shape.ringBox);
    if (rings.length) {
      for (let index = outLines.length - 1; index >= 0; index--) {
        if (strokeOnRings(outLines[index], rings) >= 0.9) outLines.splice(index, 1);
      }
      for (let index = outShapes.length - 1; index >= 0; index--) {
        const shape = outShapes[index];
        if (!shape.rebuiltContainer || shape.ringBox || !shape.rebuiltEvidence) continue;
        const support = reconstructedContainerLines.filter(line => line.candidateId === shape.rebuiltEvidence.candidateId);
        const length = support.reduce((sum, line) => sum + (line.pathLen || 0), 0);
        const onRings = support.reduce((sum, line) => sum + (line.pathLen || 0) * strokeOnRings(line, rings), 0);
        if (support.length && onRings >= length * 0.7) outShapes.splice(index, 1);
      }
    }
  }
  let cellsXml = '';
  const stats = {
    shapes: 0, edges: 0, freeLines: 0, texts: 0, contours: 0,
    mode: detectedMode, ocr: ocrUsed, gridLines: grid.count, captureFrame: captureFrame?.kind || null,
    reconstructedContainers: reconstruction?.selected.length || 0,
  };

  // Read every node from the inside out. Fixes the primitive type
  // (ellipse, rhombus, cylinder) and recovers captioned nodes whose outline
  // was lost to docked connectors.
  if (detectedMode === 'diagram' && outShapes.length <= 160) {
    // A "filled" body must be filled: a tangle of connectors reports its line
    // colour as fill, but hardly any pixel of its box has that colour.
    for (let i = outShapes.length - 1; i >= 0; i--) {
      const s = outShapes[i];
      if (s.hollow || s.dashedFrame || s.kind === 'contour' || s.fillHex?.[0] !== '#' || s.w * s.h < 1600) continue;
      let hit = 0, n = 0;
      for (let a = 1; a < 24; a++) for (let b = 1; b < 24; b++) {
        const p = (Math.floor(s.y0 + s.h * b / 24) * W + Math.floor(s.x0 + s.w * a / 24)) * 4;
        n++;
        if (hexDistToRgb(s.fillHex, [px[p], px[p + 1], px[p + 2]]) < 40) hit++;
      }
      if (hit < n * 0.22) outShapes.splice(i, 1);
    }
    stats.nodeProbe = applyNodeProbes({ shapes: outShapes, texts: textLabels, regions: flatRegions, px, W, H, N, bg });
  }

  // Per-shape OCR (C1): re-read node interiors and container title zones
  // whose glyph ink the page-wide pass did not explain confidently. Runs
  // after the global reconstruction so reconstructed containers take part.
  if (ocr && ocrUsed && (detectedMode === 'diagram' || detectedMode === 'radial')) {
    progress('Reading node labels', 0.8);
    stats.perShapeOcr = await readShapeLabels({
      ocr, signal, px: textPx, fine, fg, W, H, N, shapes: outShapes, textLabels, discardedDashOcrZones,
      budgetMs: Math.max(4000, globalOcrMs * 0.8),
      measureEm: label => measureTextEm(px, W, H, label, label.text),
    });
  }
  if (ocrUsed && detectedMode === 'diagram') dropGiantReadings(textLabels);
  for (const s of outShapes) { s.cellId = uid('v'); s.labels = []; }

  const labelContainers = new Set(detectedMode === 'diagram' ? outShapes.filter(parent => {
    if (parent.kind !== 'rect' && !parent.dashedFrame) return false;
    if (parent.w * parent.h < N * 0.08) return false;
    const children = outShapes.filter(child => child !== parent
      && child.w * child.h < parent.w * parent.h * 0.55
      && child.x0 >= parent.x0 - 2 && child.x1 <= parent.x1 + 2
      && child.y0 >= parent.y0 - 2 && child.y1 <= parent.y1 + 2);
    return children.length >= 2;
  }) : []);
  for (const shape of outShapes) {
    const aspect = Math.min(shape.w, shape.h) / Math.max(1, Math.max(shape.w, shape.h));
    const embeddedChildren = outShapes.filter(child => child !== shape
      && child.w * child.h < shape.w * shape.h * 0.55
      && child.x0 >= shape.x0 - 2 && child.x1 <= shape.x1 + 2
      && child.y0 >= shape.y0 - 2 && child.y1 <= shape.y1 + 2).length;
    const weakClosedPrimitive = ['rhombus', 'ellipse'].includes(shape.kind)
      && shape.hollow && !shape.fromRegion
      && embeddedChildren < 2
      && shape.outlineSupport != null && shape.outlineSupport < 0.68;
    const extremeEllipse = shape.kind === 'ellipse' && aspect < 0.32
      && Math.max(shape.w, shape.h) > Math.min(W, H) * 0.25
      && embeddedChildren < 2
      && !shape.primitiveFit;
    if (outShapes.length < 30 && !shape.probed && (weakClosedPrimitive || extremeEllipse)) {
      shape.likelyConnectorLoop = true;
      shape.acceptLabels = false;
    }
  }

  // Attach text labels to the innermost containing shape. Dashed container
  // frames are excluded here: they must not swallow the labels of everything
  // inside them (they only own their top title strip, handled below).
  const freeTexts = [];
  for (const t of textLabels) {
    const alnum = (t.text.match(/[\p{L}\p{N}]/gu) || []).length;
    if (!/[\p{L}]/u.test(t.text) && alnum <= 2 && (t.conf ?? 100) < 80) continue;
    const cx = (t.x0 + t.x1) / 2, cy = (t.y0 + t.y1) / 2;
    let best = null;
    for (const s of outShapes) {
      if (s.dashedFrame || s.acceptLabels === false) continue;
      if (labelContainers.has(s) && cy > s.y0 + Math.max(48, s.h * 0.14)) continue;
      const textW = t.x1 - t.x0 + 1;
      const tightGlyph = s.h <= Math.max(34, t.lineH * 1.45)
        && s.w <= Math.max(40, textW * 1.22);
      if (!tightGlyph && shapeContainsLabelCenter(s, cx, cy, 4)) {
        if (!best || s.w * s.h < best.w * best.h) best = s;
      }
    }
    if (best) best.labels.push(t);
    else freeTexts.push(t);
  }

  normalizeRepeatedShapeKinds(outShapes);

  const shapeConflicts = resolveOverlappingShapeCandidates(outShapes);

  // Dense real diagrams contain arrow heads, component glyphs and line loops
  // that are locally closed and therefore look like shapes. Remove only
  // unsupported, unlabeled interpretations; filled treemap tiles, labeled
  // decisions and genuine connected symbols remain untouched.
  pruneDecorativeShapes(outShapes, outLines, textLabels, N);
  const suppressedConnectorGlyphs = suppressConnectorGlyphShapes(outShapes, outLines, N);
  const annotationGroups = detectTabularAnnotations(outShapes, N);

  // Edges: snap line endpoints to shapes.
  // Distance to the shape BORDER: points deep inside a container are far
  // from it, so inner connectors snap to the actual child boxes instead.
  const snapDist = (p, s) => {
    if (p.x >= s.x0 && p.x <= s.x1 && p.y >= s.y0 && p.y <= s.y1) {
      return Math.min(p.x - s.x0, s.x1 - p.x, p.y - s.y0, s.y1 - p.y);
    }
    const dx = Math.max(s.x0 - p.x, 0, p.x - s.x1);
    const dy = Math.max(s.y0 - p.y, 0, p.y - s.y1);
    return Math.hypot(dx, dy);
  };

  // Reunite collinear line fragments. Connectors get chopped in two when a
  // label sits ON the line (C4/PlantUML draws it that way); wide gaps are
  // accepted only when a recognized text sits in the gap.
  const rectangularTiles = outShapes.filter(shape => shape.kind === 'rect' && !shape.dashedFrame);
  const nestedRectangles = rectangularTiles.filter(child => rectangularTiles.some(parent => parent !== child
    && parent.w * parent.h > child.w * child.h * 1.3
    && child.x0 >= parent.x0 - 2 && child.x1 <= parent.x1 + 2
    && child.y0 >= parent.y0 - 2 && child.y1 <= parent.y1 + 2)).length;
  const tiledSurface = outShapes.length >= 40
    && rectangularTiles.length / outShapes.length >= 0.92
    && rectangularTiles.reduce((sum, shape) => sum + shape.w * shape.h, 0) / N >= 0.65
    && nestedRectangles / rectangularTiles.length < 0.08;
  if (tiledSurface) outLines.length = 0;
  // Unread lettering (glyph runs) explains a gap in a connector just like an
  // OCR caption does.
  const gapLabels = textLabels.concat(glyphRuns
    .filter(run => !textLabels.some(t => bboxIoU(t, run) > 0.3))
    .map(run => ({ text: '', x0: run.x0, y0: run.y0, x1: run.x1, y1: run.y1, lineH: run.lineH })));
  lineFragmentsMerged = mergeCollinearLines(outLines, gapLabels, {
    allowCurvedLabels: outLines.length < 260,
    shapes: outShapes,
  });
  stats.lineFragmentsMerged = lineFragmentsMerged;
  stats.bridgeFragmentsPromoted = bridgeFragmentsPromoted;
  const suppressedAnnotationLines = suppressAnnotationGridLines(outLines, annotationGroups);
  if (reconstruction) {
    connectorTopology = solveConnectorTopology({
      width: W, height: H, shapes: outShapes, lines: outLines,
    });
    stats.globalConnectorCandidates = connectorTopology.metrics.candidateCount;
    stats.globalConnectors = connectorTopology.metrics.selectedCount;
    stats.unresolvedGlobalConnectors = connectorTopology.metrics.unresolvedCount;
  }
  const globalConnectorByLine = new Map((connectorTopology?.selected || [])
    .map(candidate => [candidate.lineIndex, candidate]));
  // Selected container strokes are not emitted as loose lines, but
  // remain valid proof that the source contains deliberate diagram strokes.
  // Later topology inference may use that fact without reclaiming their
  // pixels as connectors.
  const lineEvidence = [...reconstructedContainerLines, ...outLines];
  for (let i = outLines.length - 1; i >= 0; i--) {
    if (outLines[i].bridgeFragment) outLines.splice(i, 1);
  }

  // Discarded shapes took their captions along; they still stand in the picture.
  for (const t of textLabels) {
    if ((t.conf ?? 100) >= 60 && (t.text.match(/[\p{L}\p{N}]/gu) || []).length >= 2 && !freeTexts.includes(t) && !outShapes.some(s => (s.labels || []).includes(t))) freeTexts.push(t);
  }
  releaseScatteredLabels(outShapes, freeTexts, N);
  if (cutOut) for (const s of outShapes) {
    // Next to pictograms an unfilled surface with a caption at its rim is a
    // pocket between connectors; the caption belongs to the pictogram.
    if (!s.labels?.length || !(s.fillHex === 'none' || (s.fillHex?.[0] === '#' && hexDistToRgb(s.fillHex, bg) < 10))) continue;
    const x = (Math.min(...s.labels.map(t => t.x0)) + Math.max(...s.labels.map(t => t.x1))) / 2, y = (Math.min(...s.labels.map(t => t.y0)) + Math.max(...s.labels.map(t => t.y1))) / 2;
    if (Math.abs(x - (s.x0 + s.x1) / 2) < s.w * 0.2 && Math.abs(y - (s.y0 + s.y1) / 2) < s.h * 0.25) continue;
    freeTexts.push(...s.labels); s.labels = [];
  }
  for (const shape of outShapes) if (shape.kind === 'contour' && detectedMode === 'diagram') trimContour(shape, textLabels);
  // An arrow head that stops short of its target is no node of its own.
  if (detectedMode === 'diagram') for (let i = outShapes.length - 1; i >= 0; i--) {
    const s = outShapes[i];
    if (!(s.labels || []).some(t => (t.conf ?? 0) >= 75) && isLooseArrowHead(px, W, H, s, bg)) outShapes.splice(i, 1);
  }
  if (detectedMode === 'diagram') releaseCaptionChips(outShapes, freeTexts, px, W, H, bg);
  if (detectedMode === 'diagram') joinCutBars(outShapes, px, W, H);
  const inserted = cutOut ? insertPeeled(peeled, outShapes, freeTexts, { px, W, H }) : null;
  if (inserted) stats.symbols = { symbols: peeled.symbols.length, frames: peeled.frames.length };

  // Connectors are traced from node to node instead of being read
  // off connected pixel components (see recognition/tracer.js). The component
  // lines above only served shape reconstruction and stay as a fallback.
  let edgeInk = fg;
  if (detectedMode === 'diagram') attachHeads(outShapes, px, W, H, bg);
  const trace = captions => traceDiagramConnectors({ released: t => { if (!freeTexts.includes(t)) freeTexts.push(t); },
     px, W, H, fg, shapes: outShapes, texts: captions.concat(inserted?.overlays || []), labelContainers, bg,
    // Grid remains beside node outlines are fainter than any connector.
    inkThreshold: grid.count ? Math.max(26, Math.min(48, grid.level * 1.35)) : 26 });
  if (detectedMode === 'diagram' && !tiledSurface && ocr && ocrUsed) stats.reread = await rereadDoubtful(freeTexts, { ocr, signal, px, fine, W, H });
  let traced = detectedMode === 'diagram' && !tiledSurface && outShapes.length
    ? trace(gapLabels) : null;
  if (traced && ocr && ocrUsed) {
    // Captions the page-wide pass missed sit on the traced routes. Once read,
    // they are obstacles instead of strokes, so the routes are traced again.
    const added = await readRouteCaptions({ traced, ocr, signal, px, W, H, texts: textLabels });
    stats.routeCaptions = added.length;
    if (added.length) {
      freeTexts.push(...added);
      const joined = result => result.lines.filter(line => line.startShape && line.endShape).length;
      const again = trace(gapLabels.concat(added));
      if (joined(again) >= joined(traced)) traced = again;
    }
  }
  if (traced) {
    edgeInk = traced.ink;
    // What is left of the outline of a frame that was cut out is no connector.
    const outlines = outShapes.filter(shape => shape.peeled === 'frame');
    if (outlines.length) traced.lines = traced.lines.filter(line => {
      let on = 0, all = 0;
      for (let i = 1; i < line.route.length; i++) {
        const a = line.route[i - 1], b = line.route[i], len = Math.hypot(b.x - a.x, b.y - a.y);
        for (let t = 0; t < len; t += 4) {
          const x = a.x + (b.x - a.x) * t / len, y = a.y + (b.y - a.y) * t / len;
          all++;
          if (outlines.some(shape => shapeOutlineDistance(shape, { x, y }) <= 4)) on++;
        }
      }
      return on < all * 0.8;
    });
    outLines.length = 0;
    outLines.push(...traced.lines);
    globalConnectorByLine.clear();
    stats.tracedConnectors = traced.lines.length;
    for (let i = freeTexts.length - 1; i >= 0; i--) {
      const t = freeTexts[i];
      if (outShapes.some(shape => shape.tracedFrame && shape.labels.includes(t))) { freeTexts.splice(i, 1); continue; }
      // Unsure scraps on a dashed connector are its dashes.
      const scrap = (t.text.match(/[\p{L}\p{N}]/gu) || []).length <= 5 && (t.conf ?? 100) < 78
        && traced.lines.some(line => line.dashed && pointRouteDist((t.x0 + t.x1) / 2, (t.y0 + t.y1) / 2, line.route) <= 6);
      if (scrap || traced.strokeCaptions.includes(t)) freeTexts.splice(i, 1);
    }
  }

  const edges = [];
  const boundaryEdges = [];
  const freeLines = [];
  const inferredTextOwners = new Map();
  const denseTopology = outShapes.length >= 25 && outLines.length >= 15;
  for (let lineIndex = 0; lineIndex < outLines.length; lineIndex++) {
    const l = outLines[lineIndex];
    const globalAttachment = globalConnectorByLine.get(lineIndex) || null;
    const r = Math.max(denseTopology ? 30 : 18, l.thickness * 4);
    const near = (p) => {
      let best = null, bestD = r;
      for (const s of outShapes) {
        if (s.structuralRole === 'annotation') continue;
        const d = snapDist(p, s);
        if (d < bestD) { bestD = d; best = s; }
      }
      return best;
    };
    // Directional fallback: an arrow ending short of its target still binds
    // when the extension of its direction hits a shape border within reach.
    const nearDirectional = (p, other) => {
      const dx = p.x - other.x, dy = p.y - other.y;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len, uy = dy / len;
      for (let t = 4; t <= (denseTopology ? 60 : 36); t += 4) {
        const q = { x: p.x + ux * t, y: p.y + uy * t };
        for (const s of outShapes) {
          if (s.structuralRole === 'annotation') continue;
          if (snapDist(q, s) < 6) return s;
        }
      }
      return null;
    };
    const s1 = l.traced ? l.startShape : (globalAttachment && outShapes[globalAttachment.startShapeIndex])
      || near(l.e1) || nearDirectional(l.e1, l.e2);
    const s2 = l.traced ? l.endShape : (globalAttachment && outShapes[globalAttachment.endShapeIndex])
      || near(l.e2) || nearDirectional(l.e2, l.e1);
    let hasArrow = !!l.hasArrowEvidence, arrowAtE1 = hasArrow && !!l.arrowAtE1Evidence;
    if (l.pixels) {
      const rr = Math.max(7, l.thickness * 3);
      const c1 = countNear(l.pixels, l.e1, rr, W);
      const c2 = countNear(l.pixels, l.e2, rr, W);
      const ratio = Math.max(c1, c2) / Math.max(1, Math.min(c1, c2));
      if (ratio >= 1.45) {
        hasArrow = true;
        arrowAtE1 = c1 > c2;
      }
    }
    // Preserve the local arrow observation on the stroke hypothesis. Broken
    // connectors may only be reconstructed later around an OCR label; their
    // directional evidence must survive that intermediate free-line state.
    l.hasArrowEvidence = hasArrow;
    l.arrowAtE1Evidence = arrowAtE1;
    let route = l.route && l.route.length >= 2 ? l.route.slice() : [l.e1, l.e2];
    let routeKind = l.routeKind || (l.pathLen / Math.max(1,
      Math.hypot(l.e1.x - l.e2.x, l.e1.y - l.e2.y)) < 1.3 ? 'straight' : 'orthogonal');
    const sw = Math.max(1, Math.min(4, Math.round(l.thickness * f)));

    if (s1 && s2 && s1 !== s2) {
      let source = s1, target = s2;
      let sourcePt = l.e1, targetPt = l.e2;
      if (hasArrow && arrowAtE1) {
        source = s2; target = s1; sourcePt = l.e2; targetPt = l.e1;
        route.reverse();
      }
      edges.push({
        source, target, sourcePt, targetPt,
        hasArrow, straight: routeKind === 'straight', routeKind, route,
        sw, dashed: l.dashed, strokeHex: l.strokeHex,
        e1: l.e1, e2: l.e2, label: '', lineH: 0,
        globalTopology: globalAttachment, fixedDirection: !!l.fixed && hasArrow,
      });
    } else {
      // A line hugging a single shape with both ends is a contour or shadow
      // artifact, not a connector; faint unattached lines near the background
      // color are shadow fringes as well.
      if (s1 && s1 === s2) continue;
      if (!l.dashed && hexDistToRgb(l.strokeHex, bg) < 95) continue;
      const a = (hasArrow && arrowAtE1) ? l.e2 : l.e1;
      const b = (hasArrow && arrowAtE1) ? l.e1 : l.e2;
      if (hasArrow && arrowAtE1) route.reverse();
      // Raster crops and antialiasing commonly stop an entering stroke a few
      // pixels inside the canvas. A narrow, resolution-scaled border band
      // still distinguishes external terminals from ordinary interior ends.
      const boundaryMargin = Math.max(16, Math.min(32, Math.min(W, H) * 0.032));
      const onBoundary = point => point.x <= boundaryMargin || point.y <= boundaryMargin
        || point.x >= W - 1 - boundaryMargin || point.y >= H - 1 - boundaryMargin;
      const e1Boundary = onBoundary(l.e1), e2Boundary = onBoundary(l.e2);
      let attached = s1 || s2;
      let attachedAtE1 = !!s1;
      // Arrowheads and antialiasing can stop just outside a node's ordinary
      // snap radius. For a line whose other end physically enters the image
      // at the boundary, allow one conservative, ambiguity-checked terminal
      // snap instead of inventing a second node.
      if (hasArrow && !attached && e1Boundary !== e2Boundary) {
        const terminalPoint = e1Boundary ? l.e2 : l.e1;
        const terminalCandidates = outShapes
          .filter(shape => shape.structuralRole !== 'annotation')
          .map(shape => ({ shape, distance: snapDist(terminalPoint, shape) }))
          .filter(item => item.distance <= Math.max(34, Math.min(W, H) * 0.045))
          .sort((left, right) => left.distance - right.distance);
        if (terminalCandidates.length
            && (terminalCandidates[0].distance <= 22
              || !terminalCandidates[1]
              || terminalCandidates[1].distance - terminalCandidates[0].distance >= 7)) {
          attached = terminalCandidates[0].shape;
          attachedAtE1 = !e1Boundary;
        }
      }
      const entersAtBoundary = e1Boundary !== e2Boundary;
      if (hasArrow && attached && entersAtBoundary) {
        const attachedIsTarget = (arrowAtE1 && attachedAtE1) || (!arrowAtE1 && !attachedAtE1);
        boundaryEdges.push({
      x1: a.x, y1: a.y, x2: b.x, y2: b.y,
          e1: a, e2: b, sw, hasArrow: true, dashed: l.dashed,
          strokeHex: l.strokeHex, routeKind, route,
          source: attachedIsTarget ? null : attached,
          target: attachedIsTarget ? attached : null,
        sourcePt: attachedIsTarget ? a : b,
        targetPt: attachedIsTarget ? b : a,
        externalBoundary: true,
        });
        continue;
      }
      freeLines.push({
        x1: a.x, y1: a.y, x2: b.x, y2: b.y,
        sw, hasArrow, dashed: l.dashed, strokeHex: l.strokeHex,
        routeKind, route,
      });
    }
  }

  // Recover connectors whose central part was completely hidden by a label.
  // This is a topology inference, not a text/keyword rule: a strong free OCR
  // line must sit between two plausible nodes AND have real stroke fragments
  // in its immediate neighbourhood. Existing lines remain the primary source.
  const structuredLineEvidence = lineEvidence.length >= Math.max(2, outShapes.length * 0.035);
  if (structuredLineEvidence && !traced) {
    const nodeShapes = outShapes.filter(s => !s.dashedFrame && !s.fromContour && !s.rebuiltContainer
      && s.structuralRole !== 'annotation'
      && s.w >= Math.max(36, minShape * 2.5)
      && s.h >= Math.max(24, minShape * 1.5)
      && (s.labels.length > 0 || s.w * s.h >= N * 0.012));
    const center = (s) => ({ x: (s.x0 + s.x1) / 2, y: (s.y0 + s.y1) / 2 });
    const pairBlockedByNode = (a, b, ca, cb) => nodeShapes.some(other => {
      if (other === a || other === b) return false;
      const oc = center(other);
      const dx = cb.x - ca.x, dy = cb.y - ca.y, len2 = dx * dx + dy * dy;
      const projection = ((oc.x - ca.x) * dx + (oc.y - ca.y) * dy) / Math.max(1, len2);
      return projection > 0.08 && projection < 0.92
        && pointSegDist(oc.x, oc.y, ca, cb) <= Math.min(other.w, other.h) * 0.43;
    });
    const evidenceNear = (t) => {
      const cx = (t.x0 + t.x1) / 2, cy = (t.y0 + t.y1) / 2;
      const radius = Math.max(30, (t.x1 - t.x0) * 0.65, t.lineH * 2.5);
      return lineEvidence.filter(l => {
        const route = l.route && l.route.length >= 2 ? l.route : [l.e1, l.e2];
        for (let i = 1; i < route.length; i++) {
          if (pointSegDist(cx, cy, route[i - 1], route[i]) <= radius) return true;
        }
        return false;
      });
    };
    const residualInkNear = (t) => {
      const margin = Math.max(16, t.lineH * 1.55);
      let count = 0;
      const x0 = Math.max(0, Math.floor(t.x0 - margin));
      const x1 = Math.min(W - 1, Math.ceil(t.x1 + margin));
      const y0 = Math.max(0, Math.floor(t.y0 - margin));
      const y1 = Math.min(H - 1, Math.ceil(t.y1 + margin));
      for (let y = y0; y <= y1; y += 2) {
        for (let x = x0; x <= x1; x += 2) {
          if (!fg[y * W + x]) continue;
          if (x >= t.x0 - 3 && x <= t.x1 + 3 && y >= t.y0 - 3 && y <= t.y1 + 3) continue;
          const coveredByText = textLabels.some(label => label !== t
            && x >= label.x0 - 2 && x <= label.x1 + 2
            && y >= label.y0 - 2 && y <= label.y1 + 2);
          if (coveredByText) continue;
          const coveredByNode = nodeShapes.some(shape => x >= shape.x0 - 1 && x <= shape.x1 + 1
            && y >= shape.y0 - 1 && y <= shape.y1 + 1);
          if (!coveredByNode && ++count >= 2) return count;
        }
      }
      return count;
    };
    const samePair = (e, a, b) => (e.source === a && e.target === b) || (e.source === b && e.target === a);
    let inferred = 0;
    for (const t of freeTexts) {
      if ((t.conf ?? 100) < 50 || !/[\p{L}\p{N}]{2,}/u.test(t.text)) continue;
      const tcx = (t.x0 + t.x1) / 2, tcy = (t.y0 + t.y1) / 2;
      let existingOwner = null, existingDistance = Math.max(30, t.lineH * 1.9);
      // A measured route is always stronger ownership evidence than a
      // previously inferred chord. Otherwise a single early hypothesis can
      // attract neighbouring labels and snowball into a convincing but false
      // relation.
      for (const edge of [...edges].sort((a, b) => +!!a.inferredAt - +!!b.inferredAt)) {
        const distance = pointRouteDist(tcx, tcy, edge.route || [edge.e1, edge.e2]);
        const adjusted = distance + (edge.inferredAt ? 12 : 0);
        if (adjusted < existingDistance) { existingDistance = adjusted; existingOwner = edge; }
      }
      if (existingOwner) {
        const ownedParts = [...inferredTextOwners.entries()]
          .filter(([, owner]) => owner === existingOwner).map(([part]) => part);
        if (ownedParts.length) {
          const nearestPart = Math.min(...ownedParts.map(part => Math.hypot(
            tcx - (part.x0 + part.x1) / 2, tcy - (part.y0 + part.y1) / 2,
          )));
          const groupingLimit = Math.max(38, t.lineH * 3.1);
          if (nearestPart > groupingLimit) existingOwner = null;
        }
      }
      if (existingOwner) {
        existingOwner.labelEvidence = true;
        inferredTextOwners.set(t, existingOwner);
        continue;
      }
      const supporting = evidenceNear(t);
      const alphaLength = (t.text.match(/\p{L}/gu) || []).length;
      // Two independently measured relations already establish a useful
      // topology in a small context diagram.  Requiring a near-spanning tree
      // forced the remaining captions into the later "parallel edge" fallback,
      // where an unrelated existing pair could attract them.  Dense diagrams
      // still need proportional physical support.
      const establishedTopology = edges.length >= Math.max(2, nodeShapes.length * 0.3);
      const inkSupportedFallback = !supporting.length && establishedTopology
        && (t.conf ?? 0) >= 82 && alphaLength >= 4 && residualInkNear(t) >= 2;
      if ((!supporting.length && !inkSupportedFallback)
          || (outShapes.length > 45 && supporting.length < 2 && !inkSupportedFallback)) continue;
      const p = { x: (t.x0 + t.x1) / 2, y: (t.y0 + t.y1) / 2 };
      const supportDistance = (shape) => supporting.reduce((best, line) => Math.min(best,
        snapDist(line.e1, shape), snapDist(line.e2, shape)), Infinity);
      const evidencedNodes = nodeShapes
        .map(shape => ({ shape, distance: supportDistance(shape) }))
        .filter(item => item.distance <= Math.max(30, minShape * 2.2))
        .sort((a, b) => a.distance - b.distance);
      let bestPair = null, bestScore = Infinity;
      for (let i = 0; i < nodeShapes.length; i++) {
        const a = nodeShapes[i], ca = center(a);
        for (let j = i + 1; j < nodeShapes.length; j++) {
          const b = nodeShapes[j], cb = center(b);
          if (pairBlockedByNode(a, b, ca, cb)) continue;
          const dx = cb.x - ca.x, dy = cb.y - ca.y;
          const len2 = dx * dx + dy * dy;
          if (len2 < 900) continue;
          const projection = ((p.x - ca.x) * dx + (p.y - ca.y) * dy) / len2;
          if (projection < 0.06 || projection > 0.94) continue;
          const corridor = pointSegDist(p.x, p.y, ca, cb);
          const allowed = inkSupportedFallback
            ? Math.max(70, Math.min(130, Math.sqrt(len2) * 0.34))
            : Math.max(55, Math.min(100, Math.sqrt(len2) * 0.24));
          if (corridor > allowed) continue;
          const da = supportDistance(a), db = supportDistance(b);
          const evidencedPair = evidencedNodes.filter(item => item.shape === a || item.shape === b).length;
          // When the fragments on both sides of a hidden label terminate at
          // real node borders, that is substantially stronger than the
          // accidental fact that another pair's centre chord crosses the
          // label. This remains purely geometric and works for arbitrary
          // labels, colours and node positions.
          // Fragment endpoints are secondary evidence: OCR erasure, dashes
          // and arrowheads can displace them substantially.  They may break a
          // close geometric tie, but must not override a caption lying almost
          // exactly on another node-pair corridor.
          const endpointPenalty = Math.min(14, (Math.min(90, da) + Math.min(90, db)) * 0.06);
          const evidenceBonus = evidencedPair >= 2 ? 10 : evidencedPair === 1 ? 4 : 0;
          const score = corridor + 0.04 * (Math.hypot(p.x - ca.x, p.y - ca.y)
            + Math.hypot(p.x - cb.x, p.y - cb.y)) + endpointPenalty - evidenceBonus;
          if (score < bestScore) { bestScore = score; bestPair = [a, b, ca, cb]; }
        }
      }
      if (!bestPair) continue;
      const [a, b, ca, cb] = bestPair;
      // Reuse a nearby existing/twin edge; spatially separated labels between
      // the same nodes may correctly describe two distinct directed relations.
      let owner = edges.find(e => samePair(e, a, b)
        && pointRouteDist(p.x, p.y, e.route || [e.e1, e.e2]) < 38);
      if (!owner) {
        const nearbyTwin = edges.find(e => samePair(e, a, b)
          && e.inferredAt && Math.hypot(e.inferredAt.x - p.x, e.inferredAt.y - p.y) < 46);
        if (nearbyTwin) owner = nearbyTwin;
      }
      if (!owner) {
        let source = a, target = b, sourceCenter = ca, targetCenter = cb;
        const route = simplifyLineRoute([sourceCenter, p, targetCenter], 1);
        owner = {
          source, target, sourcePt: sourceCenter, targetPt: targetCenter,
          // The label and neighbouring fragments prove an undirected pair,
          // not necessarily which end owns an arrowhead. Direction remains
          // explicitly unknown unless a continuous physical stroke proves it.
          hasArrow: false, straight: route.length <= 2,
          routeKind: classifyLineRoute(route), route,
          sw: 1, dashed: false,
          strokeHex: supporting.find(l => l.strokeHex)?.strokeHex || '#666666',
          e1: ca, e2: cb, label: '', lineH: 0, inferredAt: p,
        };
        edges.push(owner);
        inferred++;
      }
      inferredTextOwners.set(t, owner);
    }

    stats.inferredEdges = inferred;
  }

  // Overlapping duplicate edges between the same pair (fragments that each
  // reached both shapes) collapse into one; the arrowed/longer one wins.
  for (let i = edges.length - 1; i >= 0; i--) {
    for (let j = 0; j < i; j++) {
      const a = edges[j], b = edges[i];
      const samePair = (a.source === b.source && a.target === b.target)
        || (a.source === b.target && a.target === b.source);
      if (!samePair) continue;
      // Traced routes are measured: parallel relations between the same two
      // nodes stay separate unless they run on top of each other.
      if (traced && !(a.route || []).concat(routeMiddle(a.route)).every(p => pointRouteDist(p.x, p.y, b.route) <= 7)) continue;
      // A text-supported topology hypothesis must not become a second edge
      // when a real stroke already connects the same two nodes. Preserve the
      // physical edge and transfer ownership of the branch label to it.
      if (!!a.inferredAt !== !!b.inferredAt) {
        const inferredEdge = a.inferredAt ? a : b;
        const physicalEdge = a.inferredAt ? b : a;
        // A caption far away from the measured stroke describes a second,
        // parallel relation between the same nodes (twin arrows, one of them
        // hidden by its label), not the measured one.
        const captionWidth = Math.max(0, ...[...inferredTextOwners]
          .filter(([, owner]) => owner === inferredEdge).map(([text]) => text.x1 - text.x0 + 1));
        if (pointRouteDist(inferredEdge.inferredAt.x, inferredEdge.inferredAt.y,
          physicalEdge.route || [physicalEdge.e1, physicalEdge.e2]) >= Math.max(38, captionWidth * 0.9)) continue;
        for (const [text, owner] of inferredTextOwners) {
          if (owner === inferredEdge) inferredTextOwners.set(text, physicalEdge);
        }
        physicalEdge.labelEvidence = true;
        if (a.inferredAt) edges[j] = physicalEdge;
        edges.splice(i, 1);
        break;
      }
      if (a.inferredAt && b.inferredAt
          && Math.hypot(a.inferredAt.x - b.inferredAt.x, a.inferredAt.y - b.inferredAt.y) >= 38) continue;
      if (b.inferredAt && pointRouteDist(b.inferredAt.x, b.inferredAt.y, a.route || [a.e1, a.e2]) >= 38) continue;
      if (a.inferredAt && pointRouteDist(a.inferredAt.x, a.inferredAt.y, b.route || [b.e1, b.e2]) >= 38) continue;
      const ma = { x: (a.e1.x + a.e2.x) / 2, y: (a.e1.y + a.e2.y) / 2 };
      const mb = { x: (b.e1.x + b.e2.x) / 2, y: (b.e1.y + b.e2.y) / 2 };
      const nodeDistance = Math.hypot(
        (a.source.x0 + a.source.x1 - a.target.x0 - a.target.x1) / 2,
        (a.source.y0 + a.source.y1 - a.target.y0 - a.target.y1) / 2);
      const duplicateDistance = Math.max(16, Math.min(52, nodeDistance * 0.14));
      const midpointDistance = Math.hypot(ma.x - mb.x, ma.y - mb.y);
      if (midpointDistance > duplicateDistance) continue; // true twin arrows stay
      const keepB = (b.labelEvidence && !a.labelEvidence)
        || (!a.labelEvidence && b.hasArrow && !a.hasArrow);
      if (keepB) edges[j] = b;
      edges.splice(i, 1);
      break;
    }
  }

  // Free texts near an edge become the edge label (multi-line labels are
  // joined); texts in a frame's top strip become the container title;
  // free-floating low-confidence OCR lines are dropped as noise.
  const remainingTexts = [];
  // One caption read twice: the more complete reading stays.
  const plain = t => t.text.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  for (let i = freeTexts.length - 1; i >= 0; i--) {
    const t = freeTexts[i], area = (t.x1 - t.x0 + 1) * (t.y1 - t.y0 + 1);
    if (freeTexts.some((o, j) => j !== i && Math.max(0, Math.min(o.x1, t.x1) - Math.max(o.x0, t.x0)) * Math.max(0, Math.min(o.y1, t.y1) - Math.max(o.y0, t.y0)) > area * 0.45
      && plain(o).includes(plain(t)) && (plain(o).length > plain(t).length || j < i))) freeTexts.splice(i, 1);
  }
  const tracedOwners = traced ? assignEdgeCaptions(freeTexts.filter(t => !inserted?.isTitle(t)), edges, outShapes, !!peeled?.symbols.length) : null;
  for (const t of freeTexts) {
    if (t.conf !== undefined && t.conf < 45) continue;
    const inferredOwner = inferredTextOwners.get(t);
    if (inferredOwner) {
      (inferredOwner.labelParts = inferredOwner.labelParts || []).push(t);
      continue;
    }
    const cx = (t.x0 + t.x1) / 2, cy = (t.y0 + t.y1) / 2;
    if (tracedOwners?.has(t)) {
      const owner = tracedOwners.get(t);
      (owner.labelParts = owner.labelParts || []).push(t);
      continue;
    }
    let best = null, bestD = Math.max(26, t.lineH * 1.6);
    for (const e of traced ? [] : edges) {
      const d = pointRouteDist(cx, cy, e.route || [e.e1, e.e2]);
      if (d < bestD) { bestD = d; best = e; }
    }
    if (best) { (best.labelParts = best.labelParts || []).push(t); continue; }
    let frame = null;
    for (const fs of outShapes) {
      if (!fs.dashedFrame) continue;
      if (cx >= fs.x0 - 4 && cx <= fs.x1 + 4
          && cy >= fs.y0 - 4 && cy <= fs.y0 + Math.max(30, fs.h * 0.12)) {
        if (!frame || fs.w * fs.h < frame.w * frame.h) frame = fs;
      }
    }
    if (frame) frame.labels.push(t);
    else remainingTexts.push(t);
  }
  for (const e of edges) {
    if (e.labelParts) {
      e.labelParts.sort((a, b) => a.y0 - b.y0);
      // Two readings of one caption are one caption.
      e.labelParts = e.labelParts.filter((t, i, all) => !all.slice(0, i).some(o => o.text.trim().toLowerCase() === t.text.trim().toLowerCase()
        && Math.abs(o.y0 + o.y1 - t.y0 - t.y1) / 2 < Math.max(8, t.lineH || 0) && Math.min(o.x1, t.x1) > Math.max(o.x0, t.x0)));
      e.label = e.labelParts.map(part => part.text).join('\n');
    }
  }
  // Captions of parallel curves can remain after ordinary nearest-route
  // ownership: the second curve is deliberately offset from the first. Once
  // a graph is established, recover such a relation only when the caption is
  // well separated from the existing relation's label cluster and lies in
  // the geometric corridor of the same node pair.
  if (edges.length >= 3 && !traced) {
    const semanticNodes = outShapes.filter(shape => !shape.dashedFrame && !shape.fromContour && !shape.rebuiltContainer
      && shape.structuralRole !== 'annotation'
      && ((shape.labels || []).length || shape.w * shape.h >= N * 0.012));
    const shapeCenter = shape => ({ x: (shape.x0 + shape.x1) / 2, y: (shape.y0 + shape.y1) / 2 });
    const pairBlockedBySemanticNode = (a, b, ca, cb) => semanticNodes.some(other => {
      if (other === a || other === b) return false;
      const oc = shapeCenter(other);
      const dx = cb.x - ca.x, dy = cb.y - ca.y, len2 = dx * dx + dy * dy;
      const projection = ((oc.x - ca.x) * dx + (oc.y - ca.y) * dy) / Math.max(1, len2);
      return projection > 0.08 && projection < 0.92
        && pointSegDist(oc.x, oc.y, ca, cb) <= Math.min(other.w, other.h) * 0.43;
    });
    for (let textIndex = remainingTexts.length - 1; textIndex >= 0; textIndex--) {
      const t = remainingTexts[textIndex];
      if ((t.conf ?? 0) < 82 || (t.text.match(/\p{L}/gu) || []).length < 4) continue;
      const p = { x: (t.x0 + t.x1) / 2, y: (t.y0 + t.y1) / 2 };
      let candidate = null, candidateScore = Infinity;
      let nearestPair = null, nearestPairScore = Infinity;
      for (let aIndex = 0; aIndex < semanticNodes.length; aIndex++) {
        const a = semanticNodes[aIndex], ca = shapeCenter(a);
        for (let bIndex = aIndex + 1; bIndex < semanticNodes.length; bIndex++) {
          const b = semanticNodes[bIndex], cb = shapeCenter(b);
          if (pairBlockedBySemanticNode(a, b, ca, cb)) continue;
          const dx = cb.x - ca.x, dy = cb.y - ca.y, len2 = dx * dx + dy * dy;
          const projection = ((p.x - ca.x) * dx + (p.y - ca.y) * dy) / Math.max(1, len2);
          if (projection < 0.04 || projection > 0.96) continue;
          const corridor = pointSegDist(p.x, p.y, ca, cb);
          const geometricScore = corridor + Math.sqrt(len2) * 0.035;
          const twins = edges.filter(edge => (edge.source === a && edge.target === b)
            || (edge.source === b && edge.target === a));
          if (geometricScore < nearestPairScore) {
            nearestPairScore = geometricScore;
            nearestPair = { a, b, ca, cb, corridor, length: Math.sqrt(len2), twins };
          }
          if (!twins.length) continue;
          if (corridor > Math.max(80, Math.min(150, Math.sqrt(len2) * 0.38))) continue;
          const ownedParts = twins.flatMap(edge => edge.labelParts || [])
            .filter(part => (part.text.match(/\p{L}/gu) || []).length >= 4);
          if (!ownedParts.length) continue;
          const labelSeparation = Math.min(...ownedParts.map(part => Math.hypot(
            p.x - (part.x0 + part.x1) / 2, p.y - (part.y0 + part.y1) / 2,
          )));
          if (labelSeparation <= Math.max(38, t.lineH * 3.1)) continue;
          const score = geometricScore;
          if (score < candidateScore) {
            candidateScore = score; candidate = { a, b, ca, cb };
          }
        }
      }
      // A nearby existing relation is a useful hint, not permission to pull a
      // caption across the diagram.  Prefer the globally nearest node-pair
      // corridor.  When no twin exists, a very tight unambiguous corridor can
      // establish one new relation in an already connected graph.
      if (candidate && candidateScore > nearestPairScore + 14) candidate = null;
      if (!candidate && nearestPair && !nearestPair.twins.length
          && nearestPair.corridor <= Math.max(28, Math.min(46, nearestPair.length * 0.17))) {
        candidate = nearestPair;
      }
      if (!candidate) continue;
      const route = simplifyLineRoute([candidate.ca, p, candidate.cb], 1);
      const parallelEdge = {
        source: candidate.a, target: candidate.b,
        sourcePt: candidate.ca, targetPt: candidate.cb,
        hasArrow: false, straight: route.length <= 2,
        routeKind: classifyLineRoute(route), route,
        sw: 1, dashed: false, strokeHex: '#666666',
        e1: candidate.ca, e2: candidate.cb,
        label: t.text, labelParts: [t], lineH: t.lineH || 0, inferredAt: p,
      };
      edges.push(parallelEdge);
      remainingTexts.splice(textIndex, 1);
      for (let fragmentIndex = remainingTexts.length - 1; fragmentIndex >= 0; fragmentIndex--) {
        const fragment = remainingTexts[fragmentIndex];
        const fragmentCenter = {
          x: (fragment.x0 + fragment.x1) / 2,
          y: (fragment.y0 + fragment.y1) / 2,
        };
        if ((fragment.text.match(/\p{L}/gu) || []).length < 2
            || Math.hypot(fragmentCenter.x - p.x, fragmentCenter.y - p.y)
              > Math.max(42, t.lineH * 3.4)) continue;
        parallelEdge.labelParts.push(fragment);
        parallelEdge.labelParts.sort((left, right) => left.y0 - right.y0);
        parallelEdge.label = parallelEdge.labelParts.map(part => part.text).join('\n');
        remainingTexts.splice(fragmentIndex, 1);
      }
      stats.inferredEdges = (stats.inferredEdges || 0) + 1;
    }
  }
  // Arrowhead classification at both physical line ends decides direction,
  // double arrows and plain (organigram) connectors; the mass heuristics
  // below only handle edges it leaves undecided.
  stats.arrowheads = classifyEdgeArrowheads(edges, outShapes, edgeInk, W, H, f, freeLines);
  stats.boundaryArrowDirections = inferBoundaryArrowDirections(
    edges, outShapes, textLabels, edgeInk, W, H,
  );
  stats.inferredArrowDirections = inferMissingArrowDirections(edges);

  // Drop stray mini-shapes: tiny, unlabeled and not connected to any edge
  // (typically letter fragments the OCR pass did not cover).
  {
    const connected = new Set();
    for (const e of edges) { connected.add(e.source); connected.add(e.target); }
    const keep = (s) => s.peeled || connected.has(s) || s.labels.length > 0
      || s.w >= minShape * 1.8 || s.h >= minShape * 1.8;
    for (let i = outShapes.length - 1; i >= 0; i--) {
      const s = outShapes[i];
      // In text-bearing artwork, tiny traced silhouettes are overwhelmingly
      // missed bold glyphs/counters. Text-free maps are exempt so islands and
      // small countries remain available as vector regions.
      const contourGlyph = s.fromContour && !s.preserveContour && textLabels.length > 0
        && s.w < textHMax * 3 && s.h < textHMax * 3 && !connected.has(s);
      if (contourGlyph || (!s.preserveContour && !keep(s))) outShapes.splice(i, 1);
    }
  }

  const suppressedLineArtifacts = pruneFreeLineArtifacts(freeLines, outShapes, edges, textLabels, W, H);

  progress('Connections and hierarchy', 0.86);
  const sharp = genuine || fine || { px, W, H, kx: 1, ky: 1 };
  if (traced) measureLines([...edges, ...freeLines, ...boundaryEdges], sharp, textLabels, f);
  if (fine) sharpenOutlines(outShapes, fine, bg);
  const inkOf = box => { const found = letterColour(sharp, box); return found ? rgbHex(...found.ink) : estimateInkColor(px, W, H, box); };
  // --- refinement pass ------------------------------------------------------
  // Prepare output-space geometry, then let the polish pass unify sizes,
  // alignment, colors and fonts, snap to the grid, pick readable label
  // colors and assign fixed connection ports.
  for (const s of outShapes) {
    const geometry = s.ringBox || { x0: s.x0, y0: s.y0, x1: s.x0 + s.w, y1: s.y0 + s.h };
    s.ox = tx(geometry.x0); s.oy = ty(geometry.y0);
    s.ow = (geometry.x1 - geometry.x0) * f; s.oh = (geometry.y1 - geometry.y0) * f;
    s.cornerR = (s.cornerR || 0) * f;
    s.strokeOut = s.strokeWidth ? s.strokeWidth * f : null;
    if (s.kind === 'person') s.labels = s.labels.filter(t => (t.y0 + t.y1) / 2 > s.y0 + s.h * 0.34
      || (t.text.match(/[\p{L}\p{N}]/gu) || []).length > 4); // outline of the head read as letters
    s.labels.sort((a, b) => a.y0 - b.y0);
    s.fontSize = s.labels.length ? labelFontSize(s.labels[0], f) : null;
    s.sourceFontSize = s.fontSize;
    s.labelSourceWidth = s.labels.length
      ? Math.max(...s.labels.map(t => (t.x1 - t.x0 + 1) * f)) : null;
  }
  for (const e of edges) {
    e.sourcePt = { x: tx(e.sourcePt.x), y: ty(e.sourcePt.y) };
    e.targetPt = { x: tx(e.targetPt.x), y: ty(e.targetPt.y) };
    e.points = (e.route || []).slice(1, -1).map(p => ({ x: tx(p.x), y: ty(p.y) }));
  }
  for (const fl of freeLines) {
    fl.x1 = tx(fl.x1); fl.y1 = ty(fl.y1); fl.x2 = tx(fl.x2); fl.y2 = ty(fl.y2);
    fl.points = (fl.route || []).slice(1, -1).map(p => ({ x: tx(p.x), y: ty(p.y) }));
  }
  for (const edge of boundaryEdges) {
    edge.x1 = tx(edge.x1); edge.y1 = ty(edge.y1); edge.x2 = tx(edge.x2); edge.y2 = ty(edge.y2);
    edge.points = (edge.route || []).slice(1, -1).map(p => ({ x: tx(p.x), y: ty(p.y) }));
    edge.sourcePt = { x: tx(edge.sourcePt.x), y: ty(edge.sourcePt.y) };
    edge.targetPt = { x: tx(edge.targetPt.x), y: ty(edge.targetPt.y) };
  }

  // Establish text ownership from the source color region surrounding each
  // OCR line. This prevents neighbouring radial sectors, treemap tiles or
  // nested containers from being merged merely because their bboxes overlap.
  if (flatRegionLabels) {
    for (const t of remainingTexts) t.scope = surroundingRegionId(t, flatRegionLabels, W, H);
  }
  const textBlocks = mergeTextBlocks(remainingTexts).map(b => ({
    ox: tx(b.x0) - 2, oy: ty(b.y0) - 2,
    ow: (b.x1 - b.x0 + 1) * f + 8, oh: Math.max(18, (b.y1 - b.y0 + 1) * f + 6),
    sourceBox: { x: b.x0, y: b.y0, w: b.x1 - b.x0 + 1, h: b.y1 - b.y0 + 1 },
    text: b.text, align: b.align,
    fontSize: labelFontSize(b, f),
    fontColor: inkOf(b),
    bold: (b.members || []).filter(line => (isBoldLine(px, W, H, line))).length > (b.members || []).length / 2,
    italic: (b.members || []).filter(line => line.italic).length > (b.members || []).length / 2,
    lines: b.members || [],
  }));
  const textFontSizes = textBlocks.map(text => text.fontSize).filter(Number.isFinite).sort((a, b) => a - b);
  const medianTextFont = textFontSizes.length ? textFontSizes[(textFontSizes.length / 2) | 0] : 0;
  for (const text of textBlocks) {
    // OCR font metadata is often absent, but relative size is reliable. A
    // short run far above the scene's median is a display heading and should
    // retain the visual weight instead of collapsing into regular body copy.
    if (!text.bold && medianTextFont && text.fontSize >= medianTextFont * 1.65
        && String(text.text || '').replace(/\s+/g, ' ').trim().length <= 80) text.bold = true;
  }

  refineLayout({
    shapes: outShapes, edges, freeLines: [...freeLines, ...boundaryEdges], texts: textBlocks,
    preserveMeasured: profile === 'faithful',
  });
  // A number inside a small badge belongs to the badge, not to the node below.
  for (const s of outShapes) for (const t of (s.labels || []).slice()) {
    if (s.labels.length < 2 || !/^[\p{L}\p{N}]{1,3}$/u.test(t.text.trim())) continue;
    const x = (t.x0 + t.x1) / 2, y = (t.y0 + t.y1) / 2;
    const badge = outShapes.find(o => o !== s && !o.peeled && !(o.labels || []).length && o.w * o.h < s.w * s.h * 0.3 && x > o.x0 && x < o.x1 && y > o.y0 && y < o.y1);
    if (badge) { badge.labels = [t]; s.labels.splice(s.labels.indexOf(t), 1); }
  }
  fitShapeLabelFonts(outShapes.filter(s => s.peeled !== 'symbol'));
  // Lettering keeps its colour as long as it can be read on the surface.
  for (const s of outShapes) {
    if (!s.labels?.length || s.peeled === 'symbol') continue;
    // A number badge on the node has colours of its own.
    const colors = s.labels.map(t => { const c = letterColour(sharp, t); return c && { ink: c.ink, bg: c.surface, long: (t.text.match(/\p{L}/gu) || []).length >= 2 ? 1 : 0 }; }).filter(Boolean);
    if (!colors.length) continue;
    // Small lettering is mixed with the surface; the strongest line shows its real colour.
    const ink = colors.sort((a, b) => (b.long - a.long) || meanAbsRgb(b.ink, b.bg) - meanAbsRgb(a.ink, a.bg))[0].ink;
    const surface = s.fillHex?.[0] === '#' ? s.fillHex : s.backdropHex?.[0] === '#' ? s.backdropHex : rgbHex(bg[0], bg[1], bg[2]);
    // Thin white lettering never reaches full white; near white is meant as white.
    if (hexDistToRgb(surface, ink) >= 60) s.fontColor = Math.min(...ink) >= 215 ? '#ffffff' : rgbHex(...ink);
  }
  for (const e of edges) {
    // Connectors keep their distance to pictograms and frames.
    for (const [key, shape, point] of [['exit', e.source, e.sourcePt], ['entry', e.target, e.targetPt]]) {
      if (!(shape?.peeled || shape?.nodeParts) || !point) continue;
      const X = Math.max(0, Math.min(1, (point.x - shape.ox) / shape.ow)), Y = Math.max(0, Math.min(1, (point.y - shape.oy) / shape.oh));
      e[key] = { X: Math.round(X * 1e4) / 1e4, Y: Math.round(Y * 1e4) / 1e4,
        Dx: Math.round(point.x - shape.ox - X * shape.ow), Dy: Math.round(point.y - shape.oy - Y * shape.oh) };
    }
  }
  progress(tr('Ergebnis bewerten'), 0.94);

  const quality = assessRecognition({
    shapes: outShapes, edges: [...edges, ...boundaryEdges], freeLines, texts: textBlocks,
    mode: detectedMode, imageArea: N,
    ocrRequested: !!ocr, ocrUsed,
  });
  if (ocrError) {
    stats.ocrError = ocrError;
    const warning = quality.warnings.find(item => item.code === 'ocr-unavailable');
    if (warning) warning.message += ` ${ocrError}`;
  }
  const scene = {
    schemaVersion: 1,
    source: { width: W, height: H },
    transform: { origin: { x: origin.x, y: origin.y }, scale: f },
    mode: detectedMode,
    profile,
    hierarchy: quality.hierarchy,
    conflicts: shapeConflicts,
    reconstruction: reconstruction ? {
      engineVersion: 2,
      evidence: evidenceSummary(evidenceGraph),
      strokeGraph: {
        nodes: strokeGraph.nodes.length,
        links: strokeGraph.links.length,
        occlusionLinks: strokeGraph.links.filter(link => link.kind === 'occluded').length,
        components: strokeGraph.components.length,
      },
      candidates: reconstruction.candidates,
      selectedCandidateIds: reconstruction.selected.map(candidate => candidate.id),
      conflicts: reconstruction.conflicts,
      metrics: reconstruction.metrics,
      connectors: connectorTopology ? {
        candidates: connectorTopology.candidates,
        selected: connectorTopology.selected,
        unresolved: connectorTopology.unresolved,
        metrics: connectorTopology.metrics,
      } : null,
      alternatives: [],
    } : null,
    annotationGroups: annotationGroups.map(group => ({
      id: group.id, parentId: group.parent.cellId,
      memberIds: group.members.filter(shape => outShapes.includes(shape)).map(shape => shape.cellId),
      reason: 'tabular-annotation',
    })),
    suppressedCandidates: [
      ...suppressedConnectorGlyphs, ...suppressedAnnotationLines, ...suppressedLineArtifacts,
    ],
    ocrCandidates: textLabels.map(label => ({
      text: label.text, confidence: (label.conf ?? 0) / 100,
      source: label.source || 'derived',
      sourceBox: { x: label.x0, y: label.y0, w: label.x1 - label.x0 + 1, h: label.y1 - label.y0 + 1 },
    })),
    objects: [],
  };

  // --- emit -----------------------------------------------------------------
  for (const head of outShapes.filter(s => s.head)) {
    outShapes.splice(outShapes.indexOf(head), 1);
    const at = outShapes.indexOf(head.head);
    if (at >= 0) outShapes.splice(at, 0, head);
  }
  if (profile === 'faithful' && (bg[3] ?? 255) >= 245) {
    const id = uid('background');
    const fill = rgbHex(bg[0], bg[1], bg[2]);
    const xml = vertexXml({
      id, value: '',
      style: `rounded=0;whiteSpace=wrap;html=1;fillColor=${fill};strokeColor=none;`,
      x: origin.x, y: origin.y, w: W * f, h: H * f,
    });
    cellsXml += xml;
    scene.objects.push({
      id, role: 'background', confidence: 1, label: '',
      sourceBox: { x: 0, y: 0, w: W, h: H },
      outputBox: { x: origin.x, y: origin.y, w: W * f, h: H * f },
      evidence: { measuredCanvasBackground: true, fill }, xml,
    });
  }
  for (const s of outShapes) {
    const value = labelMarkup(s);
    let xml;
    if (s.kind === 'image') {
      xml = vertexXml({ id: s.cellId, value, style: symbolStyle(s, symbolImage(sourceCanvas, s.symbol, workScale)), x: s.ox, y: s.oy, w: s.ow, h: s.oh });
    } else if (s.kind === 'contour') {
      xml = await stencilVertexXml({
        id: s.cellId, paths: s.contourPaths, value,
        x: s.ox, y: s.oy, w: s.ow, h: s.oh,
        viewW: s.w, viewH: s.h,
        fill: s.fillHex, stroke: s.strokeHex || 'none', strokeWidth: 1,
      });
      stats.contours++;
    } else {
      xml = vertexXml({
        id: s.cellId, value,
        style: shapeStyle(s)
          + (s.fontSize ? `fontSize=${s.fontSize};` : '') + (s.fontBold ? 'fontStyle=1;' : '')
          + (s.fontColor ? `fontColor=${s.fontColor};` : ''),
        x: s.ox, y: s.oy, w: s.ow, h: s.oh,
      });
    }
    cellsXml += xml;
    scene.objects.push({
      id: s.cellId, role: 'shape', shapeType: s.kind,
      confidence: s.confidence, parentId: s.parentId,
      label: s.labels.map(t => t.text).join('\n'), labelConfidence: readingConfidence(s.labels),
      sourceBox: s.ringBox
        ? { x: s.ringBox.x0, y: s.ringBox.y0, w: s.ringBox.x1 - s.ringBox.x0, h: s.ringBox.y1 - s.ringBox.y0 }
        : { x: s.x0, y: s.y0, w: s.w, h: s.h },
      outputBox: { x: s.ox, y: s.oy, w: s.ow, h: s.oh },
      sourcePaths: s.kind === 'contour' ? (s.contourPaths || []).map(path => path.map(point => ({
        x: s.x0 + point.x, y: s.y0 + point.y,
      }))) : null,
      evidence: {
        hollow: !!s.hollow, fromRegion: !!s.fromRegion, fromSurface: !!s.fromSurface,
        sourceDensity: s.sourceDensity ?? null, outlineSupport: s.outlineSupport ?? null,
        repeatedRect: !!(s.repeatedRectEvidence || s.reclassifiedRect),
        primitiveFit: s.primitiveFit ?? null,
        structuralRole: s.structuralRole || 'diagram', labelFit: s.labelFit ?? 1,
        measuredObject: !!s.peeled, // pictogram, dashed frame, mark or head: never a scrap
        reconstruction: s.rebuiltEvidence || null,
      },
      xml,
    });
    stats.shapes++;
  }
  if (scene.reconstruction && reconstructedContainerLines.length) {
    for (const candidate of reconstruction.selected) {
      const container = scene.objects.find(object =>
        object.evidence?.reconstruction?.candidateId === candidate.id);
      if (!container) continue;
      const alternatives = [];
      for (const line of reconstructedContainerLines.filter(item => item.candidateId === candidate.id)) {
        const route = (line.route?.length >= 2 ? line.route : [line.e1, line.e2])
          .map(point => ({ x: tx(point.x), y: ty(point.y) }));
        const id = uid('alt-line');
        const strokeWidth = Math.max(1, Math.min(4, Math.round(line.thickness * f)));
        const routeKind = line.routeKind || classifyLineRoute(line.route || [line.e1, line.e2]);
        const hasArrow = !!line.hasArrowEvidence;
        const style = (routeKind === 'curved' ? 'edgeStyle=none;curved=1;rounded=1;'
          : routeKind === 'orthogonal' ? 'edgeStyle=orthogonalEdgeStyle;rounded=0;' : 'edgeStyle=none;')
          + `html=1;strokeColor=${line.strokeHex || '#000000'};strokeWidth=${strokeWidth};`
          + (line.dashed ? 'dashed=1;' : '')
          + (hasArrow ? 'endArrow=classic;endFill=1;' : 'endArrow=none;');
        const xml = lineXml({
          id, style,
          x1: route[0].x, y1: route[0].y,
          x2: route.at(-1).x, y2: route.at(-1).y,
          points: route.slice(1, -1),
        });
        alternatives.push({
          id, role: 'line', confidence: 0.58, label: '', xml,
          outputPath: route,
          alternativeFor: container.id,
          evidence: {
            hasArrow, dashed: !!line.dashed, routeKind,
            structuralRole: 'alternative', candidateId: candidate.id,
          },
        });
      }
      scene.reconstruction.alternatives.push({
        candidateId: candidate.id,
        containerObjectId: container.id,
        objects: alternatives,
      });
    }
  }
  for (const fl of freeLines) {
    const id = uid('l');
    const xml = lineXml({
      id,
      style: (fl.routeKind === 'curved' ? 'edgeStyle=none;curved=1;rounded=1;'
        : fl.routeKind === 'orthogonal' ? 'edgeStyle=orthogonalEdgeStyle;rounded=0;' : 'edgeStyle=none;')
        + `html=1;strokeColor=${fl.strokeHex};strokeWidth=${fl.sw};`
        + (fl.dashed ? 'dashed=1;' : '')
        + (fl.arrowEnd !== undefined ? arrowStyle('end', fl.hasArrow ? fl.arrowEnd : null)
          : fl.hasArrow ? 'endArrow=classic;endFill=1;' : 'endArrow=none;')
        + (fl.arrowStart && fl.hasArrow ? arrowStyle('start', fl.arrowStart) : ''),
      x1: fl.x1, y1: fl.y1, x2: fl.x2, y2: fl.y2, points: fl.points,
    });
    cellsXml += xml;
    scene.objects.push({
      id, role: 'line', confidence: fl.confidence, label: '', xml,
      outputPath: [{ x: fl.x1, y: fl.y1 }, ...(fl.points || []), { x: fl.x2, y: fl.y2 }],
      evidence: {
        hasArrow: !!fl.hasArrow, dashed: !!fl.dashed,
        routeKind: fl.routeKind || 'straight',
      },
    });
    stats.freeLines++;
  }
  for (const edge of boundaryEdges) {
    const id = uid('e');
    const style = (edge.routeKind === 'curved' ? 'edgeStyle=none;curved=1;rounded=1;'
      : edge.routeKind === 'orthogonal' ? 'edgeStyle=orthogonalEdgeStyle;rounded=0;' : 'edgeStyle=none;')
      + `html=1;strokeColor=${edge.strokeHex};strokeWidth=${edge.sw};`
      + (edge.dashed ? 'dashed=1;' : '') + 'endArrow=classic;endFill=1;';
    const xml = lineXml({
      id, style, x1: edge.x1, y1: edge.y1, x2: edge.x2, y2: edge.y2,
      points: edge.points, source: edge.source?.cellId, target: edge.target?.cellId,
    });
    cellsXml += xml;
    scene.objects.push({
      id, role: 'edge', confidence: edge.confidence, label: '',
      sourceId: edge.source?.cellId || null, targetId: edge.target?.cellId || null,
      outputPath: [{ x: edge.x1, y: edge.y1 }, ...(edge.points || []), { x: edge.x2, y: edge.y2 }],
      xml,
      evidence: {
        hasArrow: true, dashed: !!edge.dashed, inferred: false,
        externalBoundary: true, routeKind: edge.routeKind || 'straight',
      },
    });
    stats.edges++;
  }
  for (const e of edges) {
    let style = (e.routeKind === 'curved' ? 'edgeStyle=none;curved=1;rounded=1;'
      : e.routeKind === 'orthogonal' ? 'edgeStyle=orthogonalEdgeStyle;rounded=0;' : 'edgeStyle=none;')
      + `html=1;strokeColor=${e.strokeHex};strokeWidth=${e.sw};`
      + (e.dashed ? 'dashed=1;' : '')
      + (e.arrowEnd !== undefined ? arrowStyle('end', e.hasArrow ? e.arrowEnd : null)
        : e.hasArrow ? 'endArrow=classic;endFill=1;' : 'endArrow=none;')
      + (e.arrowStart && e.hasArrow ? arrowStyle('start', e.arrowStart) : '');
    if (e.exit) style += `exitX=${e.exit.X};exitY=${e.exit.Y};exitDx=${e.exit.Dx || 0};exitDy=${e.exit.Dy || 0};` + (e.exit.Dx || e.exit.Dy ? 'exitPerimeter=0;' : '');
    if (e.entry) style += `entryX=${e.entry.X};entryY=${e.entry.Y};entryDx=${e.entry.Dx || 0};entryDy=${e.entry.Dy || 0};` + (e.entry.Dx || e.entry.Dy ? 'entryPerimeter=0;' : '');
    let labelOffset = null;
    if (traced && e.labelParts?.length) {
      const parts = e.labelParts;
      const x0 = Math.min(...parts.map(t => t.x0)), x1 = Math.max(...parts.map(t => t.x1));
      const y0 = Math.min(...parts.map(t => t.y0)), y1 = Math.max(...parts.map(t => t.y1));
      const middle = routeMiddle([e.sourcePt, ...(e.points || []), e.targetPt]);
      labelOffset = { x: Math.round(tx((x0 + x1) / 2) - middle.x), y: Math.round(ty((y0 + y1) / 2) - middle.y) };
      if (Math.abs(labelOffset.x) <= 3 && Math.abs(labelOffset.y) <= 3) labelOffset = null;
      const color = inkOf(parts[0]);
      style += `fontSize=${labelFontSize(parts[0], f)};` + (color ? `fontColor=${color};` : '')
        + `labelBackgroundColor=${rgbHex(bg[0], bg[1], bg[2])};`;
    }
    const id = uid('e');
    const xml = edgeXml({
      id, value: escapeHtml(e.label).replace(/\n/g, '<br>'), style, labelOffset,
      source: e.source.cellId, target: e.target.cellId,
      points: e.points,
    });
    cellsXml += xml;
    scene.objects.push({
      id, role: 'edge', confidence: e.confidence, label: e.label || '', labelConfidence: readingConfidence(e.labelParts),
      sourceId: e.source.cellId, targetId: e.target.cellId,
      outputPath: [e.sourcePt, ...(e.points || []), e.targetPt], xml,
      evidence: {
        hasArrow: !!e.hasArrow, dashed: !!e.dashed,
        inferred: !!e.inferredAt, directionInferred: !!e.directionInferred,
        directionFromBoundaryInk: !!e.directionFromBoundaryInk,
        arrowheads: e.arrowheadEvidence || null,
        boundaryArrowEvidence: e.boundaryArrowEvidence || null,
        labelEvidence: !!e.labelEvidence,
        globalTopology: e.globalTopology ? {
          candidateId: e.globalTopology.id,
          score: e.globalTopology.score,
          ambiguityMargin: e.globalTopology.ambiguityMargin,
          directionKnown: e.globalTopology.directionKnown,
          endpointDistances: e.globalTopology.endpointDistances,
        } : null,
        routeKind: e.routeKind || 'straight',
      },
    });
    stats.edges++;
  }
  for (const t of textBlocks) {
    const id = uid('t');
    const xml = vertexXml({
      id, value: escapeHtml(t.text).replace(/\n/g, '<br>'),
      style: `text;html=1;align=${t.align};verticalAlign=middle;whiteSpace=${'nowrap'};fontSize=${t.fontSize};`
        + ((t.bold ? 1 : 0) + (t.italic ? 2 : 0) ? `fontStyle=${(t.bold ? 1 : 0) + (t.italic ? 2 : 0)};` : '')
        + (t.fontColor ? `fontColor=${t.fontColor};` : ''),
      x: t.ox, y: t.oy, w: t.ow, h: t.oh,
    });
    cellsXml += xml;
    scene.objects.push({
      id, role: 'text', confidence: t.confidence, label: t.text, labelConfidence: readingConfidence(t.lines),
      sourceBox: t.sourceBox,
      outputBox: { x: t.ox, y: t.oy, w: t.ow, h: t.oh }, xml,
      evidence: { textStyle: { fontSize: t.fontSize, bold: !!t.bold, italic: !!t.italic, align: t.align } },
    });
    stats.texts++;
  }

  stats.labels = scene.objects.filter(object => object.label && object.label.trim()).length;
  scene.hypotheses = buildStructureHypotheses(scene);
  if (scene.hypotheses.length > 1) {
    quality.warnings.push({
      code: 'structure-alternatives',
      message: tr`${scene.hypotheses.length} plausible Übernahmevarianten wurden erkannt. Bitte die Struktur in der Vorschau auswählen.`,
    });
  }

  if (!cellsXml) throw new Error(tr('Keine Formen erkannt. Tipp: Ausschnitt enger wählen oder als Bild einfügen.'));
  progress('Finished', 1);
  return { cells: cellsXml, stats, scene, quality };

  /** Lines keep their own size and weight; equal lines stay plain text. */
  function labelMarkup(s) {
    const plain = s.labels.map(t => escapeHtml(t.text)).join('<br>');
    if (s.kind === 'contour' || s.peeled === 'symbol' || !s.labels.length || !s.fontSize) return plain;
    const lines = s.labels.map(t => ({ t, size: labelFontSize(t, f), bold: isBoldLine(px, W, H, t) }));
    // Neighbouring lines of nearly the same size are one text style.
    for (let i = 1; i < lines.length; i++) {
      const a = lines[i - 1], b = lines[i];
      if (a.bold === b.bold && Math.abs(a.size - b.size) <= Math.max(1.5, a.size * 0.18)) b.size = a.size;
    }
    const high = lines.reduce((sum, l) => sum + l.size * 1.2, 0), room = Math.max(12, s.oh - 4);
    const shrink = s.peeled ? 1 : Math.min(1, room / high);
    for (const l of lines) l.size = Math.max(6, Math.round(l.size * shrink));
    s.fontSize = lines[0].size; s.fontBold = lines.every(l => l.bold);
    if (lines.every(l => l.size === s.fontSize && l.bold === s.fontBold)) return plain;
    return lines.map(l => `<span style="font-size:${l.size}px;font-weight:${l.bold ? 700 : 400}">${escapeHtml(l.t.text)}</span>`).join('<br>');
  }

  function symbolStyle(s, uri) {
    const above = s.captionSide === 'above';
    return `shape=image;html=1;aspect=fixed;imageAspect=0;verticalLabelPosition=${above ? 'top' : 'bottom'};verticalAlign=${above ? 'bottom' : 'top'};`
      + `labelBackgroundColor=none;spacingTop=${s.captionGap ? Math.max(-4, Math.round(s.captionGap * f) - 4) : 0};`
      + (s.fontSize ? `fontSize=${s.fontSize};` : '') + (s.fontColor ? `fontColor=${s.fontColor};` : '')
      + `image=${uri.replace(';base64,', ',')};`;
  }

  function shapeStyle(s) {
    const fill = s.fillHex || '#ffffff';
    const stroke = s.strokeHex || '#000000';
    const strokeWidth = s.strokeOut && stroke !== 'none'
      ? Math.max(1, Math.round(s.strokeOut * 2) / 2) : null;
    const base = `whiteSpace=wrap;html=1;fillColor=${fill};strokeColor=${stroke};`
      + (strokeWidth ? `strokeWidth=${strokeWidth};` : '');
    if (s.peeled === 'frame' && s.solid) {
      return (s.cornerR >= 3 ? `rounded=1;absoluteArcSize=1;arcSize=${Math.round(s.cornerR * 2 * f)};` : 'rounded=0;') + titleStyle(s) + base;
    }
    if (s.peeled && s.peeled !== 'head') {
      const dash = s.dash ? `dashPattern=${Math.max(1, Math.round(s.dash * f))} ${Math.max(1, Math.round(s.gap * f))};` : 'dashPattern=1 4;';
      return `${s.kind === 'ellipse' ? 'ellipse' : 'rounded=0'};dashed=1;${dash}${s.peeled === 'frame' ? titleStyle(s) : ''}` + base;
    }
    if (s.dashedFrame) return 'rounded=0;dashed=1;' + (titleStyle(s) || 'verticalAlign=top;') + base;
    if (s.kind === 'ellipse') return 'ellipse;' + base;
    if (s.kind === 'rhombus') return 'rhombus;' + base;
    if (s.kind === 'cylinder') {
      const cap = Math.max(4, Math.round((s.cylinderCap || 8) * f));
      return `shape=cylinder3;boundedLbl=1;backgroundOutline=1;size=${cap};` + base;
    }
    if (s.kind === 'cloud') return 'ellipse;shape=cloud;' + base;
    if (s.kind === 'person') return `shape=actor;spacingTop=${Math.round(s.h * f * 0.38)};` + base;
    if (s.kind === 'hexagon') return `shape=hexagon;perimeter=hexagonPerimeter2;fixedSize=0;size=${s.inset || 0.2};` + base;
    if (s.kind === 'parallelogram') return `shape=parallelogram;perimeter=parallelogramPerimeter;fixedSize=0;size=${s.inset || 0.2};` + base;
    if (s.cornerR && s.cornerR >= 2) {
      const arc = Math.round(Math.min(s.cornerR, Math.min(s.ow, s.oh) / 2) * 2); // draw.io counts the diameter
      return `rounded=1;absoluteArcSize=1;arcSize=${arc};` + titleStyle(s) + base;
    }
    return 'rounded=0;' + titleStyle(s) + base;
  }

  /** A caption drawn as a title keeps its place at the top of the box. */
  function titleStyle(s) {
    if (!s.labels?.length) return '';
    // Beside an icon at the left the text starts right after that icon.
    const from = Math.min(...s.labels.map(t => t.x0));
    const icon = s.peeled !== 'frame' && outShapes.find(o => o.peeled === 'symbol' && !o.symbol?.overlay && !o.labels.length && o.x0 >= s.x0 - 2 && o.y0 >= s.y0 - 2 && o.y1 <= s.y1 + 2 && o.x1 <= from + 3 && o.x1 < (s.x0 + s.x1) / 2);
    if (icon) return `align=left;spacingLeft=${Math.max(2, Math.round((from - s.x0) * f) - 2)};`;
    const top = Math.min(...s.labels.map(t => t.y0)), bottom = Math.max(...s.labels.map(t => t.y1));
    const left = Math.min(...s.labels.map(t => t.x0)), right = Math.max(...s.labels.map(t => t.x1));
    const above = top - s.y0, below = s.y1 - bottom, line = Math.max(6, s.labels[0].lineH || 10);
    const before = left - s.x0, after = s.x1 - right;
    if (before > after * 2.5 && before > after + line * 3 && (above > below * 2.5 || below > above * 2.5)) {
      const low = above > below;
      return `verticalAlign=${low ? 'bottom' : 'top'};${low ? 'spacingBottom' : 'spacingTop'}=${Math.max(0, Math.round((low ? below : above) * f) - 4)};`
        + `align=right;spacingRight=${Math.max(2, Math.round(after * f))};`;
    }
    if (above > below + line * 2.5 && above > below * 2.5) {
      return `verticalAlign=bottom;spacingBottom=${Math.max(0, Math.round(below * f) - 4)};` + (after > before * 2.5 && after > before + line * 3
        ? `align=left;spacingLeft=${Math.max(2, Math.round(before * f))};` : '');
    }
    if (below < above + line * 2.5 || below < above * 2.5) return '';
    return `verticalAlign=top;spacingTop=${Math.max(0, Math.round(above * f) - 4)};` + (after > before * 2.5 && after > before + line * 3
      ? `align=left;spacingLeft=${Math.max(2, Math.round(before * f))};` : '');
  }
}

// ===========================================================================
// pure helpers
// ===========================================================================

/** Colour and width of all connectors, measured on the sharpest picture. */
function measureLines(lines, view, texts, f) {
  const inText = (x, y) => texts.some(t => x >= t.x0 - 3 && x <= t.x1 + 3 && y >= t.y0 - 3 && y <= t.y1 + 3);
  const measured = [];
  for (const line of lines) {
    const route = line.route?.length >= 2 ? line.route : null;
    const found = route && lineInk(view, route, line.thickness || 1.5, inText);
    if (found) measured.push(Object.assign(found, { line }));
  }
  for (const { line, rgb, width } of settleLines(measured)) {
    line.strokeHex = rgbHex(...rgb);
    line.sw = Math.max(1, Math.min(8, Math.round(width * f * 2) / 2));
  }
}

/** The straight sides of a cylinder show its line where nothing else crosses. */
function sharpenWalls(s, fine) {
  const at = (x, y) => { const p = (y * fine.W + x) * 4; return [fine.px[p], fine.px[p + 1], fine.px[p + 2]]; };
  const found = [], reach = Math.ceil((s.strokeWidth + 3) * fine.kx);
  const cap = (s.cylinderCap || s.h * 0.12) * 1.3;
  for (const [edge, way] of [[s.x0, 1], [s.x1 + 1, -1]]) for (let k = 0; k < 24; k++) {
    const y = Math.floor((s.y0 + cap + (s.h - cap * 2) * (k + 0.5) / 24) * fine.ky), x = Math.floor(edge * fine.kx);
    if (y < 0 || y >= fine.H || x - reach < 0 || x + reach >= fine.W) continue;
    const outside = at(x - way * reach, y), inside = at(x + way * reach, y);
    let best = 0, rgb = null, sum = 0;
    for (let t = -reach + 1; t < reach; t++) {
      const c = at(x + t, y), off = offMixDistance(c, inside, outside);
      sum += off;
      if (off > best) { best = off; rgb = c; }
    }
    if (best >= 14) found.push({ rgb, width: sum / best });
  }
  if (found.length < 16) return;
  const middle = list => list.sort((a, b) => a - b)[list.length >> 1];
  const width = middle(found.map(f => f.width)) / fine.kx;
  if (width > s.strokeWidth + 1) return;
  s.strokeHex = rgbHex(...[0, 1, 2].map(k => middle(found.map(f => f.rgb[k]))));
  s.strokeWidth = Math.max(0.5, width);
}

/** Outline colours from the capture itself, where it has more pixels. */
function sharpenOutlines(shapes, fine, bg) {
  for (const s of shapes) {
    if (s.kind === 'cylinder' && s.probed && s.strokeWidth) sharpenWalls(s, fine);
    if (!s.ringBox || !s.strokeWidth || !['rect', 'ellipse', 'rhombus'].includes(s.kind)) continue;
    const half = s.strokeWidth / 2, b = s.ringBox;
    const box = { x0: Math.floor((b.x0 - half) * fine.kx), y0: Math.floor((b.y0 - half) * fine.ky),
      x1: Math.ceil((b.x1 + half) * fine.kx) - 1, y1: Math.ceil((b.y1 + half) * fine.ky) - 1 };
    const ring = measureBorderRing({ ...s, ...box, cornerR: (s.cornerR || 0) * fine.kx }, fine.px, fine.W, fine.H, bg);
    if (!ring?.found || ring.width > (s.strokeWidth + 1) * fine.kx) continue;
    s.strokeHex = rgbHex(...ring.stroke);
    s.strokeWidth = ring.width / fine.kx;
  }
}

/** Point halfway along a polyline (draw.io anchors connector captions there). */
function routeMiddle(points) {
  let total = 0;
  for (let i = 1; i < points.length; i++) total += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  let rest = total / 2;
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i], len = Math.hypot(b.x - a.x, b.y - a.y);
    if (rest <= len) return { x: a.x + (b.x - a.x) * rest / (len || 1), y: a.y + (b.y - a.y) * rest / (len || 1) };
    rest -= len;
  }
  return points.at(-1);
}

/** Merge channel explanations of the same visual box before text ownership. */
function mergeDuplicateShapes(shapes) {
  for (let i = shapes.length - 1; i >= 0; i--) {
    const a = shapes[i];
    if (a.fromContour || a.dashedFrame) continue;
    for (let j = 0; j < i; j++) {
      const b = shapes[j];
      if (b.fromContour || b.dashedFrame) continue;
      const iou = bboxIoU(a, b);
      const sizeRatio = Math.min(a.w * a.h, b.w * b.h) / Math.max(1, Math.max(a.w * a.h, b.w * b.h));
      if (iou < 0.76 || sizeRatio < 0.7) continue;

      // The larger outline supplies geometry/stroke; a filled interpretation
      // supplies the surface. This combines border and gradient detections.
      const outer = a.w * a.h > b.w * b.h ? a : b;
      const inner = outer === a ? b : a;
      outer.x0 = Math.min(outer.x0, inner.x0); outer.y0 = Math.min(outer.y0, inner.y0);
      outer.x1 = Math.max(outer.x1, inner.x1); outer.y1 = Math.max(outer.y1, inner.y1);
      outer.w = outer.x1 - outer.x0 + 1; outer.h = outer.y1 - outer.y0 + 1;
      if (inner.fillHex && inner.fillHex !== 'none') outer.fillHex = inner.fillHex;
      if (inner.fillSample && inner.fillSample.length && (!outer.fillSample || !outer.fillSample.length)) outer.fillSample = inner.fillSample;
      if (inner.strokeHex && inner.strokeHex !== 'none') outer.strokeHex = inner.strokeHex;
      if (inner.strokeSample && inner.strokeSample.length && (!outer.strokeSample || !outer.strokeSample.length)) outer.strokeSample = inner.strokeSample;
      outer.hollow = outer.hollow && inner.hollow;
      outer.sourceDensity = Math.max(outer.sourceDensity || 0, inner.sourceDensity || 0);
      outer.cornerR = Math.max(outer.cornerR || 0, inner.cornerR || 0);
      if (outer.kind !== inner.kind && (outer.kind === 'rect' || inner.kind === 'rect')) outer.kind = 'rect';
      const removeIndex = outer === a ? j : i;
      shapes.splice(removeIndex, 1);
      if (removeIndex === i) { i--; }
      break;
    }
  }
  shapes.sort((a, b) => (b.w * b.h) - (a.w * a.h));
}

// ---------------------------------------------------------------------------
// border rings
// ---------------------------------------------------------------------------

const RING_MAX_WIDTH = 6.5; // thin outlines only; heavier walls keep their component color
const RING_BAND = 9;        // profile reach on each side of the current outline

/**
 * Measure the outline of every primitive node and absorb it into the node:
 * stroke color = unmixed core color, strokeWidth = fitted band width, box on
 * the stroke centre line. Nodes whose sides are plain fill→exterior edges are
 * marked borderless, so anti-aliasing never invents a stroke.
 */
function absorbBorderRings(shapes, px, W, H, pageBg) {
  for (const s of shapes) {
    if (s.dashedFrame || s.rebuiltContainer || s.kind === 'contour') continue;
    if (!['rect', 'ellipse', 'rhombus'].includes(s.kind) || s.w < 14 || s.h < 14) continue;
    let ring = measureBorderRing(s, px, W, H, pageBg);
    // Filled ellipses can pass the rectangle tests of channel 1 (dense fill,
    // four-sided support, a huge "corner radius"). If the straight-side model
    // cannot explain the outline but an elliptical one can, the outline
    // decides. Stadium shapes deviate too far from an ellipse to qualify.
    if (s.kind === 'rect' && !ring?.found && !ring?.borderless) {
      const elliptic = measureBorderRing({ ...s, kind: 'ellipse' }, px, W, H, pageBg);
      if (elliptic && (elliptic.found || elliptic.borderless)) {
        s.kind = 'ellipse';
        ring = elliptic;
      }
    }
    // Up to three refinement passes: a clipped or padded candidate box tilts the
    // assumed rhombus edges or ellipse arcs; re-measuring around the fitted
    // centre line puts every profile onto the real outline.
    const inset = s.kind === 'rect' ? 0.5 : 0;
    let probe = { x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1 };
    for (let pass = 0; pass < 3 && ring?.found; pass++) {
      const b = ring.box;
      if (Math.max(Math.abs(b.x0 - probe.x0 - inset), Math.abs(b.x1 - probe.x1 - 1 + inset),
        Math.abs(b.y0 - probe.y0 - inset), Math.abs(b.y1 - probe.y1 - 1 + inset)) <= 1) break;
      probe = { x0: b.x0 - inset, y0: b.y0 - inset, x1: b.x1 - 1 + inset, y1: b.y1 - 1 + inset };
      const refined = measureBorderRing({ ...s, ...probe }, px, W, H, pageBg);
      if (!refined?.found) break;
      ring = refined;
    }
    if (!ring) continue;
    if (ring.borderless) {
      if (!s.hollow) { s.strokeHex = 'none'; s.strokeWidth = null; }
      continue;
    }
    if (!ring.found) continue;
    s.strokeHex = rgbHex(...ring.stroke);
    s.strokeWidth = ring.width;
    // Pixel-space logic (label ownership, boundary ink, snapping) keeps
    // working on the full ink extent of the ring; the centre line box is
    // the draw.io geometry used for output.
    s.ringBox = ring.box;
    const half = ring.width / 2;
    s.x0 = Math.max(0, Math.floor(ring.box.x0 - half));
    s.y0 = Math.max(0, Math.floor(ring.box.y0 - half));
    s.x1 = Math.min(W - 1, Math.ceil(ring.box.x1 + half) - 1);
    s.y1 = Math.min(H - 1, Math.ceil(ring.box.y1 + half) - 1);
    s.w = s.x1 - s.x0 + 1; s.h = s.y1 - s.y0 + 1;
    // An outline around the exterior color itself is an unfilled frame.
    if ((!s.fillHex || s.fillHex[0] !== '#' || hexDistToRgb(s.fillHex, ring.outside) <= 6)
        && meanAbsRgb(ring.inside, ring.outside) <= 6) {
      s.fillHex = 'none';
      s.backdropHex = rgbHex(...ring.outside);
    }
  }
}

/** Distance of a point to the measured outline (centre line) of a ring shape. */
function ringOutlineDistance(shape, x, y) {
  const b = shape.ringBox;
  const cx = (b.x0 + b.x1) / 2, cy = (b.y0 + b.y1) / 2;
  const a = Math.max(1, (b.x1 - b.x0) / 2), h = Math.max(1, (b.y1 - b.y0) / 2);
  if (shape.kind === 'ellipse' || shape.kind === 'rhombus') {
    const r = shape.kind === 'ellipse'
      ? Math.hypot((x - cx) / a, (y - cy) / h)
      : Math.abs(x - cx) / a + Math.abs(y - cy) / h;
    return Math.abs(r - 1) * Math.min(a, h);
  }
  const dx = Math.max(b.x0 - x, 0, x - b.x1), dy = Math.max(b.y0 - y, 0, y - b.y1);
  if (dx || dy) return Math.hypot(dx, dy);
  return Math.min(x - b.x0, b.x1 - x, y - b.y0, b.y1 - y);
}

/** Share of a stroke's route that runs inside the band of an absorbed ring. */
function strokeOnRings(line, rings) {
  const route = line.route?.length >= 2 ? line.route : [line.e1, line.e2];
  let total = 0, on = 0;
  for (let i = 1; i < route.length; i++) {
    const a = route[i - 1], b = route[i];
    const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 2));
    for (let k = 0; k <= steps; k++) {
      const x = a.x + (b.x - a.x) * k / steps, y = a.y + (b.y - a.y) * k / steps;
      total++;
      if (rings.some(ring => ringOutlineDistance(ring, x, y) <= ring.strokeWidth / 2 + 2)) on++;
    }
  }
  return total ? on / total : 0;
}

function meanAbsRgb(a, b) {
  return (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2])) / 3;
}

/** Mean absolute distance of color s to the mixing segment between f and b. */
function offMixDistance(s, f, b) {
  const d = [b[0] - f[0], b[1] - f[1], b[2] - f[2]];
  const len2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
  const t = len2 ? Math.max(0, Math.min(1,
    ((s[0] - f[0]) * d[0] + (s[1] - f[1]) * d[1] + (s[2] - f[2]) * d[2]) / len2)) : 0;
  return meanAbsRgb(s, [f[0] + t * d[0], f[1] + t * d[1], f[2] + t * d[2]]);
}

/**
 * Outline profile of one side: the pixels along the outward normals of
 * `anchors` (nearest pixel, exact signed normal distance u), binned at `bin`
 * px and reduced to per-bin RGB medians. Docked arrows, glyphs or neighbours
 * touch only a minority of anchors and drop out of the median. Axis-aligned
 * sides read exact pixel centres (bin 1); oblique and curved sides are
 * super-resolved like a slanted-edge measurement (bin 0.25).
 */
function outlineProfile(px, W, H, anchors, din, dout, bin) {
  const u0 = -din - 0.5;
  const bins = Math.round((din + dout + 1) / bin);
  const buckets = Array.from({ length: bins }, () => ({ offsets: [], uSum: 0 }));
  for (const a of anchors) {
    for (let k = -din; k <= dout; k++) {
      const qx = Math.floor(a.x + a.nx * k), qy = Math.floor(a.y + a.ny * k);
      if (qx < 0 || qy < 0 || qx >= W || qy >= H) continue;
      const u = (qx + 0.5 - a.x) * a.nx + (qy + 0.5 - a.y) * a.ny;
      const index = Math.floor((u - u0) / bin);
      if (index < 0 || index >= bins) continue;
      buckets[index].offsets.push((qy * W + qx) * 4);
      buckets[index].uSum += u;
    }
  }
  const us = [], values = [];
  const minCount = Math.max(2, Math.min(anchors.length, 3));
  for (const bucket of buckets) {
    const n = bucket.offsets.length;
    if (n < minCount) continue;
    us.push(bucket.uSum / n);
    for (let k = 0; k < 3; k++) {
      const channel = bucket.offsets.map(p => px[p + k]).sort((p, q) => p - q);
      values.push(n % 2 ? channel[(n - 1) >> 1] : (channel[n / 2 - 1] + channel[n / 2]) / 2);
    }
  }
  return { us, values };
}

/** CDF of a unit pixel projected onto a normal: a trapezoid of half-widths a0 (flat) and a1. */
function footprintCdf(t, a0, a1) {
  if (t <= -a1) return 0;
  if (t >= a1) return 1;
  const h = 1 / (a0 + a1), ramp = a1 - a0;
  if (t < -a0) { const d = t + a1; return ramp > 1e-9 ? h * d * d / (2 * ramp) : 0; }
  if (t <= a0) return h * ramp / 2 + h * (t + a0);
  const d = a1 - t;
  return 1 - (ramp > 1e-9 ? h * d * d / (2 * ramp) : 0);
}

/**
 * Coverage model of one outward profile (inside → outside): a plain
 * fill→exterior edge competes with a stroke band [c - w/2, c + w/2] of
 * unknown color between fill and exterior. Each sample is a pixel footprint
 * at normal distance u (trapezoid a0/a1), so anti-aliased pixels count as
 * partial coverage. For a band, terms(c, w) returns the sufficient
 * statistics of the linear least-squares problem in the stroke color S:
 * residual(S) = EE - 2 S*ES + |S|² SS.
 */
function outlineSideModel(profile, din, dout, maxWidth, a0 = 0.5, a1 = 0.5) {
  const { us, values: M } = profile;
  const n = us.length;
  const endMedian = (pick) => [0, 1, 2].map(k => {
    const v = us.map((u, i) => (pick(u) ? M[i * 3 + k] : null)).filter(value => value != null)
      .sort((p, q) => p - q);
    return v.length ? v[(v.length - 1) >> 1] : NaN;
  });
  const inside = endMedian(u => u <= -din + 1.5);
  const outside = endMedian(u => u >= dout - 1.5);
  if (n < 6 || inside.some(Number.isNaN) || outside.some(Number.isNaN)) return null;
  let edgeResidual = Infinity;
  for (let e = -din + 0.5; e <= dout - 0.5; e += 0.1) {
    let r = 0;
    for (let i = 0; i < n; i++) {
      const f = footprintCdf(e - us[i], a0, a1);
      for (let k = 0; k < 3; k++) {
        const d = M[i * 3 + k] - (f * inside[k] + (1 - f) * outside[k]);
        r += d * d;
      }
    }
    if (r < edgeResidual) edgeResidual = r;
  }
  const terms = (c, w) => {
    const lo = c - w / 2, hi = c + w / 2;
    let EE = 0, SS = 0;
    const ES = [0, 0, 0];
    for (let i = 0; i < n; i++) {
      const f = footprintCdf(lo - us[i], a0, a1);
      const b = 1 - footprintCdf(hi - us[i], a0, a1);
      const s = Math.max(0, 1 - f - b);
      for (let k = 0; k < 3; k++) {
        const e = M[i * 3 + k] - f * inside[k] - b * outside[k];
        EE += e * e;
        ES[k] += s * e;
      }
      SS += s * s;
    }
    return { EE, ES, SS };
  };
  const residual = (t, S) => t.EE - 2 * (S[0] * t.ES[0] + S[1] * t.ES[1] + S[2] * t.ES[2])
    + (S[0] * S[0] + S[1] * S[1] + S[2] * S[2]) * t.SS;
  const solve = (t) => t.ES.map(v => Math.max(0, Math.min(255, t.SS ? v / t.SS : 0)));
  let coarse = null;
  for (let c = -din + 1; c <= dout - 1; c += 0.5) {
    for (let w = 1; w <= maxWidth + 1e-9; w += 0.5) {
      const t = terms(c, w);
      if (!t.SS) continue;
      const S = solve(t), r = residual(t, S);
      if (!coarse || r < coarse.r) coarse = { c, w, S, r };
    }
  }
  if (!coarse) return null;
  return {
    inside, outside, edgeResidual, samples: n * 3, coarse, terms, residual, solve,
  };
}

/**
 * Joint fit of all ring sides: one stroke color and width, one centre offset
 * per side. Pooling the sides (and, for rounded corners, the arcs, which
 * sample the stroke at every sub-pixel phase) resolves what a single
 * pixel-aligned side cannot. Where color x width stays ambiguous (thin
 * strokes, fill ≈ exterior) the thinnest band >= 1 px wins.
 */
function jointRingFit(models, maxWidth) {
  const wMax = Math.min(maxWidth, Math.max(...models.map(m => m.coarse.w)) + 1);
  const start = [0, 1, 2].map(k => {
    const v = models.map(m => m.coarse.S[k]).sort((p, q) => p - q);
    return v[(v.length - 1) >> 1];
  });
  const trials = [];
  for (let w = 1; w <= wMax + 1e-9; w += 0.1) {
    const options = models.map(m => {
      const list = [];
      for (let c = m.coarse.c - 1; c <= m.coarse.c + 1 + 1e-9; c += 0.1) {
        const t = m.terms(c, w);
        if (t.SS) list.push({ c, t });
      }
      return list;
    });
    if (options.some(list => !list.length)) continue;
    let S = start.slice(), chosen = null;
    for (let iteration = 0; iteration < 3; iteration++) {
      chosen = options.map((list, j) => list.reduce((best, option) => {
        const r = models[j].residual(option.t, S);
        return !best || r < best.r ? { ...option, r } : best;
      }, null));
      const ES = [0, 0, 0];
      let SS = 0;
      for (const option of chosen) {
        for (let k = 0; k < 3; k++) ES[k] += option.t.ES[k];
        SS += option.t.SS;
      }
      S = ES.map(v => Math.max(0, Math.min(255, v / SS)));
    }
    const perSide = chosen.map((option, j) => models[j].residual(option.t, S));
    const centers = chosen.map(option => option.c);
    trials.push({ w, S, centers, perSide, total: perSide.reduce((sum, r) => sum + r, 0) });
  }
  if (!trials.length) return null;
  // Where color x width is barely identifiable (no pixel fully inside the
  // band, e.g. two equal plateau pixels on a pixel-aligned side, or resampled
  // screenshots), the renderer's grid decides: the thinnest whole-pixel width
  // that explains the outline nearly as well as the best fit wins, else the
  // thinnest equivalent band. A blurred 1 px line thus keeps its core color,
  // while a crisp 2 px border stays 2 px whenever a 1 px band would need an
  // impossible color.
  const minTotal = Math.min(...trials.map(trial => trial.total));
  const whole = trials.filter(trial => Math.abs(trial.w - Math.round(trial.w)) < 1e-6
    && trial.total <= minTotal * 1.15 + 20 * models.length);
  if (whole.length) return whole.sort((p, q) => p.w - q.w)[0];
  const limit = minTotal * 1.02 + 3 * models.length;
  return trials.filter(trial => trial.total <= limit).sort((p, q) => p.w - q.w)[0];
}

/** Intersection of two lines given as point + direction. */
function intersectLines(p, d, q, e) {
  const det = d.x * e.y - d.y * e.x;
  if (Math.abs(det) < 1e-9) return null;
  const t = ((q.x - p.x) * e.y - (q.y - p.y) * e.x) / det;
  return { x: p.x + d.x * t, y: p.y + d.y * t };
}

/**
 * Outline of a rect/ellipse/rhombus candidate. Each side yields a median
 * profile; a ring needs a clearly off-mixture band on nearly all sides and a
 * consistent joint fit, plain fill→exterior edges on nearly all sides mean
 * the node is borderless. Returns null when the geometry is unmeasurable.
 */
function measureBorderRing(shape, px, W, H, pageBg) {
  const X0 = shape.x0, Y0 = shape.y0, X1 = shape.x1 + 1, Y1 = shape.y1 + 1;
  const bw = X1 - X0, bh = Y1 - Y0;
  const din = Math.min(RING_BAND, Math.floor(Math.min(bw, bh) / 2) - 2);
  const dout = RING_BAND;
  if (din < 4) return null;
  const maxWidth = Math.min(RING_MAX_WIDTH, din + dout - 4);
  const cx = (X0 + X1) / 2, cy = (Y0 + Y1) / 2, a = bw / 2, b = bh / 2;
  const sides = [];
  const spread = (from, to, count) => Array.from({ length: count }, (_, i) => from + (to - from) * (i + 0.5) / count);
  if (shape.kind === 'rect') {
    const radius = Math.max(0, Math.min(shape.cornerR || 0, Math.min(bw, bh) / 2));
    const inset = (len) => Math.max(4, radius + 2, len * 0.12);
    if (bw - 2 * inset(bw) < 6 || bh - 2 * inset(bh) < 6) return null;
    const xs = spread(X0 + inset(bw), X1 - inset(bw), Math.min(48, Math.floor(bw - 2 * inset(bw)))).map(Math.floor);
    const ys = spread(Y0 + inset(bh), Y1 - inset(bh), Math.min(48, Math.floor(bh - 2 * inset(bh)))).map(Math.floor);
    sides.push({ name: 't', anchors: xs.map(x => ({ x: x + 0.5, y: Y0 + 0.5, nx: 0, ny: -1 })) });
    sides.push({ name: 'b', anchors: xs.map(x => ({ x: x + 0.5, y: Y1 - 0.5, nx: 0, ny: 1 })) });
    sides.push({ name: 'l', anchors: ys.map(y => ({ x: X0 + 0.5, y: y + 0.5, nx: -1, ny: 0 })) });
    sides.push({ name: 'r', anchors: ys.map(y => ({ x: X1 - 0.5, y: y + 0.5, nx: 1, ny: 0 })) });
    if (radius >= 3) {
      // All four corner arcs as one super-resolved side (width/color only).
      const anchors = [];
      for (const [ax, ay, t0] of [[X1 - radius, Y0 + radius, -Math.PI / 2], [X1 - radius, Y1 - radius, 0],
        [X0 + radius, Y1 - radius, Math.PI / 2], [X0 + radius, Y0 + radius, Math.PI]]) {
        for (const t of spread(t0 + 0.15, t0 + Math.PI / 2 - 0.15, Math.max(5, Math.min(16, Math.round(radius * 1.5))))) {
          anchors.push({ x: ax + radius * Math.cos(t), y: ay + radius * Math.sin(t), nx: Math.cos(t), ny: Math.sin(t) });
        }
      }
      sides.push({ name: 'arcs', anchors, curved: true, supportOnly: true });
    }
  } else if (shape.kind === 'ellipse') {
    for (const [name, center] of [['r', 0], ['b', Math.PI / 2], ['l', Math.PI], ['t', -Math.PI / 2]]) {
      const anchors = spread(center - 0.55, center + 0.55, 24).map(t => {
        const nx = Math.cos(t) / a, ny = Math.sin(t) / b, nl = Math.hypot(nx, ny) || 1;
        return { x: cx + a * Math.cos(t), y: cy + b * Math.sin(t), nx: nx / nl, ny: ny / nl };
      });
      sides.push({ name, anchors, curved: true });
    }
  } else {
    // Each rhombus edge in two halves: two centre-line points per edge give
    // its true line, and adjacent lines meet in the vertices.
    const len = Math.hypot(a, b) || 1;
    for (const [name, sx, sy] of [['tr', 1, -1], ['br', 1, 1], ['bl', -1, 1], ['tl', -1, -1]]) {
      // Vertices are left out: connectors dock there and join mitres there.
      for (const [half, from, to] of [[0, 0.12, 0.44], [1, 0.52, 0.8]]) {
        // from the vertical vertex (cx, cy + sy*b) towards the horizontal one (cx + sx*a, cy)
        const anchors = spread(from, to, 20).map(t => ({
          x: cx + sx * a * t, y: cy + sy * b * (1 - t), nx: sx * b / len, ny: sy * a / len,
        }));
        sides.push({ name, half, anchors, curved: true });
      }
    }
  }
  for (const side of sides) {
    const mean = (fn) => side.anchors.reduce((sum, anchor) => sum + fn(anchor), 0) / side.anchors.length;
    const a1 = mean(p => (Math.abs(p.nx) + Math.abs(p.ny)) / 2);
    const a0 = mean(p => Math.abs(Math.abs(p.nx) - Math.abs(p.ny)) / 2);
    const profile = outlineProfile(px, W, H, side.anchors, din, dout, side.curved ? 0.25 : 1);
    const model = outlineSideModel(profile, din, dout, maxWidth, a0, a1);
    side.model = model;
    if (!model) continue;
    const { coarse } = model;
    side.ring = coarse.w <= maxWidth - 0.3
      && offMixDistance(coarse.S, model.inside, model.outside) >= 12
      && meanAbsRgb(coarse.S, pageBg) >= 14
      && coarse.r <= model.edgeResidual * 0.3;
    side.plainEdge = !side.ring && meanAbsRgb(model.inside, model.outside) >= 12
      && Math.sqrt(model.edgeResidual / model.samples) <= 7;
  }
  const primary = sides.filter(side => !side.supportOnly);
  const quorum = Math.ceil(primary.length * 0.75);
  if (primary.filter(side => side.plainEdge).length >= quorum) return { found: false, borderless: true };
  const ringSides = sides.filter(side => side.ring);
  if (ringSides.filter(side => !side.supportOnly).length < quorum) return { found: false, borderless: false };
  const joint = jointRingFit(ringSides.map(side => side.model), maxWidth);
  if (!joint || joint.w > maxWidth - 0.3) return { found: false, borderless: false };
  const stroke = joint.S;
  // The joint band must still explain every side far better than a plain
  // edge, in a color distinct from fill, exterior and page background.
  const consistent = ringSides.filter((side, j) => joint.perSide[j] <= side.model.edgeResidual * 0.35
    && offMixDistance(stroke, side.model.inside, side.model.outside) >= 12);
  if (consistent.filter(side => !side.supportOnly).length < quorum || meanAbsRgb(stroke, pageBg) < 14) {
    return { found: false, borderless: false };
  }
  ringSides.forEach((side, j) => { side.center = joint.centers[j]; side.consistent = consistent.includes(side); });
  const med = values => { const v = values.slice().sort((p, q) => p - q); return v[(v.length - 1) >> 1]; };
  const geometrySides = ringSides.filter(side => side.consistent && !side.supportOnly);
  const inside = [0, 1, 2].map(k => med(geometrySides.map(side => side.model.inside[k])));
  const outside = [0, 1, 2].map(k => med(geometrySides.map(side => side.model.outside[k])));
  const fallback = med(geometrySides.map(side => side.center));
  const offset = name => {
    const found = geometrySides.filter(item => item.name === name);
    return found.length ? med(found.map(item => item.center)) : fallback;
  };
  let box = null;
  if (shape.kind === 'rhombus') {
    const lines = {};
    for (const name of ['tr', 'br', 'bl', 'tl']) {
      const halves = geometrySides.filter(side => side.name === name).sort((p, q) => p.half - q.half);
      if (!halves.length) continue;
      const points = halves.map(side => {
        const m = side.anchors[(side.anchors.length - 1) >> 1];
        return { x: m.x + m.nx * side.center, y: m.y + m.ny * side.center };
      });
      // Two measured halves give the edge direction; a single one keeps the
      // candidate's direction (anchors are laid out along it).
      const a0 = halves[0].anchors[0], a1 = halves[0].anchors.at(-1);
      lines[name] = { p: points[0], d: points.length === 2
        ? { x: points[1].x - points[0].x, y: points[1].y - points[0].y }
        : { x: a1.x - a0.x, y: a1.y - a0.y } };
    }
    const meet = (u, v) => (lines[u] && lines[v] ? intersectLines(lines[u].p, lines[u].d, lines[v].p, lines[v].d) : null);
    const top = meet('tl', 'tr'), right = meet('tr', 'br'), bottom = meet('br', 'bl'), left = meet('bl', 'tl');
    if (top && right && bottom && left) {
      box = { x0: left.x, x1: right.x, y0: top.y, y1: bottom.y };
      if (Math.abs(box.x0 - X0) > RING_BAND * 2 || Math.abs(box.x1 - X1) > RING_BAND * 2
          || Math.abs(box.y0 - Y0) > RING_BAND * 2 || Math.abs(box.y1 - Y1) > RING_BAND * 2) box = null;
    }
    if (!box) {
      const scale = 1 + fallback * Math.hypot(a, b) / Math.max(1, a * b);
      box = { x0: cx - a * scale, x1: cx + a * scale, y0: cy - b * scale, y1: cy + b * scale };
    }
  } else {
    // Rect profiles start on the boundary pixel centre (0.5 inside the bbox).
    const edgeInset = shape.kind === 'rect' ? 0.5 : 0;
    box = {
      x0: X0 + edgeInset - offset('l'), x1: X1 - edgeInset + offset('r'),
      y0: Y0 + edgeInset - offset('t'), y1: Y1 - edgeInset + offset('b'),
    };
  }
  if (box.x1 - box.x0 < 6 || box.y1 - box.y0 < 6) return null;
  return { found: true, stroke, width: joint.w, inside, outside, box };
}

/**
 * Resolve mutually exclusive interpretations of the same visual node after
 * OCR ownership is known. The winning primitive remains in the topology;
 * the complete candidate group is retained in scene.conflicts for review.
 */
function resolveOverlappingShapeCandidates(shapes) {
  const conflicts = [];
  const score = shape => {
    let value = (shape.labels || []).length * 5;
    value += (shape.primitiveFit || 0) * 4 + (shape.outlineSupport || 0) * 2;
    if (shape.kind !== 'contour') value += 1.2;
    if (shape.fromSurface || (shape.fromRegion && shape.kind !== 'contour')) value += 0.8;
    if (shape.hollow) value += 0.25;
    return value;
  };
  for (let i = shapes.length - 1; i >= 0; i--) {
    const a = shapes[i];
    if (a.dashedFrame) continue;
    for (let j = 0; j < i; j++) {
      const b = shapes[j];
      if (b.dashedFrame) continue;
      const iou = bboxIoU(a, b);
      const sizeRatio = Math.min(a.w * a.h, b.w * b.h) / Math.max(1, Math.max(a.w * a.h, b.w * b.h));
      const centers = Math.hypot((a.x0 + a.x1 - b.x0 - b.x1) / 2,
        (a.y0 + a.y1 - b.y0 - b.y1) / 2);
      if (!(iou >= 0.72 && sizeRatio >= 0.68
          && centers <= Math.max(6, 0.08 * Math.max(a.w, a.h, b.w, b.h)))) continue;
      const winner = score(a) >= score(b) ? a : b;
      const loser = winner === a ? b : a;
      const existingLabels = new Set((winner.labels || []).map(label => label.text.toLocaleLowerCase()));
      for (const label of loser.labels || []) {
        if (!existingLabels.has(label.text.toLocaleLowerCase())) winner.labels.push(label);
      }
      if ((!winner.fillHex || winner.fillHex === 'none') && loser.fillHex) winner.fillHex = loser.fillHex;
      if ((!winner.strokeHex || winner.strokeHex === 'none') && loser.strokeHex) winner.strokeHex = loser.strokeHex;
      winner.hollow = winner.hollow && loser.hollow;
      winner.sourceDensity = Math.max(winner.sourceDensity || 0, loser.sourceDensity || 0);
      conflicts.push({
        id: uid('conflict'), winnerId: winner.cellId,
        reason: 'overlapping-shape-candidates',
        candidates: [winner, loser].map(candidate => ({
          id: candidate.cellId, shapeType: candidate.kind,
          label: (candidate.labels || []).map(label => label.text).join('\n'),
          sourceBox: { x: candidate.x0, y: candidate.y0, w: candidate.w, h: candidate.h },
          evidenceScore: score(candidate),
        })),
      });
      shapes.splice(winner === a ? j : i, 1);
      break;
    }
  }
  return conflicts;
}

/**
 * Components that form a horizontal or vertical row of at least five equally
 * thin bars. Lettering never does: the bars of l, i, t stand side by side,
 * not end to end.
 */
function dashRunComponents(comps) {
  const found = new Set();
  for (const horizontal of [true, false]) {
    const bars = comps.filter(c => {
      const along = horizontal ? c.w : c.h, thick = horizontal ? c.h : c.w;
      return along >= 3 && along <= 26 && thick <= 5 && along >= thick * 1.3 && c.area >= along * thick * 0.6;
    }).map(c => ({ c, at: horizontal ? c.x0 : c.y0, end: horizontal ? c.x1 : c.y1,
      line: horizontal ? (c.y0 + c.y1) / 2 : (c.x0 + c.x1) / 2, len: horizontal ? c.w : c.h, taken: false }))
      .sort((a, b) => a.at - b.at);
    for (let i = 0; i < bars.length; i++) {
      if (bars[i].taken) continue;
      const run = [bars[i]];
      for (let j = i + 1; j < bars.length; j++) {
        const last = run.at(-1), next = bars[j];
        if (next.at - last.end > 14) { if (next.at - last.end > 60) break; continue; }
        if (next.taken || next.at <= last.end || Math.abs(next.line - last.line) > 1.1
            || next.len > last.len * 2.2 || last.len > next.len * 2.2) continue;
        run.push(next);
      }
      if (run.length >= 5) for (const bar of run) { bar.taken = true; found.add(bar.c); }
    }
  }
  return found;
}

// Technical terms whose letters look alike in most fonts (I l 1, O 0, S 5).
const TERMS = ['IoT', 'iOS', 'API', 'APIs', 'IAM', 'CLI', 'SQL', 'NoSQL', 'MySQL', 'PostgreSQL', 'HTTP', 'HTTPS', 'OAuth', 'OIDC', 'SSO', 'SOAP', 'S3', 'TLS', 'SSL', 'DNS', 'IDP', 'OLTP', 'OLAP', 'CI/CD', 'ISO', 'AKS', 'EKS', 'CSI', 'SIEM'];
const lookAlike = text => text.replace(/[Il1|!]/g, 'i').replace(/[O0]/g, 'o').replace(/5/g, 's').toLowerCase();
const TERM_BY_LOOK = new Map(TERMS.map(term => [lookAlike(term), term]));

/** Puts mixed-up look-alike letters of well-known terms right ("loT" is IoT). */
function repairTerms(text) {
  return text.replace(/[\p{L}\p{N}|!/]+/gu, word => {
    const term = TERM_BY_LOOK.get(lookAlike(word));
    // Another case of the same letters is a spelling of its own.
    return term && word.toLowerCase() !== term.toLowerCase() ? term : word;
  });
}

/** A short straight stroke, possibly with an arrow head at its ends. */
function isConnectorStub(c, W, T) {
  const horizontal = c.w >= c.h, along = horizontal ? c.w : c.h, wide = horizontal ? c.h : c.w;
  if (along < Math.max(12, T * (horizontal ? 1 : 1.3)) || wide > T * 1.35 || along < wide * 0.95) return false;
  const lo = new Int32Array(along).fill(1e6), hi = new Int32Array(along).fill(-1);
  for (const i of c.pixels) {
    const x = i % W - c.x0, y = ((i / W) | 0) - c.y0, k = horizontal ? x : y, v = horizontal ? y : x;
    if (v < lo[k]) lo[k] = v; if (v > hi[k]) hi[k] = v;
  }
  const limit = Math.max(3, T * 0.3), shaft = [];
  for (let k = 0; k < along; k++) if (hi[k] >= 0 && hi[k] - lo[k] + 1 <= limit) shaft.push(k);
  if (shaft.length < along * 0.45 || shaft.length < 6) return false;
  // One unbroken stretch in one line; what is wider sits at its ends.
  let run = 1, longest = 1, from = shaft[0], best = shaft[0];
  for (let j = 1; j < shaft.length; j++) { if (shaft[j] === shaft[j - 1] + 1) run++; else { run = 1; from = shaft[j]; } if (run > longest) { longest = run; best = from; } }
  if (longest < along * 0.42) return false;
  const centre = k => (lo[k] + hi[k]) / 2, a = centre(best), b = centre(best + longest - 1);
  if (Math.abs(a - b) > longest * 0.4) return false;
  for (let j = 0; j < longest; j++) if (Math.abs(centre(best + j) - a - (b - a) * j / longest) > 1.6) return false;
  // The shaft leaves the head in its middle; the stem of a letter does not.
  return wide <= limit + 1 || Math.abs((a + b) / 2 - (wide - 1) / 2) <= wide * 0.24;
}

/** Node probe pass over all shapes and captions (see recognition/node-probe.js). */
function applyNodeProbes({ shapes, texts, regions = [], px, W, H, N, bg }) {
  const stats = { retyped: 0, cylinders: 0, recovered: 0 };
  const scratch = new Uint8Array(W * H);
  const boxOf = s => ({ x0: s.x0, y0: s.y0, x1: s.x1, y1: s.y1 });
  const size = b => (b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1);
  const overlap = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) + 1)
    * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 1);
  const within = (t, b, pad = 0) => {
    const x = (t.x0 + t.x1) / 2, y = (t.y0 + t.y1) / 2;
    return x >= b.x0 - pad && x <= b.x1 + pad && y >= b.y0 - pad && y <= b.y1 + pad;
  };
  const union = list => ({ x0: Math.min(...list.map(t => t.x0)), y0: Math.min(...list.map(t => t.y0)),
    x1: Math.max(...list.map(t => t.x1)), y1: Math.max(...list.map(t => t.y1)) });
  const readable = texts.filter(t => (t.conf ?? 100) >= 40 && (t.text.match(/[\p{L}\p{N}]/gu) || []).length >= 2);
  const cornerRadius = region => {
    const w = region.x1 - region.x0 + 1, h = region.y1 - region.y0 + 1;
    let k = 0;
    while (k < w / 2 && region.top[k] > 1) k++;
    return k ? Math.min(k + 1 + Math.sqrt(2 * k + 1), Math.min(w, h) / 2) : 0;
  };
  // Page background between connectors takes any outline by chance. A symbol
  // or an unread node needs a surface of its own or lettering inside.
  const symbols = new Set(['cloud', 'person', 'hexagon', 'parallelogram']);
  const distinct = probe => {
    const fill = rgbHex(...probe.region.rgb), b = probe.box;
    if (hexDistToRgb(fill, bg) < 8) return false;
    let same = 0, n = 0;
    for (let k = 1; k < 10; k++) {
      const x = Math.round(b.x0 + (b.x1 - b.x0) * k / 10), y = Math.round(b.y0 + (b.y1 - b.y0) * k / 10);
      for (const [qx, qy] of [[x, b.y0 - 5], [x, b.y1 + 5], [b.x0 - 5, y], [b.x1 + 5, y]]) {
        if (qx < 0 || qy < 0 || qx >= W || qy >= H) continue;
        const q = (qy * W + qx) * 4;
        n++;
        if (hexDistToRgb(fill, [px[q], px[q + 1], px[q + 2]]) < 8) same++;
      }
    }
    return same < n * 0.5; // the same surface continues outside: a pocket
  };
  // The outline of a node ends at its corners. Around a pocket the strokes run
  // straight on, because they belong to connectors passing by.
  const strokesPass = probe => {
    if (!probe.outline || probe.kind !== 'rect') return false;
    const b = probe.box, r = probe.region, tone = probe.outline.rgb;
    const like = (x, y) => {
      if (x < 0 || y < 0 || x >= W || y >= H) return false;
      const q = (y * W + x) * 4;
      return (Math.abs(px[q] - tone[0]) + Math.abs(px[q + 1] - tone[1]) + Math.abs(px[q + 2] - tone[2])) / 3 < 36;
    };
    const wall = Math.max(1, Math.round((r.x0 - b.x0) / 2));
    const lines = [[b.x0, b.y0 + wall, -1, 0], [b.x1, b.y0 + wall, 1, 0], [b.x0, b.y1 - wall, -1, 0], [b.x1, b.y1 - wall, 1, 0],
      [b.x0 + wall, b.y0, 0, -1], [b.x1 - wall, b.y0, 0, -1], [b.x0 + wall, b.y1, 0, 1], [b.x1 - wall, b.y1, 0, 1]];
    return lines.some(([x, y, dx, dy]) => {
      let hit = 0;
      for (let t = 5; t <= 16; t++) if ([-1, 0, 1].some(k => like(x + dx * t + dy * k, y + dy * t + dx * k))) hit++;
      return hit >= 10;
    });
  };
  const ownSurface = probe => distinct(probe) || (probe.lettering && !symbols.has(probe.kind));
  /** Write the probed primitive into `shape`; fragments of the same node go. */
  const adopt = (shape, probe) => {
    const b = probe.box;
    Object.assign(shape, { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, w: b.x1 - b.x0 + 1, h: b.y1 - b.y0 + 1,
      kind: probe.kind, fillHex: rgbHex(...probe.region.rgb), acceptLabels: true, primitiveFit: 0.9,
      preserveContour: false, fromContour: false, contourPaths: null, ringBox: null, probed: true, lettering: probe.lettering });
    shape.inset = probe.inset;
    if (probe.kind === 'rect') shape.cornerR = cornerRadius(probe.region);
    else shape.cornerR = 0;
    if (probe.outline) {
      shape.strokeHex = rgbHex(...probe.outline.rgb); shape.strokeWidth = probe.outline.width;
    } else { shape.strokeHex = 'none'; shape.strokeWidth = null; }
    if (probe.kind === 'cylinder') {
      const inset = (probe.outline?.width || 0) / 2;
      shape.cylinderCap = probe.sag;
      shape.ringBox = { x0: b.x0 + inset, y0: b.y0 + inset, x1: b.x1 + 1 - inset, y1: b.y1 + 1 - inset };
      stats.cylinders++;
    } else if (probe.outline) absorbBorderRings([shape], px, W, H, bg);
    for (let i = shapes.length - 1; i >= 0; i--) {
      const other = shapes[i];
      if (other === shape || other.dashedFrame || size(other) > size(shape) * 1.15) continue;
      const share = overlap(other, shape) / size(other);
      const capDebris = probe.kind === 'cylinder' && share >= 0.45 && !readable.some(t => within(t, other));
      if (capDebris || (share >= 0.8 && (probe.kind === 'cylinder' || bboxIoU(other, shape) >= 0.45))) shapes.splice(i, 1);
    }
  };
  for (const shape of shapes.slice()) {
    if (!shapes.includes(shape) || shape.dashedFrame || shape.rebuiltContainer || shape.kind === 'contour') continue;
    if (shape.w < 20 || shape.h < 14 || shape.w * shape.h > N * 0.25) continue;
    const inside = readable.filter(t => within(t, shape));
    const nested = shapes.filter(o => o !== shape && size(o) < size(shape) * 0.6 && size(o) >= 150
      && overlap(o, shape) >= size(o) * 0.9);
    // Only a nested shape that holds a whole caption makes this a container.
    if (nested.some(o => readable.some(t => within(t, o) && t.x0 >= o.x0 - 3 && t.x1 <= o.x1 + 3))) continue;
    const cx = (shape.x0 + shape.x1) / 2, cy = (shape.y0 + shape.y1) / 2;
    const seed = inside.length ? union(inside) : { x0: cx - shape.w * 0.15, x1: cx + shape.w * 0.15, y0: cy - 2, y1: cy + 2 };
    let probe = probeNode(px, W, H, seed, { maxArea: size(shape) * 3, scratch });
    // A stray reading on the outline moves the start off the surface.
    if (!probe && inside.length > 1) {
      const surest = inside.reduce((a, b) => (b.text.length * (b.conf ?? 0) > a.text.length * (a.conf ?? 0) ? b : a));
      probe = probeNode(px, W, H, boxOf(surest), { maxArea: size(shape) * 3, scratch });
    }
    if (!probe || (symbols.has(probe.kind) && !inside.length && !distinct(probe))) continue;
    if (strokesPass(probe)) probe.lettering = false;
    if (probe.kind === 'cylinder') {
      if (overlap(shape, probe.box) >= size(shape) * 0.75) adopt(shape, probe);
    } else if (bboxIoU(probe.box, shape) >= 0.6) {
      // A box that also covers a docked arrow head is larger than its surface.
      const oversize = Math.max(probe.box.x0 - shape.x0, probe.box.y0 - shape.y0, shape.x1 - probe.box.x1, shape.y1 - probe.box.y1);
      if (probe.kind !== shape.kind || (oversize >= 4 && probe.error < 1)) { adopt(shape, probe); stats.retyped++; }
      shape.probed = true; shape.lettering = probe.lettering;
    }
  }
  // Captions without a node: their enclosed surface is one.
  for (const t of readable) {
    const owner = shapes.some(s => within(t, s) && (size(s) < N * 0.02 || size(s) <= size(t) * 16)
      && !shapes.some(o => o !== s && size(o) < size(s) * 0.6 && overlap(o, s) >= size(o) * 0.9 && size(o) >= 150));
    if (owner) continue;
    const probe = probeNode(px, W, H, boxOf(t), { maxArea: N * 0.12, scratch });
    if (!probe) continue;
    const members = readable.filter(o => within(o, probe.box));
    if (!members.length) continue;
    const textBox = union(members), b = probe.box;
    const w = b.x1 - b.x0 + 1, h = b.y1 - b.y0 + 1;
    const pageFill = hexDistToRgb(rgbHex(...probe.region.rgb), bg) < 10;
    if (textBox.x0 < b.x0 || textBox.x1 > b.x1 || size(b) > size(textBox) * (pageFill ? 14 : 40)) continue;
    if (pageFill && (!probe.outline || Math.abs((textBox.x0 + textBox.x1) - (b.x0 + b.x1)) > w * 0.3
      || Math.abs((textBox.y0 + textBox.y1) - (b.y0 + b.y1)) > h * 0.5)) continue;
    if (shapes.some(s => size(s) >= size(b) * 0.35 && overlap(s, b) >= size(s) * 0.9 && readable.some(o => within(o, s) && !members.includes(o)))) continue;
    const shape = { hollow: !!pageFill, fillSample: null, strokeSample: null, isInside: null, sourceDensity: 1, recovered: true, probed: true };
    shapes.push(shape);
    adopt(shape, probe);
    stats.recovered++;
  }
  // Enclosed surfaces without a readable caption: a clean primitive with its
  // own closed outline is a node too. Its caption is read afterwards.
  const usual = shapes.filter(s => s.probed).map(size).sort((a, b) => a - b);
  const typical = usual.length >= 3 ? usual[usual.length >> 1] : N * 0.006;
  for (const reg of regions) {
    const box = boxOf(reg), a = size(box);
    if (a < typical * 0.2 || a > typical * 6 || reg.x1 - reg.x0 < 24 || reg.y1 - reg.y0 < 16) continue;
    // Only a confirmed or captioned shape owns the place; loose fragments of
    // the same outline give way to the complete node.
    const taken = target => shapes.some(s => (s.probed || readable.some(t => within(t, s)))
      && overlap(s, target) >= Math.min(size(s), size(target)) * 0.4 && size(s) < size(target) * 6);
    if (taken(box)) continue;
    const cx = (reg.x0 + reg.x1) / 2, cy = (reg.y0 + reg.y1) / 2, w = reg.x1 - reg.x0, h = reg.y1 - reg.y0;
    const probe = probeNode(px, W, H, { x0: cx - w * 0.3, x1: cx + w * 0.3, y0: cy - h * 0.12, y1: cy + h * 0.12 }, { maxArea: a * 1.6, scratch });
    if (!probe?.outline || !ownSurface(probe) || strokesPass(probe) || probe.error > Math.max(1.4, Math.min(w, h) * 0.045)) continue;
    if (taken(probe.box)) continue;
    const shape = { hollow: true, fillSample: null, strokeSample: null, isInside: null, sourceDensity: 1, recovered: true };
    shapes.push(shape);
    adopt(shape, probe);
    // Without a caption only the outline check in the tracing step proves it.
    shape.probed = true; stats.recovered++;
  }
  shapes.sort((a, b) => (b.w * b.h) - (a.w * a.h));
  return stats;
}

/**
 * Assign captions to traced connectors. Stacked lines form one caption; the
 * distance counts from the caption box (captions sit beside or on the line),
 * and every connector takes its best caption before anyone takes a second.
 */
function assignEdgeCaptions(texts, edges, shapes, strict = false) {
  const owners = new Map();
  const groups = [];
  for (const t of texts.filter(t => (t.conf ?? 100) >= 45).sort((a, b) => a.y0 - b.y0)) {
    const h = Math.max(6, t.lineH || t.y1 - t.y0);
    const group = groups.find(g => t.y0 - g.y1 <= h * 0.95 && t.y0 - g.y1 > -h * 0.5
      && Math.min(t.x1, g.x1) - Math.max(t.x0, g.x0) >= Math.min(t.x1 - t.x0, g.x1 - g.x0) * 0.4);
    if (group) {
      group.members.push(t);
      group.x0 = Math.min(group.x0, t.x0); group.x1 = Math.max(group.x1, t.x1); group.y1 = Math.max(group.y1, t.y1);
    } else groups.push({ members: [t], h, x0: t.x0, y0: t.y0, x1: t.x1, y1: t.y1 });
  }
  const pairs = [];
  for (const group of groups) {
    const cx = (group.x0 + group.x1) / 2, cy = (group.y0 + group.y1) / 2;
    // Between pictograms most texts belong to a symbol or a frame; only what
    // stands on a connector or right beside it is its caption.
    const limit = strict ? Math.max(6, group.h * 0.65) : Math.max(18, group.h * 1.6);
    const title = shapes.some(s => s.dashedFrame && cx >= s.x0 && cx <= s.x1 && cy >= s.y0 - 4 && cy <= s.y0 + Math.max(30, s.h * 0.12));
    for (const edge of edges) {
      const route = edge.route || [edge.e1, edge.e2];
      let near = Infinity, along = 0, total = 0;
      for (let i = 1; i < route.length; i++) {
        const a = route[i - 1], b = route[i], len = Math.hypot(b.x - a.x, b.y - a.y);
        for (let t = 0; t <= len; t += 3) {
          const x = a.x + (b.x - a.x) * t / (len || 1), y = a.y + (b.y - a.y) * t / (len || 1);
          const d = Math.hypot(Math.max(group.x0 - x, 0, x - group.x1), Math.max(group.y0 - y, 0, y - group.y1));
          if (d < near) { near = d; along = total + t; }
        }
        total += len;
      }
      if (near > (title ? 2 : limit)) continue;
      const centre = pointRouteDist(cx, cy, route);
      // Captions prefer the middle of their connector over its ends.
      const eccentric = Math.abs(along / Math.max(1, total) - 0.5) * 2;
      pairs.push({ group, edge, cost: near + centre * 0.35 + eccentric * 4 });
    }
  }
  pairs.sort((a, b) => a.cost - b.cost);
  const taken = new Set(), placed = new Set();
  for (const strict of [true, false]) {
    for (const { group, edge } of pairs) {
      if (placed.has(group) || (strict && taken.has(edge))) continue;
      placed.add(group); taken.add(edge);
      for (const t of group.members) owners.set(t, edge);
    }
  }
  return owners;
}

/**
 * Outlines read as giant letters: far larger than all other captions, only a
 * few characters and not certain. Runs again after the local OCR passes,
 * which first establish what the usual caption height is.
 */
function dropGiantReadings(labels) {
  const heights = labels.filter(t => (t.conf ?? 0) >= 80 && t.text.length >= 4).map(t => t.lineH).sort((a, b) => a - b);
  const usual = heights[heights.length >> 1] || 0;
  if (heights.length < 4) return;
  for (let i = labels.length - 1; i >= 0; i--) {
    const t = labels[i], count = (t.text.match(/[\p{L}\p{N}]/gu) || []).length;
    if ((t.lineH > usual * 2.4 && (t.conf ?? 0) < 90 && count <= 4) || (t.lineH > usual * 4 && count <= 6)
        || (t.lineH > usual * 1.9 && count <= 2)) labels.splice(i, 1);
  }
}

/** Read captions sitting on traced connectors that the page-wide OCR missed. */
async function readRouteCaptions({ traced, ocr, signal, px, W, H, texts }) {
  const covered = (x, y) => texts.some(t => x >= t.x0 - 6 && x <= t.x1 + 6 && y >= t.y0 - 6 && y <= t.y1 + 6);
  const boxes = findRouteCaptions(traced.lines, traced.ink, W, H, { covered, node: traced.node }).slice(0, 24);
  const heights = texts.filter(t => (t.conf ?? 0) >= 80).map(t => t.lineH).sort((a, b) => a - b);
  const usual = heights[heights.length >> 1] || 14;
  const added = [];
  for (const box of boxes) {
    if (signal?.aborted) break;
    const h = box.y1 - box.y0 + 1, w = box.x1 - box.x0 + 1, scale = Math.max(2, Math.min(5, 34 / h)), pad = 4;
    // Contrast to the local surface: dark lettering on white in every theme.
    const plain = document.createElement('canvas'); plain.width = w + pad * 2; plain.height = h + pad * 2;
    const pc = plain.getContext('2d'), image = pc.createImageData(plain.width, plain.height);
    image.data.fill(255);
    let peak = 1;
    for (let y = box.y0; y <= box.y1; y++) for (let x = box.x0; x <= box.x1; x++) peak = Math.max(peak, traced.contrast[y * W + x] || 0);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const qx = box.x0 + x, qy = box.y0 + y;
      if (qx < 0 || qy < 0 || qx >= W || qy >= H) continue;
      const v = 255 - Math.min(255, traced.contrast[qy * W + qx] / peak * 255), p = ((y + pad) * plain.width + x + pad) * 4;
      image.data[p] = v; image.data[p + 1] = v; image.data[p + 2] = v;
    }
    pc.putImageData(image, 0, 0);
    const crop = scaledCanvas(plain, Math.round(plain.width * scale), Math.round(plain.height * scale));
    let result;
    try { result = await ocr(crop, { pageSegMode: '7', signal }); } catch (error) {
      if (error?.name === 'AbortError') throw error;
      continue;
    }
    const line = (result.lines || []).filter(l => l.text?.trim()).sort((a, b) => b.text.length - a.text.length)[0];
    if (!line) continue;
    const text = repairTerms(line.text.trim().replace(/^[^\p{L}\p{N}([]+|[^\p{L}\p{N})\].!?]+$/gu, '').trim());
    const count = (text.match(/[\p{L}\p{N}]/gu) || []).length;
    if (count < 2 || (line.conf ?? 0) < (h > usual * 1.7 ? 90 : count <= 4 ? 78 : 50) || textPlausibility(text) < 0.5) continue;
    const label = { text, conf: line.conf, source: 'route-caption', x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1, lineH: h };
    label.emPx = measureTextEm(px, W, H, label, text);
    if (h > usual * 1.7) {
      // The find also covers a crossing stroke; the caption is one line high.
      const middle = (box.y0 + box.y1) / 2;
      label.y0 = middle - usual * 0.6; label.y1 = middle + usual * 0.6; label.lineH = usual; label.emPx = null;
    }
    texts.push(label); added.push(label);
  }
  return added;
}

/**
 * People in C4 and use case diagrams: a circle standing on a captioned box.
 * The circle becomes a shape of its own, and connectors that end beside the
 * whole figure belong to the box.
 */
function attachHeads(shapes, px, W, H, bg) {
  const near = (x, y, c, limit) => {
    if (x < 0 || y < 0 || x >= W || y >= H) return false;
    const p = (Math.round(y) * W + Math.round(x)) * 4;
    return p >= 0 && p < px.length && (Math.abs(px[p] - c[0]) + Math.abs(px[p + 1] - c[1]) + Math.abs(px[p + 2] - c[2])) / 3 < limit;
  };
  const rgb = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  for (const body of shapes.slice()) {
    if (body.kind !== 'rect' || body.peeled || body.head || !(body.labels || []).length || body.w < 40 || body.h < 26 || body.w > W * 0.4) continue;
    const filled = body.fillHex?.[0] === '#' && hexDistToRgb(body.fillHex, bg) > 30;
    if (!filled && body.strokeHex?.[0] !== '#') continue;
    const tone = rgb(filled ? body.fillHex : body.strokeHex), cx = (body.x0 + body.x1) / 2;
    // Pale fills are close to the page colour: the tolerance has to stay below that distance.
    const apart = hexDistToRgb(rgbHex(...tone), bg), slack = Math.min(filled ? 40 : 60, apart * 0.4);
    if (apart < 36) continue;
    let best = null;
    const most = Math.min(body.w * 0.42, body.y0 * 0.8);
    for (let r = Math.max(7, body.w * 0.1); r <= most; r += 0.5) for (let lift = 0.55; lift <= 1.06; lift += 0.05) {
      const cy = body.y0 - r * lift;
      let hit = 0, n = 0, inside = 0;
      for (let k = 0; k < 40; k++) {
        const a = k / 40 * Math.PI * 2, dx = Math.cos(a), dy = Math.sin(a);
        if (cy + dy * r > body.y0 - 3) continue;
        n++;
        const edge = filled ? near(cx + dx * (r - 2), cy + dy * (r - 2), tone, slack) : [-1, 0, 1].some(d => near(cx + dx * (r + d), cy + dy * (r + d), tone, slack));
        if (edge && near(cx + dx * (r + 5), cy + dy * (r + 5), bg, 24)) hit++;
        if (!filled && near(cx + dx * (r - 5), cy + dy * (r - 5), tone, slack)) inside++;
      }
      if (n < 20 || hit < n * 0.9 || inside > n * 0.2) continue;
      if (!best || hit / n > best.score + 0.02 || (hit / n >= best.score - 0.02 && Math.abs(lift - 0.8) < Math.abs(best.lift - 0.8))) best = { r, cy, lift, score: hit / n };
    }
    if (!best) continue;
    const { r, cy } = best, box = { x0: cx - r, y0: cy - r, x1: cx + r, y1: cy + r };
    for (let i = shapes.length - 1; i >= 0; i--) {
      const s = shapes[i];
      if (s === body || s.w * s.h > body.w * body.h || s.peeled) continue;
      const mx = (s.x0 + s.x1) / 2, my = (s.y0 + s.y1) / 2;
      if (mx > box.x0 && mx < box.x1 && my > box.y0 && my < body.y0 + 3 && !(s.labels || []).length) shapes.splice(i, 1);
    }
    const head = { x0: Math.round(box.x0), y0: Math.round(box.y0), x1: Math.round(box.x1), y1: Math.round(box.y1), kind: 'ellipse', head: body,
      hollow: !filled, probed: true, peeled: 'head', fillHex: body.fillHex, strokeHex: body.strokeHex, strokeWidth: body.strokeWidth,
      fillSample: null, strokeSample: null, isInside: null, cellId: uid('v'), labels: [], cornerR: 0 };
    head.w = head.x1 - head.x0 + 1; head.h = head.y1 - head.y0 + 1;
    const figure = { x0: Math.min(body.x0, head.x0), y0: head.y0, x1: Math.max(body.x1, head.x1), y1: body.y1 };
    if (body.fillHex === 'none') body.fillHex = rgbHex(bg[0], bg[1], bg[2]); // covers the lower part of the circle
    body.nodeBox = figure; body.nodeParts = [{ ...body, nodeParts: null, nodeBox: null }, { ...figure, kind: 'rect', loose: true }];
    shapes.push(head);
  }
}

/**
 * A traced outline takes docked connectors along as thin spikes and the
 * letters of its caption as holes. Both go: the caption is written anew.
 */
function trimContour(shape, texts) {
  const paths = shape.contourPaths;
  if (!paths?.length) return;
  const w = Math.ceil(shape.w) + 2, h = Math.ceil(shape.h) + 2;
  const canvas = document.createElement('canvas'); canvas.width = w; canvas.height = h;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  const outer = paths.slice().sort((a, b) => Math.abs(signedPathArea(b)) - Math.abs(signedPathArea(a)))[0];
  context.beginPath(); outer.forEach((p, i) => (i ? context.lineTo(p.x, p.y) : context.moveTo(p.x, p.y))); context.fill();
  const data = context.getImageData(0, 0, w, h).data;
  const rows = new Array(h).fill(0), columns = new Array(w).fill(0);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (data[(y * w + x) * 4 + 3] > 127) { rows[y]++; columns[x]++; }
  const range = list => {
    const least = Math.max(6, Math.max(...list) * 0.1);
    let a = 0, b = list.length - 1;
    while (a < b && list[a] < least) a++;
    while (b > a && list[b] < least) b--;
    return [a, b];
  };
  const [y0, y1] = range(rows), [x0, x1] = range(columns);
  const boxes = texts.filter(t => (t.conf ?? 100) >= 60 && t.x0 >= shape.x0 && t.x1 <= shape.x1 && t.y0 >= shape.y0 && t.y1 <= shape.y1).map(t => ({ x0: t.x0 - shape.x0 - 4, y0: t.y0 - shape.y0 - 6, x1: t.x1 - shape.x0 + 4, y1: t.y1 - shape.y0 + 6 }));
  const kept = paths.filter(path => path === outer || !boxes.some(b => path.every(p => p.x >= b.x0 && p.x <= b.x1 && p.y >= b.y0 && p.y <= b.y1)));
  if (kept.length === paths.length && y0 <= 3 && x0 <= 3 && y1 >= shape.h - 4 && x1 >= shape.w - 4) return;
  shape.contourPaths = kept.map(path => path.map(p => ({ x: Math.max(0, Math.min(x1 - x0, p.x - x0)), y: Math.max(0, Math.min(y1 - y0, p.y - y0)) })));
  shape.x1 = shape.x0 + x1; shape.y1 = shape.y0 + y1; shape.x0 += x0; shape.y0 += y0;
  shape.w = shape.x1 - shape.x0 + 1; shape.h = shape.y1 - shape.y0 + 1;
}

/**
 * A node carries one caption. A surface whose readings lie scattered in
 * several places is a container, or a pocket between connectors: its texts
 * stand on their own.
 */
function releaseScatteredLabels(shapes, texts, area) {
  for (const shape of shapes) {
    const labels = shape.labels || [];
    if (labels.length < 3 || shape.w * shape.h < area * 0.02) continue;
    const groups = [];
    for (const t of labels.slice().sort((a, b) => a.y0 - b.y0)) {
      const h = Math.max(6, t.lineH || t.y1 - t.y0);
      const near = groups.filter(g => t.x0 - g.x1 <= h * 1.6 && g.x0 - t.x1 <= h * 1.6 && t.y0 - g.y1 <= h * 2.4 && g.y0 - t.y1 <= h * 2.4);
      const box = { x0: t.x0, y0: t.y0, x1: t.x1, y1: t.y1 };
      for (const g of near) {
        box.x0 = Math.min(box.x0, g.x0); box.y0 = Math.min(box.y0, g.y0); box.x1 = Math.max(box.x1, g.x1); box.y1 = Math.max(box.y1, g.y1);
        groups.splice(groups.indexOf(g), 1);
      }
      groups.push(box);
    }
    if (groups.length < 3) continue;
    texts.push(...labels);
    shape.labels = [];
  }
}

/**
 * A connector that runs across a title bar cuts it in two. Both parts are one
 * bar again when the line goes on above and below it.
 */
function joinCutBars(shapes, px, W, H) {
  const differs = (x, y, x2) => {
    const i = (y * W + x) * 4, j = (y * W + x2) * 4;
    return (Math.abs(px[i] - px[j]) + Math.abs(px[i + 1] - px[j + 1]) + Math.abs(px[i + 2] - px[j + 2])) / 3 > 30;
  };
  // The line leaves the bar on both sides, unlike the rule between two cells.
  const runsOn = (x, from, step) => {
    if (x < 10 || x + 10 >= W || from + step * 14 < 0 || from + step * 14 >= H) return false;
    for (let t = 5; t <= 14; t++) {
      const y = from + step * t;
      if (![-2, -1, 0, 1, 2].some(d => differs(x + d, y, x - 9) && differs(x + d, y, x + 9))) return false;
    }
    return true;
  };
  for (const a of shapes.slice()) for (const b of shapes.slice()) {
    if (a === b || a.kind !== 'rect' || b.kind !== 'rect' || a.peeled || b.peeled || !shapes.includes(a) || !shapes.includes(b)) continue;
    if (Math.abs(b.x0 - a.x1) > 6 || Math.abs(a.y0 - b.y0) > 2 || Math.abs(a.y1 - b.y1) > 2 || a.w + b.w < a.h * 5) continue;
    if (a.fillHex?.[0] !== '#' || b.fillHex?.[0] !== '#' || hexDistToHex(a.fillHex, b.fillHex) > 6) continue;
    const x = Math.round((a.x1 + b.x0) / 2);
    if (!runsOn(x, Math.round(a.y0), -1) || !runsOn(x, Math.round(a.y1), 1)) continue;
    a.x1 = Math.max(a.x1, b.x1); a.w = a.x1 - a.x0 + 1;
    a.labels = [...(a.labels || []), ...(b.labels || [])];
    shapes.splice(shapes.indexOf(b), 1);
  }
}

/**
 * Captions of connectors often clear their ground with a small pale patch.
 * Such a patch hugs its text, has no outline and a stroke arrives on two
 * opposite sides: it is lettering, not a node.
 */
function releaseCaptionChips(shapes, texts, px, W, H, bg) {
  const same = (a, b) => (Math.abs(px[a * 4] - px[b * 4]) + Math.abs(px[a * 4 + 1] - px[b * 4 + 1]) + Math.abs(px[a * 4 + 2] - px[b * 4 + 2])) / 3;
  // The letters may have lent the ground its line colour: is there a line along the top or the bottom?
  const hasRule = s => [s.y0, s.y1].some(edge => [-1, 0, 1].some(d => {
    const y = Math.round(edge) + d;
    if (y < 0 || y >= H) return false;
    let hits = 0, all = 0;
    for (let x = Math.max(0, Math.round(s.x0) + 2); x < Math.min(W, s.x1 - 1); x++, all++) if (hexDistToRgb(s.strokeHex, px.subarray((y * W + x) * 4, (y * W + x) * 4 + 3)) < 60) hits++;
    return all > 0 && hits > all * 0.6;
  }));
  // Read together with the line that runs through it, the ground looks wider.
  const withoutLine = s => {
    if (!/^#/.test(s.fillHex || '') || s.h > 40 || s.w < s.h * 2) return s;
    const full = x => {
      let on = 0;
      for (let y = Math.ceil(s.y0); y <= s.y1; y++) if (hexDistToRgb(s.fillHex, px.subarray((y * W + x) * 4, (y * W + x) * 4 + 3)) < 8) on++;
      return on >= (s.y1 - s.y0) * 0.55;
    };
    let x0 = Math.max(0, Math.ceil(s.x0)), x1 = Math.min(W - 1, Math.floor(s.x1));
    while (x0 < x1 && !(full(x0) && full(x0 + 1))) x0++;
    while (x1 > x0 && !(full(x1) && full(x1 - 1))) x1--;
    return x1 - x0 > s.h && x1 - x0 < s.w - 6 ? { ...s, x0, x1, w: x1 - x0 + 1 } : s;
  };
  for (let i = shapes.length - 1; i >= 0; i--) {
    const s = withoutLine(shapes[i]);
    // A caption as wide as its ground was read as loose text on top of it.
    const own = s.labels?.length ? s.labels : texts.filter(t => (t.x0 + t.x1) / 2 > s.x0 && (t.x0 + t.x1) / 2 < s.x1 && (t.y0 + t.y1) / 2 > s.y0 && (t.y0 + t.y1) / 2 < s.y1);
    if (own.length !== 1 || s.fillHex?.[0] !== '#' || hexDistToRgb(s.fillHex, bg) > 45) continue;
    const t = own[0], lineH = Math.max(7, t.lineH || t.y1 - t.y0);
    if (s.h > lineH * 2.4 || s.w > (t.x1 - t.x0) + lineH * 2.6 || s.w * s.h > W * H * 0.01) continue;
    if (s.strokeHex?.[0] === '#' && hexDistToHex(s.strokeHex, s.fillHex) > 26 && (own === s.labels || hasRule(s))) continue;
    const arrives = (horizontal, sign) => {
      const from = horizontal ? s.y0 : s.x0, to = horizontal ? s.y1 : s.x1;
      for (const d of [4, 6, 8]) {
        let hits = 0;
        const place = k => { const x = horizontal ? (sign > 0 ? s.x1 + d : s.x0 - d) : k, y = horizontal ? k : (sign > 0 ? s.y1 + d : s.y0 - d); return x < 0 || y < 0 || x >= W || y >= H ? -1 : y * W + x; };
        const ref = place(from);
        if (ref < 0) return false;
        for (let k = from; k <= to; k++) if (place(k) >= 0 && same(place(k), ref) > 30) hits++;
        if (hits < 1 || hits > (to - from) * 0.6) return false;
      }
      return true;
    };
    if (!((arrives(true, 1) && arrives(true, -1)) || (arrives(false, 1) && arrives(false, -1)))) continue;
    t.chipHex = s.fillHex;
    if (!texts.includes(t)) texts.push(t);
    shapes.splice(i, 1);
  }
}

/** PNG of a pictogram in source resolution; everything around it is transparent. */
function symbolImage(sourceCanvas, symbol, scale) {
  const x0 = Math.max(0, Math.floor(symbol.x0 / scale)), y0 = Math.max(0, Math.floor(symbol.y0 / scale));
  const w = Math.min(sourceCanvas.width - x0, Math.ceil((symbol.x1 + 1) / scale) - x0), h = Math.min(sourceCanvas.height - y0, Math.ceil((symbol.y1 + 1) / scale) - y0);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, w); canvas.height = Math.max(1, h);
  const context = canvas.getContext('2d');
  context.drawImage(sourceCanvas, x0, y0, w, h, 0, 0, w, h);
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  for (let y = 0; y < canvas.height; y++) for (let x = 0; x < canvas.width; x++) {
    if (!insideSymbol(symbol, Math.floor((x0 + x + 0.5) * scale), Math.floor((y0 + y + 0.5) * scale))) image.data[(y * canvas.width + x) * 4 + 3] = 0;
  }
  context.putImageData(image, 0, 0);
  return canvas.toDataURL('image/png');
}

/**
 * Puts pictograms, dashed frames and dotted ellipses back into the scene.
 * Pictograms take the caption below (or right above) them; captions of frames
 * are returned as `titles`, marks painted onto connectors as `overlays`.
 */
function insertPeeled(peeled, shapes, texts, { px, W, H }) {
  const base = box => ({ x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1, w: box.x1 - box.x0 + 1, h: box.y1 - box.y0 + 1,
    hollow: true, probed: true, fillHex: 'none', fillSample: null, strokeSample: null, isInside: null, cellId: uid('v'), labels: [], cornerR: 0 });
  const added = [], overlays = [];
  const overlap = (a, b) => Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) + 1) * Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 1);
  const drop = i => { texts.push(...(shapes[i].labels || [])); shapes.splice(i, 1); };
  for (const [list, peel] of [[peeled.frames, 'frame'], [peeled.ellipses, 'ellipse']]) for (const item of list) {
    // Scraps of the same outline that the shape analysis still produced.
    for (let i = shapes.length - 1; i >= 0; i--) if (bboxIoU(shapes[i], item) > 0.8) drop(i);
    const shape = { ...base(item), kind: peel === 'ellipse' ? 'ellipse' : 'rect', peeled: peel, strokeHex: item.color ? rgbHex(...item.color) : 'none',
      strokeWidth: item.thickness >= 5 ? 2 : 1, dash: item.dash, gap: item.gap, solid: !!item.solid, cornerR: item.radius || 0 };
    if (item.fill) { shape.fillHex = rgbHex(...item.fill); shape.hollow = false; }
    if (peel === 'ellipse') for (let i = texts.length - 1; i >= 0; i--) {
      const t = texts[i], x = (t.x0 + t.x1) / 2, y = (t.y0 + t.y1) / 2;
      if (x > item.x0 && x < item.x1 && y > item.y0 && y < item.y1) { shape.labels.push(t); texts.splice(i, 1); }
    }
    added.push(shape);
  }
  const symbols = peeled.symbols.map(symbol => ({ ...base(symbol), kind: 'image', peeled: 'symbol', strokeHex: 'none', symbol }));
  for (const shape of symbols) {
    for (let i = shapes.length - 1; i >= 0; i--) if (overlap(shapes[i], shape) >= shapes[i].w * shapes[i].h * 0.6) drop(i);
  }
  // Readings of the drawing itself, and lone letters beside it, are noise.
  for (let i = texts.length - 1; i >= 0; i--) {
    const t = texts[i], a = Math.max(1, (t.x1 - t.x0 + 1) * (t.y1 - t.y0 + 1));
    if (symbols.some(s => overlap(t, s) >= a * 0.55)) texts.splice(i, 1);
  }
  const ink = new Map(texts.map(t => [t, textColors(px, W, H, t)?.ink || null]));
  const alike = (a, b) => !ink.get(a) || !ink.get(b) || meanAbsRgb(ink.get(a), ink.get(b)) < 60;
  const lineH = t => Math.max(6, t.lineH || t.y1 - t.y0);
  const separated = (y0, y1, x) => peeled.frames.some(f => x > f.x0 && x < f.x1 && [f.y0, f.y1].some(y => y > y0 && y < y1));
  const claims = [];
  for (const shape of symbols) if (!shape.symbol.overlay) for (const t of texts) {
    const cx = (shape.x0 + shape.x1) / 2, tx = (t.x0 + t.x1) / 2, h = lineH(t);
    if (Math.abs(tx - cx) > Math.max(h * 0.9, Math.min(shape.w, t.x1 - t.x0) * 0.3)) continue;
    const below = t.y0 - shape.y1, above = shape.y0 - t.y1;
    if (below > -4 && below <= Math.max(h * 1.5, shape.h * 0.45) && !separated(shape.y1, t.y0, cx)) claims.push({ shape, t, side: 'below', cost: below });
    else if (above > -4 && above <= h * 0.9 && !separated(t.y1, shape.y0, cx)) claims.push({ shape, t, side: 'above', cost: 40 + above });
  }
  claims.sort((a, b) => a.cost - b.cost);
  const taken = new Set();
  for (const { shape, t, side } of claims) {
    if (shape.labels.length || taken.has(t)) continue;
    shape.labels.push(t); shape.captionSide = side; taken.add(t);
    shape.captionGap = side === 'below' ? t.y0 - shape.y1 : 0;
    if (side !== 'below') continue;
    for (let last = t; last;) {
      const next = texts.find(o => !taken.has(o) && o.y0 - last.y1 > -lineH(last) * 0.4 && o.y0 - last.y1 <= lineH(last) * 0.75
        && Math.abs((o.x0 + o.x1) / 2 - (t.x0 + t.x1) / 2) <= Math.max(lineH(t), (t.x1 - t.x0) * 0.2) && alike(o, t)
        && lineH(o) < lineH(t) * 1.6 && !separated(last.y1 - 2, o.y0 + 2, (o.x0 + o.x1) / 2));
      if (next) { shape.labels.push(next); taken.add(next); }
      last = shape.labels.length < 4 ? next : null;
    }
  }
  for (let i = texts.length - 1; i >= 0; i--) if (taken.has(texts[i])) texts.splice(i, 1);
  for (const shape of symbols) {
    if (shape.symbol.overlay) {
      overlays.push({ text: '', x0: shape.x0, y0: shape.y0, x1: shape.x1, y1: shape.y1, lineH: shape.h });
      continue;
    }
    const parts = [{ x0: shape.x0, y0: shape.y0, x1: shape.x1, y1: shape.y1 }, ...shape.labels.map(t => ({ x0: t.x0, y0: t.y0, x1: t.x1, y1: t.y1 }))];
    shape.nodeParts = parts.map(part => ({ ...part, kind: 'rect' }));
    shape.nodeBox = { x0: Math.min(...parts.map(q => q.x0)), y0: Math.min(...parts.map(q => q.y0)), x1: Math.max(...parts.map(q => q.x1)), y1: Math.max(...parts.map(q => q.y1)) };
    if (shape.labels.length) shape.fontColor = estimateInkColor(px, W, H, shape.labels[0]);
  }
  added.push(...symbols);
  // Texts along the outline of a frame are its title, never a connector caption.
  const isTitle = t => peeled.frames.some(f => {
    const h = lineH(t);
    return t.x0 >= f.x0 - h * 2 && t.x1 <= f.x1 + h * 2
      && [f.y0, f.y1].some(y => Math.min(Math.abs(t.y1 - y), Math.abs(t.y0 - y)) <= h * 1.7);
  });
  // A text inside a frame, closest to that frame's own top or bottom edge, is
  // its title. Several texts side by side are captions of what stands there.
  const frames = added.filter(s => s.peeled === 'frame'), found = new Map();
  for (const t of texts) {
    const h = lineH(t);
    let best = null;
    for (const f of frames) for (const [y, side] of [[f.y0, 1], [f.y1, -1]]) {
      if (t.x0 < f.x0 - h || t.x1 > f.x1 + h) continue;
      const inner = side > 0 ? t.y0 - y : y - t.y1, outer = side > 0 ? y - t.y1 : t.y0 - y;
      for (const [d, inside] of [[inner, true], [outer, false]]) if (d > -h * 0.4 && d < h * (inside ? 2 : 1.4) && (!best || d < best.d)) best = { d, f, inside, side };
    }
    if (!best?.inside || !/\p{L}{2}/u.test(t.text) || (t.conf ?? 100) < 50) continue;
    const key = best.f;
    if (!found.has(key)) found.set(key, []);
    found.get(key).push(t);
  }
  for (const [frame, list] of found) {
    const column = list.every(t => Math.min(t.x1, list[0].x1) - Math.max(t.x0, list[0].x0) > 0);
    if (list.length > 2 || !column) continue;
    // Close to a pictogram it is that pictogram's caption, even beside it.
    if (list.some(t => symbols.some(s => Math.max(s.x0 - t.x1, t.x0 - s.x1, s.y0 - t.y1, t.y0 - s.y1) < lineH(t) * 0.8))) continue;
    frame.labels.push(...list);
    for (const t of list) texts.splice(texts.indexOf(t), 1);
  }
  shapes.push(...added);
  shapes.sort((a, b) => b.w * b.h - a.w * a.h);
  return { isTitle, overlays, symbols };
}

/** Lanes and boundaries that only the traced strokes reveal become containers. */
function addTracedFrames(result, shapes, texts, { px, W, H, bg }) {
  let added = 0;
  for (const frame of result.frames) {
    const box = { x0: frame.x0, y0: frame.y0, x1: frame.x1, y1: frame.y1 };
    if (shapes.some(s => bboxIoU(s, box) >= 0.75)) continue;
    const inside = shapes.filter(s => s.x0 >= box.x0 && s.x1 <= box.x1 && s.y0 >= box.y0 && s.y1 <= box.y1);
    if (!inside.some(s => (s.labels || []).length)) continue;
    // Lanes rarely cut through nodes; a rectangle of connectors does.
    if (shapes.some(s => (s.labels || []).length && !inside.includes(s) && s.x1 > box.x0 && s.x0 < box.x1
      && ((s.y0 < box.y0 - 4 && s.y1 > box.y0 + 4) || (s.y0 < box.y1 - 4 && s.y1 > box.y1 + 4)))) continue;
    const samples = [];
    for (let k = 1; k < 40; k++) {
      samples.push((box.y0 + 5) * W + Math.round(box.x0 + (box.x1 - box.x0) * k / 40));
      samples.push((box.y1 - 5) * W + Math.round(box.x0 + (box.x1 - box.x0) * k / 40));
    }
    const fill = medianColor(samples.filter(i => i >= 0 && i < W * H), px);
    const labels = texts.filter(t => t.text && t.x0 >= box.x0 && t.x1 <= box.x1 && t.y0 >= box.y0 - 2
      && t.y1 <= box.y0 + Math.max(34, (box.y1 - box.y0) * 0.16) && t.x0 <= box.x0 + 40
      && !inside.some(s => (t.x0 + t.x1) / 2 >= s.x0 && (t.x0 + t.x1) / 2 <= s.x1 && (t.y0 + t.y1) / 2 >= s.y0 && (t.y0 + t.y1) / 2 <= s.y1));
    shapes.push({
      ...box, w: box.x1 - box.x0 + 1, h: box.y1 - box.y0 + 1, kind: 'rect', hollow: true, probed: true, tracedFrame: true,
      fillHex: hexDistToRgb(fill, bg) > 2 ? fill : 'none', strokeHex: rgbHex(...result.strokeOf(frame.stroke)),
      strokeWidth: Math.max(1, frame.stroke.thickness), dashedFrame: !!frame.dashed,
      fillSample: null, strokeSample: null, isInside: null, cellId: uid('v'), labels,
    });
    added++;
  }
  if (added) shapes.sort((a, b) => b.w * b.h - a.w * a.h);
  return added;
}

/**
 * Trace connectors between the recognised shapes. Shapes that are only the
 * background enclosed by a ring of connectors are detected here: when traced
 * relations explain their outline they are removed from `shapes`.
 */
function traceDiagramConnectors({ released = null, px, W, H, fg, shapes, texts, labelContainers, bg, inkThreshold = 26 }) {
  const contains = (parent, child) => child !== parent && child.w * child.h < parent.w * parent.h * 0.6
    && child.x0 >= parent.x0 - 2 && child.x1 <= parent.x1 + 2 && child.y0 >= parent.y0 - 2 && child.y1 <= parent.y1 + 2;
  const models = new Map();
  const model = shape => {
    if (!models.has(shape)) {
      // Any curve inside a filled body is "supported" by its fill, so only
      // hollow shapes that were not probed may be reinterpreted here.
      const kind = shape.peeled ? (shape.kind === 'ellipse' ? 'ellipse' : 'rect') : shape.kind === 'contour' ? 'rect' : shape.probed || !shape.hollow ? shape.kind : bandOutlineModel(shape, fg, W, H);
      models.set(shape, kind === shape.kind ? shape : { ...shape, kind, cornerR: kind === 'rect' ? shape.cornerR : 0 });
    }
    return models.get(shape);
  };
  // The title bar of a frame belongs to the frame: connectors run across it.
  const isTitleBar = shape => shape.w > shape.h * 3 && shapes.some(frame => frame !== shape && frame.h > shape.h * 3
    && (Math.abs(frame.y0 - shape.y0) <= 4 || Math.abs(frame.y0 - shape.y1) <= 4)
    && shape.x0 >= frame.x0 - 4 && shape.x1 <= frame.x1 + 4 && (Math.abs(frame.x0 - shape.x0) <= 4 || Math.abs(frame.x1 - shape.x1) <= 4)
    && (frame.peeled === 'frame' || shapes.some(child => contains(frame, child) && child !== shape && child.h > shape.h)));
  const isContainer = shape => {
    if (shape.peeled === 'frame') return true;
    if (shape.peeled || shape.nodeParts) return false;
    if (shape.dashedFrame || shape.tracedFrame || shape.rebuiltContainer || labelContainers.has(shape)) return true;
    const children = shapes.filter(child => contains(shape, child));
    return children.filter(child => (child.labels || []).length).length >= 1 || children.length >= 3;
  };
  // Page background enclosed by connectors looks like a white node. Only a
  // caption plus a matching interior profile proves a node up front.
  const letters = shape => (shape.labels || []).reduce((n, t) => n + (t.text.match(/[\p{L}\p{N}]/gu) || []).length, 0);
  const surroundings = shape => shapes.filter(o => contains(o, shape) && o.fillHex?.[0] === '#')
    .sort((a, b) => a.w * a.h - b.w * b.h)[0]?.fillHex;
  const doubtful = shape => !shape.peeled && !shape.dashedFrame && !(shape.probed && (letters(shape) > 2 || shape.lettering))
    && (shape.fillHex === 'none' || (shape.fillHex?.[0] === '#' && (hexDistToRgb(shape.fillHex, bg) < (shape.hollow ? 14 : 4)
      || (!letters(shape) && surroundings(shape) && hexDistToHex(shape.fillHex, surroundings(shape)) < (shape.hollow ? 14 : 4)))));
  // A frame drawn around nodes never runs through them; an outline that does
  // was pieced together from connectors.
  for (let i = shapes.length - 1; i >= 0; i--) {
    const frame = shapes[i];
    if (!frame.dashedFrame && !frame.rebuiltContainer) continue;
    let through = 0;
    for (let k = 0; k < 60; k++) {
      const u = (k + 0.5) / 60;
      for (const [x, y] of [[frame.x0 + frame.w * u, frame.y0], [frame.x0 + frame.w * u, frame.y1],
        [frame.x0, frame.y0 + frame.h * u], [frame.x1, frame.y0 + frame.h * u]]) {
        if (shapes.some(o => o !== frame && !o.dashedFrame && !o.rebuiltContainer && letters(o) > 2 && o.w * o.h < frame.w * frame.h * 0.5
          && x > o.x0 + 4 && x < o.x1 - 4 && y > o.y0 + 4 && y < o.y1 - 4)) through++;
      }
    }
    if (through >= 12) { for (const label of frame.labels || []) released?.(label); shapes.splice(i, 1); }
  }
  // A short thick arrow (shaft fused with its head) is closed and filled like
  // a flat node but far thinner than any captioned one.
  const captioned = shapes.filter(shape => (shape.labels || []).length).map(shape => Math.min(shape.w, shape.h)).sort((a, b) => a - b);
  const thin = captioned.length ? Math.min(18, captioned[captioned.length >> 1] * 0.55) : 12;
  for (let i = shapes.length - 1; i >= 0; i--) {
    const shape = shapes[i];
    if (!shape.peeled && !(shape.labels || []).length && !shape.dashedFrame && !shape.rebuiltContainer && shape.kind !== 'cylinder'
        && Math.min(shape.w, shape.h) <= thin && captioned.length >= 2
        && !shapes.some(o => o !== shape && !o.dashedFrame && o.peeled !== 'frame' && contains(o, shape))) shapes.splice(i, 1);
  }
  // Lettering proves a node only when it is the node's own, not a nested one's.
  for (const shape of shapes) {
    if (shape.lettering && shapes.some(o => o !== shape && letters(o) > 1 && o.w * o.h < shape.w * shape.h * 0.9
      && Math.min(o.x1, shape.x1) - Math.max(o.x0, shape.x0) > 6 && Math.min(o.y1, shape.y1) - Math.max(o.y0, shape.y0) > 6)) shape.lettering = false;
  }
  let suspects = new Set(shapes.filter(doubtful));
  let result = null;
  let framesAdded = false;
  for (let pass = 0; pass < 3; pass++) {
    const list = shapes.map(shape => ({ x0: shape.x0, y0: shape.y0, x1: shape.x1, y1: shape.y1, ...(shape.nodeBox || {}), erased: (!!shape.peeled && !shape.symbol?.overlay && shape.peeled !== 'head') || !!shape.nodeParts, inner: shape.peeled === 'ellipse',
      container: !!shape.symbol?.overlay || shape.peeled === 'head' || shape.peeled === 'ellipse' || suspects.has(shape) || isContainer(shape) || isTitleBar(shape), suspect: suspects.has(shape) }));
    result = traceConnectors({
      px, W, H, inkThreshold, texts: texts.filter(t => (!t.text || (t.text.match(/[\p{L}\p{N}]/gu) || []).length > 2 || (t.conf ?? 100) >= 80)
        && !shapes.some((s, i) => !list[i].container
        && t.x0 >= s.x0 && t.x1 <= s.x1 && t.y0 >= s.y0 && t.y1 <= s.y1)),
      shapes: list,
      // A suspect must not swallow the strokes along its own outline.
      distance: (i, x, y) => (list[i].suspect || shapes[i].symbol?.overlay || shapes[i].peeled === 'head' ? 1e6 : shapes[i].nodeParts
        ? Math.min(...shapes[i].nodeParts.map(part => shapeSignedDistance(part, x, y))) : shapeSignedDistance(model(shapes[i]), x, y)),
    });
    result.shapes = shapes.slice();
    if (!suspects.size) {
      if (framesAdded) break;
      framesAdded = true;
      if (!addTracedFrames(result, shapes, texts, { px, W, H, bg })) break;
      continue; // connectors end at frames differently: trace once more
    }
    // A loop from a title bar back to it is the frame below the bar.
    const bars = shapes.map(isTitleBar);
    const relations = result.lines.filter(line => (line.startShape !== null || line.endShape !== null) && !(line.startShape === line.endShape && bars[line.startShape]));
    const real = new Set();
    for (const shape of suspects) {
      let on = 0, n = 0;
      for (let k = 0; k < 20; k++) {
        const u = (k + 0.5) / 20;
        for (const p of [{ x: shape.x0 + shape.w * u, y: shape.y0 }, { x: shape.x0 + shape.w * u, y: shape.y1 },
          { x: shape.x0, y: shape.y0 + shape.h * u }, { x: shape.x1, y: shape.y0 + shape.h * u }]) {
          n++;
          // Explained by a relation, or by the outline of a neighbouring node.
          if (relations.some(line => pointRouteDist(p.x, p.y, line.route) <= 5)
            || shapes.some(o => o !== shape && !suspects.has(o) && letters(o) > 1 && !isContainer(o)
              && Math.abs(shapeSignedDistance(model(o), p.x, p.y)) <= 4)) on++;
        }
      }
      // A real node owns a closed outline of its own; the bounding box of a
      // pocket between connectors runs through empty space.
      let inked = 0, points = 0;
      const outline = model(shape);
      for (let k = 0; k < 64; k++) {
        const angle = (k + 0.5) / 64 * Math.PI * 2, reach = Math.hypot(shape.w, shape.h);
        let lo = 0, hi = reach;
        const cx = (shape.x0 + shape.x1 + 1) / 2, cy = (shape.y0 + shape.y1 + 1) / 2;
        for (let step = 0; step < 14; step++) {
          const mid = (lo + hi) / 2;
          if (shapeSignedDistance(outline, cx + Math.cos(angle) * mid, cy + Math.sin(angle) * mid) < -1) lo = mid; else hi = mid;
        }
        const x = Math.round(cx + Math.cos(angle) * lo), y = Math.round(cy + Math.sin(angle) * lo);
        points++;
        for (let j = 0; j < 25; j++) {
          const qx = x + (j % 5) - 2, qy = y + ((j / 5) | 0) - 2;
          if (qx >= 0 && qy >= 0 && qx < W && qy < H && result.ink[qy * W + qx]) { inked++; break; }
        }
      }
      // Boundaries around nodes are often dashed or dotted.
      if (inked >= points * (isContainer(shape) ? 0.5 : 0.82) && on < n * 0.6) real.add(shape);
    }
    for (let i = shapes.length - 1; i >= 0; i--) {
      if (!suspects.has(shapes[i]) || real.has(shapes[i])) continue;
      // Its captions belong to whatever really stands there.
      for (const label of shapes[i].labels || []) released?.(label);
      shapes.splice(i, 1);
    }
    suspects = new Set();
  }
  const lines = [];
  // Arrow wings and marker outlines traced on their own: short strokes that
  // stay beside the end of a complete relation.
  const tips = result.lines.filter(line => line.startShape !== null && line.endShape !== null)
    .flatMap(line => [line.route[0], line.route.at(-1)].map(p => ({ ...p, reach: Math.max(26, line.thickness * 12) })));
  const isWing = line => line.length < Math.max(60, line.thickness * 20) && line.route.every(p => tips.some(t => Math.hypot(t.x - p.x, t.y - p.y) <= t.reach));
  for (const line of result.lines) {
    const startShape = line.startShape === null ? null : result.shapes[line.startShape];
    const endShape = line.endShape === null ? null : result.shapes[line.endShape];
    if (!startShape && !endShape && (line.length < (line.dashed ? 80 : 45) || (!line.dashed && line.support < 0.92))) continue;
    if (startShape && startShape === endShape && line.length < 60) continue;
    if (!line.dashed && line.support < 0.62) continue;
    // Between two frames, or from a frame into nowhere, runs a border, not a relation.
    const framed = [startShape, endShape].filter(shape => shape && (shape.tracedFrame || shape.dashedFrame));
    if (startShape?.peeled === 'frame' && endShape?.peeled === 'frame' && line.length < 70) continue;
    if (framed.length === 2 || (framed.length === 1 && !(startShape && endShape))) continue;
    // Pieces of one node (compartments, icons) are not related to each other.
    if (startShape && endShape && startShape !== endShape) {
      const ix = Math.min(startShape.x1, endShape.x1) - Math.max(startShape.x0, endShape.x0);
      const iy = Math.min(startShape.y1, endShape.y1) - Math.max(startShape.y0, endShape.y0);
      if (ix > 0 && iy > 0 && ix * iy > Math.min(startShape.w * startShape.h, endShape.w * endShape.h) * 0.25) continue;
    }
    if ((!startShape || !endShape) && (line.length < 24 || isWing(line))) continue;
    if (startShape?.structuralRole === 'annotation' || endShape?.structuralRole === 'annotation') continue;
    const routeKind = classifyLineRoute(line.route);
    const route = routeKind === 'orthogonal' ? orthogonalizeRoute(line.route) : line.route;
    lines.push({
      traced: true, startShape, endShape, route, routeKind,
      e1: route[0], e2: route.at(-1), pathLen: line.length, thickness: line.thickness,
      strokeHex: rgbHex(...line.strokeRgb), dashed: line.dashed, support: line.support,
      fixed: !!line.fixed, hasArrowEvidence: line.startHead !== line.endHead, arrowAtE1Evidence: line.startHead && !line.endHead,
    });
  }
  // Many strokes that never connect two nodes are texture, not connectors.
  const loose = lines.filter(line => !line.startShape || !line.endShape || line.startShape === line.endShape);
  if (loose.length > 20 && loose.length > lines.length * 0.7) {
    for (const line of loose) lines.splice(lines.indexOf(line), 1);
  }
  return { lines, ink: result.ink, contrast: result.contrast, node: result.node, strokeCaptions: result.strokeCaptions };
}

/** Remove closed-line and decorative-glyph interpretations. */
function pruneDecorativeShapes(shapes, lines, textLabels, imageArea) {
  const meaningfulChildren = (parent) => shapes.filter(child => child !== parent
    && (child.labels || []).length
    && child.x0 >= parent.x0 - 2 && child.x1 <= parent.x1 + 2
    && child.y0 >= parent.y0 - 2 && child.y1 <= parent.y1 + 2).length;
  const rects = shapes.filter(shape => shape.kind === 'rect' && !shape.dashedFrame);
  const nestedRects = rects.filter(child => rects.some(parent => parent !== child
    && parent.w * parent.h > child.w * child.h * 1.3
    && child.x0 >= parent.x0 - 2 && child.x1 <= parent.x1 + 2
    && child.y0 >= parent.y0 - 2 && child.y1 <= parent.y1 + 2)).length;
  const flatTiling = shapes.length >= 40 && rects.length / shapes.length >= 0.92
    && rects.reduce((sum, shape) => sum + shape.w * shape.h, 0) / imageArea >= 0.65
    && nestedRects / Math.max(1, rects.length) < 0.08;
  const denseScene = shapes.length > 45;

  for (let i = shapes.length - 1; i >= 0; i--) {
    const shape = shapes[i];
    if ((shape.labels || []).length || shape.preserveContour || shape.dashedFrame) continue;
    if (shape.likelyConnectorLoop) {
      shapes.splice(i, 1);
      continue;
    }
    const textStroke = (textLabels || []).some(label => {
      const overlapW = Math.max(0, Math.min(shape.x1, label.x1) - Math.max(shape.x0, label.x0) + 1);
      const overlapH = Math.max(0, Math.min(shape.y1, label.y1) - Math.max(shape.y0, label.y0) + 1);
      return overlapW * overlapH / Math.max(1, shape.w * shape.h) >= 0.48;
    });
    if (textStroke && shape.kind !== 'rect' && shape.w * shape.h < imageArea * 0.012) {
      shapes.splice(i, 1);
      continue;
    }
    const filledEvidence = !shape.hollow
      && ((shape.sourceDensity || 0) >= 0.45 || shape.fromRegion
        || (shape.fillHex && shape.fillHex !== 'none')
        || (shape.fillSample && shape.fillSample.length >= 8));
    const isContainer = meaningfulChildren(shape) >= 2;
    if (isContainer) continue;

    if (denseScene && !flatTiling && shape.kind === 'rect') {
      const children = meaningfulChildren(shape);
      const relativeArea = shape.w * shape.h / imageArea;
      const plausibleContainer = children >= 1 && relativeArea >= 0.012;
      const standaloneSurface = filledEvidence && relativeArea >= 0.028;
      if (!plausibleContainer && !standaloneSurface) {
        shapes.splice(i, 1);
        continue;
      }
    }

    const parent = shapes.find(candidate => candidate !== shape
      && candidate.kind !== 'contour'
      && candidate.w * candidate.h > shape.w * shape.h * 6
      && shape.w * shape.h < imageArea * 0.008
      && shape.x0 >= candidate.x0 - 2 && shape.x1 <= candidate.x1 + 2
      && shape.y0 >= candidate.y0 - 2 && shape.y1 <= candidate.y1 + 2
      && (candidate.labels || []).some(label => {
        const overlapW = Math.max(0, Math.min(shape.x1, label.x1) - Math.max(shape.x0, label.x0) + 1);
        const overlapH = Math.max(0, Math.min(shape.y1, label.y1) - Math.max(shape.y0, label.y0) + 1);
        return overlapW * overlapH / Math.max(1, shape.w * shape.h) >= 0.48;
      }));
    if (parent) {
      shapes.splice(i, 1); // component glyph or inset decoration
      continue;
    }

    const endpointContact = lines.some(line => [line.e1, line.e2].some(point => point
      && point.x >= shape.x0 - 6 && point.x <= shape.x1 + 6
      && point.y >= shape.y0 - 6 && point.y <= shape.y1 + 6));
    if (denseScene && ((shape.kind === 'rhombus' && !filledEvidence)
        || (shape.kind === 'ellipse' && !filledEvidence && !endpointContact)
        || shape.kind === 'ellipse' || shape.kind === 'rhombus')) {
      shapes.splice(i, 1); // closed connector loop / crossing / arrow-head mass
      continue;
    }

    // Tiny hollow boxes with no text, child or endpoint evidence are usually
    // anti-aliased icon fragments rather than editable diagram nodes.
    if (denseScene && shape.hollow && shape.w * shape.h < imageArea * 0.0008) {
      const nearEndpoint = lines.some(line => [line.e1, line.e2].some(point => point
        && point.x >= shape.x0 - 6 && point.x <= shape.x1 + 6
        && point.y >= shape.y0 - 6 && point.y <= shape.y1 + 6));
      if (!nearEndpoint) shapes.splice(i, 1);
    }
  }
}

/** Arrow heads/crossing markers are line evidence, not independent nodes. */
function suppressConnectorGlyphShapes(shapes, lines, imageArea) {
  const suppressed = [];
  const maxSpan = Math.max(24, Math.sqrt(imageArea) * 0.065);
  for (let i = shapes.length - 1; i >= 0; i--) {
    const shape = shapes[i];
    if ((shape.labels || []).length || shape.dashedFrame || shape.preserveContour) continue;
    if (shape.w * shape.h > imageArea * 0.0022 || Math.max(shape.w, shape.h) > maxSpan) continue;
    const endpointLines = lines.filter(line => [line.e1, line.e2].some(point => point
      && point.x >= shape.x0 - 7 && point.x <= shape.x1 + 7
      && point.y >= shape.y0 - 7 && point.y <= shape.y1 + 7)
      && (line.pathLen || Math.hypot(line.e1.x - line.e2.x, line.e1.y - line.e2.y))
        >= Math.max(shape.w, shape.h) * 1.35);
    const cx = (shape.x0 + shape.x1) / 2, cy = (shape.y0 + shape.y1) / 2;
    const nodes = shapes.filter(candidate => candidate !== shape
      && ((candidate.labels || []).length || candidate.w * candidate.h >= imageArea * 0.008));
    let betweenNodes = false;
    for (let a = 0; a < nodes.length && !betweenNodes; a++) {
      const ac = { x: (nodes[a].x0 + nodes[a].x1) / 2, y: (nodes[a].y0 + nodes[a].y1) / 2 };
      for (let b = a + 1; b < nodes.length; b++) {
        const bc = { x: (nodes[b].x0 + nodes[b].x1) / 2, y: (nodes[b].y0 + nodes[b].y1) / 2 };
        const dx = bc.x - ac.x, dy = bc.y - ac.y, len2 = dx * dx + dy * dy;
        if (len2 < 900) continue;
        const projection = ((cx - ac.x) * dx + (cy - ac.y) * dy) / len2;
        if (projection <= 0.08 || projection >= 0.92) continue;
        if (pointSegDist(cx, cy, ac, bc) <= Math.max(12, maxSpan * 0.42)) {
          betweenNodes = true; break;
        }
      }
    }
    if (!endpointLines.length && !betweenNodes) continue;
    suppressed.push({
      id: shape.cellId, role: 'shape', shapeType: shape.kind,
      reason: 'connector-glyph', confidence: 0.35,
      sourceBox: { x: shape.x0, y: shape.y0, w: shape.w, h: shape.h },
    });
    shapes.splice(i, 1);
  }
  return suppressed;
}

/** Detect compact table/legend regions without consulting their text. */
function detectTabularAnnotations(shapes, imageArea) {
  const groups = [];
  const containedBy = (parent, child) => child !== parent
    && child.x0 >= parent.x0 - 2 && child.x1 <= parent.x1 + 2
    && child.y0 >= parent.y0 - 2 && child.y1 <= parent.y1 + 2;
  for (const parent of shapes) {
    if (parent.kind !== 'rect' || parent.dashedFrame) continue;
    const area = parent.w * parent.h;
    if (area < imageArea * 0.018 || area > imageArea * 0.22) continue;
    const children = shapes.filter(child => containedBy(parent, child)
      && child.w * child.h < area * 0.45);
    const thin = children.filter(child => child.h <= parent.h * 0.21
      || child.w <= parent.w * 0.21);
    if (thin.length < 4) continue;
    const outsideSemantic = shapes.filter(shape => shape !== parent && !containedBy(parent, shape)
      && ((shape.labels || []).length || shape.w * shape.h >= imageArea * 0.012)).length;
    if (outsideSemantic < 3) continue;
    const rowBands = new Set(thin.map(child => Math.round((child.y0 - parent.y0) / Math.max(4, parent.h * 0.08))));
    const colBands = new Set(thin.map(child => Math.round((child.x0 - parent.x0) / Math.max(4, parent.w * 0.08))));
    if (rowBands.size < 3 && colBands.size < 3) continue;
    let touchingCells = 0;
    for (let i = 0; i < thin.length; i++) {
      for (let j = i + 1; j < thin.length; j++) {
        const a = thin[i], b = thin[j];
        const gapX = Math.max(b.x0 - a.x1 - 1, a.x0 - b.x1 - 1, 0);
        const gapY = Math.max(b.y0 - a.y1 - 1, a.y0 - b.y1 - 1, 0);
        const overlapX = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) + 1;
        const overlapY = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 1;
        if ((gapX <= 3 && overlapY >= Math.min(a.h, b.h) * 0.7)
            || (gapY <= 3 && overlapX >= Math.min(a.w, b.w) * 0.7)) touchingCells++;
      }
    }
    // A table/legend tessellates its parent. UML containers can also contain
    // many aligned rectangles, but their semantic nodes are separated by
    // gutters; treating those as a legend destroys real topology.
    if (touchingCells < Math.max(3, thin.length * 0.6)) continue;
    const members = [parent, ...children];
    const id = uid('annotation');
    for (const shape of members) {
      shape.structuralRole = 'annotation';
      shape.annotationGroupId = id;
    }
    groups.push({ id, parent, members });
  }
  return groups;
}

/** Remove table grid strokes already represented by editable annotation cells. */
function suppressAnnotationGridLines(lines, groups) {
  const suppressed = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const route = line.route?.length >= 2 ? line.route : [line.e1, line.e2];
    const group = groups.find(candidate => route.every(point => point.x >= candidate.parent.x0 - 4
      && point.x <= candidate.parent.x1 + 4 && point.y >= candidate.parent.y0 - 4
      && point.y <= candidate.parent.y1 + 4));
    if (!group) continue;
    suppressed.push({
      id: uid('suppressed-line'), role: 'line', reason: 'annotation-grid',
      confidence: 0.3, annotationGroupId: group.id, sourcePath: route,
    });
    lines.splice(i, 1);
  }
  return suppressed;
}

/**
 * Approximate signed distance of a point to a shape outline (negative
 * inside): rounded rectangle for rect-like shapes, scaled norms for ellipses
 * and rhombi.
 */
function shapeSignedDistance(shape, x, y) {
  // Pixel boxes are inclusive; continuous coordinates span x0 .. x1 + 1.
  const cx = (shape.x0 + shape.x1 + 1) / 2, cy = (shape.y0 + shape.y1 + 1) / 2;
  const a = Math.max(1, (shape.x1 - shape.x0 + 1) / 2), b = Math.max(1, (shape.y1 - shape.y0 + 1) / 2);
  const dx = Math.abs(x - cx), dy = Math.abs(y - cy);
  if (shape.kind === 'ellipse') return (Math.hypot(dx / a, dy / b) - 1) * Math.min(a, b);
  if (shape.kind === 'rhombus') return (dx / a + dy / b - 1) * (a * b) / Math.hypot(a, b);
  if (shape.kind === 'cylinder' && shape.cylinderCap) {
    // Straight walls, lid and floor bulge outwards by the height of the cap.
    const cap = Math.min(shape.cylinderCap, b * 0.6), u = Math.min(0.98, dx / a), arc = Math.sqrt(1 - u * u);
    const slope = cap * u / (a * arc), lid = (dy - (b - cap + cap * arc)) / Math.hypot(1, slope), wall = dx - a;
    return wall > 0 && lid > 0 ? Math.hypot(wall, lid) : Math.max(wall, lid);
  }
  const r = Number.isFinite(shape.cornerR) ? Math.max(0, Math.min(shape.cornerR, a, b)) : 0;
  const qx = dx - (a - r), qy = dy - (b - r);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}

/**
 * Band around a shape outline (outside by `outside`, inside by `inside` px).
 * Arrow tips end on this band; excluding it keeps borders, filled bodies and
 * slanted outlines (ellipses, rhombi, rounded corners) out of the arrowhead
 * patch.
 */
function shapeOutlineBand(shape, x, y, outside, inside) {
  if (x < shape.x0 - outside - 1 || x > shape.x1 + outside + 1
      || y < shape.y0 - outside - 1 || y > shape.y1 + outside + 1) return false;
  const d = shapeSignedDistance(shape, x, y);
  return d <= outside && d >= -inside;
}

/**
 * Outline model for arrowhead banding, chosen by foreground support along
 * the candidate outlines (rectangle with its corner radius, ellipse,
 * rhombus). Shape typing may still call a circle a rectangle; the band must
 * follow the real outline or it hides arrow tips near rounded borders.
 */
function bandOutlineModel(shape, fg, W, H) {
  if (shape.kind === 'cylinder' && shape.cylinderCap) return shape.kind;
  const cx = (shape.x0 + shape.x1 + 1) / 2, cy = (shape.y0 + shape.y1 + 1) / 2;
  const a = Math.max(1, (shape.x1 - shape.x0 + 1) / 2 - 0.75), b = Math.max(1, (shape.y1 - shape.y0 + 1) / 2 - 0.75);
  const inkNear = (x, y) => {
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = Math.floor(x) + dx, yy = Math.floor(y) + dy;
      if (xx >= 0 && yy >= 0 && xx < W && yy < H && fg[yy * W + xx]) return true;
    }
    return false;
  };
  const support = kind => {
    let hit = 0;
    const n = 72;
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / n * Math.PI * 2, ux = Math.cos(t), uy = Math.sin(t);
      let x, y;
      if (kind === 'ellipse') { x = cx + a * ux; y = cy + b * uy; }
      else if (kind === 'rhombus') {
        const k = 1 / (Math.abs(ux) / a + Math.abs(uy) / b); x = cx + ux * k; y = cy + uy * k;
      } else {
        // Ray to the rounded rectangle outline (bisection on the SDF).
        let lo = 0, hi = Math.hypot(a, b) + 2;
        for (let step = 0; step < 18; step++) {
          const mid = (lo + hi) / 2;
          const d = shapeSignedDistance({ ...shape, kind: 'rect' }, cx + ux * mid, cy + uy * mid);
          if (d < -0.75) lo = mid; else hi = mid;
        }
        x = cx + ux * lo; y = cy + uy * lo;
      }
      if (inkNear(x, y)) hit++;
    }
    return hit / n;
  };
  const declared = shape.kind === 'ellipse' || shape.kind === 'rhombus' ? shape.kind : 'rect';
  let best = declared, bestSupport = support(declared);
  if (bestSupport >= 0.9) return best;
  for (const kind of ['rect', 'ellipse', 'rhombus']) {
    if (kind === declared) continue;
    const value = support(kind);
    if (value > bestSupport + 0.08) { best = kind; bestSupport = value; }
  }
  return best;
}

/** Distance of a point to a shape outline. */
function shapeOutlineDistance(shape, p) {
  return Math.abs(shapeSignedDistance(shape, p.x, p.y));
}

/**
 * Classify the arrowheads at both ends of every connector (js/recognition/
 * arrowheads.js) and apply confident decisions: direction (head at the
 * target), double arrows and plain lines. Undecided edges keep their state
 * for the mass-based fallbacks.
 */
function classifyEdgeArrowheads(edges, shapes, fg, W, H, f, freeLines = []) {
  const counts = { classified: 0, forward: 0, reversed: 0, both: 0, none: 0, undecided: 0 };
  const bandModels = new Map();
  const distance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
  // Walk from an end point along the route until it leaves the shape body
  // (inferred edges start at shape centres).
  const inside = (shape, p) => {
    const cx = (shape.x0 + shape.x1) / 2, cy = (shape.y0 + shape.y1) / 2;
    const a = Math.max(1, (shape.x1 - shape.x0) / 2), b = Math.max(1, (shape.y1 - shape.y0) / 2);
    const dx = Math.abs(p.x - cx) / a, dy = Math.abs(p.y - cy) / b;
    if (shape.kind === 'ellipse') return dx * dx + dy * dy < 1;
    if (shape.kind === 'rhombus') return dx + dy < 1;
    return dx < 1 && dy < 1;
  };
  const exitShape = (points, shape) => {
    if (!shape || shape.peeled || !inside(shape, points[0]) || shapeOutlineDistance(shape, points[0]) <= 3) return points;
    const next = points[1];
    const len = distance(points[0], next) || 1;
    for (let t = 1; t <= len; t += 1) {
      const q = { x: points[0].x + (next.x - points[0].x) * t / len, y: points[0].y + (next.y - points[0].y) * t / len };
      if (!inside(shape, q)) return [q, ...points.slice(1)];
    }
    return points;
  };
  // A drop shadow continues the outline as a wall of ink on some sides. Left
  // in place it swallows the arrow tip that lies on it.
  const halos = new Map();
  const sideOf = (shape, x, y) => {
    const u = (x - (shape.x0 + shape.x1) / 2) / Math.max(1, shape.w), v = (y - (shape.y0 + shape.y1) / 2) / Math.max(1, shape.h);
    return Math.abs(u) > Math.abs(v) ? (u > 0 ? 1 : 3) : (v > 0 ? 2 : 0);
  };
  const haloOf = shape => {
    if (halos.has(shape)) return halos.get(shape);
    const rays = [[], [], [], []], cx = (shape.x0 + shape.x1 + 1) / 2, cy = (shape.y0 + shape.y1 + 1) / 2;
    for (let k = 0; k < 96; k++) {
      // Evenly spread over the four sides of the box around the shape.
      const at = (k % 24 + 0.5) / 24 * 2 - 1, side = k / 24 | 0;
      const dx = (side === 1 ? 1 : side === 3 ? -1 : at * 0.9) * shape.w / 2, dy = (side === 2 ? 1 : side === 0 ? -1 : at * 0.9) * shape.h / 2;
      const len = Math.hypot(dx, dy) || 1, flat = side % 2 ? Math.abs(dx) / len : Math.abs(dy) / len;
      let t = 0.4;
      while (t < 1.6 && shapeSignedDistance(shape, cx + dx * t, cy + dy * t) < 0.6) t += 1 / len;
      let depth = 0;
      for (; depth < 8; depth++) {
        const x = Math.floor(cx + dx * t + dx / len * depth / flat), y = Math.floor(cy + dy * t + dy / len * depth / flat);
        if (x < 0 || y < 0 || x >= W || y >= H || !fg[y * W + x]) break;
      }
      rays[side].push(depth);
    }
    // Only what nearly the whole side shows is a shadow, not a connector.
    const depth = rays.map(list => { const d = list.sort((a, b) => a - b)[Math.floor(list.length * 0.3)]; return d >= 8 ? 0 : d; });
    const halo = { depth, covers: (x, y) => {
      if (!depth.some(Boolean)) return false;
      const d = shapeSignedDistance(shape, x, y);
      return d > 0 && d <= 0.6 + Math.max(...depth) && d <= 0.6 + depth[sideOf(shape, x, y)];
    } };
    halos.set(shape, halo);
    return halo;
  };
  // Outline bands of the shapes near a route: arrow tips end on them.
  const blockerFor = (route, endShapes) => {
    const containers = shapes.filter(shape => !endShapes.includes(shape)
      && route.every(p => p.x > shape.x0 + 3 && p.x < shape.x1 - 3 && p.y > shape.y0 + 3 && p.y < shape.y1 - 3));
    // Shapes whose outline band runs along the shaft (phantom boxes over
    // line loops, frames hugging a connector) would erase the line itself.
    const samples = [];
    for (let i = 1; i < route.length; i++) {
      const a = route[i - 1], b = route[i], len = distance(a, b);
      for (let t = 0; t < len; t += 2) samples.push({ x: a.x + (b.x - a.x) * t / len, y: a.y + (b.y - a.y) * t / len });
    }
    const shaftSamples = samples.slice(4, Math.max(4, samples.length - 4));
    const alongShaft = shape => shaftSamples.filter(p => shapeOutlineBand(shape, p.x, p.y, 0.5, 3)).length >= 4;
    const nearby = shapes.filter(shape => !shape.peeled && !containers.includes(shape) && !alongShaft(shape)).map(shape => {
      if (!bandModels.has(shape)) {
        const kind = bandOutlineModel(shape, fg, W, H);
        bandModels.set(shape, kind === shape.kind ? shape : { ...shape, kind, cornerR: kind === 'rect' ? shape.cornerR : 0 });
      }
      return bandModels.get(shape);
    });
    const captions = endShapes.concat(shapes.filter(shape => shape.nodeParts)).flatMap(shape => (shape.nodeParts || []).slice(1));
    return (x, y) => nearby.some(shape => shapeOutlineBand(shape, x, y, 0.5, 3) || haloOf(shape).covers(x, y))
      || captions.some(c => x >= c.x0 - 2 && x <= c.x1 + 2 && y >= c.y0 - 2 && y <= c.y1 + 2);
  };
  const reachNode = (points, shape) => {
    const end = points.at(-1), prev = points.at(-2), len = distance(prev, end);
    if (len < 8 || shape.peeled || shape.nodeParts || shapeSignedDistance(shape, end.x, end.y) <= 8) return points;
    const dx = (end.x - prev.x) / len, dy = (end.y - prev.y) / len;
    for (let t = 2; t <= 56; t++) {
      const x = end.x + dx * t, y = end.y + dy * t;
      if (shapeSignedDistance(shape, x, y) <= 0.5) return [...points.slice(0, -1), { x, y }];
    }
    return points;
  };
  /** Regular gaps along the stroke: its ends may follow after a gap, too. */
  const interrupted = (points, blocked) => {
    let gap = 0, gaps = 0, seen = 0;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1], b = points[i], len = distance(a, b), nx = -(b.y - a.y) / (len || 1), ny = (b.x - a.x) / (len || 1);
      for (let t = 0; t < len; t++) {
        const x = a.x + (b.x - a.x) * t / len, y = a.y + (b.y - a.y) * t / len;
        if (blocked(x, y)) continue;
        let on = false;
        for (let k = -2; k <= 2 && !on; k++) { const qx = Math.floor(x + nx * k), qy = Math.floor(y + ny * k); on = qx >= 0 && qy >= 0 && qx < W && qy < H && !!fg[qy * W + qx]; }
        if (on) { if (seen && gap >= 3 && gap <= 12) gaps++; gap = 0; seen++; } else gap++;
      }
    }
    return gaps >= 3;
  };
  // Several relations that meet in one port: beside each of them runs the ink
  // of the others. A head sticks out of the whole bundle, a mere fan does not.
  const allEnds = edges.filter(e => e.source && e.target && e.sourcePt && e.targetPt).flatMap(e => {
    const r = e.route?.length >= 2 ? e.route : [e.sourcePt, e.targetPt];
    return [[r[0], r], [r.at(-1), r.slice().reverse()]].map(([at, points]) => ({ e, at, points }));
  });
  const along = (points, t) => {
    for (let i = 1; i < points.length; i++) {
      const len = distance(points[i - 1], points[i]);
      if (t <= len || i === points.length - 1) { const u = Math.min(1, t / (len || 1)); return { x: points[i - 1].x + (points[i].x - points[i - 1].x) * u, y: points[i - 1].y + (points[i].y - points[i - 1].y) * u }; }
      t -= len;
    }
    return points[0];
  };
  const distanceTo = (points, x, y, within) => {
    let best = Infinity, run = 0;
    for (let i = 1; i < points.length && run < within; i++) {
      const a = points[i - 1], b = points[i], len = distance(a, b) || 1;
      const u = Math.max(0, Math.min(1, ((x - a.x) * (b.x - a.x) + (y - a.y) * (b.y - a.y)) / (len * len)));
      best = Math.min(best, Math.hypot(x - a.x - (b.x - a.x) * u, y - a.y - (b.y - a.y) * u));
      run += len;
    }
    return best;
  };
  const bundleHead = (edge, tip, strokeWidth, blocked) => {
    const mates = allEnds.filter(o => distance(o.at, tip) <= 8);
    if (new Set(mates.map(o => o.e)).size < 2 || !mates.some(o => o.e === edge)) return null;
    let dx = 0, dy = 0;
    for (const o of mates) { const q = along(o.points, 10), len = distance(o.at, q) || 1; dx += (q.x - o.at.x) / len; dy += (q.y - o.at.y) / len; }
    const norm = Math.hypot(dx, dy);
    if (norm < mates.length * 0.5) return null;
    dx /= norm; dy /= norm;
    const at = { x: mates.reduce((a, o) => a + o.at.x, 0) / mates.length, y: mates.reduce((a, o) => a + o.at.y, 0) / mates.length };
    // Right at the port a plain fan has no ink that belongs to none of its lines.
    let spare = 0;
    const aside = (x, y) => (x - at.x) * -dy + (y - at.y) * dx;
    const offsets = mates.map(o => { const q = along(o.points, 7); return { o, v: aside(q.x, q.y) }; }).sort((a, b) => a.v - b.v);
    // The outermost lines show on their free side whether the head is theirs,
    // unless they run so flat along the node that its outline hides that side.
    const own = offsets.findIndex(m => m.o.e === edge), rim = own === 0 ? -1 : own === offsets.length - 1 ? 1 : 0;
    const apart = rim && Math.abs(offsets[own].v) < 5 && Math.abs(offsets[own].v - offsets[own - rim].v) >= 2.5;
    let outer = 0;
    for (let y = Math.floor(at.y - 10); y <= at.y + 10; y++) for (let x = Math.floor(at.x - 10); x <= at.x + 10; x++) {
      if (x < 0 || y < 0 || x >= W || y >= H || !fg[y * W + x]) continue;
      const qx = x + 0.5, qy = y + 0.5, r = Math.hypot(qx - at.x, qy - at.y);
      if (r < 1 || r >= 10 || (qx - at.x) * dx + (qy - at.y) * dy < 0 || blocked(qx, qy)) continue;
      if (mates.some(o => distanceTo(o.points, qx, qy, 40) <= strokeWidth / 2 + 1.2)) continue;
      if (r < 7) spare++;
      if (!rim) continue;
      const q = along(offsets[own].o.points, r);
      if ((aside(qx, qy) - aside(q.x, q.y)) * rim > 0) outer++;
    }
    if (spare >= 3) return !(apart && !outer);
    if (!spare) return false;
    // How far the ink sticks out of the bundle: right at the port, and behind.
    const inkAt = (t, v) => { const x = Math.round(at.x + dx * t - dy * v), y = Math.round(at.y + dy * t + dx * v); return x >= 0 && y >= 0 && x < W && y < H && fg[y * W + x]; };
    const excess = t => {
      const offs = mates.map(o => {
        for (let k = t; k < t * 1.6 + 4; k++) { const q = along(o.points, k); if ((q.x - at.x) * dx + (q.y - at.y) * dy >= t) return (q.x - at.x) * -dy + (q.y - at.y) * dx; }
        const q = along(o.points, t); return (q.x - at.x) * -dy + (q.y - at.y) * dx;
      });
      const lo = Math.min(...offs), hi = Math.max(...offs);
      let a = lo, b = hi;
      while (a > lo - 14 && (inkAt(t, a - 0.5) || inkAt(t, a - 1))) a -= 0.5;
      while (b < hi + 14 && (inkAt(t, b + 0.5) || inkAt(t, b + 1))) b += 0.5;
      return [lo - a, b - hi];
    };
    const span = (from, to) => Array.from({ length: to - from + 1 }, (_, k) => excess(from + k)).sort((p, q) => (q[0] + q[1]) - (p[0] + p[1]));
    const reach = strokeWidth > 3 ? 20 : 14, near = span(3, reach), far = span(reach + 4, reach + 10);
    const peak = near[2], usual = far[far.length >> 1], more = peak[0] + peak[1] - Math.min(usual[0] + usual[1], strokeWidth + 2);
    if (more >= 3 && Math.min(...peak) >= strokeWidth / 2 + 0.5) return true;
    return more <= 1.8 ? false : null;
  };
  for (const edge of edges) {
    if (!edge.source || !edge.target || !edge.sourcePt || !edge.targetPt || edge.fixedDirection) continue;
    let route = edge.route?.length >= 2 ? edge.route.slice() : [edge.sourcePt, edge.targetPt];
    if (distance(route[0], edge.sourcePt) > distance(route.at(-1), edge.sourcePt)) route.reverse();
    route = exitShape(route, edge.source);
    route = exitShape(route.slice().reverse(), edge.target).reverse();
    if (route.length < 2 || distance(route[0], route.at(-1)) < 8) { counts.undecided++; continue; }
    // Dashes or a cut-out frame may end the route before the head: look for it
    // at the node itself, straight ahead.
    route = reachNode(reachNode(route, edge.target).reverse(), edge.source).reverse();
    const blocked = blockerFor(route, [edge.source, edge.target]);
    const strokeWidth = Math.max(1, Math.min(6, edge.thickness || (edge.sw || 1.5) / Math.max(0.25, f)));
    const result = classifyLineEnds({ route, dashed: !!edge.dashed || interrupted(route, blocked) }, fg, W, H, { blocked, strokeWidth });
    // A plain end only counts when the observed stroke really reaches the
    // attached shape; a gap (occluding label, lost fragment) is no evidence.
    const reaches = (end, shape) => shape.peeled || shape.nodeParts || end.type !== 'none' || !end.tip
      || shapeOutlineDistance(bandModels.get(shape) || shape, end.tip) <= Math.max(6, strokeWidth * 3) + Math.max(...haloOf(bandModels.get(shape) || shape).depth);
    const start = { ...result.start }, end = { ...result.end };
    for (const [side, tip, other] of [[start, route[0], end], [end, route.at(-1), start]]) {
      const head = bundleHead(edge, tip, strokeWidth, blocked);
      // A fan without heads belongs to relations that point away from it.
      if (head === false && other.type !== 'none' && other.confidence >= 0.4) Object.assign(side, { type: 'none', fill: false, confidence: 0.85, bundled: true });
      // In a mixed port the head belongs to the relations that show none elsewhere.
      else if (head && side.type === 'none' && !(other.type !== 'none' && other.confidence >= 0.6)) Object.assign(side, { type: 'block', fill: true, confidence: 0.7, length: 9, width: 8, bundled: true });
    }
    if (!reaches(start, edge.source)) start.confidence *= 0.3;
    if (!reaches(end, edge.target)) end.confidence *= 0.3;
    const round = p => p ? { x: Math.round(p.x), y: Math.round(p.y) } : null;
    const pick = r => ({ type: r.type, fill: !!r.fill, confidence: Math.round(r.confidence * 100) / 100,
      tip: round(r.tip) });
    edge.arrowheadEvidence = { start: pick(start), end: pick(end), from: round(route[0]), to: round(route.at(-1)) };
    counts.classified++;
    // Thick or doubled line ends look like small discs; next to a real arrow
    // head on the other side they are just that.
    for (const [side, other] of [[start, end], [end, start]]) {
      if (side.type === 'oval' && ['block', 'classic', 'open'].includes(other.type) && other.confidence >= 0.4 && (side.width || 0) < strokeWidth * 3 + 5) Object.assign(side, { type: 'none', fill: false, confidence: 0.8 });
    }
    // Both heads of a line have the same size. Beside a clear one, a bulge of a
    // fraction of its length or width is a wavy stroke or a bit of outline.
    for (const [side, other] of [[start, end], [end, start]]) {
      if (side.type === 'none' || side.bundled || other.type === 'none' || other.bundled || other.confidence < 0.9) continue;
      if (side.length < other.length * 0.42 || side.width < other.width * 0.42) Object.assign(side, { type: 'none', fill: false, confidence: 0.8 });
    }
    const decision = arrowDirection(start, end, 0.5);
    if (!decision) { counts.undecided++; continue; }
    if (decision === 'backward') {
      [edge.source, edge.target] = [edge.target, edge.source];
      [edge.sourcePt, edge.targetPt] = [edge.targetPt, edge.sourcePt];
      [edge.e1, edge.e2] = [edge.e2, edge.e1];
      if (edge.route) edge.route.reverse();
      counts.reversed++;
    } else counts[decision]++;
    edge.arrowheadDecided = decision;
    edge.hasArrow = decision !== 'none';
    edge.arrowEnd = decision === 'none' ? null : decision === 'backward' ? start : end;
    edge.arrowStart = decision === 'both' ? start : null;
    edge.directionFromArrowhead = decision !== 'none';
  }
  // Unattached lines: same classification, orientation follows the head.
  for (const line of freeLines) {
    const route = line.route?.length >= 2 ? line.route.slice()
      : [{ x: line.x1, y: line.y1 }, { x: line.x2, y: line.y2 }];
    if (distance(route[0], route.at(-1)) < 12) continue;
    const strokeWidth = Math.max(1, Math.min(6, (line.sw || 1.5) / Math.max(0.25, f)));
    const result = classifyLineEnds({ route, dashed: !!line.dashed }, fg, W, H,
      { blocked: blockerFor(route, []), strokeWidth });
    const decision = result.direction;
    if (!decision || (decision === 'none' && Math.min(result.start.confidence, result.end.confidence) < 0.7)) continue;
    counts.freeLines = (counts.freeLines || 0) + 1;
    if (decision === 'backward') {
      [line.x1, line.y1, line.x2, line.y2] = [line.x2, line.y2, line.x1, line.y1];
      if (line.route) line.route.reverse();
    }
    line.hasArrow = decision !== 'none';
    line.arrowEnd = decision === 'none' ? null : decision === 'backward' ? result.start : result.end;
    line.arrowStart = decision === 'both' ? result.start : null;
  }
  return counts;
}

/** Infer a missing arrow only when the surrounding physical graph is directed. */
function inferMissingArrowDirections(edges) {
  const candidates = edges.filter(edge => !edge.inferredAt);
  const directed = candidates.filter(edge => edge.hasArrow);
  if (directed.length < 2 || directed.length / Math.max(1, candidates.length) < 0.6) return 0;
  const nodes = new Set();
  const indegree = new Map(), outgoing = new Map();
  for (const edge of directed) {
    nodes.add(edge.source); nodes.add(edge.target);
    indegree.set(edge.target, (indegree.get(edge.target) || 0) + 1);
    if (!indegree.has(edge.source)) indegree.set(edge.source, indegree.get(edge.source) || 0);
    if (!outgoing.has(edge.source)) outgoing.set(edge.source, []);
    outgoing.get(edge.source).push(edge.target);
  }
  const depth = new Map(), queue = [];
  for (const node of nodes) {
    if ((indegree.get(node) || 0) === 0 && (outgoing.get(node) || []).length) {
      depth.set(node, 0); queue.push(node);
    }
  }
  while (queue.length) {
    const node = queue.shift(), nextDepth = depth.get(node) + 1;
    for (const target of outgoing.get(node) || []) {
      if (!depth.has(target) || nextDepth < depth.get(target)) {
        depth.set(target, nextDepth); queue.push(target);
      }
    }
  }
  const center = shape => ({ x: (shape.x0 + shape.x1) / 2, y: (shape.y0 + shape.y1) / 2 });
  let flowX = 0, flowY = 0;
  for (const edge of directed) {
    const a = center(edge.source), b = center(edge.target);
    const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    flowX += (b.x - a.x) / len; flowY += (b.y - a.y) / len;
  }
  const flowLen = Math.hypot(flowX, flowY) || 1;
  flowX /= flowLen; flowY /= flowLen;
  let inferred = 0;
  for (const edge of candidates) {
    if (edge.hasArrow || edge.arrowheadDecided) continue;
    const sourceDepth = depth.get(edge.source), targetDepth = depth.get(edge.target);
    let reverse = false, supported = false;
    if (sourceDepth != null && targetDepth == null) supported = true;
    else if (sourceDepth == null && targetDepth != null) { supported = true; reverse = true; }
    else if (sourceDepth != null && targetDepth != null && sourceDepth !== targetDepth) {
      supported = true; reverse = sourceDepth > targetDepth;
    } else {
      const a = center(edge.source), b = center(edge.target);
      const dx = b.x - a.x, dy = b.y - a.y, len = Math.hypot(dx, dy) || 1;
      const alignment = (dx / len) * flowX + (dy / len) * flowY;
      if (Math.abs(alignment) >= 0.58) { supported = true; reverse = alignment < 0; }
    }
    if (!supported) continue;
    if (reverse) {
      [edge.source, edge.target] = [edge.target, edge.source];
      [edge.sourcePt, edge.targetPt] = [edge.targetPt, edge.sourcePt];
      [edge.e1, edge.e2] = [edge.e2, edge.e1];
      if (edge.route) edge.route.reverse();
    }
    edge.hasArrow = true;
    edge.directionInferred = true;
    inferred++;
  }
  return inferred;
}

/**
 * Determine arrow direction from excess foreground mass just outside the two
 * node borders. Unlike endpoint order, this survives fragmented curves and
 * centre-based topology reconstruction: a plain shaft is narrow, while the
 * two arrow wings create a measurably wider local cluster at the target.
 */
function inferBoundaryArrowDirections(edges, shapes, textLabels, foreground, width, height) {
  const center = shape => ({ x: (shape.x0 + shape.x1) / 2, y: (shape.y0 + shape.y1) / 2 });
  const massAt = (shape, toward) => {
    const c = center(shape);
    const dx = toward.x - c.x, dy = toward.y - c.y;
    if (Math.hypot(dx, dy) < 1) return { mass: 0, point: c };
    const sx = dx > 0 ? (shape.x1 - c.x) / dx : dx < 0 ? (shape.x0 - c.x) / dx : Infinity;
    const sy = dy > 0 ? (shape.y1 - c.y) / dy : dy < 0 ? (shape.y0 - c.y) / dy : Infinity;
    const scale = Math.min(sx > 0 ? sx : Infinity, sy > 0 ? sy : Infinity);
    if (!Number.isFinite(scale)) return { mass: 0, point: c };
    const border = { x: c.x + dx * scale, y: c.y + dy * scale };
    const length = Math.hypot(dx, dy) || 1;
    const tangent = { x: -dy / length, y: dx / length };
    let best = 0, bestWing = 0, bestPoint = border, bestWingPoint = border;
    const tangentRange = Math.max(30, Math.min(90,
      (Math.abs(dx) >= Math.abs(dy) ? shape.h : shape.w) * 0.42));
    for (let offset = -tangentRange; offset <= tangentRange; offset += 4) {
      const qx = border.x + tangent.x * offset, qy = border.y + tangent.y * offset;
      let count = 0;
      const qLength = Math.hypot(qx - c.x, qy - c.y) || 1;
      const normal = { x: (qx - c.x) / qLength, y: (qy - c.y) / qLength };
      const localTangent = { x: -normal.y, y: normal.x };
      const spreads = new Map();
      for (let y = Math.max(0, Math.floor(qy - 8)); y <= Math.min(height - 1, Math.ceil(qy + 8)); y++) {
        for (let x = Math.max(0, Math.floor(qx - 8)); x <= Math.min(width - 1, Math.ceil(qx + 8)); x++) {
          if (!foreground[y * width + x]) continue;
          const inShape = shapes.some(candidate => x >= candidate.x0 - 1 && x <= candidate.x1 + 1
            && y >= candidate.y0 - 1 && y <= candidate.y1 + 1);
          if (inShape) continue;
          const inText = textLabels.some(label => x >= label.x0 - 2 && x <= label.x1 + 2
            && y >= label.y0 - 2 && y <= label.y1 + 2);
          if (!inText) {
            count++;
            const rx = x - qx, ry = y - qy;
            const longitudinal = rx * normal.x + ry * normal.y;
            const transverse = rx * localTangent.x + ry * localTangent.y;
            if (longitudinal >= -2 && longitudinal <= 13) {
              const band = Math.round(longitudinal / 2);
              const spread = spreads.get(band) || { min: transverse, max: transverse };
              spread.min = Math.min(spread.min, transverse);
              spread.max = Math.max(spread.max, transverse);
              spreads.set(band, spread);
            }
          }
        }
      }
      if (count > best) { best = count; bestPoint = { x: Math.round(qx), y: Math.round(qy) }; }
      const wing = [...spreads.values()].reduce((sum, spread) =>
        sum + Math.max(0, spread.max - spread.min - 2.5), 0);
      if (wing > bestWing) {
        bestWing = wing;
        bestWingPoint = { x: Math.round(qx), y: Math.round(qy) };
      }
    }
    return { mass: best, point: bestPoint, wingScore: bestWing, wingPoint: bestWingPoint };
  };
  let inferred = 0;
  for (const edge of edges) {
    if (edge.arrowheadDecided) continue; // classified at the physical line ends
    const sourceCenter = center(edge.source), targetCenter = center(edge.target);
    const guide = edge.inferredAt || (() => {
      const route = edge.route?.length ? edge.route : [sourceCenter, targetCenter];
      return route[(route.length / 2) | 0];
    })();
    const sourceObservation = massAt(edge.source, guide);
    const targetObservation = massAt(edge.target, guide);
    const sourceMass = sourceObservation.mass, targetMass = targetObservation.mass;
    edge.boundaryArrowEvidence = {
      sourceMass, targetMass,
      sourcePoint: sourceObservation.point, targetPoint: targetObservation.point,
      sourceWingScore: sourceObservation.wingScore,
      targetWingScore: targetObservation.wingScore,
      sourceWingPoint: sourceObservation.wingPoint,
      targetWingPoint: targetObservation.wingPoint,
    };
    const sourceArrowScore = sourceObservation.wingScore || 0;
    const targetArrowScore = targetObservation.wingScore || 0;
    const largerArrow = Math.max(sourceArrowScore, targetArrowScore);
    const smallerArrow = Math.min(sourceArrowScore, targetArrowScore);
    const wingDecisive = largerArrow >= 5
      && largerArrow - smallerArrow >= 3.5
      && largerArrow / Math.max(1, smallerArrow) >= 1.35;
    const massDecisive = smallerArrow < 1 && Math.max(sourceMass, targetMass) >= 8
      && Math.max(sourceMass, targetMass) / Math.max(1, Math.min(sourceMass, targetMass)) >= 1.8;
    if (!wingDecisive && !massDecisive) continue;
    const arrowAtSource = wingDecisive
      ? sourceArrowScore > targetArrowScore : sourceMass > targetMass;
    if (arrowAtSource) {
      [edge.source, edge.target] = [edge.target, edge.source];
      [edge.sourcePt, edge.targetPt] = [edge.targetPt, edge.sourcePt];
      [edge.e1, edge.e2] = [edge.e2, edge.e1];
      if (edge.route) edge.route.reverse();
    }
    edge.hasArrow = true;
    edge.directionFromBoundaryInk = true;
    inferred++;
  }
  return inferred;
}

/** Keep multi-line labels readable after size/alignment refinement. */
function fitShapeLabelFonts(shapes) {
  for (const shape of shapes) {
    if (!shape.fontSize || !(shape.labels || []).length) { shape.labelFit = 1; continue; }
    const lines = shape.labels.flatMap(label => String(label.text || '').split(/\n/)).filter(Boolean);
    if (!lines.length) { shape.labelFit = 1; continue; }
    const primitiveInset = shape.kind === 'rhombus' ? 0.58 : shape.kind === 'ellipse' ? 0.72 : 0.9;
    const availableW = Math.max(8, shape.ow * primitiveInset - 10);
    const availableH = Math.max(8, shape.oh * primitiveInset - 8);
    const estimatedUnits = Math.max(...lines.map(line => [...line].reduce((sum, char) =>
      sum + (/[MW@#%]/.test(char) ? 0.82 : /[ilI1.,'|]/.test(char) ? 0.32 : 0.57), 0)));
    // The source already shows how wide the caption is at the measured size;
    // character classes are only a fallback (and a guard against OCR boxes
    // that swallowed neighbouring ink).
    const measuredUnits = shape.sourceFontSize && shape.labelSourceWidth
      ? shape.labelSourceWidth / shape.sourceFontSize : null;
    const widestUnits = measuredUnits && measuredUnits >= estimatedUnits * 0.6
      && measuredUnits <= estimatedUnits * 1.3 ? measuredUnits : estimatedUnits;
    const widthCap = availableW / Math.max(1, widestUnits);
    const heightCap = availableH / Math.max(1, lines.length * 1.24);
    const ideal = Math.min(shape.fontSize, widthCap, heightCap);
    shape.fontSize = Math.max(6, Math.floor(ideal));
    const requiredW = widestUnits * shape.fontSize;
    const requiredH = lines.length * shape.fontSize * 1.24;
    shape.labelFit = Math.min(1, availableW / Math.max(1, requiredW), availableH / Math.max(1, requiredH));
  }
}

/**
 * Suppress non-semantic line hypotheses once a connected diagram topology is
 * present. Long traces around the canvas are card/page borders; very short
 * unattached traces are anti-aliasing hooks. Both otherwise become editable
 * connectors and pollute the transferred structure.
 */
function pruneFreeLineArtifacts(freeLines, shapes, edges, textLabels, width, height) {
  const suppressed = [];
  const semanticNodes = shapes.filter(shape => (shape.labels || []).length
    || shape.w * shape.h >= width * height * 0.01);
  if (edges.length < 2 || semanticNodes.length < 3) return suppressed;
  const connectedShapes = new Set(edges.flatMap(edge => [edge.source, edge.target]));
  const minDimension = Math.min(width, height);
  const tinyLength = Math.max(28, minDimension * 0.055);
  for (let i = freeLines.length - 1; i >= 0; i--) {
    const line = freeLines[i];
    const route = line.route?.length >= 2 ? line.route : [
      { x: line.x1, y: line.y1 }, { x: line.x2, y: line.y2 },
    ];
    const xs = route.map(point => point.x), ys = route.map(point => point.y);
    const box = {
      x: Math.min(...xs), y: Math.min(...ys),
      w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys),
    };
    let length = 0;
    for (let p = 1; p < route.length; p++) {
      length += Math.hypot(route[p].x - route[p - 1].x, route[p].y - route[p - 1].y);
    }
    const textArtifact = (textLabels || []).some(label => {
      const margin = Math.max(3, (label.lineH || (label.y1 - label.y0)) * 0.15);
      const inside = box.x >= label.x0 - margin && box.x + box.w <= label.x1 + margin
        && box.y >= label.y0 - margin && box.y + box.h <= label.y1 + margin;
      const labelW = label.x1 - label.x0 + 1, labelH = label.y1 - label.y0 + 1;
      return inside && Math.max(box.w, box.h) <= Math.max(labelW * 1.15, labelH * 1.8);
    });
    const midpoint = route[(route.length / 2) | 0];
    const duplicateEdgeStroke = edges.some(edge => {
      const edgeRoute = edge.route?.length >= 2 ? edge.route : [edge.e1, edge.e2];
      const tolerance = Math.max(edge.inferredAt ? 14 : 9, (line.sw || 1) * 2.5);
      return pointRouteDist(route[0].x, route[0].y, edgeRoute) <= tolerance
        && pointRouteDist(route.at(-1).x, route.at(-1).y, edgeRoute) <= tolerance
        && pointRouteDist(midpoint.x, midpoint.y, edgeRoute) <= tolerance;
    });
    if (!textArtifact && !duplicateEdgeStroke && (line.hasArrow || line.dashed)) continue;
    const enclosingTrace = box.w >= width * 0.68 && box.h >= height * 0.68;
    const sideTrace = box.h >= height * 0.62 && box.w <= width * 0.12
      && (box.x + box.w / 2 <= width * 0.16 || box.x + box.w / 2 >= width * 0.84);
    const horizontalTrace = box.w >= width * 0.7 && box.h <= height * 0.12
      && (box.y + box.h / 2 <= height * 0.15 || box.y + box.h / 2 >= height * 0.85);
    const tinyHook = length <= tinyLength && Math.max(box.w, box.h) <= tinyLength;
    const primitiveContourFragment = shapes.some(shape => connectedShapes.has(shape)
      && ['rhombus', 'ellipse'].includes(shape.kind)
      && route.every(point => point.x >= shape.x0 - 3 && point.x <= shape.x1 + 3
        && point.y >= shape.y0 - 3 && point.y <= shape.y1 + 3));
    if (!(textArtifact || duplicateEdgeStroke || enclosingTrace || sideTrace || horizontalTrace || tinyHook
        || primitiveContourFragment)) continue;
    suppressed.push({
      id: uid('suppressed-line'), role: 'line',
      reason: textArtifact ? 'text-stroke'
        : duplicateEdgeStroke ? 'edge-evidence-duplicate'
        : enclosingTrace || sideTrace || horizontalTrace ? 'layout-frame'
          : primitiveContourFragment ? 'shape-contour-fragment' : 'stroke-fragment',
      confidence: 0.28, sourcePath: route,
    });
    freeLines.splice(i, 1);
  }
  return suppressed;
}

/** Repeated nodes with matching bounds vote on their primitive class. */
function normalizeRepeatedShapeKinds(shapes) {
  for (const shape of shapes) {
    if (shape.kind === 'rect' || shape.kind === 'contour' || shape.dashedFrame || shape.probed) continue;
    const peers = shapes.filter(peer => peer !== shape && peer.kind === 'rect' && !peer.dashedFrame
      && Math.abs(peer.w - shape.w) <= Math.max(8, shape.w * 0.14)
      && Math.abs(peer.h - shape.h) <= Math.max(7, shape.h * 0.16));
    if (peers.length < 2) continue;
    shape.kind = 'rect';
    shape.reclassifiedRect = true;
    shape.cornerR = Math.min(shape.cornerR || Infinity, Math.min(shape.w, shape.h) * 0.18);
    if (!Number.isFinite(shape.cornerR)) shape.cornerR = 0;
  }
}

/** Fraction of an ideal primitive boundary supported by source pixels. */
function primitiveOutlineSupport(box, kind, label, labels, W, H) {
  const points = [];
  const samples = 72;
  if (kind === 'ellipse') {
    const cx = (box.x0 + box.x1) / 2, cy = (box.y0 + box.y1) / 2;
    const rx = box.w / 2, ry = box.h / 2;
    for (let i = 0; i < samples; i++) {
      const angle = i * Math.PI * 2 / samples;
      points.push({ x: cx + Math.cos(angle) * rx, y: cy + Math.sin(angle) * ry });
    }
  } else if (kind === 'rhombus') {
    const vertices = [
      { x: (box.x0 + box.x1) / 2, y: box.y0 }, { x: box.x1, y: (box.y0 + box.y1) / 2 },
      { x: (box.x0 + box.x1) / 2, y: box.y1 }, { x: box.x0, y: (box.y0 + box.y1) / 2 },
    ];
    for (let side = 0; side < 4; side++) {
      const a = vertices[side], b = vertices[(side + 1) % 4];
      for (let i = 0; i < samples / 4; i++) {
        const t = i / (samples / 4);
        points.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
      }
    }
  } else {
    const perSide = samples / 4;
    for (let i = 0; i < perSide; i++) {
      const t = i / (perSide - 1);
      points.push({ x: box.x0 + box.w * t, y: box.y0 });
      points.push({ x: box.x0 + box.w * t, y: box.y1 });
      points.push({ x: box.x0, y: box.y0 + box.h * t });
      points.push({ x: box.x1, y: box.y0 + box.h * t });
    }
  }
  let hits = 0;
  const radius = 3;
  for (const point of points) {
    let hit = false;
    const px = Math.round(point.x), py = Math.round(point.y);
    for (let dy = -radius; dy <= radius && !hit; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const x = px + dx, y = py + dy;
        if (x >= 0 && y >= 0 && x < W && y < H && labels[y * W + x] === label) { hit = true; break; }
      }
    }
    if (hit) hits++;
  }
  return hits / Math.max(1, points.length);
}

/** Cluster Tesseract word boxes into local visual lines without joining columns. */
/** Does `full` contain all letters of `part` in order plus a few more? */
function completes(full, part) {
  const a = [...full.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')], b = [...part.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')];
  const words = text => text.trim().split(/\s+/).length;
  if (words(full) > words(part) || a.length <= b.length || a.length > b.length + Math.max(3, b.length * 0.5) || b.length < 2) return false;
  let i = 0;
  for (const c of a) if (c === b[i]) i++;
  return i === b.length && textPlausibility(full) >= textPlausibility(part) - 0.05;
}

const scaledBox = (b, k) => ({ x0: b.x0 * k, y0: b.y0 * k, x1: b.x1 * k, y1: b.y1 * k });

/** Line zones around words in which the rule-free view differs from the picture. */
function captionsOnRules(px, clean, W, H, words) {
  const zones = [];
  for (const w of words) {
    const h = Math.max(6, w.y1 - w.y0);
    if (h > 40) continue;
    // Letters lost to the rule leave a gap beside the word: look around it.
    const box = { x0: Math.max(0, Math.floor(w.x0 - h * 1.5)), y0: Math.max(0, Math.floor(w.y0 - h * 0.35)), x1: Math.min(W - 1, Math.ceil(w.x1 + h * 1.5)), y1: Math.min(H - 1, Math.ceil(w.y1 + h * 0.35)) };
    let changed = 0;
    for (let y = box.y0; y <= box.y1; y++) for (let x = box.x0; x <= box.x1; x++) if (px[(y * W + x) * 4] !== clean[(y * W + x) * 4] || px[(y * W + x) * 4 + 2] !== clean[(y * W + x) * 4 + 2]) changed++;
    if (changed < h * 0.6) continue;
    const mate = zones.find(z => box.x0 <= z.x1 && z.x0 <= box.x1 && box.y0 <= z.y1 && z.y0 <= box.y1);
    if (mate) { mate.x0 = Math.min(mate.x0, box.x0); mate.y0 = Math.min(mate.y0, box.y0); mate.x1 = Math.max(mate.x1, box.x1); mate.y1 = Math.max(mate.y1, box.y1); }
    else zones.push(box);
  }
  return zones;
}

/**
 * A line of words read across the edge of a shape falls apart there: between
 * the words stands an edge that is taller than the lettering.
 */
function splitAtWalls(line, px, W, H, back) {
  let words = (line.words || []).slice().sort((a, b) => a.bbox.x0 - b.bbox.x0);
  if (words.length < 2) return [line];
  const middle = list => list.slice().sort((p, q) => p - q)[list.length >> 1];
  const tall = middle(words.map(w => w.bbox.y1 - w.bbox.y0)) * back, at = middle(words.map(w => (w.bbox.y0 + w.bbox.y1) / 2)) * back;
  const y0 = Math.max(0, Math.round(at - tall)), y1 = Math.min(H - 1, Math.round(at + tall));
  const edge = (x, y) => {
    if (x < 1 || x + 1 >= W) return false;
    const i = (y * W + x - 1) * 4, j = i + 8;
    return (Math.abs(px[i] - px[j]) + Math.abs(px[i + 1] - px[j + 1]) + Math.abs(px[i + 2] - px[j + 2])) / 3 > 14;
  };
  // The edge may lean or bend: it is followed row by row, up and down.
  const follow = (x, step) => {
    let miss = 0;
    for (let y = Math.round(at) + step; y >= y0 && y <= y1; y += step) {
      const d = [0, 1, -1, 2, -2, 3, -3].find(k => edge(x + k, y));
      if (d === undefined) { if (++miss > 2) return false; } else { x += d; miss = 0; }
    }
    return true;
  };
  const wall = (from, to) => {
    for (let x = Math.ceil(from); x <= to; x++) if (edge(x, Math.round(at)) && follow(x, -1) && follow(x, 1)) return true;
    return false;
  };
  // A doubtful word right on such an edge is the edge itself.
  const all = words.length;
  words = words.filter(w => (w.conf ?? 100) >= 60 || !wall(w.bbox.x0 * back, w.bbox.x1 * back));
  if (!words.length) return [line];
  const out = [[words[0]]];
  for (let i = 1; i < words.length; i++) {
    const from = words[i - 1].bbox.x1 * back, to = words[i].bbox.x0 * back;
    if (to - from >= 4 && wall(from, to)) out.push([]);
    out.at(-1).push(words[i]);
  }
  if (out.length < 2 && words.length === all) return [line];
  // A single doubtful sign beyond the edge is an arrow head or a pictogram.
  return out.flatMap(list => clusterOcrWords(list)).filter(part => (part.text.match(/[\p{L}\p{N}]/gu) || []).length > 1 || part.conf >= 75);
}

function splitBelowSymbols(line, symbols, back) {
  const words = (line.words || []).slice().sort((a, b) => a.bbox.x0 - b.bbox.x0);
  if (words.length < 2) return [line];
  const h = Math.max(...words.map(w => w.bbox.y1 - w.bbox.y0)), out = [];
  // Pictogram whose caption zone the words stand in.
  const above = group => {
    const x = (group[0].bbox.x0 + group.at(-1).bbox.x1) / 2 * back, y = group[0].bbox.y0 * back;
    return symbols.find(s => !s.overlay && Math.abs(x - (s.x0 + s.x1) / 2) <= (s.x1 - s.x0) * 0.75 && y > s.y1 - 3 && y < s.y1 + h * back * 3.4) || null;
  };
  let group = [words[0]];
  for (let i = 1; i < words.length; i++) {
    const gap = words[i].bbox.x0 - words[i - 1].bbox.x1;
    if (gap > h * 0.55) {
      const left = above(group), right = above(words.slice(i, i + 1));
      if (left && right && left !== right) { out.push(group); group = []; }
    }
    group.push(words[i]);
  }
  if (!out.length) return [line];
  out.push(group);
  return out.flatMap(list => clusterOcrWords(list));
}

function clusterOcrWords(words) {
  const usable = (words || []).filter(w => w.text && w.text.trim() && (w.conf ?? 0) >= 22
    && /[\p{L}\p{N}]/u.test(w.text));
  usable.sort((a, b) => ((a.bbox.y0 + a.bbox.y1) - (b.bbox.y0 + b.bbox.y1)) || a.bbox.x0 - b.bbox.x0);
  const rows = [];
  for (const word of usable) {
    const b = word.bbox, wh = Math.max(1, b.y1 - b.y0);
    let best = null, bestOverlap = 0;
    for (const row of rows) {
      const overlap = Math.min(b.y1, row.y1) - Math.max(b.y0, row.y0);
      const ratio = overlap / Math.max(1, Math.min(wh, row.y1 - row.y0));
      const centerDelta = Math.abs((b.y0 + b.y1 - row.y0 - row.y1) / 2);
      const sameBaselineBand = centerDelta <= Math.max(3, 0.72 * Math.min(wh, row.y1 - row.y0));
      if (ratio > 0.42 && sameBaselineBand && ratio > bestOverlap) { best = row; bestOverlap = ratio; }
    }
    if (best) {
      best.words.push(word);
      best.x0 = Math.min(best.x0, b.x0); best.x1 = Math.max(best.x1, b.x1);
      best.y0 = Math.min(best.y0, b.y0); best.y1 = Math.max(best.y1, b.y1);
    } else {
      rows.push({ words: [word], x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1 });
    }
  }
  const lines = [];
  for (const row of rows) {
    const sorted = row.words.slice().sort((a, b) => a.bbox.x0 - b.bbox.x0);
    let group = [];
    const flush = () => {
      if (!group.length) return;
      const x0 = Math.min(...group.map(w => w.bbox.x0));
      const y0 = Math.min(...group.map(w => w.bbox.y0));
      const x1 = Math.max(...group.map(w => w.bbox.x1));
      const y1 = Math.max(...group.map(w => w.bbox.y1));
      const weight = group.reduce((sum, w) => sum + Math.max(1, (w.bbox.x1 - w.bbox.x0)), 0);
      const conf = group.reduce((sum, w) => sum + (w.conf ?? 0) * Math.max(1, w.bbox.x1 - w.bbox.x0), 0) / weight;
      const styleWeight = group.reduce((sum, w) => sum + Math.max(1, String(w.text || '').length), 0);
      const boldWeight = group.reduce((sum, w) => sum + (w.bold ? Math.max(1, String(w.text || '').length) : 0), 0);
      const italicWeight = group.reduce((sum, w) => sum + (w.italic ? Math.max(1, String(w.text || '').length) : 0), 0);
      const fontSizes = group.map(w => w.fontSize).filter(Number.isFinite).sort((a, b) => a - b);
      const emSamples = group.flatMap(w => w.emSamples || []).filter(Number.isFinite).sort((a, b) => a - b);
      lines.push({
        text: group.map(w => w.text.trim()).join(' '), conf, bbox: { x0, y0, x1, y1 },
        emPx: emSamples.length >= 2 ? emSamples[(emSamples.length - 1) >> 1] : null,
        words: group.slice(),
        bold: boldWeight / Math.max(1, styleWeight) >= 0.55,
        italic: italicWeight / Math.max(1, styleWeight) >= 0.55,
        fontSize: fontSizes.length ? fontSizes[(fontSizes.length / 2) | 0] : null,
      });
      group = [];
    };
    for (const word of sorted) {
      if (group.length) {
        const prev = group[group.length - 1];
        const lineH = Math.max(prev.bbox.y1 - prev.bbox.y0, word.bbox.y1 - word.bbox.y0);
        const gap = word.bbox.x0 - prev.bbox.x1;
        if (gap > Math.max(24, lineH * 1.8)) flush();
      }
      group.push(word);
    }
    flush();
  }
  return lines;
}

// Arrow heads and connector ends touching a caption are routinely read as
// guillemets, angle brackets or dashes at the edge of the OCR line.
const ARROW_GLYPHS = /^[»«<>‹›→←↑↓⟶⟵=~|\-–—]+$/u;

/**
 * Drop arrow-like glyphs at both ends of an OCR line (whole edge words or
 * edge symbols glued to a word) when their pixels belong to a long stroke
 * (`onStroke(box)`), and shrink the box to the remaining symbols, so the
 * caption box does not reach into the neighbouring connector or border.
 * Genuine lettering such as UML «stereotypes» is isolated ink and stays.
 */
function trimArrowGlyphs(line, onStroke) {
  if (!line?.words?.length) return line;
  const words = line.words.map(word => ({ ...word, symbols: (word.symbols || []).slice() }));
  const strokeGlyph = (text, box) => ARROW_GLYPHS.test(String(text || '').trim()) && box && (/^[<>←→—–=~-]*[<>←→—][<>←→—–=~-]*$/u.test(String(text).trim()) || onStroke(box));
  let changed = false;
  // A dash and the head beside it read as "=": no caption begins or ends so.
  const strokeWord = word => strokeGlyph(word.text, word.bbox) || /^[=~]+$/.test(String(word.text).trim());
  while (words.length > 1 && strokeWord(words[0])) { words.shift(); changed = true; }
  while (words.length > 1 && strokeWord(words.at(-1))) { words.pop(); changed = true; }
  const first = words[0], last = words.at(-1);
  while (first.symbols.length > 1 && strokeGlyph(first.symbols[0].text, first.symbols[0].bbox)) {
    first.symbols.shift(); first.trimmed = first.lead = true; changed = true;
  }
  while (last.symbols.length > 1 && strokeGlyph(last.symbols.at(-1).text, last.symbols.at(-1).bbox)) {
    last.symbols.pop(); last.trimmed = last.trail = true; changed = true;
  }
  if (!changed) return line;
  const boxes = words.map(word => {
    if (!word.trimmed) return word.bbox;
    const b = word.symbols.map(symbol => symbol.bbox);
    return {
      x0: Math.min(...b.map(item => item.x0)), y0: Math.min(...b.map(item => item.y0)),
      x1: Math.max(...b.map(item => item.x1)), y1: Math.max(...b.map(item => item.y1)),
    };
  });
  const text = words.map(word => {
    let value = String(word.text || '');
    if (word.lead) value = value.replace(/^[»«<>‹›→←↑↓⟶⟵=~|\-–—]+/u, '');
    if (word.trail) value = value.replace(/[»«<>‹›→←↑↓⟶⟵=~|\-–—]+$/u, '');
    return value;
  }).join(' ').trim();
  return {
    ...line, words, text,
    bbox: {
      x0: Math.min(...boxes.map(b => b.x0)), y0: Math.min(...boxes.map(b => b.y0)),
      x1: Math.max(...boxes.map(b => b.x1)), y1: Math.max(...boxes.map(b => b.y1)),
    },
  };
}

function ocrLineQuality(line) {
  const text = line.text || '';
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const alnum = (text.match(/[\p{L}\p{N}]/gu) || []).length;
  const noise = Math.max(0, text.length - alnum - Math.max(0, words - 1));
  return (line.conf ?? 0) + Math.min(12, Math.max(0, words - 1) * 3)
    + (line.source === 'clean' ? 2 : 0) - noise * 1.5;
}

function estimateBackground(px, W, H) {
  // Only the outermost pixel row is a safe background sample: reference inputs
  // may carry soft border glows or vignettes just a few pixels inside, and any
  // deeper ring shifts the estimate enough to corrupt the foreground mask.
  const rs = [], gs = [], bs = [], alphas = [];
  const push = (x, y) => {
    const p = (y * W + x) * 4;
    rs.push(px[p]); gs.push(px[p + 1]); bs.push(px[p + 2]); alphas.push(px[p + 3]);
  };
  const stepX = Math.max(1, (W / 200) | 0), stepY = Math.max(1, (H / 200) | 0);
  for (let x = 0; x < W; x += stepX) { push(x, 0); push(x, H - 1); }
  for (let y = 0; y < H; y += stepY) { push(0, y); push(W - 1, y); }
  return [median(rs), median(gs), median(bs), median(alphas)];
}

function otsu(gray) {
  const hist = new Float64Array(256);
  for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
  const total = gray.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0, wB = 0, maxVar = 0, threshold = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB, mF = (sum - sumB) / wF;
    const v = wB * wF * (mB - mF) * (mB - mF);
    if (v > maxVar) { maxVar = v; threshold = t; }
  }
  return threshold;
}

function median(arr) {
  if (!arr.length) return 0;
  const s = Array.from(arr).sort((a, b) => a - b);
  return s[(s.length / 2) | 0];
}

function samplePixels(pixels, max = 600) {
  if (pixels.length <= max) return pixels;
  const out = [];
  const step = pixels.length / max;
  for (let i = 0; i < pixels.length; i += step) out.push(pixels[i | 0]);
  return out;
}

function medianColor(pixelIdxs, px) {
  if (!pixelIdxs || !pixelIdxs.length) return '#000000';
  const rs = [], gs = [], bs = [];
  for (const idx of pixelIdxs) {
    const p = idx * 4;
    rs.push(px[p]); gs.push(px[p + 1]); bs.push(px[p + 2]);
  }
  return rgbHex(median(rs), median(gs), median(bs));
}

function rgbHex(r, g, b) {
  const h = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return '#' + h(r) + h(g) + h(b);
}

/** Dominant flat-color region in a thin ring immediately around an OCR bbox. */
function surroundingRegionId(t, regionLabels, W, H) {
  const x0 = Math.max(0, Math.floor(t.x0) - 3), y0 = Math.max(0, Math.floor(t.y0) - 3);
  const x1 = Math.min(W - 1, Math.ceil(t.x1) + 3), y1 = Math.min(H - 1, Math.ceil(t.y1) + 3);
  const counts = new Map();
  const add = (x, y) => {
    const id = regionLabels[y * W + x];
    counts.set(id, (counts.get(id) || 0) + 1);
  };
  for (let x = x0; x <= x1; x += 2) { add(x, y0); add(x, y1); }
  for (let y = y0 + 1; y < y1; y += 2) { add(x0, y); add(x1, y); }
  let best = null, bestN = -1;
  for (const [id, n] of counts) if (n > bestN) { best = id; bestN = n; }
  return best;
}

/**
 * Estimate glyph color from the two strongest quantized color populations in
 * a text bbox. The dominant population is its background; the strongest
 * sufficiently contrasting minority is the ink (works for dark-on-light and
 * inverted light-on-dark labels alike).
 */
function estimateInkColor(px, W, H, b) {
  const colors = textColors(px, W, H, b);
  return colors ? rgbHex(colors.ink[0], colors.ink[1], colors.ink[2]) : null;
}

/** Background (dominant) and ink (strongest contrasting minority) colors of a text box. */
function textColors(px, W, H, b) {
  const x0 = Math.max(0, Math.floor(b.x0)), y0 = Math.max(0, Math.floor(b.y0));
  const x1 = Math.min(W - 1, Math.ceil(b.x1)), y1 = Math.min(H - 1, Math.ceil(b.y1));
  const bins = new Map();
  let total = 0;
  const step = Math.max(1, Math.floor(Math.sqrt(((x1 - x0 + 1) * (y1 - y0 + 1)) / 5000)));
  for (let y = y0; y <= y1; y += step) {
    for (let x = x0; x <= x1; x += step) {
      const p = (y * W + x) * 4;
      const qr = px[p] >> 4, qg = px[p + 1] >> 4, qb = px[p + 2] >> 4;
      const key = (qr << 8) | (qg << 4) | qb;
      const entry = bins.get(key) || { n: 0, sr: 0, sg: 0, sb: 0 };
      entry.n++; entry.sr += px[p]; entry.sg += px[p + 1]; entry.sb += px[p + 2];
      bins.set(key, entry); total++;
    }
  }
  const entries = [...bins.values()].sort((a, b2) => b2.n - a.n);
  if (entries.length < 2) return null;
  const base = entries[0];
  const br = base.sr / base.n, bgc = base.sg / base.n, bb = base.sb / base.n;
  let best = null, bestScore = -1;
  for (const e of entries.slice(1, 20)) {
    if (e.n < Math.max(2, total * 0.006)) continue;
    const r = e.sr / e.n, g = e.sg / e.n, bl = e.sb / e.n;
    const d = (Math.abs(r - br) + Math.abs(g - bgc) + Math.abs(bl - bb)) / 3;
    if (d < 38) continue;
    const score = e.n * Math.min(180, d);
    if (score > bestScore) { bestScore = score; best = [r, g, bl]; }
  }
  return best ? { bg: [br, bgc, bb], ink: best } : null;
}

// Share of the em box above the baseline for flat cap/ascender tops and for
// the x-height, averaged over common UI fonts (Arial/Helvetica, Segoe, SF,
// Roboto, Verdana, Georgia: caps 0.69-0.73, x-height 0.48-0.55).
const CAP_EM = 0.72, XHEIGHT_EM = 0.52;

/**
 * Em size (px) of a single text line measured on the source pixels. Glyphs
 * are segmented at 50 % ink coverage (ink/background unmixing); their top and
 * bottom edges are refined to sub-pixel precision from the partially covered
 * rows. The baseline is the typical glyph bottom (descenders excluded), the
 * cap/ascender line the typical top of the tallest glyph group; the em
 * follows from the font-independent cap-height share. Lines made of x-height
 * letters only (per OCR text) use the x-height share instead.
 */
function measureTextEm(px, W, H, box, text = null) {
  const lineH = Math.max(4, box.y1 - box.y0 + 1);
  const padY = Math.max(2, Math.round(lineH * 0.35));
  const x0 = Math.max(0, Math.floor(box.x0) - 2), x1 = Math.min(W - 1, Math.ceil(box.x1) + 2);
  const y0 = Math.max(0, Math.floor(box.y0) - padY), y1 = Math.min(H - 1, Math.ceil(box.y1) + padY);
  const w = x1 - x0 + 1, h = y1 - y0 + 1;
  if (w < 3 || h < 5 || w * h > 400000) return null;
  const colors = textColors(px, W, H, box);
  if (!colors) return null;
  const { bg, ink } = colors;
  const d = [ink[0] - bg[0], ink[1] - bg[1], ink[2] - bg[2]];
  const d2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];
  if (d2 < 2500) return null;
  const alpha = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = ((y0 + y) * W + x0 + x) * 4;
      const a = ((px[p] - bg[0]) * d[0] + (px[p + 1] - bg[1]) * d[1] + (px[p + 2] - bg[2]) * d[2]) / d2;
      alpha[y * w + x] = a < 0 ? 0 : a > 1 ? 1 : a;
    }
  }
  const seen = new Uint8Array(w * h);
  const glyphs = [];
  const stack = [];
  for (let start = 0; start < w * h; start++) {
    if (seen[start] || alpha[start] < 0.5) continue;
    seen[start] = 1; stack.push(start);
    const cells = [];
    let gx0 = w, gx1 = 0, gy0 = h, gy1 = 0, border = false;
    while (stack.length) {
      const i = stack.pop();
      cells.push(i);
      const x = i % w, y = (i / w) | 0;
      if (x < gx0) gx0 = x; if (x > gx1) gx1 = x;
      if (y < gy0) gy0 = y; if (y > gy1) gy1 = y;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) border = true;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const j = ny * w + nx;
          if (!seen[j] && alpha[j] >= 0.5) { seen[j] = 1; stack.push(j); }
        }
      }
    }
    // Strokes crossing the region (box borders, connectors, neighbour lines)
    // touch its border; genuine glyphs of this line do not.
    if (border || cells.length < 3) continue;
    let topA = 0, aboveA = 0, botA = 0, belowA = 0;
    for (const i of cells) {
      const y = (i / w) | 0;
      if (y === gy0) {
        topA = Math.max(topA, alpha[i]);
        if (y > 0) aboveA = Math.max(aboveA, alpha[i - w]);
      }
      if (y === gy1) {
        botA = Math.max(botA, alpha[i]);
        if (y < h - 1) belowA = Math.max(belowA, alpha[i + w]);
      }
    }
    glyphs.push({
      top: gy0 + (1 - topA) - Math.min(0.5, aboveA),
      bottom: gy1 + botA + Math.min(0.5, belowA),
      width: gx1 - gx0 + 1,
    });
  }
  if (!glyphs.length) return null;
  const maxHeight = Math.max(...glyphs.map(g => g.bottom - g.top));
  const body = glyphs.filter(g => g.bottom - g.top >= maxHeight * 0.35);
  const median = values => { const v = values.slice().sort((a, b) => a - b); return v[(v.length - 1) >> 1]; };
  const medBottom = median(body.map(g => g.bottom));
  const span = medBottom - Math.min(...body.map(g => g.top));
  if (span < 3) return null;
  const baseline = median(body.filter(g => g.bottom <= medBottom + span * 0.12).map(g => g.bottom));
  const heights = body.map(g => baseline - g.top).filter(v => v > 0);
  if (!heights.length) return null;
  const tallest = Math.max(...heights);
  const tall = heights.filter(v => v >= tallest * 0.86);
  const xOnly = typeof text === 'string' && /[\p{L}\p{N}]/u.test(text)
    && !/[\p{Lu}\p{Lt}\p{N}bdfhkltß]/u.test(text);
  const em = median(tall) / (xOnly ? XHEIGHT_EM : CAP_EM);
  return em >= 3 ? em : null;
}

/** Bold lettering: the stems are clearly thicker in relation to the size. */
function isBoldLine(px, W, H, t) {
  const colors = textColors(px, W, H, t), em = t.emPx || (t.y1 - t.y0) / 0.85;
  if (!colors || em < 7) return false;
  const { bg, ink } = colors, d = [0, 1, 2].map(k => ink[k] - bg[k]), d2 = d[0] * d[0] + d[1] * d[1] + d[2] * d[2] || 1;
  const stems = [];
  for (let y = Math.max(0, Math.round(t.y0)); y <= Math.min(H - 1, Math.round(t.y1)); y++) {
    let mass = 0, peak = 0;
    for (let x = Math.max(0, Math.floor(t.x0)); x <= Math.min(W - 1, Math.ceil(t.x1) + 1); x++) {
      const p = (y * W + x) * 4;
      const a = Math.max(0, Math.min(1, ((px[p] - bg[0]) * d[0] + (px[p + 1] - bg[1]) * d[1] + (px[p + 2] - bg[2]) * d[2]) / d2));
      if (a > 0.12) { mass += a; peak = Math.max(peak, a); continue; }
      if (peak > 0.5 && mass < em * 0.32) stems.push(mass);
      mass = 0; peak = 0;
    }
  }
  if (stems.length < 12) return !!t.bold;
  stems.sort((a, b) => a - b);
  return stems[stems.length >> 1] >= em * (em < 10.5 ? 0.2 : 0.158);
}

/** 8-connected components of a mask: label image plus component records. */
function connectedComponents(fg, W, H) {
  const N = W * H, labels = new Int32Array(N).fill(-1), comps = [], stack = new Int32Array(N);
  for (let start = 0; start < N; start++) {
    if (!fg[start] || labels[start] !== -1) continue;
    const lbl = comps.length, pixels = [];
    let sp = 0, x0 = W, y0 = H, x1 = 0, y1 = 0;
    stack[sp++] = start; labels[start] = lbl;
    while (sp) {
      const idx = stack[--sp];
      pixels.push(idx);
      const x = idx % W, y = (idx / W) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= H) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= W) continue;
          const nidx = ny * W + nx;
          if (fg[nidx] && labels[nidx] === -1) { labels[nidx] = lbl; stack[sp++] = nidx; }
        }
      }
    }
    comps.push({ lbl, pixels, x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1, area: pixels.length, kind: null });
  }
  return { labels, comps };
}

/** Mean absolute RGB distance between a hex color and an [r,g,b] triple. */
function hexDistToRgb(hex, rgb) {
  if (!hex) return 255;
  const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
  return (Math.abs(r - rgb[0]) + Math.abs(g - rgb[1]) + Math.abs(b - rgb[2])) / 3;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function clampFont(pxSize) {
  return Math.max(7, Math.min(110, Math.round(pxSize)));
}

/**
 * draw.io font size (px, i.e. the em size) of a text line. Preferred source
 * is the glyph-measured em (OCR symbol boxes / glyph components). Otherwise
 * the line box height is divided by the vertical zones its characters span:
 * cap/ascender top ~0.72 em (x-height-only text ~0.54 em) plus ~0.2 em when
 * a descender is present.
 */
function labelFontSize(label, f) {
  const text = String(label.text || '').split('\n')[0];
  const top = /[\p{Lu}\p{N}bdfhijkl'"!?()[\]{}\/|]/u.test(text) ? 0.72 : 0.54;
  const bottom = /[gjpqy,;()[\]{}\/|]/.test(text) ? 0.2 : 0;
  const byLine = Math.max(1, label.lineH || 0) / (top + bottom);
  // A connector through the caption or a neighbouring outline can be taken for
  // a glyph; such a size contradicts the height and the width of the line.
  const units = [...text].reduce((sum, c) => sum + (/[MW@%&mw]/.test(c) ? 0.85 : /[ilIjtf1.,:;'|()[\] ]/.test(c) ? 0.31 : 0.56), 0);
  const byWidth = Number.isFinite(label.x1) && !String(label.text || '').includes('\n') && units > 2 ? (label.x1 - label.x0) / units : null;
  const em = label.emPx;
  if (Number.isFinite(em) && em > 0 && (!byWidth || em <= byWidth * 1.35)) return clampFont(em * f);
  return clampFont(Math.min(byLine, byWidth || Infinity) * f);
}

function bboxIoU(a, b) {
  const ix = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0) + 1;
  const iy = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0) + 1;
  if (ix <= 0 || iy <= 0) return 0;
  const inter = ix * iy;
  const areaA = (a.x1 - a.x0 + 1) * (a.y1 - a.y0 + 1);
  const areaB = (b.x1 - b.x0 + 1) * (b.y1 - b.y0 + 1);
  return inter / (areaA + areaB - inter);
}

/**
 * Merge collinear line fragments whose facing ends are close (anti-aliasing
 * splits) or whose gap is bridged by a recognized text label (labels drawn
 * ON the connector chop it in two). Mutates the array in place.
 */
function mergeCollinearLines(lines, textLabels, { allowCurvedLabels = true, shapes = [] } = {}) {
  let mergeCount = 0;
  const labelInGap = (a, b) => {
    const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
    const dx = b.x - a.x, dy = b.y - a.y;
    const len2 = dx * dx + dy * dy;
    let best = null, bestScore = Infinity;
    for (const t of textLabels) {
      const lineH = Math.max(1, t.lineH || t.y1 - t.y0 + 1);
      const pad = Math.max(6, Math.min(14, lineH * 0.55));
      const cx = (t.x0 + t.x1) / 2, cy = (t.y0 + t.y1) / 2;
      const projection = len2 ? ((cx - a.x) * dx + (cy - a.y) * dy) / len2 : 0.5;
      if (projection < -0.12 || projection > 1.12) continue;
      const distance = pointSegDist(cx, cy, a, b);
      const midpointInside = mx >= t.x0 - pad && mx <= t.x1 + pad
        && my >= t.y0 - pad && my <= t.y1 + pad;
      if (!midpointInside && distance > Math.max(9, lineH * 0.82)) continue;
      const score = distance + Math.abs(projection - 0.5) * 8;
      if (score < bestScore) { best = t; bestScore = score; }
    }
    return best;
  };
  const angleBetween = (a, b) => {
    const la = Math.hypot(a.x, a.y), lb = Math.hypot(b.x, b.y);
    if (!la || !lb) return Math.PI;
    const c = Math.max(-1, Math.min(1, (a.x * b.x + a.y * b.y) / (la * lb)));
    return Math.acos(c);
  };
  const orientRoute = (line, endpoint, atEnd) => {
    const route = (line.route && line.route.length >= 2 ? line.route : [line.e1, line.e2]).slice();
    const firstD = Math.hypot(route[0].x - endpoint.x, route[0].y - endpoint.y);
    const lastD = Math.hypot(route[route.length - 1].x - endpoint.x, route[route.length - 1].y - endpoint.y);
    if ((atEnd && firstD < lastD) || (!atEnd && lastD < firstD)) route.reverse();
    return route;
  };
  const routeTortuosity = route => {
    if (!route || route.length < 2) return Infinity;
    let length = 0;
    for (let i = 1; i < route.length; i++) {
      length += Math.hypot(route[i].x - route[i - 1].x, route[i].y - route[i - 1].y);
    }
    return length / Math.max(1, Math.hypot(route.at(-1).x - route[0].x, route.at(-1).y - route[0].y));
  };
  const routeLength = route => {
    let length = 0;
    for (let i = 1; i < route.length; i++) {
      length += Math.hypot(route[i].x - route[i - 1].x, route[i].y - route[i - 1].y);
    }
    return length;
  };
  const tangentAt = (route, atEnd, thickness) => {
    const endpoint = atEnd ? route.at(-1) : route[0];
    const step = atEnd ? -1 : 1;
    let index = atEnd ? route.length - 2 : 1;
    while (index >= 0 && index < route.length
        && Math.hypot(route[index].x - endpoint.x, route[index].y - endpoint.y)
          < Math.max(3, thickness * 1.25)) index += step;
    const neighbour = route[Math.max(0, Math.min(route.length - 1, index))];
    return atEnd
      ? { x: endpoint.x - neighbour.x, y: endpoint.y - neighbour.y }
      : { x: neighbour.x - endpoint.x, y: neighbour.y - endpoint.y };
  };
  const anchorBox = label => ({
    x0: label.x0, y0: label.y0, x1: label.x1, y1: label.y1,
    x: (label.x0 + label.x1) / 2, y: (label.y0 + label.y1) / 2,
    w: label.x1 - label.x0 + 1, h: label.y1 - label.y0 + 1,
  });
  const compatibleAnchor = (line, next) => {
    if (!line.bridgeAnchor) return true;
    const previous = line.bridgeAnchor;
    const px0 = previous.x0 ?? previous.x - previous.w / 2;
    const px1 = previous.x1 ?? previous.x + previous.w / 2;
    const py0 = previous.y0 ?? previous.y - previous.h / 2;
    const py1 = previous.y1 ?? previous.y + previous.h / 2;
    const dx = Math.max(next.x0 - px1, px0 - next.x1, 0);
    const dy = Math.max(next.y0 - py1, py0 - next.y1, 0);
    // Stacked lines of one caption overlap horizontally and have only a small
    // vertical gap.  Spatially separate captions must never become stepping
    // stones for one giant connector.
    return dx <= Math.max(10, Math.min(previous.h, next.h) * 0.75)
      && dy <= Math.max(12, Math.min(previous.h, next.h) * 0.9);
  };
  const gapCrossesShape = (a, b, label = null) => {
    const distance = Math.hypot(b.x - a.x, b.y - a.y);
    if (distance < 8) return false;
    const samples = Math.max(5, Math.min(25, Math.ceil(distance / 6)));
    return shapes.some(shape => {
      if (shape.dashedFrame || shape.structuralRole === 'annotation') return false;
      if (shape.w * shape.h < 500 || Math.min(shape.w, shape.h) < 12) return false;
      if (label) {
        const sx = (shape.x0 + shape.x1) / 2, sy = (shape.y0 + shape.y1) / 2;
        const labelArea = (label.x1 - label.x0 + 1) * (label.y1 - label.y0 + 1);
        if (sx >= label.x0 - 6 && sx <= label.x1 + 6 && sy >= label.y0 - 6 && sy <= label.y1 + 6
            && shape.w * shape.h <= labelArea * 2.2) return false;
      }
      const inset = Math.max(2, Math.min(6, Math.min(shape.w, shape.h) * 0.08));
      if (shape.x1 - shape.x0 <= inset * 2 || shape.y1 - shape.y0 <= inset * 2) return false;
      let inside = 0;
      for (let step = 1; step < samples; step++) {
        const t = step / samples;
        const x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t;
        if (x > shape.x0 + inset && x < shape.x1 - inset
            && y > shape.y0 + inset && y < shape.y1 - inset) inside++;
      }
      return inside >= 2;
    });
  };
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < lines.length; i++) {
      for (let j = i + 1; j < lines.length; j++) {
        const a = lines[i], b = lines[j];
        if (!!a.dashed !== !!b.dashed) continue;
        // Relations decomposed from one line tree share their trunk on purpose.
        if (a.skeletonTreeId && a.skeletonTreeId === b.skeletonTreeId) continue;
        let best = null, bestD = Infinity;
        for (const [pa, pb] of [[a.e1, b.e1], [a.e1, b.e2], [a.e2, b.e1], [a.e2, b.e2]]) {
          const d = Math.hypot(pa.x - pb.x, pa.y - pb.y);
          if (d < bestD) { bestD = d; best = [pa, pb]; }
        }
        const labelAtJoint = labelInGap(best[0], best[1]);
        let labelGapLimit = 0;
        if (labelAtJoint) {
          const gapDx = best[1].x - best[0].x, gapDy = best[1].y - best[0].y;
          const gapLen = Math.hypot(gapDx, gapDy) || 1;
          const ux = gapDx / gapLen, uy = gapDy / gapLen;
          const labelW = labelAtJoint.x1 - labelAtJoint.x0 + 1;
          const labelH = labelAtJoint.y1 - labelAtJoint.y0 + 1;
          const projectedSpan = Math.abs(ux) * labelW + Math.abs(uy) * labelH;
          // The caption itself defines the admissible interruption length.
          // A fixed pixel cap breaks legitimately long labels after scaling;
          // the projection/centre/tangent and shape-crossing checks below are
          // the actual safeguards against unrelated collinear strokes.
          labelGapLimit = Math.max(90, projectedSpan + Math.max(36, labelH * 1.8));
        }
        const gapLabel = labelAtJoint && bestD <= labelGapLimit ? labelAtJoint : null;
        const withLabel = !!gapLabel;
        if (gapCrossesShape(best[0], best[1], gapLabel)) continue;
        const routeA = orientRoute(a, best[0], true);
        const routeB = orientRoute(b, best[1], false);
        if (routeTortuosity(routeA) > 1.8 || routeTortuosity(routeB) > 1.8) continue;
        const curvedLabelBridge = withLabel && allowCurvedLabels;
        if (withLabel) {
          const anchor = anchorBox(gapLabel);
          if (!compatibleAnchor(a, anchor) || !compatibleAnchor(b, anchor)) continue;
        }
        if (bestD > 22 && !withLabel) continue;
        // same orientation
        const angA = Math.atan2(a.e2.y - a.e1.y, a.e2.x - a.e1.x);
        const angB = Math.atan2(b.e2.y - b.e1.y, b.e2.x - b.e1.x);
        let dAng = Math.abs(angA - angB) % Math.PI;
        if (dAng > Math.PI / 2) dAng = Math.PI - dAng;
        if (!curvedLabelBridge && dAng > (withLabel ? 0.28 : 0.38)) continue;
        // the joint must lie IN LINE, not sideways (parallel lines stay apart)
        if (bestD > 4) {
          const joint = { x: best[1].x - best[0].x, y: best[1].y - best[0].y };
          const tangentA = tangentAt(routeA, true, a.thickness || 1);
          const tangentB = tangentAt(routeB, false, b.thickness || 1);
          const tolerance = curvedLabelBridge ? 0.58 : withLabel ? 0.34 : 0.48;
          const tangentFits = angleBetween(tangentA, joint) <= tolerance
            && angleBetween(joint, tangentB) <= tolerance
            && angleBetween(tangentA, tangentB) <= (curvedLabelBridge ? 1.25 : tolerance * 1.55);
          if (!tangentFits) continue;
          if (withLabel) {
            const lc = { x: (gapLabel.x0 + gapLabel.x1) / 2, y: (gapLabel.y0 + gapLabel.y1) / 2 };
            const gapLen2 = joint.x * joint.x + joint.y * joint.y;
            const projection = gapLen2
              ? ((lc.x - best[0].x) * joint.x + (lc.y - best[0].y) * joint.y) / gapLen2 : 0.5;
            const labelH = Math.max(1, gapLabel.lineH || gapLabel.y1 - gapLabel.y0 + 1);
            if (projection < -0.08 || projection > 1.08
                || pointSegDist(lc.x, lc.y, best[0], best[1]) > Math.max(9, labelH * 0.82)) continue;
          }
        }
        const joinedRoute = routeA.concat(routeB);
        const joinedKind = classifyLineRoute(joinedRoute);
        if (!curvedLabelBridge && joinedKind === 'curved' && routeTortuosity(joinedRoute) > 1.16) continue;
        const lengthA = Math.max(1, a.pathLen || routeLength(routeA));
        const lengthB = Math.max(1, b.pathLen || routeLength(routeB));
        a.thickness = ((a.thickness || 1) * lengthA + (b.thickness || 1) * lengthB)
          / (lengthA + lengthB);
        a.pathLen = lengthA + lengthB + bestD;
        // Never route through the OCR box centre.  The missing physical stroke
        // is the smooth chord between its two measured facing endpoints.
        a.route = simplifyLineRoute(joinedRoute, a.thickness);
        a.e1 = a.route[0];
        a.e2 = a.route[a.route.length - 1];
        a.routeKind = classifyLineRoute(a.route);
        a.bridgeFragment = false;
        if (withLabel) {
          const nextAnchor = anchorBox(gapLabel);
          const previous = a.bridgeAnchor || b.bridgeAnchor;
          a.bridgeAnchor = previous ? {
            x0: Math.min(previous.x0 ?? previous.x - previous.w / 2, nextAnchor.x0),
            y0: Math.min(previous.y0 ?? previous.y - previous.h / 2, nextAnchor.y0),
            x1: Math.max(previous.x1 ?? previous.x + previous.w / 2, nextAnchor.x1),
            y1: Math.max(previous.y1 ?? previous.y + previous.h / 2, nextAnchor.y1),
            x: (previous.x + nextAnchor.x) / 2, y: (previous.y + nextAnchor.y) / 2,
            w: Math.max(previous.w, nextAnchor.w), h: previous.h + nextAnchor.h,
          } : nextAnchor;
        } else if (!a.bridgeAnchor && b.bridgeAnchor) a.bridgeAnchor = b.bridgeAnchor;
        if (a.pixels && b.pixels) a.pixels = a.pixels.concat(b.pixels);
        else a.pixels = a.pixels || b.pixels;
        if (a.strokeSample && b.strokeSample) a.strokeSample = a.strokeSample.concat(b.strokeSample);
        lines.splice(j, 1);
        mergeCount++;
        merged = true;
        break outer;
      }
    }
  }
  return mergeCount;
}

/** Mean absolute RGB distance between two hex colors. */
function hexDistToHex(a, b) {
  return hexDistToRgb(a, [parseInt(b.slice(1, 3), 16), parseInt(b.slice(3, 5), 16), parseInt(b.slice(5, 7), 16)]);
}

/** Contour pixels of component c that lie inside `box`. */
function sampleContourInBox(c, box, labels, W, H, max = 400) {
  const out = [];
  const step = Math.max(1, (c.pixels.length / 4000) | 0);
  for (let i = 0; i < c.pixels.length && out.length < max; i += step) {
    const idx = c.pixels[i];
    const x = idx % W, y = (idx / W) | 0;
    if (x < box.x0 || x > box.x1 || y < box.y0 || y > box.y1) continue;
    let isContour = false;
    for (let dy = -1; dy <= 1 && !isContour; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) { isContour = true; break; }
        if (labels[ny * W + nx] !== c.lbl) { isContour = true; break; }
      }
    }
    if (isContour) out.push(idx);
  }
  return out;
}

/** Sample contour pixels of a component (pixels with a non-component neighbor). */
function sampleContour(c, labels, W, H, max = 500) {
  const out = [];
  const step = Math.max(1, (c.pixels.length / 3000) | 0);
  for (let i = 0; i < c.pixels.length; i += step) {
    const idx = c.pixels[i];
    const x = idx % W, y = (idx / W) | 0;
    let isContour = false;
    for (let dy = -1; dy <= 1 && !isContour; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) { isContour = true; break; }
        if (labels[ny * W + nx] !== c.lbl) { isContour = true; break; }
      }
    }
    if (isContour) { out.push(idx); if (out.length >= max) break; }
  }
  return out.length ? out : samplePixels(c.pixels, max);
}

/**
 * Enclosed background regions ("holes") inside a component's bbox:
 * flood from the bbox border over non-component pixels; unreached clusters
 * are holes. Returns [{x0,y0,x1,y1,area,samplePixels,allPixels?}].
 */
function holeRegions(c, labels, W, { collectAll = false } = {}) {
  const w = c.w, h = c.h;
  if (w < 3 || h < 3) return [];
  const state = new Uint8Array(w * h); // 0 unknown, 1 component, 2 outside, 3 hole
  for (const idx of c.pixels) {
    const x = (idx % W) - c.x0, y = ((idx / W) | 0) - c.y0;
    state[y * w + x] = 1;
  }
  const stack = new Int32Array(w * h);
  let sp = 0;
  const pushIf = (li) => { if (state[li] === 0) { state[li] = 2; stack[sp++] = li; } };
  for (let x = 0; x < w; x++) { pushIf(x); pushIf((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { pushIf(y * w); pushIf(y * w + w - 1); }
  while (sp) {
    const li = stack[--sp];
    const x = li % w, y = (li / w) | 0;
    if (x > 0) pushIf(li - 1);
    if (x < w - 1) pushIf(li + 1);
    if (y > 0) pushIf(li - w);
    if (y < h - 1) pushIf(li + w);
  }
  const holes = [];
  for (let seed = 0; seed < w * h; seed++) {
    if (state[seed] !== 0) continue;
    let sp2 = 0;
    stack[sp2++] = seed;
    state[seed] = 3;
    let x0 = w, y0 = h, x1 = 0, y1 = 0, area = 0;
    const sample = [];
    const all = collectAll ? [] : null;
    while (sp2) {
      const li = stack[--sp2];
      const x = li % w, y = (li / w) | 0;
      area++;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      const gi = (y + c.y0) * W + (x + c.x0);
      if (sample.length < 400 && (area & 3) === 0) sample.push(gi);
      if (all) all.push(gi);
      const tryPush = (li2) => { if (state[li2] === 0) { state[li2] = 3; stack[sp2++] = li2; } };
      if (x > 0) tryPush(li - 1);
      if (x < w - 1) tryPush(li + 1);
      if (y > 0) tryPush(li - w);
      if (y < h - 1) tryPush(li + w);
    }
    holes.push({
      x0: x0 + c.x0, y0: y0 + c.y0, x1: x1 + c.x0, y1: y1 + c.y0,
      area, samplePixels: sample, allPixels: all,
    });
  }
  return holes;
}

/**
 * How much of the frame around a hole is component mass. Knocked-out glyphs
 * sit in massive fill (ratio near 1); the interior of a hollow box is only
 * bordered by a thin contour (ratio near 0). Sampled for speed.
 */
function holeRingFill(c, hole, labels, W, H) {
  const hw = hole.x1 - hole.x0 + 1, hh = hole.y1 - hole.y0 + 1;
  const pad = Math.max(6, Math.round(0.25 * Math.min(hw, hh)));
  const x0 = Math.max(0, hole.x0 - pad), y0 = Math.max(0, hole.y0 - pad);
  const x1 = Math.min(W - 1, hole.x1 + pad), y1 = Math.min(H - 1, hole.y1 + pad);
  const step = Math.max(1, Math.round(Math.min(hw, hh) / 40));
  let inside = 0, total = 0;
  for (let y = y0; y <= y1; y += step) {
    for (let x = x0; x <= x1; x += step) {
      if (x >= hole.x0 && x <= hole.x1 && y >= hole.y0 && y <= hole.y1) continue;
      total++;
      if (labels[y * W + x] === c.lbl) inside++;
    }
  }
  return total ? inside / total : 0;
}

/**
 * True when component c is a closed ring around `box`: one of its enclosed
 * background regions holds the box centre and most of the box. Open outlines
 * (a border broken by its own caption) do not qualify. Holes are computed
 * once per component.
 */
function componentEnclosesBox(c, box, labels, W) {
  if (!(c.x0 < box.x0 && c.x1 > box.x1 && c.y0 < box.y0 && c.y1 > box.y1)) return false;
  const cx = Math.round((box.x0 + box.x1) / 2), cy = Math.round((box.y0 + box.y1) / 2);
  const hit = (x0, y0, dx, dy) => {
    for (let x = x0, y = y0; x >= c.x0 && x <= c.x1 && y >= c.y0 && y <= c.y1; x += dx, y += dy) {
      if (labels[y * W + x] === c.lbl) return true;
    }
    return false;
  };
  if (!(hit(Math.floor(box.x0) - 1, cy, -1, 0) && hit(Math.ceil(box.x1) + 1, cy, 1, 0)
      && hit(cx, Math.floor(box.y0) - 1, 0, -1) && hit(cx, Math.ceil(box.y1) + 1, 0, 1))) return false;
  if (!c.enclosedHoles) c.enclosedHoles = holeRegions(c, labels, W);
  // Most of the box inside one hole: OCR boxes may still reach over the ring
  // (a misread arrow tip), letter counters never hold most of a caption.
  const area = Math.max(1, (box.x1 - box.x0 + 1) * (box.y1 - box.y0 + 1));
  return c.enclosedHoles.some(hole => {
    const ix = Math.min(hole.x1, box.x1) - Math.max(hole.x0, box.x0) + 1;
    const iy = Math.min(hole.y1, box.y1) - Math.max(hole.y0, box.y0) + 1;
    return ix > 0 && iy > 0 && ix * iy >= area * 0.6
      && cx >= hole.x0 && cx <= hole.x1 && cy >= hole.y0 && cy <= hole.y1;
  });
}

/**
 * Wall thickness outward from a hole in the four directions: scan rows/
 * columns just outside the hole; a wall continues while ≥15% of the scan
 * strip is component pixels (a thin docked arrow contributes far less).
 */
function wallThickness(c, hole, labels, W, maxWall) {
  const measure = (dir) => {
    let t = 0;
    for (let step = 1; step <= maxWall; step++) {
      let count = 0, len = 0;
      if (dir === 'l' || dir === 'r') {
        const x = dir === 'l' ? hole.x0 - step : hole.x1 + step;
        if (x < c.x0 || x > c.x1) break;
        len = hole.y1 - hole.y0 + 1;
        for (let y = hole.y0; y <= hole.y1; y++) if (labels[y * W + x] === c.lbl) count++;
      } else {
        const y = dir === 't' ? hole.y0 - step : hole.y1 + step;
        if (y < c.y0 || y > c.y1) break;
        len = hole.x1 - hole.x0 + 1;
        for (let x = hole.x0; x <= hole.x1; x++) if (labels[y * W + x] === c.lbl) count++;
      }
      if (count < len * 0.15) break;
      t = step;
    }
    return Math.max(1, t);
  };
  return { l: measure('l'), r: measure('r'), t: measure('t'), b: measure('b') };
}

/** Fraction of component pixels in the four bbox corner squares. */
function cornerFill(c, labels, W) {
  return cornerFillBox({ x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, w: c.w, h: c.h }, c.lbl, labels, W);
}

function cornerFillBox(box, lbl, labels, W) {
  return cornersByInside(box, (x, y) => labels[y * W + x] === lbl);
}

function cornersByInside(box, isInside) {
  const s = Math.max(3, Math.round(Math.min(box.w, box.h) * 0.16));
  const check = (cx0, cy0) => {
    let hit = 0;
    for (let y = cy0; y < cy0 + s; y++) {
      for (let x = cx0; x < cx0 + s; x++) {
        if (isInside(x, y)) hit++;
      }
    }
    return hit / (s * s);
  };
  return [
    check(box.x0, box.y0), check(box.x1 - s + 1, box.y0),
    check(box.x0, box.y1 - s + 1), check(box.x1 - s + 1, box.y1 - s + 1),
  ];
}

/** Four-side occupancy in the original foreground mask (0..1). */
function filledRectangleEdgeEvidence(box, fg, W, H) {
  const band = Math.max(1, Math.min(4, Math.round(Math.min(box.w, box.h) * 0.06)));
  const x0 = Math.max(0, Math.round(box.x0 + box.w * 0.14));
  const x1 = Math.min(W - 1, Math.round(box.x1 - box.w * 0.14));
  const y0 = Math.max(0, Math.round(box.y0 + box.h * 0.14));
  const y1 = Math.min(H - 1, Math.round(box.y1 - box.h * 0.14));
  const horizontal = (top) => {
    let hit = 0, total = 0;
    for (let x = x0; x <= x1; x += 2) {
      total++;
      let on = false;
      for (let d = 0; d <= band * 2; d++) {
        const y = top ? Math.min(H - 1, box.y0 + d) : Math.max(0, box.y1 - d);
        if (fg[Math.round(y) * W + x]) { on = true; break; }
      }
      if (on) hit++;
    }
    return total ? hit / total : 0;
  };
  const vertical = (left) => {
    let hit = 0, total = 0;
    for (let y = y0; y <= y1; y += 2) {
      total++;
      let on = false;
      for (let d = 0; d <= band * 2; d++) {
        const x = left ? Math.min(W - 1, box.x0 + d) : Math.max(0, box.x1 - d);
        if (fg[y * W + Math.round(x)]) { on = true; break; }
      }
      if (on) hit++;
    }
    return total ? hit / total : 0;
  };
  return Math.min(horizontal(true), horizontal(false), vertical(true), vertical(false));
}

/**
 * Corner radius of a rectangle-ish shape: scan inwards along each bbox
 * diagonal until the first inside pixel; for a quarter-circle corner the
 * indentation e relates to the radius via e = r(1-1/sqrt2). Median of 4.
 */
function measureCornerRadius(box, isInside, W, H) {
  const maxScan = Math.floor(Math.min(box.w, box.h) / 2);
  const probes = [
    { x: box.x0, y: box.y0, dx: 1, dy: 1 },
    { x: box.x1, y: box.y0, dx: -1, dy: 1 },
    { x: box.x0, y: box.y1, dx: 1, dy: -1 },
    { x: box.x1, y: box.y1, dx: -1, dy: -1 },
  ];
  const es = [];
  for (const p of probes) {
    let e = maxScan;
    for (let t = 0; t <= maxScan; t++) {
      const x = p.x + p.dx * t, y = p.y + p.dy * t;
      if (x < 0 || y < 0 || x >= W || y >= H) break;
      let hit = false;
      for (let dy = -1; dy <= 1 && !hit; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          if (isInside(nx, ny)) { hit = true; break; }
        }
      }
      if (hit) { e = t; break; }
    }
    es.push(e);
  }
  es.sort((a, b) => a - b);
  const e = es[1]; // lower median: robust against one clipped corner
  const r = e / (1 - Math.SQRT1_2);
  return r >= 3 && r <= maxScan * 2 ? r : 0;
}

/**
 * Probe from the box center outwards along the four diagonals (in box-
 * normalized coordinates); median normalized distance of the first component
 * hit. ~0.5 → rhombus, ~0.71 → ellipse, ~1.0 → rectangle.
 */
function diagonalHitBox(box, lbl, labels, W) {
  const H = labels.length / W;
  const cx = (box.x0 + box.x1) / 2, cy = (box.y0 + box.y1) / 2;
  const hw = Math.max(1, (box.w - 1) / 2), hh = Math.max(1, (box.h - 1) / 2);
  const hits = [];
  for (const [sx, sy] of [[1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    const steps = Math.max(box.w, box.h);
    for (let s = 0; s <= steps; s++) {
      const t = 0.05 + (s / steps) * 1.05;
      const x = Math.round(cx + t * hw * sx);
      const y = Math.round(cy + t * hh * sy);
      if (x < box.x0 || x > box.x1 || y < box.y0 || y > box.y1) break;
      if (hitNear(labels, W, H, x, y, lbl)) { hits.push(Math.min(t, 1.05)); break; }
    }
  }
  if (!hits.length) return 1;
  hits.sort((a, b) => a - b);
  return hits[(hits.length / 2) | 0];
}

function hitNear(labels, W, H, x, y, lbl) {
  for (let dy = -1; dy <= 1; dy++) {
    const ny = y + dy;
    if (ny < 0 || ny >= H) continue;
    for (let dx = -1; dx <= 1; dx++) {
      const nx = x + dx;
      if (nx < 0 || nx >= W) continue;
      if (labels[ny * W + nx] === lbl) return true;
    }
  }
  return false;
}

/** Count pixels (from an index list) within radius r of point p. */
function countNear(pixels, p, r, W) {
  const r2 = r * r;
  let n = 0;
  for (const idx of pixels) {
    const x = idx % W, y = (idx / W) | 0;
    const dx = x - p.x, dy = y - p.y;
    if (dx * dx + dy * dy <= r2) n++;
  }
  return n;
}

function pointSegDist(px, py, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - a.x) * dx + (py - a.y) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const qx = a.x + t * dx, qy = a.y + t * dy;
  return Math.hypot(px - qx, py - qy);
}

function pointRouteDist(px, py, route) {
  if (!route || route.length < 2) return Infinity;
  let best = Infinity;
  for (let i = 1; i < route.length; i++) {
    best = Math.min(best, pointSegDist(px, py, route[i - 1], route[i]));
  }
  return best;
}

/** True when two extracted strokes describe the same source connector. */
function sameLineEndpoints(a, b, tolerance = 16) {
  const direct = Math.hypot(a.e1.x - b.e1.x, a.e1.y - b.e1.y)
    + Math.hypot(a.e2.x - b.e2.x, a.e2.y - b.e2.y);
  const reverse = Math.hypot(a.e1.x - b.e2.x, a.e1.y - b.e2.y)
    + Math.hypot(a.e2.x - b.e1.x, a.e2.y - b.e1.y);
  return Math.min(direct, reverse) <= tolerance * 2;
}

/** Reduce a pixel-by-pixel center path to a small set of editable waypoints. */
function simplifyLineRoute(path, thickness = 1) {
  if (!path || path.length < 3) return path ? path.slice() : [];
  let epsilon = Math.max(1.4, thickness * 0.55);
  let simplified = rdpOpen(path, epsilon);
  while (simplified.length > 14 && epsilon < 24) {
    epsilon *= 1.35;
    simplified = rdpOpen(path, epsilon);
  }
  // Skeleton paths oscillate between both sides of a thick raster stroke and
  // may briefly follow an arrowhead wing.  If the complete path still has a
  // short detour ratio and stays in a narrow corridor around its endpoint
  // chord, the source geometry is a straight line and two endpoints are the
  // faithful editable representation.
  if (simplified.length > 2) {
    const first = simplified[0], last = simplified[simplified.length - 1];
    const chord = Math.hypot(last.x - first.x, last.y - first.y);
    let length = 0, sumSq = 0, maxDeviation = 0;
    for (let i = 1; i < simplified.length; i++) {
      length += Math.hypot(simplified[i].x - simplified[i - 1].x,
        simplified[i].y - simplified[i - 1].y);
    }
    for (const point of simplified.slice(1, -1)) {
      const deviation = pointSegDist(point.x, point.y, first, last);
      sumSq += deviation * deviation;
      maxDeviation = Math.max(maxDeviation, deviation);
    }
    const rms = Math.sqrt(sumSq / Math.max(1, simplified.length - 2));
    if (chord >= 8 && length / chord <= 1.085
        && rms <= Math.max(2.2, thickness * 1.15)
        && maxDeviation <= Math.max(4.5, thickness * 2.1)) {
      return [first, last];
    }
  }
  return simplified;
}

/** Classify a simplified source path without erasing its topology. */
function classifyLineRoute(route) {
  if (!route || route.length <= 2) return 'straight';
  const first = route[0], last = route[route.length - 1];
  const chord = Math.hypot(last.x - first.x, last.y - first.y);
  let length = 0, maxDeviation = 0;
  for (let i = 1; i < route.length; i++) {
    length += Math.hypot(route[i].x - route[i - 1].x, route[i].y - route[i - 1].y);
    maxDeviation = Math.max(maxDeviation, pointSegDist(route[i].x, route[i].y, first, last));
  }
  if (chord >= 8 && length / chord <= 1.085 && maxDeviation <= 4.5) return 'straight';
  let axisAligned = 0, usable = 0;
  for (let i = 1; i < route.length; i++) {
    const dx = Math.abs(route[i].x - route[i - 1].x);
    const dy = Math.abs(route[i].y - route[i - 1].y);
    if (Math.hypot(dx, dy) < 2) continue;
    usable++;
    if (Math.min(dx, dy) <= Math.max(2, 0.12 * Math.max(dx, dy))) axisAligned++;
  }
  return usable && axisAligned / usable >= 0.72 ? 'orthogonal' : 'curved';
}

/** Double-BFS "diameter" over an arbitrary pixel index set (8-connected). */
function diameterOverPixels(pixels, W) {
  const set = new Set(pixels);
  const bfs = (start, trackPath = false) => {
    const dist = new Map([[start, 0]]);
    const prev = trackPath ? new Map() : null;
    let frontier = [start];
    let far = start, farD = 0;
    while (frontier.length) {
      const next = [];
      for (const idx of frontier) {
        const d = dist.get(idx);
        const x = idx % W, y = (idx / W) | 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (!dx && !dy) continue;
            const nidx = (y + dy) * W + (x + dx);
            if (set.has(nidx) && !dist.has(nidx)) {
              dist.set(nidx, d + 1);
              if (prev) prev.set(nidx, idx);
              next.push(nidx);
              if (d + 1 > farD) { farD = d + 1; far = nidx; }
            }
          }
        }
      }
      frontier = next;
    }
    return { far, farD, prev };
  };
  const a = bfs(pixels[0]);
  const b = bfs(a.far, true);
  const path = [];
  let cursor = b.far;
  for (;;) {
    path.push({ x: cursor % W, y: (cursor / W) | 0 });
    if (cursor === a.far || !b.prev.has(cursor)) break;
    cursor = b.prev.get(cursor);
  }
  path.reverse();
  return {
    p1: { x: a.far % W, y: (a.far / W) | 0 },
    p2: { x: b.far % W, y: (b.far / W) | 0 },
    dist: b.farD,
    path,
  };
}

/** Connected components over a loose pixel index list (8-connected). */
function subComponents(pixelList, W) {
  const set = new Set(pixelList);
  const out = [];
  for (const start of pixelList) {
    if (!set.has(start)) continue;
    set.delete(start);
    const stack = [start];
    const pixels = [];
    let x0 = Infinity, y0 = Infinity, x1 = -1, y1 = -1;
    while (stack.length) {
      const idx = stack.pop();
      pixels.push(idx);
      const x = idx % W, y = (idx / W) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (!dx && !dy) continue;
          const nidx = (y + dy) * W + (x + dx);
          if (set.has(nidx)) { set.delete(nidx); stack.push(nidx); }
        }
      }
    }
    out.push({ pixels, x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1, area: pixels.length });
  }
  return out;
}

/** Group small components into horizontal text lines. */
function clusterTextLines(comps) {
  const sorted = comps.slice().sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1) || a.x0 - b.x0);
  const groups = [];
  for (const c of sorted) {
    let placed = false;
    for (const g of groups) {
      const overlap = Math.min(c.y1, g.y1) - Math.max(c.y0, g.y0);
      const minH = Math.min(c.h, g.y1 - g.y0);
      const gapX = Math.max(g.x0 - c.x1, c.x0 - g.x1, 0);
      const avgH = (g.y1 - g.y0);
      if (overlap > minH * 0.4 && gapX < Math.max(10, avgH * 2.5)) {
        g.members.push(c);
        g.x0 = Math.min(g.x0, c.x0); g.x1 = Math.max(g.x1, c.x1);
        g.y0 = Math.min(g.y0, c.y0); g.y1 = Math.max(g.y1, c.y1);
        placed = true;
        break;
      }
    }
    if (!placed) groups.push({ members: [c], x0: c.x0, x1: c.x1, y0: c.y0, y1: c.y1 });
  }
  return groups;
}

/**
 * Em size of a run of glyph components without OCR: the baseline is the
 * typical glyph bottom (descenders are a minority), the cap/ascender line the
 * highest glyph top; dots and accents are too small to count as glyphs.
 */
function glyphRunEm(members) {
  const heights = members.map(m => m.y1 - m.y0 + 1).sort((a, b) => a - b);
  const typical = heights[(heights.length - 1) >> 1] || 0;
  const glyphs = members.filter(m => m.y1 - m.y0 + 1 >= typical * 0.45);
  if (glyphs.length < 2) return null;
  const bottoms = glyphs.map(m => m.y1 + 1).sort((a, b) => a - b);
  const baseline = bottoms[(bottoms.length - 1) >> 1];
  const span = baseline - Math.min(...glyphs.map(m => m.y0));
  return span > 2 ? span / 0.72 : null;
}

function aspectLooksLikeText(c) {
  const ar = c.w / Math.max(1, c.h);
  return ar >= 1.6 && ar <= 14;
}

// ---------------------------------------------------------------------------
// editable contour tracing
// ---------------------------------------------------------------------------

/** Fraction of sampled region pixels that have a solid (2r+1)² interior. */
function regionCoreFraction(regionLabels, id, box, W, H, r = 2) {
  const sampleStep = Math.max(1, Math.floor(Math.sqrt((box.w * box.h) / 14000)));
  let regionN = 0, coreN = 0;
  for (let y = box.y0; y <= box.y1; y += sampleStep) {
    for (let x = box.x0; x <= box.x1; x += sampleStep) {
      if (regionLabels[y * W + x] !== id) continue;
      regionN++;
      if (x - r < 0 || y - r < 0 || x + r >= W || y + r >= H) continue;
      let full = true;
      for (let dy = -r; dy <= r && full; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (regionLabels[(y + dy) * W + (x + dx)] !== id) { full = false; break; }
        }
      }
      if (full) coreN++;
    }
  }
  return regionN ? coreN / regionN : 0;
}

/** IoU between a color region and an ideal primitive occupying its bbox. */
function regionPrimitiveFit(regionLabels, id, box, W, H, kind) {
  const step = Math.max(1, Math.floor(Math.min(box.w, box.h) / 90));
  let intersection = 0, union = 0;
  for (let y = box.y0; y <= box.y1; y += step) {
    const ny = Math.abs((2 * (y - box.y0) / Math.max(1, box.h - 1)) - 1);
    for (let x = box.x0; x <= box.x1; x += step) {
      const nx = Math.abs((2 * (x - box.x0) / Math.max(1, box.w - 1)) - 1);
      const ideal = kind === 'rhombus' ? nx + ny <= 1.03 : nx * nx + ny * ny <= 1.03;
      const actual = regionLabels[y * W + x] === id;
      if (ideal && actual) intersection++;
      if (ideal || actual) union++;
    }
  }
  return union ? intersection / union : 0;
}

/** Geometry-aware text ownership; bbox-only ownership swallows branch labels. */
function shapeContainsLabelCenter(shape, x, y, margin = 0) {
  if (x < shape.x0 - margin || x > shape.x1 + margin
      || y < shape.y0 - margin || y > shape.y1 + margin) return false;
  if (shape.kind === 'rhombus') {
    const nx = Math.abs((x - (shape.x0 + shape.x1) / 2) / Math.max(1, shape.w / 2));
    const ny = Math.abs((y - (shape.y0 + shape.y1) / 2) / Math.max(1, shape.h / 2));
    return nx + ny <= 0.94;
  }
  if (shape.kind === 'ellipse') {
    const nx = (x - (shape.x0 + shape.x1) / 2) / Math.max(1, shape.w / 2);
    const ny = (y - (shape.y0 + shape.y1) / 2) / Math.max(1, shape.h / 2);
    return nx * nx + ny * ny <= 0.94;
  }
  if (shape.kind === 'contour' && typeof shape.isInside === 'function') {
    // The exact centre may land on a white glyph pixel punched out of the
    // coloured region. Probe a tiny neighbourhood to test region ownership
    // without falling back to the much looser contour bounding box.
    const radius = Math.max(2, Math.round(margin * 2));
    for (const dy of [-radius, 0, radius]) for (const dx of [-radius, 0, radius]) {
      if (shape.isInside(Math.round(x + dx), Math.round(y + dy))) return true;
    }
    return false;
  }
  return true;
}

/**
 * Per-shape OCR (C1). Every node interior and every container title zone
 * with glyph evidence that the page-wide readings do not explain (missing,
 * partial or low-confidence) is cropped, scaled to ~30 px capital height,
 * contrast-normalized and read with PSM 7 (one line) or PSM 6 (several).
 * The better of old and new reading wins per region; free text outside
 * shapes stays with the page-wide pass. Sequential calls reuse the worker;
 * the time budget bounds the extra cost.
 */
/**
 * Ink inside the shape's box that hangs together with an outline running
 * around all of it, as a test (x, y) => bool; null without such an outline.
 */
function outlineAround(px, W, H, shape) {
  const x0 = Math.max(0, Math.floor(shape.x0)), y0 = Math.max(0, Math.floor(shape.y0));
  const x1 = Math.min(W - 1, Math.ceil(shape.x1)), y1 = Math.min(H - 1, Math.ceil(shape.y1)), w = x1 - x0 + 1, h = y1 - y0 + 1;
  if (w < 30 || h < 30 || w * h > 60000) return null;
  // The surface is the most frequent colour of the box.
  const counts = new Map();
  let surface = 0, most = 0;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const i = (y * W + x) * 4, key = (px[i] >> 3) << 10 | (px[i + 1] >> 3) << 5 | px[i + 2] >> 3, n = (counts.get(key) || 0) + 1;
    counts.set(key, n);
    if (n > most) { most = n; surface = i; }
  }
  const r = px[surface], g = px[surface + 1], b = px[surface + 2], state = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = ((y + y0) * W + x + x0) * 4;
    if ((Math.abs(px[i] - r) + Math.abs(px[i + 1] - g) + Math.abs(px[i + 2] - b)) / 3 > 14) state[y * w + x] = 1;
  }
  let found = false;
  for (let start = 0; start < w * h; start++) {
    if (state[start] !== 1) continue;
    const list = [start];
    state[start] = 2;
    let left = w, right = 0, top = h, bottom = 0;
    for (let k = 0; k < list.length; k++) {
      const x = list[k] % w, y = (list[k] - x) / w;
      left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const qx = x + dx, qy = y + dy, j = qy * w + qx;
        if (qx >= 0 && qy >= 0 && qx < w && qy < h && state[j] === 1) { state[j] = 2; list.push(j); }
      }
    }
    if (right - left < w * 0.85 || bottom - top < h * 0.85) continue;
    for (const j of list) state[j] = 3;
    found = true;
  }
  return found ? (x, y) => x >= x0 && y >= y0 && x <= x1 && y <= y1 && state[(y - y0) * w + x - x0] === 3 : null;
}

async function readShapeLabels({ ocr, signal, px, fine = null, fg, W, H, N, shapes, textLabels, discardedDashOcrZones,
  budgetMs, measureEm }) {
  const started = performance.now();
  const stats = { candidates: 0, read: 0, replaced: 0, added: 0, skipped: 0, ms: 0 };
  const center = t => ({ x: (t.x0 + t.x1) / 2, y: (t.y0 + t.y1) / 2 });
  const inBox = (p, b, pad = 0) => p.x >= b.x0 - pad && p.x <= b.x1 + pad && p.y >= b.y0 - pad && p.y <= b.y1 + pad;
  const regions = [];
  for (const shape of shapes) {
    if (shape.structuralRole === 'annotation' || shape.kind === 'contour') continue;
    const w = shape.x1 - shape.x0 + 1, h = shape.y1 - shape.y0 + 1;
    if (w < 22 || h < 16) continue;
    const children = shapes.filter(other => other !== shape
      && other.x0 >= shape.x0 - 1 && other.x1 <= shape.x1 + 1 && other.y0 >= shape.y0 - 1 && other.y1 <= shape.y1 + 1
      && (other.x1 - other.x0 + 1) * (other.y1 - other.y0 + 1) >= 200
      // Letters that run together in a soft picture look like a small shape.
      && other.y1 - other.y0 + 1 >= 14
      && (other.x1 - other.x0 + 1) * (other.y1 - other.y0 + 1) <= w * h * 0.5);
    const isContainer = children.length > 0 || shape.dashedFrame || w * h > N * 0.22;
    if (isContainer) {
      // Title zone: a band along the top edge, clear of nested shapes.
      const zone = { x0: shape.x0 + 4, y0: shape.y0 + 3, x1: shape.x1 - 4,
        y1: Math.min(shape.y1 - 4, shape.y0 + 3 + Math.min(46, h * 0.3)) };
      const exclude = (x, y) => children.some(c => x >= c.x0 - 2 && x <= c.x1 + 2 && y >= c.y0 - 2 && y <= c.y1 + 2);
      regions.push({ shape, box: zone, exclude, title: true });
    } else if (shape.acceptLabels !== false || shape.preserveContour) {
      // Shape typing may call a circle a rectangle; the outline actually
      // supported by the pixels decides the text region.
      const kind = bandOutlineModel(shape, fg, W, H);
      const box = shapeTextRegion({ ...shape, kind });
      // Curved outlines reach into the inscribed text box near its corners;
      // their arcs must not be read as glyphs ("~N" debris).
      let exclude = null;
      if (kind === 'ellipse' || kind === 'rhombus') {
        const cx = (shape.x0 + shape.x1 + 1) / 2, cy = (shape.y0 + shape.y1 + 1) / 2;
        const a = w / 2, b = h / 2, keep = 1 - 5 / Math.max(8, Math.min(a, b));
        exclude = kind === 'ellipse'
          ? (x, y) => ((x + 0.5 - cx) / a) ** 2 + ((y + 0.5 - cy) / b) ** 2 > keep * keep
          : (x, y) => Math.abs(x + 0.5 - cx) / a + Math.abs(y + 0.5 - cy) / b > keep;
      }
      // Clouds and other free outlines have no model at all: whatever hangs
      // together with an outline around the whole shape is no letter either.
      if (kind === 'rect') exclude = outlineAround(px, W, H, shape);
      const shapeBox = { x0: shape.x0, y0: shape.y0, x1: shape.x1, y1: shape.y1 };
      if (box) regions.push({ shape, box, exclude, title: false, shapeBox });
    }
  }
  const work = [];
  const seen = [];
  for (const region of regions) {
    // Duplicate shape hypotheses share one text region: read it once.
    if (seen.some(box => bboxIoU(box, region.box) >= 0.8)) continue;
    seen.push(region.box);
    const evidence = glyphEvidence(px, W, H, region.box, { exclude: region.exclude, title: region.title });
    if (!evidence) continue;
    // A title zone reads one line: the topmost band.
    if (region.title) evidence.bands = evidence.bands.slice(0, 1);
    const bandH = evidence.bands.map(band => band.y1 - band.y0 + 1);
    if (Math.max(...bandH) > 60) continue; // pictures, not captions
    const existing = textLabels.filter(label => inBox(center(label), region.shapeBox || region.box, region.shapeBox ? 1 : 3));
    const coverage = Math.min(glyphCoverage(px, W, H, evidence, existing), wordCoverage(px, W, H, evidence, existing));
    const minConf = existing.length ? Math.min(...existing.map(label => label.conf ?? 0)) : 0;
    stats.candidates++;
    // One line in three pieces or with a stray letter was torn apart.
    const torn = !region.title && evidence.bands.some(band => {
      const parts = existing.filter(t => (t.y0 + t.y1) / 2 >= band.y0 && (t.y0 + t.y1) / 2 <= band.y1);
      return parts.length > 2 || (parts.length === 2 && parts.some(t => (t.text.match(/[\p{L}\p{N}]/gu) || []).length <= 2));
    });
    if (existing.length && coverage >= 0.88 && minConf >= 72 && !torn) { stats.skipped++; continue; }
    const need = (existing.length ? 0 : 2) + (1 - coverage) + (minConf < 72 ? 0.5 : 0);
    work.push({ ...region, evidence, existing, coverage, need });
  }
  work.sort((a, b) => b.need - a.need);
  for (const item of work.slice(0, 40)) {
    if (performance.now() - started > budgetMs) break;
    if (signal?.aborted) break;
    const { evidence } = item;
    const bands = evidence.bands;
    const minX = Math.min(...bands.map(band => band.x0)), maxX = Math.max(...bands.map(band => band.x1));
    const lineH = Math.max(...bands.map(band => band.y1 - band.y0 + 1));
    const padPx = Math.max(3, Math.round(lineH * 0.5));
    const box = {
      x0: Math.max(item.box.x0, minX - padPx), x1: Math.min(item.box.x1, maxX + padPx),
      y0: Math.max(item.box.y0, bands[0].y0 - padPx), y1: Math.min(item.box.y1, bands.at(-1).y1 + padPx),
    };
    const read = async (part, pageSegMode, targetCap) => {
      const prepared = prepareOcrCrop(px, W, H, part, evidence, { exclude: item.exclude, fine, targetCap });
      const canvas = document.createElement('canvas');
      canvas.width = prepared.width; canvas.height = prepared.height;
      canvas.getContext('2d').putImageData(new ImageData(prepared.data, prepared.width, prepared.height), 0, 0);
      stats.read++;
      return { prepared, lines: (await ocr(canvas, { pageSegMode, signal }))?.lines || [] };
    };
    let prepared, result;
    try {
      ({ prepared, ...result } = await read(box, bands.length > 1 ? '6' : '7', 30));
      // A doubtful line gets a second look on its own and in another size.
      for (const line of result.lines) {
        if ((line.conf ?? 0) >= 82 || !line.bbox || !/[\p{L}\p{N}]/u.test(line.text || '')) continue;
        const back = v => prepared.originY + (v - prepared.pad) / prepared.scale;
        const middle = (back(line.bbox.y0) + back(line.bbox.y1)) / 2;
        const band = bands.find(b => middle >= b.y0 - 1 && middle <= b.y1 + 1);
        if (!band || band.y1 - band.y0 + 1 > lineH * 1.5) continue;
        const again = await read({ x0: Math.max(item.box.x0, band.x0 - padPx), x1: Math.min(item.box.x1, band.x1 + padPx),
          y0: Math.max(item.box.y0, band.y0 - 2), y1: Math.min(item.box.y1, band.y1 + 2) }, '7', 38);
        const other = again.lines.filter(l => l.bbox && l.text?.trim()).sort((a, b) => b.text.length - a.text.length)[0];
        if (!other || (other.conf ?? 0) <= (line.conf ?? 0) + 3 || textPlausibility(other.text) < textPlausibility(line.text) - 0.1) continue;
        const toFirst = (v, origin) => ((v - again.prepared.pad) / again.prepared.scale + again.prepared[origin] - prepared[origin]) * prepared.scale + prepared.pad;
        Object.assign(line, { text: other.text, conf: other.conf, emPx: Number.isFinite(other.emPx) ? other.emPx / again.prepared.scale * prepared.scale : null,
          bbox: { x0: toFirst(other.bbox.x0, 'originX'), x1: toFirst(other.bbox.x1, 'originX'), y0: toFirst(other.bbox.y0, 'originY'), y1: toFirst(other.bbox.y1, 'originY') } });
        stats.second = (stats.second || 0) + 1;
      }
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      if (!prepared) continue;
    }
    const fresh = [];
    for (const line of result?.lines || []) {
      if (!line?.text?.trim() || !line.bbox || !/[\p{L}\p{N}]/u.test(line.text)) continue;
      const b = line.bbox;
      const back = v => v / prepared.scale;
      const label = {
        text: repairTerms(line.text.trim()), conf: line.conf ?? 0, source: 'shape-ocr',
        x0: prepared.originX + back(b.x0 - prepared.pad), y0: prepared.originY + back(b.y0 - prepared.pad),
        x1: prepared.originX + back(b.x1 - prepared.pad), y1: prepared.originY + back(b.y1 - prepared.pad),
        bold: !!line.bold, italic: !!line.italic,
      };
      label.lineH = label.y1 - label.y0;
      const c = center(label);
      if (!clearlyLettering(label) && discardedDashOcrZones.some(zone => inBox(c, zone, 4))) continue;
      // Stroke debris inside the crop (arrow tips, cylinder arcs) reads as
      // short low-confidence symbol strings.
      const letters = (label.text.match(/[\p{L}\p{N}]/gu) || []).length;
      if (label.conf < 45 && !(label.conf >= 30 && letters >= 3 && textPlausibility(label.text) >= 0.6)) continue;
      const longest = Math.max(0, ...label.text.split(/[^\p{L}\p{N}]+/u).map(token => token.length));
      if ((letters <= 2 || longest <= 2) && label.conf < 80) continue;
      label.emPx = measureEm(label) ?? (Number.isFinite(line.emPx) ? line.emPx / prepared.scale : null);
      fresh.push(label);
    }
    // Readings may have changed since the candidate list was built.
    item.existing = textLabels.filter(label => inBox(center(label), item.shapeBox || item.box, item.shapeBox ? 1 : 3));
    const verdict = chooseShapeReading(item.existing, fresh, { coverage: item.coverage });
    // Weak readings in the same region that the confident new reading does
    // not overlap are strokes read as text (dashed frame borders, arrow
    // tips): they would be appended to the caption or title.
    const freshConf = fresh.length ? Math.min(...fresh.map(label => label.conf)) : 0;
    if (freshConf >= 80) {
      const overlapsFresh = label => fresh.some(f => Math.min(f.x1, label.x1) > Math.max(f.x0, label.x0)
        && Math.min(f.y1, label.y1) > Math.max(f.y0, label.y0));
      for (const old of item.existing) {
        const letters = (old.text.match(/[\p{L}\p{N}]/gu) || []).length;
        if (((old.conf ?? 0) >= 45 && letters > 2) || overlapsFresh(old)) continue;
        const index = textLabels.indexOf(old);
        if (index >= 0) { textLabels.splice(index, 1); stats.dropped = (stats.dropped || 0) + 1; }
      }
    }
    if (verdict !== 'new') continue;
    for (const old of item.existing) {
      const index = textLabels.indexOf(old);
      if (index >= 0) textLabels.splice(index, 1);
    }
    textLabels.push(...fresh);
    if (item.existing.length) stats.replaced++; else stats.added++;
  }
  stats.ms = Math.round(performance.now() - started);
  return stats;
}

/**
 * Captions outside of nodes that were read with doubt get a second look on
 * their own: without the dashes, heads and lines beside them and at the size
 * the engine reads best. Changes the labels in place.
 */
async function rereadDoubtful(labels, { ocr, signal, px, fine, W, H }) {
  const contrast = (x, y, fill) => {
    const p = (y * W + x) * 4;
    return Math.max(Math.abs(px[p] - fill[0]), Math.abs(px[p + 1] - fill[1]), Math.abs(px[p + 2] - fill[2]));
  };
  let better = 0;
  const doubtful = labels.filter(t => (t.conf ?? 100) < 80 && t.lineH >= 6 && t.lineH <= 60 && (t.text.match(/[\p{L}\p{N}]/gu) || []).length >= 2)
    .sort((a, b) => b.text.length - a.text.length).slice(0, 24);
  for (const t of doubtful) {
    if (signal?.aborted) break;
    const margin = Math.max(3, t.lineH * 0.4);
    const evidence = glyphEvidence(px, W, H, { x0: t.x0 - margin, x1: t.x1 + margin, y0: t.y0 - margin * 0.6, y1: t.y1 + margin * 0.6 });
    const middle = (t.y0 + t.y1) / 2;
    const band = evidence?.bands.find(b => middle >= b.y0 - 1 && middle <= b.y1 + 1);
    const h = band ? band.y1 - band.y0 + 1 : 0;
    if (h < 5 || h > t.lineH * 2) continue;
    // Dashes are flat: columns at both ends without any height are cut off.
    const tall = x => {
      let top = -1, bottom = -1;
      for (let y = band.y0; y <= band.y1; y++) if (contrast(x, y, evidence.fill) >= 42 && !evidence.hidden?.(x, y)) { if (top < 0) top = y; bottom = y; }
      return top >= 0 && bottom - top + 1 >= h * 0.42;
    };
    let x0 = band.x0, x1 = band.x1;
    while (x0 < x1 && !tall(x0)) x0++;
    while (x1 > x0 && !tall(x1)) x1--;
    if (x1 - x0 < h * 0.8) continue;
    const area = { x0: Math.max(0, x0 - 2), x1: Math.min(W - 1, x1 + 2), y0: Math.max(0, band.y0 - 2), y1: Math.min(H - 1, band.y1 + 2) };
    const prepared = prepareOcrCrop(px, W, H, area, { ...evidence, bands: [band] }, { fine, targetCap: 34 });
    const canvas = document.createElement('canvas');
    canvas.width = prepared.width; canvas.height = prepared.height;
    canvas.getContext('2d').putImageData(new ImageData(prepared.data, prepared.width, prepared.height), 0, 0);
    let lines;
    try { lines = (await ocr(canvas, { pageSegMode: '7', signal }))?.lines || []; } catch (error) {
      if (error?.name === 'AbortError') throw error;
      continue;
    }
    const line = lines.filter(l => l.text?.trim()).sort((a, b) => b.text.length - a.text.length)[0];
    if (!line || (line.conf ?? 0) < Math.max(68, t.conf + 6) || textPlausibility(line.text) < textPlausibility(t.text) - 0.1) continue;
    const text = repairTerms(line.text.trim());
    if ((text.match(/[\p{L}\p{N}]/gu) || []).length < 2) continue;
    Object.assign(t, { text, conf: line.conf, x0, x1, y0: band.y0, y1: band.y1, lineH: h });
    t.emPx = measureTextEm(px, W, H, t, text) ?? t.emPx;
    better++;
  }
  return better;
}

/** A confident reading of a whole word is never a dash pattern. */
function clearlyLettering(label) {
  return (label.conf ?? 0) >= 75 && (label.text.match(/\p{L}/gu) || []).length >= 3 && textPlausibility(label.text) >= 0.6;
}

/** Merge a local OCR reading without letting a partial older line win. */
function mergeOcrCandidate(labels, candidate) {
  const norm = value => String(value || '').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const candidateNorm = norm(candidate.text);
  for (let i = labels.length - 1; i >= 0; i--) {
    const current = labels[i];
    const ix = Math.min(candidate.x1, current.x1) - Math.max(candidate.x0, current.x0) + 1;
    const iy = Math.min(candidate.y1, current.y1) - Math.max(candidate.y0, current.y0) + 1;
    if (ix <= 0 || iy <= 0) continue;
    const overlap = ix * iy / Math.max(1, Math.min(
      (candidate.x1 - candidate.x0 + 1) * (candidate.y1 - candidate.y0 + 1),
      (current.x1 - current.x0 + 1) * (current.y1 - current.y0 + 1)));
    if (overlap < 0.28) continue;
    const currentNorm = norm(current.text);
    const candidateContains = candidateNorm.includes(currentNorm) && candidateNorm.length > currentNorm.length;
    const better = candidateContains || (candidate.conf >= (current.conf ?? 0) + 8
      && candidateNorm.length >= currentNorm.length * 0.75);
    if (better) labels.splice(i, 1);
    else return;
  }
  labels.push(candidate);
}

/** Signed polygon area; with screen coordinates, outer clockwise loops are positive. */
function signedPathArea(path) {
  let a = 0;
  for (let i = 0; i < path.length; i++) {
    const p = path[i], q = path[(i + 1) % path.length];
    a += p.x * q.y - q.x * p.y;
  }
  return a / 2;
}

function pointLineDistance(p, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y;
  if (!dx && !dy) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function rdpOpen(points, epsilon) {
  if (points.length <= 2) return points.slice();
  const first = points[0], last = points[points.length - 1];
  let maxD = -1, split = -1;
  for (let i = 1; i < points.length - 1; i++) {
    const d = pointLineDistance(points[i], first, last);
    if (d > maxD) { maxD = d; split = i; }
  }
  if (maxD <= epsilon || split < 0) return [first, last];
  const left = rdpOpen(points.slice(0, split + 1), epsilon);
  const right = rdpOpen(points.slice(split), epsilon);
  return left.slice(0, -1).concat(right);
}

/** Simplify a closed loop without creating the first=last RDP degeneracy. */
function simplifyClosedPath(path, epsilon, maxPoints) {
  if (path.length <= 4) return path.slice();
  let anchor = 0;
  for (let i = 1; i < path.length; i++) {
    if (path[i].x < path[anchor].x || (path[i].x === path[anchor].x && path[i].y < path[anchor].y)) anchor = i;
  }
  const rotated = path.slice(anchor).concat(path.slice(0, anchor));
  let opposite = 1, farD = -1;
  for (let i = 1; i < rotated.length; i++) {
    const d = (rotated[i].x - rotated[0].x) ** 2 + (rotated[i].y - rotated[0].y) ** 2;
    if (d > farD) { farD = d; opposite = i; }
  }
  const halfA = rdpOpen(rotated.slice(0, opposite + 1), epsilon);
  const halfB = rdpOpen(rotated.slice(opposite).concat([rotated[0]]), epsilon);
  let out = halfA.slice(0, -1).concat(halfB.slice(0, -1));
  if (out.length > maxPoints) {
    const sampled = [];
    for (let i = 0; i < maxPoints; i++) sampled.push(out[Math.floor(i * out.length / maxPoints)]);
    out = sampled;
  }
  return out;
}

/**
 * Trace every boundary loop of a 4-connected color region using oriented
 * pixel edges. Keeping the filled pixels consistently on the right produces
 * opposite winding for outer loops and holes, exactly what draw.io stencils
 * need for the non-zero fill rule.
 */
function traceRegionContours(regionLabels, id, box, W, H, { tolerance = 1, maxPoints = 900 } = {}) {
  const GW = W + 1;
  const edges = [];
  const outgoing = new Map();
  const key = (x, y) => y * GW + x;
  const add = (ax, ay, bx, by, dir) => {
    const e = { ax, ay, bx, by, dir, used: false };
    edges.push(e);
    const k = key(ax, ay);
    const list = outgoing.get(k);
    if (list) list.push(e); else outgoing.set(k, [e]);
  };
  const inside = (x, y) => x >= 0 && y >= 0 && x < W && y < H && regionLabels[y * W + x] === id;

  for (let y = box.y0; y <= box.y1; y++) {
    for (let x = box.x0; x <= box.x1; x++) {
      if (!inside(x, y)) continue;
      if (!inside(x, y - 1)) add(x, y, x + 1, y, 0);             // top: east
      if (!inside(x + 1, y)) add(x + 1, y, x + 1, y + 1, 1);     // right: south
      if (!inside(x, y + 1)) add(x + 1, y + 1, x, y + 1, 2);     // bottom: west
      if (!inside(x - 1, y)) add(x, y + 1, x, y, 3);             // left: north
    }
  }

  const raw = [];
  const turnRank = [1, 0, 3, 2]; // right, straight, left, back
  for (const startEdge of edges) {
    if (startEdge.used) continue;
    const path = [{ x: startEdge.ax, y: startEdge.ay }];
    const sx = startEdge.ax, sy = startEdge.ay;
    let e = startEdge, closed = false, guard = 0;
    while (e && !e.used && guard++ <= edges.length + 1) {
      e.used = true;
      path.push({ x: e.bx, y: e.by });
      if (e.bx === sx && e.by === sy) { closed = true; break; }
      const candidates = (outgoing.get(key(e.bx, e.by)) || []).filter(n => !n.used);
      let next = null;
      for (const wanted of turnRank) {
        next = candidates.find(n => ((n.dir - e.dir + 4) % 4) === wanted);
        if (next) break;
      }
      e = next;
    }
    if (closed && path.length >= 5) {
      path.pop(); // implicit close in the stencil
      raw.push(path);
    }
  }

  if (!raw.length) return [];
  const areas = raw.map(p => Math.abs(signedPathArea(p)));
  const maxArea = Math.max(...areas);
  const minLoopArea = Math.max(8, maxArea * 0.008); // fill OCR glyph counters and antialias pinholes
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    if (areas[i] < minLoopArea) continue;
    const simplified = simplifyClosedPath(raw[i], tolerance, maxPoints);
    if (simplified.length >= 3) out.push(simplified);
  }
  return out;
}

// ---------------------------------------------------------------------------
// channel 2: region growing
// ---------------------------------------------------------------------------

/**
 * Segment the image into color-coherent regions. A pixel joins a region when
 * its color is within `tol` (mean absolute RGB difference) of the region's
 * RUNNING MEAN, which stops gradual drift across soft gradients/shadows.
 * Returns per-pixel region ids plus region stats.
 */
function segmentRegions(px, W, H, tol) {
  const N = W * H;
  const regionLabels = new Int32Array(N).fill(-1);
  const regions = [];
  const queue = new Int32Array(N);

  for (let seed = 0; seed < N; seed++) {
    if (regionLabels[seed] !== -1) continue;
    const id = regions.length;
    let head = 0, tail = 0;
    queue[tail++] = seed;
    regionLabels[seed] = id;
    let sr = 0, sg = 0, sb = 0, n = 0;
    let x0 = W, y0 = H, x1 = 0, y1 = 0, borderTouch = 0;
    {
      const p = seed * 4;
      sr = px[p]; sg = px[p + 1]; sb = px[p + 2]; n = 1;
    }
    while (head < tail) {
      const idx = queue[head++];
      const x = idx % W, y = (idx / W) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x;
      if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x === 0 || y === 0 || x === W - 1 || y === H - 1) borderTouch++;
      const mr = sr / n, mg = sg / n, mb = sb / n;
      // 4-neighborhood keeps regions from leaking through 1px diagonal gaps.
      for (let k = 0; k < 4; k++) {
        const nx = x + (k === 0 ? 1 : k === 1 ? -1 : 0);
        const ny = y + (k === 2 ? 1 : k === 3 ? -1 : 0);
        if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const nidx = ny * W + nx;
        if (regionLabels[nidx] !== -1) continue;
        const p = nidx * 4;
        const d = Math.abs(px[p] - mr) + Math.abs(px[p + 1] - mg) + Math.abs(px[p + 2] - mb);
        if (d <= tol * 3) {
          regionLabels[nidx] = id;
          queue[tail++] = nidx;
          sr += px[p]; sg += px[p + 1]; sb += px[p + 2]; n++;
        }
      }
    }
    regions.push({
      id, area: n, x0, y0, x1, y1, borderTouch,
      mr: sr / n, mg: sg / n, mb: sb / n,
    });
  }
  return { regionLabels, regions };
}

// ---------------------------------------------------------------------------
// dashed lines
// ---------------------------------------------------------------------------

/**
 * Chain small thin segments into dashed lines. Greedy nearest-neighbor
 * growth in both directions; a chain must stay collinear (±30 degrees) and
 * needs at least 3 segments. Returns [{e1, e2, thickness, colorSample}].
 */
function chainDashSegments(segs, W, { shapes = [], imageArea = Infinity, textLabels = [] } = {}) {
  if (segs.length < 3) return [];
  const items = segs.map(s => ({
    s,
    cx: (s.x0 + s.x1) / 2,
    cy: (s.y0 + s.y1) / 2,
    len: Math.max(s.w, s.h),
    thick: Math.min(s.w, s.h),
    used: false,
  }));
  const chains = [];
  const stepCrossesNode = (a, b) => {
    const distance = Math.hypot(b.cx - a.cx, b.cy - a.cy);
    if (distance < 6) return false;
    const samples = Math.max(3, Math.ceil(distance / 4));
    return shapes.some(shape => {
      const area = shape.w * shape.h;
      if (shape.dashedFrame || shape.fromContour || area < imageArea * 0.0015
          || area > imageArea * 0.085) return false;
      const scx = (shape.x0 + shape.x1) / 2, scy = (shape.y0 + shape.y1) / 2;
      if (textLabels.some(label => scx >= label.x0 - 5 && scx <= label.x1 + 5
          && scy >= label.y0 - 5 && scy <= label.y1 + 5
          && area <= (label.x1 - label.x0 + 1) * (label.y1 - label.y0 + 1) * 2.2)) return false;
      const inset = Math.max(2, Math.min(6, Math.min(shape.w, shape.h) * 0.08));
      let inside = 0;
      for (let step = 1; step < samples; step++) {
        const t = step / samples;
        const x = a.cx + (b.cx - a.cx) * t, y = a.cy + (b.cy - a.cy) * t;
        if (x > shape.x0 + inset && x < shape.x1 - inset
            && y > shape.y0 + inset && y < shape.y1 - inset) inside++;
      }
      return inside >= 1;
    });
  };

  for (const start of items) {
    if (start.used) continue;
    const chain = [start];
    start.used = true;
    // grow in both directions
    for (const dir of [1, -1]) {
      let current = dir === 1 ? chain[chain.length - 1] : chain[0];
      let heading = null;
      for (;;) {
        let best = null, bestD = Infinity;
        const gapMax = Math.min(30, 3.2 * Math.max(current.len, 6) + 6);
        for (const cand of items) {
          if (cand.used) continue;
          if (Math.abs(cand.thick - current.thick) > 4) continue;
          const dx = cand.cx - current.cx, dy = cand.cy - current.cy;
          const d = Math.hypot(dx, dy);
          if (d < 2 || d > gapMax) continue;
          if (stepCrossesNode(current, cand)) continue;
          const ang = Math.atan2(dy, dx);
          if (heading !== null && angleDiff(ang, heading) > Math.PI / 6) continue;
          if (d < bestD) { bestD = d; best = { cand, ang }; }
        }
        if (!best) break;
        best.cand.used = true;
        if (dir === 1) chain.push(best.cand); else chain.unshift(best.cand);
        heading = heading === null ? best.ang
          : Math.atan2(
              0.7 * Math.sin(heading) + 0.3 * Math.sin(best.ang),
              0.7 * Math.cos(heading) + 0.3 * Math.cos(best.ang));
        current = best.cand;
      }
    }
    if (chain.length >= 3) chains.push(chain);
    else for (const it of chain) if (it !== start) it.used = false; // release, keep seed consumed
  }

  return chains.map(chain => {
    // Extend each end along its LOCAL tangent. Using the chord between the
    // first and last dash turns an orthogonal/polyline connector into a false
    // diagonal and makes caption-gap reconstruction impossible.
    const first = chain[0], last = chain[chain.length - 1];
    const second = chain[1], previous = chain[chain.length - 2];
    const firstLen = Math.hypot(second.cx - first.cx, second.cy - first.cy) || 1;
    const lastLen = Math.hypot(last.cx - previous.cx, last.cy - previous.cy) || 1;
    const e1 = {
      x: first.cx - (second.cx - first.cx) / firstLen * first.len / 2,
      y: first.cy - (second.cy - first.cy) / firstLen * first.len / 2,
    };
    const e2 = {
      x: last.cx + (last.cx - previous.cx) / lastLen * last.len / 2,
      y: last.cy + (last.cy - previous.cy) / lastLen * last.len / 2,
    };
    const thickness = median(chain.map(c => c.thick));
    const route = simplifyLineRoute([e1, ...chain.map(item => ({ x: item.cx, y: item.cy })), e2], thickness);
    let pathLen = 0;
    for (let i = 1; i < route.length; i++) {
      pathLen += Math.hypot(route[i].x - route[i - 1].x, route[i].y - route[i - 1].y);
    }
    const colorSample = [];
    for (const it of chain) {
      const p = it.s.pixels;
      for (let i = 0; i < p.length && colorSample.length < 200; i += 2) colorSample.push(p[i]);
    }
    return { e1, e2, route, pathLen, thickness, colorSample };
  });
}

function angleDiff(a, b) {
  let d = Math.abs(a - b) % (2 * Math.PI);
  if (d > Math.PI) d = 2 * Math.PI - d;
  return d;
}

/**
 * Detect closed rectangles among dashed chains: one top and one bottom
 * horizontal chain plus two verticals spanning between them. Chains crossing
 * an arrow may arrive split, so collinear chains are merged first.
 * Returns { frames: [{x0,y0,x1,y1,strokeHex}], rest: [chains] }.
 */
function extractDashedFrames(chains, { shapes = [], imageArea = Infinity, textLabels = [] } = {}) {
  const items = chains.map(ch => {
    const route = ch.route?.length >= 2 ? ch.route : [ch.e1, ch.e2];
    const xs = route.map(point => point.x), ys = route.map(point => point.y);
    const x0 = Math.min(...xs), x1 = Math.max(...xs);
    const y0 = Math.min(...ys), y1 = Math.max(...ys);
    const horiz = (x1 - x0) >= (y1 - y0);
    const majorSpan = Math.max(x1 - x0, y1 - y0);
    const minorSpan = Math.min(x1 - x0, y1 - y0);
    return {
      chains: [ch], horiz,
      // Dash ends at rounded frame corners can bend by a few pixels. They
      // still vote for an axis-aligned side; a real L/polyline has a large
      // secondary span and stays out of the frame matcher.
      straight: minorSpan <= Math.max(30, majorSpan * 0.08),
      x0, x1, y0, y1, used: false,
    };
  });
  const axisCenter = item => median(item.chains.flatMap(chain => item.horiz
    ? (chain.route?.length ? chain.route.map(point => point.y) : [chain.e1.y, chain.e2.y])
    : (chain.route?.length ? chain.route.map(point => point.x) : [chain.e1.x, chain.e2.x])));
  const gapCrossesNode = (a, b) => {
    const distance = Math.hypot(b.x - a.x, b.y - a.y);
    if (distance < 8) return false;
    const samples = Math.max(5, Math.min(30, Math.ceil(distance / 5)));
    return shapes.some(shape => {
      const area = shape.w * shape.h;
      if (shape.dashedFrame || shape.fromContour || area < imageArea * 0.0015
          || area > imageArea * 0.085) return false;
      const scx = (shape.x0 + shape.x1) / 2, scy = (shape.y0 + shape.y1) / 2;
      if (textLabels.some(label => scx >= label.x0 - 5 && scx <= label.x1 + 5
          && scy >= label.y0 - 5 && scy <= label.y1 + 5
          && area <= (label.x1 - label.x0 + 1) * (label.y1 - label.y0 + 1) * 2.2)) return false;
      const inset = Math.max(2, Math.min(6, Math.min(shape.w, shape.h) * 0.08));
      let inside = 0;
      for (let step = 1; step < samples; step++) {
        const t = step / samples;
        const x = a.x + (b.x - a.x) * t, y = a.y + (b.y - a.y) * t;
        if (x > shape.x0 + inset && x < shape.x1 - inset
            && y > shape.y0 + inset && y < shape.y1 - inset) inside++;
      }
      return inside >= 2;
    });
  };
  // merge collinear splits (a connector crossing the frame cuts a side in two)
  let merged = true;
  while (merged) {
    merged = false;
    outer: for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i], b = items[j];
        if (!a.straight || !b.straight) continue;
        if (a.horiz !== b.horiz) continue;
        if (a.horiz) {
          const yA = axisCenter(a), yB = axisCenter(b);
          const gap = Math.max(b.x0 - a.x1, a.x0 - b.x1, 0);
          if (Math.abs(yA - yB) <= 8 && gap <= 60) {
            const left = a.x0 <= b.x0 ? a : b, right = left === a ? b : a;
            if (gapCrossesNode({ x: left.x1, y: yA }, { x: right.x0, y: yB })) continue;
            a.x0 = Math.min(a.x0, b.x0); a.x1 = Math.max(a.x1, b.x1);
            a.y0 = Math.min(a.y0, b.y0); a.y1 = Math.max(a.y1, b.y1);
            a.chains.push(...b.chains);
            items.splice(j, 1); merged = true; break outer;
          }
        } else {
          const xA = axisCenter(a), xB = axisCenter(b);
          const gap = Math.max(b.y0 - a.y1, a.y0 - b.y1, 0);
          if (Math.abs(xA - xB) <= 8 && gap <= 60) {
            const top = a.y0 <= b.y0 ? a : b, bottom = top === a ? b : a;
            if (gapCrossesNode({ x: xA, y: top.y1 }, { x: xB, y: bottom.y0 })) continue;
            a.x0 = Math.min(a.x0, b.x0); a.x1 = Math.max(a.x1, b.x1);
            a.y0 = Math.min(a.y0, b.y0); a.y1 = Math.max(a.y1, b.y1);
            a.chains.push(...b.chains);
            items.splice(j, 1); merged = true; break outer;
          }
        }
      }
    }
  }
  const frames = [];
  const horizontals = items.filter(i => i.straight && i.horiz);
  const verticals = items.filter(i => i.straight && !i.horiz);
  const tol = 30;
  for (const top of horizontals) {
    if (top.used) continue;
    for (const bot of horizontals) {
      if (bot.used || bot === top) continue;
      const yTop = axisCenter(top), yBot = axisCenter(bot);
      if (yBot - yTop < 40) continue;
      const overlap = Math.min(top.x1, bot.x1) - Math.max(top.x0, bot.x0);
      if (overlap < 0.7 * Math.max(top.x1 - top.x0, bot.x1 - bot.x0)) continue;
      const xL = Math.min(top.x0, bot.x0), xR = Math.max(top.x1, bot.x1);
      const left = verticals.find(v => !v.used
        && Math.abs(axisCenter(v) - xL) <= tol
        && v.y0 <= yTop + tol && v.y1 >= yBot - tol);
      const right = verticals.find(v => !v.used && v !== left
        && Math.abs(axisCenter(v) - xR) <= tol
        && v.y0 <= yTop + tol && v.y1 >= yBot - tol);
      if (!left || !right) continue;
      top.used = bot.used = left.used = right.used = true;
      frames.push({
        x0: Math.round(Math.min(xL, left.x0)), y0: Math.round(Math.min(yTop, left.y0)),
        x1: Math.round(Math.max(xR, right.x1)), y1: Math.round(Math.max(yBot, left.y1)),
        strokeHex: top.chains[0].strokeHex,
      });
      break;
    }
  }
  const rest = [];
  for (const it of items) {
    if (it.used) continue;
    if (it.chains.length === 1) { rest.push(it.chains[0]); continue; }
    // Collinear chain fragments were already proven to describe the same
    // dashed stroke above.  Emit that aggregate even when it is not a frame;
    // returning the original pieces creates several fake relations from one
    // visibly continuous dashed connector.
    const thickness = median(it.chains.map(chain => chain.thickness));
    const colorSample = it.chains.flatMap(chain => chain.colorSample || []).slice(0, 400);
    const strokeHex = it.chains.find(chain => chain.strokeHex)?.strokeHex;
    if (it.horiz) {
      const y = axisCenter(it);
      rest.push({ e1: { x: it.x0, y }, e2: { x: it.x1, y }, thickness, colorSample, strokeHex });
    } else {
      const x = axisCenter(it);
      rest.push({ e1: { x, y: it.y0 }, e2: { x, y: it.y1 }, thickness, colorSample, strokeHex });
    }
  }
  return { frames, rest };
}

// ocr.js: thin wrapper around the locally vendored Tesseract.js build.
//
// Two source modes, same API:
//  - server mode: worker, WASM core and language data are served from
//    ./vendor over http (the regular app).
//  - inline mode: the single-file HTML build embeds all artifacts as base64
//    in window.__TESS_INLINE. file:// pages cannot fetch local files, so a
//    shimmed blob worker redirects every internal load (core importScripts,
//    wasm binary, traineddata fetch) to the embedded bytes.

import { tr } from './i18n.js';

let workerPromise = null;
// A worker that cannot start (CSP without 'wasm-unsafe-eval', blocked worker
// or missing language data) must not stall the analysis: after this deadline
// the start counts as failed and callers continue without text recognition.
let startTimeoutMs = 20000;

/** Adjust engine settings (startTimeoutMs: deadline for the worker start). */
export function configureOcr({ startTimeoutMs: timeout } = {}) {
  if (Number.isFinite(timeout) && timeout > 0) startTimeoutMs = timeout;
}

/** Forget the cached engine; a pending or running worker is terminated. */
export function resetOcr() {
  const pending = workerPromise;
  workerPromise = null;
  if (pending) pending.then(worker => worker.terminate()).catch(() => {});
}

/** True if the Tesseract engine is available in this build. */
export function ocrAvailable() {
  return typeof window !== 'undefined' && !!window.Tesseract;
}

function abs(path) {
  return new URL(path, window.location.href).href;
}

// Runs inside the blob worker BEFORE tesseract's worker code: decodes the
// embedded artifacts and reroutes core/wasm/language loading onto them.
const WORKER_SHIM = String.raw`
(function () {
  var D = self.__TESS_DATA;
  function bytes(b64) {
    var bin = atob(b64);
    var a = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) a[i] = bin.charCodeAt(i);
    return a;
  }
  self.__WASM_BYTES = bytes(D.wasm);
  var langs = { deu: bytes(D.deu), eng: bytes(D.eng) };
  var coreUrl = URL.createObjectURL(new Blob([atob(D.coreJs)], { type: 'text/javascript' }));
  D.wasm = D.deu = D.eng = D.coreJs = null;

  var origImport = self.importScripts.bind(self);
  self.importScripts = function () {
    var mapped = Array.prototype.map.call(arguments, function (u) {
      return String(u).indexOf('tesseract-core') !== -1 ? coreUrl : u;
    });
    origImport.apply(null, mapped);
    if (self.TesseractCore && !self.__coreWrapped) {
      self.__coreWrapped = true;
      var orig = self.TesseractCore;
      self.TesseractCore = function (args) {
        args = args || {};
        args.wasmBinary = self.__WASM_BYTES;
        args.locateFile = function (p) { return p; };
        return orig(args);
      };
    }
  };

  var origFetch = self.fetch ? self.fetch.bind(self) : null;
  self.fetch = function (url, opts) {
    var m = String(url).match(/(deu|eng)\.traineddata/);
    if (m && langs[m[1]]) return Promise.resolve(new Response(langs[m[1]]));
    return origFetch ? origFetch(url, opts) : Promise.reject(new Error('fetch unavailable'));
  };
})();
`;

function inlineWorkerOptions(inline) {
  const payload = 'self.__TESS_DATA=' + JSON.stringify({
    wasm: inline.wasm, deu: inline.deu, eng: inline.eng, coreJs: inline.coreJs,
  }) + ';\n' + WORKER_SHIM + '\n';
  const workerUrl = URL.createObjectURL(new Blob([payload, atob(inline.worker)], { type: 'text/javascript' }));
  return {
    workerPath: workerUrl,
    workerBlobURL: false,
    corePath: 'tesseract-core-inline.wasm.js', // rerouted by the shim
    langPath: 'inline',
    cacheMethod: 'none',
    gzip: true,
    logger: () => {},
  };
}

function startWorker() {
  const inline = window.__TESS_INLINE;
  const options = inline ? inlineWorkerOptions(inline) : {
    workerPath: abs('vendor/tesseract/worker.min.js'),
    corePath: abs('vendor/tesseract/'),
    langPath: abs('vendor/tessdata/'),
    workerBlobURL: false,
    logger: () => {},
  };
  // createWorker may also throw synchronously (Worker constructor blocked).
  const starting = Promise.resolve().then(() => window.Tesseract.createWorker('deu+eng', 1, options));
  if (inline) {
    // The inline worker script is a blob holding the whole embedded engine
    // (~30 MB). Once the start settled the worker has loaded it (or never
    // will); without revoking, every restart after an abort, a timeout or
    // resetOcr() would keep another copy alive until the page is closed.
    const release = () => URL.revokeObjectURL(options.workerPath);
    starting.then(release, release);
  }
  let timer = null;
  const deadline = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(
      tr`Texterkennung konnte nicht gestartet werden (keine Antwort nach ${Math.round(startTimeoutMs / 1000)} s).`)),
    startTimeoutMs);
  });
  return Promise.race([starting, deadline]).then(worker => {
    clearTimeout(timer);
    return worker;
  }, error => {
    clearTimeout(timer);
    // A worker that still comes up after the deadline is discarded.
    starting.then(worker => worker.terminate()).catch(() => {});
    throw error;
  });
}

async function getWorker(signal = null) {
  if (!workerPromise) {
    const attempt = startWorker();
    workerPromise = attempt;
    attempt.catch(() => { if (workerPromise === attempt) workerPromise = null; });
  }
  const pending = workerPromise;
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const error = new Error(tr('Texterkennung abgebrochen.')); error.name = 'AbortError'; reject(error);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

// Glyph-box height per em for common UI sans fonts (Arial/Helvetica, Segoe,
// SF, Roboto): flat cap and ascender tops ~0.72 em, x-height letters incl.
// round overshoot ~0.54 em, x-height plus descender ~0.74 em. Letters with
// font-specific extents (t, f, i, j, Q, J, accents) are not used as rulers.
const GLYPH_EM_RATIOS = [
  [/^[A-IK-PR-Z0-9bdhkl]$/, 0.72],
  [/^[acemnorsuvwxz]$/, 0.54],
  [/^[gpqy]$/, 0.74],
];

/** Per-symbol em-size estimates (canvas px) from Tesseract symbol boxes. */
function glyphEmSamples(word) {
  const samples = [];
  for (const symbol of word.symbols || []) {
    const text = String(symbol.text || '');
    const box = symbol.bbox;
    if (text.length !== 1 || !box) continue;
    const height = box.y1 - box.y0;
    if (!(height > 2)) continue;
    const entry = GLYPH_EM_RATIOS.find(([pattern]) => pattern.test(text));
    if (entry) samples.push(height / entry[1]);
  }
  return samples;
}

/**
 * Robust em size of a text line from its symbols' samples. LSTM symbol boxes
 * occasionally span the whole line; the median ignores those outliers.
 */
function emFromGlyphSamples(samples) {
  const usable = (samples || []).filter(Number.isFinite).sort((a, b) => a - b);
  if (usable.length < 2) return null;
  return usable[(usable.length - 1) >> 1];
}

/**
 * Recognize text on a canvas. Returns {words, lines} with bboxes in canvas
 * pixel coordinates: {text, conf, bbox:{x0,y0,x1,y1}}. Words carry
 * `emSamples` and their `symbols` (text + bbox), lines `emPx` (the em size
 * measured from glyph boxes) and their `words`.
 *
 * `sparse` (default) uses page segmentation mode SPARSE_TEXT, which finds
 * scattered short labels between diagram shapes, Tesseract's default layout
 * analysis discards those entirely. Use sparse:false for plain paragraphs.
 */
// One worker serves every caller (page-wide pass, per-shape crops, text
// copy). Jobs run strictly one after another so a page segmentation mode set
// for one call can never leak into another call's recognition.
let jobQueue = Promise.resolve();
const DEFAULT_PAGE_SEG_MODE = '11';

export function recognize(canvas, options = {}) {
  const job = jobQueue.then(() => recognizeNow(canvas, options));
  jobQueue = job.catch(() => {});
  return job;
}

async function recognizeNow(canvas, { sparse = true, pageSegMode = null, signal = null } = {}) {
  if (signal?.aborted) {
    const error = new Error(tr('Texterkennung abgebrochen.')); error.name = 'AbortError'; throw error;
  }
  const worker = await getWorker(signal);
  if (signal?.aborted) {
    workerPromise = null;
    await worker.terminate();
    const error = new Error(tr('Texterkennung abgebrochen.')); error.name = 'AbortError'; throw error;
  }
  const mode = String(pageSegMode || (sparse ? DEFAULT_PAGE_SEG_MODE : '3'));
  await worker.setParameters({ tessedit_pageseg_mode: mode });
  const recognition = worker.recognize(canvas, {}, { blocks: true, text: false });
  // Restore the default mode after a special-purpose call (PSM 6/7 crops);
  // skipped when the worker was terminated by an abort.
  const restore = () => {
    if (mode === DEFAULT_PAGE_SEG_MODE || workerPromise == null) return;
    return Promise.resolve(worker.setParameters({ tessedit_pageseg_mode: DEFAULT_PAGE_SEG_MODE })).catch(() => {});
  };
  const { data } = signal ? await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      fn(value);
    };
    const onAbort = () => {
      workerPromise = null;
      Promise.resolve(worker.terminate()).catch(() => {});
      const error = new Error(tr('Texterkennung abgebrochen.')); error.name = 'AbortError';
      finish(reject, error);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    recognition.then(value => finish(resolve, value), error => finish(reject, error));
  }) : await recognition;
  await restore();
  const words = [], lines = [];
  const normalizedWordText = word => {
    const symbols = (word.symbols || []).filter(symbol => symbol.text && symbol.bbox);
    if (symbols.length < 2) return String(word.text || '').trim();
    const widths = symbols.map(symbol => Math.max(1, symbol.bbox.x1 - symbol.bbox.x0)).sort((a, b) => a - b);
    const positiveGaps = [];
    for (let index = 1; index < symbols.length; index++) {
      positiveGaps.push(Math.max(0, symbols[index].bbox.x0 - symbols[index - 1].bbox.x1));
    }
    positiveGaps.sort((a, b) => a - b);
    const medianWidth = widths[(widths.length / 2) | 0];
    const medianGap = positiveGaps[(positiveGaps.length / 2) | 0] || 0;
    // The LSTM engine reports loose symbol boxes; only a gap of about a full
    // letter between two real word parts is a missed space ("Versio n").
    const spaceThreshold = Math.max(4, medianWidth * 0.95, medianGap * 3.2);
    let text = String(symbols[0].text || '');
    for (let index = 1; index < symbols.length; index++) {
      const gap = symbols[index].bbox.x0 - symbols[index - 1].bbox.x1;
      const nextText = String(symbols[index].text || '');
      if (gap >= spaceThreshold && index >= 2 && symbols.length - index >= 2 && /[\p{L}\p{N}]$/u.test(text)
          && /^[\p{L}\p{N}]/u.test(nextText)) text += ' ';
      text += nextText;
    }
    return text.trim() || String(word.text || '').trim();
  };
  for (const block of data.blocks || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        const lineWords = (line.words || []).filter(w => w.text && w.text.trim());
        if (!lineWords.length) continue;
        const normalizedWords = lineWords.map(word => ({
          text: normalizedWordText(word), conf: word.confidence, bbox: word.bbox,
          bold: !!word.is_bold, italic: !!word.is_italic,
          fontSize: Number(word.font_size) || null, fontName: word.font_name || null,
          emSamples: glyphEmSamples(word),
          symbols: (word.symbols || []).filter(symbol => symbol.text && symbol.bbox)
            .map(symbol => ({ text: String(symbol.text), bbox: symbol.bbox })),
        }));
        const styleWeight = normalizedWords.reduce((sum, word) => sum + Math.max(1, word.text.length), 0);
        const weighted = key => normalizedWords.reduce((sum, word) =>
          sum + (word[key] ? Math.max(1, word.text.length) : 0), 0) / Math.max(1, styleWeight) >= 0.55;
        const fontSizes = normalizedWords.map(word => word.fontSize).filter(Number.isFinite).sort((a, b) => a - b);
        lines.push({
          text: normalizedWords.map(word => word.text).join(' ').replace(/\s+/g, ' ').trim(),
          conf: line.confidence, bbox: line.bbox,
          bold: weighted('bold'), italic: weighted('italic'),
          fontSize: fontSizes.length ? fontSizes[(fontSizes.length / 2) | 0] : null,
          emPx: emFromGlyphSamples(normalizedWords.flatMap(word => word.emSamples)),
          words: normalizedWords,
        });
        words.push(...normalizedWords);
      }
    }
  }
  return { words, lines };
}

const hasRealText = (s) => /[\p{L}\p{N}]/u.test(s);

/** Recognize plain text (for "copy text out of a screenshot" use cases). */
export async function recognizeText(canvas) {
  let { lines } = await recognize(canvas, { sparse: false });
  let usable = lines.filter(l => l.conf >= 35 && hasRealText(l.text));
  if (!usable.length) {
    ({ lines } = await recognize(canvas, { sparse: true }));
    usable = lines.filter(l => l.conf >= 35 && hasRealText(l.text));
  }
  return usable.map(l => l.text).join('\n');
}

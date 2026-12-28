// Offline copy of the application and the text recognition.
// Everything between the GENERATED markers is written by
// `python3 tools/build_release.py --sync` from the import graph (js/app.js), the
// assets index.html links and the files js/ocr.js actually requests; CACHE
// carries VERSION plus a content hash, so every change installs a new worker.
// `python3 tools/build_release.py --check` fails when this block is out of date.
/* GENERATED:CORE:START */
const CACHE = 'dromedraft-v1.0.0-77d4c3edc7';
const CORE = [
  './',
  './index.html',
  './css/app.css',
  './assets/dromedraft.svg',
  './manifest.webmanifest',
  './anleitung.html',
  './manual.html',
  './assets/dromedraft-app.svg',
  './js/app.js',
  './js/capture.js',
  './js/diagram-model.js',
  './js/diagram-view.js',
  './js/drawio.js',
  './js/html2diagram.js',
  './js/i18n.js',
  './js/img2shapes.js',
  './js/lang/en.js',
  './js/mxutil.js',
  './js/ocr.js',
  './js/pdf2diagram.js',
  './js/pptx2diagram.js',
  './js/recognition-model.js',
  './js/recognition-review.js',
  './js/recognition/areas.js',
  './js/recognition/arrowheads.js',
  './js/recognition/capture-frame.js',
  './js/recognition/connectors.js',
  './js/recognition/evidence.js',
  './js/recognition/fidelity.js',
  './js/recognition/glyphs.js',
  './js/recognition/node-probe.js',
  './js/recognition/reconstruct.js',
  './js/recognition/repair.js',
  './js/recognition/resample.js',
  './js/recognition/shape-ocr.js',
  './js/recognition/skeleton.js',
  './js/recognition/stroke-graph.js',
  './js/recognition/strokes.js',
  './js/recognition/symbols.js',
  './js/recognition/tracer.js',
  './js/refine.js',
  './js/storage.js',
  './js/svg2diagram.js',
  './js/text2diagram.js',
  './js/zip.js'
];
// precached; the runtime js/ocr.js requests (LSTM engine, SIMD core)
const OPTIONAL_OCR = [
  './vendor/tesseract/tesseract.min.js',
  './vendor/tesseract/worker.min.js',
  './vendor/tesseract/tesseract-core-simd-lstm.wasm.js',
  './vendor/tessdata/deu.traineddata.gz',
  './vendor/tessdata/eng.traineddata.gz'
];
// core for browsers without WebAssembly SIMD: cached when first used
const OCR_ON_DEMAND = [
  './vendor/tesseract/tesseract-core-lstm.wasm.js'
];
/* GENERATED:CORE:END */
const CACHEABLE = new Set([...CORE, ...OPTIONAL_OCR, ...OCR_ON_DEMAND]);

// Hosts like GitHub Pages let browsers keep files for minutes. Asking the
// server each time (usually a short 304) keeps old and new modules apart.
const FRESH = { cache: 'no-cache' };

/** The same answer, but the browser may not keep it for later page views. */
function unkept(response) {
  if (!response.ok || response.type !== 'basic') return response;
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'no-cache');
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// A hanging network (captive portal, proxy) must not block the app start:
// after the timeout the cached copy answers instead.
function fetchWithTimeout(request, ms) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('network timeout')), ms);
    fetch(request, FRESH).then(response => { clearTimeout(timer); resolve(response); },
      error => { clearTimeout(timer); reject(error); });
  });
}

function relativeAsset(url) {
  const scope = new URL(self.registration.scope);
  if (!url.pathname.startsWith(scope.pathname)) return null;
  const relative = url.pathname.slice(scope.pathname.length);
  return relative ? `./${relative}` : './';
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(CORE.map(asset => new Request(asset, FRESH)));
    await Promise.allSettled(OPTIONAL_OCR.map(asset => cache.add(new Request(asset, FRESH))));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(names.filter(name => name.startsWith('dromedraft-') && name !== CACHE)
      .map(name => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    const asset = relativeAsset(url);
    const isAppNavigation = asset === './' || asset === './index.html';
    event.respondWith(fetch(request, FRESH).then(async response => {
      if (response.ok && isAppNavigation) {
        const copy = response.clone();
        const cache = await caches.open(CACHE);
        await cache.put('./index.html', copy);
      }
      return unkept(response);
    }).catch(async () => {
      const cache = await caches.open(CACHE);
      const exact = await cache.match(request, { ignoreSearch: true });
      if (exact) return exact;
      if (isAppNavigation) return (await cache.match('./index.html')) || (await cache.match('./'));
      return new Response('Not available offline.', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }));
    return;
  }
  // OCR engine and language data never change within a release: cache first.
  // OCR_ON_DEMAND (the non-SIMD core) is not precached but kept once used.
  // App code goes network first, so a deployment is live on the next reload
  // even if a release forgot to bump CACHE; the cache is the offline fallback.
  // Entries are stored under their canonical URL (without the cache-buster
  // query), so a first offline launch also finds modules cached at install.
  const asset = relativeAsset(url);
  if (OPTIONAL_OCR.includes(asset) || OCR_ON_DEMAND.includes(asset)) {
    event.respondWith(caches.open(CACHE).then(async cache => {
      const cached = await cache.match(request, { ignoreSearch: true });
      if (cached) return cached;
      const response = await fetch(request);
      if (response.ok) await cache.put(asset, response.clone());
      return response;
    }));
    return;
  }
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const response = await fetchWithTimeout(request, 4000);
      if (response.ok && CACHEABLE.has(asset)) await cache.put(asset, response.clone());
      return unkept(response);
    } catch (error) {
      const cached = await cache.match(request, { ignoreSearch: true })
        || (asset && await cache.match(asset));
      if (cached) return cached;
      throw error;
    }
  })());
});

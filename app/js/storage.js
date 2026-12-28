// storage.js: guarded browser persistence for the working diagram, small
// settings and the optional admin configuration.
//
// The diagram lives in IndexedDB (no ~5 MB localStorage quota, so embedded
// images and residual layers fit). Settings stay in localStorage. Every
// access is wrapped: blocked storage (privacy modes, enterprise policies,
// full quota) must never break the app start or throw into callers.

import { DEFAULT_DRAWIO_URL, httpOrigin } from './drawio.js';

export const FALLBACK_XML_KEY = 'dromedraft.xml';
export const ADMIN_CONFIG_URL = './dromedraft.config.json';
const ADMIN_CONFIG_CACHE_KEY = 'dromedraft.adminConfig';

function defaultLocalStorage() {
  try { return globalThis.localStorage || null; } catch { return null; }
}

function defaultIndexedDb() {
  try { return globalThis.indexedDB || null; } catch { return null; }
}

// ---------------------------------------------------------------------------
// Settings (localStorage, never throws)
// ---------------------------------------------------------------------------

export function readSetting(key, storage = defaultLocalStorage()) {
  try { return storage ? storage.getItem(key) : null; } catch { return null; }
}

export function writeSetting(key, value, storage = defaultLocalStorage()) {
  try {
    if (!storage) return false;
    storage.setItem(key, String(value));
    return true;
  } catch {
    return false;
  }
}

export function removeSetting(key, storage = defaultLocalStorage()) {
  try {
    if (!storage) return false;
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

export function readJsonSetting(key, fallback = null, storage = defaultLocalStorage()) {
  const raw = readSetting(key, storage);
  if (raw == null) return fallback;
  try { return JSON.parse(raw); } catch { return fallback; }
}

export function writeJsonSetting(key, value, storage = defaultLocalStorage()) {
  let raw;
  try { raw = JSON.stringify(value); } catch { return false; }
  return writeSetting(key, raw, storage);
}

export function isQuotaError(error) {
  const name = error?.name || '';
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED'
    || error?.code === 22 || error?.code === 1014;
}

// ---------------------------------------------------------------------------
// Diagram document store (IndexedDB, localStorage fallback)
// ---------------------------------------------------------------------------

/**
 * Persistent slot for the current diagram.
 *
 * load()  resolves the stored XML or null (never rejects). A value that
 *         was kept in localStorage while IndexedDB was unavailable moves into
 *         IndexedDB, so it does not eat the settings quota.
 * save()  resolves true/false (never rejects). Writes are serialized and
 *         coalesced: a burst of saves stores only the newest state, and an
 *         older write can never land after a newer one.
 * clear() removes the stored diagram.
 *
 * Failures are reported through onError({ error, quota, backend }).
 * `memory: true` keeps everything in memory (tests, throwaway sessions).
 */
export function createDocumentStore({
  indexedDB: factory = defaultIndexedDb(),
  storage = defaultLocalStorage(),
  dbName = 'dromedraft', storeName = 'documents', key = 'current',
  fallbackKey = FALLBACK_XML_KEY, memory = false, openTimeoutMs = 3000,
  onError = null,
} = {}) {
  let backend = memory ? 'memory' : 'pending';
  let cached = null;
  let lastError = null;
  let dbPromise = null;
  let chain = Promise.resolve(true);
  let scheduled = null;
  let pendingXml;

  const report = (error) => {
    lastError = error;
    if (typeof onError === 'function') {
      try { onError({ error, quota: isQuotaError(error), backend }); } catch { /* observer bug */ }
    }
  };

  function openDb() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      if (!factory || typeof factory.open !== 'function') {
        reject(new Error('IndexedDB is not available.'));
        return;
      }
      let request, settled = false;
      const finish = (fn, value) => { if (!settled) { settled = true; clearTimeout(timer); fn(value); } };
      const timer = setTimeout(() => finish(reject, new Error('IndexedDB does not answer.')), openTimeoutMs);
      try {
        request = factory.open(dbName, 1);
      } catch (error) {
        finish(reject, error);
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
      };
      request.onsuccess = () => {
        const db = request.result;
        if (settled) { db.close(); return; }
        // Another tab upgrading the schema: release the handle, reopen lazily.
        db.onversionchange = () => { db.close(); dbPromise = null; };
        db.onclose = () => { dbPromise = null; };
        finish(resolve, db);
      };
      request.onerror = () => finish(reject, request.error || new Error('IndexedDB could not be opened.'));
    });
    dbPromise.catch(() => { dbPromise = null; });
    return dbPromise;
  }

  function transact(mode, operation) {
    return openDb().then(db => new Promise((resolve, reject) => {
      let tx, result;
      try {
        tx = db.transaction(storeName, mode);
      } catch (error) {
        dbPromise = null;
        reject(error);
        return;
      }
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed.'));
      tx.onabort = () => reject(tx.error || new DOMException('IndexedDB transaction aborted.', 'AbortError'));
      try {
        const request = operation(tx.objectStore(storeName));
        if (request) request.onsuccess = () => { result = request.result; };
      } catch (error) {
        try { tx.abort(); } catch { /* already finished */ }
        reject(error);
      }
    }));
  }

  const record = xml => ({ xml, savedAt: Date.now(), format: 1 });

  async function load() {
    if (backend === 'memory') return cached;
    const kept = readSetting(fallbackKey, storage);
    let stored;
    try {
      stored = await transact('readonly', objectStore => objectStore.get(key));
      backend = 'indexeddb';
    } catch (error) {
      // IndexedDB missing or blocked: keep working with localStorage.
      backend = storage ? 'localstorage' : 'none';
      lastError = error;
      cached = kept || null;
      return cached;
    }
    const xml = typeof stored === 'string' ? stored : stored?.xml || null;
    if (xml) {
      if (kept != null) removeSetting(fallbackKey, storage);
      cached = xml;
      return xml;
    }
    if (kept) {
      try {
        await transact('readwrite', objectStore => objectStore.put(record(kept), key));
        removeSetting(fallbackKey, storage);
      } catch (error) {
        lastError = error; // keep the copy; the next save retries
      }
    }
    cached = kept || null;
    return cached;
  }

  async function writeIndexedDb(xml) {
    const operation = objectStore => (xml ? objectStore.put(record(xml), key) : objectStore.delete(key));
    try {
      await transact('readwrite', operation);
    } catch (error) {
      if (isQuotaError(error)) throw error;
      // A closed or reset connection gets exactly one fresh attempt.
      dbPromise = null;
      await transact('readwrite', operation);
    }
    backend = 'indexeddb';
    if (xml) removeSetting(fallbackKey, storage);
  }

  async function write(xml) {
    if (backend === 'memory') return true;
    try {
      if (backend === 'pending' || backend === 'indexeddb') {
        try {
          await writeIndexedDb(xml);
          return true;
        } catch (error) {
          if (backend === 'indexeddb' || isQuotaError(error)) throw error;
          backend = storage ? 'localstorage' : 'none';
        }
      }
      if (backend === 'none' || !storage) throw new Error('No browser storage available.');
      if (xml) storage.setItem(fallbackKey, xml); else storage.removeItem(fallbackKey);
      return true;
    } catch (error) {
      report(error);
      return false;
    }
  }

  function save(xml) {
    cached = xml || null;
    pendingXml = xml || '';
    if (!scheduled) {
      scheduled = chain.then(() => {
        scheduled = null;
        const value = pendingXml;
        pendingXml = undefined;
        return write(value);
      });
      chain = scheduled.catch(() => false);
    }
    return scheduled;
  }

  return {
    load,
    save,
    clear: () => save(''),
    get backend() { return backend; },
    get cached() { return cached; },
    get lastError() { return lastError; },
  };
}

// ---------------------------------------------------------------------------
// Optional admin configuration (dromedraft.config.json next to index.html)
// ---------------------------------------------------------------------------

/**
 * Validate a parsed config object; unknown fields are dropped.
 *   drawioUrl  address "In draw.io öffnen" leads to (default: app.diagrams.net);
 *              false removes the handover. A malformed address also removes it:
 *              a typo must not send diagrams to the public default.
 *   imprintUrl, privacyUrl  pages every visitor can open from the app, as an
 *              address or relative to the app (for public websites).
 */
export function normalizeAdminConfig(raw) {
  const config = { drawioUrl: DEFAULT_DRAWIO_URL, imprintUrl: null, privacyUrl: null };
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return config;
  if (raw.drawioUrl !== undefined) {
    // null counts as an answer: the cached copy of a disabled handover must
    // stay disabled.
    config.drawioUrl = typeof raw.drawioUrl === 'string' && httpOrigin(raw.drawioUrl) ? raw.drawioUrl.trim() : null;
  }
  config.imprintUrl = pageAddress(raw.imprintUrl);
  config.privacyUrl = pageAddress(raw.privacyUrl);
  return config;
}

/** Address of a web page, relative ones included; anything else is null. */
function pageAddress(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim(), globalThis.location?.href);
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch { return null; }
}

/**
 * Load the optional admin configuration. Never rejects.
 * Missing file (404) → defaults. Network failure, timeout or broken JSON →
 * the last successfully loaded config (so an offline start keeps a disabled
 * handover), otherwise defaults. Skipped on file:// (single-file build).
 */
export async function loadAdminConfig({
  url = ADMIN_CONFIG_URL, fetchImpl = globalThis.fetch,
  protocol = globalThis.location?.protocol, timeoutMs = 2500,
  storage = defaultLocalStorage(),
} = {}) {
  const defaults = normalizeAdminConfig(null);
  const cachedConfig = () => {
    const cachedRaw = readJsonSetting(ADMIN_CONFIG_CACHE_KEY, null, storage);
    return cachedRaw ? normalizeAdminConfig(cachedRaw) : null;
  };
  if (protocol === 'file:' || typeof fetchImpl !== 'function') {
    return { config: defaults, source: 'default' };
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = setTimeout(() => controller?.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      cache: 'no-cache', credentials: 'same-origin', mode: 'same-origin',
      signal: controller?.signal,
    });
    if (response.status === 404 || response.status === 410) {
      removeSetting(ADMIN_CONFIG_CACHE_KEY, storage);
      return { config: defaults, source: 'default' };
    }
    if (!response.ok) throw new Error(`configuration: HTTP ${response.status}`);
    const config = normalizeAdminConfig(JSON.parse(await response.text()));
    writeJsonSetting(ADMIN_CONFIG_CACHE_KEY, config, storage);
    return { config, source: 'file' };
  } catch (error) {
    const fallback = cachedConfig();
    return { config: fallback || defaults, source: fallback ? 'cache' : 'default', error: error?.message || String(error) };
  } finally {
    clearTimeout(timer);
  }
}

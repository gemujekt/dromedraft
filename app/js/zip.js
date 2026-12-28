// Minimal read-only ZIP container for browser-local Office imports.
// Supports the two methods used by OOXML packages: stored and raw DEFLATE.
//
// openZip() only parses the central directory; entries are inflated lazily
// on request, under a per-entry and a per-archive byte budget that is
// enforced while streaming (a zip bomb is cancelled, never materialized).

import { inflateLimited, inflateBudget, inflateLimitError } from './mxutil.js';
import { tr } from './i18n.js';

export const ZIP_ENTRY_LIMIT_BYTES = 100 * 1024 * 1024;
export const ZIP_TOTAL_LIMIT_BYTES = 200 * 1024 * 1024;
const ZIP_MAX_ENTRIES = 20000;

function findEndOfCentralDirectory(bytes, view) {
  const start = Math.max(0, bytes.length - 65557);
  for (let offset = bytes.length - 22; offset >= start; offset--) {
    if (view.getUint32(offset, true) === 0x06054b50) return offset;
  }
  return -1;
}

function damaged(what = tr('Das ZIP-Verzeichnis')) {
  return new Error(tr`${what} ist beschädigt.`);
}

/**
 * Parse a ZIP archive. Returns { names, has, size, bytes, text }.
 * Options: maxEntryBytes / maxTotalBytes (inflated bytes), maxEntries.
 */
export function openZip(arrayBuffer, {
  maxEntryBytes = ZIP_ENTRY_LIMIT_BYTES, maxTotalBytes = ZIP_TOTAL_LIMIT_BYTES, maxEntries = ZIP_MAX_ENTRIES,
} = {}) {
  const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 22) throw new Error(tr('Ungültiger ZIP-/Office-Container.'));
  const eocd = findEndOfCentralDirectory(bytes, view);
  if (eocd < 0) throw new Error(tr('Ungültiger ZIP-/Office-Container.'));
  const total = view.getUint16(eocd + 10, true);
  let cursor = view.getUint32(eocd + 16, true);
  if (total === 0xffff || cursor === 0xffffffff) throw new Error(tr('ZIP64-Container werden nicht unterstützt.'));
  if (total > maxEntries) throw new Error(tr`Der ZIP-Container enthält zu viele Einträge (${total}).`);
  const decoder = new TextDecoder();
  const entries = new Map();
  for (let index = 0; index < total; index++) {
    if (cursor + 46 > bytes.length || view.getUint32(cursor, true) !== 0x02014b50) throw damaged();
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    if (cursor + 46 + nameLength > bytes.length) throw damaged();
    const name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    cursor += 46 + nameLength + extraLength + commentLength;
    if (name.endsWith('/')) continue; // directory entry
    entries.set(name, { name, flags, method, compressedSize, uncompressedSize, localOffset });
  }
  const budget = inflateBudget(maxTotalBytes);

  function dataRange(entry) {
    const { localOffset, compressedSize, name } = entry;
    if (localOffset + 30 > bytes.length || view.getUint32(localOffset, true) !== 0x04034b50) {
      throw damaged(tr`ZIP-Eintrag ${name}`);
    }
    const start = localOffset + 30 + view.getUint16(localOffset + 26, true) + view.getUint16(localOffset + 28, true);
    if (start + compressedSize > bytes.length) throw damaged(tr`ZIP-Eintrag ${name}`);
    return bytes.subarray(start, start + compressedSize);
  }

  async function entryBytes(name) {
    const entry = entries.get(name);
    if (!entry) return null;
    if (entry.flags & 1) throw new Error(tr`ZIP-Eintrag ${name} ist verschlüsselt.`);
    const remaining = budget.limit - budget.used;
    // Declared sizes can lie, the streaming check below is authoritative;
    // an honest oversize entry is rejected without any work.
    if (entry.uncompressedSize > maxEntryBytes) throw inflateLimitError(tr('Der ZIP-Inhalt'), maxEntryBytes);
    if (entry.uncompressedSize > remaining) throw inflateLimitError(tr('Der ZIP-Inhalt'), budget.limit);
    const compressed = dataRange(entry);
    let data;
    if (entry.method === 0) {
      if (compressed.length > Math.min(maxEntryBytes, remaining)) {
        throw inflateLimitError(tr('Der ZIP-Inhalt'), compressed.length > maxEntryBytes ? maxEntryBytes : budget.limit);
      }
      data = compressed.slice();
      budget.used += data.length;
    } else if (entry.method === 8) {
      data = await inflateLimited(compressed, 'deflate-raw', { maxBytes: maxEntryBytes, budget, label: tr('Der ZIP-Inhalt') });
    } else {
      throw new Error(tr`ZIP-Kompressionsmethode ${entry.method} wird nicht unterstützt.`);
    }
    if (entry.uncompressedSize && data.length !== entry.uncompressedSize) {
      throw new Error(tr`ZIP-Eintrag ${name} ist unvollständig.`);
    }
    return data;
  }

  return {
    names: [...entries.keys()],
    has: name => entries.has(name),
    size: name => entries.get(name)?.uncompressedSize ?? null,
    bytes: entryBytes,
    async text(name) {
      const data = await entryBytes(name);
      return data ? new TextDecoder().decode(data) : null;
    },
    get inflatedBytes() { return budget.used; },
  };
}

/** Eager compatibility API: all entries as Map(name → Uint8Array), same limits. */
export async function readZipEntries(arrayBuffer, options = {}) {
  const zip = openZip(arrayBuffer, options);
  const entries = new Map();
  for (const name of zip.names) entries.set(name, await zip.bytes(name));
  return entries;
}

export function zipText(entries, name) {
  const bytes = entries.get(name);
  return bytes ? new TextDecoder().decode(bytes) : null;
}

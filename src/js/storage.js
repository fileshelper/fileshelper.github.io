// ==========================================================================
// FilesHelper — Local Private File Storage Engine (IndexedDB + OPFS)
// 100% On-Device, Offline-First, Safe for iOS Safari & Standalone PWA
// ==========================================================================

import { getFileCategory, splitFilename } from './i18n.js';
import { createZipBlob } from './zip.js';

const DB_NAME = 'FilesHelperDB';
const DB_VERSION = 3;
const STORE_ITEMS = 'items';
const STORE_BLOBS = 'blobs';
const STORE_THUMBS = 'thumbnails';
const STORE_SEARCH = 'search_index';
const STORE_CHUNKS = 'doc_chunks';

let dbPromise = null;
let dbInstance = null;
let opfsDirPromise = null;

function uid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'fh_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
}

function resetDB() {
  dbPromise = null;
  dbInstance = null;
}

function isClosingError(err) {
  if (!err) return false;
  const name = err.name || '';
  const msg = String(err.message || err).toLowerCase();
  return (
    name === 'InvalidStateError' ||
    name === 'AbortError' ||
    msg.includes('closing') ||
    msg.includes('closed') ||
    msg.includes('connection')
  );
}

async function openDB(forceFresh = false) {
  if (forceFresh) {
    resetDB();
  }
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_ITEMS)) {
          const store = db.createObjectStore(STORE_ITEMS, { keyPath: 'id' });
          store.createIndex('parentId', 'parentId', { unique: false });
          store.createIndex('trashed', 'trashed', { unique: false });
          store.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains(STORE_BLOBS)) {
          db.createObjectStore(STORE_BLOBS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_THUMBS)) {
          db.createObjectStore(STORE_THUMBS, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(STORE_SEARCH)) {
          db.createObjectStore(STORE_SEARCH, { keyPath: 'key' });
        }
        if (!db.objectStoreNames.contains(STORE_CHUNKS)) {
          const chunkStore = db.createObjectStore(STORE_CHUNKS, { keyPath: 'chunkId' });
          chunkStore.createIndex('fileId', 'fileId', { unique: false });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        dbInstance = db;
        db.onclose = () => {
          if (dbInstance === db) resetDB();
        };
        db.onversionchange = () => {
          try { db.close(); } catch {}
          if (dbInstance === db) resetDB();
        };
        db.onabort = () => {
          if (dbInstance === db) resetDB();
        };
        resolve(db);
      };
      req.onerror = () => {
        resetDB();
        reject(req.error);
      };
      req.onblocked = () => {
        resetDB();
      };
    });
  }
  return dbPromise;
}

async function runTx(storeName, mode, operation) {
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const db = await openDB(attempt > 0);
      return await new Promise((resolve, reject) => {
        let tx;
        try {
          tx = db.transaction(storeName, mode);
        } catch (err) {
          reject(err);
          return;
        }
        const store = tx.objectStore(storeName);
        let reqResult;
        let hasResult = false;
        let req;
        try {
          req = operation(store, tx);
        } catch (err) {
          reject(err);
          return;
        }
        if (req && typeof req === 'object') {
          req.onsuccess = () => {
            reqResult = req.result;
            hasResult = true;
          };
          req.onerror = () => reject(req.error || new Error('IDB request failed'));
        }
        tx.oncomplete = () => resolve(hasResult ? reqResult : undefined);
        tx.onerror = () => reject(tx.error || new Error('IDB transaction failed'));
        tx.onabort = () => reject(tx.error || new DOMException('Transaction aborted', 'AbortError'));
      });
    } catch (err) {
      lastErr = err;
      if (isClosingError(err) && attempt < 3) {
        resetDB();
        await new Promise((r) => setTimeout(r, 40 * (attempt + 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      // iOS Safari often closes IDB connections when returning from native pickers or background.
      // Cached OPFS directory handles can also go stale after the storage process restarts.
      resetDB();
      opfsDirPromise = null;
    }
  });
}

async function getOpfsDir(forceFresh = false) {
  if (forceFresh) opfsDirPromise = null;
  if (opfsDirPromise === null) {
    opfsDirPromise = (async () => {
      try {
        if (navigator.storage && typeof navigator.storage.getDirectory === 'function') {
          const root = await navigator.storage.getDirectory();
          return await root.getDirectoryHandle('fh_blobs', { create: true });
        }
      } catch {
        // Fallback silently to IndexedDB blob store (e.g. Private Browsing)
      }
      return null;
    })();
  }
  return opfsDirPromise;
}

async function putItem(item) {
  await runTx(STORE_ITEMS, 'readwrite', (store) => store.put(item));
  return item;
}

async function removeItemMeta(id) {
  await runTx(STORE_ITEMS, 'readwrite', (store) => store.delete(id));
}

const LARGE_FILE_THRESHOLD = 32 * 1024 * 1024; // 32 MB

function readBlobAsArrayBuffer(blob) {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer().catch((err) => {
      // Fallback to FileReader on iOS Safari when File.arrayBuffer() flakes
      if (typeof FileReader === 'undefined') throw err;
      return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error || err);
        reader.readAsArrayBuffer(blob);
      });
    });
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error('FileReader failed'));
    reader.readAsArrayBuffer(blob);
  });
}

async function writeBlobToOpfs(id, blob) {
  const opfs = await getOpfsDir();
  if (!opfs) return false;
  try {
    const fh = await opfs.getFileHandle(id, { create: true });
    if (typeof fh.createWritable === 'function') {
      const writable = await fh.createWritable();
      // Stream large files directly to OPFS to keep iPhone Safari RAM usage tiny!
      if (blob.size >= LARGE_FILE_THRESHOLD && typeof blob.stream === 'function') {
        await blob.stream().pipeTo(writable);
      } else {
        await writable.write(blob);
        await writable.close();
      }
      return true;
    }
    await opfs.removeEntry(id).catch(() => {});
  } catch {
    try { await opfs.removeEntry(id); } catch {}
  }
  return false;
}

async function writeBlob(id, blob) {
  if (await writeBlobToOpfs(id, blob)) {
    return 'opfs';
  }
  await runTx(STORE_BLOBS, 'readwrite', (store) => store.put({ id, blob }));
  return 'idb';
}

async function readOpfsFile(id) {
  // iOS can invalidate a cached OPFS directory handle after the app was backgrounded.
  // The old code then silently fell back to an empty IndexedDB slot and reported
  // "File data unavailable". Retry once with a freshly acquired root handle.
  for (let attempt = 0; attempt < 2; attempt++) {
    const dir = await getOpfsDir(attempt > 0);
    if (!dir) return null;
    try {
      const fh = await dir.getFileHandle(id);
      return await fh.getFile();
    } catch {
      // retry with a fresh handle
    }
  }
  return null;
}

async function readIdbBlob(id, mimeType) {
  const rec = await runTx(STORE_BLOBS, 'readonly', (store) => store.get(id));
  if (!rec) return null;
  const raw = rec.blob ?? rec.data ?? rec.buffer ?? rec.file ?? null;
  if (!raw) return null;
  if (raw instanceof Blob) return raw;
  if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
    return new Blob([raw], { type: mimeType || 'application/octet-stream' });
  }
  return null;
}

async function readBlob(item) {
  if (!item || item.type === 'folder') return null;
  const type = item.mimeType || 'application/octet-stream';

  const fromOpfs = async () => {
    const file = await readOpfsFile(item.id);
    if (!file) return null;
    // An empty leftover file (from an aborted OPFS write) must not mask real data
    if (item.size > 0 && file.size === 0) return null;
    return new Blob([file], { type: item.mimeType || file.type || 'application/octet-stream' });
  };
  const fromIdb = () => readIdbBlob(item.id, type);

  // Read the recorded location first, then the other one in case metadata is out of sync
  const order = item.storageKind === 'opfs' ? [fromOpfs, fromIdb] : [fromIdb, fromOpfs];
  let lastErr = null;
  for (const read of order) {
    try {
      const blob = await read();
      if (blob) return blob;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
  return null;
}

async function deleteBlob(item) {
  if (!item || item.type === 'folder') return;
  if (item.storageKind === 'opfs') {
    const opfs = await getOpfsDir();
    if (opfs) {
      try { await opfs.removeEntry(item.id); } catch {}
    }
  }
  try {
    await runTx(STORE_BLOBS, 'readwrite', (store) => store.delete(item.id));
  } catch {}
  try {
    await runTx(STORE_THUMBS, 'readwrite', (store) => store.delete(item.id));
  } catch {}
}

export async function getThumbnailCache(id) {
  return runTx(STORE_THUMBS, 'readonly', (store) => store.get(id));
}

export async function putThumbnailCache(record) {
  await runTx(STORE_THUMBS, 'readwrite', (store) => store.put(record));
}

export async function deleteThumbnailCache(id) {
  try {
    await runTx(STORE_THUMBS, 'readwrite', (store) => store.delete(id));
  } catch {}
}

export async function computeSha256(blobOrBytes) {
  let buf;
  if (blobOrBytes instanceof ArrayBuffer) {
    buf = blobOrBytes;
  } else if (blobOrBytes instanceof Uint8Array) {
    buf = blobOrBytes.buffer.slice(blobOrBytes.byteOffset, blobOrBytes.byteOffset + blobOrBytes.byteLength);
  } else {
    buf = await blobOrBytes.arrayBuffer();
  }

  if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
    try {
      const digest = await crypto.subtle.digest('SHA-256', buf);
      return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch {
      // Fallback below
    }
  }
  // Lightweight FNV-1a 64-bit style fallback for insecure HTTP test environments
  const bytes = new Uint8Array(buf);
  let h1 = 0x811c9dc5 >>> 0;
  let h2 = 0x01000193 >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    h1 = Math.imul(h1 ^ bytes[i], 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ bytes[bytes.length - 1 - i], 0x85ebca6b) >>> 0;
  }
  return `fnv-${bytes.length.toString(16)}-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export async function initStorage() {
  await openDB();
  await getOpfsDir();
}

export async function getAllItems() {
  return (await runTx(STORE_ITEMS, 'readonly', (store) => store.getAll())) || [];
}

export async function getItem(id) {
  if (!id) return null;
  return runTx(STORE_ITEMS, 'readonly', (store) => store.get(id));
}

export async function getBlob(itemOrId) {
  const item = typeof itemOrId === 'string' ? await getItem(itemOrId) : itemOrId;
  return readBlob(item);
}

export async function listChildren(parentId = null, { includeTrashed = false } = {}) {
  const all = await getAllItems();
  return all.filter((it) => (it.parentId ?? null) === (parentId ?? null) && (includeTrashed ? true : !it.trashed));
}

export async function getBreadcrumbs(folderId) {
  const trail = [];
  const all = await getAllItems();
  const map = new Map(all.map((i) => [i.id, i]));
  let cur = folderId;
  const guard = new Set();
  while (cur && map.has(cur) && !guard.has(cur)) {
    guard.add(cur);
    const node = map.get(cur);
    trail.unshift(node);
    cur = node.parentId;
  }
  return trail;
}

async function resolveUniqueName(parentId, desiredName, ignoreId = null) {
  const siblings = await listChildren(parentId, { includeTrashed: false });
  const existing = new Set(siblings.filter((s) => s.id !== ignoreId).map((s) => s.name.toLowerCase()));
  if (!existing.has(desiredName.toLowerCase())) return desiredName;

  const { base, ext } = splitFilename(desiredName);
  let n = 2;
  while (existing.has(`${base} (${n})${ext}`.toLowerCase())) {
    n++;
  }
  return `${base} (${n})${ext}`;
}

export async function createFolder(name, parentId = null) {
  const trimmed = String(name || '').trim() || 'New Folder';
  const uniqueName = await resolveUniqueName(parentId, trimmed);
  const now = Date.now();
  const folder = {
    id: uid(),
    name: uniqueName,
    parentId: parentId ?? null,
    type: 'folder',
    mimeType: '',
    size: 0,
    createdAt: now,
    updatedAt: now,
    starred: false,
    tags: [],
    trashed: false,
    trashedAt: null,
    sha256: '',
    storageKind: 'none',
  };
  return putItem(folder);
}

/**
 * Compute a low-RAM fingerprint for very large files (e.g. 200MB+ iPhone videos)
 * by hashing [size + first 2MB + middle 2MB + last 2MB] instead of loading the
 * entire video into contiguous RAM.
 */
async function computeLargeFileHash(blob) {
  const sampleSize = 2 * 1024 * 1024; // 2 MB per slice
  const size = blob.size;
  const midStart = Math.max(0, Math.floor((size - sampleSize) / 2));
  const tailStart = Math.max(0, size - sampleSize);

  const [head, mid, tail] = await Promise.all([
    readBlobAsArrayBuffer(blob.slice(0, Math.min(sampleSize, size))),
    readBlobAsArrayBuffer(blob.slice(midStart, Math.min(midStart + sampleSize, size))),
    readBlobAsArrayBuffer(blob.slice(tailStart, size)),
  ]);

  const sizeBytes = new TextEncoder().encode(`size:${size}:`);
  const combined = new Uint8Array(sizeBytes.byteLength + head.byteLength + mid.byteLength + tail.byteLength);
  let offset = 0;
  combined.set(sizeBytes, offset); offset += sizeBytes.byteLength;
  combined.set(new Uint8Array(head), offset); offset += head.byteLength;
  combined.set(new Uint8Array(mid), offset); offset += mid.byteLength;
  combined.set(new Uint8Array(tail), offset);

  return 'fast-' + await computeSha256(combined);
}

export async function saveFileBlob({ name, blob, parentId = null, mimeType = '', resolvedName = null }) {
  const safeName = resolvedName || await resolveUniqueName(parentId, String(name || 'untitled').trim() || 'untitled');
  const id = uid();
  const type = mimeType || blob.type || guessMime(safeName);

  let storageKind;
  let sha256;
  let finalSize = blob.size;

  if (blob.size >= LARGE_FILE_THRESHOLD) {
    // Large file path (e.g. ScreenRecording MP4s): avoid allocating 2x-3x RAM!
    // 1. Stream directly into OPFS if supported, or store clean Blob chunks in IDB
    if (await writeBlobToOpfs(id, blob)) {
      storageKind = 'opfs';
      sha256 = await computeLargeFileHash(blob);
    } else {
      // Fallback to IndexedDB: slice into 8MB chunks materialized sequentially so
      // peak RAM stays low and we never store a live iOS security-scoped File handle
      const CHUNK = 8 * 1024 * 1024;
      const parts = [];
      for (let off = 0; off < blob.size; off += CHUNK) {
        const partBuf = await readBlobAsArrayBuffer(blob.slice(off, Math.min(off + CHUNK, blob.size)));
        parts.push(partBuf);
      }
      const cleanBlob = new Blob(parts, { type });
      finalSize = cleanBlob.size;
      sha256 = await computeLargeFileHash(cleanBlob);
      await runTx(STORE_BLOBS, 'readwrite', (store) => store.put({ id, blob: cleanBlob }));
      storageKind = 'idb';
    }
  } else {
    // Standard files (< 32 MB): materialize into a clean in-memory ArrayBuffer once
    const buf = await readBlobAsArrayBuffer(blob);
    const cleanBlob = new Blob([buf], { type });
    finalSize = cleanBlob.size;
    sha256 = await computeSha256(buf);
    storageKind = await writeBlob(id, cleanBlob);
  }

  const now = Date.now();
  const item = {
    id,
    name: safeName,
    parentId: parentId ?? null,
    type: 'file',
    mimeType: type,
    size: finalSize,
    createdAt: now,
    updatedAt: now,
    starred: false,
    tags: [],
    trashed: false,
    trashedAt: null,
    sha256,
    storageKind,
  };
  return putItem(item);
}

export async function createTextFile(name, textContent = '', parentId = null) {
  const mime = guessMime(name);
  const blob = new Blob([textContent], { type: mime });
  return saveFileBlob({ name, blob, parentId, mimeType: mime });
}

export async function updateFileContent(id, newBlobOrText) {
  const item = await getItem(id);
  if (!item || item.type !== 'file') throw new Error('File not found');
  const rawBlob = typeof newBlobOrText === 'string'
    ? new Blob([newBlobOrText], { type: item.mimeType || 'text/plain;charset=utf-8' })
    : newBlobOrText;
  const buf = await rawBlob.arrayBuffer();
  const cleanBlob = new Blob([buf], { type: rawBlob.type || item.mimeType || 'application/octet-stream' });
  const sha256 = await computeSha256(buf);
  const storageKind = await writeBlob(item.id, cleanBlob);
  item.size = cleanBlob.size;
  item.sha256 = sha256;
  item.storageKind = storageKind;
  item.updatedAt = Date.now();
  return putItem(item);
}

// Files the OS adds to folders that users never mean to import
const SYSTEM_FILE_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini', '.localized', 'icon\r']);

function isTransientStorageError(err) {
  const name = err?.name || '';
  return isClosingError(err) || name === 'UnknownError' || name === 'TransactionInactiveError' || name === 'TimeoutError';
}

/**
 * Import files (from <input>, <input webkitdirectory> or a drag & drop walk).
 *
 * `inputs` may contain File objects (folder structure read from webkitRelativePath)
 * or { file, path } records (drag & drop, where the browser gives no relative path).
 * `emptyDirs` lists relative folder paths that contain no files (only drag & drop
 * can report these; <input webkitdirectory> never includes empty folders).
 *
 * Returns a report instead of silently skipping failures, so the UI can tell the
 * user exactly what was imported and why the rest was not.
 */
export async function importFiles(inputs, baseParentId = null, { emptyDirs = [], onProgress = null, shouldCancel = null } = {}) {
  const entries = Array.from(inputs || []).map((it) => {
    if (it instanceof Blob) {
      const rel = it.webkitRelativePath || '';
      return { file: it, path: rel || it.name };
    }
    return { file: it.file, path: it.path || it.file?.name || 'untitled' };
  });

  const report = {
    total: entries.length,
    imported: [],
    failed: [],        // { path, file, errorName, message }
    skipped: [],       // { path, reason }
    foldersCreated: 0,
    folderPaths: new Set(),
    cancelled: false,
    quotaHit: false,
  };
  if (entries.length === 0 && emptyDirs.length === 0) return report;

  // Reopen fresh IDB connection right after returning from native iOS file/folder picker
  await openDB(true);

  const all = await getAllItems();
  const folderCache = new Map();       // "parentId::lowername" -> folderId
  const namesByParent = new Map();     // parentKey -> Set(lowername)

  const parentKey = (pid) => pid ?? '__root__';
  const getSiblingSet = (pid) => {
    const k = parentKey(pid);
    if (!namesByParent.has(k)) namesByParent.set(k, new Set());
    return namesByParent.get(k);
  };

  for (const it of all) {
    if (it.trashed) continue;
    getSiblingSet(it.parentId).add(it.name.toLowerCase());
    if (it.type === 'folder') {
      folderCache.set(`${parentKey(it.parentId)}::${it.name.toLowerCase()}`, it.id);
    }
  }

  function pickUniqueNameInMem(pid, desired) {
    const trimmed = String(desired || 'untitled').trim() || 'untitled';
    const set = getSiblingSet(pid);
    if (!set.has(trimmed.toLowerCase())) {
      set.add(trimmed.toLowerCase());
      return trimmed;
    }
    const { base, ext } = splitFilename(trimmed);
    let n = 2;
    while (set.has(`${base} (${n})${ext}`.toLowerCase())) n++;
    const candidate = `${base} (${n})${ext}`;
    set.add(candidate.toLowerCase());
    return candidate;
  }

  async function ensureFolderPath(parts, startParentId) {
    let curParent = startParentId;
    for (const seg of parts) {
      const clean = seg.trim();
      if (!clean) continue;
      const cacheKey = `${parentKey(curParent)}::${clean.toLowerCase()}`;
      if (folderCache.has(cacheKey)) {
        curParent = folderCache.get(cacheKey);
        continue;
      }
      const uniqueName = pickUniqueNameInMem(curParent, clean);
      const now = Date.now();
      const folder = {
        id: uid(),
        name: uniqueName,
        parentId: curParent ?? null,
        type: 'folder',
        mimeType: '',
        size: 0,
        createdAt: now,
        updatedAt: now,
        starred: false,
        tags: [],
        trashed: false,
        trashedAt: null,
        sha256: '',
        storageKind: 'none',
      };
      await putItem(folder);
      report.foldersCreated++;
      folderCache.set(cacheKey, folder.id);
      curParent = folder.id;
    }
    return curParent;
  }

  async function importOne({ file, path }) {
    const parts = path.split('/').filter(Boolean);
    parts.pop(); // filename
    const targetParent = parts.length > 0
      ? await ensureFolderPath(parts, baseParentId ?? null)
      : (baseParentId ?? null);
    const uniqueFileName = pickUniqueNameInMem(targetParent, file.name);
    try {
      return await saveFileBlob({
        name: uniqueFileName,
        resolvedName: uniqueFileName,
        blob: file,
        parentId: targetParent,
        mimeType: file.type || guessMime(file.name),
      });
    } catch (err) {
      // Free the reserved name so a retry can reuse it
      getSiblingSet(targetParent).delete(uniqueFileName.toLowerCase());
      throw err;
    }
  }

  // Empty folders (drag & drop only)
  for (const dirPath of emptyDirs) {
    try {
      await ensureFolderPath(dirPath.split('/').filter(Boolean), baseParentId ?? null);
    } catch {}
  }

  let done = 0;
  for (const entry of entries) {
    if (shouldCancel && shouldCancel()) {
      report.cancelled = true;
      break;
    }
    const dir = entry.path.includes('/') ? entry.path.slice(0, entry.path.lastIndexOf('/')) : '';
    if (dir) report.folderPaths.add(dir);

    if (SYSTEM_FILE_NAMES.has(String(entry.file?.name || '').toLowerCase())) {
      report.skipped.push({ path: entry.path, reason: 'system' });
    } else if (report.quotaHit) {
      report.failed.push({ path: entry.path, file: entry.file, errorName: 'QuotaExceededError', message: '' });
    } else {
      let attempt = 0;
      for (;;) {
        try {
          report.imported.push(await importOne(entry));
          break;
        } catch (err) {
          const errorName = err?.name || 'Error';
          if (attempt === 0 && isTransientStorageError(err)) {
            // iOS drops IndexedDB connections under load or after backgrounding: reconnect once
            attempt++;
            resetDB();
            await new Promise((r) => setTimeout(r, 150));
            try { await openDB(true); } catch {}
            continue;
          }
          if (errorName === 'QuotaExceededError') report.quotaHit = true;
          report.failed.push({ path: entry.path, file: entry.file, errorName, message: String(err?.message || '') });
          console.warn('Import failed:', entry.path, err);
          break;
        }
      }
    }

    done++;
    if (onProgress) onProgress({ done, total: entries.length, path: entry.path, failed: report.failed.length });
    // Yield so the progress UI can repaint during long imports
    if (done % 10 === 0) await new Promise((r) => setTimeout(r, 0));
  }
  return report;
}

export async function renameItem(id, newName) {
  const item = await getItem(id);
  if (!item) return null;
  const trimmed = String(newName || '').trim();
  if (!trimmed || trimmed === item.name) return item;
  item.name = await resolveUniqueName(item.parentId, trimmed, item.id);
  item.updatedAt = Date.now();
  return putItem(item);
}

export async function applyBatchRename(pairs) {
  let count = 0;
  for (const { id, newName } of pairs) {
    const item = await getItem(id);
    if (!item || !newName || item.name === newName) continue;
    item.name = await resolveUniqueName(item.parentId, newName, item.id);
    item.updatedAt = Date.now();
    await putItem(item);
    count++;
  }
  return count;
}

export async function toggleStar(id) {
  const item = await getItem(id);
  if (!item) return null;
  item.starred = !item.starred;
  return putItem(item);
}

export async function setItemTags(ids, tags) {
  const uniqueTags = Array.from(new Set(tags));
  for (const id of ids) {
    const item = await getItem(id);
    if (!item) continue;
    item.tags = uniqueTags;
    item.updatedAt = Date.now();
    await putItem(item);
  }
}

/**
 * Store on-device AI recognition metadata (summary, keywords, category, OCR,
 * suggested folder/tag) WITHOUT mutating `updatedAt` so file date sorting and
 * cached thumbnails stay intact.
 */
export async function updateItemAiMeta(id, aiMeta) {
  const item = await getItem(id);
  if (!item) return null;
  if (aiMeta) {
    item.aiMeta = aiMeta;
  } else {
    delete item.aiMeta;
  }
  return putItem(item);
}

export async function clearAllAiMeta() {
  const all = await getAllItems();
  let count = 0;
  for (const item of all) {
    if (!item.aiMeta) continue;
    delete item.aiMeta;
    await putItem(item);
    count++;
  }
  return count;
}

// ==========================================================================
// Deep Full-Text Search Index & Chunk Storage (IndexedDB v3)
// ==========================================================================

export async function getSearchSnapshot(key) {
  try {
    const rec = await runTx(STORE_SEARCH, 'readonly', (store) => store.get(key));
    return rec || null;
  } catch {
    return null;
  }
}

export async function putSearchSnapshot(key, data) {
  try {
    await runTx(STORE_SEARCH, 'readwrite', (store) => store.put({ key, ...data }));
  } catch {}
}

export async function getFileChunks(fileId) {
  try {
    return await runTx(STORE_CHUNKS, 'readonly', (store) => store.index('fileId').getAll(fileId));
  } catch {
    return [];
  }
}

export async function deleteFileChunks(fileId) {
  try {
    const existing = await getFileChunks(fileId);
    if (!existing.length) return;
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_CHUNKS, 'readwrite');
      const store = tx.objectStore(STORE_CHUNKS);
      for (const ch of existing) store.delete(ch.chunkId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {}
}

export async function replaceFileChunks(fileId, chunks) {
  await deleteFileChunks(fileId);
  if (!chunks || chunks.length === 0) return;
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CHUNKS, 'readwrite');
    const store = tx.objectStore(STORE_CHUNKS);
    for (const ch of chunks) store.put(ch);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearSearchStores() {
  try {
    await runTx(STORE_SEARCH, 'readwrite', (store) => store.clear());
    await runTx(STORE_CHUNKS, 'readwrite', (store) => store.clear());
  } catch {}
}

function collectDescendants(all, rootIds) {
  const set = new Set(rootIds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const it of all) {
      if (it.parentId && set.has(it.parentId) && !set.has(it.id)) {
        set.add(it.id);
        changed = true;
      }
    }
  }
  return set;
}

export async function moveItems(ids, targetParentId) {
  const all = await getAllItems();
  const forbidden = collectDescendants(all, ids);
  if (targetParentId && forbidden.has(targetParentId)) {
    throw new Error('Cannot move a folder into itself.');
  }
  let moved = 0;
  for (const id of ids) {
    const item = all.find((x) => x.id === id);
    if (!item || (item.parentId ?? null) === (targetParentId ?? null)) continue;
    item.name = await resolveUniqueName(targetParentId ?? null, item.name, item.id);
    item.parentId = targetParentId ?? null;
    item.updatedAt = Date.now();
    await putItem(item);
    moved++;
  }
  return moved;
}

export async function copyItems(ids, targetParentId) {
  const all = await getAllItems();
  const byParent = new Map();
  for (const it of all) {
    if (it.trashed) continue;
    const k = it.parentId ?? '__root__';
    if (!byParent.has(k)) byParent.set(k, []);
    byParent.get(k).push(it);
  }

  async function cloneNode(node, newParentId) {
    if (node.type === 'folder') {
      const folderCopy = await createFolder(node.name, newParentId);
      folderCopy.tags = [...(node.tags || [])];
      await putItem(folderCopy);
      const kids = byParent.get(node.id) || [];
      for (const k of kids) {
        await cloneNode(k, folderCopy.id);
      }
      return folderCopy;
    } else {
      const blob = await readBlob(node);
      const copy = await saveFileBlob({
        name: node.name,
        blob: blob || new Blob([]),
        parentId: newParentId,
        mimeType: node.mimeType,
      });
      copy.tags = [...(node.tags || [])];
      await putItem(copy);
      return copy;
    }
  }

  let count = 0;
  for (const id of ids) {
    const node = all.find((x) => x.id === id);
    if (!node) continue;
    await cloneNode(node, targetParentId ?? null);
    count++;
  }
  return count;
}

export async function trashItems(ids) {
  const all = await getAllItems();
  const targetSet = collectDescendants(all, ids);
  const now = Date.now();
  for (const it of all) {
    if (targetSet.has(it.id)) {
      it.trashed = true;
      it.trashedAt = now;
      await putItem(it);
    }
  }
  return ids.length;
}

export async function restoreItems(ids) {
  const all = await getAllItems();
  const byId = new Map(all.map((i) => [i.id, i]));
  const targetSet = collectDescendants(all, ids);
  for (const it of all) {
    if (targetSet.has(it.id)) {
      // If parent folder is still trashed or missing, restore top item to root
      if (ids.includes(it.id) && it.parentId) {
        const parent = byId.get(it.parentId);
        if (!parent || (parent.trashed && !targetSet.has(parent.id))) {
          it.parentId = null;
        }
      }
      it.trashed = false;
      it.trashedAt = null;
      await putItem(it);
    }
  }
  return ids.length;
}

export async function deleteForever(ids) {
  const all = await getAllItems();
  const targetSet = collectDescendants(all, ids);
  for (const it of all) {
    if (targetSet.has(it.id)) {
      await deleteBlob(it);
      await removeItemMeta(it.id);
      await deleteFileChunks(it.id);
    }
  }
}

export async function emptyTrash() {
  const all = await getAllItems();
  const trashed = all.filter((i) => i.trashed);
  for (const it of trashed) {
    await deleteBlob(it);
    await removeItemMeta(it.id);
    await deleteFileChunks(it.id);
  }
  return trashed.length;
}

export async function resetAllData() {
  const all = await getAllItems();
  for (const it of all) {
    await deleteBlob(it);
    await removeItemMeta(it.id);
  }
  await clearSearchStores();
}

export async function getStorageStats() {
  const all = await getAllItems();
  const active = all.filter((i) => !i.trashed && i.type === 'file');
  const trashed = all.filter((i) => i.trashed && i.type === 'file');

  const categories = {
    image:   { size: 0, count: 0, color: '#0EA5E9' },
    video:   { size: 0, count: 0, color: '#AF52DE' },
    audio:   { size: 0, count: 0, color: '#FF2D55' },
    pdf:     { size: 0, count: 0, color: '#FF3B30' },
    archive: { size: 0, count: 0, color: '#F59E0B' },
    code:    { size: 0, count: 0, color: '#5856D6' },
    doc:     { size: 0, count: 0, color: '#24B47E' },
    other:   { size: 0, count: 0, color: '#8E8E93' },
  };

  let totalSize = 0;
  for (const f of active) {
    const cat = getFileCategory(f);
    const bucket = categories[cat] || categories.other;
    bucket.size += f.size || 0;
    bucket.count += 1;
    totalSize += f.size || 0;
  }

  let trashSize = 0;
  for (const f of trashed) trashSize += f.size || 0;

  let browserQuota = 0;
  let browserUsage = 0;
  try {
    if (navigator.storage && typeof navigator.storage.estimate === 'function') {
      const est = await navigator.storage.estimate();
      browserQuota = est.quota || 0;
      browserUsage = est.usage || 0;
    }
  } catch {}

  return {
    totalSize,
    totalFiles: active.length,
    totalFolders: all.filter((i) => !i.trashed && i.type === 'folder').length,
    trashCount: all.filter((i) => i.trashed).length,
    trashSize,
    categories,
    browserQuota,
    browserUsage,
  };
}

export async function findDuplicates() {
  const all = await getAllItems();
  const activeFiles = all.filter((i) => !i.trashed && i.type === 'file' && i.sha256 && i.size > 0);
  const groups = new Map();
  for (const f of activeFiles) {
    const key = `${f.size}:${f.sha256}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  const dupGroups = [];
  for (const [, files] of groups) {
    if (files.length > 1) {
      files.sort((a, b) => b.updatedAt - a.updatedAt);
      dupGroups.push({
        sha256: files[0].sha256,
        size: files[0].size,
        reclaimable: files[0].size * (files.length - 1),
        files,
      });
    }
  }
  dupGroups.sort((a, b) => b.reclaimable - a.reclaimable);
  return dupGroups;
}

/**
 * Collect entries recursively for ZIP compression
 */
export async function collectZipEntries(ids) {
  const all = await getAllItems();
  const byId = new Map(all.map((i) => [i.id, i]));
  const childrenMap = new Map();
  for (const it of all) {
    if (it.trashed) continue;
    const k = it.parentId ?? '__root__';
    if (!childrenMap.has(k)) childrenMap.set(k, []);
    childrenMap.get(k).push(it);
  }

  const entries = [];
  async function walk(item, prefix) {
    if (item.type === 'folder') {
      const kids = childrenMap.get(item.id) || [];
      if (kids.length === 0) {
        entries.push({ path: `${prefix}${item.name}/`, data: new Uint8Array(0), modified: item.updatedAt });
      } else {
        for (const k of kids) {
          await walk(k, `${prefix}${item.name}/`);
        }
      }
    } else {
      const blob = await readBlob(item);
      entries.push({
        path: `${prefix}${item.name}`,
        data: blob || new Uint8Array(0),
        modified: item.updatedAt,
      });
    }
  }

  const targets = ids && ids.length > 0
    ? ids.map((id) => byId.get(id)).filter(Boolean)
    : (childrenMap.get('__root__') || []);

  for (const item of targets) {
    await walk(item, '');
  }
  return entries;
}

export function guessMime(filename = '') {
  const ext = (filename.split('.').pop() || '').toLowerCase();
  const map = {
    txt: 'text/plain;charset=utf-8',
    md: 'text/markdown;charset=utf-8',
    json: 'application/json;charset=utf-8',
    csv: 'text/csv;charset=utf-8',
    html: 'text/html;charset=utf-8',
    css: 'text/css;charset=utf-8',
    js: 'text/javascript;charset=utf-8',
    xml: 'application/xml;charset=utf-8',
    yaml: 'text/yaml;charset=utf-8',
    yml: 'text/yaml;charset=utf-8',
    svg: 'image/svg+xml',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    pdf: 'application/pdf',
    zip: 'application/zip',
    mp3: 'audio/mpeg',
    m4a: 'audio/mp4',
    wav: 'audio/wav',
    mp4: 'video/mp4',
    mov: 'video/quicktime',
  };
  return map[ext] || 'application/octet-stream';
}

/**
 * Seed a helpful sample workspace so users can immediately test every iOS feature
 */
export async function seedDemoWorkspace() {
  const docsFolder = await createFolder('Tài liệu cá nhân', null);
  const mediaFolder = await createFolder('Ảnh & Thiết kế', null);
  const workFolder = await createFolder('Dự án iPhone', null);

  const readmeMd = `# Chào mừng đến với FilesHelper 📱

**FilesHelper** là ứng dụng PWA quản lý tệp chuyên nghiệp tối ưu cho iPhone, giúp giải quyết những hạn chế của ứng dụng *Tệp (Files)* mặc định trên iOS.

## Tính năng nổi bật
- **Đổi tên hàng loạt**: Thêm tiền tố, đánh số thứ tự \`001, 002...\`, tìm & thay thế có xem trước.
- **Xem & giải nén .ZIP thông minh**: Xem danh sách bên trong tệp nén trước khi giải nén.
- **Chỉnh sửa trực tiếp**: Sửa tệp \`.txt\`, \`.md\`, \`.json\`, \`.csv\` ngay trên iPhone.
- **Tìm tệp trùng lặp bằng SHA-256**: Dọn dẹp bản sao dư thừa chỉ với 1 chạm.
- **Nén & đổi định dạng ảnh**: Chuyển sang WebP/JPEG, thu gọn dung lượng nhanh chóng.

> Mẹo: Chạm nút **Chia sẻ** trên Safari rồi chọn **Thêm vào MH chính** để chạy toàn màn hình như app gốc!
`;

  const welcomeFile = await createTextFile('Huong-Dan-Nhanh.md', readmeMd, null);
  welcomeFile.starred = true;
  welcomeFile.tags = ['blue'];
  await putItem(welcomeFile);

  const configJson = JSON.stringify({
    app: 'FilesHelper',
    domain: 'fileshelper.github.io',
    iosOptimized: true,
    features: ['OPFS/IndexedDB', 'Batch Rename', 'ZIP Inspector', 'Duplicate SHA-256', 'Image Optimizer'],
    privacy: '100% On-Device Local Storage'
  }, null, 2);

  const cfg = await createTextFile('cau-hinh-du-an.json', configJson, workFolder.id);
  cfg.tags = ['purple'];
  await putItem(cfg);

  const checklist = await createTextFile(
    'Checklist-Cong-Viec.txt',
    '1. Nhập tài liệu từ iPhone Files\n2. Phân loại theo thẻ màu\n3. Nén gửi khách hàng qua Zalo/AirDrop\n4. Dọn dẹp tệp trùng lặp hàng tuần\n',
    docsFolder.id
  );
  checklist.tags = ['orange'];
  await putItem(checklist);

  // Create a crisp sample SVG image & a duplicate copy so Duplicate Finder can be tested immediately
  const sampleSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="600" viewBox="0 0 900 600">
    <defs>
      <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
        <stop offset="0%" stop-color="#EBF5FF"/>
        <stop offset="100%" stop-color="#C8E1FF"/>
      </linearGradient>
    </defs>
    <rect width="900" height="600" rx="36" fill="url(#g)"/>
    <circle cx="720" cy="140" r="120" fill="#007AFF" fill-opacity="0.12"/>
    <circle cx="160" cy="480" r="150" fill="#0EA5E9" fill-opacity="0.14"/>
    <rect x="110" y="130" width="680" height="340" rx="28" fill="#FFFFFF" fill-opacity="0.92"/>
    <text x="160" y="255" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="48" font-weight="800" fill="#0F172A">FilesHelper for iPhone</text>
    <text x="160" y="315" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="26" fill="#475569">Clean Light Interface • Offline PWA • Zero Cloud</text>
    <rect x="160" y="360" width="230" height="52" rx="26" fill="#007AFF"/>
    <text x="205" y="394" font-family="-apple-system, BlinkMacSystemFont, sans-serif" font-size="22" font-weight="700" fill="#FFFFFF">fileshelper.github.io</text>
  </svg>`;

  const img1 = await saveFileBlob({
    name: 'Poster-FilesHelper.svg',
    blob: new Blob([sampleSvg], { type: 'image/svg+xml' }),
    parentId: mediaFolder.id,
    mimeType: 'image/svg+xml',
  });
  img1.starred = true;
  img1.tags = ['green'];
  await putItem(img1);

  // Sample duplicate file for demonstrating Duplicate Finder
  await saveFileBlob({
    name: 'Poster-FilesHelper-ban-sao.svg',
    blob: new Blob([sampleSvg], { type: 'image/svg+xml' }),
    parentId: docsFolder.id,
    mimeType: 'image/svg+xml',
  });

  // Sample real ZIP archive so ZIP Inspector works out-of-the-box!
  const sampleZipBlob = await createZipBlob([
    { path: 'bao-cao/tom-tat.txt', data: 'Báo cáo tuần mẫu bên trong tệp nén ZIP.\nBạn có thể xem trước mà không cần giải nén toàn bộ!' },
    { path: 'bao-cao/du-lieu.json', data: JSON.stringify({ status: 'ok', items: 42, device: 'iPhone' }, null, 2) },
  ]);
  await saveFileBlob({
    name: 'Goi-Tai-Lieu-Mau.zip',
    blob: sampleZipBlob,
    parentId: workFolder.id,
    mimeType: 'application/zip',
  });

  // Sample real 2-page PDF so PDF thumbnails & multi-page Quick Look work immediately!
  const samplePdf = buildSamplePdfBlob();
  const pdfItem = await saveFileBlob({
    name: 'Bao-Cao-FilesHelper-2026.pdf',
    blob: samplePdf,
    parentId: null,
    mimeType: 'application/pdf',
  });
  pdfItem.starred = true;
  pdfItem.tags = ['red'];
  await putItem(pdfItem);
}

/**
 * Generate a crisp, valid 2-page PDF with real vector layout & typography
 */
function buildSamplePdfBlob() {
  const page1Stream = [
    // Soft light header banner
    '0.92 0.96 1.0 rg 36 700 523 106 re f',
    // Blue accent bar
    '0.00 0.48 1.00 rg 36 798 523 8 re f',
    // Title
    'BT /F2 26 Tf 0.06 0.09 0.16 rg 56 756 Td (FilesHelper Pro Report) Tj ET',
    'BT /F1 13 Tf 0.36 0.40 0.48 rg 56 730 Td (iPhone PWA File Manager  |  fileshelper.github.io) Tj ET',
    // Card 1
    '0.97 0.98 0.99 rg 36 530 250 146 re f',
    '0.88 0.91 0.95 RG 1 w 36 530 250 146 re S',
    'BT /F2 14 Tf 0.00 0.48 1.00 rg 52 648 Td (Storage Overview) Tj ET',
    'BT /F1 11 Tf 0.15 0.20 0.28 rg 52 622 Td (100% On-Device Local Vault) Tj ET',
    'BT /F1 11 Tf 0.15 0.20 0.28 rg 52 602 Td (Zero Cloud Uploads) Tj ET',
    'BT /F1 11 Tf 0.15 0.20 0.28 rg 52 582 Td (SHA-256 Duplicate Scanner) Tj ET',
    'BT /F1 11 Tf 0.15 0.20 0.28 rg 52 562 Td (Offline Service Worker) Tj ET',
    // Card 2
    '0.97 0.98 0.99 rg 308 530 251 146 re f',
    '0.88 0.91 0.95 RG 1 w 308 530 251 146 re S',
    'BT /F2 14 Tf 0.08 0.65 0.42 rg 324 648 Td (Key Capabilities) Tj ET',
    'BT /F1 11 Tf 0.15 0.20 0.28 rg 324 622 Td (- Batch Rename with Preview) Tj ET',
    'BT /F1 11 Tf 0.15 0.20 0.28 rg 324 602 Td (- Live ZIP Inspector & Extract) Tj ET',
    'BT /F1 11 Tf 0.15 0.20 0.28 rg 324 582 Td (- Image / Video / PDF Thumbs) Tj ET',
    'BT /F1 11 Tf 0.15 0.20 0.28 rg 324 562 Td (- Inline Markdown & JSON) Tj ET',
    // Visual bar chart illustration
    'BT /F2 15 Tf 0.06 0.09 0.16 rg 36 492 Td (Media & Document Breakdown) Tj ET',
    '0.05 0.65 0.91 rg 36 446 390 22 re f',
    '0.68 0.32 0.87 rg 36 410 300 22 re f',
    '1.00 0.23 0.19 rg 36 374 220 22 re f',
    '0.96 0.62 0.04 rg 36 338 155 22 re f',
    '0.14 0.71 0.49 rg 36 302 260 22 re f',
    'BT /F1 11 Tf 1 1 1 rg 46 453 Td (Photos & Design Assets - 42%) Tj ET',
    'BT /F1 11 Tf 1 1 1 rg 46 417 Td (Videos & Clips - 28%) Tj ET',
    'BT /F1 11 Tf 1 1 1 rg 46 381 Td (PDF Documents - 16%) Tj ET',
    'BT /F1 11 Tf 1 1 1 rg 46 345 Td (ZIP Archives - 8%) Tj ET',
    'BT /F1 11 Tf 1 1 1 rg 46 309 Td (Markdown & Code - 6%) Tj ET',
    // Footer
    'BT /F1 10 Tf 0.55 0.59 0.66 rg 36 48 Td (Page 1 of 2  -  Generated locally by FilesHelper PWA) Tj ET',
  ].join('\n');

  const page2Stream = [
    '0.94 0.97 1.0 rg 36 740 523 66 re f',
    'BT /F2 20 Tf 0.06 0.09 0.16 rg 54 768 Td (Quick Tips for iPhone Users) Tj ET',
    'BT /F1 12 Tf 0.18 0.23 0.32 rg 44 696 Td (1. Tap Share in Safari and select "Add to Home Screen".) Tj ET',
    'BT /F1 12 Tf 0.18 0.23 0.32 rg 44 666 Td (2. Switch between 3-column Grid, 2-column Grid, and Compact List.) Tj ET',
    'BT /F1 12 Tf 0.18 0.23 0.32 rg 44 636 Td (3. Preview Images, Videos, and Multi-page PDFs with crisp thumbnails.) Tj ET',
    'BT /F1 12 Tf 0.18 0.23 0.32 rg 44 606 Td (4. Export files back to Apple Files or AirDrop via iOS Share Sheet.) Tj ET',
    'BT /F1 10 Tf 0.55 0.59 0.66 rg 36 48 Td (Page 2 of 2  -  fileshelper.github.io) Tj ET',
  ].join('\n');

  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 7 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 8 0 R >>\nendobj\n',
    '5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n',
    `7 0 obj\n<< /Length ${page1Stream.length} >>\nstream\n${page1Stream}\nendstream\nendobj\n`,
    `8 0 obj\n<< /Length ${page2Stream.length} >>\nstream\n${page2Stream}\nendstream\nendobj\n`,
  ];

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  for (const obj of objs) {
    offsets.push(pdf.length);
    pdf += obj;
  }
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objs.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF`;
  return new Blob([pdf], { type: 'application/pdf' });
}

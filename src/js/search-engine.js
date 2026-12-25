// ==========================================================================
// FilesHelper — Deep Full-Text Search Engine (MiniSearch + IndexedDB + Worker)
//
// Indexes inside PDF, DOCX, XLSX, EPUB, TXT/MD/JSON/CSV, plus OCR text from
// images. Persists index snapshot & per-page/sheet chunks in IndexedDB so
// deep searches return instant results with exact page/sheet & snippet!
// ==========================================================================

import { getExtension, getFileCategory, isEditableText, getLang } from './i18n.js';
import * as Storage from './storage.js';
import * as Thumbnails from './thumbnails.js';

const SNAPSHOT_KEY = 'minisearch_v1';
const INDEXABLE_EXTS = new Set(['pdf', 'docx', 'xlsx', 'epub']);
const WORKER_IDLE_MS = 30000;
const FILE_INDEX_TIMEOUT_MS = 30000;

let miniSearchMod = null;
let indexInstance = null;
let indexedMeta = {}; // fileId -> { updatedAt, chunkCount, source }
let loadedPromise = null;
let worker = null;
let workerIdleTimer = null;
let reqCounter = 0;
const pendingReqs = new Map();

export function normalizeSearchText(str = '') {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

function tokenizeVi(text = '') {
  const norm = normalizeSearchText(text);
  return norm.split(/[^a-z0-9]+/).filter((t) => t.length >= 1);
}

const MINISEARCH_OPTS = {
  fields: ['fileName', 'text', 'loc'],
  storeFields: ['fileId', 'loc', 'page'],
  tokenize: tokenizeVi,
  processTerm: (term) => normalizeSearchText(term) || null,
  searchOptions: {
    boost: { fileName: 2.5, text: 1.4 },
    prefix: true,
    fuzzy: 0.2,
    combineWith: 'AND',
  },
};

async function getMiniSearchCtor() {
  if (!miniSearchMod) {
    const m = await import('minisearch');
    miniSearchMod = m.default || m;
  }
  return miniSearchMod;
}

export async function ensureSearchIndex() {
  if (indexInstance) return indexInstance;
  if (loadedPromise) return loadedPromise;

  loadedPromise = (async () => {
    const MiniSearch = await getMiniSearchCtor();
    const saved = await Storage.getSearchSnapshot(SNAPSHOT_KEY);
    if (saved?.json) {
      try {
        indexInstance = MiniSearch.loadJSON(saved.json, MINISEARCH_OPTS);
        indexedMeta = saved.meta || {};
        return indexInstance;
      } catch {}
    }
    indexInstance = new MiniSearch(MINISEARCH_OPTS);
    indexedMeta = {};
    return indexInstance;
  })().finally(() => {
    loadedPromise = null;
  });

  return loadedPromise;
}

async function persistSnapshot() {
  if (!indexInstance) return;
  try {
    await Storage.putSearchSnapshot(SNAPSHOT_KEY, {
      json: JSON.stringify(indexInstance.toJSON()),
      meta: indexedMeta,
      savedAt: Date.now(),
    });
  } catch {}
}

export function isDeepIndexable(item) {
  if (!item || item.type !== 'file' || item.trashed) return false;
  const ext = getExtension(item.name);
  return INDEXABLE_EXTS.has(ext) || isEditableText(item);
}

export function isOcrImage(item) {
  if (!item || item.type !== 'file' || item.trashed) return false;
  if (getFileCategory(item) !== 'image') return false;
  return getExtension(item.name) !== 'svg';
}

export function needsOcrIndex(item) {
  if (!item || item.type !== 'file' || item.trashed) return false;
  return isOcrImage(item) || getExtension(item.name) === 'pdf';
}

export async function getIndexStats(allItems = []) {
  await ensureSearchIndex();
  const eligible = allItems.filter(isDeepIndexable);
  let upToDate = 0;
  for (const it of eligible) {
    if (indexedMeta[it.id]?.updatedAt === it.updatedAt) upToDate++;
  }
  const ocrTargets = allItems.filter(needsOcrIndex);
  let ocrDoneCount = 0;
  for (const it of ocrTargets) {
    const m = indexedMeta[it.id];
    if (m && m.updatedAt === it.updatedAt && (m.ocrDone === true || m.source === 'ocr')) {
      ocrDoneCount++;
    }
  }
  const ocrIndexed = Object.values(indexedMeta).filter((m) => m.source === 'ocr').length;
  return {
    eligibleCount: eligible.length,
    indexedCount: upToDate,
    ocrEligibleCount: ocrTargets.length,
    ocrDoneCount,
    ocrPendingCount: Math.max(0, ocrTargets.length - ocrDoneCount),
    ocrIndexedCount: ocrIndexed,
    totalDocsIndexed: Object.keys(indexedMeta).length,
    totalChunks: indexInstance ? indexInstance.documentCount : 0,
  };
}

// ==========================================================================
// Dedicated Web Worker lifecycle (auto-terminates after 30s idle)
// ==========================================================================

function scheduleWorkerTerminate() {
  if (workerIdleTimer) clearTimeout(workerIdleTimer);
  workerIdleTimer = setTimeout(() => releaseSearchWorker(), WORKER_IDLE_MS);
}

export function releaseSearchWorker() {
  if (workerIdleTimer) {
    clearTimeout(workerIdleTimer);
    workerIdleTimer = null;
  }
  if (worker) {
    try { worker.terminate(); } catch {}
    worker = null;
  }
  for (const [, p] of pendingReqs) {
    p.reject(new DOMException('Worker terminated', 'AbortError'));
  }
  pendingReqs.clear();
}

function getWorker() {
  if (!worker) {
    worker = new Worker(new URL('../workers/indexer.worker.js', import.meta.url), { type: 'module' });
    worker.onmessage = (e) => {
      const { reqId, ok, chunks, error } = e.data || {};
      const entry = pendingReqs.get(reqId);
      if (!entry) return;
      pendingReqs.delete(reqId);
      if (ok) entry.resolve(chunks || []);
      else entry.reject(new Error(error || 'Extraction failed'));
      scheduleWorkerTerminate();
    };
    worker.onerror = (err) => {
      releaseSearchWorker();
    };
  }
  scheduleWorkerTerminate();
  return worker;
}

function extractChunksInWorker(ext, arrayBuffer, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const reqId = ++reqCounter;
    const w = getWorker();
    const timer = setTimeout(() => {
      if (pendingReqs.has(reqId)) {
        pendingReqs.delete(reqId);
        releaseSearchWorker();
        reject(new Error('Indexing timed out'));
      }
    }, FILE_INDEX_TIMEOUT_MS);

    const onAbort = () => {
      clearTimeout(timer);
      pendingReqs.delete(reqId);
      releaseSearchWorker();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    pendingReqs.set(reqId, {
      resolve: (v) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(v);
      },
      reject: (e) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(e);
      },
    });

    // Zero-copy Transferable ArrayBuffer into Worker
    w.postMessage({ reqId, ext, buffer: arrayBuffer }, [arrayBuffer]);
  });
}

// ==========================================================================
// Indexing APIs (File extraction + OCR text push + Removal)
// ==========================================================================

async function replaceFileInIndex(item, chunks, source = 'doc', ocrDone = true) {
  const idx = await ensureSearchIndex();
  // Remove previous chunks for this file if any
  const prevChunks = await Storage.getFileChunks(item.id);
  for (const ch of prevChunks) {
    if (idx.has(ch.chunkId)) {
      try { idx.discard(ch.chunkId); } catch {}
    }
  }

  const storedChunks = chunks
    .filter((c) => c && c.text && c.text.trim())
    .map((c, i) => ({
      chunkId: `${item.id}:${i}`,
      fileId: item.id,
      updatedAt: item.updatedAt,
      loc: c.loc || `#${i + 1}`,
      page: c.page || (i + 1),
      text: c.text.trim(),
    }));

  await Storage.replaceFileChunks(item.id, storedChunks);

  for (const ch of storedChunks) {
    idx.add({
      id: ch.chunkId,
      fileId: item.id,
      fileName: item.name,
      loc: ch.loc,
      page: ch.page,
      text: ch.text,
    });
  }

  indexedMeta[item.id] = {
    updatedAt: item.updatedAt,
    chunkCount: storedChunks.length,
    source,
    ocrDone: Boolean(ocrDone),
  };
}

async function markFileOcrDone(item, fallbackSource = 'ocr') {
  await ensureSearchIndex();
  const prev = indexedMeta[item.id];
  if (prev && prev.updatedAt === item.updatedAt) {
    indexedMeta[item.id] = { ...prev, ocrDone: true };
  } else {
    indexedMeta[item.id] = {
      updatedAt: item.updatedAt,
      chunkCount: 0,
      source: fallbackSource,
      ocrDone: true,
    };
  }
  await persistSnapshot();
}

export async function indexSingleFile(item, { signal = null } = {}) {
  if (!isDeepIndexable(item)) return 0;
  const blob = await Storage.getBlob(item);
  if (!blob) return 0;
  // Cap huge files (> 40 MB PDF/Office) for iOS Safari memory safety
  if (blob.size > 40 * 1024 * 1024) return 0;
  const ext = getExtension(item.name);
  const ab = await blob.arrayBuffer();
  const chunks = await extractChunksInWorker(ext, ab, signal);
  await replaceFileInIndex(item, chunks, 'doc', ext !== 'pdf');
  await persistSnapshot();
  return chunks.length;
}

/**
 * Push OCR-extracted text from an image directly into MiniSearch + IndexedDB.
 */
export async function addOcrTextToIndex(item, ocrText) {
  if (!item || !ocrText || !ocrText.trim()) return 0;
  const clean = ocrText.trim();
  const chunks = [];
  for (let off = 0, part = 1; off < clean.length; off += 2400, part++) {
    chunks.push({
      loc: part === 1 ? 'OCR' : `OCR #${part}`,
      page: part,
      text: clean.slice(off, off + 2400),
    });
  }
  await replaceFileInIndex(item, chunks, 'ocr', true);
  await persistSnapshot();
  return chunks.length;
}

/**
 * Push per-page OCR (+ native text layer) from a PDF into MiniSearch & IndexedDB,
 * preserving exact page numbers (`p.1`, `p.2`, ...) and merging with any already
 * indexed pages of the same PDF that were not re-scanned in this batch.
 */
export async function addPdfOcrPagesToIndex(item, pageEntries = []) {
  if (!item || !Array.isArray(pageEntries) || pageEntries.length === 0) return 0;
  const existing = await Storage.getFileChunks(item.id);
  const byPage = new Map();

  for (const ch of existing) {
    if (Number.isInteger(ch.page) && ch.text) {
      byPage.set(ch.page, { loc: ch.loc || `p.${ch.page}`, page: ch.page, text: ch.text });
    }
  }
  for (const entry of pageEntries) {
    if (!entry || !Number.isInteger(entry.page) || !entry.text?.trim()) continue;
    byPage.set(entry.page, {
      loc: `p.${entry.page}`,
      page: entry.page,
      text: entry.text.trim().slice(0, 3800),
    });
  }

  const merged = Array.from(byPage.values()).sort((a, b) => a.page - b.page);
  if (merged.length === 0) return 0;
  await replaceFileInIndex(item, merged, 'ocr', true);
  await persistSnapshot();
  return merged.length;
}

export async function removeFileFromIndex(fileId) {
  if (!fileId) return;
  try {
    const idx = await ensureSearchIndex();
    const prev = await Storage.getFileChunks(fileId);
    for (const ch of prev) {
      if (idx.has(ch.chunkId)) idx.discard(ch.chunkId);
    }
    delete indexedMeta[fileId];
    await Storage.deleteFileChunks(fileId);
    await persistSnapshot();
  } catch {}
}

export async function clearFullTextIndex() {
  releaseSearchWorker();
  const MiniSearch = await getMiniSearchCtor();
  indexInstance = new MiniSearch(MINISEARCH_OPTS);
  indexedMeta = {};
  await Storage.clearSearchStores();
}

export async function indexVaultFiles(allItems, {
  maxFiles = 30,
  includeOcr = true,
  ocrLang = 'vie+eng',
  maxOcrFiles = 12,
  maxPdfOcrPages = 15,
  pauseThumbnails = false,
  onProgress = null,
  signal = null,
  _ocrLoader = null,
} = {}) {
  await ensureSearchIndex();
  const todo = allItems.filter((it) => isDeepIndexable(it) && indexedMeta[it.id]?.updatedAt !== it.updatedAt);
  const batch = todo.slice(0, maxFiles);

  const todoOcr = includeOcr
    ? allItems.filter((it) => {
        if (!needsOcrIndex(it)) return false;
        const m = indexedMeta[it.id];
        return !(m && m.updatedAt === it.updatedAt && (m.ocrDone === true || m.source === 'ocr'));
      })
    : [];
  const ocrBatch = todoOcr.slice(0, maxOcrFiles);

  const summary = {
    total: batch.length,
    remaining: Math.max(0, todo.length - batch.length),
    done: 0,
    chunksAdded: 0,
    ocrTotal: ocrBatch.length,
    ocrRemaining: Math.max(0, todoOcr.length - ocrBatch.length),
    ocrDone: 0,
    ocrPagesScanned: 0,
    ocrChunksAdded: 0,
    cancelled: false,
  };

  if (batch.length === 0 && ocrBatch.length === 0) return summary;

  if (pauseThumbnails) Thumbnails.setThumbQueuePaused(true);
  try {
    // ── Phase 1: Fast native text extraction in dedicated Web Worker ──
    for (let i = 0; i < batch.length; i++) {
      if (signal?.aborted) {
        summary.cancelled = true;
        break;
      }
      const item = batch[i];
      const ext = getExtension(item.name);
      onProgress?.({ phase: 'text', done: i, total: batch.length, currentName: item.name, detail: '' });
      try {
        const blob = await Storage.getBlob(item);
        if (blob && blob.size <= 40 * 1024 * 1024) {
          const ab = await blob.arrayBuffer();
          const chunks = await extractChunksInWorker(ext, ab, signal);
          await replaceFileInIndex(item, chunks, 'doc', ext !== 'pdf');
          summary.chunksAdded += chunks.length;
        }
      } catch (err) {
        if (err?.name === 'AbortError') {
          summary.cancelled = true;
          break;
        }
      }
      summary.done += 1;
      onProgress?.({ phase: 'text', done: summary.done, total: batch.length, currentName: item.name, detail: '' });
      if (summary.done % 5 === 0) await persistSnapshot();
      await new Promise((r) => setTimeout(r, 40));
    }
    if (batch.length > 0) await persistSnapshot();
    // Free worker PDF.js memory before starting Phase 2 OCR
    releaseSearchWorker();

    // ── Phase 2: Memory-safe Auto-OCR for images & PDF scanned/image pages ──
    if (includeOcr && !summary.cancelled && !signal?.aborted && ocrBatch.length > 0) {
      const OcrMod = _ocrLoader ? await _ocrLoader() : await import('./ocr.js');
      const session = OcrMod.createBatchOcrSession({ lang: ocrLang, signal });
      try {
        for (let i = 0; i < ocrBatch.length; i++) {
          if (signal?.aborted) {
            summary.cancelled = true;
            break;
          }
          const item = ocrBatch[i];
          const isImg = isOcrImage(item);
          onProgress?.({
            phase: 'ocr',
            done: i,
            total: ocrBatch.length,
            currentName: item.name,
            detail: '',
          });

          try {
            const blob = await Storage.getBlob(item);
            if (!blob) {
              await markFileOcrDone(item, isImg ? 'ocr' : (indexedMeta[item.id]?.source || 'doc'));
            } else if (isImg) {
              if (blob.size > 25 * 1024 * 1024) {
                await markFileOcrDone(item, 'ocr');
              } else {
                const res = await session.ocrImageBlob(blob, {
                  onProgress: ({ stage }) => {
                    onProgress?.({ phase: 'ocr', done: i, total: ocrBatch.length, currentName: item.name, detail: stage });
                  },
                });
                if (res?.text) {
                  const added = await addOcrTextToIndex(item, res.text);
                  summary.ocrChunksAdded += added;
                  summary.ocrPagesScanned += 1;
                  try {
                    if (typeof Storage.updateItemAiMeta === 'function') {
                      const nextMeta = {
                        ...(item.aiMeta || { v: 1, engine: 'local', updatedAt: item.updatedAt, summary: res.text.slice(0, 160), keywords: [], category: 'OCR', suggestedFolder: '', suggestedTag: null }),
                        ocrText: res.text.slice(0, 800),
                        analyzedAt: Date.now(),
                      };
                      await Storage.updateItemAiMeta(item.id, nextMeta);
                    }
                  } catch {}
                } else {
                  await markFileOcrDone(item, 'ocr');
                }
              }
            } else {
              // PDF: smart-scan for scanned pages & pages with embedded images
              if (blob.size > 35 * 1024 * 1024) {
                await markFileOcrDone(item, indexedMeta[item.id]?.source || 'doc');
              } else {
                const res = await session.ocrPdfBlobSmart(blob, {
                  mode: 'smart',
                  maxPages: maxPdfOcrPages,
                  onProgress: ({ stage }) => {
                    onProgress?.({ phase: 'ocr', done: i, total: ocrBatch.length, currentName: item.name, detail: stage });
                  },
                });
                summary.ocrPagesScanned += res?.ocrPagesCount || 0;
                if (res?.pageEntries?.length > 0) {
                  await addPdfOcrPagesToIndex(item, res.pageEntries);
                  summary.ocrChunksAdded += res.pageEntries.length;
                } else {
                  await markFileOcrDone(item, indexedMeta[item.id]?.source || 'doc');
                }
              }
            }
          } catch (err) {
            if (err?.name === 'AbortError') {
              summary.cancelled = true;
              break;
            }
            // Mark failed/corrupt image or PDF done so it doesn't stall future batches
            await markFileOcrDone(item, isImg ? 'ocr' : (indexedMeta[item.id]?.source || 'doc'));
          }

          summary.ocrDone += 1;
          onProgress?.({ phase: 'ocr', done: summary.ocrDone, total: ocrBatch.length, currentName: item.name, detail: '' });
          // Yield to let iOS Safari GC canvas/WASM buffers between files
          if (i < ocrBatch.length - 1) await new Promise((r) => setTimeout(r, 100));
        }
      } finally {
        await session.dispose();
      }
    }
  } finally {
    if (pauseThumbnails) Thumbnails.setThumbQueuePaused(false);
    releaseSearchWorker();
  }

  return summary;
}

// ==========================================================================
// Deep Search Query with Page/Location & Highlighted Snippet
// ==========================================================================

function buildSnippet(text, query) {
  if (!text) return '';
  const terms = tokenizeVi(query);
  const norm = normalizeSearchText(text);
  let pos = -1;
  for (const term of terms) {
    const idx = norm.indexOf(term);
    if (idx >= 0) {
      pos = idx;
      break;
    }
  }
  const start = pos > 36 ? pos - 36 : 0;
  const end = Math.min(text.length, start + 140);
  let snip = text.slice(start, end).replace(/\s+/g, ' ').trim();
  if (start > 0) snip = '…' + snip;
  if (end < text.length) snip += '…';
  return snip;
}

function formatLocationLabel(loc) {
  const isVi = getLang() === 'vi';
  if (!loc) return '';
  if (/^p\.(\d+)$/.test(loc)) {
    const n = loc.slice(2);
    return isVi ? `Trang ${n}` : `Page ${n}`;
  }
  if (/^§(\d+)$/.test(loc)) {
    const n = loc.slice(1);
    return isVi ? `Đoạn ${n}` : `Section ${n}`;
  }
  if (/^Ch\.(\d+)$/.test(loc)) {
    const n = loc.slice(3);
    return isVi ? `Chương ${n}` : `Chapter ${n}`;
  }
  if (/^L(\d+–\d+)$/.test(loc)) {
    const r = loc.slice(1);
    return isVi ? `Dòng ${r}` : `Lines ${r}`;
  }
  return loc;
}

/**
 * Query MiniSearch across all indexed document chunks & OCR text.
 * Returns Map<fileId, { score, locLabel, page, snippet, hitCount }>
 */
export async function searchDeepContent(query) {
  const q = String(query || '').trim();
  if (q.length < 2) return new Map();

  const idx = await ensureSearchIndex();
  if (idx.documentCount === 0) return new Map();

  let hits = idx.search(q);
  if (hits.length === 0 && tokenizeVi(q).length >= 2) {
    // Relax to OR if strict AND yields 0 matches on long multi-word queries
    hits = idx.search(q, { combineWith: 'OR' });
  }

  const byFile = new Map();
  for (const h of hits.slice(0, 80)) {
    const prev = byFile.get(h.fileId);
    if (!prev) {
      byFile.set(h.fileId, {
        chunkId: h.id,
        fileId: h.fileId,
        score: h.score,
        loc: h.loc,
        locLabel: formatLocationLabel(h.loc),
        page: h.page || 1,
        hitCount: 1,
        snippet: '',
      });
    } else {
      prev.hitCount += 1;
      if (h.score > prev.score) {
        prev.score = h.score;
        prev.chunkId = h.id;
        prev.loc = h.loc;
        prev.locLabel = formatLocationLabel(h.loc);
        prev.page = h.page || 1;
      }
    }
  }

  // Hydrate top 25 matched chunks with real snippets from IndexedDB
  const topEntries = Array.from(byFile.values()).sort((a, b) => b.score - a.score).slice(0, 25);
  await Promise.all(topEntries.map(async (entry) => {
    const chunks = await Storage.getFileChunks(entry.fileId);
    const ch = chunks.find((c) => c.chunkId === entry.chunkId) || chunks[0];
    if (ch?.text) entry.snippet = buildSnippet(ch.text, q);
  }));

  return byFile;
}

// ==========================================================================
// Non-blocking Background Index Job Manager (singleton)
// Allows users to browse, view, and search freely while indexing runs!
// ==========================================================================

const bgListeners = new Set();
let bgAbortCtrl = null;
let bgPromise = null;
let bgState = {
  running: false,
  phase: 'text',
  done: 0,
  total: 0,
  currentName: '',
  detail: '',
  includeOcr: true,
  ocrLang: 'vie+eng',
  lastSummary: null,
  lastError: null,
};

function emitBgState(eventType = 'progress') {
  const snapshot = { ...bgState, eventType };
  for (const fn of bgListeners) {
    try { fn(snapshot); } catch {}
  }
}

export function getBackgroundIndexState() {
  return { ...bgState };
}

export function subscribeBackgroundIndex(listener) {
  if (typeof listener !== 'function') return () => {};
  bgListeners.add(listener);
  return () => bgListeners.delete(listener);
}

export function stopBackgroundIndex() {
  if (bgAbortCtrl) {
    try { bgAbortCtrl.abort(); } catch {}
  }
}

export function startBackgroundIndex(allItems, {
  maxFiles = 30,
  includeOcr = true,
  ocrLang = 'vie+eng',
  maxOcrFiles = 12,
  maxPdfOcrPages = 15,
  _ocrLoader = null,
} = {}) {
  if (bgState.running && bgPromise) return bgPromise;

  bgAbortCtrl = new AbortController();
  bgState = {
    running: true,
    phase: 'text',
    done: 0,
    total: 0,
    currentName: '',
    detail: '',
    includeOcr: Boolean(includeOcr),
    ocrLang,
    lastSummary: null,
    lastError: null,
  };
  emitBgState('start');

  bgPromise = indexVaultFiles(allItems, {
    maxFiles,
    includeOcr,
    ocrLang,
    maxOcrFiles,
    maxPdfOcrPages,
    pauseThumbnails: false,
    signal: bgAbortCtrl.signal,
    _ocrLoader,
    onProgress: ({ phase, done, total, currentName, detail }) => {
      bgState = {
        ...bgState,
        phase: phase || 'text',
        done: done || 0,
        total: total || 0,
        currentName: currentName || '',
        detail: detail || '',
      };
      emitBgState('progress');
    },
  })
    .then((summary) => {
      bgState = {
        ...bgState,
        running: false,
        lastSummary: summary,
        lastError: null,
      };
      emitBgState('done');
      return summary;
    })
    .catch((err) => {
      const isAbort = err?.name === 'AbortError';
      bgState = {
        ...bgState,
        running: false,
        lastSummary: null,
        lastError: isAbort ? null : (err?.message || 'Indexing failed'),
      };
      emitBgState(isAbort ? 'done' : 'error');
      throw err;
    })
    .finally(() => {
      bgAbortCtrl = null;
      bgPromise = null;
    });

  return bgPromise;
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && !bgState.running) releaseSearchWorker();
  });
}

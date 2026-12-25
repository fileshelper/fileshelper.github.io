// ==========================================================================
// FilesHelper — On-Device Chrome Built-in AI (Gemini Nano) Engine
//
// Design priorities:
//   1. 100% on-device & private (zero cloud API calls).
//   2. Crash-proof & low RAM/VRAM:
//      - Lazy detection only; never loads or downloads Gemini Nano on page boot.
//      - Strict serial execution (concurrency = 1) — prevents GPU/VRAM OOM.
//      - Rotates/destroys LanguageModel session every 6 prompts to keep KV cache small.
//      - Auto-destroys idle sessions after 45s AND immediately on tab hide/lock.
//      - Strict input budgets: images downscaled <= 512px JPEG (~40KB), text <= 32KB
//        (trimmed to 2,800 chars), PDFs <= 3 pages (trimmed to 2,800 chars).
//      - Yielding cooldown between batch items + AbortController + 25s timeout.
//   3. Graceful fallback on browsers without Chrome Built-in AI (e.g. iPhone Safari):
//      - Instant Vietnamese diacritic-insensitive local search across filenames,
//        tags, and any previously cached AI summaries/keywords/OCR.
//      - Rule-based smart folder organizer fallback.
// ==========================================================================

import { COLOR_TAGS, getLang, getFileCategory, getExtension } from './i18n.js';
import * as Storage from './storage.js';
import * as Thumbnails from './thumbnails.js';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

const AI_META_VERSION = 1;
const MAX_IMAGE_EDGE = 512;
const MAX_TEXT_READ_BYTES = 32 * 1024;
const MAX_TEXT_CHARS = 2800;
const MAX_PDF_PAGES = 3;
const MAX_BATCH_DEFAULT = 25;
const MAX_PROMPTS_PER_SESSION = 6;
const ITEM_TIMEOUT_MS = 25000;
const IDLE_DESTROY_MS = 45000;
const BATCH_COOLDOWN_MS = 140;

const VALID_TAG_IDS = new Set(COLOR_TAGS.map((c) => c.id));

let activeSession = null;
let activeSessionMode = null; // 'text' | 'multimodal'
let activeSessionUses = 0;
let idleTimer = null;
let serialChain = Promise.resolve();
let pdfjsPromise = null;

// ==========================================================================
// Helpers: Vietnamese normalization, JSON parsing, timeout, memory cleanup
// ==========================================================================

export function normalizeVi(str = '') {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function tokenize(str = '') {
  const norm = normalizeVi(str);
  return norm ? norm.split(/\s+/).filter(Boolean) : [];
}

function parseJsonSafe(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/```(?:json)?/gi, '')
    .replace(/```/g, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  const slice = cleaned.slice(start, end + 1);
  try {
    return JSON.parse(slice);
  } catch {
    try {
      return JSON.parse(slice.replace(/,\s*([}\]])/g, '$1'));
    } catch {
      return null;
    }
  }
}

function clampString(v, maxLen = 200) {
  if (typeof v !== 'string') return '';
  return v.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function clampList(v, maxItems = 10, maxLen = 40) {
  if (!Array.isArray(v)) return [];
  const out = [];
  const seen = new Set();
  for (const x of v) {
    const s = clampString(String(x || ''), maxLen);
    const k = normalizeVi(s);
    if (!s || !k || seen.has(k)) continue;
    seen.add(k);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const id = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(id);
      reject(new DOMException('Aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function yieldToMain(ms = BATCH_COOLDOWN_MS, signal = null) {
  await sleep(ms, signal);
  if (typeof requestAnimationFrame === 'function') {
    await new Promise((r) => requestAnimationFrame(() => r()));
  }
}

function withTimeout(promise, ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    let settled = false;
    const done = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(val);
    };
    const onAbort = () => done(reject, new DOMException('Aborted', 'AbortError'));
    const timer = setTimeout(() => done(reject, new Error('AI prompt timed out')), ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then((v) => done(resolve, v), (e) => done(reject, e));
  });
}

// ==========================================================================
// Chrome Built-in AI Detection & Safe Lifecycle Management
// ==========================================================================

function getLanguageModelApi() {
  if (typeof self === 'undefined') return null;
  if (self.LanguageModel && typeof self.LanguageModel.create === 'function') {
    return { api: self.LanguageModel, kind: 'standard' };
  }
  if (self.ai?.languageModel && typeof self.ai.languageModel.create === 'function') {
    return { api: self.ai.languageModel, kind: 'legacy' };
  }
  return null;
}

function normalizeAvailability(raw) {
  if (!raw) return 'unavailable';
  const v = typeof raw === 'string' ? raw : (raw.available || 'unavailable');
  if (v === 'available' || v === 'readily') return 'available';
  if (v === 'downloadable' || v === 'after-download') return 'downloadable';
  if (v === 'downloading') return 'downloading';
  return 'unavailable';
}

export async function checkAvailability() {
  const lm = getLanguageModelApi();
  if (!lm) {
    return {
      state: 'unavailable',
      hasMultimodal: false,
      hasSummarizer: typeof self !== 'undefined' && Boolean(self.Summarizer),
      apiKind: null,
    };
  }

  let textState = 'unavailable';
  let multiState = 'unavailable';

  try {
    if (typeof lm.api.availability === 'function') {
      textState = normalizeAvailability(await lm.api.availability({
        expectedInputs: [{ type: 'text' }],
        expectedOutputs: [{ type: 'text' }],
      }).catch(() => lm.api.availability()));
      multiState = normalizeAvailability(await lm.api.availability({
        expectedInputs: [{ type: 'text' }, { type: 'image' }],
        expectedOutputs: [{ type: 'text' }],
      }).catch(() => 'unavailable'));
    } else if (typeof lm.api.capabilities === 'function') {
      textState = normalizeAvailability(await lm.api.capabilities());
    }
  } catch {
    textState = 'unavailable';
  }

  return {
    state: textState,
    hasMultimodal: multiState === 'available' || multiState === 'downloadable' || multiState === 'downloading',
    hasSummarizer: typeof self !== 'undefined' && Boolean(self.Summarizer),
    apiKind: lm.kind,
  };
}

function scheduleIdleDestroy() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    releaseResources();
  }, IDLE_DESTROY_MS);
}

/**
 * Destroy any active Gemini Nano session immediately to release GPU VRAM & RAM.
 * Safe to call repeatedly (on app lock, tab hidden, pagehide, or idle).
 */
export function releaseResources() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (activeSession) {
    try {
      activeSession.destroy?.();
    } catch {}
    activeSession = null;
    activeSessionMode = null;
    activeSessionUses = 0;
  }
}

async function acquireSession({ multimodal = false, onProgress = null, signal = null } = {}) {
  const lm = getLanguageModelApi();
  if (!lm) throw new Error('Chrome Built-in AI is not supported in this browser.');

  const wantMode = multimodal ? 'multimodal' : 'text';
  if (activeSession && activeSessionMode === wantMode && activeSessionUses < MAX_PROMPTS_PER_SESSION) {
    scheduleIdleDestroy();
    return activeSession;
  }

  // Rotate or switch mode cleanly: always destroy previous session first!
  releaseResources();

  const opts = {
    temperature: 0.2,
    topK: 3,
    signal: signal || undefined,
  };

  if (lm.kind === 'standard') {
    opts.expectedInputs = multimodal ? [{ type: 'text' }, { type: 'image' }] : [{ type: 'text' }];
    opts.expectedOutputs = [{ type: 'text' }];
    if (typeof onProgress === 'function') {
      opts.monitor = (m) => {
        m.addEventListener('downloadprogress', (e) => {
          const pct = e.total > 0 ? Math.min(100, Math.round((e.loaded / e.total) * 100)) : Math.round((e.loaded || 0) * 100);
          onProgress(pct);
        });
      };
    }
  }

  let session;
  try {
    session = await lm.api.create(opts);
  } catch (err) {
    // Some Chrome builds throw if multimodal image input isn't supported yet; fall back to text-only
    if (multimodal && lm.kind === 'standard') {
      opts.expectedInputs = [{ type: 'text' }];
      session = await lm.api.create(opts);
      activeSession = session;
      activeSessionMode = 'text';
      activeSessionUses = 0;
      scheduleIdleDestroy();
      return session;
    }
    throw err;
  }

  activeSession = session;
  activeSessionMode = wantMode;
  activeSessionUses = 0;
  scheduleIdleDestroy();
  return session;
}

/**
 * Run a single AI task on the strict serial queue (concurrency = 1).
 */
function runSerial(taskFn) {
  const next = serialChain.then(taskFn, taskFn);
  serialChain = next.catch(() => {});
  return next;
}

/**
 * Trigger model download / warmup from a user click gesture.
 */
export async function prepareModel({ onProgress = null, signal = null } = {}) {
  return runSerial(async () => {
    const info = await checkAvailability();
    if (info.state === 'unavailable') {
      throw new Error('Chrome Built-in AI unavailable');
    }
    await acquireSession({ multimodal: info.hasMultimodal, onProgress, signal });
    return checkAvailability();
  });
}

// ==========================================================================
// Memory-Safe Content Extractors (Strict Size Caps)
// ==========================================================================

async function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      const pdfjs = await import('pdfjs-dist');
      pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
      return pdfjs;
    })().catch((err) => {
      pdfjsPromise = null;
      throw err;
    });
  }
  return pdfjsPromise;
}

async function downscaleBlobToJpeg(blob, maxEdge = MAX_IMAGE_EDGE) {
  if (!blob) return null;
  let bitmap = null;
  let imgUrl = null;
  let canvas = null;
  try {
    let w = 0;
    let h = 0;
    let source = null;

    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(blob);
      w = bitmap.width;
      h = bitmap.height;
      source = bitmap;
    } else {
      imgUrl = URL.createObjectURL(blob);
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = imgUrl;
      });
      w = img.naturalWidth || img.width;
      h = img.naturalHeight || img.height;
      source = img;
    }

    if (!w || !h) return null;
    const scale = Math.min(1, maxEdge / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));

    canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, tw, th);
    ctx.drawImage(source, 0, 0, tw, th);

    return await new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.72));
  } catch {
    return null;
  } finally {
    try { bitmap?.close(); } catch {}
    if (imgUrl) URL.revokeObjectURL(imgUrl);
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

async function extractPdfSample(blob) {
  let doc = null;
  let canvas = null;
  try {
    const pdfjs = await loadPdfJs();
    const ab = await blob.arrayBuffer();
    doc = await pdfjs.getDocument({ data: new Uint8Array(ab), isEvalSupported: false }).promise;
    const pagesToRead = Math.min(doc.numPages || 1, MAX_PDF_PAGES);
    let text = '';

    for (let p = 1; p <= pagesToRead && text.length < MAX_TEXT_CHARS; p++) {
      const page = await doc.getPage(p);
      try {
        const content = await page.getTextContent();
        const pageStr = content.items.map((it) => it.str || '').join(' ');
        if (pageStr.trim()) text += (text ? '\n' : '') + pageStr.trim();
      } finally {
        try { page.cleanup(); } catch {}
      }
    }

    text = text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_CHARS);
    if (text.length >= 40) {
      return { text, imageBlob: null, pageCount: doc.numPages || 1 };
    }

    // Scanned PDF: render page 1 at low resolution for vision OCR
    const page1 = await doc.getPage(1);
    try {
      const vp0 = page1.getViewport({ scale: 1 });
      const scale = Math.min(1.2, MAX_IMAGE_EDGE / Math.max(vp0.width || 600, vp0.height || 800));
      const vp = page1.getViewport({ scale });
      canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(vp.width));
      canvas.height = Math.max(1, Math.round(vp.height));
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page1.render({ canvasContext: ctx, viewport: vp }).promise;
      const imageBlob = await new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.72));
      return { text, imageBlob, pageCount: doc.numPages || 1 };
    } finally {
      try { page1.cleanup(); } catch {}
    }
  } catch {
    return { text: '', imageBlob: null, pageCount: 0 };
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
    try { await doc?.destroy(); } catch {}
  }
}

async function extractSafePayload(item) {
  const cat = getFileCategory(item);
  if (cat === 'code') {
    const blob = await Storage.getBlob(item);
    if (!blob) return { kind: 'meta', text: '', imageBlob: null };
    const head = await blob.slice(0, MAX_TEXT_READ_BYTES).text();
    return { kind: 'text', text: head.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT_CHARS), imageBlob: null };
  }

  if (cat === 'pdf') {
    const blob = await Storage.getBlob(item);
    if (!blob) return { kind: 'meta', text: '', imageBlob: null };
    const sample = await extractPdfSample(blob);
    return {
      kind: sample.imageBlob ? 'image' : 'text',
      text: sample.text,
      imageBlob: sample.imageBlob,
    };
  }

  if (cat === 'image') {
    const blob = await Storage.getBlob(item);
    if (!blob) return { kind: 'meta', text: '', imageBlob: null };
    const small = await downscaleBlobToJpeg(blob, MAX_IMAGE_EDGE);
    return { kind: small ? 'image' : 'meta', text: '', imageBlob: small };
  }

  if (cat === 'video') {
    // Reuse lightweight thumbnail frame instead of decoding full video
    try {
      const thumb = await Thumbnails.ensureThumbnail(item);
      if (thumb?.url) {
        const resp = await fetch(thumb.url);
        const tb = await resp.blob();
        const small = await downscaleBlobToJpeg(tb, MAX_IMAGE_EDGE);
        return { kind: small ? 'image' : 'meta', text: '', imageBlob: small };
      }
    } catch {}
  }

  return { kind: 'meta', text: '', imageBlob: null };
}

// ==========================================================================
// 1. Single-File & Batch Recognition / Indexing
// ==========================================================================

function buildFallbackMeta(item, payload) {
  const cat = getFileCategory(item);
  const ext = getExtension(item.name);
  const lang = getLang();
  const folderMap = {
    image: lang === 'vi' ? 'Hình ảnh' : 'Images',
    video: 'Video',
    audio: lang === 'vi' ? 'Âm thanh' : 'Audio',
    pdf: lang === 'vi' ? 'Tài liệu PDF' : 'PDF Documents',
    archive: lang === 'vi' ? 'Tệp nén' : 'Archives',
    code: lang === 'vi' ? 'Ghi chú & Mã nguồn' : 'Notes & Code',
    doc: lang === 'vi' ? 'Tài liệu văn phòng' : 'Office Documents',
    other: lang === 'vi' ? 'Tài liệu khác' : 'Other Files',
  };
  const baseWords = tokenize(item.name.replace(/\.[^.]+$/, ''));
  const textSnippet = payload?.text ? payload.text.slice(0, 180) : '';
  return {
    v: AI_META_VERSION,
    engine: 'local',
    updatedAt: item.updatedAt,
    analyzedAt: Date.now(),
    summary: textSnippet || (lang === 'vi' ? `Tệp ${folderMap[cat] || 'tài liệu'} (${ext.toUpperCase() || cat})` : `${folderMap[cat] || 'Document'} file (${ext.toUpperCase() || cat})`),
    keywords: clampList([...baseWords, ext, folderMap[cat]], 8),
    category: folderMap[cat] || 'Tài liệu',
    suggestedFolder: folderMap[cat] || 'Tài liệu',
    suggestedTag: null,
    ocrText: textSnippet,
  };
}

function buildAnalyzePromptText(item, payloadText) {
  const lang = getLang() === 'vi' ? 'Vietnamese' : 'English';
  const cat = getFileCategory(item);
  const ext = getExtension(item.name);
  return [
    `Analyze this file for a personal file manager. Reply ONLY with one valid JSON object (no markdown, no explanation).`,
    `Language for summary/category/suggestedFolder: ${lang}.`,
    `File name: "${item.name}" | Type: ${cat} (${ext || 'unknown'})`,
    payloadText ? `Extracted content snippet:\n"""\n${payloadText}\n"""` : '',
    `Required JSON schema:`,
    `{`,
    `  "summary": "1 concise sentence describing what this file/image contains (max 140 chars)",`,
    `  "keywords": ["5 to 8 searchable keywords in Vietnamese and English"],`,
    `  "category": "short document category (e.g. Hóa đơn, Hợp đồng, Ảnh cá nhân, Ghi chú, Học tập, Công việc, Mã nguồn)",`,
    `  "suggestedFolder": "clean short folder name for organizing this file (2-4 words)",`,
    `  "suggestedTag": "one of: red, orange, yellow, green, blue, purple, or null",`,
    `  "ocrText": "important visible text/numbers/dates if image or scan, else empty string"`,
    `}`,
  ].filter(Boolean).join('\n');
}

function normalizeAiMeta(parsed, item, payload, engineName) {
  const fallback = buildFallbackMeta(item, payload);
  if (!parsed || typeof parsed !== 'object') return fallback;
  const tag = VALID_TAG_IDS.has(parsed.suggestedTag) ? parsed.suggestedTag : null;
  const summary = clampString(parsed.summary, 180) || fallback.summary;
  const keywords = clampList([...(Array.isArray(parsed.keywords) ? parsed.keywords : []), ...fallback.keywords.slice(0, 3)], 10, 40);
  const category = clampString(parsed.category, 40) || fallback.category;
  const suggestedFolder = clampString(parsed.suggestedFolder, 40).replace(/[/\\:*?"<>|]/g, '').trim() || fallback.suggestedFolder;
  const ocrText = clampString(parsed.ocrText, 400) || (payload?.text ? payload.text.slice(0, 240) : '');

  return {
    v: AI_META_VERSION,
    engine: engineName,
    updatedAt: item.updatedAt,
    analyzedAt: Date.now(),
    summary,
    keywords,
    category,
    suggestedFolder,
    suggestedTag: tag,
    ocrText,
  };
}

export function isItemIndexed(item) {
  return Boolean(
    item?.aiMeta &&
    item.aiMeta.v === AI_META_VERSION &&
    item.aiMeta.updatedAt === item.updatedAt &&
    item.aiMeta.engine === 'chrome-ai'
  );
}

/**
 * Analyze a single file safely using Chrome Built-in AI (with automatic
 * downscaling, timeout, session rotation, and clean local fallback).
 */
export async function analyzeFile(item, { signal = null, onDownloadProgress = null } = {}) {
  if (!item || item.type !== 'file') return null;
  return runSerial(async () => {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const payload = await extractSafePayload(item);
    const avail = await checkAvailability();

    if (avail.state === 'unavailable') {
      const localMeta = buildFallbackMeta(item, payload);
      await Storage.updateItemAiMeta(item.id, localMeta);
      return localMeta;
    }

    const wantImage = Boolean(payload.imageBlob && avail.hasMultimodal);
    let session;
    try {
      session = await acquireSession({
        multimodal: wantImage,
        onProgress: onDownloadProgress,
        signal,
      });
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      const localMeta = buildFallbackMeta(item, payload);
      await Storage.updateItemAiMeta(item.id, localMeta);
      return localMeta;
    }

    const promptText = buildAnalyzePromptText(item, payload.text);
    let rawResp = '';
    try {
      activeSessionUses += 1;
      if (wantImage && activeSessionMode === 'multimodal' && payload.imageBlob) {
        rawResp = await withTimeout(
          session.prompt([
            {
              role: 'user',
              content: [
                { type: 'text', value: promptText },
                { type: 'image', value: payload.imageBlob },
              ],
            },
          ], signal ? { signal } : undefined),
          ITEM_TIMEOUT_MS,
          signal
        );
      } else {
        rawResp = await withTimeout(
          session.prompt(promptText, signal ? { signal } : undefined),
          ITEM_TIMEOUT_MS,
          signal
        );
      }
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      // Session may be corrupted or hit context quota: destroy immediately so next item starts clean
      releaseResources();
      const localMeta = buildFallbackMeta(item, payload);
      await Storage.updateItemAiMeta(item.id, localMeta);
      return localMeta;
    }

    const parsed = parseJsonSafe(rawResp);
    const meta = normalizeAiMeta(parsed, item, payload, parsed ? 'chrome-ai' : 'local');
    await Storage.updateItemAiMeta(item.id, meta);
    scheduleIdleDestroy();
    return meta;
  });
}

/**
 * Safely analyze a batch of files strictly one-by-one with cooldown yields
 * and a hard per-run cap so the browser stays responsive and never OOMs.
 */
export async function analyzeBatch(items, {
  maxItems = MAX_BATCH_DEFAULT,
  onlyUnindexed = true,
  onProgress = null,
  onDownloadProgress = null,
  signal = null,
} = {}) {
  const candidates = items.filter((i) => !i.trashed && i.type === 'file' && (!onlyUnindexed || !isItemIndexed(i)));
  const batch = candidates.slice(0, maxItems);
  const result = {
    total: batch.length,
    remaining: Math.max(0, candidates.length - batch.length),
    done: 0,
    aiCount: 0,
    fallbackCount: 0,
    cancelled: false,
  };

  for (let idx = 0; idx < batch.length; idx++) {
    if (signal?.aborted) {
      result.cancelled = true;
      break;
    }
    const item = batch[idx];
    onProgress?.({ done: idx, total: batch.length, currentName: item.name });
    try {
      const meta = await analyzeFile(item, { signal, onDownloadProgress });
      result.done += 1;
      if (meta?.engine === 'chrome-ai') result.aiCount += 1;
      else result.fallbackCount += 1;
    } catch (err) {
      if (err?.name === 'AbortError') {
        result.cancelled = true;
        break;
      }
      result.done += 1;
      result.fallbackCount += 1;
    }
    onProgress?.({ done: result.done, total: batch.length, currentName: item.name });
    if (idx < batch.length - 1) {
      try {
        await yieldToMain(BATCH_COOLDOWN_MS, signal);
      } catch {
        result.cancelled = true;
        break;
      }
    }
  }

  return result;
}

// ==========================================================================
// 2. Smart Document Organization (Preview Plan Before Moving Anything)
// ==========================================================================

function fallbackOrganizePlan(files) {
  const lang = getLang();
  const groups = new Map();

  for (const f of files) {
    let folder = f.aiMeta?.suggestedFolder || '';
    if (!folder) {
      const n = normalizeVi(f.name);
      const cat = getFileCategory(f);
      if (/(hoa don|invoice|receipt|bill|bien lai|ngan hang|bank|chuyen khoan)/.test(n)) {
        folder = lang === 'vi' ? 'Hóa đơn & Tài chính' : 'Invoices & Finance';
      } else if (/(hop dong|contract|bao cao|report|de xuat|proposal|cv|resume)/.test(n)) {
        folder = lang === 'vi' ? 'Công việc & Hợp đồng' : 'Work & Contracts';
      } else if (/(cccd|cmnd|passport|ho chieu|bang lai|giay to|id card)/.test(n)) {
        folder = lang === 'vi' ? 'Giấy tờ cá nhân' : 'Personal IDs';
      } else if (cat === 'image') {
        folder = lang === 'vi' ? 'Hình ảnh' : 'Images';
      } else if (cat === 'video') {
        folder = 'Video';
      } else if (cat === 'audio') {
        folder = lang === 'vi' ? 'Âm thanh' : 'Audio';
      } else if (cat === 'pdf' || cat === 'doc') {
        folder = lang === 'vi' ? 'Tài liệu & PDF' : 'Documents & PDF';
      } else if (cat === 'code') {
        folder = lang === 'vi' ? 'Ghi chú & Mã nguồn' : 'Notes & Code';
      } else if (cat === 'archive') {
        folder = lang === 'vi' ? 'Tệp nén' : 'Archives';
      } else {
        folder = lang === 'vi' ? 'Tệp khác' : 'Other Files';
      }
    }
    if (!groups.has(folder)) groups.set(folder, []);
    groups.get(folder).push(f);
  }

  return Array.from(groups.entries())
    .map(([folderName, list]) => ({ folderName, items: list, reason: '' }))
    .sort((a, b) => b.items.length - a.items.length);
}

/**
 * Propose a clean folder organization plan for up to 60 files in a folder.
 * Uses Chrome Built-in AI when available, with instant smart local fallback.
 */
export async function planSmartOrganize(files, existingFolders = [], { signal = null, onDownloadProgress = null } = {}) {
  const activeFiles = files.filter((i) => !i.trashed && i.type === 'file').slice(0, 60);
  if (activeFiles.length === 0) return { engine: 'local', groups: [] };

  const avail = await checkAvailability();
  if (avail.state === 'unavailable') {
    return { engine: 'local', groups: fallbackOrganizePlan(activeFiles) };
  }

  return runSerial(async () => {
    try {
      const session = await acquireSession({ multimodal: false, onProgress: onDownloadProgress, signal });
      const lang = getLang() === 'vi' ? 'Vietnamese' : 'English';
      const existingNames = existingFolders.filter((f) => !f.trashed).map((f) => f.name).slice(0, 20);
      const catalog = activeFiles.map((f, idx) => {
        const bits = [`#${idx}: "${f.name}"`, getFileCategory(f)];
        if (f.aiMeta?.category) bits.push(`cat=${f.aiMeta.category}`);
        if (f.aiMeta?.summary) bits.push(`info=${f.aiMeta.summary.slice(0, 70)}`);
        return bits.join(' | ');
      }).join('\n');

      const prompt = [
        `Organize these files into 2 to 7 clean, logical folders in ${lang}.`,
        existingNames.length ? `Reuse these existing folder names when suitable: ${existingNames.join(', ')}` : '',
        `Reply ONLY with one valid JSON object:`,
        `{"groups":[{"folder":"Folder Name","reason":"short reason","indices":[0,1]}]}`,
        `Rules: every file index 0..${activeFiles.length - 1} must appear at most once; short clean folder names without slashes.`,
        `Files:\n${catalog}`,
      ].filter(Boolean).join('\n');

      activeSessionUses += 1;
      const raw = await withTimeout(
        session.prompt(prompt, signal ? { signal } : undefined),
        ITEM_TIMEOUT_MS,
        signal
      );
      const parsed = parseJsonSafe(raw);
      if (!parsed || !Array.isArray(parsed.groups)) {
        return { engine: 'local', groups: fallbackOrganizePlan(activeFiles) };
      }

      const used = new Set();
      const groups = [];
      for (const g of parsed.groups) {
        const folderName = clampString(g?.folder, 42).replace(/[/\\:*?"<>|]/g, '').trim();
        if (!folderName || !Array.isArray(g.indices)) continue;
        const list = [];
        for (const rawIdx of g.indices) {
          const idx = Number(rawIdx);
          if (!Number.isInteger(idx) || idx < 0 || idx >= activeFiles.length || used.has(idx)) continue;
          used.add(idx);
          list.push(activeFiles[idx]);
        }
        if (list.length > 0) {
          groups.push({
            folderName,
            reason: clampString(g.reason, 100),
            items: list,
          });
        }
      }

      // Put any unassigned files into fallback groups so nothing is silently skipped
      const leftover = activeFiles.filter((_, idx) => !used.has(idx));
      if (leftover.length > 0) {
        for (const fg of fallbackOrganizePlan(leftover)) {
          const match = groups.find((g) => normalizeVi(g.folderName) === normalizeVi(fg.folderName));
          if (match) match.items.push(...fg.items);
          else groups.push(fg);
        }
      }

      scheduleIdleDestroy();
      return groups.length ? { engine: 'chrome-ai', groups } : { engine: 'local', groups: fallbackOrganizePlan(activeFiles) };
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      releaseResources();
      return { engine: 'local', groups: fallbackOrganizePlan(activeFiles) };
    }
  });
}

// ==========================================================================
// 3. Enhanced Local Search + Chrome AI Natural-Language Semantic Search
// ==========================================================================

/**
 * Fast, synchronous, Vietnamese diacritic-insensitive relevance score across
 * filename, color tags, and cached AI metadata (summary, keywords, category, OCR).
 * Returns 0 if no match.
 */
export function scoreLocalSearch(item, query) {
  const qNorm = normalizeVi(query);
  if (!qNorm) return 0;
  const tokens = qNorm.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return 0;

  const nameNorm = normalizeVi(item.name);
  const tagText = (item.tags || []).map((tid) => {
    const tg = COLOR_TAGS.find((c) => c.id === tid);
    return tg ? `${tg.vi} ${tg.en}` : '';
  }).join(' ');
  const tagNorm = normalizeVi(tagText);

  const ai = item.aiMeta;
  const kwNorm = ai?.keywords ? normalizeVi(ai.keywords.join(' ')) : '';
  const catNorm = ai?.category ? normalizeVi(`${ai.category} ${ai.suggestedFolder || ''}`) : '';
  const sumNorm = ai?.summary ? normalizeVi(ai.summary) : '';
  const ocrNorm = ai?.ocrText ? normalizeVi(ai.ocrText) : '';
  const combined = `${nameNorm} ${tagNorm} ${kwNorm} ${catNorm} ${sumNorm} ${ocrNorm}`;

  // Require every query token to match somewhere (or full phrase match)
  let matchedTokens = 0;
  let score = 0;

  if (nameNorm.includes(qNorm)) score += 120;
  if (kwNorm && kwNorm.includes(qNorm)) score += 85;
  if (catNorm && catNorm.includes(qNorm)) score += 70;
  if (sumNorm && sumNorm.includes(qNorm)) score += 60;
  if (ocrNorm && ocrNorm.includes(qNorm)) score += 55;
  if (tagNorm && tagNorm.includes(qNorm)) score += 50;

  for (const tk of tokens) {
    if (!combined.includes(tk)) continue;
    matchedTokens += 1;
    if (nameNorm.includes(tk)) score += 30;
    else if (kwNorm.includes(tk)) score += 22;
    else if (catNorm.includes(tk)) score += 18;
    else if (sumNorm.includes(tk)) score += 15;
    else if (ocrNorm.includes(tk)) score += 14;
    else if (tagNorm.includes(tk)) score += 12;
  }

  if (matchedTokens === 0) return 0;
  // All tokens matched gets a strong boost; partial match only counts for multi-word natural queries
  if (matchedTokens === tokens.length) return score + 40;
  if (tokens.length >= 3 && matchedTokens >= Math.ceil(tokens.length * 0.6)) return score;
  return 0;
}

/**
 * Natural-language Chrome AI semantic search over compact file metadata.
 * Sends at most 120 compact metadata lines (zero file blobs) to Gemini Nano.
 */
export async function semanticSearch(query, items, { signal = null, onDownloadProgress = null } = {}) {
  const active = items.filter((i) => !i.trashed);
  const q = String(query || '').trim();
  if (!q || active.length === 0) return { engine: 'local', ids: [], reasons: {}, expandedTerms: [] };

  // Compute instant local baseline first
  const localScored = active
    .map((it) => ({ it, score: scoreLocalSearch(it, q) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);

  const avail = await checkAvailability();
  if (avail.state === 'unavailable') {
    return {
      engine: 'local',
      ids: localScored.map((x) => x.it.id),
      reasons: {},
      expandedTerms: [],
    };
  }

  return runSerial(async () => {
    try {
      const session = await acquireSession({ multimodal: false, onProgress: onDownloadProgress, signal });
      // Cap catalog to 120 items (prioritize local hits + indexed + most recent)
      const localSet = new Set(localScored.slice(0, 40).map((x) => x.it.id));
      const rest = active
        .filter((i) => !localSet.has(i.id))
        .sort((a, b) => (Boolean(b.aiMeta) - Boolean(a.aiMeta)) || ((b.updatedAt || 0) - (a.updatedAt || 0)));
      const pool = [...localScored.slice(0, 40).map((x) => x.it), ...rest].slice(0, 120);

      const catalog = pool.map((it, idx) => {
        const parts = [`#${idx} "${it.name}"`, it.type === 'folder' ? 'folder' : getFileCategory(it)];
        if (it.aiMeta?.category) parts.push(it.aiMeta.category);
        if (it.aiMeta?.keywords?.length) parts.push(it.aiMeta.keywords.slice(0, 5).join(','));
        if (it.aiMeta?.summary) parts.push(it.aiMeta.summary.slice(0, 75));
        return parts.join(' | ');
      }).join('\n');

      const lang = getLang() === 'vi' ? 'Vietnamese' : 'English';
      const prompt = [
        `User search query: "${q}"`,
        `Find the most relevant files/folders from the catalog below by meaning, synonyms, or topic. Reply ONLY with one valid JSON object in ${lang}:`,
        `{"matches":[{"index":0,"reason":"very short match reason"}],"keywords":["2-5 related search terms"]}`,
        `Return at most 20 matches ordered from most relevant to least relevant. Only include items that genuinely relate to the query.`,
        `Catalog:\n${catalog}`,
      ].join('\n');

      activeSessionUses += 1;
      const raw = await withTimeout(
        session.prompt(prompt, signal ? { signal } : undefined),
        ITEM_TIMEOUT_MS,
        signal
      );
      const parsed = parseJsonSafe(raw);
      scheduleIdleDestroy();

      if (!parsed || !Array.isArray(parsed.matches)) {
        return { engine: 'local', ids: localScored.map((x) => x.it.id), reasons: {}, expandedTerms: [] };
      }

      const ids = [];
      const seen = new Set();
      const reasons = {};
      for (const m of parsed.matches) {
        const idx = Number(m?.index);
        if (!Number.isInteger(idx) || idx < 0 || idx >= pool.length) continue;
        const id = pool[idx].id;
        if (seen.has(id)) continue;
        seen.add(id);
        ids.push(id);
        if (m.reason) reasons[id] = clampString(m.reason, 90);
      }

      // Also merge any expanded keywords against the full vault locally
      const expandedTerms = clampList(parsed.keywords, 6, 30);
      if (expandedTerms.length > 0) {
        const expQuery = expandedTerms.join(' ');
        for (const it of active) {
          if (seen.has(it.id)) continue;
          if (scoreLocalSearch(it, q) > 0 || expandedTerms.some((term) => scoreLocalSearch(it, term) >= 50)) {
            seen.add(it.id);
            ids.push(it.id);
          }
        }
      } else {
        for (const x of localScored) {
          if (!seen.has(x.it.id)) {
            seen.add(x.it.id);
            ids.push(x.it.id);
          }
        }
      }

      return { engine: 'chrome-ai', ids, reasons, expandedTerms };
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      releaseResources();
      return { engine: 'local', ids: localScored.map((x) => x.it.id), reasons: {}, expandedTerms: [] };
    }
  });
}

// Automatically free VRAM/RAM whenever the tab goes hidden or unloads
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') releaseResources();
  });
}
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => releaseResources());
}

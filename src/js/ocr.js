// ==========================================================================
// FilesHelper — On-Device Image & PDF OCR Engine (`tesseract.js` v7 WASM)
//
// Supports BOTH:
//   - Images (JPG, PNG, WebP, HEIC, screenshots, receipts)
//   - PDFs (scanned PDFs AND PDF pages containing embedded images!)
//
// iOS Safari safety:
//   - Lazy-loads `tesseract.js` & `pdfjs-dist` only on demand.
//   - Pre-scales images & rendered PDF pages to <= 1600px grayscale/contrast
//     JPEG and immediately clears canvas (`width = height = 0`) + `page.cleanup()`.
//   - Reuses ONE Tesseract Worker across a PDF page range (up to 20 pages/batch),
//     yields between pages, and ALWAYS terminates Worker + destroys PDFDocument
//     in `finally` to reclaim 100% of WASM & canvas memory.
//   - Automatically pushes extracted text (with exact PDF page numbers) into
//     MiniSearch Deep Search + `item.aiMeta.ocrText`.
// ==========================================================================

import { getLang, escapeHtml, getFileCategory, splitFilename, t } from './i18n.js';
import { Icons } from './icons.js';
import * as Storage from './storage.js';
import * as Thumbnails from './thumbnails.js';
import * as SearchEngine from './search-engine.js';
import { openQrSheet } from './qr-tools.js';
import { openSheet, showToast } from './ui.js';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

const L = (vi, en) => (getLang() === 'vi' ? vi : en);
const MAX_OCR_EDGE = 1600;
const MAX_PDF_OCR_PAGES = 20;

/**
 * Parse a user page range string such as "1-5, 8, 10-12" into sorted unique
 * 1-based page numbers within [1, totalPages], capped safely at `maxPages`.
 */
export function parsePageRange(input, totalPages, maxPages = MAX_PDF_OCR_PAGES) {
  const total = Math.max(0, Number(totalPages) || 0);
  if (total === 0) return [];
  const raw = String(input || '').trim();
  if (!raw || /^(all|tat ca|tất cả|\*)$/i.test(raw)) {
    return Array.from({ length: Math.min(total, maxPages) }, (_, i) => i + 1);
  }
  const set = new Set();
  for (const part of raw.split(/[,;]+/)) {
    const token = part.trim();
    if (!token) continue;
    const rangeMatch = /^(\d+)\s*[-–]\s*(\d+)$/.exec(token);
    if (rangeMatch) {
      const a = Math.max(1, Math.min(total, Number(rangeMatch[1])));
      const b = Math.max(1, Math.min(total, Number(rangeMatch[2])));
      const lo = Math.min(a, b);
      const hi = Math.max(a, b);
      for (let p = lo; p <= hi && set.size < maxPages; p++) set.add(p);
    } else if (/^\d+$/.test(token)) {
      const n = Number(token);
      if (n >= 1 && n <= total && set.size < maxPages) set.add(n);
    }
  }
  return Array.from(set).sort((a, b) => a - b);
}

async function preprocessImageForOcrWithSize(blob) {
  let bitmap = null;
  let url = null;
  let canvas = null;
  try {
    let w = 0;
    let h = 0;
    let src = null;
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(blob);
      w = bitmap.width;
      h = bitmap.height;
      src = bitmap;
    } else {
      url = URL.createObjectURL(blob);
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = url;
      });
      w = img.naturalWidth || img.width;
      h = img.naturalHeight || img.height;
      src = img;
    }

    const scale = Math.min(1, MAX_OCR_EDGE / Math.max(w, h, 1));
    const tw = Math.max(1, Math.round(w * scale));
    const th = Math.max(1, Math.round(h * scale));

    canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, tw, th);
    if ('filter' in ctx) ctx.filter = 'grayscale(100%) contrast(120%)';
    ctx.drawImage(src, 0, 0, tw, th);

    const outBlob = await new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('OCR preprocess failed'))), 'image/jpeg', 0.9);
    });
    return { blob: outBlob, width: tw, height: th };
  } finally {
    try { bitmap?.close(); } catch {}
    if (url) URL.revokeObjectURL(url);
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

async function preprocessImageForOcr(blob) {
  const res = await preprocessImageForOcrWithSize(blob);
  return res.blob;
}

async function renderPdfPageToOcrBlobWithSize(page) {
  let canvas = null;
  try {
    const vp0 = page.getViewport({ scale: 1 });
    const longest = Math.max(vp0.width || 600, vp0.height || 800);
    const scale = Math.min(2.2, MAX_OCR_EDGE / longest);
    const vp = page.getViewport({ scale });

    const tw = Math.max(1, Math.round(vp.width));
    const th = Math.max(1, Math.round(vp.height));
    canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, tw, th);
    if ('filter' in ctx) ctx.filter = 'grayscale(100%) contrast(118%)';
    await page.render({ canvasContext: ctx, viewport: vp }).promise;

    const outBlob = await new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('PDF page render failed'))), 'image/jpeg', 0.9);
    });
    return { blob: outBlob, width: tw, height: th };
  } finally {
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

async function renderPdfPageToOcrBlob(page) {
  const res = await renderPdfPageToOcrBlobWithSize(page);
  return res.blob;
}

async function pageHasEmbeddedImages(page, pdfjs) {
  try {
    const opList = await page.getOperatorList();
    const OPS = pdfjs.OPS || {};
    const imgOps = new Set([
      OPS.paintImageXObject,
      OPS.paintInlineImageXObject,
      OPS.paintImageMaskXObject,
      OPS.paintImageXObjectRepeat,
      OPS.paintJpegXObject,
    ].filter((v) => v !== undefined));
    for (let i = 0; i < opList.fnArray.length; i++) {
      if (imgOps.has(opList.fnArray[i])) return true;
    }
  } catch {}
  return false;
}

function createTesseractLogger(onProgress, signal, labelPrefix = '') {
  return (m) => {
    if (signal?.aborted) return;
    const p = Number.isFinite(m.progress) ? Math.round(m.progress * 100) : 0;
    const statusMap = {
      'loading tesseract core': L('Đang nạp lõi WASM…', 'Loading WASM core…'),
      'initializing tesseract': L('Đang khởi tạo…', 'Initializing…'),
      'loading language traineddata': L('Đang tải gói ngôn ngữ OCR…', 'Downloading OCR language pack…'),
      'initializing api': L('Đang chuẩn bị nhận dạng…', 'Preparing recognizer…'),
      'recognizing text': `${labelPrefix}${L(`Đang trích xuất chữ (${p}%)…`, `Recognizing text (${p}%)…`)}`,
    };
    onProgress?.({
      stage: statusMap[m.status] || m.status || 'OCR…',
      pct: m.status === 'recognizing text' ? Math.max(20, p) : Math.max(10, Math.round(p * 0.2)),
    });
  };
}

// ==========================================================================
// 1. Single Image OCR
// ==========================================================================

export async function runOcrOnBlob(blob, { lang = 'vie+eng', onProgress = null, signal = null } = {}) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  onProgress?.({ stage: L('Đang tối ưu ảnh cho OCR…', 'Preparing image for OCR…'), pct: 8 });
  const prepped = await preprocessImageForOcr(blob);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  onProgress?.({ stage: L('Đang nạp bộ máy Tesseract WASM…', 'Loading Tesseract WASM…'), pct: 14 });
  const { createWorker } = await import('tesseract.js');
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  let worker = null;
  const onAbort = () => {
    try { worker?.terminate(); } catch {}
    worker = null;
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  Thumbnails.setThumbQueuePaused(true);
  try {
    worker = await createWorker(lang, 1, {
      logger: createTesseractLogger(onProgress, signal),
    });
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    const { data } = await worker.recognize(prepped);
    const text = String(data?.text || '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    return {
      text,
      confidence: Math.round(data?.confidence || 0),
    };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    Thumbnails.setThumbQueuePaused(false);
    try { await worker?.terminate(); } catch {}
    worker = null;
  }
}

// ==========================================================================
// 2. PDF Multi-Page OCR (Scanned Pages + Pages with Embedded Images!)
// ==========================================================================

/**
 * Run OCR across selected pages of a PDF using ONE reused Tesseract Worker.
 * mode:
 *   - 'smart'    : OCR pages that have embedded images OR < 40 chars of text; keep native text on pure-text pages
 *   - 'all'      : OCR every selected page
 *   - 'scanOnly' : OCR only pages with < 40 chars of native text
 */
export async function runOcrOnPdfBlob(blob, {
  lang = 'vie+eng',
  pageRange = '',
  mode = 'smart',
  onProgress = null,
  signal = null,
} = {}) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  onProgress?.({ stage: L('Đang mở tài liệu PDF…', 'Opening PDF…'), pct: 5 });

  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

  let pdfDoc = null;
  let worker = null;
  const onAbort = () => {
    try { worker?.terminate(); } catch {}
    worker = null;
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  Thumbnails.setThumbQueuePaused(true);

  try {
    const ab = await blob.arrayBuffer();
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    pdfDoc = await pdfjs.getDocument({ data: new Uint8Array(ab), isEvalSupported: false }).promise;

    const totalPages = pdfDoc.numPages || 0;
    const selectedPages = parsePageRange(pageRange, totalPages, MAX_PDF_OCR_PAGES);
    if (selectedPages.length === 0) {
      throw new Error(L('Khoảng trang không hợp lệ', 'Invalid page range'));
    }

    const pageEntries = [];
    let ocrPagesCount = 0;
    let confSum = 0;
    let confN = 0;

    const ensureWorker = async () => {
      if (worker) return worker;
      onProgress?.({ stage: L('Đang nạp Tesseract WASM & gói ngôn ngữ…', 'Loading Tesseract WASM & language pack…'), pct: 12 });
      const { createWorker } = await import('tesseract.js');
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      worker = await createWorker(lang, 1, {
        logger: createTesseractLogger(onProgress, signal),
      });
      return worker;
    };

    for (let idx = 0; idx < selectedPages.length; idx++) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const pNum = selectedPages[idx];
      const basePct = Math.round(15 + (idx / selectedPages.length) * 80);
      onProgress?.({
        stage: L(`Đang kiểm tra trang ${pNum} (${idx + 1}/${selectedPages.length})…`, `Inspecting page ${pNum} (${idx + 1}/${selectedPages.length})…`),
        pct: basePct,
      });

      const page = await pdfDoc.getPage(pNum);
      try {
        const textContent = await page.getTextContent();
        const nativeText = textContent.items.map((it) => it.str || '').join(' ').replace(/\s+/g, ' ').trim();
        const isScan = nativeText.length < 40;
        let shouldOcr = mode === 'all' || isScan;
        if (!shouldOcr && mode === 'smart') {
          shouldOcr = await pageHasEmbeddedImages(page, pdfjs);
        }

        let finalPageText = nativeText;
        if (shouldOcr) {
          onProgress?.({
            stage: L(`Đang quét OCR trang ${pNum} (${idx + 1}/${selectedPages.length})…`, `Running OCR on page ${pNum} (${idx + 1}/${selectedPages.length})…`),
            pct: basePct,
          });
          const pageBlob = await renderPdfPageToOcrBlob(page);
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          const w = await ensureWorker();
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          const { data } = await w.recognize(pageBlob);
          const ocrTxt = String(data?.text || '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
          ocrPagesCount += 1;
          if (Number.isFinite(data?.confidence) && ocrTxt) {
            confSum += data.confidence;
            confN += 1;
          }
          if (ocrTxt) {
            // For scan pages use OCR text directly; for mixed pages keep native text + OCR text
            finalPageText = isScan ? ocrTxt : (nativeText ? `${nativeText}\n\n[OCR]\n${ocrTxt}` : ocrTxt);
          }
        }

        if (finalPageText) {
          pageEntries.push({ page: pNum, text: finalPageText, ocrUsed: shouldOcr });
        }
      } finally {
        try { page.cleanup(); } catch {}
      }

      // Yield briefly to keep iOS UI responsive & allow GC between pages
      if (idx < selectedPages.length - 1) {
        await new Promise((r) => setTimeout(r, 80));
      }
    }

    const combinedText = pageEntries
      .map((e) => `--- ${L(`Trang ${e.page}`, `Page ${e.page}`)} ---\n${e.text}`)
      .join('\n\n');

    return {
      text: combinedText,
      pageEntries,
      totalPages,
      processedCount: selectedPages.length,
      ocrPagesCount,
      confidence: confN > 0 ? Math.round(confSum / confN) : 0,
    };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    Thumbnails.setThumbQueuePaused(false);
    try { await worker?.terminate(); } catch {}
    try { await pdfDoc?.destroy(); } catch {}
    worker = null;
    pdfDoc = null;
  }
}

// ==========================================================================
// 2b. Reusable Batch OCR Session (for Deep Search Indexing)
//
// Shares ONE lazily-created Tesseract Worker across multiple images & PDFs
// so batch indexing stays fast and memory-safe on iOS Safari. If a PDF only
// contains pure text with no scanned pages or embedded images, Tesseract is
// never even initialized!
// ==========================================================================

export function createBatchOcrSession({ lang = 'vie+eng', signal = null } = {}) {
  let worker = null;
  let pdfjsMod = null;
  let activeProgressCb = null;
  let activeLabelPrefix = '';
  let disposed = false;

  const onAbort = () => {
    try { worker?.terminate(); } catch {}
    worker = null;
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  async function ensurePdfJs() {
    if (!pdfjsMod) {
      pdfjsMod = await import('pdfjs-dist');
      pdfjsMod.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
    }
    return pdfjsMod;
  }

  async function ensureWorker() {
    if (disposed || signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (worker) return worker;
    activeProgressCb?.({ stage: L('Đang nạp Tesseract WASM & gói ngôn ngữ…', 'Loading Tesseract WASM & language pack…'), pct: 12 });
    const { createWorker } = await import('tesseract.js');
    if (disposed || signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    worker = await createWorker(lang, 1, {
      logger: (m) => {
        if (disposed || signal?.aborted || !activeProgressCb) return;
        const p = Number.isFinite(m.progress) ? Math.round(m.progress * 100) : 0;
        const statusMap = {
          'loading tesseract core': L('Đang nạp lõi WASM…', 'Loading WASM core…'),
          'initializing tesseract': L('Đang khởi tạo OCR…', 'Initializing OCR…'),
          'loading language traineddata': L('Đang tải gói ngôn ngữ OCR…', 'Downloading OCR language pack…'),
          'initializing api': L('Đang chuẩn bị nhận dạng…', 'Preparing recognizer…'),
          'recognizing text': `${activeLabelPrefix}${L(`Đang OCR (${p}%)…`, `Running OCR (${p}%)…`)}`,
        };
        activeProgressCb({
          stage: statusMap[m.status] || m.status || 'OCR…',
          pct: p,
        });
      },
    });
    return worker;
  }

  async function ocrImageBlob(blob, { onProgress = null } = {}) {
    if (disposed || signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    activeProgressCb = onProgress;
    activeLabelPrefix = '';
    try {
      onProgress?.({ stage: L('Đang tối ưu ảnh cho OCR…', 'Preparing image for OCR…'), pct: 10 });
      const prepped = await preprocessImageForOcr(blob);
      if (disposed || signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const w = await ensureWorker();
      if (disposed || signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const { data } = await w.recognize(prepped);
      const text = String(data?.text || '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
      return {
        text,
        confidence: Math.round(data?.confidence || 0),
      };
    } finally {
      activeProgressCb = null;
      activeLabelPrefix = '';
    }
  }

  async function ocrPdfBlobSmart(blob, { mode = 'smart', maxPages = 15, onProgress = null } = {}) {
    if (disposed || signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    activeProgressCb = onProgress;
    const pdfjs = await ensurePdfJs();
    let pdfDoc = null;
    try {
      const ab = await blob.arrayBuffer();
      if (disposed || signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      pdfDoc = await pdfjs.getDocument({ data: new Uint8Array(ab), isEvalSupported: false }).promise;

      const totalPages = pdfDoc.numPages || 0;
      const limit = Math.min(totalPages, Math.max(1, maxPages));
      const pageEntries = [];
      let ocrPagesCount = 0;

      for (let pNum = 1; pNum <= limit; pNum++) {
        if (disposed || signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const page = await pdfDoc.getPage(pNum);
        try {
          const textContent = await page.getTextContent();
          const nativeText = textContent.items.map((it) => it.str || '').join(' ').replace(/\s+/g, ' ').trim();
          const isScan = nativeText.length < 40;
          let shouldOcr = mode === 'all' || isScan;
          if (!shouldOcr && mode === 'smart') {
            shouldOcr = await pageHasEmbeddedImages(page, pdfjs);
          }

          if (shouldOcr) {
            activeLabelPrefix = L(`Trang ${pNum}/${limit}: `, `Page ${pNum}/${limit}: `);
            onProgress?.({
              stage: L(`Đang OCR trang ${pNum}/${limit}…`, `OCR page ${pNum}/${limit}…`),
              pct: Math.round((pNum / limit) * 100),
            });
            const pageBlob = await renderPdfPageToOcrBlob(page);
            if (disposed || signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            const w = await ensureWorker();
            if (disposed || signal?.aborted) throw new DOMException('Aborted', 'AbortError');
            const { data } = await w.recognize(pageBlob);
            const ocrTxt = String(data?.text || '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
            ocrPagesCount += 1;
            if (ocrTxt) {
              const merged = isScan ? ocrTxt : (nativeText ? `${nativeText}\n\n[OCR]\n${ocrTxt}` : ocrTxt);
              pageEntries.push({ page: pNum, text: merged, ocrUsed: true });
            }
          }
        } finally {
          try { page.cleanup(); } catch {}
        }
        if (pNum < limit) await new Promise((r) => setTimeout(r, 60));
      }

      return {
        pageEntries,
        ocrPagesCount,
        totalPages,
        processedCount: limit,
      };
    } finally {
      activeProgressCb = null;
      activeLabelPrefix = '';
      try { await pdfDoc?.destroy(); } catch {}
      pdfDoc = null;
    }
  }

  async function dispose() {
    disposed = true;
    activeProgressCb = null;
    signal?.removeEventListener('abort', onAbort);
    try { await worker?.terminate(); } catch {}
    worker = null;
  }

  return { ocrImageBlob, ocrPdfBlobSmart, dispose };
}

// ==========================================================================
// 2c. Live Text Layout OCR (Percentage Bounding Boxes for Image & PDF Viewer)
// ==========================================================================

function clampPct(v, min = 0, max = 100) {
  return Math.max(min, Math.min(max, v));
}

export function extractOcrLines(data, imgWidth, imgHeight) {
  const w = Math.max(1, Number(imgWidth) || 1);
  const h = Math.max(1, Number(imgHeight) || 1);
  const lines = [];

  for (const block of data?.blocks || []) {
    for (const para of block?.paragraphs || []) {
      for (const line of para?.lines || []) {
        const text = String(line?.text || '').replace(/\s+/g, ' ').trim();
        const b = line?.bbox;
        if (!text || !b) continue;
        const x0 = Number(b.x0);
        const y0 = Number(b.y0);
        const x1 = Number(b.x1);
        const y1 = Number(b.y1);
        if (!Number.isFinite(x0) || !Number.isFinite(y0) || x1 <= x0 || y1 <= y0) continue;
        const x = clampPct((x0 / w) * 100, 0, 99.5);
        const y = clampPct((y0 / h) * 100, 0, 99.5);
        const pw = clampPct(((x1 - x0) / w) * 100, 0.5, 100 - x);
        const ph = clampPct(((y1 - y0) / h) * 100, 0.5, 100 - y);
        if (pw < 0.4 || ph < 0.4) continue;
        lines.push({
          text,
          x: Number(x.toFixed(3)),
          y: Number(y.toFixed(3)),
          w: Number(pw.toFixed(3)),
          h: Number(ph.toFixed(3)),
          confidence: Math.round(line.confidence || 0),
        });
      }
    }
  }

  lines.sort((a, b) => (Math.abs(a.y - b.y) > 0.8 ? a.y - b.y : a.x - b.x));
  return lines;
}

function extractNativePdfLines(textContent, viewport, pdfjs) {
  const vw = Math.max(1, viewport.width || 1);
  const vh = Math.max(1, viewport.height || 1);
  const rawRuns = [];

  for (const it of textContent?.items || []) {
    const str = String(it?.str || '').replace(/\s+/g, ' ').trim();
    if (!str || !Array.isArray(it.transform) || it.transform.length < 6) continue;
    const tx = pdfjs.Util.transform(viewport.transform, it.transform);
    const fontH = Math.hypot(tx[2], tx[3]) || ((it.height || 12) * viewport.scale) || 12;
    const widthPx = Math.max(6, (it.width || str.length * fontH * 0.45) * viewport.scale);
    const leftPx = tx[4];
    const topPx = tx[5] - fontH * 0.86;
    const heightPx = Math.max(8, fontH * 1.15);

    const x = clampPct((leftPx / vw) * 100, 0, 99.5);
    const y = clampPct((topPx / vh) * 100, 0, 99.5);
    const w = clampPct((widthPx / vw) * 100, 0.5, 100 - x);
    const h = clampPct((heightPx / vh) * 100, 0.5, 100 - y);
    rawRuns.push({ text: str, x, y, w, h });
  }

  rawRuns.sort((a, b) => (Math.abs(a.y - b.y) > 0.7 ? a.y - b.y : a.x - b.x));

  // Merge adjacent runs on the same visual line for cleaner drag selection
  const merged = [];
  for (const run of rawRuns) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      Math.abs(run.y - prev.y) <= Math.max(prev.h, run.h) * 0.55 &&
      run.x - (prev.x + prev.w) >= -1.2 &&
      run.x - (prev.x + prev.w) <= 3.5
    ) {
      const right = Math.max(prev.x + prev.w, run.x + run.w);
      const top = Math.min(prev.y, run.y);
      const bottom = Math.max(prev.y + prev.h, run.y + run.h);
      prev.text = `${prev.text} ${run.text}`;
      prev.w = clampPct(right - prev.x, 0.5, 100 - prev.x);
      prev.y = top;
      prev.h = clampPct(bottom - top, 0.5, 100 - top);
    } else {
      merged.push({ ...run, confidence: 100 });
    }
  }
  return merged.map((l) => ({
    ...l,
    x: Number(l.x.toFixed(3)),
    y: Number(l.y.toFixed(3)),
    w: Number(l.w.toFixed(3)),
    h: Number(l.h.toFixed(3)),
  }));
}

/**
 * Run OCR on an image and return normalized percentage bounding boxes for
 * direct Live Text selection on top of the image viewer.
 */
export async function runOcrLayoutOnImage(blob, { lang = 'vie+eng', onProgress = null, signal = null } = {}) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  onProgress?.({ stage: L('Đang tối ưu ảnh…', 'Preparing image…'), pct: 10 });
  const { blob: prepped, width, height } = await preprocessImageForOcrWithSize(blob);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  onProgress?.({ stage: L('Đang nạp OCR…', 'Loading OCR…'), pct: 18 });
  const { createWorker } = await import('tesseract.js');
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  let worker = null;
  const onAbort = () => {
    try { worker?.terminate(); } catch {}
    worker = null;
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  Thumbnails.setThumbQueuePaused(true);
  try {
    worker = await createWorker(lang, 1, {
      logger: createTesseractLogger(onProgress, signal),
    });
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    const { data } = await worker.recognize(prepped, {}, { text: true, blocks: true });
    const lines = extractOcrLines(data, width, height);
    const text = String(data?.text || lines.map((l) => l.text).join('\n'))
      .replace(/\r\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    return {
      text,
      lines,
      width,
      height,
      confidence: Math.round(data?.confidence || 0),
      source: 'ocr',
    };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    Thumbnails.setThumbQueuePaused(false);
    try { await worker?.terminate(); } catch {}
    worker = null;
  }
}

/**
 * Extract selectable Live Text bounding boxes for a single PDF page.
 * - Pure digital text pages without embedded images return instant native boxes (<50ms).
 * - Scanned pages or pages with embedded images run Tesseract OCR with bounding boxes.
 */
export async function runOcrLayoutOnPdfPage(pdfBlob, pageNum, {
  lang = 'vie+eng',
  forceOcr = false,
  onProgress = null,
  signal = null,
} = {}) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  onProgress?.({ stage: L(`Đang mở trang ${pageNum}…`, `Opening page ${pageNum}…`), pct: 8 });

  const pdfjs = await import('pdfjs-dist');
  pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

  let pdfDoc = null;
  let worker = null;
  const onAbort = () => {
    try { worker?.terminate(); } catch {}
    worker = null;
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  Thumbnails.setThumbQueuePaused(true);

  try {
    const ab = await pdfBlob.arrayBuffer();
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    pdfDoc = await pdfjs.getDocument({ data: new Uint8Array(ab), isEvalSupported: false }).promise;
    const p = Math.max(1, Math.min(pdfDoc.numPages || 1, Number(pageNum) || 1));
    const page = await pdfDoc.getPage(p);

    try {
      const vp = page.getViewport({ scale: 1 });
      const textContent = await page.getTextContent();
      const nativeText = textContent.items.map((it) => it.str || '').join(' ').replace(/\s+/g, ' ').trim();
      const isScan = nativeText.length < 40;
      const hasImages = forceOcr || isScan ? true : await pageHasEmbeddedImages(page, pdfjs);

      if (!forceOcr && !isScan && !hasImages) {
        const lines = extractNativePdfLines(textContent, vp, pdfjs);
        return {
          page: p,
          text: nativeText,
          lines,
          confidence: 100,
          source: 'native',
        };
      }

      onProgress?.({ stage: L(`Đang OCR trang ${p}…`, `OCR page ${p}…`), pct: 18 });
      const { blob: pageBlob, width, height } = await renderPdfPageToOcrBlobWithSize(page);
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

      const { createWorker } = await import('tesseract.js');
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      worker = await createWorker(lang, 1, {
        logger: createTesseractLogger(onProgress, signal, L(`Trang ${p}: `, `Page ${p}: `)),
      });
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

      const { data } = await worker.recognize(pageBlob, {}, { text: true, blocks: true });
      const lines = extractOcrLines(data, width, height);
      const ocrText = String(data?.text || lines.map((l) => l.text).join('\n'))
        .replace(/\r\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

      return {
        page: p,
        text: ocrText || nativeText,
        lines,
        confidence: Math.round(data?.confidence || 0),
        source: 'ocr',
      };
    } finally {
      try { page.cleanup(); } catch {}
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    Thumbnails.setThumbQueuePaused(false);
    try { await worker?.terminate(); } catch {}
    try { await pdfDoc?.destroy(); } catch {}
    worker = null;
    pdfDoc = null;
  }
}

/**
 * Populate a `.livetext-layer` container with selectable text boxes matched
 * to the rendered width/height of the underlying image or PDF page.
 */
export function renderLiveTextOverlay(overlayEl, lines = [], boxWidth = 360, boxHeight = 480) {
  if (!overlayEl) return;
  overlayEl.innerHTML = '';
  const frag = document.createDocumentFragment();
  const hRef = Math.max(100, Number(boxHeight) || 480);

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l || !l.text) continue;
    const span = document.createElement('span');
    span.className = 'livetext-line';
    span.style.left = `${l.x}%`;
    span.style.top = `${l.y}%`;
    span.style.width = `${l.w}%`;
    span.style.height = `${l.h}%`;
    const fontPx = Math.max(9, Math.min(72, (l.h / 100) * hRef * 0.8));
    span.style.fontSize = `${fontPx.toFixed(1)}px`;
    span.style.lineHeight = `${Math.max(10, (l.h / 100) * hRef).toFixed(1)}px`;
    span.textContent = l.text;
    frag.appendChild(span);
    if (i < lines.length - 1) frag.appendChild(document.createTextNode('\n'));
  }

  overlayEl.appendChild(frag);
}

// ==========================================================================
// 3. Unified OCR Sheet (Works for BOTH Images & PDFs!)
// ==========================================================================

export function openOcrSheet(item, { onIndexed = null } = {}) {
  if (!item || item.type !== 'file') return;
  const isPdf = getFileCategory(item) === 'pdf';
  let abortCtrl = null;
  let extractedText = item.aiMeta?.ocrText || '';
  const cachedPages = Thumbnails.getCachedThumbSync(item)?.pageCount || 0;
  const defaultRange = cachedPages > MAX_PDF_OCR_PAGES ? `1-${MAX_PDF_OCR_PAGES}` : (cachedPages > 0 ? `1-${cachedPages}` : `1-${MAX_PDF_OCR_PAGES}`);

  openSheet({
    title: isPdf
      ? L('OCR PDF — Quét chữ từ trang & ảnh trong PDF', 'PDF OCR — Scan Pages & Embedded Images')
      : L('OCR — Trích xuất chữ từ ảnh', 'OCR — Extract Text from Image'),
    bodyHtml: `
      <div class="ocr-controls">
        <label class="form-label" for="ocr-lang" style="margin:0;">${escapeHtml(L('Ngôn ngữ nhận dạng', 'OCR Language'))}</label>
        <select id="ocr-lang" class="form-input" style="width:auto;min-width:170px;height:36px;">
          <option value="vie+eng" selected>${escapeHtml(L('Tiếng Việt + Anh', 'Vietnamese + English'))}</option>
          <option value="vie">${escapeHtml(L('Chỉ Tiếng Việt', 'Vietnamese only'))}</option>
          <option value="eng">English</option>
        </select>
      </div>

      ${isPdf ? `
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:10px;">
          <div class="form-group" style="margin:0;">
            <label class="form-label" for="ocr-pdf-mode">${escapeHtml(L('Chế độ quét PDF', 'PDF Scan Mode'))}</label>
            <select id="ocr-pdf-mode" class="form-input" style="height:36px;">
              <option value="smart" selected>${escapeHtml(L('Thông minh (Trang scan / có ảnh)', 'Smart (Scan / has images)'))}</option>
              <option value="all">${escapeHtml(L('Quét OCR tất cả trang', 'OCR every selected page'))}</option>
              <option value="scanOnly">${escapeHtml(L('Chỉ trang scan không có chữ', 'Scanned pages only'))}</option>
            </select>
          </div>
          <div class="form-group" style="margin:0;">
            <label class="form-label" for="ocr-pdf-range">${escapeHtml(L(`Trang (tối đa ${MAX_PDF_OCR_PAGES}/đợt)`, `Pages (max ${MAX_PDF_OCR_PAGES}/run)`))}</label>
            <input id="ocr-pdf-range" class="form-input" style="height:36px;" value="${escapeHtml(defaultRange)}" placeholder="1-10" />
          </div>
        </div>
      ` : ''}

      <label class="ai-org-tag-opt" style="margin:10px 0;">
        <input type="checkbox" id="ocr-auto-index" checked />
        <span>${escapeHtml(isPdf
          ? L('Tự động lưu kết quả vào Tìm kiếm sâu (kèm đúng số trang)', 'Automatically save into Deep Search (with exact page numbers)')
          : L('Tự động đẩy văn bản OCR vào bộ tìm kiếm sâu', 'Automatically index OCR text for Deep Search'))}</span>
      </label>

      <div id="ocr-progress-wrap" class="ai-progress-wrap" style="display:none;">
        <div class="ai-progress-head">
          <span id="ocr-stage">…</span>
          <button type="button" class="pill-btn danger" id="ocr-stop" style="height:26px;font-size:11.5px;">${escapeHtml(L('Dừng', 'Stop'))}</button>
        </div>
        <div class="ai-progress-track"><div class="ai-progress-fill" id="ocr-fill" style="width:0%;"></div></div>
      </div>

      <div class="form-group">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
          <label class="form-label" for="ocr-output" style="margin:0;">${escapeHtml(L('Văn bản trích xuất', 'Extracted Text'))}</label>
          <span class="qr-counter" id="ocr-conf"></span>
        </div>
        <textarea id="ocr-output" class="form-input" rows="8" placeholder="${escapeHtml(isPdf
          ? L('Bấm "Bắt đầu OCR" để quét chữ từ các trang scan & ảnh nhúng trong PDF…', 'Tap "Start OCR" to scan text from scanned pages & images inside this PDF…')
          : L('Bấm "Bắt đầu OCR" để quét chữ từ ảnh…', 'Tap "Start OCR" to scan text from this image…'))}">${escapeHtml(extractedText)}</textarea>
      </div>

      <div class="ai-meta-actions" id="ocr-result-actions" style="${extractedText ? '' : 'display:none;'}">
        <button type="button" class="pill-btn solid" id="ocr-copy">${Icons.copy(13)} ${escapeHtml(L('Sao chép', 'Copy'))}</button>
        <button type="button" class="pill-btn subtle" id="ocr-save-txt">${Icons.notePlus(13)} ${escapeHtml(L('Lưu thành .TXT', 'Save as .TXT'))}</button>
        <button type="button" class="pill-btn subtle" id="ocr-qr">${Icons.qr(13)} QR</button>
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" id="ocr-close">${escapeHtml(t('close'))}</button>
      <button type="button" class="btn btn-primary" id="ocr-start">${Icons.scanText(16)} ${escapeHtml(L('Bắt đầu OCR', 'Start OCR'))}</button>
    `,
    onClose() {
      abortCtrl?.abort();
    },
    onMount(backdrop, close) {
      const langSel = backdrop.querySelector('#ocr-lang');
      const autoIdx = backdrop.querySelector('#ocr-auto-index');
      const progWrap = backdrop.querySelector('#ocr-progress-wrap');
      const stageEl = backdrop.querySelector('#ocr-stage');
      const fillEl = backdrop.querySelector('#ocr-fill');
      const outEl = backdrop.querySelector('#ocr-output');
      const confEl = backdrop.querySelector('#ocr-conf');
      const actionsEl = backdrop.querySelector('#ocr-result-actions');
      const startBtn = backdrop.querySelector('#ocr-start');

      backdrop.querySelector('#ocr-close').addEventListener('click', close);
      backdrop.querySelector('#ocr-stop').addEventListener('click', () => abortCtrl?.abort());

      startBtn.addEventListener('click', async () => {
        const blob = await Storage.getBlob(item);
        if (!blob) {
          showToast(L('Không đọc được tệp', 'Could not read file'), 'error');
          return;
        }
        abortCtrl = new AbortController();
        startBtn.disabled = true;
        progWrap.style.display = '';
        fillEl.style.width = '5%';

        try {
          if (isPdf) {
            const pdfMode = backdrop.querySelector('#ocr-pdf-mode')?.value || 'smart';
            const pdfRange = backdrop.querySelector('#ocr-pdf-range')?.value || '';
            const res = await runOcrOnPdfBlob(blob, {
              lang: langSel.value,
              mode: pdfMode,
              pageRange: pdfRange,
              signal: abortCtrl.signal,
              onProgress: ({ stage, pct }) => {
                stageEl.textContent = stage;
                fillEl.style.width = `${Math.max(5, Math.min(100, pct))}%`;
              },
            });

            extractedText = res.text;
            outEl.value = extractedText;
            confEl.textContent = L(
              `${res.processedCount}/${res.totalPages} trang (OCR ${res.ocrPagesCount} trang)${res.confidence ? ` • ${res.confidence}%` : ''}`,
              `${res.processedCount}/${res.totalPages} pages (${res.ocrPagesCount} OCR'd)${res.confidence ? ` • ${res.confidence}%` : ''}`
            );
            actionsEl.style.display = extractedText ? '' : 'none';
            progWrap.style.display = 'none';

            if (!extractedText) {
              showToast(L('Không phát hiện văn bản rõ nét trong các trang đã chọn', 'No clear text found in selected pages'));
            } else {
              if (autoIdx.checked && res.pageEntries.length > 0) {
                await SearchEngine.addPdfOcrPagesToIndex(item, res.pageEntries);
                const nextMeta = {
                  ...(item.aiMeta || { v: 1, engine: 'local', updatedAt: item.updatedAt, summary: extractedText.slice(0, 160), keywords: [], category: 'PDF OCR', suggestedFolder: L('Tài liệu PDF', 'PDF Documents'), suggestedTag: null }),
                  ocrText: extractedText.slice(0, 900),
                  analyzedAt: Date.now(),
                };
                await Storage.updateItemAiMeta(item.id, nextMeta);
                if (typeof onIndexed === 'function') await onIndexed();
              }
              showToast(L(`Đã quét xong ${res.processedCount} trang PDF!`, `Finished OCR on ${res.processedCount} PDF page(s)!`), 'success');
            }
          } else {
            const res = await runOcrOnBlob(blob, {
              lang: langSel.value,
              signal: abortCtrl.signal,
              onProgress: ({ stage, pct }) => {
                stageEl.textContent = stage;
                fillEl.style.width = `${Math.max(5, Math.min(100, pct))}%`;
              },
            });

            extractedText = res.text;
            outEl.value = extractedText;
            confEl.textContent = res.confidence ? `${L('Độ tin cậy', 'Confidence')}: ${res.confidence}%` : '';
            actionsEl.style.display = extractedText ? '' : 'none';
            progWrap.style.display = 'none';

            if (!extractedText) {
              showToast(L('Không phát hiện văn bản rõ nét trong ảnh', 'No clear text detected in image'));
            } else {
              if (autoIdx.checked) {
                await SearchEngine.addOcrTextToIndex(item, extractedText);
                const nextMeta = {
                  ...(item.aiMeta || { v: 1, engine: 'local', updatedAt: item.updatedAt, summary: extractedText.slice(0, 160), keywords: [], category: L('Ảnh OCR', 'OCR Image'), suggestedFolder: L('Tài liệu quét', 'Scanned Docs'), suggestedTag: null }),
                  ocrText: extractedText.slice(0, 800),
                  analyzedAt: Date.now(),
                };
                await Storage.updateItemAiMeta(item.id, nextMeta);
                if (typeof onIndexed === 'function') await onIndexed();
              }
              showToast(L('Đã trích xuất chữ thành công!', 'Text extracted successfully!'), 'success');
            }
          }
        } catch (err) {
          progWrap.style.display = 'none';
          if (err?.name !== 'AbortError') {
            showToast(err?.message || L('OCR thất bại (kiểm tra kết nối mạng lần đầu tải gói ngôn ngữ)', 'OCR failed (check network for first language download)'), 'error');
          }
        } finally {
          abortCtrl = null;
          startBtn.disabled = false;
        }
      });

      backdrop.querySelector('#ocr-copy').addEventListener('click', async () => {
        const val = outEl.value.trim();
        if (!val) return;
        try {
          await navigator.clipboard.writeText(val);
          showToast(L('Đã sao chép văn bản OCR', 'Copied OCR text'), 'success');
        } catch {
          outEl.select();
          document.execCommand?.('copy');
          showToast(L('Đã sao chép văn bản OCR', 'Copied OCR text'), 'success');
        }
      });

      backdrop.querySelector('#ocr-save-txt').addEventListener('click', async () => {
        const val = outEl.value.trim();
        if (!val) return;
        const { base } = splitFilename(item.name);
        const name = `${base}-OCR.txt`;
        await Storage.createTextFile(name, val, item.parentId ?? null);
        showToast(L(`Đã lưu ${name}`, `Saved ${name}`), 'success');
        if (typeof onIndexed === 'function') await onIndexed();
      });

      backdrop.querySelector('#ocr-qr').addEventListener('click', () => {
        const val = outEl.value.trim();
        if (!val) return;
        close();
        setTimeout(() => openQrSheet({ initialText: val, suggestedName: item.name, parentFolderId: item.parentId ?? null, onSaved: onIndexed }), 280);
      });
    },
  });
}

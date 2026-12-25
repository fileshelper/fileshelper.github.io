// ==========================================================================
// FilesHelper — On-Device Image OCR Engine (`tesseract.js` v7 WASM Worker)
//
// iOS Safari safety:
//   - Lazy-loads `tesseract.js` only on demand (excluded from SW precache).
//   - Pre-scales huge images down to <= 1600px grayscale/high-contrast JPEG
//     and immediately frees canvas/ImageBitmap before WASM starts.
//   - Explicitly terminates the Tesseract Worker in `finally` to reclaim 100%
//     of WASM heap memory right after recognition completes or is cancelled.
//   - Automatically pushes extracted text into MiniSearch + item.aiMeta.ocrText!
// ==========================================================================

import { getLang, escapeHtml, splitFilename, t } from './i18n.js';
import { Icons } from './icons.js';
import * as Storage from './storage.js';
import * as Thumbnails from './thumbnails.js';
import * as SearchEngine from './search-engine.js';
import { openQrSheet } from './qr-tools.js';
import { openSheet, showToast } from './ui.js';

const L = (vi, en) => (getLang() === 'vi' ? vi : en);
const MAX_OCR_EDGE = 1600;

async function preprocessImageForOcr(blob) {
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
    // Subtle contrast boost improves screenshot & receipt OCR accuracy
    if ('filter' in ctx) ctx.filter = 'grayscale(100%) contrast(120%)';
    ctx.drawImage(src, 0, 0, tw, th);

    return await new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('OCR preprocess failed'))), 'image/jpeg', 0.9);
    });
  } finally {
    try { bitmap?.close(); } catch {}
    if (url) URL.revokeObjectURL(url);
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
    }
  }
}

export async function runOcrOnBlob(blob, { lang = 'vie+eng', onProgress = null, signal = null } = {}) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  onProgress?.({ stage: L('Đang tối ưu ảnh cho OCR…', 'Preparing image for OCR…'), pct: 8 });
  const prepped = await preprocessImageForOcr(blob);
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  onProgress?.({ stage: L('Đang nạp bộ máy Tesseract WASM…', 'Loading Tesseract WASM…'), pct: 15 });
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
      logger: (m) => {
        if (signal?.aborted) return;
        const p = Number.isFinite(m.progress) ? Math.round(m.progress * 100) : 0;
        const statusMap = {
          'loading tesseract core': L('Đang nạp lõi WASM…', 'Loading WASM core…'),
          'initializing tesseract': L('Đang khởi tạo…', 'Initializing…'),
          'loading language traineddata': L('Đang tải gói ngôn ngữ OCR…', 'Downloading OCR language pack…'),
          'initializing api': L('Đang chuẩn bị nhận dạng…', 'Preparing recognizer…'),
          'recognizing text': L(`Đang trích xuất chữ (${p}%)…`, `Recognizing text (${p}%)…`),
        };
        onProgress?.({
          stage: statusMap[m.status] || m.status || 'OCR…',
          pct: m.status === 'recognizing text' ? Math.max(25, p) : Math.max(15, Math.round(p * 0.25)),
        });
      },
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

/**
 * Open 1-tap Image OCR Sheet with Copy, Auto-Index to Deep Search, Save .TXT, & QR.
 */
export function openOcrSheet(item, { onIndexed = null } = {}) {
  if (!item || item.type !== 'file') return;
  let abortCtrl = null;
  let extractedText = item.aiMeta?.ocrText || '';

  openSheet({
    title: L('OCR — Trích xuất chữ từ ảnh', 'OCR — Extract Text from Image'),
    bodyHtml: `
      <div class="ocr-controls">
        <label class="form-label" for="ocr-lang" style="margin:0;">${escapeHtml(L('Ngôn ngữ nhận dạng', 'OCR Language'))}</label>
        <select id="ocr-lang" class="form-input" style="width:auto;min-width:170px;height:36px;">
          <option value="vie+eng" selected>${escapeHtml(L('Tiếng Việt + Anh', 'Vietnamese + English'))}</option>
          <option value="vie">${escapeHtml(L('Chỉ Tiếng Việt', 'Vietnamese only'))}</option>
          <option value="eng">English</option>
        </select>
      </div>

      <label class="ai-org-tag-opt" style="margin:8px 0 10px;">
        <input type="checkbox" id="ocr-auto-index" checked />
        <span>${escapeHtml(L('Tự động đẩy văn bản OCR vào bộ tìm kiếm sâu', 'Automatically index OCR text for Deep Search'))}</span>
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
        <textarea id="ocr-output" class="form-input" rows="8" placeholder="${escapeHtml(L('Bấm "Bắt đầu OCR" để quét chữ từ ảnh…', 'Tap "Start OCR" to scan text from this image…'))}">${escapeHtml(extractedText)}</textarea>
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
          showToast(L('Không đọc được ảnh', 'Could not read image'), 'error');
          return;
        }
        abortCtrl = new AbortController();
        startBtn.disabled = true;
        progWrap.style.display = '';
        fillEl.style.width = '5%';

        try {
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
              // Also persist OCR snippet into item.aiMeta for instant display & local search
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

// ==========================================================================
// FilesHelper — PDF Studio (Merge PDF/Images, Split, Rotate, Delete Pages)
// All heavy PDF manipulation runs inside `src/workers/pdf.worker.js` using
// Transferable ArrayBuffers; images are downscaled to <= 1800px JPEG before
// embedding so iOS Safari stays well under RAM limits.
// ==========================================================================

import { getLang, escapeHtml, getFileCategory, formatBytes, splitFilename, t } from './i18n.js';
import { Icons } from './icons.js';
import * as Storage from './storage.js';
import * as Thumbnails from './thumbnails.js';
import { optimizeImageBlob } from './tools.js';
import { openSheet, showToast } from './ui.js';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

const L = (vi, en) => (getLang() === 'vi' ? vi : en);
const WORKER_IDLE_MS = 30000;

let pdfWorker = null;
let idleTimer = null;
let reqSeq = 0;
const pending = new Map();

function scheduleTerminate() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => releasePdfWorker(), WORKER_IDLE_MS);
}

export function releasePdfWorker() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  if (pdfWorker) {
    try { pdfWorker.terminate(); } catch {}
    pdfWorker = null;
  }
  for (const [, p] of pending) p.reject(new Error('PDF worker closed'));
  pending.clear();
}

function getPdfWorker() {
  if (!pdfWorker) {
    pdfWorker = new Worker(new URL('../workers/pdf.worker.js', import.meta.url), { type: 'module' });
    pdfWorker.onmessage = (e) => {
      const { reqId, ok, buffer, error } = e.data || {};
      const entry = pending.get(reqId);
      if (!entry) return;
      pending.delete(reqId);
      if (ok) entry.resolve(buffer);
      else entry.reject(new Error(error || 'PDF error'));
      scheduleTerminate();
    };
    pdfWorker.onerror = () => releasePdfWorker();
  }
  scheduleTerminate();
  return pdfWorker;
}

function runPdfWorker(payload, transferList) {
  return new Promise((resolve, reject) => {
    const reqId = ++reqSeq;
    const w = getPdfWorker();
    pending.set(reqId, { resolve, reject });
    w.postMessage({ reqId, ...payload }, transferList);
  });
}

// ==========================================================================
// 1. Merge Multiple PDFs & Images into One PDF
// ==========================================================================

export function openPdfMergeSheet({ allItems = [], parentFolderId = null, preselectedIds = [], onDone = null } = {}) {
  const candidates = allItems
    .filter((i) => !i.trashed && i.type === 'file' && ['pdf', 'image'].includes(getFileCategory(i)))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  if (candidates.length === 0) {
    showToast(L('Cần ít nhất 1 tệp PDF hoặc ảnh trong kho để gộp', 'Need at least 1 PDF or image in your vault'));
    return;
  }

  let selectedOrder = preselectedIds.filter((id) => candidates.some((c) => c.id === id));
  const byId = new Map(candidates.map((c) => [c.id, c]));

  openSheet({
    title: L('Gộp PDF & Ảnh thành 1 PDF', 'Merge PDF & Images to PDF'),
    bodyHtml: `
      <div class="form-group">
        <label class="form-label" for="pdf-merge-name">${escapeHtml(L('Tên tệp PDF đầu ra', 'Output PDF filename'))}</label>
        <input id="pdf-merge-name" class="form-input" value="Merged-${new Date().toISOString().slice(0, 10)}.pdf" />
      </div>
      <div class="pdf-merge-hint" id="pdf-merge-summary"></div>
      <div class="pdf-merge-list" id="pdf-merge-list"></div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" id="pdf-merge-cancel">${escapeHtml(t('cancel'))}</button>
      <button type="button" class="btn btn-primary" id="pdf-merge-run" disabled>${Icons.pdf(16)} ${escapeHtml(L('Gộp thành PDF', 'Merge to PDF'))}</button>
    `,
    onMount(backdrop, close) {
      const listEl = backdrop.querySelector('#pdf-merge-list');
      const summaryEl = backdrop.querySelector('#pdf-merge-summary');
      const runBtn = backdrop.querySelector('#pdf-merge-run');
      const nameInput = backdrop.querySelector('#pdf-merge-name');

      backdrop.querySelector('#pdf-merge-cancel').addEventListener('click', close);

      const paint = () => {
        const totalSize = selectedOrder.reduce((s, id) => s + (byId.get(id)?.size || 0), 0);
        summaryEl.textContent = selectedOrder.length
          ? L(`Đã chọn ${selectedOrder.length} tệp (${formatBytes(totalSize)}). Dùng ↑↓ để đổi thứ tự.`, `Selected ${selectedOrder.length} file(s) (${formatBytes(totalSize)}). Use ↑↓ to reorder.`)
          : L('Chọn các tệp PDF hoặc ảnh theo thứ tự muốn gộp:', 'Select PDFs or images in the order to merge:');
        runBtn.disabled = selectedOrder.length === 0;

        // Render selected items first (in order), then unselected
        const ordered = [
          ...selectedOrder.map((id) => byId.get(id)).filter(Boolean),
          ...candidates.filter((c) => !selectedOrder.includes(c.id)),
        ];

        listEl.innerHTML = ordered.map((item) => {
          const idx = selectedOrder.indexOf(item.id);
          const checked = idx >= 0;
          const cat = getFileCategory(item);
          return `
            <div class="pdf-merge-row ${checked ? 'checked' : ''}">
              <label class="pdf-merge-check-wrap">
                <input type="checkbox" data-pick="${item.id}" ${checked ? 'checked' : ''} />
                <span class="pdf-merge-badge ${cat}">${checked ? `#${idx + 1}` : cat.toUpperCase()}</span>
                <span class="pdf-merge-info">
                  <strong>${escapeHtml(item.name)}</strong>
                  <span>${escapeHtml(formatBytes(item.size))}</span>
                </span>
              </label>
              ${checked ? `
                <div class="pdf-merge-order">
                  <button type="button" class="mini-btn" data-mv="${item.id}|-1" ${idx === 0 ? 'disabled' : ''} aria-label="Move up">↑</button>
                  <button type="button" class="mini-btn" data-mv="${item.id}|1" ${idx === selectedOrder.length - 1 ? 'disabled' : ''} aria-label="Move down">↓</button>
                </div>
              ` : ''}
            </div>
          `;
        }).join('');

        listEl.querySelectorAll('[data-pick]').forEach((cb) => {
          cb.addEventListener('change', () => {
            const id = cb.dataset.pick;
            if (cb.checked) {
              if (!selectedOrder.includes(id)) selectedOrder.push(id);
            } else {
              selectedOrder = selectedOrder.filter((x) => x !== id);
            }
            paint();
          });
        });

        listEl.querySelectorAll('[data-mv]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const [id, dir] = btn.dataset.mv.split('|');
            const i = selectedOrder.indexOf(id);
            const j = i + Number(dir);
            if (i < 0 || j < 0 || j >= selectedOrder.length) return;
            [selectedOrder[i], selectedOrder[j]] = [selectedOrder[j], selectedOrder[i]];
            paint();
          });
        });
      };

      runBtn.addEventListener('click', async () => {
        if (selectedOrder.length === 0) return;
        runBtn.disabled = true;
        runBtn.textContent = L('Đang gộp trong Worker…', 'Merging in Worker…');
        Thumbnails.setThumbQueuePaused(true);

        try {
          const inputs = [];
          const transfers = [];
          for (const id of selectedOrder) {
            const item = byId.get(id);
            const blob = await Storage.getBlob(item);
            if (!blob) continue;
            const cat = getFileCategory(item);
            if (cat === 'pdf') {
              const ab = await blob.arrayBuffer();
              inputs.push({ kind: 'pdf', buffer: ab });
              transfers.push(ab);
            } else {
              // Downscale large mobile images safely to JPEG <= 1800px to avoid iOS OOM
              const opt = await optimizeImageBlob(blob, { format: 'image/jpeg', quality: 0.85, maxDimension: 1800 });
              const ab = await opt.blob.arrayBuffer();
              inputs.push({ kind: 'image', mimeType: 'image/jpeg', buffer: ab });
              transfers.push(ab);
            }
          }

          if (inputs.length === 0) throw new Error('No readable files');
          const outBuf = await runPdfWorker({ action: 'merge', inputs }, transfers);
          const rawName = (nameInput.value.trim() || `Merged-${Date.now()}`).replace(/\.pdf$/i, '') + '.pdf';
          await Storage.saveFileBlob({
            name: rawName,
            blob: new Blob([outBuf], { type: 'application/pdf' }),
            parentId: parentFolderId ?? null,
            mimeType: 'application/pdf',
          });
          showToast(L(`Đã tạo tệp PDF: ${rawName}`, `Created PDF: ${rawName}`), 'success');
          if (typeof onDone === 'function') await onDone();
          close();
        } catch (err) {
          showToast(err?.message || 'PDF merge failed', 'error');
          runBtn.disabled = false;
          runBtn.textContent = L('Gộp thành PDF', 'Merge to PDF');
        } finally {
          Thumbnails.setThumbQueuePaused(false);
        }
      });

      paint();
    },
  });
}

// ==========================================================================
// 2. Edit Single PDF: Rotate, Delete, Split / Extract Pages
// ==========================================================================

export async function openPdfPageEditorSheet({ item, onDone = null } = {}) {
  if (!item || getFileCategory(item) !== 'pdf') return;
  const blob = await Storage.getBlob(item);
  if (!blob) {
    showToast(L('Không đọc được tệp PDF', 'Could not read PDF file'), 'error');
    return;
  }

  let pdfDoc = null;
  let pages = []; // { pageIndex, rotateDeg, selected, deleted }

  openSheet({
    title: L(`Chỉnh sửa trang PDF: ${item.name}`, `Edit PDF Pages: ${item.name}`),
    bodyHtml: `
      <div class="pdf-edit-toolbar" id="pdf-edit-toolbar" style="display:none;">
        <button type="button" class="mini-btn" id="pdf-sel-all">${escapeHtml(L('Chọn hết', 'Select all'))}</button>
        <button type="button" class="mini-btn" id="pdf-rot-sel">${Icons.rotateCw(13)} ${escapeHtml(L('Xoay 90°', 'Rotate 90°'))}</button>
        <button type="button" class="mini-btn danger" id="pdf-del-sel">${Icons.trash(13)} ${escapeHtml(L('Ẩn/Xóa trang chọn', 'Delete selected'))}</button>
      </div>
      <div class="pdf-pages-grid" id="pdf-pages-grid">
        <div class="office-loading"><div class="viewer-spinner"></div><span>${escapeHtml(L('Đang tải danh sách trang…', 'Loading PDF pages…'))}</span></div>
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" id="pdf-extract-btn" disabled>${escapeHtml(L('Tách trang đã chọn', 'Split selected'))}</button>
      <button type="button" class="btn btn-primary" id="pdf-save-btn" disabled>${escapeHtml(L('Lưu bản mới', 'Save new PDF'))}</button>
    `,
    onClose() {
      try { pdfDoc?.destroy(); } catch {}
      pdfDoc = null;
    },
    async onMount(backdrop, close) {
      const grid = backdrop.querySelector('#pdf-pages-grid');
      const toolbar = backdrop.querySelector('#pdf-edit-toolbar');
      const extractBtn = backdrop.querySelector('#pdf-extract-btn');
      const saveBtn = backdrop.querySelector('#pdf-save-btn');

      try {
        const pdfjs = await import('pdfjs-dist');
        pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
        const ab = await blob.arrayBuffer();
        pdfDoc = await pdfjs.getDocument({ data: new Uint8Array(ab), isEvalSupported: false }).promise;
        const total = pdfDoc.numPages || 0;
        pages = Array.from({ length: total }, (_, i) => ({
          pageIndex: i,
          rotateDeg: 0,
          selected: false,
          deleted: false,
        }));
      } catch (err) {
        grid.innerHTML = `<div class="office-empty">${escapeHtml(L('Không thể đọc cấu trúc trang PDF này.', 'Could not read pages from this PDF.'))}</div>`;
        return;
      }

      if (!backdrop.isConnected) return;
      toolbar.style.display = '';

      const renderThumbForPage = async (pageIndex, canvas) => {
        if (!pdfDoc || !canvas.isConnected) return;
        try {
          const page = await pdfDoc.getPage(pageIndex + 1);
          const vp0 = page.getViewport({ scale: 1 });
          const scale = Math.min(0.45, 180 / Math.max(vp0.width || 600, 1));
          const vp = page.getViewport({ scale });
          canvas.width = Math.max(1, Math.round(vp.width));
          canvas.height = Math.max(1, Math.round(vp.height));
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvasContext: ctx, viewport: vp }).promise;
          page.cleanup();
        } catch {}
      };

      const paintGrid = () => {
        const kept = pages.filter((p) => !p.deleted);
        const selected = kept.filter((p) => p.selected);
        extractBtn.disabled = selected.length === 0;
        saveBtn.disabled = kept.length === 0;

        grid.innerHTML = kept.map((p) => `
          <div class="pdf-page-tile ${p.selected ? 'selected' : ''}" data-pidx="${p.pageIndex}">
            <div class="pdf-page-canvas-wrap">
              <canvas data-pcanvas="${p.pageIndex}" style="transform:rotate(${p.rotateDeg}deg);"></canvas>
              <span class="pdf-page-num">${p.pageIndex + 1}</span>
              ${p.rotateDeg ? `<span class="pdf-page-rot">${p.rotateDeg}°</span>` : ''}
            </div>
            <div class="pdf-page-actions">
              <button type="button" class="mini-btn" data-prot="${p.pageIndex}" aria-label="Rotate">${Icons.rotateCw(12)}</button>
              <button type="button" class="mini-btn danger" data-pdel="${p.pageIndex}" aria-label="Delete">${Icons.trash(12)}</button>
            </div>
          </div>
        `).join('');

        grid.querySelectorAll('.pdf-page-tile').forEach((tile) => {
          tile.addEventListener('click', (e) => {
            if (e.target.closest('button')) return;
            const idx = Number(tile.dataset.pidx);
            const obj = pages[idx];
            if (obj) {
              obj.selected = !obj.selected;
              tile.classList.toggle('selected', obj.selected);
              extractBtn.disabled = !pages.some((p) => !p.deleted && p.selected);
            }
          });
        });

        grid.querySelectorAll('[data-prot]').forEach((b) => {
          b.addEventListener('click', (e) => {
            e.stopPropagation();
            const obj = pages[Number(b.dataset.prot)];
            if (obj) {
              obj.rotateDeg = (obj.rotateDeg + 90) % 360;
              paintGrid();
            }
          });
        });

        grid.querySelectorAll('[data-pdel]').forEach((b) => {
          b.addEventListener('click', (e) => {
            e.stopPropagation();
            const obj = pages[Number(b.dataset.pdel)];
            if (obj) {
              obj.deleted = true;
              obj.selected = false;
              paintGrid();
            }
          });
        });

        // Lazy-render thumbnails only for visible page tiles (caps memory on 50+ page PDFs)
        const canvases = Array.from(grid.querySelectorAll('[data-pcanvas]'));
        if (typeof IntersectionObserver !== 'undefined') {
          const io = new IntersectionObserver((entries) => {
            for (const entry of entries) {
              if (!entry.isIntersecting) continue;
              io.unobserve(entry.target);
              renderThumbForPage(Number(entry.target.dataset.pcanvas), entry.target);
            }
          }, { root: backdrop.querySelector('.sheet-body') || null, rootMargin: '120px' });
          canvases.forEach((c) => io.observe(c));
        } else {
          canvases.slice(0, 20).forEach((c) => renderThumbForPage(Number(c.dataset.pcanvas), c));
        }
      };

      backdrop.querySelector('#pdf-sel-all').addEventListener('click', () => {
        const kept = pages.filter((p) => !p.deleted);
        const allSel = kept.every((p) => p.selected);
        kept.forEach((p) => { p.selected = !allSel; });
        paintGrid();
      });

      backdrop.querySelector('#pdf-rot-sel').addEventListener('click', () => {
        const targets = pages.filter((p) => !p.deleted && p.selected);
        const list = targets.length ? targets : pages.filter((p) => !p.deleted);
        list.forEach((p) => { p.rotateDeg = (p.rotateDeg + 90) % 360; });
        paintGrid();
      });

      backdrop.querySelector('#pdf-del-sel').addEventListener('click', () => {
        const targets = pages.filter((p) => !p.deleted && p.selected);
        if (!targets.length) {
          showToast(L('Hãy chạm để chọn các trang cần xóa', 'Tap pages to select them first'));
          return;
        }
        targets.forEach((p) => { p.deleted = true; p.selected = false; });
        paintGrid();
      });

      const runSave = async (onlySelected) => {
        const ops = pages
          .filter((p) => !p.deleted && (!onlySelected || p.selected))
          .map((p) => ({ pageIndex: p.pageIndex, rotateDeg: p.rotateDeg }));
        if (ops.length === 0) return;

        extractBtn.disabled = true;
        saveBtn.disabled = true;
        Thumbnails.setThumbQueuePaused(true);
        try {
          const ab = await blob.arrayBuffer();
          const outBuf = await runPdfWorker({ action: 'edit', buffer: ab, ops }, [ab]);
          const { base } = splitFilename(item.name);
          const suffix = onlySelected ? `-split-${ops.length}p.pdf` : '-edited.pdf';
          const outName = `${base}${suffix}`;
          await Storage.saveFileBlob({
            name: outName,
            blob: new Blob([outBuf], { type: 'application/pdf' }),
            parentId: item.parentId ?? null,
            mimeType: 'application/pdf',
          });
          showToast(L(`Đã lưu ${outName} (${ops.length} trang)`, `Saved ${outName} (${ops.length} pages)`), 'success');
          if (typeof onDone === 'function') await onDone();
          close();
        } catch (err) {
          showToast(err?.message || 'PDF save failed', 'error');
          extractBtn.disabled = false;
          saveBtn.disabled = false;
        } finally {
          Thumbnails.setThumbQueuePaused(false);
        }
      };

      extractBtn.addEventListener('click', () => runSave(true));
      saveBtn.addEventListener('click', () => runSave(false));

      paintGrid();
    },
  });
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') releasePdfWorker();
  });
}

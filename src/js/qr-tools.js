// ==========================================================================
// FilesHelper — Instant QR Code Generator (Lazy-loaded `qrcode`)
// Generates crisp SVG previews & 640px PNG exports from selected text,
// file contents, or custom URLs/notes — 100% offline.
// ==========================================================================

import { getLang, escapeHtml, t } from './i18n.js';
import { Icons } from './icons.js';
import * as Storage from './storage.js';
import * as Lock from './lock.js';
import { shareOrDownloadFiles } from './tools.js';
import { openSheet, showToast } from './ui.js';

const L = (vi, en) => (getLang() === 'vi' ? vi : en);
const MAX_QR_CHARS = 1800;

let qrLibPromise = null;
function loadQrLib() {
  if (!qrLibPromise) qrLibPromise = import('qrcode').then((m) => m.default || m);
  return qrLibPromise;
}

async function renderQrPngBlob(text) {
  const QRCode = await loadQrLib();
  const canvas = document.createElement('canvas');
  try {
    await QRCode.toCanvas(canvas, text, {
      width: 640,
      margin: 3,
      errorCorrectionLevel: 'M',
      color: { dark: '#0B0F14', light: '#FFFFFF' },
    });
    return await new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('QR PNG encode failed'))), 'image/png');
    });
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

/**
 * Open the QR Code generator sheet, optionally prefilled with text or link.
 */
export function openQrSheet({
  initialText = '',
  suggestedName = '',
  parentFolderId = null,
  onSaved = null,
} = {}) {
  const trimmedInit = String(initialText || '').trim().slice(0, MAX_QR_CHARS);
  let currentText = trimmedInit;

  openSheet({
    title: L('Tạo mã QR nhanh', 'Quick QR Code'),
    bodyHtml: `
      <div class="qr-stage">
        <div class="qr-preview-card" id="qr-preview">
          <div class="qr-placeholder">${escapeHtml(L('Nhập văn bản hoặc liên kết để tạo mã QR', 'Enter text or a link to generate a QR code'))}</div>
        </div>
        <div class="form-group" style="margin-top:12px;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px;">
            <label class="form-label" for="qr-input" style="margin:0;">${escapeHtml(L('Nội dung mã QR', 'QR Content'))}</label>
            <span class="qr-counter" id="qr-counter">${currentText.length}/${MAX_QR_CHARS}</span>
          </div>
          <textarea id="qr-input" class="form-input qr-textarea" rows="3" maxlength="${MAX_QR_CHARS}" placeholder="${escapeHtml(L('Dán đường link, ghi chú, mật khẩu Wi-Fi, số tài khoản…', 'Paste a URL, note, Wi-Fi info, or snippet…'))}">${escapeHtml(currentText)}</textarea>
        </div>
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" id="qr-share" ${currentText ? '' : 'disabled'}>${Icons.share(16)} ${escapeHtml(L('Chia sẻ PNG', 'Share PNG'))}</button>
      <button type="button" class="btn btn-primary" id="qr-save" ${currentText ? '' : 'disabled'}>${Icons.download(16)} ${escapeHtml(L('Lưu vào kho', 'Save to Vault'))}</button>
    `,
    onMount(backdrop, close) {
      const preview = backdrop.querySelector('#qr-preview');
      const input = backdrop.querySelector('#qr-input');
      const counter = backdrop.querySelector('#qr-counter');
      const shareBtn = backdrop.querySelector('#qr-share');
      const saveBtn = backdrop.querySelector('#qr-save');

      let reqSeq = 0;
      const paint = async () => {
        const my = ++reqSeq;
        const val = input.value.trim();
        currentText = val;
        counter.textContent = `${input.value.length}/${MAX_QR_CHARS}`;
        shareBtn.disabled = !val;
        saveBtn.disabled = !val;

        if (!val) {
          preview.innerHTML = `<div class="qr-placeholder">${escapeHtml(L('Nhập văn bản hoặc liên kết để tạo mã QR', 'Enter text or a link to generate a QR code'))}</div>`;
          return;
        }
        try {
          const QRCode = await loadQrLib();
          const svgStr = await QRCode.toString(val, {
            type: 'svg',
            margin: 2,
            errorCorrectionLevel: 'M',
            color: { dark: '#0B0F14', light: '#FFFFFF' },
          });
          if (my !== reqSeq || !preview.isConnected) return;
          preview.innerHTML = `<div class="qr-svg-wrap">${svgStr}</div>`;
        } catch (err) {
          if (my !== reqSeq) return;
          preview.innerHTML = `<div class="qr-placeholder">${escapeHtml(L('Nội dung quá dài cho mã QR', 'Text is too long for a QR code'))}</div>`;
          shareBtn.disabled = true;
          saveBtn.disabled = true;
        }
      };

      let timer = null;
      input.addEventListener('input', () => {
        clearTimeout(timer);
        timer = setTimeout(paint, 120);
      });

      const makeFileName = () => {
        const base = (suggestedName || 'QR-Code').replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9\u00C0-\u024F\u1E00-\u1EFF_-]+/g, '-').slice(0, 32) || 'QR-Code';
        return `${base}-${new Date().toISOString().slice(0, 10)}.png`;
      };

      saveBtn.addEventListener('click', async () => {
        if (!currentText) return;
        saveBtn.disabled = true;
        try {
          const blob = await renderQrPngBlob(currentText);
          await Storage.saveFileBlob({
            name: makeFileName(),
            blob,
            parentId: parentFolderId ?? null,
            mimeType: 'image/png',
          });
          showToast(L('Đã lưu ảnh mã QR vào kho tệp', 'Saved QR image to vault'), 'success');
          if (typeof onSaved === 'function') await onSaved();
          close();
        } catch (err) {
          showToast(err?.message || 'Save QR failed', 'error');
          saveBtn.disabled = false;
        }
      });

      shareBtn.addEventListener('click', async () => {
        if (!currentText) return;
        shareBtn.disabled = true;
        Lock.beginNativeInteraction();
        try {
          const blob = await renderQrPngBlob(currentText);
          const file = new File([blob], makeFileName(), { type: 'image/png' });
          await shareOrDownloadFiles([file]);
        } catch (err) {
          showToast(err?.message || 'Share QR failed', 'error');
        } finally {
          Lock.endNativeInteraction(600);
          shareBtn.disabled = false;
        }
      });

      paint();
    },
  });
}

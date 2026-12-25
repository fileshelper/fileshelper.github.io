// ==========================================================================
// FilesHelper — Zero-Dependency Vector Markdown / HTML / Code -> PDF Export
// Uses a dedicated @media print container + native iOS/browser print engine
// so Vietnamese Unicode text stays crisp, selectable, and never OOMs iOS!
// ==========================================================================

import { escapeHtml, getLang } from './i18n.js';
import { renderMarkdownSafe } from './tools.js';
import * as Lock from './lock.js';

const L = (vi, en) => (getLang() === 'vi' ? vi : en);

let activePrintEl = null;

function cleanupPrintSheet() {
  document.documentElement.classList.remove('fh-printing');
  if (activePrintEl) {
    activePrintEl.remove();
    activePrintEl = null;
  }
}

/**
 * Export Markdown, HTML snippet, or plain text/code to crisp vector PDF
 * via the device's native Print -> Save as PDF dialog (works on iOS Safari!).
 */
export function exportTextToPdf({
  title = 'Document',
  content = '',
  mode = 'markdown', // 'markdown' | 'code' | 'html'
} = {}) {
  cleanupPrintSheet();

  let bodyHtml = '';
  if (mode === 'markdown') {
    bodyHtml = `<article class="fh-print-md">${renderMarkdownSafe(content)}</article>`;
  } else if (mode === 'html') {
    bodyHtml = `<article class="fh-print-md">${content}</article>`;
  } else {
    bodyHtml = `<pre class="fh-print-code"><code>${escapeHtml(content)}</code></pre>`;
  }

  const host = document.createElement('div');
  host.id = 'fh-print-sheet';
  host.className = 'fh-print-sheet';
  host.innerHTML = `
    <header class="fh-print-header">
      <h1>${escapeHtml(title)}</h1>
      <div class="fh-print-meta">${escapeHtml(new Date().toLocaleString())} • FilesHelper</div>
    </header>
    ${bodyHtml}
  `;
  document.body.appendChild(host);
  activePrintEl = host;
  document.documentElement.classList.add('fh-printing');

  const prevTitle = document.title;
  document.title = title.replace(/\.[^.]+$/, '') || 'FilesHelper-Export';

  const restore = () => {
    document.title = prevTitle;
    cleanupPrintSheet();
    Lock.endNativeInteraction(600);
    window.removeEventListener('afterprint', restore);
  };

  window.addEventListener('afterprint', restore, { once: true });
  // Native print sheet triggers blur/hidden on iOS — never re-lock during export
  Lock.beginNativeInteraction(120000);

  // Give layout one paint frame before opening native Print / Save as PDF dialog
  requestAnimationFrame(() => {
    setTimeout(() => {
      try {
        window.print();
      } catch {
        restore();
      }
      // Fallback cleanup for browsers that do not reliably fire `afterprint`
      setTimeout(() => {
        if (activePrintEl === host) restore();
      }, 2500);
    }, 60);
  });
}

export function exportPdfTipText() {
  return L(
    'Trên iPhone: trong hộp thoại In, chụm mở (pinch out) trang xem trước hoặc bấm Chia sẻ → Lưu vào Tệp để lưu dạng PDF.',
    'On iPhone: in the Print dialog, pinch out on the preview or tap Share → Save to Files to save as PDF.'
  );
}

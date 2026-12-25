// ==========================================================================
// FilesHelper — Lazy Office & E-Book Previewers (DOCX, XLSX, EPUB)
//
// Each library is dynamically imported ONLY when the user opens that file type:
//   - .docx -> mammoth (sanitized HTML + Export to PDF button)
//   - .xlsx -> read-excel-file (multi-sheet tabs + chunked 500-row table + filter)
//   - .epub -> epubjs (+ jszip) with TOC drawer, font size, dark mode & CFI bookmark
// ==========================================================================

import { getLang, escapeHtml } from './i18n.js';
import { Icons } from './icons.js';
import { exportTextToPdf } from './export-pdf.js';

const L = (vi, en) => (getLang() === 'vi' ? vi : en);

/**
 * Strip dangerous tags/attributes from mammoth HTML output before DOM mount.
 */
function sanitizeOfficeHtml(html = '') {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const blocked = tpl.content.querySelectorAll('script, style, iframe, object, embed, form, meta, link');
  blocked.forEach((n) => n.remove());
  tpl.content.querySelectorAll('*').forEach((el) => {
    for (const attr of Array.from(el.attributes)) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim().toLowerCase();
      if (name.startsWith('on') || val.startsWith('javascript:')) {
        el.removeAttribute(attr.name);
      }
    }
  });
  return tpl.innerHTML;
}

// ==========================================================================
// 1. DOCX Viewer (mammoth.js)
// ==========================================================================

export async function mountDocxViewer(body, blob, item) {
  body.innerHTML = `<div class="office-loading"><div class="viewer-spinner"></div><span>${escapeHtml(L('Đang đọc tài liệu Word…', 'Opening Word document…'))}</span></div>`;
  const mammoth = (await import('mammoth')).default || (await import('mammoth'));
  const ab = await blob.arrayBuffer();
  const res = await mammoth.convertToHtml({ arrayBuffer: ab });
  const safeHtml = sanitizeOfficeHtml(res.value || '');

  body.innerHTML = `
    <div class="office-toolbar">
      <span class="office-badge">DOCX</span>
      <button type="button" class="mini-btn" id="vw-docx-pdf">${Icons.printer(14)} ${escapeHtml(L('Xuất PDF', 'Export PDF'))}</button>
    </div>
    <article class="office-doc-page" id="vw-docx-content">
      ${safeHtml || `<p class="office-empty">${escapeHtml(L('Tài liệu không có nội dung văn bản.', 'Document has no text content.'))}</p>`}
    </article>
  `;

  body.querySelector('#vw-docx-pdf')?.addEventListener('click', () => {
    exportTextToPdf({ title: item.name, content: safeHtml, mode: 'html' });
  });

  return () => {
    // Release any embedded blob images if present
    body.innerHTML = '';
  };
}

// ==========================================================================
// 2. XLSX Spreadsheet Viewer (read-excel-file)
// ==========================================================================

const ROWS_PER_PAGE = 500;

export async function mountXlsxViewer(body, blob, item) {
  body.innerHTML = `<div class="office-loading"><div class="viewer-spinner"></div><span>${escapeHtml(L('Đang đọc bảng tính Excel…', 'Opening Excel spreadsheet…'))}</span></div>`;
  const mod = await import('read-excel-file/browser');
  const readXlsxFile = mod.default || mod;
  const readSheetNames = mod.readSheetNames;

  const sheetNames = typeof readSheetNames === 'function'
    ? await readSheetNames(blob)
    : ['Sheet 1'];

  let currentSheet = sheetNames[0] || 1;
  let allRows = [];
  let visibleLimit = ROWS_PER_PAGE;
  let filterText = '';

  body.innerHTML = `
    <div class="office-toolbar xlsx-toolbar">
      <div class="xlsx-sheets" id="xlsx-sheets">
        ${sheetNames.map((nm, idx) => `
          <button type="button" class="xlsx-sheet-tab ${idx === 0 ? 'active' : ''}" data-sheet="${escapeHtml(nm)}">${escapeHtml(nm)}</button>
        `).join('')}
      </div>
      <div class="xlsx-filter-row">
        <input type="search" id="xlsx-filter" class="xlsx-filter-input" placeholder="${escapeHtml(L('Lọc nhanh trong sheet…', 'Filter rows in sheet…'))}" />
        <span class="xlsx-count" id="xlsx-count"></span>
      </div>
    </div>
    <div class="xlsx-scroll" id="xlsx-table-wrap"></div>
  `;

  const wrap = body.querySelector('#xlsx-table-wrap');
  const countEl = body.querySelector('#xlsx-count');
  const filterInput = body.querySelector('#xlsx-filter');

  const formatCell = (val) => {
    if (val === null || val === undefined) return '';
    if (val instanceof Date) return val.toLocaleDateString();
    return String(val);
  };

  const renderTable = () => {
    const q = filterText.trim().toLowerCase();
    const headerRow = allRows[0] || [];
    const dataRows = allRows.slice(1);
    const filtered = q
      ? dataRows.filter((row) => row.some((c) => formatCell(c).toLowerCase().includes(q)))
      : dataRows;

    const colCount = Math.max(
      headerRow.length,
      ...filtered.slice(0, 50).map((r) => r.length),
      1
    );
    const slice = filtered.slice(0, visibleLimit);
    countEl.textContent = L(`${filtered.length} dòng · ${colCount} cột`, `${filtered.length} rows · ${colCount} cols`);

    if (allRows.length === 0) {
      wrap.innerHTML = `<div class="office-empty">${escapeHtml(L('Trang tính trống', 'Sheet is empty'))}</div>`;
      return;
    }

    wrap.innerHTML = `
      <table class="xlsx-table">
        <thead>
          <tr>
            <th class="xlsx-rn">#</th>
            ${Array.from({ length: colCount }, (_, ci) => `<th>${escapeHtml(formatCell(headerRow[ci]) || `C${ci + 1}`)}</th>`).join('')}
          </tr>
        </thead>
        <tbody>
          ${slice.map((row, ri) => `
            <tr>
              <td class="xlsx-rn">${ri + 2}</td>
              ${Array.from({ length: colCount }, (_, ci) => `<td>${escapeHtml(formatCell(row[ci]))}</td>`).join('')}
            </tr>
          `).join('')}
        </tbody>
      </table>
      ${filtered.length > visibleLimit ? `
        <div class="xlsx-more-wrap">
          <button type="button" class="pill-btn subtle" id="xlsx-more">
            ${escapeHtml(L(`Hiển thị thêm (${Math.min(ROWS_PER_PAGE, filtered.length - visibleLimit)} / ${filtered.length - visibleLimit} dòng còn lại)`, `Show more (${filtered.length - visibleLimit} remaining)`))}
          </button>
        </div>
      ` : ''}
    `;

    wrap.querySelector('#xlsx-more')?.addEventListener('click', () => {
      visibleLimit += ROWS_PER_PAGE;
      renderTable();
    });
  };

  const loadSheet = async (name) => {
    currentSheet = name;
    visibleLimit = ROWS_PER_PAGE;
    wrap.innerHTML = `<div class="office-loading"><div class="viewer-spinner"></div><span>${escapeHtml(L('Đang tải trang tính…', 'Loading sheet…'))}</span></div>`;
    allRows = await readXlsxFile(blob, { sheet: name });
    renderTable();
  };

  body.querySelectorAll('[data-sheet]').forEach((btn) => {
    btn.addEventListener('click', () => {
      body.querySelectorAll('[data-sheet]').forEach((b) => b.classList.toggle('active', b === btn));
      loadSheet(btn.dataset.sheet);
    });
  });

  let filterTimer = null;
  filterInput?.addEventListener('input', () => {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => {
      filterText = filterInput.value;
      visibleLimit = ROWS_PER_PAGE;
      renderTable();
    }, 120);
  });

  await loadSheet(currentSheet);

  return () => {
    allRows = [];
    body.innerHTML = '';
  };
}

// ==========================================================================
// 3. EPUB E-Book Reader (epub.js + jszip)
// ==========================================================================

export async function mountEpubViewer(body, blob, item) {
  body.innerHTML = `<div class="office-loading"><div class="viewer-spinner"></div><span>${escapeHtml(L('Đang mở sách EPUB…', 'Opening EPUB book…'))}</span></div>`;

  // epubjs expects JSZip available on window in some bundler builds
  const [jszipMod, epubMod] = await Promise.all([import('jszip'), import('epubjs')]);
  const JSZip = jszipMod.default || jszipMod;
  if (typeof window !== 'undefined' && !window.JSZip) window.JSZip = JSZip;
  const ePub = epubMod.default || epubMod;

  const ab = await blob.arrayBuffer();
  const book = ePub(ab);
  const cfiKey = `fh_epub_cfi_${item.id}`;
  let fontPct = Number(localStorage.getItem('fh_epub_font') || 105);

  body.innerHTML = `
    <div class="office-toolbar epub-toolbar">
      <button type="button" class="mini-btn" id="epub-toc-btn">${Icons.list(14)} ${escapeHtml(L('Mục lục', 'Contents'))}</button>
      <div class="epub-nav-group">
        <button type="button" class="mini-btn" id="epub-prev">${Icons.chevronLeft(14)} ${escapeHtml(L('Trước', 'Prev'))}</button>
        <button type="button" class="mini-btn" id="epub-next">${escapeHtml(L('Sau', 'Next'))} ${Icons.chevronRight(14)}</button>
      </div>
      <div class="epub-font-group">
        <button type="button" class="mini-btn" id="epub-smaller" aria-label="Smaller text">A-</button>
        <button type="button" class="mini-btn" id="epub-larger" aria-label="Larger text">A+</button>
      </div>
    </div>
    <div class="epub-toc-drawer" id="epub-toc" style="display:none;"></div>
    <div class="epub-stage" id="epub-stage"></div>
  `;

  const stage = body.querySelector('#epub-stage');
  const tocDrawer = body.querySelector('#epub-toc');
  const rendition = book.renderTo(stage, {
    width: '100%',
    height: '100%',
    flow: 'scrolled-doc',
    manager: 'default',
    allowScriptedContent: false,
  });

  const applyThemeAndFont = () => {
    const isDark = document.documentElement.getAttribute('data-theme') === 'dark' ||
      (document.documentElement.getAttribute('data-theme') !== 'light' && window.matchMedia('(prefers-color-scheme: dark)').matches);
    rendition.themes.default({
      body: {
        color: isDark ? '#E6EDF3 !important' : '#111827 !important',
        background: isDark ? '#0B0F14 !important' : '#FFFFFF !important',
        'font-family': '-apple-system, BlinkMacSystemFont, "SF Pro Text", system-ui, sans-serif !important',
        'line-height': '1.68 !important',
        padding: '12px 16px 40px !important',
      },
      'a': { color: isDark ? '#58A6FF !important' : '#007AFF !important' },
      'img': { 'max-width': '100% !important', height: 'auto !important' },
    });
    rendition.themes.fontSize(`${fontPct}%`);
  };

  rendition.on('relocated', (loc) => {
    if (loc?.start?.cfi) {
      try { localStorage.setItem(cfiKey, loc.start.cfi); } catch {}
    }
  });

  await book.ready;
  applyThemeAndFont();

  const savedCfi = (() => { try { return localStorage.getItem(cfiKey); } catch { return null; } })();
  await rendition.display(savedCfi || undefined);

  // Build Table of Contents
  const nav = await book.loaded.navigation;
  const tocItems = nav?.toc || [];
  tocDrawer.innerHTML = tocItems.length
    ? tocItems.map((ch) => `<button type="button" class="epub-toc-item" data-href="${escapeHtml(ch.href)}">${escapeHtml(ch.label?.trim() || ch.href)}</button>`).join('')
    : `<div class="office-empty">${escapeHtml(L('Sách không có mục lục', 'No table of contents'))}</div>`;

  tocDrawer.querySelectorAll('[data-href]').forEach((btn) => {
    btn.addEventListener('click', () => {
      rendition.display(btn.dataset.href);
      tocDrawer.style.display = 'none';
    });
  });

  body.querySelector('#epub-toc-btn')?.addEventListener('click', () => {
    tocDrawer.style.display = tocDrawer.style.display === 'none' ? '' : 'none';
  });
  body.querySelector('#epub-prev')?.addEventListener('click', () => rendition.prev());
  body.querySelector('#epub-next')?.addEventListener('click', () => rendition.next());
  body.querySelector('#epub-smaller')?.addEventListener('click', () => {
    fontPct = Math.max(80, fontPct - 10);
    try { localStorage.setItem('fh_epub_font', String(fontPct)); } catch {}
    rendition.themes.fontSize(`${fontPct}%`);
  });
  body.querySelector('#epub-larger')?.addEventListener('click', () => {
    fontPct = Math.min(170, fontPct + 10);
    try { localStorage.setItem('fh_epub_font', String(fontPct)); } catch {}
    rendition.themes.fontSize(`${fontPct}%`);
  });

  return () => {
    try { rendition.destroy(); } catch {}
    try { book.destroy(); } catch {}
    body.innerHTML = '';
  };
}

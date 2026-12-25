// ==========================================================================
// FilesHelper — Lazy Office & E-Book Previewers (DOCX, XLSX, EPUB)
//
// Each library is dynamically imported ONLY when the user opens that file type:
//   - .docx -> mammoth (sanitized HTML + Export to PDF button)
//   - .xlsx -> read-excel-file (multi-sheet tabs + chunked 500-row table + filter)
//   - .epub -> epubjs (+ jszip) with TOC drawer, font size, dark mode & CFI bookmark
// ==========================================================================

import { getLang, escapeHtml, splitFilename } from './i18n.js';
import { Icons } from './icons.js';
import * as Storage from './storage.js';
import { showToast } from './ui.js';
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
// 2. Pro Excel & Spreadsheet Viewer (SheetJS CE 0.20.3 — .xlsx/.xls/.xlsm/.xlsb/.ods/.csv)
//
// Features:
//   - Multi-sheet bottom tabs (like Microsoft Excel)
//   - Real Excel column letters (A, B, C...) & sticky row numbers (1, 2, 3...)
//   - Exact formatted cell values (currency, dates, percentages) + formulas (`=SUM(...)`)
//   - Real merged cells (`colspan`/`rowspan`) & Excel column widths (`!cols`)
//   - Interactive Formula Bar (`C14 | fx =SUM(...) | Copy`) on cell tap
//   - Live Column Auto-Stats (`SUM • AVG • COUNT • MIN/MAX`) for numeric columns
//   - Click any column letter to sort (Original -> Asc -> Desc, smart numeric + vi sort)
//   - Instant search with highlighted matches, Freeze Row 1, Wrap Text, Export CSV & PDF
// ==========================================================================

const ROWS_PER_PAGE = 250;
const MAX_DISPLAY_COLS = 80;
const MAX_DISPLAY_ROWS = 10000;

export function colIndexToLetter(index) {
  let n = Number(index) + 1;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out || 'A';
}

export function extractSheetModel(XLSX, ws, { maxCols = MAX_DISPLAY_COLS, maxRows = MAX_DISPLAY_ROWS } = {}) {
  if (!ws || !ws['!ref']) {
    return { rows: [], rowCount: 0, colCount: 0, colWidths: [], anchorMap: new Map(), skipSet: new Set(), truncatedRows: false, truncatedCols: false };
  }

  const range = XLSX.utils.decode_range(ws['!ref']);
  const rStart = Math.max(0, range.s.r);
  const cStart = Math.max(0, range.s.c);
  const rEndRaw = Math.max(rStart, range.e.r);
  const cEndRaw = Math.max(cStart, range.e.c);

  const rEnd = Math.min(rEndRaw, rStart + maxRows - 1);
  const cEnd = Math.min(cEndRaw, cStart + maxCols - 1);
  const truncatedRows = rEndRaw > rEnd;
  const truncatedCols = cEndRaw > cEnd;

  const rawRows = [];
  let lastNonEmptyRow = -1;
  let maxUsedCol = 0;

  for (let r = rStart; r <= rEnd; r++) {
    const rowArr = [];
    let rowHasValue = false;
    for (let c = cStart; c <= cEnd; c++) {
      const addr = XLSX.utils.encode_cell({ r, c });
      const cell = ws[addr];
      if (!cell || (cell.v === undefined && cell.w === undefined && !cell.f)) {
        rowArr.push(null);
      } else {
        const display = cell.w !== undefined ? String(cell.w) : (cell.v !== undefined ? String(cell.v) : '');
        const type = cell.t || (typeof cell.v === 'number' ? 'n' : 's');
        const numVal = type === 'n' && Number.isFinite(Number(cell.v)) ? Number(cell.v) : null;
        const formula = cell.f ? `=${cell.f}` : '';
        rowArr.push({
          addr,
          r: r - rStart,
          c: c - cStart,
          display,
          raw: cell.v !== undefined ? cell.v : display,
          type,
          numVal,
          formula,
        });
        if (display !== '' || formula !== '') {
          rowHasValue = true;
          if (c - cStart + 1 > maxUsedCol) maxUsedCol = c - cStart + 1;
        }
      }
    }
    rawRows.push(rowArr);
    if (rowHasValue) lastNonEmptyRow = r - rStart;
  }

  const rowCount = lastNonEmptyRow + 1;
  const colCount = Math.max(1, maxUsedCol);
  const rows = rawRows.slice(0, rowCount).map((row) => row.slice(0, colCount));

  // Build merge maps (relative to rStart / cStart)
  const anchorMap = new Map();
  const skipSet = new Set();
  for (const m of ws['!merges'] || []) {
    const sr = m.s.r - rStart;
    const sc = m.s.c - cStart;
    const er = Math.min(rowCount - 1, m.e.r - rStart);
    const ec = Math.min(colCount - 1, m.e.c - cStart);
    if (sr < 0 || sc < 0 || sr >= rowCount || sc >= colCount) continue;
    const rowspan = Math.max(1, er - sr + 1);
    const colspan = Math.max(1, ec - sc + 1);
    if (rowspan === 1 && colspan === 1) continue;
    anchorMap.set(`${sr},${sc}`, { rowspan, colspan });
    for (let rr = sr; rr <= er; rr++) {
      for (let cc = sc; cc <= ec; cc++) {
        if (rr === sr && cc === sc) continue;
        skipSet.add(`${rr},${cc}`);
      }
    }
  }

  // Column widths from Excel metadata (`!cols`)
  const wsCols = ws['!cols'] || [];
  const colWidths = [];
  for (let c = 0; c < colCount; c++) {
    const info = wsCols[c + cStart];
    let px = 118;
    if (info?.wpx) px = info.wpx;
    else if (info?.wch) px = Math.round(info.wch * 8.2 + 22);
    else {
      // Auto-estimate from first 30 rows
      let maxLen = 6;
      for (let r = 0; r < Math.min(rowCount, 30); r++) {
        const len = (rows[r]?.[c]?.display || '').length;
        if (len > maxLen) maxLen = len;
      }
      px = Math.round(Math.min(28, maxLen) * 8 + 26);
    }
    colWidths.push(Math.max(72, Math.min(320, px)));
  }

  return { rows, rowCount, colCount, colWidths, anchorMap, skipSet, truncatedRows, truncatedCols };
}

function highlightMatch(text, query) {
  if (!query) return escapeHtml(text);
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  const idx = lower.indexOf(q);
  if (idx < 0) return escapeHtml(text);
  return (
    escapeHtml(text.slice(0, idx)) +
    `<mark class="xlsx-mark">${escapeHtml(text.slice(idx, idx + q.length))}</mark>` +
    escapeHtml(text.slice(idx + q.length))
  );
}

function formatStatNum(n) {
  if (!Number.isFinite(n)) return '—';
  return Math.abs(n) >= 1000
    ? n.toLocaleString(undefined, { maximumFractionDigits: 2 })
    : Number(n.toFixed(4)).toString();
}

export async function mountXlsxViewer(body, blob, item, { onSaved = null } = {}) {
  body.innerHTML = `<div class="office-loading"><div class="viewer-spinner"></div><span>${escapeHtml(L('Đang phân tích bảng tính Excel…', 'Parsing Excel workbook…'))}</span></div>`;

  const XLSX = await import('xlsx');
  const ab = await blob.arrayBuffer();
  let wb = XLSX.read(new Uint8Array(ab), {
    type: 'array',
    cellFormula: true,
    cellNF: true,
    cellDates: false,
  });

  const sheetNames = wb.SheetNames || [];
  if (sheetNames.length === 0) {
    body.innerHTML = `<div class="office-empty">${escapeHtml(L('Tệp Excel không có trang tính nào.', 'This workbook contains no sheets.'))}</div>`;
    return () => { wb = null; body.innerHTML = ''; };
  }

  let activeSheetName = sheetNames[0];
  let model = null;
  let visibleLimit = ROWS_PER_PAGE;
  let filterText = '';
  let freezeHeader = true;
  let wrapText = false;
  let sortCol = -1;
  let sortDir = 0; // 0 = original, 1 = asc, -1 = desc
  let selectedCell = null; // { r, c, cell, addr }

  body.innerHTML = `
    <div class="xlsx-pro-shell">
      <div class="office-toolbar xlsx-pro-toolbar">
        <div class="xlsx-search-box">
          ${Icons.search(14)}
          <input type="search" id="xlsx-filter" class="xlsx-filter-input" placeholder="${escapeHtml(L('Tìm trong trang tính…', 'Search in sheet…'))}" />
          <span class="xlsx-count" id="xlsx-count"></span>
        </div>
        <div class="xlsx-tool-actions">
          <button type="button" class="mini-btn active" id="xlsx-freeze" title="${escapeHtml(L('Cố định dòng đầu tiên', 'Freeze top row'))}">${escapeHtml(L('Cố định dòng 1', 'Freeze Row 1'))}</button>
          <button type="button" class="mini-btn" id="xlsx-wrap" title="${escapeHtml(L('Tự động xuống dòng trong ô', 'Wrap text in cells'))}">${escapeHtml(L('Xuống dòng', 'Wrap'))}</button>
          <button type="button" class="mini-btn" id="xlsx-export-csv">${Icons.download(13)} CSV</button>
          <button type="button" class="mini-btn" id="xlsx-export-pdf">${Icons.printer(13)} PDF</button>
        </div>
      </div>

      <div class="xlsx-formula-bar" id="xlsx-formula-bar">
        <span class="xlsx-cell-ref" id="xlsx-cell-ref">A1</span>
        <span class="xlsx-fx-badge">fx</span>
        <div class="xlsx-fx-val" id="xlsx-fx-val">${escapeHtml(L('Chạm vào ô bất kỳ để xem giá trị / công thức và thống kê cột', 'Tap any cell to inspect value, formula & column stats'))}</div>
        <button type="button" class="mini-btn" id="xlsx-copy-cell" hidden>${Icons.copy(12)} ${escapeHtml(L('Chép', 'Copy'))}</button>
      </div>

      <div class="xlsx-scroll" id="xlsx-table-wrap"></div>

      <div class="xlsx-bottom-bar">
        <div class="xlsx-sheets" id="xlsx-sheets">
          ${sheetNames.map((nm, idx) => `
            <button type="button" class="xlsx-sheet-tab ${idx === 0 ? 'active' : ''}" data-sheet="${escapeHtml(nm)}">${escapeHtml(nm)}</button>
          `).join('')}
        </div>
        <div class="xlsx-stats-pill" id="xlsx-stats"></div>
      </div>
    </div>
  `;

  const wrap = body.querySelector('#xlsx-table-wrap');
  const countEl = body.querySelector('#xlsx-count');
  const filterInput = body.querySelector('#xlsx-filter');
  const freezeBtn = body.querySelector('#xlsx-freeze');
  const wrapBtn = body.querySelector('#xlsx-wrap');
  const cellRefEl = body.querySelector('#xlsx-cell-ref');
  const fxValEl = body.querySelector('#xlsx-fx-val');
  const copyCellBtn = body.querySelector('#xlsx-copy-cell');
  const statsEl = body.querySelector('#xlsx-stats');

  const updateColumnStats = (colIdx) => {
    if (!model || model.rowCount === 0 || colIdx < 0 || colIdx >= model.colCount) {
      statsEl.textContent = '';
      return;
    }
    const startR = freezeHeader && model.rowCount > 1 ? 1 : 0;
    let sum = 0;
    let count = 0;
    let min = Infinity;
    let max = -Infinity;
    for (let r = startR; r < model.rowCount; r++) {
      const cell = model.rows[r]?.[colIdx];
      if (cell && cell.numVal !== null) {
        sum += cell.numVal;
        count++;
        if (cell.numVal < min) min = cell.numVal;
        if (cell.numVal > max) max = cell.numVal;
      }
    }
    if (count > 0) {
      const avg = sum / count;
      const colL = colIndexToLetter(colIdx);
      statsEl.textContent = L(
        `Cột ${colL}: Tổng ${formatStatNum(sum)} • TB ${formatStatNum(avg)} • Đếm ${count}`,
        `Col ${colL}: SUM ${formatStatNum(sum)} • AVG ${formatStatNum(avg)} • CNT ${count}`
      );
    } else {
      let nonEmpty = 0;
      for (let r = startR; r < model.rowCount; r++) {
        if (model.rows[r]?.[colIdx]?.display) nonEmpty++;
      }
      statsEl.textContent = L(`Cột ${colIndexToLetter(colIdx)}: ${nonEmpty} ô có dữ liệu`, `Col ${colIndexToLetter(colIdx)}: ${nonEmpty} non-empty`);
    }
  };

  const updateFormulaBar = () => {
    if (!selectedCell) {
      cellRefEl.textContent = '—';
      fxValEl.textContent = L('Chạm vào ô bất kỳ để xem giá trị / công thức và thống kê cột', 'Tap any cell to inspect value, formula & column stats');
      copyCellBtn.hidden = true;
      return;
    }
    const { addr, cell, c } = selectedCell;
    cellRefEl.textContent = addr;
    if (!cell) {
      fxValEl.textContent = '';
      copyCellBtn.hidden = true;
    } else if (cell.formula) {
      fxValEl.textContent = `${cell.formula}   →   ${cell.display}`;
      copyCellBtn.hidden = false;
    } else {
      fxValEl.textContent = cell.display;
      copyCellBtn.hidden = !cell.display;
    }
    updateColumnStats(c);
  };

  const renderTable = () => {
    if (!model || model.rowCount === 0) {
      countEl.textContent = L('Trống', 'Empty');
      wrap.innerHTML = `<div class="office-empty">${escapeHtml(L('Trang tính này chưa có dữ liệu.', 'This sheet has no data.'))}</div>`;
      statsEl.textContent = '';
      return;
    }

    const q = filterText.trim();
    const qLower = q.toLowerCase();
    const isFlatView = Boolean(q) || sortDir !== 0;

    // Build display row indices
    let rowIndices = Array.from({ length: model.rowCount }, (_, i) => i);
    const hasStickyTopRow = freezeHeader && model.rowCount > 1;
    let bodyIndices = hasStickyTopRow ? rowIndices.slice(1) : rowIndices;

    if (q) {
      bodyIndices = bodyIndices.filter((ri) =>
        model.rows[ri].some((cell) => cell && (cell.display.toLowerCase().includes(qLower) || cell.formula.toLowerCase().includes(qLower)))
      );
    }

    if (sortCol >= 0 && sortDir !== 0) {
      bodyIndices = [...bodyIndices].sort((ia, ib) => {
        const ca = model.rows[ia]?.[sortCol];
        const cb = model.rows[ib]?.[sortCol];
        const aEmpty = !ca || ca.display === '';
        const bEmpty = !cb || cb.display === '';
        if (aEmpty && bEmpty) return 0;
        if (aEmpty) return 1;
        if (bEmpty) return -1;
        if (ca.numVal !== null && cb.numVal !== null) {
          return (ca.numVal - cb.numVal) * sortDir;
        }
        return ca.display.localeCompare(cb.display, undefined, { numeric: true, sensitivity: 'base' }) * sortDir;
      });
    }

    const totalFiltered = bodyIndices.length + (hasStickyTopRow ? 1 : 0);
    const slice = bodyIndices.slice(0, visibleLimit);
    countEl.textContent = q
      ? L(`${bodyIndices.length}/${model.rowCount - (hasStickyTopRow ? 1 : 0)} dòng`, `${bodyIndices.length}/${model.rowCount - (hasStickyTopRow ? 1 : 0)} rows`)
      : L(`${model.rowCount} dòng · ${model.colCount} cột`, `${model.rowCount} rows · ${model.colCount} cols`);

    const renderDataCells = (ri, isHeaderRow = false) => {
      const row = model.rows[ri] || [];
      let html = '';
      for (let ci = 0; ci < model.colCount; ci++) {
        if (!isFlatView && model.skipSet.has(`${ri},${ci}`)) continue;
        const merge = !isFlatView ? model.anchorMap.get(`${ri},${ci}`) : null;
        const spanAttrs = merge
          ? `${merge.rowspan > 1 ? ` rowspan="${merge.rowspan}"` : ''}${merge.colspan > 1 ? ` colspan="${merge.colspan}"` : ''}`
          : '';
        const cell = row[ci];
        const addr = cell?.addr || `${colIndexToLetter(ci)}${ri + 1}`;
        const classes = ['xlsx-cell'];
        if (cell?.type === 'n') classes.push('num');
        else if (cell?.type === 'b') classes.push('bool');
        else if (cell?.type === 'e') classes.push('err');
        if (cell?.formula) classes.push('has-fx');
        if (selectedCell && selectedCell.r === ri && selectedCell.c === ci) classes.push('selected');
        if (isHeaderRow) classes.push('frozen-hdr');

        const inner = cell ? highlightMatch(cell.display, q) : '';
        const tag = isHeaderRow ? 'th' : 'td';
        html += `<${tag} class="${classes.join(' ')}" data-r="${ri}" data-c="${ci}" data-addr="${addr}"${spanAttrs}>${inner}</${tag}>`;
      }
      return html;
    };

    wrap.classList.toggle('wrap-text', wrapText);
    wrap.innerHTML = `
      ${model.truncatedRows || model.truncatedCols ? `
        <div class="xlsx-trunc-banner">
          ${escapeHtml(L(
            `Đang hiển thị tối đa ${MAX_DISPLAY_ROWS} dòng × ${MAX_DISPLAY_COLS} cột để giữ mượt bộ nhớ trình duyệt.`,
            `Showing up to ${MAX_DISPLAY_ROWS} rows × ${MAX_DISPLAY_COLS} cols for smooth browser memory.`
          ))}
        </div>
      ` : ''}
      <table class="xlsx-table xlsx-pro-table">
        <colgroup>
          <col style="width:46px;" />
          ${model.colWidths.map((w) => `<col style="width:${w}px;" />`).join('')}
        </colgroup>
        <thead>
          <tr class="xlsx-col-letters">
            <th class="xlsx-rn xlsx-corner"></th>
            ${Array.from({ length: model.colCount }, (_, ci) => {
              const arrow = sortCol === ci ? (sortDir === 1 ? ' ▲' : (sortDir === -1 ? ' ▼' : '')) : '';
              return `<th class="xlsx-col-hdr ${sortCol === ci && sortDir !== 0 ? 'sorted' : ''}" data-sort-col="${ci}">${colIndexToLetter(ci)}${arrow}</th>`;
            }).join('')}
          </tr>
          ${hasStickyTopRow ? `
            <tr class="xlsx-frozen-row">
              <th class="xlsx-rn">1</th>
              ${renderDataCells(0, true)}
            </tr>
          ` : ''}
        </thead>
        <tbody>
          ${slice.map((ri) => `
            <tr>
              <td class="xlsx-rn">${ri + 1}</td>
              ${renderDataCells(ri, false)}
            </tr>
          `).join('')}
        </tbody>
      </table>
      ${bodyIndices.length > visibleLimit ? `
        <div class="xlsx-more-wrap">
          <button type="button" class="pill-btn subtle" id="xlsx-more">
            ${escapeHtml(L(
              `Hiển thị thêm (${Math.min(ROWS_PER_PAGE, bodyIndices.length - visibleLimit)} / ${bodyIndices.length - visibleLimit} dòng còn lại)`,
              `Show more (${bodyIndices.length - visibleLimit} remaining)`
            ))}
          </button>
        </div>
      ` : ''}
    `;

    wrap.querySelector('#xlsx-more')?.addEventListener('click', () => {
      visibleLimit += ROWS_PER_PAGE;
      renderTable();
    });

    wrap.querySelectorAll('[data-sort-col]').forEach((th) => {
      th.addEventListener('click', () => {
        const ci = Number(th.dataset.sortCol);
        if (sortCol !== ci) {
          sortCol = ci;
          sortDir = 1;
        } else if (sortDir === 1) {
          sortDir = -1;
        } else {
          sortCol = -1;
          sortDir = 0;
        }
        renderTable();
      });
    });

    wrap.querySelector('.xlsx-pro-table')?.addEventListener('click', (ev) => {
      const td = ev.target.closest('.xlsx-cell');
      if (!td) return;
      const r = Number(td.dataset.r);
      const c = Number(td.dataset.c);
      const addr = td.dataset.addr || `${colIndexToLetter(c)}${r + 1}`;
      wrap.querySelectorAll('.xlsx-cell.selected').forEach((el) => el.classList.remove('selected'));
      td.classList.add('selected');
      selectedCell = { r, c, addr, cell: model.rows[r]?.[c] || null };
      updateFormulaBar();
    });
  };

  const loadSheet = (name) => {
    activeSheetName = name;
    visibleLimit = ROWS_PER_PAGE;
    sortCol = -1;
    sortDir = 0;
    selectedCell = null;
    const ws = wb.Sheets[name];
    model = extractSheetModel(XLSX, ws);
    updateFormulaBar();
    renderTable();
    // Auto-show stats for the first numeric column if found
    let firstNumCol = -1;
    const startR = model.rowCount > 1 ? 1 : 0;
    for (let c = 0; c < model.colCount && firstNumCol < 0; c++) {
      for (let r = startR; r < Math.min(model.rowCount, 40); r++) {
        if (model.rows[r]?.[c]?.numVal !== null) {
          firstNumCol = c;
          break;
        }
      }
    }
    if (firstNumCol >= 0) updateColumnStats(firstNumCol);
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

  freezeBtn?.addEventListener('click', () => {
    freezeHeader = !freezeHeader;
    freezeBtn.classList.toggle('active', freezeHeader);
    renderTable();
  });

  wrapBtn?.addEventListener('click', () => {
    wrapText = !wrapText;
    wrapBtn.classList.toggle('active', wrapText);
    wrap.classList.toggle('wrap-text', wrapText);
  });

  copyCellBtn?.addEventListener('click', async () => {
    if (!selectedCell?.cell) return;
    const text = selectedCell.cell.display || selectedCell.cell.formula || '';
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      showToast(L(`Đã sao chép ô ${selectedCell.addr}`, `Copied cell ${selectedCell.addr}`), 'success');
    } catch {
      showToast(L('Không thể tự sao chép', 'Could not copy'), 'error');
    }
  });

  body.querySelector('#xlsx-export-csv')?.addEventListener('click', async () => {
    try {
      const ws = wb.Sheets[activeSheetName];
      const csv = '\uFEFF' + XLSX.utils.sheet_to_csv(ws);
      const { base } = splitFilename(item.name);
      const safeSheet = activeSheetName.replace(/[^\w\u00C0-\u024F\u1E00-\u1EFF-]+/g, '_').slice(0, 24);
      const outName = `${base}-${safeSheet}.csv`;
      await Storage.createTextFile(outName, csv, item.parentId ?? null);
      showToast(L(`Đã xuất ${outName}`, `Exported ${outName}`), 'success');
      if (typeof onSaved === 'function') await onSaved();
    } catch (err) {
      showToast(err?.message || L('Xuất CSV thất bại', 'CSV export failed'), 'error');
    }
  });

  body.querySelector('#xlsx-export-pdf')?.addEventListener('click', () => {
    if (!model || model.rowCount === 0) return;
    const maxPrintRows = Math.min(model.rowCount, 400);
    const tableHtml = `
      <h3 style="margin:0 0 8pt;">${escapeHtml(activeSheetName)}</h3>
      <table style="border-collapse:collapse;width:100%;font-size:9pt;">
        <tbody>
          ${model.rows.slice(0, maxPrintRows).map((row, ri) => `
            <tr style="${ri === 0 ? 'background:#F1F5F9;font-weight:700;' : ''}">
              ${row.map((cell) => `<td style="border:1px solid #CBD5E1;padding:4pt 6pt;text-align:${cell?.type === 'n' ? 'right' : 'left'};">${escapeHtml(cell?.display || '')}</td>`).join('')}
            </tr>
          `).join('')}
        </tbody>
      </table>
    `;
    exportTextToPdf({ title: `${item.name} — ${activeSheetName}`, content: tableHtml, mode: 'html' });
  });

  loadSheet(activeSheetName);

  return () => {
    clearTimeout(filterTimer);
    wb = null;
    model = null;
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

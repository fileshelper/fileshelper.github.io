// ==========================================================================
// FilesHelper — Full-Page File Viewer
// Every file opens as its own page (history entry "#view=<id>") instead of a
// popup sheet: images (zoom / swipe), video & audio (YouTube-style page with
// "Up next"), PDF (lazy pages), text/code (view + edit), ZIP and other files.
// ==========================================================================

import {
  t, getLang, formatBytes, formatDate, getFileCategory, isEditableText,
  escapeHtml, getExtension, splitFilename
} from './i18n.js';
import { Icons, categoryIcon } from './icons.js';
import * as Storage from './storage.js';
import * as Thumbnails from './thumbnails.js';
import { parseZip, extractZipEntry } from './zip.js';
import { renderMarkdownSafe } from './tools.js';
import { showToast, openConfirmSheet } from './ui.js';
import * as Hist from './nav-history.js';
import { isInEdgeZone } from './gestures.js';
import { exportTextToPdf } from './export-pdf.js';
import { openQrSheet } from './qr-tools.js';
import { mountDocxViewer, mountXlsxViewer, mountEpubViewer } from './office-viewer.js';
import { openOcrSheet, runOcrLayoutOnImage, runOcrLayoutOnPdfPage, renderLiveTextOverlay } from './ocr.js';
import * as SearchEngine from './search-engine.js';
import { openPdfPageEditorSheet } from './pdf-studio.js';
import { openMediaToolsSheet } from './media-tools.js';

const L = (vi, en) => (getLang() === 'vi' ? vi : en);
const SPEEDS = [1, 1.25, 1.5, 2, 0.75];

let ctx = null;        // callbacks provided by app.js
let root = null;       // #viewer-root element
let current = null;    // { item, siblings, kind, cleanups, dirty, extraSub, keyNav }
let pushed = false;    // true when we pushed the history entry ourselves
let session = 0;       // bumps on every mount/teardown to drop stale async work
let savedThemeColor = null;
let pendingBackPop = 0; // timestamp guard against stale popstate after closeViewer()

// ==========================================================================
// Public API
// ==========================================================================

export function initViewer(context) {
  ctx = context;
  window.addEventListener('popstate', handlePopState);
}

export function isViewerOpen() {
  return current !== null;
}

export function openViewer(item, { siblings = null, edit = false } = {}) {
  if (!ctx || !item || item.type !== 'file') return;
  const list = siblings && siblings.length ? siblings : (current?.siblings || ctx.getSiblingIds(item));
  if (current) {
    Hist.replace({ fhViewer: true }, viewHash(item.id));
  } else {
    Hist.push({ fhViewer: true }, viewHash(item.id));
    pushed = true;
  }
  mount(item, { siblings: list, edit });
}

/** Re-open the viewer after a reload when the URL still has #view=<id>. */
export function restoreFromLocation() {
  const id = parseHash();
  if (!id) return false;
  const item = ctx.getItem(id);
  if (!item || item.trashed || item.type !== 'file') {
    Hist.replace({ fhRoute: true }, baseUrl());
    return false;
  }
  Hist.replace({ fhViewer: true }, viewHash(id));
  pushed = false;
  mount(item, { siblings: ctx.getSiblingIds(item), edit: false });
  return true;
}

export function closeViewer() {
  if (!current) return;
  if (current.dirty) {
    confirmDiscard().then((ok) => {
      if (ok && current) {
        current.dirty = false;
        closeViewer();
      }
    });
    return;
  }
  const shouldPop = pushed && history.state && history.state.fhViewer;
  pushed = false;
  // Always tear down DOM & release `.app-shell.inert` synchronously in 0ms so
  // an invisible viewer overlay can NEVER freeze the app on iOS Safari!
  teardown();
  if (shouldPop) {
    pendingBackPop = Date.now() + 400;
    history.back();
  } else if (parseHash()) {
    Hist.replace({ fhRoute: true }, baseUrl());
  }
}

/** Called after every data refresh so renames / trash / stars show up live. */
export function syncViewer() {
  if (!current) return;
  const fresh = ctx.getItem(current.item.id);
  if (!fresh || fresh.trashed) {
    current.dirty = false;
    closeViewer();
    return;
  }
  if (fresh !== current.item) {
    current.item = fresh;
    updateChrome();
  }
}

// ==========================================================================
// Routing helpers
// ==========================================================================

function viewHash(id) {
  return `#view=${encodeURIComponent(id)}`;
}

function parseHash() {
  const m = /^#view=([^&]+)/.exec(window.location.hash || '');
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return null;
  }
}

// URL of the app screen underneath the viewer (e.g. "#f=<folderId>")
function baseUrl() {
  const routeHash = typeof ctx?.getRouteHash === 'function' ? ctx.getRouteHash() : '';
  return window.location.pathname + window.location.search + routeHash;
}

function handlePopState(event) {
  const id = parseHash();
  if (!id) {
    // Ignore stale empty popstate emitted by our own closeViewer() -> history.back()
    if (Date.now() < pendingBackPop) {
      pendingBackPop = 0;
      if (current) {
        Hist.push({ fhViewer: true }, viewHash(current.item.id));
        pushed = true;
      }
      return;
    }
    if (!current) return;
    if (current.dirty) {
      // Back gesture with unsaved edits: stay on the page and ask first
      Hist.push({ fhViewer: true }, viewHash(current.item.id));
      pushed = true;
      confirmDiscard().then((ok) => {
        if (ok && current) {
          current.dirty = false;
          closeViewer();
        }
      });
      return;
    }
    teardown();
    return;
  }
  const item = ctx.getItem(id);
  if (!item || item.trashed || item.type !== 'file') {
    Hist.replace({ fhRoute: true }, baseUrl());
    teardown();
    return;
  }
  if (event.state && event.state.fhViewer) pushed = true;
  if (!current || current.item.id !== id) {
    mount(item, { siblings: current?.siblings || ctx.getSiblingIds(item), edit: false });
  }
}

function confirmDiscard() {
  return openConfirmSheet({
    title: L('Bỏ thay đổi?', 'Discard changes?'),
    message: L('Nội dung bạn vừa sửa chưa được lưu.', 'Your edits have not been saved.'),
    confirmText: L('Bỏ thay đổi', 'Discard'),
    danger: true,
  });
}

// ==========================================================================
// Page lifecycle
// ==========================================================================

function ensureRoot() {
  // If a previous page is still fading out, remove it immediately so the next
  // open is not blocked behind an exit animation.
  if (!root) {
    document.querySelectorAll('.viewer-page').forEach((el) => el.remove());
  }
  if (root) {
    root.classList.remove('viewer-out');
    return root;
  }
  root = document.createElement('div');
  root.id = 'viewer-root';
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-modal', 'true');
  document.body.appendChild(root);
  document.documentElement.classList.add('viewer-open');
  const shell = document.querySelector('.app-shell');
  if (shell) shell.inert = true;
  document.addEventListener('keydown', onKeyDown);
  return root;
}

function runCleanups() {
  if (!current) return;
  const fns = current.cleanups.splice(0);
  for (const fn of fns) {
    try { fn(); } catch {}
  }
}

function teardown() {
  session++;
  runCleanups();
  current = null;
  const el = root;
  root = null;
  document.documentElement.classList.remove('viewer-open');
  const shell = document.querySelector('.app-shell');
  if (shell) shell.inert = false;
  document.removeEventListener('keydown', onKeyDown);
  setThemeColor(null);
  Thumbnails.setThumbQueuePaused(false);
  // Remove immediately — delayed exit animation was making the *next* open wait
  if (el) el.remove();
  // Clear any orphaned viewer pages (race between close + open)
  document.querySelectorAll('.viewer-page').forEach((node) => node.remove());
}

function trackUrl(url) {
  current?.cleanups.push(() => URL.revokeObjectURL(url));
  return url;
}

function setThemeColor(color) {
  const meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) return;
  if (savedThemeColor === null) savedThemeColor = meta.getAttribute('content') || '#F3F5F9';
  meta.setAttribute('content', color || savedThemeColor);
}

function resolveKind(item) {
  const cat = getFileCategory(item);
  const ext = getExtension(item.name);
  if (ext === 'zip') return 'zip';
  if (ext === 'docx') return 'docx';
  if (['xlsx', 'xls', 'xlsm', 'xlsb', 'ods'].includes(ext)) return 'xlsx';
  if (ext === 'epub') return 'epub';
  if (cat === 'image' || cat === 'video' || cat === 'audio' || cat === 'pdf') return cat;
  if (isEditableText(item)) return 'text';
  return 'other';
}

function subtitle(item) {
  const base = `${formatBytes(item.size)} • ${formatDate(item.updatedAt)}`;
  return current?.extraSub ? `${base} • ${current.extraSub}` : base;
}

function updateChrome() {
  if (!root || !current) return;
  const nameEl = root.querySelector('#vw-name');
  const subEl = root.querySelector('#vw-sub');
  if (nameEl) nameEl.textContent = current.item.name;
  if (subEl) subEl.textContent = subtitle(current.item);
  root.querySelectorAll('[data-live-name]').forEach((el) => {
    el.textContent = current.item.name;
  });
  const starBtn = root.querySelector('[data-act="star"]');
  if (starBtn) {
    starBtn.classList.toggle('on', Boolean(current.item.starred));
    starBtn.innerHTML = starChipInner(current.item);
  }
}

function loadingHtml(label = '') {
  return `
    <div class="viewer-loading">
      <span class="spinner"></span>
      <span>${escapeHtml(label || L('Đang mở tệp…', 'Opening file…'))}</span>
    </div>
  `;
}

async function mount(item, { siblings, edit }) {
  runCleanups();
  ensureRoot();
  const my = ++session;
  const kind = resolveKind(item);
  current = { item, siblings: siblings || [], kind, cleanups: [], dirty: false, extraSub: '', keyNav: null };

  // Instant paint — no forced reflow / opacity-0 enter delay (that made open feel slow)
  root.className = `viewer-page kind-${kind}`;
  root.classList.remove('viewer-out', 'viewer-in');
  root.scrollTop = 0;
  setThemeColor(kind === 'image' ? '#000000' : null);
  root.innerHTML = `
    ${renderBar(item, kind)}
    <div class="viewer-body" id="vw-body">${loadingHtml()}</div>
  `;
  bindBar();

  // Give IndexedDB / decoder exclusive priority while opening the file
  Thumbnails.setThumbQueuePaused(true);

  let blob = null;
  let readErr = null;
  try {
    blob = await Storage.getBlob(item);
  } catch (err) {
    readErr = err;
  }
  if (my !== session) return;
  if (!blob) {
    Thumbnails.setThumbQueuePaused(false);
    renderReadError(readErr);
    return;
  }

  const body = root.querySelector('#vw-body');
  try {
    if (kind === 'image') renderImage(body, blob, my);
    else if (kind === 'video' || kind === 'audio') {
      Thumbnails.setThumbQueuePaused(false);
      renderTimeMedia(body, blob, kind, my);
    } else if (kind === 'pdf') {
      Thumbnails.setThumbQueuePaused(false);
      renderPdf(body, blob, my);
    } else if (kind === 'text') {
      Thumbnails.setThumbQueuePaused(false);
      await renderText(body, blob, my, edit);
    } else if (kind === 'zip') {
      Thumbnails.setThumbQueuePaused(false);
      await renderZip(body, blob, my);
    } else if (kind === 'docx') {
      Thumbnails.setThumbQueuePaused(false);
      const cleanup = await mountDocxViewer(body, blob, item);
      if (my === session && typeof cleanup === 'function') current.cleanups.push(cleanup);
    } else if (kind === 'xlsx') {
      Thumbnails.setThumbQueuePaused(false);
      const cleanup = await mountXlsxViewer(body, blob, item, { onSaved: () => ctx.refresh() });
      if (my === session && typeof cleanup === 'function') current.cleanups.push(cleanup);
    } else if (kind === 'epub') {
      Thumbnails.setThumbQueuePaused(false);
      const cleanup = await mountEpubViewer(body, blob, item);
      if (my === session && typeof cleanup === 'function') current.cleanups.push(cleanup);
    } else {
      Thumbnails.setThumbQueuePaused(false);
      renderOther(body);
    }
  } catch (err) {
    Thumbnails.setThumbQueuePaused(false);
    if (my === session) renderReadError(err);
  }
}

function onKeyDown(e) {
  if (!current) return;
  if (document.documentElement.classList.contains('app-locked')) return;
  if (document.querySelector('.sheet-backdrop.open')) return;
  const tag = (e.target && e.target.tagName) || '';
  if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT') return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeViewer();
  } else if (current.keyNav && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
    e.preventDefault();
    current.keyNav(e.key === 'ArrowRight' ? 1 : -1);
  }
}

// ==========================================================================
// Top bar
// ==========================================================================

function renderBar(item, kind) {
  return `
    <header class="viewer-bar">
      <button type="button" class="vbar-btn" id="vw-back" aria-label="${escapeHtml(t('back'))}">${Icons.chevronLeft(24)}</button>
      <div class="vbar-title">
        <div class="vbar-name" id="vw-name">${escapeHtml(item.name)}</div>
        <div class="vbar-sub" id="vw-sub">${escapeHtml(subtitle(item))}</div>
      </div>
      <div class="vbar-actions">
        ${kind === 'text' ? `<button type="button" class="vbar-pill" id="vw-save" hidden>${escapeHtml(t('save'))}</button>` : ''}
        ${kind === 'zip' ? `<button type="button" class="vbar-pill" id="vw-extract-all" hidden>${escapeHtml(L('Giải nén hết', 'Extract all'))}</button>` : ''}
        ${kind === 'image' ? `<button type="button" class="vbar-btn" id="vw-img-edit" aria-label="${escapeHtml(L('Studio Ảnh Pro', 'Image Studio Pro'))}" title="${escapeHtml(L('Chỉnh sửa ảnh chuyên nghiệp', 'Edit in Image Studio Pro'))}">${Icons.sliders(19)}</button><button type="button" class="vbar-btn" id="vw-ocr" aria-label="Live Text OCR" title="${escapeHtml(L('Chọn chữ trực tiếp trên ảnh (Live Text)', 'Live Text OCR on image'))}">${Icons.scanText(19)}</button>` : ''}
        <button type="button" class="vbar-btn" id="vw-share" aria-label="${escapeHtml(t('actShare'))}">${Icons.share(20)}</button>
        <button type="button" class="vbar-btn" id="vw-more" aria-label="${escapeHtml(L('Thêm thao tác', 'More actions'))}">${Icons.more(20)}</button>
      </div>
    </header>
  `;
}

function bindBar() {
  root.querySelector('#vw-back').addEventListener('click', closeViewer);
  root.querySelector('#vw-img-edit')?.addEventListener('click', async () => {
    if (!current) return;
    const mod = await import('./image-studio.js');
    mod.openImageStudio(current.item, { onSaved: () => ctx.refresh() });
  });
  root.querySelector('#vw-ocr')?.addEventListener('click', () => {
    if (!current) return;
    if (typeof current.toggleLiveText === 'function') {
      current.toggleLiveText();
    } else {
      openOcrSheet(current.item, { onIndexed: () => ctx.refresh() });
    }
  });
  root.querySelector('#vw-share').addEventListener('click', () => current && ctx.share([current.item]));
  root.querySelector('#vw-more').addEventListener('click', () => current && ctx.openActions(current.item));
}

function starChipInner(item) {
  return `${Icons.star(16, Boolean(item.starred))}<span>${escapeHtml(item.starred ? L('Đã gắn sao', 'Starred') : L('Gắn sao', 'Star'))}</span>`;
}

// ==========================================================================
// Error states
// ==========================================================================

function renderReadError(err) {
  const body = root?.querySelector('#vw-body');
  if (!body || !current) return;
  const detail = err ? `${err.name || 'Error'}: ${err.message || err}` : '';
  body.innerHTML = `
    <div class="viewer-state">
      <div class="viewer-state-icon warn">${Icons.info(30)}</div>
      <h2>${escapeHtml(L('Không đọc được dữ liệu tệp', 'Could not read file data'))}</h2>
      <p>${escapeHtml(L(
        'Thông tin tệp vẫn còn nhưng nội dung không đọc được từ bộ nhớ của trình duyệt. Hãy thử lại. Nếu vẫn lỗi, có thể iOS đã dọn dữ liệu khi máy thiếu dung lượng hoặc lần nhập trước bị gián đoạn. Khi đó hãy xóa mục này và nhập lại tệp gốc.',
        'The file entry exists but its content could not be read from browser storage. Try again. If it still fails, iOS may have purged the data under storage pressure or the earlier import was interrupted. In that case move this item to Trash and import the original again.'
      ))}</p>
      ${detail ? `<code>${escapeHtml(detail)}</code>` : ''}
      <div class="viewer-state-actions">
        <button type="button" class="pill-btn solid" id="vw-retry">${Icons.restore(15)} ${escapeHtml(L('Thử lại', 'Retry'))}</button>
        <button type="button" class="pill-btn danger" id="vw-trash">${Icons.trash(15)} ${escapeHtml(t('actTrash'))}</button>
      </div>
    </div>
  `;
  body.querySelector('#vw-retry').addEventListener('click', () => {
    if (current) mount(current.item, { siblings: current.siblings, edit: false });
  });
  body.querySelector('#vw-trash').addEventListener('click', () => current && ctx.trash(current.item));
}

function renderPlaybackError(host, kind) {
  if (!host || host.querySelector('.player-error')) return;
  const box = document.createElement('div');
  box.className = 'player-error';
  box.innerHTML = `
    <div>${escapeHtml(kind === 'image'
      ? L('Không hiển thị được ảnh này (định dạng chưa hỗ trợ hoặc dữ liệu hỏng).', 'This image cannot be displayed (unsupported format or damaged data).')
      : L('Không phát được tệp này trên thiết bị (định dạng, codec chưa hỗ trợ hoặc dữ liệu hỏng).', 'This file cannot be played here (unsupported format/codec or damaged data).'))}</div>
    <div class="viewer-state-actions">
      <button type="button" class="pill-btn" data-err="retry">${escapeHtml(L('Thử lại', 'Retry'))}</button>
      <button type="button" class="pill-btn solid" data-err="share">${escapeHtml(L('Mở bằng ứng dụng khác', 'Open in another app'))}</button>
    </div>
  `;
  host.appendChild(box);
  box.querySelector('[data-err="retry"]').addEventListener('click', () => {
    if (current) mount(current.item, { siblings: current.siblings, edit: false });
  });
  box.querySelector('[data-err="share"]').addEventListener('click', () => current && ctx.share([current.item]));
}

// ==========================================================================
// Image page: iPhone Photos-grade 3-slide preloaded carousel
// Full-screen, 1:1 horizontal swipe with live neighbor slides, flick velocity,
// interruptible spring snap, pinch / double-tap zoom, swipe down to close
// ==========================================================================

const SLIDE_GAP = 20; // px black gutter between adjacent photos (like iOS Photos)

function renderImage(body, initialBlob, my) {
  const startItem = current.item;
  const imageIds = current.siblings.filter((id) => {
    const it = ctx.getItem(id);
    return it && !it.trashed && it.type === 'file' && getFileCategory(it) === 'image';
  });
  if (!imageIds.includes(startItem.id)) imageIds.unshift(startItem.id);
  let idx = imageIds.indexOf(startItem.id);

  // Per-session LRU object-URL cache (only keeps [idx-1, idx, idx+1] to protect iPhone RAM)
  const urlCache = new Map();
  const loadingPromises = new Map();
  let neighborTimer = null;

  const initialUrl = URL.createObjectURL(initialBlob);
  urlCache.set(startItem.id, initialUrl);

  current.cleanups.push(() => {
    clearTimeout(neighborTimer);
    urlCache.forEach((u) => URL.revokeObjectURL(u));
    urlCache.clear();
    loadingPromises.clear();
  });

  function evictFarUrls() {
    const keep = new Set();
    for (let d = -1; d <= 1; d++) {
      const id = imageIds[idx + d];
      if (id) keep.add(id);
    }
    for (const [id, url] of urlCache.entries()) {
      if (!keep.has(id)) {
        URL.revokeObjectURL(url);
        urlCache.delete(id);
      }
    }
  }

  function fetchImageUrl(id) {
    if (urlCache.has(id)) return Promise.resolve(urlCache.get(id));
    if (loadingPromises.has(id)) return loadingPromises.get(id);
    const it = ctx.getItem(id);
    if (!it) return Promise.resolve(null);
    const p = Storage.getBlob(it)
      .then((blob) => {
        if (!blob || my !== session) return null;
        const url = URL.createObjectURL(blob);
        urlCache.set(id, url);
        return url;
      })
      .catch(() => null)
      .finally(() => loadingPromises.delete(id));
    loadingPromises.set(id, p);
    return p;
  }

  body.innerHTML = `
    <div class="img-stage" id="vw-stage">
      <div class="img-track" id="vw-track">
        <div class="img-slide" data-role="prev"><div class="img-zoom-box"></div></div>
        <div class="img-slide" data-role="curr"><div class="img-zoom-box"></div></div>
        <div class="img-slide" data-role="next"><div class="img-zoom-box"></div></div>
      </div>
      ${imageIds.length > 1 ? `
        <button type="button" class="img-nav prev" data-nav="-1" aria-label="Previous">${Icons.chevronLeft(22)}</button>
        <button type="button" class="img-nav next" data-nav="1" aria-label="Next">${Icons.chevronRight(22)}</button>
        <div class="img-counter" id="vw-counter">${idx + 1} / ${imageIds.length}</div>
      ` : ''}
    </div>
  `;

  const stage = body.querySelector('#vw-stage');
  const track = body.querySelector('#vw-track');
  const btnPrev = body.querySelector('.img-nav.prev');
  const btnNext = body.querySelector('.img-nav.next');
  const counterEl = body.querySelector('#vw-counter');

  let prevSlide = track.querySelector('[data-role="prev"]');
  let currSlide = track.querySelector('[data-role="curr"]');
  let nextSlide = track.querySelector('[data-role="next"]');

  const getStride = () => (stage.clientWidth || window.innerWidth) + SLIDE_GAP;

  function positionSlides() {
    const stride = getStride();
    prevSlide.style.transform = `translate3d(${-stride}px, 0, 0)`;
    currSlide.style.transform = 'translate3d(0px, 0, 0)';
    nextSlide.style.transform = `translate3d(${stride}px, 0, 0)`;
  }

  function loadFullIntoSlide(slideEl, imageId, onLoaded = null) {
    const box = slideEl.querySelector('.img-zoom-box');
    const imgEl = box?.querySelector('.img-full');
    if (!imgEl || slideEl.dataset.imageId !== imageId || imgEl.dataset.fullBound === '1') {
      if (imgEl?.classList.contains('loaded') && onLoaded) onLoaded();
      return;
    }
    imgEl.dataset.fullBound = '1';

    const attachSrc = (url) => {
      if (my !== session || slideEl.dataset.imageId !== imageId) return;
      if (!url) {
        if (slideEl === currSlide) renderPlaybackError(slideEl, 'image');
        return;
      }
      let finished = false;
      const markReady = () => {
        if (finished || my !== session || slideEl.dataset.imageId !== imageId) return;
        finished = true;
        imgEl.classList.add('loaded');
        box.querySelectorAll('.img-placeholder, .viewer-loading').forEach((el) => el.remove());
        if (onLoaded) onLoaded();
      };
      // Always bind load listener BEFORE setting src — never rely solely on img.decode(),
      // which can reject on iOS Safari under memory pressure and leave blurry thumbnails stuck!
      imgEl.addEventListener('load', markReady, { once: true });
      imgEl.addEventListener('error', () => {
        if (my === session && slideEl === currSlide) renderPlaybackError(slideEl, 'image');
      }, { once: true });
      imgEl.decoding = slideEl === currSlide ? 'sync' : 'async';
      imgEl.src = url;
      if (imgEl.complete && imgEl.naturalWidth > 0) {
        markReady();
      }
    };

    const cached = urlCache.get(imageId);
    if (cached) attachSrc(cached);
    else fetchImageUrl(imageId).then(attachSrc);
  }

  function populateSlide(slideEl, imageId, { deferFull = false, onLoaded = null } = {}) {
    const box = slideEl.querySelector('.img-zoom-box');
    if (!imageId) {
      slideEl.dataset.imageId = '';
      box.innerHTML = '';
      box.style.transition = 'none';
      box.style.transform = 'translate3d(0, 0, 0) scale(1)';
      return;
    }
    if (slideEl.dataset.imageId === imageId && box.querySelector('.img-full')) {
      if (!deferFull) loadFullIntoSlide(slideEl, imageId, onLoaded);
      return;
    }
    slideEl.dataset.imageId = imageId;
    box.style.transition = 'none';
    box.style.transform = 'translate3d(0, 0, 0) scale(1)';

    const it = ctx.getItem(imageId);
    const thumb = it ? Thumbnails.getCachedThumbSync(it) : null;
    const cachedUrl = urlCache.get(imageId);

    box.innerHTML = `
      ${!cachedUrl && thumb?.url ? `<img class="img-placeholder" src="${thumb.url}" alt="" draggable="false" />` : ''}
      ${!cachedUrl && !thumb?.url && !deferFull ? `<div class="viewer-loading"><span class="spinner"></span></div>` : ''}
      <img class="img-full ${cachedUrl ? 'loaded' : ''}" alt="${escapeHtml(it?.name || '')}" draggable="false" />
    `;

    if (!deferFull || cachedUrl) {
      loadFullIntoSlide(slideEl, imageId, onLoaded);
    }
  }

  function updateNavChrome() {
    const it = ctx.getItem(imageIds[idx]);
    if (it && current) {
      current.item = it;
      current.extraSub = '';
      Hist.replace({ fhViewer: true }, viewHash(it.id));
      updateChrome();
    }
    if (counterEl) counterEl.textContent = `${idx + 1} / ${imageIds.length}`;
    if (btnPrev) btnPrev.disabled = idx <= 0;
    if (btnNext) btnNext.disabled = idx >= imageIds.length - 1;
  }

  // Defer neighbor full-res loading until AFTER current photo finishes painting
  // so opening & swiping never stall IndexedDB or exhaust iPhone GPU memory!
  function scheduleNeighbors() {
    clearTimeout(neighborTimer);
    evictFarUrls();
    neighborTimer = setTimeout(() => {
      if (my !== session) return;
      const nextId = imageIds[idx + 1];
      const prevId = imageIds[idx - 1];
      if (nextId) loadFullIntoSlide(nextSlide, nextId);
      if (prevId) loadFullIntoSlide(prevSlide, prevId);
    }, 120);
  }

  // Initial mount: render current photo at full crisp quality FIRST,
  // place instant thumbnails in neighbor slots, then upgrade neighbors gently.
  positionSlides();
  populateSlide(prevSlide, imageIds[idx - 1] || null, { deferFull: true });
  populateSlide(nextSlide, imageIds[idx + 1] || null, { deferFull: true });
  populateSlide(currSlide, imageIds[idx], {
    deferFull: false,
    onLoaded: () => scheduleNeighbors(),
  });
  updateNavChrome();

  // ---- Interactive 60/120fps Touch & Spring Carousel Engine ----
  const pts = new Map();
  let s = 1;
  let tx = 0;
  let ty = 0;
  let start = null;
  let mode = null; // 'pinch' | 'pan' | 'swipe' | 'dismiss'
  let moved = false;
  let dragX = 0;
  let dragY = 0;
  let lastTap = 0;
  let lastTapPos = { x: 0, y: 0 };
  let tapTimer = null;

  // Recent samples for accurate flick velocity (last ~70ms)
  let samples = [];
  let pendingCommit = null; // { step, timer, onEnd }

  const getCurrBox = () => currSlide.querySelector('.img-zoom-box');
  const getCurrImg = () => currSlide.querySelector('.img-full');

  // ---- Direct Live Text OCR overlay on top of the current image ----
  const liveTextCache = new Map(); // `${id}:${updatedAt}` -> { text, lines }
  let liveTextActive = false;
  let liveTextReadable = false;
  let liveTextAbort = null;
  let liveTextHud = null;

  const setOcrBtnActive = (on) => {
    root?.querySelector('#vw-ocr')?.classList.toggle('active', Boolean(on));
  };

  const removeLiveTextHud = () => {
    liveTextHud?.remove();
    liveTextHud = null;
  };

  const removeSlideOverlay = (slideEl = currSlide) => {
    slideEl?.querySelector('.livetext-layer')?.remove();
  };

  const syncImageLiveTextRect = () => {
    if (!liveTextActive) return;
    const it = ctx.getItem(imageIds[idx]);
    if (!it) return;
    const cached = liveTextCache.get(`${it.id}:${it.updatedAt}`);
    if (!cached) return;
    const box = getCurrBox();
    const img = getCurrImg();
    if (!box || !img) return;
    const bw = box.clientWidth || stage.clientWidth || 1;
    const bh = box.clientHeight || stage.clientHeight || 1;
    const nw = img.naturalWidth || bw;
    const nh = img.naturalHeight || bh;
    const ratio = nw / nh;
    let dw = bw;
    let dh = bw / ratio;
    if (dh > bh) {
      dh = bh;
      dw = bh * ratio;
    }
    const left = (bw - dw) / 2;
    const top = (bh - dh) / 2;

    let layer = box.querySelector('.livetext-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'livetext-layer';
      box.appendChild(layer);
    }
    layer.classList.toggle('readable', liveTextReadable);
    layer.style.left = `${left}px`;
    layer.style.top = `${top}px`;
    layer.style.width = `${dw}px`;
    layer.style.height = `${dh}px`;
    renderLiveTextOverlay(layer, cached.lines, dw, dh);
  };

  const renderLiveTextHud = ({ scanning = false, stageText = '', count = 0, fullText = '' } = {}) => {
    removeLiveTextHud();
    const hud = document.createElement('div');
    hud.className = 'livetext-hud';
    if (scanning) {
      hud.innerHTML = `
        <span class="spinner small"></span>
        <span class="livetext-hud-msg">${escapeHtml(stageText || L('Đang quét chữ trên ảnh…', 'Scanning text on image…'))}</span>
        <button type="button" class="livetext-hud-btn danger" data-lt="cancel">${escapeHtml(L('Hủy', 'Cancel'))}</button>
      `;
    } else {
      hud.innerHTML = `
        <span class="livetext-hud-msg">${escapeHtml(count > 0
          ? L(`Chọn chữ trực tiếp (${count} dòng)`, `Select text directly (${count} lines)`)
          : L('Không tìm thấy chữ rõ nét', 'No clear text found'))}</span>
        <div class="livetext-hud-actions">
          ${fullText ? `<button type="button" class="livetext-hud-btn primary" data-lt="copy">${Icons.copy(12)} ${escapeHtml(L('Chép hết', 'Copy all'))}</button>` : ''}
          ${count > 0 ? `<button type="button" class="livetext-hud-btn ${liveTextReadable ? 'active' : ''}" data-lt="readable">${escapeHtml(liveTextReadable ? L('Trong suốt', 'Transparent') : L('Hiện chữ rõ', 'Readable'))}</button>` : ''}
          <button type="button" class="livetext-hud-btn" data-lt="sheet">${escapeHtml(L('Chi tiết', 'Details'))}</button>
          <button type="button" class="livetext-hud-btn" data-lt="close" aria-label="${escapeHtml(t('close'))}">✕</button>
        </div>
      `;
    }
    stage.appendChild(hud);
    liveTextHud = hud;

    hud.querySelector('[data-lt="cancel"]')?.addEventListener('click', () => disableLiveText());
    hud.querySelector('[data-lt="close"]')?.addEventListener('click', () => disableLiveText());
    hud.querySelector('[data-lt="readable"]')?.addEventListener('click', () => {
      liveTextReadable = !liveTextReadable;
      syncImageLiveTextRect();
      renderLiveTextHud({ scanning: false, count, fullText });
    });
    hud.querySelector('[data-lt="copy"]')?.addEventListener('click', async () => {
      if (!fullText) return;
      try {
        await navigator.clipboard.writeText(fullText);
        showToast(L('Đã sao chép toàn bộ chữ OCR', 'Copied all OCR text'), 'success');
      } catch {
        showToast(L('Không thể tự sao chép, hãy chọn trực tiếp trên ảnh', 'Could not copy automatically'), 'error');
      }
    });
    hud.querySelector('[data-lt="sheet"]')?.addEventListener('click', () => {
      const it = ctx.getItem(imageIds[idx]);
      if (it) openOcrSheet(it, { onIndexed: () => ctx.refresh() });
    });
  };

  const disableLiveText = () => {
    liveTextAbort?.abort();
    liveTextAbort = null;
    liveTextActive = false;
    setOcrBtnActive(false);
    removeSlideOverlay(prevSlide);
    removeSlideOverlay(currSlide);
    removeSlideOverlay(nextSlide);
    removeLiveTextHud();
  };

  const toggleImageLiveText = async () => {
    if (liveTextActive) {
      disableLiveText();
      return;
    }
    const it = ctx.getItem(imageIds[idx]);
    if (!it) return;

    liveTextActive = true;
    setOcrBtnActive(true);
    root?.classList.remove('chrome-hidden');

    const cacheKey = `${it.id}:${it.updatedAt}`;
    if (liveTextCache.has(cacheKey)) {
      const cached = liveTextCache.get(cacheKey);
      syncImageLiveTextRect();
      renderLiveTextHud({ scanning: false, count: cached.lines.length, fullText: cached.text });
      return;
    }

    liveTextAbort = new AbortController();
    renderLiveTextHud({ scanning: true, stageText: L('Đang chuẩn bị quét chữ…', 'Preparing OCR…') });

    try {
      const imgBlob = await Storage.getBlob(it);
      if (!imgBlob || my !== session || !liveTextActive) return;
      const res = await runOcrLayoutOnImage(imgBlob, {
        lang: 'vie+eng',
        signal: liveTextAbort.signal,
        onProgress: ({ stage: stText }) => {
          const msgEl = liveTextHud?.querySelector('.livetext-hud-msg');
          if (msgEl && stText) msgEl.textContent = stText;
        },
      });
      if (my !== session || !liveTextActive || imageIds[idx] !== it.id) return;

      if (liveTextCache.size >= 6) {
        const oldest = liveTextCache.keys().next().value;
        liveTextCache.delete(oldest);
      }
      liveTextCache.set(cacheKey, { text: res.text, lines: res.lines });
      syncImageLiveTextRect();
      renderLiveTextHud({ scanning: false, count: res.lines.length, fullText: res.text });

      // Automatically push to Deep Search index in background
      if (res.text) {
        SearchEngine.addOcrTextToIndex(it, res.text).catch(() => {});
      }
    } catch (err) {
      if (err?.name !== 'AbortError' && my === session) {
        showToast(err?.message || L('Không thể nhận dạng chữ trên ảnh', 'Could not recognize text on image'), 'error');
        disableLiveText();
      }
    } finally {
      liveTextAbort = null;
    }
  };

  current.toggleLiveText = toggleImageLiveText;

  const rel = (x, y) => {
    const r = stage.getBoundingClientRect();
    return { x: x - r.left - r.width / 2, y: y - r.top - r.height / 2 };
  };

  const clampZoom = () => {
    const sw = stage.clientWidth;
    const sh = stage.clientHeight;
    const img = getCurrImg();
    const nw = img?.naturalWidth || sw;
    const nh = img?.naturalHeight || sh;
    const ratio = nw / nh;
    let dw = sw;
    let dh = sw / ratio;
    if (dh > sh) {
      dh = sh;
      dw = sh * ratio;
    }
    const mx = Math.max(0, (dw * s - sw) / 2);
    const myBounds = Math.max(0, (dh * s - sh) / 2);
    tx = Math.min(mx, Math.max(-mx, tx));
    ty = Math.min(myBounds, Math.max(-myBounds, ty));
  };

  const applyZoom = (animate) => {
    const box = getCurrBox();
    if (!box) return;
    box.style.transition = animate ? 'transform 280ms cubic-bezier(0.25, 0.9, 0.2, 1)' : 'none';
    box.style.borderRadius = '';
    box.style.opacity = '';
    box.style.transform = `translate3d(${tx}px, ${ty}px, 0) scale(${s})`;
  };

  const resetZoom = (animate = true) => {
    s = 1;
    tx = 0;
    ty = 0;
    stage.style.removeProperty('--dim');
    applyZoom(animate);
  };

  const zoomAt = (target, cx, cy) => {
    const ns = Math.min(5, Math.max(1, target));
    const px = (cx - tx) / s;
    const py = (cy - ty) / s;
    tx = cx - px * ns;
    ty = cy - py * ns;
    s = ns;
    if (s <= 1.001) {
      s = 1;
      tx = 0;
      ty = 0;
    }
    clampZoom();
  };

  const setTrackX = (x, durMs = 0) => {
    // iOS Photos-like decelerate curve (spring-ish, no bounce)
    track.style.transition = durMs > 0
      ? `transform ${durMs}ms cubic-bezier(0.25, 0.9, 0.2, 1)`
      : 'none';
    track.style.transform = `translate3d(${x}px, 0, 0)`;
  };

  // Recycle DOM slides in-place after sliding to prev/next — ZERO flicker!
  function finalizeShift(step) {
    if (pendingCommit) {
      clearTimeout(pendingCommit.timer);
      track.removeEventListener('transitionend', pendingCommit.onEnd);
      pendingCommit = null;
    }
    setTrackX(0, 0);

    if (step === 1 && idx < imageIds.length - 1) {
      idx += 1;
      const recycled = prevSlide;
      prevSlide = currSlide;
      currSlide = nextSlide;
      nextSlide = recycled;
      prevSlide.dataset.role = 'prev';
      currSlide.dataset.role = 'curr';
      nextSlide.dataset.role = 'next';
      positionSlides();
      populateSlide(nextSlide, imageIds[idx + 1] || null, { deferFull: true });
    } else if (step === -1 && idx > 0) {
      idx -= 1;
      const recycled = nextSlide;
      nextSlide = currSlide;
      currSlide = prevSlide;
      prevSlide = recycled;
      prevSlide.dataset.role = 'prev';
      currSlide.dataset.role = 'curr';
      nextSlide.dataset.role = 'next';
      positionSlides();
      populateSlide(prevSlide, imageIds[idx - 1] || null, { deferFull: true });
    }

    s = 1;
    tx = 0;
    ty = 0;
    if (liveTextActive) disableLiveText();
    updateNavChrome();
    // Ensure the newly centered slide is guaranteed full-res, then preload neighbors
    loadFullIntoSlide(currSlide, imageIds[idx], () => scheduleNeighbors());
  }

  function animateToStep(step, velocityPxPerMs = 0) {
    if (pendingCommit) finalizeShift(pendingCommit.step);
    const targetIdx = idx + step;
    if (targetIdx < 0 || targetIdx >= imageIds.length) {
      setTrackX(0, 260);
      return false;
    }
    const stride = getStride();
    const targetX = -step * stride;
    const remaining = Math.max(24, Math.abs(targetX - dragX));
    const speed = Math.max(0.75, Math.abs(velocityPxPerMs));
    const dur = Math.round(Math.max(150, Math.min(280, remaining / speed + 25)));

    const onEnd = (ev) => {
      if (ev.target !== track || ev.propertyName !== 'transform') return;
      finalizeShift(step);
    };
    const timer = setTimeout(() => finalizeShift(step), dur + 50);
    pendingCommit = { step, timer, onEnd };
    track.addEventListener('transitionend', onEnd);
    requestAnimationFrame(() => setTrackX(targetX, dur));
    return true;
  }

  const go = (step) => {
    if (pendingCommit) finalizeShift(pendingCommit.step);
    if (idx + step < 0 || idx + step >= imageIds.length) return false;
    if (s > 1.01) resetZoom(false);
    dragX = 0;
    return animateToStep(step, 1.4);
  };

  btnPrev?.addEventListener('click', () => go(-1));
  btnNext?.addEventListener('click', () => go(1));
  current.keyNav = go;

  const computeVelocity = () => {
    const now = performance.now();
    // Keep last ~100ms of samples for a more stable flick read on 120Hz screens
    while (samples.length > 2 && now - samples[0].t > 100) samples.shift();
    if (samples.length < 2) return { vx: 0, vy: 0 };
    const first = samples[0];
    const last = samples[samples.length - 1];
    const dt = Math.max(6, last.t - first.t);
    return { vx: (last.x - first.x) / dt, vy: (last.y - first.y) / dt };
  };

  const handleTap = (e) => {
    const now = Date.now();
    const p = rel(e.clientX, e.clientY);
    if (now - lastTap < 270 && Math.hypot(p.x - lastTapPos.x, p.y - lastTapPos.y) < 32) {
      clearTimeout(tapTimer);
      lastTap = 0;
      if (s > 1.01) resetZoom(true);
      else {
        zoomAt(2.5, p.x, p.y);
        applyZoom(true);
      }
      return;
    }
    lastTap = now;
    lastTapPos = p;
    clearTimeout(tapTimer);
    tapTimer = setTimeout(() => root?.classList.toggle('chrome-hidden'), 260);
  };

  const onDown = (e) => {
    if (e.target.closest('button, .player-error, .livetext-hud')) return;
    if (liveTextActive && e.target.closest('.livetext-layer')) return;
    if (isInEdgeZone(e.clientX)) return;

    // Allow rapid consecutive flicks by immediately finishing any in-flight snap
    if (pendingCommit) finalizeShift(pendingCommit.step);

    try { stage.setPointerCapture(e.pointerId); } catch {}
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      setTrackX(0, 0);
      start = {
        dist: Math.hypot(a.x - b.x, a.y - b.y) || 1,
        s, tx, ty,
        mid: rel((a.x + b.x) / 2, (a.y + b.y) / 2),
      };
      mode = 'pinch';
      moved = true;
    } else if (pts.size === 1) {
      start = { x: e.clientX, y: e.clientY, tx, ty };
      samples = [{ x: e.clientX, y: e.clientY, t: performance.now() }];
      mode = null;
      moved = false;
      dragX = 0;
      dragY = 0;
    }
  };

  const onMove = (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (mode === 'pinch' && pts.size >= 2) {
      const [a, b] = [...pts.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const mid = rel((a.x + b.x) / 2, (a.y + b.y) / 2);
      const ns = Math.min(5, Math.max(1, start.s * (d / start.dist)));
      const px = (start.mid.x - start.tx) / start.s;
      const py = (start.mid.y - start.ty) / start.s;
      s = ns;
      tx = mid.x - px * ns;
      ty = mid.y - py * ns;
      clampZoom();
      applyZoom(false);
      return;
    }

    if (pts.size !== 1 || !start || start.x === undefined) return;
    const dx = e.clientX - start.x;
    const dy = e.clientY - start.y;
    samples.push({ x: e.clientX, y: e.clientY, t: performance.now() });
    if (samples.length > 8) samples.shift();

    if (!moved && Math.hypot(dx, dy) > 5) {
      moved = true;
      if (s > 1.01) {
        mode = 'pan';
      } else if (Math.abs(dx) >= Math.abs(dy) * 0.72) {
        // Prefer horizontal gallery swipe (iOS Photos bias)
        mode = 'swipe';
      } else if (dy > 0) {
        mode = 'dismiss';
      }
    }

    if (mode === 'pan') {
      tx = start.tx + dx;
      ty = start.ty + dy;
      clampZoom();
      applyZoom(false);
    } else if (mode === 'swipe') {
      const atStart = idx === 0 && dx > 0;
      const atEnd = idx === imageIds.length - 1 && dx < 0;
      // Progressive rubber-band (stronger near edge, softer as you pull further)
      if (atStart || atEnd) {
        const abs = Math.abs(dx);
        const damped = abs < 80 ? dx * 0.35 : Math.sign(dx) * (28 + Math.pow(abs - 80, 0.82) * 0.22);
        dragX = damped;
      } else {
        dragX = dx;
      }
      setTrackX(dragX, 0);
    } else if (mode === 'dismiss') {
      dragY = Math.max(0, dy);
      const progress = Math.min(1, dragY / 280);
      const box = getCurrBox();
      if (box) {
        box.style.transition = 'none';
        // Scale + slight rounded "pull away" feel
        box.style.transform = `translate3d(0, ${dragY}px, 0) scale(${1 - progress * 0.12})`;
        box.style.borderRadius = `${progress * 18}px`;
      }
      stage.style.setProperty('--dim', String(Math.max(0.18, 1 - dragY / 380)));
    }
  };

  const onUp = (e) => {
    if (!pts.has(e.pointerId)) return;
    pts.delete(e.pointerId);

    if (mode === 'pinch') {
      if (pts.size === 1) {
        const [p] = [...pts.values()];
        start = { x: p.x, y: p.y, tx, ty };
        mode = s > 1.01 ? 'pan' : null;
      } else if (pts.size === 0) {
        if (s < 1.02) resetZoom(true);
        else {
          clampZoom();
          applyZoom(true);
        }
        mode = null;
        start = null;
      }
      return;
    }
    if (pts.size > 0) return;

    const { vx, vy } = computeVelocity();

    if (e.type !== 'pointercancel') {
      if (mode === 'swipe') {
        const stride = getStride();
        // Easier commit: shorter distance OR modest flick velocity
        const goNext = idx < imageIds.length - 1 && (dragX < -stride * 0.18 || (vx < -0.28 && dragX < -14));
        const goPrev = idx > 0 && (dragX > stride * 0.18 || (vx > 0.28 && dragX > 14));
        if (goNext) {
          animateToStep(1, vx);
        } else if (goPrev) {
          animateToStep(-1, vx);
        } else {
          setTrackX(0, 280);
        }
      } else if (mode === 'dismiss') {
        if (dragY > 90 || (vy > 0.42 && dragY > 28)) {
          // Animate dim out briefly before close
          stage.style.setProperty('--dim', '0');
          const box = getCurrBox();
          if (box) {
            box.style.transition = 'transform 220ms cubic-bezier(0.25, 0.9, 0.2, 1), opacity 200ms ease';
            box.style.transform = `translate3d(0, ${Math.max(dragY, 160)}px, 0) scale(0.88)`;
            box.style.opacity = '0';
          }
          setTimeout(() => closeViewer(), 180);
        } else {
          const box = getCurrBox();
          if (box) box.style.borderRadius = '';
          resetZoom(true);
        }
      } else if (!moved) {
        handleTap(e);
      }
    } else if (mode === 'swipe') {
      setTrackX(0, 240);
    } else if (mode === 'dismiss') {
      resetZoom(true);
    }

    mode = null;
    start = null;
    dragX = 0;
    dragY = 0;
  };

  const preventGesture = (e) => e.preventDefault();
  const onResize = () => {
    positionSlides();
    clampZoom();
    applyZoom(false);
    syncImageLiveTextRect();
  };

  stage.addEventListener('pointerdown', onDown);
  stage.addEventListener('pointermove', onMove);
  stage.addEventListener('pointerup', onUp);
  stage.addEventListener('pointercancel', onUp);
  stage.addEventListener('gesturestart', preventGesture);
  window.addEventListener('resize', onResize);

  current.cleanups.push(() => {
    disableLiveText();
    liveTextCache.clear();
    clearTimeout(tapTimer);
    if (pendingCommit) {
      clearTimeout(pendingCommit.timer);
      track.removeEventListener('transitionend', pendingCommit.onEnd);
    }
    stage.removeEventListener('pointerdown', onDown);
    stage.removeEventListener('pointermove', onMove);
    stage.removeEventListener('pointerup', onUp);
    stage.removeEventListener('pointercancel', onUp);
    stage.removeEventListener('gesturestart', preventGesture);
    window.removeEventListener('resize', onResize);
  });
}

// ==========================================================================
// Video / Audio page (YouTube-style: player, title, action chips, Up next)
// Shows ALL other items in the folder (videos + photos + PDFs + docs), with
// clean filter pills and smart fallback to other vault files when needed.
// ==========================================================================

function renderUpNextItem(it) {
  const cat = getFileCategory(it);
  const th = ctx.renderThumb(it, 'yt');
  const typeLabel = {
    video: 'Video',
    audio: L('Âm thanh', 'Audio'),
    image: L('Ảnh', 'Photo'),
    pdf: 'PDF',
    archive: 'ZIP',
    code: L('Văn bản', 'Text'),
    doc: L('Tài liệu', 'Doc'),
    other: L('Tệp', 'File'),
  }[cat] || '';
  return `
    <button type="button" class="upnext-item" data-open-id="${it.id}">
      <span class="upnext-thumb ${cat}" data-thumb-id="${it.id}" data-thumb-kind="yt" ${th.ready ? 'data-thumb-ready="1"' : ''}>${th.html}</span>
      <span class="upnext-body">
        <span class="upnext-name">${escapeHtml(it.name)}</span>
        <span class="upnext-meta">${escapeHtml(typeLabel)} • ${escapeHtml(formatBytes(it.size))} • ${escapeHtml(formatDate(it.updatedAt))}</span>
      </span>
    </button>
  `;
}

function renderTimeMedia(body, blob, kind, my) {
  const item = current.item;
  const isVideo = kind === 'video';

  // Gather sibling files from the active list; if only 1 item was passed, also
  // check the item's parent folder so we never miss neighboring files.
  let siblingPool = current.siblings
    .map((id) => ctx.getItem(id))
    .filter((it) => it && !it.trashed && it.type === 'file');

  if (siblingPool.length <= 1) {
    const folderIds = ctx.getSiblingIds(item);
    siblingPool = folderIds
      .map((id) => ctx.getItem(id))
      .filter((it) => it && !it.trashed && it.type === 'file');
    if (siblingPool.length > 1) {
      current.siblings = folderIds;
    }
  }

  let fromVaultFallback = false;
  if (siblingPool.filter((it) => it.id !== item.id).length === 0 && typeof ctx.getAllFiles === 'function') {
    const vaultFiles = ctx.getAllFiles().filter((it) => it.id !== item.id);
    if (vaultFiles.length > 0) {
      siblingPool = [item, ...vaultFiles];
      fromVaultFallback = true;
    }
  }

  // Order same-kind items right after the current item (YouTube playlist order),
  // followed by all other files (photos, PDFs, docs, archives...) in the folder.
  const sameKindAll = siblingPool.filter((it) => getFileCategory(it) === kind);
  const pos = sameKindAll.findIndex((it) => it.id === item.id);
  const sameKindNext = pos >= 0
    ? [...sameKindAll.slice(pos + 1), ...sameKindAll.slice(0, pos)]
    : sameKindAll.filter((it) => it.id !== item.id);

  const otherFiles = siblingPool.filter((it) => it.id !== item.id && getFileCategory(it) !== kind);
  const allNext = [...sameKindNext, ...otherFiles];

  const thumb = Thumbnails.getCachedThumbSync(item);
  const ratio = thumb?.width > 0 && thumb?.height > 0 ? thumb.width / thumb.height : 16 / 9;

  const showFilterPills = sameKindNext.length > 0 && otherFiles.length > 0;
  const sectionHeading = fromVaultFallback
    ? L('Các mục khác trong kho tệp', 'More in your vault')
    : L('Tiếp theo trong thư mục', 'Up next in this folder');

  body.innerHTML = `
    <div class="video-layout">
      ${isVideo ? `
        <div class="player-wrap ${ratio >= 1 ? 'sticky' : ''}" id="vw-player" style="--ratio:${ratio.toFixed(4)};">
          <video id="vw-media" controls playsinline webkit-playsinline preload="metadata" ${thumb?.url ? `poster="${thumb.url}"` : ''}></video>
        </div>
      ` : `
        <div class="player-wrap audio-cover" id="vw-player">${Icons.audio(56)}</div>
      `}
      <div class="video-info">
        <h1 class="video-title" data-live-name>${escapeHtml(item.name)}</h1>
        <div class="video-meta">
          <span>${escapeHtml(formatBytes(item.size))}</span>
          <span>•</span>
          <span id="vw-duration">${thumb?.duration ? escapeHtml(Thumbnails.formatDuration(thumb.duration)) : '—'}</span>
          <span>•</span>
          <span>${escapeHtml(formatDate(item.updatedAt))}</span>
        </div>
        ${!isVideo ? `<audio id="vw-media" class="audio-el" controls preload="metadata"></audio>` : ''}
        <div class="action-chips">
          <button type="button" class="chip-btn" data-act="share">${Icons.share(16)}<span>${escapeHtml(t('selShare'))}</span></button>
          <button type="button" class="chip-btn" data-act="download">${Icons.download(16)}<span>${escapeHtml(L('Tải xuống', 'Download'))}</span></button>
          <button type="button" class="chip-btn" data-act="speed">${Icons.clock(16)}<span id="vw-speed">1x</span></button>
          <button type="button" class="chip-btn ${item.starred ? 'on' : ''}" data-act="star">${starChipInner(item)}</button>
          ${isVideo ? `<button type="button" class="chip-btn" data-act="mediaTools">${Icons.film(15)}<span>${escapeHtml(L('Studio Video Pro', 'Video Studio Pro'))}</span></button>` : ''}
          <button type="button" class="chip-btn" data-act="info">${Icons.info(16)}<span>${escapeHtml(L('Thông tin', 'Info'))}</span></button>
          <button type="button" class="chip-btn danger" data-act="trash">${Icons.trash(16)}<span>${escapeHtml(t('selDelete'))}</span></button>
        </div>
      </div>
      ${allNext.length ? `
        <section class="upnext" id="vw-upnext">
          <div class="upnext-head">
            <h2 class="upnext-title">${escapeHtml(sectionHeading)} <span>${allNext.length}</span></h2>
            ${showFilterPills ? `
              <div class="upnext-filters" role="tablist">
                <button type="button" class="upnext-filter active" data-uf="all">${escapeHtml(L('Tất cả', 'All'))} (${allNext.length})</button>
                <button type="button" class="upnext-filter" data-uf="same">${escapeHtml(isVideo ? 'Video' : L('Âm thanh', 'Audio'))} (${sameKindNext.length})</button>
                <button type="button" class="upnext-filter" data-uf="other">${escapeHtml(L('Ảnh & Tệp khác', 'Photos & Other'))} (${otherFiles.length})</button>
              </div>
            ` : ''}
          </div>
          <div class="upnext-list" id="vw-upnext-list">
            ${allNext.map((it) => renderUpNextItem(it)).join('')}
          </div>
        </section>
      ` : ''}
    </div>
  `;

  const media = body.querySelector('#vw-media');
  const wrap = body.querySelector('#vw-player');

  media.addEventListener('loadedmetadata', () => {
    if (my !== session) return;
    if (Number.isFinite(media.duration)) {
      body.querySelector('#vw-duration').textContent = Thumbnails.formatDuration(media.duration);
    }
    if (isVideo && media.videoWidth && media.videoHeight) {
      const r = media.videoWidth / media.videoHeight;
      wrap.style.setProperty('--ratio', r.toFixed(4));
      wrap.classList.toggle('sticky', r >= 1);
    }
  });
  media.addEventListener('error', () => {
    if (my === session) renderPlaybackError(wrap, kind);
  });
  media.src = trackUrl(URL.createObjectURL(blob));
  const playing = media.play();
  if (playing && typeof playing.catch === 'function') playing.catch(() => {});
  current.cleanups.push(() => {
    try {
      media.pause();
      media.removeAttribute('src');
      media.load();
    } catch {}
  });

  // Poster from the thumbnail cache when it was not in memory yet
  if (isVideo && !thumb) {
    Thumbnails.ensureThumbnail(item).then((th) => {
      if (my !== session || !th?.url) return;
      if (!media.getAttribute('poster')) media.setAttribute('poster', th.url);
    });
  }

  let speedIdx = 0;
  body.querySelectorAll('[data-act]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (!current) return;
      const act = btn.dataset.act;
      if (act === 'share') ctx.share([current.item]);
      else if (act === 'download') ctx.share([current.item], true);
      else if (act === 'speed') {
        speedIdx = (speedIdx + 1) % SPEEDS.length;
        media.playbackRate = SPEEDS[speedIdx];
        body.querySelector('#vw-speed').textContent = `${SPEEDS[speedIdx]}x`;
        btn.classList.toggle('on', SPEEDS[speedIdx] !== 1);
      } else if (act === 'star') ctx.toggleStar(current.item);
      else if (act === 'mediaTools') openMediaToolsSheet(current.item, { onDone: () => ctx.refresh() });
      else if (act === 'info') ctx.openInfo(current.item);
      else if (act === 'trash') ctx.trash(current.item);
    });
  });

  const upnextListEl = body.querySelector('#vw-upnext-list');
  const bindUpNextClicks = () => {
    if (!upnextListEl) return;
    upnextListEl.querySelectorAll('[data-open-id]').forEach((b) => {
      b.addEventListener('click', () => {
        const it = ctx.getItem(b.dataset.openId);
        if (it) openViewer(it, { siblings: fromVaultFallback ? siblingPool.map((x) => x.id) : current.siblings });
      });
    });
    ctx.hydrateThumbs(upnextListEl);
  };

  body.querySelectorAll('[data-uf]').forEach((btn) => {
    btn.addEventListener('click', () => {
      body.querySelectorAll('[data-uf]').forEach((x) => x.classList.toggle('active', x === btn));
      const mode = btn.dataset.uf;
      const list = mode === 'same' ? sameKindNext : (mode === 'other' ? otherFiles : allNext);
      if (upnextListEl) {
        upnextListEl.innerHTML = list.map((it) => renderUpNextItem(it)).join('');
        bindUpNextClicks();
      }
    });
  });

  bindUpNextClicks();
}

// ==========================================================================
// PDF page
// ==========================================================================

function renderPdf(body, blob, my) {
  body.innerHTML = `
    <div class="office-toolbar">
      <span class="office-badge">PDF</span>
      <div class="epub-nav-group">
        <button type="button" class="mini-btn" id="vw-pdf-livetext">${Icons.scanText(13)} ${escapeHtml(L('Chọn chữ', 'Live Text'))}</button>
        <button type="button" class="mini-btn" id="vw-pdf-ocr">${escapeHtml(L('OCR nhiều trang', 'Batch OCR'))}</button>
        <button type="button" class="mini-btn" id="vw-pdf-edit">${Icons.edit(13)} ${escapeHtml(L('Xoay / Tách / Xóa', 'Rotate / Split'))}</button>
      </div>
    </div>
    <div class="pdf-livetext-bar" id="vw-pdf-lt-bar" hidden>
      <span class="pdf-lt-status" id="vw-pdf-lt-status">${escapeHtml(L('Chạm "Quét chữ" trên trang bất kỳ để chọn & sao chép', 'Tap "Scan text" on any page to select & copy'))}</span>
      <div class="pdf-lt-actions">
        <button type="button" class="mini-btn" id="vw-pdf-lt-readable">${escapeHtml(L('Hiện chữ rõ', 'Readable'))}</button>
        <button type="button" class="mini-btn" id="vw-pdf-lt-close">✕</button>
      </div>
    </div>
    <div class="pdf-pages" id="vw-pdf">${loadingHtml(L('Đang kết xuất trang PDF…', 'Rendering PDF pages…'))}</div>
  `;

  const host = body.querySelector('#vw-pdf');
  const ltBtn = body.querySelector('#vw-pdf-livetext');
  const ltBar = body.querySelector('#vw-pdf-lt-bar');
  const ltStatus = body.querySelector('#vw-pdf-lt-status');
  const ltReadableBtn = body.querySelector('#vw-pdf-lt-readable');

  let pdfLiveTextOn = false;
  let pdfReadable = false;
  let pdfTotalPages = 0;
  let activeScanAbort = null;
  const pageLayoutCache = new Map(); // pageNum -> { text, lines, source }

  const findMostVisiblePageNum = () => {
    const pageEls = host.querySelectorAll('.pdf-page');
    if (!pageEls.length) return 1;
    const midY = window.innerHeight * 0.48;
    let bestPage = 1;
    let bestDist = Infinity;
    pageEls.forEach((el) => {
      const r = el.getBoundingClientRect();
      const center = (r.top + r.bottom) / 2;
      const dist = Math.abs(center - midY);
      if (dist < bestDist) {
        bestDist = dist;
        bestPage = Number(el.dataset.page) || 1;
      }
    });
    return bestPage;
  };

  const applyOverlayToPageEl = (pageEl, layout) => {
    if (!pageEl || !layout) return;
    let layer = pageEl.querySelector('.livetext-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'livetext-layer pdf-livetext-layer';
      pageEl.appendChild(layer);
    }
    layer.classList.toggle('readable', pdfReadable);
    const w = pageEl.clientWidth || 360;
    const h = pageEl.clientHeight || 480;
    renderLiveTextOverlay(layer, layout.lines, w, h);
  };

  const syncAllPdfOverlays = () => {
    if (!pdfLiveTextOn) return;
    host.querySelectorAll('.pdf-page').forEach((pageEl) => {
      const p = Number(pageEl.dataset.page);
      const cached = pageLayoutCache.get(p);
      if (cached) applyOverlayToPageEl(pageEl, cached);
    });
  };

  const updatePagePill = (pageEl, stateKind, textForCopy = '') => {
    let pill = pageEl.querySelector('.pdf-page-lt-btn');
    if (!pdfLiveTextOn) {
      pill?.remove();
      return;
    }
    if (!pill) {
      pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'pdf-page-lt-btn';
      pageEl.appendChild(pill);
    }
    const p = Number(pageEl.dataset.page) || 1;
    if (stateKind === 'scanning') {
      pill.disabled = true;
      pill.classList.remove('done');
      pill.textContent = L('Đang quét…', 'Scanning…');
    } else if (stateKind === 'done') {
      pill.disabled = false;
      pill.classList.add('done');
      pill.textContent = textForCopy ? L('Chép trang', 'Copy page') : L('Không có chữ', 'No text');
      pill.onclick = async (ev) => {
        ev.stopPropagation();
        if (!textForCopy) return;
        try {
          await navigator.clipboard.writeText(textForCopy);
          showToast(L(`Đã sao chép văn bản trang ${p}`, `Copied text from page ${p}`), 'success');
        } catch {
          showToast(L('Hãy bôi đen trực tiếp trên trang để sao chép', 'Select text directly on the page to copy'), 'error');
        }
      };
    } else {
      pill.disabled = false;
      pill.classList.remove('done');
      pill.textContent = L('Quét chữ', 'Scan text');
      pill.onclick = (ev) => {
        ev.stopPropagation();
        scanPdfPageForOverlay(p);
      };
    }
  };

  const refreshPagePills = () => {
    host.querySelectorAll('.pdf-page').forEach((pageEl) => {
      const p = Number(pageEl.dataset.page) || 1;
      const cached = pageLayoutCache.get(p);
      if (!pdfLiveTextOn) {
        pageEl.querySelector('.pdf-page-lt-btn')?.remove();
        pageEl.querySelector('.livetext-layer')?.remove();
      } else if (cached) {
        applyOverlayToPageEl(pageEl, cached);
        updatePagePill(pageEl, 'done', cached.text);
      } else {
        updatePagePill(pageEl, 'idle');
      }
    });
  };

  const scanPdfPageForOverlay = async (pageNum) => {
    const pageEl = host.querySelector(`.pdf-page[data-page="${pageNum}"]`);
    if (!pageEl || my !== session || !pdfLiveTextOn) return;

    if (pageLayoutCache.has(pageNum)) {
      const cached = pageLayoutCache.get(pageNum);
      applyOverlayToPageEl(pageEl, cached);
      updatePagePill(pageEl, 'done', cached.text);
      return;
    }

    activeScanAbort?.abort();
    activeScanAbort = new AbortController();
    updatePagePill(pageEl, 'scanning');
    ltStatus.textContent = L(`Đang nhận dạng chữ trên trang ${pageNum}…`, `Recognizing text on page ${pageNum}…`);

    try {
      const res = await runOcrLayoutOnPdfPage(blob, pageNum, {
        lang: 'vie+eng',
        signal: activeScanAbort.signal,
        onProgress: ({ stage }) => {
          if (my === session && pdfLiveTextOn && stage) ltStatus.textContent = stage;
        },
      });
      if (my !== session || !pdfLiveTextOn) return;

      pageLayoutCache.set(pageNum, res);
      applyOverlayToPageEl(pageEl, res);
      updatePagePill(pageEl, 'done', res.text);

      const srcLabel = res.source === 'native'
        ? L('văn bản gốc', 'native text')
        : 'OCR';
      ltStatus.textContent = res.lines.length > 0
        ? L(`Trang ${pageNum}: ${res.lines.length} dòng (${srcLabel}) — bôi đen trực tiếp để sao chép`, `Page ${pageNum}: ${res.lines.length} lines (${srcLabel}) — drag to select & copy`)
        : L(`Trang ${pageNum}: không phát hiện văn bản rõ nét`, `Page ${pageNum}: no clear text detected`);

      if (res.source === 'ocr' && res.text && current?.item) {
        SearchEngine.addPdfOcrPagesToIndex(current.item, [{ page: pageNum, text: res.text }]).catch(() => {});
      }
    } catch (err) {
      if (err?.name !== 'AbortError' && my === session) {
        updatePagePill(pageEl, 'idle');
        ltStatus.textContent = L('Quét chữ thất bại, hãy thử lại', 'Text scan failed, please try again');
        showToast(err?.message || L('Không thể quét chữ trang PDF', 'Could not scan PDF page'), 'error');
      }
    } finally {
      activeScanAbort = null;
    }
  };

  const setPdfLiveTextMode = (on) => {
    pdfLiveTextOn = Boolean(on);
    if (!pdfLiveTextOn) {
      activeScanAbort?.abort();
      activeScanAbort = null;
    }
    ltBtn?.classList.toggle('active', pdfLiveTextOn);
    host.classList.toggle('livetext-mode', pdfLiveTextOn);
    if (ltBar) ltBar.hidden = !pdfLiveTextOn;
    refreshPagePills();
    if (pdfLiveTextOn && pdfTotalPages > 0) {
      const targetPage = findMostVisiblePageNum();
      scanPdfPageForOverlay(targetPage);
    }
  };

  ltBtn?.addEventListener('click', () => setPdfLiveTextMode(!pdfLiveTextOn));
  body.querySelector('#vw-pdf-lt-close')?.addEventListener('click', () => setPdfLiveTextMode(false));
  ltReadableBtn?.addEventListener('click', () => {
    pdfReadable = !pdfReadable;
    ltReadableBtn.classList.toggle('active', pdfReadable);
    ltReadableBtn.textContent = pdfReadable ? L('Trong suốt', 'Transparent') : L('Hiện chữ rõ', 'Readable');
    syncAllPdfOverlays();
  });

  const onPdfResize = () => syncAllPdfOverlays();
  window.addEventListener('resize', onPdfResize);
  current.cleanups.push(() => {
    activeScanAbort?.abort();
    activeScanAbort = null;
    pageLayoutCache.clear();
    window.removeEventListener('resize', onPdfResize);
  });

  body.querySelector('#vw-pdf-ocr')?.addEventListener('click', () => {
    if (current) openOcrSheet(current.item, { onIndexed: () => ctx.refresh() });
  });
  body.querySelector('#vw-pdf-edit')?.addEventListener('click', () => {
    if (current) openPdfPageEditorSheet({ item: current.item, onDone: () => ctx.refresh() });
  });
  Thumbnails.mountPdfViewer(blob, host, {
    scrollRoot: root,
    onPageCount: (n) => {
      if (my !== session) return;
      pdfTotalPages = n;
      current.extraSub = L(`${n} trang`, `${n} ${n === 1 ? 'page' : 'pages'}`);
      updateChrome();
    },
  }).then((cleanup) => {
    if (my !== session) {
      cleanup();
      return;
    }
    if (pdfLiveTextOn) refreshPagePills();
    current.cleanups.push(cleanup);
  }).catch(() => {
    if (my !== session) return;
    const url = trackUrl(URL.createObjectURL(blob));
    host.innerHTML = `
      <div class="viewer-state">
        <div class="viewer-state-icon file-thumb pdf">${Icons.pdf(32)}</div>
        <h2>${escapeHtml(L('Không kết xuất được PDF trong ứng dụng', 'Could not render this PDF in the app'))}</h2>
        <p>${escapeHtml(L('Bạn vẫn có thể mở bằng trình xem PDF của iOS hoặc chia sẻ sang ứng dụng khác.', 'You can still open it in the system PDF viewer or share it to another app.'))}</p>
        <div class="viewer-state-actions">
          <button type="button" class="pill-btn solid" id="vw-pdf-native">${escapeHtml(L('Mở bằng trình xem hệ thống', 'Open in system viewer'))}</button>
          <button type="button" class="pill-btn" id="vw-pdf-share">${escapeHtml(t('selShare'))}</button>
        </div>
      </div>
    `;
    host.querySelector('#vw-pdf-native').addEventListener('click', () => window.open(url, '_blank'));
    host.querySelector('#vw-pdf-share').addEventListener('click', () => current && ctx.share([current.item]));
  });
}

// ==========================================================================
// Text / Markdown / JSON / code page (view + edit in place)
// ==========================================================================

async function renderText(body, blob, my, startInEdit) {
  const text = await blob.text();
  if (my !== session) return;

  const ext = getExtension(current.item.name);
  const isMd = ext === 'md' || ext === 'markdown';
  const isJson = ext === 'json';
  const isCsv = ext === 'csv' || ext === 'tsv';
  let mode = startInEdit ? 'edit' : 'view';
  let saved = text;

  body.innerHTML = `
    <div class="text-toolbar">
      <div class="seg-compact" role="tablist">
        <button type="button" data-mode="view">${escapeHtml(L('Xem', 'View'))}</button>
        <button type="button" data-mode="edit">${escapeHtml(L('Sửa', 'Edit'))}</button>
      </div>
      ${isCsv ? `<button type="button" class="mini-btn" id="vw-csv-excel">${Icons.table(13)} ${escapeHtml(L('Xem bảng Excel', 'Excel Grid'))}</button>` : ''}
      ${isJson ? `<button type="button" class="mini-btn" id="vw-json">{ } ${escapeHtml(L('Định dạng', 'Format'))}</button>` : ''}
      <button type="button" class="mini-btn" id="vw-export-pdf" title="${escapeHtml(L('Xuất ra PDF', 'Export to PDF'))}">${Icons.printer(13)} PDF</button>
      <button type="button" class="mini-btn" id="vw-qr" title="${escapeHtml(L('Tạo mã QR từ đoạn bôi đen hoặc toàn tệp', 'QR from selection or file'))}">${Icons.qr(13)} QR</button>
      <span class="text-counter" id="vw-counter"></span>
    </div>
    <div class="text-view ${isMd ? 'markdown-preview' : ''}" id="vw-text-view"></div>
    <textarea class="text-editor" id="vw-editor" spellcheck="false" autocapitalize="off" autocomplete="off" autocorrect="off"></textarea>
  `;

  const view = body.querySelector('#vw-text-view');
  const editor = body.querySelector('#vw-editor');
  const counter = body.querySelector('#vw-counter');
  const saveBtn = root.querySelector('#vw-save');
  editor.value = text;

  const updateCounter = () => {
    const v = editor.value;
    counter.textContent = `${v ? v.split('\n').length : 0} ln • ${v.length} ch`;
  };
  const markDirty = () => {
    if (!current) return;
    current.dirty = editor.value !== saved;
    saveBtn.hidden = !current.dirty;
  };
  const sync = () => {
    body.querySelectorAll('[data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
    view.hidden = mode !== 'view';
    editor.hidden = mode !== 'edit';
    if (mode === 'view') {
      if (!editor.value.trim()) {
        view.innerHTML = `<div class="text-empty">${escapeHtml(L('Tệp đang trống. Chạm "Sửa" để bắt đầu viết.', 'This file is empty. Tap "Edit" to start writing.'))}</div>`;
      } else {
        view.innerHTML = isMd ? renderMarkdownSafe(editor.value) : `<pre class="code-view">${escapeHtml(editor.value)}</pre>`;
      }
    }
  };

  editor.addEventListener('input', () => {
    updateCounter();
    markDirty();
  });
  body.querySelectorAll('[data-mode]').forEach((b) => {
    b.addEventListener('click', () => {
      mode = b.dataset.mode;
      sync();
      if (mode === 'edit') editor.focus();
    });
  });
  body.querySelector('#vw-csv-excel')?.addEventListener('click', async () => {
    if (!current) return;
    const csvBlob = new Blob([editor.value], { type: 'text/csv;charset=utf-8' });
    const cleanup = await mountXlsxViewer(body, csvBlob, current.item, { onSaved: () => ctx.refresh() });
    if (my === session && typeof cleanup === 'function') current.cleanups.push(cleanup);
  });
  body.querySelector('#vw-json')?.addEventListener('click', () => {
    try {
      editor.value = JSON.stringify(JSON.parse(editor.value), null, 2);
      updateCounter();
      markDirty();
      sync();
      showToast('JSON ✓', 'success');
    } catch (err) {
      showToast(`JSON Error: ${err.message}`, 'error');
    }
  });
  body.querySelector('#vw-export-pdf')?.addEventListener('click', () => {
    if (!current) return;
    exportTextToPdf({
      title: current.item.name,
      content: editor.value,
      mode: isMd ? 'markdown' : 'code',
    });
  });
  body.querySelector('#vw-qr')?.addEventListener('click', () => {
    if (!current) return;
    let selected = '';
    if (mode === 'edit') {
      const s = editor.selectionStart ?? 0;
      const e = editor.selectionEnd ?? 0;
      if (e > s) selected = editor.value.slice(s, e).trim();
    } else {
      selected = String(window.getSelection?.()?.toString() || '').trim();
    }
    const textForQr = selected || editor.value.trim();
    openQrSheet({
      initialText: textForQr,
      suggestedName: current.item.name,
      parentFolderId: current.item.parentId ?? null,
      onSaved: () => ctx.refresh(),
    });
  });
  saveBtn.addEventListener('click', async () => {
    if (!current) return;
    try {
      const updated = await Storage.updateFileContent(current.item.id, editor.value);
      saved = editor.value;
      current.item = updated;
      markDirty();
      showToast(t('toastFileSaved'), 'success');
      await ctx.refresh();
    } catch (err) {
      showToast(err.message || 'Save failed', 'error');
    }
  });

  updateCounter();
  sync();
  if (mode === 'edit') setTimeout(() => editor.focus(), 60);
}

// ==========================================================================
// ZIP page
// ==========================================================================

async function renderZip(body, blob, my) {
  const item = current.item;
  let parsed;
  try {
    parsed = await parseZip(blob);
  } catch (err) {
    if (my !== session) return;
    body.innerHTML = `
      <div class="viewer-state">
        <div class="viewer-state-icon file-thumb archive">${Icons.archive(32)}</div>
        <h2>${escapeHtml(L('Không đọc được tệp ZIP', 'Cannot read this ZIP'))}</h2>
        <p>${escapeHtml(err?.message || '')}</p>
        <div class="viewer-state-actions">
          <button type="button" class="pill-btn solid" id="vw-zip-share">${escapeHtml(t('selShare'))}</button>
        </div>
      </div>
    `;
    body.querySelector('#vw-zip-share').addEventListener('click', () => current && ctx.share([current.item]));
    return;
  }
  if (my !== session) return;

  const files = parsed.entries.filter((e) => !e.isDir);
  const destParent = item.parentId ?? null;

  body.innerHTML = `
    <div class="zip-wrap">
      <div class="zip-summary">${escapeHtml(t('itemsCount', files.length))} • ${escapeHtml(formatBytes(item.size))}</div>
      <div class="ios-card">
        ${files.length === 0 ? `<div class="zip-empty">${escapeHtml(L('Tệp nén trống', 'Empty archive'))}</div>` : files.map((entry, idx) => {
          const parts = entry.path.split('/');
          const fname = parts.pop() || entry.path;
          const dir = parts.join('/');
          const cat = getFileCategory({ type: 'file', name: fname, mimeType: '' });
          return `
            <div class="file-row zip-row">
              <div class="file-thumb ${cat}">${categoryIcon(cat, 19)}</div>
              <div class="file-info">
                <div class="file-name">${escapeHtml(fname)}</div>
                <div class="file-sub">${dir ? `<span>${escapeHtml(dir)}/</span><span>•</span>` : ''}<span>${escapeHtml(formatBytes(entry.uncompressedSize))}</span></div>
              </div>
              <button type="button" class="pill-btn" data-extract-idx="${idx}" style="height:28px;font-size:11.5px;">${escapeHtml(L('Giải nén', 'Extract'))}</button>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;

  body.querySelectorAll('[data-extract-idx]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const entry = files[Number(btn.dataset.extractIdx)];
      try {
        const raw = await extractZipEntry(parsed, entry);
        const baseName = entry.path.split('/').pop() || 'extracted';
        await Storage.saveFileBlob({
          name: baseName,
          blob: new Blob([raw], { type: Storage.guessMime(baseName) }),
          parentId: destParent,
        });
        showToast(t('toastExtracted', 1), 'success');
        await ctx.refresh();
      } catch (err) {
        showToast(err.message || 'Extract failed', 'error');
      }
    });
  });

  const extractAllBtn = root.querySelector('#vw-extract-all');
  if (extractAllBtn && files.length) {
    extractAllBtn.hidden = false;
    extractAllBtn.addEventListener('click', async () => {
      extractAllBtn.disabled = true;
      try {
        const folderName = splitFilename(item.name).base || 'Extracted';
        const rootFolder = await Storage.createFolder(folderName, destParent);
        const subMap = new Map();
        let count = 0;
        for (const entry of files) {
          const parts = entry.path.split('/').filter(Boolean);
          const filename = parts.pop();
          if (!filename) continue;
          let parentId = rootFolder.id;
          let accPath = '';
          for (const dirName of parts) {
            accPath += `/${dirName}`;
            if (!subMap.has(accPath)) {
              const sub = await Storage.createFolder(dirName, parentId);
              subMap.set(accPath, sub.id);
            }
            parentId = subMap.get(accPath);
          }
          const raw = await extractZipEntry(parsed, entry);
          await Storage.saveFileBlob({
            name: filename,
            blob: new Blob([raw], { type: Storage.guessMime(filename) }),
            parentId,
          });
          count++;
        }
        showToast(L(`Đã giải nén ${count} tệp vào thư mục "${rootFolder.name}"`, `Extracted ${count} file(s) into "${rootFolder.name}"`), 'success');
        await ctx.refresh();
      } catch (err) {
        showToast(err.message || 'Extract failed', 'error');
      } finally {
        extractAllBtn.disabled = false;
      }
    });
  }
}

// ==========================================================================
// Files without an in-app preview
// ==========================================================================

function renderOther(body) {
  const item = current.item;
  const cat = getFileCategory(item);
  body.innerHTML = `
    <div class="viewer-state">
      <div class="viewer-state-icon file-thumb ${cat}">${categoryIcon(cat, 34)}</div>
      <h2 data-live-name>${escapeHtml(item.name)}</h2>
      <p>${escapeHtml(item.mimeType || L('Tệp nhị phân', 'Binary file'))} • ${escapeHtml(formatBytes(item.size))}</p>
      <p>${escapeHtml(L('FilesHelper chưa xem trước được loại tệp này. Bạn có thể mở bằng ứng dụng khác trên iPhone.', 'FilesHelper cannot preview this file type yet. You can open it in another app on your iPhone.'))}</p>
      <div class="viewer-state-actions">
        <button type="button" class="pill-btn solid" data-other="share">${Icons.share(15)} ${escapeHtml(L('Mở bằng ứng dụng khác', 'Open in another app'))}</button>
        <button type="button" class="pill-btn" data-other="download">${Icons.download(15)} ${escapeHtml(L('Tải xuống', 'Download'))}</button>
        <button type="button" class="pill-btn subtle" data-other="info">${Icons.info(15)} ${escapeHtml(L('Thông tin', 'Info'))}</button>
      </div>
    </div>
  `;
  body.querySelector('[data-other="share"]').addEventListener('click', () => current && ctx.share([current.item]));
  body.querySelector('[data-other="download"]').addEventListener('click', () => current && ctx.share([current.item], true));
  body.querySelector('[data-other="info"]').addEventListener('click', () => current && ctx.openInfo(current.item));
}

// ==========================================================================
// FilesHelper — Main iPhone-Optimized PWA Application Controller
// Edge-to-Edge High-Density Layout + Image / Video / PDF Thumbnails
// Domain: fileshelper.github.io
// ==========================================================================

import {
  COLOR_TAGS, t, getLang, setLang, formatBytes, formatDate,
  getFileCategory, isEditableText, escapeHtml, getExtension, splitFilename
} from './i18n.js';
import { Icons, categoryIcon } from './icons.js';
import * as Storage from './storage.js';
import * as Thumbnails from './thumbnails.js';
import { createZipBlob } from './zip.js';
import { computeBatchRename, optimizeImageBlob, shareOrDownloadFiles } from './tools.js';
import { showToast, openSheet, openActionSheet, openPromptSheet, openConfirmSheet } from './ui.js';
import * as Viewer from './viewer.js';
import * as Importer from './importer.js';
import * as Lock from './lock.js';
import * as AI from './ai.js';
import * as SearchEngine from './search-engine.js';
import * as Ocr from './ocr.js';
import * as PdfStudio from './pdf-studio.js';
import * as MediaTools from './media-tools.js';
import * as Metadata from './metadata.js';
import * as QrTools from './qr-tools.js';
import * as Hist from './nav-history.js';
import { initEdgeSwipe } from './gestures.js';
import { mountVirtualList, destroyAllVirtualLists, VIRTUAL_THRESHOLD } from './virtual-list.js';
import { registerSW } from 'virtual:pwa-register';

const L = (vi, en) => (getLang() === 'vi' ? vi : en);

// Base layouts for ordinary folders. 'media' (YouTube-style) is chosen automatically
// for folders where photos + videos are more than half of the items.
const VALID_VIEWS = ['grid3', 'grid2', 'list'];
const ALL_VIEWS = ['media', 'grid3', 'grid2', 'list'];

const state = {
  tab: 'files',            // 'files' | 'tools' | 'manage'
  currentFolderId: null,   // null = root vault
  searchOpen: false,
  searchQuery: '',
  aiSearch: null,          // { query, engine, ids, reasons, expandedTerms } | null
  aiSearchBusy: false,
  deepHits: new Map(),     // fileId -> { score, locLabel, page, snippet, hitCount }
  deepQuery: '',
  tagsOpen: false,
  tagFilter: null,         // null or color tag id
  viewMode: (() => {
    const saved = localStorage.getItem('fh_view');
    if (VALID_VIEWS.includes(saved)) return saved;
    if (saved === 'grid') return 'grid3';
    return 'grid3'; // Default to high-density 3-column visual thumbnail grid!
  })(),
  // Per-context layout overrides, e.g. { "folder:<id>": "grid3" }
  folderViews: (() => {
    try {
      const parsed = JSON.parse(localStorage.getItem('fh_folder_views') || '{}');
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  })(),
  sortBy: localStorage.getItem('fh_sort') || 'date',
  theme: (() => {
    const saved = localStorage.getItem('fh_theme');
    return ['system', 'light', 'dark'].includes(saved) ? saved : 'system';
  })(),
  selectMode: false,
  selectedIds: new Set(),
  allItems: [],
  itemsById: new Map(),
  stats: null,
  installDismissed: localStorage.getItem('fh_install_dismissed') === '1',
};

// ==========================================================================
// Theme (Light / Dark / System)
// ==========================================================================

function getResolvedTheme() {
  if (state.theme === 'light') return 'light';
  if (state.theme === 'dark') return 'dark';
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme() {
  const resolved = getResolvedTheme();
  if (state.theme === 'system') {
    document.documentElement.removeAttribute('data-theme');
  } else {
    document.documentElement.setAttribute('data-theme', state.theme);
  }
  const meta = document.getElementById('meta-theme-color');
  if (meta) meta.setAttribute('content', resolved === 'dark' ? '#0B0F14' : '#F3F5F9');
  const status = document.getElementById('meta-status-bar');
  if (status) status.setAttribute('content', resolved === 'dark' ? 'black-translucent' : 'default');
  // Also update viewer theme-color if open
  const viewerMeta = document.querySelector('meta[name="theme-color"]');
  if (viewerMeta && viewerMeta !== meta) {
    // leave viewer alone when immersive
  }
}

function setTheme(next) {
  if (!['system', 'light', 'dark'].includes(next)) return;
  state.theme = next;
  localStorage.setItem('fh_theme', next);
  applyTheme();
  haptic(8);
  render();
}

function themeLabel() {
  if (state.theme === 'light') return t('themeLight');
  if (state.theme === 'dark') return t('themeDark');
  return t('themeSystem');
}

/** Light haptic feedback when supported (iOS Safari supports limited patterns). */
function haptic(ms = 10) {
  try {
    if (navigator.vibrate) navigator.vibrate(ms);
  } catch (_) {}
}


function isIosSafariNotStandalone() {
  const ua = navigator.userAgent || '';
  const isIOS = /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  return isIOS && !isStandalone;
}

// ==========================================================================
// Thumbnail Hydration (Images, Videos, PDFs)
// ==========================================================================

// kind: 'grid' | 'grid2' | 'list' | 'yt' (16:9 video card) | 'tile' (photo gallery square)
function renderThumbInner(item, cat, thumb, kind = 'grid') {
  const isGrid = kind === 'grid' || kind === 'grid2' || kind === 'tile';
  if (!thumb || !thumb.url) {
    const iconSize = { yt: 40, tile: 26, grid: 30, grid2: 38 }[kind] || 21;
    return categoryIcon(cat, iconSize);
  }

  if (kind === 'yt') {
    const dur = cat === 'video' ? Thumbnails.formatDuration(thumb.duration) : '';
    const pdfBadge = cat === 'pdf'
      ? `<span class="thumb-badge pdf">PDF${thumb.pageCount > 0 ? ` · ${thumb.pageCount}p` : ''}</span>`
      : '';
    return `
      <img src="${thumb.url}" alt="" loading="lazy" draggable="false" />
      ${dur ? `<span class="yt-duration">${escapeHtml(dur)}</span>` : pdfBadge}
    `;
  }

  if (cat === 'video') {
    const dur = Thumbnails.formatDuration(thumb.duration);
    if (isGrid) {
      return `
        <img src="${thumb.url}" alt="" loading="lazy" />
        <div class="thumb-center-play">${Icons.playFill(13)}</div>
        ${dur ? `<span class="thumb-badge">${Icons.playFill(8)} ${escapeHtml(dur)}</span>` : `<span class="thumb-badge">VIDEO</span>`}
      `;
    }
    return `
      <img src="${thumb.url}" alt="" loading="lazy" />
      <div class="thumb-mini-play"><span class="thumb-mini-play-circle">${Icons.playFill(9)}</span></div>
    `;
  }

  if (cat === 'pdf') {
    const pages = thumb.pageCount > 0 ? `${thumb.pageCount}p` : '';
    if (isGrid) {
      return `
        <img src="${thumb.url}" alt="" loading="lazy" />
        <span class="thumb-badge pdf">PDF${pages ? ` · ${pages}` : ''}</span>
      `;
    }
    return `
      <img src="${thumb.url}" alt="" loading="lazy" />
      <span class="thumb-mini-pdf-tag">PDF</span>
    `;
  }

  // Image
  return `<img src="${thumb.url}" alt="" loading="lazy" />`;
}

// Thumbnails are generated lazily, only for slots that scroll near the viewport,
// so a folder with hundreds of photos does not decode everything at once.
let thumbObserver = null;
const observedSlots = new Set();

function applyThumbToSlots(item, thumb) {
  const cat = getFileCategory(item);
  document.querySelectorAll(`[data-thumb-id="${item.id}"]`).forEach((slot) => {
    slot.innerHTML = renderThumbInner(item, cat, thumb, slot.dataset.thumbKind || 'grid');
    slot.dataset.thumbReady = '1';
  });
  // Also update subtle metadata subtitle in list view (duration / page count)
  if (cat === 'video' && thumb.duration > 0) {
    const dur = Thumbnails.formatDuration(thumb.duration);
    document.querySelectorAll(`[data-meta-extra="${item.id}"]`).forEach((el) => {
      el.textContent = `• ${dur}`;
    });
  } else if (cat === 'pdf' && thumb.pageCount > 0) {
    document.querySelectorAll(`[data-meta-extra="${item.id}"]`).forEach((el) => {
      el.textContent = `• ${thumb.pageCount}p`;
    });
  }
}

function requestThumb(id) {
  const item = state.itemsById.get(id);
  if (!item || !Thumbnails.isThumbnailSupported(item)) return;
  Thumbnails.ensureThumbnail(item).then((thumb) => {
    if (thumb && thumb.url) applyThumbToSlots(item, thumb);
  });
}

function getThumbObserver() {
  if (thumbObserver || typeof IntersectionObserver === 'undefined') return thumbObserver;
  thumbObserver = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      thumbObserver.unobserve(entry.target);
      observedSlots.delete(entry.target);
      requestThumb(entry.target.dataset.thumbId);
    }
  }, { rootMargin: '240px 0px' });
  return thumbObserver;
}

function hydrateThumbnails(rootEl = document) {
  if (!rootEl) return;
  const io = getThumbObserver();
  // Drop slots that were removed by a re-render
  for (const slot of observedSlots) {
    if (!slot.isConnected) {
      io?.unobserve(slot);
      observedSlots.delete(slot);
    }
  }
  rootEl.querySelectorAll('[data-thumb-id]').forEach((slot) => {
    if (slot.dataset.thumbReady === '1' || observedSlots.has(slot)) return;
    const item = state.itemsById.get(slot.dataset.thumbId);
    if (!item || !Thumbnails.isThumbnailSupported(item)) return;
    if (io) {
      io.observe(slot);
      observedSlots.add(slot);
    } else {
      requestThumb(item.id);
    }
  });
}

function thumbSlotAttrs(item, kind, thumb) {
  return `data-thumb-id="${item.id}" data-thumb-kind="${kind}" ${thumb ? 'data-thumb-ready="1"' : ''}`;
}

// ==========================================================================
// Data Refresh & Sorting
// ==========================================================================

async function refreshData() {
  const [allItems, stats] = await Promise.all([
    Storage.getAllItems(),
    Storage.getStorageStats(),
  ]);
  state.allItems = allItems;
  state.itemsById = new Map(allItems.map((i) => [i.id, i]));
  state.stats = stats;
  render();
}

function sortItems(list) {
  const copy = [...list];
  copy.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
    switch (state.sortBy) {
      case 'name':
        return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
      case 'size':
        return (b.size || 0) - (a.size || 0);
      case 'type':
        return getExtension(a.name).localeCompare(getExtension(b.name)) || a.name.localeCompare(b.name);
      case 'date':
      default:
        return (b.updatedAt || 0) - (a.updatedAt || 0);
    }
  });
  return copy;
}

function getVisibleFilesForBrowse() {
  const active = state.allItems.filter((i) => !i.trashed);
  const q = state.searchQuery.trim();

  if (q) {
    if (state.aiSearch && state.aiSearch.query === q) {
      const ordered = [];
      for (const id of state.aiSearch.ids) {
        const it = state.itemsById.get(id);
        if (it && !it.trashed) ordered.push(it);
      }
      return ordered;
    }
    const scored = active
      .map((i) => {
        const localScore = AI.scoreLocalSearch(i, q);
        const deep = state.deepQuery === q ? state.deepHits.get(i.id) : null;
        const deepScore = deep ? Math.round(deep.score * 25) + 45 : 0;
        return { item: i, score: localScore + deepScore };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || (b.item.updatedAt || 0) - (a.item.updatedAt || 0));
    return scored.map((x) => x.item);
  }
  if (state.tagFilter) {
    return sortItems(active.filter((i) => (i.tags || []).includes(state.tagFilter)));
  }
  return sortItems(active.filter((i) => (i.parentId ?? null) === (state.currentFolderId ?? null)));
}

function countFolderChildren(folderId) {
  return state.allItems.filter((i) => !i.trashed && i.parentId === folderId).length;
}

// ---------- History routing: every screen change is a real history entry ----------
// URL hash: ""            Files tab, root folder
//           "#f=<id>"     Files tab, inside a folder
//           "#t=<tab>"    Tools / Manage
//           "#view=<id>"  a file page (owned by viewer.js)
// This makes the browser Back/Forward buttons, Safari's edge swipe, Android's back
// gesture and our own iOS Home Screen swipe all behave the same way.

const ROUTE_TABS = ['files', 'tools', 'manage'];

function routeHashFor(tab, folderId) {
  if (tab === 'files') return folderId ? `#f=${encodeURIComponent(folderId)}` : '';
  return `#t=${tab}`;
}

function currentRouteHash() {
  return routeHashFor(state.tab, state.currentFolderId);
}

function routeUrl(tab, folderId) {
  return window.location.pathname + window.location.search + routeHashFor(tab, folderId);
}

function parseRouteHash(hash = window.location.hash) {
  const h = hash || '';
  if (/^#view=/.test(h)) return null; // handled by viewer.js
  let m = /^#f=([^&]+)/.exec(h);
  if (m) {
    let id = null;
    try { id = decodeURIComponent(m[1]); } catch {}
    return { tab: 'files', folderId: id };
  }
  m = /^#t=([a-z]+)/.exec(h);
  if (m && ROUTE_TABS.includes(m[1])) return { tab: m[1], folderId: null };
  return { tab: 'files', folderId: null };
}

function validFolderId(id) {
  if (!id) return null;
  const f = state.itemsById.get(id);
  return f && !f.trashed && f.type === 'folder' ? id : null;
}

function resetTransientUi({ clearSearch }) {
  state.selectMode = false;
  state.selectedIds.clear();
  if (clearSearch) {
    state.searchQuery = '';
    state.searchOpen = false;
    state.aiSearch = null;
    state.aiSearchBusy = false;
    state.deepHits = new Map();
    state.deepQuery = '';
    state.tagFilter = null;
  }
}

/** Go to a tab / folder and record it as a new history entry. */
function navigateTo(tab, folderId = state.currentFolderId, { replace = false } = {}) {
  const nextFolder = tab === 'files' ? (folderId ?? null) : state.currentFolderId;
  const same = state.tab === tab && (state.currentFolderId ?? null) === nextFolder;
  // Remember where the user was on the screen being left
  Hist.patchCurrent({ fhRoute: true, scrollY: window.scrollY });

  const folderChanged = (state.currentFolderId ?? null) !== nextFolder;
  const tabChanged = state.tab !== tab;
  state.tab = tab;
  state.currentFolderId = nextFolder;
  resetTransientUi({ clearSearch: folderChanged });

  const url = routeUrl(tab, nextFolder);
  if (replace || same) Hist.replace({ fhRoute: true, scrollY: 0 }, url);
  else Hist.push({ fhRoute: true, scrollY: 0 }, url);

  render();
  window.scrollTo({ top: 0, behavior: 'instant' });
}

/** Rewrite the current entry to match state (after flows that change it directly). */
function replaceRoute() {
  Hist.replace({ ...(history.state || {}), fhRoute: true }, routeUrl(state.tab, state.currentFolderId));
}

function handleRoutePop(event) {
  const route = parseRouteHash();
  if (!route) return; // a "#view=" entry: viewer.js mounts the file page
  const folderId = route.tab === 'files' ? validFolderId(route.folderId) : state.currentFolderId;
  const changed = state.tab !== route.tab || (state.currentFolderId ?? null) !== (folderId ?? null);
  if (!changed) return; // e.g. closing the file viewer: keep the scroll position as is
  const folderChanged = (state.currentFolderId ?? null) !== (folderId ?? null);
  state.tab = route.tab;
  state.currentFolderId = folderId;
  resetTransientUi({ clearSearch: folderChanged });
  render();
  const y = Number(event.state?.scrollY) || 0;
  window.scrollTo({ top: y, behavior: 'instant' });
}

function applyInitialRoute() {
  const hash = window.location.hash || '';
  const viewMatch = /^#view=([^&]+)/.exec(hash);
  if (viewMatch) {
    // Reload on a file page: show that file's folder underneath the viewer
    let id = null;
    try { id = decodeURIComponent(viewMatch[1]); } catch {}
    const file = id ? state.itemsById.get(id) : null;
    state.tab = 'files';
    state.currentFolderId = validFolderId(file?.parentId ?? null);
    render();
    return;
  }
  const route = parseRouteHash();
  state.tab = route.tab;
  if (route.tab === 'files') state.currentFolderId = validFolderId(route.folderId);
  Hist.replace({ ...(history.state || {}), fhRoute: true }, routeUrl(state.tab, state.currentFolderId));
  render();
}

function clickTopSheetClose() {
  const sheets = document.querySelectorAll('.sheet-backdrop.open');
  const top = sheets[sheets.length - 1];
  const btn = top?.querySelector('.sheet-close-btn');
  if (!btn) return false;
  btn.click();
  return true;
}

/** Back action used by the iOS Home Screen edge swipe. */
function goBack() {
  if (clickTopSheetClose()) return true;
  if (Viewer.isViewerOpen()) {
    Viewer.closeViewer();
    return true;
  }
  if (state.selectMode) {
    exitSelectMode();
    return true;
  }
  if (Hist.canGoBack()) {
    history.back();
    return true;
  }
  // Opened directly on a deep link: fall back to the parent screen
  if (state.tab === 'files' && state.currentFolderId) {
    const cur = state.itemsById.get(state.currentFolderId);
    navigateTo('files', validFolderId(cur?.parentId ?? null), { replace: true });
    return true;
  }
  if (state.tab !== 'files') {
    navigateTo('files', state.currentFolderId, { replace: true });
    return true;
  }
  return false;
}

function goForward() {
  if (!Hist.canGoForward()) return false;
  history.forward();
  return true;
}

function canSwipeBack() {
  return Boolean(
    document.querySelector('.sheet-backdrop.open') ||
    Viewer.isViewerOpen() ||
    state.selectMode ||
    Hist.canGoBack() ||
    state.tab !== 'files' ||
    state.currentFolderId
  );
}

// ---------- Layout resolution (auto "Media" layout for photo/video folders) ----------

function isMediaHeavy(items) {
  if (!items || items.length === 0) return false;
  let media = 0;
  for (const it of items) {
    const cat = getFileCategory(it);
    if (cat === 'image' || cat === 'video') media++;
  }
  return media > 0 && media / items.length > 0.5;
}

function currentViewKey() {
  if (state.searchQuery.trim() || state.tagFilter) return 'filter';
  return `folder:${state.currentFolderId || 'root'}`;
}

function resolveView(items, key) {
  const override = key ? state.folderViews[key] : null;
  if (override && ALL_VIEWS.includes(override)) return override;
  return isMediaHeavy(items) ? 'media' : state.viewMode;
}

function setViewFor(mode, items, key) {
  if (isMediaHeavy(items)) {
    // Media folder: "media" is the default, other layouts are remembered per folder
    if (mode === 'media') delete state.folderViews[key];
    else state.folderViews[key] = mode;
  } else if (mode === 'media') {
    state.folderViews[key] = 'media';
  } else {
    // Ordinary folder: keep the old global behaviour
    delete state.folderViews[key];
    state.viewMode = mode;
    try { localStorage.setItem('fh_view', mode); } catch {}
  }
  try { localStorage.setItem('fh_folder_views', JSON.stringify(state.folderViews)); } catch {}
  render();
}

function enterSelectMode(preselectId = null) {
  const savedY = window.scrollY;
  state.selectMode = true;
  state.selectedIds.clear();
  if (preselectId) state.selectedIds.add(preselectId);
  render();
  if (savedY > 0) {
    window.scrollTo({ top: savedY, behavior: 'instant' });
    window.dispatchEvent(new Event('scroll'));
  }
}

function openOptionsMenu(items, key, { allowSelect = true, allowSort = true, allowTags = true } = {}) {
  const effective = resolveView(items, key);
  const heavy = isMediaHeavy(items);
  const mark = (on) => (on ? '  ✓' : '');
  const groups = [];

  if (allowSelect) {
    groups.push([{ label: L('Chọn nhiều mục', 'Select items'), icon: Icons.check(18), onClick: () => enterSelectMode() }]);
  }

  groups.push([
    {
      label: L('Media (kiểu YouTube)', 'Media (YouTube style)') + (heavy ? L(' · tự động', ' · auto') : '') + mark(effective === 'media'),
      icon: Icons.video(18),
      onClick: () => setViewFor('media', items, key),
    },
    { label: L('Lưới 3 cột', '3-column grid') + mark(effective === 'grid3'), icon: Icons.grid3(17), onClick: () => setViewFor('grid3', items, key) },
    { label: L('Lưới 2 cột', '2-column grid') + mark(effective === 'grid2'), icon: Icons.grid(17), onClick: () => setViewFor('grid2', items, key) },
    { label: L('Danh sách', 'List') + mark(effective === 'list'), icon: Icons.list(17), onClick: () => setViewFor('list', items, key) },
  ]);

  if (allowSort) {
    const opts = [
      { id: 'date', label: t('sortDate') },
      { id: 'name', label: t('sortName') },
      { id: 'size', label: t('sortSize') },
      { id: 'type', label: t('sortType') },
    ];
    groups.push(opts.map((o) => ({
      label: `${L('Sắp xếp', 'Sort')}: ${o.label}${mark(state.sortBy === o.id)}`,
      icon: Icons.sort(17),
      onClick: () => {
        state.sortBy = o.id;
        try { localStorage.setItem('fh_sort', o.id); } catch {}
        render();
      },
    })));
  }

  if (allowTags) {
    const tagsShown = state.tagsOpen || Boolean(state.tagFilter);
    groups.push([{
      label: tagsShown ? L('Ẩn bộ lọc thẻ màu', 'Hide color tag filter') : L('Lọc theo thẻ màu', 'Filter by color tag'),
      icon: Icons.tag(18),
      onClick: () => {
        state.tagsOpen = !tagsShown;
        if (!state.tagsOpen) state.tagFilter = null;
        render();
      },
    }]);
  }

  openActionSheet(L('Tùy chọn hiển thị', 'View options'), groups);
}

// ==========================================================================
// Rendering Engine
// ==========================================================================

function render() {
  destroyAllVirtualLists();
  renderTopNav();
  renderMain();
  renderSelectionBar();
  renderBottomTabs();
  Viewer.syncViewer();
}

function renderTopNav() {
  const el = document.getElementById('top-nav-inner');
  const inSubfolder = state.tab === 'files' && state.currentFolderId !== null && !state.searchQuery && !state.tagFilter;

  if (state.selectMode) {
    const visible = getCurrentSelectableItems();
    const allSelected = visible.length > 0 && visible.every((i) => state.selectedIds.has(i.id));
    el.innerHTML = `
      <div class="nav-left">
        <button type="button" class="pill-btn subtle" id="btn-cancel-select">${escapeHtml(t('cancel'))}</button>
      </div>
      <div class="nav-title">${escapeHtml(t('selectedCount', state.selectedIds.size))}</div>
      <div class="nav-right">
        <button type="button" class="pill-btn" id="btn-toggle-select-all">${escapeHtml(allSelected ? t('cancel') : t('selectAll'))}</button>
      </div>
    `;
    el.querySelector('#btn-cancel-select').addEventListener('click', exitSelectMode);
    el.querySelector('#btn-toggle-select-all').addEventListener('click', () => {
      if (allSelected) state.selectedIds.clear();
      else visible.forEach((i) => state.selectedIds.add(i.id));
      render();
    });
    return;
  }

  let leftHtml = `
    <div class="nav-brand">
      <img class="nav-brand-logo" src="icons/icon-180.png" alt="FilesHelper" />
      <span class="nav-title">FilesHelper</span>
    </div>
  `;

  if (inSubfolder) {
    const curFolder = state.itemsById.get(state.currentFolderId);
    leftHtml = `
      <button type="button" class="icon-btn nav-back-icon" id="btn-nav-back" aria-label="${escapeHtml(t('back'))}">
        ${Icons.chevronLeft(22)}
      </button>
      <span class="nav-title nav-folder-title">${escapeHtml(curFolder?.name || t('rootName'))}</span>
    `;
  }

  // Compact iOS-style toolbar: Search · Options (select / layout / sort / tags) · Add
  const rightHtml = state.tab === 'files' ? `
    <button type="button" class="icon-btn ${state.searchOpen || state.searchQuery ? 'active' : ''}" id="btn-toggle-search" aria-label="${escapeHtml(L('Tìm kiếm', 'Search'))}">
      ${Icons.search(18)}
    </button>
    <button type="button" class="icon-btn" id="btn-top-more" aria-label="${escapeHtml(L('Tùy chọn hiển thị', 'View options'))}">
      ${Icons.more(19)}
    </button>
    <button type="button" class="icon-btn primary" id="btn-top-add" aria-label="${escapeHtml(L('Thêm', 'Add'))}">
      ${Icons.plus(19)}
    </button>
  ` : `
    <button type="button" class="pill-btn subtle" id="btn-lang-quick">${getLang().toUpperCase()}</button>
  `;

  el.innerHTML = `
    <div class="nav-left">${leftHtml}</div>
    <div class="nav-right">${rightHtml}</div>
  `;

  el.querySelector('#btn-nav-back')?.addEventListener('click', () => {
    // Same behaviour as the system Back button / swipe
    if (Hist.canGoBack()) {
      history.back();
      return;
    }
    const cur = state.itemsById.get(state.currentFolderId);
    navigateTo('files', validFolderId(cur?.parentId ?? null), { replace: true });
  });
  el.querySelector('#btn-toggle-search')?.addEventListener('click', () => {
    state.searchOpen = !state.searchOpen;
    if (!state.searchOpen && state.searchQuery) {
      state.searchQuery = '';
      state.aiSearch = null;
      state.aiSearchBusy = false;
    }
    render();
    if (state.searchOpen) {
      setTimeout(() => document.getElementById('fh-search-input')?.focus(), 40);
    }
  });
  el.querySelector('#btn-top-more')?.addEventListener('click', () => {
    openOptionsMenu(getVisibleFilesForBrowse(), currentViewKey());
  });
  el.querySelector('#btn-top-add')?.addEventListener('click', openAddActionSheet);
  el.querySelector('#btn-lang-quick')?.addEventListener('click', () => {
    setLang(getLang() === 'vi' ? 'en' : 'vi');
    render();
  });
}

function renderMain() {
  const main = document.getElementById('main-content');
  main.dataset.tab = state.tab;
  if (state.tab === 'files') {
    renderFilesTab(main);
  } else if (state.tab === 'tools') {
    renderToolsTab(main);
  } else {
    renderManageTab(main);
  }
}

// ---------- TAB 1: FILES (Maximized Screen Space!) ----------
function getFolderTrail() {
  const trail = [];
  if (!state.currentFolderId || state.searchQuery || state.tagFilter) return trail;
  let cur = state.currentFolderId;
  const guard = new Set();
  while (cur && state.itemsById.has(cur) && !guard.has(cur)) {
    guard.add(cur);
    const node = state.itemsById.get(cur);
    trail.unshift(node);
    cur = node.parentId;
  }
  return trail;
}

function renderFilesTab(container) {
  const items = getVisibleFilesForBrowse();
  const viewKey = currentViewKey();
  const showInstall = isIosSafariNotStandalone() && !state.installDismissed;
  const showSearch = state.searchOpen || Boolean(state.searchQuery);
  const showTags = state.tagsOpen || Boolean(state.tagFilter);
  const trail = getFolderTrail();

  // No permanent toolbar rows: path chips only for nested folders (2+ levels),
  // tag chips only when the filter is switched on from the ••• menu.
  container.innerHTML = `
    ${showInstall ? `
      <div class="install-banner">
        <img class="install-banner-icon" src="icons/icon-180.png" alt="FilesHelper" />
        <div class="install-banner-body">
          <div class="install-banner-title">${escapeHtml(t('installBannerTitle'))}</div>
          <div class="install-banner-desc">${escapeHtml(t('installBannerDesc'))}</div>
        </div>
        <button type="button" class="pill-btn solid" id="btn-banner-guide" style="height:26px;font-size:12px;">${escapeHtml(t('installGuideBtn'))}</button>
        <button type="button" class="icon-btn" id="btn-banner-close" aria-label="Close" style="width:26px;height:26px;min-width:26px;">
          ${Icons.close(14)}
        </button>
      </div>
    ` : ''}

    ${showSearch ? `
      <div class="search-drawer">
        <div class="search-box">
          ${Icons.search(16)}
          <input id="fh-search-input" class="search-input" type="search" value="${escapeHtml(state.searchQuery)}" placeholder="${escapeHtml(L('Tìm tên tệp, nội dung AI, thẻ màu (có thể không dấu)...', 'Search name, AI content, tags...'))}" autocomplete="off" />
          <button type="button" class="search-ai-btn ${state.aiSearch ? 'active' : ''}" id="btn-ai-search" ${state.aiSearchBusy ? 'disabled' : ''} style="${state.searchQuery.trim().length >= 2 ? '' : 'display:none;'}" title="${escapeHtml(L('Tìm theo ngữ nghĩa bằng Chrome AI', 'Semantic search with Chrome AI'))}">
            ${Icons.sparkles(13)}<span>${escapeHtml(state.aiSearchBusy ? L('Đang tìm…', 'Searching…') : 'AI')}</span>
          </button>
          <button type="button" class="search-clear" id="btn-clear-search" aria-label="Clear" style="${state.searchQuery ? '' : 'display:none;'}">&times;</button>
        </div>
        ${state.aiSearch && state.aiSearch.query === state.searchQuery.trim() ? `
          <div class="ai-banner" id="ai-search-banner">
            <span class="ai-banner-text">
              ${Icons.sparkles(13)}
              <span>${escapeHtml(state.aiSearch.engine === 'chrome-ai'
                ? L(`Chrome AI tìm thấy ${state.aiSearch.ids.length} kết quả theo ngữ nghĩa`, `Chrome AI found ${state.aiSearch.ids.length} semantic matches`)
                : L(`Tìm thông minh (không dấu & chỉ mục): ${state.aiSearch.ids.length} kết quả`, `Smart index search: ${state.aiSearch.ids.length} matches`))}</span>
            </span>
            <button type="button" class="ai-banner-clear" id="btn-clear-ai-search">${escapeHtml(L('Bỏ AI', 'Reset'))}</button>
          </div>
        ` : ''}
      </div>
    ` : ''}

    ${trail.length >= 2 ? `
      <nav class="crumb-strip" aria-label="Path">
        <button type="button" class="crumb-btn" data-crumb-id="">${escapeHtml(t('rootName'))}</button>
        ${trail.map((node, idx) => `
          <span class="crumb-sep">${Icons.chevronRight(12)}</span>
          <button type="button" class="crumb-btn ${idx === trail.length - 1 ? 'active' : ''}" data-crumb-id="${node.id}">
            ${escapeHtml(node.name)}
          </button>
        `).join('')}
      </nav>
    ` : ''}

    ${showTags ? `
      <div class="chip-strip">
        <button type="button" class="chip ${state.tagFilter === null ? 'active' : ''}" data-tag-filter="">
          ${escapeHtml(t('all'))}
        </button>
        ${COLOR_TAGS.map((tg) => `
          <button type="button" class="chip ${state.tagFilter === tg.id ? 'active' : ''}" data-tag-filter="${tg.id}">
            <span class="chip-dot" style="background:${tg.color};"></span>
            <span>${escapeHtml(getLang() === 'vi' ? tg.vi : tg.en)}</span>
          </button>
        `).join('')}
        <button type="button" class="chip chip-close" id="btn-close-tags" aria-label="${escapeHtml(t('close'))}">${Icons.close(12)}</button>
      </div>
    ` : ''}

    <div id="files-region"></div>
  `;

  const region = container.querySelector('#files-region');
  bindItemEvents(region);
  mountItemsCollection(region, items, viewKey, { footer: true });

  // Live search without losing focus (+ async Deep Full-Text Search merge)
  const searchInput = container.querySelector('#fh-search-input');
  const clearBtn = container.querySelector('#btn-clear-search');
  const aiSearchBtn = container.querySelector('#btn-ai-search');
  let deepTimer = null;
  const triggerDeepSearch = (rawQ) => {
    clearTimeout(deepTimer);
    const q = rawQ.trim();
    if (q.length < 2) {
      state.deepHits = new Map();
      state.deepQuery = '';
      return;
    }
    deepTimer = setTimeout(async () => {
      try {
        const hits = await SearchEngine.searchDeepContent(q);
        if (state.searchQuery.trim() !== q) return;
        state.deepHits = hits;
        state.deepQuery = q;
        const r = document.getElementById('files-region');
        if (r) {
          mountItemsCollection(r, getVisibleFilesForBrowse(), currentViewKey(), { footer: true });
        }
      } catch {}
    }, 150);
  };
  searchInput?.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    state.aiSearch = null;
    if (clearBtn) clearBtn.style.display = state.searchQuery ? '' : 'none';
    if (aiSearchBtn) {
      aiSearchBtn.style.display = state.searchQuery.trim().length >= 2 ? '' : 'none';
      aiSearchBtn.classList.remove('active');
    }
    container.querySelector('#ai-search-banner')?.remove();
    const r = document.getElementById('files-region');
    const updated = getVisibleFilesForBrowse();
    if (r) {
      mountItemsCollection(r, updated, currentViewKey(), { footer: true });
    }
    triggerDeepSearch(state.searchQuery);
  });
  if (state.searchQuery.trim().length >= 2 && state.deepQuery !== state.searchQuery.trim()) {
    triggerDeepSearch(state.searchQuery);
  }
  searchInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && state.searchQuery.trim().length >= 2) {
      e.preventDefault();
      runAiSemanticSearch();
    }
  });
  aiSearchBtn?.addEventListener('click', () => runAiSemanticSearch());
  container.querySelector('#btn-clear-ai-search')?.addEventListener('click', () => {
    state.aiSearch = null;
    render();
    setTimeout(() => document.getElementById('fh-search-input')?.focus(), 30);
  });
  clearBtn?.addEventListener('click', () => {
    state.searchQuery = '';
    state.aiSearch = null;
    state.aiSearchBusy = false;
    state.deepHits = new Map();
    state.deepQuery = '';
    render();
    setTimeout(() => document.getElementById('fh-search-input')?.focus(), 30);
  });

  // Install banner
  container.querySelector('#btn-banner-guide')?.addEventListener('click', openInstallGuideSheet);
  container.querySelector('#btn-banner-close')?.addEventListener('click', () => {
    state.installDismissed = true;
    try { localStorage.setItem('fh_install_dismissed', '1'); } catch {}
    render();
  });

  container.querySelectorAll('[data-crumb-id]').forEach((btn) => {
    btn.addEventListener('click', () => {
      navigateTo('files', btn.dataset.crumbId || null);
    });
  });

  container.querySelectorAll('[data-tag-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = btn.dataset.tagFilter || null;
      state.tagFilter = state.tagFilter === val ? null : val;
      render();
    });
  });
  container.querySelector('#btn-close-tags')?.addEventListener('click', () => {
    state.tagsOpen = false;
    state.tagFilter = null;
    render();
  });
}

function renderEmptyState() {
  const isFiltered = Boolean(state.searchQuery || state.tagFilter);
  const vaultEmpty = !state.allItems.some((i) => !i.trashed);
  return `
    <div class="empty-state">
      <div class="empty-icon">${isFiltered ? Icons.search(26) : Icons.folder(28)}</div>
      <h3 class="empty-title">${escapeHtml(isFiltered ? t('emptySearchTitle') : t('emptyFolderTitle'))}</h3>
      <p class="empty-desc">${escapeHtml(isFiltered ? t('emptySearchDesc') : t('emptyFolderDesc'))}</p>
      ${!isFiltered ? `
        <div class="empty-actions">
          <button type="button" class="pill-btn solid" data-empty-act="add">${Icons.plus(15)} ${escapeHtml(L('Thêm tệp', 'Add files'))}</button>
          ${vaultEmpty ? `<button type="button" class="pill-btn subtle" data-empty-act="demo">${Icons.sparkles(15)} ${escapeHtml(t('loadDemoBtn'))}</button>` : ''}
        </div>
      ` : ''}
    </div>
  `;
}

function renderListFooter(items) {
  const files = items.filter((i) => i.type === 'file');
  const size = files.reduce((sum, f) => sum + (f.size || 0), 0);
  return `
    <div class="list-footer">
      ${escapeHtml(t('itemsCount', items.length))}${files.length ? ` · ${escapeHtml(formatBytes(size))}` : ''}
    </div>
  `;
}

function renderGridItem(item, isGrid2) {
  const kind = isGrid2 ? 'grid2' : 'grid';
  const cat = getFileCategory(item);
  const selected = state.selectedIds.has(item.id);
  const thumb = Thumbnails.getCachedThumbSync(item);
  const subText = item.type === 'folder'
    ? t('itemsCount', countFolderChildren(item.id))
    : formatBytes(item.size);
  return `
    <div class="file-card ${selected ? 'selected' : ''}" data-item-id="${item.id}">
      <div class="file-card-preview ${cat}">
        ${state.selectMode ? `
          <div class="card-check-overlay">
            <span class="select-check ${selected ? 'checked' : ''}">${selected ? Icons.check(12) : ''}</span>
          </div>
        ` : `
          <button type="button" class="card-more-overlay" data-more-id="${item.id}" aria-label="Actions">
            ${Icons.more(14)}
          </button>
        `}
        <div class="thumb-slot" ${thumbSlotAttrs(item, kind, thumb)}>
          ${!thumb && (cat === 'image' || cat === 'video' || cat === 'pdf') ? '<div class="thumb-skeleton" aria-hidden="true"></div>' : ''}
          ${renderThumbInner(item, cat, thumb, kind)}
        </div>
      </div>
      <div class="file-card-body">
        <div class="file-card-name">${escapeHtml(item.name)}</div>
        <div class="file-card-meta">
          <span>${escapeHtml(subText)}</span>
          <span class="tag-dots">
            ${item.starred ? `<span class="star-badge">${Icons.star(10, true)}</span>` : ''}
            ${renderTagDots(item.tags)}
          </span>
        </div>
      </div>
    </div>
  `;
}

function renderListItem(item) {
  const cat = getFileCategory(item);
  const selected = state.selectedIds.has(item.id);
  const thumb = Thumbnails.getCachedThumbSync(item);
  const sizeLabel = item.type === 'folder'
    ? t('itemsCount', countFolderChildren(item.id))
    : formatBytes(item.size);
  let extraMeta = '';
  if (cat === 'video' && thumb?.duration > 0) extraMeta = `• ${Thumbnails.formatDuration(thumb.duration)}`;
  else if (cat === 'pdf' && thumb?.pageCount > 0) extraMeta = `• ${thumb.pageCount}p`;
  const qTrim = state.searchQuery.trim();
  const deepHit = qTrim && state.deepQuery === qTrim ? state.deepHits.get(item.id) : null;
  const aiHint = qTrim
    ? (state.aiSearch?.reasons?.[item.id] || item.aiMeta?.summary || '')
    : '';
  return `
    <div class="file-row ${selected ? 'selected' : ''}" data-item-id="${item.id}">
      ${state.selectMode ? `<span class="select-check ${selected ? 'checked' : ''}">${selected ? Icons.check(12) : ''}</span>` : ''}
      <div class="file-thumb ${cat}" ${thumbSlotAttrs(item, 'list', thumb)}>
        ${renderThumbInner(item, cat, thumb, 'list')}
      </div>
      <div class="file-info">
        <div class="file-name-line">
          <span class="file-name">${escapeHtml(item.name)}</span>
          ${item.starred ? `<span class="star-badge">${Icons.star(12, true)}</span>` : ''}
        </div>
        <div class="file-sub">
          <span>${escapeHtml(sizeLabel)}</span>
          <span data-meta-extra="${item.id}">${escapeHtml(extraMeta)}</span>
          <span>•</span>
          <span>${escapeHtml(formatDate(item.updatedAt))}</span>
          ${item.tags && item.tags.length ? `<span class="tag-dots">${renderTagDots(item.tags)}</span>` : ''}
        </div>
        ${deepHit ? `<div class="file-deep-hit"><span class="deep-loc-pill">${escapeHtml(deepHit.locLabel)}</span><span>${escapeHtml(deepHit.snippet)}</span></div>` : ''}
        ${!deepHit && aiHint ? `<div class="file-ai-hint">✦ ${escapeHtml(aiHint)}</div>` : ''}
      </div>
      ${!state.selectMode ? `
        <button type="button" class="row-more-btn" data-more-id="${item.id}" aria-label="Actions">
          ${Icons.more(17)}
        </button>
      ` : ''}
    </div>
  `;
}

/**
 * Mounts an item collection into `hostEl`, automatically engaging Windowed
 * Virtual Scroll whenever a list/grid has >= VIRTUAL_THRESHOLD (60) items.
 * Preserves the full ordered ID list on `hostEl._orderedItemIds` for Viewer.
 */
function mountItemsCollection(hostEl, items, key = null, { footer = true, emptyHtml = null } = {}) {
  if (!hostEl) return;
  destroyAllVirtualLists();

  if (!items || items.length === 0) {
    hostEl._orderedItemIds = [];
    hostEl.innerHTML = emptyHtml ?? renderEmptyState();
    return;
  }

  const mode = resolveView(items, key);
  const footerHtml = footer ? renderListFooter(items) : '';

  if (mode === 'media') {
    const folders = [];
    const videos = [];
    const photos = [];
    const others = [];
    for (const it of items) {
      const cat = getFileCategory(it);
      if (it.type === 'folder') folders.push(it);
      else if (cat === 'video') videos.push(it);
      else if (cat === 'image') photos.push(it);
      else others.push(it);
    }
    hostEl._orderedItemIds = [...folders, ...videos, ...photos, ...others].map((i) => i.id);

    const sectionCount = [folders, videos, photos, others].filter((s) => s.length > 0).length;
    const head = (label, n) => (sectionCount > 1 ? `
      <div class="media-section-head">
        <span>${escapeHtml(label)}</span>
        <span class="media-section-count">${n}</span>
      </div>
    ` : '');

    hostEl.innerHTML = `
      <div class="media-layout">
        ${folders.length ? `
          <section class="media-section">
            ${head(L('Thư mục', 'Folders'), folders.length)}
            <div class="folder-rail">${folders.map(renderFolderChip).join('')}</div>
          </section>
        ` : ''}
        ${videos.length ? `
          <section class="media-section">
            ${head('Video', videos.length)}
            <div class="yt-feed" data-vlist="videos">${videos.length < VIRTUAL_THRESHOLD ? videos.map(renderYtCard).join('') : ''}</div>
          </section>
        ` : ''}
        ${photos.length ? `
          <section class="media-section">
            ${head(L('Ảnh', 'Photos'), photos.length)}
            <div class="photo-grid" data-vlist="photos">${photos.length < VIRTUAL_THRESHOLD ? photos.map(renderPhotoTile).join('') : ''}</div>
          </section>
        ` : ''}
        ${others.length ? `
          <section class="media-section">
            ${head(L('Tệp khác', 'Other files'), others.length)}
            <div class="ios-card file-list" data-vlist="others">${others.length < VIRTUAL_THRESHOLD ? others.map(renderListItem).join('') : ''}</div>
          </section>
        ` : ''}
      </div>
      ${footerHtml}
    `;

    if (videos.length >= VIRTUAL_THRESHOLD) {
      mountVirtualList(hostEl.querySelector('[data-vlist="videos"]'), videos, renderYtCard, {
        isList: false,
        onWindowPainted: (el) => hydrateThumbnails(el),
      });
    }
    if (photos.length >= VIRTUAL_THRESHOLD) {
      mountVirtualList(hostEl.querySelector('[data-vlist="photos"]'), photos, renderPhotoTile, {
        isList: false,
        onWindowPainted: (el) => hydrateThumbnails(el),
      });
    }
    if (others.length >= VIRTUAL_THRESHOLD) {
      mountVirtualList(hostEl.querySelector('[data-vlist="others"]'), others, renderListItem, {
        isList: true,
        onWindowPainted: (el) => hydrateThumbnails(el),
      });
    }
    hydrateThumbnails(hostEl);
    return;
  }

  hostEl._orderedItemIds = items.map((i) => i.id);

  if (mode === 'grid3' || mode === 'grid2') {
    const isGrid2 = mode === 'grid2';
    if (items.length >= VIRTUAL_THRESHOLD) {
      hostEl.innerHTML = `<div class="file-grid ${isGrid2 ? 'grid-2' : ''}" data-vlist="grid"></div>${footerHtml}`;
      mountVirtualList(hostEl.querySelector('[data-vlist="grid"]'), items, (it) => renderGridItem(it, isGrid2), {
        isList: false,
        onWindowPainted: (el) => hydrateThumbnails(el),
      });
    } else {
      hostEl.innerHTML = `<div class="file-grid ${isGrid2 ? 'grid-2' : ''}">${items.map((it) => renderGridItem(it, isGrid2)).join('')}</div>${footerHtml}`;
      hydrateThumbnails(hostEl);
    }
    return;
  }

  // List mode
  if (items.length >= VIRTUAL_THRESHOLD) {
    hostEl.innerHTML = `<div class="ios-card file-list" data-vlist="list"></div>${footerHtml}`;
    mountVirtualList(hostEl.querySelector('[data-vlist="list"]'), items, renderListItem, {
      isList: true,
      onWindowPainted: (el) => hydrateThumbnails(el),
    });
  } else {
    hostEl.innerHTML = `<div class="ios-card file-list">${items.map(renderListItem).join('')}</div>${footerHtml}`;
    hydrateThumbnails(hostEl);
  }
}

// ---------- Media layout: folder rail + YouTube-style video feed + photo gallery ----------

function renderSelectCheck(selected, extraClass = '') {
  return `<span class="select-check ${extraClass} ${selected ? 'checked' : ''}">${selected ? Icons.check(12) : ''}</span>`;
}

function renderFolderChip(folder) {
  const selected = state.selectedIds.has(folder.id);
  return `
    <div class="folder-chip ${selected ? 'selected' : ''}" data-item-id="${folder.id}">
      ${state.selectMode ? renderSelectCheck(selected) : ''}
      <span class="folder-chip-icon">${Icons.folder(18)}</span>
      <span class="folder-chip-text">
        <span class="folder-chip-name">${escapeHtml(folder.name)}</span>
        <span class="folder-chip-meta">${escapeHtml(t('itemsCount', countFolderChildren(folder.id)))}</span>
      </span>
      ${!state.selectMode ? `<button type="button" class="folder-chip-more" data-more-id="${folder.id}" aria-label="Actions">${Icons.more(15)}</button>` : ''}
    </div>
  `;
}

function renderYtCard(video) {
  const selected = state.selectedIds.has(video.id);
  const thumb = Thumbnails.getCachedThumbSync(video);
  return `
    <article class="yt-card ${selected ? 'selected' : ''}" data-item-id="${video.id}">
      <div class="yt-thumb video" ${thumbSlotAttrs(video, 'yt', thumb)}>
        ${renderThumbInner(video, 'video', thumb, 'yt')}
      </div>
      ${state.selectMode ? renderSelectCheck(selected, 'yt-check') : ''}
      <div class="yt-body">
        <div class="yt-text">
          <div class="yt-title">${escapeHtml(video.name)}</div>
          <div class="yt-meta">
            ${video.starred ? `<span class="star-badge">${Icons.star(11, true)}</span>` : ''}
            <span>${escapeHtml(formatBytes(video.size))}</span>
            <span>•</span>
            <span>${escapeHtml(formatDate(video.updatedAt))}</span>
            ${video.tags && video.tags.length ? `<span class="tag-dots">${renderTagDots(video.tags)}</span>` : ''}
          </div>
        </div>
        ${!state.selectMode ? `<button type="button" class="yt-more" data-more-id="${video.id}" aria-label="Actions">${Icons.more(18)}</button>` : ''}
      </div>
    </article>
  `;
}

function renderPhotoTile(photo) {
  const selected = state.selectedIds.has(photo.id);
  const thumb = Thumbnails.getCachedThumbSync(photo);
  return `
    <div class="photo-tile ${selected ? 'selected' : ''}" data-item-id="${photo.id}" role="button" aria-label="${escapeHtml(photo.name)}">
      <div class="photo-thumb image" ${thumbSlotAttrs(photo, 'tile', thumb)}>
        ${renderThumbInner(photo, 'image', thumb, 'tile')}
      </div>
      ${photo.starred ? `<span class="photo-star">${Icons.star(12, true)}</span>` : ''}
      ${state.selectMode ? renderSelectCheck(selected, 'photo-check') : ''}
    </div>
  `;
}

function renderTagDots(tags = []) {
  return tags.map((tid) => {
    const tg = COLOR_TAGS.find((c) => c.id === tid);
    return tg ? `<span class="tag-dot" style="background:${tg.color};"></span>` : '';
  }).join('');
}

// Long-press on any item enters multi-select with that item selected
let suppressClickUntil = 0;

function collectSiblingIds(rootEl) {
  if (Array.isArray(rootEl?._orderedItemIds) && rootEl._orderedItemIds.length > 0) {
    return rootEl._orderedItemIds;
  }
  const ids = [];
  const seen = new Set();
  rootEl.querySelectorAll('[data-item-id]').forEach((el) => {
    const id = el.dataset.itemId;
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  });
  return ids;
}

function openFile(item, { edit = false, siblings = null } = {}) {
  if (!item || item.type !== 'file') return;
  Viewer.openViewer(item, { edit, siblings });
}

/**
 * Single delegated event controller on the region container (works seamlessly
 * with Windowed Virtual Scroll — zero per-card listener churn!).
 */
function bindItemEvents(rootEl) {
  if (!rootEl || rootEl.dataset.delegated === '1') return;
  rootEl.dataset.delegated = '1';

  // Delegated long-press for multi-select
  let lpTimer = null;
  let sx = 0;
  let sy = 0;
  const cancelLp = () => {
    if (lpTimer) {
      clearTimeout(lpTimer);
      lpTimer = null;
    }
  };

  rootEl.addEventListener('pointerdown', (e) => {
    if (state.selectMode) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('[data-more-id]')) return;
    const row = e.target.closest('[data-item-id]');
    if (!row || !rootEl.contains(row)) return;
    const id = row.dataset.itemId;
    sx = e.clientX;
    sy = e.clientY;
    cancelLp();
    lpTimer = setTimeout(() => {
      lpTimer = null;
      suppressClickUntil = Date.now() + 700;
      haptic(12);
      enterSelectMode(id);
    }, 480);
  });

  rootEl.addEventListener('pointermove', (e) => {
    if (!lpTimer) return;
    if (Math.hypot(e.clientX - sx, e.clientY - sy) > 10) cancelLp();
  }, { passive: true });
  rootEl.addEventListener('pointerup', cancelLp);
  rootEl.addEventListener('pointercancel', cancelLp);
  rootEl.addEventListener('contextmenu', (e) => {
    if (e.target.closest('[data-item-id]')) e.preventDefault();
  });

  // Delegated click handler
  rootEl.addEventListener('click', (e) => {
    const emptyBtn = e.target.closest('[data-empty-act]');
    if (emptyBtn && rootEl.contains(emptyBtn)) {
      if (emptyBtn.dataset.emptyAct === 'add') openAddActionSheet();
      else if (emptyBtn.dataset.emptyAct === 'demo') handleLoadDemo();
      return;
    }

    const moreBtn = e.target.closest('[data-more-id]');
    if (moreBtn && rootEl.contains(moreBtn)) {
      e.stopPropagation();
      const item = state.itemsById.get(moreBtn.dataset.moreId);
      if (item) openItemActionSheet(item);
      return;
    }

    const row = e.target.closest('[data-item-id]');
    if (!row || !rootEl.contains(row)) return;
    if (Date.now() < suppressClickUntil) return;

    const id = row.dataset.itemId;
    const item = state.itemsById.get(id);
    if (!item) return;

    // Desktop: Ctrl/Cmd/Shift + click selects like a native file manager
    if (!state.selectMode && (e.ctrlKey || e.metaKey || e.shiftKey)) {
      e.preventDefault();
      enterSelectMode(id);
      return;
    }

    if (state.selectMode) {
      const nowSelected = !state.selectedIds.has(id);
      if (nowSelected) state.selectedIds.add(id);
      else state.selectedIds.delete(id);
      // Instant in-place DOM update: zero re-render, zero scroll jump!
      row.classList.toggle('selected', nowSelected);
      const chk = row.querySelector('.select-check');
      if (chk) {
        chk.classList.toggle('checked', nowSelected);
        chk.innerHTML = nowSelected ? Icons.check(12) : '';
      }
      renderTopNav();
      renderSelectionBar();
      return;
    }

    if (item.type === 'folder') {
      navigateTo('files', item.id);
    } else {
      openFile(item, { siblings: collectSiblingIds(rootEl) });
    }
  });
}

// ---------- TAB 2: POWER TOOLS & STORAGE ----------
function renderToolsTab(container) {
  const st = state.stats || { totalSize: 0, totalFiles: 0, totalFolders: 0, categories: {}, browserQuota: 0 };
  const total = Math.max(st.totalSize, 1);
  const catOrder = [
    ['image', t('catImage')],
    ['video', t('catVideo')],
    ['audio', t('catAudio')],
    ['pdf', t('catPdf')],
    ['archive', t('catArchive')],
    ['code', t('catCode')],
    ['doc', t('catDoc')],
    ['other', t('catOther')],
  ];

  const barHtml = st.totalSize > 0
    ? catOrder.map(([k]) => {
        const info = st.categories[k];
        if (!info || info.size <= 0) return '';
        const pct = Math.max(1.5, (info.size / total) * 100);
        return `<div class="storage-seg" style="width:${pct}%;background:${info.color};"></div>`;
      }).join('')
    : '';

  const legendHtml = catOrder.map(([k, label]) => {
    const info = st.categories[k] || { size: 0, color: '#CBD5E1' };
    return `
      <div class="legend-item">
        <span class="legend-left">
          <span class="legend-dot" style="background:${info.color};"></span>
          <span>${escapeHtml(label)}</span>
        </span>
        <span class="legend-size">${escapeHtml(formatBytes(info.size))}</span>
      </div>
    `;
  }).join('');

  container.innerHTML = `
    <div class="storage-card">
      <div class="storage-header">
        <div>
          <div style="font-size:12px;font-weight:600;color:var(--text-secondary);">${escapeHtml(t('storageUsed'))}</div>
          <div class="storage-used">${escapeHtml(formatBytes(st.totalSize))}</div>
        </div>
        <div class="storage-quota">
          ${escapeHtml(t('itemsCount', st.totalFiles))}
          ${st.browserQuota ? `<br/>${escapeHtml(t('storageQuota', formatBytes(st.browserQuota)))}` : ''}
        </div>
      </div>
      <div class="storage-bar">${barHtml}</div>
      <div class="storage-legend">${legendHtml}</div>
    </div>

    <div class="tools-grid">
      <button type="button" class="tool-card tool-card-ai" id="tool-ai">
        <div class="tool-icon" style="background:linear-gradient(135deg,rgba(124,58,237,0.18),rgba(0,122,255,0.18));color:#6D28D9;">${Icons.sparkles(20)}</div>
        <div class="tool-body">
          <div class="tool-title">${escapeHtml(L('Trợ lý Chrome AI (Gemini Nano)', 'Chrome Built-in AI (Gemini Nano)'))}</div>
          <div class="tool-desc">${escapeHtml(L('Nhận dạng tài liệu/ảnh, tự động sắp xếp thư mục & tìm kiếm ngữ nghĩa 100% trên máy', 'Recognize files & images, smart folder organize & semantic search on-device'))}</div>
        </div>
        ${Icons.chevronRight(16)}
      </button>

      <button type="button" class="tool-card" id="tool-deep-search">
        <div class="tool-icon" style="background:rgba(14,165,233,0.14);color:#0284C7;">${Icons.fileSearch(20)}</div>
        <div class="tool-body">
          <div class="tool-title">${escapeHtml(L('Tìm kiếm sâu trong nội dung (Full-text)', 'Deep Full-Text Search Index'))}</div>
          <div class="tool-desc">${escapeHtml(L('Đánh index PDF, DOCX, XLSX, EPUB, TXT kèm tự động OCR ảnh & trang PDF scan/có ảnh', 'Index PDF, DOCX, XLSX, EPUB, TXT with auto-OCR for images & scanned/image PDFs'))}</div>
        </div>
        ${Icons.chevronRight(16)}
      </button>

      <button type="button" class="tool-card" id="tool-ocr">
        <div class="tool-icon" style="background:rgba(16,185,129,0.14);color:#059669;">${Icons.scanText(20)}</div>
        <div class="tool-body">
          <div class="tool-title">${escapeHtml(L('OCR — Trích xuất chữ từ Ảnh & PDF', 'OCR — Images & Scanned PDFs'))}</div>
          <div class="tool-desc">${escapeHtml(L('Quét chữ Tiếng Việt & Anh từ ảnh chụp, PDF scan hoặc ảnh nhúng trong PDF và đẩy vào tìm kiếm', 'Scan Vietnamese & English text from images, scanned PDFs, or embedded PDF images'))}</div>
        </div>
        ${Icons.chevronRight(16)}
      </button>

      <button type="button" class="tool-card" id="tool-pdf-studio">
        <div class="tool-icon" style="background:rgba(239,68,68,0.13);color:#DC2626;">${Icons.pdf(20)}</div>
        <div class="tool-body">
          <div class="tool-title">${escapeHtml(L('PDF Studio (Gộp / Tách / Xoay / Xóa)', 'PDF Studio (Merge / Split / Rotate)'))}</div>
          <div class="tool-desc">${escapeHtml(L('Gộp nhiều ảnh hoặc PDF thành 1 tệp, tách trang, xoay hoặc xóa trang trực tiếp', 'Merge images/PDFs into 1 PDF, split, rotate, or delete pages off-thread'))}</div>
        </div>
        ${Icons.chevronRight(16)}
      </button>

      <button type="button" class="tool-card" id="tool-image-studio">
        <div class="tool-icon" style="background:rgba(236,72,153,0.14);color:#DB2777;">${Icons.wand(20)}</div>
        <div class="tool-body">
          <div class="tool-title">${escapeHtml(L('Studio Ảnh chuyên nghiệp (Pro)', 'Image Studio Pro'))}</div>
          <div class="tool-desc">${escapeHtml(L('Cắt xoay theo tỷ lệ, chỉnh màu/nét, 10 bộ lọc, che mờ bảo mật, vẽ chú thích & đóng dấu Watermark', 'Crop & straighten, color/sharpen, 10 filters, privacy mosaic blur, brush & watermark'))}</div>
        </div>
        ${Icons.chevronRight(16)}
      </button>

      <button type="button" class="tool-card" id="tool-media-ffmpeg">
        <div class="tool-icon" style="background:rgba(168,85,247,0.14);color:#9333EA;">${Icons.film(20)}</div>
        <div class="tool-body">
          <div class="tool-title">${escapeHtml(L('Studio Video chuyên nghiệp (FFmpeg)', 'Video Studio Pro (FFmpeg)'))}</div>
          <div class="tool-desc">${escapeHtml(L('Cắt chính xác, chỉnh tốc độ, nén 1080p/720p/480p, xoay/cắt khung 9:16, xuất GIF, chụp khung & gộp video', 'Trim & speed, compress/convert, rotate/aspect crop, 2-pass GIF, frame grab, audio & merge'))}</div>
        </div>
        ${Icons.chevronRight(16)}
      </button>

      <button type="button" class="tool-card" id="tool-qr">
        <div class="tool-icon" style="background:rgba(20,184,166,0.14);color:#0D9488;">${Icons.qr(20)}</div>
        <div class="tool-body">
          <div class="tool-title">${escapeHtml(L('Tạo mã QR nhanh', 'Quick QR Code Generator'))}</div>
          <div class="tool-desc">${escapeHtml(L('Sinh mã QR tức thì từ liên kết, ghi chú hoặc đoạn văn bản để chia sẻ/lưu ảnh', 'Generate QR codes from links, notes, or text snippets and save PNG'))}</div>
        </div>
        ${Icons.chevronRight(16)}
      </button>

      <button type="button" class="tool-card" id="tool-duplicates">
        <div class="tool-icon" style="background:rgba(255,59,48,0.11);color:#DC2626;">${Icons.layers(20)}</div>
        <div class="tool-body">
          <div class="tool-title">${escapeHtml(t('toolDupTitle'))}</div>
          <div class="tool-desc">${escapeHtml(t('toolDupDesc'))}</div>
        </div>
        ${Icons.chevronRight(16)}
      </button>

      <button type="button" class="tool-card" id="tool-large">
        <div class="tool-icon" style="background:rgba(245,158,11,0.13);color:#D97706;">${Icons.sliders(20)}</div>
        <div class="tool-body">
          <div class="tool-title">${escapeHtml(t('toolBigTitle'))}</div>
          <div class="tool-desc">${escapeHtml(t('toolBigDesc'))}</div>
        </div>
        ${Icons.chevronRight(16)}
      </button>

      <button type="button" class="tool-card" id="tool-batch-rename">
        <div class="tool-icon" style="background:rgba(0,122,255,0.12);color:#007AFF;">${Icons.edit(20)}</div>
        <div class="tool-body">
          <div class="tool-title">${escapeHtml(t('toolRenameTitle'))}</div>
          <div class="tool-desc">${escapeHtml(t('toolRenameDesc'))}</div>
        </div>
        ${Icons.chevronRight(16)}
      </button>

      <button type="button" class="tool-card" id="tool-image-opt">
        <div class="tool-icon" style="background:rgba(14,165,233,0.13);color:#0284C7;">${Icons.image(20)}</div>
        <div class="tool-body">
          <div class="tool-title">${escapeHtml(t('toolImgTitle'))}</div>
          <div class="tool-desc">${escapeHtml(t('toolImgDesc'))}</div>
        </div>
        ${Icons.chevronRight(16)}
      </button>

      <button type="button" class="tool-card" id="tool-editor">
        <div class="tool-icon" style="background:rgba(88,86,214,0.12);color:#4F46E5;">${Icons.code(20)}</div>
        <div class="tool-body">
          <div class="tool-title">${escapeHtml(t('toolEditorTitle'))}</div>
          <div class="tool-desc">${escapeHtml(t('toolEditorDesc'))}</div>
        </div>
        ${Icons.chevronRight(16)}
      </button>

      <button type="button" class="tool-card" id="tool-lock">
        <div class="tool-icon" style="background:rgba(88,86,214,0.12);color:#4F46E5;">${Icons.lock(20)}</div>
        <div class="tool-body">
          <div class="tool-title">${escapeHtml(L('Khóa ứng dụng', 'App lock'))}</div>
          <div class="tool-desc">${escapeHtml(L(`Mã 6 số hoặc ${Lock.biometricLabel()} • ${Lock.getStatusLabel()}`, `Passcode or ${Lock.biometricLabel()} • ${Lock.getStatusLabel()}`))}</div>
        </div>
        ${Icons.chevronRight(16)}
      </button>

      <button type="button" class="tool-card" id="tool-backup-zip">
        <div class="tool-icon" style="background:rgba(36,180,126,0.13);color:#059669;">${Icons.archive(20)}</div>
        <div class="tool-body">
          <div class="tool-title">${escapeHtml(t('toolZipTitle'))}</div>
          <div class="tool-desc">${escapeHtml(t('toolZipDesc'))}</div>
        </div>
        ${Icons.chevronRight(16)}
      </button>
    </div>
  `;

  container.querySelector('#tool-ai').addEventListener('click', openAiStudioSheet);
  container.querySelector('#tool-deep-search').addEventListener('click', openDeepSearchManagerSheet);
  container.querySelector('#tool-ocr').addEventListener('click', openOcrPickerSheet);
  container.querySelector('#tool-pdf-studio').addEventListener('click', openPdfStudioLauncher);
  container.querySelector('#tool-image-studio').addEventListener('click', openImageStudioPickerSheet);
  container.querySelector('#tool-media-ffmpeg').addEventListener('click', openVideoStudioLauncher);
  container.querySelector('#tool-qr').addEventListener('click', () => QrTools.openQrSheet({ parentFolderId: state.currentFolderId, onSaved: () => refreshData() }));
  container.querySelector('#tool-duplicates').addEventListener('click', openDuplicateFinderSheet);
  container.querySelector('#tool-large').addEventListener('click', openLargeFilesSheet);
  container.querySelector('#tool-batch-rename').addEventListener('click', () => {
    const candidates = state.allItems.filter((i) => !i.trashed && (i.parentId ?? null) === (state.currentFolderId ?? null));
    openBatchRenameSheet(candidates.length ? candidates : state.allItems.filter((i) => !i.trashed));
  });
  container.querySelector('#tool-image-opt').addEventListener('click', openImagePickerForOptimizer);
  container.querySelector('#tool-editor').addEventListener('click', handleCreateNote);
  container.querySelector('#tool-backup-zip').addEventListener('click', handleFullBackupZip);
  container.querySelector('#tool-lock').addEventListener('click', () => Lock.openSecuritySheet(() => render()));
}

// ---------- TAB 4: MANAGE, TRASH & SETTINGS ----------
function renderManageTab(container) {
  const trashed = state.allItems
    .filter((i) => i.trashed)
    .sort((a, b) => (b.trashedAt || 0) - (a.trashedAt || 0));

  container.innerHTML = `
    <div class="ios-section-title" style="display:flex;justify-content:space-between;align-items:center;">
      <span>${escapeHtml(t('trashTitle'))} (${trashed.length})</span>
      ${trashed.length ? `<button type="button" class="pill-btn danger" id="btn-empty-trash" style="height:26px;font-size:11.5px;">${escapeHtml(t('emptyTrashBtn'))}</button>` : ''}
    </div>

    <div class="ios-card">
      ${trashed.length === 0 ? `
        <div style="padding:16px;text-align:center;color:var(--text-secondary);font-size:13.5px;">
          ${escapeHtml(t('trashEmpty'))}
        </div>
      ` : trashed.map((item) => `
        <div class="file-row" data-trash-id="${item.id}">
          <div class="file-thumb ${getFileCategory(item)}">${categoryIcon(getFileCategory(item), 19)}</div>
          <div class="file-info">
            <div class="file-name">${escapeHtml(item.name)}</div>
            <div class="file-sub">${escapeHtml(item.type === 'folder' ? 'Folder' : formatBytes(item.size))} • ${escapeHtml(formatDate(item.trashedAt))}</div>
          </div>
          <button type="button" class="pill-btn" data-restore-id="${item.id}" style="height:28px;font-size:12px;">${escapeHtml(t('actRestore'))}</button>
          <button type="button" class="icon-btn" data-perm-del-id="${item.id}" style="color:var(--danger);width:30px;height:30px;" aria-label="Delete">${Icons.trash(15)}</button>
        </div>
      `).join('')}
    </div>

    <div class="ios-section-title">${escapeHtml(L('Bảo mật', 'Security'))}</div>
    <div class="ios-card">
      <button type="button" class="setting-row" id="set-lock">
        <div class="setting-left">
          <div class="setting-icon" style="background:rgba(88,86,214,0.12);color:#4F46E5;">${Icons.lock(17)}</div>
          <div>
            <div class="setting-title">${escapeHtml(L('Khóa ứng dụng', 'App lock'))}</div>
            <div class="setting-sub">${escapeHtml(L(`Mã 6 số, ${Lock.biometricLabel()}, tự khóa`, `6-digit passcode, ${Lock.biometricLabel()}, auto-lock`))}</div>
          </div>
        </div>
        <div class="setting-right">
          <span>${escapeHtml(Lock.getStatusLabel())}</span>
          ${Icons.chevronRight(15)}
        </div>
      </button>
    </div>

    <div class="ios-section-title">${escapeHtml(t('settingsSection'))}</div>
    <div class="ios-card">
      <button type="button" class="setting-row" id="set-lang">
        <div class="setting-left">
          <div class="setting-icon" style="background:rgba(0,122,255,0.12);color:#007AFF;">${Icons.globe(17)}</div>
          <div>
            <div class="setting-title">${escapeHtml(t('langLabel'))}</div>
            <div class="setting-sub">${escapeHtml(t('langSub'))}</div>
          </div>
        </div>
        <div class="setting-right">
          <span>${getLang() === 'vi' ? 'Tiếng Việt' : 'English'}</span>
          ${Icons.chevronRight(15)}
        </div>
      </button>

      <button type="button" class="setting-row" id="set-theme">
        <div class="setting-left">
          <div class="setting-icon" style="background:rgba(88,86,214,0.14);color:#5856D6;">${Icons.sparkles ? Icons.sparkles(17) : '◐'}</div>
          <div>
            <div class="setting-title">${escapeHtml(t('themeLabel'))}</div>
            <div class="setting-sub">${escapeHtml(t('themeSub'))}</div>
          </div>
        </div>
        <div class="setting-right">
          <span>${escapeHtml(themeLabel())}</span>
          ${Icons.chevronRight(15)}
        </div>
      </button>

      <button type="button" class="setting-row" id="set-install">
        <div class="setting-left">
          <div class="setting-icon" style="background:rgba(36,180,126,0.13);color:#059669;">${Icons.phone(17)}</div>
          <div>
            <div class="setting-title">${escapeHtml(t('installTitle'))}</div>
            <div class="setting-sub">${escapeHtml(t('installSub'))}</div>
          </div>
        </div>
        <div class="setting-right">${Icons.chevronRight(15)}</div>
      </button>

      <button type="button" class="setting-row" id="set-demo">
        <div class="setting-left">
          <div class="setting-icon" style="background:rgba(245,158,11,0.13);color:#D97706;">${Icons.sparkles(17)}</div>
          <div>
            <div class="setting-title">${escapeHtml(t('demoTitle'))}</div>
            <div class="setting-sub">${escapeHtml(t('demoSub'))}</div>
          </div>
        </div>
        <div class="setting-right">${Icons.chevronRight(15)}</div>
      </button>

      <button type="button" class="setting-row" id="set-reset">
        <div class="setting-left">
          <div class="setting-icon" style="background:rgba(255,59,48,0.11);color:#DC2626;">${Icons.trash(17)}</div>
          <div>
            <div class="setting-title" style="color:var(--danger);">${escapeHtml(t('resetTitle'))}</div>
            <div class="setting-sub">${escapeHtml(t('resetSub'))}</div>
          </div>
        </div>
        <div class="setting-right">${Icons.chevronRight(15)}</div>
      </button>
    </div>

    <div class="info-callout">
      ${t('iosNoteHtml')}
      <div style="margin-top:6px;font-size:11.5px;opacity:0.85;">
        FilesHelper PWA • <strong>fileshelper.github.io</strong> • v2.4.0
      </div>
    </div>
  `;

  container.querySelector('#btn-empty-trash')?.addEventListener('click', async () => {
    const ok = await openConfirmSheet({
      title: t('emptyTrashBtn'),
      message: getLang() === 'vi' ? 'Toàn bộ tệp trong thùng rác sẽ bị xóa vĩnh viễn và không thể khôi phục.' : 'All items in Trash will be permanently erased.',
      confirmText: t('emptyTrashBtn'),
      danger: true,
    });
    if (!ok) return;
    await Storage.emptyTrash();
    showToast(t('toastDeleted'), 'success');
    await refreshData();
  });

  container.querySelectorAll('[data-restore-id]').forEach((b) => {
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      await Storage.restoreItems([b.dataset.restoreId]);
      showToast(t('toastRestored', 1), 'success');
      await refreshData();
    });
  });

  container.querySelectorAll('[data-perm-del-id]').forEach((b) => {
    b.addEventListener('click', async (e) => {
      e.stopPropagation();
      Thumbnails.clearMemoryThumbCache(b.dataset.permDelId);
      await Storage.deleteForever([b.dataset.permDelId]);
      showToast(t('toastDeleted'), 'success');
      await refreshData();
    });
  });

  container.querySelector('#set-lang').addEventListener('click', () => {
    setLang(getLang() === 'vi' ? 'en' : 'vi');
    haptic(8);
    render();
  });
  container.querySelector('#set-theme')?.addEventListener('click', () => {
    openActionSheet(t('themeLabel'), [[
      { label: t('themeSystem'), selected: state.theme === 'system', onClick: () => setTheme('system') },
      { label: t('themeLight'), selected: state.theme === 'light', onClick: () => setTheme('light') },
      { label: t('themeDark'), selected: state.theme === 'dark', onClick: () => setTheme('dark') },
    ]]);
  });
  container.querySelector('#set-lock').addEventListener('click', () => Lock.openSecuritySheet(() => render()));
  container.querySelector('#set-install').addEventListener('click', openInstallGuideSheet);
  container.querySelector('#set-demo').addEventListener('click', handleLoadDemo);
  container.querySelector('#set-reset').addEventListener('click', async () => {
    const ok = await openConfirmSheet({
      title: t('resetTitle'),
      message: getLang() === 'vi' ? 'Hành động này sẽ xóa toàn bộ tệp và thư mục lưu cục bộ trong FilesHelper.' : 'This will erase every local file and folder stored in FilesHelper.',
      confirmText: t('confirm'),
      danger: true,
    });
    if (!ok) return;
    await Storage.resetAllData();
    Thumbnails.clearMemoryThumbCache();
    state.currentFolderId = null;
    replaceRoute();
    showToast(t('toastResetDone'), 'success');
    await refreshData();
  });
}

// ==========================================================================
// Selection Bar & Bottom Tabs
// ==========================================================================

function getCurrentSelectableItems() {
  if (state.tab === 'files') return getVisibleFilesForBrowse();
  return state.allItems.filter((i) => !i.trashed && i.type === 'file');
}

function exitSelectMode() {
  const savedY = window.scrollY;
  state.selectMode = false;
  state.selectedIds.clear();
  render();
  if (savedY > 0) {
    window.scrollTo({ top: savedY, behavior: 'instant' });
    window.dispatchEvent(new Event('scroll'));
  }
}

function renderSelectionBar() {
  const bar = document.getElementById('selection-bar');
  const count = state.selectedIds.size;
  if (!state.selectMode || count === 0) {
    bar.classList.remove('visible');
    return;
  }
  bar.classList.add('visible');
  bar.innerHTML = `
    <button type="button" class="sel-action-btn" data-sel="move">${Icons.move(18)}<span>${escapeHtml(t('selMove'))}</span></button>
    <button type="button" class="sel-action-btn" data-sel="rename">${Icons.edit(18)}<span>${escapeHtml(t('selRename'))}</span></button>
    <button type="button" class="sel-action-btn" data-sel="zip">${Icons.archive(18)}<span>${escapeHtml(t('selZip'))}</span></button>
    <button type="button" class="sel-action-btn" data-sel="tag">${Icons.tag(18)}<span>${escapeHtml(t('selTag'))}</span></button>
    <button type="button" class="sel-action-btn" data-sel="share">${Icons.share(18)}<span>${escapeHtml(t('selShare'))}</span></button>
    <button type="button" class="sel-action-btn danger" data-sel="trash">${Icons.trash(18)}<span>${escapeHtml(t('selDelete'))}</span></button>
  `;

  const ids = Array.from(state.selectedIds);
  const selectedItems = state.allItems.filter((i) => state.selectedIds.has(i.id));

  bar.querySelector('[data-sel="move"]').addEventListener('click', () => openFolderPickerSheet(ids, 'move'));
  bar.querySelector('[data-sel="rename"]').addEventListener('click', () => openBatchRenameSheet(selectedItems));
  bar.querySelector('[data-sel="zip"]').addEventListener('click', () => handleCompressZip(ids));
  bar.querySelector('[data-sel="tag"]').addEventListener('click', () => openTagPickerSheet(ids));
  bar.querySelector('[data-sel="share"]').addEventListener('click', () => handleShareItems(selectedItems));
  bar.querySelector('[data-sel="trash"]').addEventListener('click', async () => {
    await Storage.trashItems(ids);
    showToast(t('toastTrashed', ids.length), 'success');
    exitSelectMode();
    await refreshData();
  });
}

function renderBottomTabs() {
  const trashCount = state.stats?.trashCount || 0;
  const tabs = [
    { id: 'files',  label: t('tabFiles'),  icon: Icons.folder(20) },
    { id: 'tools',  label: t('tabTools'),  icon: Icons.wrench(20) },
    { id: 'manage', label: t('tabManage'), icon: Icons.sliders(20), badge: trashCount },
  ];
  const el = document.getElementById('bottom-tabs-inner');
  el.innerHTML = tabs.map((tb) => `
    <button type="button" class="tab-btn ${state.tab === tb.id ? 'active' : ''}" data-tab="${tb.id}">
      ${tb.icon}
      <span>${escapeHtml(tb.label)}</span>
      ${tb.badge > 0 ? `<span class="tab-badge">${tb.badge > 99 ? '99+' : tb.badge}</span>` : ''}
    </button>
  `).join('');

  el.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      navigateTo(btn.dataset.tab, state.currentFolderId);
    });
  });

  renderSidebarExtra();
}

// Desktop sidebar footer (hidden on phones by CSS): storage meter + quick lock
function renderSidebarExtra() {
  const el = document.getElementById('sidebar-extra');
  if (!el) return;
  const st = state.stats || { totalSize: 0, totalFiles: 0, browserQuota: 0, browserUsage: 0 };
  const quota = st.browserQuota || 0;
  const pct = quota > 0 ? Math.min(100, Math.max(1, ((st.browserUsage || st.totalSize) / quota) * 100)) : 0;
  el.innerHTML = `
    <div class="sidebar-storage">
      <div class="sidebar-storage-label">${escapeHtml(t('storageUsed'))}</div>
      <div class="sidebar-storage-value">${escapeHtml(formatBytes(st.totalSize))} <span>• ${escapeHtml(t('itemsCount', st.totalFiles))}</span></div>
      ${quota ? `
        <div class="sidebar-storage-bar"><div style="width:${pct.toFixed(1)}%;"></div></div>
        <div class="sidebar-storage-quota">${escapeHtml(t('storageQuota', formatBytes(quota)))}</div>
      ` : ''}
    </div>
    ${Lock.isLockEnabled() ? `
      <button type="button" class="sidebar-lock-btn" id="btn-sidebar-lock">${Icons.lock(16)}<span>${escapeHtml(L('Khóa ngay', 'Lock now'))}</span></button>
    ` : ''}
  `;
  el.querySelector('#btn-sidebar-lock')?.addEventListener('click', () => Lock.lockNow());
}

// ==========================================================================
// Core User Flows & Sheets
// ==========================================================================

function triggerFileInput(id) {
  const input = document.getElementById(id);
  if (input) {
    Lock.beginNativeInteraction();
    input.value = '';
    input.click();
  }
}

// The single "+" entry point for everything that adds content to the current folder
function openAddActionSheet() {
  const folder = state.currentFolderId ? state.itemsById.get(state.currentFolderId) : null;
  const where = folder?.name || t('rootName');
  openActionSheet(L(`Thêm vào "${where}"`, `Add to "${where}"`), [
    [
      { label: t('importFilesBtn'), icon: Icons.upload(18), onClick: () => triggerFileInput('input-files') },
      { label: t('qaPhotos'), icon: Icons.image(18), onClick: () => triggerFileInput('input-media') },
      { label: t('importFolderBtn'), icon: Icons.folder(18), onClick: () => triggerFileInput('input-folder') },
    ],
    [
      { label: t('qaFolder'), icon: Icons.folderPlus(18), onClick: handleCreateFolder },
      { label: t('qaNote') + ' (.md / .txt / .json)', icon: Icons.notePlus(18), onClick: handleCreateNote },
    ],
  ]);
}

async function handleCreateNote() {
  const name = await openPromptSheet({
    title: t('qaNote'),
    label: L('Tên tệp (ví dụ: note.md, data.json, script.txt)', 'File name (e.g. note.md, data.json, script.txt)'),
    value: `Ghi-chu-${new Date().toISOString().slice(0, 10)}.md`,
    confirmText: t('create'),
  });
  if (!name) return;
  const finalName = getExtension(name) ? name : `${name}.md`;
  try {
    const created = await Storage.createTextFile(finalName, '', state.currentFolderId);
    await refreshData();
    openFile(state.itemsById.get(created.id) || created, { edit: true });
  } catch (err) {
    showToast(err.message || 'Create failed', 'error');
  }
}

function openItemActionSheet(item, { inViewer = false } = {}) {
  const cat = getFileCategory(item);
  const isZip = getExtension(item.name) === 'zip';
  const isImg = cat === 'image';
  const editable = isEditableText(item);

  const primaryGroup = [];
  if (item.type === 'file') {
    if (!inViewer) {
      primaryGroup.push({ label: t('actOpen'), icon: Icons.eye(18), onClick: () => openFile(item) });
      if (editable) {
        primaryGroup.push({ label: t('actEdit'), icon: Icons.edit(18), onClick: () => openFile(item, { edit: true }) });
      }
      if (isZip) {
        primaryGroup.push({ label: t('actInspectZip'), icon: Icons.archive(18), onClick: () => openFile(item) });
      }
    }
    if (isImg) {
      primaryGroup.push({ label: L('Studio Ảnh chuyên nghiệp (Cắt / Màu / Che mờ)', 'Image Studio Pro (Crop / Color / Blur)'), icon: Icons.wand(18), onClick: () => openImageStudioLazy(item) });
      primaryGroup.push({ label: L('OCR — Trích xuất chữ từ ảnh', 'OCR — Extract text'), icon: Icons.scanText(18), onClick: () => Ocr.openOcrSheet(item, { onIndexed: () => refreshData() }) });
      primaryGroup.push({ label: t('actOptimizeImg'), icon: Icons.sparkles(18), onClick: () => openImageOptimizerSheet(item) });
    }
    if (cat === 'pdf') {
      primaryGroup.push({ label: L('OCR — Quét chữ từ trang & ảnh PDF', 'OCR — Scan PDF pages & images'), icon: Icons.scanText(18), onClick: () => Ocr.openOcrSheet(item, { onIndexed: () => refreshData() }) });
      primaryGroup.push({ label: L('PDF Studio: Xoay / Tách / Xóa trang', 'PDF Studio: Rotate / Split / Delete'), icon: Icons.pdf(18), onClick: () => PdfStudio.openPdfPageEditorSheet({ item, onDone: () => refreshData() }) });
    }
    if (cat === 'video') {
      primaryGroup.push({ label: L('Studio Video Pro (Cắt / Nén / GIF / Nhạc)', 'Video Studio Pro (Trim / Compress / GIF / Audio)'), icon: Icons.film(18), onClick: () => MediaTools.openMediaToolsSheet(item, { onDone: () => refreshData() }) });
    }
    if (cat === 'audio' && getExtension(item.name) === 'mp3') {
      primaryGroup.push({
        label: L('Sửa thẻ bài hát (ID3 Tags)', 'Edit Audio Tags (ID3)'),
        icon: Icons.edit(18),
        onClick: async () => {
          const blob = await Storage.getBlob(item);
          const id3 = blob ? await Metadata.readAudioId3(blob) : {};
          Metadata.openId3EditorSheet(item, id3 || {}, () => refreshData());
        },
      });
    }
    if (editable) {
      primaryGroup.push({
        label: L('Tạo mã QR từ nội dung', 'Generate QR from content'),
        icon: Icons.qr(18),
        onClick: async () => {
          const blob = await Storage.getBlob(item);
          const txt = blob ? await blob.slice(0, 2000).text() : '';
          QrTools.openQrSheet({ initialText: txt, suggestedName: item.name, parentFolderId: item.parentId ?? null, onSaved: () => refreshData() });
        },
      });
    }
    primaryGroup.push({
      label: item.aiMeta?.engine === 'chrome-ai' ? L('Xem / Phân tích lại bằng AI', 'View / Re-analyze with AI') : L('Nhận dạng & tóm tắt bằng AI', 'Recognize & summarize with AI'),
      icon: Icons.sparkles(18),
      onClick: () => handleAnalyzeSingleFile(item),
    });
    primaryGroup.push({ label: t('actShare'), icon: Icons.share(18), onClick: () => handleShareItems([item]) });
    primaryGroup.push({ label: t('actDownload'), icon: Icons.download(18), onClick: () => handleShareItems([item], true) });
  } else {
    primaryGroup.push({
      label: t('actOpen'),
      icon: Icons.folder(18),
      onClick: () => navigateTo('files', item.id),
    });
  }

  const orgGroup = [
    { label: t('actRename'), icon: Icons.edit(18), onClick: () => handleRenameSingle(item) },
    { label: item.starred ? t('actUnstar') : t('actStar'), icon: Icons.star(18, item.starred), onClick: () => handleToggleStar(item) },
    { label: t('actTags'), icon: Icons.tag(18), onClick: () => openTagPickerSheet([item.id], item.tags || []) },
    { label: t('actMove'), icon: Icons.move(18), onClick: () => openFolderPickerSheet([item.id], 'move') },
    { label: t('actCopy'), icon: Icons.copy(18), onClick: () => openFolderPickerSheet([item.id], 'copy') },
    { label: t('actZip'), icon: Icons.archive(18), onClick: () => handleCompressZip([item.id], item.name) },
    { label: t('actInfo'), icon: Icons.info(18), onClick: () => openItemInfoSheet(item) },
  ];

  const dangerGroup = [
    {
      label: t('actTrash'),
      icon: Icons.trash(18),
      danger: true,
      onClick: async () => {
        await Storage.trashItems([item.id]);
        showToast(t('toastTrashed', 1), 'success');
        await refreshData();
      },
    },
  ];

  openActionSheet(item.name, [primaryGroup, orgGroup, dangerGroup]);
}

async function handleCreateFolder() {
  const name = await openPromptSheet({
    title: t('qaFolder'),
    label: getLang() === 'vi' ? 'Tên thư mục' : 'Folder Name',
    placeholder: getLang() === 'vi' ? 'Ví dụ: Hóa đơn 2026' : 'e.g. Invoices 2026',
    confirmText: t('create'),
  });
  if (!name) return;
  await Storage.createFolder(name, state.currentFolderId);
  showToast(t('toastFolderCreated'), 'success');
  await refreshData();
}

async function handleRenameSingle(item) {
  const newName = await openPromptSheet({
    title: t('actRename'),
    label: getLang() === 'vi' ? 'Tên mới' : 'New Name',
    value: item.name,
    confirmText: t('save'),
  });
  if (!newName || newName === item.name) return;
  await Storage.renameItem(item.id, newName);
  showToast(t('toastRenamed'), 'success');
  await refreshData();
}

async function handleToggleStar(item) {
  await Storage.toggleStar(item.id);
  await refreshData();
}

async function handleShareItems(items, forceDownload = false) {
  const fileItems = items.filter((i) => i.type === 'file');
  if (fileItems.length === 0) {
    await handleCompressZip(items.map((i) => i.id));
    return;
  }
  const files = [];
  for (const it of fileItems) {
    const blob = await Storage.getBlob(it);
    if (blob) {
      files.push(new File([blob], it.name, { type: it.mimeType || blob.type || 'application/octet-stream' }));
    }
  }
  Lock.beginNativeInteraction();
  let res;
  try {
    res = await shareOrDownloadFiles(files, { forceDownload });
  } finally {
    Lock.endNativeInteraction(600);
  }
  if (res === 'downloaded') {
    showToast(getLang() === 'vi' ? `Đã tải xuống ${files.length} tệp` : `Downloaded ${files.length} file(s)`, 'success');
  }
}

async function handleCompressZip(ids, suggestedBase = '') {
  if (!ids || ids.length === 0) return;
  try {
    const entries = await Storage.collectZipEntries(ids);
    if (entries.length === 0) return;
    const base = suggestedBase
      ? splitFilename(suggestedBase).base
      : `Archive-${new Date().toISOString().slice(0, 10)}`;
    const zipName = `${base}.zip`;
    const zipBlob = await createZipBlob(entries);
    await Storage.saveFileBlob({
      name: zipName,
      blob: zipBlob,
      parentId: state.currentFolderId,
      mimeType: 'application/zip',
    });
    showToast(t('toastZipCreated', zipName), 'success');
    exitSelectMode();
    await refreshData();
  } catch (err) {
    showToast(err.message || 'ZIP failed', 'error');
  }
}

async function handleFullBackupZip() {
  const active = state.allItems.filter((i) => !i.trashed);
  if (active.length === 0) {
    showToast(getLang() === 'vi' ? 'Kho tệp đang trống' : 'Vault is empty');
    return;
  }
  try {
    const entries = await Storage.collectZipEntries([]);
    const zipBlob = await createZipBlob(entries);
    const name = `FilesHelper-Backup-${new Date().toISOString().slice(0, 10)}.zip`;
    const file = new File([zipBlob], name, { type: 'application/zip' });
    Lock.beginNativeInteraction();
    try {
      await shareOrDownloadFiles([file]);
    } finally {
      Lock.endNativeInteraction(600);
    }
    showToast(t('toastZipCreated', name), 'success');
  } catch (err) {
    showToast(err.message || 'Backup failed', 'error');
  }
}

async function handleLoadDemo() {
  await Storage.seedDemoWorkspace();
  showToast(t('toastDemoLoaded'), 'success');
  await refreshData();
  navigateTo('files', null);
}

// Opening files (images, video, audio, PDF, text editor, ZIP inspector) now lives in
// js/viewer.js as a full page with its own history entry instead of a popup sheet.

// ==========================================================================
// Batch Rename Sheet (Live Preview)
// ==========================================================================

function openBatchRenameSheet(items) {
  if (!items || items.length === 0) {
    showToast(getLang() === 'vi' ? 'Chưa có tệp nào để đổi tên' : 'No items to rename');
    return;
  }

  openSheet({
    title: `${t('actBatchRename')} (${items.length})`,
    large: true,
    bodyHtml: `
      <div class="field-row">
        <div class="field-group">
          <label class="field-label">${escapeHtml(getLang() === 'vi' ? 'Tiền tố (Prefix)' : 'Prefix')}</label>
          <input id="br-prefix" class="field-input" type="text" placeholder="IMG_" />
        </div>
        <div class="field-group">
          <label class="field-label">${escapeHtml(getLang() === 'vi' ? 'Hậu tố (Suffix)' : 'Suffix')}</label>
          <input id="br-suffix" class="field-input" type="text" placeholder="_final" />
        </div>
      </div>

      <div class="field-row">
        <div class="field-group">
          <label class="field-label">${escapeHtml(getLang() === 'vi' ? 'Tìm chuỗi' : 'Find')}</label>
          <input id="br-find" class="field-input" type="text" placeholder="IMG" />
        </div>
        <div class="field-group">
          <label class="field-label">${escapeHtml(getLang() === 'vi' ? 'Thay bằng' : 'Replace with')}</label>
          <input id="br-replace" class="field-input" type="text" placeholder="Photo" />
        </div>
      </div>

      <div class="field-row">
        <div class="field-group">
          <label class="field-label">${escapeHtml(getLang() === 'vi' ? 'Kiểu chữ' : 'Letter Case')}</label>
          <select id="br-case" class="field-select">
            <option value="none">${escapeHtml(getLang() === 'vi' ? 'Giữ nguyên' : 'Keep original')}</option>
            <option value="slug">slug-khong-dau</option>
            <option value="lower">lowercase</option>
            <option value="upper">UPPERCASE</option>
          </select>
        </div>
        <div class="field-group">
          <label class="field-label">${escapeHtml(getLang() === 'vi' ? 'Tùy chọn nhanh' : 'Quick Options')}</label>
          <div style="display:flex;flex-direction:column;gap:5px;padding-top:3px;font-size:13px;">
            <label style="display:flex;align-items:center;gap:7px;"><input id="br-num" type="checkbox" /> ${escapeHtml(getLang() === 'vi' ? 'Đánh số _001, _002' : 'Numbering _001, _002')}</label>
            <label style="display:flex;align-items:center;gap:7px;"><input id="br-date" type="checkbox" /> ${escapeHtml(getLang() === 'vi' ? 'Thêm ngày hôm nay' : 'Add today date')}</label>
          </div>
        </div>
      </div>

      <div class="field-label">${escapeHtml(getLang() === 'vi' ? 'Xem trước kết quả:' : 'Live Preview:')}</div>
      <div id="br-preview" class="preview-diff-list"></div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-primary" id="br-apply">${escapeHtml(t('apply'))}</button>
    `,
    onMount(backdrop, close) {
      let currentPairs = [];
      const readOpts = () => ({
        prefix: backdrop.querySelector('#br-prefix').value,
        suffix: backdrop.querySelector('#br-suffix').value,
        find: backdrop.querySelector('#br-find').value,
        replace: backdrop.querySelector('#br-replace').value,
        caseMode: backdrop.querySelector('#br-case').value,
        useNumbering: backdrop.querySelector('#br-num').checked,
        datePrefix: backdrop.querySelector('#br-date').checked,
      });

      const updatePreview = () => {
        currentPairs = computeBatchRename(items, readOpts());
        backdrop.querySelector('#br-preview').innerHTML = currentPairs.map((p) => `
          <div class="preview-diff-item">
            <div class="diff-old">${escapeHtml(p.oldName)}</div>
            <div class="diff-new">${escapeHtml(p.newName)}</div>
          </div>
        `).join('');
      };

      ['#br-prefix', '#br-suffix', '#br-find', '#br-replace', '#br-case', '#br-num', '#br-date'].forEach((sel) => {
        backdrop.querySelector(sel).addEventListener('input', updatePreview);
        backdrop.querySelector(sel).addEventListener('change', updatePreview);
      });
      updatePreview();

      backdrop.querySelector('#br-apply').addEventListener('click', async () => {
        const changed = currentPairs.filter((p) => p.changed);
        if (changed.length === 0) {
          close();
          return;
        }
        const n = await Storage.applyBatchRename(changed);
        showToast(t('toastBatchRenamed', n), 'success');
        exitSelectMode();
        close();
        await refreshData();
      });
    },
  });
}

// ==========================================================================
// Duplicate Finder (SHA-256) & Large Files Inspector
// ==========================================================================

async function openDuplicateFinderSheet() {
  const groups = await Storage.findDuplicates();
  if (groups.length === 0) {
    showToast(t('toastNoDuplicates'), 'success');
    return;
  }
  const totalReclaim = groups.reduce((s, g) => s + g.reclaimable, 0);

  openSheet({
    title: t('toolDupTitle'),
    large: true,
    bodyHtml: `
      <div class="info-callout" style="margin-top:0;margin-bottom:10px;">
        ${escapeHtml(getLang() === 'vi'
          ? `Tìm thấy ${groups.length} nhóm tệp trùng lặp hoàn toàn. Có thể giải phóng ${formatBytes(totalReclaim)}.`
          : `Found ${groups.length} exact duplicate group(s). Reclaimable space: ${formatBytes(totalReclaim)}.`)}
      </div>
      ${groups.map((g, gi) => `
        <div class="ios-card" style="margin-bottom:10px;">
          <div style="padding:8px 12px;background:#F8FAFC;border-bottom:1px solid var(--divider);font-size:12px;font-weight:700;color:var(--text-secondary);">
            #${gi + 1} • ${escapeHtml(formatBytes(g.size))} × ${g.files.length} • <span class="mono">${escapeHtml(g.sha256.slice(0, 12))}</span>
          </div>
          ${g.files.map((f, fi) => `
            <div class="file-row" style="min-height:50px;">
              <div class="file-info">
                <div class="file-name" style="font-size:14px;">${escapeHtml(f.name)}</div>
                <div class="file-sub">${fi === 0 ? `<strong style="color:var(--success);">${escapeHtml(getLang() === 'vi' ? 'Bản gốc mới nhất' : 'Keep newest')}</strong>` : escapeHtml(getLang() === 'vi' ? 'Bản sao dư thừa' : 'Duplicate copy')} • ${escapeHtml(formatDate(f.updatedAt))}</div>
              </div>
              ${fi > 0 ? `<button type="button" class="pill-btn danger" data-dup-trash="${f.id}" style="height:28px;font-size:11.5px;">${escapeHtml(t('selDelete'))}</button>` : ''}
            </div>
          `).join('')}
        </div>
      `).join('')}
    `,
    footerHtml: `
      <button type="button" class="btn btn-danger" id="dup-clean-all">${escapeHtml(getLang() === 'vi' ? `Dọn tất cả bản sao (${formatBytes(totalReclaim)})` : `Trash All Duplicates (${formatBytes(totalReclaim)})`)}</button>
    `,
    onMount(backdrop, close) {
      backdrop.querySelectorAll('[data-dup-trash]').forEach((b) => {
        b.addEventListener('click', async () => {
          await Storage.trashItems([b.dataset.dupTrash]);
          showToast(t('toastTrashed', 1), 'success');
          close();
          await refreshData();
        });
      });
      backdrop.querySelector('#dup-clean-all').addEventListener('click', async () => {
        const idsToTrash = [];
        for (const g of groups) {
          for (let i = 1; i < g.files.length; i++) idsToTrash.push(g.files[i].id);
        }
        await Storage.trashItems(idsToTrash);
        showToast(t('toastTrashed', idsToTrash.length), 'success');
        close();
        await refreshData();
      });
    },
  });
}

function openLargeFilesSheet() {
  const biggest = state.allItems
    .filter((i) => !i.trashed && i.type === 'file')
    .sort((a, b) => (b.size || 0) - (a.size || 0))
    .slice(0, 25);

  openSheet({
    title: t('toolBigTitle'),
    large: true,
    bodyHtml: biggest.length === 0
      ? `<div style="padding:20px;text-align:center;color:var(--text-secondary);">${escapeHtml(t('emptyFolderTitle'))}</div>`
      : `<div class="ios-card">${biggest.map((f) => {
          const cat = getFileCategory(f);
          const thumb = Thumbnails.getCachedThumbSync(f);
          return `
            <div class="file-row" data-big-open="${f.id}">
              <div class="file-thumb ${cat}" ${thumbSlotAttrs(f, 'list', thumb)}>${renderThumbInner(f, cat, thumb, 'list')}</div>
              <div class="file-info">
                <div class="file-name">${escapeHtml(f.name)}</div>
                <div class="file-sub"><strong>${escapeHtml(formatBytes(f.size))}</strong> • ${escapeHtml(formatDate(f.updatedAt))}</div>
              </div>
              <button type="button" class="pill-btn danger" data-big-trash="${f.id}" style="height:28px;font-size:11.5px;">${escapeHtml(t('selDelete'))}</button>
            </div>
          `;
        }).join('')}</div>`,
    onMount(backdrop, close) {
      hydrateThumbnails(backdrop);
      backdrop.querySelectorAll('[data-big-open]').forEach((row) => {
        row.addEventListener('click', (e) => {
          if (e.target.closest('[data-big-trash]')) return;
          const item = state.allItems.find((i) => i.id === row.dataset.bigOpen);
          if (item) { close(); setTimeout(() => openFile(item, { siblings: biggest.map((b) => b.id) }), 120); }
        });
      });
      backdrop.querySelectorAll('[data-big-trash]').forEach((b) => {
        b.addEventListener('click', async () => {
          await Storage.trashItems([b.dataset.bigTrash]);
          showToast(t('toastTrashed', 1), 'success');
          close();
          await refreshData();
        });
      });
    },
  });
}

// ==========================================================================
// Image Optimizer & Format Converter
// ==========================================================================

function openImagePickerForOptimizer() {
  const images = state.allItems.filter((i) => !i.trashed && i.type === 'file' && getFileCategory(i) === 'image');
  if (images.length === 0) {
    showToast(getLang() === 'vi' ? 'Hãy nhập ít nhất 1 ảnh vào kho tệp trước' : 'Import an image first');
    return;
  }
  openSheet({
    title: t('toolImgTitle'),
    bodyHtml: `
      <div class="ios-card">
        ${images.map((img) => {
          const thumb = Thumbnails.getCachedThumbSync(img);
          return `
            <button type="button" class="setting-row" data-pick-img="${img.id}">
              <div class="setting-left">
                <div class="file-thumb image" ${thumbSlotAttrs(img, 'list', thumb)}>${renderThumbInner(img, 'image', thumb, 'list')}</div>
                <div>
                  <div class="setting-title">${escapeHtml(img.name)}</div>
                  <div class="setting-sub">${escapeHtml(formatBytes(img.size))}</div>
                </div>
              </div>
              <div class="setting-right">${Icons.chevronRight(15)}</div>
            </button>
          `;
        }).join('')}
      </div>
    `,
    onMount(backdrop, close) {
      hydrateThumbnails(backdrop);
      backdrop.querySelectorAll('[data-pick-img]').forEach((b) => {
        b.addEventListener('click', () => {
          const item = images.find((x) => x.id === b.dataset.pickImg);
          close();
          if (item) setTimeout(() => openImageOptimizerSheet(item), 120);
        });
      });
    },
  });
}

function openImageOptimizerSheet(item) {
  openSheet({
    title: t('actOptimizeImg'),
    bodyHtml: `
      <div class="meta-box" style="margin-bottom:12px;">
        <div class="meta-k">${escapeHtml(item.name)}</div>
        <div class="meta-v">${escapeHtml(getLang() === 'vi' ? 'Dung lượng gốc:' : 'Original size:')} ${escapeHtml(formatBytes(item.size))}</div>
      </div>

      <div class="field-group">
        <label class="field-label">${escapeHtml(getLang() === 'vi' ? 'Định dạng xuất' : 'Output Format')}</label>
        <select id="opt-format" class="field-select">
          <option value="image/jpeg">JPEG (.jpg) — ${escapeHtml(getLang() === 'vi' ? 'Nhẹ nhất cho ảnh chụp' : 'Smallest for photos')}</option>
          <option value="image/webp">WebP (.webp) — ${escapeHtml(getLang() === 'vi' ? 'Hiện đại & sắc nét' : 'Modern & crisp')}</option>
          <option value="image/png">PNG (.png) — ${escapeHtml(getLang() === 'vi' ? 'Giữ nền trong suốt' : 'Lossless / Transparent')}</option>
        </select>
      </div>

      <div class="field-group">
        <label class="field-label">${escapeHtml(getLang() === 'vi' ? 'Kích thước cạnh tối đa' : 'Max Dimension')}</label>
        <select id="opt-dim" class="field-select">
          <option value="0">${escapeHtml(getLang() === 'vi' ? 'Giữ nguyên độ phân giải gốc' : 'Keep original resolution')}</option>
          <option value="2048">2048 px (Full HD+)</option>
          <option value="1280" selected>1280 px (${escapeHtml(getLang() === 'vi' ? 'Tối ưu gửi Zalo/Web' : 'Great for sharing')})</option>
          <option value="800">800 px (${escapeHtml(getLang() === 'vi' ? 'Siêu nhẹ' : 'Compact')})</option>
        </select>
      </div>

      <div class="field-group">
        <label class="field-label">${escapeHtml(getLang() === 'vi' ? 'Chất lượng nén' : 'Quality')}: <strong id="opt-q-val">82%</strong></label>
        <div class="range-row">
          <input id="opt-quality" type="range" min="30" max="98" value="82" />
        </div>
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-primary" id="opt-run">${escapeHtml(getLang() === 'vi' ? 'Lưu bản tối ưu' : 'Save Optimized Copy')}</button>
    `,
    onMount(backdrop, close) {
      const qSlider = backdrop.querySelector('#opt-quality');
      const qLabel = backdrop.querySelector('#opt-q-val');
      qSlider.addEventListener('input', () => { qLabel.textContent = `${qSlider.value}%`; });

      backdrop.querySelector('#opt-run').addEventListener('click', async () => {
        try {
          const blob = await Storage.getBlob(item);
          const format = backdrop.querySelector('#opt-format').value;
          const maxDimension = Number(backdrop.querySelector('#opt-dim').value);
          const quality = Number(qSlider.value) / 100;
          const { blob: outBlob } = await optimizeImageBlob(blob, { format, quality, maxDimension });

          const extMap = { 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/png': '.png' };
          const base = splitFilename(item.name).base;
          const outName = `${base}_opt${extMap[format] || '.jpg'}`;

          await Storage.saveFileBlob({
            name: outName,
            blob: outBlob,
            parentId: item.parentId ?? state.currentFolderId,
            mimeType: format,
          });
          const pct = item.size > 0 ? Math.max(0, Math.round((1 - outBlob.size / item.size) * 100)) : 0;
          showToast(t('toastImageOptimized', pct), 'success');
          close();
          await refreshData();
        } catch (err) {
          showToast(err.message || 'Optimization failed', 'error');
        }
      });
    },
  });
}

// ==========================================================================
// Tag Picker, Folder Picker (Move / Copy), Details & iOS Install Guide
// ==========================================================================

function openTagPickerSheet(ids, initialTags = []) {
  const chosen = new Set(initialTags);
  openSheet({
    title: t('actTags'),
    bodyHtml: `
      <div class="color-picker-row">
        ${COLOR_TAGS.map((tg) => `
          <button type="button" class="color-pill ${chosen.has(tg.id) ? 'selected' : ''}" data-pick-tag="${tg.id}">
            <span class="chip-dot" style="background:${tg.color};width:11px;height:11px;"></span>
            <span>${escapeHtml(getLang() === 'vi' ? tg.vi : tg.en)}</span>
          </button>
        `).join('')}
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-primary" id="tag-save">${escapeHtml(t('save'))}</button>
    `,
    onMount(backdrop, close) {
      backdrop.querySelectorAll('[data-pick-tag]').forEach((b) => {
        b.addEventListener('click', () => {
          const id = b.dataset.pickTag;
          if (chosen.has(id)) chosen.delete(id);
          else chosen.add(id);
          b.classList.toggle('selected', chosen.has(id));
        });
      });
      backdrop.querySelector('#tag-save').addEventListener('click', async () => {
        await Storage.setItemTags(ids, Array.from(chosen));
        showToast(t('save') + ' ✓', 'success');
        exitSelectMode();
        close();
        await refreshData();
      });
    },
  });
}

function openFolderPickerSheet(ids, mode = 'move') {
  const folders = state.allItems
    .filter((i) => !i.trashed && i.type === 'folder' && !ids.includes(i.id))
    .sort((a, b) => a.name.localeCompare(b.name));

  openSheet({
    title: mode === 'move' ? t('actMove') : t('actCopy'),
    bodyHtml: `
      <div class="ios-card">
        <button type="button" class="setting-row" data-dest-folder="">
          <div class="setting-left">
            <div class="file-thumb folder" style="width:34px;height:34px;">${Icons.folder(18)}</div>
            <div class="setting-title">${escapeHtml(t('rootName'))} (/)</div>
          </div>
          <div class="setting-right">${Icons.chevronRight(15)}</div>
        </button>
        ${folders.map((f) => `
          <button type="button" class="setting-row" data-dest-folder="${f.id}">
            <div class="setting-left">
              <div class="file-thumb folder" style="width:34px;height:34px;">${Icons.folder(18)}</div>
              <div class="setting-title">${escapeHtml(f.name)}</div>
            </div>
            <div class="setting-right">${Icons.chevronRight(15)}</div>
          </button>
        `).join('')}
      </div>
    `,
    onMount(backdrop, close) {
      backdrop.querySelectorAll('[data-dest-folder]').forEach((b) => {
        b.addEventListener('click', async () => {
          const targetId = b.dataset.destFolder || null;
          try {
            if (mode === 'move') {
              await Storage.moveItems(ids, targetId);
              showToast(t('toastMoved', ids.length), 'success');
            } else {
              await Storage.copyItems(ids, targetId);
              showToast(t('toastCopied', ids.length), 'success');
            }
            exitSelectMode();
            close();
            await refreshData();
          } catch (err) {
            showToast(err.message || 'Operation failed', 'error');
          }
        });
      });
    },
  });
}

function openItemInfoSheet(item) {
  const latest = state.itemsById.get(item.id) || item;
  const thumb = Thumbnails.getCachedThumbSync(latest);
  const ai = latest.aiMeta;
  const tagObj = ai?.suggestedTag ? COLOR_TAGS.find((c) => c.id === ai.suggestedTag) : null;
  const aiCardHtml = latest.type === 'file' ? `
    <div class="ai-meta-card" id="info-ai-card">
      <div class="ai-meta-head">
        <span class="ai-meta-title">${Icons.sparkles(15)} ${escapeHtml(L('Nhận dạng thông minh (AI)', 'Smart Recognition (AI)'))}</span>
        ${ai ? `<span class="ai-badge ${ai.engine === 'chrome-ai' ? 'ready' : ''}">${escapeHtml(ai.engine === 'chrome-ai' ? 'Chrome AI' : L('Chỉ mục cục bộ', 'Local index'))}</span>` : ''}
      </div>
      ${ai ? `
        <p class="ai-meta-summary">${escapeHtml(ai.summary)}</p>
        <div class="ai-meta-row">
          ${ai.category ? `<span class="ai-kw-pill cat">${escapeHtml(ai.category)}</span>` : ''}
          ${ai.suggestedFolder ? `<span class="ai-kw-pill">${Icons.folder(11)} ${escapeHtml(ai.suggestedFolder)}</span>` : ''}
        </div>
        ${ai.keywords?.length ? `<div class="ai-kw-list">${ai.keywords.map((k) => `<span class="ai-kw-pill">#${escapeHtml(k)}</span>`).join('')}</div>` : ''}
        ${ai.ocrText && ai.ocrText !== ai.summary ? `<div class="ai-ocr-box">${escapeHtml(ai.ocrText)}</div>` : ''}
      ` : `<p class="ai-meta-empty">${escapeHtml(L('Chưa phân tích tệp này. Chạm nút bên dưới để nhận dạng nội dung, trích từ khóa và gợi ý phân loại.', 'Not analyzed yet. Tap below to recognize content, extract keywords, and suggest organization.'))}</p>`}
      <div class="ai-meta-actions">
        <button type="button" class="pill-btn solid" id="btn-info-ai-run">${Icons.sparkles(13)} ${escapeHtml(ai ? L('Phân tích lại', 'Re-analyze') : L('Phân tích bằng AI', 'Analyze with AI'))}</button>
        ${tagObj && !(latest.tags || []).includes(tagObj.id) ? `<button type="button" class="pill-btn subtle" id="btn-info-ai-tag"><span class="chip-dot" style="background:${tagObj.color};"></span> ${escapeHtml(L(`Gắn thẻ "${tagObj.vi}"`, `Tag "${tagObj.en}"`))}</button>` : ''}
      </div>
    </div>
  ` : '';

  openSheet({
    title: t('actInfo'),
    bodyHtml: `
      ${aiCardHtml}
      <div id="info-rich-meta"></div>
      <div class="meta-grid">
        <div class="meta-box" style="grid-column:1 / -1;"><div class="meta-k">${escapeHtml(getLang() === 'vi' ? 'Tên mục' : 'Name')}</div><div class="meta-v">${escapeHtml(latest.name)}</div></div>
        <div class="meta-box"><div class="meta-k">${escapeHtml(t('sortSize'))}</div><div class="meta-v">${escapeHtml(latest.type === 'folder' ? t('itemsCount', countFolderChildren(latest.id)) : formatBytes(latest.size))}</div></div>
        <div class="meta-box"><div class="meta-k">${escapeHtml(getLang() === 'vi' ? 'Lưu trữ' : 'Engine')}</div><div class="meta-v">${escapeHtml((latest.storageKind || 'idb').toUpperCase())}</div></div>
        ${thumb?.width && thumb?.height ? `<div class="meta-box"><div class="meta-k">${escapeHtml(getLang() === 'vi' ? 'Kích thước' : 'Dimensions')}</div><div class="meta-v">${thumb.width} × ${thumb.height}</div></div>` : ''}
        ${thumb?.duration > 0 ? `<div class="meta-box"><div class="meta-k">${escapeHtml(getLang() === 'vi' ? 'Thời lượng' : 'Duration')}</div><div class="meta-v">${escapeHtml(Thumbnails.formatDuration(thumb.duration))}</div></div>` : ''}
        ${thumb?.pageCount > 0 ? `<div class="meta-box"><div class="meta-k">${escapeHtml(getLang() === 'vi' ? 'Số trang PDF' : 'PDF Pages')}</div><div class="meta-v">${thumb.pageCount}</div></div>` : ''}
        <div class="meta-box"><div class="meta-k">MIME</div><div class="meta-v">${escapeHtml(latest.mimeType || latest.type)}</div></div>
        <div class="meta-box"><div class="meta-k">${escapeHtml(getLang() === 'vi' ? 'Cập nhật' : 'Modified')}</div><div class="meta-v">${escapeHtml(new Date(latest.updatedAt).toLocaleString())}</div></div>
        ${latest.sha256 ? `<div class="meta-box" style="grid-column:1 / -1;"><div class="meta-k">SHA-256</div><div class="meta-v mono" style="font-size:11.5px;">${escapeHtml(latest.sha256)}</div></div>` : ''}
      </div>
    `,
    async onMount(backdrop, close) {
      const richHost = backdrop.querySelector('#info-rich-meta');
      const cat = getFileCategory(latest);
      if (latest.type === 'file' && (cat === 'image' || cat === 'audio')) {
        try {
          const blob = await Storage.getBlob(latest);
          if (blob && richHost?.isConnected) {
            if (cat === 'image') {
              const exif = await Metadata.readImageExif(blob, latest.name);
              if (exif && richHost.isConnected) richHost.innerHTML = Metadata.renderExifSectionHtml(exif);
            } else if (cat === 'audio') {
              const id3 = await Metadata.readAudioId3(blob);
              const isMp3 = getExtension(latest.name) === 'mp3';
              if (id3 && richHost.isConnected) {
                richHost.innerHTML = Metadata.renderId3SectionHtml(id3, isMp3);
                richHost.querySelector('#btn-edit-id3')?.addEventListener('click', () => {
                  close();
                  setTimeout(() => Metadata.openId3EditorSheet(latest, id3, () => refreshData()), 260);
                });
              }
            }
          }
        } catch {}
      }

      backdrop.querySelector('#btn-info-ai-run')?.addEventListener('click', async (e) => {
        const btn = e.currentTarget;
        btn.disabled = true;
        btn.textContent = L('Đang phân tích…', 'Analyzing…');
        Thumbnails.setThumbQueuePaused(true);
        try {
          const meta = await AI.analyzeFile(latest);
          await refreshData();
          close();
          if (meta) {
            showToast(meta.engine === 'chrome-ai'
              ? L('Đã nhận dạng xong bằng Chrome AI', 'Recognized with Chrome AI')
              : L('Đã lập chỉ mục cục bộ (trình duyệt chưa bật Chrome AI)', 'Indexed locally (Chrome AI unavailable)'), 'success');
            setTimeout(() => openItemInfoSheet(state.itemsById.get(latest.id) || latest), 260);
          }
        } catch (err) {
          if (err?.name !== 'AbortError') showToast(err?.message || 'AI failed', 'error');
          btn.disabled = false;
        } finally {
          Thumbnails.setThumbQueuePaused(false);
        }
      });

      backdrop.querySelector('#btn-info-ai-tag')?.addEventListener('click', async () => {
        if (!tagObj) return;
        const nextTags = Array.from(new Set([...(latest.tags || []), tagObj.id]));
        await Storage.setItemTags([latest.id], nextTags);
        showToast(L(`Đã gắn thẻ "${tagObj.vi}"`, `Applied tag "${tagObj.en}"`), 'success');
        close();
        await refreshData();
      });
    },
  });
}

// ==========================================================================
// Chrome Built-in AI Flows (Semantic Search, Batch Index, Smart Organize)
// ==========================================================================

async function runAiSemanticSearch() {
  const q = state.searchQuery.trim();
  if (q.length < 2 || state.aiSearchBusy) return;
  state.aiSearchBusy = true;
  const btn = document.getElementById('btn-ai-search');
  if (btn) {
    btn.disabled = true;
    const sp = btn.querySelector('span');
    if (sp) sp.textContent = L('Đang tìm…', 'Searching…');
  }
  try {
    const res = await AI.semanticSearch(q, state.allItems);
    if (state.searchQuery.trim() === q) {
      state.aiSearch = { query: q, ...res };
      render();
    }
  } catch (err) {
    if (err?.name !== 'AbortError') showToast(err?.message || 'AI search failed', 'error');
  } finally {
    state.aiSearchBusy = false;
    const b2 = document.getElementById('btn-ai-search');
    if (b2) b2.disabled = false;
  }
}

async function handleAnalyzeSingleFile(item) {
  if (!item || item.type !== 'file') return;
  if (item.aiMeta?.engine === 'chrome-ai') {
    openItemInfoSheet(item);
    return;
  }
  showToast(L(`Đang phân tích "${item.name}"…`, `Analyzing "${item.name}"…`));
  Thumbnails.setThumbQueuePaused(true);
  try {
    const meta = await AI.analyzeFile(item);
    await refreshData();
    if (meta) {
      showToast(meta.engine === 'chrome-ai'
        ? L('Đã nhận dạng bằng Chrome AI', 'Recognized with Chrome AI')
        : L('Đã lập chỉ mục cục bộ', 'Indexed locally'), 'success');
      openItemInfoSheet(state.itemsById.get(item.id) || item);
    }
  } catch (err) {
    if (err?.name !== 'AbortError') showToast(err?.message || 'AI failed', 'error');
  } finally {
    Thumbnails.setThumbQueuePaused(false);
  }
}

async function openAiStudioSheet() {
  const activeFiles = state.allItems.filter((i) => !i.trashed && i.type === 'file');
  const indexedCount = activeFiles.filter((i) => AI.isItemIndexed(i)).length;
  const localIndexedCount = activeFiles.filter((i) => Boolean(i.aiMeta)).length;
  const avail = await AI.checkAvailability();

  const statusMeta = {
    available: {
      cls: 'ready',
      label: avail.hasMultimodal
        ? L('Chrome AI sẵn sàng (Văn bản + Hình ảnh)', 'Chrome AI Ready (Text + Vision)')
        : L('Chrome AI sẵn sàng (Văn bản)', 'Chrome AI Ready (Text)'),
      desc: L('Chạy Gemini Nano 100% ngay trên thiết bị, xử lý tuần tự 1 tệp/lần để không tốn RAM hay đứng trình duyệt.', 'Runs Gemini Nano 100% on-device, processing 1 file at a time to stay lightweight and crash-free.'),
    },
    downloadable: {
      cls: 'warn',
      label: L('Chrome AI khả dụng — cần tải mô hình', 'Chrome AI available — model download needed'),
      desc: L('Trình duyệt hỗ trợ Gemini Nano. Chạm "Tải mô hình Gemini Nano" để Chrome tự tải về chạy ngoại tuyến.', 'Your Chrome supports Gemini Nano. Tap "Download Gemini Nano" to initialize offline AI.'),
    },
    downloading: {
      cls: 'warn',
      label: L('Chrome đang tải mô hình Gemini Nano…', 'Chrome is downloading Gemini Nano…'),
      desc: L('Bạn có thể tiếp tục dùng ứng dụng bình thường trong lúc Chrome tải nền.', 'You can keep using the app while Chrome finishes downloading in the background.'),
    },
    unavailable: {
      cls: 'off',
      label: L('Trình duyệt này chưa bật Chrome Built-in AI', 'Chrome Built-in AI not enabled here'),
      desc: L(
        'Tính năng tìm kiếm không dấu, đọc chỉ mục AI đã lưu và sắp xếp thông minh cục bộ vẫn hoạt động bình thường. Để dùng Gemini Nano trên máy tính, dùng Chrome 138+ và bật Prompt API tại chrome://flags.',
        'Diacritic-free search, cached AI metadata search, and local smart sorting still work. For Gemini Nano on desktop, use Chrome 138+ with Prompt API enabled in chrome://flags.'
      ),
    },
  }[avail.state] || { cls: 'off', label: 'Unavailable', desc: '' };

  let abortCtrl = null;
  let running = false;

  openSheet({
    title: L('Trợ lý Chrome AI', 'Chrome AI Assistant'),
    bodyHtml: `
      <div class="ai-status-card">
        <div class="ai-status-top">
          <span class="ai-badge ${statusMeta.cls}">${escapeHtml(statusMeta.label)}</span>
          <span class="ai-count">${escapeHtml(L(`${indexedCount}/${activeFiles.length} tệp Chrome AI`, `${indexedCount}/${activeFiles.length} Chrome AI`))}</span>
        </div>
        <p class="ai-status-desc">${escapeHtml(statusMeta.desc)}</p>
        ${localIndexedCount > indexedCount ? `<div class="ai-status-sub">${escapeHtml(L(`+ ${localIndexedCount - indexedCount} tệp đã lập chỉ mục cục bộ`, `+ ${localIndexedCount - indexedCount} locally indexed`))}</div>` : ''}
      </div>

      <div id="ai-progress-wrap" class="ai-progress-wrap" style="display:none;">
        <div class="ai-progress-head">
          <span id="ai-progress-label">…</span>
          <button type="button" class="pill-btn danger" id="btn-ai-stop" style="height:26px;font-size:11.5px;">${escapeHtml(L('Dừng', 'Stop'))}</button>
        </div>
        <div class="ai-progress-track"><div class="ai-progress-fill" id="ai-progress-fill" style="width:0%;"></div></div>
        <div class="ai-progress-file" id="ai-progress-file"></div>
      </div>

      <div class="ios-card">
        ${avail.state === 'downloadable' ? `
          <button type="button" class="setting-row" id="ai-act-download">
            <div class="setting-left">
              <div class="setting-icon" style="background:rgba(124,58,237,0.14);color:#7C3AED;">${Icons.download(17)}</div>
              <div>
                <div class="setting-title">${escapeHtml(L('Tải mô hình Gemini Nano', 'Download Gemini Nano model'))}</div>
                <div class="setting-sub">${escapeHtml(L('Tải 1 lần vào Chrome để dùng ngoại tuyến', 'One-time download into Chrome for offline use'))}</div>
              </div>
            </div>
            <div class="setting-right">${Icons.chevronRight(15)}</div>
          </button>
        ` : ''}

        <button type="button" class="setting-row" id="ai-act-index">
          <div class="setting-left">
            <div class="setting-icon" style="background:rgba(124,58,237,0.14);color:#6D28D9;">${Icons.sparkles(17)}</div>
            <div>
              <div class="setting-title">${escapeHtml(L('Nhận dạng & lập chỉ mục tài liệu', 'Recognize & index files'))}</div>
              <div class="setting-sub">${escapeHtml(L('Xử lý tối đa 25 tệp/đợt (ảnh ≤ 512px, PDF ≤ 3 trang) để tránh quá tải', 'Safe batch of up to 25 files (images ≤ 512px, PDF ≤ 3 pages)'))}</div>
            </div>
          </div>
          <div class="setting-right">${Icons.chevronRight(15)}</div>
        </button>

        <button type="button" class="setting-row" id="ai-act-organize">
          <div class="setting-left">
            <div class="setting-icon" style="background:rgba(0,122,255,0.12);color:#007AFF;">${Icons.folder(17)}</div>
            <div>
              <div class="setting-title">${escapeHtml(L('Tự động sắp xếp thư mục', 'Smart organize folder'))}</div>
              <div class="setting-sub">${escapeHtml(L('Gợi ý nhóm thư mục thông minh và cho xem trước trước khi di chuyển', 'Preview suggested folder groups before moving any file'))}</div>
            </div>
          </div>
          <div class="setting-right">${Icons.chevronRight(15)}</div>
        </button>

        ${localIndexedCount > 0 ? `
          <button type="button" class="setting-row" id="ai-act-clear">
            <div class="setting-left">
              <div class="setting-icon" style="background:rgba(255,59,48,0.11);color:#DC2626;">${Icons.trash(17)}</div>
              <div>
                <div class="setting-title" style="color:var(--danger);">${escapeHtml(L('Xóa bộ nhớ chỉ mục AI', 'Clear AI index cache'))}</div>
                <div class="setting-sub">${escapeHtml(L('Chỉ xóa tóm tắt/từ khóa AI, không đụng tới tệp gốc', 'Removes AI summaries/keywords only; files are untouched'))}</div>
              </div>
            </div>
            <div class="setting-right">${Icons.chevronRight(15)}</div>
          </button>
        ` : ''}
      </div>

      <div class="info-callout">
        ${escapeHtml(L(
          'Cơ chế chống crash: chạy tuần tự 1 tệp/lần, tự giải phóng bộ nhớ GPU khi rời tab hoặc sau 45 giây nhàn rỗi, thu nhỏ ảnh ≤ 512px và chỉ đọc phần đầu tài liệu lớn.',
          'Crash protection: serial 1-file queue, auto-frees GPU memory on tab hide or 45s idle, downscales images ≤ 512px, and caps large document reads.'
        ))}
      </div>
    `,
    onClose() {
      if (abortCtrl) abortCtrl.abort();
      Thumbnails.setThumbQueuePaused(false);
    },
    onMount(backdrop, close) {
      const progWrap = backdrop.querySelector('#ai-progress-wrap');
      const progLabel = backdrop.querySelector('#ai-progress-label');
      const progFill = backdrop.querySelector('#ai-progress-fill');
      const progFile = backdrop.querySelector('#ai-progress-file');
      const stopBtn = backdrop.querySelector('#btn-ai-stop');

      const setButtonsDisabled = (v) => {
        backdrop.querySelectorAll('.setting-row').forEach((b) => { b.disabled = v; });
      };

      stopBtn?.addEventListener('click', () => {
        if (abortCtrl) abortCtrl.abort();
      });

      backdrop.querySelector('#ai-act-download')?.addEventListener('click', async () => {
        if (running) return;
        running = true;
        abortCtrl = new AbortController();
        setButtonsDisabled(true);
        progWrap.style.display = '';
        progLabel.textContent = L('Đang tải Gemini Nano…', 'Downloading Gemini Nano…');
        progFill.style.width = '5%';
        progFile.textContent = L('Chrome đang tải và khởi tạo mô hình trên máy…', 'Chrome is downloading and preparing the on-device model…');
        try {
          await AI.prepareModel({
            signal: abortCtrl.signal,
            onProgress: (pct) => {
              progFill.style.width = `${Math.max(5, pct)}%`;
              progLabel.textContent = L(`Đang tải Gemini Nano (${pct}%)`, `Downloading Gemini Nano (${pct}%)`);
            },
          });
          showToast(L('Gemini Nano đã sẵn sàng!', 'Gemini Nano is ready!'), 'success');
          close();
          setTimeout(() => openAiStudioSheet(), 320);
        } catch (err) {
          if (err?.name !== 'AbortError') {
            showToast(err?.message || L('Không tải được mô hình AI', 'Failed to download AI model'), 'error');
          }
          progWrap.style.display = 'none';
          setButtonsDisabled(false);
        } finally {
          running = false;
          abortCtrl = null;
        }
      });

      backdrop.querySelector('#ai-act-index')?.addEventListener('click', async () => {
        if (running) return;
        const targets = state.allItems.filter((i) => !i.trashed && i.type === 'file' && !AI.isItemIndexed(i));
        if (targets.length === 0) {
          showToast(L('Tất cả tệp đều đã được nhận dạng mới nhất!', 'All files are already up to date!'), 'success');
          return;
        }
        running = true;
        abortCtrl = new AbortController();
        setButtonsDisabled(true);
        Thumbnails.setThumbQueuePaused(true);
        progWrap.style.display = '';
        progFill.style.width = '2%';
        progLabel.textContent = L('Đang chuẩn bị…', 'Preparing…');

        try {
          const res = await AI.analyzeBatch(state.allItems, {
            maxItems: 25,
            onlyUnindexed: true,
            signal: abortCtrl.signal,
            onDownloadProgress: (pct) => {
              progLabel.textContent = L(`Đang tải mô hình AI (${pct}%)`, `Downloading AI model (${pct}%)`);
              progFill.style.width = `${Math.max(5, pct)}%`;
            },
            onProgress: ({ done, total, currentName }) => {
              const pct = total > 0 ? Math.round((done / total) * 100) : 100;
              progLabel.textContent = L(`Đang nhận dạng ${done}/${total} tệp…`, `Analyzing ${done}/${total} files…`);
              progFill.style.width = `${Math.max(4, pct)}%`;
              progFile.textContent = currentName || '';
            },
          });
          await refreshData();
          if (res.cancelled) {
            showToast(L(`Đã dừng sau khi xử lý ${res.done} tệp`, `Stopped after ${res.done} file(s)`));
          } else {
            const extra = res.remaining > 0 ? L(` (còn ${res.remaining} tệp cho đợt sau)`, ` (${res.remaining} remaining for next batch)`) : '';
            showToast(L(`Đã nhận dạng ${res.done} tệp${extra}`, `Indexed ${res.done} file(s)${extra}`), 'success');
          }
          close();
        } catch (err) {
          if (err?.name !== 'AbortError') showToast(err?.message || 'Batch AI failed', 'error');
        } finally {
          running = false;
          abortCtrl = null;
          Thumbnails.setThumbQueuePaused(false);
        }
      });

      backdrop.querySelector('#ai-act-organize')?.addEventListener('click', () => {
        if (running) return;
        close();
        setTimeout(() => openSmartOrganizeSheet(), 280);
      });

      backdrop.querySelector('#ai-act-clear')?.addEventListener('click', async () => {
        if (running) return;
        const ok = await openConfirmSheet({
          title: L('Xóa chỉ mục AI?', 'Clear AI index?'),
          message: L('Tóm tắt và từ khóa AI sẽ bị xóa. Các tệp gốc của bạn hoàn toàn không bị ảnh hưởng.', 'AI summaries and keywords will be removed. Your files remain untouched.'),
          confirmText: t('confirm'),
          danger: true,
        });
        if (!ok) return;
        AI.releaseResources();
        const cleared = await Storage.clearAllAiMeta();
        state.aiSearch = null;
        await refreshData();
        showToast(L(`Đã xóa chỉ mục AI của ${cleared} tệp`, `Cleared AI index for ${cleared} file(s)`), 'success');
        close();
      });
    },
  });
}

async function openSmartOrganizeSheet() {
  const folderId = state.currentFolderId ?? null;
  const folderNode = folderId ? state.itemsById.get(folderId) : null;
  const scopeName = folderNode?.name || t('rootName');
  const scopeFiles = state.allItems.filter((i) => !i.trashed && i.type === 'file' && (i.parentId ?? null) === folderId);
  const existingFolders = state.allItems.filter((i) => !i.trashed && i.type === 'folder' && (i.parentId ?? null) === folderId);

  if (scopeFiles.length === 0) {
    showToast(L(`Không có tệp rời nào trong "${scopeName}" để sắp xếp`, `No loose files in "${scopeName}" to organize`));
    return;
  }

  let abortCtrl = new AbortController();

  openSheet({
    title: L(`Sắp xếp thông minh: ${scopeName}`, `Smart Organize: ${scopeName}`),
    bodyHtml: `
      <div id="org-stage">
        <div class="ai-progress-wrap">
          <div class="ai-progress-head">
            <span id="org-status">${escapeHtml(L(`Đang phân tích ${Math.min(scopeFiles.length, 60)} tệp…`, `Analyzing ${Math.min(scopeFiles.length, 60)} files…`))}</span>
          </div>
          <div class="ai-progress-track"><div class="ai-progress-fill indeterminate"></div></div>
        </div>
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" id="org-cancel">${escapeHtml(t('cancel'))}</button>
      <button type="button" class="btn btn-primary" id="org-apply" disabled>${Icons.sparkles(15)} ${escapeHtml(L('Áp dụng sắp xếp', 'Apply organization'))}</button>
    `,
    onClose() {
      abortCtrl?.abort();
    },
    async onMount(backdrop, close) {
      const stage = backdrop.querySelector('#org-stage');
      const applyBtn = backdrop.querySelector('#org-apply');
      backdrop.querySelector('#org-cancel')?.addEventListener('click', () => {
        abortCtrl?.abort();
        close();
      });

      let plan;
      try {
        plan = await AI.planSmartOrganize(scopeFiles, existingFolders, {
          signal: abortCtrl.signal,
          onDownloadProgress: (pct) => {
            const st = backdrop.querySelector('#org-status');
            if (st) st.textContent = L(`Đang tải Gemini Nano (${pct}%)…`, `Downloading Gemini Nano (${pct}%)…`);
          },
        });
      } catch (err) {
        if (err?.name !== 'AbortError') {
          showToast(err?.message || 'Organize failed', 'error');
          close();
        }
        return;
      }

      if (!backdrop.isConnected) return;
      if (!plan.groups.length) {
        stage.innerHTML = `<p class="ai-meta-empty">${escapeHtml(L('Chưa tìm thấy nhóm phù hợp để sắp xếp.', 'No suitable folder groups found.'))}</p>`;
        return;
      }

      stage.innerHTML = `
        <div class="ai-status-card" style="margin-bottom:12px;">
          <div class="ai-status-top">
            <span class="ai-badge ${plan.engine === 'chrome-ai' ? 'ready' : ''}">${escapeHtml(plan.engine === 'chrome-ai' ? 'Chrome AI (Gemini Nano)' : L('Phân loại thông minh cục bộ', 'Smart Local Classifier'))}</span>
            <span class="ai-count">${escapeHtml(L(`${plan.groups.length} thư mục đề xuất`, `${plan.groups.length} folders`))}</span>
          </div>
          <p class="ai-status-desc">${escapeHtml(L('Chọn các nhóm muốn tạo/gộp. Các thư mục trùng tên sẵn có sẽ được tự động tái sử dụng.', 'Select the groups to apply. Existing folders with matching names will be reused.'))}</p>
        </div>
        <div class="ai-org-list">
          ${plan.groups.map((g, idx) => `
            <label class="ai-org-group">
              <div class="ai-org-head">
                <input type="checkbox" class="ai-org-check" data-grp-idx="${idx}" checked />
                <span class="ai-org-folder">${Icons.folder(16)} <strong>${escapeHtml(g.folderName)}</strong></span>
                <span class="ai-org-badge">${escapeHtml(t('itemsCount', g.items.length))}</span>
              </div>
              ${g.reason ? `<div class="ai-org-reason">${escapeHtml(g.reason)}</div>` : ''}
              <div class="ai-org-files">${g.items.slice(0, 4).map((f) => escapeHtml(f.name)).join(' · ')}${g.items.length > 4 ? ` +${g.items.length - 4}` : ''}</div>
            </label>
          `).join('')}
        </div>
        <label class="ai-org-tag-opt">
          <input type="checkbox" id="org-apply-tags" checked />
          <span>${escapeHtml(L('Đồng thời gắn thẻ màu do AI gợi ý (nếu tệp chưa có thẻ)', 'Also apply AI-suggested color tags (for untagged files)'))}</span>
        </label>
      `;

      applyBtn.disabled = false;
      applyBtn.addEventListener('click', async () => {
        applyBtn.disabled = true;
        const selectedIndices = Array.from(backdrop.querySelectorAll('.ai-org-check:checked')).map((el) => Number(el.dataset.grpIdx));
        if (selectedIndices.length === 0) {
          showToast(L('Hãy chọn ít nhất 1 nhóm để sắp xếp', 'Select at least one group'));
          applyBtn.disabled = false;
          return;
        }
        const applyTags = Boolean(backdrop.querySelector('#org-apply-tags')?.checked);
        let movedTotal = 0;
        let foldersCreated = 0;

        try {
          const currentFolders = [...existingFolders];
          for (const idx of selectedIndices) {
            const g = plan.groups[idx];
            if (!g || !g.items.length) continue;
            let dest = currentFolders.find((f) => AI.normalizeVi(f.name) === AI.normalizeVi(g.folderName));
            if (!dest) {
              dest = await Storage.createFolder(g.folderName, folderId);
              currentFolders.push(dest);
              foldersCreated += 1;
            }
            const ids = g.items.map((f) => f.id);
            movedTotal += await Storage.moveItems(ids, dest.id);
            if (applyTags) {
              for (const f of g.items) {
                if ((!f.tags || f.tags.length === 0) && f.aiMeta?.suggestedTag) {
                  await Storage.setItemTags([f.id], [f.aiMeta.suggestedTag]);
                }
              }
            }
          }
          await refreshData();
          close();
          showToast(
            L(`Đã sắp xếp ${movedTotal} tệp${foldersCreated ? ` vào ${foldersCreated} thư mục mới` : ''}`, `Organized ${movedTotal} file(s)${foldersCreated ? ` into ${foldersCreated} new folder(s)` : ''}`),
            'success'
          );
        } catch (err) {
          showToast(err?.message || 'Organize failed', 'error');
          applyBtn.disabled = false;
        }
      });
    },
  });
}

function openInstallGuideSheet() {
  const isVi = getLang() === 'vi';
  openSheet({
    title: t('installTitle'),
    bodyHtml: `
      <div class="ios-card" style="padding:14px;">
        <ol style="margin:0;padding-left:18px;display:flex;flex-direction:column;gap:10px;font-size:14px;line-height:1.5;color:var(--text-primary);">
          <li>${isVi ? 'Mở trang <strong>fileshelper.github.io</strong> bằng trình duyệt <strong>Safari</strong> trên iPhone.' : 'Open <strong>fileshelper.github.io</strong> in <strong>Safari</strong> on your iPhone.'}</li>
          <li>${isVi ? 'Chạm vào nút <strong>Chia sẻ (Share)</strong> — biểu tượng ô vuông có mũi tên hướng lên ở thanh dưới cùng.' : 'Tap the <strong>Share</strong> button (square with upward arrow) at the bottom bar.'}</li>
          <li>${isVi ? 'Cuộn xuống và chọn <strong>"Thêm vào MH chính" (Add to Home Screen)</strong>.' : 'Scroll down and tap <strong>"Add to Home Screen"</strong>.'}</li>
          <li>${isVi ? 'Nhấn <strong>Thêm (Add)</strong>. Từ giờ bạn có thể mở FilesHelper toàn màn hình, không có thanh địa chỉ và dùng được cả khi tắt mạng!' : 'Tap <strong>Add</strong>. FilesHelper will now launch full-screen with full offline support!'}</li>
        </ol>
      </div>
    `,
    footerHtml: `<button type="button" class="btn btn-primary" id="guide-ok">${escapeHtml(t('done'))}</button>`,
    onMount(backdrop, close) {
      backdrop.querySelector('#guide-ok').addEventListener('click', close);
    },
  });
}

// ==========================================================================
// Phase 2-4 Launchers (Deep Search Indexer, OCR Picker, PDF Studio, FFmpeg)
// ==========================================================================

let bgIndexPanelEl = null;

function initBackgroundIndexFloatingPanel() {
  SearchEngine.subscribeBackgroundIndex(async (st) => {
    if (st.running) {
      if (!bgIndexPanelEl) {
        bgIndexPanelEl = document.createElement('div');
        bgIndexPanelEl.id = 'bg-index-panel';
        bgIndexPanelEl.className = 'import-panel bg-index-panel';
        bgIndexPanelEl.innerHTML = `
          <div class="import-panel-row">
            <span class="spinner small"></span>
            <div class="import-panel-text" id="bgi-open" role="button" tabindex="0">
              <div class="import-panel-title" id="bgi-title"></div>
              <div class="import-panel-sub" id="bgi-sub"></div>
            </div>
            <button type="button" class="pill-btn danger" id="bgi-stop" style="height:28px;font-size:11.5px;padding:0 10px;">${escapeHtml(L('Dừng', 'Stop'))}</button>
          </div>
          <div class="import-progress"><div class="import-progress-bar" id="bgi-bar"></div></div>
        `;
        document.body.appendChild(bgIndexPanelEl);
        bgIndexPanelEl.querySelector('#bgi-open')?.addEventListener('click', () => openDeepSearchManagerSheet());
        bgIndexPanelEl.querySelector('#bgi-stop')?.addEventListener('click', (ev) => {
          ev.stopPropagation();
          SearchEngine.stopBackgroundIndex();
        });
      }

      const titleEl = bgIndexPanelEl.querySelector('#bgi-title');
      const subEl = bgIndexPanelEl.querySelector('#bgi-sub');
      const barEl = bgIndexPanelEl.querySelector('#bgi-bar');
      const pct = st.total > 0 ? Math.round((st.done / st.total) * 100) : 8;

      if (titleEl) {
        titleEl.textContent = st.phase === 'ocr'
          ? L(`[OCR nền] Đang quét ${st.done}/${st.total || '…'} tệp`, `[BG OCR] Scanning ${st.done}/${st.total || '…'} files`)
          : L(`[Index nền] Đang quét ${st.done}/${st.total || '…'} tệp`, `[BG Index] Scanning ${st.done}/${st.total || '…'} files`);
      }
      if (subEl) {
        subEl.textContent = st.detail
          ? `${st.currentName} — ${st.detail}`
          : (st.currentName || L('Bạn có thể tiếp tục dùng ứng dụng bình thường…', 'You can keep using the app normally…'));
      }
      if (barEl) barEl.style.width = `${Math.max(5, Math.min(100, pct))}%`;
      return;
    }

    // Finished or stopped
    if (bgIndexPanelEl) {
      bgIndexPanelEl.remove();
      bgIndexPanelEl = null;
    }

    if (st.eventType === 'error' && st.lastError) {
      showToast(st.lastError, 'error');
      return;
    }

    if (st.eventType === 'done' && st.lastSummary) {
      const res = st.lastSummary;
      if (res.ocrDone > 0) await refreshData();
      if (state.searchQuery && state.searchQuery.trim().length >= 2) {
        SearchEngine.searchDeepContent(state.searchQuery).then((hits) => {
          state.deepHits = hits;
          state.deepQuery = state.searchQuery.trim();
          render();
        }).catch(() => {});
      }

      if (res.total === 0 && res.ocrTotal === 0) {
        showToast(L('Tất cả tài liệu & ảnh đều đã được đánh index!', 'All documents & images are already indexed!'), 'success');
      } else if (res.cancelled) {
        showToast(L(
          `Đã dừng index nền (đã lưu ${res.done} tài liệu, ${res.ocrDone} tệp OCR)`,
          `Stopped background index (saved ${res.done} docs, ${res.ocrDone} OCR files)`
        ));
      } else {
        const parts = [];
        if (res.done > 0) parts.push(L(`${res.done} tài liệu (${res.chunksAdded} đoạn)`, `${res.done} docs (${res.chunksAdded} chunks)`));
        if (res.ocrDone > 0) parts.push(L(`OCR ${res.ocrDone} tệp (${res.ocrPagesScanned} trang/ảnh)`, `OCR'd ${res.ocrDone} files (${res.ocrPagesScanned} pages/images)`));
        const remTotal = (res.remaining || 0) + (res.ocrRemaining || 0);
        const extra = remTotal > 0 ? L(` • còn ${remTotal} tệp đợt sau`, ` • ${remTotal} remaining`) : '';
        showToast(`${L('Đã index xong', 'Indexed')} ${parts.join(' + ')}${extra}`, 'success');
      }
    }
  });
}

async function openDeepSearchManagerSheet() {
  const stats = await SearchEngine.getIndexStats(state.allItems);
  const bgNow = SearchEngine.getBackgroundIndexState();
  let unsubSheet = null;

  openSheet({
    title: L('Tìm kiếm sâu trong nội dung (Full-text)', 'Deep Full-Text Search Index'),
    bodyHtml: `
      <div class="ai-status-card">
        <div class="ai-status-top">
          <span class="ai-badge ready">MiniSearch + Worker + OCR</span>
          <span class="ai-count">${escapeHtml(L(
            `${stats.indexedCount}/${stats.eligibleCount} tài liệu`,
            `${stats.indexedCount}/${stats.eligibleCount} docs`
          ))}</span>
        </div>
        <p class="ai-status-desc">${escapeHtml(L(
          'Trích xuất toàn văn từ PDF (từng trang), DOCX, XLSX (từng sheet), EPUB, TXT/MD/JSON/CSV và tự động OCR ảnh chụp / trang PDF scan hoặc có ảnh nhúng. Chạy hoàn toàn ở chế độ nền — bạn có thể đóng cửa sổ này và dùng app bình thường.',
          'Extracts text from PDF (per page), DOCX, XLSX (per sheet), EPUB, TXT/MD/JSON/CSV and automatically OCRs images & scanned/image PDF pages. Runs in the background so you can keep browsing.'
        ))}</p>
        <div class="ai-status-sub">${escapeHtml(L(
          `Đã lưu ${stats.totalChunks} đoạn nội dung • OCR ảnh & PDF: ${stats.ocrDoneCount}/${stats.ocrEligibleCount}${stats.ocrPendingCount > 0 ? ` (còn ${stats.ocrPendingCount} chờ quét)` : ''}`,
          `Stored ${stats.totalChunks} chunks • Image & PDF OCR: ${stats.ocrDoneCount}/${stats.ocrEligibleCount}${stats.ocrPendingCount > 0 ? ` (${stats.ocrPendingCount} pending)` : ''}`
        ))}</div>
      </div>

      <label class="ai-org-tag-opt" style="margin:10px 0 8px;">
        <input type="checkbox" id="ds-include-ocr" ${bgNow.includeOcr ? 'checked' : ''} ${bgNow.running ? 'disabled' : ''} />
        <span>${escapeHtml(L(
          'Tự động OCR ảnh & trang PDF scan / có ảnh nhúng khi đánh index',
          'Automatically OCR images & scanned/embedded-image PDF pages during indexing'
        ))}</span>
      </label>

      <div class="ocr-controls" id="ds-ocr-lang-row" style="margin-bottom:10px;${bgNow.includeOcr ? '' : 'display:none;'}">
        <label class="form-label" for="ds-ocr-lang" style="margin:0;">${escapeHtml(L('Ngôn ngữ OCR', 'OCR Language'))}</label>
        <select id="ds-ocr-lang" class="form-input" style="width:auto;min-width:170px;height:34px;" ${bgNow.running ? 'disabled' : ''}>
          <option value="vie+eng" ${bgNow.ocrLang === 'vie+eng' ? 'selected' : ''}>${escapeHtml(L('Tiếng Việt + Anh', 'Vietnamese + English'))}</option>
          <option value="vie" ${bgNow.ocrLang === 'vie' ? 'selected' : ''}>${escapeHtml(L('Chỉ Tiếng Việt', 'Vietnamese only'))}</option>
          <option value="eng" ${bgNow.ocrLang === 'eng' ? 'selected' : ''}>English</option>
        </select>
      </div>

      <div id="ds-progress-wrap" class="ai-progress-wrap" style="${bgNow.running ? '' : 'display:none;'}">
        <div class="ai-progress-head">
          <span id="ds-stage">${escapeHtml(L('Đang chạy nền…', 'Running in background…'))}</span>
          <div style="display:flex;gap:6px;">
            <button type="button" class="pill-btn subtle" id="ds-minimize" style="height:26px;font-size:11.5px;">${escapeHtml(L('Thu nhỏ', 'Minimize'))}</button>
            <button type="button" class="pill-btn danger" id="ds-stop" style="height:26px;font-size:11.5px;">${escapeHtml(L('Dừng', 'Stop'))}</button>
          </div>
        </div>
        <div class="ai-progress-track"><div class="ai-progress-fill" id="ds-fill" style="width:8%;"></div></div>
        <div class="ai-progress-file" id="ds-file"></div>
      </div>

      <div class="ios-card">
        <button type="button" class="setting-row" id="ds-run" ${bgNow.running ? 'disabled' : ''}>
          <div class="setting-left">
            <div class="setting-icon" style="background:rgba(14,165,233,0.14);color:#0284C7;">${Icons.fileSearch(17)}</div>
            <div>
              <div class="setting-title">${escapeHtml(bgNow.running
                ? L('Đang đánh index ở chế độ nền…', 'Indexing in background…')
                : L('Đánh index chạy nền (tài liệu & OCR)', 'Run background index (docs & OCR)'))}</div>
              <div class="setting-sub">${escapeHtml(L('Tối đa 30 tài liệu + 12 ảnh/PDF OCR mỗi đợt; bạn vẫn dùng app bình thường', 'Up to 30 docs + 12 OCR files per batch; keeps running while you browse'))}</div>
            </div>
          </div>
          <div class="setting-right">${Icons.chevronRight(15)}</div>
        </button>

        ${stats.totalChunks > 0 || stats.totalDocsIndexed > 0 ? `
          <button type="button" class="setting-row" id="ds-clear" ${bgNow.running ? 'disabled' : ''}>
            <div class="setting-left">
              <div class="setting-icon" style="background:rgba(255,59,48,0.11);color:#DC2626;">${Icons.trash(17)}</div>
              <div>
                <div class="setting-title" style="color:var(--danger);">${escapeHtml(L('Xóa chỉ mục tìm kiếm sâu', 'Clear full-text index'))}</div>
                <div class="setting-sub">${escapeHtml(L('Chỉ xóa dữ liệu chỉ mục, không xóa tệp gốc', 'Removes search index only; files are untouched'))}</div>
              </div>
            </div>
            <div class="setting-right">${Icons.chevronRight(15)}</div>
          </button>
        ` : ''}
      </div>
    `,
    onClose() {
      // Closing the sheet NEVER aborts background indexing!
      unsubSheet?.();
      unsubSheet = null;
    },
    onMount(backdrop, close) {
      const progWrap = backdrop.querySelector('#ds-progress-wrap');
      const stageEl = backdrop.querySelector('#ds-stage');
      const fillEl = backdrop.querySelector('#ds-fill');
      const fileEl = backdrop.querySelector('#ds-file');
      const includeOcrEl = backdrop.querySelector('#ds-include-ocr');
      const ocrLangEl = backdrop.querySelector('#ds-ocr-lang');
      const ocrLangRow = backdrop.querySelector('#ds-ocr-lang-row');

      const syncSheetWithBg = (st) => {
        if (!backdrop.isConnected) return;
        const isRun = Boolean(st.running);
        progWrap.style.display = isRun ? '' : 'none';
        backdrop.querySelectorAll('.setting-row').forEach((b) => { b.disabled = isRun; });
        if (includeOcrEl) includeOcrEl.disabled = isRun;
        if (ocrLangEl) ocrLangEl.disabled = isRun;
        if (isRun) {
          const pct = st.total > 0 ? Math.round((st.done / st.total) * 100) : 8;
          stageEl.textContent = st.phase === 'ocr'
            ? L(`[OCR nền] Đang quét ảnh & PDF ${st.done}/${st.total || '…'}…`, `[BG OCR] Scanning images & PDFs ${st.done}/${st.total || '…'}…`)
            : L(`[Văn bản] Đang lập chỉ mục ${st.done}/${st.total || '…'} tệp…`, `[Text] Indexing ${st.done}/${st.total || '…'} files…`);
          fillEl.style.width = `${Math.max(5, Math.min(100, pct))}%`;
          fileEl.textContent = st.detail ? `${st.currentName} — ${st.detail}` : (st.currentName || '');
        } else if (st.eventType === 'done') {
          close();
        }
      };

      unsubSheet = SearchEngine.subscribeBackgroundIndex(syncSheetWithBg);
      if (bgNow.running) syncSheetWithBg(bgNow);

      includeOcrEl?.addEventListener('change', () => {
        if (ocrLangRow) ocrLangRow.style.display = includeOcrEl.checked ? '' : 'none';
      });

      backdrop.querySelector('#ds-minimize')?.addEventListener('click', close);
      backdrop.querySelector('#ds-stop')?.addEventListener('click', () => SearchEngine.stopBackgroundIndex());

      backdrop.querySelector('#ds-run')?.addEventListener('click', () => {
        if (SearchEngine.getBackgroundIndexState().running) return;
        const includeOcr = Boolean(includeOcrEl?.checked);
        const ocrLang = ocrLangEl?.value || 'vie+eng';

        SearchEngine.startBackgroundIndex(state.allItems, {
          maxFiles: 30,
          includeOcr,
          ocrLang,
          maxOcrFiles: 12,
          maxPdfOcrPages: 15,
        }).catch(() => {});

        showToast(L('Đang đánh index ở chế độ nền — bạn có thể tiếp tục dùng app!', 'Indexing in background — feel free to keep browsing!'));
        close();
      });

      backdrop.querySelector('#ds-clear')?.addEventListener('click', async () => {
        if (SearchEngine.getBackgroundIndexState().running) return;
        await SearchEngine.clearFullTextIndex();
        state.deepHits = new Map();
        state.deepQuery = '';
        showToast(L('Đã xóa chỉ mục tìm kiếm sâu', 'Cleared full-text index'), 'success');
        close();
      });
    },
  });
}

function openFilePickerForTool({ title, items, emptyMsg, onPick }) {
  if (items.length === 0) {
    showToast(emptyMsg);
    return;
  }
  openSheet({
    title,
    bodyHtml: `
      <div class="ios-card">
        ${items.slice(0, 60).map((it) => `
          <button type="button" class="setting-row" data-pick-file="${it.id}">
            <div class="setting-left">
              <div class="file-thumb ${getFileCategory(it)}" style="width:34px;height:34px;">${categoryIcon(getFileCategory(it), 17)}</div>
              <div style="min-width:0;">
                <div class="setting-title" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(it.name)}</div>
                <div class="setting-sub">${escapeHtml(formatBytes(it.size))} • ${escapeHtml(formatDate(it.updatedAt))}</div>
              </div>
            </div>
            <div class="setting-right">${Icons.chevronRight(15)}</div>
          </button>
        `).join('')}
      </div>
    `,
    onMount(backdrop, close) {
      backdrop.querySelectorAll('[data-pick-file]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const chosen = state.itemsById.get(btn.dataset.pickFile);
          close();
          if (chosen) setTimeout(() => onPick(chosen), 260);
        });
      });
    },
  });
}

function openOcrPickerSheet() {
  const targets = state.allItems
    .filter((i) => !i.trashed && i.type === 'file' && ['image', 'pdf'].includes(getFileCategory(i)))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  openFilePickerForTool({
    title: L('Chọn Ảnh hoặc PDF để quét OCR', 'Choose an Image or PDF for OCR'),
    items: targets,
    emptyMsg: L('Chưa có ảnh hoặc tệp PDF nào trong kho để chạy OCR', 'No images or PDFs in vault for OCR'),
    onPick: (file) => Ocr.openOcrSheet(file, { onIndexed: () => refreshData() }),
  });
}

async function openImageStudioLazy(item) {
  const mod = await import('./image-studio.js');
  return mod.openImageStudio(item, { onSaved: () => refreshData() });
}

function openImageStudioPickerSheet() {
  const imgs = state.allItems
    .filter((i) => !i.trashed && i.type === 'file' && getFileCategory(i) === 'image' && getExtension(i.name) !== 'svg')
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  openFilePickerForTool({
    title: L('Chọn ảnh để mở trong Studio Ảnh Pro', 'Choose a photo for Image Studio Pro'),
    items: imgs,
    emptyMsg: L('Chưa có ảnh nào trong kho', 'No photos in your vault'),
    onPick: (img) => openImageStudioLazy(img),
  });
}

function openVideoStudioLauncher() {
  const vids = state.allItems
    .filter((i) => !i.trashed && i.type === 'file' && getFileCategory(i) === 'video')
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  openActionSheet(L('Studio Video Pro', 'Video Studio Pro'), [[
    {
      label: L('Chỉnh sửa 1 Video (Cắt, Tốc độ, Nén, Xoay, GIF, Nhạc)', 'Edit a Video (Trim, Speed, Compress, Rotate, GIF, Audio)'),
      icon: Icons.film(18),
      onClick: () => openFilePickerForTool({
        title: L('Chọn video để mở trong Studio Video Pro', 'Choose a video for Video Studio Pro'),
        items: vids,
        emptyMsg: L('Chưa có video nào trong kho', 'No videos in your vault'),
        onPick: (vid) => MediaTools.openMediaToolsSheet(vid, { onDone: () => refreshData() }),
      }),
    },
    {
      label: L('Gộp nhiều Video thành 1 tệp MP4', 'Merge Multiple Videos into 1 MP4'),
      icon: Icons.layers(18),
      onClick: () => MediaTools.openVideoMergeSheet({
        allItems: state.allItems,
        parentFolderId: state.currentFolderId,
        onDone: () => refreshData(),
      }),
    },
  ]]);
}

function openPdfStudioLauncher() {
  const pdfs = state.allItems
    .filter((i) => !i.trashed && i.type === 'file' && getFileCategory(i) === 'pdf')
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  openActionSheet(L('PDF Studio', 'PDF Studio'), [[
    {
      label: L('Gộp nhiều PDF / Ảnh thành 1 PDF', 'Merge PDFs / Images into 1 PDF'),
      icon: Icons.layers(18),
      onClick: () => PdfStudio.openPdfMergeSheet({
        allItems: state.allItems,
        parentFolderId: state.currentFolderId,
        onDone: () => refreshData(),
      }),
    },
    {
      label: L('Tách, xoay hoặc xóa trang trong 1 tệp PDF', 'Split, rotate, or delete pages in a PDF'),
      icon: Icons.pdf(18),
      onClick: () => openFilePickerForTool({
        title: L('Chọn tệp PDF cần chỉnh sửa', 'Choose a PDF to edit'),
        items: pdfs,
        emptyMsg: L('Chưa có tệp PDF nào trong kho', 'No PDF files in your vault'),
        onPick: (pdf) => PdfStudio.openPdfPageEditorSheet({ item: pdf, onDone: () => refreshData() }),
      }),
    },
  ]]);
}

// ==========================================================================
// File Input & Drag-and-Drop Wiring + Boot
// ==========================================================================

function setupInputsAndDrop() {
  const afterImport = async () => {
    await refreshData();
    if (state.tab !== 'files') navigateTo('files', state.currentFolderId);
  };

  const handlePicked = async (e) => {
    Lock.endNativeInteraction(600);
    const input = e.target;
    const files = Array.from(input.files || []);
    if (files.length === 0) return;
    // IMPORTANT (iOS Safari / WebKit): Do NOT clear `input.value = ''` before
    // reading the File objects! On iOS, clearing the <input webkitdirectory>
    // immediately revokes WebKit's temporary security-scoped folder access and
    // triggers `NotReadableError` on every file (even small JPG/PNG files).
    try {
      await Importer.runImport(files, state.currentFolderId, { onDone: afterImport });
    } finally {
      try { input.value = ''; } catch {}
    }
  };

  document.getElementById('input-files')?.addEventListener('change', handlePicked);
  document.getElementById('input-media')?.addEventListener('change', handlePicked);
  document.getElementById('input-folder')?.addEventListener('change', handlePicked);

  const overlay = document.getElementById('drop-overlay');
  let dragDepth = 0;
  const hasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes('Files');

  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e) || Lock.isLocked()) return;
    e.preventDefault();
    dragDepth++;
    overlay?.classList.add('visible');
  });
  window.addEventListener('dragover', (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) overlay?.classList.remove('visible');
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    overlay?.classList.remove('visible');
    if (Lock.isLocked()) return;
    // Entries must be captured synchronously while the drop event is active
    const collecting = Importer.collectFromDataTransfer(e.dataTransfer);
    const parentId = state.currentFolderId;
    collecting.then(({ files, emptyDirs, unreadable }) => (
      Importer.runImport(files, parentId, { emptyDirs, unreadable, onDone: afterImport })
    )).catch((err) => showToast(err?.message || 'Drop failed', 'error'));
  });
}

function showUpdateBanner(onUpdate) {
  if (document.getElementById('update-banner')) return;
  const bar = document.createElement('div');
  bar.id = 'update-banner';
  bar.className = 'update-banner';
  bar.setAttribute('role', 'status');
  bar.innerHTML = `
    <span class="update-banner-text">${escapeHtml(L('Đã có phiên bản mới của FilesHelper', 'A new version of FilesHelper is available'))}</span>
    <button type="button" class="pill-btn solid" id="btn-apply-update">${escapeHtml(L('Cập nhật', 'Update'))}</button>
    <button type="button" class="icon-btn" id="btn-dismiss-update" aria-label="${escapeHtml(t('close'))}">${Icons.close(14)}</button>
  `;
  document.body.appendChild(bar);
  bar.querySelector('#btn-apply-update').addEventListener('click', () => {
    bar.querySelector('#btn-apply-update').disabled = true;
    onUpdate();
  });
  bar.querySelector('#btn-dismiss-update').addEventListener('click', () => bar.remove());
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  // New versions install in the background and wait; the user decides when to
  // reload, so an unsaved note or a playing video is never interrupted.
  const updateSW = registerSW({
    immediate: true,
    onNeedRefresh() {
      showUpdateBanner(() => {
        Lock.markUpdateReload();
        updateSW(true);
      });
    },
    onRegisteredSW(_swUrl, registration) {
      if (!registration) return;
      // Home-screen apps can stay open for days: re-check for updates on resume
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') registration.update().catch(() => {});
      });
    },
  });
}

function setupViewer() {
  Viewer.initViewer({
    getItem: (id) => state.itemsById.get(id) || null,
    getRouteHash: () => currentRouteHash(),
    // Default "next / previous" list when a file is opened from a deep link
    getSiblingIds: (item) => sortItems(
      state.allItems.filter((i) => !i.trashed && (i.parentId ?? null) === (item.parentId ?? null))
    ).map((i) => i.id),
    getAllFiles: () => sortItems(
      state.allItems.filter((i) => !i.trashed && i.type === 'file')
    ),
    renderThumb: (item, kind) => {
      const thumb = Thumbnails.getCachedThumbSync(item);
      return { html: renderThumbInner(item, getFileCategory(item), thumb, kind), ready: Boolean(thumb) };
    },
    hydrateThumbs: (el) => hydrateThumbnails(el),
    openActions: (item) => openItemActionSheet(item, { inViewer: true }),
    openInfo: (item) => openItemInfoSheet(item),
    share: (items, forceDownload = false) => handleShareItems(items, forceDownload),
    toggleStar: (item) => handleToggleStar(item),
    trash: async (item) => {
      await Storage.trashItems([item.id]);
      showToast(t('toastTrashed', 1), 'success');
      await refreshData();
    },
    refresh: () => refreshData(),
  });
}

async function boot() {
  document.documentElement.lang = getLang();
  applyTheme();
  // React to system theme changes when user chose "System"
  try {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (state.theme === 'system') applyTheme();
    });
  } catch (_) {}
  // Show the lock screen before any file name is rendered
  Lock.initLock({
    onUnlock: () => render(),
    onLock: () => {
      AI.releaseResources();
      SearchEngine.stopBackgroundIndex();
      SearchEngine.releaseSearchWorker();
      PdfStudio.releasePdfWorker();
    },
  });
  await Storage.initStorage();
  initBackgroundIndexFloatingPanel();
  setupInputsAndDrop();
  setupViewer();
  await refreshData();
  applyInitialRoute();
  window.addEventListener('popstate', handleRoutePop);
  Viewer.restoreFromLocation();
  initEdgeSwipe({
    onBack: goBack,
    onForward: goForward,
    canBack: canSwipeBack,
    canForward: () => Hist.canGoForward(),
    isBlocked: () => Lock.isLocked() || Importer.isImportRunning() || document.documentElement.classList.contains('studio-open'),
  });
  registerServiceWorker();
}

boot();

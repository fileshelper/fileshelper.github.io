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
  tab: 'files',            // 'files' | 'recent' | 'tools' | 'manage'
  currentFolderId: null,   // null = root vault
  searchOpen: false,
  searchQuery: '',
  tagsOpen: false,
  tagFilter: null,         // null or color tag id
  recentSegment: 'recent', // 'recent' | 'starred' | 'categories'
  categoryFilter: null,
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
  recentList: [],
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
  const q = state.searchQuery.trim().toLowerCase();

  let filtered;
  if (q) {
    filtered = active.filter((i) => {
      const tagNames = (i.tags || []).map((tid) => {
        const tg = COLOR_TAGS.find((c) => c.id === tid);
        return tg ? `${tg.vi} ${tg.en}`.toLowerCase() : '';
      }).join(' ');
      return i.name.toLowerCase().includes(q) || tagNames.includes(q);
    });
  } else if (state.tagFilter) {
    filtered = active.filter((i) => (i.tags || []).includes(state.tagFilter));
  } else {
    filtered = active.filter((i) => (i.parentId ?? null) === (state.currentFolderId ?? null));
  }
  return sortItems(filtered);
}

function countFolderChildren(folderId) {
  return state.allItems.filter((i) => !i.trashed && i.parentId === folderId).length;
}

// ---------- History routing: every screen change is a real history entry ----------
// URL hash: ""            Files tab, root folder
//           "#f=<id>"     Files tab, inside a folder
//           "#t=<tab>"    Recents / Tools / Manage
//           "#view=<id>"  a file page (owned by viewer.js)
// This makes the browser Back/Forward buttons, Safari's edge swipe, Android's back
// gesture and our own iOS Home Screen swipe all behave the same way.

const ROUTE_TABS = ['files', 'recent', 'tools', 'manage'];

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
  if (state.tab === 'recent') return `recent:${state.recentSegment}:${state.categoryFilter || ''}`;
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
  ` : (state.tab === 'recent' ? `
    <button type="button" class="icon-btn" id="btn-top-more" aria-label="${escapeHtml(L('Tùy chọn hiển thị', 'View options'))}">
      ${Icons.more(19)}
    </button>
    <button type="button" class="pill-btn subtle" id="btn-lang-quick">${getLang().toUpperCase()}</button>
  ` : `
    <button type="button" class="pill-btn subtle" id="btn-lang-quick">${getLang().toUpperCase()}</button>
  `);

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
    }
    render();
    if (state.searchOpen) {
      setTimeout(() => document.getElementById('fh-search-input')?.focus(), 40);
    }
  });
  el.querySelector('#btn-top-more')?.addEventListener('click', () => {
    if (state.tab === 'recent') {
      openOptionsMenu(state.recentList, currentViewKey(), { allowSelect: false, allowSort: false, allowTags: false });
    } else {
      openOptionsMenu(getVisibleFilesForBrowse(), currentViewKey());
    }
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
  } else if (state.tab === 'recent') {
    renderRecentTab(main);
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
          <input id="fh-search-input" class="search-input" type="search" value="${escapeHtml(state.searchQuery)}" placeholder="${escapeHtml(t('searchPlaceholder'))}" autocomplete="off" />
          <button type="button" class="search-clear" id="btn-clear-search" aria-label="Clear" style="${state.searchQuery ? '' : 'display:none;'}">&times;</button>
        </div>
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

  // Live search without losing focus
  const searchInput = container.querySelector('#fh-search-input');
  const clearBtn = container.querySelector('#btn-clear-search');
  searchInput?.addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    if (clearBtn) clearBtn.style.display = state.searchQuery ? '' : 'none';
    const r = document.getElementById('files-region');
    const updated = getVisibleFilesForBrowse();
    if (r) {
      mountItemsCollection(r, updated, currentViewKey(), { footer: true });
    }
  });
  clearBtn?.addEventListener('click', () => {
    state.searchQuery = '';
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

// ---------- TAB 2: RECENTS & STARRED ----------
function renderRecentTab(container) {
  const activeFiles = state.allItems.filter((i) => !i.trashed && i.type === 'file');
  const activeAll = state.allItems.filter((i) => !i.trashed);

  let listToBind = [];
  let mountListMode = false;
  let emptyCustomHtml = null;
  let staticBodyHtml = '';
  let catHeaderHtml = '';
  const viewKey = currentViewKey();

  if (state.recentSegment === 'recent') {
    listToBind = [...activeFiles].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 200);
    mountListMode = true;
  } else if (state.recentSegment === 'starred') {
    listToBind = activeAll.filter((i) => i.starred).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    mountListMode = true;
    emptyCustomHtml = `
      <div class="empty-state">
        <div class="empty-icon">${Icons.star(26)}</div>
        <h3 class="empty-title">${escapeHtml(getLang() === 'vi' ? 'Chưa có mục gắn sao' : 'No Starred Items')}</h3>
        <p class="empty-desc">${escapeHtml(getLang() === 'vi' ? 'Chạm biểu tượng ••• ở bất kỳ tệp nào để gắn sao truy cập nhanh.' : 'Tap ••• on any file or folder to star it for quick access.')}</p>
      </div>
    `;
  } else {
    const cats = [
      { id: 'image',   label: t('catImage'),   color: '#0EA5E9' },
      { id: 'video',   label: t('catVideo'),   color: '#AF52DE' },
      { id: 'audio',   label: t('catAudio'),   color: '#FF2D55' },
      { id: 'pdf',     label: t('catPdf'),     color: '#FF3B30' },
      { id: 'archive', label: t('catArchive'), color: '#F59E0B' },
      { id: 'code',    label: t('catCode'),    color: '#5856D6' },
      { id: 'doc',     label: t('catDoc'),     color: '#24B47E' },
      { id: 'other',   label: t('catOther'),   color: '#8E8E93' },
    ];
    const counts = {};
    for (const f of activeFiles) {
      const c = getFileCategory(f);
      if (!counts[c]) counts[c] = { n: 0, size: 0 };
      counts[c].n++;
      counts[c].size += f.size || 0;
    }

    if (state.categoryFilter) {
      listToBind = activeFiles
        .filter((f) => getFileCategory(f) === state.categoryFilter)
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      const catMeta = cats.find((c) => c.id === state.categoryFilter);
      catHeaderHtml = `
        <div class="list-toolbar">
          <button type="button" class="pill-btn subtle" id="btn-cat-back">${Icons.chevronLeft(15)} ${escapeHtml(catMeta?.label || '')}</button>
          <span class="list-meta">${escapeHtml(t('itemsCount', listToBind.length))}</span>
        </div>
      `;
      mountListMode = true;
    } else {
      staticBodyHtml = `
        <div class="tools-grid">
          ${cats.map((c) => {
            const st = counts[c.id] || { n: 0, size: 0 };
            return `
              <button type="button" class="tool-card" data-open-cat="${c.id}">
                <div class="tool-icon" style="background:${c.color}1F;color:${c.color};">${categoryIcon(c.id, 21)}</div>
                <div class="tool-body">
                  <div class="tool-title">${escapeHtml(c.label)}</div>
                  <div class="tool-desc">${escapeHtml(t('itemsCount', st.n))} • ${escapeHtml(formatBytes(st.size))}</div>
                </div>
                ${Icons.chevronRight(16)}
              </button>
            `;
          }).join('')}
        </div>
      `;
    }
  }

  container.innerHTML = `
    <div class="segmented">
      <button type="button" class="segmented-btn ${state.recentSegment === 'recent' ? 'active' : ''}" data-seg="recent">${escapeHtml(t('segRecent'))}</button>
      <button type="button" class="segmented-btn ${state.recentSegment === 'starred' ? 'active' : ''}" data-seg="starred">${escapeHtml(t('segStarred'))}</button>
      <button type="button" class="segmented-btn ${state.recentSegment === 'categories' ? 'active' : ''}" data-seg="categories">${escapeHtml(t('segCategories'))}</button>
    </div>

    ${catHeaderHtml}
    <div id="recent-body">${mountListMode ? '' : staticBodyHtml}</div>
  `;

  container.querySelectorAll('[data-seg]').forEach((b) => {
    b.addEventListener('click', () => {
      state.recentSegment = b.dataset.seg;
      state.categoryFilter = null;
      render();
    });
  });

  container.querySelectorAll('[data-open-cat]').forEach((b) => {
    b.addEventListener('click', () => {
      state.categoryFilter = b.dataset.openCat;
      render();
    });
  });
  container.querySelector('#btn-cat-back')?.addEventListener('click', () => {
    state.categoryFilter = null;
    render();
  });

  state.recentList = listToBind;
  const recentBody = container.querySelector('#recent-body');
  if (mountListMode) {
    bindItemEvents(recentBody);
    mountItemsCollection(recentBody, listToBind, viewKey, { footer: false, emptyHtml: emptyCustomHtml });
  }
}

// ---------- TAB 3: POWER TOOLS & STORAGE ----------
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
        FilesHelper PWA • <strong>fileshelper.github.io</strong> • v1.4.1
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
    { id: 'recent', label: t('tabRecent'), icon: Icons.clock(20) },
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
      primaryGroup.push({ label: t('actOptimizeImg'), icon: Icons.sparkles(18), onClick: () => openImageOptimizerSheet(item) });
    }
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
  const res = await shareOrDownloadFiles(files, { forceDownload });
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
    await shareOrDownloadFiles([file]);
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
  const thumb = Thumbnails.getCachedThumbSync(item);
  openSheet({
    title: t('actInfo'),
    bodyHtml: `
      <div class="meta-grid">
        <div class="meta-box" style="grid-column:1 / -1;"><div class="meta-k">${escapeHtml(getLang() === 'vi' ? 'Tên mục' : 'Name')}</div><div class="meta-v">${escapeHtml(item.name)}</div></div>
        <div class="meta-box"><div class="meta-k">${escapeHtml(t('sortSize'))}</div><div class="meta-v">${escapeHtml(item.type === 'folder' ? t('itemsCount', countFolderChildren(item.id)) : formatBytes(item.size))}</div></div>
        <div class="meta-box"><div class="meta-k">${escapeHtml(getLang() === 'vi' ? 'Lưu trữ' : 'Engine')}</div><div class="meta-v">${escapeHtml((item.storageKind || 'idb').toUpperCase())}</div></div>
        ${thumb?.width && thumb?.height ? `<div class="meta-box"><div class="meta-k">${escapeHtml(getLang() === 'vi' ? 'Kích thước' : 'Dimensions')}</div><div class="meta-v">${thumb.width} × ${thumb.height}</div></div>` : ''}
        ${thumb?.duration > 0 ? `<div class="meta-box"><div class="meta-k">${escapeHtml(getLang() === 'vi' ? 'Thời lượng' : 'Duration')}</div><div class="meta-v">${escapeHtml(Thumbnails.formatDuration(thumb.duration))}</div></div>` : ''}
        ${thumb?.pageCount > 0 ? `<div class="meta-box"><div class="meta-k">${escapeHtml(getLang() === 'vi' ? 'Số trang PDF' : 'PDF Pages')}</div><div class="meta-v">${thumb.pageCount}</div></div>` : ''}
        <div class="meta-box"><div class="meta-k">MIME</div><div class="meta-v">${escapeHtml(item.mimeType || item.type)}</div></div>
        <div class="meta-box"><div class="meta-k">${escapeHtml(getLang() === 'vi' ? 'Cập nhật' : 'Modified')}</div><div class="meta-v">${escapeHtml(new Date(item.updatedAt).toLocaleString())}</div></div>
        ${item.sha256 ? `<div class="meta-box" style="grid-column:1 / -1;"><div class="meta-k">SHA-256</div><div class="meta-v mono" style="font-size:11.5px;">${escapeHtml(item.sha256)}</div></div>` : ''}
      </div>
    `,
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
// File Input & Drag-and-Drop Wiring + Boot
// ==========================================================================

function setupInputsAndDrop() {
  const afterImport = async () => {
    await refreshData();
    if (state.tab !== 'files') navigateTo('files', state.currentFolderId);
  };

  const handlePicked = async (e) => {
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
      showUpdateBanner(() => updateSW(true));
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
  Lock.initLock({ onUnlock: () => render() });
  await Storage.initStorage();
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
    isBlocked: () => Lock.isLocked() || Importer.isImportRunning(),
  });
  registerServiceWorker();
}

boot();

// ==========================================================================
// FilesHelper — Windowed Virtual Scroll Engine (iOS Safari Native Momentum)
// Keeps DOM node count & GPU thumbnail memory bounded even in folders with
// 5,000+ photos / videos while preserving native window scroll physics.
// ==========================================================================

export const VIRTUAL_THRESHOLD = 60;

const activeInstances = new Set();

export function destroyAllVirtualLists() {
  for (const inst of activeInstances) {
    inst.destroy();
  }
  activeInstances.clear();
}

function detectColumns(el, isList) {
  if (isList) return 1;
  try {
    const style = getComputedStyle(el);
    const tpl = style.gridTemplateColumns || '';
    if (tpl && tpl !== 'none') {
      const cols = tpl.trim().split(/\s+/).filter(Boolean).length;
      if (cols >= 1) return cols;
    }
  } catch {}
  return 1;
}

function detectRowGap(el, isList) {
  if (isList) return 0;
  try {
    const style = getComputedStyle(el);
    const gap = parseFloat(style.rowGap || style.gap || '0');
    return Number.isFinite(gap) ? gap : 0;
  } catch {}
  return 0;
}

/**
 * Mount a windowed virtualizer on an existing grid/list container element.
 *
 * Uses padding-top / padding-bottom spacers on the container itself so CSS Grid
 * columns, responsive breakpoints, card borders, and native iOS scroll physics
 * stay 100% intact.
 *
 * @param {HTMLElement} container  The `.file-grid`, `.file-list`, `.photo-grid`, or `.yt-feed` element
 * @param {Array} items            Full ordered array of items to virtualize
 * @param {Function} renderItem    (item) => HTML string for a single item
 * @param {Object} opts
 * @param {boolean} [opts.isList]
 * @param {Function} [opts.onWindowPainted]  Called after DOM window updates (e.g. hydrateThumbnails)
 */
export function mountVirtualList(container, items, renderItem, { isList = false, onWindowPainted = null } = {}) {
  if (!container || !items || items.length < VIRTUAL_THRESHOLD) {
    return null;
  }

  let cols = 1;
  let rowGap = 0;
  let rowHeight = isList ? 56 : 160;
  let startRow = -1;
  let endRow = -1;
  let rafId = 0;
  let destroyed = false;

  const measureGeometry = () => {
    cols = detectColumns(container, isList);
    rowGap = detectRowGap(container, isList);
    const firstChild = container.firstElementChild;
    if (firstChild) {
      const h = firstChild.getBoundingClientRect().height;
      if (h > 10) rowHeight = h;
    }
  };

  const computeRange = () => {
    const totalRows = Math.ceil(items.length / cols);
    const stride = Math.max(16, rowHeight + rowGap);
    const rect = container.getBoundingClientRect();
    const vh = window.innerHeight || 800;

    // Distance scrolled past the top of this container
    const scrolledInto = Math.max(0, -rect.top);
    const visibleRows = Math.ceil(vh / stride) + 1;
    // Generous ~1-viewport overscan above & below for fast 120Hz iPhone flicks
    const overscan = Math.max(4, visibleRows);

    const firstVisible = Math.floor(scrolledInto / stride);
    const nextStart = Math.max(0, firstVisible - overscan);
    const nextEnd = Math.min(totalRows, firstVisible + visibleRows + overscan);
    return { totalRows, stride, nextStart, nextEnd };
  };

  const paintWindow = (force = false) => {
    if (destroyed || !container.isConnected) return;
    const { totalRows, stride, nextStart, nextEnd } = computeRange();
    if (!force && nextStart === startRow && nextEnd === endRow) return;

    startRow = nextStart;
    endRow = nextEnd;

    const topPad = Math.max(0, startRow * stride);
    const trailingRows = Math.max(0, totalRows - endRow);
    const bottomPad = Math.max(0, trailingRows * stride - (trailingRows > 0 ? rowGap : 0));

    container.style.paddingTop = `${Math.round(topPad)}px`;
    container.style.paddingBottom = `${Math.round(bottomPad)}px`;

    const fromIdx = startRow * cols;
    const toIdx = Math.min(items.length, endRow * cols);
    const chunks = [];
    for (let i = fromIdx; i < toIdx; i++) {
      chunks.push(renderItem(items[i]));
    }
    container.innerHTML = chunks.join('');

    if (typeof onWindowPainted === 'function') {
      onWindowPainted(container);
    }
  };

  const scheduleUpdate = () => {
    if (destroyed || rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      paintWindow(false);
    });
  };

  let lastWidth = container.clientWidth;
  const onResize = () => {
    if (destroyed || !container.isConnected) return;
    const w = container.clientWidth;
    if (Math.abs(w - lastWidth) < 2) return;
    lastWidth = w;
    // Re-measure columns & row height after orientation change or window resize
    measureGeometry();
    paintWindow(true);
  };

  // Initial seed: render first small slice to measure exact real DOM row height
  cols = detectColumns(container, isList);
  rowGap = detectRowGap(container, isList);
  const seedCount = Math.min(items.length, Math.max(cols * 6, 18));
  container.innerHTML = items.slice(0, seedCount).map(renderItem).join('');
  measureGeometry();
  paintWindow(true);

  window.addEventListener('scroll', scheduleUpdate, { passive: true });
  window.addEventListener('resize', onResize, { passive: true });

  const instance = {
    refresh(force = true) {
      if (destroyed) return;
      paintWindow(force);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (rafId) cancelAnimationFrame(rafId);
      window.removeEventListener('scroll', scheduleUpdate);
      window.removeEventListener('resize', onResize);
      activeInstances.delete(instance);
    },
  };

  activeInstances.add(instance);
  return instance;
}

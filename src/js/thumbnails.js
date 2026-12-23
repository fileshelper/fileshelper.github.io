// ==========================================================================
// FilesHelper — Persistent Thumbnail Engine (Images, Videos, PDFs)
// Real image previews and real video frames, cached on-device in IndexedDB.
// ==========================================================================

import { getFileCategory } from './i18n.js';
import * as Storage from './storage.js';
// Vite emits the worker as a hashed asset and gives us its URL
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

// v2: larger thumbnails (YouTube-style 16:9 cards need ~720px) and ArrayBuffer storage
const THUMB_VERSION = 2;
const MAX_EDGE = { image: 540, video: 720, pdf: 480 };
// Cap live thumbnail ObjectURLs in RAM to avoid iOS Safari Jetsam crashes in huge folders
const MAX_MEMORY_THUMBS = 220;

const memoryCache = new Map(); // LRU map: id -> { updatedAt, url, width, height, duration, pageCount }
const inflight = new Map();    // id -> Promise
const failed = new Map();      // id -> updatedAt (skip repeated failing work in this session)

let pdfjsPromise = null;

async function loadPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = (async () => {
      // Separate lazy chunk: pdf.js is only downloaded when a PDF is first shown
      const pdfjs = await import('pdfjs-dist');
      pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
      return pdfjs;
    })().catch((err) => {
      pdfjsPromise = null;
      throw err;
    });
  }
  return pdfjsPromise;
}

export function isThumbnailSupported(item) {
  if (!item || item.type !== 'file') return false;
  const cat = getFileCategory(item);
  return cat === 'image' || cat === 'video' || cat === 'pdf';
}

export function getCachedThumbSync(item) {
  if (!item) return null;
  const entry = memoryCache.get(item.id);
  if (entry && entry.updatedAt === item.updatedAt) {
    // Refresh LRU recency
    memoryCache.delete(item.id);
    memoryCache.set(item.id, entry);
    return entry;
  }
  return null;
}

export function clearMemoryThumbCache(id = null) {
  if (id) {
    const entry = memoryCache.get(id);
    if (entry?.url) URL.revokeObjectURL(entry.url);
    memoryCache.delete(id);
    failed.delete(id);
    return;
  }
  memoryCache.forEach((entry) => {
    if (entry?.url) URL.revokeObjectURL(entry.url);
  });
  memoryCache.clear();
  failed.clear();
}

export function formatDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

// --------------------------------------------------------------------------
// Concurrency-limited job queues (iOS has few hardware video decoders)
// --------------------------------------------------------------------------

let queuePaused = false;
const queuePumpers = [];

export function setThumbQueuePaused(paused) {
  queuePaused = Boolean(paused);
  if (!queuePaused) {
    for (const pump of queuePumpers) pump();
  }
}

function createQueue(limit) {
  const queue = [];
  let active = 0;
  const pump = () => {
    if (queuePaused) return;
    while (!queuePaused && active < limit && queue.length > 0) {
      const job = queue.shift();
      active++;
      Promise.resolve()
        .then(job.fn)
        .then(job.resolve, job.reject)
        .finally(() => {
          active--;
          pump();
        });
    }
  };
  queuePumpers.push(pump);
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    pump();
  });
}

const runStillJob = createQueue(2);
const runVideoJob = createQueue(1);

function canvasToJpegBlob(canvas, quality = 0.8) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Canvas encode failed'))),
      'image/jpeg',
      quality
    );
  });
}

function fitSize(w, h, maxEdge) {
  const scale = Math.min(1, maxEdge / Math.max(w, h));
  return { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
}

// --------------------------------------------------------------------------
// Images
// --------------------------------------------------------------------------

async function generateImageThumb(blob, mimeType = '') {
  const type = (mimeType || blob.type || '').toLowerCase();
  // Keep crisp SVG vectors directly without rasterizing
  if (type.includes('svg')) {
    return { blob, width: 0, height: 0 };
  }

  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('Image decode failed'));
      img.src = url;
    });

    const nw = img.naturalWidth || img.width;
    const nh = img.naturalHeight || img.height;
    if (!nw || !nh) throw new Error('Image has no dimensions');
    const { w, h } = fitSize(nw, nh, MAX_EDGE.image);

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(img, 0, 0, w, h);

    const outBlob = await canvasToJpegBlob(canvas, 0.82);
    canvas.width = 0;
    canvas.height = 0;
    return { blob: outBlob, width: nw, height: nh };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// --------------------------------------------------------------------------
// Videos: capture a real frame
// --------------------------------------------------------------------------

let offscreenHost = null;

function getOffscreenHost() {
  // iOS Safari only decodes frames reliably for <video> elements that are in the
  // document and (technically) rendered, so keep a tiny, nearly invisible host.
  if (offscreenHost && offscreenHost.isConnected) return offscreenHost;
  offscreenHost = document.createElement('div');
  offscreenHost.setAttribute('aria-hidden', 'true');
  offscreenHost.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;overflow:hidden;opacity:0.01;pointer-events:none;z-index:-1;';
  document.body.appendChild(offscreenHost);
  return offscreenHost;
}

function waitForEvent(target, eventName, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      target.removeEventListener(eventName, onEvent);
      target.removeEventListener('error', onError);
      resolve(ok);
    };
    const onEvent = () => finish(true);
    const onError = () => finish(false);
    const timer = setTimeout(() => finish(false), timeoutMs);
    target.addEventListener(eventName, onEvent);
    target.addEventListener('error', onError);
  });
}

function waitForPresentedFrame(video) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, 260);
    if (typeof video.requestVideoFrameCallback === 'function') {
      video.requestVideoFrameCallback(() => {
        clearTimeout(timer);
        resolve();
      });
    }
  });
}

async function seekToFrame(video, time) {
  const target = Math.max(0, time);
  let seeked = false;
  try {
    const pending = waitForEvent(video, 'seeked', 4000);
    video.currentTime = target;
    seeked = await pending;
  } catch {
    seeked = false;
  }

  if (!seeked || video.readyState < 2) {
    // Some iOS codecs refuse to decode until playback has started once
    try {
      const playing = waitForEvent(video, 'timeupdate', 3000);
      await video.play();
      await playing;
    } catch {}
    try { video.pause(); } catch {}
  }
  await waitForPresentedFrame(video);
}

function isMostlyBlack(canvas) {
  try {
    const probe = document.createElement('canvas');
    probe.width = 16;
    probe.height = 9;
    const pctx = probe.getContext('2d', { willReadFrequently: true });
    pctx.drawImage(canvas, 0, 0, 16, 9);
    const { data } = pctx.getImageData(0, 0, 16, 9);
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) {
      sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
    }
    return sum / (data.length / 4) < 10;
  } catch {
    return false;
  }
}

async function generateVideoThumb(blob) {
  const url = URL.createObjectURL(blob);
  const video = document.createElement('video');
  video.muted = true;
  video.defaultMuted = true;
  video.playsInline = true;
  video.setAttribute('muted', '');
  video.setAttribute('playsinline', '');
  video.setAttribute('webkit-playsinline', '');
  video.preload = 'auto';
  video.style.cssText = 'width:2px;height:2px;';
  getOffscreenHost().appendChild(video);

  try {
    const metaReady = waitForEvent(video, 'loadedmetadata', 9000);
    video.src = url;
    video.load();
    if (!(await metaReady)) throw new Error('Video metadata unavailable');

    const duration = Number.isFinite(video.duration) ? video.duration : 0;
    const candidates = duration > 0
      ? [Math.min(duration * 0.1, 2), Math.min(duration * 0.33, Math.max(0, duration - 0.2)), 0]
      : [0];

    const vw = video.videoWidth || 640;
    const vh = video.videoHeight || 360;
    const { w, h } = fitSize(vw, vh, MAX_EDGE.video);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');

    let drawn = false;
    for (const time of candidates) {
      await seekToFrame(video, time);
      if (video.readyState < 2) continue;
      ctx.drawImage(video, 0, 0, w, h);
      drawn = true;
      if (!isMostlyBlack(canvas)) break; // skip black intro frames when possible
    }
    if (!drawn) throw new Error('No decodable video frame');

    const outBlob = await canvasToJpegBlob(canvas, 0.8);
    canvas.width = 0;
    canvas.height = 0;
    return {
      blob: outBlob,
      width: video.videoWidth || vw,
      height: video.videoHeight || vh,
      duration,
    };
  } finally {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
    } catch {}
    video.remove();
    URL.revokeObjectURL(url);
  }
}

// --------------------------------------------------------------------------
// PDF first page
// --------------------------------------------------------------------------

async function generatePdfThumb(blob) {
  const pdfjs = await loadPdfJs();
  const data = new Uint8Array(await blob.arrayBuffer());
  const pdf = await pdfjs.getDocument({ data, useSystemFonts: true }).promise;

  try {
    const page = await pdf.getPage(1);
    const baseVp = page.getViewport({ scale: 1 });
    const scale = Math.min(2.0, MAX_EDGE.pdf / Math.max(baseVp.width, baseVp.height));
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport }).promise;
    const outBlob = await canvasToJpegBlob(canvas, 0.84);
    page.cleanup?.();
    canvas.width = 0;
    canvas.height = 0;

    return {
      blob: outBlob,
      width: Math.round(baseVp.width),
      height: Math.round(baseVp.height),
      pageCount: pdf.numPages || 1,
    };
  } finally {
    try { await pdf.destroy?.(); } catch {}
  }
}

// --------------------------------------------------------------------------
// Cache plumbing
// --------------------------------------------------------------------------

function blobFromRecord(rec) {
  if (!rec) return null;
  if (rec.data) return new Blob([rec.data], { type: rec.mime || 'image/jpeg' });
  if (rec.blob instanceof Blob) return rec.blob;
  return null;
}

function evictLruThumbs() {
  if (memoryCache.size <= MAX_MEMORY_THUMBS) return;
  let toDrop = memoryCache.size - MAX_MEMORY_THUMBS;
  const hasDom = typeof document !== 'undefined';
  for (const [id, entry] of memoryCache.entries()) {
    if (toDrop <= 0) break;
    // Never revoke an ObjectURL that is currently mounted in the visible DOM
    if (hasDom && document.querySelector(`[data-thumb-id="${id}"]`)) continue;
    if (entry?.url) URL.revokeObjectURL(entry.url);
    memoryCache.delete(id);
    toDrop--;
  }
}

function rememberEntry(item, meta, blob) {
  const prev = memoryCache.get(item.id);
  if (prev?.url) URL.revokeObjectURL(prev.url);
  memoryCache.delete(item.id);
  const entry = {
    updatedAt: item.updatedAt,
    url: URL.createObjectURL(blob),
    width: meta.width || 0,
    height: meta.height || 0,
    duration: meta.duration || 0,
    pageCount: meta.pageCount || 0,
  };
  memoryCache.set(item.id, entry);
  evictLruThumbs();
  return entry;
}

/**
 * Retrieve cached thumbnail or generate & persist it in IndexedDB.
 */
export function ensureThumbnail(item) {
  if (!isThumbnailSupported(item)) return Promise.resolve(null);

  const mem = getCachedThumbSync(item);
  if (mem) return Promise.resolve(mem);
  if (failed.get(item.id) === item.updatedAt) return Promise.resolve(null);
  if (inflight.has(item.id)) return inflight.get(item.id);

  const job = (async () => {
    // 1. Persistent cache (ArrayBuffer records avoid iOS IndexedDB Blob-file bugs)
    try {
      const saved = await Storage.getThumbnailCache(item.id);
      if (saved && saved.v === THUMB_VERSION && saved.updatedAt === item.updatedAt) {
        const blob = blobFromRecord(saved);
        if (blob) return rememberEntry(item, saved, blob);
      }
    } catch {}

    // 2. Generate inside the right concurrency-limited queue
    const cat = getFileCategory(item);
    const run = cat === 'video' ? runVideoJob : runStillJob;
    return run(async () => {
      const blob = await Storage.getBlob(item);
      if (!blob) return null;

      let result = null;
      if (cat === 'image') result = await generateImageThumb(blob, item.mimeType);
      else if (cat === 'video') result = await generateVideoThumb(blob);
      else if (cat === 'pdf') result = await generatePdfThumb(blob);
      if (!result || !result.blob) return null;

      const record = {
        id: item.id,
        v: THUMB_VERSION,
        updatedAt: item.updatedAt,
        mime: result.blob.type || 'image/jpeg',
        data: await result.blob.arrayBuffer(),
        width: result.width || 0,
        height: result.height || 0,
        duration: result.duration || 0,
        pageCount: result.pageCount || 0,
      };
      await Storage.putThumbnailCache(record).catch(() => {});
      return rememberEntry(item, record, result.blob);
    });
  })()
    .then((entry) => {
      if (!entry) failed.set(item.id, item.updatedAt);
      return entry;
    })
    .catch(() => {
      failed.set(item.id, item.updatedAt);
      return null;
    })
    .finally(() => {
      inflight.delete(item.id);
    });

  inflight.set(item.id, job);
  return job;
}

// --------------------------------------------------------------------------
// Full-page PDF viewer with lazy page rendering (keeps iOS canvas memory low)
// --------------------------------------------------------------------------

export async function mountPdfViewer(blob, containerEl, { scrollRoot = null, onPageCount = null } = {}) {
  const pdfjs = await loadPdfJs();
  const data = new Uint8Array(await blob.arrayBuffer());
  const pdf = await pdfjs.getDocument({ data, useSystemFonts: true }).promise;
  const total = pdf.numPages;
  if (typeof onPageCount === 'function') onPageCount(total);

  const first = await pdf.getPage(1);
  const firstVp = first.getViewport({ scale: 1 });
  containerEl.innerHTML = '';

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const pages = [];
  for (let p = 1; p <= total; p++) {
    const wrap = document.createElement('div');
    wrap.className = 'pdf-page';
    wrap.dataset.page = String(p);
    wrap.style.aspectRatio = `${firstVp.width} / ${firstVp.height}`;
    const tag = document.createElement('div');
    tag.className = 'pdf-page-num';
    tag.textContent = `${p} / ${total}`;
    wrap.appendChild(tag);
    containerEl.appendChild(wrap);
    pages.push({ wrap, canvas: null, rendering: false, visible: false });
  }

  let destroyed = false;

  const release = (st) => {
    if (st.canvas) {
      st.canvas.width = 0;
      st.canvas.height = 0;
      st.canvas.remove();
      st.canvas = null;
    }
  };

  const renderPage = async (idx) => {
    const st = pages[idx];
    if (destroyed || st.canvas || st.rendering) return;
    st.rendering = true;
    try {
      const page = await pdf.getPage(idx + 1);
      const base = page.getViewport({ scale: 1 });
      st.wrap.style.aspectRatio = `${base.width} / ${base.height}`;
      const cssWidth = st.wrap.clientWidth || containerEl.clientWidth || 360;
      const vp = page.getViewport({ scale: (cssWidth / base.width) * dpr });
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(vp.width));
      canvas.height = Math.max(1, Math.round(vp.height));
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      page.cleanup?.();
      if (destroyed || !st.visible) {
        canvas.width = 0;
        canvas.height = 0;
        return;
      }
      st.canvas = canvas;
      st.wrap.insertBefore(canvas, st.wrap.firstChild);
    } catch {
      // leave the white placeholder in place
    } finally {
      st.rendering = false;
    }
  };

  let io = null;
  if (typeof IntersectionObserver !== 'undefined') {
    io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const idx = Number(entry.target.dataset.page) - 1;
        const st = pages[idx];
        if (!st) continue;
        st.visible = entry.isIntersecting;
        if (entry.isIntersecting) renderPage(idx);
        else release(st);
      }
    }, { root: scrollRoot, rootMargin: '1200px 0px' });
    pages.forEach((st) => io.observe(st.wrap));
  } else {
    for (let i = 0; i < Math.min(total, 15); i++) {
      pages[i].visible = true;
      await renderPage(i);
    }
  }

  return () => {
    destroyed = true;
    io?.disconnect();
    pages.forEach(release);
    pdf.destroy?.().catch?.(() => {});
  };
}

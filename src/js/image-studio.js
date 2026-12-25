// ==========================================================================
// FilesHelper — Professional On-Device Image Studio Pro (Lazy-Loaded)
//
// Features:
//   1. Crop & Transform: Interactive 4-corner & drag crop box with Rule of
//      Thirds grid, aspect presets (Free, 1:1, 4:3, 3:4, 16:9, 9:16, 3:2),
//      rotate ±90°, flip H/V, fine straighten (-45°..+45°).
//   2. Color & Light Adjust: Brightness, Contrast, Saturation, Warmth, Hue,
//      Sharpen (3x3 unsharp mask), Blur, Vignette, plus 1-tap Auto Enhance.
//   3. Pro Filter Presets (10): Original, Vivid, Cinematic, Warm, Cool,
//      Vintage, Film, B&W, Noir, Doc Scan.
//   4. Markup & Privacy: Freehand Brush, Mosaic/Pixelate Privacy Blur box
//      (for redacting IDs/faces/passwords), Watermark / Text Overlay.
//   5. Export: JPEG / WebP / PNG (EXIF-stripped), quality & resolution caps,
//      Save as Copy or Overwrite Original, plus Hold-to-Compare & Undo/Redo.
//
// iOS Safari Memory Safety:
//   - Interactive editing uses a capped <= 1280px preview bitmap for smooth
//     60fps rendering.
//   - Final export runs on high-res source capped at 3072px (iOS) / 4096px
//     (desktop) and immediately releases every canvas (`width = height = 0`),
//     ImageBitmap, and ObjectURL in `finally`.
// ==========================================================================

import { getLang, escapeHtml, formatBytes, splitFilename, t } from './i18n.js';
import { Icons } from './icons.js';
import * as Storage from './storage.js';
import * as Thumbnails from './thumbnails.js';
import * as Hist from './nav-history.js';
import { showToast } from './ui.js';

function imgStudioHash() {
  const cur = (window.location.hash || '').replace(/([#&])studio=[^&]*/g, '').replace(/&$/, '');
  if (!cur || cur === '#') return '#studio=img';
  return `${cur}&studio=img`;
}

const L = (vi, en) => (getLang() === 'vi' ? vi : en);

const PREVIEW_MAX_EDGE = 1280;
const EXPORT_MAX_IOS = 3072;
const EXPORT_MAX_DESKTOP = 4096;

function isIOSDevice() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export const FILTER_PRESETS = [
  { id: 'none',      labelVi: 'Gốc',        labelEn: 'Original',  adj: {} },
  { id: 'vivid',     labelVi: 'Sống động',  labelEn: 'Vivid',     adj: { brightness: 6, contrast: 18, saturation: 32, sharpen: 20 } },
  { id: 'cinematic', labelVi: 'Điện ảnh',   labelEn: 'Cinematic', adj: { brightness: -4, contrast: 22, saturation: -14, warmth: -12, vignette: 35 } },
  { id: 'warm',      labelVi: 'Ấm áp',      labelEn: 'Warm',      adj: { brightness: 5, contrast: 8, saturation: 14, warmth: 32 } },
  { id: 'cool',      labelVi: 'Mát lạnh',   labelEn: 'Cool',      adj: { brightness: 3, contrast: 10, saturation: 8, warmth: -32 } },
  { id: 'vintage',   labelVi: 'Hoài cổ',    labelEn: 'Vintage',   adj: { brightness: 4, contrast: -8, saturation: -28, warmth: 26, vignette: 40 } },
  { id: 'film',      labelVi: 'Phim nhựa',  labelEn: 'Film',      adj: { brightness: -2, contrast: 16, saturation: -10, warmth: 12, vignette: 24, sharpen: 12 } },
  { id: 'bw',        labelVi: 'Đen trắng',  labelEn: 'B&W',       adj: { brightness: 4, contrast: 20, saturation: -100, sharpen: 15 } },
  { id: 'noir',      labelVi: 'Noir',       labelEn: 'Noir',      adj: { brightness: -6, contrast: 48, saturation: -100, vignette: 55, sharpen: 25 } },
  { id: 'docscan',   labelVi: 'Tài liệu',   labelEn: 'Doc Scan',  adj: { brightness: 22, contrast: 46, saturation: -85, sharpen: 55 } },
];

export const ASPECT_RATIOS = [
  { id: 'free', labelVi: 'Tự do', labelEn: 'Free', ratio: null },
  { id: '1:1',  labelVi: '1:1',   labelEn: '1:1',  ratio: 1 },
  { id: '4:3',  labelVi: '4:3',   labelEn: '4:3',  ratio: 4 / 3 },
  { id: '3:4',  labelVi: '3:4',   labelEn: '3:4',  ratio: 3 / 4 },
  { id: '16:9', labelVi: '16:9',  labelEn: '16:9', ratio: 16 / 9 },
  { id: '9:16', labelVi: '9:16',  labelEn: '9:16', ratio: 9 / 16 },
  { id: '3:2',  labelVi: '3:2',   labelEn: '3:2',  ratio: 3 / 2 },
];

export function createDefaultEditState() {
  return {
    // Transform & Crop (crop coords normalized [0..1] in post-rotate/flip space)
    rotate90: 0,      // 0, 90, 180, 270
    straighten: 0,    // -45..45 deg
    flipH: false,
    flipV: false,
    aspect: 'free',
    crop: { x: 0, y: 0, w: 1, h: 1 },
    // Adjustments
    preset: 'none',
    brightness: 0,    // -100..100
    contrast: 0,      // -100..100
    saturation: 0,    // -100..100
    warmth: 0,        // -100..100
    hue: 0,           // -180..180
    sharpen: 0,       // 0..100
    blur: 0,          // 0..20
    vignette: 0,      // 0..100
    // Markup (all coords normalized [0..1] relative to cropped output!)
    strokes: [],      // [{ color, sizePct, points: [{x,y}] }]
    blurs: [],        // [{ x, y, w, h, blockSize }]
    watermark: {
      text: '',
      position: 'br', // br | bl | tr | tl | center | tile
      opacity: 0.55,
      size: 28,       // relative scale 12..72
      color: '#FFFFFF',
    },
  };
}

export function cloneEditState(st) {
  return JSON.parse(JSON.stringify(st));
}

export function clampCropRect(crop, aspectRatio = null, imageRatio = 1) {
  let x = Math.max(0, Math.min(0.92, Number(crop.x) || 0));
  let y = Math.max(0, Math.min(0.92, Number(crop.y) || 0));
  let w = Math.max(0.08, Math.min(1 - x, Number(crop.w) || 1));
  let h = Math.max(0.08, Math.min(1 - y, Number(crop.h) || 1));

  if (aspectRatio && Number.isFinite(aspectRatio) && aspectRatio > 0 && imageRatio > 0) {
    // (w * imgW) / (h * imgH) = aspectRatio  =>  w / h = aspectRatio / imageRatio
    const targetNormRatio = aspectRatio / imageRatio;
    const cx = x + w / 2;
    const cy = y + h / 2;
    if (w / h > targetNormRatio) {
      w = h * targetNormRatio;
    } else {
      h = w / targetNormRatio;
    }
    if (w > 1) { w = 1; h = w / targetNormRatio; }
    if (h > 1) { h = 1; w = h * targetNormRatio; }
    x = Math.max(0, Math.min(1 - w, cx - w / 2));
    y = Math.max(0, Math.min(1 - h, cy - h / 2));
  }

  return {
    x: Number(x.toFixed(4)),
    y: Number(y.toFixed(4)),
    w: Number(w.toFixed(4)),
    h: Number(h.toFixed(4)),
  };
}

export function buildCssFilterString(st) {
  const b = 1 + (st.brightness || 0) / 100;
  const c = 1 + (st.contrast || 0) / 100;
  const s = Math.max(0, 1 + (st.saturation || 0) / 100);
  const hue = Math.round(st.hue || 0);
  const blurPx = Math.max(0, (st.blur || 0) * 0.45);
  const parts = [];
  if (Math.abs(b - 1) > 0.005) parts.push(`brightness(${b.toFixed(2)})`);
  if (Math.abs(c - 1) > 0.005) parts.push(`contrast(${c.toFixed(2)})`);
  if (Math.abs(s - 1) > 0.005) parts.push(`saturate(${s.toFixed(2)})`);
  if (hue !== 0) parts.push(`hue-rotate(${hue}deg)`);
  if (blurPx > 0.1) parts.push(`blur(${blurPx.toFixed(1)}px)`);
  return parts.length ? parts.join(' ') : 'none';
}

// Fast 3x3 unsharp-mask sharpen + RGB warmth temperature pass
function applyPixelPostEffects(ctx, w, h, { warmth = 0, sharpen = 0 }) {
  const doWarmth = Math.abs(warmth) >= 2;
  const doSharpen = sharpen >= 4;
  if (!doWarmth && !doSharpen) return;

  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;

  if (doWarmth) {
    const rShift = warmth * 0.42;
    const gShift = warmth * 0.08;
    const bShift = -warmth * 0.44;
    for (let i = 0; i < d.length; i += 4) {
      d[i]     = Math.max(0, Math.min(255, d[i] + rShift));
      d[i + 1] = Math.max(0, Math.min(255, d[i + 1] + gShift));
      d[i + 2] = Math.max(0, Math.min(255, d[i + 2] + bShift));
    }
  }

  if (doSharpen && w > 4 && h > 4) {
    const amount = (sharpen / 100) * 1.15;
    const src = new Uint8ClampedArray(d);
    const row = w * 4;
    for (let y = 1; y < h - 1; y++) {
      let idx = y * row + 4;
      for (let x = 1; x < w - 1; x++, idx += 4) {
        for (let c = 0; c < 3; c++) {
          const i = idx + c;
          const center = src[i];
          const avg = (src[i - 4] + src[i + 4] + src[i - row] + src[i + row]) * 0.25;
          const val = center + (center - avg) * amount;
          d[i] = val < 0 ? 0 : (val > 255 ? 255 : val);
        }
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
}

function applyVignette(ctx, w, h, strength) {
  if (!strength || strength <= 1) return;
  const cx = w / 2;
  const cy = h / 2;
  const outer = Math.hypot(cx, cy);
  const inner = outer * 0.38;
  const alpha = Math.min(0.88, (strength / 100) * 0.82);
  const grad = ctx.createRadialGradient(cx, cy, inner, cx, cy, outer);
  grad.addColorStop(0, 'rgba(0,0,0,0)');
  grad.addColorStop(0.65, `rgba(0,0,0,${(alpha * 0.28).toFixed(3)})`);
  grad.addColorStop(1, `rgba(0,0,0,${alpha.toFixed(3)})`);
  ctx.save();
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
  ctx.restore();
}

function applyMosaicRegion(ctx, w, h, rect) {
  const rx = Math.max(0, Math.floor(rect.x * w));
  const ry = Math.max(0, Math.floor(rect.y * h));
  const rw = Math.max(2, Math.min(w - rx, Math.ceil(rect.w * w)));
  const rh = Math.max(2, Math.min(h - ry, Math.ceil(rect.h * h)));
  if (rw < 2 || rh < 2) return;

  const block = Math.max(6, Math.round(Math.max(w, h) * (rect.blockSize || 0.018)));
  const sw = Math.max(2, Math.ceil(rw / block));
  const sh = Math.max(2, Math.ceil(rh / block));

  const tiny = document.createElement('canvas');
  tiny.width = sw;
  tiny.height = sh;
  const tctx = tiny.getContext('2d');
  tctx.imageSmoothingEnabled = true;
  tctx.drawImage(ctx.canvas, rx, ry, rw, rh, 0, 0, sw, sh);

  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(tiny, 0, 0, sw, sh, rx, ry, rw, rh);
  ctx.restore();

  tiny.width = 0;
  tiny.height = 0;
}

function applyBrushStrokes(ctx, w, h, strokes) {
  if (!strokes || strokes.length === 0) return;
  const diag = Math.hypot(w, h);
  ctx.save();
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (const s of strokes) {
    if (!s.points || s.points.length < 1) continue;
    ctx.strokeStyle = s.color || '#FF3B30';
    ctx.fillStyle = s.color || '#FF3B30';
    ctx.lineWidth = Math.max(2, (s.sizePct || 0.008) * diag);
    if (s.points.length === 1) {
      ctx.beginPath();
      ctx.arc(s.points[0].x * w, s.points[0].y * h, ctx.lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(s.points[0].x * w, s.points[0].y * h);
      for (let i = 1; i < s.points.length; i++) {
        ctx.lineTo(s.points[i].x * w, s.points[i].y * h);
      }
      ctx.stroke();
    }
  }
  ctx.restore();
}

function applyWatermark(ctx, w, h, wm) {
  const txt = String(wm?.text || '').trim();
  if (!txt) return;
  const fontPx = Math.max(12, Math.round((wm.size || 28) * (Math.min(w, h) / 640)));
  ctx.save();
  ctx.globalAlpha = Math.max(0.08, Math.min(1, Number(wm.opacity) || 0.55));
  ctx.font = `700 ${fontPx}px -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", system-ui, sans-serif`;
  ctx.fillStyle = wm.color || '#FFFFFF';
  ctx.shadowColor = 'rgba(0,0,0,0.45)';
  ctx.shadowBlur = Math.max(2, fontPx * 0.14);
  ctx.shadowOffsetY = Math.max(1, fontPx * 0.05);

  const pad = Math.max(14, Math.round(fontPx * 0.85));
  const pos = wm.position || 'br';

  if (pos === 'tile') {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const stepX = Math.max(fontPx * 5.2, ctx.measureText(txt).width + fontPx * 2.2);
    const stepY = fontPx * 3.8;
    ctx.translate(w / 2, h / 2);
    ctx.rotate(-Math.PI / 6);
    const span = Math.hypot(w, h);
    for (let y = -span; y <= span; y += stepY) {
      for (let x = -span; x <= span; x += stepX) {
        ctx.fillText(txt, x, y);
      }
    }
  } else if (pos === 'center') {
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(txt, w / 2, h / 2);
  } else {
    const isRight = pos === 'br' || pos === 'tr';
    const isBottom = pos === 'br' || pos === 'bl';
    ctx.textAlign = isRight ? 'right' : 'left';
    ctx.textBaseline = isBottom ? 'bottom' : 'top';
    ctx.fillText(txt, isRight ? w - pad : pad, isBottom ? h - pad : pad);
  }
  ctx.restore();
}

/**
 * Render source image into target canvas with full non-destructive pipeline:
 *   1. Rotate 90° + Flip H/V + Straighten (with auto-zoom to avoid black corners)
 *   2. Crop (unless `ignoreCrop` is true for crop-tab preview)
 *   3. CSS color filter + Warmth + Sharpen + Vignette
 *   4. Privacy Mosaic Blur boxes + Freehand Brush strokes + Watermark
 */
function renderPipelineToCanvas(srcImg, srcW, srcH, st, targetCanvas, {
  ignoreCrop = false,
  originalOnly = false,
  maxOutputEdge = 0,
} = {}) {
  const rot = ((st.rotate90 || 0) % 360 + 360) % 360;
  const swapped = rot === 90 || rot === 270;
  const baseW = swapped ? srcH : srcW;
  const baseH = swapped ? srcW : srcH;

  // Step 1: Transform + filter onto intermediate transformed canvas
  const stage = document.createElement('canvas');
  stage.width = baseW;
  stage.height = baseH;
  const sctx = stage.getContext('2d', { willReadFrequently: true });

  sctx.save();
  sctx.translate(baseW / 2, baseH / 2);
  if (!originalOnly) {
    const deg = rot + (st.straighten || 0);
    if (deg !== 0) sctx.rotate((deg * Math.PI) / 180);
    // Auto-scale slightly when straightened so rotated corners stay filled
    if (st.straighten) {
      const rad = Math.abs((st.straighten * Math.PI) / 180);
      const autoScale = Math.cos(rad) + Math.sin(rad) * Math.max(baseW / baseH, baseH / baseW);
      sctx.scale(autoScale, autoScale);
    }
    sctx.scale(st.flipH ? -1 : 1, st.flipV ? -1 : 1);
    const filterStr = buildCssFilterString(st);
    if (filterStr !== 'none' && 'filter' in sctx) sctx.filter = filterStr;
  } else if (rot !== 0) {
    sctx.rotate((rot * Math.PI) / 180);
  }
  sctx.drawImage(srcImg, -srcW / 2, -srcH / 2, srcW, srcH);
  sctx.restore();

  // Step 2: Crop dimensions
  const crop = ignoreCrop ? { x: 0, y: 0, w: 1, h: 1 } : (st.crop || { x: 0, y: 0, w: 1, h: 1 });
  const sx = Math.max(0, Math.round(crop.x * baseW));
  const sy = Math.max(0, Math.round(crop.y * baseH));
  const sw = Math.max(1, Math.min(baseW - sx, Math.round(crop.w * baseW)));
  const sh = Math.max(1, Math.min(baseH - sy, Math.round(crop.h * baseH)));

  let outW = sw;
  let outH = sh;
  if (maxOutputEdge && maxOutputEdge > 0 && (outW > maxOutputEdge || outH > maxOutputEdge)) {
    const ratio = Math.min(maxOutputEdge / outW, maxOutputEdge / outH);
    outW = Math.max(1, Math.round(outW * ratio));
    outH = Math.max(1, Math.round(outH * ratio));
  }

  targetCanvas.width = outW;
  targetCanvas.height = outH;
  const ctx = targetCanvas.getContext('2d', { willReadFrequently: true });
  ctx.clearRect(0, 0, outW, outH);
  ctx.drawImage(stage, sx, sy, sw, sh, 0, 0, outW, outH);

  // Release intermediate canvas immediately
  stage.width = 0;
  stage.height = 0;

  if (!originalOnly) {
    applyPixelPostEffects(ctx, outW, outH, st);
    applyVignette(ctx, outW, outH, st.vignette);
    if (!ignoreCrop) {
      for (const b of st.blurs || []) applyMosaicRegion(ctx, outW, outH, b);
      applyBrushStrokes(ctx, outW, outH, st.strokes);
      applyWatermark(ctx, outW, outH, st.watermark);
    }
  }

  return { width: outW, height: outH };
}

async function decodeImageSource(blob, maxEdge = 0) {
  let bitmap = null;
  let url = null;
  try {
    let src = null;
    let w = 0;
    let h = 0;
    if (typeof createImageBitmap === 'function') {
      bitmap = await createImageBitmap(blob);
      src = bitmap;
      w = bitmap.width;
      h = bitmap.height;
    } else {
      url = URL.createObjectURL(blob);
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error(L('Không thể giải mã ảnh này', 'Could not decode image')));
        el.src = url;
      });
      src = img;
      w = img.naturalWidth || img.width;
      h = img.naturalHeight || img.height;
    }

    let tw = w;
    let th = h;
    if (maxEdge > 0 && (w > maxEdge || h > maxEdge)) {
      const r = Math.min(maxEdge / w, maxEdge / h);
      tw = Math.max(1, Math.round(w * r));
      th = Math.max(1, Math.round(h * r));
    }

    const canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    canvas.getContext('2d').drawImage(src, 0, 0, tw, th);
    return { canvas, width: tw, height: th, origWidth: w, origHeight: h };
  } finally {
    try { bitmap?.close(); } catch {}
    if (url) URL.revokeObjectURL(url);
  }
}

// ==========================================================================
// Full-Screen Interactive Image Studio UI
// ==========================================================================

export async function openImageStudio(item, { onSaved = null } = {}) {
  if (!item || item.type !== 'file') return;

  // Prevent stacking multiple studio instances
  document.querySelectorAll('.img-studio-overlay').forEach((el) => el.remove());

  const overlay = document.createElement('div');
  overlay.className = 'img-studio-overlay';
  overlay.setAttribute('role', 'dialog');
  overlay.setAttribute('aria-modal', 'true');
  overlay.innerHTML = `
    <header class="ist-header">
      <button type="button" class="ist-hbtn" id="ist-close">${Icons.chevronLeft(20)}<span>${escapeHtml(t('back'))}</span></button>
      <div class="ist-htitle">
        <strong>${escapeHtml(L('Studio Ảnh Pro', 'Image Studio Pro'))}</strong>
        <span id="ist-dims">${escapeHtml(item.name)}</span>
      </div>
      <div class="ist-hactions">
        <button type="button" class="ist-icon-btn" id="ist-undo" disabled title="${escapeHtml(L('Hoàn tác', 'Undo'))}">↩</button>
        <button type="button" class="ist-icon-btn" id="ist-redo" disabled title="${escapeHtml(L('Làm lại', 'Redo'))}">↪</button>
        <button type="button" class="ist-icon-btn" id="ist-compare" title="${escapeHtml(L('Giữ để xem ảnh gốc', 'Hold to compare original'))}">${Icons.eye(16)}</button>
        <button type="button" class="ist-save-btn" id="ist-quick-save">${escapeHtml(L('Lưu', 'Save'))}</button>
      </div>
    </header>

    <div class="ist-stage" id="ist-stage">
      <div class="ist-canvas-wrap" id="ist-canvas-wrap">
        <canvas id="ist-canvas" class="ist-canvas"></canvas>
        <div class="ist-crop-box" id="ist-crop-box" hidden>
          <div class="ist-crop-grid">
            <span></span><span></span><span></span><span></span>
          </div>
          <button type="button" class="ist-crop-handle nw" data-handle="nw" aria-label="NW"></button>
          <button type="button" class="ist-crop-handle ne" data-handle="ne" aria-label="NE"></button>
          <button type="button" class="ist-crop-handle sw" data-handle="sw" aria-label="SW"></button>
          <button type="button" class="ist-crop-handle se" data-handle="se" aria-label="SE"></button>
        </div>
        <div class="ist-draw-preview" id="ist-draw-preview" hidden></div>
      </div>
      <div class="ist-loading" id="ist-loading">
        <span class="spinner"></span>
        <span>${escapeHtml(L('Đang nạp ảnh vào Studio…', 'Loading image into Studio…'))}</span>
      </div>
      <div class="ist-badge" id="ist-compare-badge" hidden>${escapeHtml(L('ẢNH GỐC', 'ORIGINAL'))}</div>
    </div>

    <div class="ist-panel" id="ist-panel"></div>

    <nav class="ist-tabs" role="tablist">
      <button type="button" class="ist-tab active" data-ist-tab="crop">${Icons.crop(18)}<span>${escapeHtml(L('Cắt & Xoay', 'Crop'))}</span></button>
      <button type="button" class="ist-tab" data-ist-tab="adjust">${Icons.sliders(18)}<span>${escapeHtml(L('Chỉnh màu', 'Adjust'))}</span></button>
      <button type="button" class="ist-tab" data-ist-tab="filters">${Icons.sparkles(18)}<span>${escapeHtml(L('Bộ lọc', 'Filters'))}</span></button>
      <button type="button" class="ist-tab" data-ist-tab="markup">${Icons.edit(18)}<span>${escapeHtml(L('Che mờ & Chữ', 'Markup'))}</span></button>
      <button type="button" class="ist-tab" data-ist-tab="export">${Icons.download(18)}<span>${escapeHtml(L('Xuất ảnh', 'Export'))}</span></button>
    </nav>
  `;

  document.body.appendChild(overlay);
  document.documentElement.classList.add('studio-open');
  Thumbnails.setThumbQueuePaused(true);

  const stageEl = overlay.querySelector('#ist-stage');
  const wrapEl = overlay.querySelector('#ist-canvas-wrap');
  const canvas = overlay.querySelector('#ist-canvas');
  const cropBoxEl = overlay.querySelector('#ist-crop-box');
  const drawPreviewEl = overlay.querySelector('#ist-draw-preview');
  const loadingEl = overlay.querySelector('#ist-loading');
  const dimsEl = overlay.querySelector('#ist-dims');
  const panelEl = overlay.querySelector('#ist-panel');
  const undoBtn = overlay.querySelector('#ist-undo');
  const redoBtn = overlay.querySelector('#ist-redo');
  const compareBtn = overlay.querySelector('#ist-compare');
  const compareBadge = overlay.querySelector('#ist-compare-badge');
  const quickSaveBtn = overlay.querySelector('#ist-quick-save');

  let state = createDefaultEditState();
  let history = [cloneEditState(state)];
  let histIdx = 0;
  let activeTab = 'crop';
  let compareOriginal = false;
  let markupTool = 'blur'; // 'blur' | 'brush' | 'watermark'
  let brushColor = '#FF3B30';
  let brushSize = 0.01;
  let exportFormat = 'image/jpeg';
  let exportQuality = 0.88;
  let exportMaxDim = 0; // 0 = original
  let exportReplace = false;

  let previewSrc = null; // { canvas, width, height, origWidth, origHeight }
  let rawBlob = null;
  let destroyed = false;
  let rafPending = false;
  let pushedHist = false;

  try {
    Hist.push({ fhStudio: 'img' }, imgStudioHash());
    pushedHist = true;
  } catch {}

  const cleanup = (fromPop = false) => {
    if (destroyed) return;
    destroyed = true;
    window.removeEventListener('popstate', onPopState);
    document.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('resize', onResize);
    if (previewSrc?.canvas) {
      previewSrc.canvas.width = 0;
      previewSrc.canvas.height = 0;
    }
    canvas.width = 0;
    canvas.height = 0;
    previewSrc = null;
    rawBlob = null;
    overlay.remove();
    if (!document.querySelector('.img-studio-overlay')) {
      document.documentElement.classList.remove('studio-open');
    }
    Thumbnails.setThumbQueuePaused(false);
    if (!fromPop && pushedHist && history.state?.fhStudio === 'img') {
      pushedHist = false;
      history.back();
    }
  };

  const onPopState = () => {
    if (!/studio=img/.test(window.location.hash || '')) cleanup(true);
  };
  window.addEventListener('popstate', onPopState);

  const onKeyDown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      cleanup(false);
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
    }
  };
  document.addEventListener('keydown', onKeyDown);

  const pushHistory = () => {
    history = history.slice(0, histIdx + 1);
    history.push(cloneEditState(state));
    if (history.length > 25) history.shift();
    histIdx = history.length - 1;
    syncHistoryBtns();
  };

  const syncHistoryBtns = () => {
    undoBtn.disabled = histIdx <= 0;
    redoBtn.disabled = histIdx >= history.length - 1;
  };

  const undo = () => {
    if (histIdx <= 0) return;
    histIdx -= 1;
    state = cloneEditState(history[histIdx]);
    syncHistoryBtns();
    renderPanel();
    scheduleRender();
  };

  const redo = () => {
    if (histIdx >= history.length - 1) return;
    histIdx += 1;
    state = cloneEditState(history[histIdx]);
    syncHistoryBtns();
    renderPanel();
    scheduleRender();
  };

  const getCurrentPostRotateRatio = () => {
    if (!previewSrc) return 1;
    const swapped = state.rotate90 === 90 || state.rotate90 === 270;
    const w = swapped ? previewSrc.height : previewSrc.width;
    const h = swapped ? previewSrc.width : previewSrc.height;
    return w / Math.max(1, h);
  };

  const syncCropBoxDom = () => {
    const show = activeTab === 'crop' && !compareOriginal && Boolean(previewSrc);
    cropBoxEl.hidden = !show;
    if (!show) return;
    const c = state.crop;
    cropBoxEl.style.left = `${(c.x * 100).toFixed(2)}%`;
    cropBoxEl.style.top = `${(c.y * 100).toFixed(2)}%`;
    cropBoxEl.style.width = `${(c.w * 100).toFixed(2)}%`;
    cropBoxEl.style.height = `${(c.h * 100).toFixed(2)}%`;
  };

  const renderCanvas = () => {
    rafPending = false;
    if (destroyed || !previewSrc) return;
    const ignoreCrop = activeTab === 'crop';
    const out = renderPipelineToCanvas(
      previewSrc.canvas,
      previewSrc.width,
      previewSrc.height,
      state,
      canvas,
      { ignoreCrop, originalOnly: compareOriginal }
    );

    // Compute accurate projected full-res dimensions for header readout
    const swapped = state.rotate90 === 90 || state.rotate90 === 270;
    const fullW = swapped ? previewSrc.origHeight : previewSrc.origWidth;
    const fullH = swapped ? previewSrc.origWidth : previewSrc.origHeight;
    let projW = Math.max(1, Math.round(fullW * state.crop.w));
    let projH = Math.max(1, Math.round(fullH * state.crop.h));
    if (exportMaxDim > 0 && (projW > exportMaxDim || projH > exportMaxDim)) {
      const r = Math.min(exportMaxDim / projW, exportMaxDim / projH);
      projW = Math.round(projW * r);
      projH = Math.round(projH * r);
    }
    dimsEl.textContent = `${projW} × ${projH} px`;

    // Fit wrapEl tightly to canvas aspect ratio inside stageEl
    const stW = Math.max(120, stageEl.clientWidth - 24);
    const stH = Math.max(120, stageEl.clientHeight - 24);
    const ratio = out.width / Math.max(1, out.height);
    let dispW = stW;
    let dispH = stW / ratio;
    if (dispH > stH) {
      dispH = stH;
      dispW = stH * ratio;
    }
    wrapEl.style.width = `${Math.round(dispW)}px`;
    wrapEl.style.height = `${Math.round(dispH)}px`;
    syncCropBoxDom();
  };

  const scheduleRender = () => {
    if (rafPending || destroyed) return;
    rafPending = true;
    requestAnimationFrame(renderCanvas);
  };

  const onResize = () => scheduleRender();
  window.addEventListener('resize', onResize);

  // ---- Interactive Crop Box Pointer Handling ----
  let cropDrag = null;
  cropBoxEl.addEventListener('pointerdown', (e) => {
    if (activeTab !== 'crop') return;
    e.preventDefault();
    e.stopPropagation();
    const handle = e.target.closest('[data-handle]')?.dataset.handle || 'move';
    try { cropBoxEl.setPointerCapture(e.pointerId); } catch {}
    cropDrag = {
      pointerId: e.pointerId,
      handle,
      startX: e.clientX,
      startY: e.clientY,
      orig: { ...state.crop },
      rect: wrapEl.getBoundingClientRect(),
    };
  });

  cropBoxEl.addEventListener('pointermove', (e) => {
    if (!cropDrag || e.pointerId !== cropDrag.pointerId) return;
    const dx = (e.clientX - cropDrag.startX) / Math.max(1, cropDrag.rect.width);
    const dy = (e.clientY - cropDrag.startY) / Math.max(1, cropDrag.rect.height);
    const o = cropDrag.orig;
    const ar = ASPECT_RATIOS.find((a) => a.id === state.aspect)?.ratio || null;
    const imgRatio = getCurrentPostRotateRatio();
    let next = { ...o };

    if (cropDrag.handle === 'move') {
      next.x = Math.max(0, Math.min(1 - o.w, o.x + dx));
      next.y = Math.max(0, Math.min(1 - o.h, o.y + dy));
    } else {
      let x0 = o.x;
      let y0 = o.y;
      let x1 = o.x + o.w;
      let y1 = o.y + o.h;
      if (cropDrag.handle.includes('w')) x0 = Math.max(0, Math.min(x1 - 0.1, o.x + dx));
      if (cropDrag.handle.includes('e')) x1 = Math.min(1, Math.max(x0 + 0.1, o.x + o.w + dx));
      if (cropDrag.handle.includes('n')) y0 = Math.max(0, Math.min(y1 - 0.1, o.y + dy));
      if (cropDrag.handle.includes('s')) y1 = Math.min(1, Math.max(y0 + 0.1, o.y + o.h + dy));
      next = clampCropRect({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, ar, imgRatio);
    }
    state.crop = next;
    syncCropBoxDom();
  });

  const endCropDrag = () => {
    if (!cropDrag) return;
    cropDrag = null;
    pushHistory();
    scheduleRender();
  };
  cropBoxEl.addEventListener('pointerup', endCropDrag);
  cropBoxEl.addEventListener('pointercancel', endCropDrag);

  // ---- Interactive Markup (Privacy Mosaic Blur Box & Freehand Brush) ----
  let drawOp = null;
  canvas.addEventListener('pointerdown', (e) => {
    if (activeTab !== 'markup' || markupTool === 'watermark' || compareOriginal) return;
    e.preventDefault();
    const rect = wrapEl.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    try { canvas.setPointerCapture(e.pointerId); } catch {}

    if (markupTool === 'brush') {
      const stroke = { color: brushColor, sizePct: brushSize, points: [{ x: nx, y: ny }] };
      state.strokes.push(stroke);
      drawOp = { type: 'brush', pointerId: e.pointerId, rect, stroke };
      scheduleRender();
    } else if (markupTool === 'blur') {
      drawOp = { type: 'blur', pointerId: e.pointerId, rect, x0: nx, y0: ny, x1: nx, y1: ny };
      drawPreviewEl.hidden = false;
      drawPreviewEl.style.left = `${(nx * 100).toFixed(2)}%`;
      drawPreviewEl.style.top = `${(ny * 100).toFixed(2)}%`;
      drawPreviewEl.style.width = '0%';
      drawPreviewEl.style.height = '0%';
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!drawOp || e.pointerId !== drawOp.pointerId) return;
    const nx = Math.max(0, Math.min(1, (e.clientX - drawOp.rect.left) / Math.max(1, drawOp.rect.width)));
    const ny = Math.max(0, Math.min(1, (e.clientY - drawOp.rect.top) / Math.max(1, drawOp.rect.height)));
    if (drawOp.type === 'brush') {
      const pts = drawOp.stroke.points;
      const last = pts[pts.length - 1];
      if (Math.hypot(nx - last.x, ny - last.y) > 0.004) {
        pts.push({ x: nx, y: ny });
        scheduleRender();
      }
    } else if (drawOp.type === 'blur') {
      drawOp.x1 = nx;
      drawOp.y1 = ny;
      const x = Math.min(drawOp.x0, nx);
      const y = Math.min(drawOp.y0, ny);
      const w = Math.abs(nx - drawOp.x0);
      const h = Math.abs(ny - drawOp.y0);
      drawPreviewEl.style.left = `${(x * 100).toFixed(2)}%`;
      drawPreviewEl.style.top = `${(y * 100).toFixed(2)}%`;
      drawPreviewEl.style.width = `${(w * 100).toFixed(2)}%`;
      drawPreviewEl.style.height = `${(h * 100).toFixed(2)}%`;
    }
  });

  const endDrawOp = () => {
    if (!drawOp) return;
    const op = drawOp;
    drawOp = null;
    drawPreviewEl.hidden = true;
    if (op.type === 'blur') {
      const x = Math.min(op.x0, op.x1);
      const y = Math.min(op.y0, op.y1);
      const w = Math.abs(op.x1 - op.x0);
      const h = Math.abs(op.y1 - op.y0);
      if (w >= 0.02 && h >= 0.02) {
        state.blurs.push({ x, y, w, h, blockSize: 0.022 });
        pushHistory();
        scheduleRender();
      }
    } else if (op.type === 'brush') {
      pushHistory();
      scheduleRender();
    }
  };
  canvas.addEventListener('pointerup', endDrawOp);
  canvas.addEventListener('pointercancel', endDrawOp);

  // ---- Export & Save ----
  async function performExport() {
    if (!rawBlob) return;
    quickSaveBtn.disabled = true;
    const expBtn = panelEl.querySelector('#ist-do-export');
    if (expBtn) expBtn.disabled = true;
    loadingEl.hidden = false;
    loadingEl.querySelector('span:last-child').textContent = L('Đang xuất ảnh chất lượng cao…', 'Rendering high-res export…');

    let hiRes = null;
    let outCanvas = null;
    try {
      const deviceCap = isIOSDevice() ? EXPORT_MAX_IOS : EXPORT_MAX_DESKTOP;
      hiRes = await decodeImageSource(rawBlob, deviceCap);
      outCanvas = document.createElement('canvas');
      const finalEdge = exportMaxDim > 0 ? Math.min(exportMaxDim, deviceCap) : deviceCap;

      renderPipelineToCanvas(hiRes.canvas, hiRes.width, hiRes.height, state, outCanvas, {
        ignoreCrop: false,
        originalOnly: false,
        maxOutputEdge: finalEdge,
      });

      if (exportFormat === 'image/jpeg') {
        // Composite onto white background if image had transparency
        const bg = document.createElement('canvas');
        bg.width = outCanvas.width;
        bg.height = outCanvas.height;
        const bctx = bg.getContext('2d');
        bctx.fillStyle = '#FFFFFF';
        bctx.fillRect(0, 0, bg.width, bg.height);
        bctx.drawImage(outCanvas, 0, 0);
        outCanvas.width = 0;
        outCanvas.height = 0;
        outCanvas = bg;
      }

      const outBlob = await new Promise((resolve, reject) => {
        outCanvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error(L('Không thể mã hóa ảnh đầu ra', 'Failed to encode output image')))),
          exportFormat,
          exportFormat === 'image/png' ? undefined : exportQuality
        );
      });

      const ext = exportFormat === 'image/png' ? 'png' : (exportFormat === 'image/webp' ? 'webp' : 'jpg');
      const { base } = splitFilename(item.name);

      if (exportReplace) {
        await Storage.updateFileContent(item.id, outBlob);
        showToast(L(`Đã cập nhật ${item.name} (${formatBytes(outBlob.size)})`, `Updated ${item.name} (${formatBytes(outBlob.size)})`), 'success');
      } else {
        const finalName = `${base}-pro.${ext}`;
        await Storage.saveFileBlob({
          name: finalName,
          blob: outBlob,
          parentId: item.parentId ?? null,
          mimeType: exportFormat,
        });
        showToast(L(`Đã lưu ${finalName} (${formatBytes(outBlob.size)})`, `Saved ${finalName} (${formatBytes(outBlob.size)})`), 'success');
      }

      if (typeof onSaved === 'function') await onSaved();
      cleanup();
    } catch (err) {
      loadingEl.hidden = true;
      quickSaveBtn.disabled = false;
      if (expBtn) expBtn.disabled = false;
      showToast(err?.message || L('Xuất ảnh thất bại', 'Image export failed'), 'error');
    } finally {
      if (hiRes?.canvas) { hiRes.canvas.width = 0; hiRes.canvas.height = 0; }
      if (outCanvas) { outCanvas.width = 0; outCanvas.height = 0; }
    }
  }

  // ---- Render Active Tool Panel ----
  function renderPanel() {
    canvas.style.cursor = activeTab === 'markup' && markupTool !== 'watermark' ? 'crosshair' : 'default';

    if (activeTab === 'crop') {
      panelEl.innerHTML = `
        <div class="ist-chip-row">
          ${ASPECT_RATIOS.map((a) => `
            <button type="button" class="ist-chip ${state.aspect === a.id ? 'active' : ''}" data-aspect="${a.id}">
              ${escapeHtml(L(a.labelVi, a.labelEn))}
            </button>
          `).join('')}
        </div>
        <div class="ist-action-row">
          <button type="button" class="ist-tool-btn" id="ist-rot-l">↺ -90°</button>
          <button type="button" class="ist-tool-btn" id="ist-rot-r">↻ +90°</button>
          <button type="button" class="ist-tool-btn ${state.flipH ? 'active' : ''}" id="ist-fliph">⇄ ${escapeHtml(L('Lật ngang', 'Flip H'))}</button>
          <button type="button" class="ist-tool-btn ${state.flipV ? 'active' : ''}" id="ist-flipv">⇅ ${escapeHtml(L('Lật dọc', 'Flip V'))}</button>
          <button type="button" class="ist-tool-btn" id="ist-crop-reset">${escapeHtml(L('Đặt lại', 'Reset'))}</button>
        </div>
        <div class="ist-slider-row">
          <span>${escapeHtml(L('Nghiêng', 'Straighten'))}</span>
          <input type="range" id="ist-straighten" min="-45" max="45" step="1" value="${state.straighten}" />
          <strong id="ist-straighten-val">${state.straighten}°</strong>
        </div>
      `;

      panelEl.querySelectorAll('[data-aspect]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.aspect = btn.dataset.aspect;
          const ar = ASPECT_RATIOS.find((a) => a.id === state.aspect)?.ratio || null;
          state.crop = ar ? clampCropRect({ x: 0, y: 0, w: 1, h: 1 }, ar, getCurrentPostRotateRatio()) : { x: 0, y: 0, w: 1, h: 1 };
          pushHistory();
          renderPanel();
          scheduleRender();
        });
      });
      panelEl.querySelector('#ist-rot-l').addEventListener('click', () => {
        state.rotate90 = (state.rotate90 + 270) % 360;
        state.crop = { x: 0, y: 0, w: 1, h: 1 };
        pushHistory();
        scheduleRender();
      });
      panelEl.querySelector('#ist-rot-r').addEventListener('click', () => {
        state.rotate90 = (state.rotate90 + 90) % 360;
        state.crop = { x: 0, y: 0, w: 1, h: 1 };
        pushHistory();
        scheduleRender();
      });
      panelEl.querySelector('#ist-fliph').addEventListener('click', () => {
        state.flipH = !state.flipH;
        pushHistory();
        renderPanel();
        scheduleRender();
      });
      panelEl.querySelector('#ist-flipv').addEventListener('click', () => {
        state.flipV = !state.flipV;
        pushHistory();
        renderPanel();
        scheduleRender();
      });
      panelEl.querySelector('#ist-crop-reset').addEventListener('click', () => {
        state.rotate90 = 0;
        state.straighten = 0;
        state.flipH = false;
        state.flipV = false;
        state.aspect = 'free';
        state.crop = { x: 0, y: 0, w: 1, h: 1 };
        pushHistory();
        renderPanel();
        scheduleRender();
      });
      const strSlider = panelEl.querySelector('#ist-straighten');
      const strVal = panelEl.querySelector('#ist-straighten-val');
      strSlider.addEventListener('input', () => {
        state.straighten = Number(strSlider.value);
        strVal.textContent = `${state.straighten}°`;
        scheduleRender();
      });
      strSlider.addEventListener('change', () => pushHistory());
      return;
    }

    if (activeTab === 'adjust') {
      const sliders = [
        { k: 'brightness', vi: 'Độ sáng',    en: 'Brightness', min: -80,  max: 80 },
        { k: 'contrast',   vi: 'Tương phản', en: 'Contrast',   min: -80,  max: 80 },
        { k: 'saturation', vi: 'Bão hòa',    en: 'Saturation', min: -100, max: 100 },
        { k: 'warmth',     vi: 'Độ ấm',      en: 'Warmth',     min: -80,  max: 80 },
        { k: 'sharpen',    vi: 'Làm nét',    en: 'Sharpen',    min: 0,    max: 100 },
        { k: 'vignette',   vi: 'Tối góc',    en: 'Vignette',   min: 0,    max: 100 },
        { k: 'hue',        vi: 'Tông màu',   en: 'Hue',        min: -180, max: 180 },
        { k: 'blur',       vi: 'Làm mờ',     en: 'Blur',       min: 0,    max: 20 },
      ];
      panelEl.innerHTML = `
        <div class="ist-action-row" style="margin-bottom:6px;">
          <button type="button" class="ist-tool-btn accent" id="ist-auto-enhance">${Icons.wand(14)} ${escapeHtml(L('Tự động làm đẹp', 'Auto Enhance'))}</button>
          <button type="button" class="ist-tool-btn" id="ist-adj-reset">${escapeHtml(L('Đặt lại màu', 'Reset Color'))}</button>
        </div>
        <div class="ist-sliders-grid">
          ${sliders.map((s) => `
            <div class="ist-slider-row compact">
              <span>${escapeHtml(L(s.vi, s.en))}</span>
              <input type="range" data-adj="${s.k}" min="${s.min}" max="${s.max}" step="1" value="${state[s.k] || 0}" />
              <strong data-adj-val="${s.k}">${state[s.k] || 0}</strong>
            </div>
          `).join('')}
        </div>
      `;

      panelEl.querySelector('#ist-auto-enhance').addEventListener('click', () => {
        state.brightness = 7;
        state.contrast = 16;
        state.saturation = 18;
        state.warmth = 6;
        state.sharpen = 22;
        state.preset = 'custom';
        pushHistory();
        renderPanel();
        scheduleRender();
      });
      panelEl.querySelector('#ist-adj-reset').addEventListener('click', () => {
        state.brightness = 0; state.contrast = 0; state.saturation = 0;
        state.warmth = 0; state.hue = 0; state.sharpen = 0; state.blur = 0; state.vignette = 0;
        state.preset = 'none';
        pushHistory();
        renderPanel();
        scheduleRender();
      });
      panelEl.querySelectorAll('[data-adj]').forEach((inp) => {
        const key = inp.dataset.adj;
        const valEl = panelEl.querySelector(`[data-adj-val="${key}"]`);
        inp.addEventListener('input', () => {
          state[key] = Number(inp.value);
          state.preset = 'custom';
          if (valEl) valEl.textContent = String(state[key]);
          scheduleRender();
        });
        inp.addEventListener('change', () => pushHistory());
      });
      return;
    }

    if (activeTab === 'filters') {
      panelEl.innerHTML = `
        <div class="ist-preset-row">
          ${FILTER_PRESETS.map((p) => `
            <button type="button" class="ist-preset-card ${state.preset === p.id ? 'active' : ''}" data-preset="${p.id}">
              <span class="ist-preset-dot preset-${p.id}"></span>
              <span>${escapeHtml(L(p.labelVi, p.labelEn))}</span>
            </button>
          `).join('')}
        </div>
      `;
      panelEl.querySelectorAll('[data-preset]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const preset = FILTER_PRESETS.find((p) => p.id === btn.dataset.preset);
          if (!preset) return;
          state.preset = preset.id;
          state.brightness = preset.adj.brightness || 0;
          state.contrast = preset.adj.contrast || 0;
          state.saturation = preset.adj.saturation || 0;
          state.warmth = preset.adj.warmth || 0;
          state.hue = preset.adj.hue || 0;
          state.sharpen = preset.adj.sharpen || 0;
          state.blur = preset.adj.blur || 0;
          state.vignette = preset.adj.vignette || 0;
          pushHistory();
          renderPanel();
          scheduleRender();
        });
      });
      return;
    }

    if (activeTab === 'markup') {
      const colors = ['#FF3B30', '#FFCC00', '#34C759', '#007AFF', '#FFFFFF', '#000000'];
      panelEl.innerHTML = `
        <div class="ist-chip-row" style="margin-bottom:8px;">
          <button type="button" class="ist-chip ${markupTool === 'blur' ? 'active' : ''}" data-mtool="blur">${escapeHtml(L('Che mờ bảo mật', 'Privacy Blur'))}</button>
          <button type="button" class="ist-chip ${markupTool === 'brush' ? 'active' : ''}" data-mtool="brush">${escapeHtml(L('Bút vẽ / Khoanh', 'Brush'))}</button>
          <button type="button" class="ist-chip ${markupTool === 'watermark' ? 'active' : ''}" data-mtool="watermark">${escapeHtml(L('Chữ / Watermark', 'Watermark'))}</button>
          ${(state.strokes.length + state.blurs.length) > 0 ? `<button type="button" class="ist-chip danger" id="ist-clear-mk">${escapeHtml(L('Xóa nét', 'Clear'))}</button>` : ''}
        </div>
        ${markupTool === 'blur' ? `
          <div class="ist-hint">${escapeHtml(L('Kéo chọn vùng trực tiếp trên ảnh để che mờ pixel (CCCD, khuôn mặt, thông tin nhạy cảm).', 'Drag directly on the image to permanently pixelate sensitive regions (IDs, faces, passwords).'))}</div>
        ` : ''}
        ${markupTool === 'brush' ? `
          <div class="ist-action-row">
            ${colors.map((c) => `<button type="button" class="ist-color-dot ${brushColor === c ? 'active' : ''}" data-bcol="${c}" style="background:${c};"></button>`).join('')}
            <input type="range" id="ist-bsize" min="4" max="24" value="${Math.round(brushSize * 1000)}" style="width:96px;" />
          </div>
        ` : ''}
        ${markupTool === 'watermark' ? `
          <div class="ist-wm-grid">
            <input id="ist-wm-text" class="form-input" style="height:34px;" placeholder="${escapeHtml(L('Nhập chữ đóng dấu (VD: © FilesHelper)', 'Watermark text (e.g. © FilesHelper)'))}" value="${escapeHtml(state.watermark.text)}" />
            <select id="ist-wm-pos" class="form-input" style="height:34px;">
              <option value="br" ${state.watermark.position === 'br' ? 'selected' : ''}>${escapeHtml(L('Góc dưới phải', 'Bottom Right'))}</option>
              <option value="bl" ${state.watermark.position === 'bl' ? 'selected' : ''}>${escapeHtml(L('Góc dưới trái', 'Bottom Left'))}</option>
              <option value="center" ${state.watermark.position === 'center' ? 'selected' : ''}>${escapeHtml(L('Chính giữa', 'Center'))}</option>
              <option value="tile" ${state.watermark.position === 'tile' ? 'selected' : ''}>${escapeHtml(L('Chéo lặp toàn ảnh', 'Tiled Diagonal'))}</option>
            </select>
            <div class="ist-slider-row compact">
              <span>${escapeHtml(L('Độ mờ', 'Opacity'))}</span>
              <input type="range" id="ist-wm-op" min="15" max="100" value="${Math.round(state.watermark.opacity * 100)}" />
              <span>${Math.round(state.watermark.opacity * 100)}%</span>
            </div>
            <div class="ist-slider-row compact">
              <span>${escapeHtml(L('Cỡ chữ', 'Size'))}</span>
              <input type="range" id="ist-wm-sz" min="14" max="64" value="${state.watermark.size}" />
              <span>${state.watermark.size}</span>
            </div>
          </div>
        ` : ''}
      `;

      panelEl.querySelectorAll('[data-mtool]').forEach((btn) => {
        btn.addEventListener('click', () => {
          markupTool = btn.dataset.mtool;
          renderPanel();
        });
      });
      panelEl.querySelector('#ist-clear-mk')?.addEventListener('click', () => {
        state.strokes = [];
        state.blurs = [];
        pushHistory();
        renderPanel();
        scheduleRender();
      });
      panelEl.querySelectorAll('[data-bcol]').forEach((b) => {
        b.addEventListener('click', () => {
          brushColor = b.dataset.bcol;
          renderPanel();
        });
      });
      panelEl.querySelector('#ist-bsize')?.addEventListener('input', (e) => {
        brushSize = Number(e.target.value) / 1000;
      });
      const wmText = panelEl.querySelector('#ist-wm-text');
      const wmPos = panelEl.querySelector('#ist-wm-pos');
      const wmOp = panelEl.querySelector('#ist-wm-op');
      const wmSz = panelEl.querySelector('#ist-wm-sz');
      wmText?.addEventListener('input', () => { state.watermark.text = wmText.value; scheduleRender(); });
      wmText?.addEventListener('change', () => pushHistory());
      wmPos?.addEventListener('change', () => { state.watermark.position = wmPos.value; pushHistory(); scheduleRender(); });
      wmOp?.addEventListener('input', () => { state.watermark.opacity = Number(wmOp.value) / 100; scheduleRender(); });
      wmOp?.addEventListener('change', () => { pushHistory(); renderPanel(); });
      wmSz?.addEventListener('input', () => { state.watermark.size = Number(wmSz.value); scheduleRender(); });
      wmSz?.addEventListener('change', () => { pushHistory(); renderPanel(); });
      return;
    }

    // Export tab
    panelEl.innerHTML = `
      <div class="ist-wm-grid">
        <select id="ist-exp-fmt" class="form-input" style="height:36px;">
          <option value="image/jpeg" ${exportFormat === 'image/jpeg' ? 'selected' : ''}>JPEG (.jpg) — ${escapeHtml(L('Nhẹ & phổ biến', 'Compact'))}</option>
          <option value="image/webp" ${exportFormat === 'image/webp' ? 'selected' : ''}>WebP (.webp) — ${escapeHtml(L('Siêu tối ưu', 'Modern'))}</option>
          <option value="image/png" ${exportFormat === 'image/png' ? 'selected' : ''}>PNG (.png) — ${escapeHtml(L('Không nén mất nét', 'Lossless'))}</option>
        </select>
        <select id="ist-exp-dim" class="form-input" style="height:36px;">
          <option value="0" ${exportMaxDim === 0 ? 'selected' : ''}>${escapeHtml(L('Giữ nguyên độ phân giải', 'Original Resolution'))}</option>
          <option value="2560" ${exportMaxDim === 2560 ? 'selected' : ''}>2560 px (2.5K)</option>
          <option value="1920" ${exportMaxDim === 1920 ? 'selected' : ''}>1920 px (Full HD)</option>
          <option value="1280" ${exportMaxDim === 1280 ? 'selected' : ''}>1280 px (HD)</option>
          <option value="800" ${exportMaxDim === 800 ? 'selected' : ''}>800 px (Web)</option>
        </select>
      </div>
      ${exportFormat !== 'image/png' ? `
        <div class="ist-slider-row" style="margin-top:6px;">
          <span>${escapeHtml(L('Chất lượng', 'Quality'))}</span>
          <input type="range" id="ist-exp-q" min="50" max="100" value="${Math.round(exportQuality * 100)}" />
          <strong id="ist-exp-qv">${Math.round(exportQuality * 100)}%</strong>
        </div>
      ` : ''}
      <div class="ist-action-row" style="margin-top:8px;justify-content:space-between;">
        <label class="ai-org-tag-opt" style="margin:0;color:rgba(255,255,255,0.84);">
          <input type="checkbox" id="ist-exp-replace" ${exportReplace ? 'checked' : ''} />
          <span>${escapeHtml(L('Ghi đè ảnh gốc (tự xóa EXIF)', 'Overwrite original (strips EXIF)'))}</span>
        </label>
        <button type="button" class="ist-save-btn" id="ist-do-export">${Icons.download(14)} ${escapeHtml(exportReplace ? L('Ghi đè ảnh', 'Overwrite') : L('Lưu bản mới', 'Save Copy'))}</button>
      </div>
    `;
    panelEl.querySelector('#ist-exp-fmt').addEventListener('change', (e) => {
      exportFormat = e.target.value;
      renderPanel();
    });
    panelEl.querySelector('#ist-exp-dim').addEventListener('change', (e) => {
      exportMaxDim = Number(e.target.value);
      scheduleRender();
    });
    panelEl.querySelector('#ist-exp-q')?.addEventListener('input', (e) => {
      exportQuality = Number(e.target.value) / 100;
      const qv = panelEl.querySelector('#ist-exp-qv');
      if (qv) qv.textContent = `${e.target.value}%`;
    });
    panelEl.querySelector('#ist-exp-replace').addEventListener('change', (e) => {
      exportReplace = Boolean(e.target.checked);
      renderPanel();
    });
    panelEl.querySelector('#ist-do-export').addEventListener('click', performExport);
  }

  // ---- Wire Top Bar & Tab Bar ----
  overlay.querySelector('#ist-close').addEventListener('click', () => cleanup(false));
  undoBtn.addEventListener('click', undo);
  redoBtn.addEventListener('click', redo);
  quickSaveBtn.addEventListener('click', performExport);

  const setCompare = (on) => {
    compareOriginal = Boolean(on);
    compareBtn.classList.toggle('active', compareOriginal);
    compareBadge.hidden = !compareOriginal;
    scheduleRender();
  };
  compareBtn.addEventListener('pointerdown', () => setCompare(true));
  compareBtn.addEventListener('pointerup', () => setCompare(false));
  compareBtn.addEventListener('pointerleave', () => setCompare(false));
  compareBtn.addEventListener('pointercancel', () => setCompare(false));

  overlay.querySelectorAll('[data-ist-tab]').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      activeTab = tabBtn.dataset.istTab;
      overlay.querySelectorAll('[data-ist-tab]').forEach((b) => b.classList.toggle('active', b === tabBtn));
      renderPanel();
      scheduleRender();
    });
  });

  // ---- Load Image Preview ----
  try {
    rawBlob = await Storage.getBlob(item);
    if (!rawBlob || destroyed) {
      if (!destroyed) {
        showToast(L('Không đọc được ảnh gốc', 'Could not read image file'), 'error');
        cleanup();
      }
      return;
    }
    previewSrc = await decodeImageSource(rawBlob, PREVIEW_MAX_EDGE);
    if (destroyed) return;
    loadingEl.hidden = true;
    renderPanel();
    renderCanvas();
  } catch (err) {
    if (!destroyed) {
      showToast(err?.message || L('Không mở được ảnh này trong Studio', 'Could not open image in Studio'), 'error');
      cleanup();
    }
  }
}

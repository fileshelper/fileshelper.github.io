// ==========================================================================
// FilesHelper — Video Studio Pro (`ffmpeg.wasm` Single-Thread + Canvas Grab)
//
// Pro Capabilities:
//   1. Trim & Speed: 0.1s precision markers, instant `-c copy` OR re-encoded
//      speed control (0.5x–2.0x synced video/audio) + Mute option.
//   2. Compress & Convert: 1080p / 720p / 480p scaling, CRF 22/26/30, FPS
//      cap (24/30), MP4 (H.264 +faststart) or WebM.
//   3. Rotate, Flip & Aspect Crop: 90°/180°/270°, Flip H/V, 16:9 / 9:16 /
//      1:1 / 4:3 social framing with even-dimension guard.
//   4. GIF & Frame Grab: Instant 0ms native-res Canvas frame capture (JPG/PNG)
//      + 2-pass palettegen/paletteuse animated GIF export.
//   5. Audio Pro: Extract M4A (copy) / MP3 (192k/128k) / WAV, optional time
//      range, volume boost (0.5x–2.0x), and smooth fade-in/out.
//   6. Video Merge (`openVideoMergeSheet`): Concatenate multiple clips into
//      one MP4 with fast stream-copy (`concat` demuxer).
//
// iOS Safari & GitHub Pages Safety:
//   - Single-threaded `@ffmpeg/core@0.13.0` (NO SharedArrayBuffer / COOP).
//   - On-demand CDN WASM cached via Workbox `fh-wasm-models-v1`.
//   - Strict size caps, virtual FS deletion, and `ffmpeg.terminate()` in
//     `finally` to release 100% of WASM heap after every job.
// ==========================================================================

import { getLang, escapeHtml, formatBytes, getExtension, splitFilename, t } from './i18n.js';
import { Icons } from './icons.js';
import * as Storage from './storage.js';
import * as Thumbnails from './thumbnails.js';
import { openSheet, showToast } from './ui.js';

const L = (vi, en) => (getLang() === 'vi' ? vi : en);

const FFMPEG_CORE_CDNS = [
  'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.13.0/dist/esm',
  'https://unpkg.com/@ffmpeg/core@0.13.0/dist/esm',
];

const IOS_WARN_BYTES = 80 * 1024 * 1024;
const IOS_MAX_BYTES = 150 * 1024 * 1024;
const DESKTOP_MAX_BYTES = 300 * 1024 * 1024;

function isIOSDevice() {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export function formatSec(sec, showTenths = false) {
  const safe = Math.max(0, Number(sec) || 0);
  const m = Math.floor(safe / 60);
  const rem = safe - m * 60;
  if (showTenths) {
    const whole = Math.floor(rem);
    const tenth = Math.floor((rem - whole) * 10);
    return `${String(m).padStart(2, '0')}:${String(whole).padStart(2, '0')}.${tenth}`;
  }
  return `${String(m).padStart(2, '0')}:${String(Math.floor(rem)).padStart(2, '0')}`;
}

export function parseTimeToSec(str) {
  const clean = String(str || '').trim();
  if (!clean) return 0;
  if (/^\d+(\.\d+)?$/.test(clean)) return Number(clean);
  const parts = clean.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return NaN;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return NaN;
}

// ==========================================================================
// Pure, Testable FFmpeg Argument Builders
// ==========================================================================

export function buildTrimSpeedArgs(inName, outName, {
  startSec = 0,
  endSec = 0,
  speed = 1,
  mute = false,
  fastCopy = true,
} = {}) {
  const span = Math.max(0.1, endSec - startSec);
  const spd = Number(speed) || 1;
  const needsReencode = !fastCopy || Math.abs(spd - 1) > 0.01;

  if (!needsReencode) {
    const args = ['-ss', startSec.toFixed(2), '-i', inName, '-t', span.toFixed(2)];
    if (mute) args.push('-an', '-c:v', 'copy');
    else args.push('-c', 'copy');
    args.push('-movflags', '+faststart', outName);
    return args;
  }

  const ptsFactor = (1 / spd).toFixed(4);
  const args = ['-ss', startSec.toFixed(2), '-i', inName, '-t', span.toFixed(2)];
  args.push('-vf', `setpts=${ptsFactor}*PTS`);
  args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-pix_fmt', 'yuv420p');
  if (mute) {
    args.push('-an');
  } else {
    args.push('-af', `atempo=${spd.toFixed(2)}`, '-c:a', 'aac', '-b:a', '128k');
  }
  args.push('-movflags', '+faststart', outName);
  return args;
}

export function buildCompressArgs(inName, outName, {
  height = 0,     // 0 = keep, 1080 | 720 | 480
  crf = 26,       // 22 | 26 | 30
  fps = 0,        // 0 = keep, 30 | 24
  format = 'mp4', // 'mp4' | 'webm'
  mute = false,
} = {}) {
  const vf = [];
  if (height > 0) {
    vf.push(`scale=-2:'min(ih,${height})'`);
  } else {
    vf.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
  }
  if (fps > 0) vf.push(`fps=${fps}`);

  const args = ['-i', inName, '-vf', vf.join(',')];
  if (format === 'webm') {
    args.push('-c:v', 'libvpx', '-b:v', height <= 480 ? '700k' : '1400k', '-deadline', 'realtime', '-cpu-used', '5');
    if (mute) args.push('-an');
    else args.push('-c:a', 'libvorbis', '-b:a', '96k');
  } else {
    args.push('-c:v', 'libx264', '-preset', 'ultrafast', '-crf', String(crf || 26), '-pix_fmt', 'yuv420p');
    if (mute) args.push('-an');
    else args.push('-c:a', 'aac', '-b:a', '128k');
    args.push('-movflags', '+faststart');
  }
  args.push(outName);
  return args;
}

function toEvenPx(n, min = 16) {
  const v = Math.max(min, Math.round(Number(n) || 0));
  return v % 2 === 0 ? v : v - 1;
}

export function clampVideoCropRect(crop, aspectRatio = null, videoRatio = 16 / 9) {
  let x = Math.max(0, Math.min(0.9, Number(crop?.x) || 0));
  let y = Math.max(0, Math.min(0.9, Number(crop?.y) || 0));
  let w = Math.max(0.1, Math.min(1 - x, Number(crop?.w) || 1));
  let h = Math.max(0.1, Math.min(1 - y, Number(crop?.h) || 1));

  if (aspectRatio && Number.isFinite(aspectRatio) && aspectRatio > 0 && videoRatio > 0) {
    const targetNorm = aspectRatio / videoRatio;
    const cx = x + w / 2;
    const cy = y + h / 2;
    if (w / h > targetNorm) w = h * targetNorm;
    else h = w / targetNorm;
    if (w > 1) { w = 1; h = w / targetNorm; }
    if (h > 1) { h = 1; w = h * targetNorm; }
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

export function buildTransformArgs(inName, outName, {
  cropRect = null,   // normalized { x, y, w, h } in [0..1]
  rotate = 'none',   // none | cw90 | ccw90 | 180
  flipH = false,
  flipV = false,
  aspect = 'none',   // fallback center crop if cropRect is not provided
  resizeWidth = 0,   // target output width in px (0 = auto/original)
  resizeHeight = 0,  // target output height in px (0 = auto/original)
} = {}) {
  const vf = [];

  // 1. Visual custom pixel crop first (matches interactive box drawn on video)
  const hasCustomCrop = cropRect && (
    (cropRect.x || 0) > 0.005 ||
    (cropRect.y || 0) > 0.005 ||
    (cropRect.w || 1) < 0.995 ||
    (cropRect.h || 1) < 0.995
  );
  if (hasCustomCrop) {
    const c = clampVideoCropRect(cropRect);
    vf.push(
      `crop='max(16,trunc(iw*${c.w}/2)*2)':'max(16,trunc(ih*${c.h}/2)*2)':'trunc(iw*${c.x}/2)*2':'trunc(ih*${c.y}/2)*2'`
    );
  }

  // 2. Rotate & Flip
  if (rotate === 'cw90') vf.push('transpose=1');
  else if (rotate === 'ccw90') vf.push('transpose=2');
  else if (rotate === '180') vf.push('transpose=1,transpose=1');

  if (flipH) vf.push('hflip');
  if (flipV) vf.push('vflip');

  // Fallback center aspect crop when no interactive cropRect was given
  if (!hasCustomCrop && aspect && aspect !== 'none') {
    const aspectMap = {
      '16:9': "crop='min(iw,ih*16/9)':'min(ih,iw*9/16)'",
      '9:16': "crop='min(iw,ih*9/16)':'min(ih,iw*16/9)'",
      '1:1':  "crop='min(iw,ih)':'min(iw,ih)'",
      '4:3':  "crop='min(iw,ih*4/3)':'min(ih,iw*3/4)'",
      '3:4':  "crop='min(iw,ih*3/4)':'min(ih,iw*4/3)'",
    };
    if (aspectMap[aspect]) vf.push(aspectMap[aspect]);
  }

  // 3. Exact or Proportional Resize (guaranteed even pixels for H.264)
  const rw = Number(resizeWidth) || 0;
  const rh = Number(resizeHeight) || 0;
  if (rw > 0 && rh > 0) {
    vf.push(`scale=${toEvenPx(rw)}:${toEvenPx(rh)}`);
  } else if (rw > 0) {
    vf.push(`scale=${toEvenPx(rw)}:-2`);
  } else if (rh > 0) {
    vf.push(`scale=-2:${toEvenPx(rh)}`);
  } else {
    vf.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
  }

  return [
    '-i', inName,
    '-vf', vf.join(','),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23', '-pix_fmt', 'yuv420p',
    '-c:a', 'copy',
    '-movflags', '+faststart',
    outName,
  ];
}

export function buildGifArgs(inName, outName, {
  startSec = 0,
  durationSec = 5,
  fps = 10,
  width = 480,
} = {}) {
  const dur = Math.max(0.5, Math.min(20, Number(durationSec) || 5));
  const f = Math.max(5, Math.min(20, Number(fps) || 10));
  const w = Math.max(200, Math.min(720, Number(width) || 480));
  const filter = `fps=${f},scale=${w}:-1:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3`;
  return [
    '-ss', Math.max(0, Number(startSec) || 0).toFixed(2),
    '-t', dur.toFixed(2),
    '-i', inName,
    '-vf', filter,
    '-loop', '0',
    outName,
  ];
}

export function buildAudioArgs(inName, outName, {
  format = 'm4a', // m4a | mp3_192 | mp3_128 | wav
  startSec = 0,
  endSec = 0,
  volume = 1,
  fade = false,
} = {}) {
  const args = [];
  const hasRange = endSec > startSec && endSec > 0;
  if (hasRange) args.push('-ss', startSec.toFixed(2));
  args.push('-i', inName);
  if (hasRange) args.push('-t', (endSec - startSec).toFixed(2));
  args.push('-vn');

  const af = [];
  if (Math.abs((Number(volume) || 1) - 1) > 0.02) {
    af.push(`volume=${Number(volume).toFixed(2)}`);
  }
  if (fade) {
    af.push('afade=t=in:st=0:d=1.2');
    if (hasRange && (endSec - startSec) > 3) {
      af.push(`afade=t=out:st=${Math.max(0, (endSec - startSec) - 1.2).toFixed(2)}:d=1.2`);
    }
  }

  const canCopy = format === 'm4a' && af.length === 0;
  if (af.length > 0) args.push('-af', af.join(','));

  if (canCopy) {
    args.push('-c:a', 'copy');
  } else if (format === 'm4a') {
    args.push('-c:a', 'aac', '-b:a', '160k');
  } else if (format === 'mp3_192') {
    args.push('-c:a', 'libmp3lame', '-b:a', '192k');
  } else if (format === 'mp3_128') {
    args.push('-c:a', 'libmp3lame', '-b:a', '128k');
  } else if (format === 'wav') {
    args.push('-c:a', 'pcm_s16le');
  }
  args.push(outName);
  return args;
}

// ==========================================================================
// FFmpeg Runtime Engine (Single-Thread + Strict Memory Cleanup)
// ==========================================================================

async function createSingleThreadFfmpeg({ onProgress, onStage }) {
  onStage?.(L('Đang nạp bộ máy FFmpeg WASM (chỉ tải lần đầu)…', 'Loading FFmpeg WASM core (first time only)…'));
  const [{ FFmpeg }, { toBlobURL }] = await Promise.all([
    import('@ffmpeg/ffmpeg'),
    import('@ffmpeg/util'),
  ]);

  const ffmpeg = new FFmpeg();
  if (typeof onProgress === 'function') {
    ffmpeg.on('progress', ({ progress }) => {
      if (Number.isFinite(progress)) {
        onProgress(Math.max(0, Math.min(100, Math.round(progress * 100))));
      }
    });
  }

  let lastErr = null;
  for (const base of FFMPEG_CORE_CDNS) {
    try {
      const coreURL = await toBlobURL(`${base}/ffmpeg-core.js`, 'text/javascript');
      const wasmURL = await toBlobURL(`${base}/ffmpeg-core.wasm`, 'application/wasm');
      await ffmpeg.load({ coreURL, wasmURL });
      return ffmpeg;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error(L('Không thể tải FFmpeg WASM (kiểm tra kết nối mạng)', 'Failed to load FFmpeg WASM (check network)'));
}

async function runFfmpegJob({
  item,
  argsBuilder,
  outputExt,
  outputMime,
  outputSuffix,
  onStage,
  onProgress,
  signal,
}) {
  const blob = await Storage.getBlob(item);
  if (!blob) throw new Error(L('Không đọc được tệp video', 'Could not read video file'));

  const maxBytes = isIOSDevice() ? IOS_MAX_BYTES : DESKTOP_MAX_BYTES;
  if (blob.size > maxBytes) {
    throw new Error(L(
      `Tệp quá lớn (${formatBytes(blob.size)}). Giới hạn an toàn trên thiết bị này là ${formatBytes(maxBytes)} để tránh crash trình duyệt.`,
      `File too large (${formatBytes(blob.size)}). Safety cap on this device is ${formatBytes(maxBytes)} to prevent browser crashes.`
    ));
  }

  Thumbnails.setThumbQueuePaused(true);
  let ffmpeg = null;
  const onAbort = () => {
    try { ffmpeg?.terminate(); } catch {}
    ffmpeg = null;
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  const inExt = getExtension(item.name) || 'mp4';
  const inName = `input.${inExt}`;
  const outName = `output.${outputExt}`;

  try {
    ffmpeg = await createSingleThreadFfmpeg({ onProgress, onStage });
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    onStage?.(L('Đang nạp video vào bộ nhớ đệm xử lý…', 'Staging video into memory…'));
    const bytes = new Uint8Array(await blob.arrayBuffer());
    await ffmpeg.writeFile(inName, bytes);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

    onStage?.(L('Đang xử lý bằng FFmpeg…', 'Processing with FFmpeg…'));
    const args = argsBuilder(inName, outName);
    const code = await ffmpeg.exec(args);
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    if (code !== 0) {
      throw new Error(L('FFmpeg không xử lý được cấu hình này (thử đổi định dạng hoặc tắt chế độ copy)', 'FFmpeg could not process this configuration (try another format or toggle fast copy)'));
    }

    onStage?.(L('Đang lưu tệp kết quả…', 'Saving output file…'));
    const data = await ffmpeg.readFile(outName);
    const outBlob = new Blob([data.buffer ? data : new Uint8Array(data)], { type: outputMime });
    const { base } = splitFilename(item.name);
    const finalName = `${base}${outputSuffix}.${outputExt}`;

    await Storage.saveFileBlob({
      name: finalName,
      blob: outBlob,
      parentId: item.parentId ?? null,
      mimeType: outputMime,
    });

    return { name: finalName, size: outBlob.size };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try { await ffmpeg?.deleteFile(inName); } catch {}
    try { await ffmpeg?.deleteFile(outName); } catch {}
    try { ffmpeg?.terminate(); } catch {}
    ffmpeg = null;
    Thumbnails.setThumbQueuePaused(false);
  }
}

async function captureVideoFrameBlob(videoEl, mime = 'image/jpeg') {
  const vw = videoEl.videoWidth || 0;
  const vh = videoEl.videoHeight || 0;
  if (!vw || !vh) throw new Error(L('Hãy đợi video nạp xong khung hình trước khi chụp', 'Wait for video frame to load first'));

  const canvas = document.createElement('canvas');
  canvas.width = vw;
  canvas.height = vh;
  try {
    const ctx = canvas.getContext('2d');
    ctx.drawImage(videoEl, 0, 0, vw, vh);
    const blob = await new Promise((resolve, reject) => {
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Frame encode failed'))), mime, mime === 'image/png' ? undefined : 0.92);
    });
    return { blob, width: vw, height: vh };
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

// ==========================================================================
// 1. Video Studio Pro Sheet (5 Integrated Tools for a Video)
// ==========================================================================

export function openMediaToolsSheet(item, { onDone = null } = {}) {
  if (!item || item.type !== 'file') return;
  let abortCtrl = null;
  let mode = 'trim'; // 'trim' | 'compress' | 'transform' | 'gif' | 'audio'
  let durationSec = Thumbnails.getCachedThumbSync(item)?.duration || 0;
  let previewUrl = null;
  let previewStopTimer = null;

  const isLargeIos = isIOSDevice() && (item.size || 0) > IOS_WARN_BYTES;

  openSheet({
    title: L('Studio Video Pro (FFmpeg)', 'Video Studio Pro (FFmpeg)'),
    bodyHtml: `
      <div class="media-preview-head">
        <div class="vs-video-stage" id="mt-video-stage">
          <video id="mt-video" class="media-mini-video" playsinline webkit-playsinline controls preload="metadata"></video>
          <div class="vs-crop-overlay" id="mt-crop-overlay" hidden>
            <div class="ist-crop-box" id="mt-crop-box">
              <div class="ist-crop-grid">
                <span></span><span></span><span></span><span></span>
              </div>
              <button type="button" class="ist-crop-handle nw" data-vhandle="nw" aria-label="NW"></button>
              <button type="button" class="ist-crop-handle ne" data-vhandle="ne" aria-label="NE"></button>
              <button type="button" class="ist-crop-handle sw" data-vhandle="sw" aria-label="SW"></button>
              <button type="button" class="ist-crop-handle se" data-vhandle="se" aria-label="SE"></button>
            </div>
          </div>
        </div>
        <div class="media-file-meta">
          <strong>${escapeHtml(item.name)}</strong>
          <span id="mt-meta-sub">${escapeHtml(formatBytes(item.size))}${durationSec ? ` • ${formatSec(durationSec)}` : ''}</span>
        </div>
      </div>

      ${isLargeIos ? `
        <div class="info-callout" style="margin-bottom:10px;">
          ${escapeHtml(L('Video lớn trên iOS — chế độ Cắt nhanh (-c copy), Tách M4A và Chụp khung hình an toàn RAM nhất; nén/crop lại nên dùng cho đoạn ngắn.', 'Large video on iOS — Fast Trim (-c copy), M4A copy, and Frame Grab are safest; re-encoding/cropping works best on shorter clips.'))}
        </div>
      ` : ''}

      <div class="vs-tab-strip" role="tablist">
        <button type="button" class="vs-tab active" data-mt-mode="trim">${escapeHtml(L('Cắt & Tốc độ', 'Trim & Speed'))}</button>
        <button type="button" class="vs-tab" data-mt-mode="transform">${escapeHtml(L('Crop & Đổi cỡ', 'Crop & Resize'))}</button>
        <button type="button" class="vs-tab" data-mt-mode="compress">${escapeHtml(L('Nén & Định dạng', 'Compress'))}</button>
        <button type="button" class="vs-tab" data-mt-mode="gif">${escapeHtml(L('GIF & Chụp ảnh', 'GIF & Frame'))}</button>
        <button type="button" class="vs-tab" data-mt-mode="audio">${escapeHtml(L('Âm thanh', 'Audio'))}</button>
      </div>

      <!-- TAB 1: Trim & Speed -->
      <div id="mt-panel-trim">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <div class="form-group" style="margin-bottom:8px;">
            <label class="form-label" for="mt-start">${escapeHtml(L('Bắt đầu (mm:ss.s)', 'Start (mm:ss.s)'))}</label>
            <div style="display:flex;gap:6px;">
              <input id="mt-start" class="form-input" value="00:00.0" />
              <button type="button" class="mini-btn" id="mt-mark-start" title="${escapeHtml(L('Lấy mốc đang phát', 'Use current time'))}">⏱</button>
            </div>
          </div>
          <div class="form-group" style="margin-bottom:8px;">
            <label class="form-label" for="mt-end">${escapeHtml(L('Kết thúc (mm:ss.s)', 'End (mm:ss.s)'))}</label>
            <div style="display:flex;gap:6px;">
              <input id="mt-end" class="form-input" value="${formatSec(Math.min(durationSec || 30, 30), true)}" />
              <button type="button" class="mini-btn" id="mt-mark-end" title="${escapeHtml(L('Lấy mốc đang phát', 'Use current time'))}">⏱</button>
            </div>
          </div>
        </div>
        <div style="display:grid;grid-template-columns:1fr auto;gap:10px;align-items:end;margin-bottom:8px;">
          <div class="form-group" style="margin:0;">
            <label class="form-label" for="mt-speed">${escapeHtml(L('Tốc độ phát', 'Playback Speed'))}</label>
            <select id="mt-speed" class="form-input">
              <option value="0.5">0.5× (${escapeHtml(L('Chậm 2 lần', 'Slow-mo'))})</option>
              <option value="0.75">0.75×</option>
              <option value="1" selected>1.0× (${escapeHtml(L('Bình thường — cắt siêu nhanh', 'Normal — fast copy'))})</option>
              <option value="1.25">1.25×</option>
              <option value="1.5">1.5× (${escapeHtml(L('Nhanh', 'Fast'))})</option>
              <option value="2">2.0× (${escapeHtml(L('Tua nhanh 2×', '2× Speed'))})</option>
            </select>
          </div>
          <button type="button" class="pill-btn subtle" id="mt-preview-clip" style="height:38px;">▶ ${escapeHtml(L('Xem thử', 'Preview'))}</button>
        </div>
        <label class="ai-org-tag-opt" style="margin:6px 0 0;">
          <input type="checkbox" id="mt-trim-mute" />
          <span>${escapeHtml(L('Xóa âm thanh (Tắt tiếng video)', 'Remove audio track (Mute video)'))}</span>
        </label>
      </div>

      <!-- TAB 2: Compress & Resize -->
      <div id="mt-panel-compress" style="display:none;">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <div class="form-group">
            <label class="form-label" for="mt-comp-res">${escapeHtml(L('Độ phân giải', 'Resolution'))}</label>
            <select id="mt-comp-res" class="form-input">
              <option value="0">${escapeHtml(L('Giữ nguyên gốc', 'Keep Original'))}</option>
              <option value="1080">1080p Full HD</option>
              <option value="720" selected>720p HD (${escapeHtml(L('Cân bằng', 'Balanced'))})</option>
              <option value="480">480p (${escapeHtml(L('Siêu nhẹ gửi tin nhắn', 'Compact'))})</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label" for="mt-comp-crf">${escapeHtml(L('Mức nén (Chất lượng)', 'Compression Quality'))}</label>
            <select id="mt-comp-crf" class="form-input">
              <option value="22">${escapeHtml(L('Cao (CRF 22)', 'High (CRF 22)'))}</option>
              <option value="26" selected>${escapeHtml(L('Cân bằng (CRF 26)', 'Balanced (CRF 26)'))}</option>
              <option value="30">${escapeHtml(L('Nhẹ tối đa (CRF 30)', 'Smallest (CRF 30)'))}</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label" for="mt-comp-fps">${escapeHtml(L('Tốc độ khung hình (FPS)', 'Frame Rate (FPS)'))}</label>
            <select id="mt-comp-fps" class="form-input">
              <option value="0" selected>${escapeHtml(L('Giữ nguyên', 'Keep Original'))}</option>
              <option value="30">30 fps</option>
              <option value="24">24 fps (${escapeHtml(L('Điện ảnh', 'Cinema'))})</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label" for="mt-comp-fmt">${escapeHtml(L('Định dạng đầu ra', 'Output Format'))}</label>
            <select id="mt-comp-fmt" class="form-input">
              <option value="mp4" selected>MP4 (H.264 + AAC)</option>
              <option value="webm">WebM (VP8)</option>
            </select>
          </div>
        </div>
        <label class="ai-org-tag-opt" style="margin:2px 0 0;">
          <input type="checkbox" id="mt-comp-mute" />
          <span>${escapeHtml(L('Tắt tiếng để giảm thêm dung lượng', 'Mute audio to reduce file size'))}</span>
        </label>
      </div>

      <!-- TAB 2: Interactive Visual Crop, Custom Resize, Rotate & Flip -->
      <div id="mt-panel-transform" style="display:none;">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;">
          <span style="font-size:12px;font-weight:700;color:var(--text-secondary);">${escapeHtml(L('Kéo khung trực tiếp trên video để Crop', 'Drag the box on the video to Crop'))}</span>
          <button type="button" class="mini-btn" id="mt-crop-reset">${escapeHtml(L('Đặt lại khung', 'Reset Crop'))}</button>
        </div>
        <div class="vs-chip-row" style="margin-bottom:6px;">
          <button type="button" class="vs-chip active" data-vaspect="free">${escapeHtml(L('Tự do', 'Free'))}</button>
          <button type="button" class="vs-chip" data-vaspect="16:9">16:9</button>
          <button type="button" class="vs-chip" data-vaspect="9:16">9:16</button>
          <button type="button" class="vs-chip" data-vaspect="1:1">1:1</button>
          <button type="button" class="vs-chip" data-vaspect="4:3">4:3</button>
          <button type="button" class="vs-chip" data-vaspect="3:4">3:4</button>
        </div>
        <div class="vs-crop-readout" id="mt-crop-readout">${escapeHtml(L('Vùng crop: Toàn khung hình gốc', 'Crop area: Full original frame'))}</div>

        <div style="font-size:12px;font-weight:700;color:var(--text-secondary);margin:10px 0 6px;">${escapeHtml(L('Đổi kích thước đầu ra (Resize)', 'Output Size (Resize)'))}</div>
        <div class="vs-chip-row" style="margin-bottom:8px;">
          <button type="button" class="vs-chip active" data-vresize="orig">${escapeHtml(L('Giữ nguyên', 'Original'))}</button>
          <button type="button" class="vs-chip" data-vresize="1080">1080p</button>
          <button type="button" class="vs-chip" data-vresize="720">720p</button>
          <button type="button" class="vs-chip" data-vresize="480">480p</button>
          <button type="button" class="vs-chip" data-vresize="360">360p</button>
          <button type="button" class="vs-chip" data-vresize="custom">${escapeHtml(L('Tùy chỉnh W×H', 'Custom W×H'))}</button>
        </div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:6px;">
          <div class="form-group" style="margin:0;">
            <label class="form-label" for="mt-res-w">${escapeHtml(L('Rộng (Width px)', 'Width (px)'))}</label>
            <input id="mt-res-w" type="number" min="64" max="3840" step="2" class="form-input" placeholder="${escapeHtml(L('Tự động', 'Auto'))}" />
          </div>
          <div class="form-group" style="margin:0;">
            <label class="form-label" for="mt-res-h">${escapeHtml(L('Cao (Height px)', 'Height (px)'))}</label>
            <input id="mt-res-h" type="number" min="64" max="3840" step="2" class="form-input" placeholder="${escapeHtml(L('Tự động', 'Auto'))}" />
          </div>
        </div>
        <label class="ai-org-tag-opt" style="margin:4px 0 10px;">
          <input type="checkbox" id="mt-res-lock" checked />
          <span>${escapeHtml(L('Giữ đúng tỷ lệ khung hình khi nhập Rộng / Cao', 'Lock aspect ratio when typing Width / Height'))}</span>
        </label>

        <div style="display:grid;grid-template-columns:1fr auto;gap:10px;align-items:center;">
          <div class="form-group" style="margin:0;">
            <label class="form-label" for="mt-rot">${escapeHtml(L('Xoay video', 'Rotate'))}</label>
            <select id="mt-rot" class="form-input" style="height:36px;">
              <option value="none" selected>${escapeHtml(L('Không xoay', 'None'))}</option>
              <option value="cw90">${escapeHtml(L('Xoay 90° phải', 'Rotate 90° CW'))}</option>
              <option value="ccw90">${escapeHtml(L('Xoay 90° trái', 'Rotate 90° CCW'))}</option>
              <option value="180">${escapeHtml(L('Xoay 180°', 'Rotate 180°'))}</option>
            </select>
          </div>
          <div style="display:flex;flex-direction:column;gap:4px;padding-top:18px;">
            <label class="ai-org-tag-opt" style="margin:0;">
              <input type="checkbox" id="mt-fliph" />
              <span>${escapeHtml(L('Lật ngang', 'Flip H'))}</span>
            </label>
            <label class="ai-org-tag-opt" style="margin:0;">
              <input type="checkbox" id="mt-flipv" />
              <span>${escapeHtml(L('Lật dọc', 'Flip V'))}</span>
            </label>
          </div>
        </div>
      </div>

      <!-- TAB 4: Animated GIF & Instant Frame Capture -->
      <div id="mt-panel-gif" style="display:none;">
        <div class="ios-card" style="padding:10px 12px;margin-bottom:10px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
            <div>
              <div style="font-size:13.5px;font-weight:700;color:var(--text-primary);">${escapeHtml(L('Chụp ảnh khung hình gốc tức thì', 'Instant Native-Res Frame Grab'))}</div>
              <div style="font-size:11.5px;color:var(--text-secondary);">${escapeHtml(L('Dừng video ở khoảnh khắc đẹp rồi bấm chụp (0ms, không cần FFmpeg)', 'Pause at any frame and capture crisp JPG/PNG instantly'))}</div>
            </div>
            <div style="display:flex;gap:6px;">
              <button type="button" class="pill-btn solid" id="mt-grab-jpg" style="height:32px;font-size:12px;">JPG</button>
              <button type="button" class="pill-btn subtle" id="mt-grab-png" style="height:32px;font-size:12px;">PNG</button>
            </div>
          </div>
        </div>

        <div style="font-size:12.5px;font-weight:700;color:var(--text-secondary);margin-bottom:6px;">${escapeHtml(L('Xuất ảnh động GIF (2-pass Palette sắc nét)', 'Export Animated GIF (2-Pass Pro Palette)'))}</div>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <div class="form-group">
            <label class="form-label" for="mt-gif-start">${escapeHtml(L('Bắt đầu (mm:ss.s)', 'Start'))}</label>
            <div style="display:flex;gap:6px;">
              <input id="mt-gif-start" class="form-input" value="00:00.0" />
              <button type="button" class="mini-btn" id="mt-gif-mark">⏱</button>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label" for="mt-gif-dur">${escapeHtml(L('Độ dài (giây, tối đa 15s)', 'Duration (sec, max 15s)'))}</label>
            <input id="mt-gif-dur" type="number" min="1" max="15" step="0.5" class="form-input" value="4" />
          </div>
          <div class="form-group">
            <label class="form-label" for="mt-gif-fps">FPS</label>
            <select id="mt-gif-fps" class="form-input">
              <option value="8">8 fps (${escapeHtml(L('Nhẹ', 'Light'))})</option>
              <option value="12" selected>12 fps (${escapeHtml(L('Mượt', 'Smooth'))})</option>
              <option value="15">15 fps (${escapeHtml(L('Rất mượt', 'Silky'))})</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label" for="mt-gif-w">${escapeHtml(L('Chiều rộng', 'Width'))}</label>
            <select id="mt-gif-w" class="form-input">
              <option value="320">320 px</option>
              <option value="480" selected>480 px (${escapeHtml(L('Khuyên dùng', 'Recommended'))})</option>
              <option value="640">640 px (HD)</option>
            </select>
          </div>
        </div>
      </div>

      <!-- TAB 5: Audio Pro -->
      <div id="mt-panel-audio" style="display:none;">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <div class="form-group">
            <label class="form-label" for="mt-audio-fmt">${escapeHtml(L('Định dạng âm thanh', 'Audio Format'))}</label>
            <select id="mt-audio-fmt" class="form-input">
              <option value="m4a" selected>M4A / AAC (${escapeHtml(L('Siêu nhanh', 'Fast'))})</option>
              <option value="mp3_192">MP3 192 kbps (${escapeHtml(L('Chất lượng cao', 'High'))})</option>
              <option value="mp3_128">MP3 128 kbps (${escapeHtml(L('Nhẹ + ID3', 'Compact'))})</option>
              <option value="wav">WAV (${escapeHtml(L('Không nén', 'Lossless'))})</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label" for="mt-audio-vol">${escapeHtml(L('Âm lượng', 'Volume Gain'))}</label>
            <select id="mt-audio-vol" class="form-input">
              <option value="0.5">50% (${escapeHtml(L('Nhỏ hơn', 'Quieter'))})</option>
              <option value="1" selected>100% (${escapeHtml(L('Nguyên bản', 'Original'))})</option>
              <option value="1.5">150% (${escapeHtml(L('Tăng vừa', 'Boost'))})</option>
              <option value="2">200% (${escapeHtml(L('Tăng mạnh', 'Loud'))})</option>
            </select>
          </div>
        </div>
        <div style="display:flex;gap:14px;flex-wrap:wrap;">
          <label class="ai-org-tag-opt" style="margin:0;">
            <input type="checkbox" id="mt-audio-range" />
            <span>${escapeHtml(L('Chỉ tách đoạn Bắt đầu → Kết thúc ở tab Cắt', 'Use Start → End range from Trim tab'))}</span>
          </label>
          <label class="ai-org-tag-opt" style="margin:0;">
            <input type="checkbox" id="mt-audio-fade" />
            <span>${escapeHtml(L('Hiệu ứng vào/ra êm (Fade in/out)', 'Smooth fade in/out'))}</span>
          </label>
        </div>
      </div>

      <div id="mt-progress-wrap" class="ai-progress-wrap" style="display:none;margin-top:12px;">
        <div class="ai-progress-head">
          <span id="mt-stage">…</span>
          <button type="button" class="pill-btn danger" id="mt-stop" style="height:26px;font-size:11.5px;">${escapeHtml(L('Hủy', 'Cancel'))}</button>
        </div>
        <div class="ai-progress-track"><div class="ai-progress-fill" id="mt-fill" style="width:0%;"></div></div>
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" id="mt-cancel">${escapeHtml(t('close'))}</button>
      <button type="button" class="btn btn-primary" id="mt-run">${Icons.film(16)} <span id="mt-run-label">${escapeHtml(L('Xuất video', 'Export Video'))}</span></button>
    `,
    onClose() {
      clearTimeout(previewStopTimer);
      abortCtrl?.abort();
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
        previewUrl = null;
      }
    },
    async onMount(backdrop, close) {
      const videoEl = backdrop.querySelector('#mt-video');
      const videoStageEl = backdrop.querySelector('#mt-video-stage');
      const cropOverlayEl = backdrop.querySelector('#mt-crop-overlay');
      const cropBoxEl = backdrop.querySelector('#mt-crop-box');
      const cropReadoutEl = backdrop.querySelector('#mt-crop-readout');
      const resWInput = backdrop.querySelector('#mt-res-w');
      const resHInput = backdrop.querySelector('#mt-res-h');
      const resLockEl = backdrop.querySelector('#mt-res-lock');
      const rotSelect = backdrop.querySelector('#mt-rot');
      const subEl = backdrop.querySelector('#mt-meta-sub');

      let vidW = 0;
      let vidH = 0;
      let vAspect = 'free';
      let vCrop = { x: 0, y: 0, w: 1, h: 1 };
      let vResizeMode = 'orig'; // orig | 1080 | 720 | 480 | 360 | custom
      const ASPECT_MAP = { free: null, '16:9': 16 / 9, '9:16': 9 / 16, '1:1': 1, '4:3': 4 / 3, '3:4': 3 / 4 };

      const getCroppedDims = () => {
        const baseW = vidW || 1280;
        const baseH = vidH || 720;
        const cw = toEvenPx(baseW * vCrop.w);
        const ch = toEvenPx(baseH * vCrop.h);
        const rot = rotSelect?.value || 'none';
        const swapped = rot === 'cw90' || rot === 'ccw90';
        return {
          cw: swapped ? ch : cw,
          ch: swapped ? cw : ch,
          cx: toEvenPx(baseW * vCrop.x, 0),
          cy: toEvenPx(baseH * vCrop.y, 0),
        };
      };

      const syncResizeInputsFromPreset = () => {
        const { cw, ch } = getCroppedDims();
        if (vResizeMode === 'orig') {
          resWInput.value = '';
          resHInput.value = '';
          resWInput.placeholder = `${cw} px`;
          resHInput.placeholder = `${ch} px`;
        } else if (vResizeMode !== 'custom') {
          const targetH = Number(vResizeMode) || 720;
          const scale = Math.min(1, targetH / Math.max(1, ch));
          const outH = toEvenPx(ch * scale);
          const outW = toEvenPx(cw * scale);
          resWInput.value = String(outW);
          resHInput.value = String(outH);
        }
      };

      const syncVideoCropOverlay = () => {
        const show = mode === 'transform' && vidW > 0 && vidH > 0;
        if (!cropOverlayEl || !cropBoxEl) return;
        cropOverlayEl.hidden = !show;
        if (!show) return;

        // Match exact object-fit: contain box inside videoEl
        const vw = videoEl.clientWidth || videoStageEl.clientWidth || 1;
        const vh = videoEl.clientHeight || videoStageEl.clientHeight || 1;
        const ratio = vidW / Math.max(1, vidH);
        let dw = vw;
        let dh = vw / ratio;
        if (dh > vh) {
          dh = vh;
          dw = vh * ratio;
        }
        const left = (vw - dw) / 2;
        const top = (vh - dh) / 2;
        cropOverlayEl.style.left = `${left}px`;
        cropOverlayEl.style.top = `${top}px`;
        cropOverlayEl.style.width = `${dw}px`;
        cropOverlayEl.style.height = `${dh}px`;

        cropBoxEl.style.left = `${(vCrop.x * 100).toFixed(2)}%`;
        cropBoxEl.style.top = `${(vCrop.y * 100).toFixed(2)}%`;
        cropBoxEl.style.width = `${(vCrop.w * 100).toFixed(2)}%`;
        cropBoxEl.style.height = `${(vCrop.h * 100).toFixed(2)}%`;

        const { cw, ch, cx, cy } = getCroppedDims();
        if (cropReadoutEl) {
          const isCropped = vCrop.x > 0.005 || vCrop.y > 0.005 || vCrop.w < 0.995 || vCrop.h < 0.995;
          cropReadoutEl.textContent = isCropped
            ? L(`Vùng crop: ${cw} × ${ch} px (vị trí x:${cx}, y:${cy})`, `Crop region: ${cw} × ${ch} px (at x:${cx}, y:${cy})`)
            : L(`Toàn khung hình gốc: ${cw} × ${ch} px`, `Full original frame: ${cw} × ${ch} px`);
        }
        if (vResizeMode !== 'custom') syncResizeInputsFromPreset();
      };

      // Interactive pointer drag on video crop overlay
      let vCropDrag = null;
      cropBoxEl?.addEventListener('pointerdown', (e) => {
        if (mode !== 'transform') return;
        e.preventDefault();
        e.stopPropagation();
        const handle = e.target.closest('[data-vhandle]')?.dataset.vhandle || 'move';
        try { cropBoxEl.setPointerCapture(e.pointerId); } catch {}
        vCropDrag = {
          pointerId: e.pointerId,
          handle,
          startX: e.clientX,
          startY: e.clientY,
          orig: { ...vCrop },
          rect: cropOverlayEl.getBoundingClientRect(),
        };
      });
      cropBoxEl?.addEventListener('pointermove', (e) => {
        if (!vCropDrag || e.pointerId !== vCropDrag.pointerId) return;
        const dx = (e.clientX - vCropDrag.startX) / Math.max(1, vCropDrag.rect.width);
        const dy = (e.clientY - vCropDrag.startY) / Math.max(1, vCropDrag.rect.height);
        const o = vCropDrag.orig;
        const ar = ASPECT_MAP[vAspect] || null;
        const vr = vidW / Math.max(1, vidH);
        let next = { ...o };
        if (vCropDrag.handle === 'move') {
          next.x = Math.max(0, Math.min(1 - o.w, o.x + dx));
          next.y = Math.max(0, Math.min(1 - o.h, o.y + dy));
        } else {
          let x0 = o.x, y0 = o.y, x1 = o.x + o.w, y1 = o.y + o.h;
          if (vCropDrag.handle.includes('w')) x0 = Math.max(0, Math.min(x1 - 0.12, o.x + dx));
          if (vCropDrag.handle.includes('e')) x1 = Math.min(1, Math.max(x0 + 0.12, o.x + o.w + dx));
          if (vCropDrag.handle.includes('n')) y0 = Math.max(0, Math.min(y1 - 0.12, o.y + dy));
          if (vCropDrag.handle.includes('s')) y1 = Math.min(1, Math.max(y0 + 0.12, o.y + o.h + dy));
          next = clampVideoCropRect({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, ar, vr);
        }
        vCrop = next;
        syncVideoCropOverlay();
      });
      const endVCropDrag = () => { vCropDrag = null; };
      cropBoxEl?.addEventListener('pointerup', endVCropDrag);
      cropBoxEl?.addEventListener('pointercancel', endVCropDrag);

      // Aspect ratio preset chips
      backdrop.querySelectorAll('[data-vaspect]').forEach((btn) => {
        btn.addEventListener('click', () => {
          vAspect = btn.dataset.vaspect;
          backdrop.querySelectorAll('[data-vaspect]').forEach((b) => b.classList.toggle('active', b === btn));
          const ar = ASPECT_MAP[vAspect];
          const vr = (vidW || 16) / Math.max(1, vidH || 9);
          vCrop = ar ? clampVideoCropRect({ x: 0, y: 0, w: 1, h: 1 }, ar, vr) : { x: 0, y: 0, w: 1, h: 1 };
          syncVideoCropOverlay();
        });
      });
      backdrop.querySelector('#mt-crop-reset')?.addEventListener('click', () => {
        vAspect = 'free';
        vCrop = { x: 0, y: 0, w: 1, h: 1 };
        backdrop.querySelectorAll('[data-vaspect]').forEach((b) => b.classList.toggle('active', b.dataset.vaspect === 'free'));
        syncVideoCropOverlay();
      });

      // Resize preset chips & linked W×H inputs
      backdrop.querySelectorAll('[data-vresize]').forEach((btn) => {
        btn.addEventListener('click', () => {
          vResizeMode = btn.dataset.vresize;
          backdrop.querySelectorAll('[data-vresize]').forEach((b) => b.classList.toggle('active', b === btn));
          if (vResizeMode === 'custom') {
            const { cw, ch } = getCroppedDims();
            if (!resWInput.value) resWInput.value = String(cw);
            if (!resHInput.value) resHInput.value = String(ch);
            resWInput.focus();
          } else {
            syncResizeInputsFromPreset();
          }
        });
      });

      const activateCustomResizeChip = () => {
        vResizeMode = 'custom';
        backdrop.querySelectorAll('[data-vresize]').forEach((b) => b.classList.toggle('active', b.dataset.vresize === 'custom'));
      };
      resWInput?.addEventListener('input', () => {
        activateCustomResizeChip();
        const w = Number(resWInput.value);
        if (resLockEl?.checked && w > 0) {
          const { cw, ch } = getCroppedDims();
          resHInput.value = String(toEvenPx((w / Math.max(1, cw)) * ch));
        }
      });
      resHInput?.addEventListener('input', () => {
        activateCustomResizeChip();
        const h = Number(resHInput.value);
        if (resLockEl?.checked && h > 0) {
          const { cw, ch } = getCroppedDims();
          resWInput.value = String(toEvenPx((h / Math.max(1, ch)) * cw));
        }
      });
      rotSelect?.addEventListener('change', () => syncVideoCropOverlay());
      const panels = {
        trim: backdrop.querySelector('#mt-panel-trim'),
        compress: backdrop.querySelector('#mt-panel-compress'),
        transform: backdrop.querySelector('#mt-panel-transform'),
        gif: backdrop.querySelector('#mt-panel-gif'),
        audio: backdrop.querySelector('#mt-panel-audio'),
      };
      const startInput = backdrop.querySelector('#mt-start');
      const endInput = backdrop.querySelector('#mt-end');
      const gifStartInput = backdrop.querySelector('#mt-gif-start');
      const progWrap = backdrop.querySelector('#mt-progress-wrap');
      const stageEl = backdrop.querySelector('#mt-stage');
      const fillEl = backdrop.querySelector('#mt-fill');
      const runBtn = backdrop.querySelector('#mt-run');
      const runLabel = backdrop.querySelector('#mt-run-label');

      backdrop.querySelector('#mt-cancel').addEventListener('click', close);
      backdrop.querySelector('#mt-stop').addEventListener('click', () => abortCtrl?.abort());

      // Load video preview locally
      try {
        const blob = await Storage.getBlob(item);
        if (blob && videoEl.isConnected) {
          previewUrl = URL.createObjectURL(blob);
          videoEl.src = previewUrl;
          videoEl.addEventListener('loadedmetadata', () => {
            if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
              vidW = videoEl.videoWidth;
              vidH = videoEl.videoHeight;
            }
            if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
              durationSec = videoEl.duration;
              const dims = vidW ? ` • ${vidW}×${vidH}` : '';
              subEl.textContent = `${formatBytes(item.size)} • ${formatSec(durationSec)}${dims}`;
              endInput.value = formatSec(Math.min(durationSec, 30), true);
            }
            syncVideoCropOverlay();
          }, { once: true });
        }
      } catch {}

      const syncRunButtonLabel = () => {
        const map = {
          trim: L('Xuất đoạn cắt', 'Export Trimmed Video'),
          compress: L('Nén & xuất video', 'Compress & Export'),
          transform: L('Xuất video đã Crop / Resize', 'Export Cropped / Resized'),
          gif: L('Xuất ảnh động GIF', 'Export Animated GIF'),
          audio: L('Xuất tệp âm thanh', 'Export Audio'),
        };
        runLabel.textContent = map[mode] || L('Bắt đầu xử lý', 'Start');
      };

      backdrop.querySelectorAll('[data-mt-mode]').forEach((btn) => {
        btn.addEventListener('click', () => {
          mode = btn.dataset.mtMode;
          backdrop.querySelectorAll('[data-mt-mode]').forEach((b) => b.classList.toggle('active', b === btn));
          Object.entries(panels).forEach(([k, el]) => {
            if (el) el.style.display = k === mode ? '' : 'none';
          });
          syncRunButtonLabel();
          requestAnimationFrame(syncVideoCropOverlay);
        });
      });

      backdrop.querySelector('#mt-mark-start').addEventListener('click', () => {
        startInput.value = formatSec(videoEl.currentTime || 0, true);
      });
      backdrop.querySelector('#mt-mark-end').addEventListener('click', () => {
        endInput.value = formatSec(videoEl.currentTime || durationSec || 0, true);
      });
      backdrop.querySelector('#mt-gif-mark').addEventListener('click', () => {
        gifStartInput.value = formatSec(videoEl.currentTime || 0, true);
      });

      backdrop.querySelector('#mt-preview-clip').addEventListener('click', () => {
        const s = parseTimeToSec(startInput.value);
        const e = parseTimeToSec(endInput.value);
        const spd = Number(backdrop.querySelector('#mt-speed').value) || 1;
        if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) {
          showToast(L('Mốc thời gian chưa hợp lệ', 'Invalid timestamps'), 'error');
          return;
        }
        clearTimeout(previewStopTimer);
        videoEl.currentTime = s;
        videoEl.playbackRate = spd;
        videoEl.muted = Boolean(backdrop.querySelector('#mt-trim-mute').checked);
        videoEl.play().catch(() => {});
        const realMs = Math.max(200, ((e - s) / spd) * 1000);
        previewStopTimer = setTimeout(() => {
          try { videoEl.pause(); } catch {}
        }, realMs);
      });

      // Instant 0ms Frame Capture (Canvas 2D — zero FFmpeg overhead!)
      const handleGrabFrame = async (mime, ext) => {
        try {
          videoEl.pause();
          const { blob, width, height } = await captureVideoFrameBlob(videoEl, mime);
          const { base } = splitFilename(item.name);
          const secTag = Math.floor(videoEl.currentTime || 0);
          const finalName = `${base}-frame-${secTag}s.${ext}`;
          await Storage.saveFileBlob({
            name: finalName,
            blob,
            parentId: item.parentId ?? null,
            mimeType: mime,
          });
          showToast(L(`Đã chụp ${finalName} (${width}×${height})`, `Captured ${finalName} (${width}×${height})`), 'success');
          if (typeof onDone === 'function') await onDone();
        } catch (err) {
          showToast(err?.message || L('Không chụp được khung hình', 'Frame grab failed'), 'error');
        }
      };
      backdrop.querySelector('#mt-grab-jpg').addEventListener('click', () => handleGrabFrame('image/jpeg', 'jpg'));
      backdrop.querySelector('#mt-grab-png').addEventListener('click', () => handleGrabFrame('image/png', 'png'));

      runBtn.addEventListener('click', async () => {
        clearTimeout(previewStopTimer);
        try { videoEl.pause(); } catch {}
        abortCtrl = new AbortController();
        runBtn.disabled = true;
        progWrap.style.display = '';
        fillEl.style.width = '8%';

        try {
          let jobCfg;

          if (mode === 'trim') {
            const startS = parseTimeToSec(startInput.value);
            const endS = parseTimeToSec(endInput.value);
            const speed = Number(backdrop.querySelector('#mt-speed').value) || 1;
            const mute = Boolean(backdrop.querySelector('#mt-trim-mute').checked);
            if (!Number.isFinite(startS) || !Number.isFinite(endS) || endS <= startS) {
              throw new Error(L('Thời gian kết thúc phải lớn hơn thời gian bắt đầu', 'End time must be greater than start time'));
            }
            const spdTag = Math.abs(speed - 1) > 0.01 ? `-${speed}x` : '';
            jobCfg = {
              outputExt: 'mp4',
              outputMime: 'video/mp4',
              outputSuffix: `-clip-${Math.floor(startS)}s-${Math.floor(endS)}s${spdTag}${mute ? '-mute' : ''}`,
              argsBuilder: (inF, outF) => buildTrimSpeedArgs(inF, outF, {
                startSec: startS,
                endSec: endS,
                speed,
                mute,
                fastCopy: Math.abs(speed - 1) <= 0.01,
              }),
            };
          } else if (mode === 'compress') {
            const height = Number(backdrop.querySelector('#mt-comp-res').value) || 0;
            const crf = Number(backdrop.querySelector('#mt-comp-crf').value) || 26;
            const fps = Number(backdrop.querySelector('#mt-comp-fps').value) || 0;
            const fmt = backdrop.querySelector('#mt-comp-fmt').value || 'mp4';
            const mute = Boolean(backdrop.querySelector('#mt-comp-mute').checked);
            jobCfg = {
              outputExt: fmt === 'webm' ? 'webm' : 'mp4',
              outputMime: fmt === 'webm' ? 'video/webm' : 'video/mp4',
              outputSuffix: `-${height > 0 ? `${height}p` : 'compressed'}`,
              argsBuilder: (inF, outF) => buildCompressArgs(inF, outF, { height, crf, fps, format: fmt, mute }),
            };
          } else if (mode === 'transform') {
            const rotate = rotSelect.value;
            const flipH = Boolean(backdrop.querySelector('#mt-fliph').checked);
            const flipV = Boolean(backdrop.querySelector('#mt-flipv').checked);
            const isCropped = vCrop.x > 0.005 || vCrop.y > 0.005 || vCrop.w < 0.995 || vCrop.h < 0.995;
            const outW = vResizeMode === 'orig' ? 0 : (Number(resWInput.value) || 0);
            const outH = vResizeMode === 'orig' ? 0 : (Number(resHInput.value) || 0);
            if (!isCropped && rotate === 'none' && !flipH && !flipV && outW === 0 && outH === 0) {
              throw new Error(L('Hãy kéo khung crop, nhập kích thước resize, hoặc chọn xoay/lật trước khi xuất', 'Adjust crop box, resize dimensions, or rotate/flip first'));
            }
            const tag = isCropped && (outW || outH)
              ? `-crop-${outW || 'auto'}x${outH || 'auto'}`
              : (isCropped ? '-cropped' : ((outW || outH) ? `-${outW || 'auto'}x${outH || 'auto'}` : '-edited'));
            jobCfg = {
              outputExt: 'mp4',
              outputMime: 'video/mp4',
              outputSuffix: tag,
              argsBuilder: (inF, outF) => buildTransformArgs(inF, outF, {
                cropRect: isCropped ? vCrop : null,
                rotate,
                flipH,
                flipV,
                resizeWidth: outW,
                resizeHeight: outH,
              }),
            };
          } else if (mode === 'gif') {
            const startS = parseTimeToSec(gifStartInput.value);
            const durS = Number(backdrop.querySelector('#mt-gif-dur').value) || 4;
            const fps = Number(backdrop.querySelector('#mt-gif-fps').value) || 12;
            const width = Number(backdrop.querySelector('#mt-gif-w').value) || 480;
            if (!Number.isFinite(startS) || startS < 0) {
              throw new Error(L('Thời điểm bắt đầu GIF không hợp lệ', 'Invalid GIF start time'));
            }
            jobCfg = {
              outputExt: 'gif',
              outputMime: 'image/gif',
              outputSuffix: `-${Math.floor(startS)}s`,
              argsBuilder: (inF, outF) => buildGifArgs(inF, outF, { startSec: startS, durationSec: durS, fps, width }),
            };
          } else {
            const fmt = backdrop.querySelector('#mt-audio-fmt').value;
            const vol = Number(backdrop.querySelector('#mt-audio-vol').value) || 1;
            const useRange = Boolean(backdrop.querySelector('#mt-audio-range').checked);
            const fade = Boolean(backdrop.querySelector('#mt-audio-fade').checked);
            const startS = useRange ? parseTimeToSec(startInput.value) : 0;
            const endS = useRange ? parseTimeToSec(endInput.value) : 0;
            const outExt = fmt === 'm4a' ? 'm4a' : (fmt === 'wav' ? 'wav' : 'mp3');
            const outMime = fmt === 'm4a' ? 'audio/mp4' : (fmt === 'wav' ? 'audio/wav' : 'audio/mpeg');
            jobCfg = {
              outputExt: outExt,
              outputMime: outMime,
              outputSuffix: '-audio',
              argsBuilder: (inF, outF) => buildAudioArgs(inF, outF, {
                format: fmt,
                startSec: startS,
                endSec: endS,
                volume: vol,
                fade,
              }),
            };
          }

          const res = await runFfmpegJob({
            item,
            ...jobCfg,
            signal: abortCtrl.signal,
            onStage: (s) => { stageEl.textContent = s; },
            onProgress: (pct) => { fillEl.style.width = `${Math.max(10, pct)}%`; },
          });

          showToast(L(`Đã xuất ${res.name} (${formatBytes(res.size)})`, `Exported ${res.name} (${formatBytes(res.size)})`), 'success');
          if (typeof onDone === 'function') await onDone();
          close();
        } catch (err) {
          progWrap.style.display = 'none';
          if (err?.name !== 'AbortError') {
            showToast(err?.message || 'Media processing failed', 'error');
          }
          runBtn.disabled = false;
        } finally {
          abortCtrl = null;
        }
      });
    },
  });
}

// ==========================================================================
// 2. Multi-Clip Video Merger (`openVideoMergeSheet`)
// ==========================================================================

export function openVideoMergeSheet({ allItems = [], parentFolderId = null, onDone = null } = {}) {
  const videos = allItems.filter((it) => it && !it.trashed && it.type === 'file' && /^(mp4|mov|m4v|webm|mkv)$/i.test(getExtension(it.name)));
  if (videos.length < 2) {
    showToast(L('Cần ít nhất 2 tệp video trong kho để gộp', 'Need at least 2 videos in vault to merge'));
    return;
  }

  let selected = videos.slice(0, 2).map((v) => v.id);
  let abortCtrl = null;

  openSheet({
    title: L('Gộp nhiều Video thành 1 tệp MP4', 'Merge Videos into One MP4'),
    bodyHtml: `
      <p class="pdf-merge-hint">${escapeHtml(L(
        'Chọn các video cùng định dạng (MP4/MOV) và sắp xếp thứ tự. Gộp siêu nhanh bằng concat stream-copy (giữ nguyên chất lượng, nhẹ RAM).',
        'Select compatible videos (MP4/MOV) and order them. Fast stream-copy concatenation preserves original quality with minimal RAM.'
      ))}</p>
      <div class="form-group">
        <label class="form-label" for="vm-out-name">${escapeHtml(L('Tên video đầu ra', 'Output Filename'))}</label>
        <input id="vm-out-name" class="form-input" value="Merged-Video.mp4" />
      </div>
      <div class="pdf-merge-list" id="vm-list"></div>
      <div id="vm-progress-wrap" class="ai-progress-wrap" style="display:none;margin-top:10px;">
        <div class="ai-progress-head">
          <span id="vm-stage">…</span>
          <button type="button" class="pill-btn danger" id="vm-stop" style="height:26px;font-size:11.5px;">${escapeHtml(L('Hủy', 'Cancel'))}</button>
        </div>
        <div class="ai-progress-track"><div class="ai-progress-fill" id="vm-fill" style="width:8%;"></div></div>
      </div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" id="vm-cancel">${escapeHtml(t('cancel'))}</button>
      <button type="button" class="btn btn-primary" id="vm-run">${Icons.film(16)} ${escapeHtml(L('Gộp Video', 'Merge Videos'))}</button>
    `,
    onClose() {
      abortCtrl?.abort();
    },
    onMount(backdrop, close) {
      const listEl = backdrop.querySelector('#vm-list');
      const outNameEl = backdrop.querySelector('#vm-out-name');
      const progWrap = backdrop.querySelector('#vm-progress-wrap');
      const stageEl = backdrop.querySelector('#vm-stage');
      const fillEl = backdrop.querySelector('#vm-fill');
      const runBtn = backdrop.querySelector('#vm-run');

      const byId = new Map(videos.map((v) => [v.id, v]));

      const renderList = () => {
        const ordered = [
          ...selected.map((id) => byId.get(id)).filter(Boolean),
          ...videos.filter((v) => !selected.includes(v.id)),
        ];
        listEl.innerHTML = ordered.map((v) => {
          const pos = selected.indexOf(v.id);
          const checked = pos >= 0;
          return `
            <div class="pdf-merge-row ${checked ? 'checked' : ''}">
              <label class="pdf-merge-check-wrap">
                <input type="checkbox" data-vm-chk="${v.id}" ${checked ? 'checked' : ''} />
                <span class="pdf-merge-badge" style="background:rgba(147,51,234,0.14);color:#9333EA;">${checked ? `#${pos + 1}` : 'VID'}</span>
                <span class="pdf-merge-info">
                  <strong>${escapeHtml(v.name)}</strong>
                  <span>${escapeHtml(formatBytes(v.size))}</span>
                </span>
              </label>
              ${checked ? `
                <div class="pdf-merge-order">
                  <button type="button" class="mini-btn" data-vm-move="${v.id}:-1" ${pos === 0 ? 'disabled' : ''}>↑</button>
                  <button type="button" class="mini-btn" data-vm-move="${v.id}:1" ${pos === selected.length - 1 ? 'disabled' : ''}>↓</button>
                </div>
              ` : ''}
            </div>
          `;
        }).join('');

        listEl.querySelectorAll('[data-vm-chk]').forEach((chk) => {
          chk.addEventListener('change', () => {
            const id = chk.dataset.vmChk;
            if (chk.checked) {
              if (!selected.includes(id)) selected.push(id);
            } else {
              selected = selected.filter((x) => x !== id);
            }
            renderList();
          });
        });

        listEl.querySelectorAll('[data-vm-move]').forEach((btn) => {
          btn.addEventListener('click', () => {
            const [id, dirStr] = btn.dataset.vmMove.split(':');
            const dir = Number(dirStr);
            const i = selected.indexOf(id);
            const j = i + dir;
            if (i >= 0 && j >= 0 && j < selected.length) {
              [selected[i], selected[j]] = [selected[j], selected[i]];
              renderList();
            }
          });
        });
      };

      renderList();
      backdrop.querySelector('#vm-cancel').addEventListener('click', close);
      backdrop.querySelector('#vm-stop').addEventListener('click', () => abortCtrl?.abort());

      runBtn.addEventListener('click', async () => {
        if (selected.length < 2) {
          showToast(L('Hãy chọn ít nhất 2 video để gộp', 'Select at least 2 videos'), 'error');
          return;
        }
        const chosen = selected.map((id) => byId.get(id)).filter(Boolean);
        const totalBytes = chosen.reduce((sum, v) => sum + (v.size || 0), 0);
        const cap = isIOSDevice() ? IOS_MAX_BYTES : DESKTOP_MAX_BYTES;
        if (totalBytes > cap) {
          showToast(L(`Tổng dung lượng (${formatBytes(totalBytes)}) vượt mức an toàn ${formatBytes(cap)}`, `Total size (${formatBytes(totalBytes)}) exceeds safe cap ${formatBytes(cap)}`), 'error');
          return;
        }

        abortCtrl = new AbortController();
        runBtn.disabled = true;
        progWrap.style.display = '';
        fillEl.style.width = '8%';

        Thumbnails.setThumbQueuePaused(true);
        let ffmpeg = null;
        const writtenFiles = [];
        const onAbort = () => {
          try { ffmpeg?.terminate(); } catch {}
          ffmpeg = null;
        };
        abortCtrl.signal.addEventListener('abort', onAbort, { once: true });

        try {
          ffmpeg = await createSingleThreadFfmpeg({
            onStage: (s) => { stageEl.textContent = s; },
            onProgress: (p) => { fillEl.style.width = `${Math.max(15, p)}%`; },
          });
          if (abortCtrl.signal.aborted) throw new DOMException('Aborted', 'AbortError');

          const listLines = [];
          for (let i = 0; i < chosen.length; i++) {
            const v = chosen[i];
            stageEl.textContent = L(`Đang nạp clip ${i + 1}/${chosen.length}…`, `Staging clip ${i + 1}/${chosen.length}…`);
            const blob = await Storage.getBlob(v);
            if (!blob) throw new Error(L(`Không đọc được ${v.name}`, `Could not read ${v.name}`));
            const ext = getExtension(v.name) || 'mp4';
            const fname = `clip_${i}.${ext}`;
            await ffmpeg.writeFile(fname, new Uint8Array(await blob.arrayBuffer()));
            writtenFiles.push(fname);
            listLines.push(`file '${fname}'`);
          }

          const listTxt = listLines.join('\n') + '\n';
          await ffmpeg.writeFile('list.txt', new TextEncoder().encode(listTxt));
          writtenFiles.push('list.txt');

          stageEl.textContent = L('Đang gộp các đoạn video…', 'Concatenating video clips…');
          const code = await ffmpeg.exec(['-f', 'concat', '-safe', '0', '-i', 'list.txt', '-c', 'copy', '-movflags', '+faststart', 'merged.mp4']);
          writtenFiles.push('merged.mp4');
          if (abortCtrl.signal.aborted) throw new DOMException('Aborted', 'AbortError');
          if (code !== 0) {
            throw new Error(L('Các video khác độ phân giải/codec — hãy nén cùng chuẩn 720p MP4 trước khi gộp', 'Clips have mismatched codecs/resolutions — compress them to 720p MP4 first'));
          }

          const data = await ffmpeg.readFile('merged.mp4');
          const outBlob = new Blob([data.buffer ? data : new Uint8Array(data)], { type: 'video/mp4' });
          let finalName = String(outNameEl.value || 'Merged-Video.mp4').trim();
          if (!/\.mp4$/i.test(finalName)) finalName += '.mp4';

          await Storage.saveFileBlob({
            name: finalName,
            blob: outBlob,
            parentId: parentFolderId ?? chosen[0].parentId ?? null,
            mimeType: 'video/mp4',
          });

          showToast(L(`Đã gộp thành ${finalName} (${formatBytes(outBlob.size)})`, `Merged into ${finalName} (${formatBytes(outBlob.size)})`), 'success');
          if (typeof onDone === 'function') await onDone();
          close();
        } catch (err) {
          progWrap.style.display = 'none';
          if (err?.name !== 'AbortError') showToast(err?.message || 'Merge failed', 'error');
          runBtn.disabled = false;
        } finally {
          abortCtrl?.signal.removeEventListener('abort', onAbort);
          for (const f of writtenFiles) {
            try { await ffmpeg?.deleteFile(f); } catch {}
          }
          try { ffmpeg?.terminate(); } catch {}
          ffmpeg = null;
          abortCtrl = null;
          Thumbnails.setThumbQueuePaused(false);
        }
      });
    },
  });
}

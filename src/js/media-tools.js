// ==========================================================================
// FilesHelper — On-Device Media Tools (`ffmpeg.wasm` Single-Thread)
//
// Features:
//   - Extract audio from video -> M4A (instant stream-copy) or MP3 (128k)
//   - Trim short video clips (instant stream-copy `-c copy` for low RAM!)
//
// iOS Safari & GitHub Pages safety:
//   - Uses single-threaded `@ffmpeg/core@0.13.0` (NO SharedArrayBuffer / COOP).
//   - Loads WASM on-demand from CDN and caches offline via Workbox runtime route
//     `fh-wasm-models-v1` (never bloats the initial PWA precache).
//   - Explicitly deletes virtual FS files and calls `ffmpeg.terminate()` in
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
  const ua = navigator.userAgent || '';
  return /iPhone|iPad|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

function formatSec(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function parseTimeToSec(str) {
  const clean = String(str || '').trim();
  if (!clean) return 0;
  if (/^\d+(\.\d+)?$/.test(clean)) return Number(clean);
  const parts = clean.split(':').map(Number);
  if (parts.some((n) => !Number.isFinite(n) || n < 0)) return NaN;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return NaN;
}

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
      throw new Error(L('FFmpeg không xử lý được định dạng codec này (thử đổi định dạng đầu ra)', 'FFmpeg could not process this codec (try another output format)'));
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
    // Always terminate to free 100% of WASM heap on iOS Safari
    try { ffmpeg?.terminate(); } catch {}
    ffmpeg = null;
    Thumbnails.setThumbQueuePaused(false);
  }
}

/**
 * Open Media Studio sheet for a video file:
 *   Tab 1: Extract Audio (M4A instant stream-copy / MP3 128kbps)
 *   Tab 2: Trim Video (fast stream-copy `-c copy`, low RAM)
 */
export function openMediaToolsSheet(item, { onDone = null } = {}) {
  if (!item || item.type !== 'file') return;
  let abortCtrl = null;
  let mode = 'audio'; // 'audio' | 'trim'
  let durationSec = Thumbnails.getCachedThumbSync(item)?.duration || 0;
  let previewUrl = null;

  const isLargeIos = isIOSDevice() && (item.size || 0) > IOS_WARN_BYTES;

  openSheet({
    title: L('Công cụ Media (FFmpeg)', 'Media Tools (FFmpeg)'),
    bodyHtml: `
      <div class="media-preview-head">
        <video id="mt-video" class="media-mini-video" playsinline webkit-playsinline controls preload="metadata"></video>
        <div class="media-file-meta">
          <strong>${escapeHtml(item.name)}</strong>
          <span id="mt-meta-sub">${escapeHtml(formatBytes(item.size))}${durationSec ? ` • ${formatSec(durationSec)}` : ''}</span>
        </div>
      </div>

      ${isLargeIos ? `
        <div class="info-callout" style="margin-bottom:10px;">
          ${escapeHtml(L('Tệp video khá lớn trên iOS — khuyến nghị dùng chế độ M4A (copy) hoặc Cắt nhanh để không tràn bộ nhớ Safari.', 'Large video on iOS — use M4A (copy) or fast Trim to avoid Safari memory pressure.'))}
        </div>
      ` : ''}

      <div class="segmented" style="margin-bottom:12px;">
        <button type="button" class="segmented-btn active" data-mt-mode="audio">${escapeHtml(L('Tách âm thanh', 'Extract Audio'))}</button>
        <button type="button" class="segmented-btn" data-mt-mode="trim">${escapeHtml(L('Cắt video ngắn', 'Trim Video'))}</button>
      </div>

      <div id="mt-panel-audio">
        <div class="form-group">
          <label class="form-label" for="mt-audio-fmt">${escapeHtml(L('Định dạng âm thanh đầu ra', 'Output Audio Format'))}</label>
          <select id="mt-audio-fmt" class="form-input">
            <option value="m4a" selected>${escapeHtml(L('M4A / AAC (Tách siêu nhanh, giữ nguyên chất lượng, nhẹ RAM)', 'M4A / AAC (Instant stream-copy, ultra-low RAM)'))}</option>
            <option value="mp3">${escapeHtml(L('MP3 128 kbps (Tương thích mọi máy & sửa được ID3)', 'MP3 128 kbps (Universal & supports ID3 tags)'))}</option>
          </select>
        </div>
      </div>

      <div id="mt-panel-trim" style="display:none;">
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <div class="form-group">
            <label class="form-label" for="mt-start">${escapeHtml(L('Bắt đầu (mm:ss)', 'Start (mm:ss)'))}</label>
            <div style="display:flex;gap:6px;">
              <input id="mt-start" class="form-input" value="00:00" />
              <button type="button" class="mini-btn" id="mt-mark-start" title="${escapeHtml(L('Lấy vị trí đang phát', 'Use current time'))}">⏱</button>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label" for="mt-end">${escapeHtml(L('Kết thúc (mm:ss)', 'End (mm:ss)'))}</label>
            <div style="display:flex;gap:6px;">
              <input id="mt-end" class="form-input" value="${formatSec(Math.min(durationSec || 30, 30))}" />
              <button type="button" class="mini-btn" id="mt-mark-end" title="${escapeHtml(L('Lấy vị trí đang phát', 'Use current time'))}">⏱</button>
            </div>
          </div>
        </div>
        <p class="ai-meta-empty">${escapeHtml(L('Chế độ cắt nhanh (-c copy) không mã hóa lại nên chạy tức thì và an toàn bộ nhớ trên iPhone.', 'Fast trim (-c copy) avoids re-encoding for near-instant speed and iPhone memory safety.'))}</p>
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
      <button type="button" class="btn btn-primary" id="mt-run">${Icons.scissors(16)} ${escapeHtml(L('Bắt đầu xử lý', 'Start Processing'))}</button>
    `,
    onClose() {
      abortCtrl?.abort();
      if (previewUrl) {
        URL.revokeObjectURL(previewUrl);
        previewUrl = null;
      }
    },
    async onMount(backdrop, close) {
      const videoEl = backdrop.querySelector('#mt-video');
      const subEl = backdrop.querySelector('#mt-meta-sub');
      const panelAudio = backdrop.querySelector('#mt-panel-audio');
      const panelTrim = backdrop.querySelector('#mt-panel-trim');
      const startInput = backdrop.querySelector('#mt-start');
      const endInput = backdrop.querySelector('#mt-end');
      const progWrap = backdrop.querySelector('#mt-progress-wrap');
      const stageEl = backdrop.querySelector('#mt-stage');
      const fillEl = backdrop.querySelector('#mt-fill');
      const runBtn = backdrop.querySelector('#mt-run');

      backdrop.querySelector('#mt-cancel').addEventListener('click', close);
      backdrop.querySelector('#mt-stop').addEventListener('click', () => abortCtrl?.abort());

      // Load local video preview so user can scrub and mark start/end timestamps
      try {
        const blob = await Storage.getBlob(item);
        if (blob && videoEl.isConnected) {
          previewUrl = URL.createObjectURL(blob);
          videoEl.src = previewUrl;
          videoEl.addEventListener('loadedmetadata', () => {
            if (Number.isFinite(videoEl.duration) && videoEl.duration > 0) {
              durationSec = videoEl.duration;
              subEl.textContent = `${formatBytes(item.size)} • ${formatSec(durationSec)}`;
              endInput.value = formatSec(Math.min(durationSec, 30));
            }
          }, { once: true });
        }
      } catch {}

      backdrop.querySelectorAll('[data-mt-mode]').forEach((btn) => {
        btn.addEventListener('click', () => {
          mode = btn.dataset.mtMode;
          backdrop.querySelectorAll('[data-mt-mode]').forEach((b) => b.classList.toggle('active', b === btn));
          panelAudio.style.display = mode === 'audio' ? '' : 'none';
          panelTrim.style.display = mode === 'trim' ? '' : 'none';
        });
      });

      backdrop.querySelector('#mt-mark-start').addEventListener('click', () => {
        startInput.value = formatSec(videoEl.currentTime || 0);
      });
      backdrop.querySelector('#mt-mark-end').addEventListener('click', () => {
        endInput.value = formatSec(videoEl.currentTime || durationSec || 0);
      });

      runBtn.addEventListener('click', async () => {
        try { videoEl.pause(); } catch {}
        abortCtrl = new AbortController();
        runBtn.disabled = true;
        progWrap.style.display = '';
        fillEl.style.width = '8%';

        try {
          let jobCfg;
          if (mode === 'audio') {
            const fmt = backdrop.querySelector('#mt-audio-fmt').value;
            if (fmt === 'mp3') {
              jobCfg = {
                outputExt: 'mp3',
                outputMime: 'audio/mpeg',
                outputSuffix: '-audio',
                argsBuilder: (inF, outF) => ['-i', inF, '-vn', '-c:a', 'libmp3lame', '-b:a', '128k', outF],
              };
            } else {
              jobCfg = {
                outputExt: 'm4a',
                outputMime: 'audio/mp4',
                outputSuffix: '-audio',
                argsBuilder: (inF, outF) => ['-i', inF, '-vn', '-c:a', 'copy', outF],
              };
            }
          } else {
            const startS = parseTimeToSec(startInput.value);
            const endS = parseTimeToSec(endInput.value);
            if (!Number.isFinite(startS) || !Number.isFinite(endS) || endS <= startS) {
              throw new Error(L('Thời gian kết thúc phải lớn hơn thời gian bắt đầu', 'End time must be greater than start time'));
            }
            const span = (endS - startS).toFixed(2);
            jobCfg = {
              outputExt: 'mp4',
              outputMime: 'video/mp4',
              outputSuffix: `-clip-${Math.floor(startS)}s-${Math.floor(endS)}s`,
              argsBuilder: (inF, outF) => ['-ss', String(startS), '-i', inF, '-t', span, '-c', 'copy', '-movflags', '+faststart', outF],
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

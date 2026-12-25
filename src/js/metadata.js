// ==========================================================================
// FilesHelper — EXIF / GPS Reader & Audio ID3 Tag Reader / Editor
//
// - EXIF: lazy-loads `exifr` lite bundle; reads only the first 128 KB for JPEG/PNG
//   so huge 48MP photos use near-zero RAM.
// - ID3 Reader: pure-JS zero-dependency ID3v2.3/v2.4 + ID3v1 parser (reads only
//   the header/trailer slices, never loads huge MP3s into RAM just to view tags).
// - ID3 Writer: lazy-loads `browser-id3-writer` and strips existing ID3v2 headers
//   cleanly before writing updated tags back to storage.
// ==========================================================================

import { getLang, escapeHtml, getExtension, t } from './i18n.js';
import { Icons } from './icons.js';
import * as Storage from './storage.js';
import { openSheet, showToast } from './ui.js';

const L = (vi, en) => (getLang() === 'vi' ? vi : en);

// ==========================================================================
// 1. Image EXIF & GPS Reader (Lazy `exifr`)
// ==========================================================================

let exifrPromise = null;
function loadExifr() {
  if (!exifrPromise) exifrPromise = import('exifr/dist/lite.esm.mjs').then((m) => m.default || m);
  return exifrPromise;
}

function formatExposure(val) {
  if (!Number.isFinite(val) || val <= 0) return '';
  if (val >= 1) return `${val.toFixed(1)}s`;
  return `1/${Math.round(1 / val)}s`;
}

export async function readImageExif(blob, filename = '') {
  if (!blob) return null;
  const ext = getExtension(filename);
  // Skip SVG / GIF which carry no standard camera EXIF
  if (ext === 'svg' || ext === 'gif') return null;
  try {
    const exifr = await loadExifr();
    // For JPEG/PNG/WebP/TIFF, reading the first 192KB avoids loading huge images into RAM
    const sample = (ext === 'heic' || ext === 'heif' || blob.size <= 256 * 1024)
      ? blob
      : blob.slice(0, 192 * 1024);

    const parsed = await exifr.parse(sample, {
      tiff: true,
      exif: true,
      gps: true,
      ifd0: true,
      jfif: false,
      xmp: false,
      icc: false,
      iptc: false,
    });
    if (!parsed || typeof parsed !== 'object') return null;

    const lat = Number.isFinite(parsed.latitude) ? parsed.latitude : null;
    const lng = Number.isFinite(parsed.longitude) ? parsed.longitude : null;
    const make = String(parsed.Make || '').trim();
    const model = String(parsed.Model || '').trim();
    const camera = model && make && !model.toLowerCase().startsWith(make.toLowerCase())
      ? `${make} ${model}`
      : (model || make);

    const out = {
      camera,
      lens: String(parsed.LensModel || '').trim(),
      dateTaken: parsed.DateTimeOriginal || parsed.CreateDate || parsed.ModifyDate || null,
      fNumber: Number.isFinite(parsed.FNumber) ? `f/${Number(parsed.FNumber.toFixed(1))}` : '',
      exposure: formatExposure(parsed.ExposureTime),
      iso: Number.isFinite(parsed.ISO) ? `ISO ${parsed.ISO}` : '',
      focalLength: Number.isFinite(parsed.FocalLength) ? `${Math.round(parsed.FocalLength)}mm` : '',
      software: String(parsed.Software || '').trim(),
      gps: lat !== null && lng !== null ? { lat, lng } : null,
    };

    const hasAny = Boolean(
      out.camera || out.lens || out.dateTaken || out.fNumber ||
      out.exposure || out.iso || out.focalLength || out.gps
    );
    return hasAny ? out : null;
  } catch {
    return null;
  }
}

export function renderExifSectionHtml(exif) {
  if (!exif) return '';
  const specs = [exif.focalLength, exif.fNumber, exif.exposure, exif.iso].filter(Boolean).join(' · ');
  const dateStr = exif.dateTaken instanceof Date
    ? exif.dateTaken.toLocaleString()
    : (exif.dateTaken ? String(exif.dateTaken) : '');
  const mapUrl = exif.gps
    ? `https://maps.apple.com/?ll=${exif.gps.lat.toFixed(6)},${exif.gps.lng.toFixed(6)}&q=${encodeURIComponent('Photo Location')}`
    : '';

  return `
    <div class="meta-section-card">
      <div class="meta-section-head">
        <span>${Icons.image(15)} ${escapeHtml(L('Thông số ảnh (EXIF / GPS)', 'Photo Metadata (EXIF / GPS)'))}</span>
      </div>
      <div class="meta-grid">
        ${exif.camera ? `<div class="meta-box" style="grid-column:1 / -1;"><div class="meta-k">${escapeHtml(L('Thiết bị / Máy ảnh', 'Camera'))}</div><div class="meta-v">${escapeHtml(exif.camera)}</div></div>` : ''}
        ${exif.lens ? `<div class="meta-box" style="grid-column:1 / -1;"><div class="meta-k">${escapeHtml(L('Ống kính', 'Lens'))}</div><div class="meta-v">${escapeHtml(exif.lens)}</div></div>` : ''}
        ${specs ? `<div class="meta-box" style="grid-column:1 / -1;"><div class="meta-k">${escapeHtml(L('Thông số chụp', 'Exposure'))}</div><div class="meta-v">${escapeHtml(specs)}</div></div>` : ''}
        ${dateStr ? `<div class="meta-box" style="grid-column:1 / -1;"><div class="meta-k">${escapeHtml(L('Ngày chụp', 'Date Taken'))}</div><div class="meta-v">${escapeHtml(dateStr)}</div></div>` : ''}
        ${exif.gps ? `
          <div class="meta-box" style="grid-column:1 / -1;">
            <div class="meta-k">${escapeHtml(L('Tọa độ GPS', 'GPS Coordinates'))}</div>
            <div class="meta-v" style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <span class="mono" style="font-size:12px;">${exif.gps.lat.toFixed(5)}, ${exif.gps.lng.toFixed(5)}</span>
              <a class="pill-btn subtle" href="${mapUrl}" target="_blank" rel="noopener noreferrer" style="height:26px;font-size:11.5px;text-decoration:none;">
                ${Icons.mapPin(13)} ${escapeHtml(L('Xem bản đồ', 'Open Map'))}
              </a>
            </div>
          </div>
        ` : ''}
      </div>
    </div>
  `;
}

// ==========================================================================
// 2. Zero-Dependency Audio ID3v2 / ID3v1 Reader
// ==========================================================================

function decodeId3Text(bytes, encoding) {
  if (!bytes || bytes.length === 0) return '';
  try {
    let raw = bytes;
    // Strip trailing null terminators
    if (encoding === 1 || encoding === 2) {
      while (raw.length >= 2 && raw[raw.length - 1] === 0 && raw[raw.length - 2] === 0) {
        raw = raw.subarray(0, raw.length - 2);
      }
      if (encoding === 1 && raw.length >= 2) {
        const bomLE = raw[0] === 0xFF && raw[1] === 0xFE;
        const bomBE = raw[0] === 0xFE && raw[1] === 0xFF;
        const enc = bomBE ? 'utf-16be' : 'utf-16le';
        const body = (bomLE || bomBE) ? raw.subarray(2) : raw;
        return new TextDecoder(enc).decode(body).replace(/\0/g, '').trim();
      }
      return new TextDecoder('utf-16be').decode(raw).replace(/\0/g, '').trim();
    }
    while (raw.length > 0 && raw[raw.length - 1] === 0) {
      raw = raw.subarray(0, raw.length - 1);
    }
    if (encoding === 3) {
      return new TextDecoder('utf-8').decode(raw).replace(/\0/g, '').trim();
    }
    return new TextDecoder('iso-8859-1').decode(raw).replace(/\0/g, '').trim();
  } catch {
    return '';
  }
}

function readSynchsafe(b, off) {
  return ((b[off] & 0x7F) << 21) | ((b[off + 1] & 0x7F) << 14) | ((b[off + 2] & 0x7F) << 7) | (b[off + 3] & 0x7F);
}

function readUint32BE(b, off) {
  return ((b[off] << 24) | (b[off + 1] << 16) | (b[off + 2] << 8) | b[off + 3]) >>> 0;
}

export function getId3v2TotalSize(bytes) {
  if (!bytes || bytes.length < 10) return 0;
  if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return 0; // "ID3"
  const flags = bytes[5];
  const hasFooter = (flags & 0x10) !== 0;
  return 10 + readSynchsafe(bytes, 6) + (hasFooter ? 10 : 0);
}

export async function readAudioId3(blob) {
  if (!blob || blob.size < 16) return null;
  const tags = { title: '', artist: '', album: '', year: '', track: '', genre: '', hasId3: false };

  try {
    const head10 = new Uint8Array(await blob.slice(0, 10).arrayBuffer());
    const id3Size = getId3v2TotalSize(head10);

    if (id3Size >= 10) {
      tags.hasId3 = true;
      const majorVer = head10[3];
      const readLen = Math.min(id3Size, blob.size, 512 * 1024);
      const buf = new Uint8Array(await blob.slice(0, readLen).arrayBuffer());
      let pos = 10;

      // Skip extended header if present
      if ((head10[5] & 0x40) !== 0 && pos + 4 <= buf.length) {
        const extSize = majorVer === 4 ? readSynchsafe(buf, pos) : readUint32BE(buf, pos);
        pos += majorVer === 4 ? extSize : (4 + extSize);
      }

      while (pos + 10 <= buf.length) {
        if (buf[pos] === 0) break; // Padding reached
        const frameId = String.fromCharCode(buf[pos], buf[pos + 1], buf[pos + 2], buf[pos + 3]);
        if (!/^[A-Z0-9]{4}$/.test(frameId)) break;
        const frameSize = majorVer === 4 ? readSynchsafe(buf, pos + 4) : readUint32BE(buf, pos + 4);
        pos += 10;
        if (frameSize <= 0 || pos + frameSize > buf.length) break;

        if (['TIT2', 'TPE1', 'TALB', 'TYER', 'TDRC', 'TRCK', 'TCON'].includes(frameId)) {
          const enc = buf[pos];
          const val = decodeId3Text(buf.subarray(pos + 1, pos + frameSize), enc);
          if (frameId === 'TIT2') tags.title = val;
          else if (frameId === 'TPE1') tags.artist = val;
          else if (frameId === 'TALB') tags.album = val;
          else if (frameId === 'TYER' || frameId === 'TDRC') tags.year = val.slice(0, 4);
          else if (frameId === 'TRCK') tags.track = val;
          else if (frameId === 'TCON') tags.genre = val.replace(/^\(\d+\)/, '').trim();
        }
        pos += frameSize;
      }
    }

    // Fallback to ID3v1 (last 128 bytes) if ID3v2 was missing/empty
    if (!tags.title && !tags.artist && blob.size >= 128) {
      const tail = new Uint8Array(await blob.slice(blob.size - 128).arrayBuffer());
      if (tail[0] === 0x54 && tail[1] === 0x41 && tail[2] === 0x47) { // "TAG"
        tags.hasId3 = true;
        const d = (s, e) => new TextDecoder('iso-8859-1').decode(tail.subarray(s, e)).replace(/\0/g, '').trim();
        tags.title = d(3, 33);
        tags.artist = d(33, 63);
        tags.album = d(63, 93);
        tags.year = d(93, 97);
      }
    }
  } catch {
    return null;
  }

  return tags;
}

// ==========================================================================
// 3. MP3 ID3v2.3 Tag Writer & Editor Sheet (`browser-id3-writer`)
// ==========================================================================

export async function writeAudioId3(item, tags) {
  const blob = await Storage.getBlob(item);
  if (!blob) throw new Error('Audio blob missing');
  if (blob.size > 100 * 1024 * 1024) {
    throw new Error(L('Tệp âm thanh vượt quá 100 MB (giới hạn an toàn bộ nhớ)', 'Audio file exceeds 100 MB safety limit'));
  }

  const mod = await import('browser-id3-writer');
  const ID3Writer = mod.ID3Writer || mod.default?.ID3Writer || mod.default;

  const rawBuf = await blob.arrayBuffer();
  const bytes = new Uint8Array(rawBuf);
  const oldTagSize = getId3v2TotalSize(bytes);
  const audioPayload = oldTagSize > 0 && oldTagSize < bytes.length
    ? rawBuf.slice(oldTagSize)
    : rawBuf;

  const writer = new ID3Writer(audioPayload);
  if (tags.title?.trim()) writer.setFrame('TIT2', tags.title.trim());
  if (tags.artist?.trim()) writer.setFrame('TPE1', tags.artist.split(/[,;]/).map((s) => s.trim()).filter(Boolean));
  if (tags.album?.trim()) writer.setFrame('TALB', tags.album.trim());
  if (tags.year?.trim() && /^\d{4}$/.test(tags.year.trim())) writer.setFrame('TYER', Number(tags.year.trim()));
  if (tags.track?.trim()) writer.setFrame('TRCK', tags.track.trim());
  if (tags.genre?.trim()) writer.setFrame('TCON', [tags.genre.trim()]);
  writer.addTag();

  const outBlob = writer.getBlob();
  await Storage.updateFileContent(item.id, outBlob);
  return outBlob;
}

export function renderId3SectionHtml(id3, isMp3) {
  if (!id3) return '';
  const hasValues = Boolean(id3.title || id3.artist || id3.album || id3.year || id3.genre);
  return `
    <div class="meta-section-card">
      <div class="meta-section-head">
        <span>${Icons.audio(15)} ${escapeHtml(L('Thẻ bài hát (ID3 Tags)', 'Audio Tags (ID3)'))}</span>
        ${isMp3 ? `<button type="button" class="pill-btn solid" id="btn-edit-id3" style="height:26px;font-size:11.5px;">${Icons.edit(12)} ${escapeHtml(L('Sửa ID3', 'Edit ID3'))}</button>` : ''}
      </div>
      ${hasValues ? `
        <div class="meta-grid">
          ${id3.title ? `<div class="meta-box" style="grid-column:1 / -1;"><div class="meta-k">${escapeHtml(L('Tên bài hát', 'Title'))}</div><div class="meta-v">${escapeHtml(id3.title)}</div></div>` : ''}
          ${id3.artist ? `<div class="meta-box"><div class="meta-k">${escapeHtml(L('Nghệ sĩ', 'Artist'))}</div><div class="meta-v">${escapeHtml(id3.artist)}</div></div>` : ''}
          ${id3.album ? `<div class="meta-box"><div class="meta-k">Album</div><div class="meta-v">${escapeHtml(id3.album)}</div></div>` : ''}
          ${id3.year ? `<div class="meta-box"><div class="meta-k">${escapeHtml(L('Năm', 'Year'))}</div><div class="meta-v">${escapeHtml(id3.year)}</div></div>` : ''}
          ${id3.genre ? `<div class="meta-box"><div class="meta-k">${escapeHtml(L('Thể loại', 'Genre'))}</div><div class="meta-v">${escapeHtml(id3.genre)}</div></div>` : ''}
        </div>
      ` : `<p class="ai-meta-empty">${escapeHtml(L('Chưa có thẻ ID3. Bấm "Sửa ID3" để gắn tên bài hát, nghệ sĩ và album.', 'No ID3 tags yet. Tap "Edit ID3" to add title, artist, and album.'))}</p>`}
    </div>
  `;
}

export function openId3EditorSheet(item, currentId3 = {}, onSaved = null) {
  openSheet({
    title: L('Sửa thẻ ID3 (MP3)', 'Edit ID3 Tags (MP3)'),
    bodyHtml: `
      <div class="form-group"><label class="form-label" for="id3-title">${escapeHtml(L('Tên bài hát (Title)', 'Title'))}</label><input id="id3-title" class="form-input" value="${escapeHtml(currentId3.title || '')}" /></div>
      <div class="form-group"><label class="form-label" for="id3-artist">${escapeHtml(L('Nghệ sĩ (Artist)', 'Artist'))}</label><input id="id3-artist" class="form-input" value="${escapeHtml(currentId3.artist || '')}" /></div>
      <div class="form-group"><label class="form-label" for="id3-album">Album</label><input id="id3-album" class="form-input" value="${escapeHtml(currentId3.album || '')}" /></div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
        <div class="form-group"><label class="form-label" for="id3-year">${escapeHtml(L('Năm', 'Year'))}</label><input id="id3-year" class="form-input" inputmode="numeric" maxlength="4" value="${escapeHtml(currentId3.year || '')}" /></div>
        <div class="form-group"><label class="form-label" for="id3-track">${escapeHtml(L('Số bài (Track)', 'Track'))}</label><input id="id3-track" class="form-input" value="${escapeHtml(currentId3.track || '')}" /></div>
      </div>
      <div class="form-group"><label class="form-label" for="id3-genre">${escapeHtml(L('Thể loại (Genre)', 'Genre'))}</label><input id="id3-genre" class="form-input" value="${escapeHtml(currentId3.genre || '')}" /></div>
    `,
    footerHtml: `
      <button type="button" class="btn btn-secondary" id="id3-cancel">${escapeHtml(t('cancel'))}</button>
      <button type="button" class="btn btn-primary" id="id3-save">${escapeHtml(t('save'))}</button>
    `,
    onMount(backdrop, close) {
      backdrop.querySelector('#id3-cancel').addEventListener('click', close);
      const saveBtn = backdrop.querySelector('#id3-save');
      saveBtn.addEventListener('click', async () => {
        saveBtn.disabled = true;
        saveBtn.textContent = L('Đang ghi…', 'Saving…');
        try {
          await writeAudioId3(item, {
            title: backdrop.querySelector('#id3-title').value,
            artist: backdrop.querySelector('#id3-artist').value,
            album: backdrop.querySelector('#id3-album').value,
            year: backdrop.querySelector('#id3-year').value,
            track: backdrop.querySelector('#id3-track').value,
            genre: backdrop.querySelector('#id3-genre').value,
          });
          showToast(L('Đã cập nhật thẻ ID3 thành công', 'ID3 tags updated'), 'success');
          if (typeof onSaved === 'function') await onSaved();
          close();
        } catch (err) {
          showToast(err?.message || 'ID3 write failed', 'error');
          saveBtn.disabled = false;
          saveBtn.textContent = t('save');
        }
      });
    },
  });
}

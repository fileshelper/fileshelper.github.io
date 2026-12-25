// ==========================================================================
// FilesHelper — Crisp SF-Symbols-Inspired Inline SVG Icons
// ==========================================================================

const svg = (paths, size = 20, extra = '') =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ${extra}>${paths}</svg>`;

export const Icons = {
  folder: (s = 22) => svg(`<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h4.2c.7 0 1.35.33 1.77.9l1.06 1.42c.28.38.72.6 1.19.6H18.5A2.5 2.5 0 0 1 21 10.4v7.1a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-10Z" fill="currentColor" fill-opacity="0.16"/>`, s),
  folderPlus: (s = 20) => svg(`<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h4.2l2 2.5h6.8A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-10Z"/><path d="M12 11.5v5"/><path d="M9.5 14h5"/>`, s),
  file: (s = 22) => svg(`<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>`, s),
  image: (s = 22) => svg(`<rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="m21 16-4.5-4.5a1.6 1.6 0 0 0-2.3 0L6 19.7"/>`, s),
  video: (s = 22) => svg(`<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="m10 9.5 5 2.5-5 2.5v-5Z" fill="currentColor"/>`, s),
  audio: (s = 22) => svg(`<path d="M9 18V6l11-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="16" r="2.5"/>`, s),
  pdf: (s = 22) => svg(`<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M8.5 14h7"/><path d="M8.5 17.5h4.5"/>`, s),
  archive: (s = 22) => svg(`<rect x="4" y="4" width="16" height="16" rx="2.5"/><path d="M12 4v16"/><path d="M10 8h4"/><path d="M10 12h4"/><path d="M10 16h4"/>`, s),
  code: (s = 22) => svg(`<path d="m8.5 8-4 4 4 4"/><path d="m15.5 8 4 4-4 4"/><path d="m13.5 6-3 12"/>`, s),
  doc: (s = 22) => svg(`<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M8.5 12.5h7"/><path d="M8.5 16h7"/>`, s),

  clock: (s = 22) => svg(`<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>`, s),
  wrench: (s = 22) => svg(`<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.1-3.1a5.5 5.5 0 0 1-7.4 7.4L7.2 19.8a2.1 2.1 0 0 1-3-3l6.2-6.2a5.5 5.5 0 0 1 7.4-7.4l-3.1 3.1Z"/>`, s),
  sliders: (s = 22) => svg(`<path d="M4 7h16"/><circle cx="9" cy="7" r="2" fill="var(--bg-canvas)"/><path d="M4 12h16"/><circle cx="15" cy="12" r="2" fill="var(--bg-canvas)"/><path d="M4 17h16"/><circle cx="10" cy="17" r="2" fill="var(--bg-canvas)"/>`, s),
  search: (s = 18) => svg(`<circle cx="11" cy="11" r="7"/><path d="m20 20-3.8-3.8"/>`, s),
  plus: (s = 20) => svg(`<path d="M12 5v14"/><path d="M5 12h14"/>`, s),
  upload: (s = 20) => svg(`<path d="M12 15V4"/><path d="m7.5 8.5 4.5-4.5 4.5 4.5"/><path d="M4 16.5v1.5A2 2 0 0 0 6 20h12a2 2 0 0 0 2-2v-1.5"/>`, s),
  download: (s = 20) => svg(`<path d="M12 4v11"/><path d="m7.5 10.5 4.5 4.5 4.5-4.5"/><path d="M4 16.5v1.5A2 2 0 0 0 6 20h12a2 2 0 0 0 2-2v-1.5"/>`, s),
  share: (s = 20) => svg(`<path d="M12 15V3.5"/><path d="m8 7.5 4-4 4 4"/><path d="M5 12v6.5A2 2 0 0 0 7 20.5h10a2 2 0 0 0 2-2V12"/>`, s),
  more: (s = 20) => svg(`<circle cx="6" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.5" fill="currentColor" stroke="none"/>`, s),
  chevronLeft: (s = 20) => svg(`<path d="m15 18-6-6 6-6"/>`, s),
  chevronRight: (s = 16) => svg(`<path d="m9 18 6-6-6-6"/>`, s),
  check: (s = 14) => svg(`<path d="m5 12.5 4.2 4.2L19 7"/>`, s),
  close: (s = 18) => svg(`<path d="M18 6 6 18"/><path d="m6 6 12 12"/>`, s),
  list: (s = 17) => svg(`<path d="M8 6h12"/><path d="M8 12h12"/><path d="M8 18h12"/><circle cx="4" cy="6" r="1" fill="currentColor"/><circle cx="4" cy="12" r="1" fill="currentColor"/><circle cx="4" cy="18" r="1" fill="currentColor"/>`, s),
  grid: (s = 17) => svg(`<rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/>`, s),
  grid3: (s = 17) => svg(`<rect x="3" y="3" width="4.8" height="4.8" rx="1"/><rect x="9.6" y="3" width="4.8" height="4.8" rx="1"/><rect x="16.2" y="3" width="4.8" height="4.8" rx="1"/><rect x="3" y="9.6" width="4.8" height="4.8" rx="1"/><rect x="9.6" y="9.6" width="4.8" height="4.8" rx="1"/><rect x="16.2" y="9.6" width="4.8" height="4.8" rx="1"/><rect x="3" y="16.2" width="4.8" height="4.8" rx="1"/><rect x="9.6" y="16.2" width="4.8" height="4.8" rx="1"/><rect x="16.2" y="16.2" width="4.8" height="4.8" rx="1"/>`, s),
  playFill: (s = 12) => `<svg width="${s}" height="${s}" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M7.5 5.25a1 1 0 0 1 1.52-.85l10.5 6.75a1 1 0 0 1 0 1.7l-10.5 6.75a1 1 0 0 1-1.52-.85V5.25Z"/></svg>`,
  sort: (s = 16) => svg(`<path d="M4 7h12"/><path d="M4 12h9"/><path d="M4 17h6"/><path d="m17 14 2.5 2.5L22 14"/><path d="M19.5 7v9.5"/>`, s),
  star: (s = 18, filled = false) => svg(`<path d="m12 3.5 2.7 5.5 6.1.9-4.4 4.3 1 6-5.4-2.8L6.6 20.2l1-6-4.4-4.3 6.1-.9L12 3.5Z" ${filled ? 'fill="currentColor"' : ''}/>`, s),
  tag: (s = 18) => svg(`<path d="M12.6 3H5a2 2 0 0 0-2 2v7.6a2 2 0 0 0 .59 1.41l7.4 7.4a2 2 0 0 0 2.83 0l6.6-6.6a2 2 0 0 0 0-2.83l-7.4-7.4A2 2 0 0 0 12.6 3Z"/><circle cx="7.5" cy="7.5" r="1.2" fill="currentColor"/>`, s),
  edit: (s = 18) => svg(`<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>`, s),
  move: (s = 18) => svg(`<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h4l2 2.5h7A2.5 2.5 0 0 1 21 10v7.5a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5v-10Z"/><path d="M9.5 14h5"/><path d="m12.5 11.5 2.5 2.5-2.5 2.5"/>`, s),
  copy: (s = 18) => svg(`<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>`, s),
  trash: (s = 18) => svg(`<path d="M4 7h16"/><path d="M9.5 7V4.5A1.5 1.5 0 0 1 11 3h2a1.5 1.5 0 0 1 1.5 1.5V7"/><path d="M6.5 7l.8 12.2A2 2 0 0 0 9.3 21h5.4a2 2 0 0 0 2-1.8L17.5 7"/>`, s),
  restore: (s = 18) => svg(`<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>`, s),
  info: (s = 18) => svg(`<circle cx="12" cy="12" r="9"/><path d="M12 16v-4"/><circle cx="12" cy="8.2" r="0.8" fill="currentColor" stroke="none"/>`, s),
  sparkles: (s = 20) => svg(`<path d="m12 3 1.7 4.7L18.5 9.5l-4.8 1.8L12 16l-1.7-4.7-4.8-1.8 4.8-1.8L12 3Z"/><path d="M19 15.5 19.9 18l2.5.9-2.5.9-.9 2.5-.9-2.5-2.5-.9 2.5-.9.9-2.5Z"/>`, s),
  globe: (s = 18) => svg(`<circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8"/><path d="M3.6 15h16.8"/><path d="M12 3a13 13 0 0 1 0 18"/><path d="M12 3a13 13 0 0 0 0 18"/>`, s),
  phone: (s = 18) => svg(`<rect x="6.5" y="2.5" width="11" height="19" rx="2.5"/><path d="M10.5 5.5h3"/><circle cx="12" cy="18.2" r="0.8" fill="currentColor" stroke="none"/>`, s),
  eye: (s = 18) => svg(`<path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="2.8"/>`, s),
  notePlus: (s = 20) => svg(`<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/><path d="M12 11.5v5"/><path d="M9.5 14h5"/>`, s),
  layers: (s = 20) => svg(`<path d="m12 3 9 4.5-9 4.5-9-4.5L12 3Z"/><path d="m3 12 9 4.5 9-4.5"/><path d="m3 16.5 9 4.5 9-4.5"/>`, s),
  shield: (s = 18) => svg(`<path d="M12 3 5 6v6c0 4.6 3 7.8 7 9 4-1.2 7-4.4 7-9V6l-7-3Z"/>`, s),
  lock: (s = 18) => svg(`<rect x="4.5" y="10.5" width="15" height="10" rx="2.5"/><path d="M8 10.5V7.5a4 4 0 0 1 8 0v3"/><circle cx="12" cy="15.5" r="1.2" fill="currentColor" stroke="none"/>`, s),
  faceId: (s = 22) => svg(`<path d="M4 8V6.5A2.5 2.5 0 0 1 6.5 4H8"/><path d="M16 4h1.5A2.5 2.5 0 0 1 20 6.5V8"/><path d="M20 16v1.5a2.5 2.5 0 0 1-2.5 2.5H16"/><path d="M8 20H6.5A2.5 2.5 0 0 1 4 17.5V16"/><path d="M9 9.5v1"/><path d="M15 9.5v1"/><path d="M12 9.5V13h-1"/><path d="M9.2 15.6a4 4 0 0 0 5.6 0"/>`, s),
  backspace: (s = 22) => svg(`<path d="M9 5h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9l-6-7 6-7Z"/><path d="m12.5 9.5 5 5"/><path d="m17.5 9.5-5 5"/>`, s),
  qr: (s = 20) => svg(`<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><path d="M14 14h3v3h-3z"/><path d="M20 14v3h-3"/><path d="M14 20h6v-3"/>`, s),
  printer: (s = 18) => svg(`<path d="M6 9V4h12v5"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M6 14h12v6H6z"/>`, s),
  scanText: (s = 20) => svg(`<path d="M4 7V5a2 2 0 0 1 2-2h2"/><path d="M16 3h2a2 2 0 0 1 2 2v2"/><path d="M20 17v2a2 2 0 0 1-2 2h-2"/><path d="M8 21H6a2 2 0 0 1-2-2v-2"/><path d="M7 9h10"/><path d="M7 12h10"/><path d="M7 15h6"/>`, s),
  scissors: (s = 20) => svg(`<circle cx="6.5" cy="6.5" r="2.5"/><circle cx="6.5" cy="17.5" r="2.5"/><path d="M20 4 8.5 15.5"/><path d="M14.5 14.5 20 20"/><path d="M8.5 8.5 12 12"/>`, s),
  rotateCw: (s = 18) => svg(`<path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/>`, s),
  book: (s = 20) => svg(`<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v17H6.5A2.5 2.5 0 0 1 4 17.5v-12Z"/><path d="M4 17.5A2.5 2.5 0 0 1 6.5 15H20"/>`, s),
  table: (s = 20) => svg(`<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18"/><path d="M3 15h18"/><path d="M9 10v10"/>`, s),
  mapPin: (s = 16) => svg(`<path d="M12 21s-6-5.3-6-10a6 6 0 1 1 12 0c0 4.7-6 10-6 10Z"/><circle cx="12" cy="11" r="2.2"/>`, s),
  fileSearch: (s = 20) => svg(`<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h4"/><path d="M14 3v5h5v3"/><circle cx="16.5" cy="16.5" r="3"/><path d="m20.5 20.5-1.8-1.8"/>`, s),
  crop: (s = 18) => svg(`<path d="M6.5 2.5v13A2 2 0 0 0 8.5 17.5h13"/><path d="M2.5 6.5h13a2 2 0 0 1 2 2v13"/>`, s),
  wand: (s = 18) => svg(`<path d="m15 4-1 2 2 1-2 1 1 2-2-1-1 2-1-2-2 1 1-2-2-1 2-1-1-2 2 1 1-2 1 2 2-1Z"/><path d="M3 21 13 11"/>`, s),
  film: (s = 18) => svg(`<rect x="2.5" y="4" width="19" height="16" rx="2.2"/><path d="M7 4v16"/><path d="M17 4v16"/><path d="M2.5 9.5H7"/><path d="M2.5 14.5H7"/><path d="M17 9.5h4.5"/><path d="M17 14.5h4.5"/>`, s),
};

export function categoryIcon(cat, size = 22) {
  switch (cat) {
    case 'folder':  return Icons.folder(size);
    case 'image':   return Icons.image(size);
    case 'video':   return Icons.video(size);
    case 'audio':   return Icons.audio(size);
    case 'pdf':     return Icons.pdf(size);
    case 'archive': return Icons.archive(size);
    case 'code':    return Icons.code(size);
    case 'doc':     return Icons.doc(size);
    default:        return Icons.file(size);
  }
}

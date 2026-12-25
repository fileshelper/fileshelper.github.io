// ==========================================================================
// FilesHelper — Localization (VI default / EN) & Formatting Helpers
// ==========================================================================

export const COLOR_TAGS = [
  { id: 'red',    color: '#FF3B30', vi: 'Quan trọng', en: 'Urgent' },
  { id: 'orange', color: '#FF9500', vi: 'Công việc',  en: 'Work' },
  { id: 'yellow', color: '#F5B800', vi: 'Xem sau',    en: 'Later' },
  { id: 'green',  color: '#24B47E', vi: 'Hoàn tất',   en: 'Done' },
  { id: 'blue',   color: '#007AFF', vi: 'Cá nhân',    en: 'Personal' },
  { id: 'purple', color: '#AF52DE', vi: 'Dự án',      en: 'Project' },
];

const DICT = {
  vi: {
    appName: 'FilesHelper',
    tagline: 'Quản lý tệp chuyên nghiệp cho iPhone',
    tabFiles: 'Tệp',
    tabRecent: 'Gần đây',
    tabTools: 'Công cụ',
    tabManage: 'Quản lý',

    rootName: 'Kho tệp',
    searchPlaceholder: 'Tìm tên tệp, đuôi tệp, thẻ màu...',
    select: 'Chọn',
    cancel: 'Hủy',
    done: 'Xong',
    save: 'Lưu',
    create: 'Tạo',
    apply: 'Áp dụng',
    close: 'Đóng',
    confirm: 'Xác nhận',
    back: 'Quay lại',
    all: 'Tất cả',

    qaImport: 'Nhập tệp',
    qaFolder: 'Thư mục mới',
    qaNote: 'Tạo ghi chú',
    qaPhotos: 'Ảnh & Video',

    sortName: 'Tên A–Z',
    sortDate: 'Mới nhất',
    sortSize: 'Dung lượng',
    sortType: 'Loại tệp',
    itemsCount: (n) => `${n} mục`,
    selectedCount: (n) => `Đã chọn ${n}`,
    selectAll: 'Chọn hết',

    emptyFolderTitle: 'Thư mục đang trống',
    emptyFolderDesc: 'Chạm nút + ở góc trên để nhập tệp, ảnh & video, tạo thư mục hoặc ghi chú.',
    emptySearchTitle: 'Không tìm thấy tệp phù hợp',
    emptySearchDesc: 'Thử từ khóa khác hoặc bỏ bộ lọc thẻ màu đang bật.',
    loadDemoBtn: 'Tải dữ liệu mẫu',
    importFilesBtn: 'Nhập từ iPhone',
    importFolderBtn: 'Nhập cả thư mục',

    actOpen: 'Mở / Xem nhanh',
    actEdit: 'Chỉnh sửa văn bản',
    actShare: 'Chia sẻ / Lưu về iPhone',
    actDownload: 'Tải xuống máy',
    actRename: 'Đổi tên',
    actBatchRename: 'Đổi tên hàng loạt',
    actMove: 'Di chuyển tới...',
    actCopy: 'Sao chép tới...',
    actDuplicate: 'Nhân bản tại đây',
    actStar: 'Gắn dấu sao',
    actUnstar: 'Bỏ dấu sao',
    actTags: 'Gắn thẻ màu',
    actZip: 'Nén thành tệp .ZIP',
    actInspectZip: 'Xem & giải nén .ZIP',
    actOptimizeImg: 'Nén & đổi định dạng ảnh',
    actInfo: 'Thông tin & SHA-256',
    actTrash: 'Chuyển vào thùng rác',
    actRestore: 'Khôi phục',
    actDeleteForever: 'Xóa vĩnh viễn',

    selMove: 'Di chuyển',
    selRename: 'Đổi tên',
    selZip: 'Nén ZIP',
    selShare: 'Chia sẻ',
    selTag: 'Thẻ màu',
    selDelete: 'Xóa',

    recentTitle: 'Gần đây & Yêu thích',
    segRecent: 'Mới cập nhật',
    segStarred: 'Gắn sao',
    segCategories: 'Phân loại',
    catImage: 'Hình ảnh',
    catVideo: 'Video',
    catAudio: 'Âm thanh',
    catPdf: 'Tài liệu PDF',
    catArchive: 'Tệp nén',
    catCode: 'Mã & Văn bản',
    catDoc: 'Tài liệu',
    catOther: 'Khác',

    toolsTitle: 'Công cụ nâng cao',
    toolsSub: 'Những tính năng Apple Files trên iPhone còn thiếu',
    storageUsed: 'Đã dùng trong FilesHelper',
    storageQuota: (avail) => `Khả dụng trình duyệt: ~${avail}`,
    toolDupTitle: 'Tìm tệp trùng lặp (SHA-256)',
    toolDupDesc: 'Quét mã băm chính xác để dọn bản sao dư thừa',
    toolBigTitle: 'Kiểm tra tệp dung lượng lớn',
    toolBigDesc: 'Xếp hạng các tệp chiếm nhiều bộ nhớ nhất',
    toolRenameTitle: 'Đổi tên hàng loạt',
    toolRenameDesc: 'Thêm tiền tố, hậu tố, số thứ tự, tìm & thay thế',
    toolImgTitle: 'Nén & chuyển đổi ảnh',
    toolImgDesc: 'Đổi sang JPEG/WebP/PNG, thu nhỏ kích thước, xóa EXIF',
    toolZipTitle: 'Tạo gói sao lưu .ZIP',
    toolZipDesc: 'Đóng gói toàn bộ kho tệp để lưu sang iCloud / máy tính',
    toolEditorTitle: 'Tạo tệp Code / Markdown / JSON',
    toolEditorDesc: 'Soạn thảo trực tiếp kèm xem trước Markdown & định dạng JSON',

    manageTitle: 'Quản lý & Cài đặt',
    trashTitle: 'Thùng rác',
    trashEmpty: 'Thùng rác đang trống',
    emptyTrashBtn: 'Dọn sạch thùng rác',
    settingsSection: 'Cài đặt ứng dụng',
    langLabel: 'Ngôn ngữ giao diện',
    langSub: 'Chuyển đổi giữa Tiếng Việt và English',
    themeLabel: 'Giao diện',
    themeSub: 'Sáng, tối hoặc theo hệ thống',
    themeSystem: 'Theo hệ thống',
    themeLight: 'Sáng',
    themeDark: 'Tối',
    installTitle: 'Cài lên Màn hình chính iPhone',
    installSub: 'Chạy toàn màn hình như ứng dụng iOS gốc, dùng ngoại tuyến',
    demoTitle: 'Tạo bộ tệp mẫu trải nghiệm',
    demoSub: 'Thêm sẵn ghi chú Markdown, JSON, ảnh mẫu & tệp ZIP để thử',
    resetTitle: 'Xóa toàn bộ dữ liệu kho tệp',
    resetSub: 'Đặt lại FilesHelper về trạng thái sạch ban đầu',
    iosNoteHtml: '<strong>Quyền riêng tư & Cơ chế iOS:</strong> Toàn bộ tệp của bạn được lưu <strong>100% cục bộ trên iPhone</strong> (OPFS / IndexedDB), không tải lên máy chủ nào. Do cơ chế bảo mật sandbox của iOS Safari, hãy dùng nút <strong>+</strong> để đưa tệp vào xử lý và <strong>Chia sẻ / Lưu về iPhone</strong> để xuất ngược về ứng dụng Apple Files hoặc Ảnh.',

    installBannerTitle: 'Thêm FilesHelper vào Màn hình chính',
    installBannerDesc: 'Chạm biểu tượng Chia sẻ trên Safari → "Thêm vào MH chính" để mở toàn màn hình.',
    installGuideBtn: 'Hướng dẫn',

    toastImported: (n) => `Đã nhập ${n} tệp thành công`,
    toastFolderCreated: 'Đã tạo thư mục mới',
    toastFileSaved: 'Đã lưu tệp thành công',
    toastRenamed: 'Đã đổi tên thành công',
    toastBatchRenamed: (n) => `Đã đổi tên ${n} mục`,
    toastMoved: (n) => `Đã di chuyển ${n} mục`,
    toastCopied: (n) => `Đã sao chép ${n} mục`,
    toastTrashed: (n) => `Đã chuyển ${n} mục vào thùng rác`,
    toastRestored: (n) => `Đã khôi phục ${n} mục`,
    toastDeleted: 'Đã xóa vĩnh viễn',
    toastZipCreated: (name) => `Đã tạo tệp nén ${name}`,
    toastExtracted: (n) => `Đã giải nén ${n} tệp`,
    toastImageOptimized: (pct) => `Đã tối ưu ảnh (tiết kiệm ${pct}%)`,
    toastNoDuplicates: 'Tuyệt vời! Không có tệp trùng lặp nào.',
    toastDemoLoaded: 'Đã tạo bộ dữ liệu mẫu để bạn trải nghiệm',
    toastResetDone: 'Đã xóa sạch dữ liệu kho tệp',
  },
  en: {
    appName: 'FilesHelper',
    tagline: 'Pro File Manager PWA for iPhone',
    tabFiles: 'Files',
    tabRecent: 'Recents',
    tabTools: 'Tools',
    tabManage: 'Manage',

    rootName: 'My Vault',
    searchPlaceholder: 'Search filename, extension, tags...',
    select: 'Select',
    cancel: 'Cancel',
    done: 'Done',
    save: 'Save',
    create: 'Create',
    apply: 'Apply',
    close: 'Close',
    confirm: 'Confirm',
    back: 'Back',
    all: 'All',

    qaImport: 'Import',
    qaFolder: 'New Folder',
    qaNote: 'New File',
    qaPhotos: 'Photos',

    sortName: 'Name A–Z',
    sortDate: 'Newest',
    sortSize: 'Size',
    sortType: 'Kind',
    itemsCount: (n) => `${n} ${n === 1 ? 'item' : 'items'}`,
    selectedCount: (n) => `${n} selected`,
    selectAll: 'Select All',

    emptyFolderTitle: 'This folder is empty',
    emptyFolderDesc: 'Tap the + button at the top to import files, photos & videos, or create a folder or note.',
    emptySearchTitle: 'No matching files',
    emptySearchDesc: 'Try a different keyword or clear active color tag filters.',
    loadDemoBtn: 'Load Sample Files',
    importFilesBtn: 'Import from iPhone',
    importFolderBtn: 'Import Folder',

    actOpen: 'Open / Quick Look',
    actEdit: 'Edit Text / Code',
    actShare: 'Share / Save to iPhone',
    actDownload: 'Download',
    actRename: 'Rename',
    actBatchRename: 'Batch Rename',
    actMove: 'Move to...',
    actCopy: 'Copy to...',
    actDuplicate: 'Duplicate Here',
    actStar: 'Add to Starred',
    actUnstar: 'Remove Star',
    actTags: 'Color Tags',
    actZip: 'Compress as .ZIP',
    actInspectZip: 'Inspect & Extract .ZIP',
    actOptimizeImg: 'Compress & Convert Image',
    actInfo: 'Details & SHA-256',
    actTrash: 'Move to Trash',
    actRestore: 'Restore',
    actDeleteForever: 'Delete Permanently',

    selMove: 'Move',
    selRename: 'Rename',
    selZip: 'ZIP',
    selShare: 'Share',
    selTag: 'Tags',
    selDelete: 'Trash',

    recentTitle: 'Recents & Starred',
    segRecent: 'Recent',
    segStarred: 'Starred',
    segCategories: 'Types',
    catImage: 'Images',
    catVideo: 'Videos',
    catAudio: 'Audio',
    catPdf: 'PDF Docs',
    catArchive: 'Archives',
    catCode: 'Code & Text',
    catDoc: 'Documents',
    catOther: 'Other',

    toolsTitle: 'Power Tools',
    toolsSub: 'Everything Apple Files on iPhone is missing',
    storageUsed: 'Used in FilesHelper',
    storageQuota: (avail) => `Browser quota: ~${avail}`,
    toolDupTitle: 'Duplicate Finder (SHA-256)',
    toolDupDesc: 'Exact content hash scan to reclaim wasted space',
    toolBigTitle: 'Large Files Inspector',
    toolBigDesc: 'Find the heaviest files taking up space',
    toolRenameTitle: 'Batch Rename',
    toolRenameDesc: 'Prefix, suffix, numbering, find & replace with live preview',
    toolImgTitle: 'Image Optimizer & Converter',
    toolImgDesc: 'Convert to JPEG/WebP/PNG, resize dimensions, strip EXIF',
    toolZipTitle: 'Full Vault .ZIP Backup',
    toolZipDesc: 'Pack your entire workspace to save to iCloud or Mac/PC',
    toolEditorTitle: 'Code / Markdown / JSON Editor',
    toolEditorDesc: 'Create & edit text files with live Markdown preview & JSON formatter',

    manageTitle: 'Manage & Settings',
    trashTitle: 'Trash',
    trashEmpty: 'Trash is empty',
    emptyTrashBtn: 'Empty Trash',
    settingsSection: 'App Settings',
    langLabel: 'Interface Language',
    langSub: 'Switch between Vietnamese and English',
    themeLabel: 'Appearance',
    themeSub: 'Light, dark, or match system',
    themeSystem: 'System',
    themeLight: 'Light',
    themeDark: 'Dark',
    installTitle: 'Add to iPhone Home Screen',
    installSub: 'Run full-screen like a native iOS app with offline support',
    demoTitle: 'Load Sample Workspace',
    demoSub: 'Add sample Markdown, JSON, image & ZIP archive to explore',
    resetTitle: 'Erase All Local Files',
    resetSub: 'Reset FilesHelper vault to an empty state',
    iosNoteHtml: '<strong>Privacy & iOS Architecture:</strong> All files stay <strong>100% on your iPhone</strong> (OPFS / IndexedDB) with zero cloud uploads. Due to iOS Safari sandbox security, use the <strong>+</strong> button to bring files in and <strong>Share / Save to iPhone</strong> to export back to Apple Files or Photos.',

    installBannerTitle: 'Install FilesHelper on Home Screen',
    installBannerDesc: 'Tap the Safari Share button → "Add to Home Screen" for full-screen native experience.',
    installGuideBtn: 'How to',

    toastImported: (n) => `Imported ${n} file(s)`,
    toastFolderCreated: 'Folder created',
    toastFileSaved: 'File saved',
    toastRenamed: 'Renamed successfully',
    toastBatchRenamed: (n) => `Renamed ${n} item(s)`,
    toastMoved: (n) => `Moved ${n} item(s)`,
    toastCopied: (n) => `Copied ${n} item(s)`,
    toastTrashed: (n) => `Moved ${n} item(s) to Trash`,
    toastRestored: (n) => `Restored ${n} item(s)`,
    toastDeleted: 'Deleted permanently',
    toastZipCreated: (name) => `Created archive ${name}`,
    toastExtracted: (n) => `Extracted ${n} file(s)`,
    toastImageOptimized: (pct) => `Image optimized (${pct}% smaller)`,
    toastNoDuplicates: 'Clean! No duplicate files found.',
    toastDemoLoaded: 'Sample files added to your vault',
    toastResetDone: 'All local files erased',
  }
};

let currentLang = (() => {
  try {
    const saved = localStorage.getItem('fh_lang');
    if (saved === 'en' || saved === 'vi') return saved;
  } catch {}
  return 'vi';
})();

export function getLang() {
  return currentLang;
}

export function setLang(lang) {
  currentLang = lang === 'en' ? 'en' : 'vi';
  try { localStorage.setItem('fh_lang', currentLang); } catch {}
  document.documentElement.lang = currentLang;
}

export function t(key, ...args) {
  const val = DICT[currentLang]?.[key] ?? DICT.vi[key] ?? key;
  return typeof val === 'function' ? val(...args) : val;
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const val = bytes / Math.pow(1024, i);
  return `${val >= 100 || i === 0 ? Math.round(val) : val.toFixed(1)} ${units[i]}`;
}

export function formatDate(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  const locale = currentLang === 'vi' ? 'vi-VN' : 'en-US';
  if (sameDay) {
    return d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString(locale, { day: '2-digit', month: '2-digit', year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined });
}

export function getExtension(filename = '') {
  const idx = filename.lastIndexOf('.');
  if (idx <= 0 || idx === filename.length - 1) return '';
  return filename.slice(idx + 1).toLowerCase();
}

export function splitFilename(filename = '') {
  const idx = filename.lastIndexOf('.');
  if (idx <= 0 || idx === filename.length - 1) {
    return { base: filename, ext: '' };
  }
  return { base: filename.slice(0, idx), ext: filename.slice(idx) };
}

export function getFileCategory(item) {
  if (!item) return 'other';
  if (item.type === 'folder') return 'folder';
  const ext = getExtension(item.name);
  const mime = (item.mimeType || '').toLowerCase();

  if (mime.startsWith('image/') || ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'svg', 'bmp', 'avif'].includes(ext)) {
    return 'image';
  }
  if (mime.startsWith('video/') || ['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi'].includes(ext)) {
    return 'video';
  }
  if (mime.startsWith('audio/') || ['mp3', 'm4a', 'wav', 'aac', 'ogg', 'flac', 'opus'].includes(ext)) {
    return 'audio';
  }
  if (mime === 'application/pdf' || ext === 'pdf') {
    return 'pdf';
  }
  if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz'].includes(ext) || mime.includes('zip') || mime.includes('archive')) {
    return 'archive';
  }
  if (
    mime.startsWith('text/') ||
    mime.includes('json') ||
    mime.includes('javascript') ||
    mime.includes('xml') ||
    ['txt', 'md', 'markdown', 'json', 'csv', 'tsv', 'html', 'htm', 'css', 'js', 'mjs', 'ts', 'tsx', 'jsx', 'py', 'sh', 'yaml', 'yml', 'xml', 'sql', 'ini', 'log', 'env', 'swift', 'java', 'go', 'rs'].includes(ext)
  ) {
    return 'code';
  }
  if (['doc', 'docx', 'xls', 'xlsx', 'xlsm', 'xlsb', 'ods', 'ppt', 'pptx', 'pages', 'numbers', 'key', 'rtf', 'epub'].includes(ext)) {
    return 'doc';
  }
  return 'other';
}

export function isEditableText(item) {
  if (!item || item.type === 'folder') return false;
  return getFileCategory(item) === 'code' || (item.mimeType || '').startsWith('text/');
}

export function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

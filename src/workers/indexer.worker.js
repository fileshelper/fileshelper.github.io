// ==========================================================================
// FilesHelper — Deep Content Indexer Web Worker
// Runs 100% off the main thread to extract searchable per-page / per-sheet /
// per-section text chunks from PDF, DOCX, XLSX, EPUB, and plain text files.
// Uses existing zero-dependency zip.js for Office/EPUB XML parsing!
// ==========================================================================

import { parseZip, extractZipEntry } from '../js/zip.js';

const MAX_PDF_PAGES = 50;
const MAX_CHUNK_CHARS = 3500;
const MAX_TOTAL_CHARS = 120000;
const MAX_TEXT_BYTES = 128 * 1024;

let pdfjsPromise = null;

async function getPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist').then((pdfjs) => {
      // Inside a Web Worker, run PDF.js directly in this worker thread (no nested worker needed on iOS!)
      return pdfjs;
    });
  }
  return pdfjsPromise;
}

function decodeXmlEntities(str = '') {
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}

function cleanText(s = '') {
  return String(s).replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

function chunkPlainText(rawText) {
  const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
  const chunks = [];
  let buf = '';
  let startLine = 1;
  let total = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (buf.length + line.length + 1 > 2200 && buf.trim()) {
      const text = cleanText(buf).slice(0, MAX_CHUNK_CHARS);
      chunks.push({ loc: `L${startLine}–${i}`, page: startLine, text });
      total += text.length;
      if (total >= MAX_TOTAL_CHARS) break;
      buf = '';
      startLine = i + 1;
    }
    buf += (buf ? '\n' : '') + line;
  }
  if (buf.trim() && total < MAX_TOTAL_CHARS) {
    chunks.push({ loc: `L${startLine}–${lines.length}`, page: startLine, text: cleanText(buf).slice(0, MAX_CHUNK_CHARS) });
  }
  return chunks;
}

async function extractPdfChunks(buffer) {
  const pdfjs = await getPdfJs();
  let doc = null;
  const chunks = [];
  let total = 0;
  try {
    doc = await pdfjs.getDocument({
      data: new Uint8Array(buffer),
      useWorkerFetch: false,
      isEvalSupported: false,
      disableFontFace: true,
    }).promise;
    const count = Math.min(doc.numPages || 0, MAX_PDF_PAGES);
    for (let p = 1; p <= count && total < MAX_TOTAL_CHARS; p++) {
      const page = await doc.getPage(p);
      try {
        const content = await page.getTextContent();
        const text = cleanText(content.items.map((it) => it.str || '').join(' ')).slice(0, MAX_CHUNK_CHARS);
        if (text) {
          chunks.push({ loc: `p.${p}`, page: p, text });
          total += text.length;
        }
      } finally {
        try { page.cleanup(); } catch {}
      }
    }
  } finally {
    try { await doc?.destroy(); } catch {}
  }
  return chunks;
}

async function extractDocxChunks(buffer) {
  const parsed = await parseZip(new Uint8Array(buffer));
  const docEntry = parsed.entries.find((e) => e.path === 'word/document.xml');
  if (!docEntry) return [];
  const raw = await extractZipEntry(parsed, docEntry);
  const xml = new TextDecoder('utf-8').decode(raw);

  // Preserve paragraph boundaries then strip tags
  const paraText = decodeXmlEntities(
    xml
      .replace(/<w:tab\b[^>]*\/>/g, ' ')
      .replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<[^>]+>/g, '')
  );

  const paras = paraText.split('\n').map((s) => s.trim()).filter(Boolean);
  const chunks = [];
  let buf = '';
  let section = 1;
  let total = 0;

  for (const p of paras) {
    if (buf.length + p.length + 1 > 2400 && buf) {
      chunks.push({ loc: `§${section}`, page: section, text: buf.slice(0, MAX_CHUNK_CHARS) });
      total += buf.length;
      if (total >= MAX_TOTAL_CHARS) break;
      buf = '';
      section++;
    }
    buf += (buf ? '\n' : '') + p;
  }
  if (buf && total < MAX_TOTAL_CHARS) {
    chunks.push({ loc: `§${section}`, page: section, text: buf.slice(0, MAX_CHUNK_CHARS) });
  }
  return chunks;
}

async function extractXlsxChunks(buffer) {
  const parsed = await parseZip(new Uint8Array(buffer));
  const dec = new TextDecoder('utf-8');

  // Parse shared strings table if present
  const sharedStrings = [];
  const ssEntry = parsed.entries.find((e) => e.path === 'xl/sharedStrings.xml');
  if (ssEntry) {
    const ssXml = dec.decode(await extractZipEntry(parsed, ssEntry));
    const siMatches = ssXml.match(/<si\b[^>]*>[\s\S]*?<\/si>/g) || [];
    for (const si of siMatches) {
      const tMatches = si.match(/<t\b[^>]*>([\s\S]*?)<\/t>/g) || [];
      const joined = tMatches.map((m) => decodeXmlEntities(m.replace(/<[^>]+>/g, ''))).join('');
      sharedStrings.push(joined);
    }
  }

  // Parse sheet names from workbook.xml
  const sheetNames = [];
  const wbEntry = parsed.entries.find((e) => e.path === 'xl/workbook.xml');
  if (wbEntry) {
    const wbXml = dec.decode(await extractZipEntry(parsed, wbEntry));
    const sMatches = wbXml.match(/<sheet\b[^>]*name="([^"]+)"/g) || [];
    for (const m of sMatches) {
      const nm = /name="([^"]+)"/.exec(m);
      if (nm) sheetNames.push(decodeXmlEntities(nm[1]));
    }
  }

  const sheetEntries = parsed.entries
    .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(e.path))
    .sort((a, b) => {
      const na = parseInt(a.path.match(/\d+/)?.[0] || '0', 10);
      const nb = parseInt(b.path.match(/\d+/)?.[0] || '0', 10);
      return na - nb;
    })
    .slice(0, 20);

  const chunks = [];
  let total = 0;

  for (let i = 0; i < sheetEntries.length && total < MAX_TOTAL_CHARS; i++) {
    const xml = dec.decode(await extractZipEntry(parsed, sheetEntries[i]));
    const values = [];
    const cellRegex = /<c\b([^>]*)>([\s\S]*?)<\/c>/g;
    let match;
    while ((match = cellRegex.exec(xml)) !== null) {
      const attrs = match[1];
      const inner = match[2];
      const typeMatch = /\bt="([^"]+)"/.exec(attrs);
      const cellType = typeMatch ? typeMatch[1] : '';
      if (cellType === 's') {
        const vm = /<v>(\d+)<\/v>/.exec(inner);
        if (vm) {
          const s = sharedStrings[Number(vm[1])];
          if (s) values.push(s);
        }
      } else if (cellType === 'inlineStr') {
        const tm = /<t[^>]*>([\s\S]*?)<\/t>/.exec(inner);
        if (tm) values.push(decodeXmlEntities(tm[1]));
      } else {
        const vm = /<v>([\s\S]*?)<\/v>/.exec(inner);
        if (vm) values.push(vm[1]);
      }
      if (values.length >= 1200) break;
    }

    const text = cleanText(values.join(' ')).slice(0, MAX_CHUNK_CHARS);
    if (text) {
      const label = sheetNames[i] || `Sheet ${i + 1}`;
      chunks.push({ loc: label, page: i + 1, text });
      total += text.length;
    }
  }
  return chunks;
}

async function extractEpubChunks(buffer) {
  const parsed = await parseZip(new Uint8Array(buffer));
  const dec = new TextDecoder('utf-8');
  const htmlEntries = parsed.entries
    .filter((e) => !e.isDir && /\.(xhtml|html|htm)$/i.test(e.path) && !/nav\.xhtml|toc\.xhtml/i.test(e.path))
    .slice(0, 30);

  const chunks = [];
  let total = 0;

  for (let i = 0; i < htmlEntries.length && total < MAX_TOTAL_CHARS; i++) {
    try {
      const raw = await extractZipEntry(parsed, htmlEntries[i]);
      const html = dec.decode(raw);
      const stripped = decodeXmlEntities(
        html
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<\/(p|div|h[1-6]|li|br)>/gi, '\n')
          .replace(/<[^>]+>/g, ' ')
      );
      const text = cleanText(stripped).slice(0, MAX_CHUNK_CHARS);
      if (text.length >= 20) {
        chunks.push({ loc: `Ch.${i + 1}`, page: i + 1, text });
        total += text.length;
      }
    } catch {}
  }
  return chunks;
}

self.onmessage = async (event) => {
  const { reqId, ext, buffer } = event.data || {};
  try {
    let chunks = [];
    const e = String(ext || '').toLowerCase();
    if (e === 'pdf') {
      chunks = await extractPdfChunks(buffer);
    } else if (e === 'docx') {
      chunks = await extractDocxChunks(buffer);
    } else if (e === 'xlsx') {
      chunks = await extractXlsxChunks(buffer);
    } else if (e === 'epub') {
      chunks = await extractEpubChunks(buffer);
    } else {
      const slice = buffer.byteLength > MAX_TEXT_BYTES ? buffer.slice(0, MAX_TEXT_BYTES) : buffer;
      const txt = new TextDecoder('utf-8').decode(new Uint8Array(slice));
      chunks = chunkPlainText(txt);
    }
    self.postMessage({ reqId, ok: true, chunks });
  } catch (err) {
    self.postMessage({ reqId, ok: false, error: err?.message || 'Index extraction failed', chunks: [] });
  }
};

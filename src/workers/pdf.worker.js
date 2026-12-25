// ==========================================================================
// FilesHelper — PDF Manipulation Web Worker (`pdf-lib`)
// Runs merge (PDF + images -> PDF), split, rotate, and delete pages off the
// main thread using zero-copy Transferable ArrayBuffers.
// ==========================================================================

let pdfLibPromise = null;
function loadPdfLib() {
  if (!pdfLibPromise) pdfLibPromise = import('pdf-lib');
  return pdfLibPromise;
}

async function handleMerge(inputs) {
  const { PDFDocument } = await loadPdfLib();
  const outDoc = await PDFDocument.create();

  for (const entry of inputs) {
    if (entry.kind === 'pdf') {
      const src = await PDFDocument.load(entry.buffer, { ignoreEncryption: true });
      const indices = src.getPageIndices();
      const copied = await outDoc.copyPages(src, indices);
      for (const page of copied) outDoc.addPage(page);
    } else if (entry.kind === 'image') {
      const isPng = String(entry.mimeType || '').includes('png');
      const img = isPng
        ? await outDoc.embedPng(entry.buffer)
        : await outDoc.embedJpg(entry.buffer);
      // Fit image cleanly onto an A4-proportioned page matching its orientation
      const landscape = img.width > img.height;
      const pageW = landscape ? 841.89 : 595.28;
      const pageH = landscape ? 595.28 : 841.89;
      const margin = 24;
      const scale = Math.min((pageW - margin * 2) / img.width, (pageH - margin * 2) / img.height);
      const drawW = img.width * scale;
      const drawH = img.height * scale;
      const page = outDoc.addPage([pageW, pageH]);
      page.drawImage(img, {
        x: (pageW - drawW) / 2,
        y: (pageH - drawH) / 2,
        width: drawW,
        height: drawH,
      });
    }
  }

  const outBytes = await outDoc.save({ useObjectStreams: true });
  return outBytes.buffer;
}

async function handleEditPages(buffer, ops) {
  const { PDFDocument, degrees } = await loadPdfLib();
  const src = await PDFDocument.load(buffer, { ignoreEncryption: true });
  const total = src.getPageCount();
  const validOps = (ops || []).filter((o) => Number.isInteger(o.pageIndex) && o.pageIndex >= 0 && o.pageIndex < total);
  if (validOps.length === 0) throw new Error('No pages selected');

  const outDoc = await PDFDocument.create();
  const copied = await outDoc.copyPages(src, validOps.map((o) => o.pageIndex));

  for (let i = 0; i < copied.length; i++) {
    const page = copied[i];
    const addRot = ((validOps[i].rotateDeg || 0) % 360 + 360) % 360;
    if (addRot !== 0) {
      const curAngle = page.getRotation().angle || 0;
      page.setRotation(degrees((curAngle + addRot) % 360));
    }
    outDoc.addPage(page);
  }

  const outBytes = await outDoc.save({ useObjectStreams: true });
  return outBytes.buffer;
}

self.onmessage = async (event) => {
  const { reqId, action, inputs, buffer, ops } = event.data || {};
  try {
    let outBuffer;
    if (action === 'merge') {
      outBuffer = await handleMerge(inputs || []);
    } else if (action === 'edit') {
      outBuffer = await handleEditPages(buffer, ops);
    } else {
      throw new Error(`Unknown PDF action: ${action}`);
    }
    self.postMessage({ reqId, ok: true, buffer: outBuffer }, [outBuffer]);
  } catch (err) {
    self.postMessage({ reqId, ok: false, error: err?.message || 'PDF operation failed' });
  }
};

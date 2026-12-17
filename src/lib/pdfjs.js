// PDF.js wrapper: rendering, text extraction, rasterization.
// The worker is bundled by Vite — no CDN, works offline after first load.
import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

/**
 * Load a PDF for viewing. Throws an error with .name === 'PasswordException'
 * (and .code 1 = need password, 2 = wrong password) for encrypted files so
 * the UI can prompt.
 */
export async function loadPdfJs(bytes, password) {
  const task = pdfjsLib.getDocument({
    data: bytes.slice(), // pdf.js takes ownership of the buffer
    password: password || undefined,
  });
  return task.promise;
}

export async function renderPage(pdf, pageIndex, canvas, scale) {
  const page = await pdf.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale });
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  return { width: viewport.width / scale, height: viewport.height / scale, rotation: page.rotate };
}

export async function getPageSize(pdf, pageIndex) {
  const page = await pdf.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale: 1 });
  return { width: viewport.width, height: viewport.height, rotation: page.rotate };
}

/** Extract text of one page (reading order as pdf.js returns it). */
export async function extractPageText(pdf, pageIndex) {
  const page = await pdf.getPage(pageIndex + 1);
  const content = await page.getTextContent();
  let text = '';
  let lastY = null;
  for (const item of content.items) {
    if (!('str' in item)) continue;
    const y = item.transform?.[5];
    if (lastY !== null && y !== undefined && Math.abs(y - lastY) > 2) text += '\n';
    text += item.str;
    if (item.hasEOL) text += '\n';
    else text += ' ';
    lastY = y;
  }
  return text.replace(/[ \t]+\n/g, '\n').trim();
}

export async function extractAllText(pdf, onProgress) {
  const parts = [];
  for (let i = 0; i < pdf.numPages; i += 1) {
    parts.push(`--- Page ${i + 1} ---\n${await extractPageText(pdf, i)}`);
    onProgress?.(i + 1, pdf.numPages);
  }
  return parts.join('\n\n');
}

export async function searchText(pdf, query, onProgress) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const results = [];
  for (let i = 0; i < pdf.numPages; i += 1) {
    const text = await extractPageText(pdf, i);
    const lower = text.toLowerCase();
    let idx = lower.indexOf(q);
    let count = 0;
    while (idx !== -1 && count < 20) {
      results.push({
        page: i,
        snippet: `…${text.slice(Math.max(0, idx - 40), idx + q.length + 40).replace(/\s+/g, ' ')}…`,
      });
      idx = lower.indexOf(q, idx + q.length);
      count += 1;
    }
    onProgress?.(i + 1, pdf.numPages);
  }
  return results;
}

/**
 * Rasterize a page to image bytes. Used for: page->image export, raster
 * compression, and permanent redaction (with black boxes painted on top
 * BEFORE encoding, so the underlying text is truly gone).
 * blackBoxes: normalized {x,y,w,h} rects painted solid black.
 */
export async function rasterizePage(pdf, pageIndex, { scale = 2, type = 'image/png', quality = 0.85, blackBoxes = [] } = {}) {
  const page = await pdf.getPage(pageIndex + 1);
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement('canvas');
  canvas.width = Math.floor(viewport.width);
  canvas.height = Math.floor(viewport.height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  await page.render({ canvasContext: ctx, viewport }).promise;
  ctx.fillStyle = '#000000';
  for (const b of blackBoxes) {
    ctx.fillRect(b.x * canvas.width, b.y * canvas.height, b.w * canvas.width, b.h * canvas.height);
  }
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, type, quality));
  if (!blob) throw new Error('Failed to rasterize page.');
  return {
    bytes: new Uint8Array(await blob.arrayBuffer()),
    blob,
    widthPoints: viewport.width / scale,
    heightPoints: viewport.height / scale,
    pixelWidth: canvas.width,
    pixelHeight: canvas.height,
  };
}

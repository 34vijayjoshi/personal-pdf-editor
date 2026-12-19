// Pure PDF operations. No DOM, no React — testable in Node (see tests/).
// Uses @cantoo/pdf-lib, a maintained pdf-lib fork that adds AES-256
// encryption/decryption. Upstream pdf-lib cannot encrypt at all.
// All annotation coordinates are NORMALIZED (0..1) with a TOP-LEFT origin,
// relative to the page size. Conversion to PDF points (bottom-left origin)
// happens here, in exactly one place.
import {
  PDFDocument, StandardFonts, rgb, degrees, LineCapStyle,
} from '@cantoo/pdf-lib';

export const FONT_CHOICES = [
  'Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique',
  'Times-Roman', 'Times-Bold', 'Times-Italic',
  'Courier', 'Courier-Bold',
];

const FONT_MAP = {
  Helvetica: StandardFonts.Helvetica,
  'Helvetica-Bold': StandardFonts.HelveticaBold,
  'Helvetica-Oblique': StandardFonts.HelveticaOblique,
  'Times-Roman': StandardFonts.TimesRoman,
  'Times-Bold': StandardFonts.TimesRomanBold,
  'Times-Italic': StandardFonts.TimesRomanItalic,
  Courier: StandardFonts.Courier,
  'Courier-Bold': StandardFonts.CourierBold,
};

export function hexToRgb(hex = '#000000') {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return rgb(0, 0, 0);
  const n = parseInt(m[1], 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
}

/** Normalized top-left rect -> PDF points rect (x, y=bottom edge, w, h). */
export function normalizedToPdfRect(ann, pageWidth, pageHeight) {
  return {
    x: ann.x * pageWidth,
    y: pageHeight - (ann.y + (ann.h || 0)) * pageHeight,
    width: (ann.w || 0) * pageWidth,
    height: (ann.h || 0) * pageHeight,
  };
}

/** Normalized top-left point -> PDF point. */
export function normalizedToPdfPoint(px, py, pageWidth, pageHeight) {
  return { x: px * pageWidth, y: pageHeight - py * pageHeight };
}

export async function loadDoc(bytes, password) {
  const opts = {};
  if (password !== undefined && password !== null) opts.password = password;
  return PDFDocument.load(bytes, opts);
}

export async function getPageCount(bytes, password) {
  const doc = await loadDoc(bytes, password);
  return doc.getPageCount();
}

export async function readMetadata(bytes, password) {
  const doc = await loadDoc(bytes, password);
  return {
    title: doc.getTitle() || '',
    author: doc.getAuthor() || '',
    subject: doc.getSubject() || '',
    keywords: doc.getKeywords() || '',
    creator: doc.getCreator() || '',
    producer: doc.getProducer() || '',
    creationDate: doc.getCreationDate()?.toISOString() || '',
    modificationDate: doc.getModificationDate()?.toISOString() || '',
    pageCount: doc.getPageCount(),
    isEncrypted: !!doc.isEncrypted,
  };
}

function applyMetadata(doc, metadata) {
  if (!metadata) return;
  if (metadata.title !== undefined) doc.setTitle(metadata.title || '');
  if (metadata.author !== undefined) doc.setAuthor(metadata.author || '');
  if (metadata.subject !== undefined) doc.setSubject(metadata.subject || '');
  if (metadata.keywords !== undefined) {
    const kw = Array.isArray(metadata.keywords)
      ? metadata.keywords
      : String(metadata.keywords).split(',').map((s) => s.trim()).filter(Boolean);
    doc.setKeywords(kw);
  }
  doc.setModificationDate(new Date());
}

// ---------------------------------------------------------------- page ops
export async function insertBlankPage(bytes, atIndex, size) {
  const doc = await loadDoc(bytes);
  const ref = doc.getPage(Math.min(Math.max(atIndex - 1, 0), doc.getPageCount() - 1));
  const { width, height } = size || ref.getSize();
  const idx = Math.min(Math.max(atIndex, 0), doc.getPageCount());
  doc.insertPage(idx, [width, height]);
  return doc.save({ useObjectStreams: true });
}

export async function deletePages(bytes, indices) {
  const doc = await loadDoc(bytes);
  const sorted = [...new Set(indices)].sort((a, b) => b - a);
  if (sorted.length >= doc.getPageCount()) {
    throw new Error('Cannot delete every page — a PDF needs at least one page.');
  }
  for (const i of sorted) {
    if (i >= 0 && i < doc.getPageCount()) doc.removePage(i);
  }
  return doc.save({ useObjectStreams: true });
}

export async function duplicatePage(bytes, index) {
  const doc = await loadDoc(bytes);
  const [copy] = await doc.copyPages(doc, [index]);
  doc.insertPage(index + 1, copy);
  return doc.save({ useObjectStreams: true });
}

/** order = array of original indices in the desired new order (a permutation). */
export async function reorderPages(bytes, order) {
  const src = await loadDoc(bytes);
  if (order.length !== src.getPageCount()) throw new Error('Reorder list must include every page exactly once.');
  const out = await PDFDocument.create();
  const pages = await out.copyPages(src, order);
  pages.forEach((p) => out.addPage(p));
  copyMetadata(src, out);
  return out.save({ useObjectStreams: true });
}

export async function extractPages(bytes, indices) {
  if (!indices.length) throw new Error('Select at least one page to extract.');
  const src = await loadDoc(bytes);
  const out = await PDFDocument.create();
  const pages = await out.copyPages(src, indices);
  pages.forEach((p) => out.addPage(p));
  copyMetadata(src, out);
  return out.save({ useObjectStreams: true });
}

export async function rotatePages(bytes, indices, deltaDegrees) {
  const doc = await loadDoc(bytes);
  for (const i of indices) {
    const page = doc.getPage(i);
    const current = page.getRotation().angle || 0;
    page.setRotation(degrees(((current + deltaDegrees) % 360 + 360) % 360));
  }
  return doc.save({ useObjectStreams: true });
}

export async function mergePdfs(listOfBytes) {
  if (!listOfBytes.length) throw new Error('Add at least one PDF to merge.');
  const out = await PDFDocument.create();
  for (const bytes of listOfBytes) {
    const src = await loadDoc(bytes);
    const pages = await out.copyPages(src, src.getPageIndices());
    pages.forEach((p) => out.addPage(p));
  }
  return out.save({ useObjectStreams: true });
}

function copyMetadata(src, out) {
  try {
    if (src.getTitle()) out.setTitle(src.getTitle());
    if (src.getAuthor()) out.setAuthor(src.getAuthor());
    if (src.getSubject()) out.setSubject(src.getSubject());
    if (src.getKeywords()) out.setKeywords(src.getKeywords().split(/\s+/).filter(Boolean));
  } catch { /* metadata copy is best-effort */ }
}

/** Parse "1-3, 5, 8-10" (1-based) into sorted unique 0-based indices. */
export function parsePageRanges(text, pageCount) {
  const indices = new Set();
  for (const part of String(text).split(',')) {
    const p = part.trim();
    if (!p) continue;
    const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(p);
    if (!m) throw new Error(`Cannot understand page range "${p}". Use e.g. 1-3,5,8-10.`);
    let a = parseInt(m[1], 10);
    let b = m[2] ? parseInt(m[2], 10) : a;
    if (a > b) [a, b] = [b, a];
    for (let n = a; n <= b; n += 1) {
      if (n < 1 || n > pageCount) throw new Error(`Page ${n} is outside 1-${pageCount}.`);
      indices.add(n - 1);
    }
  }
  return [...indices].sort((x, y) => x - y);
}

/** Split plan: array of index-arrays. mode 'every' (chunk size) or 'ranges' (array of range strings). */
export function splitPlan(pageCount, mode, value) {
  if (mode === 'every') {
    const n = Math.max(1, parseInt(value, 10) || 1);
    const chunks = [];
    for (let i = 0; i < pageCount; i += n) {
      chunks.push(Array.from({ length: Math.min(n, pageCount - i) }, (_, k) => i + k));
    }
    return chunks;
  }
  if (mode === 'ranges') {
    return value.map((r) => parsePageRanges(r, pageCount)).filter((c) => c.length);
  }
  throw new Error(`Unknown split mode ${mode}`);
}

export async function splitPdf(bytes, plan) {
  const parts = [];
  for (const indices of plan) parts.push(await extractPages(bytes, indices));
  return parts;
}

// ------------------------------------------------------------ images -> PDF
/**
 * images: [{ bytes, type: 'png'|'jpg', width, height }] (pixel dims).
 * Each image gets its own page sized to the image (capped to A4-ish points,
 * aspect preserved). WebP must be converted to PNG/JPG by the caller first
 * (pdf-lib cannot embed WebP) — the UI does that with a canvas.
 */
export async function imagesToPdf(images) {
  if (!images.length) throw new Error('Add at least one image.');
  const doc = await PDFDocument.create();
  for (const img of images) {
    const embedded = img.type === 'png'
      ? await doc.embedPng(img.bytes)
      : await doc.embedJpg(img.bytes);
    const maxW = 595.28; const maxH = 841.89; // A4 points
    const scale = Math.min(1, maxW / embedded.width, maxH / embedded.height);
    const w = embedded.width * scale; const h = embedded.height * scale;
    const page = doc.addPage([w, h]);
    page.drawImage(embedded, { x: 0, y: 0, width: w, height: h });
  }
  return doc.save({ useObjectStreams: true });
}

/** Build a PDF whose pages are full-page images (raster compression / redaction). */
export async function buildImagePdf(pages) {
  // pages: [{ bytes, type:'png'|'jpg', width, height }] width/height in points
  const doc = await PDFDocument.create();
  for (const p of pages) {
    const embedded = p.type === 'png' ? await doc.embedPng(p.bytes) : await doc.embedJpg(p.bytes);
    const page = doc.addPage([p.width, p.height]);
    page.drawImage(embedded, { x: 0, y: 0, width: p.width, height: p.height });
  }
  return doc.save({ useObjectStreams: true });
}

/**
 * Replace specific pages with raster images (permanent redaction rebuild).
 * replacements: Map/object pageIndex -> { bytes, type, width, height } (points).
 * Other pages are copied as-is. The replaced pages lose their text layer —
 * that is the point: redacted content is gone, not covered.
 */
export async function replacePagesWithImages(bytes, replacements) {
  const src = await loadDoc(bytes);
  const out = await PDFDocument.create();
  for (let i = 0; i < src.getPageCount(); i += 1) {
    const rep = replacements[i] ?? replacements[String(i)];
    if (rep) {
      const embedded = rep.type === 'png' ? await out.embedPng(rep.bytes) : await out.embedJpg(rep.bytes);
      const page = out.addPage([rep.width, rep.height]);
      page.drawImage(embedded, { x: 0, y: 0, width: rep.width, height: rep.height });
    } else {
      const [copied] = await out.copyPages(src, [i]);
      out.addPage(copied);
    }
  }
  copyMetadata(src, out);
  return out.save({ useObjectStreams: true });
}

// --------------------------------------------------------------- compression
/** Lossless resave with object streams. May be larger than the original — caller must show sizes. */
export async function losslessCompress(bytes) {
  const doc = await loadDoc(bytes);
  return doc.save({ useObjectStreams: true });
}

// ------------------------------------------------------------------ security
export async function encryptPdf(bytes, userPassword, ownerPassword) {
  if (!userPassword) throw new Error('Enter a password to protect the PDF.');
  const doc = await loadDoc(bytes);
  doc.encrypt({ userPassword, ownerPassword: ownerPassword || userPassword });
  return doc.save();
}

/**
 * Remove password protection when the password is known: decrypt, then copy
 * pages into a fresh unencrypted document (saving the decrypted doc directly
 * would re-encrypt it). Metadata is copied; outlines/bookmarks may not carry.
 */
export async function decryptPdf(bytes, password) {
  const src = await loadDoc(bytes, password); // throws on wrong password
  const out = await PDFDocument.create();
  const pages = await out.copyPages(src, src.getPageIndices());
  pages.forEach((p) => out.addPage(p));
  copyMetadata(src, out);
  return out.save({ useObjectStreams: true });
}

// ------------------------------------------------------------ overlay export
function dataUrlToBytes(dataUrl) {
  const [head, b64] = dataUrl.split(',');
  const mime = /data:([^;]+)/.exec(head)?.[1] || 'image/png';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return { bytes, type: mime.includes('png') ? 'png' : 'jpg' };
}

function wrapText(text, font, size, maxWidth) {
  const lines = [];
  for (const rawLine of String(text).split('\n')) {
    const words = rawLine.split(/\s+/).filter(Boolean);
    if (!words.length) { lines.push(''); continue; }
    let line = words[0];
    for (const word of words.slice(1)) {
      const trial = `${line} ${word}`;
      if (font.widthOfTextAtSize(trial, size) <= maxWidth) line = trial;
      else { lines.push(line); line = word; }
    }
    lines.push(line);
  }
  return lines;
}

/**
 * Apply overlay annotations + finishing options and return new PDF bytes.
 * IMPORTANT HONESTY NOTE: these are overlays drawn ON TOP of the original
 * page content. Original text glyphs are not modified — a "cover & replace"
 * annotation paints a rectangle over the old text and writes new text on it;
 * the old text remains in the file underneath (use redaction to remove it).
 * 'redact' annotations are intentionally NOT drawn here.
 *
 * options: { watermark:{text,opacity,size,color}, pageNumbers:{format},
 *            header, footer, metadata, password:{user,owner} }
 */
export async function applyOverlays(bytes, annotations, options = {}) {
  const doc = await loadDoc(bytes);
  const fontCache = {};
  const getFont = async (name) => {
    const key = FONT_MAP[name] ? name : 'Helvetica';
    if (!fontCache[key]) fontCache[key] = await doc.embedFont(FONT_MAP[key]);
    return fontCache[key];
  };
  const helvetica = await getFont('Helvetica');
  const helveticaBold = await getFont('Helvetica-Bold');

  const byPage = new Map();
  for (const ann of annotations || []) {
    if (ann.type === 'redact') continue;
    if (!byPage.has(ann.page)) byPage.set(ann.page, []);
    byPage.get(ann.page).push(ann);
  }

  const pageCount = doc.getPageCount();
  for (let i = 0; i < pageCount; i += 1) {
    const page = doc.getPage(i);
    const { width: W, height: H } = page.getSize();

    for (const ann of byPage.get(i) || []) {
      const color = hexToRgb(ann.color || '#111111');
      const rect = normalizedToPdfRect(ann, W, H);
      const size = ann.fontSize || 14;
      try {
        switch (ann.type) {
          case 'highlight':
            page.drawRectangle({ ...rect, color, opacity: ann.opacity ?? 0.35, borderWidth: 0 });
            break;
          case 'rect':
            page.drawRectangle({
              ...rect, borderColor: color, borderWidth: ann.strokeWidth || 2,
              color: ann.fill ? color : undefined, opacity: ann.fill ? (ann.opacity ?? 0.25) : 1,
              borderOpacity: 1,
            });
            break;
          case 'ellipse':
            page.drawEllipse({
              x: rect.x + rect.width / 2, y: rect.y + rect.height / 2,
              xScale: Math.abs(rect.width / 2), yScale: Math.abs(rect.height / 2),
              borderColor: color, borderWidth: ann.strokeWidth || 2,
              color: ann.fill ? color : undefined, opacity: ann.fill ? (ann.opacity ?? 0.25) : 1,
              borderOpacity: 1,
            });
            break;
          case 'line':
          case 'arrow':
          case 'underline':
          case 'strike': {
            const a = normalizedToPdfPoint(ann.x, ann.y, W, H);
            const b = normalizedToPdfPoint(ann.x2 ?? ann.x, ann.y2 ?? ann.y, W, H);
            page.drawLine({
              start: a, end: b, thickness: ann.strokeWidth || 2, color,
              lineCap: LineCapStyle.Round,
            });
            if (ann.type === 'arrow') {
              const ang = Math.atan2(b.y - a.y, b.x - a.x);
              const head = 10 + (ann.strokeWidth || 2) * 2;
              for (const off of [Math.PI * 0.85, -Math.PI * 0.85]) {
                page.drawLine({
                  start: b,
                  end: { x: b.x + head * Math.cos(ang + off), y: b.y + head * Math.sin(ang + off) },
                  thickness: ann.strokeWidth || 2, color, lineCap: LineCapStyle.Round,
                });
              }
            }
            break;
          }
          case 'draw': {
            const pts = (ann.points || []).map(([px, py]) => normalizedToPdfPoint(px, py, W, H));
            for (let k = 1; k < pts.length; k += 1) {
              page.drawLine({
                start: pts[k - 1], end: pts[k], thickness: ann.strokeWidth || 2,
                color, lineCap: LineCapStyle.Round,
              });
            }
            break;
          }
          case 'text':
          case 'cover': {
            if (ann.type === 'cover') {
              page.drawRectangle({ ...rect, color: hexToRgb(ann.coverColor || '#ffffff'), borderWidth: 0 });
            }
            const font = await getFont(ann.fontFamily || 'Helvetica');
            const maxW = Math.max(40, rect.width || W * 0.5);
            const lines = wrapText(ann.text || '', font, size, maxW);
            lines.forEach((line, li) => {
              const lineW = font.widthOfTextAtSize(line, size);
              let tx = rect.x;
              if (ann.align === 'center') tx = rect.x + Math.max(0, (maxW - lineW) / 2);
              if (ann.align === 'right') tx = rect.x + Math.max(0, maxW - lineW);
              page.drawText(line, {
                x: tx, y: H - ann.y * H - size - li * size * 1.25,
                size, font, color,
              });
            });
            break;
          }
          case 'note': {
            const font = await getFont('Helvetica');
            const noteSize = ann.fontSize || 11;
            const boxW = Math.max(120, rect.width || 160);
            const lines = wrapText(ann.text || '', font, noteSize, boxW - 12);
            const boxH = lines.length * noteSize * 1.3 + 12;
            const topY = H - ann.y * H;
            page.drawRectangle({
              x: rect.x, y: topY - boxH, width: boxW, height: boxH,
              color: rgb(1, 0.96, 0.65), borderColor: rgb(0.85, 0.65, 0.1), borderWidth: 1,
            });
            lines.forEach((line, li) => {
              page.drawText(line, {
                x: rect.x + 6, y: topY - noteSize - 6 - li * noteSize * 1.3,
                size: noteSize, font, color: rgb(0.15, 0.12, 0),
              });
            });
            break;
          }
          case 'image':
          case 'signature': {
            if (!ann.dataUrl) break;
            const { bytes: imgBytes, type } = dataUrlToBytes(ann.dataUrl);
            const embedded = type === 'png' ? await doc.embedPng(imgBytes) : await doc.embedJpg(imgBytes);
            page.drawImage(embedded, {
              x: rect.x, y: rect.y,
              width: rect.width || embedded.width,
              height: rect.height || embedded.height,
            });
            break;
          }
          case 'stamp': {
            const label = (ann.text || 'APPROVED').toUpperCase();
            const stampSize = ann.fontSize || 28;
            const tw = helveticaBold.widthOfTextAtSize(label, stampSize);
            const padX = 14; const padY = 8;
            const bw = tw + padX * 2; const bh = stampSize + padY * 2;
            const topY = H - ann.y * H;
            page.drawRectangle({
              x: rect.x, y: topY - bh, width: bw, height: bh,
              borderColor: color, borderWidth: 3, opacity: 0.9, borderOpacity: 0.9,
            });
            page.drawText(label, {
              x: rect.x + padX, y: topY - padY - stampSize + 4,
              size: stampSize, font: helveticaBold, color, opacity: 0.9,
            });
            break;
          }
          default:
            break;
        }
      } catch (err) {
        // One bad annotation must not kill the whole export.
        console.warn('Skipped annotation', ann.type, err);
      }
    }

    // ---- finishing: watermark / header / footer / page numbers
    const wm = options.watermark;
    if (wm?.text) {
      const wmSize = wm.size || 54;
      const tw = helveticaBold.widthOfTextAtSize(wm.text, wmSize);
      page.drawText(wm.text, {
        x: W / 2 - tw / 2 / Math.SQRT2, y: H / 2 - tw / 2 / Math.SQRT2,
        size: wmSize, font: helveticaBold, color: hexToRgb(wm.color || '#888888'),
        opacity: wm.opacity ?? 0.18, rotate: degrees(45),
      });
    }
    if (options.header) {
      const s = 10; const tw = helvetica.widthOfTextAtSize(options.header, s);
      page.drawText(options.header, { x: (W - tw) / 2, y: H - 28, size: s, font: helvetica, color: rgb(0.35, 0.35, 0.35) });
    }
    if (options.footer) {
      const s = 10; const tw = helvetica.widthOfTextAtSize(options.footer, s);
      page.drawText(options.footer, { x: (W - tw) / 2, y: 34, size: s, font: helvetica, color: rgb(0.35, 0.35, 0.35) });
    }
    if (options.pageNumbers) {
      const fmt = options.pageNumbers.format || 'Page {n} of {total}';
      const label = fmt.replace('{n}', String(i + 1)).replace('{total}', String(pageCount));
      const s = 10; const tw = helvetica.widthOfTextAtSize(label, s);
      page.drawText(label, { x: (W - tw) / 2, y: 18, size: s, font: helvetica, color: rgb(0.35, 0.35, 0.35) });
    }
  }

  applyMetadata(doc, options.metadata);
  if (options.password?.user) {
    doc.encrypt({
      userPassword: options.password.user,
      ownerPassword: options.password.owner || options.password.user,
    });
    return doc.save();
  }
  return doc.save({ useObjectStreams: true });
}

// ------------------------------------------------- compress to target size
/** Ordered raster attempts (scale, JPEG quality), sharpest first. Pure. */
export function targetAttempts() {
  return [
    { scale: 2, quality: 0.85 }, { scale: 1.75, quality: 0.8 },
    { scale: 1.5, quality: 0.75 }, { scale: 1.5, quality: 0.6 },
    { scale: 1.25, quality: 0.6 }, { scale: 1.25, quality: 0.45 },
    { scale: 1, quality: 0.5 }, { scale: 1, quality: 0.35 },
    { scale: 0.75, quality: 0.4 }, { scale: 0.75, quality: 0.25 },
    { scale: 0.5, quality: 0.3 }, { scale: 0.5, quality: 0.15 },
  ];
}

/**
 * Decide the next step from sizes seen so far. Pure helper.
 * results: [{kind:'lossless'|'raster', size, scale?, quality?}]
 * Returns {done, success, best} — success ONLY if best.size <= targetBytes.
 */
export function evaluateTarget(targetBytes, results) {
  if (!results.length) return { done: false, success: false, best: null };
  const best = results.reduce((a, b) => (b.size < a.size ? b : a));
  const success = best.size <= targetBytes;
  const rasterTried = results.filter((r) => r.kind === 'raster').length;
  const done = success || rasterTried >= targetAttempts().length;
  return { done, success, best };
}

/** Next raster attempt not yet tried, or null. Pure. */
export function nextTargetAttempt(results) {
  const tried = new Set(results.filter((r) => r.kind === 'raster')
    .map((r) => `${r.scale}/${r.quality}`));
  return targetAttempts().find((a) => !tried.has(`${a.scale}/${a.quality}`)) || null;
}

// ------------------------------------------------------- searchable OCR PDF
/**
 * Build a searchable PDF: each page is its scanned image plus an INVISIBLE
 * text layer (render mode 3) positioned over the words, so the result is
 * selectable/searchable while looking exactly like the scan.
 * pages: [{ bytes, type:'jpg'|'png', width, height (points),
 *           words: [{ text, x0,y0,x1,y1 }] }]  word boxes in PIXELS of the
 *           rasterized image; imageWidth/imageHeight give that pixel size.
 * Words with characters Helvetica/WinAnsi cannot encode are skipped and
 * counted — never silently mangled into wrong text.
 * Returns { bytes, wordsPlaced, wordsSkipped }.
 */
export async function buildSearchablePdf(pages) {
  if (!pages.length) throw new Error('No pages to build a searchable PDF from.');
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  let wordsPlaced = 0;
  let wordsSkipped = 0;
  for (const p of pages) {
    const embedded = p.type === 'png' ? await doc.embedPng(p.bytes) : await doc.embedJpg(p.bytes);
    const page = doc.addPage([p.width, p.height]);
    page.drawImage(embedded, { x: 0, y: 0, width: p.width, height: p.height });
    const sx = p.width / (p.imageWidth || p.width);
    const sy = p.height / (p.imageHeight || p.height);
    for (const w of p.words || []) {
      const text = String(w.text || '').trim();
      if (!text) continue;
      // pdf-lib silently substitutes '?' for unencodable glyphs — refuse instead.
      if (!/^[\x20-\x7E\xA0-\xFF\u20AC\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u017D\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u017E\u0178]+$/.test(text)) {
        wordsSkipped += 1;
        continue;
      }
      const boxW = Math.max(1, (w.x1 - w.x0) * sx);
      const boxH = Math.max(1, (w.y1 - w.y0) * sy);
      const size = Math.max(4, boxH * 0.85);
      try {
        // Stretch/shrink horizontally so the invisible word covers its box:
        // selection highlight then matches the printed word.
        const natural = font.widthOfTextAtSize(text, size);
        const spacing = text.length > 1
          ? Math.min(50, Math.max(-size * 0.4, (boxW - natural) / (text.length - 1))) : 0;
        page.drawText(text, {
          x: w.x0 * sx,
          y: p.height - w.y1 * sy,
          size, font, color: rgb(0, 0, 0),
          renderMode: 3, // invisible: selectable/searchable, not painted
          characterSpacing: spacing,
        });
        wordsPlaced += 1;
      } catch {
        wordsSkipped += 1; // unencodable in WinAnsi (e.g. Bengali) — counted, reported
      }
    }
  }
  return { bytes: await doc.save({ useObjectStreams: true }), wordsPlaced, wordsSkipped };
}

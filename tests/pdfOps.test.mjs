// Node tests for the pure PDF operations. Sample PDFs are generated here
// with pdf-lib — no personal documents are used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import * as ops from '../src/lib/pdfOps.js';

// 1x1 transparent PNG
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64',
);

async function makePdf(pages = 3, label = 'Doc') {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < pages; i += 1) {
    const page = doc.addPage([595.28, 841.89]);
    page.drawText(`${label} page ${i + 1}`, { x: 50, y: 780, size: 18, font });
  }
  doc.setTitle(`${label} title`);
  doc.setAuthor('Test Author');
  return doc.save();
}

test('coordinate transform: normalized top-left -> PDF bottom-left', () => {
  // Top-left corner box 10% x 10% on A4: x=59.5, y (bottom) = 841.89 - 84.189
  const r = ops.normalizedToPdfRect({ x: 0, y: 0, w: 0.1, h: 0.1 }, 595.28, 841.89);
  assert.ok(Math.abs(r.x - 0) < 0.001);
  assert.ok(Math.abs(r.y - (841.89 - 84.189)) < 0.01);
  assert.ok(Math.abs(r.width - 59.528) < 0.01);
  // Bottom-right point maps near origin
  const p = ops.normalizedToPdfPoint(1, 1, 595.28, 841.89);
  assert.ok(Math.abs(p.x - 595.28) < 0.001 && Math.abs(p.y) < 0.001);
  // Centre maps to centre
  const c = ops.normalizedToPdfPoint(0.5, 0.5, 600, 800);
  assert.deepEqual(c, { x: 300, y: 400 });
});

test('merge: page counts add up', async () => {
  const a = await makePdf(2, 'A');
  const b = await makePdf(3, 'B');
  const merged = await ops.mergePdfs([a, b]);
  assert.equal(await ops.getPageCount(merged), 5);
});

test('extract + split by ranges and every-N', async () => {
  const src = await makePdf(6);
  assert.equal(await ops.getPageCount(await ops.extractPages(src, [0, 2, 5])), 3);
  assert.deepEqual(ops.parsePageRanges('1-3, 5', 6), [0, 1, 2, 4]);
  assert.throws(() => ops.parsePageRanges('9', 6), /outside/);
  assert.throws(() => ops.parsePageRanges('abc', 6), /Cannot understand/);
  const plan = ops.splitPlan(6, 'every', 2);
  assert.deepEqual(plan, [[0, 1], [2, 3], [4, 5]]);
  const parts = await ops.splitPdf(src, plan);
  assert.equal(parts.length, 3);
  for (const part of parts) assert.equal(await ops.getPageCount(part), 2);
  const rangeParts = await ops.splitPdf(src, ops.splitPlan(6, 'ranges', ['1-2', '4-6']));
  assert.equal(await ops.getPageCount(rangeParts[0]), 2);
  assert.equal(await ops.getPageCount(rangeParts[1]), 3);
});

test('delete / duplicate / reorder / insert blank / rotate', async () => {
  const src = await makePdf(4);
  assert.equal(await ops.getPageCount(await ops.deletePages(src, [1])), 3);
  await assert.rejects(() => ops.deletePages(src, [0, 1, 2, 3]), /at least one page/);
  assert.equal(await ops.getPageCount(await ops.duplicatePage(src, 0)), 5);
  assert.equal(await ops.getPageCount(await ops.insertBlankPage(src, 2)), 5);
  assert.equal(await ops.getPageCount(await ops.reorderPages(src, [3, 2, 1, 0])), 4);
  const rotated = await ops.rotatePages(src, [0], 90);
  const doc = await PDFDocument.load(rotated);
  assert.equal(doc.getPage(0).getRotation().angle, 90);
  assert.equal(doc.getPage(1).getRotation().angle, 0);
});

test('overlay export: text/cover/highlight/shapes/draw/note/stamp/image loads', async () => {
  const src = await makePdf(2);
  const dataUrl = `data:image/png;base64,${PNG_1X1.toString('base64')}`;
  const anns = [
    { id: '1', page: 0, type: 'text', x: 0.1, y: 0.1, w: 0.5, h: 0.05, text: 'Hello overlay', fontSize: 16, color: '#cc0000', fontFamily: 'Times-Bold', align: 'center' },
    { id: '2', page: 0, type: 'cover', x: 0.08, y: 0.06, w: 0.4, h: 0.04, text: 'Replaced (overlay)', fontSize: 14, color: '#000000', coverColor: '#ffffff' },
    { id: '3', page: 0, type: 'highlight', x: 0.1, y: 0.2, w: 0.3, h: 0.03, color: '#ffeb3b', opacity: 0.35 },
    { id: '4', page: 0, type: 'rect', x: 0.1, y: 0.3, w: 0.2, h: 0.1, color: '#2563eb', strokeWidth: 2 },
    { id: '5', page: 0, type: 'ellipse', x: 0.4, y: 0.3, w: 0.2, h: 0.1, color: '#059669', strokeWidth: 2 },
    { id: '6', page: 0, type: 'arrow', x: 0.1, y: 0.5, x2: 0.4, y2: 0.45, color: '#111111', strokeWidth: 2 },
    { id: '7', page: 0, type: 'underline', x: 0.1, y: 0.55, x2: 0.4, y2: 0.55, color: '#111111', strokeWidth: 1.5 },
    { id: '8', page: 0, type: 'strike', x: 0.1, y: 0.58, x2: 0.4, y2: 0.58, color: '#cc0000', strokeWidth: 1.5 },
    { id: '9', page: 1, type: 'draw', points: [[0.1, 0.1], [0.2, 0.15], [0.3, 0.1]], color: '#111111', strokeWidth: 2 },
    { id: '10', page: 1, type: 'note', x: 0.1, y: 0.2, w: 0.35, h: 0.08, text: 'A comment note that wraps over multiple lines for testing purposes.', fontSize: 11 },
    { id: '11', page: 1, type: 'stamp', x: 0.55, y: 0.08, w: 0.35, h: 0.07, text: 'APPROVED', color: '#059669', fontSize: 28 },
    { id: '12', page: 1, type: 'image', x: 0.1, y: 0.4, w: 0.2, h: 0.2, dataUrl },
    { id: '13', page: 1, type: 'redact', x: 0.1, y: 0.7, w: 0.3, h: 0.05 }, // must be skipped, not drawn
  ];
  const out = await ops.applyOverlays(src, anns, {
    watermark: { text: 'DRAFT', opacity: 0.15, size: 54, color: '#888888' },
    pageNumbers: { format: 'Page {n} of {total}' },
    header: 'My Header',
    footer: 'My Footer',
    metadata: { title: 'Edited Title', author: 'Rakesh', subject: 'Testing', keywords: 'pdf, test' },
  });
  assert.equal(await ops.getPageCount(out), 2);
  const meta = await ops.readMetadata(out);
  assert.equal(meta.title, 'Edited Title');
  assert.equal(meta.author, 'Rakesh');
  assert.equal(meta.subject, 'Testing');
  assert.match(meta.keywords, /pdf/);
});

test('images to PDF (generated PNG)', async () => {
  const out = await ops.imagesToPdf([
    { bytes: new Uint8Array(PNG_1X1), type: 'png', width: 1, height: 1 },
    { bytes: new Uint8Array(PNG_1X1), type: 'png', width: 1, height: 1 },
  ]);
  assert.equal(await ops.getPageCount(out), 2);
});

test('metadata set/read round-trip', async () => {
  const src = await makePdf(1);
  const out = await ops.applyOverlays(src, [], {
    metadata: { title: 'T2', author: 'A2', subject: 'S2', keywords: ['one', 'two'] },
  });
  const meta = await ops.readMetadata(out);
  assert.equal(meta.title, 'T2');
  assert.equal(meta.author, 'A2');
  assert.match(meta.keywords, /one/);
});

test('lossless compress output loads with same page count', async () => {
  const src = await makePdf(3);
  const out = await ops.losslessCompress(src);
  assert.equal(await ops.getPageCount(out), 3);
  assert.ok(out.length > 0);
});

test('redaction rebuild: replaced page becomes image page, count preserved', async () => {
  // The rasterization itself (pdf.js render + black boxes) is browser-only;
  // here we test the pure rebuild step with a generated PNG standing in for
  // the blacked-out raster.
  const src = await makePdf(3);
  const out = await ops.replacePagesWithImages(src, {
    1: { bytes: new Uint8Array(PNG_1X1), type: 'png', width: 595.28, height: 841.89 },
  });
  assert.equal(await ops.getPageCount(out), 3);
  const doc = await PDFDocument.load(out);
  const { width, height } = doc.getPage(1).getSize();
  assert.ok(Math.abs(width - 595.28) < 1 && Math.abs(height - 841.89) < 1);
});

test('password protect + remove round-trip (AES-256 via @cantoo/pdf-lib)', async () => {
  const src = await makePdf(2);
  const encrypted = await ops.encryptPdf(src, 'test1234', 'owner1234');
  // Cannot load without / with wrong password
  await assert.rejects(() => PDFDocument.load(encrypted));
  await assert.rejects(() => ops.decryptPdf(encrypted, 'wrong-password'));
  // Correct password decrypts; result is a plain, loadable PDF
  const plain = await ops.decryptPdf(encrypted, 'test1234');
  const doc = await PDFDocument.load(plain);
  assert.equal(doc.getPageCount(), 2);
  assert.equal(doc.isEncrypted, false);
  // Encrypting through the export path also works
  const exported = await ops.applyOverlays(src, [], { password: { user: 'abc12345' } });
  const dec = await ops.decryptPdf(exported, 'abc12345');
  assert.equal(await ops.getPageCount(dec), 2);
});

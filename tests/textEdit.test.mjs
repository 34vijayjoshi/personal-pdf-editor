// Tests for genuine existing-text editing (src/lib/textEdit.js).
// Sample PDFs are generated here; no personal documents are used.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PDFDocument, StandardFonts, PDFName, PDFDict, PDFArray, PDFNumber,
  PDFRawStream, decodePDFRawStream,
} from '@cantoo/pdf-lib';
import {
  extractTextRuns, replaceTextRun, replaceTextLine, groupRunsIntoLines,
  planTextEncoding, parseOperators,
} from '../src/lib/textEdit.js';

const latin1 = (bytes) => Buffer.from(bytes).toString('latin1');
const hexOf = (s) => Buffer.from(s, 'latin1').toString('hex').toUpperCase();

async function acceptancePdf() {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  page.drawText('Name: Rahul Sharma', { x: 60, y: 760, size: 16, font });
  page.drawText('Age: 25', { x: 60, y: 730, size: 16, font });
  page.drawText('Address: Kolkata', { x: 60, y: 700, size: 16, font });
  return doc.save();
}

async function pageContentStrings(bytes) {
  const doc = await PDFDocument.load(bytes);
  const out = [];
  for (let i = 0; i < doc.getPageCount(); i += 1) {
    const contents = doc.getPage(i).node.Contents();
    const parts = [];
    const push = (item) => {
      const stream = doc.context.lookup(item);
      if (stream instanceof PDFRawStream) parts.push(latin1(decodePDFRawStream(stream).decode()));
    };
    if (contents instanceof PDFArray) {
      for (let k = 0; k < contents.size(); k += 1) push(contents.get(k));
    } else if (contents) push(doc.getPage(i).node.get(PDFName.of('Contents')));
    out.push(parts.join('\n'));
  }
  return out;
}

async function pdfJsText(bytes) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const pdf = await pdfjs.getDocument({ data: bytes.slice() }).promise;
  const texts = [];
  for (let i = 1; i <= pdf.numPages; i += 1) {
    const page = await pdf.getPage(i);
    const tc = await page.getTextContent();
    texts.push(tc.items.map((item) => item.str).join(' '));
  }
  return texts.join('\n');
}

test('acceptance: click-edit name and age, exported text is real and old text gone', async () => {
  let bytes = await acceptancePdf();
  let runs = await extractTextRuns(bytes, 0);
  assert.equal(runs.length, 3);
  assert.deepEqual(runs.map((r) => r.text), ['Name: Rahul Sharma', 'Age: 25', 'Address: Kolkata']);
  assert.ok(runs.every((r) => r.editable));
  assert.equal(runs[0].x, 60);
  assert.equal(runs[0].y, 760);
  assert.equal(runs[0].fontSize, 16);

  let result = await replaceTextRun(bytes, 0, runs[0].id, 'Name: Shubha Karmakar');
  assert.equal(result.method, 'in-place');
  bytes = result.bytes;

  runs = await extractTextRuns(bytes, 0);
  const age = runs.find((r) => r.text.startsWith('Age:'));
  result = await replaceTextRun(bytes, 0, age.id, 'Age: 22');
  assert.equal(result.method, 'in-place');
  bytes = result.bytes;

  runs = await extractTextRuns(bytes, 0);
  assert.deepEqual(runs.map((r) => r.text), ['Name: Shubha Karmakar', 'Age: 22', 'Address: Kolkata']);

  const content = (await pageContentStrings(bytes)).join('\n');
  assert.ok(!content.toUpperCase().includes(hexOf('Rahul')), 'old name hex must be gone');
  assert.ok(!content.includes('Rahul'), 'old name literal must be gone');
  assert.ok(!content.toUpperCase().includes(hexOf('Age: 25')), 'old age must be gone');
  assert.ok(content.toUpperCase().includes(hexOf('Name: Shubha Karmakar')));

  // Independent check with PDF.js text extraction (selectable text layer).
  const extracted = await pdfJsText(bytes);
  assert.match(extracted, /Shubha Karmakar/);
  assert.match(extracted, /Age: 22/);
  assert.doesNotMatch(extracted, /Rahul/);

  const reloaded = await PDFDocument.load(bytes);
  assert.equal(reloaded.getPageCount(), 1);
});

test('tokenizer preserves operators and handles strings/arrays/dicts', () => {
  const src = 'q BT /F1 12 Tf (a \\(b\\) c) Tj [(x) 120 <79>] TJ << /K (v) >> BDC ET Q % comment\n';
  const { operators } = parseOperators(src);
  assert.deepEqual(operators.map((o) => o.operator), ['q', 'BT', 'Tf', 'Tj', 'TJ', 'BDC', 'ET', 'Q']);
  assert.equal(latin1(operators[3].operands[0].bytes), 'a (b) c');
});

async function customContentPdf(contentBuilder) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  page.drawText('seed', { x: 60, y: 800, size: 12, font });
  let bytes = await doc.save();
  const runs = await extractTextRuns(bytes, 0);
  const fontResource = runs[0].fontResource;
  const doc2 = await PDFDocument.load(bytes);
  const page2 = doc2.getPage(0);
  const contents = page2.node.Contents();
  const content = contentBuilder(fontResource);
  const ref = contents instanceof PDFArray ? contents.get(0) : page2.node.get(PDFName.of('Contents'));
  doc2.context.assign(ref, doc2.context.flateStream(Buffer.from(content, 'latin1')));
  // Remove any extra content streams pdf-lib added beyond the first.
  if (contents instanceof PDFArray && contents.size() > 1) {
    page2.node.set(PDFName.of('Contents'), doc2.context.obj([ref]));
  }
  bytes = await doc2.save();
  return bytes;
}

test('TJ array, literal-string escapes and hex string runs are editable', async () => {
  let bytes = await customContentPdf((F) => [
    `BT /${F} 16 Tf 1 0 0 1 60 760 Tm [(Hel) 120 (lo) -80 ( World)] TJ ET`,
    `BT /${F} 16 Tf 1 0 0 1 60 720 Tm (Literal \\(test\\) here) Tj ET`,
    `BT /${F} 16 Tf 1 0 0 1 60 680 Tm <${hexOf('Hex string run')}> Tj ET`,
  ].join('\n'));
  let runs = await extractTextRuns(bytes, 0);
  assert.deepEqual(runs.map((r) => r.text), ['Hello World', 'Literal (test) here', 'Hex string run']);
  assert.equal(runs[0].operator, 'TJ');

  bytes = (await replaceTextRun(bytes, 0, runs[0].id, 'Goodbye World')).bytes;
  runs = await extractTextRuns(bytes, 0);
  bytes = (await replaceTextRun(bytes, 0, runs[1].id, 'Literal replaced')).bytes;
  runs = await extractTextRuns(bytes, 0);
  bytes = (await replaceTextRun(bytes, 0, runs[2].id, 'Hex replaced')).bytes;
  runs = await extractTextRuns(bytes, 0);
  assert.deepEqual(runs.map((r) => r.text), ['Goodbye World', 'Literal replaced', 'Hex replaced']);
  const content = (await pageContentStrings(bytes)).join('\n');
  assert.ok(!content.includes('Hello') && !content.toUpperCase().includes(hexOf('Hello')));
});

test('delete text, font-size change and colour change', async () => {
  let bytes = await acceptancePdf();
  let runs = await extractTextRuns(bytes, 0);
  bytes = (await replaceTextRun(bytes, 0, runs[2].id, '')).bytes;
  runs = await extractTextRuns(bytes, 0);
  assert.deepEqual(runs.map((r) => r.text), ['Name: Rahul Sharma', 'Age: 25']);

  const result = await replaceTextRun(bytes, 0, runs[0].id, 'Name: Rahul Sharma', {
    fontSize: 24, colorHex: '#ff0000',
  });
  bytes = result.bytes;
  runs = await extractTextRuns(bytes, 0);
  assert.equal(runs[0].fontSize, 24);
  assert.equal(runs[0].colorHex, '#ff0000');
  const content = (await pageContentStrings(bytes)).join('\n');
  assert.match(content, /24 Tf/);
  assert.match(content, /1 0 0 rg/);
});

test('line grouping and whole-line edit empties other runs', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  page.drawText('First part', { x: 60, y: 760, size: 16, font });
  page.drawText('second part', { x: 220, y: 760, size: 16, font });
  page.drawText('Other line', { x: 60, y: 720, size: 16, font });
  let bytes = await doc.save();
  const runs = await extractTextRuns(bytes, 0);
  const lines = groupRunsIntoLines(runs);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].text, 'First part second part');
  assert.equal(lines[0].runs.length, 2);

  const result = await replaceTextLine(bytes, 0, lines[0].runs.map((r) => r.id), 'Whole new line');
  bytes = result.bytes;
  const after = await extractTextRuns(bytes, 0);
  assert.deepEqual(after.map((r) => r.text), ['Whole new line', 'Other line']);
});

test('planTextEncoding decisions: in-place, font-swap, unsupported', () => {
  const winAnsi = { subtype: 'Type1', baseFont: 'Helvetica', encodingName: 'WinAnsiEncoding' };
  assert.equal(planTextEncoding(winAnsi, 'Café').method, 'in-place');
  assert.equal(planTextEncoding(winAnsi, 'বাংলা').method, 'unsupported');

  const differences = {
    subtype: 'Type1', baseFont: 'ABCDEF+Custom',
    differences: new Map([[65, 'A'], [66, 'B']]),
  };
  assert.equal(planTextEncoding(differences, 'AB').method, 'in-place');
  assert.equal(planTextEncoding(differences, 'ABC').method, 'font-swap');

  const cid = {
    subtype: 'Type0', baseFont: 'ABCDEF+SimSun',
    toUnicode: new Map([[1, 'A'], [2, 'B']]), toUnicodeCodeLength: 2,
  };
  const cidPlan = planTextEncoding(cid, 'AB');
  assert.equal(cidPlan.method, 'in-place');
  assert.deepEqual([...cidPlan.bytes], [0, 1, 0, 2]);
  assert.equal(planTextEncoding(cid, 'ABC').method, 'font-swap');
});

test('font-swap integration: Differences font missing a letter', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([595, 842]);
  page.drawText('seed', { x: 60, y: 800, size: 12, font });

  // Custom simple font whose Differences only cover A and B.
  const diffArray = PDFArray.withContext(doc.context);
  diffArray.push(PDFNumber.of(65));
  diffArray.push(PDFName.of('A'));
  diffArray.push(PDFName.of('B'));
  const encoding = PDFDict.withContext(doc.context);
  encoding.set(PDFName.of('Type'), PDFName.of('Encoding'));
  encoding.set(PDFName.of('BaseEncoding'), PDFName.of('WinAnsiEncoding'));
  encoding.set(PDFName.of('Differences'), diffArray);
  const customFont = PDFDict.withContext(doc.context);
  customFont.set(PDFName.of('Type'), PDFName.of('Font'));
  customFont.set(PDFName.of('Subtype'), PDFName.of('Type1'));
  customFont.set(PDFName.of('BaseFont'), PDFName.of('ABCDEF+CustomSans'));
  customFont.set(PDFName.of('Encoding'), doc.context.register(encoding));
  const resources = page.node.Resources();
  const fontDict = doc.context.lookup(resources.get(PDFName.of('Font')));
  fontDict.set(PDFName.of('Fdiff'), doc.context.register(customFont));

  let bytes = await doc.save();
  const doc2 = await PDFDocument.load(bytes);
  const page2 = doc2.getPage(0);
  const contents = page2.node.Contents();
  const ref = contents instanceof PDFArray ? contents.get(0) : page2.node.get(PDFName.of('Contents'));
  const content = 'BT /Fdiff 16 Tf 1 0 0 1 60 760 Tm <4142> Tj ET';
  doc2.context.assign(ref, doc2.context.flateStream(Buffer.from(content, 'latin1')));
  if (contents instanceof PDFArray && contents.size() > 1) {
    page2.node.set(PDFName.of('Contents'), doc2.context.obj([ref]));
  }
  bytes = await doc2.save();

  const runs = await extractTextRuns(bytes, 0);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].text, 'AB');
  const result = await replaceTextRun(bytes, 0, runs[0].id, 'ABC');
  assert.equal(result.method, 'font-swap');
  assert.ok(result.warnings.some((w) => /standard font/i.test(w)));
  const after = await extractTextRuns(result.bytes, 0);
  assert.equal(after[0].text, 'ABC');
  const contentAfter = (await pageContentStrings(result.bytes)).join('\n');
  assert.match(contentAfter, /PPETextEdit/);
  assert.ok(!contentAfter.includes('<4142>'), 'original operator content replaced');
});

test('unsupported characters throw a clear error and leave document unchanged', async () => {
  const bytes = await acceptancePdf();
  const before = Buffer.from(bytes).toString('base64');
  const runs = await extractTextRuns(bytes, 0);
  await assert.rejects(
    replaceTextRun(bytes, 0, runs[0].id, 'নাম: শুভা'),
    /cannot be written|cannot.*Latin|WinAnsi/i,
  );
  assert.equal(Buffer.from(bytes).toString('base64'), before);
  const after = await extractTextRuns(bytes, 0);
  assert.equal(after[0].text, 'Name: Rahul Sharma');
});

test('multi-page: editing page 2 leaves page 1 content stream unchanged', async () => {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const p1 = doc.addPage([595, 842]);
  p1.drawText('Page one stays', { x: 60, y: 760, size: 16, font });
  const p2 = doc.addPage([595, 842]);
  p2.drawText('Page two old', { x: 60, y: 760, size: 16, font });
  let bytes = await doc.save();
  const before = await pageContentStrings(bytes);
  const runs2 = await extractTextRuns(bytes, 1);
  bytes = (await replaceTextRun(bytes, 1, runs2[0].id, 'Page two new')).bytes;
  const after = await pageContentStrings(bytes);
  assert.equal(after[0], before[0], 'page 1 content stream byte-identical');
  assert.notEqual(after[1], before[1]);
  assert.equal((await extractTextRuns(bytes, 0))[0].text, 'Page one stays');
  assert.equal((await extractTextRuns(bytes, 1))[0].text, 'Page two new');
});

test('scanned/image-only page returns no runs', async () => {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  page.drawRectangle({ x: 50, y: 50, width: 200, height: 100 });
  const bytes = await doc.save();
  assert.deepEqual(await extractTextRuns(bytes, 0), []);
});

test('centre alignment shifts Tm by half the width difference', async () => {
  let bytes = await acceptancePdf();
  const runs = await extractTextRuns(bytes, 0);
  const oldX = runs[1].x;
  const oldWidth = runs[1].widthEstimate;
  bytes = (await replaceTextRun(bytes, 0, runs[1].id, 'Age: 22', { align: 'center' })).bytes;
  const after = await extractTextRuns(bytes, 0);
  const age = after.find((r) => r.text === 'Age: 22');
  // Same character count in Helvetica: 5 and 2 differ, so x moves a little.
  const expectedShift = (oldWidth - age.widthEstimate) / 2;
  assert.ok(Math.abs((age.x - oldX) - expectedShift) < 1.5,
    `x shift ${age.x - oldX} vs expected ${expectedShift}`);
});

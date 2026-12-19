import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts } from '@cantoo/pdf-lib';
import { listFormFields, fillForm } from '../src/lib/forms.js';
import {
  targetAttempts, evaluateTarget, nextTargetAttempt, buildSearchablePdf, loadDoc,
} from '../src/lib/pdfOps.js';

async function makeFormPdf() {
  const doc = await PDFDocument.create();
  const page = doc.addPage([595, 842]);
  const form = doc.getForm();
  const name = form.createTextField('applicant.name');
  name.addToPage(page, { x: 50, y: 750, width: 250, height: 24 });
  const agree = form.createCheckBox('agree');
  agree.addToPage(page, { x: 50, y: 700, width: 18, height: 18 });
  const gender = form.createRadioGroup('gender');
  gender.addOptionToPage('Female', page, { x: 50, y: 650, width: 16, height: 16 });
  gender.addOptionToPage('Male', page, { x: 120, y: 650, width: 16, height: 16 });
  const district = form.createDropdown('district');
  district.addOptions(['Hooghly', 'Kolkata', 'Howrah']);
  district.addToPage(page, { x: 50, y: 600, width: 200, height: 24 });
  const docs = form.createOptionList('documents');
  docs.addOptions(['Aadhaar', 'Voter ID', 'Ration Card']);
  docs.enableMultiselect();
  docs.addToPage(page, { x: 50, y: 500, width: 200, height: 60 });
  return doc.save();
}

test('listFormFields detects all field types', async () => {
  const { fields, hasXFA } = await listFormFields(await makeFormPdf());
  assert.equal(hasXFA, false);
  const byType = Object.fromEntries(fields.map((f) => [f.name, f.type]));
  assert.deepEqual(byType, {
    'applicant.name': 'text', agree: 'checkbox', gender: 'radio',
    district: 'dropdown', documents: 'optionlist',
  });
  assert.deepEqual(fields.find((f) => f.name === 'district').options,
    ['Hooghly', 'Kolkata', 'Howrah']);
});

test('fillForm fills values, warns on unknown, keeps fields editable', async () => {
  const src = await makeFormPdf();
  const { bytes, applied, warnings } = await fillForm(src, {
    'applicant.name': 'Rakesh', agree: true, gender: 'Male',
    district: 'Hooghly', documents: ['Aadhaar', 'Voter ID'], nope: 'x',
  });
  assert.equal(applied.length, 5);
  assert.equal(warnings.length, 1);
  const { fields } = await listFormFields(bytes);
  const v = Object.fromEntries(fields.map((f) => [f.name, f.value]));
  assert.equal(v['applicant.name'], 'Rakesh');
  assert.equal(v.agree, true);
  assert.equal(v.gender, 'Male');
  assert.equal(v.district, 'Hooghly');
  assert.deepEqual(v.documents, ['Aadhaar', 'Voter ID']);
});

test('fillForm flatten bakes values and removes fields', async () => {
  const src = await makeFormPdf();
  const { bytes } = await fillForm(src,
    { 'applicant.name': 'Shubha Karmakar', agree: true }, { flatten: true });
  const { fields } = await listFormFields(bytes);
  assert.equal(fields.length, 0);
  const doc = await loadDoc(bytes);
  assert.equal(doc.getPageCount(), 1);
});

test('fillForm on fieldless PDF throws honest error', async () => {
  const doc = await PDFDocument.create();
  doc.addPage([300, 300]);
  await assert.rejects(fillForm(await doc.save(), { a: 'b' }), /no fillable form fields/);
});

test('target-size helpers: success only at/under target', () => {
  assert.equal(evaluateTarget(100_000, []).done, false);
  let r = evaluateTarget(100_000, [{ kind: 'lossless', size: 150_000 }]);
  assert.equal(r.success, false); assert.equal(r.done, false);
  r = evaluateTarget(100_000, [
    { kind: 'lossless', size: 150_000 },
    { kind: 'raster', size: 90_000, scale: 2, quality: 0.85 },
  ]);
  assert.equal(r.success, true); assert.equal(r.done, true);
  assert.equal(r.best.size, 90_000);
  // Exhausted attempts but still over: done, NOT success.
  const all = targetAttempts().map((a) => ({ kind: 'raster', size: 200_000, ...a }));
  r = evaluateTarget(100_000, all);
  assert.equal(r.done, true); assert.equal(r.success, false);
  assert.equal(nextTargetAttempt(all), null);
  assert.equal(nextTargetAttempt([]).scale, 2);
  const attempts = targetAttempts();
  assert.ok(attempts[attempts.length - 1].scale < attempts[0].scale);
});

// 1x1 white JPEG
const JPEG_1PX = Uint8Array.from(atob(
  '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////2wBDAf//////////////////////////////////////////////////////////////////////////////////////wAARCAABAAEDASIAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAUAQEAAAAAAAAAAAAAAAAAAAAA/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AvwH/2Q==',
), (c) => c.charCodeAt(0));

test('buildSearchablePdf adds invisible selectable text layer', async () => {
  const { bytes, wordsPlaced, wordsSkipped } = await buildSearchablePdf([{
    bytes: JPEG_1PX, type: 'jpg', width: 595, height: 842,
    imageWidth: 1190, imageHeight: 1684,
    words: [
      { text: 'Kolkata', x0: 100, y0: 100, x1: 300, y1: 140 },
      { text: '25', x0: 100, y0: 200, x1: 160, y1: 240 },
      { text: 'কলকাতা', x0: 100, y0: 300, x1: 300, y1: 340 }, // Bengali: unencodable, must be counted
    ],
  }]);
  assert.equal(wordsPlaced, 2);
  assert.equal(wordsSkipped, 1);
  const doc = await loadDoc(bytes);
  assert.equal(doc.getPageCount(), 1);
  // Content stream must contain invisible render mode (3 Tr) + the words.
  const { PDFName, decodePDFRawStream } = await import('@cantoo/pdf-lib');
  const contents = doc.getPage(0).node.Contents();
  let streamText = '';
  const refs = contents?.asArray ? contents.asArray() : [contents];
  for (const ref of refs) {
    const stream = doc.context.lookup(ref);
    try { streamText += new TextDecoder('latin1').decode(decodePDFRawStream(stream).decode()); }
    catch { streamText += new TextDecoder('latin1').decode(stream.getContents()); }
  }
  assert.match(streamText, /3 Tr/);
  assert.match(streamText, /<4B6F6C6B617461>/); // 'Kolkata' hex-encoded
});

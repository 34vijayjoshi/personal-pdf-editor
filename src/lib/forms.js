// AcroForm filling. Pure (no DOM) — testable in Node.
// XFA forms are NOT supported by @cantoo/pdf-lib: detected and reported
// honestly instead of silently producing a broken file.
import {
  PDFTextField, PDFCheckBox, PDFRadioGroup, PDFDropdown, PDFOptionList,
  PDFButton, PDFSignature,
} from '@cantoo/pdf-lib';
import { loadDoc } from './pdfOps.js';

function describeField(field) {
  const name = field.getName();
  const base = { name, readOnly: !!field.isReadOnly?.() };
  try {
    if (field instanceof PDFTextField) {
      return {
        ...base, type: 'text', value: field.getText() || '',
        multiline: !!field.isMultiline?.(),
        maxLength: field.getMaxLength?.() ?? undefined,
      };
    }
    if (field instanceof PDFCheckBox) {
      return { ...base, type: 'checkbox', value: !!field.isChecked() };
    }
    if (field instanceof PDFRadioGroup) {
      return { ...base, type: 'radio', options: field.getOptions(), value: field.getSelected() || '' };
    }
    if (field instanceof PDFDropdown) {
      const sel = field.getSelected();
      return {
        ...base, type: 'dropdown', options: field.getOptions(),
        value: Array.isArray(sel) ? (sel[0] || '') : (sel || ''),
        editable: !!field.isEditable?.(),
      };
    }
    if (field instanceof PDFOptionList) {
      return {
        ...base, type: 'optionlist', options: field.getOptions(),
        value: field.getSelected() || [], multiselect: !!field.isMultiselect?.(),
      };
    }
    if (field instanceof PDFButton) return { ...base, type: 'button', value: null };
    if (field instanceof PDFSignature) return { ...base, type: 'signature', value: null };
  } catch (err) {
    return { ...base, type: 'unknown', value: null, error: err.message };
  }
  return { ...base, type: 'unknown', value: null };
}

/** List form fields. Returns { fields, hasXFA }. */
export async function listFormFields(bytes) {
  const doc = await loadDoc(bytes);
  const form = doc.getForm();
  return { fields: form.getFields().map(describeField), hasXFA: !!form.hasXFA?.() };
}

/**
 * Fill fields from a { name: value } map and return new PDF bytes.
 * flatten=true bakes values into the page and removes the fields.
 * Unknown/invalid values are collected as warnings, never silently dropped.
 * Returns { bytes, applied: [names], warnings: [strings] }.
 */
export async function fillForm(bytes, values, { flatten = false } = {}) {
  const doc = await loadDoc(bytes);
  const form = doc.getForm();
  if (form.hasXFA?.()) {
    throw new Error('This is an XFA form. XFA forms are not supported here — filling it would produce a broken file, so nothing was changed. Use the form provider’s own app/portal for this PDF.');
  }
  const fields = form.getFields();
  if (!fields.length) throw new Error('This PDF has no fillable form fields.');
  const byName = new Map(fields.map((f) => [f.getName(), f]));
  const applied = [];
  const warnings = [];
  for (const [name, value] of Object.entries(values || {})) {
    const field = byName.get(name);
    if (!field) { warnings.push(`Field "${name}" was not found — skipped.`); continue; }
    if (field.isReadOnly?.()) { warnings.push(`Field "${name}" is read-only — skipped.`); continue; }
    try {
      if (field instanceof PDFTextField) {
        field.setText(value == null ? '' : String(value));
      } else if (field instanceof PDFCheckBox) {
        if (value) field.check(); else field.uncheck();
      } else if (field instanceof PDFRadioGroup) {
        if (value) field.select(String(value)); else field.clear();
      } else if (field instanceof PDFDropdown) {
        if (value) field.select(String(value)); else field.clear();
      } else if (field instanceof PDFOptionList) {
        const arr = Array.isArray(value) ? value.map(String) : (value ? [String(value)] : []);
        if (arr.length) field.select(arr); else field.clear();
      } else {
        warnings.push(`Field "${name}" (${describeField(field).type}) cannot be filled here — skipped.`);
        continue;
      }
      applied.push(name);
    } catch (err) {
      warnings.push(`Field "${name}" could not be set: ${err.message}`);
    }
  }
  try { form.updateFieldAppearances(); } catch { /* appearances regenerate on open in most readers */ }
  if (flatten) form.flatten();
  return { bytes: await doc.save({ useObjectStreams: true }), applied, warnings };
}

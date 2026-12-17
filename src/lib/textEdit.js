// Genuine existing-text editing for PDFs.
//
// How it works (no overlay, no cover-up):
//   1. Parse the page content stream(s) into operators, keeping the raw
//      byte range of every operator so untouched operators serialize
//      byte-identical (we splice replacements into the original bytes).
//   2. Track text state (BT/ET, Tf, Tm, Td/TD/T*, TL, Tc/Tw/Tz, fill
//      colour, CTM via cm, q/Q) to locate each text-showing operator
//      (Tj / TJ / ' / ") and decode its string through the font's
//      encoding: WinAnsi, /Differences glyph names, or the font's
//      ToUnicode CMap (required for Type0/CID fonts).
//   3. To edit, rewrite ONLY that operator's string in the content
//      stream. The original glyphs are removed from the file; the new
//      text is real, selectable PDF text at the same position.
//      - "in-place": new text re-encoded in the original font encoding.
//      - "font-swap": the original (often subset) font cannot encode the
//        new characters, so a closest standard-14 font resource is added
//        and the operator is wrapped in Tf switches. Still a genuine
//        replacement of the operator, never a cover rectangle.
//      - Characters no available encoding supports (e.g. Bengali /
//        Devanagari / CJK in standard fonts) throw a clear error and the
//        document is left unchanged.
//
// Honest limits: this edits text-showing operators, it is not a word
// processor. Surrounding text does NOT reflow; a much longer replacement
// can overlap following text (whole-line mode helps). Text inside Form
// XObjects, Type3 fonts, and Type0 fonts without ToUnicode is detected
// where possible but marked not editable with a reason. Scanned pages
// have no text operators at all — use OCR (Convert panel), knowing the
// reconstruction may not preserve layout.

import {
  PDFDocument, PDFName, PDFArray, PDFDict, PDFRef, PDFRawStream,
  decodePDFRawStream, StandardFonts,
} from '@cantoo/pdf-lib';

// ------------------------------------------------------------------ utils
const latin1Decode = (bytes) => {
  let s = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    s += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return s;
};
const latin1Encode = (str) => {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i += 1) out[i] = str.charCodeAt(i) & 0xff;
  return out;
};
const bytesToHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
const fmtNum = (n) => {
  const r = Math.round(n * 1000) / 1000;
  return Object.is(r, -0) ? '0' : String(r);
};

// ------------------------------------------------------------- WinAnsi
// 0x80–0x9F printable mapping (undefined slots decode as � / unknown).
const WINANSI_HIGH = [
  '€', null, '‚', 'ƒ', '„', '…', '†', '‡',
  'ˆ', '‰', 'Š', '‹', 'Œ', null, 'Ž', null,
  null, '‘', '’', '“', '”', '•', '–', '—',
  '˜', '™', 'š', '›', 'œ', null, 'ž', 'Ÿ',
];
export function winAnsiDecodeByte(b) {
  if (b >= 0x80 && b <= 0x9f) return WINANSI_HIGH[b - 0x80];
  if (b === 0x00) return null;
  return String.fromCharCode(b); // ASCII + Latin-1 supplement
}
const WINANSI_ENCODE = new Map();
for (let b = 1; b < 256; b += 1) {
  const ch = winAnsiDecodeByte(b);
  if (ch && !WINANSI_ENCODE.has(ch)) WINANSI_ENCODE.set(ch, b);
}
// Common typographic input normalised to WinAnsi equivalents.
WINANSI_ENCODE.set(' ', 0xa0);
export function winAnsiEncode(text) {
  const out = [];
  for (const ch of text) {
    const b = WINANSI_ENCODE.get(ch);
    if (b === undefined) return null;
    out.push(b);
  }
  return new Uint8Array(out);
}
export const isWinAnsiEncodable = (text) => winAnsiEncode(text) !== null;

// ---------------------------------------------------------- glyph names
const GLYPH_NAMES = (() => {
  const m = new Map();
  for (const ch of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789') m.set(ch, ch);
  const words = {
    zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5',
    six: '6', seven: '7', eight: '8', nine: '9', space: ' ', hyphen: '-',
    minus: '-', period: '.', comma: ',', colon: ':', semicolon: ';',
    exclam: '!', question: '?', slash: '/', backslash: '\\', parenleft: '(',
    parenright: ')', bracketleft: '[', bracketright: ']', braceleft: '{',
    braceright: '}', at: '@', numbersign: '#', dollar: '$', percent: '%',
    ampersand: '&', asterisk: '*', plus: '+', equal: '=', less: '<',
    greater: '>', underscore: '_', bar: '|', tilde: '~', quoteleft: '‘',
    quoteright: '’', quotedblleft: '“', quotedblright: '”', quotesingle: "'",
    quotedbl: '"', grave: '`', acute: '´', circumflex: '^', fi: 'ﬁ',
    fl: 'ﬂ', ffi: 'ﬃ', ffl: 'ﬄ', ff: 'ﬀ', endash: '–', emdash: '—',
    bullet: '•', ellipsis: '…', Euro: '€', sterling: '£', yen: '¥',
    cent: '¢', currency: '¤', copyright: '©', registered: '®',
    trademark: '™', degree: '°', plusminus: '±', multiply: '×',
    divide: '÷', AE: 'Æ', ae: 'æ', OE: 'Œ', oe: 'œ', Oslash: 'Ø',
    oslash: 'ø', Eth: 'Ð', eth: 'ð', Thorn: 'Þ', thorn: 'þ',
    germandbls: 'ß', SScaron: 'Š', scaron: 'š', Zcaron: 'Ž', zcaron: 'ž',
    Ydieresis: 'Ÿ', ydieresis: 'ÿ', Lslash: 'Ł', lslash: 'ł',
    Idotaccent: 'İ', dotlessi: 'ı', Amacron: 'Ā', amacron: 'ā',
    Cacute: 'Ć', cacute: 'ć', Nacute: 'Ń', nacute: 'ń', Sacute: 'Ś',
    sacute: 'ś', Zacute: 'Ź', zacute: 'ź', Zdotaccent: 'Ż', zdotaccent: 'ż',
  };
  for (const [k, v] of Object.entries(words)) m.set(k, v);
  // Accented Latin letters: Aacute, egrave, Odieresis, ntilde, ccedilla…
  const accents = {
    acute: '́', grave: '̀', circumflex: '̂', tilde: '̃',
    dieresis: '̈', ring: '̊', cedilla: '̧', macron: '̄',
    breve: '̆', caron: '̌', ogonek: '̨', dotaccent: '̇',
    hungarumlaut: '̋',
  };
  for (const base of 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz') {
    for (const [suffix, combining] of Object.entries(accents)) {
      m.set(base + suffix, (base + combining).normalize('NFC'));
    }
  }
  return m;
})();
export function glyphNameToUnicode(name) {
  if (!name) return null;
  const clean = name.split('.')[0]; // strip .alt suffixes
  if (GLYPH_NAMES.has(clean)) return GLYPH_NAMES.get(clean);
  let mm = /^uni([0-9A-Fa-f]{4})+$/.exec(clean);
  if (mm) {
    let out = '';
    for (let i = 3; i + 4 <= clean.length; i += 4) {
      out += String.fromCharCode(parseInt(clean.slice(i, i + 4), 16));
    }
    return out;
  }
  mm = /^u([0-9A-Fa-f]{4,6})$/.exec(clean);
  if (mm) return String.fromCodePoint(parseInt(mm[1], 16));
  return null;
}

// ------------------------------------------------------- content tokenizer
// Token: {type, start, end, ...} offsets into the latin1 string form.
// Operator: {operator, operands:[tokens], start, end, index}
const WS = new Set(['\0', '\t', '\n', '\f', '\r', ' ']);
const DELIM = new Set(['(', ')', '<', '>', '[', ']', '{', '}', '/', '%']);

function parseLiteralString(s, i) {
  // s[i] === '(' ; returns {bytes, end}
  const bytes = [];
  let depth = 1;
  i += 1;
  while (i < s.length && depth > 0) {
    const c = s[i];
    if (c === '\\') {
      const n = s[i + 1];
      if (n === 'n') { bytes.push(10); i += 2; } else if (n === 'r') { bytes.push(13); i += 2; } else if (n === 't') { bytes.push(9); i += 2; } else if (n === 'b') { bytes.push(8); i += 2; } else if (n === 'f') { bytes.push(12); i += 2; } else if (n === '(' || n === ')' || n === '\\') { bytes.push(n.charCodeAt(0)); i += 2; } else if (n >= '0' && n <= '7') {
        let oct = n; let j = i + 2;
        while (j < s.length && j < i + 4 && s[j] >= '0' && s[j] <= '7') { oct += s[j]; j += 1; }
        bytes.push(parseInt(oct, 8) & 0xff); i = j;
      } else if (n === '\r' || n === '\n') {
        i += 2;
        if (n === '\r' && s[i] === '\n') i += 1;
      } else if (n === undefined) { i += 1; } else { bytes.push(n.charCodeAt(0) & 0xff); i += 2; }
    } else if (c === '(') { depth += 1; bytes.push(40); i += 1; } else if (c === ')') {
      depth -= 1;
      if (depth > 0) bytes.push(41);
      i += 1;
    } else { bytes.push(c.charCodeAt(0) & 0xff); i += 1; }
  }
  if (depth !== 0) throw new Error('Unterminated literal string in content stream.');
  return { bytes: new Uint8Array(bytes), end: i };
}

function parseHexString(s, i) {
  // s[i] === '<', s[i+1] !== '<'
  let hex = '';
  i += 1;
  while (i < s.length && s[i] !== '>') {
    if (/[0-9A-Fa-f]/.test(s[i])) hex += s[i];
    i += 1;
  }
  if (i >= s.length) throw new Error('Unterminated hex string in content stream.');
  if (hex.length % 2) hex += '0';
  const bytes = new Uint8Array(hex.length / 2);
  for (let k = 0; k < bytes.length; k += 1) bytes[k] = parseInt(hex.slice(k * 2, k * 2 + 2), 16);
  return { bytes, end: i + 1 };
}

function parseDict(s, i) {
  // << ... >> raw, respecting nested dicts and strings.
  let depth = 0;
  const start = i;
  while (i < s.length) {
    if (s.startsWith('<<', i)) { depth += 1; i += 2; } else if (s.startsWith('>>', i)) {
      depth -= 1; i += 2;
      if (depth === 0) return { start, end: i };
    } else if (s[i] === '(') { i = parseLiteralString(s, i).end; } else if (s[i] === '<') { i = parseHexString(s, i).end; } else i += 1;
  }
  throw new Error('Unterminated dictionary in content stream.');
}

function parseArray(s, i) {
  // s[i] === '['
  const items = [];
  const start = i;
  i += 1;
  for (;;) {
    i = skipWsAndComments(s, i);
    if (i >= s.length) throw new Error('Unterminated array in content stream.');
    if (s[i] === ']') return { items, start, end: i + 1 };
    const tok = parseToken(s, i);
    items.push(tok);
    i = tok.end;
  }
}

function skipWsAndComments(s, i) {
  for (;;) {
    while (i < s.length && WS.has(s[i])) i += 1;
    if (s[i] === '%') {
      while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i += 1;
    } else return i;
  }
}

function parseToken(s, i) {
  const c = s[i];
  if (c === '(') {
    const r = parseLiteralString(s, i);
    return { type: 'string', bytes: r.bytes, start: i, end: r.end };
  }
  if (c === '<') {
    if (s[i + 1] === '<') {
      const r = parseDict(s, i);
      return { type: 'dict', start: i, end: r.end };
    }
    const r = parseHexString(s, i);
    return { type: 'hexstring', bytes: r.bytes, start: i, end: r.end };
  }
  if (c === '[') {
    const r = parseArray(s, i);
    return { type: 'array', items: r.items, start: i, end: r.end };
  }
  if (c === '/') {
    let j = i + 1;
    while (j < s.length && !WS.has(s[j]) && !DELIM.has(s[j])) j += 1;
    const raw = s.slice(i + 1, j);
    const value = raw.replace(/#([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    return { type: 'name', value, start: i, end: j };
  }
  let j = i;
  while (j < s.length && !WS.has(s[j]) && !DELIM.has(s[j])) j += 1;
  if (j === i) throw new Error(`Unexpected character "${c}" in content stream.`);
  const word = s.slice(i, j);
  if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) {
    return { type: 'number', value: parseFloat(word), start: i, end: j };
  }
  return { type: 'word', value: word, start: i, end: j };
}

const OPERAND_KEYWORDS = new Set(['true', 'false', 'null']);

/**
 * Parse a content stream into operators with raw byte ranges.
 * Inline images (BI … ID … EI) are consumed as one raw operator so image
 * bytes are never tokenized; callers must refuse to edit such streams if
 * the EI boundary heuristic is a concern (we flag hasInlineImage).
 */
export function parseOperators(content) {
  const s = typeof content === 'string' ? content : latin1Decode(content);
  const operators = [];
  let operands = [];
  let i = 0;
  let hasInlineImage = false;
  for (;;) {
    i = skipWsAndComments(s, i);
    if (i >= s.length) break;
    const tok = parseToken(s, i);
    i = tok.end;
    if (tok.type === 'word' && !OPERAND_KEYWORDS.has(tok.value)) {
      if (tok.value === 'BI') {
        hasInlineImage = true;
        // Consume key/value pairs up to ID, then binary data up to EI.
        let j = i;
        let dataStart = -1;
        for (;;) {
          j = skipWsAndComments(s, j);
          if (j >= s.length) throw new Error('Inline image without ID/EI in content stream.');
          const t = parseToken(s, j);
          j = t.end;
          if (t.type === 'word' && t.value === 'ID') {
            dataStart = j + 1; // single whitespace byte after ID
            break;
          }
        }
        // Find whitespace + EI + delimiter/whitespace/EOF.
        let end = -1;
        for (let k = dataStart; k + 2 < s.length; k += 1) {
          if (WS.has(s[k]) && s[k + 1] === 'E' && s[k + 2] === 'I'
            && (k + 3 >= s.length || WS.has(s[k + 3]) || DELIM.has(s[k + 3]))) {
            end = k + 3;
            break;
          }
        }
        if (end === -1) throw new Error('Inline image without EI terminator in content stream.');
        operators.push({
          operator: 'INLINE_IMAGE', operands: [], start: operands[0]?.start ?? tok.start,
          end, index: operators.length,
        });
        operands = [];
        i = end;
        continue;
      }
      operators.push({
        operator: tok.value,
        operands,
        start: operands[0]?.start ?? tok.start,
        end: tok.end,
        index: operators.length,
      });
      operands = [];
    } else {
      operands.push(tok);
    }
  }
  return { operators, hasInlineImage, source: s };
}

// ------------------------------------------------------------ font analysis
function dictGet(doc, dict, key) {
  if (!dict || typeof dict.get !== 'function') return undefined;
  const v = dict.get(PDFName.of(key));
  return v === undefined ? undefined : doc.context.lookup(v);
}
function nameOf(v) {
  if (!v) return null;
  if (typeof v.decodeText === 'function') return v.decodeText();
  return String(v).replace(/^\//, '');
}
function numberOf(v) {
  if (!v) return null;
  if (typeof v.asNumber === 'function') return v.asNumber();
  const n = parseFloat(String(v));
  return Number.isFinite(n) ? n : null;
}

export function parseToUnicodeCMap(text) {
  const map = new Map();
  let codeLength = 2;
  const hexToString = (hex) => {
    let out = '';
    for (let i = 0; i + 4 <= hex.length; i += 4) {
      out += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    }
    if (hex.length % 4 === 2 && hex.length < 4) {
      out = String.fromCharCode(parseInt(hex, 16));
    }
    return out;
  };
  const bfchar = /beginbfchar([\s\S]*?)endbfchar/g;
  let m;
  while ((m = bfchar.exec(text))) {
    const pair = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g;
    let p;
    while ((p = pair.exec(m[1]))) {
      codeLength = Math.max(1, p[1].length / 2);
      map.set(parseInt(p[1], 16), hexToString(p[2]));
    }
  }
  const bfrange = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((m = bfrange.exec(text))) {
    const lines = m[1].split(/\r?\n/);
    for (const line of lines) {
      const arr = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([^\]]*)\]/.exec(line);
      if (arr) {
        codeLength = Math.max(1, arr[1].length / 2);
        const lo = parseInt(arr[1], 16);
        const dsts = [...arr[3].matchAll(/<([0-9A-Fa-f]+)>/g)];
        dsts.forEach((d, idx) => map.set(lo + idx, hexToString(d[1])));
        continue;
      }
      const rng = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/.exec(line);
      if (rng) {
        codeLength = Math.max(1, rng[1].length / 2);
        const lo = parseInt(rng[1], 16);
        const hi = parseInt(rng[2], 16);
        const dst = hexToString(rng[3]);
        if (hi - lo > 65536) continue;
        for (let code = lo; code <= hi; code += 1) {
          if (dst.length === 1) map.set(code, String.fromCharCode(dst.charCodeAt(0) + (code - lo)));
          else if (code === lo) map.set(code, dst);
        }
      }
    }
  }
  return { map, codeLength };
}

function analyzeFont(doc, resourceName, fontDict) {
  const info = {
    resourceName,
    subtype: nameOf(dictGet(doc, fontDict, 'Subtype')),
    baseFont: nameOf(dictGet(doc, fontDict, 'BaseFont')),
    encodingName: null,
    differences: null, // Map code -> unicode string
    toUnicode: null, // Map code -> unicode string
    toUnicodeCodeLength: null,
    firstChar: numberOf(dictGet(doc, fontDict, 'FirstChar')),
    widths: null, // array of glyph widths (1000-unit)
    embedded: false,
  };
  const encoding = dictGet(doc, fontDict, 'Encoding');
  if (encoding) {
    if (encoding instanceof PDFDict) {
      info.encodingName = nameOf(dictGet(doc, encoding, 'BaseEncoding'));
      const diffs = dictGet(doc, encoding, 'Differences');
      if (diffs instanceof PDFArray) {
        info.differences = new Map();
        let code = 0;
        for (let i = 0; i < diffs.size(); i += 1) {
          const item = doc.context.lookup(diffs.get(i));
          const n = numberOf(item);
          if (n !== null && !(item instanceof PDFName)) { code = n; continue; }
          const glyph = nameOf(item);
          const uni = glyphNameToUnicode(glyph);
          if (uni !== null) info.differences.set(code, uni);
          code += 1;
        }
      }
    } else {
      info.encodingName = nameOf(encoding);
    }
  }
  const toUnicode = dictGet(doc, fontDict, 'ToUnicode');
  if (toUnicode instanceof PDFRawStream) {
    try {
      const cmapText = latin1Decode(decodePDFRawStream(toUnicode).decode());
      const parsed = parseToUnicodeCMap(cmapText);
      if (parsed.map.size) {
        info.toUnicode = parsed.map;
        info.toUnicodeCodeLength = parsed.codeLength;
      }
    } catch { /* unreadable CMap: treat as absent, runs get a reason */ }
  }
  const widths = dictGet(doc, fontDict, 'Widths');
  if (widths instanceof PDFArray) {
    info.widths = [];
    for (let i = 0; i < widths.size(); i += 1) {
      info.widths.push(numberOf(doc.context.lookup(widths.get(i))) ?? 0);
    }
  }
  const descriptor = dictGet(doc, fontDict, 'FontDescriptor');
  if (descriptor instanceof PDFDict) {
    info.embedded = Boolean(
      dictGet(doc, descriptor, 'FontFile')
      || dictGet(doc, descriptor, 'FontFile2')
      || dictGet(doc, descriptor, 'FontFile3'),
    );
  }
  if (info.subtype === 'Type0') {
    const descendants = dictGet(doc, fontDict, 'DescendantFonts');
    if (descendants instanceof PDFArray && descendants.size() > 0) {
      const child = doc.context.lookup(descendants.get(0));
      if (child instanceof PDFDict) {
        info.descendantSubtype = nameOf(dictGet(doc, child, 'Subtype'));
        if (!info.baseFont) info.baseFont = nameOf(dictGet(doc, child, 'BaseFont'));
        const childDescriptor = dictGet(doc, child, 'FontDescriptor');
        if (childDescriptor instanceof PDFDict) {
          info.embedded = Boolean(
            dictGet(doc, childDescriptor, 'FontFile2')
            || dictGet(doc, childDescriptor, 'FontFile3')
            || dictGet(doc, childDescriptor, 'FontFile'),
          );
        }
      }
    }
  }
  return info;
}

function getPageFontInfos(doc, page) {
  const infos = new Map();
  const resources = page.node.Resources();
  if (!resources) return infos;
  const fontDict = dictGet(doc, resources, 'Font');
  if (!(fontDict instanceof PDFDict)) return infos;
  for (const [key, value] of fontDict.entries()) {
    const dict = doc.context.lookup(value);
    if (dict instanceof PDFDict) {
      infos.set(key.decodeText(), analyzeFont(doc, key.decodeText(), dict));
    }
  }
  return infos;
}

// ------------------------------------------------------- decode / encode
const isType0 = (font) => font?.subtype === 'Type0';
const isSymbolic = (font) => /symbol|zapfdingbats/i.test(font?.baseFont || '');

function decodeTextBytes(font, bytes) {
  // Returns {text, unknown} — unknown>0 means some glyphs had no mapping.
  if (!font) {
    // No font info: assume WinAnsi so text is at least visible.
    let text = ''; let unknown = 0;
    for (const b of bytes) {
      const ch = winAnsiDecodeByte(b);
      if (ch === null) { text += '�'; unknown += 1; } else text += ch;
    }
    return { text, unknown };
  }
  if (font.toUnicode) {
    const len = font.toUnicodeCodeLength || (isType0(font) ? 2 : 1);
    let text = ''; let unknown = 0;
    for (let i = 0; i + len <= bytes.length; i += len) {
      let code = 0;
      for (let k = 0; k < len; k += 1) code = code * 256 + bytes[i + k];
      const ch = font.toUnicode.get(code);
      if (ch === undefined) { text += '�'; unknown += 1; } else text += ch;
    }
    if (bytes.length % len !== 0) unknown += 1;
    return { text, unknown };
  }
  if (isType0(font) || font.subtype === 'Type3') {
    return { text: '�'.repeat(Math.max(1, Math.ceil(bytes.length / 2))), unknown: bytes.length };
  }
  let text = ''; let unknown = 0;
  for (const b of bytes) {
    if (font.differences?.has(b)) { text += font.differences.get(b); continue; }
    const enc = font.encodingName;
    let ch = null;
    if (!enc || /winansi/i.test(enc)) ch = winAnsiDecodeByte(b);
    else if (b < 0x80) ch = String.fromCharCode(b); // MacRoman/Standard/PDFDoc agree on ASCII
    else if (/pdfdoc/i.test(enc) && b >= 0xa0) ch = String.fromCharCode(b);
    if (ch === null) { text += '�'; unknown += 1; } else text += ch;
  }
  return { text, unknown };
}

function reverseMap(map) {
  const rev = new Map();
  if (!map) return rev;
  const entries = map instanceof Map ? map.entries() : Object.entries(map).map(([k, v]) => [Number(k), v]);
  for (const [code, ch] of entries) {
    if (typeof ch === 'string' && [...ch].length === 1 && !rev.has(ch)) rev.set(ch, code);
  }
  return rev;
}

function codeCovered(font, code) {
  if (!font.widths || font.firstChar === null || font.firstChar === undefined) return true;
  const idx = code - font.firstChar;
  return idx >= 0 && idx < font.widths.length && font.widths[idx] > 0;
}

function encodeWithCodeMap(rev, codeLength, text, font) {
  const out = [];
  for (const ch of text) {
    const code = rev.get(ch);
    if (code === undefined) return null;
    if (font && codeLength === 1 && !codeCovered(font, code)) return null;
    for (let k = codeLength - 1; k >= 0; k -= 1) out.push((code >> (8 * k)) & 0xff);
  }
  return new Uint8Array(out);
}

/**
 * Decide how newText can be written for this font.
 * font: analyzeFont() result (or a plain object with the same fields).
 * Returns {method:'in-place'|'font-swap'|'unsupported', bytes?, reason?}
 */
export function planTextEncoding(font, newText) {
  const text = newText ?? '';
  if (text === '') return { method: 'in-place', bytes: new Uint8Array(0) };
  const winAnsiBytes = winAnsiEncode(text);
  const unsupported = {
    method: 'unsupported',
    reason: `The characters ${[...new Set([...text].filter((c) => !WINANSI_ENCODE.has(c)))].join(' ')} cannot be written with the fonts available in this browser editor (standard PDF fonts cover Latin/WinAnsi text only). The document was not changed.`,
  };
  if (!font) {
    return winAnsiBytes ? { method: 'font-swap', bytes: winAnsiBytes } : unsupported;
  }
  if (font.toUnicode) {
    const len = font.toUnicodeCodeLength || (isType0(font) ? 2 : 1);
    const bytes = encodeWithCodeMap(reverseMap(font.toUnicode), len, text, len === 1 ? font : null);
    if (bytes) return { method: 'in-place', bytes };
    return winAnsiBytes ? { method: 'font-swap', bytes: winAnsiBytes } : unsupported;
  }
  if (isType0(font) || font.subtype === 'Type3' || isSymbolic(font)) {
    return winAnsiBytes ? { method: 'font-swap', bytes: winAnsiBytes } : unsupported;
  }
  if (font.differences) {
    const bytes = encodeWithCodeMap(reverseMap(font.differences), 1, text, font);
    if (bytes) return { method: 'in-place', bytes };
    // ASCII letters not in Differences may still exist via base encoding,
    // but a Differences font is usually subset — do not gamble.
    return winAnsiBytes ? { method: 'font-swap', bytes: winAnsiBytes } : unsupported;
  }
  const enc = font.encodingName;
  if (!enc || /winansi/i.test(enc)) {
    if (!winAnsiBytes) return unsupported;
    // Embedded subset: a WinAnsi code with no glyph width is not present.
    const covered = [...winAnsiBytes].every((b) => codeCovered(font, b));
    return covered
      ? { method: 'in-place', bytes: winAnsiBytes }
      : { method: 'font-swap', bytes: winAnsiBytes };
  }
  // MacRoman / StandardEncoding / PDFDocEncoding: ASCII codes agree.
  if (/^[\x20-\x7e]*$/.test(text)) {
    const bytes = latin1Encode(text);
    const covered = [...bytes].every((b) => codeCovered(font, b));
    if (covered) return { method: 'in-place', bytes };
  }
  return winAnsiBytes ? { method: 'font-swap', bytes: winAnsiBytes } : unsupported;
}

// --------------------------------------------------------- standard fonts
export function closestStandardFont(baseFont) {
  const name = (baseFont || '').replace(/^[A-Z]{6}\+/, '').toLowerCase();
  const bold = /bold|black|heavy|semibold|demibold/.test(name);
  const italic = /italic|oblique/.test(name);
  let family = 'Helvetica';
  if (/courier|mono|consolas|menlo/.test(name)) family = 'Courier';
  else if (/times|roman|serif|georgia|garamond|book/.test(name)) family = 'Times';
  const table = {
    Helvetica: [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique, StandardFonts.HelveticaBoldOblique],
    Times: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic],
    Courier: [StandardFonts.Courier, StandardFonts.CourierBold, StandardFonts.CourierOblique, StandardFonts.CourierBoldOblique],
  };
  return { family, bold, italic, standardFont: table[family][(bold ? 1 : 0) + (italic ? 2 : 0)] };
}

function standardFontForBase(baseFont) {
  if (!baseFont) return null;
  const clean = baseFont.replace(/^[A-Z]{6}\+/, '').replace(/[\s_-]/g, '').toLowerCase();
  const exact = {
    helvetica: StandardFonts.Helvetica, helveticabold: StandardFonts.HelveticaBold,
    helveticaoblique: StandardFonts.HelveticaOblique, helveticaboldoblique: StandardFonts.HelveticaBoldOblique,
    arial: StandardFonts.Helvetica, arialbold: StandardFonts.HelveticaBold,
    arialitalic: StandardFonts.HelveticaOblique, arialbolditalic: StandardFonts.HelveticaBoldOblique,
    timesroman: StandardFonts.TimesRoman, timesnewroman: StandardFonts.TimesRoman,
    timesbold: StandardFonts.TimesRomanBold, timesnewromanbold: StandardFonts.TimesRomanBold,
    timesitalic: StandardFonts.TimesRomanItalic, timesnewromanitalic: StandardFonts.TimesRomanItalic,
    timesbolditalic: StandardFonts.TimesRomanBoldItalic, timesnewromanbolditalic: StandardFonts.TimesRomanBoldItalic,
    courier: StandardFonts.Courier, couriernew: StandardFonts.Courier,
    courierbold: StandardFonts.CourierBold, couriernewbold: StandardFonts.CourierBold,
    courieroblique: StandardFonts.CourierOblique, courieritalic: StandardFonts.CourierOblique,
    courierboldoblique: StandardFonts.CourierBoldOblique, courierbolditalic: StandardFonts.CourierBoldOblique,
  };
  return exact[clean] || null;
}

async function makeWidthMeasurer(doc) {
  const cache = new Map();
  return async (font, text, fontSize) => {
    const std = standardFontForBase(font?.baseFont);
    if (std) {
      if (!cache.has(std)) {
        try { cache.set(std, await doc.embedFont(std)); } catch { cache.set(std, null); }
      }
      const embedded = cache.get(std);
      if (embedded) {
        try {
          return { width: embedded.widthOfTextAtSize(text.replace(/[^\x20-\xff]/g, '?'), fontSize), estimate: false };
        } catch { /* fall through to estimate */ }
      }
    }
    if (font?.widths && font.firstChar !== null && font.firstChar !== undefined && !isType0(font)) {
      // Re-encode through the font's own mapping when possible.
      const plan = planTextEncoding(font, text);
      if (plan.method === 'in-place' && plan.bytes) {
        let units = 0;
        for (const b of plan.bytes) units += font.widths[b - font.firstChar] || 500;
        return { width: (units / 1000) * fontSize, estimate: false };
      }
    }
    let em = 0;
    for (const ch of text) em += ch === ' ' ? 0.28 : /[ilj.,:;']/.test(ch) ? 0.3 : /[mwMW]/.test(ch) ? 0.85 : 0.52;
    return { width: em * fontSize, estimate: true };
  };
}

// ------------------------------------------------------------- page streams
function getPageStreams(doc, page) {
  const contents = page.node.Contents();
  const entries = [];
  const pushEntry = (item) => {
    const ref = item instanceof PDFRef ? item : null;
    const stream = doc.context.lookup(item);
    if (!stream) return;
    let bytes = null;
    if (stream instanceof PDFRawStream) bytes = decodePDFRawStream(stream).decode();
    else if (typeof stream.getContents === 'function') bytes = stream.getContents();
    if (bytes) entries.push({ ref, stream, bytes, index: entries.length });
  };
  if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i += 1) pushEntry(contents.get(i));
  } else if (contents) {
    pushEntry(page.node.get(PDFName.of('Contents')) || contents);
  }
  return entries;
}

function ensureLocalFontDict(doc, page) {
  // Return a Font dict we may safely add to, cloning inherited/shared
  // Resources shallowly so other pages are not disturbed.
  const own = page.node.get(PDFName.of('Resources'));
  const inherited = page.node.Resources();
  let resources;
  if (own && doc.context.lookup(own) instanceof PDFDict) {
    resources = doc.context.lookup(own);
  } else {
    resources = doc.context.obj({});
    if (inherited instanceof PDFDict) {
      for (const [k, v] of inherited.entries()) resources.set(k, v);
    }
    page.node.set(PDFName.of('Resources'), resources);
  }
  let fontDict = dictGet(doc, resources, 'Font');
  if (!(fontDict instanceof PDFDict)) {
    fontDict = doc.context.obj({});
    resources.set(PDFName.of('Font'), fontDict);
  } else if (!own) {
    // Font dict came from inherited resources: clone before adding.
    const clone = doc.context.obj({});
    for (const [k, v] of fontDict.entries()) clone.set(k, v);
    resources.set(PDFName.of('Font'), clone);
    fontDict = clone;
  }
  return fontDict;
}

// ---------------------------------------------------------------- matrices
const IDENTITY = [1, 0, 0, 1, 0, 0];
// compose(first, second): apply `first`, then `second` (PDF row-vector order)
function compose(m1, m2) {
  return [
    m2[0] * m1[0] + m2[2] * m1[1],
    m2[1] * m1[0] + m2[3] * m1[1],
    m2[0] * m1[2] + m2[2] * m1[3],
    m2[1] * m1[2] + m2[3] * m1[3],
    m2[0] * m1[4] + m2[2] * m1[5] + m2[4],
    m2[1] * m1[4] + m2[3] * m1[5] + m2[5],
  ];
}
const translate = (tx, ty) => [1, 0, 0, 1, tx, ty];
const applyMatrix = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

const TEXT_SHOW_OPS = new Set(['Tj', 'TJ', "'", '"']);

function stringOperandsBytes(op) {
  // Returns {bytes, kerningAdjustPoints(fontSize)} pieces for a show op.
  if (op.operator === 'TJ') {
    const arr = op.operands.find((o) => o.type === 'array');
    if (!arr) return { bytes: new Uint8Array(0), kernUnits: 0 };
    const parts = [];
    let kernUnits = 0;
    for (const item of arr.items) {
      if (item.type === 'string' || item.type === 'hexstring') parts.push(item.bytes);
      else if (item.type === 'number') kernUnits += item.value;
    }
    const total = parts.reduce((n, p) => n + p.length, 0);
    const bytes = new Uint8Array(total);
    let off = 0;
    for (const p of parts) { bytes.set(p, off); off += p.length; }
    return { bytes, kernUnits };
  }
  const str = [...op.operands].reverse().find((o) => o.type === 'string' || o.type === 'hexstring');
  return { bytes: str ? str.bytes : new Uint8Array(0), kernUnits: 0 };
}

function colorHexFromOp(op) {
  const nums = op.operands.filter((o) => o.type === 'number').map((o) => o.value);
  const toHex = (r, g, b) => `#${[r, g, b].map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255).toString(16).padStart(2, '0')).join('')}`;
  if (op.operator === 'rg' && nums.length >= 3) return toHex(nums[0], nums[1], nums[2]);
  if (op.operator === 'g' && nums.length >= 1) return toHex(nums[0], nums[0], nums[0]);
  if ((op.operator === 'k' || op.operator === 'sc' || op.operator === 'scn') && nums.length >= 4) {
    const [c, m, y, k] = nums;
    return toHex((1 - c) * (1 - k), (1 - m) * (1 - k), (1 - y) * (1 - k));
  }
  if ((op.operator === 'sc' || op.operator === 'scn') && nums.length === 3) return toHex(...nums);
  if ((op.operator === 'sc' || op.operator === 'scn') && nums.length === 1) return toHex(nums[0], nums[0], nums[0]);
  return null;
}

async function collectRuns(doc, page, pageIndex, { includeWhitespace = false } = {}) {
  const fonts = getPageFontInfos(doc, page);
  const streams = getPageStreams(doc, page);
  const measure = await makeWidthMeasurer(doc);
  const runs = [];

  const state = {
    ctm: [...IDENTITY],
    fontResource: null,
    fontSize: 0,
    leading: 0,
    charSpace: 0,
    wordSpace: 0,
    hScale: 100,
    fillColorRaw: null,
    fillColorHex: '#000000',
    tm: [...IDENTITY],
    tlm: [...IDENTITY],
    lastTm: null, // {streamIndex, opIndex, operands:[6 numbers]}
    positionFromTm: false,
  };
  const stack = [];
  const snapshot = () => ({
    ctm: [...state.ctm], fontResource: state.fontResource, fontSize: state.fontSize,
    leading: state.leading, charSpace: state.charSpace, wordSpace: state.wordSpace,
    hScale: state.hScale, fillColorRaw: state.fillColorRaw, fillColorHex: state.fillColorHex,
  });

  for (const streamEntry of streams) {
    const parsed = parseOperators(streamEntry.bytes);
    streamEntry.operators = parsed.operators;
    streamEntry.source = parsed.source;
    streamEntry.hasInlineImage = parsed.hasInlineImage;

    for (const op of parsed.operators) {
      const nums = op.operands.filter((o) => o.type === 'number').map((o) => o.value);
      switch (op.operator) {
        case 'q': stack.push(snapshot()); break;
        case 'Q': {
          const saved = stack.pop();
          if (saved) Object.assign(state, saved);
          break;
        }
        case 'cm':
          if (nums.length >= 6) state.ctm = compose(nums.slice(0, 6), state.ctm);
          break;
        case 'BT':
          state.tm = [...IDENTITY]; state.tlm = [...IDENTITY];
          state.lastTm = null; state.positionFromTm = false;
          break;
        case 'ET': break;
        case 'Tf': {
          const nameTok = op.operands.find((o) => o.type === 'name');
          state.fontResource = nameTok ? nameTok.value : null;
          state.fontSize = nums[nums.length - 1] || 0;
          break;
        }
        case 'Tm':
          if (nums.length >= 6) {
            state.tm = nums.slice(0, 6);
            state.tlm = nums.slice(0, 6);
            state.lastTm = { streamIndex: streamEntry.index, opIndex: op.index, operands: nums.slice(0, 6) };
            state.positionFromTm = true;
          }
          break;
        case 'Td':
        case 'TD': {
          if (nums.length >= 2) {
            if (op.operator === 'TD') state.leading = -nums[1];
            state.tlm = compose(translate(nums[0], nums[1]), state.tlm);
            state.tm = [...state.tlm];
            state.positionFromTm = false;
          }
          break;
        }
        case 'TL': state.leading = nums[0] || 0; break;
        case 'Tc': state.charSpace = nums[0] || 0; break;
        case 'Tw': state.wordSpace = nums[0] || 0; break;
        case 'Tz': state.hScale = nums[0] || 100; break;
        case 'T*':
          state.tlm = compose(translate(0, -state.leading), state.tlm);
          state.tm = [...state.tlm];
          state.positionFromTm = false;
          break;
        case 'rg': case 'g': case 'k': case 'sc': case 'scn': case 'cs': {
          if (op.operator !== 'cs') {
            state.fillColorRaw = parsed.source.slice(op.start, op.end);
            state.fillColorHex = colorHexFromOp(op) || state.fillColorHex;
          }
          break;
        }
        default: break;
      }

      if (!TEXT_SHOW_OPS.has(op.operator)) continue;

      if (op.operator === "'" || op.operator === '"') {
        if (op.operator === '"' && nums.length >= 2) {
          state.wordSpace = nums[0]; state.charSpace = nums[1];
        }
        state.tlm = compose(translate(0, -state.leading), state.tlm);
        state.tm = [...state.tlm];
        state.positionFromTm = false;
      }

      const font = state.fontResource ? fonts.get(state.fontResource) : null;
      const { bytes: textBytes, kernUnits } = stringOperandsBytes(op);
      const decoded = decodeTextBytes(font, textBytes);
      const [ux, uy] = applyMatrix(state.tm, 0, 0);
      const [absX, absY] = applyMatrix(state.ctm, ux, uy);
      // Report position relative to the CropBox origin (what viewers show).
      const crop = typeof page.getCropBox === 'function' ? page.getCropBox() : { x: 0, y: 0 };
      const x = absX - (crop.x || 0);
      const y = absY - (crop.y || 0);
      const xScale = Math.hypot(state.tm[0], state.tm[1]) || 1;
      const yScale = Math.hypot(state.tm[2], state.tm[3]) || 1;
      const ctmXScale = Math.hypot(state.ctm[0], state.ctm[1]) || 1;
      const effectiveFontSize = (state.fontSize || 12) * yScale * (Math.hypot(state.ctm[2], state.ctm[3]) || 1);
      const measured = await measure(font, decoded.text, state.fontSize || 12);
      const spaces = (decoded.text.match(/ /g) || []).length;
      const widthPoints = (
        (measured.width - (kernUnits / 1000) * (state.fontSize || 12))
        * (state.hScale / 100) * xScale
        + (state.charSpace * decoded.text.length + state.wordSpace * spaces) * xScale
      ) * ctmXScale;

      let editable = true;
      let reason = null;
      if (streamEntry.hasInlineImage) {
        editable = false;
        reason = 'This page contains an inline image; text editing is refused here to avoid corrupting the page.';
      } else if (!font) {
        editable = false;
        reason = `Font resource "${state.fontResource || '?'}" was not found in the page resources.`;
      } else if (font.subtype === 'Type3') {
        editable = false;
        reason = 'Type3 fonts (glyphs drawn as graphics) cannot be text-edited safely.';
      } else if (isType0(font) && !font.toUnicode) {
        editable = false;
        reason = 'This is a CID/Type0 font without a ToUnicode map, so its glyphs cannot be reliably mapped to editable text.';
      } else if (isSymbolic(font) && !font.toUnicode) {
        editable = false;
        reason = 'Symbol/ZapfDingbats glyphs have no reliable Unicode text mapping.';
      } else if (decoded.unknown > 0) {
        editable = false;
        reason = 'Some glyphs in this text could not be mapped to Unicode, so editing it could silently lose characters.';
      }

      const run = {
        id: `${pageIndex}:${streamEntry.index}:${op.index}`,
        pageIndex,
        streamIndex: streamEntry.index,
        opIndex: op.index,
        operator: op.operator,
        text: decoded.text,
        x, y,
        fontSize: Math.round(effectiveFontSize * 100) / 100,
        rawFontSize: state.fontSize,
        fontResource: state.fontResource,
        baseFont: font?.baseFont || null,
        subtype: font?.subtype || null,
        colorHex: state.fillColorHex,
        widthEstimate: Math.max(0, Math.round(widthPoints * 100) / 100),
        widthIsEstimate: measured.estimate,
        editable,
        reason,
        rotated: Math.abs(state.tm[1]) > 0.01 || Math.abs(state.tm[2]) > 0.01,
        // internal state for applyTextEdits
        _font: font,
        _fillColorRaw: state.fillColorRaw,
        _lastTm: state.positionFromTm ? state.lastTm : null,
        _yScale: yScale,
        _ctmXScale: ctmXScale,
      };
      if (includeWhitespace || decoded.text.trim() !== '') runs.push(run);

      // Advance text matrix past this run for following operators.
      const advanceTextSpace = xScale ? (widthPoints / ctmXScale) / xScale : 0;
      state.tm = compose(translate(advanceTextSpace, 0), state.tm);
      state.positionFromTm = false;
    }
  }
  return { runs, streams, fonts, measure };
}

const publicRun = (run) => {
  const { _font, _fillColorRaw, _lastTm, _yScale, _ctmXScale, ...rest } = run;
  return rest;
};

/** Detect existing text runs on a page. Returns [] for scanned pages. */
export async function extractTextRuns(bytes, pageIndex) {
  const doc = await PDFDocument.load(bytes);
  if (pageIndex < 0 || pageIndex >= doc.getPageCount()) {
    throw new Error(`Page ${pageIndex + 1} does not exist (document has ${doc.getPageCount()} page(s)).`);
  }
  const { runs } = await collectRuns(doc, doc.getPage(pageIndex), pageIndex);
  return runs.map(publicRun);
}

/** Group runs into visual lines (same baseline), left to right. */
export function groupRunsIntoLines(runs) {
  const sorted = [...runs].sort((a, b) => (b.y - a.y) || (a.x - b.x));
  const lines = [];
  for (const run of sorted) {
    const tol = Math.max(2, 0.5 * (run.fontSize || 12));
    let line = lines.find((l) => Math.abs(l.y - run.y) <= tol && l.pageIndex === run.pageIndex);
    if (!line) {
      line = {
        id: `line:${run.id}`, pageIndex: run.pageIndex, runs: [],
        x: run.x, y: run.y, fontSize: run.fontSize,
      };
      lines.push(line);
    }
    line.runs.push(run);
  }
  for (const line of lines) {
    line.runs.sort((a, b) => a.x - b.x);
    line.x = line.runs[0].x;
    line.y = line.runs[0].y;
    line.fontSize = Math.max(...line.runs.map((r) => r.fontSize || 12));
    line.widthEstimate = Math.max(...line.runs.map((r) => r.x + (r.widthEstimate || 0))) - line.x;
    line.editable = line.runs.every((r) => r.editable);
    line.reason = line.runs.find((r) => !r.editable)?.reason || null;
    let text = '';
    line.runs.forEach((run, i) => {
      if (i > 0) {
        const prev = line.runs[i - 1];
        const gap = run.x - (prev.x + (prev.widthEstimate || 0));
        if (gap > 0.25 * (run.fontSize || 12) && !text.endsWith(' ') && !run.text.startsWith(' ')) text += ' ';
      }
      text += run.text;
    });
    line.text = text;
  }
  return lines.sort((a, b) => b.y - a.y);
}

// --------------------------------------------------------------- applying
function hexToRgb01(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec((hex || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}

/**
 * Apply genuine text edits to one page in a single load/save.
 * edits: [{streamIndex, opIndex, newText, fontSize?, colorHex?, align?}]
 * fontSize is the desired effective size in points; align: left|center|right.
 * Returns {bytes, method, methods, warnings}. Throws (document unchanged)
 * for unsupported characters or non-editable runs.
 */
export async function applyTextEdits(bytes, pageIndex, edits) {
  if (!edits?.length) throw new Error('No text edits to apply.');
  const doc = await PDFDocument.load(bytes);
  if (pageIndex < 0 || pageIndex >= doc.getPageCount()) {
    throw new Error(`Page ${pageIndex + 1} does not exist (document has ${doc.getPageCount()} page(s)).`);
  }
  const page = doc.getPage(pageIndex);
  const { runs, streams, measure } = await collectRuns(doc, page, pageIndex, { includeWhitespace: true });
  const runByKey = new Map(runs.map((r) => [`${r.streamIndex}:${r.opIndex}`, r]));
  const warnings = [];

  // Plan everything first: any failure leaves the document untouched.
  const planned = [];
  for (const edit of edits) {
    const run = runByKey.get(`${edit.streamIndex}:${edit.opIndex}`);
    if (!run) {
      throw new Error(`Text run ${edit.streamIndex}:${edit.opIndex} was not found on page ${pageIndex + 1}. Re-open Edit text and try again.`);
    }
    let newText = String(edit.newText ?? '');
    if (/[\r\n\t]/.test(newText)) {
      newText = newText.replace(/\s+/g, ' ');
      warnings.push('Line breaks/tabs were converted to spaces — a text run is a single line.');
    }
    if (newText !== '' && !run.editable && edit.allowFontSwapOnly !== true) {
      // Deleting (empty) is always safe; replacing non-editable text is not
      // offered by the UI. Engine callers may opt in explicitly.
      throw new Error(run.reason || 'This text cannot be edited safely.');
    }
    const plan = planTextEncoding(run._font, newText);
    if (plan.method === 'unsupported') throw new Error(plan.reason);
    planned.push({ edit, run, newText, plan });
  }

  // Font-swap resources (closest standard-14), created once per font.
  const swapResources = new Map();
  const ensureSwapResource = async (baseFont) => {
    const { standardFont, family } = closestStandardFont(baseFont);
    if (swapResources.has(standardFont)) return swapResources.get(standardFont);
    const embedded = await doc.embedFont(standardFont);
    const fontDict = ensureLocalFontDict(doc, page);
    let name = 'PPETextEdit';
    let n = 1;
    while (fontDict.get(PDFName.of(name))) { n += 1; name = `PPETextEdit${n}`; }
    fontDict.set(PDFName.of(name), embedded.ref);
    const entry = { name, standardFont, family };
    swapResources.set(standardFont, entry);
    return entry;
  };

  const replacementsByStream = new Map(); // streamIndex -> [{start,end,text}]
  const addReplacement = (streamIndex, start, end, text) => {
    if (!replacementsByStream.has(streamIndex)) replacementsByStream.set(streamIndex, []);
    replacementsByStream.get(streamIndex).push({ start, end, text });
  };
  const methods = [];
  const alignedTmOps = new Set();

  for (const { edit, run, newText, plan } of planned) {
    const streamEntry = streams[run.streamIndex];
    const op = streamEntry.operators[run.opIndex];
    if (streamEntry.hasInlineImage) {
      throw new Error('This page contains an inline image; text editing is refused here to avoid corrupting the page.');
    }
    const desiredSize = edit.fontSize ? Number(edit.fontSize) : run.fontSize;
    const rawSize = desiredSize / (run._yScale || 1);
    const sizeChanged = Math.abs(rawSize - (run.rawFontSize || rawSize)) > 0.01;
    let swap = null;
    if (plan.method === 'font-swap' && newText !== '') {
      swap = await ensureSwapResource(run.baseFont);
      warnings.push(`"${newText.slice(0, 40)}" could not be written in the original font (${run.baseFont || 'unknown'}), so the closest standard font (${swap.standardFont}) was used for that text. It may look slightly different.`);
    }

    // Alignment: shift the Tm that positioned this run.
    if ((edit.align === 'center' || edit.align === 'right') && newText !== '') {
      const tm = run._lastTm;
      const tmKey = tm ? `${tm.streamIndex}:${tm.opIndex}` : null;
      if (tm && tm.streamIndex === run.streamIndex && !alignedTmOps.has(tmKey)) {
        const measureFont = swap ? { baseFont: swap.standardFont } : run._font;
        const newMeasured = await measure(measureFont, newText, desiredSize);
        const delta = (edit.align === 'center' ? 0.5 : 1) * (run.widthEstimate - newMeasured.width);
        const tmOp = streamEntry.operators[tm.opIndex];
        const operands = [...tm.operands];
        operands[4] += delta / (run._ctmXScale || 1);
        addReplacement(run.streamIndex, tmOp.start, tmOp.end,
          `${operands.map(fmtNum).join(' ')} Tm`);
        alignedTmOps.add(tmKey);
        if (newMeasured.estimate || run.widthIsEstimate) {
          warnings.push('Alignment used estimated text widths, so it is approximate.');
        }
      } else {
        warnings.push('Alignment could not be applied: this text was not positioned by a simple Tm operator. Text was left-aligned at its original position.');
      }
    }

    const prefix = [];
    const suffix = [];
    const rgb01 = edit.colorHex ? hexToRgb01(edit.colorHex) : null;
    const colorChanged = rgb01 && edit.colorHex.toLowerCase() !== (run.colorHex || '').toLowerCase();
    if (colorChanged) {
      prefix.push(`${rgb01.map(fmtNum).join(' ')} rg`);
      suffix.push(run._fillColorRaw || '0 g');
    }
    if (swap || sizeChanged) {
      const fontName = swap ? swap.name : run.fontResource;
      prefix.push(`/${fontName} ${fmtNum(rawSize)} Tf`);
      if (run.fontResource) suffix.push(`/${run.fontResource} ${fmtNum(run.rawFontSize || rawSize)} Tf`);
    }
    if (run.operator === "'" || run.operator === '"') {
      // Preserve the move-to-next-line semantics of ' and ".
      if (run.operator === '"') {
        const nums = op.operands.filter((o) => o.type === 'number').map((o) => o.value);
        if (nums.length >= 2) prefix.push(`${fmtNum(nums[0])} Tw ${fmtNum(nums[1])} Tc`);
      }
      prefix.push('T*');
    }
    const main = `<${bytesToHex(plan.bytes)}> Tj`;
    addReplacement(run.streamIndex, op.start, op.end,
      [...prefix, main, ...suffix].join(' '));
    methods.push({
      streamIndex: run.streamIndex, opIndex: run.opIndex,
      oldText: run.text, newText, method: plan.method,
    });
  }

  // Splice replacements into each affected stream (descending offsets so
  // earlier ranges stay valid); untouched bytes are preserved exactly.
  for (const [streamIndex, replacements] of replacementsByStream.entries()) {
    const streamEntry = streams[streamIndex];
    let source = streamEntry.source;
    const sorted = [...replacements].sort((a, b) => b.start - a.start);
    for (const r of sorted) {
      source = source.slice(0, r.start) + r.text + source.slice(r.end);
    }
    const newStream = doc.context.flateStream(latin1Encode(source));
    if (streamEntry.ref) {
      doc.context.assign(streamEntry.ref, newStream);
    } else {
      const newRef = doc.context.register(newStream);
      const contents = page.node.Contents();
      if (contents instanceof PDFArray) {
        // Replace the direct-stream entry in place.
        const items = [];
        for (let i = 0; i < contents.size(); i += 1) items.push(contents.get(i));
        const rebuilt = doc.context.obj(items.map((item, i) => (i === streamIndex ? newRef : item)));
        page.node.set(PDFName.of('Contents'), rebuilt);
      } else {
        page.node.set(PDFName.of('Contents'), newRef);
      }
    }
  }

  const outBytes = await doc.save();

  // Verify: reload and confirm the new text is really in the page.
  const check = await extractTextRuns(outBytes, pageIndex);
  const joined = check.map((r) => r.text).join('\n');
  for (const { newText } of planned) {
    if (newText.trim() !== '' && !joined.includes(newText)) {
      throw new Error(`Verification failed: "${newText.slice(0, 60)}" was not found in the edited page. The document was not changed.`);
    }
  }

  return {
    bytes: outBytes,
    method: methods.some((m) => m.method === 'font-swap') ? 'font-swap' : 'in-place',
    methods,
    warnings: [...new Set(warnings)],
  };
}

function parseRunId(runId) {
  if (runId && typeof runId === 'object') {
    return { streamIndex: runId.streamIndex, opIndex: runId.opIndex };
  }
  const parts = String(runId).split(':').map(Number);
  if (parts.length === 3) return { streamIndex: parts[1], opIndex: parts[2] };
  if (parts.length === 2) return { streamIndex: parts[0], opIndex: parts[1] };
  throw new Error(`Invalid text run id "${runId}".`);
}

/** Replace one existing text run. options: {fontSize, colorHex, align}. */
export async function replaceTextRun(bytes, pageIndex, runId, newText, options = {}) {
  const { streamIndex, opIndex } = parseRunId(runId);
  return applyTextEdits(bytes, pageIndex, [{ streamIndex, opIndex, newText, ...options }]);
}

/**
 * Replace a whole visual line: full new text goes into the first run and
 * the other runs in the line are emptied, in one load/save. Mixed
 * formatting inside the line collapses to the first run's font.
 */
export async function replaceTextLine(bytes, pageIndex, lineRunIds, newText, options = {}) {
  const ids = (lineRunIds || []).map(parseRunId);
  if (!ids.length) throw new Error('No text runs in this line.');
  const edits = ids.map((id, i) => ({
    ...id,
    newText: i === 0 ? newText : '',
    ...(i === 0 ? options : {}),
  }));
  const result = await applyTextEdits(bytes, pageIndex, edits);
  if (ids.length > 1) {
    result.warnings.push('Whole-line edit: the line now uses the first run\u2019s font; mixed formatting inside the line was collapsed.');
  }
  return result;
}

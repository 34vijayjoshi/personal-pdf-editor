# Personal PDF Editor

A privacy-first, browser-only PDF viewer/editor for personal use.
**No backend, no accounts, no analytics, no tracking, no paid APIs, no API keys.**
Documents are processed locally in your browser and are never uploaded.
Your original files are never overwritten — every export is a new download.

## Run it

Requirements: Node.js 18+ and npm.

```bash
cd personal-pdf-editor
npm install
npm run dev        # local development, prints a http://localhost:5173 URL
```

Production build:

```bash
npm run build      # outputs dist/
npm run preview    # preview the production build locally
npm test           # Node unit tests for the PDF operations (27 tests)
```

### Deploy (any static host)

The build uses a relative base path (`base: './'` in `vite.config.js`), so
`dist/` works as-is on GitHub Pages project sites, Netlify, Cloudflare Pages,
or any plain web server sub-folder — no rebuild needed for a different path.

GitHub Pages example: push this folder to a repo, build (`npm run build`),
and publish the `dist/` folder (e.g. with the `gh-pages` branch or a GitHub
Actions Pages workflow). Everything, including the PDF.js worker, is bundled
locally — no CDN is needed at runtime except the optional first-time OCR
download described below.

> Serve over HTTPS (or localhost) in real use: password encryption uses the
> Web Crypto API, and IndexedDB/fullscreen behave best in a secure context.

## What it does

**Dashboard** — drag-and-drop / browse open, Merge, Split, Compress, Convert,
Organize Pages, Images→PDF cards, Recent documents, Settings (theme, stored-data
controls), session-restore prompt.

**Viewer** — canvas rendering (PDF.js), lazy page thumbnails, prev/next +
page-number input, zoom in/out/fit, rotate current page, fullscreen reading,
full-text search with result snippets and jump-to-page, document
info/metadata viewer, rename-on-export, print (opens the exported PDF in a
new tab for the browser's print dialog).

**True existing-text editing** — click **✏️ Edit text**, and existing text on
the page becomes clickable (blue boxes; amber = cannot be edited safely, click
for the reason). Click a text run — or a whole visual line in Whole-line
mode — edit it in place, then Apply / Enter / click outside (Esc cancels,
Delete removes the text). Font size, colour and alignment (left/centre/right,
approximate) can be changed with the edit. This is genuine content-stream
editing, not an overlay: the original text-showing operator (`Tj`/`TJ`/`'`/`"`)
in the page content stream is rewritten, so the exported PDF contains the new
text as real selectable text and the old text is removed from the file. See
"How true text editing works" below. Works page by page across multi-page
documents; undo/redo covers text edits.

**Editing (overlay, separate)** — add text (size, standard-font family, colour,
alignment), cover-and-replace, highlight, underline, strikethrough, freehand
draw, rectangle, ellipse, line, arrow, comment notes, insert image
(JPG/PNG/WebP), signature (draw pad or upload), stamps
(APPROVED/DRAFT/CONFIDENTIAL/PAID/RECEIVED/COPY). Select/move/duplicate/delete
annotations, annotation list per page, before/after overlay toggle,
undo/redo (annotations and page operations).

**Page management** — insert blank (before/after), delete, duplicate,
drag-and-drop reorder (plus ←/→ buttons), rotate individual/selected pages,
extract selected pages or a typed range (`1-3,5,8-10`), split every N pages
or by ranges (`1-2; 3-5`), merge multiple PDFs (reorder/remove before
merging, or append to the open document).

**Conversion** — images (JPG/PNG/WebP) → PDF; current/all pages → PNG/JPG;
PDF → text (.txt with per-page headings); optional OCR of the current page
(Tesseract.js, lazy-loaded); **OCR whole document → searchable PDF** (every
page OCR'd with per-page progress, downloaded as page images with an
invisible selectable/searchable text layer over the words).

**Fill PDF forms** — Forms panel lists the PDF's AcroForm fields (text,
multiline, checkbox, radio, dropdown, option list; read-only fields shown
disabled, button/signature fields explained, not faked). Download **filled**
(fields stay editable) or **flattened** (values baked in, fields removed —
for submitting). XFA forms are detected and refused with an explanation
rather than producing a broken file. Overlay annotations are not included
in form downloads.

**Security & finishing** — AES-256 password-protect the export; remove a
password when you know it; permanent redaction (see below); diagonal
watermark (text/opacity/size/colour); page numbers; header/footer;
metadata editing (title/author/subject/keywords) on export.

**Compression** — (a) lossless resave with object streams, (b) optional
raster/JPEG recompression with quality + scale sliders, (c) **compress to a
target size** (under 100/200/500 KB presets or a custom KB value, for portal
upload limits): lossless is tried first, then raster scale/quality steps
until under target. Achieved size is shown; success is claimed only when
actually at/under target, otherwise the smallest achieved size is reported
as still over. Original vs result sizes are shown before download,
including when the result is *larger*.

**UX** — light/dark theme (persisted), left tool rail, top toolbar, right
panel (Edit/Pages/Search/Finish/Security/Forms/Convert/Info), responsive layout
with collapsible panels, toasts, loading overlay, file validation
(type/empty/large-file warnings, corrupt/encrypted handling), tooltips,
keyboard shortcuts (Ctrl/Cmd+O open, Ctrl/Cmd+S export, Ctrl/Cmd+Z/Y
undo/redo, ←/→ pages, +/− zoom, Delete removes selected annotation).

**Session recovery** — the working document + annotations auto-save
(debounced) to IndexedDB in this browser only, with a restore prompt on
return and delete controls. Files over 25 MB are not stored (you are told).
Password-protected documents are deliberately **not** auto-saved or kept in
Recent, because that would store a decrypted copy.

## How true text editing works

`src/lib/textEdit.js` is a pure, Node-testable PDF text-editing engine:

1. **Parse** each page content stream into operators, keeping the raw byte
   range of every operator. Untouched operators are spliced back
   byte-identical; only the edited operator is rewritten. Literal strings
   (escapes/nested parens), hex strings, `TJ` arrays, names, dictionaries and
   comments are tokenized; inline images (`BI…ID…EI`) are consumed raw and
   pages containing them are refused for text editing rather than risking
   corruption.
2. **Track text state** (`BT/ET`, `Tf`, `Tm`, `Td/TD/T*`, `TL`, `Tc/Tw/Tz`,
   fill colour, `cm` CTM, `q/Q`) to locate every text-showing operator and
   its baseline position, font and size.
3. **Decode** the string through the font's encoding: WinAnsi, `/Differences`
   glyph names, or the font's `/ToUnicode` CMap (`bfchar`/`bfrange`) — the
   latter is required for Type0/CID fonts. Runs that cannot be decoded
   reliably are shown but marked not editable, with the reason.
4. **Replace** the operator's string, re-encoded in the same font encoding
   (*in-place*). If the original — usually subset — font cannot encode the
   new characters but they are WinAnsi-encodable, the closest standard-14
   font (Helvetica/Times/Courier × bold/italic, guessed from the BaseFont
   name) is added as a page resource and the operator is wrapped in `Tf`
   switches (*font-swap*, with a warning; still a genuine replacement, never
   a cover rectangle). Characters no available encoding supports (e.g.
   Bengali/Devanagari/CJK) produce a clear error and the document is left
   unchanged. Empty replacement deletes the text. The result is verified by
   reloading and re-extracting before it is accepted.
5. **Whole-line mode** groups runs on the same baseline; the new text goes
   into the first run and the others are emptied in one load/save (mixed
   formatting inside the line collapses to the first run's font).

## Honest limitations (by design — nothing is faked)

- **True text editing is operator editing, not a word processor.**
  Surrounding text does **not** reflow; a much longer replacement can overlap
  following text or run off the page, and paragraph reconstruction is not
  attempted. Whole-line mode is the paragraph-ish workaround. Text inside
  Form XObjects is not detected. Type3 fonts, Type0/CID fonts without
  `/ToUnicode`, Symbol/ZapfDingbats without `/ToUnicode`, glyphs with no
  Unicode mapping, and pages with inline images are marked not editable with
  a reason instead of silently producing wrong output. Scanned pages have no
  text operators: the UI says so and offers OCR, warning that reconstruction
  may not preserve layout. Clickable box widths are estimates for
  non-standard fonts (positions are exact).
- **Overlay tools are still overlays.** Added text, cover-and-replace,
  stamps, notes, drawings and signatures are drawn *on top of* the original
  page. Original text glyphs are not modified or removed by covering them;
  the UI says so where it matters. Use **Edit text** to truly replace text,
  or redaction to remove content.
- **Redaction is permanent but rasterizes.** Marked pages are rendered at 3×,
  black boxes are painted into the image, and those pages are rebuilt as
  image pages. The hidden content is truly gone — and so is the entire text
  layer of those pages (no selection/search there). Overlay annotations on
  those pages are not baked into the image.
- **Password protection is real, with caveats.** Upstream pdf-lib cannot
  encrypt, so this app uses the maintained fork
  [`@cantoo/pdf-lib`](https://www.npmjs.com/package/@cantoo/pdf-lib), which
  supports AES-256 encryption/decryption. An encrypt → wrong-password-fails →
  decrypt round-trip is covered by the test suite. Removing a password copies
  pages into a fresh document, so bookmarks/outlines may not carry over.
  There is no password recovery if you forget a password you set.
- **Signature = image overlay**, not a cryptographic digital signature.
- **Compression can make files larger** (especially lossless resave of an
  already-optimized PDF). Sizes are shown; raster mode destroys the text
  layer and is labelled as such.
- **OCR** is English-only as configured, accuracy varies, and the **first**
  OCR use downloads the Tesseract engine + language data from a CDN. Your
  page image is processed locally and is not uploaded. Everything else works
  fully offline after the page loads.
- **Fonts** for added text are the 8 standard PDF fonts (Helvetica/Times/
  Courier families), and true text editing can only write characters the
  original font encoding or a standard font supports (Latin/WinAnsi).
  Custom/embedded Unicode font embedding is not included, so replacement
  text in scripts like Devanagari/Bengali/CJK is refused with a clear error
  (document unchanged) rather than silently dropped. A bad overlay annotation
  in such a script is skipped rather than failing the whole export.
- **Rotated pages:** overlay coordinates assume the page's unrotated size;
  annotations placed on a page you rotated may export offset. Rotate first,
  then annotate, and check the export. True text editing boxes are disabled
  on rotated pages (rotate back to 0° first) so they cannot mislead.
- **Multiple downloads** (split parts, all-pages-as-images) download files
  sequentially; browsers may ask permission for multiple downloads.
- **Deleting stored documents** removes the IndexedDB copy in this browser.
  That is not a guaranteed secure erase of the underlying disk data.
- Very large PDFs (100+ MB / thousands of pages) will be slow; thumbnails
  render lazily, but page operations load the whole file into memory.
- XFA forms cannot be filled (detected and explained); cryptographic
  signature fields cannot be signed. No multi-tab documents, no batch processing,
  no cloud sync — intentionally out of scope for a personal local tool.

## Architecture

```
personal-pdf-editor/
├── index.html
├── package.json
├── vite.config.js          # relative base, pdf.js/pdflib code-split chunks
├── tailwind.config.js / postcss.config.js
├── src/
│   ├── main.jsx
│   ├── App.jsx             # UI: dashboard, editor, panels, modals, tools
│   ├── index.css           # Tailwind + shared button/input classes
│   ├── components/
│   │   └── ui.jsx          # Toasts, Modal, lazy Thumb, SignaturePad, DropZone
│   └── lib/
│       ├── pdfOps.js       # PURE pdf-lib operations (no DOM) — Node-testable
│       ├── textEdit.js     # PURE genuine text editing engine — Node-testable
│       ├── pdfjs.js        # PDF.js render / text / search / rasterize
│       ├── storage.js      # IndexedDB recent + session (browser-local)
│       └── files.js        # download, validation, image preparation
└── tests/
    ├── pdfOps.test.mjs     # node --test; sample PDFs generated in-test
    └── textEdit.test.mjs   # true text editing incl. acceptance test
```

Key design points:

- Annotation coordinates are stored normalized (0–1, top-left origin) and
  converted to PDF points (bottom-left origin) in exactly one place
  (`normalizedToPdfRect`/`normalizedToPdfPoint` in `pdfOps.js`), covered by
  a unit test.
- All document mutations go through pure functions in `pdfOps.js` that take
  bytes and return new bytes; the UI keeps a working copy and an undo stack
  of `{bytes, annotations}` snapshots. The original file is never touched.
- PDF.js and pdf-lib are split into separate chunks; Tesseract.js is a lazy
  dynamic import, loaded only when OCR is used.

## Dependencies

Runtime: `react`, `react-dom`, `pdfjs-dist` (rendering/text extraction),
`@cantoo/pdf-lib` (modification + AES-256 encryption; maintained pdf-lib
fork), `tesseract.js` (optional OCR, lazy).

Dev: `vite`, `@vitejs/plugin-react`, `tailwindcss` v3, `postcss`,
`autoprefixer`. JavaScript only, no TypeScript.

## Tests

`npm test` runs 27 Node tests (10 against `src/lib/pdfOps.js`, 11 against
`src/lib/textEdit.js`, 6 against the form/target-size/searchable-PDF
features in `src/lib/forms.js` + `src/lib/pdfOps.js`) with programmatically generated sample PDFs (no
personal documents):

1. Coordinate transform (normalized top-left → PDF bottom-left)
2. Merge page count
3. Extract + split by ranges and every-N (+ range-parse errors)
4. Delete / duplicate / reorder / insert blank / rotate
5. Overlay export with every annotation type + watermark/page
   numbers/header/footer/metadata (output reloads, metadata verified;
   redact annotations verified *not* drawn as overlays)
6. Images→PDF from a generated PNG
7. Metadata set/read round-trip
8. Lossless compression output reloads
9. Redaction page-rebuild (pure part; the rasterize-and-black-out step uses
   PDF.js canvas rendering and is browser-only)
10. Password protect/remove round-trip, including wrong-password rejection
11. **Acceptance:** sample with `Name: Rahul Sharma` / `Age: 25` /
    `Address: Kolkata` — replace name with `Shubha Karmakar` and age with
    `22`; new text present, old text absent from the decoded content stream,
    and PDF.js independently extracts the new selectable text
12. Content-stream tokenizer (strings/arrays/dicts/comments preserved)
13. `TJ` arrays, literal-string escapes and hex-string runs edited
14. Delete text; font-size and colour changes written to the stream
15. Line grouping; whole-line edit empties the other runs
16. Encoding decisions: in-place vs font-swap vs unsupported
17. Font-swap integration (Differences font missing a needed letter)
18. Unsupported characters (Bengali) throw clearly, document unchanged
19. Multi-page edit leaves the other page's content stream byte-identical
20. Image-only (scanned-like) page returns no text runs
21. Centre alignment shifts the `Tm` operator as expected

Latest run: **27 pass, 0 fail.** The acceptance flow was also verified in
headless Chrome against the built app (upload sample → Edit text → click
name run → replace → click age run → replace → Export → downloaded PDF
re-extracted with the new text and no old name; zero page errors).
`npm run build` succeeds; `dist/` is about
2.5 MB total, of which the PDF.js worker is ~1.3 MB (loaded in a worker
thread) and pdf-lib ~0.55 MB (gzip ~0.24 MB).

## Privacy summary

- Documents never leave the device; there is no server component at all.
- No analytics, tracking, accounts, or API keys.
- Recent documents and the auto-saved session live only in this browser's
  IndexedDB, with visible delete controls and confirmations.
- The single network exception is the first OCR use fetching engine/language
  files from a CDN (your document is not uploaded), disclosed in the UI
  before it runs.

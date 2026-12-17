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
npm test           # Node unit tests for the PDF operations (10 tests)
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

**Editing (overlay)** — add text (size, standard-font family, colour,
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
(Tesseract.js, lazy-loaded).

**Security & finishing** — AES-256 password-protect the export; remove a
password when you know it; permanent redaction (see below); diagonal
watermark (text/opacity/size/colour); page numbers; header/footer;
metadata editing (title/author/subject/keywords) on export.

**Compression** — (a) lossless resave with object streams, (b) optional
raster/JPEG recompression with quality + scale sliders. Original vs result
sizes are shown before download, including when the result is *larger*.

**UX** — light/dark theme (persisted), left tool rail, top toolbar, right
panel (Edit/Pages/Search/Finish/Security/Convert/Info), responsive layout
with collapsible panels, toasts, loading overlay, file validation
(type/empty/large-file warnings, corrupt/encrypted handling), tooltips,
keyboard shortcuts (Ctrl/Cmd+O open, Ctrl/Cmd+S export, Ctrl/Cmd+Z/Y
undo/redo, ←/→ pages, +/− zoom, Delete removes selected annotation).

**Session recovery** — the working document + annotations auto-save
(debounced) to IndexedDB in this browser only, with a restore prompt on
return and delete controls. Files over 25 MB are not stored (you are told).
Password-protected documents are deliberately **not** auto-saved or kept in
Recent, because that would store a decrypted copy.

## Honest limitations (by design — nothing is faked)

- **Overlay editing is not true text editing.** Added text, cover-and-replace,
  stamps, notes, drawings and signatures are drawn *on top of* the original
  page. Original text glyphs are not modified or removed by covering them;
  the UI says so where it matters. Use redaction to remove content.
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
  Courier families). Custom/embedded font upload is not included. Text in
  scripts those fonts cannot encode (e.g. Devanagari/Bengali) may fail to
  draw — a bad annotation is skipped rather than failing the whole export.
- **Rotated pages:** overlay coordinates assume the page's unrotated size;
  annotations placed on a page you rotated may export offset. Rotate first,
  then annotate, and check the export.
- **Multiple downloads** (split parts, all-pages-as-images) download files
  sequentially; browsers may ask permission for multiple downloads.
- **Deleting stored documents** removes the IndexedDB copy in this browser.
  That is not a guaranteed secure erase of the underlying disk data.
- Very large PDFs (100+ MB / thousands of pages) will be slow; thumbnails
  render lazily, but page operations load the whole file into memory.
- No form-filling (AcroForm), no multi-tab documents, no batch processing,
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
│       ├── pdfjs.js        # PDF.js render / text / search / rasterize
│       ├── storage.js      # IndexedDB recent + session (browser-local)
│       └── files.js        # download, validation, image preparation
└── tests/
    └── pdfOps.test.mjs     # node --test; sample PDFs generated in-test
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

`npm test` runs 10 Node tests against `src/lib/pdfOps.js` with
programmatically generated sample PDFs (no personal documents):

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

Latest run: **10 pass, 0 fail.** `npm run build` succeeds; `dist/` is about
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

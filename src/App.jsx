import React, {
  useCallback, useEffect, useMemo, useRef, useState,
} from 'react';
import * as ops from './lib/pdfOps.js';
import {
  loadPdfJs, renderPage, getPageSize, extractAllText, searchText, rasterizePage,
} from './lib/pdfjs.js';
import {
  downloadBytes, downloadText, formatBytes, validatePdfFile, fileToBytes,
  baseName, imageFileToEmbeddable, fileToDataUrl, MAX_WARN_BYTES, MAX_STORE_BYTES,
} from './lib/files.js';
import { storage } from './lib/storage.js';
import {
  extractTextRuns, replaceTextRun, replaceTextLine, groupRunsIntoLines,
} from './lib/textEdit.js';
import { Toasts, Modal, Thumb, SignaturePad, DropZone } from './components/ui.jsx';
import { listFormFields, fillForm } from './lib/forms.js';

const TOOLS = [
  { id: 'select', label: 'Select', icon: '↖', hint: 'Select, move annotations' },
  { id: 'text', label: 'Add text', icon: 'T', hint: 'Click page, type text (overlay)' },
  { id: 'cover', label: 'Cover', icon: '▭', hint: 'Cover+replace: drag over old text, type new (overlay — old text stays underneath; use Edit text for true replacement)' },
  { id: 'highlight', label: 'Highlight', icon: '🖍', hint: 'Drag a translucent highlight box' },
  { id: 'underline', label: 'Underline', icon: 'U̲', hint: 'Drag a line under text' },
  { id: 'strike', label: 'Strike', icon: 'S̶', hint: 'Strikethrough: drag a line through text' },
  { id: 'draw', label: 'Draw', icon: '✎', hint: 'Freehand drawing' },
  { id: 'rect', label: 'Rectangle', icon: '▢', hint: 'Drag a rectangle' },
  { id: 'ellipse', label: 'Ellipse', icon: '◯', hint: 'Drag an ellipse' },
  { id: 'line', label: 'Line', icon: '╱', hint: 'Drag a straight line' },
  { id: 'arrow', label: 'Arrow', icon: '➜', hint: 'Drag an arrow' },
  { id: 'note', label: 'Note', icon: '🗒', hint: 'Click page, write a comment note' },
  { id: 'image', label: 'Image', icon: '🖼', hint: 'Insert an image, click page to place' },
  { id: 'signature', label: 'Signature', icon: '✍', hint: 'Draw or upload signature, click page to place' },
  { id: 'stamp', label: 'Stamp', icon: '⬢', hint: 'Click page to stamp Approved / Draft / Confidential' },
  { id: 'redact', label: 'Redact', icon: '⬛', hint: 'Drag boxes over sensitive info, then Apply redactions (permanent)' },
];

const uid = () => Math.random().toString(36).slice(2, 10);
const clamp01 = (v) => Math.min(1, Math.max(0, v));

export default function App() {
  const [theme, setTheme] = useState(() => localStorage.getItem('ppe-theme') || 'light');
  const [screen, setScreen] = useState('home');
  const [panel, setPanel] = useState('properties'); // properties|pages|organize|search|finish|security|convert|info
  const [showPanel, setShowPanel] = useState(true);
  const [showThumbs, setShowThumbs] = useState(true);
  const [toasts, setToasts] = useState([]);
  const [busy, setBusy] = useState('');
  const [modal, setModal] = useState(null); // {kind, ...}

  // document
  const [doc, setDoc] = useState(null); // {name, bytes, pdf, pageCount, metadata, wasEncrypted}
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState({ width: 595, height: 842 });
  const [zoom, setZoom] = useState(1);
  const [annotations, setAnnotations] = useState([]);
  const [selectedId, setSelectedId] = useState(null);
  const [tool, setTool] = useState('select');
  const [draft, setDraft] = useState(null);
  const [pendingImage, setPendingImage] = useState(null); // {dataUrl, aspect, type}
  const [showEdits, setShowEdits] = useState(true);
  const [exportName, setExportName] = useState('document-edited');

  const [settings, setSettings] = useState({
    color: '#cc0000', fontSize: 16, fontFamily: 'Helvetica', align: 'left',
    strokeWidth: 2, opacity: 0.35, coverColor: '#ffffff', fill: false,
    stamp: 'APPROVED', stampColor: '#059669',
  });
  const [finish, setFinish] = useState({
    watermarkOn: false, watermarkText: 'DRAFT', watermarkOpacity: 0.15, watermarkSize: 54, watermarkColor: '#888888',
    pageNumbers: false, pageNumberFormat: 'Page {n} of {total}',
    header: '', footer: '',
    metaTitle: '', metaAuthor: '', metaSubject: '', metaKeywords: '',
  });
  const [protect, setProtect] = useState({ on: false, user: '', owner: '' });
  const [search, setSearch] = useState({ query: '', results: [], done: false });
  const [recent, setRecent] = useState([]);
  const [sessionInfo, setSessionInfo] = useState(null);
  // genuine existing-text editing (content-stream, not overlay)
  const [textEditMode, setTextEditMode] = useState(false);
  const [textEditGrouping, setTextEditGrouping] = useState('run'); // run|line
  const [textRuns, setTextRuns] = useState([]);
  const [textRunsError, setTextRunsError] = useState('');
  const [textRunsLoading, setTextRunsLoading] = useState(false);
  const [editingText, setEditingText] = useState(null); // {key,runs,text,fontSize,colorHex,align,origFontSize,origColorHex,x,y,widthEstimate}
  const [historyTick, setHistoryTick] = useState(0);

  const canvasRef = useRef(null);
  const editorRef = useRef(null);
  const openInputRef = useRef(null);
  const historyRef = useRef({ undo: [], redo: [] });
  const renderBusyRef = useRef(false);
  const renderAgainRef = useRef(false);
  const dragRef = useRef(null);
  const quotaWarnedRef = useRef(false);
  const pendingOpenPanelRef = useRef(null);
  const pendingTextEditRef = useRef(false);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
    localStorage.setItem('ppe-theme', theme);
  }, [theme]);

  const toast = useCallback((message, kind = 'success') => {
    const id = uid();
    setToasts((t) => {
      // Dedupe identical toasts (replace, don't stack) and cap at 3 visible.
      const rest = t.filter((x) => !(x.message === message && x.kind === kind));
      return [...rest.slice(-2), { id, message, kind }];
    });
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), 6000);
  }, []);

  const refreshRecent = useCallback(async () => {
    try { setRecent(await storage.listRecent()); } catch { /* IndexedDB unavailable */ }
  }, []);

  useEffect(() => {
    refreshRecent();
    storage.loadSession().then((s) => { if (s?.bytes) setSessionInfo(s); }).catch(() => {});
  }, [refreshRecent]);

  // ---------------------------------------------------------- history
  const pushHistory = useCallback(() => {
    if (!doc) return;
    historyRef.current.undo.push({ bytes: doc.bytes, annotations, name: doc.name });
    if (historyRef.current.undo.length > 30) historyRef.current.undo.shift();
    historyRef.current.redo = [];
    setHistoryTick((n) => n + 1);
  }, [doc, annotations]);

  const restoreSnapshot = useCallback(async (snap) => {
    setAnnotations(snap.annotations);
    setSelectedId(null);
    if (doc && snap.bytes !== doc.bytes) {
      const pdf = await loadPdfJs(snap.bytes);
      const metadata = await ops.readMetadata(snap.bytes).catch(() => doc.metadata);
      setDoc({ ...doc, bytes: snap.bytes, pdf, pageCount: pdf.numPages, metadata });
      setPage((p) => Math.min(p, pdf.numPages - 1));
    }
  }, [doc]);

  const undo = useCallback(async () => {
    const snap = historyRef.current.undo.pop();
    if (!snap || !doc) return;
    historyRef.current.redo.push({ bytes: doc.bytes, annotations, name: doc.name });
    await restoreSnapshot(snap);
    setHistoryTick((n) => n + 1);
  }, [doc, annotations, restoreSnapshot]);

  const redo = useCallback(async () => {
    const snap = historyRef.current.redo.pop();
    if (!snap || !doc) return;
    historyRef.current.undo.push({ bytes: doc.bytes, annotations, name: doc.name });
    await restoreSnapshot(snap);
    setHistoryTick((n) => n + 1);
  }, [doc, annotations, restoreSnapshot]);

  // ---------------------------------------------------------- open / load
  const installDocument = useCallback(async (name, bytes, { annotations: anns = [], startPage = 0, wasEncrypted = false, saveRecent = true } = {}) => {
    const pdf = await loadPdfJs(bytes);
    const metadata = await ops.readMetadata(bytes).catch(() => ({}));
    setDoc({ name, bytes, pdf, pageCount: pdf.numPages, metadata, wasEncrypted });
    setAnnotations(anns);
    setSelectedId(null);
    setPage(Math.min(startPage, pdf.numPages - 1));
    setExportName(`${baseName(name)}-edited`);
    setFinish((f) => ({
      ...f,
      metaTitle: metadata.title || '', metaAuthor: metadata.author || '',
      metaSubject: metadata.subject || '', metaKeywords: metadata.keywords || '',
    }));
    historyRef.current = { undo: [], redo: [] };
    setHistoryTick((n) => n + 1);
    setScreen('editor');
    if (pendingOpenPanelRef.current) {
      setPanel(pendingOpenPanelRef.current);
      pendingOpenPanelRef.current = null;
    }
    if (pendingTextEditRef.current) {
      pendingTextEditRef.current = false;
      setTextEditMode(true);
      setPanel('properties');
      setShowPanel(true);
    }
    if (saveRecent && wasEncrypted) {
      toast('For safety, this password-protected document will NOT be kept in Recent or session auto-save (that would store a decrypted copy in the browser). Export before closing.', 'warn');
    } else if (saveRecent) {
      if (bytes.length <= MAX_STORE_BYTES) {
        try {
          await storage.saveRecent({
            id: `${name}-${bytes.length}`, name, size: bytes.length,
            pageCount: pdf.numPages, openedAt: Date.now(), bytes,
          });
          refreshRecent();
        } catch {
          toast('Could not save to Recent documents (browser storage full or blocked). The document itself opened fine.', 'warn');
        }
      } else {
        toast(`This file is ${formatBytes(bytes.length)} — too large to keep in Recent/session storage, so it will not be auto-saved. Editing still works.`, 'warn');
      }
    }
    return pdf;
  }, [refreshRecent, toast]);

  const openBytes = useCallback(async (name, bytes, opts = {}) => {
    setBusy('Opening PDF…');
    try {
      // Probe with pdf.js first so encrypted files trigger a password prompt.
      try {
        const probe = await loadPdfJs(bytes, opts.password);
        await probe.destroy?.();
      } catch (err) {
        if (err?.name === 'PasswordException') {
          setModal({
            kind: 'password-open', name, bytes,
            error: opts.password ? 'Wrong password. Try again.' : '',
          });
          return;
        }
        throw err;
      }
      let working = bytes;
      let wasEncrypted = false;
      if (opts.password) {
        // Decrypt into a working copy so editing/export work. Original untouched.
        working = await ops.decryptPdf(bytes, opts.password);
        wasEncrypted = true;
        toast('Password accepted. You are editing a decrypted working copy — your original file is unchanged. Use Security → Protect to re-apply a password on export.');
      }
      await installDocument(name, working, { ...opts, wasEncrypted });
      toast(`Opened "${name}".`);
    } catch (err) {
      console.error(err);
      toast(`Could not open "${name}": ${err.message || 'file may be corrupt or not a real PDF.'}`, 'error');
    } finally {
      setBusy('');
    }
  }, [installDocument, toast]);

  const openFiles = useCallback(async (files) => {
    const file = files[0];
    if (!file) return;
    const problem = validatePdfFile(file);
    if (problem) { toast(problem, 'error'); return; }
    if (file.size > MAX_WARN_BYTES) {
      toast(`Large file (${formatBytes(file.size)}). It may be slow and will not be auto-saved.`, 'warn');
    }
    const bytes = await fileToBytes(file);
    await openBytes(file.name, bytes);
  }, [openBytes, toast]);

  // autosave session (debounced)
  useEffect(() => {
    if (!doc || doc.wasEncrypted || doc.bytes.length > MAX_STORE_BYTES) return undefined;
    const t = setTimeout(async () => {
      try {
        await storage.saveSession({
          name: doc.name, bytes: doc.bytes, annotations, page, savedAt: Date.now(),
        });
      } catch {
        if (!quotaWarnedRef.current) {
          quotaWarnedRef.current = true;
          toast('Session auto-save failed (browser storage quota). Export your work to keep it safe.', 'warn');
        }
      }
    }, 1500);
    return () => clearTimeout(t);
  }, [doc, annotations, page, toast]);

  // ---------------------------------------------------------- rendering
  const renderCurrent = useCallback(async () => {
    if (!doc || !canvasRef.current || screen !== 'editor') return;
    if (renderBusyRef.current) { renderAgainRef.current = true; return; }
    renderBusyRef.current = true;
    try {
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const size = await renderPage(doc.pdf, page, canvasRef.current, zoom * dpr);
      setPageSize(size);
    } catch (err) {
      console.error(err);
    } finally {
      renderBusyRef.current = false;
      if (renderAgainRef.current) {
        renderAgainRef.current = false;
        renderCurrent();
      }
    }
  }, [doc, page, zoom, screen]);

  useEffect(() => { renderCurrent(); }, [renderCurrent]);

  const fitWidth = useCallback(async () => {
    if (!doc) return;
    const size = await getPageSize(doc.pdf, page);
    const containerW = editorRef.current?.querySelector('[data-canvas-wrap]')?.clientWidth || 800;
    setZoom(Math.max(0.2, Math.min(3, (containerW - 32) / size.width)));
  }, [doc, page]);

  // ---------------------------------------------------------- export
  const buildExportBytes = useCallback(async ({ withPassword = true } = {}) => {
    const redactCount = annotations.filter((a) => a.type === 'redact').length;
    if (redactCount > 0) {
      throw new Error(`You have ${redactCount} unapplied redaction box(es). Apply redactions first (Security panel) — exporting now would leave the sensitive text in the file.`);
    }
    return ops.applyOverlays(doc.bytes, annotations, {
      watermark: finish.watermarkOn && finish.watermarkText
        ? { text: finish.watermarkText, opacity: finish.watermarkOpacity, size: finish.watermarkSize, color: finish.watermarkColor }
        : null,
      pageNumbers: finish.pageNumbers ? { format: finish.pageNumberFormat } : null,
      header: finish.header || null,
      footer: finish.footer || null,
      metadata: {
        title: finish.metaTitle, author: finish.metaAuthor,
        subject: finish.metaSubject, keywords: finish.metaKeywords,
      },
      password: withPassword && protect.on && protect.user
        ? { user: protect.user, owner: protect.owner }
        : null,
    });
  }, [doc, annotations, finish, protect]);

  const exportPdf = useCallback(async () => {
    if (!doc) return;
    if (protect.on && !protect.user) { toast('Password protection is on but no password is set (Security panel).', 'error'); setPanel('security'); return; }
    setBusy('Building exported PDF…');
    try {
      const bytes = await buildExportBytes();
      downloadBytes(bytes, `${baseName(exportName) || 'document'}.pdf`);
      toast(`Exported ${formatBytes(bytes.length)}${protect.on ? ' (password-protected)' : ''}. Your original file was not changed.`);
    } catch (err) {
      toast(err.message, 'error');
    } finally { setBusy(''); }
  }, [doc, buildExportBytes, exportName, protect, toast]);

  const printPdf = useCallback(async () => {
    if (!doc) return;
    setBusy('Preparing print copy…');
    try {
      const bytes = await buildExportBytes({ withPassword: false });
      const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
      const win = window.open(url, '_blank');
      if (!win) toast('Popup blocked — allow popups for this site, or Export and print the file.', 'warn');
      else toast('Opened print copy in a new tab. Use that tab\u2019s print button (Ctrl/Cmd+P).');
      setTimeout(() => URL.revokeObjectURL(url), 60000);
    } catch (err) {
      toast(err.message, 'error');
    } finally { setBusy(''); }
  }, [doc, buildExportBytes, toast]);

  // ---------------------------------------------------------- page operations
  const replaceWorkingBytes = useCallback(async (newBytes, newAnnotations, message) => {
    const pdf = await loadPdfJs(newBytes);
    const metadata = await ops.readMetadata(newBytes).catch(() => doc.metadata);
    setDoc({ ...doc, bytes: newBytes, pdf, pageCount: pdf.numPages, metadata });
    if (newAnnotations) setAnnotations(newAnnotations);
    setPage((p) => Math.min(p, pdf.numPages - 1));
    setSelectedId(null);
    if (message) toast(message);
  }, [doc, toast]);

  const pageOp = useCallback(async (fn, remap, message) => {
    if (!doc) return;
    pushHistory();
    setBusy('Updating pages…');
    try {
      const newBytes = await fn(doc.bytes);
      await replaceWorkingBytes(newBytes, remap ? remap(annotations) : annotations, message);
    } catch (err) {
      toast(err.message, 'error');
    } finally { setBusy(''); }
  }, [doc, annotations, pushHistory, replaceWorkingBytes, toast]);

  const remapAfterDelete = (deleted) => (anns) => anns
    .filter((a) => !deleted.includes(a.page))
    .map((a) => ({ ...a, page: a.page - deleted.filter((d) => d < a.page).length }));
  const remapAfterInsert = (at) => (anns) => anns.map((a) => (a.page >= at ? { ...a, page: a.page + 1 } : a));
  const remapAfterReorder = (order) => (anns) => anns.map((a) => ({ ...a, page: order.indexOf(a.page) }));

  // ------------------------------------------- genuine existing-text edit
  const pageRotated = Boolean(pageSize.rotation && pageSize.rotation % 360 !== 0);

  useEffect(() => {
    setEditingText(null);
    if (!textEditMode || !doc || screen !== 'editor') {
      setTextRuns([]);
      setTextRunsError('');
      return undefined;
    }
    let cancelled = false;
    setTextRunsLoading(true);
    extractTextRuns(doc.bytes, page)
      .then((runs) => {
        if (cancelled) return;
        setTextRuns(runs);
        setTextRunsError('');
      })
      .catch((err) => {
        if (cancelled) return;
        setTextRuns([]);
        setTextRunsError(err.message || 'Could not detect existing text on this page.');
      })
      .finally(() => { if (!cancelled) setTextRunsLoading(false); });
    return () => { cancelled = true; };
  }, [textEditMode, doc, page, screen]);

  const textEditItems = useMemo(() => {
    if (textEditGrouping === 'line') {
      return groupRunsIntoLines(textRuns).map((line) => ({ ...line, key: line.id }));
    }
    return textRuns.map((run) => ({ ...run, key: run.id, runs: [run] }));
  }, [textRuns, textEditGrouping]);

  const startEditingText = useCallback((item) => {
    if (!item.editable) {
      toast(item.reason || 'This text cannot be edited safely.', 'warn');
      return;
    }
    setEditingText({
      key: item.key,
      runs: item.runs,
      text: item.text,
      fontSize: Math.round(item.fontSize || 12),
      origFontSize: Math.round(item.fontSize || 12),
      colorHex: item.runs[0]?.colorHex || '#000000',
      origColorHex: item.runs[0]?.colorHex || '#000000',
      align: 'left',
      x: item.x,
      y: item.y,
      widthEstimate: item.widthEstimate || 80,
    });
  }, [toast]);

  const applyEditingText = useCallback(async (overrideText) => {
    if (!doc || !editingText) return false;
    const newText = overrideText !== undefined ? overrideText : editingText.text;
    const options = { align: editingText.align };
    if (editingText.fontSize !== editingText.origFontSize) options.fontSize = editingText.fontSize;
    if (editingText.colorHex.toLowerCase() !== editingText.origColorHex.toLowerCase()) {
      options.colorHex = editingText.colorHex;
    }
    setBusy('Replacing text in the PDF content stream…');
    try {
      const result = editingText.runs.length > 1
        ? await replaceTextLine(doc.bytes, page, editingText.runs.map((r) => r.id), newText, options)
        : await replaceTextRun(doc.bytes, page, editingText.runs[0].id, newText, options);
      pushHistory();
      setEditingText(null);
      await replaceWorkingBytes(result.bytes, annotations, null);
      const methodText = result.method === 'font-swap'
        ? 'Text replaced in the PDF (font-swap: closest standard font used, see warning). Export to save.'
        : 'Text replaced in the PDF content stream — the old text is gone, not covered. Export to save.';
      toast(methodText);
      result.warnings.forEach((w) => toast(w, 'warn'));
      return true;
    } catch (err) {
      toast(`Text edit failed: ${err.message}`, 'error');
      return false;
    } finally {
      setBusy('');
    }
  }, [doc, editingText, page, annotations, pushHistory, replaceWorkingBytes, toast]);

  const onTextRunClick = useCallback(async (item) => {
    if (editingText && editingText.key !== item.key) {
      // Apply the current edit first; run ids change after an edit, so the
      // user clicks the next text again once it has been re-detected.
      const ok = await applyEditingText();
      if (ok) toast('Previous edit applied. Click the next text to edit it.');
      return;
    }
    startEditingText(item);
  }, [editingText, applyEditingText, startEditingText, toast]);

  const toggleTextEditMode = useCallback(() => {
    setTextEditMode((on) => {
      if (!on) { setPanel('properties'); setShowPanel(true); }
      else setEditingText(null);
      return !on;
    });
  }, []);

  // ---------------------------------------------------------- annotations
  const addAnnotation = useCallback((ann) => {
    pushHistory();
    setAnnotations((prev) => [...prev, ann]);
    setSelectedId(ann.id);
  }, [pushHistory]);

  const updateAnnotation = useCallback((id, patch) => {
    setAnnotations((prev) => prev.map((a) => (a.id === id ? { ...a, ...patch } : a)));
  }, []);

  const deleteAnnotation = useCallback((id) => {
    pushHistory();
    setAnnotations((prev) => prev.filter((a) => a.id !== id));
    setSelectedId(null);
    toast('Annotation deleted. Undo (Ctrl+Z) brings it back.');
  }, [pushHistory, toast]);

  const selected = annotations.find((a) => a.id === selectedId) || null;
  const pageAnnotations = useMemo(
    () => annotations.filter((a) => a.page === page),
    [annotations, page],
  );
  const redactAnnotations = annotations.filter((a) => a.type === 'redact');

  // ---------------------------------------------------------- pointer tools
  const pointerPos = (e) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: clamp01((e.clientX - rect.left) / rect.width),
      y: clamp01((e.clientY - rect.top) / rect.height),
    };
  };

  const onOverlayPointerDown = (e) => {
    if (!doc || e.button !== 0) return;
    const pos = pointerPos(e);
    e.currentTarget.setPointerCapture?.(e.pointerId);
    if (tool === 'select') { setSelectedId(null); return; }

    if (tool === 'text' || tool === 'note') {
      setModal({ kind: 'text-input', tool, pos, value: '' });
      return;
    }
    if (tool === 'stamp') {
      addAnnotation({
        id: uid(), page, type: 'stamp', x: pos.x, y: pos.y, w: 0.3, h: 0.06,
        text: settings.stamp, color: settings.stampColor, fontSize: 28,
      });
      return;
    }
    if (tool === 'image' || tool === 'signature') {
      if (!pendingImage) {
        toast(tool === 'image' ? 'Choose an image first (Properties panel).' : 'Draw or upload a signature first (Properties panel).', 'warn');
        setPanel('properties'); setShowPanel(true);
        return;
      }
      const w = 0.32;
      const h = (w * pageSize.width) / pendingImage.aspect / pageSize.height;
      addAnnotation({
        id: uid(), page, type: tool, x: pos.x, y: pos.y, w, h: Math.min(h, 0.5),
        dataUrl: pendingImage.dataUrl,
      });
      toast('Placed. Switch to Select to move it, or click again to place another copy.');
      return;
    }
    // drag tools
    dragRef.current = { start: pos, tool };
    const base = {
      id: uid(), page, type: tool, x: pos.x, y: pos.y, w: 0, h: 0,
      x2: pos.x, y2: pos.y, color: tool === 'highlight' ? (settings.highlightColor || '#ffeb3b') : settings.color,
      strokeWidth: settings.strokeWidth, opacity: settings.opacity,
      fill: settings.fill, points: [[pos.x, pos.y]],
    };
    if (tool === 'redact') base.color = '#000000';
    setDraft(base);
  };

  const onOverlayPointerMove = (e) => {
    const pos = pointerPos(e);
    if (dragRef.current?.moving) {
      const { id, dx, dy } = dragRef.current;
      updateAnnotation(id, { x: clamp01(pos.x - dx), y: clamp01(pos.y - dy) });
      return;
    }
    if (!draft) return;
    if (draft.type === 'draw') {
      setDraft({ ...draft, points: [...draft.points, [pos.x, pos.y]] });
    } else if (['line', 'arrow', 'underline', 'strike'].includes(draft.type)) {
      setDraft({ ...draft, x2: pos.x, y2: draft.type === 'underline' || draft.type === 'strike' ? draft.y : pos.y });
    } else {
      const x = Math.min(dragRef.current.start.x, pos.x);
      const y = Math.min(dragRef.current.start.y, pos.y);
      setDraft({ ...draft, x, y, w: Math.abs(pos.x - dragRef.current.start.x), h: Math.abs(pos.y - dragRef.current.start.y) });
    }
  };

  const onOverlayPointerUp = () => {
    if (dragRef.current?.moving) { dragRef.current = null; return; }
    if (!draft) return;
    const d = draft;
    setDraft(null);
    dragRef.current = null;
    const isLine = ['line', 'arrow', 'underline', 'strike'].includes(d.type);
    const bigEnough = d.type === 'draw'
      ? d.points.length > 2
      : isLine
        ? Math.hypot(d.x2 - d.x, d.y2 - d.y) > 0.01
        : d.w > 0.008 && d.h > 0.004;
    if (!bigEnough) return;
    if (d.type === 'cover') {
      setModal({ kind: 'text-input', tool: 'cover', rect: d, value: '' });
      return;
    }
    addAnnotation(d);
    if (d.type === 'redact') {
      toast('Redaction box marked. Add more boxes, then Security → Apply redactions permanently. Nothing is removed until you apply.', 'warn');
    }
  };

  const onAnnotationPointerDown = (e, ann) => {
    if (tool !== 'select') return;
    e.stopPropagation();
    setSelectedId(ann.id);
    const svg = e.currentTarget.ownerSVGElement;
    const rect = svg.getBoundingClientRect();
    const pos = {
      x: clamp01((e.clientX - rect.left) / rect.width),
      y: clamp01((e.clientY - rect.top) / rect.height),
    };
    pushHistory();
    dragRef.current = { moving: true, id: ann.id, dx: pos.x - ann.x, dy: pos.y - ann.y };
    svg.setPointerCapture?.(e.pointerId);
  };

  // ---------------------------------------------------------- redaction
  const applyRedactions = async () => {
    if (!doc || !redactAnnotations.length) return;
    pushHistory();
    setBusy('Applying redactions: rasterizing affected pages at high resolution…');
    try {
      const byPage = {};
      for (const a of redactAnnotations) {
        (byPage[a.page] ||= []).push({ x: a.x, y: a.y, w: a.w, h: a.h });
      }
      const replacements = {};
      for (const [pageIdx, boxes] of Object.entries(byPage)) {
        const raster = await rasterizePage(doc.pdf, Number(pageIdx), {
          scale: 3, type: 'image/png', blackBoxes: boxes,
        });
        replacements[pageIdx] = {
          bytes: raster.bytes, type: 'png',
          width: raster.widthPoints, height: raster.heightPoints,
        };
      }
      const newBytes = await ops.replacePagesWithImages(doc.bytes, replacements);
      const remaining = annotations.filter((a) => a.type !== 'redact');
      await replaceWorkingBytes(newBytes, remaining,
        `Redactions applied permanently on ${Object.keys(byPage).length} page(s). Those pages are now images — their text layer is gone, including under the black boxes. Export to save.`);
      setModal(null);
    } catch (err) {
      toast(`Redaction failed: ${err.message}`, 'error');
    } finally { setBusy(''); }
  };

  // ---------------------------------------------------------- keyboard
  useEffect(() => {
    const onKey = (e) => {
      const tag = e.target.tagName;
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable;
      const mod = e.ctrlKey || e.metaKey;
      if (mod && e.key.toLowerCase() === 'o') { e.preventDefault(); openInputRef.current?.click(); return; }
      if (typing) return;
      if (mod && e.key.toLowerCase() === 's') { e.preventDefault(); exportPdf(); }
      else if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); }
      else if ((mod && e.key.toLowerCase() === 'y') || (mod && e.shiftKey && e.key.toLowerCase() === 'z')) { e.preventDefault(); redo(); }
      else if (screen === 'editor' && (e.key === 'Delete' || e.key === 'Backspace') && selectedId) { e.preventDefault(); deleteAnnotation(selectedId); }
      else if (screen === 'editor' && e.key === 'ArrowRight') setPage((p) => Math.min((doc?.pageCount || 1) - 1, p + 1));
      else if (screen === 'editor' && e.key === 'ArrowLeft') setPage((p) => Math.max(0, p - 1));
      else if (screen === 'editor' && (e.key === '+' || e.key === '=')) setZoom((z) => Math.min(4, +(z * 1.2).toFixed(3)));
      else if (screen === 'editor' && e.key === '-') setZoom((z) => Math.max(0.2, +(z / 1.2).toFixed(3)));
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [exportPdf, undo, redo, screen, selectedId, deleteAnnotation, doc]);

  // ---------------------------------------------------------- overlay SVG
  const renderAnnotation = (ann, isDraft = false) => {
    const W = pageSize.width; const H = pageSize.height;
    const common = {
      key: ann.id,
      onPointerDown: isDraft ? undefined : (e) => onAnnotationPointerDown(e, ann),
      style: { cursor: tool === 'select' ? 'move' : 'crosshair' },
      opacity: isDraft ? 0.7 : 1,
    };
    const sel = selectedId === ann.id && !isDraft;
    const selBox = sel && ann.w ? (
      <rect x={ann.x * W - 3} y={ann.y * H - 3} width={ann.w * W + 6} height={(ann.h || 0.04) * H + 6}
        fill="none" stroke="#2563eb" strokeWidth={1.5} strokeDasharray="5 4" pointerEvents="none" />
    ) : null;
    let shape = null;
    switch (ann.type) {
      case 'highlight':
        shape = <rect x={ann.x * W} y={ann.y * H} width={ann.w * W} height={ann.h * H} fill={ann.color} fillOpacity={ann.opacity ?? 0.35} />;
        break;
      case 'redact':
        shape = (
          <g>
            <rect x={ann.x * W} y={ann.y * H} width={ann.w * W} height={ann.h * H} fill="#000" fillOpacity={0.85} />
            <rect x={ann.x * W} y={ann.y * H} width={ann.w * W} height={ann.h * H} fill="none" stroke="#dc2626" strokeWidth={2} strokeDasharray="6 4" />
          </g>
        );
        break;
      case 'rect':
        shape = <rect x={ann.x * W} y={ann.y * H} width={ann.w * W} height={ann.h * H} fill={ann.fill ? ann.color : 'none'} fillOpacity={ann.fill ? (ann.opacity ?? 0.25) : 0} stroke={ann.color} strokeWidth={ann.strokeWidth || 2} />;
        break;
      case 'ellipse':
        shape = <ellipse cx={(ann.x + ann.w / 2) * W} cy={(ann.y + ann.h / 2) * H} rx={(ann.w * W) / 2} ry={(ann.h * H) / 2} fill={ann.fill ? ann.color : 'none'} fillOpacity={ann.fill ? (ann.opacity ?? 0.25) : 0} stroke={ann.color} strokeWidth={ann.strokeWidth || 2} />;
        break;
      case 'line': case 'arrow': case 'underline': case 'strike': {
        const x1 = ann.x * W; const y1 = ann.y * H; const x2 = (ann.x2 ?? ann.x) * W; const y2 = (ann.y2 ?? ann.y) * H;
        const ang = Math.atan2(y2 - y1, x2 - x1);
        const head = 12;
        shape = (
          <g stroke={ann.color} strokeWidth={ann.strokeWidth || 2} strokeLinecap="round">
            <line x1={x1} y1={y1} x2={x2} y2={y2} />
            {ann.type === 'arrow' && [Math.PI * 0.85, -Math.PI * 0.85].map((off) => (
              <line key={off} x1={x2} y1={y2} x2={x2 + head * Math.cos(ang + off)} y2={y2 + head * Math.sin(ang + off)} />
            ))}
            {/* fat invisible hit line */}
            <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="transparent" strokeWidth={14} />
          </g>
        );
        break;
      }
      case 'draw':
        shape = (
          <polyline
            points={(ann.points || []).map(([px, py]) => `${px * W},${py * H}`).join(' ')}
            fill="none" stroke={ann.color} strokeWidth={ann.strokeWidth || 2}
            strokeLinecap="round" strokeLinejoin="round"
          />
        );
        break;
      case 'text': case 'cover':
        shape = (
          <g>
            {ann.type === 'cover' && <rect x={ann.x * W} y={ann.y * H} width={ann.w * W} height={ann.h * H} fill={ann.coverColor || '#fff'} stroke="#94a3b8" strokeDasharray="4 3" />}
            <text x={ann.x * W} y={ann.y * H + (ann.fontSize || 16)} fontSize={ann.fontSize || 16}
              fill={ann.color} fontFamily={ann.fontFamily?.includes('Times') ? 'Times New Roman, serif' : ann.fontFamily?.includes('Courier') ? 'Courier New, monospace' : 'Helvetica, Arial, sans-serif'}
              fontWeight={ann.fontFamily?.includes('Bold') ? 'bold' : 'normal'}>
              {(ann.text || '').split('\n').map((line, i) => (
                <tspan key={i} x={ann.x * W} dy={i === 0 ? 0 : (ann.fontSize || 16) * 1.25}>{line}</tspan>
              ))}
            </text>
          </g>
        );
        break;
      case 'note':
        shape = (
          <g>
            <rect x={ann.x * W} y={ann.y * H} width={Math.max(120, (ann.w || 0.3) * W)} height={Math.max(34, (ann.h || 0.06) * H)} fill="#fff7b2" stroke="#d9a50a" />
            <text x={ann.x * W + 6} y={ann.y * H + 16} fontSize={11} fill="#26200a">
              {(ann.text || '').replace(/\s+/g, ' ').match(/.{1,36}(\s|$)/g)?.slice(0, 4).map((line, i) => (
                <tspan key={i} x={ann.x * W + 6} dy={i === 0 ? 0 : 14}>{line.trim()}</tspan>
              ))}
            </text>
          </g>
        );
        break;
      case 'image': case 'signature':
        shape = <image href={ann.dataUrl} x={ann.x * W} y={ann.y * H} width={ann.w * W} height={ann.h * H} preserveAspectRatio="none" />;
        break;
      case 'stamp':
        shape = (
          <g>
            <rect x={ann.x * W} y={ann.y * H} width={Math.max(150, (ann.text || '').length * 19)} height={46} fill="none" stroke={ann.color} strokeWidth={3} opacity={0.9} />
            <text x={ann.x * W + 14} y={ann.y * H + 34} fontSize={28} fontWeight="bold" fill={ann.color} opacity={0.9}>{ann.text}</text>
          </g>
        );
        break;
      default:
        shape = null;
    }
    return (
      <g {...common}>
        {shape}
        {selBox}
      </g>
    );
  };

  // ---------------------------------------------------------- panel state
  const [organizeSel, setOrganizeSel] = useState([]);
  const [splitEvery, setSplitEvery] = useState(1);
  const [splitRanges, setSplitRanges] = useState('');
  const [extractRange, setExtractRange] = useState('');
  const [mergeItems, setMergeItems] = useState([]); // {id,name,bytes,pageCount}
  const [compressState, setCompressState] = useState({ source: null, lossless: null, raster: null, quality: 0.7, scale: 1.5, targetKB: 200, customKB: '', targetResult: null, targetBusy: false });
  const [convertState, setConvertState] = useState({ imgFormat: 'png', ocrText: '', ocrBusy: false, ocrAllBusy: false, ocrAllProgress: '' });
  const [formState, setFormState] = useState({ loadedFor: null, fields: null, hasXFA: false, values: {}, loading: false, error: '' });
  const [decryptState, setDecryptState] = useState({ file: null, bytes: null, password: '' });
  const dragPageRef = useRef(null);

  // Load AcroForm fields when the Forms panel is opened for this document.
  useEffect(() => {
    if (panel !== 'forms' || !doc || formState.loadedFor === doc.bytes) return;
    let cancelled = false;
    setFormState((s) => ({ ...s, loading: true, error: '' }));
    listFormFields(doc.bytes)
      .then(({ fields, hasXFA }) => {
        if (cancelled) return;
        const values = {};
        for (const f of fields) values[f.name] = f.value;
        setFormState({ loadedFor: doc.bytes, fields, hasXFA, values, loading: false, error: '' });
      })
      .catch((err) => {
        if (!cancelled) setFormState((s) => ({ ...s, loadedFor: doc.bytes, fields: [], loading: false, error: err.message }));
      });
    return () => { cancelled = true; };
  }, [panel, doc, formState.loadedFor]);

  const exportFilledForm = (flatten) => runBusy(flatten ? 'Filling and flattening form…' : 'Filling form…', async () => {
    const { bytes, applied, warnings } = await fillForm(doc.bytes, formState.values, { flatten });
    downloadBytes(bytes, `${baseName(doc.name)}-${flatten ? 'filled-flat' : 'filled'}.pdf`);
    toast(`${flatten ? 'Flattened' : 'Filled'} form downloaded (${formatBytes(bytes.length)}, ${applied.length} field(s) set${flatten ? '; fields are now baked in and cannot be edited' : '; fields stay editable'}). Overlay annotations are not included in this download — use Export for those. Your original file was not changed.`);
    warnings.forEach((w) => toast(w, 'warn'));
  });

  const runBusy = async (label, fn) => {
    setBusy(label);
    try { await fn(); } catch (err) { console.error(err); toast(err.message || String(err), 'error'); }
    finally { setBusy(''); }
  };

  // ---- convert helpers
  const pagesToImages = (all, format) => runBusy('Rendering pages to images…', async () => {
    const indices = all ? Array.from({ length: doc.pageCount }, (_, i) => i) : [page];
    for (const i of indices) {
      const r = await rasterizePage(doc.pdf, i, {
        scale: 2, type: format === 'png' ? 'image/png' : 'image/jpeg', quality: 0.9,
      });
      downloadBytes(r.bytes, `${baseName(doc.name)}-page-${i + 1}.${format}`, format === 'png' ? 'image/png' : 'image/jpeg');
      if (indices.length > 1) await new Promise((res) => setTimeout(res, 350));
    }
    toast(all
      ? `Downloaded ${indices.length} page images one by one. If your browser asks, allow multiple downloads for this site.`
      : `Downloaded page ${page + 1} as ${format.toUpperCase()}.`);
  });

  const pdfToText = () => runBusy('Extracting text…', async () => {
    const text = await extractAllText(doc.pdf);
    if (!text.replace(/--- Page \d+ ---/g, '').trim()) {
      toast('No embedded text found — this looks like a scanned PDF. Try OCR on a page (Convert panel).', 'warn');
    }
    downloadText(text, `${baseName(doc.name)}.txt`);
    toast('Text file downloaded (per-page headings included). Layout/columns are not preserved.');
  });

  const ocrCurrentPage = async () => {
    setConvertState((s) => ({ ...s, ocrBusy: true, ocrText: '' }));
    try {
      toast('OCR: first use downloads the OCR engine + English language data from a CDN. Your page image itself is processed locally and is NOT uploaded.', 'warn');
      const r = await rasterizePage(doc.pdf, page, { scale: 2.5, type: 'image/png' });
      const Tesseract = (await import('tesseract.js')).default;
      const { data } = await Tesseract.recognize(r.blob, 'eng', {
        logger: (m) => { if (m.status === 'recognizing text') setBusy(`OCR page ${page + 1}: ${Math.round(m.progress * 100)}%`); },
      });
      setConvertState((s) => ({ ...s, ocrText: data.text || '(no text recognised)' }));
      toast('OCR finished. Check the text — OCR makes mistakes, especially on handwriting and low-quality scans.');
    } catch (err) {
      toast(`OCR failed: ${err.message}. It needs internet the first time to fetch the engine; after that it is cached by your browser.`, 'error');
    } finally {
      setBusy('');
      setConvertState((s) => ({ ...s, ocrBusy: false }));
    }
  };

  const ocrWholeDocument = async () => {
    setConvertState((s) => ({ ...s, ocrAllBusy: true, ocrAllProgress: 'Starting OCR…' }));
    let worker = null;
    try {
      toast('OCR: first use downloads the OCR engine + English language data from a CDN. Your pages are processed locally and are NOT uploaded.', 'warn');
      const Tesseract = (await import('tesseract.js')).default;
      if (Tesseract.createWorker) {
        worker = await Tesseract.createWorker('eng', undefined, {
          logger: (m) => { if (m.status === 'recognizing text') setConvertState((s) => ({ ...s, ocrAllProgress: `${s.ocrAllProgress.split(':')[0]}: ${Math.round(m.progress * 100)}%` })); },
        });
      }
      const pages = [];
      for (let i = 0; i < doc.pageCount; i += 1) {
        setConvertState((s) => ({ ...s, ocrAllProgress: `OCR page ${i + 1} of ${doc.pageCount}` }));
        setBusy(`OCR page ${i + 1} of ${doc.pageCount}…`);
        const r = await rasterizePage(doc.pdf, i, { scale: 2.5, type: 'image/jpeg', quality: 0.9 });
        const { data } = worker
          ? await worker.recognize(r.blob)
          : await Tesseract.recognize(r.blob, 'eng');
        const rawWords = data.words?.length
          ? data.words
          : (data.blocks || []).flatMap((b) => (b.paragraphs || []).flatMap((pa) => (pa.lines || []).flatMap((l) => l.words || [])));
        pages.push({
          bytes: r.bytes, type: 'jpg', width: r.widthPoints, height: r.heightPoints,
          imageWidth: r.pixelWidth, imageHeight: r.pixelHeight,
          words: rawWords.map((w) => ({ text: w.text, ...w.bbox })),
        });
      }
      const { bytes, wordsPlaced, wordsSkipped } = await ops.buildSearchablePdf(pages);
      downloadBytes(bytes, `${baseName(doc.name)}-searchable.pdf`);
      toast(`Searchable PDF downloaded (${formatBytes(bytes.length)}, ${wordsPlaced} words in the invisible text layer${wordsSkipped ? `, ${wordsSkipped} word(s) skipped because their characters cannot be stored in the standard font` : ''}). Pages are images with searchable text on top. OCR makes mistakes — proofread by searching for key words.`);
    } catch (err) {
      toast(`Whole-document OCR failed: ${err.message}. It needs internet the first time to fetch the engine; after that it is cached by your browser.`, 'error');
    } finally {
      try { await worker?.terminate(); } catch { /* already gone */ }
      setBusy('');
      setConvertState((s) => ({ ...s, ocrAllBusy: false, ocrAllProgress: '' }));
    }
  };

  const imagesToPdfFiles = (files) => runBusy('Building PDF from images…', async () => {
    const prepared = [];
    for (const f of files) {
      if (!/^image\//.test(f.type) && !/\.(jpe?g|png|webp)$/i.test(f.name)) {
        toast(`Skipped "${f.name}" — not a JPG/PNG/WebP image.`, 'warn');
        continue;
      }
      prepared.push(await imageFileToEmbeddable(f));
    }
    if (!prepared.length) throw new Error('No usable images selected.');
    const bytes = await ops.imagesToPdf(prepared);
    downloadBytes(bytes, 'images.pdf');
    toast(`Created images.pdf (${prepared.length} page(s), ${formatBytes(bytes.length)}).`);
    setModal(null);
  });

  // ---- compress helpers
  const compressSourceBytes = () => (compressState.source ? compressState.source.bytes : doc?.bytes);
  const compressSourceName = () => (compressState.source ? compressState.source.name : doc?.name || 'document.pdf');

  const runLossless = () => runBusy('Lossless resave…', async () => {
    const src = compressSourceBytes();
    if (!src) throw new Error('Open a PDF or choose a file first.');
    const out = await ops.losslessCompress(src);
    setCompressState((s) => ({ ...s, lossless: out }));
  });

  const runRasterCompress = () => runBusy('Raster recompression (rendering every page)…', async () => {
    const src = compressSourceBytes();
    if (!src) throw new Error('Open a PDF or choose a file first.');
    let pdf = doc && !compressState.source ? doc.pdf : null;
    if (!pdf) {
      try { pdf = await loadPdfJs(src); }
      catch (err) {
        if (err?.name === 'PasswordException') throw new Error('That PDF is password-protected. Open it in the editor first (enter the password), then compress the open document.');
        throw err;
      }
    }
    const pages = [];
    for (let i = 0; i < pdf.numPages; i += 1) {
      setBusy(`Raster recompression: page ${i + 1} of ${pdf.numPages}…`);
      const r = await rasterizePage(pdf, i, {
        scale: compressState.scale, type: 'image/jpeg', quality: compressState.quality,
      });
      pages.push({ bytes: r.bytes, type: 'jpg', width: r.widthPoints, height: r.heightPoints });
    }
    const out = await ops.buildImagePdf(pages);
    setCompressState((s) => ({ ...s, raster: out }));
  });

  const runTargetCompress = () => runBusy('Compressing to target size…', async () => {
    const src = compressSourceBytes();
    if (!src) throw new Error('Open a PDF or choose a file first.');
    const targetKB = compressState.customKB ? Number(compressState.customKB) : compressState.targetKB;
    if (!targetKB || targetKB < 10) throw new Error('Enter a target of at least 10 KB.');
    const targetBytes = Math.round(targetKB * 1024);
    setCompressState((s) => ({ ...s, targetBusy: true, targetResult: null }));
    try {
      const results = [];
      const lossless = await ops.losslessCompress(src);
      results.push({ kind: 'lossless', size: lossless.length, bytes: lossless });
      let verdict = ops.evaluateTarget(targetBytes, results);
      if (!verdict.done) {
        let pdf = doc && !compressState.source ? doc.pdf : null;
        if (!pdf) {
          try { pdf = await loadPdfJs(src); }
          catch (err) {
            if (err?.name === 'PasswordException') throw new Error('That PDF is password-protected. Open it in the editor first (enter the password), then compress the open document.');
            throw err;
          }
        }
        while (!verdict.done) {
          const attempt = ops.nextTargetAttempt(results);
          if (!attempt) break;
          setBusy(`Trying scale ${attempt.scale}×, quality ${Math.round(attempt.quality * 100)}% for under ${targetKB} KB…`);
          const pages = [];
          for (let i = 0; i < pdf.numPages; i += 1) {
            const r = await rasterizePage(pdf, i, { scale: attempt.scale, type: 'image/jpeg', quality: attempt.quality });
            pages.push({ bytes: r.bytes, type: 'jpg', width: r.widthPoints, height: r.heightPoints });
          }
          const out = await ops.buildImagePdf(pages);
          results.push({ kind: 'raster', size: out.length, bytes: out, ...attempt });
          verdict = ops.evaluateTarget(targetBytes, results);
        }
      }
      const best = verdict.best;
      setCompressState((s) => ({
        ...s, targetBusy: false,
        targetResult: { bytes: best.bytes, size: best.size, kind: best.kind, scale: best.scale, quality: best.quality, targetKB, success: verdict.success },
      }));
      if (verdict.success) {
        toast(`Target reached: ${formatBytes(best.size)} is under ${targetKB} KB (${best.kind === 'lossless' ? 'lossless — text stays selectable' : 'raster — pages are images, text not selectable'}).`);
      } else {
        toast(`Could not get under ${targetKB} KB. Smallest achieved is ${formatBytes(best.size)} — that is still OVER your target, so a portal with a ${targetKB} KB limit would reject it. Try a larger target or fewer pages.`, 'warn');
      }
    } finally {
      setCompressState((s) => ({ ...s, targetBusy: false }));
    }
  });

  const sizeLine = (label, bytes, original) => {
    if (!bytes) return null;
    const diff = original - bytes.length;
    const pct = original ? Math.abs(Math.round((diff / original) * 100)) : 0;
    return (
      <div className="flex items-center justify-between gap-2 text-sm py-1">
        <span>{label}: <strong>{formatBytes(bytes.length)}</strong>{' '}
          <span className={diff > 0 ? 'text-emerald-600' : 'text-red-600'}>
            ({diff > 0 ? `${pct}% smaller` : diff < 0 ? `${pct}% LARGER than original — not worth it` : 'same size'})
          </span>
        </span>
        <button type="button" className="btn-outline" onClick={() => downloadBytes(bytes, `${baseName(compressSourceName())}-compressed.pdf`)}>Download</button>
      </div>
    );
  };

  const compressPanelBody = (
    <div className="space-y-4 text-sm">
      <p className="text-slate-500 dark:text-slate-400">
        Two honest options. <strong>Lossless resave</strong> keeps text selectable and sometimes shrinks the file;
        sometimes it does not — sizes are shown before you download. <strong>Raster recompression</strong> turns every
        page into a JPEG image: usually much smaller for scans, but <strong>text is no longer selectable or searchable</strong>.
      </p>
      <div className="flex flex-wrap gap-2 items-center">
        <DropZone accept="application/pdf,.pdf" onFiles={async (files) => {
          const f = files[0];
          const problem = validatePdfFile(f);
          if (problem) { toast(problem, 'error'); return; }
          setCompressState((s) => ({ ...s, source: null, lossless: null, raster: null }));
          const bytes = await fileToBytes(f);
          setCompressState((s) => ({ ...s, source: { name: f.name, bytes } }));
        }}>
          {(open) => <button type="button" className="btn-outline" onClick={open}>Choose a PDF file…</button>}
        </DropZone>
        {doc && (
          <button type="button" className="btn-outline" onClick={() => setCompressState((s) => ({ ...s, source: null, lossless: null, raster: null }))}>
            Use open document ({doc.name})
          </button>
        )}
      </div>
      <p>Source: <strong>{compressSourceBytes() ? `${compressSourceName()} — ${formatBytes(compressSourceBytes().length)}` : 'none yet'}</strong></p>
      <div>
        <button type="button" className="btn-primary" disabled={!compressSourceBytes()} onClick={runLossless}>1. Lossless resave (keep text)</button>
        {sizeLine('Lossless result', compressState.lossless, compressSourceBytes()?.length || 0)}
      </div>
      <div className="border-t border-slate-200 dark:border-slate-800 pt-3">
        <label className="label" htmlFor="cq">2. Raster JPEG quality: {Math.round(compressState.quality * 100)}%</label>
        <input id="cq" type="range" min="0.3" max="0.95" step="0.05" value={compressState.quality}
          onChange={(e) => setCompressState((s) => ({ ...s, quality: Number(e.target.value), raster: null }))} className="w-full" />
        <label className="label" htmlFor="cs">Render scale (higher = sharper, larger): {compressState.scale}×</label>
        <input id="cs" type="range" min="1" max="2.5" step="0.25" value={compressState.scale}
          onChange={(e) => setCompressState((s) => ({ ...s, scale: Number(e.target.value), raster: null }))} className="w-full" />
        <button type="button" className="btn-primary mt-1" disabled={!compressSourceBytes()} onClick={runRasterCompress}>
          Raster recompress (text becomes image)
        </button>
        {sizeLine('Raster result', compressState.raster, compressSourceBytes()?.length || 0)}
      </div>
      <div className="border-t border-slate-200 dark:border-slate-800 pt-3 space-y-2">
        <h4 className="font-semibold">3. Compress to a target size (portal upload limit)</h4>
        <p className="text-slate-500 dark:text-slate-400">
          Tries lossless first (text stays selectable). If that is still too big, it retries as page
          images at lower scale/quality until under your target — then <strong>text is no longer
          selectable</strong>. If it cannot reach the target, it says so plainly and shows the smallest size achieved.
        </p>
        <div className="flex flex-wrap gap-2 items-center">
          {[100, 200, 500].map((kb) => (
            <button key={kb} type="button"
              className={!compressState.customKB && compressState.targetKB === kb ? 'btn-primary' : 'btn-outline'}
              onClick={() => setCompressState((st) => ({ ...st, targetKB: kb, customKB: '', targetResult: null }))}>
              Under {kb} KB
            </button>
          ))}
          <label className="flex items-center gap-1">Custom
            <input type="number" min="10" className="input w-24" placeholder="KB" aria-label="Custom target KB"
              value={compressState.customKB}
              onChange={(e) => setCompressState((st) => ({ ...st, customKB: e.target.value, targetResult: null }))} />
            KB
          </label>
        </div>
        <button type="button" className="btn-primary" disabled={!compressSourceBytes() || compressState.targetBusy}
          onClick={runTargetCompress}>
          {compressState.targetBusy ? 'Trying sizes…' : `Compress to under ${compressState.customKB || compressState.targetKB} KB`}
        </button>
        {compressState.targetResult && (
          <div className={`rounded-xl border p-3 ${compressState.targetResult.success ? 'border-emerald-300 bg-emerald-50 dark:bg-emerald-950/50' : 'border-amber-300 bg-amber-50 dark:bg-amber-950/50'}`}>
            <p>
              {compressState.targetResult.success
                ? <>✅ <strong>{formatBytes(compressState.targetResult.size)}</strong> — under your {compressState.targetResult.targetKB} KB target
                    ({compressState.targetResult.kind === 'lossless' ? 'lossless, text selectable' : `page images at ${compressState.targetResult.scale}× / ${Math.round(compressState.targetResult.quality * 100)}% quality, text not selectable`}).</>
                : <>⚠️ Smallest achieved: <strong>{formatBytes(compressState.targetResult.size)}</strong> — still <strong>over</strong> your {compressState.targetResult.targetKB} KB target. Do not upload this where {compressState.targetResult.targetKB} KB is the limit.</>}
            </p>
            <button type="button" className="btn-outline mt-2"
              onClick={() => downloadBytes(compressState.targetResult.bytes, `${baseName(compressSourceName())}-under-${compressState.targetResult.targetKB}kb.pdf`)}>
              Download this result
            </button>
          </div>
        )}
      </div>
    </div>
  );

  // ---- merge helpers
  const addMergeFiles = (files) => runBusy('Reading PDFs to merge…', async () => {
    const items = [];
    for (const f of files) {
      const problem = validatePdfFile(f);
      if (problem) { toast(problem, 'error'); continue; }
      const bytes = await fileToBytes(f);
      try {
        const count = await ops.getPageCount(bytes);
        items.push({ id: uid(), name: f.name, bytes, pageCount: count });
      } catch {
        toast(`"${f.name}" could not be read (corrupt or password-protected — remove its password first in Security).`, 'error');
      }
    }
    setMergeItems((prev) => [...prev, ...items]);
  });

  const doMerge = (appendToCurrent) => runBusy('Merging…', async () => {
    if (!mergeItems.length) throw new Error('Add at least one PDF.');
    if (appendToCurrent && doc) {
      pushHistory();
      const merged = await ops.mergePdfs([doc.bytes, ...mergeItems.map((m) => m.bytes)]);
      await replaceWorkingBytes(merged, annotations, `Appended ${mergeItems.length} file(s). Export to save the merged PDF.`);
      setMergeItems([]);
      setModal(null);
      setScreen('editor');
    } else {
      const merged = await ops.mergePdfs(mergeItems.map((m) => m.bytes));
      downloadBytes(merged, 'merged.pdf');
      toast(`Merged ${mergeItems.length} files into merged.pdf (${formatBytes(merged.length)}).`);
    }
  });

  const mergePanelBody = (
    <div className="space-y-3 text-sm">
      <DropZone accept="application/pdf,.pdf" multiple onFiles={addMergeFiles}
        className="border-2 border-dashed border-slate-300 dark:border-slate-700 rounded-2xl p-5 text-center">
        {(open) => (
          <>
            <p className="mb-2">Drag &amp; drop PDFs here, or</p>
            <button type="button" className="btn-primary" onClick={open}>Add PDF files</button>
          </>
        )}
      </DropZone>
      {mergeItems.length === 0 && <p className="text-slate-500">No files yet. Files are merged in the order listed.</p>}
      <ol className="space-y-2">
        {mergeItems.map((m, i) => (
          <li key={m.id} className="flex items-center gap-2 card px-3 py-2">
            <span className="font-semibold">{i + 1}.</span>
            <span className="flex-1 truncate" title={m.name}>{m.name}</span>
            <span className="text-slate-500">{m.pageCount} pg · {formatBytes(m.bytes.length)}</span>
            <button type="button" className="icon-btn" title="Move up" aria-label="Move up" disabled={i === 0}
              onClick={() => setMergeItems((p) => { const n = [...p]; [n[i - 1], n[i]] = [n[i], n[i - 1]]; return n; })}>↑</button>
            <button type="button" className="icon-btn" title="Move down" aria-label="Move down" disabled={i === mergeItems.length - 1}
              onClick={() => setMergeItems((p) => { const n = [...p]; [n[i + 1], n[i]] = [n[i], n[i + 1]]; return n; })}>↓</button>
            <button type="button" className="icon-btn" title="Remove" aria-label="Remove"
              onClick={() => setMergeItems((p) => p.filter((x) => x.id !== m.id))}>✕</button>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-primary" disabled={!mergeItems.length} onClick={() => doMerge(false)}>Merge &amp; download merged.pdf</button>
        {doc && <button type="button" className="btn-outline" disabled={!mergeItems.length} onClick={() => doMerge(true)}>Append to open document instead</button>}
        {mergeItems.length > 0 && <button type="button" className="btn-ghost" onClick={() => setMergeItems([])}>Clear list</button>}
      </div>
    </div>
  );

  // ---------------------------------------------------------- right panels
  const setSetting = (patch) => setSettings((s) => ({ ...s, ...patch }));
  const setFinishField = (patch) => setFinish((s) => ({ ...s, ...patch }));

  const propertiesPanel = (
    <div className="space-y-4 text-sm">
      <div className="rounded-xl bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-300 dark:border-emerald-800 p-3 space-y-2">
        <strong>✏️ Edit existing text (genuine).</strong>
        <p>
          Turn this on, then click any existing text on the page. The original text operator in the
          PDF content stream is <strong>replaced</strong> — not covered — so the exported PDF contains
          the new text as real, selectable text and the old text is gone. Click outside, press Enter,
          or use Apply; Esc cancels. Undo works. Edit each page, then Export.
        </p>
        <button type="button" aria-pressed={textEditMode}
          className={textEditMode ? 'btn-primary w-full' : 'btn-outline w-full'}
          onClick={toggleTextEditMode}>
          {textEditMode ? '✏️ Edit text: ON — click text on the page' : '✏️ Edit existing text'}
        </button>
        {textEditMode && (
          <>
            <div className="flex gap-2" role="radiogroup" aria-label="Text edit grouping">
              <button type="button" role="radio" aria-checked={textEditGrouping === 'run'}
                className={`btn-outline flex-1 ${textEditGrouping === 'run' ? 'ring-2 ring-brand-500' : ''}`}
                onClick={() => { setTextEditGrouping('run'); setEditingText(null); }}>
                Text run
              </button>
              <button type="button" role="radio" aria-checked={textEditGrouping === 'line'}
                className={`btn-outline flex-1 ${textEditGrouping === 'line' ? 'ring-2 ring-brand-500' : ''}`}
                onClick={() => { setTextEditGrouping('line'); setEditingText(null); }}>
                Whole line
              </button>
            </div>
            {pageRotated && (
              <p className="text-amber-700 dark:text-amber-300">
                This page is rotated, so text boxes would not line up. Rotate it back to 0° (Pages panel)
                before editing text.
              </p>
            )}
            {textRunsLoading && <p>Detecting existing text on page {page + 1}…</p>}
            {!textRunsLoading && textRunsError && (
              <p className="text-red-700 dark:text-red-300">{textRunsError}</p>
            )}
            {!textRunsLoading && !textRunsError && doc && textRuns.length === 0 && (
              <div className="space-y-2">
                <p>
                  <strong>No embedded text found on this page.</strong> It is probably a scanned image.
                  OCR can extract its text, but reconstructed text may not perfectly preserve the
                  original layout.
                </p>
                <button type="button" className="btn-outline w-full"
                  onClick={() => { setPanel('convert'); setShowPanel(true); }}>
                  Open Convert / OCR panel
                </button>
              </div>
            )}
            {!textRunsLoading && textRuns.length > 0 && (
              <p>
                {textRuns.length} text run(s) detected on page {page + 1}
                {textRuns.some((r) => !r.editable)
                  ? ` — ${textRuns.filter((r) => !r.editable).length} cannot be edited safely (amber boxes; click one for the reason).`
                  : '. Click a blue box to edit it.'}
              </p>
            )}
            <ul className="list-disc pl-5 space-y-1 text-slate-600 dark:text-slate-300">
              <li>Surrounding text does not reflow like Word — a much longer replacement can overlap following text. Whole-line mode helps.</li>
              <li>If the original (subset) font cannot write your new characters, the closest standard font is used for that text and you are warned.</li>
              <li>Bengali/Devanagari/CJK replacement text cannot be written with standard PDF fonts yet — you get a clear error and the document is unchanged.</li>
              <li>Box widths are approximate; the text position itself is preserved.</li>
            </ul>
          </>
        )}
      </div>

      <div className="rounded-xl bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-900 p-3">
        <strong>Overlay tools — separate from text editing.</strong> Added text, cover-and-replace, stamps
        and drawings below are drawn <em>on top of</em> the original page. The original text underneath
        is not changed or removed (use <strong>Redact</strong> to permanently remove sensitive content).
      </div>

      <div>
        <span className="label">Current tool</span>
        <p className="font-medium">{TOOLS.find((t) => t.id === tool)?.label}</p>
        <p className="text-slate-500 dark:text-slate-400">{TOOLS.find((t) => t.id === tool)?.hint}</p>
      </div>

      {['text', 'cover', 'draw', 'rect', 'ellipse', 'line', 'arrow', 'underline', 'strike', 'highlight'].includes(tool) && (
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label" htmlFor="tool-color">Colour</label>
            <input id="tool-color" type="color" value={tool === 'highlight' ? (settings.highlightColor || '#ffeb3b') : settings.color}
              onChange={(e) => setSetting(tool === 'highlight' ? { highlightColor: e.target.value } : { color: e.target.value })} className="w-full h-9 rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent" />
          </div>
          {(tool === 'text' || tool === 'cover') && (
            <>
              <div>
                <label className="label" htmlFor="tool-size">Font size (pt)</label>
                <input id="tool-size" type="number" min="6" max="96" value={settings.fontSize}
                  onChange={(e) => setSetting({ fontSize: Number(e.target.value) || 16 })} className="input" />
              </div>
              <div>
                <label className="label" htmlFor="tool-font">Font (standard PDF fonts)</label>
                <select id="tool-font" value={settings.fontFamily} onChange={(e) => setSetting({ fontFamily: e.target.value })} className="input">
                  {ops.FONT_CHOICES.map((f) => <option key={f} value={f}>{f}</option>)}
                </select>
              </div>
              <div>
                <label className="label" htmlFor="tool-align">Alignment</label>
                <select id="tool-align" value={settings.align} onChange={(e) => setSetting({ align: e.target.value })} className="input">
                  <option value="left">Left</option><option value="center">Centre</option><option value="right">Right</option>
                </select>
              </div>
            </>
          )}
          {tool === 'cover' && (
            <div>
              <label className="label" htmlFor="cover-color">Cover colour</label>
              <input id="cover-color" type="color" value={settings.coverColor}
                onChange={(e) => setSetting({ coverColor: e.target.value })} className="w-full h-9 rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent" />
            </div>
          )}
          {['draw', 'rect', 'ellipse', 'line', 'arrow', 'underline', 'strike'].includes(tool) && (
            <div>
              <label className="label" htmlFor="tool-stroke">Line width</label>
              <input id="tool-stroke" type="number" min="1" max="12" value={settings.strokeWidth}
                onChange={(e) => setSetting({ strokeWidth: Number(e.target.value) || 2 })} className="input" />
            </div>
          )}
          {(tool === 'rect' || tool === 'ellipse') && (
            <label className="flex items-center gap-2 col-span-2">
              <input type="checkbox" checked={settings.fill} onChange={(e) => setSetting({ fill: e.target.checked })} />
              Fill shape (translucent)
            </label>
          )}
          {tool === 'highlight' && (
            <div className="col-span-2">
              <label className="label" htmlFor="hl-opacity">Highlight opacity: {Math.round(settings.opacity * 100)}%</label>
              <input id="hl-opacity" type="range" min="0.1" max="0.8" step="0.05" value={settings.opacity}
                onChange={(e) => setSetting({ opacity: Number(e.target.value) })} className="w-full" />
              <p className="text-slate-500">Pick the highlight colour above and opacity here, then drag over text.</p>
            </div>
          )}
        </div>
      )}

      {tool === 'stamp' && (
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="label" htmlFor="stamp-text">Stamp</label>
            <select id="stamp-text" value={settings.stamp} onChange={(e) => setSetting({ stamp: e.target.value })} className="input">
              <option>APPROVED</option><option>DRAFT</option><option>CONFIDENTIAL</option>
              <option>PAID</option><option>RECEIVED</option><option>COPY</option>
            </select>
          </div>
          <div>
            <label className="label" htmlFor="stamp-color">Stamp colour</label>
            <input id="stamp-color" type="color" value={settings.stampColor}
              onChange={(e) => setSetting({ stampColor: e.target.value })} className="w-full h-9 rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent" />
          </div>
          <p className="col-span-2 text-slate-500">Then click on the page to place the stamp.</p>
        </div>
      )}

      {tool === 'image' && (
        <div className="space-y-2">
          <DropZone accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp" onFiles={async (files) => {
            try {
              const img = await fileToDataUrl(files[0]);
              setPendingImage({ dataUrl: img.dataUrl, aspect: img.width / img.height, type: 'image' });
              toast('Image ready — click on the page to place it.');
            } catch (err) { toast(`Could not read image: ${err.message}`, 'error'); }
          }}>
            {(open) => <button type="button" className="btn-outline w-full" onClick={open}>Choose image (JPG / PNG / WebP)…</button>}
          </DropZone>
          {pendingImage?.type === 'image' && <img src={pendingImage.dataUrl} alt="Image to place" className="max-h-28 rounded-lg border border-slate-200 dark:border-slate-800" />}
        </div>
      )}

      {tool === 'signature' && (
        <div className="space-y-2">
          <button type="button" className="btn-outline w-full" onClick={() => setModal({ kind: 'signature' })}>Draw signature…</button>
          <DropZone accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp" onFiles={async (files) => {
            try {
              const img = await fileToDataUrl(files[0]);
              setPendingImage({ dataUrl: img.dataUrl, aspect: img.width / img.height, type: 'signature' });
              toast('Signature image ready — click on the page to place it.');
            } catch (err) { toast(`Could not read image: ${err.message}`, 'error'); }
          }}>
            {(open) => <button type="button" className="btn-outline w-full" onClick={open}>Upload signature image…</button>}
          </DropZone>
          {pendingImage?.type === 'signature' && <img src={pendingImage.dataUrl} alt="Signature to place" className="max-h-24 rounded-lg border border-slate-200 dark:border-slate-800 bg-white" />}
          <p className="text-slate-500">A placed signature is an image overlay, not a cryptographic digital signature.</p>
        </div>
      )}

      {tool === 'redact' && (
        <div className="rounded-xl bg-red-50 dark:bg-red-950/60 border border-red-200 dark:border-red-900 p-3 space-y-2">
          <p><strong>Permanent redaction.</strong> Drag black boxes over sensitive content on any pages, then apply.
            Affected pages are rasterized at high resolution with the boxes painted black and rebuilt as image
            pages — the hidden text is truly gone, and the whole text layer of those pages is lost.</p>
          <p>{redactAnnotations.length} redaction box(es) marked.</p>
          <button type="button" className="btn-danger w-full" disabled={!redactAnnotations.length}
            onClick={() => setModal({ kind: 'confirm-redact' })}>
            Apply redactions permanently
          </button>
        </div>
      )}

      {selected && (
        <div className="border-t border-slate-200 dark:border-slate-800 pt-3 space-y-3">
          <span className="label">Selected annotation ({selected.type}, page {selected.page + 1})</span>
          {(selected.type === 'text' || selected.type === 'cover' || selected.type === 'note' || selected.type === 'stamp') && (
            <div>
              <label className="label" htmlFor="sel-text">Text</label>
              <textarea id="sel-text" rows={3} value={selected.text || ''} className="input"
                onChange={(e) => updateAnnotation(selected.id, { text: e.target.value })} />
            </div>
          )}
          {(selected.type === 'text' || selected.type === 'cover') && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="label" htmlFor="sel-size">Font size</label>
                <input id="sel-size" type="number" min="6" max="96" value={selected.fontSize || 16} className="input"
                  onChange={(e) => updateAnnotation(selected.id, { fontSize: Number(e.target.value) || 16 })} />
              </div>
              <div>
                <label className="label" htmlFor="sel-color">Colour</label>
                <input id="sel-color" type="color" value={selected.color || '#111111'} className="w-full h-9 rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent"
                  onChange={(e) => updateAnnotation(selected.id, { color: e.target.value })} />
              </div>
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-outline" onClick={() => {
              pushHistory();
              const copy = { ...selected, id: uid(), x: clamp01(selected.x + 0.03), y: clamp01(selected.y + 0.03) };
              setAnnotations((p) => [...p, copy]); setSelectedId(copy.id);
            }}>Duplicate</button>
            <button type="button" className="btn-danger" onClick={() => deleteAnnotation(selected.id)}>Delete annotation</button>
          </div>
          <p className="text-slate-500">Tip: with the Select tool, drag an annotation to move it. Delete key also works.</p>
        </div>
      )}

      <div className="border-t border-slate-200 dark:border-slate-800 pt-3">
        <span className="label">Annotations on this page ({pageAnnotations.length})</span>
        {pageAnnotations.length === 0 && <p className="text-slate-500">None yet. Pick a tool on the left and use it on the page.</p>}
        <ul className="space-y-1">
          {pageAnnotations.map((a) => (
            <li key={a.id} className="flex items-center gap-2">
              <button type="button" className={`flex-1 text-left px-2 py-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 ${a.id === selectedId ? 'bg-blue-100 dark:bg-blue-950' : ''}`}
                onClick={() => { setSelectedId(a.id); setTool('select'); }}>
                {a.type}{a.text ? `: ${String(a.text).slice(0, 28)}` : ''}
              </button>
              <button type="button" className="icon-btn" title="Delete this annotation" aria-label="Delete this annotation"
                onClick={() => deleteAnnotation(a.id)}>✕</button>
            </li>
          ))}
        </ul>
        <label className="flex items-center gap-2 mt-3">
          <input type="checkbox" checked={showEdits} onChange={(e) => setShowEdits(e.target.checked)} />
          Show edits overlay (untick for before/after preview of the original)
        </label>
      </div>
    </div>
  );

  const organizePanel = doc && (
    <div className="space-y-4 text-sm">
      <p className="text-slate-500 dark:text-slate-400">
        Drag pages to reorder (or use ← → on a page). Tick pages to select them for extract / delete / rotate.
        Page changes apply to your working copy — export to save; your original file is never overwritten.
      </p>
      <div className="grid grid-cols-2 gap-3">
        {Array.from({ length: doc.pageCount }, (_, i) => (
          <div
            key={`${i}-${doc.bytes.length}`}
            draggable
            onDragStart={() => { dragPageRef.current = i; }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              const from = dragPageRef.current;
              if (from === null || from === i) return;
              const order = Array.from({ length: doc.pageCount }, (_, k) => k);
              order.splice(i, 0, order.splice(from, 1)[0]);
              pageOp((b) => ops.reorderPages(b, order), remapAfterReorder(order), `Moved page ${from + 1} to position ${i + 1}.`);
            }}
            className={`card p-1.5 text-center cursor-grab min-w-0 overflow-hidden ${i === page ? 'ring-2 ring-brand-500' : ''}`}
          >
            <button type="button" className="block mx-auto w-full min-w-0" title={`Go to page ${i + 1}`} onClick={() => setPage(i)}>
              <Thumb pdf={doc.pdf} pageIndex={i} width={84} className="mx-auto max-w-full h-auto rounded border border-slate-200 dark:border-slate-800" />
            </button>
            <div className="mt-1 font-medium">Page {i + 1}</div>
            <label className="flex items-center justify-center gap-1 text-xs">
              <input type="checkbox" checked={organizeSel.includes(i)}
                onChange={(e) => setOrganizeSel((s) => (e.target.checked ? [...s, i] : s.filter((x) => x !== i)))} />
              Select
            </label>
            <div className="flex flex-wrap justify-center">
              <button type="button" className="icon-btn !w-8 !h-8" title="Move page left" aria-label="Move page left" disabled={i === 0}
                onClick={() => {
                  const order = Array.from({ length: doc.pageCount }, (_, k) => k);
                  [order[i - 1], order[i]] = [order[i], order[i - 1]];
                  pageOp((b) => ops.reorderPages(b, order), remapAfterReorder(order));
                }}>←</button>
              <button type="button" className="icon-btn !w-8 !h-8" title="Move page right" aria-label="Move page right" disabled={i === doc.pageCount - 1}
                onClick={() => {
                  const order = Array.from({ length: doc.pageCount }, (_, k) => k);
                  [order[i + 1], order[i]] = [order[i], order[i + 1]];
                  pageOp((b) => ops.reorderPages(b, order), remapAfterReorder(order));
                }}>→</button>
              <button type="button" className="icon-btn !w-8 !h-8" title="Rotate page 90°" aria-label="Rotate page"
                onClick={() => pageOp((b) => ops.rotatePages(b, [i], 90), null, `Rotated page ${i + 1}.`)}>⟳</button>
              <button type="button" className="icon-btn !w-8 !h-8" title="Duplicate page" aria-label="Duplicate page"
                onClick={() => pageOp((b) => ops.duplicatePage(b, i), remapAfterInsert(i + 1), `Duplicated page ${i + 1}.`)}>⧉</button>
              <button type="button" className="icon-btn !w-8 !h-8" title="Delete page" aria-label="Delete page"
                onClick={() => setModal({ kind: 'confirm-delete-pages', indices: [i] })}>🗑</button>
            </div>
          </div>
        ))}
      </div>

      <div className="flex flex-wrap gap-2">
        <button type="button" className="btn-outline" onClick={() => pageOp((b) => ops.insertBlankPage(b, page), remapAfterInsert(page), 'Blank page inserted before current page.')}>
          Insert blank before page {page + 1}
        </button>
        <button type="button" className="btn-outline" onClick={() => pageOp((b) => ops.insertBlankPage(b, page + 1), remapAfterInsert(page + 1), 'Blank page inserted after current page.')}>
          Insert blank after
        </button>
        <button type="button" className="btn-outline" disabled={!organizeSel.length}
          onClick={() => pageOp((b) => ops.rotatePages(b, organizeSel, 90), null, `Rotated ${organizeSel.length} page(s).`)}>
          Rotate selected 90°
        </button>
        <button type="button" className="btn-outline" disabled={!organizeSel.length}
          onClick={() => runBusy('Extracting pages…', async () => {
            const out = await ops.extractPages(doc.bytes, [...organizeSel].sort((a, b) => a - b));
            downloadBytes(out, `${baseName(doc.name)}-extract.pdf`);
            toast(`Extracted ${organizeSel.length} page(s) to a new PDF.`);
          })}>
          Extract selected to new PDF
        </button>
        <button type="button" className="btn-danger" disabled={!organizeSel.length}
          onClick={() => setModal({ kind: 'confirm-delete-pages', indices: [...organizeSel].sort((a, b) => a - b) })}>
          Delete selected
        </button>
        {organizeSel.length > 0 && (
          <button type="button" className="btn-ghost" onClick={() => setOrganizeSel([])}>Clear selection ({organizeSel.length})</button>
        )}
      </div>

      <div className="border-t border-slate-200 dark:border-slate-800 pt-3 space-y-3">
        <h3 className="font-semibold">Extract by page range</h3>
        <div className="flex gap-2">
          <input className="input" placeholder="e.g. 1-3, 5, 8-10" value={extractRange}
            onChange={(e) => setExtractRange(e.target.value)} aria-label="Page range to extract" />
          <button type="button" className="btn-primary shrink-0" onClick={() => runBusy('Extracting…', async () => {
            const indices = ops.parsePageRanges(extractRange, doc.pageCount);
            const out = await ops.extractPages(doc.bytes, indices);
            downloadBytes(out, `${baseName(doc.name)}-pages-${extractRange.replace(/[^0-9,-]/g, '')}.pdf`);
            toast(`Extracted ${indices.length} page(s).`);
          })}>Extract</button>
        </div>

        <h3 className="font-semibold">Split into multiple PDFs</h3>
        <p className="text-slate-500">Parts download one after another — your browser may ask permission for multiple downloads.</p>
        <div className="flex items-center gap-2">
          <label htmlFor="split-every">Every</label>
          <input id="split-every" type="number" min="1" max={doc.pageCount} value={splitEvery}
            onChange={(e) => setSplitEvery(Number(e.target.value) || 1)} className="input w-20" />
          <span>page(s)</span>
          <button type="button" className="btn-primary" onClick={() => runBusy('Splitting…', async () => {
            const parts = await ops.splitPdf(doc.bytes, ops.splitPlan(doc.pageCount, 'every', splitEvery));
            for (let i = 0; i < parts.length; i += 1) {
              downloadBytes(parts[i], `${baseName(doc.name)}-part-${i + 1}.pdf`);
              await new Promise((res) => setTimeout(res, 350));
            }
            toast(`Split into ${parts.length} file(s).`);
          })}>Split &amp; download</button>
        </div>
        <div className="flex gap-2">
          <input className="input" placeholder="Ranges separated by ;  e.g. 1-2; 3-5; 6" value={splitRanges}
            onChange={(e) => setSplitRanges(e.target.value)} aria-label="Split ranges" />
          <button type="button" className="btn-primary shrink-0" onClick={() => runBusy('Splitting…', async () => {
            const ranges = splitRanges.split(';').map((s) => s.trim()).filter(Boolean);
            if (!ranges.length) throw new Error('Type ranges like 1-2; 3-5');
            const parts = await ops.splitPdf(doc.bytes, ops.splitPlan(doc.pageCount, 'ranges', ranges));
            for (let i = 0; i < parts.length; i += 1) {
              downloadBytes(parts[i], `${baseName(doc.name)}-part-${i + 1}.pdf`);
              await new Promise((res) => setTimeout(res, 350));
            }
            toast(`Split into ${parts.length} file(s).`);
          })}>Split by ranges</button>
        </div>
      </div>
    </div>
  );

  const searchPanel = (
    <div className="space-y-3 text-sm">
      <form onSubmit={(e) => {
        e.preventDefault();
        runBusy('Searching all pages…', async () => {
          const results = await searchText(doc.pdf, search.query);
          setSearch((s) => ({ ...s, results, done: true }));
          if (!results.length) toast('No matches. Scanned/image PDFs have no embedded text to search — try OCR.', 'warn');
        });
      }} className="flex gap-2">
        <input className="input" placeholder="Search text in this PDF…" value={search.query}
          onChange={(e) => setSearch((s) => ({ ...s, query: e.target.value }))} aria-label="Search text" />
        <button type="submit" className="btn-primary shrink-0">Search</button>
      </form>
      {search.done && <p className="text-slate-500">{search.results.length} match(es){search.results.length >= 20 ? ' (first 20 per page shown)' : ''}. Click a result to jump to its page.</p>}
      <ul className="space-y-2">
        {search.results.map((r, i) => (
          <li key={i}>
            <button type="button" className="w-full text-left card px-3 py-2 hover:ring-2 hover:ring-brand-500/50" onClick={() => setPage(r.page)}>
              <span className="font-semibold">Page {r.page + 1}</span>
              <span className="block text-slate-500 dark:text-slate-400">{r.snippet}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );

  const finishPanel = (
    <div className="space-y-4 text-sm">
      <p className="text-slate-500 dark:text-slate-400">These are applied when you Export (top right). They are drawn on every page.</p>
      <div className="space-y-2">
        <label className="flex items-center gap-2 font-medium">
          <input type="checkbox" checked={finish.watermarkOn} onChange={(e) => setFinishField({ watermarkOn: e.target.checked })} />
          Diagonal watermark
        </label>
        {finish.watermarkOn && (
          <div className="grid grid-cols-2 gap-3 pl-6">
            <div className="col-span-2">
              <label className="label" htmlFor="wm-text">Watermark text</label>
              <input id="wm-text" className="input" value={finish.watermarkText} onChange={(e) => setFinishField({ watermarkText: e.target.value })} />
            </div>
            <div>
              <label className="label" htmlFor="wm-opacity">Opacity {Math.round(finish.watermarkOpacity * 100)}%</label>
              <input id="wm-opacity" type="range" min="0.05" max="0.6" step="0.05" value={finish.watermarkOpacity}
                onChange={(e) => setFinishField({ watermarkOpacity: Number(e.target.value) })} className="w-full" />
            </div>
            <div>
              <label className="label" htmlFor="wm-size">Size (pt)</label>
              <input id="wm-size" type="number" min="12" max="120" value={finish.watermarkSize} className="input"
                onChange={(e) => setFinishField({ watermarkSize: Number(e.target.value) || 54 })} />
            </div>
            <div>
              <label className="label" htmlFor="wm-color">Colour</label>
              <input id="wm-color" type="color" value={finish.watermarkColor}
                onChange={(e) => setFinishField({ watermarkColor: e.target.value })}
                className="w-full h-9 rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent" />
            </div>
          </div>
        )}
      </div>
      <div className="space-y-2">
        <label className="flex items-center gap-2 font-medium">
          <input type="checkbox" checked={finish.pageNumbers} onChange={(e) => setFinishField({ pageNumbers: e.target.checked })} />
          Page numbers (bottom centre)
        </label>
        {finish.pageNumbers && (
          <div className="pl-6">
            <label className="label" htmlFor="pn-format">Format — {'{n}'} = page, {'{total}'} = total</label>
            <input id="pn-format" className="input" value={finish.pageNumberFormat}
              onChange={(e) => setFinishField({ pageNumberFormat: e.target.value })} />
          </div>
        )}
      </div>
      <div>
        <label className="label" htmlFor="hdr">Header text (top centre, optional)</label>
        <input id="hdr" className="input" value={finish.header} onChange={(e) => setFinishField({ header: e.target.value })} />
      </div>
      <div>
        <label className="label" htmlFor="ftr">Footer text (bottom centre, optional)</label>
        <input id="ftr" className="input" value={finish.footer} onChange={(e) => setFinishField({ footer: e.target.value })} />
      </div>
      <div className="border-t border-slate-200 dark:border-slate-800 pt-3 space-y-3">
        <h3 className="font-semibold">Document metadata (written on export)</h3>
        {[['metaTitle', 'Title'], ['metaAuthor', 'Author'], ['metaSubject', 'Subject'], ['metaKeywords', 'Keywords (comma-separated)']].map(([key, label]) => (
          <div key={key}>
            <label className="label" htmlFor={key}>{label}</label>
            <input id={key} className="input" value={finish[key]} onChange={(e) => setFinishField({ [key]: e.target.value })} />
          </div>
        ))}
      </div>
      <button type="button" className="btn-primary w-full" onClick={exportPdf}>Export PDF with these settings</button>
    </div>
  );

  const securityPanel = (
    <div className="space-y-5 text-sm">
      <div className="space-y-3">
        <h3 className="font-semibold">Password-protect the export (AES-256)</h3>
        <p className="text-slate-500 dark:text-slate-400">
          Real encryption via the maintained @cantoo/pdf-lib fork (round-trip tested). Anyone opening the
          exported file will need the password. <strong>Do not forget it — there is no recovery.</strong>
        </p>
        <label className="flex items-center gap-2 font-medium">
          <input type="checkbox" checked={protect.on} onChange={(e) => setProtect((p) => ({ ...p, on: e.target.checked }))} />
          Protect exported PDF with a password
        </label>
        {protect.on && (
          <div className="space-y-3 pl-6">
            <div>
              <label className="label" htmlFor="pw-user">Open password</label>
              <input id="pw-user" type="password" className="input" value={protect.user} autoComplete="new-password"
                onChange={(e) => setProtect((p) => ({ ...p, user: e.target.value }))} />
            </div>
            <div>
              <label className="label" htmlFor="pw-owner">Owner password (optional, defaults to open password)</label>
              <input id="pw-owner" type="password" className="input" value={protect.owner} autoComplete="new-password"
                onChange={(e) => setProtect((p) => ({ ...p, owner: e.target.value }))} />
            </div>
            <button type="button" className="btn-primary w-full" onClick={exportPdf}>Export password-protected PDF</button>
          </div>
        )}
      </div>

      <div className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-3">
        <h3 className="font-semibold">Remove password from a PDF (password known)</h3>
        <p className="text-slate-500 dark:text-slate-400">
          Only for files you own or are authorised to unlock. Produces a new unprotected copy;
          bookmarks/outlines may not carry over. The original file is unchanged.
        </p>
        <DropZone accept="application/pdf,.pdf" onFiles={async (files) => {
          const f = files[0];
          const problem = validatePdfFile(f);
          if (problem) { toast(problem, 'error'); return; }
          setDecryptState((s) => ({ ...s, file: f, bytes: null }));
          const bytes = await fileToBytes(f);
          setDecryptState((s) => ({ ...s, file: f, bytes }));
        }}>
          {(open) => <button type="button" className="btn-outline w-full" onClick={open}>Choose protected PDF…</button>}
        </DropZone>
        {decryptState.file && <p>File: <strong>{decryptState.file.name}</strong></p>}
        <div>
          <label className="label" htmlFor="dec-pw">Its password</label>
          <input id="dec-pw" type="password" className="input" value={decryptState.password} autoComplete="off"
            onChange={(e) => setDecryptState((s) => ({ ...s, password: e.target.value }))} />
        </div>
        <button type="button" className="btn-primary w-full" disabled={!decryptState.bytes}
          onClick={() => runBusy('Removing password…', async () => {
            const out = await ops.decryptPdf(decryptState.bytes, decryptState.password);
            downloadBytes(out, `${baseName(decryptState.file.name)}-unlocked.pdf`);
            toast('Downloaded an unprotected copy. Keep it somewhere safe.');
          })}>
          Remove password &amp; download copy
        </button>
      </div>

      <div className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-2">
        <h3 className="font-semibold">Permanent redaction</h3>
        <p className="text-slate-500 dark:text-slate-400">
          Use the <strong>Redact</strong> tool (left toolbar) to drag black boxes over sensitive content,
          then apply. Affected pages are rasterized and rebuilt as images, so the content underneath is
          truly removed — not just covered. Those pages lose their text layer.
        </p>
        <p>{redactAnnotations.length} redaction box(es) marked.</p>
        <div className="flex gap-2">
          <button type="button" className="btn-outline" onClick={() => { setTool('redact'); setPanel('properties'); }}>Mark redaction boxes</button>
          <button type="button" className="btn-danger" disabled={!redactAnnotations.length}
            onClick={() => setModal({ kind: 'confirm-redact' })}>Apply permanently</button>
        </div>
      </div>
    </div>
  );

  const convertPanel = doc && (
    <div className="space-y-5 text-sm">
      <div className="space-y-2">
        <h3 className="font-semibold">This PDF → images</h3>
        <div className="flex items-center gap-2">
          <label htmlFor="img-fmt">Format</label>
          <select id="img-fmt" className="input w-28" value={convertState.imgFormat}
            onChange={(e) => setConvertState((s) => ({ ...s, imgFormat: e.target.value }))}>
            <option value="png">PNG</option><option value="jpg">JPG</option>
          </select>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn-outline" onClick={() => pagesToImages(false, convertState.imgFormat)}>
            Current page ({page + 1}) → {convertState.imgFormat.toUpperCase()}
          </button>
          <button type="button" className="btn-outline" onClick={() => pagesToImages(true, convertState.imgFormat)}>
            All {doc.pageCount} pages → images
          </button>
        </div>
        <p className="text-slate-500">Rendered at 2× page size. All-pages downloads files one by one; allow multiple downloads if asked.</p>
      </div>

      <div className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-2">
        <h3 className="font-semibold">This PDF → text</h3>
        <button type="button" className="btn-outline" onClick={pdfToText}>Download all text (.txt)</button>
        <p className="text-slate-500">Extracts the embedded text layer. Scanned PDFs have none — use OCR below.</p>
      </div>

      <div className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-2">
        <h3 className="font-semibold">OCR current page → text (optional)</h3>
        <p className="text-slate-500 dark:text-slate-400">
          For scanned pages. Runs locally with Tesseract.js (English). <strong>First use downloads the OCR
          engine and language data from a CDN</strong> — your page image is processed on this device and is
          not uploaded. Accuracy varies; always proofread.
        </p>
        <button type="button" className="btn-outline" disabled={convertState.ocrBusy} onClick={ocrCurrentPage}>
          {convertState.ocrBusy ? 'Running OCR…' : `OCR page ${page + 1}`}
        </button>
        {convertState.ocrText && (
          <>
            <textarea className="input" rows={8} value={convertState.ocrText}
              onChange={(e) => setConvertState((s) => ({ ...s, ocrText: e.target.value }))} aria-label="OCR result" />
            <button type="button" className="btn-primary"
              onClick={() => downloadText(convertState.ocrText, `${baseName(doc.name)}-page-${page + 1}-ocr.txt`)}>
              Download OCR text (.txt)
            </button>
          </>
        )}
      </div>

      <div className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-2">
        <h3 className="font-semibold">OCR whole document → searchable PDF</h3>
        <p className="text-slate-500 dark:text-slate-400">
          OCRs <strong>all {doc.pageCount} page(s)</strong> and downloads a PDF that looks like your scan but
          with an invisible, selectable/searchable text layer. English only; accuracy varies, especially on
          handwriting and poor scans — proofread by searching. <strong>First use downloads the OCR engine and
          language data from a CDN</strong>; your pages stay on this device. Large documents take a while.
        </p>
        <button type="button" className="btn-primary" disabled={convertState.ocrAllBusy || convertState.ocrBusy}
          onClick={ocrWholeDocument}>
          {convertState.ocrAllBusy ? (convertState.ocrAllProgress || 'Running OCR…') : `OCR all ${doc.pageCount} pages → searchable PDF`}
        </button>
        {convertState.ocrAllBusy && convertState.ocrAllProgress && (
          <p aria-live="polite">{convertState.ocrAllProgress}</p>
        )}
      </div>

      <div className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-2">
        <h3 className="font-semibold">Images → PDF</h3>
        <DropZone accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp" multiple onFiles={imagesToPdfFiles}>
          {(open) => <button type="button" className="btn-outline w-full" onClick={open}>Choose JPG / PNG / WebP images…</button>}
        </DropZone>
        <p className="text-slate-500">One image per page, in the order chosen. WebP is converted to PNG in your browser first.</p>
      </div>

      <div className="border-t border-slate-200 dark:border-slate-800 pt-4 space-y-2">
        <h3 className="font-semibold">Compress this PDF</h3>
        {compressPanelBody}
      </div>
    </div>
  );

  const formsPanel = doc && (
    <div className="space-y-4 text-sm">
      <div>
        <h3 className="font-semibold">Fill PDF form</h3>
        <p className="text-slate-500 dark:text-slate-400">
          Fill the form fields inside this PDF, then download it <strong>filled</strong> (fields stay editable)
          or <strong>flattened</strong> (values baked in, fields removed — best for submitting).
          Your original file is never changed.
        </p>
      </div>
      {formState.loading && <p>Reading form fields…</p>}
      {formState.error && <p className="text-red-600">Could not read form fields: {formState.error}</p>}
      {!formState.loading && formState.fields && formState.fields.length === 0 && (
        <p className="rounded-xl bg-slate-100 dark:bg-slate-900 p-3">
          This PDF has <strong>no fillable form fields</strong>. If it looks like a form, it is probably a
          printed/scanned form — use Add text (Edit panel) to type over the blanks, or Edit text to change printed text.
        </p>
      )}
      {formState.hasXFA && (
        <p className="rounded-xl bg-amber-50 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-800 p-3">
          This is an <strong>XFA form</strong>, which this app cannot fill safely — filling it here would
          produce a broken file. Use the form provider’s own app or portal for this PDF.
        </p>
      )}
      {formState.fields && formState.fields.length > 0 && (
        <>
          <p>{formState.fields.length} field(s) found.</p>
          <div className="space-y-3">
            {formState.fields.map((f) => {
              const setVal = (v) => setFormState((s) => ({ ...s, values: { ...s.values, [f.name]: v } }));
              const val = formState.values[f.name];
              return (
                <div key={f.name} className="space-y-1">
                  <label className="label" htmlFor={`form-${f.name}`}>{f.name}{f.readOnly ? ' (read-only)' : ''}</label>
                  {f.type === 'text' && (
                    f.multiline
                      ? <textarea id={`form-${f.name}`} className="input" rows={3} disabled={f.readOnly}
                          maxLength={f.maxLength} value={val || ''} onChange={(e) => setVal(e.target.value)} />
                      : <input id={`form-${f.name}`} className="input" disabled={f.readOnly}
                          maxLength={f.maxLength} value={val || ''} onChange={(e) => setVal(e.target.value)} />
                  )}
                  {f.type === 'checkbox' && (
                    <label className="flex items-center gap-2">
                      <input id={`form-${f.name}`} type="checkbox" disabled={f.readOnly}
                        checked={!!val} onChange={(e) => setVal(e.target.checked)} /> Tick this box
                    </label>
                  )}
                  {f.type === 'radio' && (
                    <div className="space-y-1" role="radiogroup" aria-label={f.name}>
                      {f.options.map((o) => (
                        <label key={o} className="flex items-center gap-2">
                          <input type="radio" name={`form-${f.name}`} disabled={f.readOnly}
                            checked={val === o} onChange={() => setVal(o)} /> {o}
                        </label>
                      ))}
                      <button type="button" className="btn-ghost !px-2 !py-0.5 text-xs" disabled={f.readOnly || !val}
                        onClick={() => setVal('')}>Clear choice</button>
                    </div>
                  )}
                  {f.type === 'dropdown' && (
                    f.editable
                      ? <input id={`form-${f.name}`} className="input" disabled={f.readOnly} value={val || ''}
                          list={`form-${f.name}-options`} onChange={(e) => setVal(e.target.value)} />
                      : <select id={`form-${f.name}`} className="input" disabled={f.readOnly} value={val || ''}
                          onChange={(e) => setVal(e.target.value)}>
                          <option value="">— choose —</option>
                          {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
                        </select>
                  )}
                  {f.type === 'dropdown' && f.editable && (
                    <datalist id={`form-${f.name}-options`}>
                      {f.options.map((o) => <option key={o} value={o} />)}
                    </datalist>
                  )}
                  {f.type === 'optionlist' && (
                    <select id={`form-${f.name}`} className="input" disabled={f.readOnly}
                      multiple={!!f.multiselect} size={Math.min(6, Math.max(2, f.options.length))}
                      value={f.multiselect ? (Array.isArray(val) ? val : []) : (Array.isArray(val) ? (val[0] || '') : (val || ''))}
                      onChange={(e) => setVal(f.multiselect
                        ? [...e.target.selectedOptions].map((o) => o.value)
                        : [e.target.value])}>
                      {f.options.map((o) => <option key={o} value={o}>{o}</option>)}
                    </select>
                  )}
                  {(f.type === 'button' || f.type === 'signature' || f.type === 'unknown') && (
                    <p className="text-slate-500">
                      {f.type === 'signature'
                        ? 'Signature field — cryptographic signing is not supported here. Use the Signature tool (Edit panel) to place a signature image instead; that is a picture, not a digital signature.'
                        : `This ${f.type} field cannot be filled here and will be left as-is.`}
                    </p>
                  )}
                </div>
              );
            })}
          </div>
          <div className="flex flex-wrap gap-2 border-t border-slate-200 dark:border-slate-800 pt-3">
            <button type="button" className="btn-primary" disabled={formState.hasXFA}
              onClick={() => exportFilledForm(false)}>Download filled (editable)</button>
            <button type="button" className="btn-outline" disabled={formState.hasXFA}
              onClick={() => exportFilledForm(true)}>Download flattened (for submitting)</button>
          </div>
          <p className="text-slate-500">Overlay annotations (drawings, stamps) are not included in these downloads — use the top Export button for those.</p>
        </>
      )}
    </div>
  );

  const infoPanel = doc && (
    <div className="space-y-3 text-sm">
      <h3 className="font-semibold">Document information</h3>
      <dl className="space-y-2">
        {[
          ['File name', doc.name],
          ['Working copy size', formatBytes(doc.bytes.length)],
          ['Pages', doc.pageCount],
          ['Current page size', `${Math.round(pageSize.width)} × ${Math.round(pageSize.height)} pt`],
          ['Title', doc.metadata.title || '—'],
          ['Author', doc.metadata.author || '—'],
          ['Subject', doc.metadata.subject || '—'],
          ['Keywords', doc.metadata.keywords || '—'],
          ['Creator', doc.metadata.creator || '—'],
          ['Producer', doc.metadata.producer || '—'],
          ['Created', doc.metadata.creationDate ? new Date(doc.metadata.creationDate).toLocaleString() : '—'],
          ['Modified', doc.metadata.modificationDate ? new Date(doc.metadata.modificationDate).toLocaleString() : '—'],
          ['Opened with password', doc.wasEncrypted ? 'Yes — editing a decrypted working copy' : 'No'],
          ['Annotations (not yet exported)', annotations.length],
        ].map(([k, v]) => (
          <div key={k} className="flex gap-3">
            <dt className="w-36 shrink-0 text-slate-500 dark:text-slate-400">{k}</dt>
            <dd className="flex-1 break-words">{String(v)}</dd>
          </div>
        ))}
      </dl>
      <p className="text-slate-500">Edit Title/Author/Subject/Keywords in the Finish panel; they are written on export.</p>
      <div className="border-t border-slate-200 dark:border-slate-800 pt-3 space-y-2">
        <h3 className="font-semibold">Keyboard shortcuts</h3>
        <ul className="text-slate-500 dark:text-slate-400 space-y-1">
          <li>Ctrl/Cmd+O — open PDF · Ctrl/Cmd+S — export</li>
          <li>Ctrl/Cmd+Z / Ctrl/Cmd+Y — undo / redo</li>
          <li>← → — previous / next page · + − — zoom</li>
          <li>Delete — delete selected annotation</li>
        </ul>
      </div>
    </div>
  );

  const PANELS = [
    ['properties', 'Edit'],
    ['organize', 'Pages'],
    ['search', 'Search'],
    ['finish', 'Finish'],
    ['security', 'Security'],
    ['forms', 'Forms'],
    ['convert', 'Convert'],
    ['info', 'Info'],
  ];
  const panelBody = {
    properties: propertiesPanel,
    organize: organizePanel,
    search: searchPanel,
    finish: finishPanel,
    security: securityPanel,
    forms: formsPanel,
    convert: convertPanel,
    info: infoPanel,
  }[panel];

  // ---------------------------------------------------------- home
  const openWithPanel = (panelId) => {
    if (doc) { setScreen('editor'); setPanel(panelId); setShowPanel(true); }
    else { pendingOpenPanelRef.current = panelId; openInputRef.current?.click(); }
  };

  const openForTextEdit = () => {
    if (doc) {
      setScreen('editor'); setTextEditMode(true); setPanel('properties'); setShowPanel(true);
    } else {
      pendingTextEditRef.current = true;
      openInputRef.current?.click();
    }
  };

  const dashboardCards = [
    { title: 'Open PDF', desc: 'View and read a PDF', icon: '📂', action: () => openInputRef.current?.click() },
    { title: 'Edit PDF', desc: 'Click existing text and truly replace it, plus overlay tools', icon: '✏️', action: openForTextEdit },
    { title: 'Merge PDF', desc: 'Combine several PDFs into one', icon: '🧩', action: () => setModal({ kind: 'merge' }) },
    { title: 'Split PDF', desc: 'Split by ranges or every N pages', icon: '✂️', action: () => openWithPanel('organize') },
    { title: 'Compress PDF', desc: 'Lossless, raster, or to a target size like under 200 KB', icon: '🗜️', action: () => setModal({ kind: 'compress' }) },
    { title: 'Fill Form', desc: 'Fill PDF form fields, download filled or flattened', icon: '📝', action: () => openWithPanel('forms') },
    { title: 'Convert PDF', desc: 'Pages to images, text, OCR to searchable PDF, images to PDF', icon: '🔄', action: () => openWithPanel('convert') },
    { title: 'Organize Pages', desc: 'Reorder, rotate, delete, extract pages', icon: '🗂️', action: () => openWithPanel('organize') },
    { title: 'Images to PDF', desc: 'JPG / PNG / WebP into one PDF', icon: '🖼️', action: () => setModal({ kind: 'images' }) },
  ];

  const homeScreen = (
    <main className="max-w-6xl mx-auto px-4 py-8 w-full">
      <div className="text-center mb-8">
        <h1 className="text-3xl sm:text-4xl font-bold">Personal PDF Editor</h1>
        <p className="mt-2 text-slate-500 dark:text-slate-400 max-w-2xl mx-auto">
          Your private PDF workspace. Everything runs <strong>in this browser</strong> — documents are never
          uploaded, there are no accounts, no analytics and no paid APIs. Your original files are never overwritten;
          exports are always new downloads.
        </p>
      </div>

      {sessionInfo && !doc && (
        <div className="card p-4 mb-6 flex flex-wrap items-center gap-3 border-amber-300 dark:border-amber-800">
          <div className="flex-1 min-w-52">
            <strong>Unsaved session found:</strong> {sessionInfo.name}
            <span className="block text-sm text-slate-500">
              Auto-saved {new Date(sessionInfo.savedAt).toLocaleString()} — stored only in this browser.
            </span>
          </div>
          <button type="button" className="btn-primary" onClick={() => runBusy('Restoring session…', async () => {
            await installDocument(sessionInfo.name, sessionInfo.bytes, {
              annotations: sessionInfo.annotations || [], startPage: sessionInfo.page || 0,
            });
            toast('Session restored, including your annotations.');
          })}>Restore session</button>
          <button type="button" className="btn-outline" onClick={() => setModal({ kind: 'confirm-clear-session' })}>
            Delete stored session
          </button>
        </div>
      )}

      <DropZone accept="application/pdf,.pdf" onFiles={openFiles}
        className="border-2 border-dashed border-slate-300 dark:border-slate-700 rounded-3xl p-8 sm:p-12 text-center bg-white/60 dark:bg-slate-900/60 mb-8">
        {(open) => (
          <>
            <div className="text-5xl mb-3" aria-hidden="true">📄</div>
            <p className="text-lg font-medium mb-1">Drag &amp; drop a PDF here</p>
            <p className="text-sm text-slate-500 dark:text-slate-400 mb-4">
              Processed locally on your device. Password-protected PDFs ask for the password.
            </p>
            <button type="button" className="btn-primary text-base px-5 py-2.5" onClick={open}>Browse for a PDF…</button>
            <p className="text-xs text-slate-400 mt-3">Shortcut: Ctrl/Cmd+O</p>
          </>
        )}
      </DropZone>

      <div className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-10">
        {dashboardCards.map((c) => (
          <button key={c.title} type="button" onClick={c.action}
            className="card p-5 text-left hover:ring-2 hover:ring-brand-500/60 transition-shadow">
            <div className="text-3xl mb-2" aria-hidden="true">{c.icon}</div>
            <div className="font-semibold">{c.title}</div>
            <div className="text-sm text-slate-500 dark:text-slate-400">{c.desc}</div>
          </button>
        ))}
      </div>

      <div className="grid md:grid-cols-2 gap-6">
        <section className="card p-5">
          <div className="flex items-center justify-between mb-3">
            <h2 className="text-lg font-semibold">Recent documents</h2>
            {recent.length > 0 && (
              <button type="button" className="btn-ghost text-red-600" onClick={() => setModal({ kind: 'confirm-clear-recent' })}>
                Delete all
              </button>
            )}
          </div>
          <p className="text-sm text-slate-500 dark:text-slate-400 mb-3">
            Stored only in this browser (IndexedDB) so you can reopen them. Deleting here removes this
            browser copy — it does not touch the original file on your device, and browser storage deletion
            is not a guaranteed secure erase of the underlying disk data.
          </p>
          {recent.length === 0 && <p className="text-slate-500">Nothing yet. Open a PDF and it will appear here (files over {formatBytes(MAX_STORE_BYTES)} are not stored).</p>}
          <ul className="space-y-2">
            {recent.map((r) => (
              <li key={r.id} className="flex items-center gap-3 border border-slate-200 dark:border-slate-800 rounded-xl px-3 py-2">
                <span aria-hidden="true">📄</span>
                <span className="flex-1 min-w-0">
                  <span className="block truncate font-medium" title={r.name}>{r.name}</span>
                  <span className="block text-xs text-slate-500">
                    {r.pageCount} page(s) · {formatBytes(r.size)} · {new Date(r.openedAt).toLocaleString()}
                  </span>
                </span>
                <button type="button" className="btn-outline" onClick={() => openBytes(r.name, r.bytes)}>Open</button>
                <button type="button" className="icon-btn" title="Delete from Recent (browser copy only)" aria-label="Delete from Recent"
                  onClick={() => setModal({ kind: 'confirm-delete-recent', entry: r })}>🗑</button>
              </li>
            ))}
          </ul>
        </section>

        <section className="card p-5 space-y-4">
          <h2 className="text-lg font-semibold">Settings &amp; privacy</h2>
          <div className="flex items-center justify-between gap-3">
            <span>Theme</span>
            <button type="button" className="btn-outline" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
              {theme === 'dark' ? '☀️ Switch to light' : '🌙 Switch to dark'}
            </button>
          </div>
          <ul className="text-sm text-slate-500 dark:text-slate-400 space-y-1.5 list-disc pl-5">
            <li>No backend, no account, no analytics, no tracking, no API keys.</li>
            <li>Documents are processed in your browser and never uploaded.</li>
            <li>Recent documents + session auto-save live in this browser&apos;s IndexedDB only — delete them any time.</li>
            <li>Only exception: first OCR use downloads the OCR engine/language files from a CDN; your page image stays on-device.</li>
            <li>Edit text truly replaces existing text in the PDF content stream; overlay tools (draw, stamps, signatures) add on top; redaction permanently rasterizes affected pages.</li>
          </ul>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn-outline" onClick={() => setModal({ kind: 'confirm-clear-session' })}>
              Delete stored session
            </button>
            <button type="button" className="btn-outline" onClick={() => setModal({ kind: 'shortcuts' })}>
              Keyboard shortcuts
            </button>
          </div>
        </section>
      </div>
    </main>
  );

  // ---------------------------------------------------------- editor
  const displayWidth = pageSize.width * zoom;
  const displayHeight = pageSize.height * zoom;

  const editorScreen = doc && (
    <div ref={editorRef} className="flex-1 flex flex-col min-h-0 bg-slate-200/70 dark:bg-slate-900">
      {/* top toolbar */}
      <div className="flex items-center gap-1 px-2 py-1.5 bg-white dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800 flex-wrap">
        <button type="button" className="btn-ghost" title="Back to dashboard" onClick={() => setScreen('home')}>⌂ Home</button>
        <span className="font-medium truncate max-w-44 sm:max-w-64" title={doc.name}>{doc.name}</span>
        <span className="text-xs text-slate-500 hidden md:inline">{doc.pageCount} pg · {formatBytes(doc.bytes.length)}</span>
        <button type="button" aria-pressed={textEditMode}
          className={textEditMode ? 'btn-primary' : 'btn-outline'}
          title="Genuine existing-text editing: click text on the page and replace it in the PDF (not an overlay)"
          onClick={toggleTextEditMode}>
          ✏️ Edit text{textEditMode ? ': ON' : ''}
        </button>
        <span className="flex-1" />
        <button type="button" className="icon-btn" title="Undo (Ctrl+Z)" aria-label="Undo"
          disabled={historyRef.current.undo.length === 0} onClick={undo}>↶</button>
        <button type="button" className="icon-btn" title="Redo (Ctrl+Y)" aria-label="Redo"
          disabled={historyRef.current.redo.length === 0} onClick={redo}>↷</button>
        <span className="w-px h-6 bg-slate-300 dark:bg-slate-700 mx-1" />
        <button type="button" className="icon-btn" title="Previous page (←)" aria-label="Previous page"
          disabled={page === 0} onClick={() => setPage(page - 1)}>‹</button>
        <span className="flex items-center gap-1 text-sm">
          <input
            aria-label="Page number"
            className="input w-16 text-center !py-1"
            type="number" min="1" max={doc.pageCount} value={page + 1}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (n >= 1 && n <= doc.pageCount) setPage(n - 1);
            }}
          />
          / {doc.pageCount}
        </span>
        <button type="button" className="icon-btn" title="Next page (→)" aria-label="Next page"
          disabled={page >= doc.pageCount - 1} onClick={() => setPage(page + 1)}>›</button>
        <span className="w-px h-6 bg-slate-300 dark:bg-slate-700 mx-1" />
        <button type="button" className="icon-btn" title="Zoom out (−)" aria-label="Zoom out"
          onClick={() => setZoom((z) => Math.max(0.2, +(z / 1.2).toFixed(3)))}>−</button>
        <span className="text-sm w-14 text-center">{Math.round(zoom * 100)}%</span>
        <button type="button" className="icon-btn" title="Zoom in (+)" aria-label="Zoom in"
          onClick={() => setZoom((z) => Math.min(4, +(z * 1.2).toFixed(3)))}>+</button>
        <button type="button" className="btn-ghost" title="Fit page width" onClick={fitWidth}>Fit</button>
        <button type="button" className="icon-btn" title="Rotate current page 90°" aria-label="Rotate current page"
          onClick={() => pageOp((b) => ops.rotatePages(b, [page], 90), null, `Rotated page ${page + 1}.`)}>⟳</button>
        <button type="button" className="icon-btn" title="Full-screen reading" aria-label="Full screen"
          onClick={() => {
            if (document.fullscreenElement) document.exitFullscreen();
            else editorRef.current?.requestFullscreen?.().catch(() => toast('Full screen was blocked by the browser.', 'warn'));
          }}>⛶</button>
        <button type="button" className={`icon-btn ${showThumbs ? 'active' : ''}`} title="Toggle page thumbnails" aria-label="Toggle thumbnails"
          onClick={() => setShowThumbs(!showThumbs)}>▦</button>
        <button type="button" className={`icon-btn ${showPanel ? 'active' : ''}`} title="Toggle side panel" aria-label="Toggle side panel"
          onClick={() => setShowPanel(!showPanel)}>☰</button>
        <span className="w-px h-6 bg-slate-300 dark:bg-slate-700 mx-1" />
        <button type="button" className="btn-ghost" title="Merge PDFs" onClick={() => setModal({ kind: 'merge' })}>Merge</button>
        <button type="button" className="btn-ghost" title="Print (opens print copy in a new tab)" onClick={printPdf}>🖨 Print</button>
        <input aria-label="Export file name" className="input w-40 !py-1 hidden sm:block" value={exportName}
          onChange={(e) => setExportName(e.target.value)} title="Export file name (rename here)" />
        <button type="button" className="btn-primary" title="Export edited PDF as a new download (Ctrl+S)" onClick={exportPdf}>
          ⬇ Export PDF
        </button>
      </div>

      <div className="flex-1 flex min-h-0 relative">
        {/* left tool rail */}
        <nav aria-label="Editing tools" className="w-20 sm:w-[88px] shrink-0 bg-white dark:bg-slate-950 border-r border-slate-200 dark:border-slate-800 overflow-y-auto overflow-x-hidden p-1.5 space-y-1">
          {TOOLS.map((t) => (
            <button key={t.id} type="button" title={`${t.label} — ${t.hint}`}
              className={`tool-btn ${tool === t.id ? 'active' : ''}`}
              onClick={() => { setTool(t.id); setTextEditMode(false); setEditingText(null); setPanel('properties'); setShowPanel(true); }}>
              <span className="text-lg leading-none" aria-hidden="true">{t.icon}</span>
              <span className="block w-full text-center break-words">{t.label}</span>
            </button>
          ))}
        </nav>

        {/* thumbnails */}
        {showThumbs && (
          <aside aria-label="Page thumbnails" className="hidden sm:block w-[132px] shrink-0 overflow-y-auto p-2 space-y-2 bg-slate-100 dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800">
            {Array.from({ length: doc.pageCount }, (_, i) => (
              <button key={i} type="button" onClick={() => setPage(i)} title={`Page ${i + 1}`}
                className={`block w-full rounded-lg p-1 ${i === page ? 'ring-2 ring-brand-500 bg-white dark:bg-slate-800' : 'hover:bg-white/70 dark:hover:bg-slate-800/70'}`}>
                <Thumb pdf={doc.pdf} pageIndex={i} width={104} className="mx-auto rounded border border-slate-300 dark:border-slate-700 bg-white" />
                <span className="block text-xs mt-1">{i + 1}</span>
              </button>
            ))}
          </aside>
        )}

        {/* canvas */}
        <div data-canvas-wrap className="flex-1 min-w-0 min-h-0 overflow-auto p-4">
          <div className="mx-auto relative shadow-xl bg-white" style={{ width: displayWidth, height: displayHeight }}
            onPointerDown={(e) => {
              if (textEditMode && editingText && !e.target.closest('[data-text-edit-box],[data-text-run]')) {
                applyEditingText();
              }
            }}>
            <canvas ref={canvasRef} style={{ width: displayWidth, height: displayHeight }} className="block" />
            <svg
              className="absolute inset-0 touch-none"
              width={displayWidth}
              height={displayHeight}
              viewBox={`0 0 ${pageSize.width} ${pageSize.height}`}
              preserveAspectRatio="none"
              style={{
                cursor: tool === 'select' ? 'default' : 'crosshair',
                pointerEvents: textEditMode ? 'none' : 'auto',
              }}
              onPointerDown={onOverlayPointerDown}
              onPointerMove={onOverlayPointerMove}
              onPointerUp={onOverlayPointerUp}
              role="img"
              aria-label={`Page ${page + 1} editing overlay. Current tool: ${tool}.`}
            >
              {showEdits && pageAnnotations.map((a) => renderAnnotation(a))}
              {draft && renderAnnotation(draft, true)}
            </svg>

            {textEditMode && !pageRotated && textEditItems.map((item) => {
              const left = (item.x / pageSize.width) * 100;
              const top = ((pageSize.height - item.y - (item.fontSize || 12)) / pageSize.height) * 100;
              const width = Math.max(((item.widthEstimate || 40) / pageSize.width) * 100, 3);
              const height = ((1.25 * (item.fontSize || 12)) / pageSize.height) * 100;
              const isEditing = editingText?.key === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  data-text-run={item.key}
                  aria-label={item.editable ? `Edit text: ${item.text}` : `Text cannot be edited: ${item.text}`}
                  title={item.editable ? `Click to edit: ${item.text}` : (item.reason || 'Cannot edit safely')}
                  className={`absolute z-10 rounded-sm border text-left ${
                    item.editable
                      ? 'border-blue-500/70 bg-blue-400/10 hover:bg-blue-400/30'
                      : 'border-amber-500/80 bg-amber-400/10 hover:bg-amber-400/25 cursor-not-allowed'
                  } ${isEditing ? 'ring-2 ring-blue-600 bg-blue-400/25' : ''}`}
                  style={{
                    left: `${left}%`, top: `${top}%`,
                    width: `${width}%`, height: `${height}%`,
                    minWidth: 24, minHeight: 18,
                  }}
                  onClick={() => onTextRunClick(item)}
                >
                  <span className="sr-only">{item.text}</span>
                </button>
              );
            })}

            {textEditMode && editingText && (
              <div
                data-text-edit-box
                className="absolute z-30 w-[min(360px,92%)] rounded-xl border border-blue-300 dark:border-blue-800 bg-white dark:bg-slate-950 shadow-2xl p-3 space-y-2 text-sm"
                style={{
                  left: `${Math.min(Math.max((editingText.x / pageSize.width) * 100, 0), 55)}%`,
                  top: `calc(${((pageSize.height - editingText.y) / pageSize.height) * 100}% + 6px)`,
                }}
              >
                <label className="label" htmlFor="true-text-edit-input">
                  Edit existing text (replaces it in the PDF)
                </label>
                <input
                  id="true-text-edit-input"
                  className="input w-full"
                  value={editingText.text}
                  autoFocus
                  onFocus={(e) => e.target.select()}
                  onChange={(e) => setEditingText({ ...editingText, text: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') { e.preventDefault(); applyEditingText(); }
                    else if (e.key === 'Escape') { e.preventDefault(); setEditingText(null); }
                  }}
                />
                <div className="grid grid-cols-3 gap-2">
                  <div>
                    <label className="label" htmlFor="true-text-edit-size">Size (pt)</label>
                    <input id="true-text-edit-size" type="number" min="4" max="144" className="input"
                      value={editingText.fontSize}
                      onChange={(e) => setEditingText({ ...editingText, fontSize: Number(e.target.value) || editingText.origFontSize })} />
                  </div>
                  <div>
                    <label className="label" htmlFor="true-text-edit-color">Colour</label>
                    <input id="true-text-edit-color" type="color"
                      className="w-full h-9 rounded-lg border border-slate-300 dark:border-slate-700 bg-transparent"
                      value={editingText.colorHex}
                      onChange={(e) => setEditingText({ ...editingText, colorHex: e.target.value })} />
                  </div>
                  <div>
                    <label className="label" htmlFor="true-text-edit-align">Align</label>
                    <select id="true-text-edit-align" className="input" value={editingText.align}
                      onChange={(e) => setEditingText({ ...editingText, align: e.target.value })}>
                      <option value="left">Left</option>
                      <option value="center">Centre</option>
                      <option value="right">Right</option>
                    </select>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className="btn-primary" onClick={() => applyEditingText()}>
                    Apply replacement
                  </button>
                  <button type="button" className="btn-danger" title="Delete this text from the PDF"
                    onClick={() => applyEditingText('')}>
                    Delete text
                  </button>
                  <button type="button" className="btn-ghost" onClick={() => setEditingText(null)}>
                    Cancel (Esc)
                  </button>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Enter or clicking outside also applies. Surrounding text will not reflow.
                </p>
              </div>
            )}
          </div>
        </div>

        {/* right panel */}
        {showPanel && (
          <aside aria-label="Side panel" className="absolute sm:static right-0 top-0 bottom-0 z-20 w-[86vw] max-w-sm sm:w-80 shrink-0 bg-white dark:bg-slate-950 border-l border-slate-200 dark:border-slate-800 flex flex-col shadow-xl sm:shadow-none">
            <div className="flex flex-wrap gap-1 p-2 border-b border-slate-200 dark:border-slate-800" role="tablist" aria-label="Panel tabs">
              {PANELS.map(([id, label]) => (
                <button key={id} type="button" role="tab" aria-selected={panel === id}
                  className={`btn-ghost !px-2.5 !py-1 text-[13px] ${panel === id ? 'bg-brand-600 text-white hover:bg-brand-600' : ''}`}
                  onClick={() => setPanel(id)}>
                  {label}
                  {id === 'security' && redactAnnotations.length > 0 ? ` (${redactAnnotations.length})` : ''}
                </button>
              ))}
              <span className="flex-1" />
              <button type="button" className="icon-btn sm:hidden" aria-label="Close panel" onClick={() => setShowPanel(false)}>✕</button>
            </div>
            <div className="flex-1 overflow-y-auto p-4 min-w-0 overflow-x-hidden">{panelBody}</div>
          </aside>
        )}
      </div>

      {/* status bar: always fully visible, never inside the scroll area */}
      <footer className="shrink-0 px-3 py-1.5 bg-white dark:bg-slate-950 border-t border-slate-200 dark:border-slate-800 text-center text-xs leading-relaxed text-slate-500 dark:text-slate-400">
        Page {page + 1} of {doc.pageCount} · {textEditMode
          ? `✏️ Edit existing text (${textEditGrouping === 'line' ? 'whole line' : 'text run'}): ${textRuns.length} run(s) detected`
          : `Tool: ${TOOLS.find((t) => t.id === tool)?.label}`}
        {annotations.length > 0 ? ` · ${annotations.length} annotation(s) not yet exported` : ''}
        {doc.wasEncrypted ? ' · Not auto-saved (password-protected original)' : ' · Auto-saved to this browser only'}
      </footer>
    </div>
  );

  // ---------------------------------------------------------- modals
  const confirmModal = (title, body, confirmLabel, onConfirm, danger = true) => (
    <Modal title={title} onClose={() => setModal(null)}>
      <div className="space-y-4 text-sm">
        <div>{body}</div>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={() => setModal(null)}>Cancel</button>
          <button type="button" className={danger ? 'btn-danger' : 'btn-primary'} onClick={onConfirm}>{confirmLabel}</button>
        </div>
      </div>
    </Modal>
  );

  let modalEl = null;
  if (modal?.kind === 'merge') {
    modalEl = <Modal title="Merge PDFs" wide onClose={() => setModal(null)}>{mergePanelBody}</Modal>;
  } else if (modal?.kind === 'compress') {
    modalEl = <Modal title="Compress PDF" wide onClose={() => setModal(null)}>{compressPanelBody}</Modal>;
  } else if (modal?.kind === 'images') {
    modalEl = (
      <Modal title="Images to PDF" onClose={() => setModal(null)}>
        <div className="space-y-3 text-sm">
          <p className="text-slate-500 dark:text-slate-400">Choose JPG, PNG or WebP images. One image per page, in the order chosen. WebP is converted to PNG in your browser.</p>
          <DropZone accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp" multiple onFiles={imagesToPdfFiles}
            className="border-2 border-dashed border-slate-300 dark:border-slate-700 rounded-2xl p-6 text-center">
            {(open) => (
              <>
                <p className="mb-2">Drag &amp; drop images here, or</p>
                <button type="button" className="btn-primary" onClick={open}>Choose images…</button>
              </>
            )}
          </DropZone>
        </div>
      </Modal>
    );
  } else if (modal?.kind === 'signature') {
    modalEl = (
      <Modal title="Draw your signature" wide onClose={() => setModal(null)}>
        <SignaturePad
          onCancel={() => setModal(null)}
          onDone={(dataUrl) => {
            setPendingImage({ dataUrl, aspect: 560 / 200, type: 'signature' });
            setTool('signature');
            setModal(null);
            toast('Signature ready — click on the page to place it.');
          }}
        />
      </Modal>
    );
  } else if (modal?.kind === 'text-input') {
    const isCover = modal.tool === 'cover';
    const isNote = modal.tool === 'note';
    modalEl = (
      <Modal
        title={isCover ? 'Cover & replace (overlay)' : isNote ? 'Add comment note' : 'Add text (overlay)'}
        onClose={() => setModal(null)}
      >
        <form
          className="space-y-3 text-sm"
          onSubmit={(e) => {
            e.preventDefault();
            const text = modal.value.trim();
            if (!text) { toast('Type some text first.', 'warn'); return; }
            if (isCover) {
              addAnnotation({
                ...modal.rect, id: uid(), type: 'cover', text,
                fontSize: settings.fontSize, fontFamily: settings.fontFamily,
                color: settings.color, coverColor: settings.coverColor, align: settings.align,
              });
              toast('Covered with new text (overlay). The original text is still underneath in the file — use Redact if it must be removed.');
            } else if (isNote) {
              addAnnotation({
                id: uid(), page, type: 'note', x: modal.pos.x, y: modal.pos.y,
                w: 0.34, h: 0.07, text, fontSize: 11,
              });
            } else {
              addAnnotation({
                id: uid(), page, type: 'text', x: modal.pos.x, y: modal.pos.y,
                w: Math.max(0.15, 1 - modal.pos.x - 0.02), h: 0.05, text,
                fontSize: settings.fontSize, fontFamily: settings.fontFamily,
                color: settings.color, align: settings.align,
              });
            }
            setModal(null);
          }}
        >
          {isCover && (
            <p className="rounded-xl bg-amber-50 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-800 p-3">
              This paints a cover rectangle and writes new text on top. It does <strong>not</strong> delete the
              original text — anyone could uncover it. For sensitive content, cancel and use the Redact tool instead.
            </p>
          )}
          <div>
            <label className="label" htmlFor="modal-text">{isNote ? 'Note text' : 'Text'}</label>
            <textarea id="modal-text" autoFocus rows={4} className="input" value={modal.value}
              onChange={(e) => setModal({ ...modal, value: e.target.value })} />
          </div>
          {!isNote && (
            <p className="text-slate-500">Font: {settings.fontFamily}, {settings.fontSize}pt — change in the Edit panel before placing, or select the annotation afterwards.</p>
          )}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-ghost" onClick={() => setModal(null)}>Cancel</button>
            <button type="submit" className="btn-primary">Place on page {page + 1}</button>
          </div>
        </form>
      </Modal>
    );
  } else if (modal?.kind === 'password-open') {
    modalEl = (
      <Modal title="Password-protected PDF" onClose={() => setModal(null)}>
        <form
          className="space-y-3 text-sm"
          onSubmit={async (e) => {
            e.preventDefault();
            const pw = new FormData(e.target).get('password');
            const { name, bytes } = modal;
            setModal(null);
            await openBytes(name, bytes, { password: pw });
          }}
        >
          <p>&ldquo;{modal.name}&rdquo; needs its password to open. The password is used only in this browser to decrypt a working copy; it is never sent anywhere or stored.</p>
          {modal.error && <p className="text-red-600 font-medium">{modal.error}</p>}
          <div>
            <label className="label" htmlFor="open-pw">Password</label>
            <input id="open-pw" name="password" type="password" autoFocus className="input" autoComplete="off" />
          </div>
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-ghost" onClick={() => setModal(null)}>Cancel</button>
            <button type="submit" className="btn-primary">Open PDF</button>
          </div>
        </form>
      </Modal>
    );
  } else if (modal?.kind === 'confirm-redact') {
    modalEl = confirmModal(
      'Apply redactions permanently?',
      <>
        <p>{redactAnnotations.length} box(es) on {new Set(redactAnnotations.map((a) => a.page)).size} page(s) will be blacked out by
          rasterizing those pages at high resolution and rebuilding them as image pages.</p>
        <ul className="list-disc pl-5 mt-2 space-y-1">
          <li>The content under the boxes is permanently removed from the working copy.</li>
          <li>Those pages lose their whole text layer (no selection/search there).</li>
          <li>Overlay annotations on those pages are not baked into the image; they stay as overlays.</li>
          <li>Undo (Ctrl+Z) can reverse this in this session. Your original file is never changed.</li>
        </ul>
      </>,
      'Yes, redact permanently',
      applyRedactions,
    );
  } else if (modal?.kind === 'confirm-delete-pages') {
    modalEl = confirmModal(
      'Delete page(s)?',
      <p>Delete page(s) {modal.indices.map((i) => i + 1).join(', ')} from your working copy?
        Annotations on those pages go too. Undo (Ctrl+Z) can bring them back in this session.
        Your original file is never changed.</p>,
      'Delete page(s)',
      () => {
        const indices = modal.indices;
        setModal(null);
        setOrganizeSel([]);
        pageOp((b) => ops.deletePages(b, indices), remapAfterDelete(indices), `Deleted ${indices.length} page(s).`);
      },
    );
  } else if (modal?.kind === 'confirm-delete-recent') {
    modalEl = confirmModal(
      'Delete from Recent?',
      <p>Remove the browser-stored copy of &ldquo;{modal.entry.name}&rdquo;? The original file on your device is not touched.
        Note: deleting browser storage is not a guaranteed secure erase of the underlying disk data.</p>,
      'Delete browser copy',
      async () => {
        await storage.deleteRecent(modal.entry.id).catch(() => {});
        setModal(null);
        refreshRecent();
        toast('Removed from Recent documents.');
      },
    );
  } else if (modal?.kind === 'confirm-clear-recent') {
    modalEl = confirmModal(
      'Delete all Recent documents?',
      <p>This removes every browser-stored copy in Recent. Original files on your device are not touched.
        Browser storage deletion is not a guaranteed secure erase.</p>,
      'Delete all',
      async () => {
        await storage.clearRecent().catch(() => {});
        setModal(null);
        refreshRecent();
        toast('Recent documents cleared.');
      },
    );
  } else if (modal?.kind === 'confirm-clear-session') {
    modalEl = confirmModal(
      'Delete stored session?',
      <p>This deletes the auto-saved working document stored in this browser. If you have unsaved edits,
        export first. Browser storage deletion is not a guaranteed secure erase.</p>,
      'Delete stored session',
      async () => {
        await storage.clearSession().catch(() => {});
        setSessionInfo(null);
        setModal(null);
        toast('Stored session deleted. (If a document is open, auto-save will create a new one as you edit.)');
      },
    );
  } else if (modal?.kind === 'shortcuts') {
    modalEl = (
      <Modal title="Keyboard shortcuts" onClose={() => setModal(null)}>
        <ul className="text-sm space-y-2">
          <li><strong>Ctrl/Cmd+O</strong> — open a PDF</li>
          <li><strong>Ctrl/Cmd+S</strong> — export edited PDF</li>
          <li><strong>Ctrl/Cmd+Z</strong> — undo · <strong>Ctrl/Cmd+Y</strong> — redo</li>
          <li><strong>← / →</strong> — previous / next page</li>
          <li><strong>+ / −</strong> — zoom in / out</li>
          <li><strong>Delete</strong> — delete selected annotation</li>
        </ul>
      </Modal>
    );
  }

  return (
    <div className="h-full flex flex-col">
      <header className="flex items-center gap-3 px-4 py-2.5 bg-white dark:bg-slate-950 border-b border-slate-200 dark:border-slate-800">
        <button type="button" className="flex items-center gap-2 font-bold text-lg" onClick={() => setScreen('home')} title="Dashboard">
          <span aria-hidden="true">📄</span> Personal PDF Editor
        </button>
        <span className="hidden md:inline text-xs px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-200">
          🔒 100% local — nothing is uploaded
        </span>
        <span className="flex-1" />
        {doc && screen === 'home' && (
          <button type="button" className="btn-outline" onClick={() => setScreen('editor')}>
            Continue editing: {doc.name}
          </button>
        )}
        <button type="button" className="icon-btn" title={theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme'}
          aria-label="Toggle theme" onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}>
          {theme === 'dark' ? '☀️' : '🌙'}
        </button>
        <button type="button" className="btn-outline" onClick={() => openInputRef.current?.click()}>Open PDF</button>
      </header>

      <input
        ref={openInputRef}
        type="file"
        accept="application/pdf,.pdf"
        className="hidden"
        aria-hidden="true"
        tabIndex={-1}
        onChange={(e) => {
          const files = [...e.target.files];
          e.target.value = '';
          if (files.length) openFiles(files);
        }}
      />

      {screen === 'home' || !doc ? (
        <div className="flex-1 overflow-y-auto">{homeScreen}</div>
      ) : editorScreen}

      {busy && (
        <div className="fixed inset-0 z-[70] bg-black/40 flex items-center justify-center p-4" role="status" aria-live="polite">
          <div className="card px-6 py-5 flex items-center gap-3">
            <span className="spinner" aria-hidden="true" />
            <span>{busy}</span>
          </div>
        </div>
      )}

      {modalEl}
      <Toasts toasts={toasts} dismiss={(id) => setToasts((t) => t.filter((x) => x.id !== id))} />
      {/* historyTick keeps undo/redo button states fresh */}
      <span className="hidden">{historyTick}</span>
    </div>
  );
}

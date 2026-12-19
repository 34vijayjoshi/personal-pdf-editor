import React, { useEffect, useRef, useState } from 'react';
import { renderPage } from '../lib/pdfjs.js';

export function Toasts({ toasts, dismiss }) {
  return (
    <div className="fixed bottom-14 left-1/2 -translate-x-1/2 z-[90] flex flex-col items-center gap-2 max-w-sm w-[calc(100vw-2rem)] pointer-events-none">
      {toasts.map((t) => (
        <div
          key={t.id}
          className={`toast pointer-events-auto w-full rounded-xl px-4 py-3 text-sm shadow-lg border ${
            t.kind === 'error'
              ? 'bg-red-50 dark:bg-red-950 border-red-300 dark:border-red-800 text-red-900 dark:text-red-100'
              : t.kind === 'warn'
                ? 'bg-amber-50 dark:bg-amber-950 border-amber-300 dark:border-amber-800 text-amber-900 dark:text-amber-100'
                : 'bg-emerald-50 dark:bg-emerald-950 border-emerald-300 dark:border-emerald-800 text-emerald-900 dark:text-emerald-100'
          }`}
          role="status"
        >
          <div className="flex gap-2">
            <span className="flex-1">{t.message}</span>
            <button type="button" aria-label="Dismiss" className="opacity-60 hover:opacity-100" onClick={() => dismiss(t.id)}>✕</button>
          </div>
        </div>
      ))}
    </div>
  );
}

export function Modal({ title, onClose, children, wide }) {
  return (
    <div className="fixed inset-0 z-[80] bg-black/50 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label={title}>
      <div className={`card w-full ${wide ? 'max-w-2xl' : 'max-w-md'} max-h-[90vh] overflow-y-auto p-5`}>
        <div className="flex items-center justify-between mb-4">
          <h2 className="text-lg font-semibold">{title}</h2>
          <button type="button" className="icon-btn" aria-label="Close" title="Close" onClick={onClose}>✕</button>
        </div>
        {children}
      </div>
    </div>
  );
}

/** Small page thumbnail rendered with pdf.js. */
export function Thumb({ pdf, pageIndex, width = 120, className = '' }) {
  const ref = useRef(null);
  const [failed, setFailed] = useState(false);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    // Render lazily so a 500-page PDF does not rasterize every thumbnail.
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') { setVisible(true); return undefined; }
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) { setVisible(true); io.disconnect(); }
    }, { rootMargin: '300px' });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  useEffect(() => {
    if (!visible) return undefined;
    let cancelled = false;
    (async () => {
      if (!pdf || !ref.current) return;
      try {
        const page = await pdf.getPage(pageIndex + 1);
        const vp = page.getViewport({ scale: 1 });
        const scale = (width * 2) / vp.width; // render 2x for sharpness
        if (!cancelled) await renderPage(pdf, pageIndex, ref.current, scale);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => { cancelled = true; };
  }, [pdf, pageIndex, width, visible]);
  if (failed) {
    return <div className={`flex items-center justify-center bg-slate-200 dark:bg-slate-800 text-xs ${className}`} style={{ width, maxWidth: '100%', height: width * 1.3 }}>Page {pageIndex + 1}</div>;
  }
  return <canvas ref={ref} className={className} style={{ width, maxWidth: '100%', height: 'auto', background: '#fff' }} aria-label={`Thumbnail of page ${pageIndex + 1}`} />;
}

/** Draw-your-signature pad. Calls onDone(dataUrl) with a transparent PNG. */
export function SignaturePad({ onDone, onCancel }) {
  const ref = useRef(null);
  const drawing = useRef(false);
  const [hasInk, setHasInk] = useState(false);

  useEffect(() => {
    const canvas = ref.current;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = 560 * dpr;
    canvas.height = 200 * dpr;
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);
    ctx.lineWidth = 2.4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.strokeStyle = '#1e3a8a';
  }, []);

  const pos = (e) => {
    const r = ref.current.getBoundingClientRect();
    return { x: (e.clientX - r.left) * (560 / r.width), y: (e.clientY - r.top) * (200 / r.height) };
  };

  return (
    <div>
      <p className="text-sm text-slate-500 dark:text-slate-400 mb-2">Draw your signature below (mouse or finger). It is placed as an image overlay — it is not a cryptographic digital signature.</p>
      <canvas
        ref={ref}
        className="w-full rounded-xl border-2 border-dashed border-slate-300 dark:border-slate-700 bg-white touch-none cursor-crosshair"
        style={{ aspectRatio: '560/200' }}
        onPointerDown={(e) => {
          drawing.current = true;
          e.currentTarget.setPointerCapture(e.pointerId);
          const ctx = ref.current.getContext('2d');
          const p = pos(e);
          ctx.beginPath(); ctx.moveTo(p.x, p.y);
        }}
        onPointerMove={(e) => {
          if (!drawing.current) return;
          const ctx = ref.current.getContext('2d');
          const p = pos(e);
          ctx.lineTo(p.x, p.y); ctx.stroke();
          setHasInk(true);
        }}
        onPointerUp={() => { drawing.current = false; }}
      />
      <div className="flex flex-wrap gap-2 mt-3">
        <button type="button" className="btn-outline" onClick={() => {
          const canvas = ref.current;
          canvas.getContext('2d').clearRect(0, 0, canvas.width, canvas.height);
          setHasInk(false);
        }}>Clear</button>
        <span className="flex-1" />
        <button type="button" className="btn-ghost" onClick={onCancel}>Cancel</button>
        <button
          type="button"
          className="btn-primary"
          disabled={!hasInk}
          onClick={() => onDone(ref.current.toDataURL('image/png'))}
        >Use signature — then click on the page to place it</button>
      </div>
    </div>
  );
}

export function DropZone({ onFiles, accept, multiple, children, className = '' }) {
  const [over, setOver] = useState(false);
  const inputRef = useRef(null);
  return (
    <div
      className={`${className} ${over ? 'ring-4 ring-brand-500/50' : ''}`}
      onDragOver={(e) => { e.preventDefault(); setOver(true); }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault(); setOver(false);
        const files = [...e.dataTransfer.files];
        if (files.length) onFiles(files);
      }}
    >
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        multiple={multiple}
        className="hidden"
        onChange={(e) => {
          const files = [...e.target.files];
          e.target.value = '';
          if (files.length) onFiles(files);
        }}
      />
      {typeof children === 'function' ? children(() => inputRef.current?.click()) : children}
    </div>
  );
}

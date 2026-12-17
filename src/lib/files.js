// Browser file helpers: download, validation, image conversion.
export function formatBytes(n) {
  if (!n && n !== 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function downloadBytes(bytes, filename, mime = 'application/pdf') {
  const blob = bytes instanceof Blob ? bytes : new Blob([bytes], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function downloadText(text, filename) {
  downloadBytes(new Blob([text], { type: 'text/plain;charset=utf-8' }), filename, 'text/plain');
}

export const MAX_WARN_BYTES = 50 * 1024 * 1024; // warn, don't hard-block
export const MAX_STORE_BYTES = 25 * 1024 * 1024; // IndexedDB recent/session cap

export function validatePdfFile(file) {
  const okType = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  if (!okType) return `"${file.name}" does not look like a PDF file.`;
  if (file.size === 0) return `"${file.name}" is empty (0 bytes).`;
  return null;
}

export async function fileToBytes(file) {
  return new Uint8Array(await file.arrayBuffer());
}

export function baseName(name) {
  return (name || 'document').replace(/\.pdf$/i, '');
}

function canvasToBytes(canvas, type, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(async (blob) => {
      if (!blob) { reject(new Error('Image conversion failed.')); return; }
      resolve(new Uint8Array(await blob.arrayBuffer()));
    }, type, quality);
  });
}

/**
 * Prepare an image file (JPG/PNG/WebP) for pdf-lib embedding.
 * pdf-lib embeds PNG/JPG directly; WebP (and anything else) is re-encoded
 * to PNG through a canvas. Returns { bytes, type:'png'|'jpg', width, height, name }.
 */
export async function imageFileToEmbeddable(file) {
  const isPng = /png$/i.test(file.type) || /\.png$/i.test(file.name);
  const isJpg = /jpe?g$/i.test(file.type) || /\.jpe?g$/i.test(file.name);
  const bitmap = await createImageBitmap(file);
  const { width, height } = bitmap;
  if (isPng || isJpg) {
    bitmap.close?.();
    return { bytes: await fileToBytes(file), type: isPng ? 'png' : 'jpg', width, height, name: file.name };
  }
  const canvas = document.createElement('canvas');
  canvas.width = width; canvas.height = height;
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close?.();
  return { bytes: await canvasToBytes(canvas, 'image/png'), type: 'png', width, height, name: file.name };
}

export async function fileToDataUrl(file) {
  const prepared = await imageFileToEmbeddable(file);
  const mime = prepared.type === 'png' ? 'image/png' : 'image/jpeg';
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < prepared.bytes.length; i += chunk) {
    bin += String.fromCharCode(...prepared.bytes.subarray(i, i + chunk));
  }
  return { dataUrl: `data:${mime};base64,${btoa(bin)}`, width: prepared.width, height: prepared.height };
}

export { canvasToBytes };

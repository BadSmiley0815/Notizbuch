// „Als Ausdruck einfügen“: PDF-Seiten im Gerät in Bilder umwandeln (pdf.js, auch offline).
// Word/Excel werden vorher in PDF umgewandelt (Windows-App: Office/LibreOffice; sonst Dienst auf der Synology).

export const PRINT_EXT = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'odt', 'ods', 'rtf', 'ppt', 'pptx', 'odp', 'csv'];

export function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || '');
  return m ? m[1].toLowerCase() : '';
}

export function isPrintable(f) {
  return f && (f.type === 'application/pdf' || PRINT_EXT.includes(extOf(f.name)));
}

export function isPdf(f) {
  return f.type === 'application/pdf' || extOf(f.name) === 'pdf';
}

let pdfjs = null;
async function lib() {
  if (!pdfjs) {
    pdfjs = await import('/pdf/pdf.min.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = '/pdf/pdf.worker.min.mjs';
  }
  return pdfjs;
}

function toBlob(c, type, q) {
  return new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('Seite nicht speicherbar')), type, q));
}

// Gibt je Seite { blob, w, h } zurück (w/h in PDF-Punkten = Seitenformat)
export async function pdfToPages(bytes, { maxPages = 60, onProgress } = {}) {
  const p = await lib();
  const doc = await p.getDocument({ data: bytes, standardFontDataUrl: '/pdf/standard_fonts/', isEvalSupported: false }).promise;
  const n = Math.min(doc.numPages, maxPages);
  const pages = [];
  for (let i = 1; i <= n; i++) {
    const page = await doc.getPage(i);
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(3, 1700 / Math.max(base.width, 1));       // scharf genug zum Hineinzoomen
    const vp = page.getViewport({ scale });
    const c = document.createElement('canvas');
    c.width = Math.round(vp.width); c.height = Math.round(vp.height);
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    await page.render({ canvasContext: g, viewport: vp }).promise;
    pages.push({ blob: await toBlob(c, 'image/jpeg', 0.9), w: base.width, h: base.height });
    page.cleanup();
    if (onProgress) onProgress(i, n);
  }
  const total = doc.numPages;
  await doc.destroy();
  return { pages, total };
}

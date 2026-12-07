"""Oberfläche läuft mit der Content-Security-Policy: Texterkennung (Tesseract/WASM) und PDF (pdf.js-Worker)."""
import time
from lib import *
restart()
PDF = ("%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n"
       "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj\n"
       "4 0 obj<</Length 44>>stream\nBT /F1 24 Tf 20 40 Td (Hallo) Tj ET\nendstream endobj\n"
       "5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF")
with sync_playwright() as p:
    b, c, pg = browser(p)
    csp = []
    pg.on("console", lambda m: csp.append(m.text) if "Content Security Policy" in m.text or "Refused" in m.text else None)
    login(pg)
    n = pg.evaluate("""async (pdf) => {
        const pdfjs = await import('/pdf/pdf.min.mjs');
        pdfjs.GlobalWorkerOptions.workerSrc = '/pdf/pdf.worker.min.mjs';
        const doc = await pdfjs.getDocument({ data: new TextEncoder().encode(pdf) }).promise;
        return doc.numPages; }""", PDF)
    check("PDF wird mit Worker gelesen", n == 1, n)
    txt = pg.evaluate("""async () => {
        const cv = document.createElement('canvas'); cv.width = 500; cv.height = 120;
        const x = cv.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, 500, 120);
        x.fillStyle = '#000'; x.font = '60px sans-serif'; x.fillText('Werkstatt', 20, 85);
        const T = await import('/ocr/tesseract.esm.min.js'); const Tess = T.default || T;
        const w = await Tess.createWorker('deu', 1, { workerPath: '/ocr/worker.min.js', corePath: '/ocr/tesseract-core-simd-lstm.wasm.js',
            langPath: '/ocr/lang', gzip: true, cacheMethod: 'none', workerBlobURL: false });
        const r = await w.recognize(cv); await w.terminate(); return r.data.text; }""")
    check("Texterkennung läuft", "Werkstatt" in txt, txt)
    check("keine CSP-Verstöße", not csp, csp[:3])
    b.close()
done()

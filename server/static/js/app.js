import * as store from './store.js';
import { Editor, paintStroke, pageDue, todayStr, dueState } from './editor.js';
import { mergePage } from './merge.js';
import { icon } from './icons.js';
import { loadBitmap, detectDocument, warpDocument, rotateBlob } from './scan.js';
import { isPrintable, isPdf, extOf, pdfToPages } from './printout.js';

const $ = (s, el = document) => el.querySelector(s);
const PALETTE = ['#7b3fa0', '#2f6fb0', '#2e8b57', '#c0662b', '#b8324a', '#3c8d93', '#8a6d1f', '#5b5f97'];
// Farben aus synchronisierten Daten nur als echte Farbwerte verwenden
function safeColor(c, fallback) { return /^#[0-9a-f]{3,8}$/i.test(String(c || '')) ? c : fallback; }
const SIZES = [1.5, 2.5, 4.5];

const ui = {
  notebook: localStorage.getItem('nb.notebook') || null,
  section: localStorage.getItem('nb.section') || null,
  page: localStorage.getItem('nb.page') || null,
  open: new Set(JSON.parse(localStorage.getItem('nb.open') || '[]')),
  archOpen: new Set(),      // aufgeklappte Archive (Abschnitt-IDs bzw. Notizbuch-ID + ':s')
  search: '',
  pendingReload: false,
};
let editor;
const desktop = window.notizbuchDesktop || null; // Windows- oder Android-App
const appName = desktop && desktop.platform === 'android' ? 'Android-App' : 'Windows-App';
let clientDownloads = null; // im Browser: Links zu den Apps auf der Synology
let desktopServer = '';
let currentUser = '';

function persistUI() {
  try {
    localStorage.setItem('nb.notebook', ui.notebook || '');
    localStorage.setItem('nb.section', ui.section || '');
    localStorage.setItem('nb.page', ui.page || '');
    localStorage.setItem('nb.open', JSON.stringify([...ui.open]));
  } catch (_) { /* egal */ }
}

function nextSort(list) { return list.length ? Math.max(...list.map(r => r.data.sort || 0)) + 1 : 1; }
function el(tag, cls, html) { const e = document.createElement(tag); if (cls) e.className = cls; if (html !== undefined) e.innerHTML = html; return e; }
function fmtDate(ts) { return ts ? new Date(ts).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }) : ''; }
function rec(id) { const r = store.records.get(id); return r && !r.deleted ? r : null; }

// ======================================================================= Dialoge
// Enter in einem Eingabefeld eines Dialogs = Hauptknopf (Anlegen, Speichern, Anmelden …), nie „Abbrechen“
document.addEventListener('keydown', e => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  const t = e.target;
  if (!t || t.tagName !== 'INPUT' || ['checkbox', 'radio', 'button', 'submit'].includes(t.type)) return;
  const d = t.closest('dialog[open]');
  const main = d && d.querySelector('.dlg-actions .btn.primary, .dlg-actions .btn.danger');
  if (!main) return;
  e.preventDefault();
  main.click();
}, true);
function dialog({ title, text, fields = [], ok = 'OK', danger = false, cancel = 'Abbrechen' }) {
  return new Promise(resolve => {
    const d = el('dialog', 'dlg');
    d.innerHTML = `<form method="dialog"><h3></h3><p class="dlg-text"></p><div class="dlg-fields"></div>
      <div class="dlg-actions"><button type="button" value="cancel" class="btn ghost"></button><button value="ok" class="btn ${danger ? 'danger' : 'primary'}"></button></div></form>`;
    $('h3', d).textContent = title;
    if (text) $('.dlg-text', d).textContent = text; else $('.dlg-text', d).remove();
    const actions = d.querySelectorAll('.dlg-actions button');
    actions[0].textContent = cancel; actions[1].textContent = ok;
    actions[0].onclick = () => d.close('cancel');   // kein Absende-Knopf: Enter löst „OK“ aus, nicht „Abbrechen“
    if (!cancel) actions[0].remove();
    const inputs = fields.map(f => {
      const wrap = el('label', 'field');
      wrap.appendChild(el('span', '', ''));
      wrap.firstChild.textContent = f.label || '';
      let inp;
      if (f.type === 'select') {
        inp = el('select');
        f.options.forEach(o => { const op = el('option'); op.value = o.value; op.textContent = o.label; inp.appendChild(op); });
        if (f.value) inp.value = f.value;
      } else if (f.type === 'colors') {
        inp = el('div', 'swatches');
        inp.value = f.value || PALETTE[0];
        PALETTE.forEach(c => {
          const b = el('button', 'sw'); b.type = 'button'; b.style.background = c;
          if (c === inp.value) b.classList.add('on');
          b.onclick = () => { inp.value = c; inp.querySelectorAll('.sw').forEach(x => x.classList.toggle('on', x === b)); };
          inp.appendChild(b);
        });
      } else {
        inp = el('input'); inp.type = f.type || 'text'; inp.value = f.value || ''; inp.placeholder = f.placeholder || '';
        if (f.autocomplete) inp.autocomplete = f.autocomplete;
      }
      wrap.appendChild(inp);
      $('.dlg-fields', d).appendChild(wrap);
      return inp;
    });
    if (!fields.length) $('.dlg-fields', d).remove();
    document.body.appendChild(d);
    d.addEventListener('close', () => {
      const okd = d.returnValue === 'ok';
      d.remove();
      resolve(okd ? (fields.length ? inputs.map(i => i.value) : true) : null);
    });
    d.showModal();
    const first = d.querySelector('input');
    if (first) { first.focus(); first.select(); }
  });
}

function menu(anchor, items) {
  closeMenu();
  const m = el('div', 'menu');
  items.forEach(it => {
    if (it === '-') { m.appendChild(el('hr')); return; }
    const b = el('button', it.danger ? 'danger' : '');
    b.innerHTML = (it.icon ? icon(it.icon) : '') + '<span></span>';
    b.querySelector('span').textContent = it.label;
    b.disabled = !!it.disabled;
    b.onclick = () => { closeMenu(); it.action(); };
    m.appendChild(b);
  });
  document.body.appendChild(m);
  const r = anchor.getBoundingClientRect();
  const mw = m.offsetWidth, mh = m.offsetHeight;
  m.style.left = Math.min(window.innerWidth - mw - 8, Math.max(8, r.left)) + 'px';
  m.style.top = (r.bottom + mh + 8 > window.innerHeight ? Math.max(8, r.top - mh - 4) : r.bottom + 4) + 'px';
  setTimeout(() => document.addEventListener('pointerdown', outsideMenu, true), 0);
}
function outsideMenu(e) { if (!e.target.closest('.menu')) closeMenu(); }
function closeMenu() { document.querySelectorAll('.menu').forEach(m => m.remove()); document.removeEventListener('pointerdown', outsideMenu, true); }

function toast(msg) {
  const t = el('div', 'toast'); t.textContent = msg;
  document.body.appendChild(t);
  setTimeout(() => t.classList.add('show'), 10);
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 3200);
}

// ======================================================================= Fotos: Blatt zuschneiden
// Dialog mit dem Foto und vier verschiebbaren Ecken. Ergebnis: 'crop' (mit Ecken),
// 'full' (Foto unverändert) oder null (abgebrochen).
function scanDialog(blob, quad, { allowFull = true } = {}) {
  return new Promise(async resolve => {
    const bmp = await loadBitmap(blob);
    const W = bmp.naturalWidth || bmp.width, H = bmp.naturalHeight || bmp.height;
    const d = el('dialog', 'dlg wide scan-dlg');
    d.innerHTML = `<form method="dialog"><h3>Blatt zuschneiden</h3>
      <p class="dlg-text">Die Ecken des Blatts wurden markiert. Verschiebe sie bei Bedarf mit Finger, Stift oder Maus.</p>
      <div class="scan-stage"><canvas></canvas><svg><polygon></polygon></svg></div>
      <label class="scan-opt"><input type="checkbox" class="scan-enh"> Papier aufhellen (Scan-Look)</label>
      <div class="dlg-actions"><button value="cancel" class="btn ghost">Abbrechen</button>
        ${allowFull ? '<button value="full" class="btn ghost">Ganzes Foto</button>' : ''}
        <button value="crop" class="btn primary">Zuschneiden</button></div></form>`;
    document.body.appendChild(d);
    d.showModal();
    // Platz im Dialog messen (Handy, Tablet, PC)
    const form = $('form', d), cs = getComputedStyle(form);
    const maxW = form.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    const maxH = Math.max(220, window.innerHeight * 0.58);
    const k = Math.min(maxW / W, maxH / H, 1);
    const dw = Math.round(W * k), dh = Math.round(H * k);
    const stage = $('.scan-stage', d), cv = $('canvas', d), svg = $('svg', d), poly = $('polygon', d);
    stage.style.width = dw + 'px'; stage.style.height = dh + 'px';
    cv.width = dw; cv.height = dh; cv.getContext('2d').drawImage(bmp, 0, 0, dw, dh);
    svg.setAttribute('viewBox', `0 0 ${dw} ${dh}`); svg.setAttribute('width', dw); svg.setAttribute('height', dh);
    const pts = quad.map(([x, y]) => [x * k, y * k]);
    const handles = pts.map((p, i) => {
      const c = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      c.setAttribute('r', 15); c.setAttribute('class', 'scan-h'); c.dataset.i = i;
      svg.appendChild(c);
      return c;
    });
    const draw = () => {
      poly.setAttribute('points', pts.map(p => p.join(',')).join(' '));
      handles.forEach((c, i) => { c.setAttribute('cx', pts[i][0]); c.setAttribute('cy', pts[i][1]); });
    };
    draw();
    let drag = null;
    svg.addEventListener('pointerdown', e => {
      const r = svg.getBoundingClientRect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      let bi = -1, bd = 40;
      pts.forEach((p, i) => { const dd = Math.hypot(p[0] - x, p[1] - y); if (dd < bd) { bd = dd; bi = i; } });
      if (bi < 0) return;
      e.preventDefault();
      drag = { i: bi, id: e.pointerId };
      svg.setPointerCapture(e.pointerId);
    });
    svg.addEventListener('pointermove', e => {
      if (!drag || e.pointerId !== drag.id) return;
      const r = svg.getBoundingClientRect();
      pts[drag.i] = [Math.max(0, Math.min(dw, e.clientX - r.left)), Math.max(0, Math.min(dh, e.clientY - r.top))];
      draw();
    });
    const end = () => { drag = null; };
    svg.addEventListener('pointerup', end); svg.addEventListener('pointercancel', end);
    d.addEventListener('close', () => {
      const v = d.returnValue;
      const enhance = $('.scan-enh', d).checked;
      d.remove();
      if (v === 'crop') resolve({ quad: pts.map(([x, y]) => [x / k, y / k]), enhance });
      else if (v === 'full') resolve('full');
      else resolve(null);
    });
  });
}

const asFile = (blob, name) => new File([blob], name, { type: blob.type });
const baseName = n => (n || 'bild').replace(/\.[^.]+$/, '');

// Beim Einfügen: Fotos (JPEG) auf ein Blatt Papier prüfen
async function prepareImage(f) {
  if (!/^image\/(jpeg|webp)$/.test(f.type)) return f;
  let quad = null;
  try {
    const bmp = await loadBitmap(f);
    const W = bmp.naturalWidth || bmp.width, H = bmp.naturalHeight || bmp.height;
    if (Math.min(W, H) < 500) return f;
    quad = detectDocument(bmp);
  } catch (e) { console.warn('Blatterkennung', e); return f; }
  if (!quad) return f;
  const r = await scanDialog(f, quad);
  if (r === null) return null;
  if (r === 'full') return f;
  const out = await warpDocument(f, r.quad, { enhance: r.enhance });
  return asFile(out.blob, baseName(f.name) + '-blatt.jpg');
}

async function itemBlob(it) {
  const u = await store.fileURL(it.file);
  if (!u) throw new Error('Bild ist offline noch nicht verfügbar.');
  return await (await fetch(u)).blob();
}

async function rotateItem(it, deg) {
  try {
    const r = await rotateBlob(await itemBlob(it), deg);
    const id = await store.saveFile(r.blob, it.name || 'bild');
    editor.replaceImage(it.id, id, r.w, r.h, true);
  } catch (e) { toast(String(e.message || e)); }
}

async function cropItem(it) {
  try {
    const blob = await itemBlob(it);
    const bmp = await loadBitmap(blob);
    const W = bmp.naturalWidth || bmp.width, H = bmp.naturalHeight || bmp.height;
    const quad = detectDocument(bmp) || [[W * .08, H * .08], [W * .92, H * .08], [W * .92, H * .92], [W * .08, H * .92]];
    const r = await scanDialog(blob, quad, { allowFull: false });
    if (!r || r === 'full') return;
    toast('Bild wird zugeschnitten…');
    const out = await warpDocument(blob, r.quad, { enhance: r.enhance });
    const id = await store.saveFile(out.blob, baseName(it.name) + '-blatt.jpg');
    editor.replaceImage(it.id, id, out.w, out.h, false);
  } catch (e) { toast(String(e.message || e)); }
}

// ======================================================================= PDF/Word/Excel als Ausdruck
function choiceDialog(title, text, choices) {
  return new Promise(resolve => {
    const d = el('dialog', 'dlg');
    d.innerHTML = '<form method="dialog"><h3></h3><p class="dlg-text"></p><div class="dlg-actions wrap"></div></form>';
    $('h3', d).textContent = title; $('.dlg-text', d).textContent = text;
    const acts = $('.dlg-actions', d);
    const cancel = el('button', 'btn ghost'); cancel.type = 'button'; cancel.textContent = 'Abbrechen'; cancel.onclick = () => d.close('');
    acts.appendChild(cancel);
    choices.forEach(([val, label, primary]) => { const b = el('button', 'btn ' + (primary ? 'primary' : 'ghost')); b.value = val; b.textContent = label; acts.appendChild(b); });
    document.body.appendChild(d);
    d.addEventListener('close', () => { const v = d.returnValue; d.remove(); resolve(v || null); });
    d.showModal();
  });
}

async function serverConvert(f) {
  const r = await fetch('/api/convert', { method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/octet-stream', 'X-File-Name': btoa(unescape(encodeURIComponent(f.name || 'dokument'))) }, body: f });
  if (r.ok) return new Uint8Array(await r.arrayBuffer());
  let msg = 'HTTP ' + r.status;
  try { msg = (await r.json()).error || msg; } catch (_) { /* egal */ }
  throw new Error(msg);
}

// Liefert null (abgebrochen) oder { file: bool, pages: [...] }
async function prepareDocument(f) {
  const pdf = isPdf(f);
  const v = await choiceDialog('„' + (f.name || 'Dokument') + '“ einfügen',
    'Als Ausdruck: die Seiten liegen als Hintergrund auf der Notizseite – du kannst direkt darauf schreiben und markieren. Als Datei: Anhang zum Öffnen.',
    [['file', 'Als Datei'], ['both', 'Beides'], ['print', 'Als Ausdruck', true]]);
  if (!v) return null;
  if (v === 'file') return { file: true, pages: [] };
  updateBanner('<b>' + (pdf ? 'PDF wird gelesen…' : 'Dokument wird umgewandelt…') + '</b>');
  try {
    let bytes;
    if (pdf) bytes = new Uint8Array(await f.arrayBuffer());
    else {
      const errs = [];
      if (desktop && desktop.convertToPdf) {
        const r = await desktop.convertToPdf(new Uint8Array(await f.arrayBuffer()), f.name);
        if (r && r.ok) bytes = r.pdf; else errs.push(r && r.error);
      }
      if (!bytes) {
        if (!navigator.onLine) throw new Error('Umwandlung braucht eine Verbindung zur Synology');
        try { bytes = await serverConvert(f); } catch (e) { errs.push(e.message); }
      }
      if (!bytes) throw new Error(errs.filter(Boolean).join(' / ') || 'Keine Umwandlung möglich');
    }
    const { pages, total } = await pdfToPages(bytes, { maxPages: 60, onProgress: (i, n) => {
      const t = $('#banner .ub-text'); if (t) t.innerHTML = '<b>Seite ' + i + ' von ' + n + ' wird eingefügt…</b>';
    } });
    hideBanner();
    if (total > pages.length) toast('Nur die ersten ' + pages.length + ' von ' + total + ' Seiten wurden eingefügt.');
    return { file: v === 'both', pages };
  } catch (e) {
    hideBanner();
    toast('Ausdruck nicht möglich: ' + (e.message || e) + ' – als Datei eingefügt.');
    return { file: true, pages: [] };
  }
}

async function convertServiceDialog() {
  let cur = {};
  try { cur = await store.api('/api/convert'); } catch (_) { return toast('Nur online möglich.'); }
  if (cur.fixed) return dialog({ title: 'Umwandlungs-Dienst', text: 'Fest eingestellt auf der Synology: ' + cur.url, cancel: '' });
  const r = await dialog({ title: 'Umwandlungs-Dienst (Word/Excel → PDF)',
    text: 'Für „Als Ausdruck einfügen“ von Word- und Excel-Dateien im Browser und auf Android. Die Windows-App nutzt Office/LibreOffice auf dem PC.\nAdresse eines Gotenberg-Dienstes. Standard: ' + (cur.default || 'http://127.0.0.1:3001') + ' (leer = aus).',
    fields: [{ label: 'Adresse', value: cur.url || '', placeholder: cur.default || 'http://127.0.0.1:3001' }], ok: 'Speichern' });
  if (!r) return;
  try {
    const res = await store.api('/api/convert/config', { method: 'POST', body: { url: r[0].trim() } });
    toast(res.url ? 'Umwandlungs-Dienst verbunden.' : 'Umwandlungs-Dienst ausgeschaltet.');
  } catch (e) { toast(String(e.message || e)); }
}

// ======================================================================= Texterkennung (OCR)
// Tesseract läuft im Gerät (Web-Worker), auch offline. Wird erst bei Bedarf geladen.
let ocrWorker = null, ocrIdle = null, ocrProgress = null;
async function getOcr() {
  clearTimeout(ocrIdle);
  if (!ocrWorker) {
    ocrWorker = (async () => {
      const T = await import('/ocr/tesseract.esm.min.js');
      const Tess = T.default || T;
      return await Tess.createWorker('deu', 1, {
        workerPath: '/ocr/worker.min.js',
        corePath: '/ocr/tesseract-core-simd-lstm.wasm.js',
        langPath: '/ocr/lang',
        gzip: true,
        cacheMethod: 'none',
        workerBlobURL: false,
        logger: m => { if (ocrProgress && m.status === 'recognizing text') ocrProgress(m.progress); },
      });
    })();
    ocrWorker.catch(() => { ocrWorker = null; });
  }
  return ocrWorker;
}
function releaseOcr() {
  clearTimeout(ocrIdle);
  ocrIdle = setTimeout(async () => { const w = ocrWorker; ocrWorker = null; if (w) (await w).terminate(); }, 120000);
}

async function ocrItem(it) {
  let blob;
  try { blob = await itemBlob(it); } catch (e) { return toast(String(e.message || e)); }
  updateBanner('<b>Text wird erkannt…</b> 0 %');
  ocrProgress = p => { const t = $('#banner .ub-text'); if (t) t.innerHTML = '<b>Text wird erkannt…</b> ' + Math.round(p * 100) + ' %'; };
  let text = '';
  try {
    const w = await getOcr();
    const r = await w.recognize(blob);
    text = (r.data.text || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  } catch (e) {
    hideBanner(); ocrProgress = null;
    return toast('Texterkennung fehlgeschlagen: ' + (e.message || e));
  }
  hideBanner(); ocrProgress = null; releaseOcr();
  if (!text) return toast('Im Bild wurde kein Text gefunden.');
  editor.setImageText(it.id, text);   // für Suche und Claude (MCP)
  const d = el('dialog', 'dlg wide ocr-dlg');
  d.innerHTML = `<form method="dialog"><h3>Erkannter Text</h3>
    <p class="dlg-text">Bitte kurz prüfen – du kannst den Text hier auch korrigieren.</p>
    <textarea class="ocr-text" rows="12" spellcheck="false"></textarea>
    <div class="dlg-actions"><button value="cancel" class="btn ghost">Schließen</button>
      <button value="copy" class="btn ghost">Kopieren</button>
      <button value="insert" class="btn primary">Als Textfeld einfügen</button></div></form>`;
  const ta = $('textarea', d);
  ta.value = text;
  if (editor.isLocked()) $('button[value=insert]', d).remove();   // gesperrte Seite: nur kopieren
  $('button[value=copy]', d).onclick = async e => {
    e.preventDefault();
    try { await navigator.clipboard.writeText(ta.value); } catch (_) { ta.select(); document.execCommand('copy'); }
    toast('Text kopiert.');
  };
  document.body.appendChild(d);
  d.addEventListener('close', () => {
    const v = d.returnValue, val = ta.value.trim();
    d.remove();
    if (v === 'insert' && val) editor.insertTextBelow(it.id, val);
    if (val && val !== text) editor.setImageText(it.id, val);
  });
  d.showModal();
}

// ======================================================================= Frag Claude
// Öffnet einen neuen Claude-Chat mit der Frage und dem markierten Inhalt. Claude liest
// die Seite (und den markierten Bereich) dann selbst über den Notizbuch-Konnektor (MCP).
const ASK_PRESETS = ['Fasse das kurz zusammen.', 'Mach daraus eine Materialliste.', 'Erkläre das.', 'Prüfe das auf Fehler.'];

// Handschrift -> Text: Claude liest den Bereich und setzt den Text als Textfeld direkt darunter
const HW_PRESET = 'In Text umwandeln';
function handwritingPrompt(info) {
  const page = rec(ui.page);
  const id = page ? page.id : '';
  const r = info.region;
  return [
    'Wandle bitte meine Handschrift in getippten Text um.',
    '',
    '1. Lies den markierten Bereich: read_page(page_id="' + id + '", region=' + JSON.stringify(r) + ').',
    '2. Schreib den Text genau so ab, wie er dasteht (Zeilenumbrüche, Aufzählungen und Maße/Artikelnummern beibehalten, nichts ergänzen). Unleserliche Stellen markierst du mit [?].',
    '3. Füge ihn mit add_text(page_id="' + id + '", x=' + r.x + ', y=' + (r.y + r.h + 16) + ', text=…) direkt unter der Handschrift ein.',
    '4. Zeig mir den Text danach auch hier im Chat.',
    '',
    'Seite „' + ((page && page.data.title) || 'Unbenannte Seite') + '“ in meinem Notizbuch (über den Notizbuch-Konnektor).',
  ].join('\n');
}

function buildAskPrompt(info, question) {
  if (question.trim() === HW_PRESET && info.strokes && info.region) return handwritingPrompt(info);
  const page = rec(ui.page), sec = page && rec(page.parent), nb = sec && rec(sec.parent);
  const lines = [question.trim() || 'Hilf mir bitte damit.', '',
    'Aus meinem Notizbuch (über den Notizbuch-Konnektor): Seite „' + ((page && page.data.title) || 'Unbenannte Seite') + '“'
      + (nb ? ' – Notizbuch „' + (nb.data.name || '') + '“' : '') + (sec ? ' › Abschnitt „' + (sec.data.name || '') + '“' : '')
      + ' (page_id: ' + (page ? page.id : '?') + ')'];
  let body = info.text || '';
  (info.images || []).forEach(im => { body += (body ? '\n\n' : '') + '[Bild „' + im.name + '“]' + (im.ocr ? '\n' + im.ocr : ''); });
  const limit = 1400;
  if (body.length > limit) body = body.slice(0, limit) + '… (gekürzt – vollständig per read_page)';
  if (body) lines.push('', 'Markierter Inhalt:', body);
  if (info.region && (info.strokes || (info.images || []).length)) {
    lines.push('', 'Im markierten Bereich ist ' + (info.strokes ? 'Handschrift' : 'ein Bild') + ' – bitte mit read_page(page_id="' + (page ? page.id : '')
      + '", region=' + JSON.stringify(info.region) + ') ansehen.');
  }
  return lines.join('\n');
}

async function openInClaude(prompt) {
  try { await navigator.clipboard.writeText(prompt); } catch (_) { /* nicht schlimm */ }
  flushEditor();
  try { await store.flushWrites(); await store.sync(); } catch (_) { /* offline */ }
  const url = 'https://claude.ai/new?q=' + encodeURIComponent(prompt);
  if (desktop && desktop.platform === 'android') location.href = url;   // Android: öffnet Browser bzw. Claude-App
  else window.open(url, '_blank', 'noopener');
}

async function askClaude(info) {
  const d = el('dialog', 'dlg wide ask-dlg');
  d.innerHTML = `<form method="dialog"><h3>${icon('ask')} Frag Claude</h3>
    <div class="ask-ctx"></div>
    <div class="ask-chips"></div>
    <textarea class="ask-q" rows="3" placeholder="Was möchtest du wissen?"></textarea>
    <p class="dlg-text">Öffnet einen neuen Chat in Claude. Claude liest die Seite über deinen Notizbuch-Zugang (MCP). Die Frage wird zusätzlich in die Zwischenablage kopiert.</p>
    <div class="dlg-actions"><button value="cancel" class="btn ghost">Abbrechen</button><button value="ok" class="btn primary">In Claude öffnen</button></div></form>`;
  const summary = [info.text ? info.text.slice(0, 300) + (info.text.length > 300 ? '…' : '') : '',
    info.strokes ? info.strokes + (info.strokes === 1 ? ' Strich' : ' Striche') + ' Handschrift' : '', (info.images || []).length ? info.images.length + ' Bild(er)' : ''].filter(Boolean).join('\n');
  $('.ask-ctx', d).textContent = summary || 'Markierter Bereich';
  const q = $('.ask-q', d);
  (info.strokes ? [HW_PRESET, ...ASK_PRESETS] : ASK_PRESETS).forEach(t => {
    const b = el('button'); b.type = 'button'; b.textContent = t.replace(/\.$/, '');
    if (t === HW_PRESET) b.className = 'hw';
    // „In Text umwandeln“ öffnet sofort, die anderen Vorlagen füllen nur die Frage
    b.onclick = () => { q.value = t; if (t === HW_PRESET) d.close('ok'); else q.focus(); };
    $('.ask-chips', d).appendChild(b);
  });
  document.body.appendChild(d);
  d.showModal(); q.focus();
  const ok = await new Promise(res => d.addEventListener('close', () => res(d.returnValue === 'ok'), { once: true }));
  const question = q.value;
  d.remove();
  if (!ok) return;
  await openInClaude(buildAskPrompt(info, question));
}

// Markierter Text in einem Textfeld: kleiner Knopf „Frag Claude“ über der Markierung
let askChip = null;
function updateAskChip() {
  const sel = document.getSelection();
  const node = sel && sel.rangeCount && !sel.isCollapsed ? sel.anchorNode : null;
  const tx = node && (node.nodeType === 1 ? node : node.parentElement).closest('.item.text .tx');
  const text = tx ? sel.toString().trim() : '';
  if (!text) { if (askChip) askChip.hidden = true; return; }
  if (!askChip) {
    askChip = el('button', 'ask-chip', icon('ask') + '<span>Frag Claude</span>');
    askChip.type = 'button';
    askChip.addEventListener('pointerdown', e => e.preventDefault());   // Markierung behalten
    askChip.addEventListener('click', () => {
      const t = askChip.dataset.text || '';
      askChip.hidden = true;
      askClaude({ text: t, images: [], strokes: 0 });
    });
    document.body.appendChild(askChip);
  }
  const r = sel.getRangeAt(0).getBoundingClientRect();
  askChip.dataset.text = text;
  askChip.hidden = false;
  const top = r.top - 42 < 8 ? r.bottom + 8 : r.top - 42;
  askChip.style.top = top + 'px';
  askChip.style.left = Math.max(8, Math.min(window.innerWidth - 140, r.left + r.width / 2 - 60)) + 'px';
}
let askChipT = null;
document.addEventListener('selectionchange', () => { clearTimeout(askChipT); askChipT = setTimeout(updateAskChip, 250); });

// ======================================================================= Navigation
function renderNav() {
  const list = $('#nb-list');
  list.innerHTML = '';
  const notebooks = store.children(null, 'notebook');
  if (!notebooks.length) {
    const empty = el('div', 'empty-nav');
    empty.innerHTML = `<p>Noch keine Notizbücher.</p>`;
    const b = el('button', 'btn primary', icon('plus') + '<span>Notizbuch anlegen</span>');
    b.onclick = addNotebook;
    empty.appendChild(b);
    list.appendChild(empty);
  }
  const due = dueIndex();
  dueSig = [...due.pages].sort().join(',') + '|' + todayStr();
  for (const nb of notebooks) {
    const open = ui.open.has(nb.id);
    const row = el('div', 'nb-row' + (ui.notebook === nb.id ? ' current' : ''));
    row.innerHTML = `<button class="twisty" aria-label="Auf-/Zuklappen">${icon(open ? 'chev-down' : 'chev-right')}</button>
      <span class="nb-icon">${icon('book')}</span>
      <span class="label"></span><span class="shared" hidden title="">${icon('users')}</span><button class="more" aria-label="Optionen">${icon('more')}</button>`;
    $('.label', row).textContent = nb.data.name || 'Notizbuch';
    $('.nb-icon', row).style.color = safeColor(nb.data.color, PALETTE[0]);
    if (due.nbs.has(nb.id)) $('.label', row).after(dueBang('in diesem Notizbuch ist etwas fällig'));
    const acl = store.notebooks[nb.id];
    if (acl && acl.members && acl.members.length > 1) {
      const sh = $('.shared', row);
      sh.hidden = false;
      sh.title = 'Geteilt: ' + acl.members.join(', ');
    }
    $('.twisty', row).onclick = (e) => { e.stopPropagation(); toggleOpen(nb.id); };
    row.onclick = () => { toggleOpen(nb.id, true); };
    $('.more', row).onclick = e => { e.stopPropagation(); notebookMenu(e.currentTarget, nb); };
    list.appendChild(row);
    if (open) {
      const allSecs = store.children(nb.id, 'section');
      const secs = allSecs.filter(s => !s.data.archived), archSecs = allSecs.filter(s => s.data.archived);
      const box = el('div', 'sec-list');
      const archKey = nb.id + ':s';
      const archOpen = ui.archOpen.has(archKey) || archSecs.some(s => s.id === ui.section);
      const rowsFor = list2 => list2;
      for (const s of [...rowsFor(secs), ...(archOpen ? archSecs : [])]) {
        if (s === archSecs[0] && archOpen) box.appendChild(archToggle(archKey, archSecs.length, true));
        const srow = el('div', 'sec-row' + (ui.section === s.id ? ' current' : '') + (s.data.archived ? ' archived' : ''));
        srow.style.setProperty('--tab', safeColor(s.data.color, PALETTE[1]));
        srow.innerHTML = `<span class="tab"></span><span class="label"></span><span class="count"></span><button class="more" aria-label="Optionen">${icon('more')}</button>`;
        $('.label', srow).textContent = s.data.name || 'Abschnitt';
        $('.count', srow).textContent = store.children(s.id, 'page').filter(p => !p.data.archived).length || '';
        if (due.secs.has(s.id)) $('.label', srow).after(dueBang('in diesem Abschnitt ist etwas fällig'));
        srow.onclick = () => openSection(s.id);
        $('.more', srow).onclick = e => { e.stopPropagation(); sectionMenu(e.currentTarget, s); };
        box.appendChild(srow);
      }
      if (archSecs.length && !archOpen) box.appendChild(archToggle(archKey, archSecs.length, false));
      const add = el('button', 'add-sec', icon('plus') + '<span>Abschnitt</span>');
      add.onclick = () => addSection(nb.id);
      box.appendChild(add);
      list.appendChild(box);
    }
  }
}

// Aufklappbare Zeile „Archiv (n)“ in der Abschnittsliste
function archToggle(key, n, open) {
  const t = el('button', 'arch-toggle sec' + (open ? ' open' : ''), icon('archive') + '<span>Archiv</span><b></b>' + icon('chev-right'));
  $('b', t).textContent = n;
  t.onclick = e => { e.stopPropagation(); if (ui.archOpen.has(key)) ui.archOpen.delete(key); else ui.archOpen.add(key); renderNav(); };
  return t;
}

function toggleOpen(id, forceOpen = false) {
  if (ui.open.has(id) && !forceOpen) ui.open.delete(id); else ui.open.add(id);
  persistUI();
  renderNav();
}

function renderPages() {
  const list = $('#page-list');
  const head = $('#pages-head');
  list.innerHTML = '';
  if (ui.search) {
    head.querySelector('.ph-title').textContent = 'Suchergebnisse';
    head.style.setProperty('--tab', 'var(--accent)');
    $('#add-page').hidden = true;
    const q = ui.search.toLowerCase();
    const hits = [];
    store.records.forEach(r => {
      if (r.deleted || r.type !== 'page') return;
      const t = (r.data.title || '').toLowerCase(), x = (r.data.text || '').toLowerCase();
      if (t.includes(q) || x.includes(q)) hits.push(r);
    });
    hits.sort((a, b) => b.updated - a.updated);
    if (!hits.length) list.appendChild(el('div', 'empty-pages', 'Keine Treffer.'));
    hits.forEach(p => list.appendChild(pageRow(p, true, q)));
    return;
  }
  const sec = rec(ui.section);
  $('#add-page').hidden = !sec;
  head.querySelector('.ph-title').textContent = sec ? (sec.data.name || 'Abschnitt') : 'Kein Abschnitt';
  head.style.setProperty('--tab', sec ? safeColor(sec.data.color, PALETTE[1]) : 'transparent');
  if (!sec) { list.appendChild(el('div', 'empty-pages', 'Wähle links einen Abschnitt.')); return; }
  const all = store.children(sec.id, 'page');
  const pages = all.filter(p => !p.data.archived), arch = all.filter(p => p.data.archived);
  if (!pages.length) list.appendChild(el('div', 'empty-pages', arch.length ? 'Alle Seiten sind im Archiv.' : 'Noch keine Seiten.'));
  pages.forEach(p => list.appendChild(pageRow(p)));
  if (arch.length) {
    const open = ui.archOpen.has(sec.id) || arch.some(p => p.id === ui.page);
    const t = el('button', 'arch-toggle' + (open ? ' open' : ''), icon('archive') + '<span></span><b></b>' + icon('chev-right'));
    $('span', t).textContent = 'Archiv'; $('b', t).textContent = arch.length;
    t.onclick = () => { if (ui.archOpen.has(sec.id)) ui.archOpen.delete(sec.id); else ui.archOpen.add(sec.id); renderPages(); };
    list.appendChild(t);
    if (open) arch.forEach(p => { const r = pageRow(p); r.classList.add('archived'); list.appendChild(r); });
  }
}

// Archivieren: Seite/Abschnitt bleibt erhalten (Suche, Claude), ist aber aus der Liste
function setArchived(r, on) {
  flushEditor();
  if (on) r.data.archived = true; else delete r.data.archived;
  r.data.archT = store.now(); r.data.archBy = store.me;
  store.save(r);
  toast(on ? '„' + (r.data.title || r.data.name || 'Seite') + '“ ist im Archiv.' : 'Aus dem Archiv geholt.');
  if (r.type === 'page' && on && ui.page === r.id) {
    const rest = store.children(r.parent, 'page').filter(p => !p.data.archived);
    ui.page = rest.length ? rest[0].id : null;
    persistUI(); showPage();
  }
  if (r.type === 'section' && on) ui.archOpen.delete(r.parent + ':s');
  renderNav(); renderPages();
}

function pageRow(p, withPath = false, q = '') {
  const row = el('div', 'page-row' + (ui.page === p.id ? ' current' : '') + (p.data.sub ? ' sub' : ''));
  row.innerHTML = `<div class="pr-main"><div class="pr-title"></div><div class="pr-meta"></div></div><button class="more" aria-label="Optionen">${icon('more')}</button>`;
  $('.pr-title', row).textContent = p.data.title || 'Unbenannte Seite';
  let meta = fmtDate(p.data.created);
  if (withPath) {
    const s = rec(p.parent), n = s && rec(s.parent);
    meta = [n && n.data.name, s && s.data.name].filter(Boolean).join(' › ') + (p.data.archived || (s && s.data.archived) ? ' · Archiv' : '');
    if (q && p.data.text) {
      const i = p.data.text.toLowerCase().indexOf(q);
      if (i >= 0) meta += ' · …' + p.data.text.slice(Math.max(0, i - 20), i + 40).replace(/\s+/g, ' ') + '…';
    }
  }
  $('.pr-meta', row).textContent = meta;
  if (p.dirty) row.classList.add('unsynced');
  if (!p.data.archived && pageDue(p.data)) $('.pr-title', row).prepend(dueBang('auf dieser Seite ist etwas fällig'));
  if (p.data.locked) row.classList.add('locked');
  row.onclick = () => { if (withPath) { const s = rec(p.parent); if (s) { ui.section = s.id; ui.notebook = s.parent; ui.open.add(s.parent); } } openPage(p.id); };
  $('.more', row).onclick = e => { e.stopPropagation(); pageMenu(e.currentTarget, p); };
  return row;
}

function openSection(id) {
  const s = rec(id);
  if (!s) return;
  ui.section = id; ui.notebook = s.parent;
  ui.search = ''; $('#search').value = '';
  const pages = store.children(id, 'page');
  if (!pages.find(p => p.id === ui.page)) ui.page = pages.length ? pages[0].id : null;
  persistUI();
  renderNav(); renderPages(); showPage();
  document.body.classList.remove('nav-open');
  document.body.classList.add('pages-open-mobile');
}

// ---- Direktlinks: #p=<Seiten-ID> bzw. #s=<Abschnitts-ID> (1.10.2)
function linkFor(kind, id) {
  const base = desktop ? mcpBaseUrl() : location.origin;
  return (base || location.origin).replace(/\/+$/, '') + '/#' + kind + '=' + id;
}
async function copyLink(kind, id) {
  const url = linkFor(kind, id);
  try { await navigator.clipboard.writeText(url); toast('Link kopiert.'); }
  catch (_) { await dialog({ title: 'Link', fields: [{ label: 'Zum Kopieren markieren', value: url }], ok: 'Schließen' }); }
}
function readLinkHash() {
  const m = /^#([ps])=([A-Za-z0-9_-]{1,64})$/.exec(location.hash || '');
  return m ? { kind: m[1], id: m[2] } : null;
}
// final: nach erfolgreichem Abgleich nicht weiter warten
function goToLink(final = false) {
  const want = readLinkHash() || ui.pendingLink;
  if (!want) return;
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
  const r = rec(want.id);
  const ok = r && ((want.kind === 'p' && r.type === 'page') || (want.kind === 's' && r.type === 'section'));
  if (ok) {
    ui.pendingLink = null;
    if (want.kind === 's') { ui.open.add(r.parent); openSection(r.id); return; }
    const s = rec(r.parent);
    if (s) { ui.section = s.id; ui.notebook = s.parent; ui.open.add(s.parent); }
    ui.search = ''; $('#search').value = '';
    openPage(r.id);
    return;
  }
  if (final) { ui.pendingLink = null; toast(want.kind === 'p' ? 'Seite nicht gefunden (gelöscht oder kein Zugriff).' : 'Abschnitt nicht gefunden (gelöscht oder kein Zugriff).'); return; }
  if (!ui.pendingLink) toast(want.kind === 'p' ? 'Seite wird geladen …' : 'Abschnitt wird geladen …');
  ui.pendingLink = want;
}
function openRef(r) {
  if (!/^https?:\/\//i.test(r.url || '')) return;
  if (desktop && desktop.openExternal) desktop.openExternal(r.url);
  else window.open(r.url, '_blank', 'noopener');
}

function openPage(id) {
  flushEditor();
  ui.page = id;
  persistUI();
  renderNav(); renderPages(); showPage();
  document.body.classList.remove('nav-open', 'pages-open-mobile');
}

// ======================================================================= CRUD
async function addNotebook() {
  const r = await dialog({ title: 'Neues Notizbuch', fields: [{ label: 'Name', value: '' }, { label: 'Farbe', type: 'colors', value: PALETTE[store.children(null, 'notebook').length % PALETTE.length] }], ok: 'Anlegen' });
  if (!r || !r[0].trim()) return;
  const nb = store.create('notebook', null, { name: r[0].trim(), color: r[1], sort: nextSort(store.children(null, 'notebook')), created: Date.now() });
  const sec = store.create('section', nb.id, { name: 'Allgemein', color: PALETTE[1], sort: 1, created: Date.now() });
  ui.open.add(nb.id);
  openSection(sec.id);
}

async function addSection(nbId) {
  const secs = store.children(nbId, 'section');
  const r = await dialog({ title: 'Neuer Abschnitt', fields: [{ label: 'Name' }, { label: 'Farbe', type: 'colors', value: PALETTE[(secs.length + 1) % PALETTE.length] }], ok: 'Anlegen' });
  if (!r || !r[0].trim()) return;
  const s = store.create('section', nbId, { name: r[0].trim(), color: r[1], sort: nextSort(secs), created: Date.now() });
  openSection(s.id);
}

// ======================================================================= Aus anderen Apps geteilt (Android)
let sharedBusy = false;
async function handleShared() {
  if (!desktop || !desktop.takeShared || sharedBusy) return;
  sharedBusy = true;
  try {
    const list = await desktop.takeShared();
    if (!list || !list.length) return;
    const files = [], texts = [];
    for (const s of list) {
      if (s.text) { texts.push(s.text); continue; }
      try {
        const r = await fetch('/__nb/shared/' + encodeURIComponent(s.id));
        if (!r.ok) continue;
        const b = await r.blob();
        files.push(new File([b], s.name || 'geteilt', { type: s.type || b.type || 'application/octet-stream' }));
      } catch (_) { /* Datei nicht mehr da */ }
    }
    if (!files.length && !texts.length) return toast('Geteilte Datei konnte nicht gelesen werden.');
    const what = files.length ? (files.length === 1 ? '1 Datei' : files.length + ' Dateien') + (texts.length ? ' und Text' : '') : 'Text';
    const page = rec(ui.page), sec = rec(ui.section);
    const choices = [];
    if (page && editor && editor.data && !editor.isLocked()) choices.push(['cur', 'In „' + (page.data.title || 'Ohne Titel') + '“', true]);
    if (sec) choices.push(['new', 'Neue Seite in „' + (sec.data.name || 'Abschnitt') + '“', !choices.length]);
    if (!choices.length) return toast('Zuerst einen Abschnitt öffnen, dann erneut teilen.');
    const v = await choiceDialog('Geteilt: ' + what, 'Wo soll es eingefügt werden?', choices);
    if (!v) return;
    if (v === 'new') {
      addPage();
      const first = files.find(f => f.name && !(f.type || '').startsWith('image/')) || null;   // Fotos: kein Dateiname als Titel
      const t = first ? first.name.replace(/\.[^.]+$/, '') : (texts[0] || '').split('\n')[0].slice(0, 60);
      if (editor && editor.titleEl) {
        if (t) { editor.titleEl.value = t; editor.titleEl.dispatchEvent(new Event('input')); }   // wie getippt (Sync + Liste)
        editor.titleEl.blur();
      }
    }
    if (!editor || !editor.data) return;
    for (const t of texts) editor.insertText(t);
    if (files.length) await editor.insertFiles(files);
  } finally {
    sharedBusy = false;
  }
}

function addPage(sub = false) {
  const sec = rec(ui.section);
  if (!sec) return;
  const pages = store.children(sec.id, 'page');
  let sort = nextSort(pages);
  const cur = pages.find(p => p.id === ui.page);
  if (sub && cur) {
    // Unterseite direkt unter der aktuellen Seite einsortieren
    const i = pages.indexOf(cur);
    const nxt = pages[i + 1];
    sort = nxt ? ((cur.data.sort || 0) + (nxt.data.sort || 0)) / 2 : (cur.data.sort || 0) + 1;
  }
  const p = store.create('page', sec.id, { title: '', created: Date.now(), sort, bg: localStorage.getItem('nb.bg') || 'lines', items: [], strokes: [], text: '', sub: !!sub });
  openPage(p.id);
  if (editor) editor.titleEl.focus();
}

function moveInList(r, dir, type) {
  const list = store.children(r.parent, type);
  const i = list.findIndex(x => x.id === r.id);
  const j = i + dir;
  if (j < 0 || j >= list.length) return;
  const other = list[j];
  const a = r.data.sort || 0, b = other.data.sort || 0;
  r.data.sort = b; other.data.sort = a === b ? b - dir : a;
  store.save(r); store.save(other);
  renderNav(); renderPages();
}

function notebookMenu(anchor, nb) {
  menu(anchor, [
    { label: 'Abschnitt hinzufügen', icon: 'plus', action: () => addSection(nb.id) },
    { label: 'Umbenennen / Farbe', icon: 'edit', action: async () => {
      const r = await dialog({ title: 'Notizbuch bearbeiten', fields: [{ label: 'Name', value: nb.data.name }, { label: 'Farbe', type: 'colors', value: nb.data.color }], ok: 'Speichern' });
      if (r && r[0].trim()) { nb.data.name = r[0].trim(); nb.data.color = r[1]; store.save(nb); renderNav(); }
    } },
    { label: 'Nach oben', icon: 'up', action: () => moveInList(nb, -1, 'notebook') },
    { label: 'Nach unten', icon: 'down', action: () => moveInList(nb, 1, 'notebook') },
    '-',
    { label: 'Freigeben…', icon: 'users', action: () => shareDialog(nb) },
    { label: 'Löschen', icon: 'trash', danger: true, action: async () => {
      if (await dialog({ title: 'Notizbuch löschen?', text: `„${nb.data.name}“ mit allen Abschnitten und Seiten wird gelöscht – auch für alle, mit denen es geteilt ist. Es bleibt 30 Tage im Papierkorb.`, ok: 'Löschen', danger: true })) {
        store.remove(nb.id);
        if (ui.notebook === nb.id) { ui.notebook = ui.section = ui.page = null; }
        persistUI(); renderNav(); renderPages(); showPage();
      }
    } },
  ]);
}

function sectionMenu(anchor, s) {
  const sections = [];
  store.children(null, 'notebook').forEach(nb => { if (nb.id !== s.parent) sections.push({ value: nb.id, label: nb.data.name }); });
  menu(anchor, [
    { label: 'Umbenennen / Farbe', icon: 'edit', action: async () => {
      const r = await dialog({ title: 'Abschnitt bearbeiten', fields: [{ label: 'Name', value: s.data.name }, { label: 'Farbe', type: 'colors', value: s.data.color }], ok: 'Speichern' });
      if (r && r[0].trim()) { s.data.name = r[0].trim(); s.data.color = r[1]; store.save(s); renderNav(); renderPages(); }
    } },
    { label: 'Link kopieren', icon: 'link', action: () => copyLink('s', s.id) },
    { label: s.data.archived ? 'Aus dem Archiv holen' : 'Abschnitt archivieren', icon: 'archive', action: () => setArchived(s, !s.data.archived) },
    { label: 'Nach oben', icon: 'up', action: () => moveInList(s, -1, 'section') },
    { label: 'Nach unten', icon: 'down', action: () => moveInList(s, 1, 'section') },
    { label: 'In anderes Notizbuch…', icon: 'move', disabled: !sections.length, action: async () => {
      const r = await dialog({ title: 'Abschnitt verschieben', fields: [{ label: 'Ziel-Notizbuch', type: 'select', options: sections }], ok: 'Verschieben' });
      if (r) { s.parent = r[0]; s.data.sort = nextSort(store.children(r[0], 'section')); store.save(s); ui.open.add(r[0]); if (ui.section === s.id) ui.notebook = r[0]; persistUI(); renderNav(); }
    } },
    '-',
    { label: 'Löschen', icon: 'trash', danger: true, action: async () => {
      if (await dialog({ title: 'Abschnitt löschen?', text: `„${s.data.name}“ mit allen Seiten wird gelöscht. Er bleibt 30 Tage im Papierkorb.`, ok: 'Löschen', danger: true })) {
        store.remove(s.id);
        if (ui.section === s.id) { ui.section = ui.page = null; }
        persistUI(); renderNav(); renderPages(); showPage();
      }
    } },
  ]);
}

function pageMenu(anchor, p) {
  const targets = [];
  store.children(null, 'notebook').forEach(nb => store.children(nb.id, 'section').forEach(s => {
    if (s.id !== p.parent) targets.push({ value: s.id, label: nb.data.name + ' › ' + s.data.name });
  }));
  menu(anchor, [
    { label: p.data.sub ? 'Keine Unterseite mehr' : 'Als Unterseite einrücken', icon: 'indent', action: () => { p.data.sub = !p.data.sub; store.save(p); renderPages(); } },
    { label: 'Nach oben', icon: 'up', action: () => moveInList(p, -1, 'page') },
    { label: 'Nach unten', icon: 'down', action: () => moveInList(p, 1, 'page') },
    { label: 'Verschieben nach…', icon: 'move', disabled: !targets.length, action: async () => {
      const r = await dialog({ title: 'Seite verschieben', fields: [{ label: 'Ziel-Abschnitt', type: 'select', options: targets }], ok: 'Verschieben' });
      if (r) { flushEditor(); p.parent = r[0]; p.data.sort = nextSort(store.children(r[0], 'page')); store.save(p); if (ui.page === p.id) { ui.page = null; showPage(); } renderNav(); renderPages(); }
    } },
    { label: 'Link kopieren', icon: 'link', action: () => copyLink('p', p.id) },
    { label: 'Aufräumen (Lücken schließen)', icon: 'tidy', action: () => { if (editingId !== p.id) openPage(p.id); setTimeout(tidyPage, 50); } },
    { label: p.data.locked ? 'Seite entsperren' : 'Seite sperren', icon: p.data.locked ? 'unlock' : 'lock', action: () => {
      if (editingId !== p.id) openPage(p.id);
      toggleLock();
    } },
    { label: p.data.archived ? 'Aus dem Archiv holen' : 'Archivieren', icon: 'archive', action: () => setArchived(p, !p.data.archived) },
    { label: 'Seitenverlauf…', icon: 'history', action: () => historyDialog(p) },
    { label: 'Duplizieren', icon: 'copy', action: () => {
      flushEditor();
      const copy = JSON.parse(JSON.stringify(p.data));
      copy.title = (copy.title || 'Unbenannte Seite') + ' (Kopie)'; copy.created = Date.now(); copy.sort = (p.data.sort || 0) + 0.5;
      const n = store.create('page', p.parent, copy); openPage(n.id);
    } },
    '-',
    { label: 'Löschen', icon: 'trash', danger: true, action: async () => {
      if (await dialog({ title: 'Seite löschen?', text: `„${p.data.title || 'Unbenannte Seite'}“ wird gelöscht. Sie bleibt 30 Tage im Papierkorb.`, ok: 'Löschen', danger: true })) {
        store.remove(p.id);
        if (ui.page === p.id) { const rest = store.children(p.parent, 'page'); ui.page = rest.length ? rest[0].id : null; }
        persistUI(); renderNav(); renderPages(); showPage();
      }
    } },
  ]);
}

// ======================================================================= Editor
let saveTimer = null;
let editingId = null;

function flushEditor() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; commitEditor(); }
}
// Stand, aus dem der Editor geladen wurde – Basis, falls zwischenzeitlich Änderungen
// anderer per Sync eingetroffen sind (dann wird zusammengeführt statt überschrieben).
let loaded = { lv: 0, data: null };
const clone = o => JSON.parse(JSON.stringify(o));

function loadEditor(p, keepScroll = false) {
  loaded = { lv: p.lv || 0, data: clone(p.data) };
  editor.load(clone(p.data), { keepScroll });
  updateUndo();
  renderPresence();
}

function commitEditor() {
  const r = rec(editingId);
  if (!r || !editor || !editor.data) return;
  if ((r.lv || 0) !== loaded.lv) {
    r.data = mergePage(loaded.data, r.data, editor.data, store.initials);
    store.save(r);
    loadEditor(r, true);
    return;
  }
  r.data = clone(editor.data);
  store.save(r);
  loaded.data = clone(editor.data);
}

function showPage() {
  const p = rec(ui.page);
  const main = $('#main');
  main.classList.toggle('no-page', !p);
  if (!p) { editingId = null; if (editor) editor.data = null; $('#editor-host').hidden = true; $('#no-page').hidden = false; return; }
  $('#editor-host').hidden = false; $('#no-page').hidden = true;
  const changedPage = editingId !== p.id;
  editingId = p.id;
  // Arbeitskopie, damit Sync-Merges das Editor-Objekt nicht verändern
  loadEditor(p);
  if (changedPage) presenceTick();
}

function onEditorChange() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { saveTimer = null; commitEditor(); dueRefresh(); }, 400);
  updateUndo();
}

function updateUndo() {
  const locked = editor.isLocked && editor.isLocked();
  $('#btn-undo').disabled = locked || !editor.canUndo();
  $('#btn-redo').disabled = locked || !editor.canRedo();
}

// Menü für Bilder und Dateien (Rechtsklick / langes Drücken)
// ---- Windows-Client: Updates von der Synology
function updateBanner(html, buttons = []) {
  const b = $('#banner');
  b.hidden = false;
  b.className = 'update';
  b.innerHTML = '<span class="ub-text"></span><span class="ub-actions"></span>';
  $('.ub-text', b).innerHTML = html;
  buttons.forEach(([label, fn, primary]) => {
    const x = el('button', 'btn ' + (primary ? 'primary' : 'ghost'));
    x.type = 'button'; x.textContent = label; x.onclick = fn;
    $('.ub-actions', b).appendChild(x);
  });
}
function hideBanner() { const b = $('#banner'); b.hidden = true; b.className = ''; }

async function applyUiUpdate() {
  flushEditor();
  await store.flushWrites();
  desktop.reloadUi();
}
let appUpdateBusy = false;      // Programm-Update läuft gerade (nicht doppelt starten)
async function applyAppUpdate(version, ask = true) {
  if (appUpdateBusy) return;
  const ok = !ask || await dialog({ title: 'Programm-Update ' + version, ok: 'Jetzt installieren',
    text: desktop.platform === 'android'
      ? 'Das Update wird von deiner Synology geladen und geprüft. Android fragt danach, ob es installiert werden soll. Öffne das Notizbuch danach wieder. Deine Notizen bleiben erhalten.'
      : 'Das Update wird von deiner Synology geladen, geprüft und still installiert. Das Notizbuch startet danach neu. Deine Notizen bleiben erhalten.' });
  if (!ok || appUpdateBusy) return;
  appUpdateBusy = true;                     // sofort sperren, bevor irgendetwas abgewartet wird
  let r;
  try {
    flushEditor();
    await store.flushWrites();
    updateBanner('<b>Update wird geladen…</b> 0 %');
    r = await desktop.installUpdate();
  } finally { if (!r || !['installing', 'verified'].includes(r.state)) appUpdateBusy = false; }   // nach erfolgreichem Start nie ein zweites Mal
  if (r && r.state === 'error') { toast('Update fehlgeschlagen: ' + r.error); hideBanner(); }
  if (r && r.state === 'busy') hideBanner();
}
// ---- Automatische Updates (Einstellung je Gerät, Standard: an)
// Beim Start (und alle 4 Stunden) wird gesucht; installiert wird, sobald gerade niemand schreibt.
function autoUpdate() { try { return localStorage.getItem('nb.autoUpdate') !== '0'; } catch (_) { return true; } }
const appStarted = Date.now();
let lastInput = 0, autoPending = null, autoTimer = null;
['pointerdown', 'keydown', 'wheel'].forEach(t => document.addEventListener(t, () => { lastInput = Date.now(); }, true));
function appIdle() {
  if (document.querySelector('dialog[open]')) return false;
  const a = document.activeElement;
  if (a && (a.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(a.tagName))) return false;
  if (editor && editor.gesture) return false;
  return Date.now() - appStarted < 45000 || Date.now() - lastInput > 60000;   // kurz nach dem Start oder 1 Minute keine Eingabe
}
function runAutoUpdate() {
  clearTimeout(autoTimer);
  if (!autoPending) return;
  if (!appIdle()) { autoTimer = setTimeout(runAutoUpdate, 15000); return; }
  const d = autoPending;
  autoPending = null;
  if (d.kind === 'ui') { updateBanner('<b>Neue Version ' + (d.version || '') + '</b> wird geladen…'); setTimeout(applyUiUpdate, 900); }
  else if (d.kind === 'app') applyAppUpdate(d.version, false);
}
function toggleAutoUpdate() {
  const on = !autoUpdate();
  try { localStorage.setItem('nb.autoUpdate', on ? '1' : '0'); } catch (_) { /* egal */ }
  toast(on ? 'Updates werden ab jetzt automatisch installiert.' : 'Updates werden nur noch angeboten (Hinweis oben).');
  if (on && desktop && desktop.checkUpdates) desktop.checkUpdates().then(r => { if (r && r.state === 'ui-ready') onDesktopUpdate({ kind: 'ui', version: '' }); });
}

function onDesktopUpdate(d) {
  if (d.kind === 'shared') { handleShared(); return; }
  // Mehrere Hinweise kurz nacheinander (Prüfung beim Start + regelmäßige Prüfung): nur einmal reagieren
  if (d.kind === 'app' && (appUpdateBusy || (autoPending && autoPending.kind === 'app'))) return;
  if (d.kind === 'ui' && autoPending && autoPending.kind === 'ui') { autoPending = d; return; }
  if ((d.kind === 'ui' || d.kind === 'app') && autoUpdate()) {
    autoPending = d;
    updateBanner('<b>' + (d.kind === 'app' ? 'Programm-Update ' : 'Neue Version ') + (d.version || '') + '</b> wird automatisch installiert, sobald du gerade nicht schreibst.',
      [['Jetzt', () => { autoPending = null; if (d.kind === 'ui') applyUiUpdate(); else applyAppUpdate(d.version, false); }, true]]);
    runAutoUpdate();
    return;
  }
  if (d.kind === 'ui') updateBanner('<b>Neue Version ' + d.version + '</b> ist geladen.', [['Jetzt neu laden', applyUiUpdate, true], ['Später', hideBanner]]);
  else if (d.kind === 'app') updateBanner('<b>Programm-Update ' + d.version + '</b> ist auf der Synology verfügbar.', [['Installieren', () => applyAppUpdate(d.version), true], ['Später', hideBanner]]);
  else if (d.kind === 'progress') { const t = $('#banner .ub-text'); if (t) t.innerHTML = '<b>Update wird geladen…</b> ' + d.pct + ' %'; }
  else if (d.kind === 'installing') updateBanner(desktop.platform === 'android' ? '<b>Update wird installiert</b> – bitte bestätigen und das Notizbuch danach wieder öffnen.' : '<b>Update wird installiert</b> – das Notizbuch startet gleich neu.');
  else if (d.kind === 'error') { appUpdateBusy = false; hideBanner(); toast('Update: ' + d.error); }
}
async function manualUpdateCheck() {
  toast('Suche nach Updates…');
  const r = await desktop.checkUpdates();
  if (r.state === 'current') toast('Das Notizbuch ist aktuell (' + r.version + ').');
  else if (r.state === 'noserver') toast('Keine Server-Adresse eingestellt.');
  else if (r.state === 'error') toast('Update-Prüfung fehlgeschlagen: ' + r.error);
  else if (r.state === 'ui-ready') onDesktopUpdate({ kind: 'ui', version: '' });
  else if (r.state === 'busy') toast('Update-Prüfung läuft bereits …');
}

// ---- Seite sperren
function toggleLock() {
  if (!editor.data) return;
  const on = !editor.isLocked();
  editor.setLocked(on);
  toast(on ? 'Seite gesperrt – Änderungen erst nach dem Entsperren möglich.' : 'Seite entsperrt – du kannst wieder bearbeiten.');
}
function renderLockState(locked) {
  const b = $('#btn-lock');
  if (!b) return;
  b.innerHTML = icon(locked ? 'lock' : 'unlock');
  b.classList.toggle('on', locked);
  b.title = locked ? 'Seite entsperren' : 'Seite sperren';
  document.querySelectorAll('#toolbar .tb').forEach(x => {
    if (['btn-lock', 'btn-nav', 'btn-pages', 'zoom-in', 'zoom-out', 'zoom-val', 'btn-authors', 'btn-finger'].includes(x.id) || x.dataset.tool === 'hand') return;
    if (x.id === 'btn-undo' || x.id === 'btn-redo') { if (locked) x.disabled = true; else updateUndo(); return; }
    x.disabled = locked;
  });
  const row = $('#page-list .page-row.current');
  if (row) row.classList.toggle('locked', locked);
}

// Handy/Tablet ohne Maus und ohne bisher erkannten Stift
function touchOnly() {
  try {
    if (localStorage.getItem('nb.pen') === '1') return false;
    return matchMedia('(pointer: coarse)').matches && !matchMedia('(any-pointer: fine)').matches;
  } catch (_) { return false; }
}

// Menü am Textfeld (⋯ oder Rechtsklick auf die Griffleiste)
function textMenu(it, x, y) {
  if (editor.isLocked()) return toast('Seite ist gesperrt.');
  const at = { getBoundingClientRect: () => ({ left: x, top: y, right: x, bottom: y }) };
  const el = editor.itemEls.get(it.id);
  const nDone = el ? el.querySelectorAll('.tx > .todo.done').length : 0;
  const items = [];
  if (nDone) items.push({ label: 'Erledigte entfernen (' + nDone + ')', icon: 'check', action: () => editor.removeDone(it.id) });
  items.push({ label: it.due ? 'Fälligkeit ändern…' : 'Fällig am…', icon: 'due', action: () => dueDialog(it) });
  if (it.due) items.push({ label: 'Fälligkeit entfernen', icon: 'due', action: () => editor.setDue(it.id, '') });
  items.push({ label: 'Seite aufräumen', icon: 'tidy', action: () => tidyPage() });
  items.push('-');
  items.push({ label: 'Textfeld löschen', icon: 'trash', danger: true, action: () => editor.deleteItem(it.id) });
  menu(at, items);
}

// Fälligkeit eines Textfelds wählen (leer = entfernen)
async function dueDialog(it) {
  if (editor.isLocked()) return toast('Seite ist gesperrt.');
  const t = new Date(); t.setDate(t.getDate() + 1);
  const r = await dialog({ title: it.due ? 'Fälligkeit ändern' : 'Fällig am',
    text: 'Ist das Datum erreicht, erscheint ein rotes ! an Seite, Abschnitt und Notizbuch – bis alle Aufgaben im Feld abgehakt sind oder das Datum verschoben wird. Leer lassen zum Entfernen.',
    fields: [{ label: 'Datum', type: 'date', value: it.due || todayStr(t) }], ok: 'Übernehmen' });
  if (r) { editor.setDue(it.id, r[0]); dueRefresh(); }
}

// Seite aufräumen: Lücken zwischen Feldern schließen (Rückgängig mit Strg+Z)
function tidyPage() {
  if (!editor.data) return;
  if (editor.isLocked()) return toast('Seite ist gesperrt.');
  const r = editor.tidy();
  if (!r.moved) return toast('Schon aufgeräumt – keine Lücken oder Überlappungen gefunden.');
  const parts = [];
  if (r.overlaps) parts.push(r.overlaps + (r.overlaps === 1 ? ' Überlappung' : ' Überlappungen') + ' gelöst');
  parts.push(r.moved + (r.moved === 1 ? ' Feld' : ' Felder') + ' verschoben');
  toast('Aufgeräumt – ' + parts.join(', ') + '. Rückgängig mit Strg+Z.');
}

// ---------------------------------------------------------------- Fällige Notizen (rotes !)
let dueSig = '';
function dueIndex() {
  const today = todayStr();
  const pages = new Set(), secs = new Set(), nbs = new Set();
  store.records.forEach(r => {
    if (r.deleted || r.type !== 'page' || r.data.archived) return;
    if (!pageDue(r.data, today)) return;
    const s = rec(r.parent);
    if (!s || s.deleted || s.data.archived) return;
    pages.add(r.id); secs.add(s.id); nbs.add(s.parent);
  });
  return { pages, secs, nbs };
}
function dueBang(where) {
  const b = el('span', 'due-bang', '!');
  b.title = 'Fällig: ' + where;
  return b;
}
// nach Änderungen prüfen, ob sich etwas am ! geändert hat (dann Listen neu zeichnen)
let dueT = null;
function dueRefresh() {
  clearTimeout(dueT);
  dueT = setTimeout(() => {
    const d = dueIndex();
    const sig = [...d.pages].sort().join(',') + '|' + todayStr();
    if (sig !== dueSig) { dueSig = sig; renderNav(); renderPages(); }
  }, 300);
}

async function captionDialog(it) {
  if (editor.isLocked()) return toast('Seite ist gesperrt.');
  const r = await dialog({ title: 'Überschrift des Bilds', text: 'Steht über dem Bild und wandert beim Verschieben mit. Leer lassen zum Entfernen.',
    fields: [{ label: 'Überschrift', value: it.cap || '', placeholder: 'z. B. Bedientableau Eingang' }], ok: 'Übernehmen' });
  if (r) editor.setCaption(it.id, r[0]);
}

function itemMenu(it, x, y) {
  const at = { getBoundingClientRect: () => ({ left: x, top: y, right: x, bottom: y }) };
  const save = async () => {
    const u = await store.fileURL(it.file);
    if (!u) return toast('Datei ist offline noch nicht verfügbar.');
    const a = document.createElement('a');
    a.href = u; a.download = it.name || (it.type === 'image' ? 'bild' : 'datei');
    document.body.appendChild(a); a.click(); a.remove();
  };
  const items = [];
  if (editor.isLocked()) {
    menu(at, [{ label: it.type === 'image' ? 'Bild speichern' : 'Öffnen / speichern', icon: 'download', action: save },
      ...(it.type === 'image' ? [{ label: 'Text erkennen (OCR)', icon: 'text', action: () => ocrItem(it) }] : []),
      '-', { label: 'Seite entsperren', icon: 'unlock', action: toggleLock }]);
    return;
  }
  if (it.type === 'image') {
    if (it.bg) items.push({ label: 'Hintergrund lösen (wieder verschiebbar)', icon: 'image', action: () => { editor.setBackground(it.id, false); toast('Bild ist wieder verschiebbar.'); } });
    else items.push({ label: 'Als Hintergrund festlegen', icon: 'image', action: () => { editor.setBackground(it.id, true); toast('Bild ist jetzt fester Hintergrund – du kannst darauf zeichnen.'); } });
    if (!it.bg) items.push({ label: it.cap ? 'Überschrift ändern…' : 'Überschrift hinzufügen…', icon: 'text', action: () => captionDialog(it) });
    items.push({ label: 'Nach rechts drehen (90°)', icon: 'rot-right', action: () => rotateItem(it, 90) });
    items.push({ label: 'Nach links drehen (90°)', icon: 'rot-left', action: () => rotateItem(it, -90) });
    items.push({ label: 'Blatt zuschneiden…', icon: 'scan', action: () => cropItem(it) });
    items.push({ label: 'Text erkennen (OCR)', icon: 'text', action: () => ocrItem(it) });
    items.push({ label: 'Frag Claude', icon: 'ask', action: () => askClaude({ text: '', images: [{ name: it.name || 'Bild', ocr: it.ocr || '' }], strokes: 0,
      region: { x: Math.round(it.x), y: Math.round(it.y), w: Math.round(it.w), h: Math.round(it.h) } }) });
    items.push({ label: 'Bild speichern', icon: 'download', action: save });
  } else {
    items.push({ label: 'Öffnen / speichern', icon: 'download', action: save });
  }
  items.push('-', { label: it.type === 'image' ? 'Bild löschen' : 'Datei löschen', icon: 'trash', danger: true, action: () => editor.deleteItem(it.id) });
  menu(at, items);
}

// ======================================================================= Toolbar
function buildToolbar() {
  const tb = $('#toolbar');
  tb.innerHTML = `
    <button class="tb only-narrow" id="btn-nav" title="Notizbücher">${icon('menu')}</button>
    <button class="tb only-mobile" id="btn-pages" title="Seiten">${icon('page-plus')}</button>
    <div class="grp tools">
      <button class="tb" id="btn-lock" title="Seite sperren">${icon('unlock')}</button>
      <button class="tb" data-tool="hand" title="Nur ansehen und verschieben (M)">${icon('hand')}</button>
      <button class="tb" data-tool="select" title="Auswählen (V)">${icon('lasso')}</button>
      <button class="tb" data-tool="text" title="Text (T)">${icon('text')}</button>
      <button class="tb has-drop" data-tool="pen" title="Stift (P) – nochmal tippen: Farbe, Dicke, Stil">${icon('pen')}</button>
      <button class="tb has-drop" data-tool="hl" title="Textmarker (H) – nochmal tippen: Farbe, Dicke">${icon('marker')}</button>
      <button class="tb" data-tool="eraser" title="Radierer (E)">${icon('eraser')}</button>
    </div>
    <div class="grp sizes" id="sizes"></div>
    <div class="grp fmt" id="fmt">
      <button class="tb" data-cmd="bold" title="Fett (Strg+B)"><b>F</b></button>
      <button class="tb" data-cmd="italic" title="Kursiv (Strg+I)"><i>K</i></button>
      <button class="tb" data-cmd="underline" title="Unterstrichen (Strg+U)"><u>U</u></button>
      <button class="tb" data-cmd="strikeThrough" title="Durchgestrichen (Strg+Umschalt+X)"><s>S</s></button>
      <button class="tb" data-cmd="insertUnorderedList" title="Aufzählung">${icon('list')}</button>
      <button class="tb" data-cmd="insertOrderedList" title="Nummerierung">${icon('olist')}</button>
      <button class="tb" data-cmd="checkbox" title="Aufgabe (Kontrollkästchen)">${icon('check')}</button>
    </div>
    <div class="grp">
      <button class="tb" id="btn-image" title="Bild oder Datei einfügen">${icon('image')}</button>
      <button class="tb" id="btn-bg" title="Linien / Kästchen / Leer">${icon('lines')}</button>
      <button class="tb" id="btn-tidy" title="Aufräumen: Lücken zwischen Textfeldern und Bildern schließen">${icon('tidy')}</button>
      <button class="tb" id="btn-finger" title="Finger: zeichnen oder scrollen">${icon('finger')}</button>
      <button class="tb" id="btn-authors" title="Initialen ein-/ausblenden">${icon('users')}</button>
    </div>
    <div class="grp">
      <button class="tb" id="btn-undo" title="Rückgängig (Strg+Z)">${icon('undo')}</button>
      <button class="tb" id="btn-redo" title="Wiederholen (Strg+Y)">${icon('redo')}</button>
    </div>
    <div class="grp zoom">
      <button class="tb" id="zoom-out" title="Verkleinern">${icon('minus')}</button>
      <button class="tb zoom-val" id="zoom-val" title="Auf 100 % zurücksetzen">100 %</button>
      <button class="tb" id="zoom-in" title="Vergrößern">${icon('plus')}</button>
    </div>
    <input type="file" id="file-input" multiple hidden>`;

  tb.querySelectorAll('[data-tool]').forEach(b => b.onclick = () => {
    const t = b.dataset.tool;
    // Stift/Textmarker schon aktiv -> Auswahl für Farbe, Dicke, Stil aufklappen
    if ((t === 'pen' || t === 'hl') && editor.tool === t) { penPopover(b, t); return; }
    setTool(t);
  });
  tb.querySelectorAll('.has-drop').forEach(b => b.oncontextmenu = e => { e.preventDefault(); setTool(b.dataset.tool); penPopover(b, b.dataset.tool); });
  tb.querySelectorAll('[data-cmd]').forEach(b => {
    b.onmousedown = e => e.preventDefault();
    b.onclick = () => {
      if (b.dataset.cmd === 'checkbox') { if (!editor.toggleTodoLines()) toast('Seite ist gesperrt.'); return; }
      if (!editor.format(b.dataset.cmd)) toast('Zuerst in ein Textfeld klicken.');
    };
  });
  $('#btn-nav').onclick = () => { document.body.classList.remove('pages-open-mobile'); document.body.classList.toggle('nav-open'); };
  $('#btn-pages').onclick = () => { document.body.classList.remove('nav-open'); document.body.classList.toggle('pages-open-mobile'); };
  $('#btn-image').onclick = () => $('#file-input').click();
  $('#file-input').onchange = e => { const f = [...e.target.files]; e.target.value = ''; if (f.length && editor.data) editor.insertFiles(f); };
  $('#btn-bg').onclick = () => {
    if (!editor.data) return;
    const order = ['lines', 'grid', 'none'];
    const nxt = order[(order.indexOf(editor.data.bg) + 1) % 3];
    editor.setBg(nxt);
    try { localStorage.setItem('nb.bg', nxt); } catch (_) { /* egal */ }
    toast({ lines: 'Linien', grid: 'Kästchen', none: 'Leeres Blatt' }[nxt]);
  };
  $('#btn-lock').onclick = () => toggleLock();
  $('#btn-tidy').onclick = () => tidyPage();
  $('#btn-finger').onclick = () => {
    editor.fingerDraw = !editor.fingerDraw;
    $('#btn-finger').classList.toggle('on', editor.fingerDraw);
    try { localStorage.setItem('nb.finger', editor.fingerDraw ? '1' : '0'); } catch (_) { /* egal */ }
    toast(editor.fingerDraw ? 'Finger zeichnet – mit zwei Fingern scrollen und zoomen' : 'Finger scrollt – Stift zeichnet');
  };
  $('#btn-authors').onclick = () => {
    const on = !editor.showAuthors;
    editor.setShowAuthors(on);
    $('#btn-authors').classList.toggle('on', on);
    try { localStorage.setItem('nb.authors', on ? '1' : '0'); } catch (_) { /* egal */ }
    toast(on ? 'Initialen eingeblendet' : 'Initialen ausgeblendet');
  };
  $('#btn-undo').onclick = () => editor.undo();
  $('#btn-redo').onclick = () => editor.redo();
  $('#zoom-in').onclick = () => editor.setZoom(editor.zoom * 1.2);
  $('#zoom-out').onclick = () => editor.setZoom(editor.zoom / 1.2);
  $('#zoom-val').onclick = () => editor.setZoom(1);
}

function renderPalette() {
  // aktuelle Farbe als Strich unter Stift und Textmarker (Auswahl im Aufklappmenü)
  const pb = $('#toolbar [data-tool=pen]'), hb = $('#toolbar [data-tool=hl]');
  if (pb) pb.style.setProperty('--ink', editor.color);
  if (hb) hb.style.setProperty('--ink', editor.hlColor);
  const sb = $('#sizes'); sb.innerHTML = '';
  SIZES.forEach((s, i) => {
    const b = el('button', 'tb size' + (s === editor.size ? ' on' : ''));
    b.title = ['Fein', 'Mittel', 'Dick'][i];
    b.innerHTML = `<span style="width:${4 + i * 4}px;height:${4 + i * 4}px"></span>`;
    b.onclick = () => { editor.size = s; renderPalette(); };
    sb.appendChild(b);
  });
  try { localStorage.setItem('nb.ink', JSON.stringify({ color: editor.color, hl: editor.hlColor, size: editor.size, tool: editor.tool, style: editor.lineStyle, pressure: editor.pressure })); } catch (_) { /* egal */ }
}

// ---- Stift-Einstellungen (Aufklappmenü am Stift/Textmarker)
const INK_MORE = ['#1c1c1e', '#5f6368', '#1f5fbf', '#0097a7', '#2e7d32', '#9e9d24', '#c62828', '#d81b60', '#7b3fa0', '#ef6c00', '#f9a825', '#6d4c41'];
const HL_MORE = ['#ffe14d', '#7ee08a', '#7cd3ff', '#ff9ad0', '#ffb74d', '#c7a6ff', '#b0b0b0'];
let penPop = null;
function closePenPop() { if (penPop) { penPop.remove(); penPop = null; document.removeEventListener('pointerdown', penPopOutside, true); } }
function penPopOutside(e) { if (penPop && !penPop.contains(e.target) && !e.target.closest('.has-drop')) closePenPop(); }
function penPopover(anchor, tool) {
  if (penPop && penPop.dataset.tool === tool) { closePenPop(); return; }
  closePenPop();
  const hl = tool === 'hl';
  const pop = penPop = el('div', 'pen-pop');
  pop.dataset.tool = tool;
  pop.innerHTML = `
    <div class="pp-row"><span class="pp-lbl">Farbe</span><div class="pp-colors"></div></div>
    <div class="pp-row"><span class="pp-lbl">Dicke</span><input type="range" class="pp-size" min="0.5" max="12" step="0.5"><span class="pp-val"></span></div>
    ${hl ? '' : `<div class="pp-row"><span class="pp-lbl">Stil</span><div class="pp-seg pp-style">
      <button data-v="solid" title="Durchgezogen"><svg viewBox="0 0 40 10"><line x1="3" y1="5" x2="37" y2="5"/></svg></button>
      <button data-v="dash" title="Gestrichelt"><svg viewBox="0 0 40 10"><line x1="3" y1="5" x2="37" y2="5" stroke-dasharray="7 5"/></svg></button>
      <button data-v="dot" title="Gepunktet"><svg viewBox="0 0 40 10"><line x1="3" y1="5" x2="37" y2="5" stroke-dasharray="0.01 5"/></svg></button></div></div>
    <div class="pp-row"><span class="pp-lbl">Stiftdruck</span><div class="pp-seg pp-press">
      <button data-v="off" title="Immer gleich dick">Aus</button><button data-v="normal">Normal</button><button data-v="strong" title="Fester drücken = deutlich dicker">Stark</button></div></div>`}
    <svg class="pp-preview" viewBox="0 0 240 44"><path/></svg>`;
  const cols = $('.pp-colors', pop);
  const cur = () => hl ? editor.hlColor : editor.color;
  const update = () => {
    cols.querySelectorAll('.swatch').forEach(b => b.classList.toggle('on', b.dataset.c === cur()));
    $('.pp-size', pop).value = editor.size;
    $('.pp-val', pop).textContent = String(editor.size).replace('.', ',');
    pop.querySelectorAll('.pp-style button').forEach(b => b.classList.toggle('on', b.dataset.v === editor.lineStyle));
    pop.querySelectorAll('.pp-press button').forEach(b => b.classList.toggle('on', b.dataset.v === editor.pressure));
    // Vorschau: Druck steigt von links nach rechts an
    const pts = [];
    for (let i = 0; i <= 40; i++) { const t = i / 40; pts.push([12 + t * 216, 22 + Math.sin(t * Math.PI * 2) * 9, 0.15 + 0.85 * t]); }
    paintStroke($('.pp-preview path', pop), { tool, color: cur(), size: hl ? editor.size * 6 : editor.size * 2, real: true, pts,
      th: hl ? 0 : ({ off: 0, normal: 0.6, strong: 0.85 })[editor.pressure], st: hl ? undefined : editor.lineStyle });
    $('.pp-preview path', pop).classList.toggle('hl', hl);
    renderPalette();
  };
  (hl ? HL_MORE : INK_MORE).forEach(c => {
    const b = el('button', 'tb swatch'); b.style.setProperty('--c', c); b.dataset.c = c; b.title = c;
    b.onclick = () => { if (hl) editor.hlColor = c; else editor.color = c; update(); };
    cols.appendChild(b);
  });
  const custom = el('label', 'tb swatch custom'); custom.title = 'Eigene Farbe';
  custom.innerHTML = '<input type="color">';
  const ci = $('input', custom); ci.value = /^#[0-9a-f]{6}$/i.test(cur()) ? cur() : '#000000';
  ci.oninput = () => { if (hl) editor.hlColor = ci.value; else editor.color = ci.value; update(); };
  cols.appendChild(custom);
  $('.pp-size', pop).oninput = e => { editor.size = parseFloat(e.target.value); update(); };
  pop.querySelectorAll('.pp-style button').forEach(b => b.onclick = () => { editor.lineStyle = b.dataset.v; update(); });
  pop.querySelectorAll('.pp-press button').forEach(b => b.onclick = () => { editor.pressure = b.dataset.v; update(); });
  document.body.appendChild(pop);
  const r = anchor.getBoundingClientRect();
  const w = pop.offsetWidth;
  pop.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left + r.width / 2 - w / 2)) + 'px';
  pop.style.top = (r.bottom + 6) + 'px';
  update();
  setTimeout(() => document.addEventListener('pointerdown', penPopOutside, true), 0);
}

function setTool(t) {
  if (penPop && penPop.dataset.tool !== t) closePenPop();
  editor.setTool(t);
  document.querySelectorAll('#toolbar [data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === t));
  renderPalette();
}

// ======================================================================= Sync-Status & Konto
function renderStatus() {
  const s = store.status;
  const pill = $('#sync');
  const map = {
    idle: ['Bereit', 'idle'], syncing: ['Synchronisiert…', 'busy'], ok: ['Synchron', 'ok'],
    offline: ['Offline', 'off'], auth: ['Anmelden', 'warn'], error: ['Sync-Fehler', 'warn'],
  };
  let [label, cls] = map[s.state] || map.idle;
  if ((s.state === 'ok' || s.state === 'offline') && s.pending) label = (s.state === 'ok' ? 'Sync' : 'Offline') + ' · ' + s.pending;
  if (desktop && !desktopServer) { label = 'Kein Server'; cls = 'off'; }
  pill.className = 'sync ' + cls;
  pill.innerHTML = `<i></i><span></span>`;
  $('span', pill).textContent = label;
  pill.title = (s.lastSync ? 'Zuletzt synchronisiert: ' + new Date(s.lastSync).toLocaleString('de-DE') : 'Noch nie synchronisiert') + (s.error ? '\n' + s.error : '');
}

async function serverDialog(first = false) {
  if (!desktop) return;
  const r = await dialog({
    title: first ? 'Willkommen im Notizbuch' : 'Server-Adresse',
    text: 'HTTPS-Adresse(n) deines Notizbuch-Servers, mehrere durch Komma getrennt – die erste erreichbare wird genutzt. Beispiel: 192.168.1.26:8765, notizen.deinedomain.de. Die Verbindung ist immer verschlüsselt.' + (first ? '\n\nDu kannst auch ohne Server starten und die Adresse später über das Zahnrad eintragen.' : ''),
    fields: [{ label: 'Server', value: desktopServer.replace(/https:\/\//g, ''), placeholder: '192.168.1.26:8765, notizen.deinedomain.de' }],
    ok: 'Speichern', cancel: first ? 'Später' : 'Abbrechen',
  });
  if (!r || !r[0].trim()) return;
  const old = desktopServer;
  const res = await desktop.setServer(r[0]);
  if (!res.ok) { toast(res.error); return serverDialog(first); }
  desktopServer = res.server;
  if (old && old !== desktopServer) await store.resetForNewServer();
  renderStatus();
  toast('Server: ' + desktopServer);
  loginFlow();
}

// Windows-Client: selbstsigniertes Zertifikat der NAS einmalig bestätigen
let certAsked = false;
let certOpen = null;
function certPrompt() {
  // nie zwei Rückfragen gleichzeitig
  if (!certOpen) certOpen = certPromptInner().finally(() => { certOpen = null; });
  return certOpen;
}
async function certPromptInner() {
  if (!desktop || !desktop.pendingCert) return false;
  const c = await desktop.pendingCert();
  if (!c) return false;
  certAsked = true;
  const ok = await dialog({
    title: c.changed ? 'Achtung: Zertifikat hat sich geändert!' : 'Zertifikat bestätigen',
    danger: c.changed,
    text: (c.changed
      ? `Der Server „${c.host}“ meldet sich mit einem ANDEREN Zertifikat als bisher. Das ist nur in Ordnung, wenn du das Zertifikat auf der NAS selbst erneuert hast.`
      : `„${c.host}“ verwendet ein eigenes (selbstsigniertes) Zertifikat. Vergleiche den Fingerabdruck mit dem im Protokoll des Notizbuch-Pakets (Paket-Zentrum → Notizbuch → Protokoll).`)
      + `\n\nSHA-256-Fingerabdruck:\n${c.fingerprintHex}`,
    ok: 'Vertrauen', cancel: 'Abbrechen',
  });
  if (!ok) return false;
  const done = await desktop.trustCert(c.host, c.fingerprint);
  if (done) toast('Zertifikat gespeichert.');
  return done;
}

async function loginFlow(otpFor = null) {
  if (desktop && !desktopServer) return serverDialog();
  let st;
  try { st = await store.api('/api/status'); } catch (_) {
    if (await certPrompt()) return loginFlow(otpFor);
    toast('Synology nicht erreichbar – du arbeitest offline weiter.');
    return;
  }
  if (st.auth && !otpFor) { await checkUser(st.user); store.sync(); return; }
  let name, pw, otp = '';
  if (otpFor) {
    ({ name, pw } = otpFor);
    const r = await dialog({ title: '2-Faktor-Code', text: 'Code aus der Authenticator-App für ' + name + ':', fields: [{ label: 'Code', autocomplete: 'one-time-code' }], ok: 'Bestätigen' });
    if (!r) return;
    otp = r[0].trim();
  } else {
    let last = '';
    try { last = localStorage.getItem('nb.lastUser') || ''; } catch (_) { /* egal */ }
    const r = await dialog({ title: 'Mit Synology-Konto anmelden', text: 'Benutzername und Passwort deines DSM-Kontos. Lokal kannst du auch ohne Anmeldung weiterarbeiten.',
      fields: [{ label: 'Benutzername', value: last, autocomplete: 'username' }, { label: 'Passwort', type: 'password', autocomplete: 'current-password' }], ok: 'Anmelden' });
    if (!r) return;
    [name, pw] = [r[0].trim(), r[1]];
  }
  let res;
  try {
    res = await store.api('/api/login', { method: 'POST', body: { user: name, password: pw, otp } });
  } catch (e) {
    if (e.data && e.data.need_otp) { if (otp) toast(e.message); return loginFlow({ name, pw }); }
    toast(e.message);
    return loginFlow();
  }
  try { localStorage.setItem('nb.lastUser', res.user); } catch (_) { /* egal */ }
  if (res.me) store.setUsers({ [res.user]: res.me });
  if (!(await checkUser(res.user))) return;
  toast('Angemeldet als ' + res.user + ' – synchronisiere…');
  firstSyncDone = false;
  store.sync();
}

// Lokale Daten gehören immer genau einem DSM-Benutzer.
async function checkUser(user) {
  const prev = await store.getMeta('user');
  user = (user || '').toLowerCase();
  store.setMe(user);
  if (!prev) { await store.setMeta('user', user); currentUser = user; return true; }
  // Gleicher DSM-Benutzer, nur andere Schreibweise (DSM ist nicht case-sensitiv)
  if (prev.toLowerCase() === user) { if (prev !== user) await store.setMeta('user', user); currentUser = user; return true; }
  const ok = await dialog({ title: 'Anderer Benutzer', danger: true, ok: 'Wechseln',
    text: `Auf diesem Gerät liegen die Notizen von „${prev}“. Beim Wechsel zu „${user}“ werden sie hier entfernt (auf der Synology bleiben sie erhalten).` + (store.status.pending ? `\n\nAchtung: ${store.status.pending} Änderung(en) von „${prev}“ sind noch nicht synchronisiert und gehen verloren!` : '') });
  if (!ok) { try { await store.api('/api/logout', { method: 'POST' }); } catch (_) { /* egal */ } return false; }
  await store.wipeLocal();
  await store.setMeta('user', user);
  try { ['nb.notebook', 'nb.section', 'nb.page', 'nb.open'].forEach(k => localStorage.removeItem(k)); } catch (_) { /* egal */ }
  location.reload();
  return false;
}

function settingsMenu(anchor) {
  menu(anchor, [
    ...(desktop ? [{ label: 'Server-Adresse…', icon: 'sync', action: () => serverDialog() }] : []),
    ...(desktop && desktop.checkUpdates ? [{ label: 'Nach Updates suchen', icon: 'download', action: manualUpdateCheck },
      { label: 'Updates automatisch installieren: ' + (autoUpdate() ? 'an' : 'aus'), icon: 'sync', action: toggleAutoUpdate }] : []),
    ...(desktop && desktop.openLog ? [{ label: 'Protokoll öffnen', icon: 'list', action: async () => { if (!(await desktop.openLog())) toast('Protokoll konnte nicht geöffnet werden.'); } }] : []),
    ...(clientDownloads && clientDownloads.android ? [{ label: 'Android-App herunterladen', icon: 'download', action: () => { location.href = '/client/notizbuch.apk'; } }] : []),
    ...(clientDownloads && clientDownloads.windows ? [{ label: 'Windows-App herunterladen', icon: 'download', action: () => { location.href = '/client/' + encodeURIComponent(clientDownloads.windows); } }] : []),
    { label: 'Jetzt synchronisieren', icon: 'sync', action: () => { if (store.status.state === 'auth') loginFlow(); else store.sync(); } },
    { label: 'Anmelden', icon: 'key', action: loginFlow },
    { label: 'Papierkorb', icon: 'trash', action: trashDialog },
    { label: 'Mein Kürzel…', icon: 'users', action: initialsDialog },
    { label: 'Claude-Zugänge (MCP)…', icon: 'key', action: mcpDialog },
    { label: 'Umwandlungs-Dienst (Word/Excel)…', icon: 'sync', action: convertServiceDialog },
    { label: 'Backup herunterladen', icon: 'download', action: () => { if (!navigator.onLine) return toast('Nur online möglich.'); location.href = '/api/backup'; } },
    '-',
    { label: 'Abmelden', icon: 'logout', action: async () => { try { await store.api('/api/logout', { method: 'POST' }); } catch (_) { /* egal */ } toast('Abgemeldet. Lokale Daten bleiben erhalten.'); store.sync(); } },
    { label: 'Überall abmelden…', icon: 'logout', action: async () => {
      const ok = await dialog({ title: 'Überall abmelden', text: 'Alle Geräte und Browser werden abgemeldet (auch dieses). Danach meldest du dich überall neu an. Lokale Daten bleiben erhalten.', ok: 'Überall abmelden' });
      if (!ok) return;
      try { await store.api('/api/logout-all', { method: 'POST' }); toast('Überall abgemeldet.'); } catch (e) { toast('Nicht möglich: ' + (e.message || e)); }
      store.sync();
    } },
    { label: 'Info', icon: 'info', action: async () => {
      let quota = '';
      if (navigator.storage && navigator.storage.estimate) {
        const e = await navigator.storage.estimate();
        quota = `Lokal belegt: ${(e.usage / 1048576).toFixed(1)} MB`;
      }
      const persisted = navigator.storage && navigator.storage.persisted ? await navigator.storage.persisted() : false;
      const offline = desktop ? appName + ' – immer verfügbar' : 'serviceWorker' in navigator && navigator.serviceWorker.controller ? 'aktiv' : (window.isSecureContext ? 'wird eingerichtet' : 'nicht möglich (kein HTTPS)');
      dialog({ title: 'Notizbuch', text: `Version 1.10.3${desktop && desktop.platform === 'android' ? ' (Android)' : ''}\nBenutzer: ${currentUser || '(nicht angemeldet)'}\n${desktop ? 'Server: ' + (desktopServer || 'nicht eingestellt') + '\n' : ''}Offline-Start: ${offline}\nDauerhafter Speicher: ${persisted ? 'ja' : 'nein'}\n${quota}\nNicht synchronisierte Änderungen: ${store.status.pending}`, ok: 'Schließen', cancel: '' });
    } },
  ]);
}


// ======================================================================= Mehrbenutzer
function fmtWhen(t) {
  return t ? new Date(t).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
}

// Dialog mit eigenem Inhalt (Listen). build(body, close) füllt den Inhalt.
function listDialog(title, build, { text = '', closeLabel = 'Schließen' } = {}) {
  return new Promise(resolve => {
    const d = el('dialog', 'dlg wide');
    d.innerHTML = `<form method="dialog"><h3></h3><p class="dlg-text"></p><div class="dlg-body"></div>
      <div class="dlg-actions"><button value="cancel" class="btn ghost"></button></div></form>`;
    $('h3', d).textContent = title;
    if (text) $('.dlg-text', d).textContent = text; else $('.dlg-text', d).remove();
    $('.dlg-actions button', d).textContent = closeLabel;
    document.body.appendChild(d);
    const close = v => { d.close(); resolve(v); };
    d.addEventListener('close', () => { d.remove(); resolve(null); });
    build($('.dlg-body', d), close, d);
    d.showModal();
  });
}

function avatar(u) {
  const a = el('span', 'avatar');
  a.textContent = store.initials(u);
  a.style.background = store.colorOf(u);
  return a;
}

// ---- Anwesenheit: wer bearbeitet gerade dieselbe Seite?
let presenceUsers = [];
async function presenceTick() {
  const page = editingId;
  if (!page || !navigator.onLine || ['auth', 'offline'].includes(store.status.state) || (desktop && !desktopServer)) {
    if (presenceUsers.length) { presenceUsers = []; renderPresence(); store.setFastSync(false); }
    return;
  }
  try {
    const r = await store.api('/api/presence', { method: 'POST', body: { page } });
    if (page !== editingId) return;
    presenceUsers = r.users || [];
  } catch (_) { presenceUsers = []; }
  store.setFastSync(presenceUsers.length > 0);
  renderPresence();
}
function renderPresence() {
  if (!editor || !editor.sheet) return;
  const head = editor.sheet.querySelector('.page-head');
  if (!head) return;
  let box = head.querySelector('.presence');
  if (!presenceUsers.length) { if (box) box.remove(); return; }
  if (!box) { box = el('div', 'presence'); head.appendChild(box); }
  box.innerHTML = '';
  presenceUsers.forEach(u => {
    const c = el('span');
    const b = el('b'); b.textContent = u.initials || store.initials(u.user); b.style.background = u.color || store.colorOf(u.user);
    c.appendChild(b);
    c.appendChild(document.createTextNode(u.user + ' bearbeitet gerade'));
    box.appendChild(c);
  });
}

// ---- Freigabe pro Notizbuch
async function shareDialog(nb) {
  if (!navigator.onLine || store.status.state === 'offline') return toast('Freigaben nur online möglich.');
  if (!nb.rev) { await store.sync(); }
  let info;
  try { info = await store.api('/api/share/' + nb.id); } catch (e) { return toast(e.message); }
  await listDialog('„' + (nb.data.name || 'Notizbuch') + '“ freigeben', (body) => {
    let filter = '';
    const known = u => (info.known || []).find(k => k.user === u);
    const personRow = (u, sub, btnLabel, onClick, btnClass = 'btn ghost') => {
      const row = el('div', 'dlg-row');
      const k = known(u) || {};
      const a = el('span', 'avatar');
      a.textContent = k.initials || store.initials(u);
      a.style.background = k.color || store.colorOf(u);
      row.appendChild(a);
      const main = el('div', 'main');
      main.innerHTML = '<div class="t1"></div><div class="t2"></div>';
      $('.t1', main).textContent = (k.name ? k.name + ' (' + u + ')' : u) + (u === store.me ? ' – du' : '');
      $('.t2', main).textContent = sub;
      row.appendChild(main);
      if (btnLabel) {
        const b = el('button', btnClass); b.type = 'button'; b.textContent = btnLabel;
        b.onclick = onClick;
        row.appendChild(b);
      }
      return row;
    };
    const share = async u => {
      try { info = await store.api('/api/share/' + nb.id, { method: 'POST', body: { add: u } }); } catch (e) { return toast(e.message); }
      filter = ''; render(); store.sync();
    };
    const unshare = async u => {
      try { info = await store.api('/api/share/' + nb.id, { method: 'POST', body: { remove: u } }); } catch (e) { return toast(e.message); }
      if (u === store.me) { document.querySelector('dialog.dlg.wide').close(); store.sync(); return; }
      render(); store.sync();
    };
    const render = () => {
      const focusFilter = document.activeElement && document.activeElement.classList.contains('share-filter');
      body.innerHTML = '';
      const owner = info.role === 'owner';
      const isMember = u => info.members.some(m => m.user.toLowerCase() === u.toLowerCase());

      // 1) Wer hat Zugriff
      body.appendChild(el('div', 'dlg-sub', 'Zugriff haben'));
      const list = el('div', 'dlg-list short');
      info.members.forEach(m => {
        const canRemove = m.role !== 'owner' && (owner || m.user === store.me);
        list.appendChild(personRow(m.user, m.role === 'owner' ? 'Eigentümer' : 'darf lesen und bearbeiten',
          canRemove ? (m.user === store.me ? 'Verlassen' : 'Entfernen') : '', () => unshare(m.user)));
      });
      body.appendChild(list);
      if (!owner) return;

      // 2) DSM-Benutzer zum Auswählen
      body.appendChild(el('div', 'dlg-sub', 'DSM-Benutzer hinzufügen'));
      const f = el('input', 'share-filter');
      f.placeholder = 'Suchen …'; f.value = filter; f.autocomplete = 'off';
      f.addEventListener('input', () => { filter = f.value; render(); });
      body.appendChild(f);
      const q = filter.trim().toLowerCase();
      const cands = (info.known || []).filter(k => !isMember(k.user) && k.user !== store.me
        && (!q || k.user.includes(q) || (k.name || '').toLowerCase().includes(q)));
      const pick = el('div', 'dlg-list');
      cands.forEach(k => pick.appendChild(personRow(k.user, k.active ? 'hat das Notizbuch schon benutzt' : 'DSM-Benutzer', 'Freigeben', () => share(k.user), 'btn primary')));
      // Nicht in der Liste (z. B. Domänen-/LDAP-Benutzer): Namen direkt übernehmen
      if (q && !cands.length && !isMember(q) && q !== store.me) {
        pick.appendChild(personRow(q, 'nicht in der Liste – Benutzernamen so übernehmen', 'Freigeben', () => share(q)));
      }
      if (!pick.children.length) pick.appendChild(el('div', 'dlg-empty', q ? 'Kein passender Benutzer.' : 'Alle DSM-Benutzer haben bereits Zugriff.'));
      body.appendChild(pick);
      if (focusFilter) { f.focus(); f.setSelectionRange(f.value.length, f.value.length); }
    };
    render();
  }, { text: 'Freigegebene Benutzer sehen und bearbeiten dieses Notizbuch. Ihre Einträge erhalten ihre Initialen.' });
  renderNav();
}

// ---- Papierkorb
async function trashDialog() {
  await listDialog('Papierkorb', (body, close) => {
    const render = () => {
      body.innerHTML = '';
      const items = store.trash();
      if (!items.length) { body.appendChild(el('div', 'dlg-empty', 'Der Papierkorb ist leer.')); return; }
      const list = el('div', 'dlg-list');
      const typeName = { notebook: 'Notizbuch', section: 'Abschnitt', page: 'Seite' };
      const typeIcon = { notebook: 'book', section: 'lines', page: 'page-plus' };
      items.forEach(r => {
        const row = el('div', 'dlg-row');
        row.innerHTML = icon(typeIcon[r.type]);
        const main = el('div', 'main');
        main.innerHTML = '<div class="t1"></div><div class="t2"></div>';
        const name = r.type === 'page' ? (r.data.title || 'Unbenannte Seite') : (r.data.name || typeName[r.type]);
        const days = Math.max(0, 30 - Math.floor((store.now() - (r.deletedAt || 0)) / 86400000));
        $('.t1', main).textContent = typeName[r.type] + ': ' + name;
        $('.t2', main).textContent = 'gelöscht ' + fmtWhen(r.deletedAt) + (r.deletedBy ? ' von ' + r.deletedBy : '') + ' · noch ' + days + ' Tage';
        row.appendChild(main);
        const b = el('button', 'btn ghost'); b.type = 'button'; b.textContent = 'Wiederherstellen';
        b.onclick = () => {
          store.restore(r.id);
          renderNav(); renderPages();
          toast(typeName[r.type] + ' wiederhergestellt.');
          render();
        };
        row.appendChild(b);
        list.appendChild(row);
      });
      body.appendChild(list);
    };
    render();
  }, { text: 'Gelöschte Einträge bleiben 30 Tage erhalten und werden dann endgültig entfernt.' });
}

// ---- Seitenverlauf
async function historyDialog(p) {
  if (!navigator.onLine || store.status.state === 'offline') return toast('Der Seitenverlauf ist nur online verfügbar.');
  flushEditor();
  let res;
  try { res = await store.api('/api/history/' + p.id); } catch (e) { return toast(e.status === 403 || e.status === 404 ? 'Für diese Seite gibt es noch keinen Verlauf.' : e.message); }
  await listDialog('Seitenverlauf: ' + (p.data.title || 'Unbenannte Seite'), (body, close) => {
    if (!res.versions.length) { body.appendChild(el('div', 'dlg-empty', 'Noch keine älteren Stände vorhanden.')); return; }
    const preview = el('div', 'dlg-preview');
    preview.textContent = 'Stand auswählen, um eine Vorschau zu sehen.';
    const list = el('div', 'dlg-list');
    let chosen = null;
    const restoreBtn = el('button', 'btn primary'); restoreBtn.type = 'button'; restoreBtn.textContent = 'Diesen Stand wiederherstellen'; restoreBtn.disabled = true;
    res.versions.forEach(v => {
      const row = el('div', 'dlg-row');
      row.appendChild(avatar(v.user || '?'));
      const main = el('div', 'main');
      main.innerHTML = '<div class="t1"></div><div class="t2"></div>';
      $('.t1', main).textContent = fmtWhen(v.t);
      $('.t2', main).textContent = 'bearbeitet von ' + (v.user || 'unbekannt');
      row.appendChild(main);
      row.style.cursor = 'pointer';
      row.onclick = async () => {
        list.querySelectorAll('.dlg-row').forEach(x => x.classList.toggle('sel', x === row));
        preview.textContent = 'Lade…';
        try {
          const full = await store.api('/api/history/' + p.id + '/' + v.id);
          chosen = full;
          const d = full.data || {};
          const texts = (d.items || []).filter(i => i.type === 'text').length;
          const imgs = (d.items || []).filter(i => i.type !== 'text').length;
          preview.textContent = `Titel: ${d.title || '–'}\n${texts} Textfeld(er), ${imgs} Bild(er)/Datei(en), ${(d.strokes || []).length} Striche\n\n` + (d.text || '').slice(0, 400);
          restoreBtn.disabled = false;
        } catch (e) { preview.textContent = e.message; }
      };
      list.appendChild(row);
    });
    body.appendChild(list);
    body.appendChild(preview);
    restoreBtn.onclick = () => {
      if (!chosen) return;
      if (editingId !== p.id) openPage(p.id);
      const d = chosen.data || {};
      editor.pushUndo();
      editor.applyState({ items: clone(d.items || []), strokes: clone(d.strokes || []), bg: d.bg, title: d.title || '' });
      editor.clearSelection();
      editor.renderAll();
      editor.setBg(editor.data.bg, false);
      editor.changed();
      toast('Stand vom ' + fmtWhen(chosen.t) + ' wiederhergestellt (rückgängig mit Strg+Z).');
      close(true);
    };
    $('.dlg-actions', body.closest('form')).prepend(restoreBtn);
  }, { closeLabel: 'Abbrechen' });
}

// ---- Claude-Zugänge (MCP)
function mcpBaseUrl() {
  if (!desktop) return location.origin;
  // Windows-App: bevorzugt die öffentliche Adresse (z. B. Cloudflare), nicht die LAN-IP
  const list = (desktopServer || '').split(/[,;\s]+/).filter(Boolean).map(x => /^https?:/.test(x) ? x : 'https://' + x);
  return list.find(u => !/^https?:\/\/(\d+\.){3}\d+/.test(u)) || list[0] || '';
}

async function mcpDialog() {
  if (!navigator.onLine || store.status.state === 'offline') return toast('Nur online möglich.');
  let info;
  try { info = await store.api('/api/mcp-tokens'); } catch (e) { return toast(e.message); }
  let created = null;   // { name, url } – nur direkt nach dem Erstellen sichtbar
  await listDialog('Claude-Zugänge (MCP)', (body) => {
    const render = () => {
      body.innerHTML = '';
      if (created) {
        const box = el('div', 'mcp-new');
        box.innerHTML = '<b>Neuer Zugang „<span class="n"></span>“</b><p>Diese Adresse in Claude als benutzerdefinierten Konnektor (Remote-MCP-Server) eintragen. Sie wird <b>nur jetzt</b> angezeigt – wie ein Passwort behandeln.</p><div class="mcp-url"><input readonly><button type="button" class="btn primary">Kopieren</button></div>';
        $('.n', box).textContent = created.name;
        const inp = $('input', box); inp.value = created.url;
        $('button', box).onclick = async () => {
          inp.select();
          try { await navigator.clipboard.writeText(created.url); toast('Adresse kopiert.'); } catch (_) { document.execCommand('copy'); toast('Adresse kopiert.'); }
        };
        body.appendChild(box);
      }
      body.appendChild(el('div', 'dlg-sub', 'Aktive Zugänge'));
      const list = el('div', 'dlg-list short');
      if (!info.tokens.length) list.appendChild(el('div', 'dlg-empty', 'Noch kein Zugang eingerichtet.'));
      const nbName = id => { const r = store.records.get(id); return r ? (r.data.name || 'Notizbuch') : '(gelöscht)'; };
      info.tokens.forEach(t => {
        const row = el('div', 'dlg-row');
        row.innerHTML = icon('key');
        const main = el('div', 'main');
        main.innerHTML = '<div class="t1"></div><div class="t2"></div>';
        $('.t1', main).textContent = t.name + ' · ' + (t.write ? 'lesen und schreiben' : 'nur lesen');
        $('.t2', main).textContent = (t.notebooks ? t.notebooks.map(nbName).join(', ') : 'alle Notizbücher') + ' · erstellt ' + fmtWhen(t.created) + (t.lastUsed ? ' · zuletzt benutzt ' + fmtWhen(t.lastUsed) : ' · noch nicht benutzt');
        row.appendChild(main);
        const b = el('button', 'btn ghost'); b.type = 'button'; b.textContent = 'Widerrufen';
        b.onclick = async () => {
          if (!(await dialog({ title: 'Zugang widerrufen?', text: `„${t.name}“ funktioniert danach sofort nicht mehr.`, ok: 'Widerrufen', danger: true }))) return;
          try { info = await store.api('/api/mcp-tokens/' + t.id + '/revoke', { method: 'POST', body: {} }); created = null; render(); } catch (e) { toast(e.message); }
        };
        row.appendChild(b);
        list.appendChild(row);
      });
      body.appendChild(list);

      body.appendChild(el('div', 'dlg-sub', 'Neuen Zugang erstellen'));
      const form = el('div', 'mcp-form');
      form.innerHTML = `<label class="field"><span>Name</span><input class="mf-name" value="Claude"></label>
        <label class="field"><span>Rechte</span><select class="mf-write"><option value="0">Nur lesen</option><option value="1">Lesen und schreiben (neue Seiten, Text ergänzen)</option></select></label>
        <div class="field"><span>Notizbücher</span><label class="chk"><input type="checkbox" class="mf-all" checked> Alle (auch künftige)</label><div class="mf-nbs"></div></div>
        <button type="button" class="btn primary mf-go">Zugang erstellen</button>`;
      const nbs = $('.mf-nbs', form);
      store.children(null, 'notebook').forEach(nb => {
        const l = el('label', 'chk');
        l.innerHTML = '<input type="checkbox"> <span></span>';
        $('input', l).value = nb.id; $('span', l).textContent = nb.data.name || 'Notizbuch';
        nbs.appendChild(l);
      });
      const all = $('.mf-all', form);
      const syncAll = () => { nbs.style.display = all.checked ? 'none' : ''; };
      all.onchange = syncAll; syncAll();
      $('.mf-go', form).onclick = async () => {
        const sel = all.checked ? null : [...nbs.querySelectorAll('input:checked')].map(i => i.value);
        if (sel && !sel.length) return toast('Bitte mindestens ein Notizbuch auswählen.');
        const name = $('.mf-name', form).value.trim() || 'Claude';
        try {
          const r = await store.api('/api/mcp-tokens', { method: 'POST', body: { name, write: $('.mf-write', form).value === '1', notebooks: sel } });
          info = r;
          created = { name, url: mcpBaseUrl().replace(/\/$/, '') + '/mcp/' + r.token };
          render();
        } catch (e) { toast(e.message); }
      };
      body.appendChild(form);
    };
    render();
  }, { text: 'Damit kann Claude (oder ein anderes MCP-Programm) deine Notizen lesen und – wenn erlaubt – neue Seiten anlegen oder Text ergänzen. Einträge von Claude erhalten das Kürzel KI. Bestehender Inhalt wird nie verändert.' });
}

// ---- Eigenes Kürzel
async function initialsDialog() {
  if (!store.me) return toast('Bitte zuerst anmelden.');
  const r = await dialog({ title: 'Mein Kürzel', text: 'Diese Initialen stehen hinter deinen Einträgen (1–3 Zeichen).', fields: [{ label: 'Kürzel', value: store.initials(store.me) }], ok: 'Speichern' });
  if (!r) return;
  try {
    const res = await store.api('/api/me', { method: 'POST', body: { initials: r[0] } });
    store.setUsers({ [store.me]: res.me });
    toast('Kürzel gespeichert: ' + res.me.initials);
  } catch (e) { toast(e.message); }
}

// ======================================================================= Start
let firstSyncDone = false;

function maybeCreateDefault() {
  if (firstSyncDone) return;
  firstSyncDone = true;
  if (!store.children(null, 'notebook').length) {
    const nb = store.create('notebook', null, { name: 'Mein Notizbuch', color: PALETTE[0], sort: 1, created: Date.now() });
    const s = store.create('section', nb.id, { name: 'Allgemein', color: PALETTE[1], sort: 1, created: Date.now() });
    const p = store.create('page', s.id, { title: 'Willkommen', created: Date.now(), sort: 1, bg: 'lines', items: [
      { id: store.newId(), type: 'text', x: 48, y: 150, w: 560, au: currentUser, mu: currentUser, us: currentUser ? [currentUser] : [], t: store.now(), html: '<b>So funktioniert dein Notizbuch</b><ul><li>Mit dem Stift einfach losschreiben – das Radierer-Ende radiert.</li><li>Mit Maus/Touch ins Blatt tippen (Werkzeug „Text“), um Text zu schreiben.</li><li>Bilder per Einfügen (Strg+V) oder Drag &amp; Drop.</li><li>Alles wird lokal gespeichert und mit der Synology abgeglichen, sobald sie erreichbar ist.</li></ul>' },
    ], strokes: [], text: '' });
    ui.open.add(nb.id); ui.notebook = nb.id; ui.section = s.id; ui.page = p.id;
    persistUI(); renderNav(); renderPages(); showPage();
  }
}

async function main() {
  document.body.innerHTML = `
    <div id="app">
      <aside id="nav">
        <div class="nav-head">
          <div class="brand">${icon('logo')}<span>Notizbuch</span></div>
          <button id="sync" class="sync"></button>
          <button class="iconbtn" id="btn-settings" title="Einstellungen">${icon('gear')}</button>
        </div>
        <div class="search"><span>${icon('search')}</span><input id="search" type="search" placeholder="Alle Notizen durchsuchen"></div>
        <div id="nb-list"></div>
        <button class="add-nb" id="add-nb">${icon('plus')}<span>Notizbuch</span></button>
      </aside>
      <aside id="pages">
        <div id="pages-head"><span class="ph-tab"></span><span class="ph-title"></span>
          <button class="iconbtn" id="add-page" title="Neue Seite (Strg+N)">${icon('page-plus')}</button></div>
        <div id="page-list"></div>
      </aside>
      <main id="main">
        <div id="toolbar"></div>
        <div id="banner" hidden></div>
        <div id="editor-host"></div>
        <div id="no-page" hidden><div>${icon('book')}<p>Keine Seite geöffnet.</p></div></div>
      </main>
      <div id="scrim"></div>
    </div>`;

  editor = new Editor($('#editor-host'), {
    onChange: onEditorChange,
    fileURL: id => store.fileURL(id),
    saveFile: (blob, name) => store.saveFile(blob, name),
    prepareImage: f => prepareImage(f),
    onAsk: info => askClaude(info),
    isPrintable: f => isPrintable(f),
    prepareDocument: f => prepareDocument(f),
    onTitle: () => { const row = $('#page-list .page-row.current .pr-title'); if (row) row.textContent = editor.data.title || 'Unbenannte Seite'; },
    onUndoState: updateUndo,
    onZoom: z => { $('#zoom-val').textContent = Math.round(z * 100) + ' %'; },
    onBlurText: () => { if (ui.pendingReload) { ui.pendingReload = false; setTimeout(reloadIfIdle, 50); } },
    onItemMenu: (it, x, y) => itemMenu(it, x, y),
    onTextMenu: (it, x, y) => textMenu(it, x, y),
    onCaption: it => captionDialog(it),
    onDue: it => dueDialog(it),
    onSetTool: t => setTool(t),
    onLockChange: locked => renderLockState(locked),
    onUnlockRequest: () => toggleLock(),
    onOpenRef: r => openRef(r),
    onPenSeen: () => {
      try { localStorage.setItem('nb.pen', '1'); } catch (_) { /* egal */ }
      // Erster Stift auf diesem Gerät: Finger scrollt wieder (außer bewusst anders eingestellt)
      let fd = null; try { fd = localStorage.getItem('nb.finger'); } catch (_) { /* egal */ }
      if (fd === null && editor.fingerDraw) {
        editor.fingerDraw = false;
        $('#btn-finger').classList.remove('on');
        toast('Stift erkannt – der Finger scrollt jetzt, der Stift zeichnet.');
      }
    },
    me: () => store.me || currentUser || '',
    userLabel: u => (u === 'claude' ? 'Claude' : u) + ' (' + store.initials(u) + ')',
    now: () => store.now(),
    initials: u => store.initials(u),
    color: u => store.colorOf(u),
  });
  window.__editor = editor;                               // für Tests und Fehlersuche
  store.setMerge((b, sv, l) => mergePage(b, sv, l, store.initials));
  try { editor.setShowAuthors(localStorage.getItem('nb.authors') !== '0'); } catch (_) { editor.setShowAuthors(true); }
  buildToolbar();
  $('#btn-authors').classList.toggle('on', editor.showAuthors);
  try {
    const ink = JSON.parse(localStorage.getItem('nb.ink') || '{}');
    if (ink.color) editor.color = ink.color;
    if (ink.hl) editor.hlColor = ink.hl;
    if (ink.size) editor.size = ink.size;
    if (ink.style) editor.lineStyle = ink.style;
    if (ink.pressure) editor.pressure = ink.pressure;
    // Ohne gespeicherte Wahl: auf reinen Touch-Geräten (Handy) zeichnet der Finger
    const fd = localStorage.getItem('nb.finger');
    editor.fingerDraw = fd === null ? touchOnly() : fd === '1';
    editor.penSeen = localStorage.getItem('nb.pen') === '1';
    $('#btn-finger').classList.toggle('on', editor.fingerDraw);
    setTool(ink.tool || 'pen');
  } catch (_) { setTool('pen'); }

  $('#add-nb').onclick = addNotebook;
  $('#add-page').onclick = () => addPage(false);
  $('#btn-settings').onclick = e => settingsMenu(e.currentTarget);
  $('#sync').onclick = () => { if (desktop && !desktopServer) serverDialog(); else if (store.status.state === 'auth') loginFlow(); else store.sync(); };
  $('#scrim').onclick = () => document.body.classList.remove('nav-open', 'pages-open-mobile');
  let st;
  $('#search').addEventListener('input', e => { clearTimeout(st); st = setTimeout(() => { ui.search = e.target.value.trim(); renderPages(); document.body.classList.add('pages-open-mobile'); }, 150); });

  document.addEventListener('keydown', onKey);

  await store.loadAll();
  store.onChange(evt => {
    if (evt.kind === 'status') {
      renderStatus();
      if (store.status.state === 'ok') { maybeCreateDefault(); renderPages(); if (ui.pendingLink) goToLink(true); }
      if (ui.pendingReload) reloadIfIdle();
      if (store.status.state === 'offline' && desktop && !certAsked) certPrompt().then(ok => { if (ok) store.sync(); });
      return;
    }
    if (evt.kind === 'users') { if (editor.data) editor.refreshAuthors(); renderPresence(); return; }
    if (evt.kind === 'remote') {
      renderNav(); renderPages();
      if (evt.merged && editingId && evt.merged.includes(editingId)) toast('Änderungen anderer Nutzer wurden in diese Seite übernommen.');
      if (editingId && evt.ids.includes(editingId)) {
        if (!rec(editingId)) { ui.page = null; showPage(); }
        else reloadIfIdle();
      }
      if (ui.section && !rec(ui.section)) { ui.section = ui.page = null; renderPages(); showPage(); }
      if (!ui.section) autoSelect();
      if (ui.pendingLink) goToLink();
    }
    if (evt.kind === 'local') { renderStatus(); }
  });

  setInterval(presenceTick, 10000);
  setInterval(dueRefresh, 5 * 60 * 1000);                 // neuer Tag -> rotes ! aktualisieren
  document.addEventListener('visibilitychange', () => { if (!document.hidden) dueRefresh(); });

  // gespeicherte Auswahl validieren
  if (!rec(ui.section)) ui.section = null;
  if (!rec(ui.page)) ui.page = null;
  if (ui.section && !ui.page) { const p = store.children(ui.section, 'page'); ui.page = p.length ? p[0].id : null; }
  renderNav(); renderPages(); showPage(); renderStatus();
  goToLink();
  window.addEventListener('hashchange', () => goToLink());

  if (desktop) desktopServer = (await desktop.getServer()) || '';
  if (desktop && desktop.onUpdate) desktop.onUpdate(onDesktopUpdate);
  if (desktop && desktop.takeShared) setTimeout(handleShared, 300);   // per „Teilen“ geöffnet?
  // gleich beim Start nach Updates suchen (nicht erst nach Minuten)
  if (desktop && desktopServer && desktop.checkUpdates && autoUpdate()) {
    setTimeout(() => desktop.checkUpdates().then(r => { if (r && r.state === 'ui-ready') onDesktopUpdate({ kind: 'ui', version: '' }); }).catch(() => { /* offline */ }), 2500);
  }
  currentUser = ((await store.getMeta('user')) || '').toLowerCase();
  if (!window.isSecureContext && !desktop) {
    const b = $('#banner');
    b.hidden = false;
    b.innerHTML = '<b>Kein HTTPS:</b> Notizen werden lokal gespeichert, aber die App kann ohne Verbindung nicht starten. Für vollen Offline-Betrieb über HTTPS aufrufen.';
  }
  if ('serviceWorker' in navigator && window.isSecureContext && !desktop) {
    navigator.serviceWorker.register('/sw.js').catch(e => console.warn('SW', e));
  }
  if (!desktop) {
    // Im Browser: passende App zum Herunterladen anbieten, falls die Synology eine mitliefert
    const ua = navigator.userAgent;
    fetch('/api/client').then(r => r.ok ? r.json() : null).then(info => {
      if (!info) return;
      clientDownloads = {
        android: /Android/i.test(ua) && info.android ? info.android.file : null,
        windows: /Windows/i.test(ua) && info.app ? info.app.file : null,
      };
    }).catch(() => { /* offline */ });
  }

  // Ohne lokale Daten und ohne Server: Standard-Notizbuch sofort anlegen
  if (!store.records.size && !navigator.onLine) maybeCreateDefault();
  if (desktop && !desktopServer) {
    renderStatus();
    store.startAutoSync(); // ohne Server bleibt der Sync ruhig, bis eine Adresse eingetragen ist
    await serverDialog(true);
    // Ohne Server sofort arbeitsfähig sein
    if (!desktopServer && !store.records.size) maybeCreateDefault();
    return;
  }
  store.startAutoSync();
  setTimeout(async () => {
    if (store.status.state === 'auth') loginFlow();
    // Nach erfolgloser Verbindung trotzdem arbeitsfähig sein
    if (!store.records.size && (store.status.state === 'offline' || store.status.state === 'error')) maybeCreateDefault();
  }, 1500);
}

function autoSelect() {
  const nb = store.children(null, 'notebook')[0];
  const sec = nb && store.children(nb.id, 'section')[0];
  if (!sec) return;
  ui.open.add(nb.id);
  openSection(sec.id);
}

function reloadIfIdle() {
  const p = rec(editingId);
  if (!p) return;
  const active = document.activeElement;
  // Nur beim Schreiben in einem Textfeld warten; der Titel wird mit übernommen
  const editing = active && editor.host.contains(active) && active.isContentEditable;
  if ((p.lv || 0) === loaded.lv) { ui.pendingReload = false; return; }
  if (editing || editor.gesture || saveTimer) { ui.pendingReload = true; return; }
  ui.pendingReload = false;
  const titleFocus = active === editor.titleEl;
  const sel = titleFocus ? [editor.titleEl.selectionStart, editor.titleEl.selectionEnd] : null;
  loadEditor(p, true);
  if (titleFocus) { editor.titleEl.focus(); try { editor.titleEl.setSelectionRange(sel[0], sel[1]); } catch (_) { /* egal */ } }
}

function onKey(e) {
  const t = e.target;
  const typing = t && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName));
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key.toLowerCase() === 'n') { e.preventDefault(); addPage(e.shiftKey); return; }
  if (typing) {
    if (e.key === 'Escape') t.blur();
    return;
  }
  if (document.querySelector('dialog[open]')) return;
  if (mod && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) editor.redo(); else editor.undo(); return; }
  if (mod && e.key.toLowerCase() === 'y') { e.preventDefault(); editor.redo(); return; }
  if (mod && (e.key === 'Home' || e.key === 'End')) { e.preventDefault(); editor.goTo(e.key === 'Home' ? 'up' : 'down'); return; }
  if ((e.key === 'Delete' || e.key === 'Backspace') && editor.hasSelection()) { e.preventDefault(); editor.deleteSelection(); return; }
  if (!mod && e.key.toLowerCase() === 'm') { setTool('hand'); return; }
  if (e.key === 'Escape') { editor.clearSelection(); closeMenu(); closePenPop(); return; }
  if (mod) return;
  const k = { v: 'select', t: 'text', p: 'pen', h: 'hl', e: 'eraser' }[e.key.toLowerCase()];
  if (k) setTool(k);
}

main();

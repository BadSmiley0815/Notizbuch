// Seiten-Editor: freie Leinwand mit Textfeldern, Bildern, Dateien und Freihand-Tinte.
import { icon } from './icons.js';
import { getStroke } from './freehand.mjs';
import { newId } from './store.js';
import { plainText } from './merge.js';

const SVGNS = 'http://www.w3.org/2000/svg';
const MIN_W = 1400;
const MIN_H = 1800;
// Stiftdruck -> Breite: aus / normal / stark (perfect-freehand „thinning“)
export const PRESSURE = { off: 0, normal: 0.6, strong: 0.85 };
const ALLOWED_TAGS = new Set(['B', 'STRONG', 'I', 'EM', 'U', 'S', 'STRIKE', 'BR', 'P', 'DIV', 'UL', 'OL', 'LI', 'H1', 'H2', 'H3', 'A', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'SPAN', 'SUB', 'SUP', 'CODE', 'PRE', 'BLOCKQUOTE']);

function avg(a, b) { return (a + b) / 2; }
function pathFromOutline(points) {
  const len = points.length;
  if (len < 4) return '';
  let a = points[0], b = points[1];
  const c = points[2];
  let d = `M${a[0].toFixed(2)},${a[1].toFixed(2)} Q${b[0].toFixed(2)},${b[1].toFixed(2)} ${avg(b[0], c[0]).toFixed(2)},${avg(b[1], c[1]).toFixed(2)} T`;
  for (let i = 2, max = len - 1; i < max; i++) {
    a = points[i]; b = points[i + 1];
    d += `${avg(a[0], b[0]).toFixed(2)},${avg(a[1], b[1]).toFixed(2)} `;
  }
  return d + 'Z';
}

function strokeOptions(s, last = true) {
  if (s.tool === 'hl') {
    return { size: s.size, thinning: 0, smoothing: 0.6, streamline: 0.5, simulatePressure: false, last,
      start: { cap: false }, end: { cap: false } };
  }
  // th = wie stark der Stiftdruck die Breite ändert (0 = gleichmäßig); ältere Striche ohne th wie bisher
  const th = typeof s.th === 'number' ? s.th : (s.real ? 0.6 : 0.5);
  return { size: s.size, thinning: th, smoothing: 0.5, streamline: s.real ? 0.35 : 0.5,
    simulatePressure: !s.real && th > 0, last };
}

// Mittellinie eines Strichs (für gestrichelte/gepunktete Linien)
function centerLine(pts) {
  if (!pts.length) return '';
  const f = n => n.toFixed(1);
  let d = `M${f(pts[0][0])},${f(pts[0][1])}`;
  if (pts.length === 1) return d + `l0.1,0.1`;
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i], b = pts[i + 1];
    d += ` Q${f(a[0])},${f(a[1])} ${f(avg(a[0], b[0]))},${f(avg(a[1], b[1]))}`;
  }
  const z = pts[pts.length - 1];
  return d + ` L${f(z[0])},${f(z[1])}`;
}

// Strich in ein SVG-Pfad-Element zeichnen: durchgezogen als gefüllte Kontur (mit Druck),
// gestrichelt/gepunktet als Linie mit Strichmuster
export function paintStroke(el, s, last = true) {
  if (s.st === 'dash' || s.st === 'dot') {
    const w = Math.max(0.8, s.size * 0.62);
    el.setAttribute('d', centerLine(s.pts));
    el.setAttribute('fill', 'none');
    el.setAttribute('stroke', s.color);
    el.setAttribute('stroke-width', w.toFixed(2));
    el.setAttribute('stroke-linecap', 'round');
    el.setAttribute('stroke-linejoin', 'round');
    el.setAttribute('stroke-dasharray', s.st === 'dash' ? `${(w * 3.2).toFixed(1)} ${(w * 2.4).toFixed(1)}` : `0.01 ${(w * 2.2).toFixed(1)}`);
  } else {
    el.setAttribute('d', pathFromOutline(getStroke(s.pts, strokeOptions(s, last))));
    el.setAttribute('fill', s.color);
    ['stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray'].forEach(a => el.removeAttribute(a));
  }
}

function strokeBox(s) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const p of s.pts) { if (p[0] < x0) x0 = p[0]; if (p[1] < y0) y0 = p[1]; if (p[0] > x1) x1 = p[0]; if (p[1] > y1) y1 = p[1]; }
  const m = s.size;
  return { x0: x0 - m, y0: y0 - m, x1: x1 + m, y1: y1 + m };
}

function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const l2 = dx * dx + dy * dy;
  let t = l2 ? ((px - ax) * dx + (py - ay) * dy) / l2 : 0;
  t = Math.max(0, Math.min(1, t));
  const x = ax + t * dx - px, y = ay + t * dy - py;
  return Math.sqrt(x * x + y * y);
}

// Erledigte Aufgaben ans Ende des Textfelds, gruppiert unter „Erledigt am TT.MM.JJJJ“ (neueste zuerst)
export function doneDay(at) {
  const d = new Date(Number(at) || 0);
  return Number(at) ? d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' }) : '';
}
export function organizeDone(tx) {
  const kids = [...tx.childNodes];
  const done = kids.filter(n => n.nodeType === 1 && n.classList.contains('todo') && n.classList.contains('done'));
  kids.filter(n => n.nodeType === 1 && n.classList.contains('done-head')).forEach(n => n.remove());
  if (!done.length) return;
  done.sort((a, b) => (Number(b.dataset.at) || 0) - (Number(a.dataset.at) || 0));
  let day = null;
  for (const n of done) {
    const d = doneDay(n.dataset.at);
    if (d !== day) {
      day = d;
      const h = document.createElement('div');
      h.className = 'done-head';
      h.setAttribute('contenteditable', 'false');
      h.textContent = d ? 'Erledigt am ' + d : 'Erledigt';
      tx.appendChild(h);
    }
    tx.appendChild(n);
  }
}
function doneState(tx) {
  let done = 0, open = 0, other = 0;
  for (const n of tx.childNodes) {
    if (n.nodeType === 3) { if (n.textContent.trim()) other++; continue; }
    if (n.nodeType !== 1 || n.classList.contains('done-head')) continue;
    const text = n.textContent.trim();
    if (n.classList.contains('todo')) { if (n.classList.contains('done')) done++; else if (text) open++; }
    else if (text || n.querySelector('img,table')) other++;
  }
  return { done, allDone: done > 0 && !open && !other };
}

// Aufgaben aus älteren Versionen („☐ Text“ / „☑ Text“ als Zeichen) -> echte Aufgabenzeilen
export function upgradeTodos(html) {
  if (!/[☐☑]/.test(html)) return html;
  return html.replace(/<div>\s*([☐☑])\s?/g, (m, c) => c === '☑' ? '<div class="todo done">' : '<div class="todo">');
}

export function sanitizeHTML(html) {
  const doc = new DOMParser().parseFromString('<body>' + html + '</body>', 'text/html');
  const walk = (node) => {
    [...node.childNodes].forEach(ch => {
      if (ch.nodeType === 1) {
        if (['SCRIPT', 'STYLE', 'META', 'LINK', 'IFRAME', 'OBJECT', 'TITLE'].includes(ch.tagName)) { ch.remove(); return; }
        walk(ch);
        if (!ALLOWED_TAGS.has(ch.tagName)) {
          ch.replaceWith(...ch.childNodes);
          return;
        }
        const href = ch.tagName === 'A' ? ch.getAttribute('href') : null;
        const todo = ch.tagName === 'DIV' && ch.classList.contains('todo') ? (ch.classList.contains('done') ? 'todo done' : 'todo') : null;
        const head = ch.tagName === 'DIV' && ch.classList.contains('done-head');
        // Konfliktblöcke aus dem Zusammenführen (merge.js) behalten
        const cf = ch.tagName === 'DIV' && ch.classList.contains('cf');
        const cg = cf && /^\d{1,6}$/.test(ch.dataset.cg || '') ? ch.dataset.cg : null;
        const who = cf && /^[^<>"&]{1,64}$/.test(ch.dataset.who || '') ? ch.dataset.who : null;
        const keep = ch.tagName === 'SPAN' && ch.classList.contains('cf-keep');
        const by = todo && /^[^<>"&]{1,64}$/.test(ch.dataset.by || '') ? ch.dataset.by : null;
        const at = todo && /^\d{10,14}$/.test(ch.dataset.at || '') ? ch.dataset.at : null;
        [...ch.attributes].forEach(a => ch.removeAttribute(a.name));
        if (todo) { ch.className = todo; if (by) ch.dataset.by = by; if (at) ch.dataset.at = at; }   // Aufgabenzeilen behalten
        if (head) { ch.className = 'done-head'; ch.setAttribute('contenteditable', 'false'); }
        if (cf) { ch.className = 'cf'; if (cg) ch.dataset.cg = cg; if (who) ch.dataset.who = who; }
        if (keep) { ch.className = 'cf-keep'; ch.setAttribute('contenteditable', 'false'); ch.title = 'Diese Fassung behalten'; }
        if (href && /^(https?:|mailto:)/i.test(href)) { ch.setAttribute('href', href); ch.setAttribute('target', '_blank'); ch.setAttribute('rel', 'noopener'); }
      } else if (ch.nodeType !== 3) {
        ch.remove();
      }
    });
  };
  walk(doc.body);
  return doc.body.innerHTML;
}

function escapeHTML(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtSize(n) {
  if (!n && n !== 0) return '';
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}

// ---------------------------------------------------------------- Fälligkeit
// Heutiges Datum als JJJJ-MM-TT (lokale Zeit)
export function todayStr(d = new Date()) {
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
// Zustand eines Textfelds mit Fälligkeit: null | 'done' (alle Aufgaben abgehakt) | 'over' | 'today' | 'future'
export function dueState(it, today = todayStr()) {
  if (!it || it.type !== 'text' || !it.due || !/^\d{4}-\d{2}-\d{2}$/.test(it.due)) return null;
  const all = (String(it.html || '').match(/class="todo(?: done)?"/g) || []);
  if (all.length && all.every(c => c.includes('done'))) return 'done';
  return it.due < today ? 'over' : it.due === today ? 'today' : 'future';
}
// Ist auf der Seite etwas fällig (heute oder überfällig)?
export function pageDue(data, today = todayStr()) {
  return !!(data && Array.isArray(data.items) && data.items.some(it => { const st = dueState(it, today); return st === 'over' || st === 'today'; }));
}
export function fmtDue(d) {
  const [y, m, dd] = d.split('-').map(Number);
  return new Date(y, m - 1, dd).toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric' });
}

export class Editor {
  constructor(host, cb) {
    this.host = host;
    this.cb = cb; // { onChange(data), fileURL(id), saveFile(blob,name), onTitle(title), onUndoState() }
    this.zoom = 1;
    this.tool = 'pen';
    this.inkTool = 'pen';
    this.color = '#1c1c1e';
    this.hlColor = '#ffe14d';
    this.size = 2.5;
    this.lineStyle = 'solid';
    this.pressure = 'strong';
    this.fingerDraw = false;
    // Handballenerkennung: Berührungen, die beim Schreiben mit dem Stift als Hand gelten
    this.palms = new Set();
    this.penActive = 0;      // Anzahl aufgesetzter Stifte
    this.penLastUp = 0;      // Zeitpunkt, an dem der Stift zuletzt abgehoben wurde
    this.data = null;
    this.undoStack = [];
    this.redoStack = [];
    this.sel = { strokes: new Set(), items: new Set() };
    this.gesture = null;
    this.touches = new Map();
    this.build();
  }

  // ---------------------------------------------------------------- Aufbau
  build() {
    this.host.innerHTML = '';
    this.scroll = document.createElement('div');
    this.scroll.className = 'page-scroll';
    this.sizer = document.createElement('div');
    this.sizer.className = 'page-sizer';
    this.sheet = document.createElement('div');
    this.sheet.className = 'sheet bg-lines';
    this.sheet.innerHTML = `
      <div class="page-head">
        <input class="page-title" placeholder="Seitentitel" spellcheck="true" />
        <div class="page-date"></div>
      </div>
      <div class="bg-items"></div>
      <div class="items"></div>
      <div class="stroke-authors"></div>
      <svg class="ink" xmlns="${SVGNS}"><g class="strokes"></g><path class="live"></path><rect class="lasso" visible="false"></rect></svg>
      <div class="selbox" hidden><button class="sel-ask" title="Frag Claude" aria-label="Frag Claude">${icon('ask')}</button><button class="sel-del" title="Auswahl löschen" aria-label="Auswahl löschen">✕</button><i class="sel-rs" data-c="nw"></i><i class="sel-rs" data-c="ne"></i><i class="sel-rs" data-c="sw"></i><i class="sel-rs" data-c="se"></i></div>`;
    this.sizer.appendChild(this.sheet);
    this.scroll.appendChild(this.sizer);
    this.host.appendChild(this.scroll);

    // Schnell-Navigation: Anfang / Ende / links / rechts des Inhalts
    this.nav = document.createElement('div');
    this.nav.className = 'page-nav';
    this.nav.innerHTML = '<button data-go="up" title="Zum Anfang (Strg+Pos1)">↑</button><button data-go="left" title="Zum linken Rand">←</button>'
      + '<button data-go="right" title="Zum rechten Rand">→</button><button data-go="down" title="Zum Ende (Strg+Ende) – lange drücken: neues Textfeld am Ende">↓</button>';
    this.host.appendChild(this.nav);
    this.nav.querySelectorAll('button').forEach(b => {
      let t = null, long = false;
      b.addEventListener('pointerdown', e => {
        e.preventDefault();
        long = false;
        if (b.dataset.go === 'down') t = setTimeout(() => { long = true; this.newTextAtEnd(); }, 550);
      });
      const stop = () => { clearTimeout(t); t = null; };
      b.addEventListener('pointerup', stop); b.addEventListener('pointerleave', stop); b.addEventListener('pointercancel', stop);
      b.addEventListener('click', e => { e.preventDefault(); if (!long) this.goTo(b.dataset.go); long = false; });
      b.addEventListener('contextmenu', e => e.preventDefault());
    });
    this.scroll.addEventListener('scroll', () => this.navSoon(), { passive: true });
    window.addEventListener('resize', () => this.navSoon());

    this.titleEl = this.sheet.querySelector('.page-title');
    this.dateEl = this.sheet.querySelector('.page-date');
    this.itemsEl = this.sheet.querySelector('.items');
    this.svg = this.sheet.querySelector('svg.ink');
    this.gStrokes = this.svg.querySelector('.strokes');
    this.livePath = this.svg.querySelector('.live');
    this.lassoEl = this.svg.querySelector('.lasso');
    this.selBox = this.sheet.querySelector('.selbox');
    this.authorsEl = this.sheet.querySelector('.stroke-authors');
    this.bgEl = this.sheet.querySelector('.bg-items');

    this.titleEl.addEventListener('input', () => {
      this.data.title = this.titleEl.value;
      this.data.titleT = this.cb.now();
      this.cb.onTitle && this.cb.onTitle(this.data.title);
      this.changed();
    });
    this.titleEl.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); this.titleEl.blur(); }
    });

    // iPad/Safari: aufgelegte Hand löst sonst Textmarkierung, Lupe und Kontextmenü aus
    this.scroll.addEventListener('touchstart', e => {
      if ([...e.changedTouches].some(t => this.isPalmTouch(t))) e.preventDefault();
    }, { passive: false });
    this.sheet.addEventListener('pointerdown', e => this.onDown(e));
    this.sheet.addEventListener('pointermove', e => this.onMove(e));
    this.sheet.addEventListener('pointerup', e => this.onUp(e));
    this.sheet.addEventListener('pointercancel', e => this.onUp(e, true));
    this.sheet.addEventListener('contextmenu', e => this.onContextMenu(e));
    this.selBox.querySelector('.sel-del').addEventListener('pointerdown', e => { e.stopPropagation(); e.preventDefault(); this.deleteSelection(); });
    // Eck-Griffe am Rahmen: markiertes Bild größer/kleiner ziehen (Seitenverhältnis bleibt)
    this.selBox.querySelectorAll('.sel-rs').forEach(h => h.addEventListener('pointerdown', e => {
      e.stopPropagation(); e.preventDefault();       // nie als Verschieben der Auswahl werten
      const it = this.selectedImage();
      if (!it || this.isLocked()) return;
      this.startItemDrag(e, it, 'scale-' + h.dataset.c, true);   // auch mit dem Hand-Werkzeug
    }));
    this.selBox.querySelector('.sel-ask').addEventListener('pointerdown', e => {
      e.stopPropagation(); e.preventDefault();
      if (this.cb.onAsk) this.cb.onAsk(this.selectionInfo());
    });

    this.scroll.addEventListener('wheel', e => {
      if (e.ctrlKey) { e.preventDefault(); this.setZoom(this.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1), e.clientX, e.clientY); }
    }, { passive: false });

    this.sheet.addEventListener('paste', e => this.onPaste(e));
    this.sheet.addEventListener('dragover', e => { e.preventDefault(); });
    this.sheet.addEventListener('drop', e => this.onDrop(e));
    this.resizeObs = new ResizeObserver(() => this.layout());
    this.resizeObs.observe(this.scroll);
  }


  capture(id) { try { this.sheet.setPointerCapture(id); } catch (_) { /* Zeiger nicht mehr aktiv */ } }

  // ---------------------------------------------------------------- Autor-Stempel
  // au = angelegt von, mu = zuletzt geändert von, us = alle Bearbeiter, t = Zeit der letzten Änderung
  stampNew(el) {
    const me = this.cb.me();
    el.au = me; el.mu = me; el.us = me ? [me] : []; el.t = this.cb.now();
    el.ct = el.t;                                   // Einfügedatum (bleibt, auch wenn später geändert wird)
    return el;
  }
  stamp(el) {
    const me = this.cb.me();
    el.mu = me; el.t = this.cb.now();
    if (!el.au) el.au = me;
    el.us = el.us || (el.au ? [el.au] : []);
    if (me && !el.us.includes(me)) el.us.push(me);
    if (this.data.gone && this.data.gone[el.id]) delete this.data.gone[el.id];
    const dom = this.itemEls && this.itemEls.get(el.id);
    if (dom) this.renderWho(el, dom);
    return el;
  }
  tomb(id) {
    this.data.gone = this.data.gone || {};
    this.data.gone[id] = { t: this.cb.now(), u: this.cb.me() };
  }
  // Neuen Zustand (Rückgängig, Verlauf) übernehmen und Unterschiede korrekt stempeln
  applyState(next) {
    const before = new Map([...this.data.items, ...this.data.strokes].map(e => [e.id, JSON.stringify(e)]));
    const after = new Set();
    for (const e of [...next.items, ...next.strokes]) {
      after.add(e.id);
      if (before.get(e.id) !== JSON.stringify(e)) this.stamp(e);
    }
    before.forEach((_, id) => { if (!after.has(id)) this.tomb(id); });
    this.data.items = next.items; this.data.strokes = next.strokes;
    if (next.bg && next.bg !== this.data.bg) { this.data.bg = next.bg; this.data.bgT = this.cb.now(); }
    if (next.title !== undefined && next.title !== this.data.title) {
      this.data.title = next.title; this.data.titleT = this.cb.now(); this.titleEl.value = next.title;
      this.cb.onTitle && this.cb.onTitle(next.title);
    }
  }

  // ---------------------------------------------------------------- Initialen
  setShowAuthors(on) {
    this.showAuthors = on;
    this.sheet.classList.toggle('no-authors', !on);
  }
  renderWho(it, el) {
    let w = el.querySelector(':scope > .who');
    const us = (it.us && it.us.length ? it.us : (it.au ? [it.au] : []));
    if (!us.length) { if (w) w.remove(); return; }
    if (!w) { w = document.createElement('span'); w.className = 'who'; w.contentEditable = 'false'; el.appendChild(w); }
    w.innerHTML = '';
    us.forEach(u => {
      const b = document.createElement('b');
      b.textContent = this.cb.initials(u);
      b.style.color = this.cb.color(u);
      w.appendChild(b);
    });
    const fmt = t => new Date(t).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    // Textfelder: Einfügedatum sichtbar neben den Kürzeln
    if (it.type === 'text' && it.ct) {
      const d = document.createElement('span');
      d.className = 'who-date';
      d.textContent = new Date(it.ct).toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
      w.appendChild(d);
    }
    w.title = (it.ct ? 'Eingefügt am ' + fmt(it.ct) + ' von ' : 'Erstellt von ') + (it.au || '?')
      + (it.t && it.t !== it.ct ? '\nZuletzt geändert ' + (it.mu && it.mu !== it.au ? 'von ' + it.mu + ' ' : '') + 'am ' + fmt(it.t) : '');
  }
  // Striche einer Person, die kurz nacheinander und nahe beieinander entstanden sind, bekommen ein gemeinsames Kürzel
  renderStrokeAuthors() {
    if (!this.authorsEl) return;
    this.authorsEl.innerHTML = '';
    const list = this.data.strokes.filter(s => s.au).slice().sort((a, b) => (a.t || 0) - (b.t || 0));
    const groups = [];
    for (const s of list) {
      const b = this.boxes.get(s.id);
      if (!b) continue;
      let g = null;
      for (let i = groups.length - 1; i >= 0; i--) {
        const c = groups[i];
        if (c.au !== s.au) continue;
        const near = b.x0 < c.x1 + 220 && b.x1 > c.x0 - 220 && b.y0 < c.y1 + 120 && b.y1 > c.y0 - 120;
        if (near && Math.abs((s.t || 0) - c.last) < 180000) { g = c; break; }
      }
      if (!g) { g = { au: s.au, x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, last: s.t || 0, first: s.t || 0 }; groups.push(g); }
      g.x0 = Math.min(g.x0, b.x0); g.y0 = Math.min(g.y0, b.y0); g.x1 = Math.max(g.x1, b.x1); g.y1 = Math.max(g.y1, b.y1);
      g.last = Math.max(g.last, s.t || 0);
    }
    for (const g of groups) {
      const w = document.createElement('span');
      w.className = 'who stroke-who';
      w.textContent = this.cb.initials(g.au);
      w.style.color = this.cb.color(g.au);
      w.style.left = Math.round(g.x1 + 2) + 'px';
      w.style.top = Math.round(g.y1 - 12) + 'px';
      w.title = g.au + (g.last ? ' – ' + new Date(g.last).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '');
      this.authorsEl.appendChild(w);
    }
  }
  refreshAuthors() {
    this.itemEls.forEach((dom, id) => { const it = this.data.items.find(i => i.id === id); if (it) this.renderWho(it, dom); });
    this.renderStrokeAuthors();
  }
  strokeAuthorsSoon() { clearTimeout(this._saT); this._saT = setTimeout(() => this.renderStrokeAuthors(), 120); }

  // Konflikt im Textfeld auflösen: gewählte Fassung behalten, die andere entfernen
  resolveConflict(btn, it, tx) {
    const box = btn.closest('.cf');
    if (!box) return;
    this.pushUndo();
    const g = box.dataset.cg;
    tx.querySelectorAll('.cf').forEach(o => { if (o !== box && o.dataset.cg === g) o.remove(); });
    btn.remove();
    box.replaceWith(...box.childNodes);
    it.html = tx.innerHTML;
    this.stamp(it);
    this.changed();
    this.layoutSoon();
  }

  destroy() { this.resizeObs.disconnect(); this.host.innerHTML = ''; }

  // ---------------------------------------------------------------- Laden
  load(data, { keepScroll = false } = {}) {
    const sx = this.scroll.scrollLeft, sy = this.scroll.scrollTop;
    this.data = data;
    data.items = data.items || [];
    data.strokes = data.strokes || [];
    data.bg = data.bg || 'lines';
    this.undoStack = []; this.redoStack = [];
    this.clearSelection();
    this.titleEl.value = data.title || '';
    const d = new Date(data.created || Date.now());
    this.dateEl.textContent = d.toLocaleDateString('de-DE', { weekday: 'long', day: '2-digit', month: 'long', year: 'numeric' }) + '  ' + d.toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
    this.renderAll();
    this.setBg(data.bg, false);
    this.applyLock();
    this.renderRefs();
    this.clampTop();
    if (keepScroll) { this.scroll.scrollLeft = sx; this.scroll.scrollTop = sy; }
    else { this.scroll.scrollLeft = 0; this.scroll.scrollTop = 0; }
    this.cb.onUndoState && this.cb.onUndoState();
  }

  renderAll() {
    this.itemsEl.innerHTML = '';
    this.bgEl.innerHTML = '';
    this.gStrokes.innerHTML = '';
    this.strokeEls = new Map();
    this.itemEls = new Map();
    this.boxes = new Map();
    for (const it of this.data.items) this.renderItem(it);
    for (const s of this.data.strokes) this.renderStroke(s);
    this.layout();
    this.renderStrokeAuthors();
  }

  renderStroke(s) {
    const p = document.createElementNS(SVGNS, 'path');
    paintStroke(p, s);
    if (s.tool === 'hl') p.setAttribute('class', 'hl');
    p.dataset.id = s.id;
    this.gStrokes.appendChild(p);
    this.strokeEls.set(s.id, p);
    this.boxes.set(s.id, strokeBox(s));
  }

  renderItem(it) {
    const el = document.createElement('div');
    el.className = 'item ' + it.type + (it.bg ? ' is-bg' : '');
    el.dataset.id = it.id;
    el.style.left = it.x + 'px';
    el.style.top = it.y + 'px';
    if (it.type === 'text') {
      el.style.width = (it.w || 400) + 'px';
      el.innerHTML = '<div class="grip" title="Verschieben"></div><div class="tx-tools"><button class="tt-more" title="Mehr">⋯</button><button class="tt-del" title="Textfeld löschen">✕</button></div><div class="tx" contenteditable="true" spellcheck="true"></div><div class="rs" title="Breite ändern"></div>';
      const tx = el.querySelector('.tx');
      tx.innerHTML = sanitizeHTML(upgradeTodos(it.html || ''));   // nie ungefiltert anzeigen (Inhalte anderer Benutzer)
      if (this.isLocked()) tx.contentEditable = 'false';
      tx.addEventListener('input', () => { it.html = tx.innerHTML; this.stamp(it); this.pushBelow(it, el); this.changed(); this.layoutSoon(); this.updateDoneChip(it, el); });
      requestAnimationFrame(() => { el._h = el.offsetHeight; if (it.fit) this.fitNew(it, el); });
      const tools = el.querySelector('.tx-tools');
      tools.addEventListener('pointerdown', e => { e.stopPropagation(); e.preventDefault(); });
      tools.querySelector('.tt-del').addEventListener('click', e => { e.stopPropagation(); this.deleteItem(it.id); });
      tools.querySelector('.tt-more').addEventListener('click', e => {
        e.stopPropagation();
        const r = e.currentTarget.getBoundingClientRect();
        this.cb.onTextMenu && this.cb.onTextMenu(it, r.left, r.bottom + 4);
      });
      el.querySelector('.grip').addEventListener('contextmenu', e => { e.preventDefault(); e.stopPropagation(); this.cb.onTextMenu && this.cb.onTextMenu(it, e.clientX, e.clientY); });
      tx.addEventListener('mousedown', e => { if (e.target.closest('.cf-keep')) e.preventDefault(); });
      tx.addEventListener('click', e => { const b = e.target.closest('.cf-keep'); if (b) { e.preventDefault(); this.resolveConflict(b, it, tx); } });
      tx.addEventListener('blur', () => this.textBlur(it, el));
      tx.addEventListener('focus', () => { this.activeText = tx; this.clearSelection(); });
      tx.addEventListener('paste', e => this.onTextPaste(e, tx));
      tx.addEventListener('keydown', e => this.onTextKey(e, tx, it));
      const grip = el.querySelector('.grip');
      grip.addEventListener('pointerdown', e => this.startItemDrag(e, it, 'move'));
      // als „antippbar“ kennzeichnen, damit Chrome/Android die Berührung nicht ins Textfeld verschiebt
      grip.setAttribute('role', 'button');
      grip.addEventListener('click', e => e.stopPropagation());
      const rs = el.querySelector('.rs');
      rs.addEventListener('pointerdown', e => this.startItemDrag(e, it, 'width'));
      rs.setAttribute('role', 'button');
      rs.addEventListener('click', e => e.stopPropagation());
      this.updateDoneChip(it, el);
    } else if (it.type === 'image') {
      el.style.width = it.w + 'px';
      el.style.height = it.h + 'px';
      el.innerHTML = '<img alt="" draggable="false"><div class="rs corner" title="Größe ändern"></div>';
      if (it.cap) {                                   // Überschrift: gehört zum Bild und zieht beim Verschieben mit
        const c = document.createElement('div');
        c.className = 'img-cap';
        c.textContent = it.cap;
        c.title = 'Doppelklick: Überschrift ändern';
        c.addEventListener('dblclick', e => { e.stopPropagation(); this.cb.onCaption && this.cb.onCaption(it); });
        el.appendChild(c);
      }
      if (it.fit) requestAnimationFrame(() => this.fitNew(it, el));
      const img = el.querySelector('img');
      this.cb.fileURL(it.file).then(u => { if (u) img.src = u; else el.classList.add('missing'); });
      el.querySelector('.rs').addEventListener('pointerdown', e => this.startItemDrag(e, it, 'scale'));
    } else if (it.type === 'file') {
      if (it.fit) requestAnimationFrame(() => this.fitNew(it, el));
      el.innerHTML = `<div class="fileicon">📎</div><div class="fileinfo"><div class="fname"></div><div class="fsize"></div></div>`;
      el.querySelector('.fname').textContent = it.name || 'Datei';
      el.querySelector('.fsize').textContent = fmtSize(it.size);
      el.addEventListener('dblclick', () => this.openFile(it));
    }
    this.renderWho(it, el);
    (it.bg ? this.bgEl : this.itemsEl).appendChild(el);
    this.itemEls.set(it.id, el);
    return el;
  }

  async openFile(it) {
    const u = await this.cb.fileURL(it.file);
    if (!u) { alert('Datei ist offline noch nicht verfügbar.'); return; }
    const a = document.createElement('a');
    a.href = u; a.download = it.name || 'datei'; a.target = '_blank';
    document.body.appendChild(a); a.click(); a.remove();
  }

  // ---------------------------------------------------------------- Layout / Zoom
  layoutSoon() { cancelAnimationFrame(this._lf); this._lf = requestAnimationFrame(() => this.layout()); }

  layout() {
    if (!this.data) return;
    let mx = 0, my = 0;
    this.boxes.forEach(b => { if (b.x1 > mx) mx = b.x1; if (b.y1 > my) my = b.y1; });
    this.itemEls.forEach(el => {
      const r = el.offsetLeft + el.offsetWidth, b = el.offsetTop + el.offsetHeight;
      if (r > mx) mx = r; if (b > my) my = b;
    });
    const vw = this.scroll.clientWidth / this.zoom, vh = this.scroll.clientHeight / this.zoom;
    const w = Math.ceil(Math.max(MIN_W, vw, mx + 500));
    const h = Math.ceil(Math.max(MIN_H, vh, my + 800));
    this.W = w; this.H = h;
    this.sheet.style.width = w + 'px';
    this.sheet.style.height = h + 'px';
    this.sheet.style.transform = `scale(${this.zoom})`;
    this.svg.setAttribute('width', w);
    this.svg.setAttribute('height', h);
    this.svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
    this.sizer.style.width = (w * this.zoom) + 'px';
    this.sizer.style.height = (h * this.zoom) + 'px';
    this.navSoon();
  }

  // Ränder des Inhalts (Textfelder, Bilder, Dateien, Handschrift, Ausdrucke) in Seitenkoordinaten
  contentBounds() {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    this.boxes.forEach(b => { x0 = Math.min(x0, b.x0); y0 = Math.min(y0, b.y0); x1 = Math.max(x1, b.x1); y1 = Math.max(y1, b.y1); });
    this.itemEls.forEach(el => {
      if (!el.isConnected) return;
      x0 = Math.min(x0, el.offsetLeft); y0 = Math.min(y0, el.offsetTop);
      x1 = Math.max(x1, el.offsetLeft + el.offsetWidth); y1 = Math.max(y1, el.offsetTop + el.offsetHeight);
    });
    return x1 < 0 ? null : { x0, y0, x1, y1 };
  }

  navSoon() {
    if (this._navRaf) return;
    this._navRaf = requestAnimationFrame(() => { this._navRaf = null; this.updateNav(); });
  }

  updateNav() {
    if (!this.nav) return;
    const b = this.data && this.contentBounds();
    const z = this.zoom, sc = this.scroll, m = 24;
    const show = {
      up: sc.scrollTop > 60,
      down: !!b && b.y1 * z > sc.scrollTop + sc.clientHeight - m,
      left: !!b && sc.scrollLeft > 10 && b.x0 * z < sc.scrollLeft + m,
      right: !!b && b.x1 * z > sc.scrollLeft + sc.clientWidth - m,
    };
    let any = false;
    this.nav.querySelectorAll('button').forEach(btn => { btn.hidden = !show[btn.dataset.go]; any = any || show[btn.dataset.go]; });
    // langes Drücken auf ↓ geht auch, wenn das Ende schon sichtbar ist – dann bleibt ↓ als „neues Feld am Ende“
    this.nav.classList.toggle('empty', !any);
  }

  goTo(dir) {
    const b = this.contentBounds();
    const z = this.zoom, sc = this.scroll;
    const to = { behavior: 'smooth' };
    if (dir === 'up') to.top = 0;
    else if (dir === 'down') to.top = b ? Math.max(0, b.y1 * z - sc.clientHeight * 0.6) : 0;
    else if (dir === 'left') to.left = b ? Math.max(0, b.x0 * z - 40) : 0;
    else if (dir === 'right') to.left = b ? Math.max(0, b.x1 * z - sc.clientWidth + 60) : 0;
    sc.scrollTo(to);
  }

  // Neues Textfeld unter dem letzten Inhalt (langes Drücken auf ↓)
  newTextAtEnd() {
    if (this.isLocked()) return;
    const b = this.contentBounds();
    const x = 48;
    const y = b ? b.y1 + 40 : 160;
    if (this.tool !== 'text' && this.cb.onSetTool) this.cb.onSetTool('text');   // zum Schreiben auf „Text“ wechseln
    const it = this.createText(x + 4, y + 14);
    const z = this.zoom, sc = this.scroll;
    sc.scrollTo({ top: Math.max(0, it.y * z - sc.clientHeight * 0.4), left: Math.max(0, it.x * z - 40), behavior: 'smooth' });
  }

  setZoom(z, cx, cy) {
    z = Math.max(0.3, Math.min(3, z));
    const r = this.scroll.getBoundingClientRect();
    if (cx === undefined) { cx = r.left + r.width / 2; cy = r.top + r.height / 2; }
    const px = (this.scroll.scrollLeft + cx - r.left) / this.zoom;
    const py = (this.scroll.scrollTop + cy - r.top) / this.zoom;
    this.zoom = z;
    this.layout();
    this.scroll.scrollLeft = px * z - (cx - r.left);
    this.scroll.scrollTop = py * z - (cy - r.top);
    this.cb.onZoom && this.cb.onZoom(z);
  }

  setBg(bg, record = true) {
    this.sheet.classList.remove('bg-lines', 'bg-grid', 'bg-none');
    this.sheet.classList.add('bg-' + bg);
    if (record && this.data.bg !== bg) { this.data.bg = bg; this.data.bgT = this.cb.now(); this.changed(); }
  }

  toSheet(e) {
    const r = this.sheet.getBoundingClientRect();
    return [(e.clientX - r.left) / this.zoom, (e.clientY - r.top) / this.zoom];
  }

  // ---------------------------------------------------------------- Werkzeuge
  viewOnly() { return this.tool === 'hand' || this.isLocked(); }
  isLocked() { return !!(this.data && this.data.locked); }

  // Seite sperren/entsperren (wird synchronisiert)
  setLocked(on) {
    if (!this.data || this.isLocked() === !!on) return;
    if (on) this.data.locked = true; else delete this.data.locked;
    this.data.lockT = this.cb.now();
    this.data.lockBy = this.cb.me();
    this.applyLock();
    this.changed();
  }
  applyLock() {
    const locked = this.isLocked();
    if (locked) {
      if (document.activeElement && this.host.contains(document.activeElement)) document.activeElement.blur();
      this.clearSelection();
    }
    this.sheet.classList.toggle('locked', locked);
    this.titleEl.readOnly = locked;
    this.itemsEl.querySelectorAll('.tx').forEach(tx => { tx.contentEditable = locked ? 'false' : 'true'; });
    this.renderLockChip();
    if (this.data) this.renderRefs();
    this.cb.onLockChange && this.cb.onLockChange(locked);
  }
  // Verweise anderer Programme (z. B. „Kontor: Anlage …“) – öffnen per Klick, × entfernt
  renderRefs() {
    const head = this.sheet.querySelector('.page-head');
    let box = head.querySelector('.ref-chips');
    const refs = (this.data && Array.isArray(this.data.refs) ? this.data.refs : []).filter(r => r && /^https?:\/\//i.test(r.url || ''));
    if (!refs.length) { if (box) box.remove(); return; }
    if (!box) { box = document.createElement('div'); box.className = 'ref-chips'; head.appendChild(box); }
    box.innerHTML = '';
    const APPS = { kontor: 'Kontor' }, KINDS = { anlage: 'Anlage', projekt: 'Projekt' };
    for (const r of refs) {
      const chip = document.createElement('span');
      chip.className = 'ref-chip';
      const a = document.createElement('a');
      a.href = r.url; a.rel = 'noopener noreferrer'; a.target = '_blank';
      a.textContent = (APPS[r.app] || r.app || 'Link') + ': ' + (KINDS[r.kind] ? KINDS[r.kind] + ' ' : '') + (r.label || r.id || '');
      a.title = r.url;
      a.addEventListener('click', e => { e.preventDefault(); this.cb.onOpenRef && this.cb.onOpenRef(r); });
      chip.appendChild(a);
      if (!this.isLocked()) {
        const x = document.createElement('button');
        x.type = 'button'; x.className = 'ref-x'; x.textContent = '×'; x.title = 'Verweis entfernen';
        x.addEventListener('click', e => { e.preventDefault(); this.removeRef(r); });
        chip.appendChild(x);
      }
      box.appendChild(chip);
    }
  }
  removeRef(r) {
    const k = [r.app, r.kind, r.id].join('|');
    this.data.refs = (this.data.refs || []).filter(o => [o.app, o.kind, o.id].join('|') !== k);
    if (!this.data.refs.length) delete this.data.refs;
    this.data.refsGone = Object.assign({}, this.data.refsGone || {}, { [k]: this.cb.now() });
    this.renderRefs();
    this.changed();
  }

  renderLockChip() {
    const head = this.sheet.querySelector('.page-head');
    let chip = head.querySelector('.lock-chip');
    if (!this.isLocked()) { if (chip) chip.remove(); return; }
    if (!chip) {
      chip = document.createElement('button');
      chip.className = 'lock-chip';
      chip.type = 'button';
      chip.addEventListener('click', e => { e.preventDefault(); this.cb.onUnlockRequest && this.cb.onUnlockRequest(); });
      head.insertBefore(chip, head.querySelector('.page-date').nextSibling);
    }
    const by = this.data.lockBy && this.data.lockBy !== this.cb.me() ? ' von ' + this.data.lockBy : '';
    chip.innerHTML = '';
    chip.append('🔒 Seite gesperrt' + by + ' · ');
    const u = document.createElement('u'); u.textContent = 'Entsperren'; chip.appendChild(u);
  }

  setTool(t) {
    this.tool = t;
    if (t === 'pen' || t === 'hl') this.inkTool = t;
    this.sheet.dataset.tool = t;
    if (t !== 'select') this.clearSelection();
  }

  // ---------------------------------------------------------------- Undo
  snapshot() {
    return JSON.stringify({ items: this.data.items, strokes: this.data.strokes, bg: this.data.bg });
  }
  pushUndo() {
    this.undoStack.push(this.snapshot());
    if (this.undoStack.length > 60) this.undoStack.shift();
    this.redoStack = [];
    this.cb.onUndoState && this.cb.onUndoState();
  }
  restore(snap) {
    const s = JSON.parse(snap);
    this.applyState(s);
    this.clearSelection();
    this.renderAll();
    this.setBg(s.bg, false);
    this.changed();
    this.cb.onUndoState && this.cb.onUndoState();
  }
  undo() { if (this.isLocked() || !this.undoStack.length) return; this.redoStack.push(this.snapshot()); this.restore(this.undoStack.pop()); }
  redo() { if (this.isLocked() || !this.redoStack.length) return; this.undoStack.push(this.snapshot()); this.restore(this.redoStack.pop()); }
  canUndo() { return this.undoStack.length > 0; }
  canRedo() { return this.redoStack.length > 0; }

  changed() {
    this.data.text = plainText(this.data);
    this.cb.onChange(this.data);
  }

  extractText() {
    const parts = [];
    this.itemEls.forEach((el, id) => {
      const it = this.data.items.find(i => i.id === id);
      if (!it) return;
      if (it.type === 'text') parts.push(el.querySelector('.tx').innerText);
      else if (it.type === 'file') parts.push(it.name || '');
      else if (it.type === 'image') { if (it.cap) parts.push(it.cap); if (it.ocr) parts.push(it.ocr); }
    });
    return parts.join('\n').slice(0, 20000);
  }

  // ---------------------------------------------------------------- Pointer
  actionFor(e) {
    const k = e.pointerType;
    const eraserEnd = k === 'pen' && (e.button === 5 || (e.buttons & 32));
    if (eraserEnd) return 'erase';
    const map = { pen: 'ink', hl: 'ink', eraser: 'erase', select: 'select', text: 'text' };
    if (k === 'pen') return this.tool === 'text' ? 'ink' : map[this.tool];
    if (k === 'touch') {
      if (this.fingerDraw && ['pen', 'hl', 'eraser', 'select'].includes(this.tool)) return map[this.tool];
      return 'pan';
    }
    return map[this.tool];
  }

  // Gilt eine Berührung als Handballen? Nur wenn mit Stift gearbeitet wird und der Finger nicht zeichnet.
  palmMode() { return this.penSeen && !this.fingerDraw; }
  penRecently() { return this.penActive > 0 || performance.now() - this.penLastUp < 600; }
  isPalmPointer(e) {
    if (e.pointerType !== 'touch' || !this.palmMode()) return false;
    if (this.penRecently()) return true;
    return Math.max(e.width || 0, e.height || 0) > 46;          // große Auflagefläche = Hand
  }
  isPalmTouch(t) {
    if (t.touchType === 'stylus' || !this.palmMode()) return false;
    if (this.penRecently()) return true;
    return Math.max(t.radiusX || 0, t.radiusY || 0) * 2 > 46;
  }
  // Stift setzt auf: laufende Finger-Gesten (Scrollen, Zoomen, langes Drücken) waren die Hand
  rejectTouchesForPen() {
    this.cancelLongPress();
    const g = this.gesture;
    if (g && (g.type === 'pinch' || (g.type === 'pan' && this.touches.has(g.id)))) {
      if (g.type === 'pan') { this.scroll.scrollLeft = g.sl; this.scroll.scrollTop = g.st; }   // Verrutschen rückgängig
      this.gesture = null;
    }
    this.touches.forEach((_, id) => this.palms.add(id));
    this.touches.clear();
  }

  onDown(e) {
    if (!this.data) return;
    if (e.pointerType === 'pen') {
      this.penActive++;
      if (this.palmMode() || this.penSeen) this.rejectTouchesForPen();
    }
    if (this.isPalmPointer(e)) { this.palms.add(e.pointerId); e.preventDefault(); return; }
    if (this.hitTodoBox(e)) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('.selbox') && !e.target.closest('.sel-del, .sel-ask')) {
      // Stift schreibt durch die Auswahl hindurch (außer mit dem Auswahlwerkzeug)
      if (e.pointerType !== 'pen' || this.tool === 'select') return this.startSelectionDrag(e);
      this.clearSelection();
    }
    if (e.pointerType === 'touch') {
      this.touches.set(e.pointerId, [e.clientX, e.clientY]);
      if (this.touches.size === 2) { this.startPinch(); return; }
      if (this.touches.size > 2) return;
    }
    if (e.pointerType === 'pen' && !this.penSeen) { this.penSeen = true; this.cb.onPenSeen && this.cb.onPenSeen(); }
    if (this.viewOnly()) {
      if (e.target.closest('.lock-chip, .presence')) return;          // Knöpfe im Seitenkopf
      if (e.pointerType !== 'mouse' && this.touches.size <= 1) this.startLongPress(e);   // Bild speichern
      e.preventDefault();
      this.gesture = { type: 'pan', id: e.pointerId, x: e.clientX, y: e.clientY, moved: false,
        sl: this.scroll.scrollLeft, st: this.scroll.scrollTop, target: e.target, editable: false, view: true };
      return;
    }
    const action = this.actionFor(e);
    const inTitle = e.target.closest('.page-head');
    const inText = e.target.closest('.item.text .tx');
    const itemEl = e.target.closest('.item');

    // Titel immer normal anklicken; Textfelder mit Maus/Finger bearbeiten (Stift schreibt weiter Tinte)
    if (inTitle && !e.target.closest('.presence')) return;
    if (inText && e.pointerType !== 'pen' && action !== 'erase') return;

    // Langes Drücken (Finger/Stift) öffnet das Menü für Bilder und Dateien
    if (e.pointerType !== 'mouse' && this.touches.size <= 1) this.startLongPress(e);

    // Bilder und Dateien: mit Maus oder Finger verschieben – der Stift schreibt darauf
    const movable = itemEl && !itemEl.classList.contains('text') && !itemEl.classList.contains('is-bg');
    if (movable && e.pointerType !== 'pen' && action !== 'erase') {
      e.preventDefault();
      const it = this.data.items.find(i => i.id === itemEl.dataset.id);
      if (it) {
        this.selectOnly([], [it.id]);
        return this.startSelectionDrag(e);
      }
    }

    if (action === 'ink') {
      e.preventDefault();
      if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
      return this.startInk(e);
    }
    if (action === 'erase') { e.preventDefault(); return this.startErase(e); }

    if (action === 'pan') {
      // Antippen von Text/Titel soll weiterhin den Cursor setzen
      this.gesture = { type: 'pan', id: e.pointerId, x: e.clientX, y: e.clientY, moved: false,
        sl: this.scroll.scrollLeft, st: this.scroll.scrollTop, target: e.target, editable: !!(inText || inTitle) };
      return;
    }

    if (inTitle || inText) return; // normales Editieren
    if (itemEl && (itemEl.classList.contains('image') || itemEl.classList.contains('file'))) {
      e.preventDefault();
      const it = this.data.items.find(i => i.id === itemEl.dataset.id);
      this.selectOnly([], [it.id]);
      return this.startSelectionDrag(e);
    }
    if (itemEl) return;

    if (action === 'select') { e.preventDefault(); return this.startLasso(e); }
    if (action === 'text') {
      e.preventDefault();
      this.gesture = { type: 'tap-text', id: e.pointerId, x: e.clientX, y: e.clientY, pt: this.toSheet(e) };
      this.capture(e.pointerId);
    }
  }

  onMove(e) {
    if (this.palms.has(e.pointerId)) return;
    if (this._todoTap && this._todoTap.id === e.pointerId) {
      if (Math.hypot(e.clientX - this._todoTap.x, e.clientY - this._todoTap.y) > 10) { clearTimeout(this._todoTap.timer); this._todoTap = null; }
      return;
    }
    if (!this.gesture) this.todoHover(e);
    if (this._lp && this._lp.id === e.pointerId && Math.hypot(e.clientX - this._lp.x, e.clientY - this._lp.y) > 8) this.cancelLongPress();
    if (e.pointerType === 'touch' && this.touches.has(e.pointerId)) {
      this.touches.set(e.pointerId, [e.clientX, e.clientY]);
      if (this.gesture && this.gesture.type === 'pinch') return this.movePinch();
    }
    const g = this.gesture;
    if (!g || g.id !== e.pointerId) return;
    if (g.type === 'ink') return this.moveInk(e);
    if (g.type === 'erase') return this.moveErase(e);
    if (g.type === 'lasso') return this.moveLasso(e);
    if (g.type === 'seldrag') return this.moveSelectionDrag(e);
    if (g.type === 'itemdrag') return this.moveItemDrag(e);
    if (g.type === 'pan') {
      const dx = e.clientX - g.x, dy = e.clientY - g.y;
      if (!g.moved && Math.hypot(dx, dy) > 6) { g.moved = true; this.capture(e.pointerId); }
      if (g.moved) { this.scroll.scrollLeft = g.sl - dx; this.scroll.scrollTop = g.st - dy; }
    }
  }

  // ---- Bilder/Dateien: Menü, Hintergrund, Löschen
  itemAt(clientX, clientY, { includeBg = true } = {}) {
    const r = this.sheet.getBoundingClientRect();
    const x = (clientX - r.left) / this.zoom, y = (clientY - r.top) / this.zoom;
    const list = this.data.items.filter(it => it.type !== 'text');
    // Vordergrund zuerst, dann Hintergrundbilder
    const order = [...list.filter(i => !i.bg).reverse(), ...list.filter(i => i.bg).reverse()];
    for (const it of order) {
      if (it.bg && !includeBg) continue;
      const el = this.itemEls.get(it.id);
      if (!el) continue;
      const w = el.offsetWidth, h = el.offsetHeight;
      if (x >= it.x && x <= it.x + w && y >= it.y && y <= it.y + h) return it;
    }
    return null;
  }

  onContextMenu(e) {
    const todo = e.target.closest('.item.text .tx .todo');
    if (todo) {   // Rechtsklick aufs Kästchen: wer/wann
      const r = todo.getBoundingClientRect();
      const em = parseFloat(getComputedStyle(todo).fontSize) * this.zoom;
      if (e.clientX - r.left <= em * 1.7) { e.preventDefault(); this.showTodoTip(todo, e.clientX, e.clientY, 4000, true); return; }
    }
    if (e.target.closest('.item.text .tx') || e.target.closest('.page-head')) return;   // normales Menü (Rechtschreibung)
    e.preventDefault();
    if (this.gesture && this.gesture.type !== 'seldrag') return;
    const it = this.itemAt(e.clientX, e.clientY);
    if (it) this.openItemMenu(it, e.clientX, e.clientY);
  }

  startLongPress(e) {
    this.cancelLongPress();
    const id = e.pointerId, x = e.clientX, y = e.clientY;
    if (!this.itemAt(x, y)) return;
    this._lp = { id, x, y, timer: setTimeout(() => {
      this._lp = null;
      const it = this.itemAt(x, y);
      if (!it) return;
      // laufende Geste verwerfen (noch nichts bewegt/gezeichnet)
      const g = this.gesture;
      if (g) {
        if (g.type === 'ink') this.livePath.setAttribute('d', '');
        if (g.type === 'seldrag') {
          [...this.sel.strokes].forEach(sid => { const el = this.strokeEls.get(sid); if (el) el.style.transform = ''; });
          [...this.sel.items].forEach(iid => { const el = this.itemEls.get(iid); if (el) el.style.transform = ''; });
          this.selBox.style.transform = '';
        }
        try { this.sheet.releasePointerCapture(g.id); } catch (_) { /* egal */ }
        this.gesture = null;
      }
      if (navigator.vibrate) { try { navigator.vibrate(15); } catch (_) { /* egal */ } }
      this.openItemMenu(it, x, y);
    }, 550) };
  }
  cancelLongPress() { if (this._lp) { clearTimeout(this._lp.timer); this._lp = null; } }

  openItemMenu(it, x, y) {
    if (it.type === 'image' && !it.bg) this.selectOnly([], [it.id]); else this.clearSelection();
    this.cb.onItemMenu && this.cb.onItemMenu(it, x, y);
  }

  setBackground(id, on) {
    if (this.isLocked()) return;
    const it = this.data.items.find(i => i.id === id);
    if (!it || !!it.bg === !!on) return;
    this.pushUndo();
    this.clearSelection();
    if (on) it.bg = true; else delete it.bg;
    this.stamp(it);
    const old = this.itemEls.get(id);
    if (old) old.remove();
    this.renderItem(it);
    this.changed();
  }

  // Bild durch eine bearbeitete Fassung ersetzen (gedreht/zugeschnitten).
  // keepCenter: Mittelpunkt bleibt (Drehen), sonst bleibt die linke obere Ecke.
  replaceImage(id, fileId, pw, ph, keepCenter) {
    if (this.isLocked()) return;
    const it = this.data.items.find(i => i.id === id);
    if (!it || it.type !== 'image') return;
    this.pushUndo();
    const area = it.w * it.h;
    let w = Math.sqrt(area * pw / ph), h = w * ph / pw;   // gleiche Fläche wie vorher
    if (keepCenter) { const cx = it.x + it.w / 2, cy = it.y + it.h / 2; it.x = Math.round(cx - w / 2); it.y = Math.round(cy - h / 2); }
    it.w = Math.round(w); it.h = Math.round(h);
    it.file = fileId;
    this.stamp(it);
    const old = this.itemEls.get(id);
    if (old) old.remove();
    this.renderItem(it);
    if (!it.bg) this.selectOnly([], [it.id]);
    this.changed();
    this.layout();
  }

  // Per OCR erkannter Text eines Bilds (für Suche und MCP); auf gesperrten Seiten nicht speichern
  setImageText(id, text) {
    if (this.isLocked()) return;
    const it = this.data.items.find(i => i.id === id);
    if (!it || it.ocr === text) return;
    it.ocr = String(text).slice(0, 20000);
    this.stamp(it);
    this.changed();
  }

  // Geteilter Text (z. B. Link aus dem Browser) als neues Textfeld an einer freien Stelle
  insertText(text) {
    if (this.isLocked() || !text) return;
    const esc = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const lines = text.split('\n');
    const html = lines.map(l => '<div>' + (esc(l) || '<br>') + '</div>').join('');
    this.pushUndo();
    const [x0, y0] = this.visibleOrigin();
    const [x, y] = this.freeSpot(x0, y0, 460, 12 + 25 * lines.length);
    const it = this.stampNew({ id: newId(), type: 'text', x, y, w: 460, html });
    this.data.items.push(it);
    this.renderItem(it);
    this.changed();
    this.layout();
  }

  // Text als neues Textfeld unter dem Bild einfügen
  insertTextBelow(id, text) {
    if (this.isLocked()) return;
    const ref = this.data.items.find(i => i.id === id);
    const esc = t => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const html = text.split('\n').map(l => '<div>' + (esc(l) || '<br>') + '</div>').join('');
    this.pushUndo();
    const x = ref ? ref.x : 60, y = ref ? ref.y + (ref.h || 0) + 20 : 120;
    const it = this.stampNew({ id: newId(), type: 'text', x, y, w: Math.max(460, Math.min(720, ref ? ref.w : 460)), html });
    this.data.items.push(it);
    this.renderItem(it);
    this.changed();
    this.layout();
  }

  deleteItem(id) {
    if (this.isLocked()) return;
    const it = this.data.items.find(i => i.id === id);
    if (!it) return;
    this.pushUndo();
    this.clearSelection();
    this.data.items = this.data.items.filter(i => i.id !== id);
    const el = this.itemEls.get(id);
    if (el) el.remove();
    this.itemEls.delete(id);
    this.tomb(id);
    this.changed();
    this.layout();
  }

  // ---- Pinch-Zoom (zwei Finger)
  startPinch() {
    // Zweiter Finger: begonnenen Strich/Geste des ersten Fingers verwerfen
    const prev = this.gesture;
    if (prev && prev.id !== undefined) { try { this.sheet.releasePointerCapture(prev.id); } catch (_) { /* egal */ } }
    this.cancelLongPress && this.cancelLongPress();
    const [a, b] = [...this.touches.values()];
    const r = this.scroll.getBoundingClientRect();
    const cx = avg(a[0], b[0]), cy = avg(a[1], b[1]);
    // Inhaltspunkt unter der Fingermitte – er soll beim Zoomen/Verschieben unter den Fingern bleiben
    this.gesture = { type: 'pinch', d0: Math.max(10, Math.hypot(a[0] - b[0], a[1] - b[1])), z0: this.zoom,
      px: (this.scroll.scrollLeft + cx - r.left) / this.zoom, py: (this.scroll.scrollTop + cy - r.top) / this.zoom };
    this.livePath.setAttribute('d', '');
    this.lassoEl.setAttribute('visible', 'false');
  }
  movePinch() {
    const g = this.gesture;
    const [a, b] = [...this.touches.values()];
    const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
    const cx = avg(a[0], b[0]), cy = avg(a[1], b[1]);
    const z = Math.max(0.3, Math.min(3, g.z0 * d / g.d0));
    const r = this.scroll.getBoundingClientRect();
    if (Math.abs(z - this.zoom) > 0.001) { this.zoom = z; this.layout(); this.cb.onZoom && this.cb.onZoom(z); }
    this.scroll.scrollLeft = g.px * z - (cx - r.left);
    this.scroll.scrollTop = g.py * z - (cy - r.top);
  }

  // ---- Tinte
  startInk(e) {
    const tool = this.tool === 'text' || this.tool === 'select' || this.tool === 'eraser' ? this.inkTool : this.tool;
    const s = { id: newId(), tool, color: tool === 'hl' ? this.hlColor : this.color,
      size: tool === 'hl' ? this.size * 6 : this.size * 2, real: e.pointerType === 'pen', pts: [] };
    if (tool !== 'hl') {
      s.th = PRESSURE[this.pressure] ?? PRESSURE.normal;              // Druckempfindlichkeit
      if (this.lineStyle === 'dash' || this.lineStyle === 'dot') s.st = this.lineStyle;
    }
    this.gesture = { type: 'ink', id: e.pointerId, stroke: s };
    this.capture(e.pointerId);
    this.livePath.setAttribute('fill', s.color);
    this.livePath.setAttribute('class', 'live' + (tool === 'hl' ? ' hl' : ''));
    this.addInkPoint(e);
  }
  addInkPoint(e) {
    const g = this.gesture;
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    const list = evs.length ? evs : [e];
    for (const ev of list) {
      const [x, y] = this.toSheet(ev);
      const p = g.stroke.real ? (ev.pressure || 0.5) : 0.5;
      g.stroke.pts.push([Math.round(x * 10) / 10, Math.round(y * 10) / 10, Math.round(p * 100) / 100]);
    }
    paintStroke(this.livePath, g.stroke, false);
  }
  moveInk(e) { this.addInkPoint(e); }
  // ---- Radierer
  startErase(e) {
    this.gesture = { type: 'erase', id: e.pointerId, snapped: false };
    this.capture(e.pointerId);
    this.sheet.classList.add('erasing');
    this.eraseAt(e);
  }
  moveErase(e) {
    const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [];
    (evs.length ? evs : [e]).forEach(ev => this.eraseAt(ev));
  }
  eraseAt(e) {
    const [x, y] = this.toSheet(e);
    const r = 6 / this.zoom + 2;
    const hit = [];
    for (const s of this.data.strokes) {
      const b = this.boxes.get(s.id);
      if (!b || x < b.x0 - r || x > b.x1 + r || y < b.y0 - r || y > b.y1 + r) continue;
      const lim = r + s.size / 2;
      const pts = s.pts;
      if (pts.length === 1) { if (Math.hypot(pts[0][0] - x, pts[0][1] - y) < lim) hit.push(s.id); continue; }
      for (let i = 1; i < pts.length; i++) {
        if (distSeg(x, y, pts[i - 1][0], pts[i - 1][1], pts[i][0], pts[i][1]) < lim) { hit.push(s.id); break; }
      }
    }
    if (!hit.length) return;
    if (this.gesture && !this.gesture.snapped) { this.pushUndo(); this.gesture.snapped = true; }
    const set = new Set(hit);
    this.data.strokes = this.data.strokes.filter(s => !set.has(s.id));
    hit.forEach(id => { const el = this.strokeEls.get(id); if (el) el.remove(); this.strokeEls.delete(id); this.boxes.delete(id); this.tomb(id); });
    this.changed();
    this.strokeAuthorsSoon();
  }
  endErase() { this.sheet.classList.remove('erasing'); }

  // ---- Lasso / Auswahl
  startLasso(e) {
    this.clearSelection();
    const p = this.toSheet(e);
    this.gesture = { type: 'lasso', id: e.pointerId, p0: p, p1: p };
    this.capture(e.pointerId);
    this.drawLasso();
    this.lassoEl.setAttribute('visible', 'true');
  }
  moveLasso(e) { this.gesture.p1 = this.toSheet(e); this.drawLasso(); }
  drawLasso() {
    const g = this.gesture;
    const x = Math.min(g.p0[0], g.p1[0]), y = Math.min(g.p0[1], g.p1[1]);
    this.lassoEl.setAttribute('x', x); this.lassoEl.setAttribute('y', y);
    this.lassoEl.setAttribute('width', Math.abs(g.p1[0] - g.p0[0]));
    this.lassoEl.setAttribute('height', Math.abs(g.p1[1] - g.p0[1]));
    this._lassoRect = { x0: x, y0: y, x1: x + Math.abs(g.p1[0] - g.p0[0]), y1: y + Math.abs(g.p1[1] - g.p0[1]) };
  }
  endLasso() {
    this.lassoEl.setAttribute('visible', 'false');
    const r = this._lassoRect;
    if (!r || (r.x1 - r.x0 < 4 && r.y1 - r.y0 < 4)) return;
    const strokes = this.data.strokes.filter(s => s.pts.some(p => p[0] >= r.x0 && p[0] <= r.x1 && p[1] >= r.y0 && p[1] <= r.y1)).map(s => s.id);
    const items = this.data.items.filter(it => {
      if (it.bg) return false;
      const el = this.itemEls.get(it.id);
      const x1 = it.x + el.offsetWidth, y1 = it.y + el.offsetHeight;
      return it.x < r.x1 && x1 > r.x0 && it.y < r.y1 && y1 > r.y0;
    }).map(i => i.id);
    this.selectOnly(strokes, items);
  }

  selectOnly(strokes, items) {
    this.clearSelection();
    strokes.forEach(id => { this.sel.strokes.add(id); const el = this.strokeEls.get(id); if (el) el.classList.add('selected'); });
    items.forEach(id => { this.sel.items.add(id); const el = this.itemEls.get(id); if (el) el.classList.add('selected'); });
    this.updateSelBox();
  }

  hasSelection() { return this.sel.strokes.size + this.sel.items.size > 0; }

  clearSelection() {
    if (!this.sel) return;
    this.sel.strokes.forEach(id => { const el = this.strokeEls && this.strokeEls.get(id); if (el) el.classList.remove('selected'); });
    this.sel.items.forEach(id => { const el = this.itemEls && this.itemEls.get(id); if (el) el.classList.remove('selected'); });
    this.sel = { strokes: new Set(), items: new Set() };
    if (this.selBox) this.selBox.hidden = true;
  }

  // Inhalt der Auswahl für „Frag Claude“: Texte, Bilder (mit OCR-Text), Anzahl Striche, Bereich
  selectionInfo() {
    const b = this.selBounds();
    const texts = [], images = [];
    this.sel.items.forEach(id => {
      const it = this.data.items.find(i => i.id === id);
      const el = this.itemEls.get(id);
      if (!it) return;
      if (it.type === 'text' && el) texts.push(el.querySelector('.tx').innerText.trim());
      else if (it.type === 'image') images.push({ name: it.name || 'Bild', ocr: it.ocr || '' });
      else if (it.type === 'file') texts.push('[Datei: ' + (it.name || 'Datei') + ']');
    });
    return { region: { x: Math.round(b.x0), y: Math.round(b.y0), w: Math.round(b.x1 - b.x0), h: Math.round(b.y1 - b.y0) },
      text: texts.filter(Boolean).join('\n\n'), images, strokes: this.sel.strokes.size };
  }

  selBounds() {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    this.sel.strokes.forEach(id => { const b = this.boxes.get(id); if (!b) return; x0 = Math.min(x0, b.x0); y0 = Math.min(y0, b.y0); x1 = Math.max(x1, b.x1); y1 = Math.max(y1, b.y1); });
    this.sel.items.forEach(id => {
      const it = this.data.items.find(i => i.id === id); const el = this.itemEls.get(id);
      if (!it || !el) return;
      x0 = Math.min(x0, it.x); y0 = Math.min(y0, it.y); x1 = Math.max(x1, it.x + el.offsetWidth); y1 = Math.max(y1, it.y + el.offsetHeight);
    });
    return { x0, y0, x1, y1 };
  }

  // genau ein Bild markiert (nicht Hintergrund)? Dann zeigt der Rahmen Eck-Griffe
  selectedImage() {
    if (this.sel.strokes.size || this.sel.items.size !== 1) return null;
    const it = this.data.items.find(i => this.sel.items.has(i.id));
    return it && (it.type === 'image' || it.type === 'file') && !it.bg && it.type === 'image' ? it : null;
  }

  updateSelBox() {
    if (!this.hasSelection()) { this.selBox.hidden = true; return; }
    this.selBox.classList.toggle('one-img', !!this.selectedImage() && !this.isLocked());
    const b = this.selBounds();
    this.selBox.hidden = false;
    this.selBox.style.left = (b.x0 - 6) + 'px';
    this.selBox.style.top = (b.y0 - 6) + 'px';
    this.selBox.style.width = (b.x1 - b.x0 + 12) + 'px';
    this.selBox.style.height = (b.y1 - b.y0 + 12) + 'px';
  }

  startSelectionDrag(e) {
    e.preventDefault();
    if (!this.hasSelection()) return;
    this.gesture = { type: 'seldrag', id: e.pointerId, p0: this.toSheet(e), dx: 0, dy: 0 };
    this.capture(e.pointerId);
  }
  moveSelectionDrag(e) {
    const g = this.gesture;
    const p = this.toSheet(e);
    let dx = p[0] - g.p0[0], dy = p[1] - g.p0[1];
    const b = this.selBounds();
    // nicht über den linken/oberen Rand schieben
    dx = Math.max(dx, -(b.x0 - g.dx)); dy = Math.max(dy, -(b.y0 - g.dy));
    g.dx = dx; g.dy = dy;
    const t = `translate(${dx}px, ${dy}px)`;
    this.sel.strokes.forEach(id => { const el = this.strokeEls.get(id); if (el) el.style.transform = t; });
    this.sel.items.forEach(id => { const el = this.itemEls.get(id); if (el) el.style.transform = t; });
    this.selBox.style.transform = t;
  }
  deleteSelection() {
    if (this.isLocked()) return;
    if (!this.hasSelection()) return;
    this.pushUndo();
    const ss = this.sel.strokes, si = this.sel.items;
    this.data.strokes = this.data.strokes.filter(s => !ss.has(s.id));
    this.data.items = this.data.items.filter(i => !si.has(i.id));
    ss.forEach(id => { const el = this.strokeEls.get(id); if (el) el.remove(); this.strokeEls.delete(id); this.boxes.delete(id); this.tomb(id); });
    si.forEach(id => { const el = this.itemEls.get(id); if (el) el.remove(); this.itemEls.delete(id); this.tomb(id); });
    this.strokeAuthorsSoon();
    this.clearSelection();
    this.changed();
    this.layout();
  }

  // ---- Elemente verschieben / Größe
  startItemDrag(e, it, mode, fromSel) {
    if (fromSel ? this.isLocked() : this.viewOnly()) return;
    e.preventDefault(); e.stopPropagation();
    const el = this.itemEls.get(it.id);
    this.gesture = { type: 'itemdrag', id: e.pointerId, it, mode, p0: this.toSheet(e),
      x: it.x, y: it.y, w: el.offsetWidth, h: el.offsetHeight, snapped: false };
    this.capture(e.pointerId);
  }
  moveItemDrag(e) {
    const g = this.gesture;
    if (!g.snapped) { this.pushUndo(); g.snapped = true; }
    const p = this.toSheet(e);
    const dx = p[0] - g.p0[0], dy = p[1] - g.p0[1];
    const el = this.itemEls.get(g.it.id);
    if (g.mode === 'move') {
      const minY = g.it.bg ? 0 : this.topLimit() + this.capAbove(el);   // nicht in den Titel
      g.it.x = Math.max(0, Math.round(g.x + dx)); g.it.y = Math.max(minY, Math.round(g.y + dy));
      el.style.left = g.it.x + 'px'; el.style.top = g.it.y + 'px';
    } else if (g.mode === 'width') {
      g.it.w = Math.max(120, Math.round(g.w + dx));
      el.style.width = g.it.w + 'px';
      el._h = el.offsetHeight;                       // Breite ändern schiebt nichts
    } else if (g.mode === 'scale') {
      const ratio = g.h / g.w;
      g.it.w = Math.max(40, Math.round(g.w + dx));
      g.it.h = Math.round(g.it.w * ratio);
      el.style.width = g.it.w + 'px'; el.style.height = g.it.h + 'px';
    } else if (g.mode.startsWith('scale-')) {
      // an einer Ecke ziehen, gegenüberliegende Ecke bleibt stehen
      const c = g.mode.slice(6), ratio = g.h / g.w;
      const sx = c.includes('e') ? 1 : -1, sy = c.includes('s') ? 1 : -1;
      const wx = g.w + sx * dx, wy = (g.h + sy * dy) / ratio;
      const w = Math.max(40, Math.round(Math.max(wx, wy))), h = Math.round(w * ratio);
      g.it.w = w; g.it.h = h;
      g.it.x = Math.max(0, Math.round(sx > 0 ? g.x : g.x + g.w - w));
      g.it.y = Math.max(0, Math.round(sy > 0 ? g.y : g.y + g.h - h));
      el.style.left = g.it.x + 'px'; el.style.top = g.it.y + 'px';
      el.style.width = w + 'px'; el.style.height = h + 'px';
    }
    if (this.sel.items.has(g.it.id)) this.updateSelBox();
  }
  // ---- Text
  createText(x, y) {
    this.pushUndo();
    const it = this.stampNew({ id: newId(), type: 'text', x: Math.max(0, Math.round(x - 4)), y: Math.max(this.topLimit(), Math.round(y - 14)), w: 460, html: '' });
    this.data.items.push(it);
    const el = this.renderItem(it);
    const tx = el.querySelector('.tx');
    tx.focus();
    this.layout();
    return it;
  }

  textBlur(it, el) {
    if (this.activeText === el.querySelector('.tx')) this.activeText = null;
    const tx = el.querySelector('.tx');
    if (!tx.innerText.trim() && !tx.querySelector('img,table')) {
      this.data.items = this.data.items.filter(i => i.id !== it.id);
      el.remove(); this.itemEls.delete(it.id);
      this.tomb(it.id);
      this.changed();
    }
    this.cb.onBlurText && this.cb.onBlurText();
  }

  onTextPaste(e, tx) {
    const cd = e.clipboardData;
    if (!cd) return;
    const imgs = [...cd.items].filter(i => i.kind === 'file');
    if (imgs.length) return; // Bilder/Dateien übernimmt onPaste auf Seitenebene
    e.preventDefault();
    const html = cd.getData('text/html');
    if (html) document.execCommand('insertHTML', false, sanitizeHTML(html));
    else document.execCommand('insertText', false, cd.getData('text/plain'));
  }

  // ---- Bilder & Dateien
  visibleOrigin() {
    return [Math.round(this.scroll.scrollLeft / this.zoom + 60), Math.round(this.scroll.scrollTop / this.zoom + 120)];
  }

  // Freien Platz für ein neues Bild/eine Datei suchen: rechts neben vorhandenen Inhalt,
  // passt es nicht mehr in die sichtbare Breite, in die nächste Reihe darunter.
  freeSpot(x0, y0, w, h) {
    const gap = 24;
    const boxes = [];
    for (const it of this.data.items || []) {                // Bilder, Dateien, Textfelder
      if (it.bg) continue;
      const el = this.itemEls.get(it.id);
      boxes.push({ x: it.x || 0, y: it.y || 0, w: (el && el.offsetWidth) || it.w || 220, h: (el && el.offsetHeight) || it.h || 56 });
    }
    this.boxes.forEach(b => boxes.push({ x: b.x0, y: b.y0, w: b.x1 - b.x0, h: b.y1 - b.y0 }));   // Handschrift
    const right = Math.max(x0 + w, (this.scroll.scrollLeft + this.scroll.clientWidth) / this.zoom - 20);
    let x = x0, y = y0;
    for (let n = 0; n < 1000; n++) {
      const hit = boxes.filter(b => x < b.x + b.w + gap && x + w + gap > b.x && y < b.y + b.h + gap && y + h + gap > b.y);
      if (!hit.length) return [Math.round(x), Math.round(y)];
      x = Math.max(...hit.map(b => b.x + b.w)) + gap;
      if (x + w > right) { x = x0; y = Math.min(...hit.map(b => b.y + b.h)) + gap; }
    }
    return [x0, this.contentBottom() + gap];
  }

  async insertFiles(files, at) {
    if (this.isLocked()) return;
    let [x, y] = at || this.visibleOrigin();
    for (let f of files) {
      // PDF/Word/Excel: als Ausdruck (Seiten als Hintergrund), als Datei oder beides
      if (this.cb.prepareDocument && this.cb.isPrintable && this.cb.isPrintable(f)) {
        const r = await this.cb.prepareDocument(f);
        if (r === null) continue;                       // abgebrochen
        if (!at && r.pages && r.pages.length) { x = 60; y = this.contentBottom() + 32; }   // Ausdruck unter den bisherigen Inhalt
        if (r.file) {
          const id = await this.cb.saveFile(f, f.name);
          this.pushUndo();
          const it = this.stampNew({ id: newId(), type: 'file', x, y, file: id, name: f.name || 'Datei', size: f.size, mime: f.type });
          this.data.items.push(it);
          this.renderItem(it);
          y += 70;
        }
        if (r.pages && r.pages.length) y = await this.insertPages(r.pages, x, y, f.name);
        continue;
      }
      // Foto eines Blatts? -> Ecken bestätigen und entzerren (oder Original behalten)
      if (this.cb.prepareImage && f.type && f.type.startsWith('image/')) {
        const r = await this.cb.prepareImage(f);
        if (r === null) continue;            // abgebrochen
        if (r) f = r;
      }
      const id = await this.cb.saveFile(f, f.name);
      if (f.type && f.type.startsWith('image/')) {
        const dim = await new Promise(res => {
          const img = new Image();
          const u = URL.createObjectURL(f);
          img.onload = () => { res([img.naturalWidth, img.naturalHeight]); URL.revokeObjectURL(u); };
          img.onerror = () => { res([400, 300]); URL.revokeObjectURL(u); };
          img.src = u;
        });
        let [w, h] = dim;
        if (!(w > 0 && h > 0)) [w, h] = [400, 300];
        const maxW = 720;
        if (w > maxW) { h = Math.round(h * maxW / w); w = maxW; }
        this.pushUndo();
        const [px, py] = this.freeSpot(x, y, w, h);          // nebeneinander statt übereinander
        const it = this.stampNew({ id: newId(), type: 'image', x: px, y: py, w, h, file: id, name: f.name || '' });
        this.data.items.push(it);
        this.renderItem(it);
      } else {
        this.pushUndo();
        const [px, py] = this.freeSpot(x, y, 240, 56);
        const it = this.stampNew({ id: newId(), type: 'file', x: px, y: py, file: id, name: f.name || 'Datei', size: f.size, mime: f.type });
        this.data.items.push(it);
        this.renderItem(it);
      }
    }
    this.changed();
    this.layout();
  }

  // Oberste erlaubte Kante für Felder: unter Titel, Datum und Verweisen (mindestens 110)
  topLimit() {
    const h = this.sheet.querySelector('.page-head');
    const b = h && h.offsetHeight ? Math.ceil(h.offsetTop + h.offsetHeight + 6) : 0;
    return Math.max(110, b);
  }
  // Höhe der Bildüberschrift (steht oberhalb des Bilds)
  capAbove(el) {
    const cap = el && el.querySelector(':scope > .img-cap');
    return cap ? cap.offsetHeight + 2 : 0;
  }
  // Felder alter Seiten, die in den Titel ragen, nach unten setzen (nur Anzeige; gespeichert wird beim nächsten Ändern)
  clampTop() {
    if (!this.data) return;
    const top = this.topLimit();
    for (const it of this.data.items) {
      if (it.bg) continue;
      const el = this.itemEls.get(it.id);
      if (!el) continue;
      const min = top + this.capAbove(el);
      if ((it.y || 0) < min) { it.y = min; el.style.top = min + 'px'; }
    }
  }

  // Unterkante des bisherigen Inhalts (Textfelder, Bilder, Handschrift)
  contentBottom() {
    let b = 110;
    for (const it of this.data.items || []) {
      const el = this.itemEls.get(it.id);
      const h = it.h || (el ? el.offsetHeight : 60);
      b = Math.max(b, (it.y || 0) + h);
    }
    for (const s of this.data.strokes || []) for (const p of s.pts || []) b = Math.max(b, p[1]);
    return Math.round(b);
  }

  // Ausdruck: Seiten untereinander als Hintergrundbilder (man kann direkt darauf schreiben)
  async insertPages(pages, x, y, name) {
    const base = (name || 'Dokument').replace(/\.[^.]+$/, '');
    const W = 720;
    this.pushUndo();
    for (let i = 0; i < pages.length; i++) {
      const pg = pages[i];
      const id = await this.cb.saveFile(pg.blob, base + ' – Seite ' + (i + 1) + '.jpg');
      const h = Math.round(W * pg.h / pg.w);
      const it = this.stampNew({ id: newId(), type: 'image', x, y, w: W, h, file: id, name: base + ' – Seite ' + (i + 1), bg: true });
      this.data.items.push(it);
      this.renderItem(it);
      y += h + 16;
    }
    this.changed();
    this.layout();
    return y;
  }

  onPaste(e) {
    if (this.isLocked()) { e.preventDefault(); return; }
    const cd = e.clipboardData;
    if (!cd) return;
    const files = [...cd.items].filter(i => i.kind === 'file').map(i => i.getAsFile()).filter(Boolean);
    if (!files.length) return;
    e.preventDefault();
    this.insertFiles(files);
  }

  onDrop(e) {
    e.preventDefault();
    if (this.isLocked()) return;
    const files = [...(e.dataTransfer && e.dataTransfer.files || [])];
    if (files.length) this.insertFiles(files, this.toSheet(e));
  }

  // ---- Formatierung im aktiven Textfeld
  // ---- Aufgaben (Kontrollkästchen)
  // Treffer auf das Kästchen einer Aufgabenzeile? Dann abhaken (Maus, Finger, Stift).
  hitTodoBox(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return false;   // Rechtsklick: Info statt Abhaken
    const todo = e.target.closest && e.target.closest('.item.text .tx .todo');
    if (!todo || this.isLocked()) return false;
    const r = todo.getBoundingClientRect();
    const em = parseFloat(getComputedStyle(todo).fontSize) * this.zoom;
    const slack = e.pointerType === 'mouse' ? 0.2 : 0.5;          // Finger/Stift etwas großzügiger
    if (e.clientX - r.left > em * (1.45 + slack) || e.clientY - r.top > em * (1.5 + slack)) return false;
    e.preventDefault();
    if (e.pointerType === 'mouse') { this.toggleTodo(todo); this.showTodoTip(todo, e.clientX, e.clientY, 2500); return true; }
    const tap = { todo, id: e.pointerId, x: e.clientX, y: e.clientY, shown: false };
    tap.timer = setTimeout(() => { tap.shown = true; this.showTodoTip(todo, tap.x, tap.y, 4000, true); }, 550);
    this._todoTap = tap;
    return true;
  }

  // Finger/Stift auf dem Kästchen: kurz = abhaken, lang = wer/wann anzeigen
  endTodoTap(e, cancel) {
    const t = this._todoTap;
    if (!t || t.id !== e.pointerId) return false;
    clearTimeout(t.timer);
    this._todoTap = null;
    if (!cancel && !t.shown) this.toggleTodo(t.todo);
    return true;
  }

  todoInfo(todo) {
    if (!todo.dataset.at) return todo.classList.contains('done') ? 'Erledigt' : 'Noch offen';
    const u = todo.dataset.by || '?';
    const who = this.cb.userLabel ? this.cb.userLabel(u) : u;
    const when = new Date(+todo.dataset.at).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
    return (todo.classList.contains('done') ? 'Erledigt von ' : 'Wieder geöffnet von ') + who + ' · ' + when;
  }

  // kleines Hinweisfeld am Kästchen (nicht Teil des gespeicherten Texts)
  showTodoTip(todo, x, y, ms = 0, force = false) {
    if (!force && !todo.dataset.at && !todo.classList.contains('done')) return this.hideTodoTip();
    let tip = this._tip;
    if (!tip) {
      tip = this._tip = document.createElement('div');
      tip.className = 'todo-tip';
      document.body.appendChild(tip);
    }
    tip.textContent = this.todoInfo(todo);
    tip.hidden = false;
    const r = todo.getBoundingClientRect();
    tip.style.left = Math.max(8, Math.min(window.innerWidth - tip.offsetWidth - 8, r.left)) + 'px';
    tip.style.top = (r.top - tip.offsetHeight - 6 < 8 ? r.top + 24 : r.top - tip.offsetHeight - 6) + 'px';
    clearTimeout(this._tipT);
    this._tipSticky = !!ms;                       // per Klick/Drücken: bleibt kurz stehen; per Maus-Hover: bis zum Wegfahren
    if (ms) this._tipT = setTimeout(() => this.hideTodoTip(), ms);
    this._tipFor = todo;
  }
  hideTodoTip() { clearTimeout(this._tipT); if (this._tip) this._tip.hidden = true; this._tipFor = null; this._tipSticky = false; }

  // Maus über dem Kästchen
  todoHover(e) {
    if (e.pointerType !== 'mouse' || e.buttons) return;
    const todo = e.target.closest && e.target.closest('.item.text .tx .todo');
    if (todo) {
      const r = todo.getBoundingClientRect();
      const em = parseFloat(getComputedStyle(todo).fontSize) * this.zoom;
      if (e.clientX - r.left <= em * 1.65 && e.clientY - r.top <= em * 1.7) {
        if (this._tipFor !== todo) this.showTodoTip(todo, e.clientX, e.clientY);
        return;
      }
    }
    if (this._tipFor && !this._tipSticky) this.hideTodoTip();
  }

  toggleTodo(todo) {
    const el = todo.closest('.item');
    const it = el && this.data.items.find(i => i.id === el.dataset.id);
    if (!it) return;
    this.pushUndo();
    todo.classList.toggle('done');
    todo.dataset.by = this.cb.me() || '';          // wer und wann zuletzt abgehakt/geöffnet
    todo.dataset.at = String(Math.round(this.cb.now ? this.cb.now() : Date.now()));
    const tx = el.querySelector('.tx');
    organizeDone(tx);                               // Erledigtes nach unten unter „Erledigt am …“
    it.html = tx.innerHTML;
    this.stamp(it);
    this.changed();
    this.layoutSoon();
    this.updateDoneChip(it, el);
  }

  // Textfeld wächst beim Schreiben: darunterliegende Textfelder, Bilder und Handschrift nach unten schieben
  // (wie bei OneNote). Kleiner werden zieht nichts nach oben.
  pushBelow(it, el) {
    const oldH = el._h || el.offsetHeight, newH = el.offsetHeight;
    el._h = newH;
    if (newH <= oldH || this.isLocked()) return;
    this.pushFrom(it.id, it.x, it.x + el.offsetWidth, it.y + oldH, it.y + newH);
  }

  // Alles, was unter [x0,x1] zwischen oldB und newB (+Abstand) beginnt, nach unten schieben – mit Kettenwirkung
  pushFrom(selfId, x0, x1, oldB, newB) {
    // Elemente dürfen mehrfach geschoben werden (nur nach unten), damit die Reihenfolge erhalten bleibt
    const gap = 10;
    const queue = [{ x0, x1, oldB, newB, from: selfId }];
    let any = false;
    for (let guard = 0; queue.length && guard < 2000; guard++) {
      const src = queue.shift();
      for (const o of this.data.items) {
        if (o.id === selfId || o.id === src.from || o.bg) continue;
        const oe = this.itemEls.get(o.id);
        if (!oe) continue;
        const w = oe.offsetWidth, h = oe.offsetHeight;
        if (!(o.x < src.x1 && o.x + w > src.x0)) continue;          // nicht darunter
        if (o.y < src.oldB - 4 || o.y >= src.newB + gap) continue;   // lag darüber/daneben oder ist weit genug weg
        const d = Math.ceil(src.newB + gap - o.y);
        o.y += d; oe.style.top = o.y + 'px';
        if (o.type === 'text') oe._h = h;
        this.stamp(o); any = true;
        queue.push({ x0: o.x, x1: o.x + w, oldB: o.y - d + h, newB: o.y + h, from: o.id });
      }
      for (const s of this.data.strokes) {
        if (s.id === src.from) continue;
        const b = this.boxes.get(s.id);
        if (!b || !(b.x0 < src.x1 && b.x1 > src.x0)) continue;
        if (b.y0 < src.oldB - 4 || b.y0 >= src.newB + gap) continue;
        const d = Math.ceil(src.newB + gap - b.y0);
        s.pts = s.pts.map(p => [p[0], Math.round((p[1] + d) * 10) / 10, p[2]]);
        const pe = this.strokeEls.get(s.id);
        if (pe) paintStroke(pe, s);
        this.boxes.set(s.id, strokeBox(s));
        this.stamp(s); any = true;
        queue.push({ x0: b.x0, x1: b.x1, oldB: b.y1, newB: b.y1 + d, from: s.id });
      }
    }
    if (any) { if (this.hasSelection()) this.updateSelBox(); this.strokeAuthorsSoon(); }
    return any;
  }

  // Von außen (z. B. von Claude über die Anbindung) eingefügtes Textfeld mit der echten Höhe einpassen:
  // nicht in ein vorhandenes Feld hinein, und was darunter im Weg liegt, nach unten schieben.
  fitNew(it, el) {
    if (!it.fit || this.isLocked() || !el.isConnected) return;
    const gap = 10, w = el.offsetWidth, h = el.offsetHeight;
    const cap = el.querySelector('.img-cap');
    const ch = cap ? cap.offsetHeight + 2 : 0;          // Bildüberschrift liegt oberhalb
    for (let n = 0; n < 100; n++) {
      let top = null;
      const t0 = it.y - ch;
      for (const o of this.data.items) {
        if (o.id === it.id || o.bg) continue;
        const oe = this.itemEls.get(o.id);
        if (!oe) continue;
        if (o.x < it.x + w && o.x + oe.offsetWidth > it.x && o.y - 4 <= t0 && t0 < o.y + oe.offsetHeight + gap)
          top = Math.max(top || 0, o.y + oe.offsetHeight + gap + ch);
      }
      this.boxes.forEach(b => {
        if (b.x0 < it.x + w && b.x1 > it.x && b.y0 - 4 <= t0 && t0 < b.y1 + gap) top = Math.max(top || 0, b.y1 + gap + ch);
      });
      if (top === null) break;
      it.y = Math.ceil(top);
    }
    el.style.top = it.y + 'px';
    el._h = h;
    this.pushFrom(it.id, it.x, it.x + w, it.y, it.y + h);
    delete it.fit;
    this.stamp(it);
    this.changed();
    this.layoutSoon();
  }

  // Überschrift eines Bilds setzen (leer = entfernen)
  setCaption(id, text) {
    if (this.isLocked()) return;
    const it = this.data.items.find(i => i.id === id);
    if (!it || it.type !== 'image') return;
    const t = String(text || '').trim().slice(0, 200);
    if ((it.cap || '') === t) return;
    this.pushUndo();
    if (t) it.cap = t; else delete it.cap;
    this.stamp(it);
    const old = this.itemEls.get(id);
    if (old) old.remove();
    this.renderItem(it);
    if (!it.bg) this.selectOnly([], [it.id]);
    this.changed();
  }

  // Leiste „Fällig am …“ oben im Textfeld (rot, wenn fällig; grau, wenn alle Aufgaben erledigt)
  renderDue(it, el) {
    let bar = el.querySelector(':scope > .due-bar');
    const st = dueState(it);
    if (!st) { if (bar) bar.remove(); return; }
    if (!bar) {
      bar = document.createElement('div');
      bar.className = 'due-bar';
      bar.contentEditable = 'false';
      bar.setAttribute('role', 'button');
      bar.addEventListener('pointerdown', e => { e.stopPropagation(); e.preventDefault(); });
      bar.addEventListener('click', e => {
        e.stopPropagation();
        if (this.isLocked()) return;
        this.cb.onDue && this.cb.onDue(it);
      });
      el.insertBefore(bar, el.querySelector('.tx'));
    }
    bar.dataset.st = st;
    const label = { over: 'Überfällig seit ', today: 'Heute fällig – ', future: 'Fällig am ', done: 'Erledigt · war fällig am ' }[st];
    bar.textContent = (st === 'over' || st === 'today' ? '! ' : '') + label + fmtDue(it.due);
    bar.title = this.isLocked() ? '' : 'Fälligkeit ändern oder entfernen';
  }

  // Fälligkeit eines Textfelds setzen (JJJJ-MM-TT) oder entfernen (leer)
  setDue(id, due) {
    if (this.isLocked()) return;
    const it = this.data.items.find(i => i.id === id);
    const el = it && this.itemEls.get(id);
    if (!it || it.type !== 'text' || !el) return;
    due = /^\d{4}-\d{2}-\d{2}$/.test(due || '') ? due : '';
    if ((it.due || '') === due) return;
    this.pushUndo();
    if (due) it.due = due; else delete it.due;
    this.stamp(it);
    this.renderDue(it, el);
    this.pushBelow(it, el);
    this.changed();
    this.layoutSoon();
  }

  // Aufräumen: Textfelder, Bilder und Dateien in ihrer Reihenfolge nach oben schieben, Lücken schließen.
  // Jedes Feld bleibt links/rechts, wo es ist; nebeneinander Stehendes bleibt nebeneinander.
  // Überlappende Felder: das untere rückt unter das obere, alles darunter rückt mit (1.10.3).
  // Felder im Titelbereich rücken unter den Titel. Handschrift und Ausdrucke (Hintergrund) bleiben liegen.
  // Rückgabe: { moved, overlaps } (moved = verschobene Felder, overlaps = gelöste Überlappungen)
  tidy() {
    const none = { moved: 0, overlaps: 0 };
    if (this.isLocked() || !this.data) return none;
    const gap = 14, top = this.topLimit();
    const list = [];
    for (const it of this.data.items) {
      if (it.bg) continue;
      const el = this.itemEls.get(it.id);
      if (!el || !el.isConnected) continue;
      const above = this.capAbove(el);                          // Bildüberschrift steht oberhalb des Bilds
      list.push({ it, el, x0: it.x, x1: it.x + el.offsetWidth, above, h: el.offsetHeight, y: it.y });
    }
    if (!list.length) return none;
    list.sort((a, b) => (a.y - a.above) - (b.y - b.above) || a.x0 - b.x0);
    const obstacles = [];                                       // Handschrift bleibt, wo sie ist
    this.boxes.forEach(b => obstacles.push(b));
    const placed = [];
    const hits = (x0, x1, y0, y1, b) => b.x0 < x1 && b.x1 > x0 && b.y0 < y1 + gap && b.y1 + gap > y0;
    const below = y => {                                         // nicht über Handschrift schieben
      for (let n = 0; n < 200; n++) {
        const b = obstacles.find(b => hits(o.x0, o.x1, y - o.above, y + o.h, b));
        if (!b) break;
        y = Math.max(y, b.y1 + gap + o.above);
      }
      return y;
    };
    let o, overlaps = 0;
    const plan = [];
    for (o of list) {
      let yf = top + o.above;                                   // frühestmögliche Oberkante (ohne Überschrift)
      let clash = o.y - o.above < top;                          // ragt in den Titel
      let hadOverlap = false;
      for (const p of placed) {
        if (!(p.x0 < o.x1 && p.x1 > o.x0)) continue;
        yf = Math.max(yf, p.y1 + gap + o.above);
        if (p.y1 > o.y - o.above + 1) clash = true;              // liegt (teilweise) auf einem Feld darüber
        if (p.oy1 > o.y - o.above + 1) hadOverlap = true;        // lag schon vorher darauf
      }
      let y;
      if (clash) { y = Math.ceil(below(yf)); if (hadOverlap) overlaps++; }
      else y = Math.min(Math.ceil(below(yf)), o.y);              // sonst nie nach unten
      placed.push({ x0: o.x0, x1: o.x1, y1: y + o.h, oy1: o.y + o.h });
      if (y !== o.y) plan.push([o, y]);
    }
    if (!plan.length) return none;
    this.pushUndo();
    for (const [p, y] of plan) {
      p.it.y = y; p.el.style.top = y + 'px';
      this.stamp(p.it);
    }
    if (this.hasSelection()) this.updateSelBox();
    this.changed();
    this.layoutSoon();
    return { moved: plan.length, overlaps };
  }

  // Abgehakte Aufgaben (und ihre Überschriften) aus einem Textfeld entfernen; leeres Feld ganz löschen
  removeDone(id) {
    if (this.isLocked()) return;
    const it = this.data.items.find(i => i.id === id);
    const el = it && this.itemEls.get(id);
    if (!el) return;
    const tx = el.querySelector('.tx');
    const gone = tx.querySelectorAll(':scope > .todo.done, :scope > .done-head');
    if (!gone.length) return;
    this.pushUndo();
    gone.forEach(n => n.remove());
    if (!tx.innerText.trim() && !tx.querySelector('img,table')) { this.undoStack.pop(); this.deleteItem(id); return; }
    it.html = tx.innerHTML;
    this.stamp(it);
    this.changed();
    this.layoutSoon();
    this.updateDoneChip(it, el);
  }

  // Hinweis „Alles erledigt – Block entfernen?“ (nur wenn das Feld nur aus erledigten Aufgaben besteht)
  updateDoneChip(it, el) {
    const tx = el && el.querySelector('.tx');
    if (!tx) return;
    this.renderDue(it, el);
    const st = doneState(tx);
    let chip = el.querySelector('.done-chip');
    const show = st.allDone && !this.isLocked() && it.doneAck !== st.done;
    if (!show) { if (chip) chip.remove(); return; }
    if (chip) return;
    chip = document.createElement('div');
    chip.className = 'done-chip';
    chip.innerHTML = '<span>Alles erledigt – Block entfernen?</span><button class="dc-yes">Entfernen</button><button class="dc-no" title="Behalten">✕</button>';
    chip.addEventListener('pointerdown', e => { e.stopPropagation(); e.preventDefault(); });
    chip.querySelector('.dc-yes').addEventListener('click', e => { e.stopPropagation(); this.deleteItem(it.id); });
    chip.querySelector('.dc-no').addEventListener('click', e => {
      e.stopPropagation();
      it.doneAck = doneState(tx).done;              // für diesen Stand nicht mehr fragen (auch auf anderen Geräten)
      this.stamp(it); this.changed(); chip.remove();
    });
    el.appendChild(chip);
  }

  // Block (Zeile) im Textfeld, in dem der Cursor steht
  blockAt(tx) {
    const sel = document.getSelection();
    if (!sel || !sel.rangeCount) return null;
    let n = sel.anchorNode;
    if (!n || !tx.contains(n)) return null;
    while (n && n.parentNode !== tx) n = n.parentNode;
    return n;
  }

  // Werkzeugleiste: Zeile(n) zur Aufgabe machen bzw. wieder normal; ohne Textfeld ein neues anlegen
  toggleTodoLines() {
    if (this.isLocked()) return false;
    let tx = this.activeText;
    if (!tx) {
      const [x, y] = this.visibleOrigin();
      const it = this.createText(x, y);
      tx = this.itemEls.get(it.id).querySelector('.tx');
      tx.innerHTML = '<div class="todo"><br></div>';
      const r = document.createRange(); r.setStart(tx.firstChild, 0); r.collapse(true);
      const s = document.getSelection(); s.removeAllRanges(); s.addRange(r);
      it.html = tx.innerHTML; this.stamp(it); this.changed();
      return true;
    }
    tx.focus();
    let b = this.blockAt(tx);
    if (!b || b.nodeType !== 1 || b.tagName !== 'DIV') {
      document.execCommand('formatBlock', false, 'div');   // Text ohne eigene Zeile in eine Zeile packen
      b = this.blockAt(tx);
    }
    if (!b || b.nodeType !== 1) return true;
    // alle markierten Zeilen
    const sel = document.getSelection();
    const blocks = [...tx.children].filter(c => c.tagName === 'DIV' && sel.containsNode(c, true));
    if (!blocks.includes(b)) blocks.push(b);
    const makeTodo = !b.classList.contains('todo');
    blocks.forEach(x => { if (makeTodo) x.classList.add('todo'); else x.classList.remove('todo', 'done'); });
    tx.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }

  // Enter in leerer Aufgabe beendet die Liste, Rücktaste am Anfang macht normale Zeile daraus
  onTextKey(e, tx) {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'x') {
      e.preventDefault();                                   // Durchstreichen
      document.execCommand('strikeThrough');
      return;
    }
    if (e.key !== 'Enter' && e.key !== 'Backspace') return;
    const b = this.blockAt(tx);
    if (!b || b.nodeType !== 1 || !b.classList.contains('todo')) return;
    const empty = !b.textContent.replace(/\u200b/g, '').trim();
    const sel = document.getSelection();
    let atStart = false;
    if (sel.isCollapsed) {
      const r = sel.getRangeAt(0).cloneRange();
      r.setStart(b, 0);
      atStart = !r.toString().length;
    }
    if ((e.key === 'Enter' && !e.shiftKey && empty) || (e.key === 'Backspace' && atStart)) {
      e.preventDefault();
      b.classList.remove('todo', 'done');
      tx.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      // neue Aufgabe nach einer erledigten ist noch offen
      setTimeout(() => {
        const nb = this.blockAt(tx);
        if (nb && nb.nodeType === 1 && nb !== b && (nb.classList.contains('done') || nb.dataset.at)) {
          nb.classList.remove('done'); delete nb.dataset.by; delete nb.dataset.at;
          tx.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }, 0);
    }
  }

  format(cmd, val) {
    if (!this.activeText) return false;
    this.activeText.focus();
    document.execCommand(cmd, false, val);
    return true;
  }
}

// Abschluss einer Geste (Stift absetzen, Finger heben, Maus loslassen)
Editor.prototype.onUp = function (e, cancel = false) {
  if (e.pointerType === 'pen') { this.penActive = Math.max(0, this.penActive - 1); this.penLastUp = performance.now(); }
  if (this.palms.has(e.pointerId)) { this.palms.delete(e.pointerId); return; }
  if (this.endTodoTap(e, cancel)) return;
  this.cancelLongPress();
  if (e.pointerType === 'touch') this.touches.delete(e.pointerId);
  const g = this.gesture;
  if (g && g.type === 'pinch') { if (this.touches.size < 2) this.gesture = null; return; }
  if (!g || g.id !== e.pointerId) return;
  this.gesture = null;
  try { this.sheet.releasePointerCapture(e.pointerId); } catch (_) { /* ok */ }

  if (g.type === 'ink') {
    this.livePath.setAttribute('d', '');
    if (cancel && e.pointerType !== 'pen') return;
    const s = g.stroke;
    if (!s.pts.length) return;
    if (s.pts.length === 1) s.pts.push([s.pts[0][0] + 0.1, s.pts[0][1] + 0.1, s.pts[0][2]]);
    this.pushUndo();
    this.stampNew(s);
    this.data.strokes.push(s);
    this.renderStroke(s);
    this.changed();
    this.layoutSoon();
    this.strokeAuthorsSoon();
    return;
  }
  if (g.type === 'erase') { this.endErase(); return; }
  if (g.type === 'lasso') { this.endLasso(); this._lassoRect = null; return; }
  if (g.type === 'seldrag') {
    const { dx, dy } = g;
    const reset = el => { if (el) el.style.transform = ''; };
    this.sel.strokes.forEach(id => reset(this.strokeEls.get(id)));
    this.sel.items.forEach(id => reset(this.itemEls.get(id)));
    this.selBox.style.transform = '';
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
    this.pushUndo();
    const ss = this.sel.strokes;
    for (const s of this.data.strokes) {
      if (!ss.has(s.id)) continue;
      s.pts = s.pts.map(p => [Math.round((p[0] + dx) * 10) / 10, Math.round((p[1] + dy) * 10) / 10, p[2]]);
      const el = this.strokeEls.get(s.id);
      paintStroke(el, s);
      this.boxes.set(s.id, strokeBox(s));
      this.stamp(s);
    }
    this.strokeAuthorsSoon();
    for (const it of this.data.items) {
      if (!this.sel.items.has(it.id)) continue;
      const el = this.itemEls.get(it.id);
      const minY = it.bg ? 0 : this.topLimit() + this.capAbove(el);       // nicht in den Titel
      it.x = Math.max(0, Math.round(it.x + dx)); it.y = Math.max(minY, Math.round(it.y + dy));
      this.stamp(it);
      el.style.left = it.x + 'px'; el.style.top = it.y + 'px';
    }
    this.updateSelBox();
    this.changed();
    this.layoutSoon();
    return;
  }
  if (g.type === 'itemdrag') {
    if (g.snapped) { this.stamp(g.it); this.changed(); this.layoutSoon(); }
    return;
  }
  if (g.type === 'pan' && !g.moved && !cancel) {
    if (g.view) return;
    if (!g.editable && !g.target.closest('.item')) {
      if (this.tool === 'text') this.createText(...this.toSheet(e));
      else this.clearSelection();
    }
    return;
  }
  if (g.type === 'tap-text' && !cancel) {
    if (Math.hypot(e.clientX - g.x, e.clientY - g.y) < 8) this.createText(g.pt[0], g.pt[1]);
  }
};

export { escapeHTML };

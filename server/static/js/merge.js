// Zusammenführen gleichzeitiger Änderungen einer Seite (3-Wege-Merge).
//
//   base   = letzter gemeinsamer Stand (zuletzt vom Server bestätigt)
//   server = aktueller Stand auf dem Server (Änderungen anderer)
//   local  = eigener Stand
//
// Regeln:
//   * Striche, Bilder, Dateien und Textfelder werden einzeln abgeglichen –
//     Ergänzungen beider Seiten bleiben immer erhalten.
//   * Löschen gegen Ändern: die zeitlich letzte Aktion zählt.
//   * Dasselbe Textfeld auf beiden Seiten geändert: absatzweise zusammenführen;
//     nur wenn derselbe Absatz unterschiedlich geändert wurde, bleiben beide
//     Fassungen als markierter Konflikt (mit Initialen) stehen.

const BLOCK_TAGS = new Set(['DIV', 'P', 'UL', 'OL', 'H1', 'H2', 'H3', 'TABLE', 'PRE', 'BLOCKQUOTE']);

function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
function clone(o) { return o === undefined ? undefined : JSON.parse(JSON.stringify(o)); }

// Wert dreiseitig auswählen; bei beidseitiger Änderung gewinnt der neuere Zeitstempel
function pick3(b, s, l, ts, tl) {
  if (same(l, b)) return s;
  if (same(s, b)) return l;
  return (tl || 0) > (ts || 0) ? l : s;
}

// ---------------------------------------------------------------- Text
export function htmlBlocks(html) {
  const doc = new DOMParser().parseFromString('<body>' + (html || '') + '</body>', 'text/html');
  const out = [];
  let run = '';
  for (const n of [...doc.body.childNodes]) {
    if (n.nodeType === 1 && BLOCK_TAGS.has(n.tagName)) {
      if (run.trim()) out.push(run);
      run = '';
      out.push(n.outerHTML);
    } else if (n.nodeType === 1 && n.tagName === 'BR') {
      run += '<br>';
      out.push(run);
      run = '';
    } else if (n.nodeType === 1) {
      run += n.outerHTML;
    } else if (n.nodeType === 3) {
      run += n.textContent.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    }
  }
  if (run.trim()) out.push(run);
  return out;
}

// Längste gemeinsame Teilfolge -> Zuordnung a-Index -> b-Index
function lcsMap(a, b) {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const map = new Map();
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { map.set(i, j); i++; j++; } else if (dp[i + 1][j] >= dp[i][j + 1]) i++; else j++;
  }
  return map;
}

// diff3 auf Listen von Absätzen. Liefert { result: [...], conflicts: n }
export function diff3(base, ours, theirs, wrapConflict) {
  const mo = lcsMap(base, ours);
  const mt = lcsMap(base, theirs);
  const out = [];
  let conflicts = 0;
  let i = 0, j = 0, k = 0;
  const flush = (bEnd, oEnd, tEnd) => {
    const b = base.slice(i, bEnd), o = ours.slice(j, oEnd), t = theirs.slice(k, tEnd);
    if (same(o, b)) out.push(...t);
    else if (same(t, b)) out.push(...o);
    else if (same(o, t)) out.push(...o);
    else { conflicts++; out.push(wrapConflict(o, t)); }
  };
  for (let x = 0; x < base.length; x++) {
    if (!mo.has(x) || !mt.has(x)) continue;
    const oj = mo.get(x), tk = mt.get(x);
    if (oj < j || tk < k) continue;
    flush(x, oj, tk);
    out.push(base[x]);
    i = x + 1; j = oj + 1; k = tk + 1;
  }
  flush(base.length, ours.length, theirs.length);
  return { result: out, conflicts };
}

let cgCounter = 0;
function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function conflictBox(group, who, blocks) {
  return `<div class="cf" data-cg="${group}" data-who="${esc(who)}"><span class="cf-keep" contenteditable="false" title="Diese Fassung behalten">✓ ${esc(who)} behalten</span>${blocks.join('') || '<br>'}</div>`;
}

export function mergeHtml(b, s, l, whoS, whoL) {
  if (s === l) return s;
  if (l === b) return s;
  if (s === b) return l;
  const r = diff3(htmlBlocks(b), htmlBlocks(s), htmlBlocks(l), (o, t) => {
    const g = Date.now().toString(36) + (cgCounter++).toString(36);
    return conflictBox(g, whoS, o) + conflictBox(g, whoL, t);
  });
  return r.result.join('');
}

// ---------------------------------------------------------------- Elemente
function mergeEl(b, s, l, ini) {
  if (same(s, l)) return s;
  if (!b) return (l.t || 0) > (s.t || 0) ? l : s;      // gleiche ID neu – praktisch ausgeschlossen
  if (same(l, b)) return s;
  if (same(s, b)) return l;
  if (s.type === 'text' && l.type === 'text') {
    const newer = (l.t || 0) > (s.t || 0) ? l : s;
    const r = clone(newer);
    for (const f of ['x', 'y', 'w', 'due']) { r[f] = pick3(b[f], s[f], l[f], s.t, l.t); if (r[f] === undefined) delete r[f]; }
    r.html = mergeHtml(b.html || '', s.html || '', l.html || '', ini(s.mu || s.au), ini(l.mu || l.au));
    r.us = [...new Set([...(s.us || []), ...(l.us || [])])];
    r.t = Math.max(s.t || 0, l.t || 0) + 1;
    return r;
  }
  return (l.t || 0) > (s.t || 0) ? l : s;   // Striche/Bilder: neuere Fassung
}

function mergeList(bl, sl, ll, gone, ini) {
  const bm = new Map((bl || []).map(e => [e.id, e]));
  const sm = new Map((sl || []).map(e => [e.id, e]));
  const lm = new Map((ll || []).map(e => [e.id, e]));
  const order = [...(sl || []).map(e => e.id), ...(ll || []).filter(e => !sm.has(e.id)).map(e => e.id)];
  const out = [];
  for (const id of order) {
    const b = bm.get(id), s = sm.get(id), l = lm.get(id);
    const gt = gone[id] ? gone[id].t || 0 : 0;
    if (s && l) { out.push(mergeEl(b, s, l, ini)); continue; }
    const only = s || l;
    if (!b) {                                   // auf einer Seite neu
      if (!(gt > (only.t || 0))) out.push(only);
      continue;
    }
    // auf einer Seite gelöscht, auf der anderen vorhanden
    if (same(only, b)) continue;                // unverändert -> Löschung gilt
    if ((only.t || 0) > gt) out.push(only);     // nach dem Löschen geändert -> bleibt
  }
  return out;
}

function mergeGone(a, b) {
  const out = Object.assign({}, a || {});
  for (const [id, v] of Object.entries(b || {})) {
    if (!out[id] || (v.t || 0) > (out[id].t || 0)) out[id] = v;
  }
  // Einträge älter als 30 Tage verwerfen
  const limit = Date.now() - 30 * 86400000;
  for (const id of Object.keys(out)) if ((out[id].t || 0) < limit) delete out[id];
  return out;
}

export function plainText(data) {
  const parts = [];
  for (const it of data.items || []) {
    if (it.type === 'text') parts.push(String(it.html || '').replace(/<span class="cf-keep"[^>]*>.*?<\/span>/g, ' ')
      .replace(/<(br|\/div|\/p|\/li)[^>]*>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>'));
    else if (it.type === 'file') parts.push(it.name || '');
    else if (it.type === 'image' && it.cap) parts.push(it.cap);
  }
  return parts.join('\n').slice(0, 20000);
}

// ini(user) -> Initialen für Konfliktmarkierungen
// Verweise anderer Programme (z. B. Kontor) an der Seite: Menge je app/kind/id,
// neuerer Stand gewinnt; entfernte merkt sich refsGone {Schlüssel: Zeit}.
export const refKey = r => [r.app, r.kind, r.id].join('|');
export function mergeRefs(s, l) {
  const gone = Object.assign({}, (s && s.refsGone) || {});
  for (const [k, t] of Object.entries((l && l.refsGone) || {})) if (!(gone[k] >= t)) gone[k] = t;
  const by = new Map();
  for (const r of [...((s && s.refs) || []), ...((l && l.refs) || [])]) {
    if (!r || typeof r !== 'object') continue;
    const k = refKey(r), cur = by.get(k);
    if (!cur || (r.t || 0) > (cur.t || 0)) by.set(k, r);
  }
  const refs = [...by.values()].filter(r => !((gone[refKey(r)] || 0) >= (r.t || 0)));
  for (const r of refs) delete gone[refKey(r)];
  return { refs, gone };
}

export function mergePage(base, server, local, ini = u => (u || '?').slice(0, 2).toUpperCase()) {
  const b = base || {};
  const s = server || {};
  const l = local || {};
  const out = Object.assign({}, s);
  out.title = pick3(b.title, s.title, l.title, s.titleT, l.titleT);
  out.titleT = Math.max(s.titleT || 0, l.titleT || 0);
  out.bg = pick3(b.bg, s.bg, l.bg, s.bgT, l.bgT);
  out.bgT = Math.max(s.bgT || 0, l.bgT || 0);
  out.sort = pick3(b.sort, s.sort, l.sort, s.sortT, l.sortT);
  out.sub = pick3(b.sub, s.sub, l.sub, s.sortT, l.sortT);
  out.created = s.created || l.created;
  out.locked = pick3(b.locked, s.locked, l.locked, s.lockT, l.lockT);
  out.lockBy = (l.lockT || 0) > (s.lockT || 0) ? l.lockBy : s.lockBy;
  out.lockT = Math.max(s.lockT || 0, l.lockT || 0);
  if (!out.locked) delete out.locked;
  out.archived = pick3(b.archived, s.archived, l.archived, s.archT, l.archT);
  out.archBy = (l.archT || 0) > (s.archT || 0) ? l.archBy : s.archBy;
  out.archT = Math.max(s.archT || 0, l.archT || 0);
  if (!out.archived) { delete out.archived; }
  if (!out.archT) { delete out.archT; delete out.archBy; }
  const refs = mergeRefs(s, l);
  if (refs.refs.length) out.refs = refs.refs; else delete out.refs;
  if (Object.keys(refs.gone).length) out.refsGone = refs.gone; else delete out.refsGone;
  out.gone = mergeGone(s.gone, l.gone);
  out.items = mergeList(b.items, s.items, l.items, out.gone, ini);
  out.strokes = mergeList(b.strokes, s.strokes, l.strokes, out.gone, ini);
  // Tombstones von wieder aufgetauchten Elementen entfernen
  for (const e of [...out.items, ...out.strokes]) {
    if (out.gone[e.id] && (e.t || 0) > (out.gone[e.id].t || 0)) delete out.gone[e.id];
  }
  out.text = plainText(out);
  return out;
}

// Lokaler Speicher (IndexedDB) + Synchronisation mit der Synology.
// Die App arbeitet immer gegen die lokale Datenbank; der Server wird nur
// abgeglichen, wenn er erreichbar ist.

const DB_NAME = 'notizbuch';
const DB_VER = 1;
let dbPromise = null;

function openDB() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('records')) d.createObjectStore('records', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('files')) d.createObjectStore('files', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function reqP(req) {
  return new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
}

async function txStore(name, mode) {
  const d = await openDB();
  return d.transaction(name, mode).objectStore(name);
}

export function newId() {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
}

// ------------------------------------------------------------------ State
export const records = new Map();
const listeners = new Set();
export function onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit(evt) { listeners.forEach(fn => { try { fn(evt); } catch (e) { console.error(e); } }); }

export const status = { state: 'idle', lastSync: null, pending: 0, error: '' };
function setStatus(patch) { Object.assign(status, patch); emit({ kind: 'status' }); }

export async function getMeta(key) { return reqP((await txStore('meta', 'readonly')).get(key)); }
export async function setMeta(key, val) { return reqP((await txStore('meta', 'readwrite')).put(val, key)); }

// Angemeldeter Benutzer, Kürzel aller Benutzer, Freigaben
export let me = '';
export let users = {};
export let notebooks = {};       // id -> { role, owner, members }
let clockOffset = 0;             // Serverzeit - Gerätezeit (gegen falsch gehende Uhren)

export function setMe(u) { me = (u || '').toLowerCase(); }
export function now() { return Date.now() + clockOffset; }
export function initials(u) {
  if (!u) return '';
  const x = users[u.toLowerCase()];
  if (x && x.initials) return x.initials;
  const p = u.split(/[._\-\s]+/).filter(Boolean);
  return (p.length >= 2 ? p[0][0] + p[1][0] : u.slice(0, 2)).toUpperCase();
}
export function colorOf(u) { const k = (u || '').toLowerCase(); return (users[k] && users[k].color) || '#8a8494'; }
export function setUsers(map) {
  const next = Object.assign({}, users, map || {});
  if (JSON.stringify(next) === JSON.stringify(users)) return;
  users = next; setMeta('users', users); emit({ kind: 'users' });
}

export async function loadAll() {
  const all = await reqP((await txStore('records', 'readonly')).getAll());
  records.clear();
  const limit = Date.now() - 30 * 86400000;
  const purge = [];
  all.forEach(r => {
    if (r.deleted && !r.dirty && (r.deletedAt || r.updated || 0) < limit) purge.push(r.id);   // Papierkorb abgelaufen
    else records.set(r.id, r);
  });
  if (purge.length) {
    const st = await txStore('records', 'readwrite');
    purge.forEach(id => st.delete(id));
  }
  status.lastSync = (await getMeta('lastSync')) || null;
  users = (await getMeta('users')) || {};
  notebooks = (await getMeta('notebooks')) || {};
  clockOffset = (await getMeta('clock')) || 0;
  me = ((await getMeta('user')) || '').toLowerCase();
  countPending();
  if (navigator.storage && navigator.storage.persist) {
    try { await navigator.storage.persist(); } catch (_) { /* egal */ }
  }
}

function countPending() {
  let n = 0;
  records.forEach(r => { if (r.dirty) n++; });
  status.pending = n;
}

// ---- lokale Änderungen
const writeQueue = new Map();
let writeTimer = null;

export function save(rec, { immediate = false } = {}) {
  rec.updated = now();
  rec.dirty = true;
  records.set(rec.id, rec);
  writeQueue.set(rec.id, rec);
  countPending();
  if (immediate) flushWrites(); else { clearTimeout(writeTimer); writeTimer = setTimeout(flushWrites, 250); }
  scheduleSync(fastSync ? 800 : 2500);
  emit({ kind: 'local', ids: [rec.id] });
}

function persist(recs) {
  recs.forEach(r => writeQueue.set(r.id, r));
}

export async function flushWrites() {
  clearTimeout(writeTimer);
  if (!writeQueue.size) return;
  const batch = [...writeQueue.values()];
  writeQueue.clear();
  const d = await openDB();
  await new Promise((res, rej) => {
    const t = d.transaction('records', 'readwrite');
    const st = t.objectStore('records');
    batch.forEach(r => { if (r._purge) st.delete(r.id); else st.put(r); });
    t.oncomplete = res; t.onerror = () => rej(t.error);
  });
}

export function create(type, parent, data) {
  const rec = { id: newId(), type, parent, data, updated: now(), deleted: false, rev: 0, dirty: true, lv: 0 };
  if (type === 'notebook') rec.nb = rec.id;
  save(rec, { immediate: true });
  return rec;
}

export function remove(id) {
  const batch = newId();
  const t = now();
  const mark = rid => {
    const rec = records.get(rid);
    if (!rec || rec.deleted) return;
    records.forEach(r => { if (r.parent === rid && !r.deleted) mark(r.id); });   // Kinder mitlöschen
    rec.deleted = true; rec.deletedAt = t; rec.deletedBy = me; rec.batch = batch;
    save(rec, { immediate: true });
    rec.updated = t;
  };
  mark(id);
}

// Aus dem Papierkorb wiederherstellen (alles, was zusammen gelöscht wurde, plus übergeordnete Ebenen)
export function restore(id) {
  const rec = records.get(id);
  if (!rec || !rec.deleted) return;
  const batch = rec.batch;
  const undel = r => { r.deleted = false; r.deletedAt = null; r.deletedBy = null; r.batch = null; save(r, { immediate: true }); };
  records.forEach(r => { if (r.deleted && batch && r.batch === batch) undel(r); });
  if (rec.deleted) undel(rec);
  let p = records.get(rec.parent);
  while (p) { if (p.deleted) undel(p); p = records.get(p.parent); }
}

export function trash() {
  const limit = now() - 30 * 86400000;
  const out = [];
  records.forEach(r => {
    if (!r.deleted || (r.deletedAt || 0) < limit) return;
    const p = records.get(r.parent);
    if (p && p.deleted && p.batch && p.batch === r.batch) return;   // wird mit dem übergeordneten Eintrag gezeigt
    out.push(r);
  });
  return out.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
}

export function nbOf(rec) {
  let r = rec, d = 0;
  while (r && r.type !== 'notebook' && d < 5) { r = records.get(r.parent); d++; }
  return r && r.type === 'notebook' ? r.id : (rec && rec.nb) || null;
}

export function children(parentId, type) {
  const out = [];
  records.forEach(r => { if (!r.deleted && r.type === type && r.parent === parentId) out.push(r); });
  out.sort((a, b) => (a.data.sort || 0) - (b.data.sort || 0) || (a.data.created || 0) - (b.data.created || 0));
  return out;
}

// ------------------------------------------------------------------ Dateien
export async function saveFile(blob, name) {
  const id = newId();
  const st = await txStore('files', 'readwrite');
  await reqP(st.put({ id, blob, mime: blob.type || 'application/octet-stream', name: name || '', uploaded: false }));
  scheduleSync(1500);
  return id;
}

const urlCache = new Map();
export async function fileURL(id) {
  if (urlCache.has(id)) return urlCache.get(id);
  let f = await reqP((await txStore('files', 'readonly')).get(id));
  if (!f && navigator.onLine) {
    try {
      const r = await fetch('/files/' + id, { credentials: 'same-origin' });
      if (r.ok) {
        const blob = await r.blob();
        f = { id, blob, mime: blob.type, name: '', uploaded: true };
        await reqP((await txStore('files', 'readwrite')).put(f));
      }
    } catch (_) { /* offline */ }
  }
  if (!f) return null;
  const url = URL.createObjectURL(f.blob);
  urlCache.set(id, url);
  return url;
}

async function uploadPendingFiles() {
  const all = await reqP((await txStore('files', 'readonly')).getAll());
  for (const f of all) {
    if (f.uploaded) continue;
    const r = await fetch('/api/files/' + f.id, {
      method: 'PUT',
      credentials: 'same-origin',
      headers: { 'Content-Type': f.mime || 'application/octet-stream', 'X-File-Name': b64(f.name || '') },
      body: f.blob,
    });
    if (r.status === 401) throw new AuthError();
    if (r.status === 503) throw new TypeError('Server nicht verfügbar');
    if (!r.ok) throw new Error('Upload fehlgeschlagen (' + r.status + ')');
    f.uploaded = true;
    await reqP((await txStore('files', 'readwrite')).put(f));
  }
}

async function prefetchFiles() {
  // Alle in Seiten referenzierten Dateien lokal vorhalten (für Offline-Betrieb)
  const st = await txStore('files', 'readonly');
  const have = new Set(await reqP(st.getAllKeys()));
  const want = new Set();
  records.forEach(r => {
    if (r.type === 'page' && !r.deleted) (r.data.items || []).forEach(it => { if (it.file && !have.has(it.file)) want.add(it.file); });
  });
  for (const id of want) {
    if (!navigator.onLine) break;
    await fileURL(id);
  }
}

function b64(s) {
  const bytes = new TextEncoder().encode(s);
  let bin = '';
  bytes.forEach(b => { bin += String.fromCharCode(b); });
  return btoa(bin);
}

// ------------------------------------------------------------------ Sync
export class AuthError extends Error {}

let syncing = false;
let again = false;
let syncTimer = null;
let fastSync = false;
let lastSyncStart = 0;

export function scheduleSync(ms = 2000) {
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => sync(), ms);
}

// Schneller abgleichen, solange jemand anderes dieselbe Seite bearbeitet
export function setFastSync(on) {
  if (on && !fastSync) scheduleSync(300);
  fastSync = !!on;
}

const BATCH_BYTES = 20 * 1024 * 1024;
const TYPE_ORDER = { notebook: 0, section: 1, page: 2 };
const clone = o => (o === undefined || o === null ? o : JSON.parse(JSON.stringify(o)));

function wire(r) {
  return { id: r.id, type: r.type, parent: r.parent, data: r.data, updated: r.updated, deleted: !!r.deleted,
    deletedAt: r.deletedAt || null, batch: r.batch || null, baseRev: r.rev || 0 };
}

function fromServer(r, local) {
  return { id: r.id, type: r.type, parent: r.parent, nb: r.nb, data: r.data, updated: r.updated, modifiedBy: r.modifiedBy,
    deleted: r.deleted, deletedAt: r.deletedAt, deletedBy: r.deletedBy, batch: r.batch, rev: r.rev, dirty: false,
    base: r.type === 'page' ? clone(r.data) : undefined, lv: ((local && local.lv) || 0) + 1 };
}

async function syncBatch(batch, mergeFn) {
  const sent = new Map(batch.map(([r, w]) => [r.id, w]));
  const since = (await getMeta('rev')) || 0;
  const epoch = (await getMeta('epoch')) || '';
  const known = [];
  records.forEach(r => { if (r.type === 'notebook' && r.rev) known.push(r.id); });
  const t0 = Date.now();
  const res = await fetch('/api/sync', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ since, epoch, known, changes: batch.map(([, w]) => w) }),
  });
  if (res.status === 401) throw new AuthError();
  if (res.status === 503 && window.notizbuchDesktop) return 'noserver';
  if (!res.ok) throw new Error('Server antwortet mit ' + res.status);
  const out = await res.json();
  const t1 = Date.now();
  if (out.now) { clockOffset = Math.round(out.now - (t0 + t1) / 2); setMeta('clock', clockOffset); }
  if (out.epoch && out.epoch !== epoch) {
    // Server neu aufgesetzt/migriert: lokale Revisionsstände sind ungültig
    records.forEach(r => { r.rev = 0; });
    await setMeta('epoch', out.epoch);
  }
  const conflictKind = new Map((out.conflicts || []).map(c => [c.id, c.kind]));
  const changed = [];
  const merged = [];
  const touched = [];
  const returned = new Set();

  for (const r of out.records) {
    returned.add(r.id);
    const local = records.get(r.id);
    const kind = conflictKind.get(r.id);
    const w = sent.get(r.id);
    if (!local || !local.dirty) {
      const differs = !local || local.rev !== r.rev || local.deleted !== r.deleted || JSON.stringify(local.data) !== JSON.stringify(r.data);
      if (differs) { const n = fromServer(r, local); records.set(r.id, n); touched.push(n); changed.push(r.id); }
      continue;
    }
    if (w && !kind) {
      // Server hat unseren Stand übernommen
      local.rev = r.rev; local.nb = r.nb;
      if (r.type === 'page') local.base = clone(r.data);
      if (local.updated === w.updated && !!local.deleted === !!r.deleted) local.dirty = false;
      touched.push(local);
      continue;
    }
    if (kind === 'rejected' || (r.type !== 'page' && w)) {
      const n = fromServer(r, local); records.set(r.id, n); touched.push(n); changed.push(r.id);
      continue;
    }
    if (r.type !== 'page') continue;           // lokal geändert, wird später gesendet
    // ---- Seite: Konflikt oder lokal noch ungesendet -> zusammenführen
    const sDel = !!r.deleted, lDel = !!local.deleted;
    let keepLocal = true;
    if (sDel && !lDel) keepLocal = local.updated > (r.deletedAt || 0);         // nach dem Löschen geändert?
    else if (!sDel && lDel) keepLocal = (local.deletedAt || 0) > (r.updated || 0); // nach der Änderung gelöscht?
    else if (sDel && lDel) keepLocal = false;
    if (!keepLocal) { const n = fromServer(r, local); records.set(r.id, n); touched.push(n); changed.push(r.id); continue; }
    if (!lDel) local.data = mergeFn(local.base, r.data, local.data);
    local.base = clone(r.data);
    local.rev = r.rev; local.nb = r.nb;
    local.lv = (local.lv || 0) + 1;
    local.dirty = true;
    touched.push(local); changed.push(r.id); merged.push(r.id);
  }
  // Abgelehnt ohne Rückgabe = kein Zugriff (mehr) -> lokal verwerfen
  for (const [id, kind] of conflictKind) {
    if (kind === 'rejected' && !returned.has(id)) {
      const l = records.get(id);
      if (l) { records.delete(id); l._purge = true; touched.push(l); changed.push(id); }
    }
  }
  // Freigaben aktualisieren, nicht mehr zugängliche Notizbücher lokal entfernen
  if (Array.isArray(out.notebooks)) {
    notebooks = {};
    out.notebooks.forEach(n => { notebooks[n.id] = n; });
    setMeta('notebooks', notebooks);
    const gone = [];
    records.forEach(rec => {
      const nb = nbOf(rec) || rec.nb;
      if (rec.rev && nb && !notebooks[nb] && !(rec.dirty && !rec.rev)) gone.push(rec);
    });
    gone.forEach(rec => { records.delete(rec.id); rec._purge = true; touched.push(rec); changed.push(rec.id); });
  }
  if (out.users) setUsers(out.users);
  persist(touched);
  await flushWrites();
  await setMeta('rev', out.rev);
  return { changed, merged, conflicts: out.conflicts || [] };
}

let mergeImpl = null;
export function setMerge(fn) { mergeImpl = fn; }

export async function sync() {
  clearTimeout(syncTimer);
  if (syncing) { again = true; return; }
  if (!navigator.onLine) { setStatus({ state: 'offline' }); return; }
  syncing = true;
  lastSyncStart = Date.now();
  setStatus({ state: 'syncing', error: '' });
  try {
    await flushWrites();
    await uploadPendingFiles();
    const changed = [];
    const merged = [];
    for (let round = 0; round < 4; round++) {
      // In Paketen senden (Cloudflare begrenzt eine Anfrage auf 100 MB); übergeordnete Einträge zuerst
      const dirty = [];
      records.forEach(r => { if (r.dirty) dirty.push(r); });
      dirty.sort((a, b) => TYPE_ORDER[a.type] - TYPE_ORDER[b.type]);
      const batches = [];
      let cur = [], size = 0;
      for (const r of dirty) {
        const w = wire(r);
        const n = JSON.stringify(w).length;
        if (cur.length && size + n > BATCH_BYTES) { batches.push(cur); cur = []; size = 0; }
        cur.push([r, w]); size += n;
      }
      batches.push(cur); // auch ohne Änderungen einmal abfragen
      let mergedThisRound = 0;
      for (const batch of batches) {
        const r = await syncBatch(batch, mergeImpl || ((b, s) => s));
        if (r === 'noserver') { setStatus({ state: 'offline' }); return; }
        changed.push(...r.changed);
        merged.push(...r.merged);
        mergedThisRound += r.merged.length;
      }
      if (!mergedThisRound) break;   // zusammengeführte Seiten sofort erneut senden
    }
    const t = Date.now();
    await setMeta('lastSync', t);
    countPending();
    setStatus({ state: 'ok', lastSync: t });
    if (changed.length) emit({ kind: 'remote', ids: [...new Set(changed)], merged: [...new Set(merged)] });
    prefetchFiles().catch(() => {});
  } catch (e) {
    if (e instanceof AuthError) setStatus({ state: 'auth', error: 'Anmeldung erforderlich' });
    else if (!navigator.onLine || e instanceof TypeError) setStatus({ state: 'offline', error: '' });
    else setStatus({ state: 'error', error: String(e.message || e) });
  } finally {
    syncing = false;
    if (again) { again = false; scheduleSync(500); }
  }
}

export function startAutoSync() {
  window.addEventListener('online', () => sync());
  window.addEventListener('offline', () => setStatus({ state: 'offline' }));
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sync(); else flushWrites(); });
  window.addEventListener('pagehide', () => flushWrites());
  setInterval(() => {
    const every = fastSync ? 4000 : 60000;
    if (navigator.onLine && !syncing && Date.now() - lastSyncStart > every) sync();
  }, 1000);
  sync();
}

// Alle lokalen Daten entfernen (Benutzerwechsel)
export async function wipeLocal() {
  const d = await openDB();
  await new Promise((res, rej) => {
    const t = d.transaction(['records', 'files', 'meta'], 'readwrite');
    ['records', 'files', 'meta'].forEach(n => t.objectStore(n).clear());
    t.oncomplete = res; t.onerror = () => rej(t.error);
  });
  records.clear();
  writeQueue.clear();
}

// Beim Wechsel auf einen anderen Server alle lokalen Daten dorthin übertragen
export async function resetForNewServer() {
  await setMeta('rev', 0);
  records.forEach(r => { r.rev = 0; r.dirty = true; writeQueue.set(r.id, r); });
  const all = await reqP((await txStore('files', 'readonly')).getAll());
  const st = await txStore('files', 'readwrite');
  for (const f of all) { f.uploaded = false; st.put(f); }
  countPending();
  await flushWrites();
  scheduleSync(500);
}

// ------------------------------------------------------------------ Server-API
export async function api(path, opts = {}) {
  const r = await fetch(path, {
    credentials: 'same-origin',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  let j = {};
  try { j = await r.json(); } catch (_) { /* leer */ }
  if (!r.ok) { const err = new Error(j.error || ('Fehler ' + r.status)); err.data = j; err.status = r.status; throw err; }
  return j;
}

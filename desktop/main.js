// Notizbuch – Windows-Client
// Die Oberfläche ist fest eingebaut und läuft komplett lokal. Nur /api/* und
// /files/* werden an den Notizbuch-Server auf der Synology weitergereicht.
// Ist die Synology nicht erreichbar, schlägt nur der Sync fehl – die App
// arbeitet normal weiter und gleicht später automatisch ab.
const { app, BrowserWindow, protocol, ipcMain, shell, Menu, session } = require('electron');
const path = require('path');
const fs = require('fs');
const https = require('https');
const http = require('http');
const tls = require('tls');
const net = require('net');

// ------------------------------------------------------------- Protokoll (%APPDATA%\Notizbuch\notizbuch.log)
let logFile = null;
function log(...a) {
  try {
    if (!logFile) logFile = path.join(app.getPath('userData'), 'notizbuch.log');
    const line = new Date().toISOString() + ' [' + process.pid + '] ' + a.map(x => x instanceof Error ? (x.stack || x.message)
      : typeof x === 'string' ? x : JSON.stringify(x)).join(' ') + '\n';
    try { if (fs.statSync(logFile).size > 1024 * 1024) fs.renameSync(logFile, logFile + '.1'); } catch (_) { /* neu */ }
    fs.appendFileSync(logFile, line);
  } catch (_) { /* Protokoll darf nie stören */ }
}
// Unerwartete Fehler nicht als Absturz-Fenster zeigen, sondern protokollieren
process.on('uncaughtException', e => log('FEHLER (nicht abgefangen):', e));
process.on('unhandledRejection', e => log('FEHLER (Promise):', e));

const SCHEME = 'notizbuch';
const ORIGIN = SCHEME + '://app';
const STATIC_DIR = path.join(__dirname, 'static');
const SHELL_API = 3;               // Schnittstelle zwischen Programm und Oberfläche (preload); 3 = Umwandlung in PDF
let activeStatic = STATIC_DIR;     // mitgelieferte oder per Update geladene Oberfläche

protocol.registerSchemesAsPrivileged([{
  scheme: SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
}]);

// ------------------------------------------------------------- Konfiguration
let configPath;
let config = { servers: [], cookie: '', bounds: null, pins: {} };

function loadConfig() {
  configPath = path.join(app.getPath('userData'), 'config.json');
  try { config = Object.assign(config, JSON.parse(fs.readFileSync(configPath, 'utf8'))); } catch (_) { /* erster Start */ }
  if (config.server && !config.servers.length) config.servers = [config.server]; // Version 1.1/1.2
  delete config.server;
  config.pins = config.pins || {};
  for (const k of Object.keys(config.pins)) if (typeof config.pins[k] !== 'object') delete config.pins[k];
}
function saveConfig() {
  try { fs.writeFileSync(configPath, JSON.stringify(config, null, 2)); } catch (e) { console.error('Konfiguration nicht gespeichert:', e); }
}

function normalizeList(s) {
  return String(s || '').split(/[,;\s]+/).map(normalizeServer).filter(Boolean)
    .filter((v, i, a) => a.indexOf(v) === i);
}

function normalizeServer(s) {
  s = String(s || '').trim();
  if (!s) return '';
  // Standard ist HTTPS (z. B. Cloudflare-Tunnel mit echtem Zertifikat)
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  try { return new URL(s).origin; } catch (_) { return ''; }
}

// ------------------------------------------------------------- Protokoll
const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
};

async function serveStatic(pathname) {
  if (pathname === '/' || pathname === '') pathname = '/index.html';
  const rel = path.normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  const full = path.join(activeStatic, rel);
  if (!full.startsWith(activeStatic) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
    return new Response('Nicht gefunden', { status: 404 });
  }
  const data = await fs.promises.readFile(full);
  return new Response(data, { status: 200, headers: { 'Content-Type': STATIC_TYPES[path.extname(full)] || 'application/octet-stream' } });
}

let lastGood = 0; // zuletzt funktionierende Adresse zuerst versuchen

// HTTPS-Anfragen mit Zertifikatsprüfung im TLS-Handshake (vor dem Senden von Daten):
//  * gültiges Zertifikat einer öffentlichen CA (z. B. Cloudflare) -> normal geprüft
//  * selbstsigniertes Zertifikat der NAS -> nur, wenn genau dieses Zertifikat
//    (SHA-256-Fingerabdruck) vom Benutzer bestätigt wurde
const CERT_ERRORS = new Set(['DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID', 'CERT_UNTRUSTED', 'CERT_SIGNATURE_FAILURE', 'CERT_REJECTED']);

function pinOf(host) {
  const p = config.pins[host];
  return p && typeof p === 'object' ? p : null;
}

function caList() {
  const pins = Object.values(config.pins || {}).filter(p => p && p.pem).map(p => p.pem);
  return [...tls.rootCertificates, ...pins];
}

function toPem(raw) {
  return '-----BEGIN CERTIFICATE-----\n' + raw.toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END CERTIFICATE-----\n';
}

// Liest nur das Zertifikat des Servers aus – es werden KEINE Daten gesendet.
function probeCert(u) {
  return new Promise(resolve => {
    const sock = tls.connect({ host: u.hostname, port: u.port || 443, rejectUnauthorized: false,
      servername: net.isIP(u.hostname) ? undefined : u.hostname, timeout: 8000 }, () => {
      const c = sock.getPeerCertificate();
      sock.destroy();
      resolve(c && c.raw ? { fingerprint: c.fingerprint256, pem: toPem(c.raw), subject: c.subject && c.subject.CN, issuer: c.issuer && c.issuer.CN } : null);
    });
    sock.on('error', () => resolve(null));
    sock.on('timeout', () => { sock.destroy(); resolve(null); });
  });
}

function request(base, pathAndQuery, { method, headers, body, timeout }) {
  return new Promise((resolve, reject) => {
    const u = new URL(pathAndQuery, base);
    const isHttps = u.protocol === 'https:';
    const opts = {
      method, hostname: u.hostname, port: u.port || (isHttps ? 443 : 80), path: u.pathname + u.search,
      headers: Object.assign({}, headers, body ? { 'content-length': body.length } : {}),
      timeout, agent: false,
    };
    if (isHttps) {
      opts.rejectUnauthorized = true;
      opts.ca = caList();
      opts.servername = net.isIP(u.hostname) ? undefined : u.hostname;
      opts.checkServerIdentity = (host, cert) => {
        const pin = pinOf(u.hostname);
        if (pin && cert.fingerprint256 === pin.fingerprint) return undefined;
        return tls.checkServerIdentity(host, cert);
      };
    }
    const req = (isHttps ? https : http).request(opts, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Zeitüberschreitung')));
    req.on('error', async e => {
      if (isHttps && CERT_ERRORS.has(e.code)) {
        const c = await probeCert(u);
        if (c) {
          pendingCert = { host: u.hostname, fingerprint: c.fingerprint, fingerprintHex: c.fingerprint, pem: c.pem,
            subject: c.subject || '', issuer: c.issuer || '', changed: !!pinOf(u.hostname), reason: e.code };
        }
      }
      reject(e);
    });
    if (body) req.write(body);
    req.end();
  });
}

async function proxy(req, url) {
  if (!config.servers.length) {
    return Response.json({ error: 'Keine Server-Adresse eingestellt' }, { status: 503 });
  }
  const headers = new Headers();
  for (const h of ['content-type', 'x-file-name', 'accept']) {
    const v = req.headers.get(h);
    if (v) headers.set(h, v);
  }
  if (config.cookie) headers.set('cookie', 'nb_session=' + config.cookie);
  const body = ['GET', 'HEAD'].includes(req.method) ? undefined : Buffer.from(await req.arrayBuffer());
  const hdrs = {};
  headers.forEach((v, k) => { hdrs[k] = v; });
  const order = config.servers.map((_, i) => (i + lastGood) % config.servers.length);
  let res = null, lastErr = null;
  for (const i of order) {
    try {
      // Kurzer Timeout, damit unterwegs schnell auf die nächste Adresse gewechselt wird
      res = await request(config.servers[i], url.pathname + url.search,
        { method: req.method, headers: hdrs, body, timeout: order.length > 1 ? 8000 : 20000 });
      lastGood = i;
      break;
    } catch (e) {
      lastErr = e;
    }
  }
  if (!res) throw lastErr || new Error('nicht erreichbar');
  let sc = res.headers['set-cookie'];
  sc = Array.isArray(sc) ? sc.join('; ') : sc;
  if (sc) {
    const m = /nb_session=([^;]*)/.exec(sc);
    if (m) {
      const gone = /max-age=0/i.test(sc) || !m[1];
      config.cookie = gone ? '' : m[1];
      saveConfig();
    }
  }
  const out = new Headers();
  for (const h of ['content-type', 'content-disposition', 'cache-control']) {
    const v = res.headers[h];
    if (v) out.set(h, Array.isArray(v) ? v[0] : v);
  }
  const noBody = req.method === 'HEAD' || res.status === 204 || res.status === 304;
  return new Response(noBody ? null : res.body, { status: res.status, headers: out });
}

// ------------------------------------------------------------- Zertifikate
// Gültige Zertifikate (z. B. Cloudflare) werden normal geprüft. Ein selbstsigniertes
// Zertifikat der NAS wird nur akzeptiert, wenn der Benutzer genau diesen
// Fingerabdruck einmal bestätigt hat (Zertifikats-Pinning, „trust on first use“).
// Die Prüfung steckt in request().
let pendingCert = null;

function registerProtocol() {
  protocol.handle(SCHEME, async (req) => {
    const url = new URL(req.url);
    if (url.host !== 'app') return new Response('Nicht gefunden', { status: 404 });
    if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/files/')) {
      try {
        return await proxy(req, url);
      } catch (e) {
        // Synology nicht erreichbar -> Netzwerkfehler, die App wechselt auf „Offline“
        return Response.error();
      }
    }
    return serveStatic(url.pathname);
  });
}

// ------------------------------------------------------------- Fenster
let win;

function createWindow() {
  const b = config.bounds || { width: 1400, height: 900 };
  win = new BrowserWindow({
    width: b.width, height: b.height, x: b.x, y: b.y,
    minWidth: 480, minHeight: 400,
    title: 'Notizbuch',
    icon: path.join(__dirname, 'build', 'icon.png'),
    backgroundColor: '#f4f1ec',
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: true,
    },
  });
  if (config.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.loadURL(ORIGIN + '/');

  const remember = () => {
    if (!win || win.isDestroyed()) return;
    config.maximized = win.isMaximized();
    if (!win.isMaximized() && !win.isMinimized()) config.bounds = win.getBounds();
    saveConfig();
  };
  win.on('resize', remember);
  win.on('move', remember);
  win.on('close', remember);

  // Links (http/https/mailto) im Standardbrowser öffnen
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?|mailto):/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (url.startsWith(ORIGIN + '/api/backup')) return; // Backup-Download
    if (!url.startsWith(ORIGIN)) { e.preventDefault(); if (/^(https?|mailto):/i.test(url)) shell.openExternal(url); }
  });
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12' && input.control && input.shift) win.webContents.toggleDevTools();
  });
}

// ------------------------------------------------------------- IPC
ipcMain.handle('nb:getServer', () => config.servers.join(', '));
ipcMain.handle('nb:setServer', (_e, s) => {
  const list = normalizeList(s);
  if (!list.length) return { ok: false, error: 'Ungültige Adresse' };
  config.servers = list;
  lastGood = 0;
  saveConfig();
  return { ok: true, server: list.join(', ') };
});
ipcMain.handle('nb:pendingCert', () => pendingCert);
ipcMain.handle('nb:trustCert', (_e, host, fingerprint) => {
  if (!pendingCert || pendingCert.host !== host || pendingCert.fingerprint !== fingerprint) return false;
  config.pins[host] = { fingerprint, pem: pendingCert.pem };
  pendingCert = null;
  saveConfig();
  return true;
});
ipcMain.handle('nb:version', () => app.getVersion());
ipcMain.handle('nb:checkUpdates', () => checkUpdates(true));
ipcMain.handle('nb:installUpdate', () => installAppUpdate());
ipcMain.handle('nb:reloadUi', () => { pickStatic(); if (win) win.webContents.reloadIgnoringCache(); return true; });
ipcMain.handle('nb:uiInfo', () => ({ app: app.getVersion(), ui: (uiMeta && uiMeta.version) || app.getVersion(), updatedUi: activeStatic !== STATIC_DIR }));

// ------------------------------------------------------------- Word/Excel -> PDF (für „Als Ausdruck einfügen“)
// Nutzt das installierte Microsoft Office (Word/Excel/PowerPoint) oder LibreOffice auf dem PC.
const { execFile } = require('child_process');
const os = require('os');
const MS_KIND = { doc: 'word', docx: 'word', rtf: 'word', odt: 'word', txt: 'word', xls: 'excel', xlsx: 'excel', ods: 'excel', csv: 'excel', ppt: 'ppt', pptx: 'ppt', odp: 'ppt' };

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, timeout: 180000, ...opts }, (err, stdout, stderr) => err ? reject(new Error((stderr || err.message || '').toString().trim().slice(0, 300))) : resolve(stdout));
  });
}

function findSoffice() {
  const c = process.platform === 'win32'
    ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], 'C:\\Program Files'].filter(Boolean).map(p => path.join(p, 'LibreOffice', 'program', 'soffice.exe'))
    : ['/usr/bin/soffice', '/usr/lib/libreoffice/program/soffice', '/opt/libreoffice/program/soffice', '/Applications/LibreOffice.app/Contents/MacOS/soffice'];
  return c.find(p => { try { return fs.statSync(p).isFile(); } catch (_) { return false; } }) || null;
}

async function viaLibreOffice(file, dir) {
  const exe = findSoffice();
  if (!exe) throw new Error('LibreOffice nicht installiert');
  // eigenes Profil, damit es auch klappt, wenn LibreOffice gerade offen ist
  const profile = require('url').pathToFileURL(path.join(app.getPath('userData'), 'lo-profile')).href;
  await run(exe, ['-env:UserInstallation=' + profile, '--headless', '--norestore', '--convert-to', 'pdf', '--outdir', dir, file]);
  const out = path.join(dir, path.basename(file).replace(/\.[^.]+$/, '') + '.pdf');
  if (!fs.existsSync(out)) throw new Error('LibreOffice hat kein PDF erzeugt');
  return out;
}

async function viaMsOffice(file, dir, kind) {
  if (process.platform !== 'win32') throw new Error('Microsoft Office nur unter Windows');
  const out = path.join(dir, 'office-out.pdf');
  const scripts = {
    word: "$a=New-Object -ComObject Word.Application;$a.Visible=$false;$a.DisplayAlerts=0;try{$d=$a.Documents.Open($env:NB_IN,$false,$true);$d.ExportAsFixedFormat($env:NB_OUT,17);$d.Close(0)}finally{$a.Quit()}",
    excel: "$a=New-Object -ComObject Excel.Application;$a.Visible=$false;$a.DisplayAlerts=$false;try{$w=$a.Workbooks.Open($env:NB_IN,0,$true);$w.ExportAsFixedFormat(0,$env:NB_OUT);$w.Close($false)}finally{$a.Quit()}",
    ppt: "$a=New-Object -ComObject PowerPoint.Application;try{$p=$a.Presentations.Open($env:NB_IN,-1,0,0);$p.SaveAs($env:NB_OUT,32);$p.Close()}finally{$a.Quit()}",
  };
  await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', "$ErrorActionPreference='Stop';" + scripts[kind]],
    { env: { ...process.env, NB_IN: file, NB_OUT: out } });
  if (!fs.existsSync(out)) throw new Error('Office hat kein PDF erzeugt');
  return out;
}

async function convertToPdf(bytes, name) {
  const ext = (String(name || '').match(/\.([a-z0-9]+)$/i) || [])[1];
  const kind = ext && MS_KIND[ext.toLowerCase()];
  if (!kind) return { ok: false, error: 'Dateityp wird nicht umgewandelt' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'notizbuch-pdf-'));
  try {
    const file = path.join(dir, 'dokument.' + ext.toLowerCase());
    fs.writeFileSync(file, Buffer.from(bytes));
    // Microsoft-Formate zuerst mit Microsoft Office, ODF zuerst mit LibreOffice
    const order = ['odt', 'ods', 'odp'].includes(ext.toLowerCase()) ? ['lo', 'ms'] : ['ms', 'lo'];
    const errors = [];
    for (const how of order) {
      try {
        const out = how === 'ms' ? await viaMsOffice(file, dir, kind) : await viaLibreOffice(file, dir);
        return { ok: true, pdf: new Uint8Array(fs.readFileSync(out)), via: how === 'ms' ? 'Microsoft Office' : 'LibreOffice' };
      } catch (e) { errors.push(String(e.message || e)); }
    }
    log('Umwandlung in PDF fehlgeschlagen:', name, errors.join('; '));
    return { ok: false, error: 'Kein Office-Programm zum Umwandeln gefunden (' + errors.join('; ') + ')' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
ipcMain.handle('nb:convertToPdf', (_e, bytes, name) => convertToPdf(bytes, name));
ipcMain.handle('nb:openLog', async () => { log('Protokoll geöffnet'); const e = await shell.openPath(path.join(app.getPath('userData'), 'notizbuch.log')); return !e; });

// ------------------------------------------------------------- Updates von der Synology
// 1) Oberfläche: einzelne Dateien mit SHA-256-Prüfsumme, wird beim nächsten Neuladen aktiv
// 2) Programm: kompletter Installer aus der SPK, SHA-512-geprüft, stille Installation
const crypto = require('crypto');
const { spawn } = require('child_process');
const UI_ROOT = () => path.join(app.getPath('userData'), 'ui');
let uiMeta = null;
let pendingApp = null;
let checking = false;

function cmpVer(a, b) {
  const pa = String(a).split(/[.-]/).map(n => parseInt(n, 10) || 0), pb = String(b).split(/[.-]/).map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) { const d = (pa[i] || 0) - (pb[i] || 0); if (d) return d > 0 ? 1 : -1; }
  return 0;
}

function hashTree(dir) {
  const files = {};
  const walk = (d, pre) => {
    for (const n of fs.readdirSync(d)) {
      const full = path.join(d, n), rel = pre ? pre + '/' + n : n;
      if (fs.statSync(full).isDirectory()) walk(full, rel);
      else if (rel !== 'sw.js' && rel !== '.meta.json') files[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    }
  };
  walk(dir, '');
  const joined = Object.keys(files).sort().map(k => k + ':' + files[k] + '\n').join('');
  return crypto.createHash('sha256').update(joined).digest('hex');
}

// Jede geladene Oberfläche liegt in einem eigenen Ordner (ui/v-<hash>). Die laufende App liest
// weiter aus ihrem Ordner; erst beim Neuladen/Neustart wird auf die neue umgeschaltet.
// ui/active.json = aktive Fassung, ui/next.json = geladen, wartet auf Neuladen.
let pendingHash = null;
function readJson(f) { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (_) { return null; } }
function usable(dir) {
  const meta = readJson(path.join(dir, '.meta.json'));
  return meta && meta.shellApi <= SHELL_API && cmpVer(meta.version, app.getVersion()) >= 0 && fs.existsSync(path.join(dir, 'index.html')) ? meta : null;
}
function pickStatic() {
  const root = UI_ROOT();
  // wartende Fassung jetzt aktivieren
  const next = readJson(path.join(root, 'next.json'));
  if (next && next.dir && usable(path.join(root, next.dir))) {
    try { fs.writeFileSync(path.join(root, 'active.json'), JSON.stringify({ dir: next.dir })); } catch (_) { /* egal */ }
  }
  try { fs.rmSync(path.join(root, 'next.json'), { force: true }); } catch (_) { /* egal */ }
  pendingHash = null;
  activeStatic = STATIC_DIR; uiMeta = null;
  const act = readJson(path.join(root, 'active.json'));
  const candidates = [act && act.dir, 'current'].filter(Boolean);   // „current“: Ablage älterer Versionen
  for (const d of candidates) {
    const dir = path.join(root, d), meta = usable(dir);
    if (meta) { activeStatic = dir; uiMeta = meta; break; }
  }
  // alte Fassungen aufräumen
  try {
    for (const n of fs.readdirSync(root)) {
      const full = path.join(root, n);
      if (fs.statSync(full).isDirectory() && full !== activeStatic && (n.startsWith('v-') || n.startsWith('tmp-') || n === 'current')) fs.rmSync(full, { recursive: true, force: true });
    }
  } catch (_) { /* noch kein Ordner */ }
}

let bundledHash = null;
function activeHash() {
  if (uiMeta && uiMeta.hash) return uiMeta.hash;
  if (!bundledHash) bundledHash = hashTree(STATIC_DIR);
  return bundledHash;
}

async function serverGet(p, timeout = 15000) {
  let lastErr = null;
  const order = config.servers.map((_, i) => (i + lastGood) % config.servers.length);
  for (const i of order) {
    try {
      const res = await request(config.servers[i], p, { method: 'GET', headers: {}, timeout });
      if (res.status !== 200) throw new Error('HTTP ' + res.status);
      lastGood = i;
      return res.body;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('kein Server');
}

function notify(data) { if (win && !win.isDestroyed()) win.webContents.send('nb:update', data); }

async function checkUpdates(manual = false) {
  if (!config.servers.length) return { state: 'noserver' };
  if (checking) return { state: 'busy' };
  checking = true;
  try {
    const info = JSON.parse((await serverGet('/api/client')).toString('utf8'));
    if (info.app && cmpVer(info.app.version, app.getVersion()) > 0) {
      pendingApp = info.app;
      notify({ kind: 'app', version: info.app.version, size: info.app.size });
      return { state: 'app', version: info.app.version };
    }
    const ui = info.ui;
    if (ui && cmpVer(info.version, app.getVersion()) >= 0 && ui.shellApi <= SHELL_API && ui.hash !== activeHash()) {
      if (pendingHash === ui.hash) return { state: 'ui-ready' };
      await downloadUi(ui, info.version);
      notify({ kind: 'ui', version: info.version });
      return { state: 'ui', version: info.version };
    }
    return { state: 'current', version: app.getVersion() };
  } catch (e) {
    log('Update-Prüfung:', String(e.message || e));
    if (manual) return { state: 'error', error: String(e.message || e) };
    return { state: 'offline' };
  } finally {
    checking = false;
  }
}

async function downloadUi(ui, version) {
  const root = UI_ROOT();
  const tmp = path.join(root, 'tmp-' + Date.now());
  fs.mkdirSync(tmp, { recursive: true });
  try {
    for (const [rel, sum] of Object.entries(ui.files)) {
      if (rel.includes('..') || path.isAbsolute(rel)) throw new Error('ungültiger Pfad ' + rel);
      const data = await serverGet('/' + rel.split('/').map(encodeURIComponent).join('/'));
      if (crypto.createHash('sha256').update(data).digest('hex') !== sum) throw new Error('Prüfsumme falsch: ' + rel);
      const out = path.join(tmp, rel);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, data);
    }
    if (hashTree(tmp) !== ui.hash) throw new Error('Gesamtprüfsumme falsch');
    fs.writeFileSync(path.join(tmp, '.meta.json'), JSON.stringify({ hash: ui.hash, version, shellApi: ui.shellApi, loaded: Date.now() }));
    const name = 'v-' + ui.hash.slice(0, 16);
    const dest = path.join(root, name);
    if (dest === activeStatic) throw new Error('bereits aktiv');
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(tmp, dest);
    fs.writeFileSync(path.join(root, 'next.json'), JSON.stringify({ dir: name }));
    pendingHash = ui.hash;                // aktiv erst nach dem Neuladen – die laufende Oberfläche bleibt unverändert
    log('Oberfläche', version, 'geladen (' + name + '), aktiv nach dem Neuladen');
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

function downloadToFile(base, p, file, total) {
  return new Promise((resolve, reject) => {
    const u = new URL(p, base);
    const opts = { method: 'GET', hostname: u.hostname, port: u.port || 443, path: u.pathname, agent: false, timeout: 60000,
      rejectUnauthorized: true, ca: caList(), servername: net.isIP(u.hostname) ? undefined : u.hostname,
      checkServerIdentity: (host, cert) => { const pin = pinOf(u.hostname); return pin && cert.fingerprint256 === pin.fingerprint ? undefined : tls.checkServerIdentity(host, cert); } };
    const req = (u.protocol === 'https:' ? https : http).request(opts, res => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error('HTTP ' + res.statusCode)); }
      const out = fs.createWriteStream(file);
      const h = crypto.createHash('sha512');
      let got = 0, lastPct = -1;
      res.on('data', c => {
        h.update(c); got += c.length;
        const pct = total ? Math.floor(got * 100 / total) : 0;
        if (pct !== lastPct) { lastPct = pct; notify({ kind: 'progress', pct }); }
      });
      res.pipe(out);
      out.on('finish', () => resolve({ sha512: h.digest('base64'), size: got }));
      out.on('error', reject);
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('Zeitüberschreitung')));
    req.on('error', reject);
    req.end();
  });
}

// Nur EINE Installation zur Zeit (mehrere Update-Hinweise kurz nacheinander dürfen sich nicht ins Gehege kommen)
let installing = null;
function installAppUpdate() {
  if (!installing) installing = doInstallAppUpdate().finally(() => { installing = null; });
  return installing;
}

async function doInstallAppUpdate() {
  if (!pendingApp) { const r = await checkUpdates(true); if (r.state !== 'app') return r; }
  const info = pendingApp;
  // eigener Dateiname je Versuch: nie eine Datei überschreiben, die gerade benutzt wird
  const file = path.join(app.getPath('temp'), 'Notizbuch-Update-' + info.version + '-' + Date.now() + '.exe');
  let lastErr = null;
  const order = config.servers.map((_, i) => config.servers[(i + lastGood) % config.servers.length]);
  for (const base of order) {
    try {
      const r = await downloadToFile(base, '/client/' + encodeURIComponent(info.file), file, info.size);
      if (r.size !== info.size || r.sha512 !== info.sha512) throw new Error('Prüfsumme des Installers stimmt nicht');
      if (!fs.existsSync(file)) throw new Error('Installer wurde nach dem Herunterladen entfernt (Virenschutz?)');
      notify({ kind: 'installing', version: info.version });
      log('Programm-Update', info.version, 'geladen und geprüft:', file);
      if (process.env.NOTIZBUCH_TEST_NO_SPAWN) return { state: 'verified', file };
      // Stille Installation (NSIS), danach startet das Programm neu
      const started = await new Promise(resolve => {
        let child;
        try { child = spawn(file, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore' }); } catch (e) { return resolve(e); }
        child.once('error', e => resolve(e));         // kein Absturz-Fenster mehr, sondern Meldung in der App
        child.once('spawn', () => resolve(null));
      });
      if (started) throw new Error('Installer konnte nicht gestartet werden: ' + (started.code || started.message));
      setTimeout(() => app.quit(), 500);
      return { state: 'installing' };
    } catch (e) { lastErr = e; try { fs.unlinkSync(file); } catch (_) { /* egal */ } }
  }
  const msg = String((lastErr && lastErr.message) || lastErr);
  log('Programm-Update fehlgeschlagen:', msg);
  notify({ kind: 'error', error: msg });
  return { state: 'error', error: msg };
}

// ------------------------------------------------------------- Start
// Lebenszeichen: Eine laufende Instanz schreibt alle 3 s instance.json. Startet man das Notizbuch
// erneut und die alte Instanz reagiert nicht mehr (hängt), wird sie beendet und neu gestartet.
const ALIVE = () => path.join(app.getPath('userData'), 'instance.json');
function heartbeat() { try { fs.writeFileSync(ALIVE(), JSON.stringify({ pid: process.pid, t: Date.now(), v: app.getVersion() })); } catch (_) { /* egal */ } }

function killOtherInstances(info) {
  return new Promise(resolve => {
    if (info && info.pid) {
      log('Alte Instanz', info.pid, 'reagiert nicht mehr (letztes Lebenszeichen vor', Math.round((Date.now() - info.t) / 1000), 's) – wird beendet');
      try { process.kill(info.pid, 'SIGKILL'); } catch (e) { log('Beenden fehlgeschlagen:', e.message); }
    }
    if (process.platform === 'win32') {
      // ältere Versionen ohne Lebenszeichen: alle anderen Notizbuch-Prozesse beenden
      const exe = path.basename(process.execPath);
      execFile('taskkill', ['/F', '/T', '/IM', exe, '/FI', 'PID ne ' + process.pid], { windowsHide: true }, (err, out) => {
        log('taskkill:', (out || '').toString().trim() || (err && err.message) || 'ok');
        resolve();
      });
    } else resolve();
  });
}

function startApp() {
  heartbeat();
  setInterval(heartbeat, 3000);
  // nur für Tests: Hauptprozess blockieren wie ein hängendes Fehlerfenster
  if (process.env.NOTIZBUCH_TEST_HANG_AFTER) setTimeout(() => { log('TEST: blockiere'); for (;;) { /* hängt */ } }, +process.env.NOTIZBUCH_TEST_HANG_AFTER);
  app.on('second-instance', () => {
    log('Zweiter Start – Fenster nach vorne');
    if (!win || win.isDestroyed()) { createWindow(); return; }
    if (win.isMinimized()) win.restore();
    win.show(); win.focus();
  });
  app.whenReady().then(() => {
    loadConfig();
    log('Start', app.getVersion(), process.platform, process.arch, 'Server:', config.servers.length ? config.servers.join(', ') : '(keiner)');
    Menu.setApplicationMenu(null);
    registerProtocol();
    session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => cb(['clipboard-read', 'clipboard-sanitized-write', 'persistent-storage'].includes(perm)));
    pickStatic();
    log('Oberfläche:', activeStatic === STATIC_DIR ? 'mitgeliefert' : activeStatic, uiMeta ? uiMeta.version : app.getVersion());
    createWindow();
    // Nach Updates suchen: kurz nach dem Start und dann alle 4 Stunden
    setTimeout(() => checkUpdates(false), 8000);
    setInterval(() => checkUpdates(false), 4 * 3600 * 1000);
  });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => { log('Beendet'); try { const i = readJson(ALIVE()); if (i && i.pid === process.pid) fs.rmSync(ALIVE(), { force: true }); } catch (_) { /* egal */ } });
}

if (app.requestSingleInstanceLock()) {
  startApp();
} else {
  const info = readJson(ALIVE());
  const alive = info && info.pid !== process.pid && Date.now() - info.t < 12000;
  if (alive) {
    app.quit();                        // läuft und reagiert – sie holt ihr Fenster selbst nach vorne
  } else {
    // keine oder hängende Instanz: kurz warten (vielleicht beendet sie sich gerade), sonst beenden
    setTimeout(async () => {
      if (app.requestSingleInstanceLock()) { log('Sperre nach Wartezeit frei'); startApp(); return; }
      await killOtherInstances(info);
      setTimeout(() => {
        if (app.requestSingleInstanceLock()) { log('Hängende Instanz beendet – starte'); startApp(); }
        else if (!process.argv.includes('--nb-relaunched')) {
          log('Sperre weiterhin belegt – Neustart');
          app.relaunch({ args: process.argv.slice(1).concat('--nb-relaunched') }); app.exit(0);
        } else {
          // nur ein Versuch – kein endloses Neustarten
          log('Alte Instanz lässt sich nicht beenden – Hinweis an den Benutzer');
          app.whenReady().then(() => {
            require('electron').dialog.showMessageBoxSync({ type: 'warning', title: 'Notizbuch', buttons: ['OK'],
              message: 'Das Notizbuch läuft noch im Hintergrund und reagiert nicht.',
              detail: 'Bitte im Task-Manager alle „Notizbuch“-Prozesse beenden oder den PC neu starten und das Notizbuch danach wieder öffnen.' });
            app.exit(0);
          });
        }
      }, 1500);
    }, 2500);
  }
}

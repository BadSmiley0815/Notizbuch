#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Notizbuch – Sync-Server für die offline-first Notiz-App.

* Anmeldung mit den Benutzerkonten der Synology (DSM-Anmelde-API inkl. 2FA)
* Gemeinsame Datenbank; jedes Notizbuch gehört einem Benutzer und kann für
  weitere DSM-Benutzer freigegeben werden
* Zusammenführen gleichzeitiger Änderungen übernimmt der Client (3-Wege-Merge
  auf Element-Ebene); der Server erkennt Konflikte und liefert den aktuellen Stand
* Löschen vs. Ändern: die zeitlich letzte Aktion zählt
* Papierkorb (30 Tage), Seitenverlauf (30 Tage), Anwesenheit

Nur Python-Standardbibliothek (läuft mit dem Python 3.8 aus DSM 7).

Umgebungsvariablen:
  NOTES_DATA      Datenverzeichnis                     (Standard: ./data)
  NOTES_PORT      TCP-Port                             (Standard: 8765)
  NOTES_HOST      Bind-Adresse                         (Standard: 0.0.0.0)
  NOTES_DSM_URL   DSM-Adresse(n) für die Anmeldung, durch Komma getrennt
                  (Standard: https://127.0.0.1:5001)
  NOTES_ALLOWED   Datei mit erlaubten DSM-Benutzern, einer pro Zeile
  NOTES_TLS_CERT  Zertifikat (PEM) – wenn gesetzt, läuft der Server nur per HTTPS
  NOTES_TLS_KEY   privater Schlüssel (PEM)
"""
import base64
import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import shutil
import sqlite3
import ssl
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import mcp

VERSION = "1.10.1"
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC_DIR = os.path.join(BASE_DIR, "static")
CLIENT_DIR = os.path.join(BASE_DIR, "client")      # Windows-Installer und Android-App für automatische Updates
DATA_DIR = os.environ.get("NOTES_DATA", os.path.join(BASE_DIR, "data"))
USERS_DIR = os.path.join(DATA_DIR, "users")          # Version 1.1/1.2 (wird migriert)
FILES_DIR = os.path.join(DATA_DIR, "files")
DB_PATH = os.path.join(DATA_DIR, "shared.db")
SECRET_PATH = os.path.join(DATA_DIR, "secret.key")
PORT = int(os.environ.get("NOTES_PORT", "8765"))
HOST = os.environ.get("NOTES_HOST", "0.0.0.0")
DSM_URLS = [u.strip().rstrip("/") for u in os.environ.get(
    "NOTES_DSM_URL", "https://127.0.0.1:5001").split(",") if u.strip()]
ALLOWED_PATH = os.environ.get("NOTES_ALLOWED", "")
PASSWD_PATH = os.environ.get("NOTES_PASSWD", "/etc/passwd")
TLS_CERT = os.environ.get("NOTES_TLS_CERT", "")
TLS_KEY = os.environ.get("NOTES_TLS_KEY", "")
USE_TLS = bool(TLS_CERT and TLS_KEY and os.path.isfile(TLS_CERT) and os.path.isfile(TLS_KEY))

MAX_JSON = 95 * 1024 * 1024
MAX_LOGIN = 16 * 1024               # Anmeldung: nur kleine Anfragen (vor der Prüfung)
MAX_CONNECTIONS = 64                # gleichzeitige Verbindungen
GROUP_PATH = os.environ.get("NOTES_GROUP", "/etc/group")
TRUSTED_PROXY_NETS = ("127.", "::1", "10.", "192.168.", "172.16.", "172.17.", "172.18.", "172.19.", "172.2", "172.30.", "172.31.", "fd", "fc")
# Dateien, die direkt im Browser angezeigt werden dürfen – alles andere nur als Download
INLINE_MIME = {"image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp", "application/pdf"}
CSP = ("default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; "
       "img-src 'self' blob: data:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; "
       "connect-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'")
MAX_FILE = 100 * 1024 * 1024
SESSION_DAYS = 30
KEEP_DAYS = 30                      # Papierkorb und Seitenverlauf
HISTORY_GAP_MS = 10 * 60 * 1000     # höchstens ein Verlaufseintrag je 10 Minuten und Benutzer
PRESENCE_TTL = 25                   # Sekunden
ID_RE = re.compile(r"^[A-Za-z0-9_-]{8,64}$")
USER_RE = re.compile(r"^[^/\\:\x00-\x1f]{1,64}$")
VALID_TYPES = ("notebook", "section", "page")
TYPE_ORDER = {"notebook": 0, "section": 1, "page": 2}
COLORS = ["#7b3fa0", "#2f6fb0", "#2e8b57", "#c0662b", "#b8324a", "#3c8d93", "#8a6d1f", "#5b5f97", "#c2185b", "#00897b"]

mimetypes.add_type("application/javascript", ".mjs")
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("image/svg+xml", ".svg")

SECRET = b""
DB_LOCK = threading.Lock()


def log(msg):
    sys.stderr.write("%s %s\n" % (time.strftime("%Y-%m-%d %H:%M:%S"), msg))
    sys.stderr.flush()


def now_ms():
    return int(time.time() * 1000)


# ------------------------------------------------------------------ Datenbank
SCHEMA = """
CREATE TABLE IF NOT EXISTS records(
    id TEXT PRIMARY KEY, type TEXT NOT NULL, parent TEXT, nb TEXT,
    data TEXT NOT NULL, updated INTEGER NOT NULL, modified_by TEXT,
    deleted INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER, deleted_by TEXT, batch TEXT,
    rev INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_records_rev ON records(rev);
CREATE INDEX IF NOT EXISTS idx_records_nb ON records(nb);
CREATE TABLE IF NOT EXISTS acl(nb TEXT NOT NULL, user TEXT NOT NULL, role TEXT NOT NULL, PRIMARY KEY(nb, user));
CREATE INDEX IF NOT EXISTS idx_acl_user ON acl(user);
CREATE TABLE IF NOT EXISTS users(user TEXT PRIMARY KEY, initials TEXT, color TEXT, last_seen INTEGER);
CREATE TABLE IF NOT EXISTS history(id INTEGER PRIMARY KEY AUTOINCREMENT, page TEXT NOT NULL,
    data TEXT NOT NULL, user TEXT, t INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_history_page ON history(page, id);
CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, mime TEXT, name TEXT, size INTEGER, created INTEGER, user TEXT);
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, user TEXT NOT NULL, created INTEGER NOT NULL, ua TEXT);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user);
"""


def db():
    con = sqlite3.connect(DB_PATH, timeout=30)
    con.row_factory = sqlite3.Row
    return con


def get_meta(con, key):
    r = con.execute("SELECT value FROM meta WHERE key=?", (key,)).fetchone()
    return r["value"] if r else None


def set_meta(con, key, value):
    con.execute("INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)", (key, value))


# ------------------------------------------------------------------ Umwandlung Word/Excel -> PDF
# Optionaler Dienst (z. B. Gotenberg mit LibreOffice im Container Manager).
CONVERT_EXT = (".doc", ".docx", ".xls", ".xlsx", ".odt", ".ods", ".rtf", ".ppt", ".pptx", ".odp", ".txt", ".csv")


DEFAULT_CONVERT_URL = "http://127.0.0.1:3001"   # Gotenberg auf der NAS (änderbar im Menü)


def convert_url():
    env = os.environ.get("NOTES_CONVERT_URL")
    if env:
        return env.rstrip("/")
    with DB_LOCK:
        con = db()
        try:
            v = get_meta(con, "convert_url")
            v = (DEFAULT_CONVERT_URL if v is None else v).rstrip("/")
        finally:
            con.close()
        # eine früher (vor 1.9.1) gespeicherte Adresse außerhalb des Heimnetzes nicht mehr benutzen
        return v if (not v or local_url(v)) else ""


def _http(url, data=None, headers=None, timeout=10):
    req = urllib.request.Request(url, data=data, headers=headers or {}, method="POST" if data is not None else "GET")
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE        # Dienst im eigenen Netz, oft ohne gültiges Zertifikat
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=ctx))
    return opener.open(req, timeout=timeout)


def convert_to_pdf(name, data):
    """Schickt die Datei an den Umwandlungs-Dienst (Gotenberg-API) und gibt das PDF zurück."""
    base = convert_url()
    if not base:
        raise ValueError("Kein Umwandlungs-Dienst eingerichtet")
    boundary = "----notizbuch" + secrets.token_hex(12)
    safe = re.sub(r'[\r\n"\\]', "_", name or "dokument")
    body = (("--%s\r\nContent-Disposition: form-data; name=\"files\"; filename=\"%s\"\r\n"
             "Content-Type: application/octet-stream\r\n\r\n") % (boundary, safe)).encode("utf-8") + data + ("\r\n--%s--\r\n" % boundary).encode()
    r = _http(base + "/forms/libreoffice/convert", body, {"Content-Type": "multipart/form-data; boundary=" + boundary}, timeout=180)
    pdf = r.read()
    if not pdf.startswith(b"%PDF"):
        raise ValueError("Dienst hat kein PDF geliefert")
    return pdf


def next_rev(con):
    rev = int(get_meta(con, "rev") or "0") + 1
    set_meta(con, "rev", str(rev))
    return rev


def row_to_record(r):
    return {"id": r["id"], "type": r["type"], "parent": r["parent"], "nb": r["nb"],
            "data": json.loads(r["data"]), "updated": r["updated"], "modifiedBy": r["modified_by"],
            "deleted": bool(r["deleted"]), "deletedAt": r["deleted_at"], "deletedBy": r["deleted_by"],
            "batch": r["batch"], "rev": r["rev"]}


def default_initials(user):
    parts = [p for p in re.split(r"[._\-\s]+", user) if p]
    if len(parts) >= 2:
        return (parts[0][0] + parts[1][0]).upper()
    return user[:2].upper()


def user_color(user):
    return COLORS[int(hashlib.sha1(user.encode("utf-8")).hexdigest(), 16) % len(COLORS)]


def ensure_user(con, user):
    r = con.execute("SELECT user FROM users WHERE user=?", (user,)).fetchone()
    if r is None:
        color = user_color(user)
        con.execute("INSERT INTO users(user,initials,color,last_seen) VALUES(?,?,?,?)",
                    (user, default_initials(user), color, now_ms()))
    else:
        con.execute("UPDATE users SET last_seen=? WHERE user=?", (now_ms(), user))


def users_map(con):
    return {r["user"]: {"initials": r["initials"], "color": r["color"]}
            for r in con.execute("SELECT * FROM users")}


def accessible(con, user):
    """{notebook_id: role} für alle Notizbücher, die der Benutzer sehen darf."""
    return {r["nb"]: r["role"] for r in con.execute("SELECT nb, role FROM acl WHERE user=?", (user,))}


_FILE_VIS = {}
_FILE_VIS_LOCK = threading.Lock()


def file_visible(con, user, fid, owner):
    """Datei lesen darf der Besitzer – oder wer ein Notizbuch sieht, in dem die Datei vorkommt."""
    if owner and owner == user:
        return True
    key = (user, fid)
    now = time.time()
    with _FILE_VIS_LOCK:
        hit = _FILE_VIS.get(key)
        if hit and now - hit[1] < 300:
            return hit[0]
    nbs = list(accessible(con, user).keys())
    ok = False
    for i in range(0, len(nbs), 400):
        part = nbs[i:i + 400]
        q = "SELECT 1 FROM records WHERE (nb IN (%s) OR id IN (%s)) AND instr(data, ?) > 0 LIMIT 1" % (
            ",".join("?" * len(part)), ",".join("?" * len(part)))
        if con.execute(q, part + part + [fid]).fetchone():
            ok = True
            break
    with _FILE_VIS_LOCK:
        if len(_FILE_VIS) > 20000:
            _FILE_VIS.clear()
        if ok:                      # nur Treffer merken – neu geteilte Seiten sollen sofort gehen
            _FILE_VIS[key] = (ok, now)
    return ok


def notebook_info(con, user):
    acc = accessible(con, user)
    out = []
    for nb, role in acc.items():
        members = [r["user"] for r in con.execute("SELECT user FROM acl WHERE nb=? ORDER BY (role='owner') DESC, user", (nb,))]
        owner = con.execute("SELECT user FROM acl WHERE nb=? AND role='owner'", (nb,)).fetchone()
        out.append({"id": nb, "role": role, "owner": owner["user"] if owner else None, "members": members})
    return out


def init():
    global SECRET
    os.makedirs(FILES_DIR, exist_ok=True)
    if not os.path.exists(SECRET_PATH):
        with open(SECRET_PATH, "w") as f:
            f.write(secrets.token_hex(32))
        try:
            os.chmod(SECRET_PATH, 0o600)
        except OSError:
            pass
    with open(SECRET_PATH) as f:
        SECRET = f.read().strip().encode()
    fresh = not os.path.exists(DB_PATH)
    con = db()
    con.execute("PRAGMA journal_mode=WAL")
    con.executescript(SCHEMA)
    con.executescript(mcp.SCHEMA)
    if get_meta(con, "rev") is None:
        set_meta(con, "rev", "0")
    if get_meta(con, "epoch") is None:
        set_meta(con, "epoch", secrets.token_hex(8))
    con.commit()
    if fresh:
        migrate_v12(con)
    normalize_usernames(con)
    con.close()
    threading.Thread(target=housekeeping_loop, daemon=True).start()


def migrate_v12(con):
    """Übernimmt die getrennten Benutzerdatenbanken aus Version 1.1/1.2.
    Jeder Benutzer wird Eigentümer seiner bisherigen Notizbücher."""
    if not os.path.isdir(USERS_DIR):
        return
    count = 0
    for name in sorted(os.listdir(USERS_DIR)):
        udir = os.path.join(USERS_DIR, name)
        upath = os.path.join(udir, "notes.db")
        if not os.path.isfile(upath):
            continue
        src = sqlite3.connect(upath)
        src.row_factory = sqlite3.Row
        try:
            mrow = src.execute("SELECT value FROM meta WHERE key='user'").fetchone()
            user = (mrow["value"] or "").strip().lower() if mrow else None
            if not user:
                continue
            ensure_user(con, user)
            rows = {r["id"]: r for r in src.execute("SELECT * FROM records")}

            def nb_of(rid, depth=0):
                r = rows.get(rid)
                if r is None or depth > 5:
                    return None
                return r["id"] if r["type"] == "notebook" else nb_of(r["parent"], depth + 1)

            for r in sorted(rows.values(), key=lambda x: TYPE_ORDER.get(x["type"], 9)):
                nb = nb_of(r["id"])
                if nb is None:
                    continue
                deleted = int(r["deleted"])
                con.execute(
                    "INSERT OR IGNORE INTO records(id,type,parent,nb,data,updated,modified_by,deleted,deleted_at,deleted_by,batch,rev)"
                    " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                    (r["id"], r["type"], r["parent"], nb, r["data"], r["updated"], user, deleted,
                     r["updated"] if deleted else None, user if deleted else None, None, next_rev(con)))
                if r["type"] == "notebook":
                    con.execute("INSERT OR IGNORE INTO acl(nb,user,role) VALUES(?,?,'owner')", (r["id"], user))
                count += 1
            for f in src.execute("SELECT * FROM files"):
                p = os.path.join(udir, "files", f["id"])
                if os.path.isfile(p):
                    shutil.copy2(p, os.path.join(FILES_DIR, f["id"]))
                    con.execute("INSERT OR IGNORE INTO files(id,mime,name,size,created,user) VALUES(?,?,?,?,?,?)",
                                (f["id"], f["mime"], f["name"], f["size"], f["created"], user))
        finally:
            src.close()
    con.commit()
    if count:
        log("Migration aus Version 1.2: %d Einträge übernommen" % count)
        try:
            os.rename(USERS_DIR, USERS_DIR + ".v12-migriert")
        except OSError:
            pass


def normalize_usernames(con):
    """DSM-Benutzernamen sind nicht case-sensitiv: alle gespeicherten Namen klein schreiben
    und doppelte Einträge (z. B. "Roman" aus Version 1.2 und "roman") zusammenführen."""
    changed = 0
    for nb, user, role in con.execute("SELECT nb, user, role FROM acl").fetchall():
        low = user.strip().lower()
        if low != user:
            other = con.execute("SELECT role FROM acl WHERE nb=? AND user=?", (nb, low)).fetchone()
            new_role = "owner" if role == "owner" or (other and other["role"] == "owner") else role
            con.execute("DELETE FROM acl WHERE nb=? AND user=?", (nb, user))
            con.execute("INSERT OR REPLACE INTO acl(nb,user,role) VALUES(?,?,?)", (nb, low, new_role))
            changed += 1
    for r in con.execute("SELECT * FROM users").fetchall():
        low = r["user"].strip().lower()
        if low != r["user"]:
            exists = con.execute("SELECT user FROM users WHERE user=?", (low,)).fetchone()
            if exists:
                # selbst gewähltes Kürzel/Farbe der alten Schreibweise übernehmen
                lowrow = con.execute("SELECT initials FROM users WHERE user=?", (low,)).fetchone()
                if lowrow["initials"] == default_initials(low) and r["initials"] and r["initials"] != default_initials(r["user"].lower()):
                    con.execute("UPDATE users SET initials=?, color=? WHERE user=?", (r["initials"], r["color"], low))
                con.execute("DELETE FROM users WHERE user=?", (r["user"],))
            else:
                con.execute("UPDATE users SET user=? WHERE user=?", (low, r["user"]))
            changed += 1
    for table, cols in (("records", ("modified_by", "deleted_by")), ("history", ("user",)), ("files", ("user",))):
        for col in cols:
            for (val,) in con.execute("SELECT DISTINCT %s FROM %s WHERE %s IS NOT NULL" % (col, table, col)).fetchall():
                if val != val.strip().lower():
                    con.execute("UPDATE %s SET %s=? WHERE %s=?" % (table, col, col), (val.strip().lower(), val))
                    changed += 1
    if changed:
        con.commit()
        log("Benutzernamen vereinheitlicht (Groß-/Kleinschreibung): %d Änderungen" % changed)


def housekeeping_loop():
    while True:
        try:
            housekeeping()
        except Exception as e:  # pragma: no cover
            log("Aufräumen fehlgeschlagen: %r" % (e,))
        time.sleep(6 * 3600)


def housekeeping():
    """Papierkorb und Verlauf nach KEEP_DAYS endgültig leeren, verwaiste Dateien löschen."""
    limit = now_ms() - KEEP_DAYS * 86400 * 1000
    with DB_LOCK:
        con = db()
        gone = [r["id"] for r in con.execute("SELECT id FROM records WHERE deleted=1 AND deleted_at < ?", (limit,))]
        for i in range(0, len(gone), 500):
            chunk = gone[i:i + 500]
            q = ",".join("?" * len(chunk))
            con.execute("DELETE FROM records WHERE id IN (%s)" % q, chunk)
            con.execute("DELETE FROM history WHERE page IN (%s)" % q, chunk)
            con.execute("DELETE FROM acl WHERE nb IN (%s)" % q, chunk)
        con.execute("DELETE FROM history WHERE t < ?", (limit,))
        # Dateien, auf die keine Seite (auch nicht im Papierkorb/Verlauf) mehr verweist
        used = set()
        for r in con.execute("SELECT data FROM records WHERE type='page' UNION ALL SELECT data FROM history"):
            used.update(re.findall(r'"file"\s*:\s*"([A-Za-z0-9_-]+)"', r["data"]))
        old = now_ms() // 1000 - 7 * 86400   # frisch hochgeladene Dateien nie sofort löschen
        removed = 0
        for f in con.execute("SELECT id, created FROM files").fetchall():
            if f["id"] not in used and (f["created"] or 0) < old:
                try:
                    os.remove(os.path.join(FILES_DIR, f["id"]))
                except OSError:
                    pass
                con.execute("DELETE FROM files WHERE id=?", (f["id"],))
                removed += 1
        con.commit()
        con.close()
    if gone or removed:
        log("Aufgeräumt: %d Einträge aus dem Papierkorb, %d Dateien" % (len(gone), removed))


# ------------------------------------------------------------------ DSM-Anmeldung
DSM_ERRORS = {
    400: "Benutzername oder Passwort ist falsch.",
    401: "Dieses Konto ist deaktiviert.",
    402: "Keine Berechtigung.",
    403: "2-Faktor-Code erforderlich.",
    404: "Der 2-Faktor-Code ist falsch.",
    406: "Für dieses Konto muss in DSM die 2-Faktor-Anmeldung eingerichtet werden.",
    407: "Diese IP-Adresse wurde von der Synology gesperrt.",
    408: "Das Passwort ist abgelaufen und muss in DSM geändert werden.",
    409: "Das Passwort ist abgelaufen und muss in DSM geändert werden.",
    410: "Das Passwort muss in DSM geändert werden.",
}


def _ssl_ctx():
    # Nur für die lokale Verbindung zur eigenen DSM (selbstsigniertes Zertifikat)
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    return ctx


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    # Weiterleitungen nicht folgen: aus POST würde sonst GET ohne Zugangsdaten.
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class DSMRedirect(Exception):
    def __init__(self, location):
        Exception.__init__(self, location)
        self.location = location


def _dsm_call(base, path, params):
    body = urllib.parse.urlencode(params).encode()
    req = urllib.request.Request(base + path, data=body, method="POST",
                                 headers={"Content-Type": "application/x-www-form-urlencoded"})
    handlers = [_NoRedirect()]
    if base.startswith("https"):
        handlers.append(urllib.request.HTTPSHandler(context=_ssl_ctx()))
    opener = urllib.request.build_opener(*handlers)
    try:
        with opener.open(req, timeout=15) as r:
            return json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        if 300 <= e.code < 400:
            raise DSMRedirect(e.headers.get("Location") or "")
        raise


def dsm_login(user, password, otp=""):
    """Prüft Benutzer/Passwort gegen die DSM. Rückgabe: (ok, fehlercode)."""
    bases = list(DSM_URLS)
    tried = set()
    last_code = "unreachable"
    while bases:
        base = bases.pop(0)
        if base in tried:
            continue
        tried.add(base)
        for path, ver in (("/webapi/entry.cgi", 6), ("/webapi/auth.cgi", 3)):
            params = {"api": "SYNO.API.Auth", "version": ver, "method": "login", "account": user,
                      "passwd": password, "format": "sid"}
            if ver == 3:
                params["session"] = "Notizbuch"
            if otp:
                params["otp_code"] = otp
            try:
                res = _dsm_call(base, path, params)
            except DSMRedirect as r:
                loc = urllib.parse.urlparse(r.location)
                log("DSM %s leitet weiter nach %s" % (base, r.location))
                if loc.scheme and loc.port:
                    bases.insert(0, "%s://127.0.0.1:%d" % (loc.scheme, loc.port))
                elif loc.scheme == "https":
                    bases.insert(0, "https://127.0.0.1:5001")
                break
            except (urllib.error.URLError, OSError, ValueError) as e:
                log("DSM %s nicht erreichbar: %s" % (base, e))
                break  # nächste Adresse
            if res.get("success"):
                sid = (res.get("data") or {}).get("sid")
                if sid:
                    try:
                        lo = {"api": "SYNO.API.Auth", "version": ver, "method": "logout", "_sid": sid}
                        if ver == 3:
                            lo["session"] = "Notizbuch"
                        _dsm_call(base, path, lo)
                    except Exception:
                        pass
                log("DSM-Anmeldung ok über %s%s (v%d)" % (base, path, ver))
                return True, None
            code = (res.get("error") or {}).get("code")
            log("DSM %s%s v%d antwortet mit Code %s" % (base, path, ver, code))
            if code in (101, 102, 103, 104, 119):
                # Schnittstelle/Parameter hier nicht passend -> alternative Schnittstelle
                last_code = code
                continue
            return False, code
    return False, last_code


SYSTEM_USERS = {"guest", "admin", "nobody", "root"}


def dsm_users():
    """Lokale DSM-Benutzer aus /etc/passwd (DSM vergibt ab UID 1024).
    Liefert [{user, name}] – name ist die in DSM hinterlegte Beschreibung."""
    out = {}
    try:
        with open(PASSWD_PATH, encoding="utf-8", errors="replace") as f:
            for line in f:
                p = line.rstrip("\n").split(":")
                if len(p) < 7:
                    continue
                try:
                    uid = int(p[2])
                except ValueError:
                    continue
                name = p[0].strip()
                if uid < 1024 or uid >= 65534 or not name or name.lower() in SYSTEM_USERS or name.startswith("_"):
                    continue
                if p[5].startswith("/var/packages/") or p[6].endswith("/false"):   # Paket-/Dienstkonten
                    continue
                out[name.lower()] = (p[4].split(",")[0] or "").strip()
    except OSError as e:
        log("DSM-Benutzerliste nicht lesbar: %s" % e)
    return out


def local_url(url):
    """Nur Ziele im eigenen Netz (Loopback, privat, link-local) – verhindert Datenabfluss nach außen."""
    import ipaddress
    import socket
    try:
        host = urllib.parse.urlparse(url).hostname
        if not host:
            return False
        infos = socket.getaddrinfo(host, None)
    except Exception:
        return False
    for info in infos:
        try:
            ip = ipaddress.ip_address(info[4][0].split("%")[0])
        except ValueError:
            return False
        if not (ip.is_loopback or ip.is_private or ip.is_link_local):
            return False
    return bool(infos)


def dsm_admins():
    """Mitglieder der DSM-Gruppe „administrators“ (aus /etc/group)."""
    try:
        with open(GROUP_PATH, encoding="utf-8", errors="replace") as f:
            for line in f:
                p = line.rstrip("\n").split(":")
                if len(p) >= 4 and p[0] == "administrators":
                    return {u.strip().lower() for u in p[3].split(",") if u.strip()}
    except OSError:
        pass
    return set()


def is_admin(user):
    return bool(user) and user.lower() in dsm_admins()


def dsm_user_exists(user):
    """Gibt es das DSM-Konto noch? (Gelöschte Benutzer verlieren ihre Claude-Zugänge.)"""
    if not os.path.isfile(PASSWD_PATH):
        return True
    try:
        with open(PASSWD_PATH, encoding="utf-8", errors="replace") as f:
            return any(line.split(":", 1)[0].lower() == user.lower() for line in f)
    except OSError:
        return True


def user_allowed(user):
    if not ALLOWED_PATH or not os.path.isfile(ALLOWED_PATH):
        return True
    with open(ALLOWED_PATH, encoding="utf-8") as f:
        names = [l.strip().lower() for l in f if l.strip() and not l.strip().startswith("#")]
    return not names or user.lower() in names


class RateLimit(object):
    """Max. 5 Fehlversuche je IP in 15 Minuten – schützt auch vor einer DSM-Sperre von 127.0.0.1."""

    def __init__(self, limit=5, window=900):
        self.limit, self.window = limit, window
        self.fails = {}
        self.lock = threading.Lock()

    def blocked(self, ip):
        now = time.time()
        with self.lock:
            lst = [t for t in self.fails.get(ip, []) if now - t < self.window]
            self.fails[ip] = lst
            return len(lst) >= self.limit

    def fail(self, ip):
        with self.lock:
            self.fails.setdefault(ip, []).append(time.time())

    def reset(self, ip):
        with self.lock:
            self.fails.pop(ip, None)


RATE = RateLimit()
RATE_USER = RateLimit(limit=10, window=900)      # je Konto, unabhängig von der Absender-Adresse
RATE_ALL = RateLimit(limit=60, window=900)       # insgesamt – schützt vor einer DSM-Sperre von 127.0.0.1


# ------------------------------------------------------------------ Sitzungen
def b64e(s):
    return base64.urlsafe_b64encode(s.encode("utf-8")).decode().rstrip("=")


def b64d(s):
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4)).decode("utf-8")


def make_token(user, ua=""):
    """Neue Sitzung: zufällige ID, in der Datenbank gespeichert (Abmelden macht sie ungültig)."""
    sid = secrets.token_urlsafe(32)
    with DB_LOCK:
        con = db()
        con.execute("INSERT INTO sessions(id,user,created,ua) VALUES(?,?,?,?)", (sid, user, int(time.time()), (ua or "")[:200]))
        con.commit()
        con.close()
    return sid


def token_user(token):
    if not token or len(token) > 100:
        return None
    try:
        con = db()
        r = con.execute("SELECT user, created FROM sessions WHERE id=?", (token,)).fetchone()
        con.close()
    except Exception:
        return None
    if not r or time.time() - r["created"] > SESSION_DAYS * 86400:
        return None
    user = r["user"]
    return user if user_allowed(user) else None


def end_sessions(token=None, user=None):
    with DB_LOCK:
        con = db()
        if token:
            con.execute("DELETE FROM sessions WHERE id=?", (token,))
        if user:
            con.execute("DELETE FROM sessions WHERE user=?", (user,))
        con.execute("DELETE FROM sessions WHERE created < ?", (int(time.time()) - SESSION_DAYS * 86400,))
        con.commit()
        con.close()


# ------------------------------------------------------------------ Sync
def _undelete_ancestors(con, parent_id, t, user):
    depth = 0
    while parent_id and depth < 5:
        r = con.execute("SELECT * FROM records WHERE id=?", (parent_id,)).fetchone()
        if r is None:
            return
        if r["deleted"] and t > (r["deleted_at"] or 0):
            con.execute("UPDATE records SET deleted=0, deleted_at=NULL, deleted_by=NULL, batch=NULL, updated=?,"
                        " modified_by=?, rev=? WHERE id=?", (max(t, r["updated"]), user, next_rev(con), r["id"]))
        parent_id = r["parent"]
        depth += 1


def _snapshot(con, cur):
    """Vorherigen Stand einer Seite im Verlauf ablegen (höchstens alle 10 Minuten je Benutzer)."""
    if cur["type"] != "page" or cur["deleted"]:
        return
    last = con.execute("SELECT t, user FROM history WHERE page=? ORDER BY id DESC LIMIT 1", (cur["id"],)).fetchone()
    if last is None or last["user"] != cur["modified_by"] or cur["updated"] - last["t"] > HISTORY_GAP_MS:
        con.execute("INSERT INTO history(page,data,user,t) VALUES(?,?,?,?)",
                    (cur["id"], cur["data"], cur["modified_by"], cur["updated"]))


def apply_sync(user, since, changes, known):
    """Übernimmt Client-Änderungen und liefert alles Neue seit `since`.

    Regeln:
      * Seiten: Änderung auf veraltetem Stand (baseRev < rev) -> Konflikt; der Client
        führt beide Stände auf Element-Ebene zusammen und sendet erneut.
      * Löschen vs. Ändern: die zeitlich letzte Aktion zählt. Wird ein Eintrag nach
        dem Löschen noch geändert, wird er (samt Abschnitt/Notizbuch) wiederhergestellt.
      * Notizbücher/Abschnitte: neuerer Zeitstempel gewinnt.
    """
    conflicts = []
    touched = set()
    with DB_LOCK:
        con = db()
        try:
            con.execute("BEGIN IMMEDIATE")
            ensure_user(con, user)
            acc = accessible(con, user)
            valid = [c for c in changes if isinstance(c, dict) and isinstance(c.get("id"), str)
                     and ID_RE.match(c["id"]) and c.get("type") in VALID_TYPES]
            valid.sort(key=lambda c: TYPE_ORDER[c["type"]])
            for ch in valid:
                rid, rtype = ch["id"], ch["type"]
                data = ch.get("data") if isinstance(ch.get("data"), dict) else {}
                updated = int(ch.get("updated") or 0)
                deleted = 1 if ch.get("deleted") else 0
                deleted_at = int(ch.get("deletedAt") or updated or now_ms()) if deleted else None
                batch = ch.get("batch") if deleted else None
                base = int(ch.get("baseRev") or 0)
                data_s = json.dumps(data, ensure_ascii=False, separators=(",", ":"))
                touched.add(rid)
                cur = con.execute("SELECT * FROM records WHERE id=?", (rid,)).fetchone()

                # Ziel-Notizbuch bestimmen und Berechtigung prüfen
                if rtype == "notebook":
                    parent, nb = None, rid
                else:
                    parent = ch.get("parent")
                    p = con.execute("SELECT type, nb FROM records WHERE id=?", (parent,)).fetchone() if parent else None
                    want = "notebook" if rtype == "section" else "section"
                    if p is None or p["type"] != want:
                        conflicts.append({"id": rid, "kind": "rejected"})
                        continue
                    nb = p["nb"]
                if cur is not None and cur["nb"] not in acc:
                    conflicts.append({"id": rid, "kind": "rejected"})
                    continue
                if rtype != "notebook" and nb not in acc:
                    conflicts.append({"id": rid, "kind": "rejected"})
                    continue

                def write(undelete_parents=False):
                    if cur is not None and not deleted:
                        _snapshot(con, cur)
                    con.execute(
                        "INSERT OR REPLACE INTO records(id,type,parent,nb,data,updated,modified_by,deleted,deleted_at,deleted_by,batch,rev)"
                        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                        (rid, rtype, parent, nb, data_s if not deleted or cur is None else cur["data"],
                         updated if not deleted or cur is None else cur["updated"],
                         user if not deleted or cur is None else cur["modified_by"],
                         deleted, deleted_at, user if deleted else None, batch, next_rev(con)))
                    if rtype == "section" and cur is not None and cur["nb"] != nb:
                        # Abschnitt in anderes Notizbuch verschoben: Seiten mitnehmen
                        for pg in con.execute("SELECT id FROM records WHERE parent=?", (rid,)).fetchall():
                            con.execute("UPDATE records SET nb=?, rev=? WHERE id=?", (nb, next_rev(con), pg["id"]))
                    if undelete_parents and not deleted:
                        _undelete_ancestors(con, parent, updated, user)

                if cur is None:
                    write(undelete_parents=True)
                    if rtype == "notebook":
                        con.execute("INSERT OR IGNORE INTO acl(nb,user,role) VALUES(?,?,'owner')", (rid, user))
                        acc[rid] = "owner"
                    continue

                cur_del = bool(cur["deleted"])
                if cur["data"] == data_s and cur["parent"] == parent and cur_del == bool(deleted):
                    continue

                if rtype == "page":
                    if deleted and not cur_del:
                        if base >= cur["rev"] or deleted_at >= cur["updated"]:
                            write()
                        else:
                            conflicts.append({"id": rid, "kind": "merge"})   # nach dem Löschen geändert
                    elif not deleted and cur_del:
                        if updated > (cur["deleted_at"] or 0) and base >= cur["rev"]:
                            write(undelete_parents=True)                    # Änderung nach Löschung gewinnt
                        else:
                            conflicts.append({"id": rid, "kind": "merge"})
                    elif deleted and cur_del:
                        continue
                    elif base >= cur["rev"]:
                        write(undelete_parents=True)
                    else:
                        conflicts.append({"id": rid, "kind": "merge"})
                else:
                    t_in = deleted_at if deleted else updated
                    t_cur = (cur["deleted_at"] or 0) if cur_del else cur["updated"]
                    if base >= cur["rev"] or t_in > t_cur:
                        write(undelete_parents=True)
                    else:
                        conflicts.append({"id": rid, "kind": "rejected"})
            con.commit()
        except Exception:
            con.rollback()
            con.close()
            raise

        acc = accessible(con, user)
        out = {}
        for r in con.execute("SELECT r.* FROM records r JOIN acl a ON a.nb=r.nb AND a.user=? WHERE r.rev>? ORDER BY r.rev",
                             (user, int(since or 0))):
            out[r["id"]] = row_to_record(r)
        known = set(k for k in (known or []) if isinstance(k, str))
        for nb in acc:
            if nb not in known:   # neu freigegeben (oder neues Gerät): komplettes Notizbuch senden
                for r in con.execute("SELECT * FROM records WHERE nb=?", (nb,)):
                    out[r["id"]] = row_to_record(r)
        missing = [t for t in touched if t not in out]
        for i in range(0, len(missing), 500):
            chunk = missing[i:i + 500]
            q = "SELECT * FROM records WHERE id IN (%s)" % ",".join("?" * len(chunk))
            for r in con.execute(q, chunk):
                if r["nb"] in acc:
                    out[r["id"]] = row_to_record(r)
        res = {"rev": int(get_meta(con, "rev")), "epoch": get_meta(con, "epoch"), "now": now_ms(),
               "records": list(out.values()), "conflicts": conflicts,
               "notebooks": notebook_info(con, user), "users": users_map(con)}
        con.close()
    return res


# ------------------------------------------------------------------ Client-Updates
_UI_CACHE = {}


def ui_manifest():
    """Prüfsummen aller Oberflächen-Dateien (ohne Service Worker, den nur der Browser nutzt)."""
    if "m" in _UI_CACHE:
        return _UI_CACHE["m"]
    files = {}
    for root, _dirs, names in os.walk(STATIC_DIR):
        for n in names:
            full = os.path.join(root, n)
            rel = os.path.relpath(full, STATIC_DIR).replace(os.sep, "/")
            if rel == "sw.js":
                continue
            with open(full, "rb") as f:
                files[rel] = hashlib.sha256(f.read()).hexdigest()
    joined = "".join("%s:%s\n" % (k, files[k]) for k in sorted(files))
    shell_api = 1
    try:
        with open(os.path.join(STATIC_DIR, "ui.json"), encoding="utf-8") as f:
            shell_api = int(json.load(f).get("shellApi", 1))
    except (OSError, ValueError):
        pass
    m = {"hash": hashlib.sha256(joined.encode()).hexdigest(), "shellApi": shell_api, "files": files}
    _UI_CACHE["m"] = m
    return m


def client_info(kind="windows"):
    """Angaben zum mitgelieferten Client: Windows-Installer (client.json) oder Android-App (android.json)."""
    try:
        with open(os.path.join(CLIENT_DIR, "client.json" if kind == "windows" else "android.json"), encoding="utf-8") as f:
            info = json.load(f)
        if "/" not in info["file"] and os.path.isfile(os.path.join(CLIENT_DIR, info["file"])):
            return {k: info[k] for k in ("version", "file", "size", "sha512")}
    except (OSError, ValueError, KeyError):
        pass
    return None


# ------------------------------------------------------------------ Anwesenheit
PRESENCE = {}
PRESENCE_LOCK = threading.Lock()


def presence(user, page):
    t = time.time()
    with PRESENCE_LOCK:
        if page:
            PRESENCE[user] = (page, t)
        else:
            PRESENCE.pop(user, None)
        for u in [u for u, (_, ts) in PRESENCE.items() if t - ts > PRESENCE_TTL]:
            PRESENCE.pop(u, None)
        return sorted(u for u, (pg, _) in PRESENCE.items() if pg == page and u != user) if page else []


def page_access(con, user, page_id):
    r = con.execute("SELECT r.nb FROM records r JOIN acl a ON a.nb=r.nb AND a.user=? WHERE r.id=?",
                    (user, page_id)).fetchone()
    return r is not None


def build_backup(user):
    """Sicherung aller Notizbücher, auf die der Benutzer Zugriff hat (inkl. Papierkorb)."""
    tmp = tempfile.NamedTemporaryFile(prefix="notes-backup-", suffix=".zip", delete=False)
    tmp.close()
    with DB_LOCK:
        con = db()
        recs = [row_to_record(r) for r in con.execute(
            "SELECT r.* FROM records r JOIN acl a ON a.nb=r.nb AND a.user=?", (user,))]
        info = notebook_info(con, user)
        con.close()
    files = set()
    for r in recs:
        if r["type"] == "page":
            for it in r["data"].get("items") or []:
                if isinstance(it, dict) and it.get("file"):
                    files.add(it["file"])
    with zipfile.ZipFile(tmp.name, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("notizbuch.json", json.dumps({"version": VERSION, "user": user, "exported": now_ms(),
                                                 "notebooks": info, "records": recs}, ensure_ascii=False, indent=1))
        for fid in files:
            p = os.path.join(FILES_DIR, fid)
            if ID_RE.match(fid) and os.path.isfile(p):
                z.write(p, "files/" + fid)
    return tmp.name


# ------------------------------------------------------------------ HTTP
class Handler(BaseHTTPRequestHandler):
    server_version = "Notizbuch/" + VERSION
    protocol_version = "HTTP/1.1"
    timeout = 120

    def log_message(self, fmt, *args):
        log(fmt % args)

    # ---------- Hilfen
    def send_json(self, obj, status=200, headers=None):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def read_body(self, limit):
        n = int(self.headers.get("Content-Length") or 0)
        self._consumed = True
        if n > limit:
            self.close_connection = True
            raise ValueError("too large")
        chunks, got = [], 0
        while got < n:
            c = self.rfile.read(min(1 << 20, n - got))
            if not c:
                break
            chunks.append(c)
            got += len(c)
        return b"".join(chunks)

    def end_headers(self):
        # Grundschutz für alle Antworten
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "same-origin")
        BaseHTTPRequestHandler.end_headers(self)

    def read_json(self, limit=MAX_JSON):
        v = json.loads(self.read_body(limit).decode("utf-8") or "{}")
        if not isinstance(v, dict):
            raise ValueError("JSON-Objekt erwartet")
        return v

    def client_ip(self):
        # Hinter Cloudflare Tunnel/Reverse-Proxy liefert CF-Connecting-IP die echte Adresse –
        # aber nur glauben, wenn die Gegenstelle selbst lokal ist (Proxy im eigenen Netz).
        peer = self.client_address[0]
        if peer.startswith(TRUSTED_PROXY_NETS):
            for h in ("CF-Connecting-IP", "X-Forwarded-For"):
                v = self.headers.get(h)
                if v:
                    return v.split(",")[0].strip()
        return peer

    def session_token(self):
        for part in (self.headers.get("Cookie") or "").split(";"):
            k, _, v = part.strip().partition("=")
            if k == "nb_session" and v:
                return v
        return None

    def session_user(self):
        t = self.session_token()
        return token_user(t) if t else None

    def foreign_request(self):
        """Schutz gegen Anfragen, die eine fremde Webseite im Browser auslöst (CSRF)."""
        site = (self.headers.get("Sec-Fetch-Site") or "").lower()
        if site:                                   # moderne Browser: eindeutige Angabe
            return site in ("cross-site", "same-site")
        origin = self.headers.get("Origin")        # ältere Browser: Herkunft mit Host vergleichen
        if origin and origin != "null" and origin.startswith(("http://", "https://")):
            host = urllib.parse.urlparse(origin).netloc.lower()
            hosts = {(self.headers.get(h) or "").lower() for h in ("Host", "X-Forwarded-Host")}
            if host not in hosts and not host.startswith("appassets.androidplatform.net"):
                return True
        return False

    def session_cookie(self, token, max_age):
        secure = "; Secure" if (USE_TLS or self.headers.get("X-Forwarded-Proto") == "https") else ""
        return "nb_session=%s; Path=/; HttpOnly; SameSite=Lax; Max-Age=%d%s" % (token, max_age, secure)

    # ---------- Routing
    def do_GET(self):
        self.route("GET")

    def do_HEAD(self):
        self.route("HEAD")

    def do_POST(self):
        self.route("POST")

    def do_PUT(self):
        self.route("PUT")

    def route(self, method):
        self._consumed = False
        try:
            if method in ("POST", "PUT", "DELETE") and self.foreign_request():
                log("Fremde Anfrage abgelehnt: %s %s (Origin %s)" % (method, self.path.split("?")[0][:60], self.headers.get("Origin")))
                return self.send_json({"error": "Anfrage von fremder Seite abgelehnt"}, 403)
            self._route(method)
        finally:
            # Nicht gelesenen Request-Body verwerfen, sonst stört er die nächste
            # Anfrage auf derselben Keep-Alive-Verbindung.
            n = int(self.headers.get("Content-Length") or 0)
            if n and not self._consumed:
                if n <= 8 * 1024 * 1024:
                    try:
                        self.rfile.read(n)
                    except Exception:
                        self.close_connection = True
                else:
                    self.close_connection = True

    def _route(self, method):
        try:
            path = urllib.parse.urlparse(self.path).path
            if path.startswith("/api/"):
                return self.api(method, path)
            if path.startswith("/files/"):
                return self.serve_file(method, path[7:])
            if path.startswith("/mcp/"):
                return self.mcp_endpoint(method, path[5:])
            if path.startswith("/client/") and method in ("GET", "HEAD"):
                return self.serve_client(method, path[8:])
            if method in ("GET", "HEAD"):
                return self.serve_static(method, path)
            self.send_json({"error": "not found"}, 404)
        except ValueError as e:
            self.send_json({"error": str(e)}, 413 if "large" in str(e) else 400)
        except Exception as e:
            log("FEHLER %r" % (e,))
            try:
                self.send_json({"error": "Serverfehler"}, 500)
            except Exception:
                pass

    def api(self, method, path):
        user = self.session_user()

        if path == "/api/status" and method == "GET":
            me = None
            if user:
                with DB_LOCK:
                    con = db()
                    ensure_user(con, user)
                    con.commit()
                    me = users_map(con).get(user)
                    con.close()
            return self.send_json({"auth": bool(user), "user": user, "me": me, "mode": "dsm",
                                   "version": VERSION, "now": now_ms()})

        if path == "/api/client" and method == "GET":
            # Update-Informationen für Windows- und Android-App (ohne Anmeldung abrufbar)
            return self.send_json({"version": VERSION, "app": client_info("windows"),
                                   "android": client_info("android"), "ui": ui_manifest()})

        if path == "/api/login" and method == "POST":
            return self.login()

        if path == "/api/logout" and method == "POST":
            presence(user, None) if user else None
            tok = self.session_token()
            if tok:
                end_sessions(token=tok)
            return self.send_json({"ok": True}, headers={"Set-Cookie": self.session_cookie("", 0)})

        if path == "/api/logout-all" and method == "POST":
            if not user:
                return self.send_json({"error": "Nicht angemeldet"}, 401)
            presence(user, None)
            end_sessions(user=user)
            log("Überall abgemeldet: %s" % user)
            return self.send_json({"ok": True}, headers={"Set-Cookie": self.session_cookie("", 0)})

        if not user:
            return self.send_json({"error": "Nicht angemeldet"}, 401)

        if path == "/api/sync" and method == "POST":
            body = self.read_json()
            changes = body.get("changes") or []
            if not isinstance(changes, list):
                raise ValueError("changes must be a list")
            since = body.get("since") or 0
            known = body.get("known") or []
            with DB_LOCK:
                con = db()
                epoch = get_meta(con, "epoch")
                con.close()
            if body.get("epoch") and body.get("epoch") != epoch:
                since, known = 0, []   # Server neu aufgesetzt/migriert -> alles neu senden
            return self.send_json(apply_sync(user, since, changes, known))

        if path == "/api/presence" and method == "POST":
            body = self.read_json()
            page = body.get("page") or None
            if page and not ID_RE.match(page):
                page = None
            others = presence(user, page)
            with DB_LOCK:
                con = db()
                um = users_map(con)
                con.close()
            return self.send_json({"users": [{"user": u, "initials": um.get(u, {}).get("initials") or default_initials(u),
                                              "color": um.get(u, {}).get("color")} for u in others]})

        if path == "/api/me" and method == "POST":
            body = self.read_json()
            ini = re.sub(r"[^0-9A-Za-zÄÖÜäöüß]", "", body.get("initials") or "")[:3].upper()
            if not ini:
                return self.send_json({"error": "Bitte 1–3 Buchstaben eingeben."}, 400)
            with DB_LOCK:
                con = db()
                ensure_user(con, user)
                con.execute("UPDATE users SET initials=? WHERE user=?", (ini, user))
                con.commit()
                me = users_map(con).get(user)
                con.close()
            return self.send_json({"ok": True, "me": me})

        if path == "/api/mcp-tokens":
            with DB_LOCK:
                con = db()
                try:
                    if method == "POST":
                        body = self.read_json()
                        acc = accessible(con, user)
                        nbs = body.get("notebooks")
                        if nbs is not None:
                            nbs = [n for n in nbs if n in acc]
                            if not nbs:
                                return self.send_json({"error": "Bitte mindestens ein Notizbuch auswählen."}, 400)
                        tid, tok = mcp.create_token(con, user, body.get("name"), bool(body.get("write")), nbs)
                        con.commit()
                        log("MCP-Zugang erstellt: %s (%s, %s)" % (user, body.get("name"), "schreiben" if body.get("write") else "lesen"))
                        return self.send_json({"id": tid, "token": tok, "tokens": mcp.list_tokens(con, user)})
                    return self.send_json({"tokens": mcp.list_tokens(con, user)})
                finally:
                    con.close()
        m = re.match(r"^/api/mcp-tokens/([0-9a-f]{16})/revoke$", path)
        if m and method == "POST":
            with DB_LOCK:
                con = db()
                okk = mcp.revoke_token(con, user, m.group(1))
                con.commit()
                tokens = mcp.list_tokens(con, user)
                con.close()
            log("MCP-Zugang widerrufen: %s %s" % (user, m.group(1)))
            return self.send_json({"ok": okk, "tokens": tokens})

        m = re.match(r"^/api/share/([A-Za-z0-9_-]{8,64})$", path)
        if m:
            return self.share(method, user, m.group(1))

        m = re.match(r"^/api/history/([A-Za-z0-9_-]{8,64})(?:/(\d+))?$", path)
        if m and method == "GET":
            page, hid = m.group(1), m.group(2)
            with DB_LOCK:
                con = db()
                if not page_access(con, user, page):
                    con.close()
                    return self.send_json({"error": "Kein Zugriff"}, 403)
                if hid:
                    r = con.execute("SELECT * FROM history WHERE id=? AND page=?", (int(hid), page)).fetchone()
                    con.close()
                    if not r:
                        return self.send_json({"error": "not found"}, 404)
                    return self.send_json({"id": r["id"], "t": r["t"], "user": r["user"], "data": json.loads(r["data"])})
                rows = con.execute("SELECT id, t, user FROM history WHERE page=? ORDER BY id DESC LIMIT 300", (page,)).fetchall()
                con.close()
            return self.send_json({"versions": [{"id": r["id"], "t": r["t"], "user": r["user"]} for r in rows]})

        if path.startswith("/api/files/") and method == "PUT":
            fid = path[len("/api/files/"):]
            if not ID_RE.match(fid):
                return self.send_json({"error": "bad id"}, 400)
            return self.put_file(user, fid)

        if path == "/api/convert" and method == "GET":
            return self.send_json({"configured": bool(convert_url()), "url": convert_url(), "fixed": bool(os.environ.get("NOTES_CONVERT_URL")), "default": DEFAULT_CONVERT_URL,
                                   "ext": list(CONVERT_EXT)})

        if path == "/api/convert/config" and method == "POST":
            if not is_admin(user):
                return self.send_json({"ok": False, "error": "Nur ein DSM-Administrator darf den Umwandlungs-Dienst ändern."}, 403)
            url = str(self.read_json(MAX_LOGIN).get("url") or "").strip().rstrip("/")
            if url and not re.match(r"^https?://[^\s/]+(:\d+)?(/[^\s]*)?$", url):
                return self.send_json({"ok": False, "error": "Adresse muss mit http:// oder https:// beginnen"}, 400)
            if url and not local_url(url):
                return self.send_json({"ok": False, "error": "Der Umwandlungs-Dienst muss im Heimnetz laufen (z. B. http://127.0.0.1:3001)."}, 400)
            if url:
                try:
                    _http(url + "/health", timeout=8).read()
                except Exception as e:
                    return self.send_json({"ok": False, "error": "Dienst nicht erreichbar: %s" % (getattr(e, "reason", None) or e)}, 400)
            with DB_LOCK:
                con = db()
                set_meta(con, "convert_url", url)
                con.commit()
                con.close()
            log("Umwandlungs-Dienst %s von %s" % (url or "entfernt", user))
            return self.send_json({"ok": True, "url": url})

        if path == "/api/convert" and method == "POST":
            data = self.read_body(MAX_FILE)
            name = self.headers.get("X-File-Name") or ""
            try:
                name = base64.b64decode(name).decode("utf-8") if name else "dokument"
            except Exception:
                name = "dokument"
            if not name.lower().endswith(CONVERT_EXT):
                return self.send_json({"error": "Dateityp wird nicht umgewandelt"}, 400)
            try:
                pdf = convert_to_pdf(name, data)
            except ValueError as e:
                return self.send_json({"error": str(e)}, 503)
            except Exception as e:
                log("Umwandlung fehlgeschlagen: %r" % (e,))
                return self.send_json({"error": "Umwandlung fehlgeschlagen"}, 502)
            self.send_response(200)
            self.send_header("Content-Type", "application/pdf")
            self.send_header("Content-Length", str(len(pdf)))
            self.end_headers()
            self.wfile.write(pdf)
            return

        if path == "/api/backup" and method == "GET":
            zp = build_backup(user)
            try:
                self.send_response(200)
                self.send_header("Content-Type", "application/zip")
                self.send_header("Content-Length", str(os.path.getsize(zp)))
                self.send_header("Content-Disposition", 'attachment; filename="notizbuch-backup-%s.zip"'
                                 % time.strftime("%Y%m%d-%H%M"))
                self.end_headers()
                with open(zp, "rb") as f:
                    while True:
                        b = f.read(1 << 20)
                        if not b:
                            break
                        self.wfile.write(b)
            finally:
                os.remove(zp)
            return

        self.send_json({"error": "not found"}, 404)

    def share(self, method, user, nb):
        with DB_LOCK:
            con = db()
            try:
                acc = accessible(con, user)
                if nb not in acc:
                    return self.send_json({"error": "Kein Zugriff"}, 403)
                if method == "POST":
                    body = self.read_json()
                    add = (body.get("add") or "").strip().lower()
                    rem = (body.get("remove") or "").strip().lower()
                    if add:
                        if acc[nb] != "owner":
                            return self.send_json({"error": "Nur der Eigentümer kann freigeben."}, 403)
                        if not USER_RE.match(add) or not user_allowed(add):
                            return self.send_json({"error": "Ungültiger oder nicht zugelassener Benutzername."}, 400)
                        con.execute("INSERT OR IGNORE INTO acl(nb,user,role) VALUES(?,?,'write')", (nb, add))
                        log("Freigabe: %s gibt Notizbuch %s für %s frei" % (user, nb, add))
                    if rem:
                        role = con.execute("SELECT role FROM acl WHERE nb=? AND user=?", (nb, rem)).fetchone()
                        if role and role["role"] == "owner":
                            return self.send_json({"error": "Der Eigentümer kann nicht entfernt werden."}, 400)
                        if acc[nb] != "owner" and rem != user:
                            return self.send_json({"error": "Nur der Eigentümer kann Freigaben entfernen."}, 403)
                        con.execute("DELETE FROM acl WHERE nb=? AND user=?", (nb, rem))
                        log("Freigabe: %s entfernt %s aus Notizbuch %s" % (user, rem, nb))
                    con.commit()
                um = users_map(con)
                members = [{"user": r["user"], "role": r["role"],
                            "initials": um.get(r["user"], {}).get("initials") or default_initials(r["user"]),
                            "color": um.get(r["user"], {}).get("color") or user_color(r["user"])}
                           for r in con.execute("SELECT user, role FROM acl WHERE nb=? ORDER BY (role='owner') DESC, user", (nb,))]
                # Auswahl: lokale DSM-Benutzer + alle, die sich schon einmal angemeldet haben
                names = dsm_users()
                for u in um:
                    if u != mcp.AI_USER:
                        names.setdefault(u, "")
                known = [{"user": u, "name": n,
                          "initials": um.get(u, {}).get("initials") or default_initials(u),
                          "color": um.get(u, {}).get("color") or user_color(u),
                          "active": u in um}
                         for u, n in sorted(names.items()) if user_allowed(u)]
                return self.send_json({"members": members, "role": acc.get(nb), "known": known})
            finally:
                con.close()

    def login(self):
        ip = self.client_ip()
        body = self.read_json(MAX_LOGIN)
        name = str(body.get("user") or "").strip()[:64]
        pw = str(body.get("password") or "")[:256]
        otp = str(body.get("otp") or "").strip()[:16]
        acct = "u:" + name.lower()
        if RATE.blocked(ip) or RATE_USER.blocked(acct) or RATE_ALL.blocked("*"):
            return self.send_json({"error": "Zu viele Fehlversuche. Bitte 15 Minuten warten."}, 429)
        if not name or not pw:
            return self.send_json({"error": "Benutzername und Passwort eingeben."}, 400)
        ok, code = dsm_login(name, pw, otp)
        if code == "unreachable":
            return self.send_json({"error": "Die DSM-Anmeldung ist nicht erreichbar."}, 502)
        if not ok:
            if code in (403, 406) and not otp:
                return self.send_json({"error": DSM_ERRORS.get(code), "need_otp": code == 403}, 401)
            RATE.fail(ip)
            RATE_USER.fail(acct)
            RATE_ALL.fail("*")
            time.sleep(1.0)
            log("Anmeldung fehlgeschlagen für %r von %s (DSM-Code %s)" % (name, ip, code))
            return self.send_json({"error": DSM_ERRORS.get(code, "Anmeldung fehlgeschlagen.") + " (DSM-Code %s)" % code,
                                   "need_otp": code == 404}, 401)
        ident = name.lower()   # DSM-Benutzernamen sind nicht case-sensitiv
        if not user_allowed(ident):
            RATE.fail(ip)
            return self.send_json({"error": "Dieser Benutzer ist für das Notizbuch nicht freigegeben."}, 403)
        RATE.reset(ip)
        RATE_USER.reset(acct)
        with DB_LOCK:
            con = db()
            ensure_user(con, ident)
            con.commit()
            me = users_map(con).get(ident)
            con.close()
        log("Anmeldung: %s von %s" % (ident, ip))
        return self.send_json({"ok": True, "user": ident, "me": me},
                              headers={"Set-Cookie": self.session_cookie(make_token(ident, self.headers.get("User-Agent")), SESSION_DAYS * 86400)})

    def put_file(self, user, fid):
        con = db()
        r = con.execute("SELECT user FROM files WHERE id=?", (fid,)).fetchone()
        con.close()
        if r and r["user"] and r["user"] != user:
            # Datei-IDs sind fest vergeben – fremde Dateien dürfen nicht überschrieben werden
            return self.send_json({"error": "Datei gehört einem anderen Benutzer"}, 409)
        data = self.read_body(MAX_FILE)
        mime = (self.headers.get("Content-Type") or "application/octet-stream").split(";")[0].strip()
        name = self.headers.get("X-File-Name") or ""
        try:
            name = base64.b64decode(name).decode("utf-8") if name else ""
        except Exception:
            name = ""
        p = os.path.join(FILES_DIR, fid)
        with open(p + ".part", "wb") as f:
            f.write(data)
        os.replace(p + ".part", p)
        with DB_LOCK:
            con = db()
            con.execute("INSERT OR REPLACE INTO files(id,mime,name,size,created,user) VALUES(?,?,?,?,?,?)",
                        (fid, mime, name[:255], len(data), int(time.time()), user))
            con.commit()
            con.close()
        self.send_json({"ok": True, "id": fid})

    def serve_file(self, method, fid):
        if not ID_RE.match(fid):
            return self.send_json({"error": "bad id"}, 400)
        user = self.session_user()
        if not user:
            return self.send_json({"error": "Nicht angemeldet"}, 401)
        con = db()
        r = con.execute("SELECT * FROM files WHERE id=?", (fid,)).fetchone()
        ok = bool(r) and file_visible(con, user, fid, r["user"])
        con.close()
        p = os.path.join(FILES_DIR, fid)
        if not r or not ok or not os.path.isfile(p):
            return self.send_json({"error": "not found"}, 404)
        mime = (r["mime"] or "").lower()
        self.send_response(200)
        if mime in INLINE_MIME:
            self.send_header("Content-Type", mime)
        else:
            # Alles andere (HTML, SVG, Skripte …) nie im Browser ausführen – nur herunterladen
            self.send_header("Content-Type", "application/octet-stream")
            fn = re.sub(r'[^A-Za-z0-9._ -]', '_', r["name"] or "datei")[:100] or "datei"
            self.send_header("Content-Disposition", 'attachment; filename="%s"; filename*=UTF-8\'\'%s'
                             % (fn, urllib.parse.quote((r["name"] or "datei")[:200])))
        if mime != "application/pdf":      # der PDF-Betrachter des Browsers läuft nicht in einer Sandbox
            self.send_header("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'")
        self.send_header("Content-Length", str(os.path.getsize(p)))
        self.send_header("Cache-Control", "private, max-age=31536000, immutable")
        self.end_headers()
        if method == "HEAD":
            return
        with open(p, "rb") as f:
            while True:
                b = f.read(1 << 20)
                if not b:
                    break
                self.wfile.write(b)

    def mcp_endpoint(self, method, token):
        """MCP über Streamable HTTP (zustandslos, nur JSON-Antworten)."""
        ip = self.client_ip()
        if RATE.blocked(ip):
            return self.send_json({"error": "Zu viele Fehlversuche"}, 429)
        if method != "POST":
            self.send_response(405)
            self.send_header("Allow", "POST")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        upload = token.endswith("/upload")
        if upload:
            token = token[:-7]
        # Zugang prüfen und Daten lesen OHNE die Datenbank-Sperre (langsame Gegenstellen blockieren sonst alle)
        con = db()
        try:
            row = mcp.token_lookup(con, token)
        finally:
            con.close()
        if row is None or not user_allowed(row["user"]) or not dsm_user_exists(row["user"]):
            RATE.fail(ip)
            return self.send_json({"error": "not found"}, 404)
        if upload and not row["write"]:
            return self.send_json({"error": "Zugang hat kein Schreibrecht"}, 403)
        raw = self.read_body(mcp.MAX_UPLOAD if upload else 30 * 1024 * 1024)   # Bilder/PDFs als Base64
        with DB_LOCK:
            con = db()
            try:
                row = mcp.token_lookup(con, token)       # in der Zwischenzeit widerrufen?
                if row is None:
                    return self.send_json({"error": "not found"}, 404)
                con.execute("UPDATE mcp_tokens SET last_used=? WHERE id=?", (now_ms(), row["id"]))
                con.commit()
                if upload:
                    # Datei roh hochladen (z. B. per curl), danach add_image/add_attachment mit upload_id
                    data = raw
                    q = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
                    name = (q.get("name") or [""])[0] or urllib.parse.unquote(self.headers.get("X-File-Name") or "")
                    mime = (self.headers.get("Content-Type") or "application/octet-stream").split(";")[0].strip()
                    fid = mcp.save_upload(sys.modules[__name__], con, data, mime, name)
                    con.commit()
                    return self.send_json({"upload_id": fid, "size": len(data), "name": name,
                                           "hint": "Jetzt add_image oder add_attachment mit upload_id aufrufen."})
                try:
                    body = json.loads(raw.decode("utf-8") or "null")
                except ValueError:
                    return self.send_json({"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}}, 400)
                srv = sys.modules[__name__]
                if isinstance(body, list):
                    res = [r for r in (mcp.handle_rpc(srv, con, row, m) for m in body) if r is not None]
                else:
                    res = mcp.handle_rpc(srv, con, row, body)
                if not res:
                    self.send_response(202)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                return self.send_json(res)
            finally:
                con.close()

    def serve_client(self, method, name):
        win, apk = client_info("windows"), client_info("android")
        if apk and name in ("notizbuch.apk", apk["file"]):
            info, ctype = apk, "application/vnd.android.package-archive"
        elif win and name == win["file"]:
            info, ctype = win, "application/octet-stream"
        else:
            return self.send_json({"error": "not found"}, 404)
        p = os.path.join(CLIENT_DIR, info["file"])
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(os.path.getsize(p)))
        self.send_header("Content-Disposition", 'attachment; filename="%s"' % info["file"])
        self.end_headers()
        if method == "HEAD":
            return
        with open(p, "rb") as f:
            while True:
                b = f.read(1 << 20)
                if not b:
                    break
                self.wfile.write(b)

    def serve_static(self, method, path):
        if path in ("", "/"):
            path = "/index.html"
        rel = os.path.normpath(urllib.parse.unquote(path).lstrip("/"))
        if rel.startswith("..") or os.path.isabs(rel):
            return self.send_json({"error": "not found"}, 404)
        full = os.path.join(STATIC_DIR, rel)
        if not os.path.isfile(full):
            return self.send_json({"error": "not found"}, 404)
        with open(full, "rb") as f:
            body = f.read()
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        # Update-Prüfung der Windows-/Android-App (kein Browser): HTML als reine Datei liefern,
        # damit Proxys wie Cloudflare nichts einbauen (sonst stimmt die Prüfsumme nicht).
        if ctype == "text/html" and "Mozilla" not in (self.headers.get("User-Agent") or ""):
            ctype = "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript", "application/json", "application/manifest+json"):
            ctype += "; charset=utf-8"
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        # no-transform: Proxys (Cloudflare) dürfen die Dateien nicht verändern
        self.send_header("Cache-Control", "no-cache, no-transform")
        if full.endswith(".html"):
            self.send_header("Content-Security-Policy", CSP)
        self.end_headers()
        if method != "HEAD":
            self.wfile.write(body)


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 64
    _slots = threading.BoundedSemaphore(MAX_CONNECTIONS)

    def process_request(self, request, client_address):
        # Zu viele gleichzeitige Verbindungen: neue sofort schließen statt Threads ohne Ende
        if not self._slots.acquire(blocking=False):
            try:
                request.close()
            except OSError:
                pass
            return
        try:
            ThreadingHTTPServer.process_request(self, request, client_address)
        except Exception:
            self._slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            ThreadingHTTPServer.process_request_thread(self, request, client_address)
        finally:
            self._slots.release()

    def handle_error(self, request, client_address):
        e = sys.exc_info()[1]
        if isinstance(e, ssl.SSLError) and "HTTP_REQUEST" in str(e):
            log("Unverschlüsselte Anfrage von %s abgelehnt (nur HTTPS)" % client_address[0])
        elif isinstance(e, (ssl.SSLError, ConnectionError, TimeoutError, OSError)):
            log("Verbindung von %s abgebrochen: %s" % (client_address[0], e))
        else:
            ThreadingHTTPServer.handle_error(self, request, client_address)


def main():
    init()
    srv = Server((HOST, PORT), Handler)
    scheme = "http"
    if USE_TLS:
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        ctx.load_cert_chain(TLS_CERT, TLS_KEY)
        # Handshake erst im Verbindungs-Thread, damit ein langsamer Client nicht alle blockiert
        srv.socket = ctx.wrap_socket(srv.socket, server_side=True, do_handshake_on_connect=False)
        scheme = "https"
    else:
        log("WARNUNG: kein Zertifikat gesetzt – Server läuft UNVERSCHLÜSSELT (nur für Tests).")
    log("Notizbuch %s läuft auf %s://%s:%d  (Daten: %s, DSM: %s)" % (VERSION, scheme, HOST, PORT, DATA_DIR, ", ".join(DSM_URLS)))
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

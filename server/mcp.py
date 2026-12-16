# -*- coding: utf-8 -*-
"""
MCP-Anbindung (Model Context Protocol) für das Notizbuch.

Endpunkt:  POST /mcp/<zugangsschlüssel>   (Streamable HTTP, zustandslos, JSON-Antworten)

Jeder Zugang gehört einem DSM-Benutzer, ist auf Lesen oder Lesen+Schreiben und
optional auf ausgewählte Notizbücher beschränkt. Einträge, die über MCP
geschrieben werden, erhalten den Autor "claude" (Kürzel "KI").

Nur Python-Standardbibliothek.
"""
import base64
import hashlib
import json
import os
import re
import secrets
import struct
import time
import zlib

AI_USER = "claude"
AI_INITIALS = "KI"
AI_COLOR = "#d97757"
PROTOCOL_VERSIONS = ("2025-06-18", "2025-03-26", "2024-11-05")
MAX_IMAGES = 4
MAX_IMAGE_BYTES = 3 * 1024 * 1024
RENDER_MAX = 1600

SCHEMA = """
CREATE TABLE IF NOT EXISTS mcp_tokens(
    id TEXT PRIMARY KEY, user TEXT NOT NULL, name TEXT, hash TEXT NOT NULL UNIQUE,
    write INTEGER NOT NULL DEFAULT 0, notebooks TEXT, created INTEGER, last_used INTEGER, revoked INTEGER NOT NULL DEFAULT 0);
"""


class ToolError(Exception):
    pass


def token_hash(tok):
    return hashlib.sha256(tok.encode("utf-8")).hexdigest()


# ------------------------------------------------------------------ Zugänge verwalten
def create_token(con, user, name, write, notebooks):
    tok = "nbk_" + secrets.token_urlsafe(32)
    tid = secrets.token_hex(8)
    con.execute("INSERT INTO mcp_tokens(id,user,name,hash,write,notebooks,created) VALUES(?,?,?,?,?,?,?)",
                (tid, user, (name or "Claude")[:80], token_hash(tok), 1 if write else 0,
                 json.dumps(notebooks) if notebooks else None, int(time.time() * 1000)))
    return tid, tok


def list_tokens(con, user):
    out = []
    for r in con.execute("SELECT * FROM mcp_tokens WHERE user=? AND revoked=0 ORDER BY created DESC", (user,)):
        out.append({"id": r["id"], "name": r["name"], "write": bool(r["write"]),
                    "notebooks": json.loads(r["notebooks"]) if r["notebooks"] else None,
                    "created": r["created"], "lastUsed": r["last_used"]})
    return out


def revoke_token(con, user, tid):
    return con.execute("UPDATE mcp_tokens SET revoked=1 WHERE id=? AND user=?", (tid, user)).rowcount > 0


def token_lookup(con, tok):
    if not tok or not re.match(r"^nbk_[A-Za-z0-9_-]{20,80}$", tok):
        return None
    r = con.execute("SELECT * FROM mcp_tokens WHERE hash=? AND revoked=0", (token_hash(tok),)).fetchone()
    return r


# ------------------------------------------------------------------ Hilfen
def strip_html(html):
    s = re.sub(r'<span class="cf-keep"[^>]*>.*?</span>', " ", html or "", flags=re.S)
    def todo(m):   # Aufgaben mit Status, wer und wann
        tag = m.group(0)
        done = "done" in (re.search(r'class="([^"]*)"', tag) or [None, ""])[1]
        by = re.search(r'data-by="([^"]*)"', tag)
        at = re.search(r'data-at="(\d+)"', tag)
        info = ""
        if done and by and at:
            info = "\x00(erledigt von %s, %s)" % (by.group(1), fmt_time(int(at.group(1))))
        return "<div>%s %s" % ("☑" if done else "☐", info)
    s = re.sub(r'<div class="todo[^"]*"[^>]*>', todo, s)
    s = re.sub(r"<(s|strike|del)\b[^>]*>(.*?)</\1>", r"~~\2~~", s, flags=re.S | re.I)   # durchgestrichen
    s = re.sub(r"<li[^>]*>", "\n• ", s, flags=re.I)
    s = re.sub(r"<(br|/div|/p|/li|/h\d|/tr)[^>]*>", "\n", s, flags=re.I)
    s = re.sub(r"<[^>]+>", "", s)
    for a, b in (("&nbsp;", " "), ("&lt;", "<"), ("&gt;", ">"), ("&quot;", '"'), ("&#39;", "'"), ("&amp;", "&")):
        s = s.replace(a, b)
    s = re.sub(r"\n{3,}", "\n\n", s)
    s = re.sub(r"\x00(\([^)]*\))([^\n]*)", lambda m: m.group(2).rstrip() + " " + m.group(1), s)
    return s.strip()


def text_to_html(text):
    def esc(t):
        t = t.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        return re.sub(r"~~(.+?)~~", r"<s>\1</s>", t)                 # ~~text~~ = durchgestrichen
    lines = (text or "").replace("\r\n", "\n").split("\n")
    out = []
    for ln in lines:
        m = re.match(r"^\s*(?:[-*•])\s+(.*)$", ln)
        if re.match(r"^\s*(\[ \]|☐)", ln):
            out.append('<div class="todo">%s</div>' % esc(re.sub(r"^\s*(\[ \]|☐)\s*", "", ln)))
        elif re.match(r"^\s*(\[[xX]\]|☑)", ln):
            out.append('<div class="todo done">%s</div>' % esc(re.sub(r"^\s*(\[[xX]\]|☑)\s*", "", ln)))
        elif m:
            out.append("<div>• %s</div>" % esc(m.group(1)))
        else:
            out.append("<div>%s</div>" % (esc(ln) if ln.strip() else "<br>"))
    return "".join(out)


def fmt_time(ms):
    return time.strftime("%d.%m.%Y %H:%M", time.localtime((ms or 0) / 1000.0)) if ms else ""


# ------------------------------------------------------------------ Handschrift als PNG
def _png(width, height, rows):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    raw = b"".join(b"\x00" + bytes(r) for r in rows)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw, 6)) + chunk(b"IEND", b""))


def _hex(c, default=(28, 28, 30)):
    m = re.match(r"^#?([0-9a-fA-F]{6})$", c or "")
    if not m:
        return default
    v = m.group(1)
    return (int(v[0:2], 16), int(v[2:4], 16), int(v[4:6], 16))


def _region(r):
    """Bereich {x, y, w, h} in Seitenkoordinaten -> (x0, y0, x1, y1) oder None."""
    try:
        x, y, w, h = (float(r[k]) for k in ("x", "y", "w", "h"))
    except (TypeError, KeyError, ValueError):
        return None
    return (x, y, x + w, y + h) if w > 0 and h > 0 else None


def _overlaps(box, reg, pad=0):
    return box[0] < reg[2] + pad and box[2] > reg[0] - pad and box[1] < reg[3] + pad and box[3] > reg[1] - pad


def render_page_png(data, region=None):
    """Zeichnet Handschrift (Striche) und die Umrisse von Textfeldern/Bildern als PNG.
    region (x0, y0, x1, y1): nur diesen Ausschnitt (z. B. den in der App markierten Bereich).
    Gibt (png_bytes, info) zurück oder (None, None), wenn es nichts zu zeichnen gibt."""
    strokes, budget = [], 200000              # Obergrenze: Punkte gesamt (Schutz vor riesigen Seiten)
    for s in (data.get("strokes") or [])[:20000]:
        if not isinstance(s, dict) or not isinstance(s.get("pts"), list):
            continue
        pts = [p for p in s["pts"][:budget] if isinstance(p, (list, tuple)) and len(p) >= 2
               and all(isinstance(v, (int, float)) and abs(v) < 1e6 for v in p[:2])]
        if pts:
            budget -= len(pts)
            strokes.append(dict(s, pts=pts))
        if budget <= 0:
            break
    if region:
        strokes = [s for s in strokes if any(region[0] <= p[0] <= region[2] and region[1] <= p[1] <= region[3] for p in s["pts"])]
    if not strokes:
        return None, None
    boxes = []
    for it in data.get("items") or []:
        if not isinstance(it, dict):
            continue
        w = it.get("w") or (400 if it.get("type") == "text" else 200)
        h = it.get("h") or (max(30, 26 * (strip_html(it.get("html", "")).count("\n") + 1)) if it.get("type") == "text" else 60)
        boxes.append((it.get("x", 0), it.get("y", 0), it.get("x", 0) + w, it.get("y", 0) + h, it.get("type")))
    xs, ys = [], []
    for s in strokes:
        for p in s["pts"]:
            xs.append(p[0]); ys.append(p[1])
    x0, y0, x1, y1 = min(xs), min(ys), max(xs), max(ys)
    if region:
        x0, y0, x1, y1 = region
    else:
        for b in boxes:  # Umgebung der Elemente mit einbeziehen, wenn sie nah an der Schrift liegen
            if b[0] < x1 + 300 and b[2] > x0 - 300 and b[1] < y1 + 300 and b[3] > y0 - 300:
                x0, y0, x1, y1 = min(x0, b[0]), min(y0, b[1]), max(x1, b[2]), max(y1, b[3])
    pad = 30
    x0 -= pad; y0 -= pad; x1 += pad; y1 += pad
    w, h = x1 - x0, y1 - y0
    scale = min(3.0 if region else 1.5, RENDER_MAX / max(w, h, 1))   # markierte Ausschnitte größer, damit gut lesbar
    W, H = max(1, int(w * scale)), max(1, int(h * scale))
    img = [bytearray(b"\xff" * (W * 3)) for _ in range(H)]

    def blend(px, py, col, a):
        if 0 <= px < W and 0 <= py < H:
            row = img[py]
            i = px * 3
            for k in range(3):
                row[i + k] = int(row[i + k] * (1 - a) + col[k] * a)

    # Umrisse von Textfeldern/Bildern (hellgrau) für den Zusammenhang
    for bx0, by0, bx1, by1, typ in boxes:
        X0, Y0 = int((bx0 - x0) * scale), int((by0 - y0) * scale)
        X1, Y1 = int((bx1 - x0) * scale), int((by1 - y0) * scale)
        col = (200, 210, 225) if typ == "text" else (215, 200, 230)
        for X in range(max(0, X0), min(W, X1)):
            blend(X, Y0, col, 1); blend(X, Y1, col, 1)
        for Y in range(max(0, Y0), min(H, Y1)):
            blend(X0, Y, col, 1); blend(X1, Y, col, 1)

    for s in strokes:
        col = _hex(s.get("color"))
        hl = s.get("tool") == "hl"
        alpha = 0.35 if hl else 1.0
        try:
            sz = min(60.0, max(0.5, float(s.get("size") or 4)))     # Strichstärke begrenzen
        except (TypeError, ValueError):
            sz = 4.0
        base = max(1.0, sz * scale * 0.5)
        pts = s["pts"]
        painted = set()
        prev = None
        st = s.get("st")
        th = s.get("th") if isinstance(s.get("th"), (int, float)) else 0.6
        # gestrichelt/gepunktet: Muster entlang der Strichlänge (wie in der App)
        lw = base * 1.24
        pattern = (lw * 3.2, lw * 2.4) if st == "dash" else (lw * 0.6, lw * 2.2) if st == "dot" else None
        run = 0.0
        for p in pts:
            pr = p[2] if len(p) > 2 and isinstance(p[2], (int, float)) else 0.5
            r = base * (1.0 if hl or st or th == 0 else (0.55 + 0.9 * pr))
            cx, cy = (p[0] - x0) * scale, (p[1] - y0) * scale
            seg = [(cx, cy)]
            if prev:
                dx, dy = cx - prev[0], cy - prev[1]
                n = int(max(abs(dx), abs(dy)) / max(1.0, r * 0.6)) + 1
                seg = [(prev[0] + dx * t / n, prev[1] + dy * t / n) for t in range(1, n + 1)]
            ir = int(r + 1)
            last = prev
            for sx, sy in seg:
                if pattern:
                    if last:
                        run += ((sx - last[0]) ** 2 + (sy - last[1]) ** 2) ** 0.5
                    last = (sx, sy)
                    if run % (pattern[0] + pattern[1]) > pattern[0]:
                        continue
                for oy in range(-ir, ir + 1):
                    for ox in range(-ir, ir + 1):
                        if ox * ox + oy * oy <= r * r:
                            key = (int(sx) + ox, int(sy) + oy)
                            if key not in painted:
                                painted.add(key)
                                blend(key[0], key[1], col, alpha)
            prev = (cx, cy)
    return _png(W, H, img), {"width": W, "height": H, "scale": round(scale, 3), "origin": [round(x0), round(y0)]}


# ------------------------------------------------------------------ Werkzeuge
TOOLS = [
    {"name": "list_notebooks",
     "description": "Listet alle Notizbücher, Abschnitte und Seiten auf, auf die dieser Zugang Zugriff hat (mit IDs, Titeln, Änderungsdatum).",
     "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
     "annotations": {"readOnlyHint": True}},
    {"name": "search_notes",
     "description": "Volltextsuche in Seitentiteln und getipptem Text. Handschrift wird nicht durchsucht – dafür read_page verwenden.",
     "inputSchema": {"type": "object", "properties": {"query": {"type": "string", "description": "Suchbegriff"},
                                                      "limit": {"type": "integer", "default": 20}},
                     "required": ["query"], "additionalProperties": False},
     "annotations": {"readOnlyHint": True}},
    {"name": "read_page",
     "description": "Liest eine Seite: Titel, getippte Texte (mit Autor und Position), Dateianhänge sowie die Handschrift als Bild und eingefügte Bilder.",
     "inputSchema": {"type": "object", "properties": {"page_id": {"type": "string"},
                                                      "include_images": {"type": "boolean", "default": True},
                                                      "region": {"type": "object", "description": "Nur diesen Bereich der Seite (Seitenkoordinaten), z. B. den in der App markierten Ausschnitt.",
                                                                 "properties": {"x": {"type": "number"}, "y": {"type": "number"},
                                                                                "w": {"type": "number"}, "h": {"type": "number"}},
                                                                 "required": ["x", "y", "w", "h"]}},
                     "required": ["page_id"], "additionalProperties": False},
     "annotations": {"readOnlyHint": True}},
    {"name": "create_page",
     "description": "Legt in einem Abschnitt eine neue Seite mit Text an (nur mit Schreibrecht). Zeilen mit '- ' werden Aufzählungen, '[ ] ' offene und '[x] ' erledigte Aufgaben (Kontrollkästchen), ~~Text~~ wird durchgestrichen.",
     "inputSchema": {"type": "object", "properties": {"section_id": {"type": "string"}, "title": {"type": "string"},
                                                      "text": {"type": "string"}},
                     "required": ["section_id", "title"], "additionalProperties": False},
     "annotations": {"readOnlyHint": False, "destructiveHint": False}},
    {"name": "add_text",
     "description": "Fügt auf einer bestehenden Seite ein neues Textfeld hinzu – unten auf der Seite oder an Position x/y (Seitenkoordinaten, z. B. direkt unter einem markierten Bereich). Nur mit Schreibrecht, nicht bei gesperrten Seiten. Vorhandener Inhalt wird nicht verändert.",
     "inputSchema": {"type": "object", "properties": {"page_id": {"type": "string"}, "text": {"type": "string"},
                                                      "x": {"type": "number", "description": "linke Kante (optional)"},
                                                      "y": {"type": "number", "description": "obere Kante (optional)"},
                                                      "due": {"type": "string", "description": "Fälligkeit (optional), JJJJ-MM-TT – ab dem Tag erscheint in der App ein rotes !"}},
                     "required": ["page_id", "text"], "additionalProperties": False},
     "annotations": {"readOnlyHint": False, "destructiveHint": False}},
    {"name": "list_due",
     "description": "Listet Textfelder mit Fälligkeitsdatum (Standard: heute fällige und überfällige, nicht erledigte). Mit all=true auch künftige.",
     "inputSchema": {"type": "object", "properties": {"all": {"type": "boolean", "default": False}}, "additionalProperties": False},
     "annotations": {"readOnlyHint": True}},
    {"name": "set_due",
     "description": "Setzt oder entfernt (due leer) die Fälligkeit eines Textfelds (item_id aus read_page). Nur mit Schreibrecht, nicht bei gesperrten Seiten. Der Text selbst bleibt unverändert.",
     "inputSchema": {"type": "object", "properties": {"page_id": {"type": "string"}, "item_id": {"type": "string"},
                                                      "due": {"type": "string", "description": "JJJJ-MM-TT, leer = entfernen"}},
                     "required": ["page_id", "item_id", "due"], "additionalProperties": False},
     "annotations": {"readOnlyHint": False, "destructiveHint": False}},
    {"name": "replace_text",
     "description": "Ersetzt den Inhalt eines bestehenden Textfelds (item_id aus read_page) – z. B. um eine Liste auf den neuen Stand zu bringen, statt sie unten neu anzuhängen. Nur für Felder, die Claude selbst angelegt hat („von Claude angelegt“ in read_page). Position, Breite und Fälligkeit bleiben. Der vorherige Stand liegt im Seitenverlauf.",
     "inputSchema": {"type": "object", "properties": {"page_id": {"type": "string"}, "item_id": {"type": "string"},
                                                      "text": {"type": "string", "description": "neuer Inhalt; gleiche Schreibweise wie bei add_text (Zeilen mit [ ] / [x] werden Aufgaben, **fett**, ~~durchgestrichen~~)"}},
                     "required": ["page_id", "item_id", "text"], "additionalProperties": False},
     "annotations": {"readOnlyHint": False, "destructiveHint": True}},
    {"name": "delete_item",
     "description": "Löscht ein Textfeld, Bild oder einen Anhang (item_id aus read_page), z. B. einen veralteten Stand. Nur für Elemente, die Claude selbst angelegt hat. Darunterliegende Felder rücken nach oben. Der vorherige Stand liegt 30 Tage im Seitenverlauf.",
     "inputSchema": {"type": "object", "properties": {"page_id": {"type": "string"}, "item_id": {"type": "string"}},
                     "required": ["page_id", "item_id"], "additionalProperties": False},
     "annotations": {"readOnlyHint": False, "destructiveHint": True}},
    {"name": "set_page_refs",
     "description": "Setzt die Verweise eines anderen Programms an einer Seite (z. B. Kontor: Anlage oder Projekt). Die App zeigt sie als Chips in der Kopfzeile, ein Klick öffnet die Adresse. "
                    "refs ersetzt alle bisherigen Verweise dieses Programms an der Seite; leere Liste = alle entfernen. Seiteninhalt wird nie verändert. Nur mit Schreibrecht; auch bei gesperrten Seiten erlaubt.",
     "inputSchema": {"type": "object", "properties": {
         "page_id": {"type": "string"},
         "app": {"type": "string", "enum": ["kontor"], "default": "kontor"},
         "refs": {"type": "array", "maxItems": 20, "items": {"type": "object", "properties": {
             "kind": {"type": "string", "enum": ["anlage", "projekt"]},
             "id": {"type": "string", "description": "ID im anderen Programm"},
             "label": {"type": "string", "description": "Anzeigename, z. B. „Musterstraße 6“"},
             "url": {"type": "string", "description": "https://… – öffnet der Klick auf den Chip"}},
             "required": ["kind", "id", "label", "url"], "additionalProperties": False}}},
         "required": ["page_id", "refs"], "additionalProperties": False},
     "annotations": {"readOnlyHint": False, "destructiveHint": False, "idempotentHint": True}},
    {"name": "list_import_files",
     "description": "Zeigt die Dateien im freigegebenen Ordner „Notizbuch-Import“ auf der Synology (Name, Größe, Datum). "
                    "Dort abgelegte Bilder/PDFs (z. B. Mail-Anhänge, die ein anderer Connector gespeichert hat; im Netzwerk: \\\\<NAS>\\Notizbuch-Import) "
                    "lassen sich mit add_image/add_attachment und import_file einfügen; danach werden sie nach _importiert verschoben.",
     "inputSchema": {"type": "object", "properties": {}, "additionalProperties": False},
     "annotations": {"readOnlyHint": True}},
    {"name": "add_image",
     "description": "Legt ein Bild (JPEG, PNG, GIF, WebP; höchstens 20 MB) auf eine bestehende Seite – unten angehängt oder an Position x/y. "
                    "Optional mit Überschrift, die über dem Bild steht und beim Verschieben mitwandert. Quelle (eine davon): import_file = Datei im freigegebenen Ordner "
                    "„Notizbuch-Import“ auf der Synology (bevorzugt; z. B. dort von einem anderen Connector als Mail-Anhang abgelegt, siehe list_import_files), "
                    "upload_id = vorher per HTTP hochgeladen (POST <MCP-Adresse>/upload?name=foto.jpg), oder data_base64 (nur kleine Bilder). "
                    "Nur mit Schreibrecht, nicht bei gesperrten Seiten. Vorhandener Inhalt wird nicht verändert; was im Weg liegt, rückt die App nach unten.",
     "inputSchema": {"type": "object", "properties": {
         "page_id": {"type": "string"},
         "data_base64": {"type": "string", "description": "Bilddaten als Base64 (auch data:-URL möglich) – nur für kleine Bilder; sonst upload_id"},
         "import_file": {"type": "string", "description": "Dateiname im freigegebenen Ordner „Notizbuch-Import“ auf der Synology (siehe list_import_files) – bevorzugter Weg für Fotos"},
         "upload_id": {"type": "string", "description": "ID aus dem Hochladen per HTTP: POST <MCP-Adresse>/upload?name=foto.jpg mit den Rohdaten als Body (z. B. curl --data-binary @foto.jpg)"},
         "filename": {"type": "string", "description": "z. B. tableau-eingang.jpg"},
         "mime_type": {"type": "string", "description": "image/jpeg, image/png, … (wird sonst am Inhalt erkannt)"},
         "caption": {"type": "string", "description": "Überschrift über dem Bild (optional)"},
         "x": {"type": "number", "description": "linke Kante (optional)"},
         "y": {"type": "number", "description": "obere Kante des Bilds (optional)"},
         "width": {"type": "number", "description": "Anzeigebreite in Seitenpunkten (optional, Standard: Originalbreite, höchstens 720)"}},
         "required": ["page_id"], "additionalProperties": False},
     "annotations": {"readOnlyHint": False, "destructiveHint": False}},
    {"name": "add_attachment",
     "description": "Hängt eine Datei (z. B. PDF-Datenblatt, höchstens 20 MB) als Anhang an eine bestehende Seite – unten oder an Position x/y. "
                    "Quelle: import_file (Datei im freigegebenen Ordner „Notizbuch-Import“ auf der Synology, bevorzugt), upload_id (HTTP-Upload) oder data_base64 (klein). In der App per Doppelklick zu öffnen. Nur mit Schreibrecht, nicht bei gesperrten Seiten.",
     "inputSchema": {"type": "object", "properties": {
         "page_id": {"type": "string"},
         "data_base64": {"type": "string", "description": "Dateiinhalt als Base64 – nur für kleine Dateien; sonst upload_id"},
         "import_file": {"type": "string", "description": "Dateiname im freigegebenen Ordner „Notizbuch-Import“ auf der Synology (siehe list_import_files) – bevorzugter Weg"},
         "upload_id": {"type": "string", "description": "ID aus dem Hochladen per HTTP: POST <MCP-Adresse>/upload?name=datei.pdf mit den Rohdaten als Body"},
         "filename": {"type": "string", "description": "Dateiname mit Endung, z. B. datenblatt-tableau.pdf"},
         "mime_type": {"type": "string", "description": "z. B. application/pdf (optional)"},
         "x": {"type": "number", "description": "linke Kante (optional)"},
         "y": {"type": "number", "description": "obere Kante (optional)"}},
         "required": ["page_id"], "additionalProperties": False},
     "annotations": {"readOnlyHint": False, "destructiveHint": False}},
]


class McpContext(object):
    """Rechte eines Zugangs: Benutzer, erlaubte Notizbücher, Schreibrecht."""

    def __init__(self, srv, con, tok_row):
        self.srv = srv            # Server-Modul (Funktionen wie accessible, next_rev …)
        self.con = con
        self.user = tok_row["user"]
        self.write = bool(tok_row["write"])
        scope = json.loads(tok_row["notebooks"]) if tok_row["notebooks"] else None
        acc = srv.accessible(con, self.user)
        self.notebooks = {nb for nb in acc if scope is None or nb in scope}

    def record(self, rid, rtype=None):
        r = self.con.execute("SELECT * FROM records WHERE id=? AND deleted=0", (rid,)).fetchone()
        if r is None or r["nb"] not in self.notebooks or (rtype and r["type"] != rtype):
            raise ToolError("Nicht gefunden oder kein Zugriff: %s" % rid)
        return r

    def need_write(self):
        if not self.write:
            raise ToolError("Dieser Zugang darf nur lesen. Schreibrecht in der Notizbuch-App unter „Claude-Zugänge“ vergeben.")


DUE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _today():
    return time.strftime("%Y-%m-%d")


def due_state(it, today=None):
    """None | 'done' | 'over' | 'today' | 'future' – wie in der App (editor.js dueState)."""
    if not isinstance(it, dict) or it.get("type") != "text" or not DUE_RE.match(str(it.get("due") or "")):
        return None
    todos = re.findall(r'class="todo(?: done)?"', it.get("html") or "")
    if todos and all("done" in t for t in todos):
        return "done"
    today = today or _today()
    return "over" if it["due"] < today else "today" if it["due"] == today else "future"


def _fmt_due(d):
    y, m, dd = d.split("-")
    return "%s.%s.%s" % (dd, m, y)


def _parse_due(v):
    """Datum als JJJJ-MM-TT oder TT.MM.JJJJ; leer = keine Fälligkeit."""
    v = str(v or "").strip()
    if not v:
        return ""
    m = re.match(r"^(\d{1,2})\.(\d{1,2})\.(\d{4})$", v)
    if m:
        v = "%s-%02d-%02d" % (m.group(3), int(m.group(2)), int(m.group(1)))
    try:
        time.strptime(v, "%Y-%m-%d")
    except ValueError:
        raise ToolError("Datum bitte als JJJJ-MM-TT (z. B. 2026-12-24) oder TT.MM.JJJJ angeben.")
    return v


def tool_list_notebooks(ctx, args):
    rows = [r for r in ctx.con.execute("SELECT * FROM records WHERE deleted=0") if r["nb"] in ctx.notebooks]
    by_parent = {}
    for r in rows:
        by_parent.setdefault(r["parent"], []).append(r)

    def sort_key(r):
        d = json.loads(r["data"])
        return (d.get("sort") or 0, d.get("created") or 0)
    lines = []
    for nb in sorted([r for r in rows if r["type"] == "notebook"], key=sort_key):
        d = json.loads(nb["data"])
        lines.append("📓 %s  (notebook_id: %s)" % (d.get("name") or "Notizbuch", nb["id"]))
        for sec in sorted(by_parent.get(nb["id"], []), key=sort_key):
            sd = json.loads(sec["data"])
            lines.append("   § %s  (section_id: %s%s)" % (sd.get("name") or "Abschnitt", sec["id"], ", archiviert" if sd.get("archived") else ""))
            for pg in sorted([p for p in by_parent.get(sec["id"], []) if p["type"] == "page"], key=sort_key):
                pd = json.loads(pg["data"])
                flags = []
                if pd.get("archived"):
                    flags.append("archiviert")
                if pd.get("locked"):
                    flags.append("gesperrt")
                if pd.get("strokes"):
                    flags.append("Handschrift")
                if any(due_state(it) in ("over", "today") for it in pd.get("items") or []):
                    flags.append("FÄLLIG")
                lines.append("      – %s  (page_id: %s, geändert %s von %s%s)" % (
                    pd.get("title") or "Unbenannte Seite", pg["id"], fmt_time(pg["updated"]), pg["modified_by"] or "?",
                    ", " + ", ".join(flags) if flags else ""))
    if not lines:
        return [{"type": "text", "text": "Keine Notizbücher freigegeben."}]
    head = "Zugang von %s – %s\n\n" % (ctx.user, "Lesen und Schreiben" if ctx.write else "nur Lesen")
    return [{"type": "text", "text": head + "\n".join(lines)}]


def tool_search(ctx, args):
    q = (args.get("query") or "").strip().lower()
    if not q:
        raise ToolError("Bitte einen Suchbegriff angeben.")
    limit = max(1, min(int(args.get("limit") or 20), 100))
    names = {}
    for r in ctx.con.execute("SELECT id, type, parent, data FROM records WHERE type IN ('notebook','section') AND deleted=0"):
        d = json.loads(r["data"])
        names[r["id"]] = (d.get("name") or "", r["parent"])
    hits = []
    for r in ctx.con.execute("SELECT * FROM records WHERE type='page' AND deleted=0 ORDER BY updated DESC"):
        if r["nb"] not in ctx.notebooks:
            continue
        d = json.loads(r["data"])
        title = d.get("title") or ""
        text = d.get("text") or "\n".join(strip_html(it.get("html", "")) for it in d.get("items") or [] if isinstance(it, dict))
        refs = " ".join(str(x.get("label") or "") for x in d.get("refs") or [] if isinstance(x, dict))
        hay = (title + "\n" + text + "\n" + refs).lower()
        i = hay.find(q)
        if i < 0:
            continue
        snip = (title + "\n" + text + "\n" + refs)[max(0, i - 60): i + 120].replace("\n", " ")
        sec = names.get(r["parent"], ("", None))
        nb = names.get(sec[1], ("", None))
        hits.append("– %s › %s › %s  (page_id: %s)\n  …%s…%s" % (nb[0], sec[0], title or "Unbenannte Seite", r["id"], snip,
                                                                    ("\n  " + _ref_line(d)) if _ref_line(d) else ""))
        if len(hits) >= limit:
            break
    return [{"type": "text", "text": ("%d Treffer für „%s“:\n\n" % (len(hits), q) + "\n".join(hits)) if hits else "Keine Treffer für „%s“." % q}]


def tool_read_page(ctx, args):
    r = ctx.record(args.get("page_id", ""), "page")
    d = json.loads(r["data"])
    sec = ctx.con.execute("SELECT data FROM records WHERE id=?", (r["parent"],)).fetchone()
    out = []
    lines = ["# %s" % (d.get("title") or "Unbenannte Seite"),
             "Abschnitt: %s · zuletzt geändert %s von %s%s" % (
                 json.loads(sec["data"]).get("name") if sec else "?", fmt_time(r["updated"]), r["modified_by"] or "?",
                 " · GESPERRT" if d.get("locked") else "")]
    if _ref_line(d):
        lines.append(_ref_line(d))
    items = sorted([it for it in d.get("items") or [] if isinstance(it, dict)], key=lambda it: (it.get("y", 0), it.get("x", 0)))
    region = _region(args.get("region")) if args.get("region") else None
    if region:
        def box(it):
            x, y = it.get("x", 0), it.get("y", 0)
            return (x, y, x + (it.get("w") or 400), y + (it.get("h") or 60))
        items = [it for it in items if _overlaps(box(it), region, 20)]
        lines.append("Nur markierter Bereich: x=%d y=%d Breite=%d Höhe=%d" % (region[0], region[1], region[2] - region[0], region[3] - region[1]))
    images = []
    for it in items:
        who = ", ".join(it.get("us") or ([it.get("au")] if it.get("au") else [])) or "?"
        pos = "x=%d y=%d" % (it.get("x", 0), it.get("y", 0))
        if it.get("au") == AI_USER:
            pos += " · von Claude angelegt (änderbar)"
        if it.get("type") == "text":
            ein = (" · eingefügt %s" % fmt_time(it["ct"])) if isinstance(it.get("ct"), (int, float)) else ""
            st = due_state(it)
            if st:
                ein += " · fällig am %s%s" % (_fmt_due(it["due"]), {"over": " (ÜBERFÄLLIG)", "today": " (HEUTE)", "done": " (alles erledigt)", "future": ""}[st])
            lines.append("\n[Textfeld id=%s · %s%s · %s]\n%s" % (it.get("id"), who, ein, pos, strip_html(it.get("html"))))
        elif it.get("type") == "image":
            lines.append("\n[Bild id=%s%s · %s%s · %s · %s]" % (it.get("id"), " (Hintergrund)" if it.get("bg") else "", it.get("name") or "",
                                                         (" · Überschrift „%s“" % it["cap"]) if it.get("cap") else "", who, pos))
            if it.get("ocr"):
                lines.append("Erkannter Text im Bild (OCR):\n%s" % it["ocr"])
            images.append(it)
        elif it.get("type") == "file":
            lines.append("\n[Datei-Anhang id=%s: %s · %s · %s]" % (it.get("id"), it.get("name") or "Datei", who, pos))
    strokes = d.get("strokes") or []
    if region:
        strokes = [s for s in strokes if isinstance(s, dict) and any(region[0] <= p[0] <= region[2] and region[1] <= p[1] <= region[3] for p in s.get("pts") or [])]
    if strokes:
        authors = sorted({s.get("au") for s in strokes if isinstance(s, dict) and s.get("au")})
        lines.append("\n[Handschrift: %d Striche von %s – siehe Bild]" % (len(strokes), ", ".join(authors) or "?"))
    out.append({"type": "text", "text": "\n".join(lines)})
    if strokes:
        png, info = render_page_png(d, region)
        if png:
            out.append({"type": "text", "text": "Handschrift der Seite (Ausschnitt ab x=%d, y=%d; graue Rahmen = Textfelder/Bilder):" % tuple(info["origin"])})
            out.append({"type": "image", "data": base64.b64encode(png).decode(), "mimeType": "image/png"})
    if args.get("include_images", True):
        for it in images[:MAX_IMAGES]:
            f = ctx.con.execute("SELECT * FROM files WHERE id=?", (it.get("file") or "",)).fetchone()
            p = os.path.join(ctx.srv.FILES_DIR, it.get("file") or "x")
            if f is None or not os.path.isfile(p) or os.path.getsize(p) > MAX_IMAGE_BYTES:
                continue
            mime = (f["mime"] or "").lower()
            if mime not in ("image/png", "image/jpeg", "image/gif", "image/webp"):
                continue
            with open(p, "rb") as fh:
                out.append({"type": "image", "data": base64.b64encode(fh.read()).decode(), "mimeType": mime})
    return out


def _ensure_ai_user(ctx):
    con = ctx.con
    if con.execute("SELECT user FROM users WHERE user=?", (AI_USER,)).fetchone() is None:
        con.execute("INSERT INTO users(user,initials,color,last_seen) VALUES(?,?,?,?)", (AI_USER, AI_INITIALS, AI_COLOR, 0))


def _est_box(it):
    """Ungefähre Fläche eines Elements (x0, y0, x1, y1) – Textfelder mit Zeilenumbruch geschätzt.
    Die App korrigiert neue Felder anschließend mit der echten Höhe (Kennzeichen „fit“)."""
    x, y = it.get("x") or 0, it.get("y") or 0
    if it.get("type") == "text":
        w = it.get("w") or 400
        per = max(10, int((w - 16) / 8.0))             # Zeichen pro Zeile bei 15,5 px Schrift
        lines = 0
        for ln in strip_html(it.get("html", "")).split("\n"):
            lines += max(1, -(-len(ln) // per))
        return x, y, x + w, y + 24 * lines + 12
    return x, y, x + (it.get("w") or 240), y + (it.get("h") or 60)


def _page_boxes(d):
    """Geschätzte Flächen aller Elemente + Unterkante des Inhalts (inkl. Handschrift)."""
    boxes = [_est_box(it) for it in d.get("items") or [] if isinstance(it, dict) and not it.get("bg")]
    bottom = 110
    for b in boxes:
        bottom = max(bottom, b[3])
    for st in d.get("strokes") or []:
        if isinstance(st, dict):
            pts = st.get("pts") or []
            if pts:
                xs = [p[0] for p in pts]; ys = [p[1] for p in pts]
                boxes.append((min(xs), min(ys), max(xs), max(ys)))
                bottom = max(bottom, max(ys))
    return boxes, bottom


def _pos_arg(args):
    if args.get("x") is not None and args.get("y") is not None:
        try:
            return (max(0, min(20000, int(float(args["x"])))), max(0, min(100000, int(float(args["y"])))))
        except (TypeError, ValueError):
            raise ToolError("x und y müssen Zahlen sein.")
    return None


def _free_y(boxes, x, w, y, top_extra=0):
    """Nicht in ein vorhandenes Element hinein: unter das Element setzen, in dem die Position liegt."""
    for _ in range(50):
        hit = [b for b in boxes if b[0] < x + w and b[2] > x and b[1] - 4 <= y - top_extra < b[3] + 10]
        if not hit:
            break
        y = int(max(b[3] for b in hit) + 16 + top_extra)
    return y


def _img_size(data):
    """Breite/Höhe aus PNG, JPEG, GIF oder WebP (nur Standardbibliothek)."""
    try:
        if data[:8] == b"\x89PNG\r\n\x1a\n":
            return struct.unpack(">II", data[16:24])
        if data[:6] in (b"GIF87a", b"GIF89a"):
            return struct.unpack("<HH", data[6:10])
        if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
            if data[12:16] == b"VP8X":
                return 1 + int.from_bytes(data[24:27], "little"), 1 + int.from_bytes(data[27:30], "little")
            if data[12:16] == b"VP8 ":
                w, h = struct.unpack("<HH", data[26:30]); return w & 0x3FFF, h & 0x3FFF
            if data[12:16] == b"VP8L":
                b = int.from_bytes(data[21:25], "little"); return (b & 0x3FFF) + 1, ((b >> 14) & 0x3FFF) + 1
        if data[:2] == b"\xff\xd8":
            i = 2
            while i + 9 < len(data):
                if data[i] != 0xFF:
                    i += 1; continue
                m = data[i + 1]
                if m in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                    h, w = struct.unpack(">HH", data[i + 5:i + 9])
                    # EXIF-Drehung (Handyfotos hochkant) – App zeigt das Bild gedreht an
                    return (h, w) if _jpeg_rotated(data) else (w, h)
                if m in (0xD8, 0x01) or 0xD0 <= m <= 0xD7:
                    i += 2; continue
                i += 2 + struct.unpack(">H", data[i + 2:i + 4])[0]
    except Exception:
        pass
    return None


def _jpeg_rotated(data):
    i = data.find(b"Exif\x00\x00")
    if i < 0 or i > 65536:
        return False
    t = i + 6
    le = data[t:t + 2] == b"II"
    u16 = lambda o: struct.unpack("<H" if le else ">H", data[o:o + 2])[0]
    u32 = lambda o: struct.unpack("<I" if le else ">I", data[o:o + 4])[0]
    try:
        ifd = t + u32(t + 4)
        for k in range(u16(ifd)):
            e = ifd + 2 + 12 * k
            if u16(e) == 0x0112:
                return u16(e + 8) in (5, 6, 7, 8)
    except Exception:
        pass
    return False


MAX_UPLOAD = 20 * 1024 * 1024
IMAGE_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp"}


def save_upload(srv, con, data, mime, name):
    """Rohes Hochladen über /mcp/<Schlüssel>/upload (vorgemerkt bis zur Verwendung, max. 24 h)."""
    if not data:
        raise ValueError("leer")
    fid = "up" + secrets.token_hex(15)
    p = os.path.join(srv.FILES_DIR, fid)
    with open(p + ".part", "wb") as f:
        f.write(data)
    os.replace(p + ".part", p)
    con.execute("INSERT OR REPLACE INTO files(id,mime,name,size,created,user) VALUES(?,?,?,?,?,?)",
                (fid, mime, re.sub(r'[\\/:*?"<>|\r\n\t]', "_", name or "")[:200], len(data), int(time.time()), AI_USER))
    return fid


# ------------------------------------------------------------------ Import-Ordner auf der Synology
# Freigegebener Ordner „Notizbuch-Import“ (legt das Paket an). Andere Programme – z. B. der Mail-Connector
# auf einem anderen Rechner – legen Dateien dort ab; add_image/add_attachment holen sie mit import_file ab.
IMPORT_DIR = os.environ.get("NOTES_IMPORT") or "/var/packages/Notizbuch/shares/Notizbuch-Import"
IMPORT_DONE = "_importiert"
SKIP_NAMES = ("#recycle", "@eaDir", IMPORT_DONE, "Thumbs.db", "desktop.ini")


def _import_dir():
    d = IMPORT_DIR
    if not os.path.isdir(d):                    # Rückfall: Freigabe direkt auf einem Volume suchen
        import glob
        found = sorted(glob.glob("/volume*/Notizbuch-Import"))
        d = found[0] if found else d
    if not os.path.isdir(d):
        raise ToolError("Der Import-Ordner „Notizbuch-Import“ ist nicht vorhanden oder nicht lesbar. "
                        "Er wird beim Installieren/Aktualisieren des Notizbuch-Pakets angelegt.")
    return d


def _clean_imported(d, days=30):
    done = os.path.join(d, IMPORT_DONE)
    try:
        limit = time.time() - days * 86400
        for n in os.listdir(done):
            p = os.path.join(done, n)
            if os.path.isfile(p) and os.path.getmtime(p) < limit:
                os.remove(p)
    except OSError:
        pass


def _import_path(name):
    name = str(name or "").strip()
    if not name or name != os.path.basename(name) or "\\" in name or name.startswith(".") or name in SKIP_NAMES or ".." in name:
        raise ToolError("import_file muss ein Dateiname direkt im Import-Ordner sein (ohne Pfad).")
    p = os.path.join(_import_dir(), name)
    if not os.path.isfile(p):
        raise ToolError("Datei „%s“ liegt nicht im Import-Ordner. list_import_files zeigt, was vorhanden ist." % name)
    return p


def _mark_imported(args):
    """Importierte Datei nach _importiert verschieben (nicht löschen, 30 Tage aufbewahrt)."""
    name = args.get("import_file")
    if not name:
        return
    d = _import_dir()
    src = os.path.join(d, os.path.basename(str(name)))  # gleicher Ordner wie beim Lesen
    done = os.path.join(d, IMPORT_DONE)
    try:
        os.makedirs(done, exist_ok=True)
        dst = os.path.join(done, time.strftime("%Y%m%d-%H%M%S-") + os.path.basename(src))
        os.replace(src, dst)
        os.utime(dst, None)
    except OSError:
        pass                                   # nur Lesen erlaubt: Datei bleibt liegen
    _clean_imported(d)


def _need_import(ctx):
    # Der Import-Ordner ist ein gemeinsamer Ordner auf dem NAS – nur Zugänge von DSM-Administratoren
    if ctx is None or not ctx.srv.is_admin(ctx.user):
        raise ToolError("Der Import-Ordner steht nur Zugängen von DSM-Administratoren zur Verfügung. "
                        "Bitte Bilder/Dateien über upload_id oder data_base64 übergeben.")


def tool_list_import_files(ctx, args):
    ctx.need_write()                          # Import-Ordner nur für Zugänge mit Schreibrecht
    _need_import(ctx)
    d = _import_dir()
    _clean_imported(d)
    rows = []
    for n in sorted(os.listdir(d), key=str.lower):
        p = os.path.join(d, n)
        if n.startswith(".") or n in SKIP_NAMES or not os.path.isfile(p):
            continue
        st = os.stat(p)
        rows.append("– %s  (%s, %s)" % (n, ("%.0f KB" % (st.st_size / 1024)) if st.st_size < 1048576 else "%.1f MB" % (st.st_size / 1048576),
                                         fmt_time(int(st.st_mtime * 1000))))
    if not rows:
        return [{"type": "text", "text": "Der Import-Ordner „Notizbuch-Import“ ist leer."}]
    return [{"type": "text", "text": "Dateien im Import-Ordner „Notizbuch-Import“ (mit add_image/add_attachment und import_file einfügen):\n" + "\n".join(rows)}]


def _decode_upload(args, ctx=None):
    if args.get("import_file"):
        _need_import(ctx)
        p = _import_path(args["import_file"])
        if os.path.getsize(p) > MAX_UPLOAD:
            raise ToolError("Datei zu groß (%.1f MB, höchstens %d MB)." % (os.path.getsize(p) / 1048576, MAX_UPLOAD // 1048576))
        with open(p, "rb") as fh:
            data = fh.read()
        name = re.sub(r'[\\/:*?"<>|\r\n\t]', "_", (args.get("filename") or os.path.basename(p)).strip())[:200]
        return data, name
    uid = args.get("upload_id")
    if uid:
        if not re.match(r"^up[0-9a-f]{30}$", str(uid)):
            raise ToolError("upload_id ist ungültig.")
        f = ctx.con.execute("SELECT * FROM files WHERE id=? AND user=?", (uid, AI_USER)).fetchone()
        p = os.path.join(ctx.srv.FILES_DIR, uid)
        if f is None or not os.path.isfile(p) or f["created"] < time.time() - 86400:
            raise ToolError("Hochgeladene Datei nicht gefunden (upload_id falsch oder älter als 24 Stunden).")
        with open(p, "rb") as fh:
            data = fh.read()
        name = re.sub(r'[\\/:*?"<>|\r\n\t]', "_", (args.get("filename") or f["name"] or "").strip())[:200]
        return data, name
    raw = args.get("data_base64") or ""
    if not raw:
        raise ToolError("import_file, upload_id oder data_base64 angeben.")
    if "," in raw[:100] and raw.lstrip().startswith("data:"):
        raw = raw.split(",", 1)[1]          # data:-URL erlauben
    try:
        data = base64.b64decode(re.sub(r"\s+", "", raw), validate=True)
    except Exception:
        raise ToolError("data_base64 ist kein gültiges Base64.")
    if not data:
        raise ToolError("Keine Daten.")
    if len(data) > MAX_UPLOAD:
        raise ToolError("Datei zu groß (%.1f MB, höchstens %d MB)." % (len(data) / 1048576, MAX_UPLOAD // 1048576))
    name = re.sub(r'[\\/:*?"<>|\r\n\t]', "_", (args.get("filename") or "").strip())[:200]
    return data, name


def _save_blob(ctx, data, mime, name):
    fid = secrets.token_hex(16)
    p = os.path.join(ctx.srv.FILES_DIR, fid)
    with open(p + ".part", "wb") as f:
        f.write(data)
    os.replace(p + ".part", p)
    ctx.con.execute("INSERT OR REPLACE INTO files(id,mime,name,size,created,user) VALUES(?,?,?,?,?,?)",
                    (fid, mime, name, len(data), int(time.time()), AI_USER))
    return fid


def _drop_upload(ctx, args):
    uid = args.get("upload_id")
    if uid and re.match(r"^up[0-9a-f]{30}$", str(uid)):
        ctx.con.execute("DELETE FROM files WHERE id=? AND user=?", (uid, AI_USER))
        try:
            os.remove(os.path.join(ctx.srv.FILES_DIR, uid))
        except OSError:
            pass


def _writable_page(ctx, args):
    ctx.need_write()
    r = ctx.record(args.get("page_id", ""), "page")
    d = json.loads(r["data"])
    if d.get("locked"):
        raise ToolError("Die Seite ist gesperrt. Sie muss erst in der App entsperrt werden.")
    return r, d


def _save_page(ctx, r, d, new_text=""):
    if new_text:
        d["text"] = ((d.get("text") or "") + "\n" + new_text).strip()[:20000]
    ctx.srv._snapshot(ctx.con, r)   # vorherigen Stand im Seitenverlauf sichern
    _ensure_ai_user(ctx)
    ctx.con.execute("UPDATE records SET data=?, updated=?, modified_by=?, rev=? WHERE id=?",
                    (json.dumps(d, ensure_ascii=False, separators=(",", ":")), ctx.srv.now_ms(), AI_USER, ctx.srv.next_rev(ctx.con), r["id"]))


def tool_add_image(ctx, args):
    r, d = _writable_page(ctx, args)
    data, name = _decode_upload(args, ctx)
    mime = (args.get("mime_type") or "").lower().strip()
    if mime in ("jpeg", "jpg"): mime = "image/jpeg"
    if mime in ("png", "gif", "webp"): mime = "image/" + mime
    size = _img_size(data)
    if data[:2] == b"\xff\xd8": mime = "image/jpeg"
    elif data[:8] == b"\x89PNG\r\n\x1a\n": mime = "image/png"
    elif data[:6] in (b"GIF87a", b"GIF89a"): mime = "image/gif"
    elif data[:4] == b"RIFF" and data[8:12] == b"WEBP": mime = "image/webp"
    if mime not in IMAGE_TYPES or not size or size[0] <= 0 or size[1] <= 0:
        raise ToolError("Kein lesbares Bild (erlaubt: JPEG, PNG, GIF, WebP). Für andere Dateien add_attachment verwenden.")
    if not name:
        name = "bild" + IMAGE_TYPES[mime]
    try:
        w = int(float(args["width"])) if args.get("width") is not None else min(720, size[0])
    except (TypeError, ValueError):
        raise ToolError("width muss eine Zahl sein.")
    w = max(40, min(2400, w))
    h = max(1, round(w * size[1] / size[0]))
    cap = (args.get("caption") or "").strip()[:200]
    cap_h = 26 if cap else 0
    boxes, bottom = _page_boxes(d)
    pos = _pos_arg(args)
    x, y = (pos[0], _free_y(boxes, pos[0], w, pos[1] + cap_h, cap_h)) if pos else (48, bottom + 40 + cap_h)
    fid = _save_blob(ctx, data, mime, name)
    _drop_upload(ctx, args)
    _mark_imported(args)
    now = ctx.srv.now_ms()
    item = {"id": secrets.token_hex(16), "type": "image", "x": x, "y": y, "w": w, "h": h, "file": fid, "name": name,
            "au": AI_USER, "mu": AI_USER, "us": [AI_USER], "t": now, "ct": now, "fit": 1}
    if cap:
        item["cap"] = cap
    d.setdefault("items", []).append(item)
    _save_page(ctx, r, d, cap)
    return [{"type": "text", "text": "Bild „%s“ auf „%s“ eingefügt (x=%d, y=%d, %d×%d%s, Kürzel KI). Der vorherige Stand liegt im Seitenverlauf."
             % (name, d.get("title") or "Seite", x, y, w, h, (", Überschrift „%s“" % cap) if cap else "")}]


def tool_add_attachment(ctx, args):
    r, d = _writable_page(ctx, args)
    data, name = _decode_upload(args, ctx)
    if not name:
        raise ToolError("filename fehlt (mit Endung, z. B. datenblatt.pdf).")
    mime = (args.get("mime_type") or "").lower().strip() or "application/octet-stream"
    if data[:5] == b"%PDF-":
        mime = "application/pdf"
    boxes, bottom = _page_boxes(d)
    pos = _pos_arg(args)
    x, y = (pos[0], _free_y(boxes, pos[0], 240, pos[1])) if pos else (48, bottom + 40)
    fid = _save_blob(ctx, data, mime, name)
    _drop_upload(ctx, args)
    _mark_imported(args)
    now = ctx.srv.now_ms()
    item = {"id": secrets.token_hex(16), "type": "file", "x": x, "y": y, "file": fid, "name": name, "size": len(data), "mime": mime,
            "au": AI_USER, "mu": AI_USER, "us": [AI_USER], "t": now, "ct": now, "fit": 1}
    d.setdefault("items", []).append(item)
    _save_page(ctx, r, d, name)
    return [{"type": "text", "text": "Datei „%s“ (%.0f KB) an „%s“ angehängt (x=%d, y=%d, Kürzel KI)."
             % (name, len(data) / 1024, d.get("title") or "Seite", x, y)}]


def _text_item(ctx, text, y):
    now = ctx.srv.now_ms()
    return {"id": secrets.token_hex(16), "type": "text", "x": 48, "y": int(y), "w": 620, "html": text_to_html(text),
            "au": AI_USER, "mu": AI_USER, "us": [AI_USER], "t": now, "ct": now, "fit": 1}


def tool_create_page(ctx, args):
    ctx.need_write()
    sec = ctx.record(args.get("section_id", ""), "section")
    title = (args.get("title") or "").strip()[:200] or "Neue Seite"
    now = ctx.srv.now_ms()
    sorts = [json.loads(r["data"]).get("sort") or 0 for r in ctx.con.execute(
        "SELECT data FROM records WHERE parent=? AND type='page' AND deleted=0", (sec["id"],))]
    items = [_text_item(ctx, args["text"], 150)] if (args.get("text") or "").strip() else []
    data = {"title": title, "titleT": now, "created": now, "sort": (max(sorts) + 1) if sorts else 1, "bg": "lines",
            "items": items, "strokes": [], "text": strip_html(items[0]["html"]) if items else ""}
    pid = secrets.token_hex(16)
    _ensure_ai_user(ctx)
    ctx.con.execute("INSERT INTO records(id,type,parent,nb,data,updated,modified_by,deleted,rev) VALUES(?,?,?,?,?,?,?,0,?)",
                    (pid, "page", sec["id"], sec["nb"], json.dumps(data, ensure_ascii=False, separators=(",", ":")),
                     now, AI_USER, ctx.srv.next_rev(ctx.con)))
    return [{"type": "text", "text": "Seite „%s“ angelegt (page_id: %s). Sie erscheint nach dem nächsten Sync in der App, mit Kürzel KI." % (title, pid)}]


def tool_add_text(ctx, args):
    ctx.need_write()
    r = ctx.record(args.get("page_id", ""), "page")
    d = json.loads(r["data"])
    if d.get("locked"):
        raise ToolError("Die Seite ist gesperrt. Sie muss erst in der App entsperrt werden.")
    text = (args.get("text") or "").strip()
    if not text:
        raise ToolError("Kein Text angegeben.")
    due = _parse_due(args.get("due"))
    boxes, bottom = _page_boxes(d)
    pos = _pos_arg(args)
    item = _text_item(ctx, text, pos[1] if pos else bottom + 40)
    if due:
        item["due"] = due
    if pos:
        item["x"] = pos[0]
        item["y"] = _free_y(boxes, item["x"], item["w"], item["y"])
        pos = (item["x"], item["y"])
    d.setdefault("items", []).append(item)
    d["text"] = ((d.get("text") or "") + "\n" + strip_html(item["html"])).strip()[:20000]
    now = ctx.srv.now_ms()
    ctx.srv._snapshot(ctx.con, r)   # vorherigen Stand im Seitenverlauf sichern
    _ensure_ai_user(ctx)
    ctx.con.execute("UPDATE records SET data=?, updated=?, modified_by=?, rev=? WHERE id=?",
                    (json.dumps(d, ensure_ascii=False, separators=(",", ":")), now, AI_USER, ctx.srv.next_rev(ctx.con), r["id"]))
    where = "bei x=%d, y=%d" % pos if pos else "unten auf der Seite"
    if due:
        where += ", fällig am %s" % _fmt_due(due)
    return [{"type": "text", "text": "Text auf „%s“ ergänzt (%s, Kürzel KI). Der vorherige Stand liegt im Seitenverlauf." % (d.get("title") or "Seite", where)}]


def tool_list_due(ctx, args):
    today = _today()
    names = {}
    for r in ctx.con.execute("SELECT id, parent, data FROM records WHERE type IN ('notebook','section') AND deleted=0"):
        names[r["id"]] = (json.loads(r["data"]).get("name") or "", r["parent"])
    rows = []
    for r in ctx.con.execute("SELECT * FROM records WHERE type='page' AND deleted=0"):
        if r["nb"] not in ctx.notebooks:
            continue
        d = json.loads(r["data"])
        for it in d.get("items") or []:
            st = due_state(it, today)
            if not st or (not args.get("all") and st not in ("over", "today")):
                continue
            sec = names.get(r["parent"], ("", None))
            nb = names.get(sec[1], ("", None))
            first = (strip_html(it.get("html")) or "").strip().split("\n")[0][:80]
            rows.append((it["due"], "– %s%s · %s › %s › %s  (page_id: %s, item_id: %s)\n  %s" % (
                _fmt_due(it["due"]), {"over": " ÜBERFÄLLIG", "today": " HEUTE", "done": " erledigt", "future": ""}[st],
                nb[0], sec[0], d.get("title") or "Unbenannte Seite", r["id"], it.get("id"), first)))
    rows.sort()
    if not rows:
        return [{"type": "text", "text": "Nichts fällig." if not args.get("all") else "Keine Textfelder mit Fälligkeit."}]
    return [{"type": "text", "text": "%d Einträge:\n\n%s" % (len(rows), "\n".join(x[1] for x in rows))}]


def tool_set_due(ctx, args):
    r, d = _writable_page(ctx, args)
    due = _parse_due(args.get("due"))
    it = next((i for i in d.get("items") or [] if isinstance(i, dict) and i.get("id") == args.get("item_id")), None)
    if it is None or it.get("type") != "text":
        raise ToolError("Textfeld nicht gefunden: %s (item_id aus read_page verwenden)" % args.get("item_id"))
    if (it.get("due") or "") == due:
        return [{"type": "text", "text": "Unverändert."}]
    if due:
        it["due"] = due
    else:
        it.pop("due", None)
    it["t"] = ctx.srv.now_ms()
    it["mu"] = AI_USER
    _save_page(ctx, r, d)
    return [{"type": "text", "text": ("Fälligkeit auf %s gesetzt." % _fmt_due(due)) if due else "Fälligkeit entfernt."}]


def _own_item(ctx, d, item_id, types=("text", "image", "file")):
    it = next((i for i in d.get("items") or [] if isinstance(i, dict) and i.get("id") == item_id), None)
    if it is None or it.get("type") not in types:
        raise ToolError("Element nicht gefunden: %s (item_id aus read_page verwenden)" % item_id)
    if it.get("au") != AI_USER:
        raise ToolError("Dieses Element hat %s angelegt, nicht Claude. Claude darf nur selbst angelegte Felder ändern oder löschen – "
                        "bitte in der App ändern oder ein neues Feld mit add_text ergänzen." % (it.get("au") or "ein Benutzer"))
    return it


def _page_text(d):
    return "\n".join(strip_html(i.get("html")) for i in d.get("items") or []
                     if isinstance(i, dict) and i.get("type") == "text").strip()[:20000]


def tool_replace_text(ctx, args):
    r, d = _writable_page(ctx, args)
    it = _own_item(ctx, d, args.get("item_id"), ("text",))
    text = (args.get("text") or "").strip()
    if not text:
        raise ToolError("Kein Text angegeben – zum Entfernen delete_item verwenden.")
    new = _text_item(ctx, text, it.get("y") or 0)
    now = ctx.srv.now_ms()
    it["html"] = new["html"]
    it["t"] = now
    it["ct"] = now
    it["mu"] = AI_USER
    it["fit"] = 1                 # App passt Höhe an und schiebt Felder darunter weiter
    us = it.get("us") or []
    if AI_USER not in us:
        it["us"] = us + [AI_USER]
    d["text"] = _page_text(d)
    _save_page(ctx, r, d)
    return [{"type": "text", "text": "Textfeld auf „%s“ ersetzt. Der vorherige Stand liegt im Seitenverlauf." % (d.get("title") or "Seite")}]


def tool_delete_item(ctx, args):
    r, d = _writable_page(ctx, args)
    it = _own_item(ctx, d, args.get("item_id"))
    items = d.get("items") or []
    x0, y0, x1, _ = _est_box(it)
    items.remove(it)
    # Darunterliegende Felder derselben Spalte nachrücken – genau bis zur alten Oberkante,
    # aber nicht über Handschrift hinweg
    below = [o for o in items if isinstance(o, dict) and not o.get("bg") and (o.get("y") or 0) > y0
             and (o.get("x") or 0) < x1 and _est_box(o)[2] > x0]
    limit = None
    for st in d.get("strokes") or []:
        pts = st.get("pts") if isinstance(st, dict) else None
        if pts:
            sx0, sx1 = min(p[0] for p in pts), max(p[0] for p in pts)
            sy0 = min(p[1] for p in pts)
            if sy0 > y0 and sx0 < x1 and sx1 > x0:
                limit = sy0 if limit is None else min(limit, sy0)
    moved = 0
    if below:
        shift = min(o.get("y") or 0 for o in below) - y0
        now = ctx.srv.now_ms()
        for o in below:
            if shift > 0 and (limit is None or (o.get("y") or 0) < limit):
                o["y"] = (o.get("y") or 0) - shift
                o["t"] = now
                moved += 1
    d["text"] = _page_text(d)
    _save_page(ctx, r, d)
    kind = {"text": "Textfeld", "image": "Bild", "file": "Anhang"}[it["type"]]
    return [{"type": "text", "text": "%s auf „%s“ gelöscht%s. Der vorherige Stand liegt 30 Tage im Seitenverlauf." % (
        kind, d.get("title") or "Seite", (", %d Feld(er) nachgerückt" % moved) if moved else "")}]


REF_APPS = {"kontor": "Kontor"}
REF_KINDS = {"anlage": "Anlage", "projekt": "Projekt"}
REF_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")


def _ref_key(r):
    return "%s|%s|%s" % (r.get("app"), r.get("kind"), r.get("id"))


def _ref_line(d):
    refs = [r for r in d.get("refs") or [] if isinstance(r, dict)]
    return "Verweise: " + "; ".join("%s: %s %s (%s:%s, %s)" % (
        REF_APPS.get(r.get("app"), r.get("app")), REF_KINDS.get(r.get("kind"), r.get("kind")), r.get("label") or "",
        r.get("kind"), r.get("id"), r.get("url")) for r in refs) if refs else ""


def tool_set_page_refs(ctx, args):
    ctx.need_write()
    app = args.get("app") or "kontor"
    if app not in REF_APPS:
        raise ToolError("Unbekanntes Programm: %s" % app)
    r = ctx.record(args.get("page_id", ""), "page")   # Verweise sind kein Inhalt: auch bei gesperrten Seiten
    d = json.loads(r["data"])
    raw = args.get("refs")
    if not isinstance(raw, list) or len(raw) > 20:
        raise ToolError("refs muss eine Liste mit höchstens 20 Einträgen sein.")
    want = {}
    for x in raw:
        if not isinstance(x, dict):
            raise ToolError("Jeder Verweis braucht kind, id, label und url.")
        kind, rid = str(x.get("kind") or ""), str(x.get("id") or "")
        label, url = " ".join(str(x.get("label") or "").split())[:120], str(x.get("url") or "").strip()
        if kind not in REF_KINDS:
            raise ToolError("kind muss %s sein." % " oder ".join(REF_KINDS))
        if not REF_ID_RE.match(rid):
            raise ToolError("Ungültige id: %s" % rid[:80])
        if not label:
            raise ToolError("label fehlt.")
        if not re.match(r"^https?://[^\s<>\"']{3,}$", url, re.I) or len(url) > 500:
            raise ToolError("url muss mit https:// oder http:// beginnen (höchstens 500 Zeichen).")
        ref = {"app": app, "kind": kind, "id": rid, "label": label, "url": url}
        want[_ref_key(ref)] = ref
    now = ctx.srv.now_ms()
    old = [o for o in d.get("refs") or [] if isinstance(o, dict)]
    keep = [o for o in old if o.get("app") != app]
    mine = {_ref_key(o): o for o in old if o.get("app") == app}
    gone = dict(d.get("refsGone") or {})
    out, changed = list(keep), False
    for k, ref in want.items():
        cur = mine.get(k)
        if cur and all(cur.get(f) == ref[f] for f in ("label", "url")):
            out.append(cur)
        else:
            out.append(dict(ref, t=now)); changed = True
        gone.pop(k, None)
    for k in mine:
        if k not in want:
            gone[k] = now; changed = True
    if not changed:
        return [{"type": "text", "text": "Unverändert (%d Verweis(e))." % len(want)}]
    if out:
        d["refs"] = out
    else:
        d.pop("refs", None)
    if gone:
        d["refsGone"] = gone
    _save_page(ctx, r, d)
    return [{"type": "text", "text": "%d Verweis(e) von %s an „%s“ gesetzt." % (len(want), REF_APPS[app], d.get("title") or "Seite")}]


HANDLERS = {"list_notebooks": tool_list_notebooks, "search_notes": tool_search, "read_page": tool_read_page,
            "create_page": tool_create_page, "add_text": tool_add_text,
            "add_image": tool_add_image, "add_attachment": tool_add_attachment, "list_import_files": tool_list_import_files,
            "list_due": tool_list_due, "set_due": tool_set_due,
            "replace_text": tool_replace_text, "delete_item": tool_delete_item, "set_page_refs": tool_set_page_refs}

INSTRUCTIONS = ("Zugriff auf das persönliche Notizbuch (OneNote-ähnlich) auf einer Synology. Struktur: Notizbücher > Abschnitte > Seiten. "
                "Seiten enthalten getippte Textfelder, Handschrift (als Bild in read_page) und Bilder. Erst list_notebooks oder "
                "search_notes verwenden, dann read_page. Schreiben nur mit create_page/add_text/add_image/add_attachment (Bilder/PDFs am besten über den Ordner „Notizbuch-Import“, siehe list_import_files); fremder Inhalt wird nie geändert – nur die Fälligkeit (set_due). Von Claude selbst angelegte Felder lassen sich mit replace_text ersetzen oder mit delete_item löschen (z. B. Listen auf den neuen Stand bringen statt anzuhängen). Fällige Einträge: list_due. Verweise anderer Programme (z. B. Kontor-Anlage) an einer Seite: set_page_refs.")


def handle_rpc(srv, con, tok_row, msg):
    """Verarbeitet eine JSON-RPC-Nachricht. Gibt die Antwort (dict) oder None (Benachrichtigung) zurück."""
    if not isinstance(msg, dict) or msg.get("jsonrpc") != "2.0":
        return {"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}}
    mid = msg.get("id")
    method = msg.get("method")
    params = msg.get("params") or {}
    if mid is None:   # Benachrichtigung (z. B. notifications/initialized)
        return None

    def ok(result):
        return {"jsonrpc": "2.0", "id": mid, "result": result}

    if method == "initialize":
        req = params.get("protocolVersion")
        ver = req if req in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0]
        return ok({"protocolVersion": ver, "capabilities": {"tools": {"listChanged": False}},
                   "serverInfo": {"name": "notizbuch", "title": "Notizbuch (Synology)", "version": srv.VERSION},
                   "instructions": INSTRUCTIONS})
    if method == "ping":
        return ok({})
    ctx = McpContext(srv, con, tok_row)
    if method == "tools/list":
        tools = [t for t in TOOLS if ctx.write or (t["annotations"].get("readOnlyHint") and t["name"] != "list_import_files")]
        return ok({"tools": tools})
    if method == "tools/call":
        name = params.get("name")
        fn = HANDLERS.get(name)
        if fn is None:
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": "Unbekanntes Werkzeug: %s" % name}}
        try:
            content = fn(ctx, params.get("arguments") or {})
            con.commit()
            return ok({"content": content, "isError": False})
        except ToolError as e:
            con.rollback()
            return ok({"content": [{"type": "text", "text": str(e)}], "isError": True})
    if method in ("resources/list", "prompts/list"):
        return ok({method.split("/")[0]: []})
    return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": "Method not found: %s" % method}}

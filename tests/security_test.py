"""Sicherheitstests: Schadcode in Notizen, Dateien, Umwandlungsdienst, Sitzungen, CSRF, Zugriff."""
import os, time, json, ssl, urllib.request, http.cookiejar
from lib import *
restart()
ctx = ssl.create_default_context(); ctx.check_hostname = False; ctx.verify_mode = ssl.CERT_NONE

def http(method, path, body=None, cookie=None, headers=None, raw=False):
    h = {"Content-Type": "application/json"}; h.update(headers or {})
    if cookie: h["Cookie"] = cookie
    data = body if (raw or body is None) else json.dumps(body).encode()
    req = urllib.request.Request(BASE + path, data=data, method=method, headers=h)
    try:
        with urllib.request.urlopen(req, context=ctx, timeout=20) as r:
            return r.status, dict(r.headers), r.read()
    except urllib.error.HTTPError as e:
        return e.code, dict(e.headers), e.read()

def login_cookie(user, pw):
    s, h, b = http("POST", "/api/login", {"user": user, "password": pw})
    return (h.get("Set-Cookie") or "").split(";")[0], s

roman, _ = login_cookie("roman", "Geheim!1")
eve, _ = login_cookie("eve", "Eve!2345")

# --- 3/5: Dateien
fid = "evilfile0000000000001"
s, h, b = http("PUT", "/api/files/" + fid, b"<script>alert(1)</script>", cookie=eve, headers={"Content-Type": "text/html"}, raw=True)
s, h, b = http("GET", "/files/" + fid, cookie=eve)
ct = h.get("Content-Type", ""); cd = h.get("Content-Disposition", "")
check("HTML-Datei wird nicht als Webseite ausgeliefert", "text/html" not in ct or cd.startswith("attachment"), (s, ct, cd))
check("nosniff bei Dateien", h.get("X-Content-Type-Options") == "nosniff", h)
s, h, b = http("GET", "/files/" + fid, cookie=roman)
check("fremde, nicht geteilte Datei nicht lesbar", s in (403, 404), s)
s, h, b = http("PUT", "/api/files/" + fid, b"x", cookie=roman, headers={"Content-Type": "image/png"}, raw=True)
check("fremde Datei nicht überschreibbar", s in (403, 409), s)
pid = "ownimage000000000000001"
http("PUT", "/api/files/" + pid, b"\x89PNG\r\n\x1a\n" + b"0" * 100, cookie=roman, headers={"Content-Type": "image/png"}, raw=True)
s, h, b = http("GET", "/files/" + pid, cookie=roman)
check("eigenes Bild weiter lesbar (inline)", s == 200 and h.get("Content-Type") == "image/png" and not h.get("Content-Disposition", "").startswith("attachment"), (s, h.get("Content-Type"), h.get("Content-Disposition")))

# --- 4: Umwandlungsdienst
s, h, b = http("POST", "/api/convert/config", {"url": "https://example.com"}, cookie=eve)
check("Nicht-Admin darf Umwandlungsdienst nicht umstellen", s == 403, (s, b[:200]))
s, h, b = http("POST", "/api/convert/config", {"url": "https://example.com"}, cookie=roman)
check("Admin: nur Adressen im Heimnetz/auf der NAS", s == 400 and b"Heimnetz" in b, (s, b[:200]))

# --- 6: Anmeldung mit riesigem Body
# Nur den Kopf mit großer Content-Length senden und die Antwort lesen: Der Server antwortet 413, ohne den Body
# zu lesen (unter Windows bricht das Senden eines großen Bodys sonst mit einem Verbindungsfehler ab).
from http.client import HTTPSConnection as _HTTPS
_c = _HTTPS("127.0.0.1", 8770, context=ctx, timeout=20)
_c.putrequest("POST", "/api/login"); _c.putheader("Content-Type", "application/json")
_c.putheader("Content-Length", "200012"); _c.endheaders()
s = _c.getresponse().status; _c.close()
check("Anmeldung lehnt große Anfragen ab", s == 413, s)

# --- 11: CSRF
s, h, b = http("POST", "/api/logout", {}, cookie=roman, headers={"Sec-Fetch-Site": "cross-site", "Origin": "https://evil.example"})
check("Anfrage von fremder Seite abgelehnt", s == 403, s)

# --- Sicherheits-Header der Oberfläche
s, h, b = http("GET", "/")
check("CSP für die Oberfläche", "script-src 'self'" in h.get("Content-Security-Policy", ""), h.get("Content-Security-Policy"))
check("Einbetten verboten", "frame-ancestors 'none'" in h.get("Content-Security-Policy", ""), h)

# --- 7: Abmelden macht Sitzung ungültig
c2, _ = login_cookie("roman", "Geheim!1")
http("POST", "/api/logout", {}, cookie=c2)
s, h, b = http("GET", "/api/status", cookie=c2)
check("nach Abmelden ist die Sitzung ungültig", json.loads(b)["auth"] is False, b)
s, h, b = http("GET", "/api/status", cookie=roman)
check("andere Sitzung bleibt gültig", json.loads(b)["auth"] is True, b)

# --- 8: Sperre lässt sich nicht mit gefälschter IP umgehen (Gegenstelle öffentlich simuliert über Header geht nicht -> Konto-Limit)
for i in range(25):
    s, h, b = http("POST", "/api/login", {"user": "flo", "password": "falsch%d" % i}, headers={"X-Forwarded-For": "203.0.113.%d" % i})
s, h, b = http("POST", "/api/login", {"user": "flo", "password": "Flo!2345"}, headers={"X-Forwarded-For": "198.51.100.7"})
check("Konto-Limit nach vielen Fehlversuchen greift", s == 429, (s, b[:120]))

# --- Geteilte Datei: Mitglied darf lesen, sobald sie in einer geteilten Seite steckt
now = int(time.time() * 1000)
nbid, secid, pgid = "nbshare00000001", "secshare0000001", "pgshare00000001"
shared_fid = "sharedimg0000000000001"
http("PUT", "/api/files/" + shared_fid, b"\x89PNG\r\n\x1a\n" + b"1" * 50, cookie=roman, headers={"Content-Type": "image/png"}, raw=True)
s, h, b = http("GET", "/files/" + shared_fid, cookie=eve)
check("Datei vor dem Teilen für andere nicht lesbar", s == 404, s)
chg = [{"id": nbid, "type": "notebook", "data": {"name": "Geteilt", "color": "#336699"}, "updated": now},
       {"id": secid, "type": "section", "parent": nbid, "data": {"name": "A"}, "updated": now},
       {"id": pgid, "type": "page", "parent": secid, "data": {"title": "Bild", "items": [{"id": "img1img1img1", "type": "image", "x": 0, "y": 0, "w": 50, "h": 50, "file": shared_fid}]}, "updated": now}]
s, h, b = http("POST", "/api/sync", {"since": 0, "changes": chg}, cookie=roman)
s, h, b = http("POST", "/api/share/" + nbid, {"add": "eve"}, cookie=roman)
check("Notizbuch geteilt", s == 200, (s, b[:150]))
s, h, b = http("GET", "/files/" + shared_fid, cookie=eve)
check("Datei in geteilter Seite für Mitglied lesbar", s == 200, s)

# --- Überall abmelden
c3, _ = login_cookie("eve", "Eve!2345")
s, h, b = http("POST", "/api/logout-all", {}, cookie=c3)
check("Überall abmelden ok", s == 200, s)
s, h, b = http("GET", "/api/status", cookie=eve)
check("nach 'Überall abmelden' auch andere Sitzungen ungültig", json.loads(b)["auth"] is False, b)
s, h, b = http("GET", "/api/status", cookie=roman)
check("Sitzungen anderer Benutzer bleiben", json.loads(b)["auth"] is True, b)
eve, _ = login_cookie("eve", "Eve!2345")

# --- MCP: Import-Ordner nur für Administratoren, Render-Grenzen
def mcp_key(cookie, write=True):
    s, h, b = http("POST", "/api/mcp-tokens", {"name": "test", "write": write}, cookie=cookie)
    return json.loads(b)["token"]
def mcp_call(tok, name, args):
    s, h, b = http("POST", "/mcp/" + tok, {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}})
    return s, json.loads(b)
open(os.path.join(TEST_DIR, "import", "foto.png"), "wb").write(b"\x89PNG\r\n\x1a\n")
s, r = mcp_call(mcp_key(eve), "list_import_files", {})
check("Import-Ordner für Nicht-Admin gesperrt", "Administrator" in json.dumps(r, ensure_ascii=False), r)
s, r = mcp_call(mcp_key(roman), "list_import_files", {})
check("Import-Ordner für Admin sichtbar", "foto.png" in json.dumps(r, ensure_ascii=False), r)
big = {"id": pgid, "type": "page", "parent": secid, "data": {"title": "Riesig", "strokes": [{"pts": [[0, 0], [400, 300]], "size": 1e9, "color": "#000"}], "items": []}, "updated": now + 5, "baseRev": 0}
http("POST", "/api/sync", {"since": 0, "changes": [big]}, cookie=roman)
t0 = time.time(); s, r = mcp_call(mcp_key(roman), "read_page", {"page_id": pgid})
check("riesige Strichstärke wird begrenzt (schnell gerendert)", s == 200 and time.time() - t0 < 10, (s, round(time.time() - t0, 1)))

# --- 1/2: Schadcode in Notizen (Oberfläche)
with sync_playwright() as p:
    b_, c, pg = browser(p)
    login(pg)
    pg.evaluate("""async () => { const s = await import('/js/store.js');
        const page = [...s.records.values()].find(r => r.type === 'page' && !r.deleted);
        page.data.items.push({ id: 'xss1xss1xss1', type: 'text', x: 60, y: 700, w: 400, html: '<div>harmlos</div><img src=x onerror="window.__pwn1=1"><a href="javascript:window.__pwn3=1">x</a>', t: Date.now() });
        s.save(page, { immediate: true });
        const nb = [...s.records.values()].find(r => r.type === 'notebook');
        nb.data.color = '"><img src=x onerror="window.__pwn2=1">'; s.save(nb, { immediate: true }); }""")
    sync(pg, 2.5); pg.reload(); time.sleep(3)
    pg.evaluate("document.querySelectorAll('.item.text a').forEach(a => a.click())"); time.sleep(0.3)
    check("Text mit Schadcode: kein Skript ausgeführt", pg.evaluate("window.__pwn1 === undefined && window.__pwn3 === undefined"))
    check("harmloser Text bleibt sichtbar", "harmlos" in pg.inner_text(".sheet"))
    check("Notizbuch-Farbe mit Schadcode: kein Skript ausgeführt", pg.evaluate("window.__pwn2 === undefined"))
    b_.close()
done()

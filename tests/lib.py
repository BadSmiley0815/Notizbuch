"""Gemeinsame Hilfen für die Oberflächen-Tests (Playwright, Chromium)."""
import time, json, subprocess, os, sys, tempfile
from playwright.sync_api import sync_playwright
BASE = "https://127.0.0.1:8770"
HERE = os.path.dirname(os.path.abspath(__file__))
TEST_DIR = os.environ.get("NB_TEST_DIR") or os.path.join(tempfile.gettempdir(), "nbtest")   # wie start.sh/start.py
results, errs = [], []

def check(name, cond, extra=""):
    ok = bool(cond)
    results.append(ok)
    print(("OK   " if ok else "FAIL ") + name + ("" if ok else "  " + str(extra)[:300]))

def restart():
    if os.name == "nt":   # Windows: gleicher Ablauf in Python
        subprocess.run([sys.executable, os.path.join(HERE, "start.py")], check=True)
    else:
        subprocess.run([os.path.join(HERE, "start.sh")], check=True)

def login(pg, user="roman", pw="Geheim!1"):
    pg.goto(BASE + "/")
    pg.wait_for_selector("dialog.dlg input[type=password]", timeout=15000)
    ins = pg.query_selector_all("dialog.dlg input")
    ins[0].fill(user); ins[1].fill(pw)
    pg.keyboard.press("Enter")
    pg.wait_for_selector(".sheet", timeout=15000)
    time.sleep(1.2)

def sync(pg, wait=1.5):
    pg.evaluate("import('/js/store.js').then(s => s.sync())")
    time.sleep(wait)

def api(pg, path, method="GET", body=None, headers=None):
    """Aufruf mit der Sitzung der Seite; liefert [status, text]."""
    return pg.evaluate("""async ([p, m, b, h]) => { const r = await fetch(p, { method: m, headers: Object.assign({'Content-Type': 'application/json'}, h || {}), body: b === null ? undefined : (typeof b === 'string' ? b : JSON.stringify(b)) }); return [r.status, await r.text()]; }""", [path, method, body, headers])

def browser(p, **kw):
    # NB_TEST_CHANNEL=msedge nutzt den installierten Edge statt des Playwright-Chromiums
    b = p.chromium.launch(channel=os.environ.get("NB_TEST_CHANNEL") or None)
    c = b.new_context(viewport={"width": 1300, "height": 900}, ignore_https_errors=True, **kw)
    pg = c.new_page()
    pg.on("pageerror", lambda e: errs.append(str(e)))
    return b, c, pg

def done():
    print("JS-Fehler:", errs, "| ERGEBNIS:", sum(results), "von", len(results))
    raise SystemExit(0 if all(results) and not errs else 1)

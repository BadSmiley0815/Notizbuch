"""1.10.2: Direktlinks (#p= / #s=), „Link kopieren“, Verweise anderer Programme (refs, set_page_refs)."""
import time, json
from lib import *
restart()
with sync_playwright() as p:
    b, c, pg = browser(p, permissions=["clipboard-read", "clipboard-write"])
    login(pg)
    sync(pg, 2.0)
    tok = json.loads(api(pg, "/api/mcp-tokens", "POST", {"name": "t", "write": True})[1])["token"]
    ro = json.loads(api(pg, "/api/mcp-tokens", "POST", {"name": "r", "write": False})[1])["token"]

    def mcp(name, args, t=None):
        s_, t_ = api(pg, "/mcp/" + (t or tok), "POST", {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}})
        r = json.loads(t_)["result"]; return r["content"][0]["text"], r.get("isError")

    tree, _ = mcp("list_notebooks", {})
    sec = tree.split("section_id: ")[1].split(")")[0].split(",")[0].strip()
    first = tree.split("page_id: ")[1].split(",")[0].strip()
    # zweite Seite per MCP, damit es etwas zum Springen gibt
    mcp("create_page", {"section_id": sec, "title": "Zielseite", "text": "Hier steht etwas"})
    tree, _ = mcp("list_notebooks", {})
    target = [l for l in tree.splitlines() if "Zielseite" in l][0].split("page_id: ")[1].split(",")[0].strip()
    sync(pg, 2.0)
    pg.evaluate("document.body.classList.remove('nav-open','pages-open-mobile')")

    # --- Direktlink auf vorhandene Seite
    pg.goto(BASE + "/#p=" + target); pg.wait_for_selector(".sheet", timeout=15000); time.sleep(1.5)
    check("#p= öffnet die Seite", pg.evaluate("() => window.__editor.titleEl.value") == "Zielseite")
    check("Hash danach entfernt", pg.evaluate("() => location.hash") == "")
    # --- Wechsel per hashchange
    pg.evaluate("(id) => { location.hash = 'p=' + id; }", first); time.sleep(0.8)
    check("hashchange öffnet andere Seite", pg.evaluate("() => localStorage.getItem('nb.page')") == first)
    # --- Seite, die erst noch kommt
    mcp("create_page", {"section_id": sec, "title": "Kommt später", "text": "neu"})
    tree, _ = mcp("list_notebooks", {})
    later = [l for l in tree.splitlines() if "Kommt später" in l][0].split("page_id: ")[1].split(",")[0].strip()
    pg.evaluate("(id) => { location.hash = 'p=' + id; }", later); time.sleep(0.5)
    sync(pg, 2.5)
    check("noch nicht abgeglichene Seite öffnet nach dem Abgleich", pg.evaluate("() => window.__editor.titleEl.value") == "Kommt später")
    # --- unbekannte Seite
    pg.evaluate("() => { location.hash = 'p=gibtsnicht123'; }"); time.sleep(0.4); sync(pg, 2.0)
    toasts = pg.evaluate("() => [...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | ')")
    check("unbekannte Seite: Hinweis statt Fehler", "nicht gefunden" in toasts, toasts)
    # --- Abschnitt
    pg.evaluate("(id) => { location.hash = 's=' + id; }", sec); time.sleep(0.8)
    check("#s= öffnet den Abschnitt", pg.evaluate("() => localStorage.getItem('nb.section')") == sec)

    # --- Link kopieren im Seitenmenü
    pg.evaluate("(id) => { location.hash = 'p=' + id; }", target); time.sleep(0.8)
    pg.evaluate("document.body.classList.add('pages-open-mobile')")
    pg.click("#page-list .page-row.current .more", timeout=5000)
    pg.click(".menu >> text=Link kopieren"); time.sleep(0.5)
    clip = pg.evaluate("() => navigator.clipboard.readText()")
    check("Link kopieren liefert Direktlink", clip == BASE + "/#p=" + target, clip)
    pg.evaluate("document.body.classList.remove('nav-open','pages-open-mobile')")

    # --- set_page_refs: Rechte und Prüfungen
    ref = {"kind": "anlage", "id": "42", "label": "Musterstraße 6", "url": "https://kontor.example/anlagen/42"}
    txt, err = mcp("set_page_refs", {"page_id": target, "refs": [ref]}, ro)
    check("set_page_refs nur mit Schreibrecht", err and "nur lesen" in txt, txt)
    txt, err = mcp("set_page_refs", {"page_id": target, "refs": [dict(ref, url="javascript:alert(1)")]})
    check("javascript:-Adresse abgelehnt", err and "https://" in txt, txt)
    txt, err = mcp("set_page_refs", {"page_id": target, "refs": [dict(ref, kind="kunde")]})
    check("unbekannte Art abgelehnt", err, txt)
    bad = dict(ref, id="43", label='<img src=x onerror="window.__xss=1">')
    txt, err = mcp("set_page_refs", {"page_id": target, "refs": [ref, bad]})
    check("set_page_refs setzt Verweise", not err and "2 Verweis" in txt, txt)
    txt, err = mcp("set_page_refs", {"page_id": target, "refs": [ref, bad]})
    check("gleicher Stand = unverändert", "Unverändert" in txt, txt)
    rp, _ = mcp("read_page", {"page_id": target})
    check("read_page zeigt Verweise", "Verweise: Kontor: Anlage Musterstraße 6 (anlage:42" in rp, rp[:400])
    sr, _ = mcp("search_notes", {"query": "Musterstraße"})
    check("search_notes findet und zeigt Verweise", target in sr and "Verweise:" in sr, sr)
    # gesperrte Seite: Verweise trotzdem erlaubt, Inhalt nicht
    sync(pg, 2.5)
    chips = pg.evaluate("() => [...document.querySelectorAll('.ref-chip a')].map(a => a.textContent)")
    check("App zeigt Chips", chips == ["Kontor: Anlage Musterstraße 6", 'Kontor: Anlage <img src=x onerror="window.__xss=1">'] or sorted(chips) == sorted(["Kontor: Anlage Musterstraße 6", 'Kontor: Anlage <img src=x onerror="window.__xss=1">']), chips)
    check("Label nur als Text (kein HTML)", pg.evaluate("() => !document.querySelector('.ref-chip img') && !window.__xss"))
    # Klick öffnet die Adresse in neuem Fenster
    c.route("https://kontor.example/**", lambda route: route.fulfill(status=200, body="ok", content_type="text/plain"))
    with c.expect_page(timeout=8000) as newp:
        pg.click(".ref-chip a >> nth=0")
    newp.value.wait_for_load_state(); opened = newp.value.url; newp.value.close()
    check("Klick öffnet die Adresse", opened.startswith("https://kontor.example/anlagen/"), opened)

    # × entfernt einen Verweis, Abgleich zum Server
    pg.click(".ref-chip:has-text('onerror') .ref-x"); time.sleep(0.8); sync(pg, 2.5)
    rp, _ = mcp("read_page", {"page_id": target})
    check("× entfernt Verweis auch auf dem Server", "anlage:43" not in rp and "anlage:42" in rp, rp[:400])
    # MCP setzt neu, App hat lokal parallel einen anderen entfernt -> Zusammenführen als Menge
    merged = pg.evaluate("""async () => { const m = await import('/js/merge.js');
        const base = { refs: [{app:'kontor',kind:'anlage',id:'1',t:1},{app:'kontor',kind:'projekt',id:'2',t:1}] };
        const server = { refs: [...base.refs, {app:'kontor',kind:'anlage',id:'3',t:5}] };
        const local = { refs: [base.refs[0]], refsGone: {'kontor|projekt|2': 4} };
        const o = m.mergePage(base, server, local); return (o.refs || []).map(r => r.kind + r.id).sort().join(','); }""")
    check("Zusammenführen: neu vom Server + lokal entfernt", merged == "anlage1,anlage3", merged)
    # leere Liste entfernt alle Kontor-Verweise; fremde Programme bleiben unberührt
    pg.evaluate("""async (id) => { const s = await import('/js/store.js'); const r = s.records.get(id);
        r.data.refs = (r.data.refs || []).concat([{app:'anderes', kind:'x', id:'9', label:'Fremd', url:'https://example.org/', t: Date.now()}]); s.save(r); }""", target)
    sync(pg, 2.5)
    txt, err = mcp("set_page_refs", {"page_id": target, "refs": []})
    rp, _ = mcp("read_page", {"page_id": target})
    check("leere Liste entfernt nur Kontor-Verweise", not err and "anlage:42" not in rp and "Fremd" in rp, rp[:400])
    sync(pg, 2.5); time.sleep(0.5)
    chips = pg.evaluate("() => [...document.querySelectorAll('.ref-chip a')].map(a => a.textContent)")
    check("App übernimmt Entfernen", chips == ["anderes: Fremd"], chips)
    # Seitenverlauf
    hist = api(pg, "/api/history/" + target)
    check("Verweis-Änderungen im Seitenverlauf", hist[0] == 200, hist[1][:200])
    b.close()
done()

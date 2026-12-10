"""1.10.0: Aufräumen und Fälligkeit (Oberfläche, Abgleich, MCP)."""
import os, time, json, datetime
from lib import *
restart()
YEST = (datetime.date.today() - datetime.timedelta(days=1)).isoformat()
NEXT = (datetime.date.today() + datetime.timedelta(days=7)).isoformat()

def tops(pg):
    return pg.evaluate("() => [...document.querySelectorAll('.items .item.text')].map(e => [e.offsetLeft, e.offsetTop, e.offsetHeight, e.querySelector('.tx').innerText.trim()])")

with sync_playwright() as p:
    b, c, pg = browser(p)
    login(pg)
    # eigene Testseite mit vier Feldern und großen Lücken
    pg.evaluate("""() => { const ed = window.__editor;
        ed.data.items.filter(i => i.type === 'text').forEach(i => ed.deleteItem(i.id));
        for (const [x, y, t] of [[60, 300, 'Erstes'], [60, 700, 'Zweites'], [500, 760, 'Daneben'], [60, 1200, 'Drittes']]) {
          const it = ed.createText(x, y); const el = ed.itemEls.get(it.id); const tx = el.querySelector('.tx');
          tx.innerHTML = '<div>' + t + '</div>'; it.html = tx.innerHTML; it.x = x; it.y = y; el.style.left = x + 'px'; el.style.top = y + 'px';
        }
        ed.changed(); document.activeElement && document.activeElement.blur(); }""")
    time.sleep(0.5)
    before = sorted(tops(pg), key=lambda r: r[1])
    pg.click("#btn-tidy"); time.sleep(0.4)
    after = {r[3]: r for r in tops(pg)}
    check("Aufräumen: erstes Feld nach oben", after["Erstes"][1] <= 110, after)
    check("Aufräumen: zweites direkt unter dem ersten", after["Zweites"][1] - (after["Erstes"][1] + after["Erstes"][2]) <= 16, after)
    check("Aufräumen: Feld daneben bleibt rechts und rückt hoch", after["Daneben"][0] > 400 and after["Daneben"][1] < 300, after)
    check("Aufräumen: Reihenfolge bleibt", after["Erstes"][1] < after["Zweites"][1] < after["Drittes"][1], after)
    pg.keyboard.press("Control+z"); time.sleep(0.3)
    back = {r[3]: r[1] for r in tops(pg)}
    check("Aufräumen rückgängig", back["Drittes"] == 1200, back)
    pg.keyboard.press("Control+y"); time.sleep(0.3)

    # Fälligkeit über das ⋯-Menü
    fid = pg.evaluate("() => window.__editor.data.items.find(i => i.type === 'text' && /Zweites/.test(i.html)).id")
    box = pg.query_selector(f".item[data-id='{fid}']")
    box.hover(); time.sleep(0.2)
    pg.click(f".item[data-id='{fid}'] .tt-more"); time.sleep(0.2)
    pg.click("text=Fällig am…"); time.sleep(0.2)
    pg.fill("dialog.dlg input[type=date]", YEST)
    pg.click("dialog.dlg button[value=ok]"); time.sleep(1.0)
    bar = pg.query_selector(f".item[data-id='{fid}'] .due-bar")
    check("Fälligkeitsleiste rot (überfällig)", bar and bar.get_attribute("data-st") == "over" and "Überfällig" in bar.inner_text(), bar and bar.inner_text())
    check("rotes ! an Seite, Abschnitt und Notizbuch",
          pg.query_selector(".page-row.current .due-bang") and pg.query_selector(".sec-row.current .due-bang") and pg.query_selector(".nb-row .due-bang"),
          pg.evaluate("() => document.querySelectorAll('.due-bang').length"))
    if os.environ.get("SHOT"): pg.screenshot(path=os.environ["SHOT"])
    sync(pg, 2.0)
    # Abgleich + MCP
    st, txt = api(pg, "/api/mcp-tokens", "POST", {"name": "t", "write": True})
    tok = json.loads(txt)["token"]
    def mcp(name, args):
        s_, t_ = api(pg, "/mcp/" + tok, "POST", {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}})
        return json.loads(t_)["result"]["content"][0]["text"]
    out = mcp("list_due", {})
    check("MCP list_due zeigt Eintrag", "ÜBERFÄLLIG" in out and fid in out, out)
    pid = pg.evaluate("() => window.__editingId || null") or out.split("page_id: ")[1].split(",")[0]
    rp = mcp("read_page", {"page_id": pid, "include_images": False})
    check("MCP read_page zeigt Fälligkeit", "fällig am" in rp, rp[:400])
    check("MCP set_due verschiebt", "gesetzt" in mcp("set_due", {"page_id": pid, "item_id": fid, "due": NEXT}))
    check("MCP add_text mit due", "fällig am" in mcp("add_text", {"page_id": pid, "text": "[ ] Von Claude", "due": YEST}))
    sync(pg, 2.5); time.sleep(1)
    st2 = pg.evaluate(f"() => {{ const b = document.querySelector(\".item[data-id='{fid}'] .due-bar\"); return b && b.dataset.st; }}")
    check("nach Abgleich: verschobene Fälligkeit nicht mehr rot", st2 == "future", st2)
    check("neues KI-Feld mit Fälligkeit rot", pg.query_selector(".due-bar[data-st=over]"))
    # alle Aufgaben abhaken -> ! verschwindet
    pg.evaluate("""() => { const ed = window.__editor; const it = ed.data.items.find(i => /Von Claude/.test(i.html || ''));
        const el = ed.itemEls.get(it.id); el.querySelectorAll('.todo').forEach(t => ed.toggleTodo(t)); }""")
    time.sleep(1.2)
    check("alles abgehakt: kein ! mehr", not pg.query_selector(".due-bang"), pg.evaluate("() => document.querySelectorAll('.due-bang').length"))
    check("abgehakt: Leiste grau", pg.query_selector(".due-bar[data-st=done]"))
    b.close()
done()

"""1.10.3: Aufräumen löst Überlappungen, Felder bleiben unter dem Titel, ⋯ des obersten Felds klickbar."""
import time
from lib import *
restart()

def tops(pg):
    return pg.evaluate("() => [...document.querySelectorAll('.items .item.text')].map(e => [e.offsetLeft, e.offsetTop, e.offsetHeight, e.querySelector('.tx').innerText.trim()])")

def make(pg, fields):
    pg.evaluate("""(fields) => { const ed = window.__editor;
        ed.data.items.filter(i => i.type === 'text').forEach(i => ed.deleteItem(i.id));
        for (const [x, y, t] of fields) {
          const it = ed.createText(x, y); const el = ed.itemEls.get(it.id); const tx = el.querySelector('.tx');
          tx.innerHTML = t.split('|').map(l => '<div>' + l + '</div>').join(''); it.html = tx.innerHTML;
          it.x = x; it.y = y; el.style.left = x + 'px'; el.style.top = y + 'px';
        }
        ed.changed(); document.activeElement && document.activeElement.blur(); }""", fields)
    time.sleep(0.5)

with sync_playwright() as p:
    b, c, pg = browser(p)
    login(pg)
    toasts = []
    # zwei Felder übereinander (B liegt halb auf A), C darunter, D rechts daneben ohne Überlappung
    make(pg, [[60, 140, "A eins|A zwei|A drei"], [60, 170, "B zweites Feld"], [60, 260, "C darunter"], [560, 150, "D rechts"]])
    before = {r[3].split("\n")[0]: r for r in tops(pg)}
    a = before["A eins"]
    check("Ausgangslage: B liegt auf A", before["B zweites Feld"][1] < a[1] + a[2], before)
    pg.click("#btn-tidy"); time.sleep(0.4)
    msg = pg.evaluate("() => [...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | ')")
    after = {r[3].split("\n")[0]: r for r in tops(pg)}
    A, B, C, D = after["A eins"], after["B zweites Feld"], after["C darunter"], after["D rechts"]
    check("Aufräumen: B nicht mehr auf A", B[1] >= A[1] + A[2], after)
    check("Aufräumen: C rückt unter B", C[1] >= B[1] + B[2], after)
    check("Aufräumen: Reihenfolge bleibt", A[1] < B[1] < C[1], after)
    check("Aufräumen: D bleibt rechts", D[0] >= 500, after)
    check("Toast nennt gelöste Überlappung", "1 Überlappung gelöst" in msg, msg)
    pg.click("#btn-tidy"); time.sleep(0.4)
    again = {r[3].split("\n")[0]: r[1] for r in tops(pg)}
    check("zweites Aufräumen ändert nichts", again == {k: v[1] for k, v in after.items()}, again)
    pg.keyboard.press("Control+z"); time.sleep(0.3)
    back = {r[3].split("\n")[0]: r[1] for r in tops(pg)}
    check("Rückgängig stellt die Überlappung wieder her", back["B zweites Feld"] == 170 and back["C darunter"] == 260, back)

    # Feld im Titelbereich (alte Seite): Aufräumen setzt es unter den Titel
    make(pg, [[60, 40, "Oben im Titel"], [60, 400, "Weiter unten"]])
    pg.click("#btn-tidy"); time.sleep(0.4)
    t = {r[3]: r for r in tops(pg)}
    lim = pg.evaluate("() => window.__editor.topLimit()")
    check("Grenze mindestens 110", lim >= 110, lim)
    check("Aufräumen: Feld unter dem Titel", t["Oben im Titel"][1] >= lim, t)

    # Laden einer alten Seite mit Feld im Titel
    pg.evaluate("""() => { const ed = window.__editor; const it = ed.data.items.find(i => i.type === 'text');
        it.y = 20; ed.load(ed.data, { keepScroll: true }); }""")
    time.sleep(0.3)
    y = pg.evaluate("() => Math.min(...window.__editor.data.items.filter(i => i.type === 'text').map(i => i.y))")
    check("Laden: Feld nicht im Titel", y >= lim, y)

    # Ziehen an der Griffleiste: nicht über den Titel
    fid = pg.evaluate("() => window.__editor.data.items.find(i => i.type === 'text' && /Oben/.test(i.html)).id")
    item = pg.query_selector(f".item[data-id='{fid}']")
    item.hover(); time.sleep(0.2)
    g = pg.query_selector(f".item[data-id='{fid}'] .grip").bounding_box()
    pg.mouse.move(g["x"] + 30, g["y"] + 5); pg.mouse.down()
    pg.mouse.move(g["x"] + 30, g["y"] - 200, steps=6); pg.mouse.up(); time.sleep(0.3)
    y = pg.evaluate(f"() => window.__editor.data.items.find(i => i.id === '{fid}').y")
    check("Verschieben: nicht in den Titel", y >= lim, y)

    # ⋯ des obersten Felds liegt im Titelbereich und muss den Klick bekommen
    pg.evaluate(f"() => window.__editor.tidy()"); time.sleep(0.3)
    item.hover(); time.sleep(0.2)
    m = pg.query_selector(f".item[data-id='{fid}'] .tt-more").bounding_box()
    title = pg.query_selector(".page-title").bounding_box()
    hit = pg.evaluate("([x, y]) => { const e = document.elementFromPoint(x, y); return e ? (e.closest('.tt-more') ? 'more' : e.className || e.tagName) : null; }",
                      [m["x"] + m["width"] / 2, m["y"] + m["height"] / 2])
    check("⋯ liegt vorn (nicht der Titel)", hit == "more", [hit, m, title])
    pg.mouse.click(m["x"] + m["width"] / 2, m["y"] + m["height"] / 2); time.sleep(0.2)
    check("⋯-Menü geht auf", pg.query_selector(".menu") is not None)
    check("Titel nicht fokussiert", not pg.evaluate("() => document.activeElement && document.activeElement.classList.contains('page-title')"))
    pg.keyboard.press("Escape")
    b.close()
done()

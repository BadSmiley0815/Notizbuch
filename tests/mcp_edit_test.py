"""1.10.1: Claude darf eigene Felder ersetzen/löschen, fremde nicht."""
import time, json
from lib import *
restart()
with sync_playwright() as p:
    b, c, pg = browser(p)
    login(pg)
    # ein Feld von Roman
    uid = pg.evaluate("""() => { const ed = window.__editor; const it = ed.createText(60, 140); const tx = ed.itemEls.get(it.id).querySelector('.tx');
        tx.innerHTML = '<div>Romans Notiz</div>'; it.html = tx.innerHTML; ed.changed(); document.activeElement.blur(); return it.id; }""")
    time.sleep(0.6); sync(pg, 2.0)
    tok = json.loads(api(pg, "/api/mcp-tokens", "POST", {"name": "t", "write": True})[1])["token"]
    def mcp(name, args):
        s_, t_ = api(pg, "/mcp/" + tok, "POST", {"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": args}})
        r = json.loads(t_)["result"]; return r["content"][0]["text"], r.get("isError")
    pid = pg.evaluate("() => window.__editor.data.id || window.__editor.pageId || null")
    if not pid:
        out, _ = mcp("search_notes", {"query": "Romans Notiz"}); pid = out.split("page_id: ")[1].split(")")[0].split(",")[0].strip()
    mcp("add_text", {"page_id": pid, "text": "Lager Stand 07.12.\n- Kabel 3x1,5"})
    mcp("add_text", {"page_id": pid, "text": "Lager Stand 11.12.\n- Kabel 3x2,5"})
    mcp("add_text", {"page_id": pid, "text": "Fußnote"})
    rp, _ = mcp("read_page", {"page_id": pid})
    check("read_page kennzeichnet Claude-Felder", rp.count("von Claude angelegt") == 3, rp)
    import re
    ids = re.findall(r"\[Textfeld id=(\w+)[^\]]*\]\n([^\n]*)", rp)
    idmap = {t.split()[0] + (t.split()[2] if len(t.split()) > 2 else ""): i for i, t in ids}
    old_id = [i for i, t in ids if "07.12." in t][0]; new_id = [i for i, t in ids if "11.12." in t][0]; foot = [i for i, t in ids if "Fußnote" in t][0]
    def y_of(rp, iid): return int(re.search(r"id=%s[^\]]*y=(\d+)" % iid, rp).group(1))
    y_old, y_new, y_foot = y_of(rp, old_id), y_of(rp, new_id), y_of(rp, foot)
    txt, err = mcp("delete_item", {"page_id": pid, "item_id": uid})
    check("fremdes Feld löschen verweigert", err and "nicht Claude" in txt, txt)
    txt, err = mcp("replace_text", {"page_id": pid, "item_id": uid, "text": "x"})
    check("fremdes Feld ersetzen verweigert", err and "nicht Claude" in txt, txt)
    txt, err = mcp("delete_item", {"page_id": pid, "item_id": old_id})
    check("eigenes Feld gelöscht", not err and "gelöscht" in txt, txt)
    rp2, _ = mcp("read_page", {"page_id": pid})
    check("altes Feld weg", "07.12." not in rp2, rp2)
    check("darunter nachgerückt", y_of(rp2, new_id) == y_old and y_of(rp2, foot) == y_foot - (y_new - y_old), (y_old, y_new, y_foot, rp2))
    check("Romans Feld unverändert", "Romans Notiz" in rp2 and y_of(rp2, uid) == y_of(rp, uid))
    txt, err = mcp("replace_text", {"page_id": pid, "item_id": new_id, "text": "Lager Stand 12.12.\n- Kabel 3x2,5\n- Kabel 5x2,5\n- Dose\n- Schalter"})
    check("eigenes Feld ersetzt", not err and "ersetzt" in txt, txt)
    sync(pg, 2.5); time.sleep(1.0)
    shown = pg.evaluate("() => [...document.querySelectorAll('.items .item.text .tx')].map(t => t.innerText.slice(0, 30))")
    check("App zeigt neuen Stand, alter weg", any("12.12." in t for t in shown) and not any("07.12." in t or "11.12." in t for t in shown), shown)
    tops = pg.evaluate("() => [...document.querySelectorAll('.items .item.text')].map(e => [e.querySelector('.tx').innerText.trim().slice(0,12), e.offsetTop, e.offsetHeight])")
    d = {t[0]: t for t in tops}
    lager = [t for t in tops if t[0].startswith("Lager")][0]; fn = [t for t in tops if t[0].startswith("Fuß")][0]
    check("längerer Inhalt schiebt Feld darunter weiter", fn[1] >= lager[1] + lager[2], tops)
    hist = api(pg, "/api/history/" + pid)
    check("Seitenverlauf hat Vorstände", hist[0] == 200 and hist[1].count('"ts"') + hist[1].count('"id"') >= 2, hist[1][:200])
    b.close()
done()

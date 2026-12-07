"""Grundtest: Anmelden, Textfeld schreiben, synchronisieren, neu laden."""
import time
from lib import *
restart()
with sync_playwright() as p:
    b, c, pg = browser(p)
    login(pg)
    check("angemeldet, Seite sichtbar", pg.query_selector(".sheet"))
    pg.click("button.tb[data-tool=text]")
    sh = pg.query_selector(".sheet").bounding_box()
    pg.mouse.click(sh["x"] + 150, sh["y"] + 600); time.sleep(0.2)
    pg.keyboard.type("Rauchtest Notiz"); pg.click("button.tb[data-tool=select]"); time.sleep(0.3)
    sync(pg, 2.5); pg.reload(); time.sleep(2.5)
    check("Text nach Neuladen da", "Rauchtest Notiz" in pg.inner_text(".sheet"))
    b.close()
done()

# Notizbuch – Hinweise für die Entwicklung

Synology-Paket (SPK) mit Server und Web-Oberfläche, dazu eine Windows-App (Electron), eine Android-App (WebView) und eine MCP-Anbindung für Claude.

## Aufbau des Repositorys

| Ordner | Inhalt |
|---|---|
| `server/` | `server.py` (Python-3-Standardbibliothek, SQLite), `mcp.py` (MCP-Server für Claude), `static/` (Oberfläche: `index.html`, `style.css`, `sw.js`, `js/*.js`, `pdf/` = pdf.js, `ocr/` = Tesseract.js) |
| `spk/` | Paket-Rahmen für DSM 7: `INFO`, `conf/` (privilege, resource mit Freigabe „Notizbuch-Import“), `scripts/` (start-stop-status …), `ui/` (DSM-Menüeintrag), Wizard, Icons |
| `desktop/` | Windows-App (Electron): `main.js`, `preload.js`, `package.json`, `build/icon.png` |
| `android/` | Android-App: `build-apk.sh`, `assets/shell/shim.js`, Icons (`res/`) |
| `tools/` | `build-spk.sh` – baut das SPK |
| `releases/` | (nicht im Repository) fertige exe/APK, werden ins SPK gepackt; Ablage als GitHub-Release |

## Bauen

```
tools/build-spk.sh 1.10.1-0046          # -> dist/Notizbuch-1.10.1-0046.spk
```
Nimmt automatisch die neueste `releases/Notizbuch-Setup-*.exe` und `releases/Notizbuch-*.apk` mit (Auto-Update der Apps).
Bei jeder Änderung Version hochzählen an drei Stellen: `server/server.py` (`VERSION`), `server/static/sw.js` (`VERSION`), Info-Dialog in `server/static/js/app.js` (`Version x.y.z`).
Die Oberfläche wird von Windows- und Android-App automatisch von der Synology nachgeladen; neue exe/APK nur bei Änderungen an `desktop/` bzw. `android/`.

## Schnittstellen

- **MCP**: `https://<eigene Adresse>/mcp/<Zugangsschlüssel>` (Schlüssel `nbk_…`, in der App unter Einstellungen → „Claude-Zugänge (MCP)…“, je Zugang Lesen oder Lesen+Schreiben, optional auf Notizbücher beschränkt).
  Werkzeuge: `list_notebooks`, `search_notes`, `read_page`, `create_page`, `add_text`, `add_image`, `add_attachment`, `list_import_files`, `list_due`, `set_due`, `replace_text`, `delete_item` (nur Claude-eigene Felder), `set_page_refs` (Verweise anderer Programme, z. B. Kontor).
  Bilder/PDFs bevorzugt über den freigegebenen Ordner **„Notizbuch-Import“** auf der Synology (`import_file`), alternativ `POST <MCP-Adresse>/upload` (→ `upload_id`) oder Base64. Bestehender Inhalt wird über MCP nie verändert.
- **Umwandlung Word/Excel → PDF**: Gotenberg-Container auf der NAS, Standard `http://127.0.0.1:3001` (NAS-Port 3001 → Container 3000).
- **Seitendaten**: `items[]` `{id, type: text|image|file, x, y, w, h, html, file, bg, cap, ct, due (JJJJ-MM-TT), au/mu/us/t}`, `strokes[]` `{id, tool, color, size, pts, real, th, st}`; Aufgaben im HTML als `<div class="todo [done]" data-by data-at>`, Erledigtes unter `<div class="done-head">`.

## Arbeitsweise

- Oberfläche und Kommentare auf Deutsch.
- Bestehende Inhalte nie ungefragt löschen; Rückgängig und Seitenverlauf müssen immer funktionieren.
- Jede Version: Versionsnummer an den drei Stellen erhöhen, Commit + Tag, SPK (und ggf. exe/APK) als Release.
- Android-Schlüssel (`*.jks`, `keystore.properties`) gehören nie ins Repository.

## Tests

Voraussetzung: Python 3, OpenSSL, Playwright mit Chromium.

```
tests/start.sh                       # Mock-DSM (Port 5999) + frischer Server auf https://127.0.0.1:8770
python3 tests/smoke_test.py          # Grundtest
python3 tests/security_test.py       # Sicherheit (Schadcode, Dateien, Sitzungen, CSRF, MCP …)
python3 tests/csp_test.py            # OCR und PDF laufen mit der Content-Security-Policy
python3 tests/feature_1_10_test.py   # Aufräumen und Fälligkeit
python3 tests/mcp_edit_test.py       # Claude ersetzt/löscht nur eigene Felder
python3 tests/feature_1_10_2_test.py # Direktlinks, Link kopieren, Verweise (set_page_refs)
python3 tests/feature_1_10_3_test.py # Aufräumen löst Überlappungen, Felder unter dem Titel
```
Unter Windows startet `lib.restart()` statt `start.sh` automatisch `tests/start.py` (gleicher Ablauf). Mit `NB_TEST_CHANNEL=msedge` nutzt Playwright den installierten Edge statt eines heruntergeladenen Chromiums.
Testkonten (nur Mock): `roman`/`Geheim!1` (Administrator), `flo`/`Flo!2345`, `eve`/`Eve!2345`.

## Direktlinks und Verweise (ab 1.10.2)

- `#p=<Seiten-ID>` bzw. `#s=<Abschnitts-ID>` an der Adresse öffnen Seite bzw. Abschnitt; fehlt sie noch lokal, wartet die App bis nach dem Abgleich. ⋯-Menü: „Link kopieren“.
- Seitendaten `refs: [{app, kind, id, label, url, t}]` + `refsGone: {"app|kind|id": Zeit}`; `merge.js` führt sie als Menge zusammen. Die App zeigt sie als Chips in der Kopfzeile (nur `http(s)`-Adressen, Text nur über `textContent`). In der Desktop-Hülle öffnet `notizbuchDesktop.openExternal(url)`, sonst ein neues Fenster.
- `set_page_refs` ersetzt alle Verweise eines Programms an einer Seite; erlaubt mit Schreibrecht, auch bei gesperrten Seiten (kein Inhalt).

## Sicherheit

- Notiz-HTML wird beim Speichern **und** beim Anzeigen durch `sanitizeHTML` (editor.js) gefiltert – neue erlaubte Elemente dort eintragen.
- Farben und andere Werte aus Seitendaten nie ungeprüft in `innerHTML`/`style` schreiben (`safeColor`).
- Sitzungen liegen in der Tabelle `sessions`; Admin = DSM-Gruppe `administrators` (`/etc/group`, für Tests `NOTES_GROUP`).
- Absender-Adressen aus `CF-Connecting-IP`/`X-Forwarded-For` gelten nur, wenn die Gegenstelle im eigenen Netz liegt.

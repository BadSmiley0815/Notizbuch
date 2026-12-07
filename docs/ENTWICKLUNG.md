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
tools/build-spk.sh 1.9.1-0044          # -> dist/Notizbuch-1.9.1-0044.spk
```
Nimmt automatisch die neueste `releases/Notizbuch-Setup-*.exe` und `releases/Notizbuch-*.apk` mit (Auto-Update der Apps).
Bei jeder Änderung Version hochzählen an drei Stellen: `server/server.py` (`VERSION`), `server/static/sw.js` (`VERSION`), Info-Dialog in `server/static/js/app.js` (`Version x.y.z`).
Die Oberfläche wird von Windows- und Android-App automatisch von der Synology nachgeladen; neue exe/APK nur bei Änderungen an `desktop/` bzw. `android/`.

## Schnittstellen

- **MCP**: `https://<eigene Adresse>/mcp/<Zugangsschlüssel>` (Schlüssel `nbk_…`, in der App unter Einstellungen → „Claude-Zugänge (MCP)…“, je Zugang Lesen oder Lesen+Schreiben, optional auf Notizbücher beschränkt).
  Werkzeuge: `list_notebooks`, `search_notes`, `read_page`, `create_page`, `add_text`, `add_image`, `add_attachment`, `list_import_files`.
  Bilder/PDFs bevorzugt über den freigegebenen Ordner **„Notizbuch-Import“** auf der Synology (`import_file`), alternativ `POST <MCP-Adresse>/upload` (→ `upload_id`) oder Base64. Bestehender Inhalt wird über MCP nie verändert.
- **Umwandlung Word/Excel → PDF**: Gotenberg-Container auf der NAS, Standard `http://127.0.0.1:3001` (NAS-Port 3001 → Container 3000).
- **Seitendaten**: `items[]` `{id, type: text|image|file, x, y, w, h, html, file, bg, cap, ct, au/mu/us/t}`, `strokes[]` `{id, tool, color, size, pts, real, th, st}`; Aufgaben im HTML als `<div class="todo [done]" data-by data-at>`, Erledigtes unter `<div class="done-head">`.

## Arbeitsweise

- Oberfläche und Kommentare auf Deutsch.
- Bestehende Inhalte nie ungefragt löschen; Rückgängig und Seitenverlauf müssen immer funktionieren.
- Jede Version: Versionsnummer an den drei Stellen erhöhen, Commit + Tag, SPK (und ggf. exe/APK) als Release.
- Android-Schlüssel (`*.jks`, `keystore.properties`) gehören nie ins Repository.

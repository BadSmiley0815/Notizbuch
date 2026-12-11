# Notizbuch

Selbst gehostete Notizbuch-App im Stil von OneNote für ein Synology NAS (DSM 7). Notizbücher, Abschnitte und Seiten auf einer freien Leinwand mit Stifteingabe, Text, Bildern und Dateien. Arbeitet offline und synchronisiert mit dem NAS. Dazu eine Windows-App, eine Android-App und eine Schnittstelle für Claude (MCP).

> Inoffizielles Projekt, nicht von Synology Inc. Synology und DiskStation sind Marken der Synology Inc.

## Funktionen

- **Fälligkeit:** Textfelder mit Datum, rotes ! an Seite, Abschnitt und Notizbuch; „Aufräumen“ schließt Lücken
- **Struktur:** Notizbücher › Abschnitte › Seiten, Unterseiten, Archiv, Papierkorb und Seitenverlauf (30 Tage)
- **Freie Leinwand:** Textfelder (Fett, Kursiv, Unterstrichen, Durchgestrichen, Listen, Aufgaben mit Kontrollkästchen), Bilder mit Überschrift, Dateianhänge
- **Stift:** Druckempfindlich, Farben, Dicke, gestrichelt/gepunktet, Textmarker, Radierer, Handballenerkennung (iPad, Surface)
- **Bilder:** Drehen, Zuschneiden, Blatterkennung beim Foto-Import, Texterkennung (OCR, im Gerät)
- **PDF, Word, Excel** als „Ausdruck“ (Seiten als Hintergrund) oder als Datei; Word/Excel über die Windows-App (Office/LibreOffice) oder einen Gotenberg-Dienst auf dem NAS
- **Teilen:** Anmeldung mit DSM-Benutzern (auch 2FA), Notizbücher mit anderen DSM-Benutzern teilen, Kürzel und Datum an jedem Eintrag, automatisches Zusammenführen gleichzeitiger Änderungen
- **Offline:** Jedes Gerät hat eine lokale Kopie und gleicht ab, sobald das NAS erreichbar ist
- **Apps:** Windows (Electron) und Android (WebView) mit automatischen Updates vom eigenen NAS; im Browser als Web-App (PWA), z. B. auf dem iPad
- **Claude-Anbindung (MCP):** Lesen, Suchen, neue Seiten, Text, Bilder und Anhänge einfügen – mit eigenen Zugangsschlüsseln (nur Lesen oder Lesen+Schreiben, optional auf Notizbücher beschränkt)

## Installation

1. Neueste `Notizbuch-x.y.z-NNNN.spk` aus den [Releases](../../releases) herunterladen.
2. DSM → Paket-Zentrum → Manuelle Installation → Datei wählen. Der Assistent fragt nach dem Port (Standard 8765).
3. Im Browser `https://<NAS>:8765` öffnen und mit einem DSM-Konto anmelden.
4. Windows- und Android-App gibt es in der App unter Einstellungen; sie aktualisieren sich danach selbst vom NAS.

Zugriff von unterwegs z. B. über einen Reverse-Proxy oder Cloudflare-Tunnel auf Port 8765.

**Optional – Word/Excel im Browser/Android:** einen [Gotenberg](https://gotenberg.dev)-Container im Container Manager starten (lokaler Port 3001 → Container-Port 3000). Das Notizbuch nutzt standardmäßig `http://127.0.0.1:3001`; änderbar im Menü „Umwandlungs-Dienst (Word/Excel)…“.

**Optional – Import-Ordner:** Das Paket legt den freigegebenen Ordner „Notizbuch-Import“ an. Dort abgelegte Bilder/PDFs kann Claude über die MCP-Werkzeuge mit `import_file` in Seiten einfügen.

## Aufbau

| Ordner | Inhalt |
|---|---|
| `server/` | Server (`server.py`, nur Python-Standardbibliothek + SQLite), MCP-Schnittstelle (`mcp.py`), Weboberfläche (`static/`) |
| `spk/` | Paket-Rahmen für DSM 7 |
| `desktop/` | Windows-App (Electron) |
| `android/` | Android-App (WebView-Hülle) |
| `tools/` | `build-spk.sh` – baut das Paket |

Paket bauen: `tools/build-spk.sh 1.10.1-0046` (legt `dist/Notizbuch-1.10.1-0046.spk` an; Windows-/Android-App aus `releases/` werden für die Auto-Updates mit eingepackt).

## Hinweise

- Der Windows-Installer ist nicht signiert; Windows SmartScreen warnt beim ersten Start.
- Android-Updates funktionieren nur, wenn alle Versionen mit demselben Schlüssel signiert sind. Wer selbst baut, braucht einen eigenen Schlüssel und muss die App einmal neu installieren.

## Lizenz

GPL-3.0 – siehe [LICENSE](LICENSE).
Enthaltene Bibliotheken: [pdf.js](https://github.com/mozilla/pdf.js) (Apache-2.0), [Tesseract.js](https://github.com/naptha/tesseract.js) (Apache-2.0), [perfect-freehand](https://github.com/steveruizok/perfect-freehand) (MIT) – Lizenztexte liegen bei den jeweiligen Dateien.

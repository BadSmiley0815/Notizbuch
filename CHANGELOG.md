# Änderungen

## 1.10.3

- **Aufräumen löst Überlappungen:** Liegt ein Feld (teilweise) auf einem anderen, rückt es beim Aufräumen darunter, alles darunter rückt mit. Der Hinweis nennt die gelösten Überlappungen. Handschrift bleibt liegen, Rückgängig mit Strg+Z wie bisher.
- **Felder bleiben unter dem Titel:** Textfelder, Bilder und Dateien lassen sich nicht mehr in den Bereich von Titel, Datum und Verweisen schieben (Verschieben, neues Feld, Aufräumen). Felder alter Seiten, die dort liegen, werden beim Öffnen darunter angezeigt.
- Die Griffleiste mit ⋯ und × liegt über dem Titel – auch beim obersten Feld lässt sich das Menü anklicken.

## 1.10.2

- **Direktlinks:** `…/#p=<Seite>` öffnet eine Seite, `…/#s=<Abschnitt>` einen Abschnitt – auch wenn sie erst noch vom Server kommen. Im ⋯-Menü von Seite und Abschnitt: „Link kopieren“.
- **Verweise anderer Programme:** Seiten können Verweise tragen (z. B. „Kontor: Anlage …“). Sie stehen als Chips unter dem Datum, ein Klick öffnet sie, × entfernt sie. Verweise werden beim Zusammenführen als Menge behandelt.
- Claude (MCP): neu `set_page_refs` (setzt/entfernt die Verweise eines Programms, nie Inhalt); `read_page` und `search_notes` zeigen die Verweise.
- Tests laufen auch unter Windows (`tests/start.py`).

## 1.10.1

- Claude (MCP): neu `replace_text` (Inhalt eines Textfelds ersetzen) und `delete_item` (Textfeld/Bild/Anhang löschen, Felder darunter rücken nach). Nur für Elemente, die Claude selbst angelegt hat; Einträge von Benutzern bleiben unantastbar. Der vorherige Stand liegt im Seitenverlauf.
- `read_page` zeigt die IDs aller Elemente und kennzeichnet Claude-eigene.

## 1.10.0

- **Fälligkeit je Textfeld:** ⋯ am Textfeld → „Fällig am…“. Oben im Feld steht dann „Fällig am …“; ab dem Tag wird die Leiste rot und an Seite, Abschnitt und Notizbuch erscheint ein rotes !. Verschwindet, wenn das Datum verschoben oder entfernt wird oder alle Aufgaben im Feld abgehakt sind. Antippen der Leiste ändert das Datum.
- **Aufräumen:** neuer Knopf in der Werkzeugleiste (auch im ⋯-Menü von Textfeld und Seite). Schiebt Textfelder, Bilder und Dateien in ihrer Reihenfolge nach oben und schließt Lücken; links/rechts bleibt jedes Feld, wo es ist. Handschrift bleibt liegen. Rückgängig mit Strg+Z.
- Claude (MCP): `read_page` zeigt Fälligkeiten und Feld-IDs, `add_text` mit `due`, neu `list_due` und `set_due`.

## 1.9.1 – Sicherheitsupdate

**Bitte einspielen.** Nach dem Update melden sich alle Benutzer einmal neu an (Browser, Windows- und Android-App).

- Notizinhalte werden beim Anzeigen gefiltert; eingeschleuster Code in Textfeldern oder Notizbuch-Farben wird nicht mehr ausgeführt.
- Dateien: nur noch für den Besitzer oder Mitglieder eines Notizbuchs lesbar, in dem die Datei vorkommt. Fremde Dateien lassen sich nicht überschreiben. Nur Bilder und PDFs werden im Browser angezeigt, alles andere wird heruntergeladen.
- Umwandlungs-Dienst (Word/Excel) kann nur ein DSM-Administrator ändern, und nur auf eine Adresse im Heimnetz.
- Anmeldung: Abmelden beendet die Sitzung wirklich; neu „Überall abmelden“ im Menü. Sperre nach Fehlversuchen je Konto, gefälschte Absender-Adressen werden nur von Proxys im eigenen Netz angenommen. Große Anmelde-Anfragen werden abgewiesen.
- Schutz gegen Anfragen von fremden Webseiten (CSRF), Content-Security-Policy und weitere Sicherheits-Header.
- Claude-Zugänge (MCP): Import-Ordner nur für Zugänge von DSM-Administratoren; Zugänge gelöschter DSM-Benutzer gelten nicht mehr; Grenzen beim Zeichnen von Handschrift; langsame Uploads blockieren den Server nicht mehr.
- Höchstens 64 gleichzeitige Verbindungen.

## 1.9.0

Erste Veröffentlichung auf GitHub.

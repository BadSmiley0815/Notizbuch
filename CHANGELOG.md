# Änderungen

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

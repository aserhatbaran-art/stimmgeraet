# Stimmgerät (PWA)
Zweck: Stimmgerät für Gitarre/Ukulele als installierbare Web-App für Android; Schwerpunkt leise Nylonsaiten über Handy-Mikrofon.
Live: https://aserhatbaran-art.github.io/stimmgeraet/ (GitHub Pages, Branch `main`, Root). Aktuell Version 1.4.

## Befehle
- Testen: `node --test` (53 Tests, ~30 s)
- Prüfstand mit Messtabelle (Saiten + Störgeräusche): `node tools/simulate.mjs` · Vergleich mit alter Erkennung: `node tools/simulate.mjs <pfad/alte/pitch.js>` · Tracker-Optionen testen: `TRACKER='{"q":800}' node tools/simulate.mjs`
- Lokal starten: Browser-Vorschau „stimmgeraet“ (.claude/launch.json) bzw. `python -m http.server 8137` → http://localhost:8137
- Testmodus ohne Mikrofon: `?test=110&delay=1000&level=-30` (Reaktionszeit in `<html data-test>`); `?sw=1` aktiviert Service Worker lokal
- Icons neu erzeugen: `node tools/make-icons.mjs`
- Veröffentlichen: `git push origin main` → nach ~1 min live

## Struktur
- `js/pitch.js`: Tonhöhenerkennung (McLeod/NSDF, Grobsuche 12 kHz, Feinsuche bis 30 Perioden, Rückfall auf kurzes Fenster); unter 60 Hz nur per `setRange` und nur, wenn darüber kein Ton gefunden wird
- `js/tracker.js`: Anzeige-Logik: Rauschpegel-Schätzung, Start-/Halte-Hysterese, Störgeräusch-Filter (Tonumfang, 4 stabile Messungen, Pegelabfall, nach Störungen 10 Messungen), Untertöne bei Mischungen (8 Messungen Probezeit), Vorrang der zuletzt angeschlagenen Saite (`prevX`), Zurückspringen nach Störung, Kalman-Filter, Brummton-Erkennung (6 s)
- `js/pitch-worker.js`: Erkennung + Tracker im Worker; `js/audio.js`: Mikrofon, 20-ms-Takt, Fenster 170 ms (8192 @ 48 kHz), Fallback ohne Worker
- `js/judge.js`: Bewertung ohne Browser-APIs: `TuningJudge` (gestimmt ab ±2/bis ±3 Cent, erst 400 ms nach Anschlag oder Tonhöhensprung > 2 Cent/200 ms, 300 ms Haltezeit und 300 ms bis zum Wegfall des Häkchens jeweils über mehrere Anschläge summiert), `assignString` (Saitenzuordnung; Zweifel → keine Drehrichtung)
- `js/app.js`: Oberfläche (waagerechte Skala ±50 Cent, Pfeile, Hinweistexte, Saiten, Einstellungen in localStorage); setzt den Tonumfang (`instrumentRange`, tiefste Saite −7 / höchste +5 Halbtöne) über `tuner.setRange`
- `js/tunings.js`: Stimmungen (MIDI-Nummern), Notennamen (H/B); `js/tone.js`: Referenzton
- `sw.js`: Offline-Cache (Dateiliste + Version `stimmgeraet-vN`); `manifest.webmanifest`
- `test/pitch.test.mjs` (Erkennung), `test/tracker.test.mjs` (Praxistests), `test/interference.test.mjs` (Störgeräusche), `test/judge.test.mjs` (Gestimmt-Logik), `test/low.test.mjs` (unter 60 Hz, Ausklingen), `test/audio.test.mjs` (Mikrofonabbruch mit nachgebildeten Browser-APIs); `tools/sim/guitar.mjs` (Saiten), `tools/sim/noise.mjs` (Störgeräusche), `tools/sim/bench.mjs` + `interference.mjs` (Prüfstand-Kern)

## Konventionen
- Reines HTML/CSS/JS, ES-Module, kein Build, keine Abhängigkeiten; alle Pfade relativ (läuft unter /stimmgeraet/)
- `pitch.js`, `tracker.js` und `judge.js` ohne Browser-APIs (in Node testbar)
- Oberfläche und Kommentare auf Deutsch; Commits auf Deutsch mit Co-Authored-By-Zeile
- Git-E-Mail im Projekt: `aserhatbaran-art@users.noreply.github.com` (nicht die private Adresse)

## Achtung
- Bei jeder Dateiänderung: `CACHE` in `sw.js` hochzählen, neue Dateien in `FILES` aufnehmen, Version in `index.html` (`.version`) und `package.json` anheben
- Nutzerwunsch: keine Cent-Angaben in der Oberfläche (zu verwirrend); Anzeige = waagerechte Skala
- Tracker-Parameter sind am Prüfstand abgestimmt: nach Änderungen `node tools/simulate.mjs` und `node --test` vergleichen (Erkennung 18/18, Geistertöne 0, Störgeräusche Gitarre ≤ 5 %)
- Zielkonflikt Reaktion ↔ Störfestigkeit: 4 Bestätigungs-Messungen (70–90 ms) gewählt; 3 Messungen wären 20 ms schneller, aber ~10× mehr Fehlanzeigen bei Sprechen
- `moveSnr` 8 dB (seit 1.4, vorher 6): sicherer Marker beim Ausklingen (D3 10 → 1 Cent Fehler; als „sehr leise“ blass angezeigt bis ~8 Cent), dafür kein „Gestimmt“ mehr bei −58 dB. Mit 6 dB wäre es dort über mehrere Anschläge oft falsch
- Automatik: Eine um ≥ 3,5 Halbtöne überspannte Saite ist am Klang nicht von der zu tiefen Nachbarsaite zu unterscheiden → normale Drehrichtung; davor „Welche Saite ist das?“
- `minFreq` nicht pauschal senken: Beim Saitenwechsel meldet die Erkennung sonst eine gemeinsame tiefe Periode (49 Hz)
- Grenzen: Wechsel auf tiefere Saite, deren Oberton die nachklingende Saite ist (E4→A2/E2, H3→E2), nur bis ~10 dB leiser; sehr leise Töne (~3 dB über Rauschen) ±5 Cent; Stahlsaiten +≤2 Cent (Inharmonizität); Nachlauf beim Wirbeldrehen ~4 Cent; Stimme mit ähnlicher Tonhöhe nur 10–15 dB leiser als die Saite verschiebt die Anzeige um bis zu ~25 Cent (Mischsignal, mit einem Mikrofon nicht trennbar); chromatisch werden Pfeiftöne angezeigt (echte Töne)
- Kotlin-Umbau geprüft und verworfen (11/2026): Störanfälligkeit liegt in der Auswertung, nicht in der Plattform; Nachteile: APK-Installation, keine automatischen Updates
- Weißfilter gegen Raumrauschen getestet und verworfen (verschlechtert die Messung)
- Echtes Mikrofon nur am Handy testbar; Testbrowser-Screenshots zeigen Farben teils blass (Aufnahme-Artefakt)
- Nicht getestet: Querformat (bewusst nicht unterstützt)

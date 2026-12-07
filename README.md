# Stufenkarten-Generator

Ort wählen → Gestaltung einstellen → druckfertige Stufenkarte für den 3D-Druck (Bambu Studio / Orca Slicer).

**Online:** https://jonasginter-maker.github.io/topo-generator/

## Was er macht
- Gelände als Stufen (Anzahl, Höhe, Sockel frei einstellbar), Höhen aus den AWS Terrain Tiles (weltweit)
- Kartenteile aus OpenStreetMap bündig in die Terrassen eingelegt: Wald, Siedlung (Flächen oder Einzelgebäude), Gewässer (auf dem Talboden), Straßen nach Klassen
- Splitter-Bereinigung pro Stufe, damit Flächen nicht als dünne Streifen über Stufenkanten laufen
- Farbpaletten aus Bambu PLA Matte, Anzeige ob 1 AMS reicht
- Export: 3MF (ein Objekt, ein Teil pro Farbe), STL-Paket, SVG-Ebenen
- Alle Teile werden auf Wasserdichtheit geprüft

## Druck
Alle Höhen sind Vielfache von 0,2 mm → Schichthöhe 0,2 mm. In Bambu Studio jedem Teil seinen AMS-Slot zuweisen.

## Daten & Lizenzen
Kartendaten © OpenStreetMap-Mitwirkende (ODbL). Höhendaten: Terrain Tiles auf AWS (Mapzen u. a.). three.js (MIT) liegt in `vendor/`.
Läuft komplett im Browser, kein Server.

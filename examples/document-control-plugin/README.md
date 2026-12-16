# Dokumentstyrning – fristående plugin

Detta är en fristående pluginversion av Dokumentstyrning. Den använder Pulstavlans behörighetskontrollerade plugin-API och samma dokumentregister och filarkiv som den inbyggda modulen.

## Funktioner i 0.2.1

- Läser dokumentregistret och visar dokumentnummer, titel, kategori, ansvarig, filnamn, revision och status.
- Filtrerar dokument lokalt på fritext, kategori och status.
- Visar sammanfattning av publicerade dokument, pågående granskningar och arkiverade dokument.
- Laddar upp nya styrda dokument till Dokumentstyrning. Nya dokument blir utkast med status **Behöver bearbetas**.
- Registrerar befintliga filer från Pulstavlans vanliga dokumentmapp utan att flytta eller kopiera dem.
- Visar revisionshistorik med revisionsbeteckning, ändringsbeskrivning, datum, registrerare och aktuell/publicerad status.
- Laddar upp nya revisioner. Äldre revisionsfiler behålls och skrivs aldrig över. En ny revision sätter dokumentet till **Behöver bearbetas** och nollställer det tidigare granskningsflödet.
- Tillåter nedladdning av senaste publicerade revision för vanliga användare. Administratörer kan även ladda ner äldre och opublicerade revisioner.

## Installera eller uppdatera

1. ZIP:a **innehållet** i denna mapp så att `manifest.json` ligger direkt i ZIP-filens rot.
2. Installera eller uppdatera pluginet i Pulstavlans Pluginhanterare som superadministratör.
3. Godkänn både `documents.read` och `documents.write`. Vid uppdatering kan den nya behörigheten behöva godkännas separat.
4. Öppna pluginet från pluginmenyn. Om pluginet redan är öppet, stäng och öppna det igen efter uppdateringen.

Plugin-ID är `document-control-standalone` för att inte krocka med den befintliga inbyggda Dokumentstyrningen.

## Behörigheter och begränsningar

- `documents.read`: inloggade användare kan läsa dokumentmetadata och revisionshistorik. Vanliga användare kan endast ladda ner den senaste publicerade revisionen.
- `documents.write`: API-operationerna kräver dessutom administratörsroll. De omfattar uppladdning av nya dokument, registrering av befintliga filer och uppladdning av nya revisioner.
- Filer får vara högst 5 MB och måste ha en tillåten filtyp. Servern kontrollerar även filsignaturen.
- Filer får interna unika namn. Pluginet kan inte ange en sökväg eller läsa filer utanför dokumentarkivet.
- Arkiverade dokument kan inte få nya revisioner eller laddas ner.
- Uppladdade dokument och revisioner sparas i Pulstavlans befintliga dokumentlagring. Pluginet skapar inte en separat databas.

## Viktigt under migreringen

Den här versionen innehåller filhantering och revisionshistorik, men inte hela dokumentflödet. Tilldelning av granskare/godkännare, granskning, godkännande/publicering, arkivering och borttagning ligger fortfarande i den inbyggda modulen.

Den inbyggda modulen ska ligga kvar tills hela funktionaliteten har flyttats och verifierats. Pluginet tar inte bort eller migrerar befintliga dokument, revisionsfiler eller historik.

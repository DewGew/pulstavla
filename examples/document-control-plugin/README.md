# Dokumentstyrning – fristående plugin

Detta är en fristående pluginversion av Dokumentstyrning. Den använder Pulstavlans behörighetskontrollerade plugin-API och samma dokumentregister och filarkiv som den inbyggda modulen.

## Funktioner i 0.3.3

- Läser dokumentregistret och visar dokumentnummer, titel, kategori, ansvarig, filnamn, revision och status.
- Filtrerar dokument lokalt på fritext, kategori och status.
- Visar sammanfattning av publicerade dokument, pågående granskningar och arkiverade dokument.
- Laddar upp nya styrda dokument till Dokumentstyrning. Nya dokument blir utkast med status **Behöver bearbetas**.
- Registrerar befintliga filer från Pulstavlans vanliga dokumentmapp utan att flytta eller kopiera dem.
- Visar revisionshistorik med revisionsbeteckning, ändringsbeskrivning, datum, registrerare och aktuell/publicerad status.
- Laddar upp nya revisioner. Äldre revisionsfiler behålls och skrivs aldrig över. En ny revision sätter dokumentet till **Behöver bearbetas** och nollställer det tidigare granskningsflödet.
- Tilldelar en eller flera administratörer som granskare och godkännare.
- Kräver att samtliga tilldelade granskare godkänner innan dokumentet går vidare till godkännande.
- Publicerar revisionen först när samtliga tilldelade godkännare har godkänt. Den tidigare publicerade revisionen fortsätter vara gällande fram till dess. Den tidigare publicerade filen fortsätter även vara tillgänglig för vanliga användare under tiden den nya revisionen granskas.
- Visar granskningsbeslut, kommentarer och händelsehistorik. Avslag/återföring kräver kommentar i pluginens gränssnitt.
- Tillåter nedladdning av senaste publicerade revision för vanliga användare. Administratörer kan även ladda ner äldre och opublicerade revisioner.

- Följer Pulstavlans färgpalett och växlar automatiskt mellan ljust och mörkt läge när användaren ändrar tema i Pulstavlan.

## Installera eller uppdatera

1. ZIP:a **innehållet** i denna mapp så att `manifest.json` ligger direkt i ZIP-filens rot.
2. Installera eller uppdatera pluginet i Pulstavlans Pluginhanterare som superadministratör.
3. Godkänn både `documents.read` och `documents.write`. Vid uppdatering kan den nya behörigheten behöva godkännas separat.
4. Öppna pluginet från pluginmenyn. Om pluginet redan är öppet, stäng och öppna det igen efter uppdateringen.

Plugin-ID är `document-control-standalone` för att inte krocka med den befintliga inbyggda Dokumentstyrningen.

## Behörigheter och begränsningar

- `documents.read`: inloggade användare kan läsa dokumentmetadata och revisionshistorik. Vanliga användare kan endast ladda ner den senaste publicerade revisionen.
- `documents.write`: API-operationerna kräver dessutom administratörsroll. De omfattar uppladdning av nya dokument, registrering av befintliga filer, uppladdning av nya revisioner, arkivering av publicerade dokument och mjuk borttagning av opublicerade dokument.
- Filer får vara högst 5 MB och måste ha en tillåten filtyp. Servern kontrollerar även filsignaturen.
- Filer får interna unika namn. Pluginet kan inte ange en sökväg eller läsa filer utanför dokumentarkivet.
- Arkiverade dokument kan inte få nya revisioner eller laddas ner. Arkivering är endast tillåten för publicerade dokument.
- Opublicerade dokument kan markeras som borttagna. Publicerade dokument måste arkiveras i stället. Både arkivering och borttagning bevarar dokumentfiler, revisionsfiler och historik; borttagna dokument döljs från det vanliga registret.
- Uppladdade dokument och revisioner sparas i Pulstavlans befintliga dokumentlagring. Pluginet skapar inte en separat databas.

## Granskningsflöde

1. En administratör öppnar ett dokument med status **Behöver bearbetas** och väljer granskare samt godkännare.
2. Varje tilldelad granskare lämnar ett godkännande eller återför dokumentet med kommentar.
3. När alla granskare har godkänt flyttas dokumentet till **Väntar på godkännande**.
4. Varje tilldelad godkännare lämnar sitt beslut. Först när alla har godkänt publiceras revisionen.
5. Vid återföring blir dokumentet **Behöver bearbetas**. Administratören kan ladda upp en ny revision och starta ett nytt flöde.

Granskare och godkännare måste vara administratörer. Pluginet visar granskningsdetaljer endast för administratörer och användare som är tilldelade det aktuella flödet. Alla beslut hanteras på servern och kontrolleras mot aktuell revision och fil, så ett gammalt flöde kan inte godkänna en ny revision.

## Viktigt under migreringen

Den fristående pluginen innehåller nu uppladdning, revisionshistorik, gransknings- och publiceringsflöde, arkivering samt mjuk borttagning.

Arkivering och borttagning är tillgängliga för administratörer i pluginet. Arkivering ändrar status på publicerade dokument. Borttagning markerar endast opublicerade dokument som `deleted`; inga dokumentfiler, revisionsfiler eller historik raderas. Båda åtgärderna registreras i dokumentets händelsehistorik och Pulstavlans auditlogg.

Den inbyggda modulen ska ligga kvar tills hela funktionaliteten har verifierats i pluginet. Pluginet tar inte bort eller migrerar befintliga dokument, revisionsfiler eller historik.


### Felsökning av granskningsflödet (0.3.2)

Om användarlistan eller granskningsknapparna inte visas visar pluginen nu det faktiska API-felet i stället för att dölja alla fel som ett behörighetsmeddelande. Kontrollera att både servern och frontend är uppdaterade och att pluginen har godkända behörigheter `documents.read` och `documents.write`.

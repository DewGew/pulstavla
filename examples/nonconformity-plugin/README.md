# Avvikelsehantering – fristående Pulstavla-plugin

Avvikelsehantering är ett fristående plugin för att registrera, utreda och följa upp kvalitets-, process-, kund-, leverantörs-, miljö- och arbetsmiljöavvikelser.

## Funktioner i 1.0.0

- Registrera avvikelse med automatiskt nummer (AVV-ÅÅÅÅ-NNNN).
- Ange rubrik, beskrivning, kategori, allvarlighet, kund, ordernummer, artikelnummer och sista åtgärdsdatum.
- Filtrera på fritext, status och allvarlighetsgrad.
- Dokumentera grundorsak, korrigerande åtgärd och förebyggande åtgärd.
- Administratörer tilldelar en ansvarig användare och en separat godkännare.
- Ansvarig dokumenterar åtgärden och skickar den för godkännande.
- Endast den tilldelade godkännaren kan godkänna och avsluta avvikelsen eller avslå åtgärden. Avslag kräver kommentar och återför avvikelsen till åtgärdsarbete.
- Händelsehistorik och aviseringar vid tilldelning, inskickad åtgärd och beslut.
- Pulstavlans färger och mörkt/ljust tema följs automatiskt.
- Mobilanpassad layout.

## Installera

1. ZIP:a **innehållet** i denna mapp så att `manifest.json` ligger direkt i ZIP-filens rot.
2. Installera ZIP-filen i Pulstavlans Pluginhanterare som superadministratör.
3. Godkänn behörigheterna `nonconformities.read` och `nonconformities.write`.
4. Öppna pluginet från pluginmenyn.

Plugin-ID: `nonconformity-management`.

## Arbetsflöde

1. En användare registrerar avvikelsen.
2. En administratör öppnar avvikelsen och tilldelar ansvarig samt godkännare.
3. Ansvarig utreder avvikelsen och fyller i grundorsak och korrigerande åtgärd. Status kan sättas till Under utredning eller Åtgärd pågår.
4. Ansvarig skickar åtgärden för godkännande. Godkännaren får en avisering.
5. Den tilldelade godkännaren godkänner och avslutar avvikelsen eller avslår med kommentar. Vid avslag återgår den till Åtgärd pågår.

## Behörigheter och datalagring

- Alla inloggade användare med godkänd läsbehörighet kan läsa avvikelseregistret.
- Användare med redigerarroll kan registrera avvikelser.
- En användare får ändra avvikelser som personen rapporterat eller är tilldelad som ansvarig. Administratörer kan hantera alla öppna avvikelser och tilldela ansvarig/godkännare.
- Endast tilldelad godkännare kan fatta beslut om avslut.
- Servern kontrollerar alla behörigheter och statusövergångar; pluginets gränssnitt kan inte själv avsluta en avvikelse.
- Avvikelser lagras i en separat databas `nonconformities.db`, som ingår i Pulstavlans säkerhetskopior.
- Skrivningar registreras i Pulstavlans auditlogg. Händelser och viktiga steg skickar interna aviseringar.
- Pluginet innehåller ingen serverkod. API-anrop görs genom Pulstavlans isolerade plugin-brygga.

## Dashboard-widget

Version 1.1.0 innehåller widgeten **Avvikelsestatus** för Pulstavlans dashboard. Den visar antal öppna avvikelser, under utredning, väntande på godkännande samt försenade avvikelser. Statistikrutorna är endast informativa och öppnar inte registret. Widgeten kräver endast den godkända behörigheten `nonconformities.read` och följer Pulstavlans ljusa/mörka tema.

Uppdatera det installerade pluginet till version 1.1.0 via pluginhanteringen för att få widgetdeklarationen registrerad i Pulstavlan. Därefter kan en administratör lägga till **Avvikelsestatus** via **Redigera dashboard → Lägg till widget**.

# Utveckla plugins för Pulstavlan

## Inbyggda plugins

Mätverktyg, Mätprotokoll och Dokumentstyrning är registrerade som inbyggda plugins. De visas i pluginhanteraren och kan aktiveras eller inaktiveras där. De fortsätter använda Pulstavlans befintliga React-komponenter och API-routes; deras interna kod har ännu inte flyttats till externa ZIP-paket.

## Gemensamt plugin-kontrakt

Alla plugins följer plugin-API version `1`. Fältet `apiVersion` kan anges i manifestet och utelämnas för äldre paket; utelämnat värde tolkas som version `1`. Okända API-versioner avvisas vid installation.

Pluginets metadata normaliseras enligt ett gemensamt kontrakt: `id`, `name`, `version`, `apiVersion`, `description`, `entry` och `permissions`. `permissions` är en lista med ID:n ur Pulstavlans tillåtna behörighetskatalog. Okända behörigheter avvisas vid installation. En begärd behörighet är aldrig automatiskt godkänd.

## Behörighetsmodell

Följande behörighets-ID:n kan deklareras i manifestet:

| ID | Betydelse | Risknivå |
|---|---|---|
| `profile.read` | Läsa begränsade profiluppgifter | Lägre |
| `activities.read` | Läsa aktiviteter | Lägre |
| `activities.write` | Skapa och ändra aktiviteter | Högre |
| `orders.read` | Läsa orderinformation | Lägre |
| `documents.read` | Läsa dokument och metadata | Lägre |
| `documents.write` | Skapa och ändra dokument | Högre |
| `measuring-tools.read` | Läsa mätverktygsregistret | Lägre |
| `measuring-tools.write` | Ändra mätverktygsinformation | Högre |
| `nonconformities.read` | Läsa avvikelseregistret | Medel |
| `nonconformities.write` | Registrera och hantera avvikelser och godkännandeflöde | Högre |

Superadministratören godkänner eller återkallar varje begärd behörighet separat i pluginhanteraren. Servern accepterar endast behörigheter som både finns i katalogen och uttryckligen begärts av pluginet. Godkända ID:n sparas separat från manifestets `permissions`, tillsammans med tidpunkt och administratörens ID. Ändringar registreras i Pulstavlans granskningslogg.

**Viktigt:** godkända behörigheter blir aktiva capabilities i iframe-bryggan. Varje dataoperation måste fortfarande kontrollera inloggad användare, pluginets aktiva status och aktuell godkänd behörighet på servern vid varje anrop.

En pluginuppdatering som begär nya behörigheter ska behandlas som en ny begäran. Tidigare godkännanden får inte automatiskt utökas till nya behörighets-ID:n.

## Referensplugin för API-test

Ett färdigt exempelplugin finns i `examples/plugin-api-test/`. Det begär samtliga sju dataoperationer och visar aktiva capabilities, läsresultat samt formulär för de tre skrivoperationerna. Skrivning kräver alltid ett aktivt klick och en bekräftelsedialog eftersom den påverkar riktiga Pulstavla-poster.

Se `examples/plugin-api-test/README.md` för instruktioner om hur mappen paketeras som ZIP och installeras för test. Lägg endast filerna i pluginmappen i ZIP-filens rot så att `manifest.json` hamnar direkt i roten.

## ZIP-format

Ett plugin installeras som en ZIP-fil. `manifest.json` måste ligga i ZIP-filens rot och peka på en HTML-startfil.

Exempel på `manifest.json`:

```json
{
  "id": "hello-plugin",
  "name": "Mitt plugin",
  "version": "1.0.0",
  "apiVersion": 1,
  "description": "Exempel på ett fristående plugin.",
  "entry": "index.html",
  "permissions": [],
  "serverCode": false
}
```

Minsta paketstruktur:

```text
hello-plugin.zip
├── manifest.json
├── index.html
├── styles.css
└── app.js
```

Relativa länkar till CSS, JavaScript och bilder fungerar. Pluginet öppnas i en sandboxad iframe med en separat Content Security Policy.

## Iframe-bryggan (första API-steget)

Pluginet och Pulstavlan kommunicerar via ett begränsat `window.postMessage`-protokoll. Bryggan exponerar ett uttryckligt urval av dataoperationer; varje operation skyddas både i värdsidans allowlist och av serverns behörighetskontroll.

- Iframen använder `sandbox="allow-scripts allow-downloads"` utan `allow-same-origin`. Pluginets dokument får därför en ogenomskinlig origin (`"null"`) och kan inte läsa Pulstavlans DOM, cookies eller `localStorage`.
- Pulstavlan accepterar endast meddelanden från exakt den aktuella iframe-instansen och med `event.origin === "null"`.
- Alla meddelanden måste använda namespace `pulstavla` och bryggversion `1`.
- Pluginet inleder meddelandeflödet genom att skicka `ready` med sin manifestversion som `apiVersion`. Pulstavlan svarar med `init` endast om versionerna matchar.
- `init` innehåller pluginets ID, API-version, den ofarliga diagnostiska capabilityn `api.ping` samt data-capabilities som både begärts i manifestet och godkänts av superadministratören. Inga användaruppgifter eller tokens skickas.
- `ping`/`pong` är en lokal bryggkontroll. Via `api-request` kan pluginet begära `api.ping`, `api.profile.read` och de dataoperationer som listas nedan. Skrivoperationer skickar ett JSON-objekt i `payload` (max 16 kB); läsoperationer får inte skicka payload.
- Värdsidan gör HTTP-anropet till `POST /plugins/:id/api/ping` med Pulstavlans befintliga inloggningstoken. Token läses och används endast i värdsidans kontext och skickas aldrig till iframen.
- Servern kräver en giltig användarsession och kontrollerar på nytt att pluginet finns, är aktivt och inte innehåller spärrad serverkod. Svaret innehåller endast pluginets ID, namn, API-version och serverns tid.
- Värdsidan accepterar endast operationer som finns i dess explicita allowlist och vars capability finns i pluginets godkända lista. Den kontrollerar iframe-källa/origin, begränsar anropsfrekvensen och skickar svaret tillbaka till samma iframe. Servern gör en separat behörighetskontroll vid varje anrop.
- Pulstavlan måste använda target origin `"*"` när den svarar till iframen, eftersom sandboxen ger den en opaque origin. Det är säkert här eftersom mottagaren först verifieras med `event.source` och `event.origin`, och svaren innehåller ingen känslig information.

Exempel på minsta handshake i pluginets `app.js`:

```js
const BRIDGE_VERSION = 1;
let pulstavla = null;

window.addEventListener("message", (event) => {
  if (event.source !== window.parent || event.origin !== "null") return;

  const message = event.data;
  if (!message || message.namespace !== "pulstavla" ||
      message.bridgeVersion !== BRIDGE_VERSION) return;

  if (message.type === "init") {
    pulstavla = message;
    console.log("Ansluten till Pulstavlan:", pulstavla.plugin.id);
  }

  if (message.type === "pong") {
    console.log("Pulstavlan svarade på ping:", message.requestId);
  }
});

window.parent.postMessage({
  namespace: "pulstavla",
  bridgeVersion: BRIDGE_VERSION,
  type: "ready",
  apiVersion: 1
}, "*");

// Valfritt: kontrollera att värdsidan svarar efter init.
function pingPulstavlan(requestId) {
  if (!pulstavla) return;
  window.parent.postMessage({
    namespace: "pulstavla",
    bridgeVersion: BRIDGE_VERSION,
    type: "ping",
    requestId
  }, "*");
}
```

Diagnostisk ping ger ingen dataåtkomst. Alla dataoperationer nedan är kopplade till en specifik godkänd behörighet och servern kontrollerar pluginets status samt begärd och godkänd behörighet vid varje anrop. Lägg inte till nya operationer utan motsvarande serverkontroll.

### Första dataoperationen: `profile.read`

Ett plugin kan begära `profile.read` i sitt manifest. När superadministratören har godkänt behörigheten blir capabilityn `api.profile.read` tillgänglig i `init`. Pluginet skickar då:

```js
window.parent.postMessage({
  namespace: "pulstavla",
  bridgeVersion: 1,
  type: "api-request",
  operation: "profile.read",
  requestId: crypto.randomUUID()
}, "*");
```

Värdsidan skickar begäran till `POST /plugins/:id/api/profile`. Servern kontrollerar inloggningen, pluginets aktiva status och att `profile.read` både begärts och godkänts. Svaret innehåller endast den inloggade användarens `username`, `name` och `role`. E-postadress, anställningsnummer, lösenord, token och andra användares uppgifter lämnas inte ut. Klienten kan inte välja användar-ID eller begära andra profilfält.

Om behörigheten inte är godkänd visas ingen capability i `init`, värdbryggan avvisar anropet och servern avvisar det också om någon försöker anropa endpointen direkt.

### Tillgängliga dataoperationer

Alla anrop görs genom meddelandetypen `api-request`. Värdsidan skickar HTTP-anropet med användarens sessionstoken; token skickas aldrig till pluginets iframe.

Exempel på en läsoperation:

```js
const requestId = crypto.randomUUID();
window.parent.postMessage({
  namespace: "pulstavla",
  bridgeVersion: 1,
  type: "api-request",
  operation: "orders.read",
  requestId
}, "*");
```

Exempel på en skrivoperation:

```js
window.parent.postMessage({
  namespace: "pulstavla",
  bridgeVersion: 1,
  type: "api-request",
  operation: "activities.write",
  requestId: crypto.randomUUID(),
  payload: {
    action: "create",
    title: "Kontrollera maskin",
    responsible: "Anna Andersson",
    deadline: "2026-12-20",
    description: "Kontrollera enligt rutin."
  }
}, "*");
```

Svaret kommer som `api-response` med samma `requestId` och antingen `result` eller ett strukturerat `error`.

| Operation | Behörighet | Funktion och begränsningar |
|---|---|---|
| `activities.read` | `activities.read` | Läser upp till 500 aktiviteter med grundfält och kommentarer. Samma åtkomstnivå som Pulstavlans befintliga aktivitetslista; eftersom aktivitetsmodellen saknar ägar-ID görs ingen egen filtrering per användare. |
| `activities.write` | `activities.write` | Skapar eller uppdaterar aktivitet via `payload.action` (`create`/`update`). Tillåtna fält är titel, kategori, deadline, ansvarig, beskrivning, bildreferens, flagga, crossId, sticky och done. Kräver dessutom Pulstavlans redigerarroll. Kommentarer, bilagor, borttagning och interna metadata kan inte ändras via operationen. |
| `orders.read` | `orders.read` | Läser upp till 5 000 kundorderrader. Returnerar endast artikelnummer, benämning, ordernummer, kundnamn, leveransdatum och antal. |
| `documents.read` | `documents.read` | Läser upp till 1 000 dokumentposter med dokumentnummer, titel, kategori, ägare, beskrivning, status, revision och publiceringsmetadata samt filnamn på ännu oregistrerade filer i dokumentmappen. Filinnehåll, revisionshistorik, granskningsflöden och händelselogg exponeras inte. |
| `documents.write` | `documents.write` | Registrerar en redan befintlig fil i Pulstavlans `docs`-mapp som styrt dokument. Flyttar eller laddar inte upp filer. Kräver dessutom admin eller suAdmin. |
| `measuring-tools.read` | `measuring-tools.read` | Läser upp till 1 000 mätverktyg inklusive aktuell status och utlåning. Fullständig utlånings-, reservations- och kontrollhistorik lämnas inte ut. |
| `measuring-tools.write` | `measuring-tools.write` | Skapar eller uppdaterar verktygets grunduppgifter. Kräver dessutom att användaren har Pulstavlans mätverktygsbehörighet. Utlåning, återlämning, reservationer och kontrollhistorik kan inte ändras via operationen. |

#### Viktiga åtkomstregler

- Servern kontrollerar vid varje anrop att pluginet finns, är aktivt, saknar spärrad serverkod och både har begärt samt fått den aktuella behörigheten godkänd.
- En godkänd pluginbehörighet ersätter aldrig Pulstavlans vanliga användarroll eller funktionsbehörighet. Exempelvis kräver dokumentregistrering fortfarande admin, och mätverktygsskrivning kräver även mätverktygsbehörighet.
- Skrivoperationer accepterar högst 16 kB JSON-payload i värdbryggan. Servern begränsar dessutom plugin-API:t till 60 anrop per minut och användare/plugin, även om någon försöker anropa endpointen direkt. Servern använder egna fältlistor; otillåtna fält kan inte användas för att skriva interna ID:n, historik eller användaruppgifter.
- Alla lyckade skrivoperationer via plugin-API:t registreras i Pulstavlans auditlogg utan att formulärinnehåll eller dokumentdata kopieras dit.
- Läsoperationernas svar begränsas i antal och skickas med `Cache-Control: no-store`.
- Dokumentoperationerna ger metadataåtkomst. Dokumentfiler laddas inte ned genom pluginbryggan i denna API-version.
- Mätverktygens skrivoperation hanterar endast grunduppgifter. Separata operationer för utlåning, reservation och kontroll kan läggas till senare med egna behörighets- och verksamhetsregler.

## Säkerhetsregler i nuvarande version

- Endast superadministratör kan installera, aktivera, inaktivera och avinstallera plugins.
- ZIP-paket får vara högst 15 MB och får innehålla högst 300 filer och 30 MB uppackat innehåll.
- Sökvägar med absoluta delar eller `..` avvisas.
- Ett befintligt plugin skrivs aldrig över av en ny installation med samma ID.
- Pluginets HTML körs i en iframe med `sandbox="allow-scripts"`; den får inte åtkomst till Pulstavlans DOM eller localStorage.
- Pluginets Content Security Policy blockerar nätverksanslutningar från pluginets iframe. Den aktuella versionen är därför avsedd för fristående frontend-plugins.
- ZIP-paket som innehåller serverkod flaggas och installeras inaktiva. Serverkod från ZIP-filer körs aldrig. Sådan kod måste granskas och integreras separat i en betrodd serverversion.
- Pluginets programfiler och eventuell plugin-data är separerade. Avinstallation tar endast bort programfilerna.

## Begränsningar och nästa steg

Det gemensamma plugin-kontraktet och API-versioneringen är nu på plats. Pluginet körs fortfarande som en fristående frontend i en sandboxad iframe. Det finns ännu inget behörighetsstyrt API för plugin-till-data, ingen automatisk uppdateringskanal och ingen publik pluginbutik. Lägg inte hemligheter eller känslig information i pluginpaket.


## Fristående Dokumentstyrning (migreringsetapp 2)

Ett fristående plugin finns i `examples/document-control-plugin/`. Paketet använder plugin-ID `document-control-standalone` för att kunna installeras parallellt med den befintliga inbyggda Dokumentstyrningen.

Version `0.2.0` begär `documents.read` och `documents.write`:
- `documents.read` visar dokumentregistret och revisionshistorik. Vanliga användare får endast ladda ner senaste publicerade revisionen.
- `documents.write` låter administratörer ladda upp nya dokument, registrera befintliga filer och lägga till nya revisioner.
- Uppladdningar begränsas till 5 MB och tillåtna filtyper kontrolleras både via filändelse och filsignatur.
- Filer lagras i Pulstavlans befintliga dokumentarkiv med interna unika filnamn. Pluginet får aldrig ange fria sökvägar.
- Nya revisioner bevarar äldre filer, uppdaterar aktuell revision och återställer dokumentstatus till `needs-review`. Befintligt granskningsflöde nollställs för den nya revisionen.

Filöverföring sker genom värdsidans pluginbrygga. Filobjekt skickas som strukturerade meddelanden och Pulstavlans autentiseringstoken stannar på värdsidan. Servern kontrollerar pluginets aktiva status, godkänd behörighet, inloggning och administratörsroll för varje skrivoperation.

Paketera innehållet i mappen som ZIP så att `manifest.json` ligger i ZIP-filens rot. Installera eller uppdatera via Pluginhanteraren och godkänn både `documents.read` och `documents.write`. En ny behörighet kan behöva godkännas separat vid uppdatering.

Den fristående Dokumentstyrning-pluginen exponerar även granskningsflödet via separata plugin-API-operationer: `documents.reviewers.read`, `documents.workflow.read`, `documents.workflow.submit`, `documents.review` och `documents.approval`. Dessa använder samma serverkontrollerade tilldelning, beslut, aviseringar och publiceringsstatus som den inbyggda dokumentstyrningen. Granskare och godkännare måste vara administratörer; granskningsdetaljer lämnas endast till administratörer och tilldelade användare. Alla beslut binds till aktuell revision och fil.

Arkivering och mjuk borttagning är nu också tillgängliga i plugin-API:t via `documents.archive` och `documents.delete`. Båda kräver `documents.write`, aktivt plugin, inloggad administratör och superadministratörens godkännande av behörigheten. Arkivering är endast tillåten för publicerade dokument. Borttagning är endast tillåten för opublicerade dokument och sätter status `deleted`; filer, revisioner och händelsehistorik raderas inte. Åtgärderna loggas både i dokumentets händelsehistorik och Pulstavlans auditlogg. Den inbyggda Dokumentstyrningen ska ligga kvar tills pluginets samtliga funktioner har verifierats i drift.

## Dashboard-widgets från plugins

Ett plugin kan deklarera upp till 20 dashboard-widgets i `manifest.json`. Exempel:

```json
{
  "widgets": [
    {
      "id": "activity-summary",
      "label": "Aktivitetssammanfattning",
      "group": "Översikt",
      "description": "Visar antal aktiviteter.",
      "icon": "✅",
      "permissions": ["activities.read"],
      "size": { "w": 3, "h": 2 }
    }
  ]
}
```

- Widget-ID ska vara unikt inom pluginet och får endast innehålla gemena bokstäver, siffror, bindestreck och understreck.
- `label`, `group`, `description`, `icon` och standardstorlek styr hur widgeten visas i dashboardens widgetväljare.
- `permissions` är valfria men måste vara behörigheter som pluginet också begär i manifestets huvudfält. Widgeten publiceras först när samtliga dess behörigheter har godkänts av superadministratör.
- Storlek anges i dashboardens 12-kolumnssystem: bredd 1–12 och höjd 1–12.
- När widgeten visas skickar Pulstavlan `init` med `mode: "widget"` och ett `widget`-objekt med widgetens ID och metadata. Pluginets vanliga vy får `mode: "app"`.
- Widgetens innehåll ska vara kompakt och responsivt. Samma sandboxade iframe och API-brygga används; Pulstavlans autentiseringstoken skickas aldrig till pluginet.
- Om pluginet inaktiveras eller avinstalleras försvinner widgeten ur väljaren. Sparade dashboardplaceringar lämnas orörda så att de kan återställas om pluginet installeras igen.

Exempel på en komplett widget som använder `activities.read` finns i `examples/plugin-api-test/`.



## Avvikelsehantering – plugin-API

Avvikelsehantering använder ett separat register i `nonconformities.db`. Databasen ingår i Pulstavlans säkerhetskopior.

Manifestet ska begära:
- `nonconformities.read` – läsa avvikelseregister, den inloggade användarens grunduppgifter och händelsehistorik.
- `nonconformities.write` – registrera och uppdatera avvikelser, administrera ansvarsfördelning samt använda godkännandeflödet.

| Operation | Behörighet | Funktion |
|---|---|---|
| `nonconformities.read` | `nonconformities.read` | Läser upp till 1 000 avvikelser. |
| `nonconformities.me` | `nonconformities.read` | Returnerar endast inloggad användares id, namn och roll. |
| `nonconformities.history` | `nonconformities.read` | Läser händelsehistorik för ett avvikelse-ID. |
| `nonconformities.users.read` | `nonconformities.write` + adminroll | Returnerar begränsade användaruppgifter för ansvarsfördelning. |
| `nonconformities.write` | `nonconformities.write` + redigerarroll | Skapar eller uppdaterar avvikelseuppgifter. Endast administratörer får tilldela ansvarig och godkännare. |
| `nonconformities.workflow.submit` | `nonconformities.write` + redigerarroll | Tilldelad ansvarig skickar dokumenterad grundorsak och korrigerande åtgärd till godkännaren. |
| `nonconformities.workflow.decision` | `nonconformities.write` + redigerarroll | Endast tilldelad godkännare får godkänna och avsluta eller avslå åtgärden. Avslag kräver kommentar. |

Godkännande kontrolleras på servern mot aktuell avvikelse och tilldelad användare. Ett godkännande avslutar först avvikelsen; pluginets klient kan inte själv sätta statusen till avslutad. Skrivningar loggas i Pulstavlans auditlogg och viktiga flödeshändelser skapar aviseringar.

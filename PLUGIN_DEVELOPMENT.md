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

Superadministratören godkänner eller återkallar varje begärd behörighet separat i pluginhanteraren. Servern accepterar endast behörigheter som både finns i katalogen och uttryckligen begärts av pluginet. Godkända ID:n sparas separat från manifestets `permissions`, tillsammans med tidpunkt och administratörens ID. Ändringar registreras i Pulstavlans granskningslogg.

**Viktigt:** godkända behörigheter blir aktiva capabilities i iframe-bryggan. Varje dataoperation måste fortfarande kontrollera inloggad användare, pluginets aktiva status och aktuell godkänd behörighet på servern vid varje anrop.

En pluginuppdatering som begär nya behörigheter ska behandlas som en ny begäran. Tidigare godkännanden får inte automatiskt utökas till nya behörighets-ID:n.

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

Pluginet och Pulstavlan kommunicerar via ett begränsat `window.postMessage`-protokoll. Bryggan är ännu **inte** en data-API och ger inga åtkomster till Pulstavlans funktioner eller information.

- Iframen använder `sandbox="allow-scripts"` utan `allow-same-origin`. Pluginets dokument får därför en ogenomskinlig origin (`"null"`) och kan inte läsa Pulstavlans DOM, cookies eller `localStorage`.
- Pulstavlan accepterar endast meddelanden från exakt den aktuella iframe-instansen och med `event.origin === "null"`.
- Alla meddelanden måste använda namespace `pulstavla` och bryggversion `1`.
- Pluginet inleder meddelandeflödet genom att skicka `ready` med sin manifestversion som `apiVersion`. Pulstavlan svarar med `init` endast om versionerna matchar.
- `init` innehåller pluginets ID, API-version, den ofarliga diagnostiska capabilityn `api.ping` samt data-capabilities som både begärts i manifestet och godkänts av superadministratören. Inga användaruppgifter eller tokens skickas.
- `ping`/`pong` är en lokal bryggkontroll. Pluginet kan även begära `api.ping` och, om godkänd, `api.profile.read` via meddelandetypen `api-request`.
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

Den första serveroperationen är medvetet begränsad till diagnostisk ping och ger ingen dataåtkomst. Nästa steg är att koppla varje framtida dataoperation till en specifik godkänd behörighet och kontrollera den på servern vid varje anrop. Lägg inte till dataåtkomst genom att utöka meddelandehanteraren utan sådan kontroll.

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

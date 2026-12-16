# Utveckla plugins för Pulstavlan

## Inbyggda plugins

Mätverktyg, Mätprotokoll och Dokumentstyrning är registrerade som inbyggda plugins. De visas i pluginhanteraren och kan aktiveras eller inaktiveras där. De fortsätter använda Pulstavlans befintliga React-komponenter och API-routes; deras interna kod har ännu inte flyttats till externa ZIP-paket.

## Gemensamt plugin-kontrakt

Alla plugins följer plugin-API version `1`. Fältet `apiVersion` kan anges i manifestet och utelämnas för äldre paket; utelämnat värde tolkas som version `1`. Okända API-versioner avvisas vid installation.

Pluginets metadata normaliseras enligt ett gemensamt kontrakt: `id`, `name`, `version`, `apiVersion`, `description`, `entry` och `permissions`. Behörighetsnamnen deklareras i manifestet, men ger ännu ingen åtkomst till Pulstavlans data. Det kräver ett separat behörighetsstyrt API i ett senare steg.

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

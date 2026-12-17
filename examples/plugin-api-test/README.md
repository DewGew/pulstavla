# Plugin API – exempelmall och testverktyg

Detta är ett fristående exempelplugin som provar samtliga sju dataoperationer i Pulstavlans plugin-API. Det fungerar även som startmall för nya plugin:et och använder samma visuella grund som Dokumentstyrning.

## Design och tema

- Gränssnittet följer Dokumentstyrningens layout: tydlig sidrubrik, statusindikator, kort/paneler, konsekvent formulärstil och responsivt rutnät.
- Färgvariablerna använder Pulstavlans CSS-variabler (`--bg`, `--panel`, `--text`, `--accent`, `--control-*` med flera) med reservvärden om pluginet öppnas fristående.
- Pluginet tar emot `theme` i `init` och `theme-change` från värdbryggan och sätter `data-theme` på dokumentroten. Använd samma mönster i nya plugin.
- Börja ett nytt plugin genom att kopiera `index.html`, `styles.css` och anslutnings-/temahanteringen i `app.js`; ta bort testsektionerna och behåll endast de API-operationer pluginet behöver.

## Paketera och installera

1. Skapa en ZIP av **innehållet** i mappen `examples/plugin-api-test`, inte själva mappens överordnade katalog.
2. Kontrollera att `manifest.json` ligger direkt i ZIP-filens rot tillsammans med `index.html`, `app.js` och `styles.css`.
3. Logga in i Pulstavlan som superadministratör och installera ZIP-filen i pluginhanteraren.
4. Öppna behörighetslistan för pluginet och godkänn de behörigheter som ska testas.
5. Öppna pluginet och kontrollera att rätt capabilities visas som aktiva.

## Testordning

- Läs aktiviteter, order, dokument och mätverktyg.
- Testa skrivoperationerna först när du har valt testvärden och är beredd att skapa riktiga poster.
- Dokumentregistrering kräver en redan befintlig fil i dokumentmappen och admin- eller superadminroll.
- Mätverktygsskrivning kräver admin/superadmin eller att användaren finns i Pulstavlans lista över användare med mätverktygsbehörighet.
- Testa nekad behörighet genom att återkalla en capability och försöka igen. Värdbryggan ska neka anropet innan servern anropas.

## Viktigt

Pluginet skapar inga poster automatiskt. Alla tre skrivformulär kräver ett aktivt klick och en bekräftelsedialog. När de används ändras den riktiga Pulstavla-databasen och skrivningarna registreras i auditloggen. Använd därför tydligt märkta testvärden och rensa testposter manuellt via Pulstavlans ordinarie gränssnitt efter testet.

Läsoperationerna visar högst 30 rader i gränssnittet även om API:t returnerar fler. API-svaren visas också i panelen "Senaste API-svar".

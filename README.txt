PULSTAVLAN – WINDOWS
====================

Den här filen beskriver installation, första start, inställningar, nätverksåtkomst,
backup, återställning, uppdatering och felsökning för Pulstavlans fristående
Windows-version.

Windows-versionen kör Pulstavlans webbgränssnitt och Node.js-server lokalt i
Electron-appen. En separat Raspberry Pi eller Linux-server behövs inte.


1. SYSTEMKRAV
------------

- Windows 10 eller Windows 11, 64-bitars.
- Windows x64-installationsfilen för Pulstavlan.
- Nätverksanslutning behövs för funktioner som hämtar externa resurser och för
  åtkomst från andra enheter i nätverket.
- Node.js och Git behövs INTE när den färdiga Windows-installationsfilen används.

Installera inte Windows-versionen ovanpå eller i samma datakatalog som en annan
Pulstavla-installation. Windows-appen har en egen databas och delar inte
automatiskt data med Raspberry Pi-versionen.


2. HÄMTA OCH INSTALLERA
----------------------

1. Hämta den aktuella Windows x64-installationsfilen (.exe) från Pulstavlans
   publicerade Windows-build.
2. Starta installationsfilen.
3. Välj installationsmapp om installationsprogrammet frågar efter det.
4. Slutför installationen.
5. Starta Pulstavlan via genvägen på skrivbordet eller i Start-menyn.

Installationsprogrammet är en vanlig Windows-installation (NSIS). Det skapar
genvägar till Pulstavlan. Installationsfilerna ligger separat från användarens
databas och uppladdade filer.

Om Windows SmartScreen visar en varning ska du kontrollera att installationsfilen
kommer från den betrodda Pulstavla-publiceringen innan du väljer att fortsätta.


3. FÖRSTA STARTEN
-----------------

Vid första starten skapas ett administratörskonto automatiskt.

- Användarnamn: admin
- Fristående läge: lösenordet visas i ett dialogfönster.
- Tjänsteläge: lösenordet sparas i C:\ProgramData\Pulstavlan\initial-admin-password.txt.
  Filen är skyddad och avsedd för den Windows-användare som installerade tjänsten.
  Logga in, byt lösenord och radera sedan filen.

VIKTIGT:
Spara lösenordet på en säker plats innan dialogfönstret stängs. Lösenordet visas
bara vid den första kontoskapningen. Om det tappas bort behöver administratörens
lösenord återställas med en separat administrativ åtgärd.

Logga in och gå igenom användarhanteringen. Skapa personliga konton och tilldela
lämpliga roller. Dela inte administratörskontot mellan flera personer.

Byt inte namn på, flytta eller radera Pulstavlans datakatalog manuellt när appen
är igång.


4. VAR LAGRAS DATA?
-------------------

Fristående läge: data sparas i Electron-appens användarspecifika datakatalog
under Windows-profilen.

Tjänsteläge: data sparas gemensamt i C:\ProgramData\Pulstavlan. Det är en annan
plats än installationsmappen och gör att servern kan starta före användarinloggning.

Datakatalogen innehåller bland annat:

- db\                  Pulstavlans databaser.
- docs\                Dokument.
- uploads\             Uppladdade filer och bilagor.
- quality-records\     Kvalitetsregisterfiler.
- .jwt-secret           Lokal hemlighet som används för inloggning/token.
- certificates\        Lokala HTTPS-certifikat.
- logs\                Server- och backup-loggar.

I fristående läge ligger dessa mappar under appens userData\data. I tjänsteläge
ligger de direkt under C:\ProgramData\Pulstavlan.

Den exakta sökvägen bestäms av Electron och Windows användarprofil. Den kan
öppnas genom att skriva %APPDATA% i Utforskaren och leta efter Pulstavlans
applikationsdatamapp. Säkerhetskopiera hela data-innehållet via Pulstavlans
backupfunktion i stället för att kopiera enskilda databasfiler medan appen körs.

OBS:
Certifikat och .jwt-secret är känsliga. Dela dem inte med andra och publicera
dem inte i e-post, Git eller öppna mappar.


5. INSTÄLLNINGAR I WINDOWS-APPEN
-------------------------------

Appens meny visas längst upp i fönstret. Följande inställningar finns:

ARKIV
-----

Skapa backup...
- Skapar en verifierad backupfil med ändelsen .tar.gz.
- Välj själv var filen ska sparas.
- En separat .sha256-fil skapas bredvid backupfilen.
- Servern stoppas kontrollerat medan databaserna säkerhetskopieras och startas
  sedan igen automatiskt.

Automatisk backup kl. 03.00
- Aktiverar eller inaktiverar daglig automatisk backup.
- Vid aktivering väljer du en målmapp.
- Fristående läge: backupen körs kl. 03.00 medan Pulstavlan-appen är igång.
- Tjänsteläge: Windows Schemaläggaren kör backupen kl. 03.00 även när
  kontrollpanelen är stängd och ingen användare är inloggad.
- Automatiska backuper äldre än 60 dagar rensas bort efter en lyckad backup.
- Tjänstelägets backup körs som LocalSystem. Välj en lokal mapp eller en
  nätverksplats som Windows SYSTEM-kontot har rätt att skriva till. En
  nätverksenhet som bara är ansluten i ditt användarkonto fungerar normalt inte.

Välj backupmapp...
- Byter mapp för den automatiska backupen.

Visa backupstatus
- Visar om automatisk backup är aktiverad.
- Visar vald mapp, nästa körning, senaste lyckade backup och eventuellt fel.
- Backup-loggen finns under logs\automatic-backup.log i datakatalogen.
  I tjänsteläge är sökvägen C:\ProgramData\Pulstavlan\logs\automatic-backup.log.

Importera backup...
- Importerar en tidigare Pulstavla-backup (.tar.gz eller .tgz).
- Importen ersätter motsvarande innehåll i Windows-installationen.
- Läs avsnitt 7 innan import.

INSTÄLLNINGAR
-------------

Välj serverport...
- Väljer vilken nätverksport den lokala webbservern ska använda.
- Det går att ange en port mellan 1024 och 65535.
- Fristående läge: lämna portfältet tomt för automatisk port.
- Tjänsteläge: standardporten är 3000; ett tomt fält återgår till 3000.
- Om porten redan används av ett annat program kan Pulstavlan inte starta på
  den porten. Välj då en annan port.

Tillåt åtkomst från lokalt nätverk
- Avstängd som standard.
- När funktionen aktiveras kan andra enheter i samma lokala nätverk ansluta.
- Appen visar HTTPS-adresser som kan användas från andra datorer och mobiler.
- I tjänsteläge skapas eller tas en brandväggsregel bort automatiskt för
  privata nätverk. Ändringen kräver administratörsgodkännande.
- I fristående läge kan Windows-brandväggen fråga om åtkomst. Tillåt endast på
  privata nätverk som du litar på.
- Stäng av funktionen om åtkomst från andra enheter inte behövs.

HJÄLP
----

Visa certifikat för mobil
- Visar/öppnar Pulstavlans publika rotcertifikat som behövs för att en mobil
  eller annan enhet ska lita på HTTPS-anslutningen.
- Se avsnitt 6.
- Dela aldrig server.pfx, pulstavla-root.pfx eller lösenordsfilen
  .pfx-password. Det är privata nycklar och hemligheter.

Öppna webbgränssnitt
- Öppnar Pulstavlans webbgränssnitt i appens fönster.


6. ÅTKOMST FRÅN MOBIL ELLER ANNAN DATOR
--------------------------------------

Pulstavlan är som standard endast tillgänglig på datorn där Windows-appen körs.
För att visa Pulstavlan på andra enheter:

1. Anslut datorn med Pulstavlan och klienten till samma lokala nätverk.
2. Öppna menyn Inställningar.
3. Aktivera Tillåt åtkomst från lokalt nätverk.
4. Notera den HTTPS-adress som appen visar, exempelvis
   https://192.168.1.50:PORT. Använd den faktiska adressen och porten som visas.
5. Om Windows-brandväggen frågar, tillåt anslutningen på privata nätverk.
6. Öppna menyn Hjälp och välj Visa certifikat för mobil.
7. Överför filen pulstavla-root.cer till klienten på ett säkert sätt.
8. Installera certifikatet som betrott rotcertifikat på klienten. På iPhone/iPad
   krävs även att full tillit aktiveras i certifikatinställningarna.
9. Öppna HTTPS-adressen i webbläsaren.

Certifikatet behöver normalt installeras en gång per klientenhet. Om certifikat
eller serveridentitet byts kan installationen behöva göras om.

Kamera/QR-skanning:
När HTTPS-adressen och certifikatet är betrodda kan webbläsaren använda kameran
för QR-skanning på sidan Låna mätverktyg. Tillåt kameraåtkomst när webbläsaren
frågar.

SÄKERHET:
- Aktivera endast nätverksåtkomst i ett betrott privat nätverk.
- Öppna inte serverporten mot internet eller vidarebefordra den i routern.
- Dela inte privata PFX-certifikat eller lösenordsfiler.
- Använd personliga Pulstavla-konton och rätt behörighetsnivå.
- En portändring eller ändring av nätverksåtkomst startar om den lokala servern.


7. BACKUP OCH ÅTERSTÄLLNING
---------------------------

REKOMMENDERAD RUTIN
- Aktivera daglig automatisk backup.
- Välj helst en annan fysisk disk eller en skyddad nätverksmapp än datorns
  systemdisk.
- Kontrollera regelbundet Visa backupstatus.
- Kopiera med jämna mellanrum en backup till en separat, frånkopplad eller
  separat skyddad lagringsplats.
- Prova återställning i en separat testinstallation om verksamheten kräver
  verifierad återställningsrutin.

MANUELL BACKUP
1. Välj Arkiv > Skapa backup...
2. Välj en lämplig plats, exempelvis en backupdisk.
3. Vänta tills Pulstavlan meddelar att backupen är klar.
4. Spara både .tar.gz-filen och den tillhörande .sha256-filen.

En backup innehåller de datakataloger som finns vid backup-tillfället:
db, docs, uploads och quality-records. Databaserna valideras och arkivet
kontrolleras efter skapandet.

AUTOMATISK BACKUP
1. Välj Arkiv > Välj backupmapp...
2. Välj en separat backupmapp.
3. Välj Arkiv > Automatisk backup kl. 03.00 för att aktivera funktionen.
4. Kontrollera resultatet via Arkiv > Visa backupstatus.

Viktigt: I fristående läge måste appen vara igång vid den schemalagda tiden.
I tjänsteläge körs backupen av Windows Schemaläggaren oberoende av kontrollpanelen.
Om datorn är avstängd eller backupmappen inte är tillgänglig kan backupen
utebli. Kontrollera alltid backupstatus efteråt.

ÅTERSTÄLLNING / IMPORT
1. Säkerställ att backupfilen kommer från en betrodd Pulstavla-installation.
2. Starta Pulstavlan på den Windows-dator där backupen ska återställas.
3. Välj Arkiv > Importera backup...
4. Välj .tar.gz- eller .tgz-filen.
5. Läs bekräftelsen noggrant innan du fortsätter.
6. Välj Säkerhetskopiera och importera för att genomföra återställningen.
7. Vänta medan Pulstavlan importerar och startar om sin lokala server.

VIKTIGT OM IMPORT:
- Importen ersätter motsvarande mappar i Windows-installationen. Data slås inte
  ihop.
- En säkerhetskopia av befintligt Windows-innehåll skapas automatiskt före
  ersättningen.
- Om den nya datan inte kan startas försöker appen återställa den tidigare datan.
- Mappar som saknas i den importerade backupen lämnas orörda.
- Importera inte en backup om du är osäker på vilken installation eller
  tidpunkt den kommer från.
- Säkerhetskopiera alltid innan en återställning, även om importen skapar en
  intern säkerhetskopia.

En backup från Raspberry Pi/Linux kan användas om den är skapad i ett
kompatibelt Pulstavla-backupformat och innehåller de databasfiler som
Windows-importen kräver. Kontrollera version och innehåll innan skarp import.


8. UPPDATERA PULSTAVLAN
-----------------------

1. Skapa en aktuell backup innan uppdatering.
2. Hämta den nya Windows x64-installationsfilen från den betrodda
   Pulstavla-publiceringen.
3. Avsluta Pulstavlan.
4. Kör den nya installationsfilen.
5. Starta Pulstavlan och kontrollera att inloggning, data och viktiga funktioner
   fungerar.

Installationen och användardata ligger separat. En normal uppdatering ska därför
inte radera databaser eller uppladdade filer. Ta ändå alltid backup före
uppdatering.

Avinstallera inte Pulstavlan och radera inte dess användardatamapp om du vill
behålla informationen. Avinstallation och radering av användardata är två olika
saker.


9. FELSÖKNING
-------------

Pulstavlan startar inte:
- Starta om appen.
- Kontrollera om Windows har startat om eller blockerat någon fil.
- Om en vald serverport används av ett annat program, välj en annan port via
  Inställningar > Välj serverport...
- Kontrollera serverloggen i appens datakatalog under logs\server-startup.log.

Andra enheter hittar inte Pulstavlan:
- Kontrollera att båda enheterna är i samma nätverk.
- Kontrollera att Tillåt åtkomst från lokalt nätverk är aktiverat.
- Använd exakt HTTPS-adress och port som Windows-appen visar.
- Kontrollera Windows-brandväggen och tillåt endast privata nätverk.
- Kontrollera att rotcertifikatet är installerat och betrott på klienten.

Webbläsaren visar certifikatvarning:
- Kontrollera att du använder HTTPS-adressen som appen visar.
- Installera pulstavla-root.cer från menyn Hjälp.
- På Apple-enheter behöver full tillit aktiveras efter installation.
- Använd inte eller dela inte server.pfx som klientcertifikat.

Automatisk backup saknas:
- Kontrollera att Pulstavlan var igång kl. 03.00.
- Kontrollera att backupdisken eller nätverksmappen var tillgänglig.
- Välj Arkiv > Visa backupstatus.
- Läs logs\automatic-backup.log i appens datakatalog.

Backupimport misslyckas:
- Kontrollera att filen slutar på .tar.gz eller .tgz.
- Om en .sha256-fil finns bredvid arkivet ska den tillhöra samma backupfil.
- Kontrollera att filen inte är skadad och att det finns tillräckligt med ledigt
  diskutrymme.
- Spara felmeddelandet och kontakta Pulstavla-administratören innan du provar
  upprepade importer.

Vid support:
Bifoga felmeddelandet och relevanta loggrader från logs\server-startup.log
eller logs\automatic-backup.log. Kontrollera att loggarna inte innehåller
lösenord, token eller andra hemligheter innan de delas.


10. VIKTIGA SÄKERHETSRÅD
-----------------------

- Använd starka, personliga lösenord.
- Ge endast administratörsbehörighet till personer som behöver den.
- Förvara backupfiler på en skyddad plats. De kan innehålla personuppgifter,
  orderinformation, dokument och andra verksamhetsuppgifter.
- Skydda datorn med Windows-inloggning, uppdateringar och antivirus.
- Begränsa nätverksåtkomst till betrodda privata nätverk.
- Publicera aldrig JWT-hemlighet, token, PFX-certifikat eller PFX-lösenord.
- Testa återställning innan en backup betraktas som enda fungerande kopia.


11. TEKNISK INFORMATION FÖR ADMINISTRATÖR
-----------------------------------------

Windows-versionen är byggd med Electron och kör en lokal Node.js/Express-server.
Den lokala servern använder HTTPS. Databaserna lagras lokalt i NeDB-format.

Vid första start skapas en lokal JWT-hemlighet automatiskt. Appen hanterar
serverport, TLS-certifikat, nätverksåtkomst och backupinställningar.

Windows-versionen använder inte automatiskt databasen från en annan Pulstavla-
installation. Data flyttas genom Pulstavlans backup- och importfunktion.

Den här instruktionen avser den fristående Windows-versionen. Funktioner och
menynamn kan ändras i senare versioner. Om instruktionen skiljer sig från
gränssnittet i den installerade versionen gäller det faktiska gränssnittet.


12. WINDOWS-TJÄNSTLÄGE
----------------------

Den nya Windows-installationen kan köra Pulstavlans server som en riktig
Windows-tjänst. Tjänsten startar automatiskt med Windows, även om ingen användare
är inloggad. Electron-fönstret fungerar då som kontrollpanel och öppnar
webbgränssnittet på den redan startade servern.

INSTALLATION
- Installationen kräver administratörsbehörighet.
- Tjänsten heter Pulstavlan Server och körs som LocalSystem.
- Tjänstens data lagras i C:\ProgramData\Pulstavlan.
- Vid installationen försöker installationsprogrammet hitta befintliga data
  under den aktuella Windows-profilen. Om flera eller inga datakataloger hittas
  kan du välja datakällan manuellt.
- Befintliga data kopieras. Källdatan flyttas eller raderas inte.
- Om ingen datakälla väljs skapas en ny installation med ett nytt admin-konto.
- Installationen skapar en daglig backupaktivitet i Windows Schemaläggaren.
  Den är inaktiverad tills automatisk backup aktiveras i Pulstavlans meny.

KONTROLLPANEL
Menyn Pulstavlan Server innehåller:
- Visa tjänstestatus.
- Starta server.
- Stoppa server.
- Öppna Windows Tjänster.

I tjänsteläge visas även en Pulstavlan-ikon i Windows meddelandefält vid klockan.
- Enkelklick eller dubbelklick på ikonen öppnar kontrollpanelen.
- Högerklick visar tjänstens status samt val för att starta eller stoppa tjänsten.
- Avsluta kontrollpanelen stänger endast kontrollpanelen. Windows-tjänsten fortsätter.
- Om ikonen inte syns direkt kan den finnas bland dolda ikoner (pilen ^) i aktivitetsfältet.

Start och stopp av tjänsten kan visa en UAC-fråga där Windows begär
administratörsgodkännande. Servern fortsätter att köras även om kontrollpanelen
stängs.

BACKUP I TJÄNSTELÄGE
- Windows Schemaläggaren startar backupjobbet varje dag kl. 03.00.
- Backupjobbet stoppar tjänsten kontrollerat, skapar och verifierar arkivet och
  startar sedan tjänsten igen.
- Automatiska backuper äldre än 60 dagar rensas efter en lyckad backup.
- Standardmappen är C:\ProgramData\Pulstavlan\backups.
- Backupen är avstängd som standard och aktiveras via Arkiv-menyn.
- Backupjobbet körs som LocalSystem. Använd inte en nätverksenhet som endast är
  mappad i den inloggade användarens session.

DATA OCH AVINSTALLATION
- Avinstallation av programmet tar bort Windows-tjänsten och dess schemalagda
  backupjobb, men lämnar C:\ProgramData\Pulstavlan orörd.
- Radera inte datakatalogen om du vill behålla databaser, dokument eller filer.
- Den gamla fristående datakatalogen lämnas kvar efter migrering; radera den
  först när du har verifierat att tjänsteläget fungerar och att en separat
  backup har skapats.

FELSÖKNING
- Tjänstelogg: C:\ProgramData\Pulstavlan\logs\service.log.
- Backup-logg: C:\ProgramData\Pulstavlan\logs\automatic-backup.log.
- Tjänstens inställningar: C:\ProgramData\Pulstavlan\service-config.json.
  Filen innehåller port, LAN-åtkomst, backupmapp och valfri mcpPublicBaseUrl.
  Om MCP används och MCP_PUBLIC_BASE_URL tidigare var satt som användarvariabel
  kopieras värdet vid installationen. Det kan även anges i service-config.json.
- Första admin-lösenordet (endast vid ny installation):
  C:\ProgramData\Pulstavlan\initial-admin-password.txt.

Tjänsteläget använder WinSW som Windows Service Wrapper. WinSW är licensierat
under MIT. Licenstexten finns i installationsresursen service\WinSW-LICENSE.txt.

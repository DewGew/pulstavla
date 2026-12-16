# Dokumentstyrning – fristående plugin (förhandsversion)

Detta är första fristående versionen av Dokumentstyrning. Den är avsiktligt **skrivskyddad** och använder endast Pulstavlans godkända plugin-API.

## Funktioner i 0.1.0

- Läser dokumentregistret genom `documents.read`.
- Visar dokumentnummer, titel, kategori, ansvarig, filnamn, revision och status.
- Filtrerar lokalt på fritext, kategori och status.
- Visar sammanfattning av publicerade dokument, pågående granskningar och arkiverade dokument.
- Behåller all dokumentdata och alla filer i Pulstavlans befintliga lagring.

## Installera för test

1. ZIP:a **innehållet** i denna mapp så att `manifest.json` ligger direkt i ZIP-filens rot.
2. Installera ZIP-filen i Pulstavlans Pluginhanterare som superadministratör.
3. Godkänn `documents.read` för pluginet.
4. Öppna pluginet från pluginmenyn.

Plugin-ID är `document-control-standalone` för att inte krocka med den befintliga inbyggda Dokumentstyrningen.

## Begränsningar

Det här är en första migreringsetapp, inte en fullständig ersättare. Uppladdning, registrering, filnedladdning, revisionshantering, granskningsflöde, godkännande, publicering, arkivering och borttagning är ännu inte tillgängliga i pluginet. De kräver separata API-operationer med samma serverbaserade roll- och behörighetskontroller som den befintliga Dokumentstyrningen.

Den inbyggda modulen ska ligga kvar tills hela funktionaliteten har flyttats och verifierats. Pluginet ändrar inte, flyttar inte och tar inte bort några dokument eller filer.

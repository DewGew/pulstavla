!macro customInit
  DetailPrint "Stoppar eventuell pågående automatisk backup..."
  nsExec::ExecToLog '"$SYSDIR\schtasks.exe" /End /TN Pulstavlan-AutomaticBackup'
  Pop $0
  DetailPrint "Stoppar Pulstavlan Server inför installation eller uppdatering..."
  IfFileExists "$INSTDIR\resources\service\PulstavlaService.exe" 0 +3
  nsExec::ExecToLog '"$INSTDIR\resources\service\PulstavlaService.exe" stop'
  Pop $0
!macroend

!macro customInstall
  DetailPrint "Installerar Pulstavlan som Windows-tjänst..."
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -STA -ExecutionPolicy Bypass -File "$INSTDIR\resources\service\install-service.ps1" -InstallDir "$INSTDIR"'
  Pop $0
  StrCmp $0 "0" serviceInstallDone
  MessageBox MB_ICONEXCLAMATION|MB_OK "Pulstavlan installerades, men Windows-tjänsten kunde inte startas automatiskt. Installationsloggen finns i C:\\ProgramData\\Pulstavlan\\logs\\service-install.log. Kontrollera loggen innan du försöker installera tjänsten manuellt."
serviceInstallDone:
!macroend

!macro customUnInstall
  DetailPrint "Avinstallerar Pulstavlan Server-tjänsten..."
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\resources\service\uninstall-service.ps1"'
  Pop $0
  StrCmp $0 "0" serviceUninstallDone
  MessageBox MB_ICONEXCLAMATION|MB_OK "Windows-tjänsten kunde inte avinstalleras. Kör uninstall-service.ps1 som administratör innan du tar bort Pulstavlan manuellt. Datakatalogen C:\ProgramData\Pulstavlan har inte raderats."
serviceUninstallDone:
!macroend

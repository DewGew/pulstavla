!macro customInit
  DetailPrint "Stoppar Pulstavlan Server inför installation eller uppdatering..."
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$s=Get-Service PulstavlanService -ErrorAction SilentlyContinue; if($s -and $s.Status -ne [System.ServiceProcess.ServiceControllerStatus]::Stopped){ Stop-Service PulstavlanService -Force; $s.WaitForStatus([System.ServiceProcess.ServiceControllerStatus]::Stopped,[TimeSpan]::FromSeconds(60)) }"'
  Pop $0
!macroend

!macro customInstall
  DetailPrint "Installerar Pulstavlan som Windows-tjänst..."
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -STA -ExecutionPolicy Bypass -File "$INSTDIR\resources\service\install-service.ps1" -InstallDir "$INSTDIR"'
  Pop $0
  StrCmp $0 "0" serviceInstallDone
  MessageBox MB_ICONEXCLAMATION|MB_OK "Pulstavlan installerades, men Windows-tjänsten kunde inte startas automatiskt. Du kan köra install-service.ps1 som administratör i mappen resources\service."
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

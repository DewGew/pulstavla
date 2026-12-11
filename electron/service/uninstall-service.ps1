#Requires -RunAsAdministrator
$ErrorActionPreference = "Stop"
$serviceName = "PulstavlanService"
$backupTaskName = "Pulstavlan-AutomaticBackup"
$serviceExe = Join-Path $PSScriptRoot "PulstavlaService.exe"

Stop-ScheduledTask -TaskName $backupTaskName -ErrorAction SilentlyContinue
Unregister-ScheduledTask -TaskName $backupTaskName -Confirm:$false -ErrorAction SilentlyContinue
$service = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($service) {
    if ($service.Status -ne "Stopped") {
        Stop-Service -Name $serviceName -Force
        (Get-Service -Name $serviceName).WaitForStatus("Stopped", [TimeSpan]::FromSeconds(45))
    }
    if (Test-Path -LiteralPath $serviceExe) {
        & $serviceExe uninstall
        if ($LASTEXITCODE -ne 0) { throw "Pulstavlan-tjänsten kunde inte avinstalleras (kod $LASTEXITCODE)." }
    }
}
Write-Host "Pulstavlan-tjänsten är avinstallerad. Data i ProgramData har lämnats orörd." -ForegroundColor Green

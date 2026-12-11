#Requires -RunAsAdministrator
[CmdletBinding()]
param(
    [string]$InstallDir = (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent),
    [string]$DataDir = (Join-Path $env:ProgramData "Pulstavlan")
)

$ErrorActionPreference = "Stop"

$installLogDir = Join-Path $DataDir "logs"
New-Item -ItemType Directory -Force -Path $installLogDir | Out-Null
$installLogPath = Join-Path $installLogDir "service-install.log"
try {
    Start-Transcript -Path $installLogPath -Append -Force | Out-Null
} catch {
    Write-Warning "Installationsloggen kunde inte startas: $($_.Exception.Message)"
}
trap {
    Write-Host ""
    Write-Host "INSTALLATIONSFEL: $($_.Exception.Message)" -ForegroundColor Red
    try { Stop-Transcript | Out-Null } catch { }
    throw
}
$serviceName = "PulstavlanService"
$serviceExe = Join-Path $PSScriptRoot "PulstavlaService.exe"
$serviceXml = Join-Path $PSScriptRoot "PulstavlaService.xml"
$backupTaskName = "Pulstavlan-AutomaticBackup"
$backupScript = Join-Path $PSScriptRoot "service-backup.ps1"

function Write-Step([string]$Message) {
    Write-Host ""
    Write-Host "== $Message ==" -ForegroundColor Cyan
}
function Test-HasUsers([string]$Path) {
    $usersFile = Join-Path $Path "db\users.db"
    if (-not (Test-Path -LiteralPath $usersFile -PathType Leaf)) { return $false }
    foreach ($line in [IO.File]::ReadLines($usersFile)) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        try {
            $record = $line | ConvertFrom-Json -ErrorAction Stop
            if ($record.username -and $record.password) { return $true }
        } catch { }
    }
    return $false
}

if (-not (Test-Path -LiteralPath $serviceExe -PathType Leaf)) {
    throw "WinSW saknas. Kör först npm run prepare:windows-service och bygg om installationsprogrammet."
}
if (-not (Test-Path -LiteralPath (Join-Path $InstallDir "Pulstavlan.exe") -PathType Leaf)) {
    throw "Pulstavlan.exe hittades inte i installationsmappen: $InstallDir"
}
if (-not (Test-Path -LiteralPath (Join-Path $InstallDir "resources\app.asar") -PathType Leaf)) {
    throw "app.asar saknas i installationsmappen. Installationspaketet behöver byggas om."
}

Write-Step "Förbereder gemensam datakatalog"
New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
foreach ($folder in @("db", "docs", "uploads", "quality-records", "logs", "certificates", "backups", ".import-staging")) {
    New-Item -ItemType Directory -Force -Path (Join-Path $DataDir $folder) | Out-Null
}

# Migrera endast när målmiljön saknar användare. Källan kopieras, den gamla datan rörs aldrig.
if (-not (Test-HasUsers $DataDir)) {
    $candidates = @(
        (Join-Path $env:APPDATA "pulstavla\data"),
        (Join-Path $env:APPDATA "Pulstavlan\data"),
        (Join-Path $env:APPDATA "pulstavlan\data")
    ) | Select-Object -Unique
    $sources = @($candidates | Where-Object { Test-HasUsers $_ })
    $source = $null
    if ($sources.Count -eq 1) {
        $source = $sources[0]
    } elseif ($sources.Count -gt 1) {
        Add-Type -AssemblyName System.Windows.Forms
        $picker = New-Object System.Windows.Forms.FolderBrowserDialog
        $picker.Description = "Flera datakataloger hittades. Välj den Pulstavla-datakatalog som ska kopieras (mappen som innehåller db)."
        $picker.ShowNewFolderButton = $false
        if ($picker.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK -and (Test-HasUsers $picker.SelectedPath)) {
            $source = $picker.SelectedPath
        }
        $picker.Dispose()
    } else {
        Add-Type -AssemblyName System.Windows.Forms
        $picker = New-Object System.Windows.Forms.FolderBrowserDialog
        $picker.Description = "Välj befintlig Pulstavla-datakatalog (mappen som innehåller db). Avbryt för ny installation."
        $picker.ShowNewFolderButton = $false
        if ($picker.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK -and (Test-HasUsers $picker.SelectedPath)) {
            $source = $picker.SelectedPath
        }
        $picker.Dispose()
    }

    if ($source) {
        Write-Step "Kopierar befintliga data från $source"
        foreach ($folder in @("db", "docs", "uploads", "quality-records")) {
            $from = Join-Path $source $folder
            $to = Join-Path $DataDir $folder
            if (Test-Path -LiteralPath $from) {
                if ((Get-ChildItem -LiteralPath $to -Force -ErrorAction SilentlyContinue | Measure-Object).Count -gt 0) {
                    throw "Målmappen $to innehåller redan filer. Migreringen avbryts utan att skriva över data."
                }
                Get-ChildItem -LiteralPath $from -Force | Copy-Item -Destination $to -Recurse -Force
            }
        }
        $secretFrom = Join-Path $source ".jwt-secret"
        if (Test-Path -LiteralPath $secretFrom) {
            $secretTo = Join-Path $DataDir ".jwt-secret"
            if (Test-Path -LiteralPath $secretTo) {
                throw "Målet innehåller redan .jwt-secret. Migreringen avbryts för att inte skriva över befintlig säkerhetsdata."
            }
            Copy-Item -LiteralPath $secretFrom -Destination $secretTo -ErrorAction Stop
        }
        Write-Host "Data har kopierats. Källdatan har inte flyttats eller raderats." -ForegroundColor Green
    } else {
        Write-Host "Ingen befintlig data migrerades. En ny Pulstavla-databas skapas vid första start." -ForegroundColor Yellow
    }
} else {
    Write-Host "Befintliga användare finns redan i ProgramData. Ingen migrering görs."
}

$configPath = Join-Path $DataDir "service-config.json"
if (-not (Test-Path -LiteralPath $configPath)) {
    $defaultConfig = @{
        port = 3000
        allowLan = $false
        automaticBackupEnabled = $false
        backupDirectory = (Join-Path $DataDir "backups")
        mcpPublicBaseUrl = [string]$env:MCP_PUBLIC_BASE_URL
    } | ConvertTo-Json
    [IO.File]::WriteAllText($configPath, $defaultConfig, [Text.UTF8Encoding]::new($false))
}

# Använd SID i stället för lokaliserade gruppnamn (fungerar på alla Windows-språk).
$systemSid = [System.Security.Principal.SecurityIdentifier]::new("S-1-5-18")
$administratorsSid = [System.Security.Principal.SecurityIdentifier]::new("S-1-5-32-544")
$usersSid = [System.Security.Principal.SecurityIdentifier]::new("S-1-5-32-545")
$currentUserSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
if ($null -eq $currentUserSid) { throw "Kunde inte läsa SID för det upphöjda installationskontot." }

# Begränsa datakatalogen till SYSTEM och lokala administratörer.
$acl = New-Object System.Security.AccessControl.DirectorySecurity
$acl.SetAccessRuleProtection($true, $false)
$acl.SetOwner($administratorsSid)
$inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
$propagation = [System.Security.AccessControl.PropagationFlags]::None
$allow = [System.Security.AccessControl.AccessControlType]::Allow
foreach ($identitySid in @($systemSid, $administratorsSid)) {
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identitySid, [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit, $propagation, $allow)
    $acl.AddAccessRule($rule)
}
$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($currentUserSid, [System.Security.AccessControl.FileSystemRights]::Modify, $inherit, $propagation, $allow)))
$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($usersSid, ([System.Security.AccessControl.FileSystemRights]::Traverse -bor [System.Security.AccessControl.FileSystemRights]::CreateDirectories), [System.Security.AccessControl.InheritanceFlags]::None, [System.Security.AccessControl.PropagationFlags]::None, $allow)))
Set-Acl -LiteralPath $DataDir -AclObject $acl

# Säkerställ att befintliga databasfiler också ärver tjänstekontots rättigheter.
# Äldre/migrerade filer kan ha skyddade ACL:er som annars blockerar LocalSystem.
$dbPath = Join-Path $DataDir "db"
if (Test-Path -LiteralPath $dbPath -PathType Container) {
    $icacls = Join-Path $env:SystemRoot "System32\\icacls.exe"
    & $icacls $dbPath /reset /T /C | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Kunde inte återställa behörigheterna för databasfilerna (icacls /reset, kod $LASTEXITCODE)." }
    & $icacls $dbPath /grant:r "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F" /T /C | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Kunde inte ge Windows-tjänsten åtkomst till databasfilerna (icacls /grant, kod $LASTEXITCODE)." }
}

# Kontrollpanelen får endast skriva importens temporära filer i en separat katalog.
$stagingPath = Join-Path $DataDir ".import-staging"
$stagingAcl = New-Object System.Security.AccessControl.DirectorySecurity
$stagingAcl.SetAccessRuleProtection($true, $false)
$stagingAcl.SetOwner($administratorsSid)
foreach ($identitySid in @($systemSid, $administratorsSid)) {
    $stagingAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($identitySid, [System.Security.AccessControl.FileSystemRights]::FullControl, $inherit, $propagation, $allow)))
}
$stagingAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($usersSid, [System.Security.AccessControl.FileSystemRights]::Modify, $inherit, $propagation, $allow)))
$stagingAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($currentUserSid, [System.Security.AccessControl.FileSystemRights]::Modify, $inherit, $propagation, $allow)))
Set-Acl -LiteralPath $stagingPath -AclObject $stagingAcl

# Tjänstekonfigurationen kan läsas av kontrollpanelen; övriga data förblir skyddade.
$configAcl = New-Object System.Security.AccessControl.FileSecurity
$configAcl.SetAccessRuleProtection($true, $false)
foreach ($identitySid in @($systemSid, $administratorsSid)) {
    $configAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($identitySid, [System.Security.AccessControl.FileSystemRights]::FullControl, $allow)))
}
$configAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($usersSid, [System.Security.AccessControl.FileSystemRights]::Modify, $allow)))
$configAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($currentUserSid, [System.Security.AccessControl.FileSystemRights]::Modify, $allow)))
Set-Acl -LiteralPath $configPath -AclObject $configAcl

Write-Step "Konfigurerar WinSW-tjänsten"
$xml = @"
<service>
  <id>$serviceName</id>
  <name>Pulstavlan Server</name>
  <description>Pulstavlans webbserver. Startas automatiskt med Windows.</description>
  <executable>%BASE%\..\..\Pulstavlan.exe</executable>
  <startarguments>"%BASE%\..\app.asar\electron\service-host.cjs"</startarguments>
  <stoparguments>"%BASE%\..\app.asar\electron\service-host.cjs" --stop</stoparguments>
  <stoptimeout>30sec</stoptimeout>
  <workingdirectory>%BASE%\..\..</workingdirectory>
  <serviceaccount>
    <user>LocalSystem</user>
  </serviceaccount>
  <env name="ELECTRON_RUN_AS_NODE" value="1" />
  <env name="PULSTAVLA_DATA_DIR" value="$DataDir" />
  <startmode>Automatic</startmode>
  <delayedAutoStart>true</delayedAutoStart>
  <onfailure action="restart" delay="10 sec" />
  <logpath>$DataDir\logs\service-wrapper</logpath>
  <log mode="roll" />
</service>
"@
Set-Content -LiteralPath $serviceXml -Value $xml -Encoding UTF8

$existing = Get-Service -Name $serviceName -ErrorAction SilentlyContinue
if ($existing) {
    if ($existing.Status -ne "Stopped") {
        Stop-Service -Name $serviceName -Force
        (Get-Service -Name $serviceName).WaitForStatus("Stopped", [TimeSpan]::FromSeconds(45))
    }
    & $serviceExe uninstall
    if ($LASTEXITCODE -ne 0) { throw "Den tidigare Pulstavlan-tjänsten kunde inte avinstalleras (kod $LASTEXITCODE)." }
}
& $serviceExe install
if ($LASTEXITCODE -ne 0) { throw "Pulstavlan-tjänsten kunde inte registreras (kod $LASTEXITCODE)." }

Write-Step "Installerar daglig backupkörning"
$actionArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $backupScript + '" -DataDir "' + $DataDir + '" -ServiceName "' + $serviceName + '"'
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $actionArgs
$trigger = New-ScheduledTaskTrigger -Daily -At 3:00AM
$principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Hours 6)
Register-ScheduledTask -TaskName $backupTaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null

Write-Step "Startar Pulstavlan Server"
$readyLog = Join-Path $DataDir "logs\service.log"
if (Test-Path -LiteralPath $readyLog) {
    $oldLogPath = Join-Path $DataDir ("logs\service-previous-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".log")
    Move-Item -LiteralPath $readyLog -Destination $oldLogPath
}
Start-Service -Name $serviceName
(Get-Service -Name $serviceName).WaitForStatus("Running", [TimeSpan]::FromSeconds(45))

$ready = $false
for ($attempt = 0; $attempt -lt 60; $attempt++) {
    if (Test-Path -LiteralPath $readyLog) {
        # Node skriver service.log som UTF-8 utan BOM. Windows PowerShell 5.1
        # tolkar annars Get-Content som ANSI och gör om "är" till "Ã¤r".
        $logText = [System.IO.File]::ReadAllText($readyLog, [System.Text.Encoding]::UTF8)
        if ($logText -match "Pulstavlan är redo") { $ready = $true; break }
    }
    $currentService = Get-Service -Name $serviceName
    if ($currentService.Status -ne "Running") { throw "Pulstavlan-tjänsten avslutades under uppstart." }
    Start-Sleep -Seconds 1
}
if (-not $ready) { throw "Pulstavlan startade som Windows-tjänst men webbservern blev inte redo inom 60 sekunder. Se $readyLog." }

$adminPasswordFile = Join-Path $DataDir "initial-admin-password.txt"
if (Test-Path -LiteralPath $adminPasswordFile) {
    $passwordAcl = Get-Acl -LiteralPath $adminPasswordFile
    # Kontrollpanelen kan köras som en standardanvändare som inte är samma
    # konto som användes för UAC-installationen. Ge därför läsrätt endast
    # till den separata engångsfilen, aldrig till databasmappen.
    $passwordAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($usersSid, [System.Security.AccessControl.FileSystemRights]::Read, [System.Security.AccessControl.AccessControlType]::Allow)))
    $passwordAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($currentUserSid, [System.Security.AccessControl.FileSystemRights]::Read, [System.Security.AccessControl.AccessControlType]::Allow)))
    Set-Acl -LiteralPath $adminPasswordFile -AclObject $passwordAcl
}

Write-Host ""
Write-Host "Pulstavlan Server är installerad och startad." -ForegroundColor Green
Write-Host "Tjänst: $serviceName"
Write-Host "Data: $DataDir"
Write-Host "Inställningar: $configPath"
Write-Host "Backup körs dagligen kl. 03.00 när automaticBackupEnabled är true."
$certificateDir = Join-Path $DataDir "certificates"
$certificate = Join-Path $certificateDir "pulstavla-root.cer"
if (Test-Path -LiteralPath $certificate) {
    $certificateDirAcl = Get-Acl -LiteralPath $certificateDir
    $certificateDirAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($usersSid, [System.Security.AccessControl.FileSystemRights]::ReadAndExecute, [System.Security.AccessControl.InheritanceFlags]::None, [System.Security.AccessControl.PropagationFlags]::None, $allow)))
    Set-Acl -LiteralPath $certificateDir -AclObject $certificateDirAcl
    $certificateAcl = Get-Acl -LiteralPath $certificate
    $certificateAcl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($usersSid, [System.Security.AccessControl.FileSystemRights]::Read, $allow)))
    Set-Acl -LiteralPath $certificate -AclObject $certificateAcl
}
Write-Host "Om en ny administratör skapades finns lösenordet i: $(Join-Path $DataDir 'initial-admin-password.txt')"
Write-Host "Den gamla datakällan har endast kopierats och har inte raderats."
try { Stop-Transcript | Out-Null } catch { }

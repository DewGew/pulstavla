[CmdletBinding()]
param(
    [string]$DataDir = (Join-Path $env:ProgramData "Pulstavlan"),
    [string]$ServiceName = "PulstavlanService"
)
$ErrorActionPreference = "Stop"
$logDir = Join-Path $DataDir "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$logPath = Join-Path $logDir "automatic-backup.log"
function Write-BackupLog([string]$Message) {
    Add-Content -LiteralPath $logPath -Value "[$(Get-Date -Format o)] $Message" -Encoding UTF8
}

$wasRunning = $false
$archivePath = $null
try {
    $configPath = Join-Path $DataDir "service-config.json"
    if (-not (Test-Path -LiteralPath $configPath)) { throw "service-config.json saknas." }
    $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    if ($config.automaticBackupEnabled -ne $true) {
        Write-BackupLog "Schemalagd backup är inaktiverad. Ingen åtgärd."
        exit 0
    }

    $backupDir = [string]$config.backupDirectory
    if ([string]::IsNullOrWhiteSpace($backupDir)) { throw "Ingen backupmapp har angetts." }
    $backupDir = [IO.Path]::GetFullPath($backupDir)
    $dataRoot = [IO.Path]::GetFullPath($DataDir).TrimEnd('\')
    $dataFull = $dataRoot + '\'
    if ($backupDir.Equals($dataRoot, [StringComparison]::OrdinalIgnoreCase) -or
        $backupDir.StartsWith($dataFull, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Backupmappen får inte ligga inuti Pulstavlans datakatalog."
    }
    $dbDir = Join-Path $DataDir "db"
    if (-not (Test-Path -LiteralPath (Join-Path $dbDir "users.db") -PathType Leaf)) {
        throw "Databasen saknas. Backupen avbryts."
    }
    $tar = Get-Command tar.exe -ErrorAction Stop

    $service = Get-Service -Name $ServiceName -ErrorAction Stop
    $wasRunning = $service.Status -eq "Running"
    if ($wasRunning) {
        Write-BackupLog "Stoppar tjänsten för en konsekvent backup."
        Stop-Service -Name $ServiceName -Force
        (Get-Service -Name $ServiceName).WaitForStatus("Stopped", [TimeSpan]::FromSeconds(60))
    }

    New-Item -ItemType Directory -Force -Path $backupDir | Out-Null
    $stamp = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH-mm-ss-fffZ")
    $archivePath = Join-Path $backupDir "pulstavla-auto-backup-$stamp.tar.gz"
    $folders = @("db", "docs", "uploads", "quality-records") | Where-Object { Test-Path -LiteralPath (Join-Path $DataDir $_) }
    if ($folders -notcontains "db") { throw "Databasmappen saknas." }

    $arguments = @("-czf", $archivePath, "-C", $DataDir) + $folders
    & $tar.Source @arguments
    if ($LASTEXITCODE -ne 0) { throw "tar.exe misslyckades med kod $LASTEXITCODE." }
    & $tar.Source "-tzf" $archivePath *> $null
    if ($LASTEXITCODE -ne 0) { throw "Backuparkivet kunde inte verifieras." }

    $hash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
    Set-Content -LiteralPath "$archivePath.sha256" -Value "$hash  $(Split-Path $archivePath -Leaf)" -Encoding ASCII
    Get-ChildItem -LiteralPath $backupDir -Filter "pulstavla-auto-backup-*.tar.gz" -File |
        Where-Object { $_.LastWriteTimeUtc -lt (Get-Date).ToUniversalTime().AddDays(-60) } |
        ForEach-Object {
            Remove-Item -LiteralPath $_.FullName -Force
            Remove-Item -LiteralPath ($_.FullName + ".sha256") -Force -ErrorAction SilentlyContinue
        }

    $status = @{
        lastBackupAt = (Get-Date).ToUniversalTime().ToString("o")
        lastBackupPath = $archivePath
        lastBackupError = $null
    } | ConvertTo-Json
    $statusPath = Join-Path $DataDir "backup-status.json"
    [IO.File]::WriteAllText($statusPath, $status, [Text.UTF8Encoding]::new($false))
    $statusAcl = Get-Acl -LiteralPath $statusPath
    $statusAcl.SetAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule("BUILTIN\Users", "Read", "Allow")))
    Set-Acl -LiteralPath $statusPath -AclObject $statusAcl
    Write-BackupLog "Backup skapad och verifierad: $archivePath"
} catch {
    if ($archivePath -and (Test-Path -LiteralPath $archivePath)) {
        Remove-Item -LiteralPath $archivePath -Force -ErrorAction SilentlyContinue
        Remove-Item -LiteralPath "$archivePath.sha256" -Force -ErrorAction SilentlyContinue
    }
    $previousStatus = @{}
    $previousStatusPath = Join-Path $DataDir "backup-status.json"
    if (Test-Path -LiteralPath $previousStatusPath) {
        try { $previousStatus = Get-Content -LiteralPath $previousStatusPath -Raw | ConvertFrom-Json } catch { }
    }
    $status = @{
        lastBackupAt = $previousStatus.lastBackupAt
        lastBackupPath = $previousStatus.lastBackupPath
        lastBackupError = $_.Exception.Message
    } | ConvertTo-Json
    $statusPath = Join-Path $DataDir "backup-status.json"
    [IO.File]::WriteAllText($statusPath, $status, [Text.UTF8Encoding]::new($false))
    $statusAcl = Get-Acl -LiteralPath $statusPath
    $statusAcl.SetAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule("BUILTIN\Users", "Read", "Allow")))
    Set-Acl -LiteralPath $statusPath -AclObject $statusAcl
    Write-BackupLog "BACKUPFEL: $($_.Exception.Message)"
    throw
} finally {
    if ($wasRunning) {
        try {
            Start-Service -Name $ServiceName
            (Get-Service -Name $ServiceName).WaitForStatus("Running", [TimeSpan]::FromSeconds(60))
            Write-BackupLog "Pulstavlan Server har startats igen."
        } catch {
            Write-BackupLog "ALLVARLIGT FEL: tjänsten kunde inte startas igen: $($_.Exception.Message)"
            throw
        }
    }
}

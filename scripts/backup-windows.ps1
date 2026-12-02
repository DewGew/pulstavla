[CmdletBinding()]
param(
    [string]$DataPath = (Join-Path $env:APPDATA "pulstavla\data"),
    [string]$BackupPath = (Join-Path ([Environment]::GetFolderPath("MyDocuments")) "Pulstavla-backups")
)

$ErrorActionPreference = "Stop"

$requiredDatabaseFiles = @(
    "users.db",
    "presence.db",
    "settings.db",
    "notifications.db",
    "orders.db",
    "productionOrders.db",
    "greenCross.db",
    "activities.db",
    "widgets.db",
    "structuredWidgets.db",
    "drawings.db",
    "matprotokoll.db",
    "measuringTools.db",
    "checklist.db",
    "kpis.db",
    "kpiValues.db"
)

$dataDirectories = @("db", "docs", "uploads", "quality-records")

function Stop-WithMessage {
    param([string]$Message)
    Write-Host ""
    Write-Host $Message -ForegroundColor Red
    Write-Host ""
    Read-Host "Tryck Enter för att avsluta"
    exit 1
}

try {
    Write-Host "Pulstavlan - Windows backup" -ForegroundColor Cyan
    Write-Host "Datakälla: $DataPath"
    Write-Host "Backupmapp: $BackupPath"
    Write-Host ""

    if (-not (Test-Path -LiteralPath $DataPath -PathType Container)) {
        Stop-WithMessage "Datamappen hittades inte. Kontrollera att Pulstavlan är installerad och har startats minst en gång."
    }

    $runningApp = Get-Process -Name "Pulstavlan" -ErrorAction SilentlyContinue
    if ($runningApp) {
        Stop-WithMessage "Pulstavlan verkar fortfarande vara igång. Stäng Pulstavlan helt och kör backup-scriptet igen. Detta behövs för att databaserna ska kopieras i ett konsekvent läge."
    }

    $dbPath = Join-Path $DataPath "db"
    if (-not (Test-Path -LiteralPath $dbPath -PathType Container)) {
        Stop-WithMessage "Databasmappen saknas: $dbPath"
    }

    $missingFiles = @(
        foreach ($file in $requiredDatabaseFiles) {
            if (-not (Test-Path -LiteralPath (Join-Path $dbPath $file) -PathType Leaf)) {
                $file
            }
        }
    )

    if ($missingFiles.Count -gt 0) {
        $missingList = $missingFiles -join ([Environment]::NewLine + " - ")
        Stop-WithMessage ("Backupen avbröts. Följande obligatoriska databasfiler saknas:" + [Environment]::NewLine + " - " + $missingList)
    }

    $tarCommand = Get-Command "tar.exe" -ErrorAction SilentlyContinue
    if (-not $tarCommand) {
        Stop-WithMessage "Windows tar.exe hittades inte. Använd en uppdaterad Windows 10/11-installation."
    }

    New-Item -ItemType Directory -Path $BackupPath -Force | Out-Null

    $timestamp = Get-Date -Format "yyyy-MM-dd_HH-mm-ss"
    $archiveName = "pulstavla-backup-$timestamp.tar.gz"
    $archivePath = Join-Path $BackupPath $archiveName
    $checksumPath = "$archivePath.sha256"
    $stagePath = Join-Path ([System.IO.Path]::GetTempPath()) ("pulstavla-backup-" + [guid]::NewGuid().ToString("N"))

    New-Item -ItemType Directory -Path $stagePath -Force | Out-Null

    try {
        foreach ($directory in $dataDirectories) {
            $target = Join-Path $stagePath $directory
            New-Item -ItemType Directory -Path $target -Force | Out-Null

            $source = Join-Path $DataPath $directory
            if (Test-Path -LiteralPath $source -PathType Container) {
                Get-ChildItem -LiteralPath $source -Force | Copy-Item -Destination $target -Recurse -Force
            }
        }

        $stagedDbPath = Join-Path $stagePath "db"
        foreach ($file in $requiredDatabaseFiles) {
            $filePath = Join-Path $stagedDbPath $file
            if (-not (Test-Path -LiteralPath $filePath -PathType Leaf)) {
                throw "Databasfilen saknas i backupunderlaget: $file"
            }
        }

        Push-Location $stagePath
        try {
            & $tarCommand.Source -czf $archivePath @dataDirectories 2>&1 | ForEach-Object { Write-Host $_ }
            if ($LASTEXITCODE -ne 0) {
                throw "tar.exe kunde inte skapa backupfilen (exitkod $LASTEXITCODE)."
            }
        }
        finally {
            Pop-Location
        }

        if (-not (Test-Path -LiteralPath $archivePath -PathType Leaf) -or (Get-Item -LiteralPath $archivePath).Length -le 0) {
            throw "Backupfilen skapades inte korrekt."
        }

        & $tarCommand.Source -tzf $archivePath | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "Backupfilen kunde inte verifieras efter skapandet."
        }

        $hash = (Get-FileHash -LiteralPath $archivePath -Algorithm SHA256).Hash.ToLowerInvariant()
        Set-Content -LiteralPath $checksumPath -Value "$hash  $archiveName" -Encoding ASCII

        $sizeMb = [math]::Round((Get-Item -LiteralPath $archivePath).Length / 1MB, 2)
        Write-Host ""
        Write-Host "Backupen är klar och verifierad." -ForegroundColor Green
        Write-Host "Fil: $archivePath"
        Write-Host "Storlek: $sizeMb MB"
        Write-Host "SHA-256: $checksumPath"
        Write-Host ""
        Write-Host "Förvara både .tar.gz-filen och .sha256-filen på en säker plats."
        Read-Host "Tryck Enter för att avsluta"
    }
    finally {
        if (Test-Path -LiteralPath $stagePath) {
            Remove-Item -LiteralPath $stagePath -Recurse -Force
        }
    }
}
catch {
    Stop-WithMessage ("Backupen misslyckades: " + $_.Exception.Message)
}

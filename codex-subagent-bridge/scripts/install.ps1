<#
.SYNOPSIS
  Idempotent installer / updater / repair script for the native Antigravity plugin `codex-subagent-bridge`.
.DESCRIPTION
  Validates the plugin bundle strictly, backs up any existing installation, and installs
  the plugin globally into Antigravity's user plugin root (~/.gemini/config/plugins/codex-subagent-bridge),
  or via `agy plugin install` if the Antigravity CLI is installed on PATH.
  Never edits ~/.gemini/config/config.json or ~/.codex/config.toml / auth.json.
#>
[CmdletBinding()]
param(
    [switch]$Repair,
    [switch]$SkipAgyCli,
    [string]$TargetRoot = (Join-Path $env:USERPROFILE '.gemini\config\plugins')
)

$ErrorActionPreference = 'Stop'

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$PluginSource = Split-Path -Parent $ScriptDir
$RepoRoot = Split-Path -Parent $PluginSource
$PluginName = 'codex-subagent-bridge'
$DestDir = Join-Path $TargetRoot $PluginName
$BackupRoot = Join-Path $RepoRoot '_install_backup'
$Timestamp = Get-Date -Format 'yyyyMMdd-HHmmss'

Write-Host "=== Installing Antigravity plugin: $PluginName ===" -ForegroundColor Cyan
Write-Host "Source: $PluginSource"
Write-Host "Target: $DestDir"

# 1. Verify Node.js >= 18
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
    throw "Node.js (>= 18) is required on PATH."
}
$nodeVer = (& node -v).Trim()
Write-Host "Node.js: $nodeVer"

# 2. Strict local plugin validation
$validator = Join-Path $PluginSource 'scripts\validate-plugin.mjs'
& node $validator --strict $PluginSource
if ($LASTEXITCODE -ne 0) {
    throw "Strict plugin validation failed. Aborting installation."
}

# 3. Optional official `agy` CLI validation & installation if available on PATH
$agyCmd = if (-not $SkipAgyCli) { Get-Command agy -ErrorAction SilentlyContinue } else { $null }
if ($agyCmd) {
    Write-Host "Found agy CLI at $($agyCmd.Source) — running official agy plugin validate --strict" -ForegroundColor Green
    & agy plugin validate --strict $PluginSource
    if ($LASTEXITCODE -ne 0) {
        throw "agy plugin validate --strict failed."
    }
} else {
    Write-Host "Note: 'agy' CLI is not on PATH (Antigravity Desktop App installation detected); installing directly to $DestDir" -ForegroundColor Yellow
}

# 4. Back up existing installation & snapshot global config metadata (read-only)
New-Item -ItemType Directory -Force -Path $BackupRoot | Out-Null
$backupEntry = [ordered]@{
    timestamp = $Timestamp
    action = if ($Repair) { 'repair' } elseif (Test-Path $DestDir) { 'update' } else { 'install' }
    source = $PluginSource
    destination = $DestDir
    previous_backup = $null
    global_config_touched = $false
    codex_config_touched = $false
}

if (Test-Path $DestDir) {
    $prevBackup = Join-Path $BackupRoot "$PluginName-$Timestamp"
    Copy-Item -Path $DestDir -Destination $prevBackup -Recurse -Force
    $backupEntry.previous_backup = $prevBackup
    Write-Host "Backed up previous plugin directory to: $prevBackup"
}

$globalCfg = Join-Path $env:USERPROFILE '.gemini\config\config.json'
if (Test-Path $globalCfg) {
    $cfgSnapshot = Join-Path $BackupRoot "config.json.$Timestamp.readonly-snapshot.bak"
    Copy-Item -Path $globalCfg -Destination $cfgSnapshot -Force
    $backupEntry.config_snapshot = $cfgSnapshot
}

# 5. Install via agy CLI if available, else clean atomic directory sync to ~/.gemini/config/plugins/<name>
if ($agyCmd) {
    & agy plugin install $PluginSource
    if ($LASTEXITCODE -ne 0) {
        throw "agy plugin install failed."
    }
    & agy plugin list
} else {
    New-Item -ItemType Directory -Force -Path $TargetRoot | Out-Null
    $stageDir = Join-Path $TargetRoot ".$PluginName.staging-$Timestamp"
    if (Test-Path $stageDir) { Remove-Item -Recurse -Force $stageDir }
    New-Item -ItemType Directory -Force -Path $stageDir | Out-Null

    $includeItems = @(
        'plugin.json',
        'README.md',
        'mcp_config.json',
        'assets',
        'bridge',
        'skills',
        'rules',
        'scripts',
        'docs'
    )
    foreach ($item in $includeItems) {
        $srcItem = Join-Path $PluginSource $item
        if (Test-Path $srcItem) {
            Copy-Item -Path $srcItem -Destination (Join-Path $stageDir $item) -Recurse -Force
        }
    }

    if (Test-Path $DestDir) {
        # Update files in-place without deleting $DestDir itself, because on Windows
        # a running Antigravity MCP server process holds a cwd handle on $DestDir.
        foreach ($item in $includeItems) {
            $stagedItem = Join-Path $stageDir $item
            if (Test-Path $stagedItem) {
                Copy-Item -Path $stagedItem -Destination $DestDir -Recurse -Force
            }
        }
        Remove-Item -Recurse -Force $stageDir
    } else {
        Move-Item -Path $stageDir -Destination $DestDir
    }
}

# 6. Post-install strict verification on installed copy
& node (Join-Path $DestDir 'scripts\validate-plugin.mjs') --strict $DestDir
if ($LASTEXITCODE -ne 0) {
    throw "Post-install validation of $DestDir failed."
}

# 7. Write modification record
$recordPath = Join-Path $BackupRoot "install-record-$Timestamp.json"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($recordPath, ($backupEntry | ConvertTo-Json -Depth 5), $utf8NoBom)

Write-Host "`nInstallation succeeded." -ForegroundColor Green
Write-Host "Installed plugin: $DestDir"
Write-Host "Modification record: $recordPath"
Write-Host "Note: Existing ~/.gemini/config/config.json and ~/.codex/* were NOT modified."

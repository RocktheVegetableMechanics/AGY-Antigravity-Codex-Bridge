<#
.SYNOPSIS
  Safe uninstaller for the native Antigravity plugin `codex-subagent-bridge`.
.DESCRIPTION
  Backs up and removes ~/.gemini/config/plugins/codex-subagent-bridge.
  Preserves runtime task data by default unless -PurgeData is specified.
  Never edits ~/.gemini/config/config.json or ~/.codex/*.
#>
[CmdletBinding()]
param(
    [switch]$PurgeData,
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

Write-Host "=== Uninstalling Antigravity plugin: $PluginName ===" -ForegroundColor Cyan

New-Item -ItemType Directory -Force -Path $BackupRoot | Out-Null
$record = [ordered]@{
    timestamp = $Timestamp
    action = 'uninstall'
    destination = $DestDir
    backup = $null
    purged_data = [bool]$PurgeData
}

if (Test-Path $DestDir) {
    $backupDir = Join-Path $BackupRoot "$PluginName-uninstall-$Timestamp"
    Copy-Item -Path $DestDir -Destination $backupDir -Recurse -Force
    Remove-Item -Recurse -Force $DestDir
    $record.backup = $backupDir
    Write-Host "Removed $DestDir (backup saved to $backupDir)" -ForegroundColor Green
} else {
    Write-Host "Plugin directory not found at $DestDir (already uninstalled)." -ForegroundColor Yellow
}

if ($PurgeData) {
    $dataDirs = @(
        (Join-Path $env:USERPROFILE ".gemini\antigravity\plugin_data\$PluginName"),
        (Join-Path $env:LOCALAPPDATA $PluginName)
    )
    foreach ($d in $dataDirs) {
        if (Test-Path $d) {
            Remove-Item -Recurse -Force $d
            Write-Host "Purged runtime data directory: $d"
        }
    }
} else {
    Write-Host "Runtime task logs and registry preserved. Re-run with -PurgeData to delete them."
}

$recordPath = Join-Path $BackupRoot "uninstall-record-$Timestamp.json"
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($recordPath, ($record | ConvertTo-Json -Depth 5), $utf8NoBom)
Write-Host "Record written: $recordPath"

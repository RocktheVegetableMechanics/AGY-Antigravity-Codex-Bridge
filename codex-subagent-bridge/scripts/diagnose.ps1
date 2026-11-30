<#
.SYNOPSIS
  Zero-quota diagnostic check for `codex-subagent-bridge` and Antigravity discovery.
#>
[CmdletBinding()]
param(
    [string]$InstalledDir = (Join-Path $env:USERPROFILE '.gemini\config\plugins\codex-subagent-bridge')
)

$ErrorActionPreference = 'Continue'

Write-Host "=== Codex Subagent Bridge Diagnostics ===" -ForegroundColor Cyan
Write-Host "Node:  $(node -v 2>&1)"
Write-Host "Codex: $(codex --version 2>&1)"
Write-Host "Auth:  $(codex login status 2>&1)"

if (Test-Path $InstalledDir) {
    Write-Host "`n--- Strict Plugin Validation ($InstalledDir) ---" -ForegroundColor Cyan
    & node (Join-Path $InstalledDir 'scripts\validate-plugin.mjs') --strict $InstalledDir
} else {
    Write-Host "`nWARNING: Installed plugin directory not found at $InstalledDir" -ForegroundColor Yellow
}

if ($env:ANTIGRAVITY_LS_ADDRESS -and $env:ANTIGRAVITY_CSRF_TOKEN) {
    Write-Host "`n--- Antigravity Language Server Discovery ---" -ForegroundColor Cyan
    try {
        $headers = @{
            'x-codeium-csrf-token' = $env:ANTIGRAVITY_CSRF_TOKEN
            'Content-Type' = 'application/json'
        }
        $resp = Invoke-RestMethod -Uri "http://$($env:ANTIGRAVITY_LS_ADDRESS)/exa.language_server_pb.LanguageServerService/GetAllPlugins" -Method Post -Headers $headers -Body '{}'
        $plugin = $resp.plugins | Where-Object { $_.name -eq 'codex-subagent-bridge' }
        if ($plugin) {
            [PSCustomObject]@{
                name = $plugin.name
                dir = ($plugin.path -split '[\\/]')[-1]
                disabled = [bool]$plugin.disabled
                isGlobal = [bool]$plugin.isGlobal
                skills = ($plugin.skills | ForEach-Object { $_.name }) -join ', '
                rules = ($plugin.rules | ForEach-Object { Split-Path -Leaf $_.absolutePath }) -join ', '
                mcp = ($plugin.mcpServers | ForEach-Object { if ($_.serverName) { $_.serverName } else { $_.name } }) -join ', '
            } | Format-List
        } else {
            Write-Host "Plugin 'codex-subagent-bridge' not yet listed by GetAllPlugins." -ForegroundColor Yellow
        }
    } catch {
        Write-Host "Could not query Antigravity LS: $($_.Exception.Message)" -ForegroundColor Yellow
    }
}

$serverPath = if (Test-Path (Join-Path $InstalledDir 'bridge\server.js')) {
    Join-Path $InstalledDir 'bridge\server.js'
} else {
    Join-Path (Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)) 'bridge\server.js'
}

Write-Host "`n--- MCP Stdio Smoke Probe (initialize + codex_check) ---" -ForegroundColor Cyan
$probeJs = @'
const cp = require('child_process');
const child = cp.spawn(process.execPath, [process.argv[1]], { stdio: ['pipe', 'pipe', 'pipe'] });
child.stderr.on('data', () => {});
let buf = '';
const responses = [];
child.stdout.on('data', d => {
  buf += d.toString('utf8');
  let idx;
  while ((idx = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (line) responses.push(JSON.parse(line));
    if (responses.length >= 2) {
      const check = JSON.parse(responses[1].result.content[0].text);
      console.log(JSON.stringify({ ok: check.ok, auth: check.auth, codex_version: check.codex.version, catalog: check.catalog, tasks: check.tasks }, null, 2));
      child.kill();
      process.exit(check.ok ? 0 : 1);
    }
  }
});
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', clientInfo: { name: 'diagnose', version: '1.0' }, capabilities: {} } }) + '\n');
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'codex_check', arguments: {} } }) + '\n');
setTimeout(() => { console.error('MCP probe timed out'); child.kill(); process.exit(2); }, 15000);
'@
& node --input-type=commonjs -e $probeJs -- $serverPath

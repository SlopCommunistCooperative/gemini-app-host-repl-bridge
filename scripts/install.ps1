#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$ScriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RepoDir = (Resolve-Path (Join-Path $ScriptDir "..")).Path
$StateDir = if ($env:HOST_REPL_DIR) { $env:HOST_REPL_DIR } else { Join-Path $env:USERPROFILE ".local\share\host-repl-mcp" }
$AppDir = Join-Path $StateDir "app"
$Port = if ($env:HOST_REPL_PORT) { $env:HOST_REPL_PORT } else { "18766" }
$TaskName = "HostReplMcp"

function Find-Node {
    if ($env:HOST_REPL_NODE_BIN -and (Test-Path $env:HOST_REPL_NODE_BIN)) {
        return $env:HOST_REPL_NODE_BIN
    }
    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

$NodeBin = Find-Node
if (-not $NodeBin) {
    Write-Error "Node.js (>= 22) not found. Install Node.js 22+ or set HOST_REPL_NODE_BIN."
    exit 1
}

$NodeMajor = [int](& $NodeBin -p "process.versions.node.split('.')[0]")
$NodeVersion = (& $NodeBin -v).Trim()
if ($NodeMajor -lt 22) {
    Write-Error "Node.js >= 22 is required (found $NodeVersion at $NodeBin)."
    exit 1
}

function Find-PkgManager {
    foreach ($pm in @("pnpm", "npm", "bun")) {
        $cmd = Get-Command $pm -ErrorAction SilentlyContinue
        if ($cmd) { return $pm }
    }
    return $null
}

$PkgManager = Find-PkgManager
if (-not $PkgManager) {
    Write-Error "No package manager found (tried pnpm, npm, bun)."
    exit 1
}

Write-Host "==> Using Node: $NodeBin ($NodeVersion)"
Write-Host "==> Using package manager: $PkgManager"
Write-Host "==> Building TypeScript project..."

Push-Location $RepoDir
try {
    if ($PkgManager -eq "pnpm") {
        & pnpm install
        if ($LASTEXITCODE -ne 0 -and -not (Test-Path (Join-Path $RepoDir "node_modules"))) {
            throw "pnpm install failed"
        }
        & (Join-Path $RepoDir "node_modules\.bin\tsc.cmd") -p tsconfig.json
        if ($LASTEXITCODE -ne 0) { throw "tsc build failed" }
    } elseif ($PkgManager -eq "bun") {
        & bun install
        if ($LASTEXITCODE -ne 0) { throw "bun install failed" }
        & bun run build
        if ($LASTEXITCODE -ne 0) { throw "bun run build failed" }
    } else {
        & npm install
        if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
        & npm run build
        if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
    }
} finally {
    Pop-Location
}

New-Item -ItemType Directory -Force -Path $AppDir | Out-Null

# Generate per-machine loopback Bearer token
$TokenFile = Join-Path $StateDir "token"
if (-not (Test-Path $TokenFile)) {
    $Token = (& $NodeBin -e "process.stdout.write(require('crypto').randomBytes(32).toString('hex'))").Trim()
    [System.IO.File]::WriteAllText($TokenFile, $Token, [System.Text.Encoding]::ASCII)
}

# Install built dist/ and production dependencies into $AppDir
$AppDist = Join-Path $AppDir "dist"
if (Test-Path $AppDist) { Remove-Item -Recurse -Force $AppDist }
Copy-Item -Recurse -Force (Join-Path $RepoDir "dist") $AppDist
Copy-Item -Force (Join-Path $RepoDir "package.json") (Join-Path $AppDir "package.json")
if (Test-Path (Join-Path $RepoDir "package-lock.json")) {
    Copy-Item -Force (Join-Path $RepoDir "package-lock.json") (Join-Path $AppDir "package-lock.json")
}

Push-Location $AppDir
try {
    if ($PkgManager -eq "pnpm") {
        & pnpm install --prod
        if ($LASTEXITCODE -ne 0) { throw "pnpm install --prod failed" }
    } elseif ($PkgManager -eq "bun") {
        & bun install --production
        if ($LASTEXITCODE -ne 0) { throw "bun install --production failed" }
    } else {
        & npm ci --omit=dev
        if ($LASTEXITCODE -ne 0) {
            & npm install --omit=dev
            if ($LASTEXITCODE -ne 0) { throw "npm install --omit=dev failed" }
        }
    }
} finally {
    Pop-Location
}

# Create bridge.cmd wrapper for MCP clients
$BridgeCmd = Join-Path $StateDir "bridge.cmd"
$BridgeJs = Join-Path $AppDir "dist\cli\bridge.js"
$BridgeContent = @"
@echo off
set "HOST_REPL_DIR=$StateDir"
set "HOST_REPL_PORT=$Port"
"$NodeBin" "$BridgeJs" %*
"@
[System.IO.File]::WriteAllText($BridgeCmd, $BridgeContent, [System.Text.Encoding]::ASCII)

# Create server runner script for Scheduled Task
$ServerRunner = Join-Path $StateDir "run-server.ps1"
$ServerJs = Join-Path $AppDir "dist\cli\server.js"
$LogFile = Join-Path $StateDir "server.log"
$RunnerContent = @"
`$env:HOST_REPL_DIR = '$($StateDir.Replace("'", "''"))'
`$env:HOST_REPL_PORT = '$Port'
& '$($NodeBin.Replace("'", "''"))' '$($ServerJs.Replace("'", "''"))' *>> '$($LogFile.Replace("'", "''"))'
"@
[System.IO.File]::WriteAllText($ServerRunner, $RunnerContent, [System.Text.Encoding]::UTF8)

# Register and start Windows Scheduled Task
Write-Host "==> Registering Scheduled Task '$TaskName'..."
$Existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($Existing) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}
Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | ForEach-Object {
    Stop-Process -Id $_.OwningProcess -Force -ErrorAction SilentlyContinue
}

$Action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$ServerRunner`""
$Trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$Settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 0) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
Register-ScheduledTask -TaskName $TaskName -Action $Action -Trigger $Trigger -Settings $Settings -Description "Host REPL Bridge loopback MCP server" | Out-Null
Start-ScheduledTask -TaskName $TaskName

Start-Sleep -Seconds 2

Write-Host "==> Checking health endpoint..."
$Health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 5
Write-Host ($Health | ConvertTo-Json -Compress)

Write-Host "==> Running end-to-end MCP bridge self-test..."
$SelfTestReq = @(
    '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"install-test","version":"1.0"}}}'
    '{"jsonrpc":"2.0","method":"notifications/initialized"}'
    '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
    '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"shell_exec","arguments":{"command":"echo hello-from-unsandboxed-host"}}}'
    '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"js_eval","arguments":{"session_id":"install-selftest","code":"await Promise.resolve(6 * 7)"}}}'
)
$Lines = $SelfTestReq | & $BridgeCmd
if ($LASTEXITCODE -ne 0) { throw "Self-test failed (bridge exited with $LASTEXITCODE)" }

$GotShell = $false
$GotJs = $false
foreach ($Line in $Lines) {
    if ([string]::IsNullOrWhiteSpace($Line)) { continue }
    $Msg = $Line | ConvertFrom-Json
    if ($Msg.error) { throw "RPC ERROR: $($Msg.error | ConvertTo-Json -Compress)" }
    if ($Msg.id -eq 1) { Write-Host "INIT OK: $($Msg.result.serverInfo.name) $($Msg.result.serverInfo.version)" }
    if ($Msg.id -eq 2) { Write-Host "TOOLS: $(($Msg.result.tools | ForEach-Object { $_.name }) -join ', ')" }
    if ($Msg.id -eq 3) {
        if ($Msg.result.isError) { throw "SHELL ERROR: $($Msg.result.content[0].text)" }
        $ShellRes = $Msg.result.content[0].text | ConvertFrom-Json
        Write-Host "SHELL OK: $($ShellRes.stdout.Trim())"
        $GotShell = $true
    }
    if ($Msg.id -eq 4) {
        if ($Msg.result.isError) { throw "JS REPL ERROR: $($Msg.result.content[0].text)" }
        $JsRes = $Msg.result.content[0].text | ConvertFrom-Json
        Write-Host "JS REPL OK: $($JsRes.result)"
        $GotJs = $true
    }
}
if (-not ($GotShell -and $GotJs)) {
    throw "Self-test incomplete (GotShell=$GotShell, GotJs=$GotJs)"
}

Write-Host ""
Write-Host "============================================================"
Write-Host "Installation complete!"
Write-Host "MCP client configuration (bridge mode):"
Write-Host "  Command : $BridgeCmd"
Write-Host "Direct stdio mode (for unsandboxed clients):"
Write-Host "  Command : $NodeBin"
Write-Host "  Args    : $ServerJs --stdio"
Write-Host "Health URL: http://127.0.0.1:$Port/health"
Write-Host "============================================================"

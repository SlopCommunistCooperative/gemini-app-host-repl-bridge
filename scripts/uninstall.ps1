#Requires -Version 5.1
$ErrorActionPreference = "Stop"

$StateDir = if ($env:HOST_REPL_DIR) { $env:HOST_REPL_DIR } else { Join-Path $env:USERPROFILE ".local\share\host-repl-mcp" }
$TaskName = "HostReplMcp"

Write-Host "==> Stopping and removing Scheduled Task '$TaskName'..."
$Existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($Existing) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
}
Get-CimInstance Win32_Process -Filter "Name like 'node%'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -like "*host-repl-mcp*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

if (Test-Path $StateDir) {
    Write-Host "==> Removing $StateDir..."
    Remove-Item -Recurse -Force $StateDir
}

Write-Host "Done. Remember to remove 'host-repl' from your MCP client configuration if you no longer need it."

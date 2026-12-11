#requires -Version 7.0
Write-Host "Starting Dual-Agent Studio..." -ForegroundColor Cyan

foreach ($varName in @('PORT', 'STUDIO_DATA_DIR', 'STUDIO_PROFILES_DIR', 'STUDIO_INSTANCES_DIR', 'STUDIO_INSTANCE_NAME')) {
    Remove-Item -LiteralPath "Env:$varName" -ErrorAction SilentlyContinue
}

if ([string]::IsNullOrWhiteSpace($env:http_proxy)) { $env:http_proxy = "http://127.0.0.1:10809" }
if ([string]::IsNullOrWhiteSpace($env:https_proxy)) { $env:https_proxy = "http://127.0.0.1:10809" }
Write-Host "Proxy configured: $env:http_proxy" -ForegroundColor Gray

# Do not silently kill an already-running primary instance on port 3700
$existing = Get-NetTCPConnection -LocalPort 3700 -State Listen -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "Dual-Agent Studio primary instance is already running at http://localhost:3700" -ForegroundColor Yellow
    Write-Host "Tip: Run .\start-instance.ps1 to launch a parallel secondary instance, or .\restart.ps1 to force restart." -ForegroundColor Gray
    Start-Process "http://localhost:3700"
    exit 0
}

Start-Process "http://localhost:3700"
node --watch (Join-Path $PSScriptRoot "server.js")
if ($LASTEXITCODE -ne 0) {
    exit $LASTEXITCODE
}

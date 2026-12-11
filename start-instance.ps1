#requires -Version 7.0
param(
    [int]$Port = 0,
    [string]$Name = "",
    [switch]$Watch,
    [switch]$NoBrowser
)

function Test-SingleHostPortFree {
    param(
        [System.Net.IPAddress]$Address,
        [int]$CandidatePort
    )
    $listener = $null
    try {
        $listener = [System.Net.Sockets.TcpListener]::new($Address, $CandidatePort)
        $listener.Start()
        return $true
    } catch [System.Net.Sockets.SocketException] {
        if ($Address.Equals([System.Net.IPAddress]::IPv6Loopback) -and $_.Exception.SocketErrorCode -in @('AddressFamilyNotSupported', 'AddressNotAvailable', 'ProtocolNotSupported')) {
            return $true
        }
        return $false
    } catch {
        return $false
    } finally {
        if ($null -ne $listener) {
            try { $listener.Stop() } catch {}
        }
    }
}

function Test-PortFree {
    param([int]$CandidatePort)
    if (-not (Test-SingleHostPortFree -Address ([System.Net.IPAddress]::Loopback) -CandidatePort $CandidatePort)) {
        return $false
    }
    return (Test-SingleHostPortFree -Address ([System.Net.IPAddress]::IPv6Loopback) -CandidatePort $CandidatePort)
}

function Get-LiveSlotMeta {
    param([string]$SlotDir)
    $metaFile = Join-Path $SlotDir "server.pid.json"
    if (-not (Test-Path -LiteralPath $metaFile)) { return $null }
    try {
        $meta = Get-Content -LiteralPath $metaFile -Raw -Encoding utf8 | ConvertFrom-Json
        if (-not $meta -or -not $meta.pid) { return $null }
        $proc = Get-Process -Id ([int]$meta.pid) -ErrorAction SilentlyContinue
        if (-not $proc) { return $null }
        if ($meta.processStartedAt) {
            try {
                $expected = if ($meta.processStartedAt -is [DateTime]) {
                    [DateTimeOffset]$meta.processStartedAt
                } else {
                    [DateTimeOffset]::Parse([string]$meta.processStartedAt)
                }
                $actual = [DateTimeOffset]$proc.StartTime
                if ([Math]::Abs(($actual - $expected).TotalSeconds) -gt 15) { return $null }
            } catch {}
        }
        return $meta
    } catch {
        return $null
    }
}

if ([string]::IsNullOrWhiteSpace($env:http_proxy)) { $env:http_proxy = "http://127.0.0.1:10809" }
if ([string]::IsNullOrWhiteSpace($env:https_proxy)) { $env:https_proxy = "http://127.0.0.1:10809" }

$trimmedName = $Name.Trim()
if (-not [string]::IsNullOrWhiteSpace($trimmedName) -and $trimmedName -notmatch '^[a-zA-Z0-9_-]{1,48}$') {
    Write-Host "Invalid instance name '$trimmedName'. Use 1-48 letters, digits, '-' or '_'." -ForegroundColor Red
    exit 1
}

$instancesRoot = Join-Path $PSScriptRoot ".studio-instances"

if ($Port -gt 0) {
    if ($Port -lt 1024 -or $Port -gt 65535) {
        Write-Host "Invalid port: $Port (must be 1024-65535)." -ForegroundColor Red
        exit 1
    }
    if (-not (Test-PortFree -CandidatePort $Port)) {
        Write-Host "Port $Port is already in use. Pick another port or omit -Port to auto-select." -ForegroundColor Red
        exit 1
    }
} else {
    $found = 0
    for ($candidate = 3701; $candidate -le 3799; $candidate++) {
        if ([string]::IsNullOrWhiteSpace($trimmedName)) {
            $candidateDir = Join-Path $instancesRoot "$candidate"
            if ($null -ne (Get-LiveSlotMeta -SlotDir $candidateDir)) {
                continue
            }
        }
        if (Test-PortFree -CandidatePort $candidate) {
            $found = $candidate
            break
        }
    }
    if ($found -eq 0) {
        Write-Host "No available port found in 3701-3799." -ForegroundColor Red
        exit 1
    }
    $Port = $found
}

$slot = if (-not [string]::IsNullOrWhiteSpace($trimmedName)) { $trimmedName } else { "$Port" }
$dataDir = Join-Path $instancesRoot $slot
$existingOwner = Get-LiveSlotMeta -SlotDir $dataDir
if ($null -ne $existingOwner) {
    $ownerUrl = if ($existingOwner.url) { $existingOwner.url } else { "http://localhost:$($existingOwner.port)" }
    Write-Host "Instance slot '$slot' is already running at $ownerUrl (PID $($existingOwner.pid))." -ForegroundColor Red
    exit 1
}

$profilesDir = Join-Path $PSScriptRoot ".studio"
$instanceLabel = if (-not [string]::IsNullOrWhiteSpace($trimmedName)) { $trimmedName } else { "副实例 :$Port" }

New-Item -ItemType Directory -Path $dataDir -Force | Out-Null

$managedVars = @('PORT', 'STUDIO_DATA_DIR', 'STUDIO_PROFILES_DIR', 'STUDIO_INSTANCES_DIR', 'STUDIO_INSTANCE_NAME')
$savedEnv = @{}
foreach ($varName in $managedVars) {
    $envPath = "Env:$varName"
    if (Test-Path -LiteralPath $envPath) {
        $savedEnv[$varName] = (Get-Item -LiteralPath $envPath).Value
    } else {
        $savedEnv[$varName] = $null
    }
}

try {
    $env:PORT = "$Port"
    $env:STUDIO_DATA_DIR = $dataDir
    $env:STUDIO_PROFILES_DIR = $profilesDir
    $env:STUDIO_INSTANCES_DIR = $instancesRoot
    $env:STUDIO_INSTANCE_NAME = $instanceLabel

    Write-Host "================================================================" -ForegroundColor Cyan
    Write-Host " Starting Dual-Agent Studio Secondary Instance ($instanceLabel)" -ForegroundColor Cyan
    Write-Host " URL          : http://localhost:$Port" -ForegroundColor Green
    Write-Host " Data Dir     : $dataDir (isolated projects & history)" -ForegroundColor Gray
    Write-Host " Profiles Dir : $profilesDir (shared team-profiles.json)" -ForegroundColor Gray
    Write-Host " Proxy        : $env:http_proxy" -ForegroundColor Gray
    Write-Host "================================================================" -ForegroundColor Cyan

    if (-not $NoBrowser) {
        Start-Process "http://localhost:$Port"
    }

    $serverScript = Join-Path $PSScriptRoot "server.js"
    if ($Watch) {
        node --watch $serverScript
    } else {
        node $serverScript
    }
    $exitCode = $LASTEXITCODE
} finally {
    foreach ($varName in $managedVars) {
        $envPath = "Env:$varName"
        if ($null -eq $savedEnv[$varName]) {
            Remove-Item -LiteralPath $envPath -ErrorAction SilentlyContinue
        } else {
            Set-Item -LiteralPath $envPath -Value $savedEnv[$varName]
        }
    }
}

if ($exitCode -ne 0) {
    exit $exitCode
}

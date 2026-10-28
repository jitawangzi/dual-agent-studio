#requires -Version 7.0
param(
    [Parameter(Mandatory)][ValidateRange(1, [int]::MaxValue)][int]$TargetPid,
    [Parameter(Mandatory)][long]$StartedAfterUnixMs,
    [Parameter(Mandatory)][long]$StartedBeforeUnixMs
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$target = $null
try {
    try { $target = [Diagnostics.Process]::GetProcessById($TargetPid) }
    catch [ArgumentException] { '{"alreadyExited":true}'; exit 0 }
    # Open and retain the OS handle BEFORE taskkill. PID reuse cannot redirect
    # the fallback; all subsequent liveness/kill operations use this instance.
    $null = $target.Handle
    $started = ([DateTimeOffset]$target.StartTime).ToUnixTimeMilliseconds()
    if ($started -lt $StartedAfterUnixMs -or $started -gt $StartedBeforeUnixMs) {
        throw 'PROCESS_TREE_IDENTITY_MISMATCH: Refusing to terminate a reused PID.'
    }
    [Console]::Out.WriteLine('READY')
    if ([Console]::In.ReadLine() -ne 'GO' -or $target.HasExited) {
        '{"alreadyExited":true}'; exit 0
    }
    $taskkillExitCode = $null
    try {
        & taskkill.exe /F /T /PID $TargetPid 2>&1 | Out-Null
        $taskkillExitCode = $LASTEXITCODE
    } catch { $taskkillExitCode = -1 }
    $fallbackUsed = $false
    # One synchronous fallback on the held original handle. No async error/close
    # callbacks can schedule a second fallback or look up the PID again.
    if (-not $target.HasExited) {
        $fallbackUsed = $true
        $target.Kill($true)
    }
    if (-not $target.WaitForExit(5000)) { throw 'PROCESS_TREE_STILL_RUNNING' }
    @{ taskkillExitCode = $taskkillExitCode; fallbackUsed = $fallbackUsed } | ConvertTo-Json -Compress
} finally {
    if ($null -ne $target) { $target.Dispose() }
}

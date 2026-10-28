#requires -Version 7.0
param([Parameter(Mandatory)][string]$RequestPath, [Parameter(Mandatory)][string]$OutputPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Text.UTF8Encoding]::new($false)
. (Join-Path $PSScriptRoot 'orchestrator-lib.ps1')
try {
    $request = Get-Content -LiteralPath $RequestPath -Raw | ConvertFrom-Json -AsHashtable
    $arguments = @{
        Provider = $request['provider']; Prompt = $request['prompt']; WorkspaceRoot = $request['workspaceRoot']
        Model = $request['model']; ReasoningEffort = $request['reasoningEffort']; SessionId = $request['sessionId']
        Role = $request['role']
    }
    if ($request['sessionDirectory']) { $arguments.SessionDirectory = $request['sessionDirectory'] }
    foreach ($field in @('timeoutMs', 'deadlineUnixMs')) {
        if ($request.ContainsKey($field)) {
            $value = $request[$field]
            if ($value -isnot [long] -and $value -isnot [int]) { throw 'INVALID_EXECUTION_TIMEOUT: Expected integer milliseconds.' }
            if ($value -lt 1 -or ($field -eq 'timeoutMs' -and $value -gt 86400000)) { throw 'INVALID_EXECUTION_TIMEOUT' }
            if ($field -eq 'timeoutMs') { $arguments.TimeoutMilliseconds = $value }
            else { $arguments.DeadlineUnixMs = $value }
        }
    }
    if ($request.ContainsKey('requireSessionContinuation')) {
        if ($request['requireSessionContinuation'] -isnot [bool]) { throw 'INVALID_SESSION_CONTINUATION: Expected boolean.' }
        $arguments.RequireSessionContinuation = $request['requireSessionContinuation']
    }
    $answer = Invoke-AgentText @arguments
    [IO.File]::WriteAllText($OutputPath, [string]$answer, [Text.UTF8Encoding]::new($false))
    exit 0
} catch {
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}

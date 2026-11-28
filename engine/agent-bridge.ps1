#requires -Version 7.0
param([Parameter(Mandatory)][string]$RequestPath, [Parameter(Mandatory)][string]$OutputPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Text.UTF8Encoding]::new($false)
. (Join-Path $PSScriptRoot 'orchestrator-lib.ps1')
. (Join-Path $PSScriptRoot 'agy-public-proof.ps1')
try {
    $request = Get-Content -LiteralPath $RequestPath -Raw | ConvertFrom-Json -AsHashtable
    if ($request['provider'] -eq 'codex' -and $request['diagnosticAttemptId']) {
        if ($request.diagnosticAttemptId -notmatch '^[a-f0-9-]{36}$') { throw 'INVALID_DIAGNOSTIC_ATTEMPT' }
        # Activate only for the actual native invocation, after capability/inventory
        # probes. Probe exit/EOF must never masquerade as task completion.
        $script:StudioCodexDiagnosticAttemptId=$request.diagnosticAttemptId
        $script:StudioCodexCommandDiagnosticsPath=$request['commandDiagnosticsPath']
    }
    if ($request['publicProofPath']) {
        $script:StudioAgyPublicProof = @{path=$request.publicProofPath;value=(Get-Content -Raw -LiteralPath $request.publicProofPath | ConvertFrom-Json -AsHashtable)}
        if ($script:StudioAgyPublicProof.value.attemptId -cne $request.diagnosticAttemptId -or $script:StudioAgyPublicProof.value.sessionId -cne [string]$request.sessionId) { throw 'PUBLIC_PROOF_BINDING_MISMATCH' }
    }
    if ($request['provider'] -in @('antigravity', 'agy1') -and $request['diagnosticAttemptId']) {
        if ($request.diagnosticAttemptId -notmatch '^[a-f0-9-]{36}$') { throw 'INVALID_DIAGNOSTIC_ATTEMPT' }
        $script:StudioCliDiagnostic = @{attemptId=$request.diagnosticAttemptId;sequence=0;lastProgressUnixMs=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();
            phase='UNKNOWN';terminalReceived=$false;processExited=$false;stdoutEof=$false;stderrEof=$false;cleanupComplete=$false;postTerminalExitMs=15000}
        if ($request.ContainsKey('postTerminalExitMs')) {
            if (($request.postTerminalExitMs -isnot [long] -and $request.postTerminalExitMs -isnot [int]) -or $request.postTerminalExitMs -lt 1000 -or $request.postTerminalExitMs -gt 300000) { throw 'INVALID_REVIEW_LIVENESS' }
            $script:StudioCliDiagnostic.postTerminalExitMs = $request.postTerminalExitMs
        }
    }
    $arguments = @{
        Provider = $request['provider']; Prompt = $request['prompt']; WorkspaceRoot = $request['workspaceRoot']
        Model = $request['model']; ReasoningEffort = $request['reasoningEffort']; SessionId = $request['sessionId']
        Role = $request['role']
    }
    if ($request['sessionDirectory']) { $arguments.SessionDirectory = $request['sessionDirectory'] }
    if ($request['provider'] -in @('antigravity', 'agy1') -and $request['role'] -eq 'review') {
        $expectedSchema = Join-Path ([IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($RequestPath))) 'review-schema.json'
        if ($request['responseSchemaPath'] -isnot [string] -or [IO.Path]::GetFullPath($request['responseSchemaPath']) -cne $expectedSchema) { throw 'INVALID_AGY_REVIEW_SCHEMA: Expected invocation-owned schema path.' }
        $arguments.ResponseSchemaPath = $expectedSchema
        if ($request.ContainsKey('reviewOutputKind')) { $arguments.ReviewOutputKind = $request['reviewOutputKind'] }
    }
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
    if ($request.ContainsKey('wholeChangeReview')) {
        if ($request.wholeChangeReview -isnot [bool]) { throw 'INVALID_WHOLE_REVIEW_REQUEST' }
        $arguments.WholeChangeReview=$request.wholeChangeReview
        if ($request.ContainsKey('wholeChangeIds')) { $arguments.WholeChangeIds=@($request.wholeChangeIds) }
    }
    $answer = Invoke-AgentText @arguments
    if (Get-Variable StudioAgyPublicProof -Scope Script -ErrorAction SilentlyContinue) {
        $script:StudioAgyPublicProof.value.nativeValidation='PASSED'
        Save-AgyPublicProof $script:StudioAgyPublicProof
    }
    [IO.File]::WriteAllText($OutputPath, [string]$answer, [Text.UTF8Encoding]::new($false))
    Send-CliPublicDiagnostic 'BRIDGE_COMPLETE' 'WAITING_CLI_EXIT' $true
    exit 0
} catch {
    if (Get-Variable StudioCliDiagnostic -Scope Script -ErrorAction SilentlyContinue) {
        $code = [regex]::Match($_.Exception.Message, '[A-Z][A-Z0-9_]{3,}').Value
        if (-not $code) { $code = 'AGENT_EXECUTION_FAILED' }
        if ($_.Exception.Message -match 'unknown flag: --json-schema') { $code = 'AGENT_EXECUTION_FAILED: unknown flag: --json-schema' }
        if ($_.Exception.Message -match '^AGENT_EXECUTION_FAILED: (QUOTA_EXHAUSTED|RATE_LIMIT|AUTH_REQUIRED|PERMISSION_DENIED)$') { $code = $_.Exception.Message }
        [Console]::Error.WriteLine($code)
    } else { [Console]::Error.WriteLine($_.Exception.Message) }
    exit 1
}

# Only controller-authored enum/boolean/number metadata crosses this boundary.
# Never serialize a native payload, exception message, prompt or tool argument.
function Send-CliPublicDiagnostic {
    param([string]$Kind, [string]$Phase = '', [bool]$Meaningful = $false)
    $variable = Get-Variable StudioCliDiagnostic -Scope Script -ErrorAction SilentlyContinue
    if (-not $variable -or -not $variable.Value) { return }
    $state = $variable.Value
    if (-not $Phase) { $Phase = $state.phase }
    if ($Kind -notin @('START','INIT','STEP','TERMINAL','PROCESS_EXIT','EOF','CLEANUP','FAILURE','BRIDGE_COMPLETE','HEARTBEAT')) { throw 'INVALID_PUBLIC_DIAGNOSTIC_KIND' }
    if ($Phase -notin @('UNKNOWN','EXECUTING_TOOL','WAITING_SUBAGENT','WAITING_MODEL','WAITING_CLI_EXIT')) { throw 'INVALID_PUBLIC_DIAGNOSTIC_PHASE' }
    $at = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    $state.sequence++
    if ($Meaningful) { $state.lastProgressUnixMs = $at }
    $state.phase = $Phase
    $event = @{version=1;attemptId=$state.attemptId;sequence=$state.sequence;atUnixMs=$at;kind=$Kind;phase=$Phase;meaningful=$Meaningful;
        terminalReceived=$state.terminalReceived;processExited=$state.processExited;stdoutEof=$state.stdoutEof;stderrEof=$state.stderrEof;cleanupComplete=$state.cleanupComplete}
    [Console]::Out.WriteLine('STUDIO_CLI_PUBLIC '+($event|ConvertTo-Json -Compress))
    [Console]::Out.Flush()
}

# Only controller-authored enum/boolean/number metadata crosses this boundary.
# Never serialize a native payload, exception message, prompt or tool argument.
function Get-CliOwnedRuntimeSnapshot {
    param($Context)
    $original=@{pid=$Context.pid;creationUnixMs=$Context.creationUnixMs;handleRetained=$Context.handleRetained;launchKind=$Context.launchKind;hasExited=$null;exitCode=$null}
    try {
        $original.hasExited=$Context.process.HasExited
        if ($original.hasExited) { $original.exitCode=$Context.process.ExitCode }
    } catch {} # Unknown is retained; never reopen the original numeric PID.
    $job=@{available=$false;membersComplete=$false;activeProcesses=$null;totalProcesses=$null;errorCode=0;members=@()}
    if ($Context.job) { try { $job=$Context.job.Snapshot() } catch {} }
    $pipes=@{}
    foreach ($name in @('stdout','stderr')) {
        $reader=$Context[$name]
        $pipe=@{available=$false;eof=$false;totalChars=0;publishedChars=0;consumedChars=0;queuedChars=0;readerState='NOT_STARTED'}
        if ($reader) {
            try {
                $pipe.available=$true;$pipe.eof=$reader.Eof
                $pipe.totalChars=$reader.TotalChars;$pipe.publishedChars=$reader.PublishedChars;$pipe.consumedChars=$reader.ConsumedChars
                $pipe.queuedChars=[Math]::Max(0,$pipe.publishedChars-$pipe.consumedChars)
                $pipe.readerState=[string]$reader.Completion.Status
            } catch { $pipe.available=$false;$pipe.readerState='UNAVAILABLE' }
        }
        $pipes[$name]=$pipe
    }
    return @{version=1;original=$original;job=$job;stdout=$pipes.stdout;stderr=$pipes.stderr;
        stdin=@{closed=$Context.stdinClosed;writeCompleted=($null -ne $Context.inputTask -and $Context.inputTask.IsCompleted)};
        childAgents=@{availability='UNAVAILABLE_PUBLIC_PROTOCOL';tasks=@()}}
}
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
    if ($Kind -in @('START','TERMINAL','PROCESS_EXIT','FAILURE') -and $state.ContainsKey('runtimeContext')) {
        $event.runtime=Get-CliOwnedRuntimeSnapshot $state.runtimeContext
    }
    [Console]::Out.WriteLine('STUDIO_CLI_PUBLIC '+($event|ConvertTo-Json -Depth 8 -Compress))
    [Console]::Out.Flush()
}

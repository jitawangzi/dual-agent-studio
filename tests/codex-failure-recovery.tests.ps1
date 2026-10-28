#requires -Version 7.0
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../engine/codex-events.ps1')
$start = '{"type":"thread.started","thread_id":"native-fixture"}'
$final = '{"type":"item.completed","item":{"type":"agent_message","text":"done"}}'
$terminal = '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'
$failed = '{"type":"item.completed","item":{"id":"cmd-1","type":"command_execution","command":"node --check app.js","status":"failed","exit_code":1,"aggregated_output":"sandbox provisioning failed: helper_sandbox_lock_failed"}}'
$ok = '{"type":"item.completed","item":{"id":"cmd-2","type":"command_execution","command":"node --check app.js","status":"completed","exit_code":0,"aggregated_output":"ok"}}'
$refusal = '{"type":"item.completed","item":{"type":"command_execution","command":"blocked shell action","status":"failed","exit_code":1,"aggregated_output":"automatic approval review rejected: policy denied"}}'
function Check-Rejected($stream,$expected,$exitCode=0,$answer='done') {
    try { $null = Confirm-CodexCompletion -Stdout $stream -Answer $answer -ExitCode $exitCode -ExpectedThreadId 'native-fixture' }
    catch { if ($_.Exception.Message -match $expected) { return }; throw }
    throw "Expected rejection $expected"
}
$recovered = @(Confirm-CodexCompletion -Stdout (@($start,$failed,$ok,$final,$terminal) -join "`n") -Answer done -ExitCode 0 -ExpectedThreadId native-fixture)
if ($recovered.Count -ne 1 -or $recovered[0].state -ne 'DEGRADED_RECOVERED' -or $recovered[0].action -ne 'node --check app.js') { throw 'Recovered command must remain auditable' }
Check-Rejected (@($start,$failed,$final,$terminal)-join "`n") 'PROVIDER_TOOL_FAILED'
Check-Rejected (@($start,$refusal,$ok,$final,$terminal)-join "`n") 'PROVIDER_PERMISSION_DENIED.*blocked shell action.*policy denied'
Check-Rejected (@($start,$final)-join "`n") 'PROVIDER_TERMINAL_MISSING'
Check-Rejected (@($start,$terminal)-join "`n") 'PROVIDER_FINAL_MISSING'
Check-Rejected (@($start,$final,$terminal)-join "`n") 'AGENT_EXECUTION_FAILED' 7
Check-Rejected (@($start,$final,$terminal)-join "`n") 'PROVIDER_FINAL_MISSING' 0 ''
Check-Rejected '{"type":"error","message":"sandbox provisioning failed"}' 'PROVIDER_SANDBOX_FAILED'
Check-Rejected (@($start,'{"type":"turn.failed","error":{"message":"sandbox provisioning failed"}}')-join "`n") 'AGENT_EXECUTION_FAILED'
Check-Rejected (@($start,'{"type":"turn.failed","error":{"message":"quota exhausted"}}',$final,$terminal)-join "`n") 'AGENT_EXECUTION_FAILED'
Check-Rejected (@($start.Replace('native-fixture','other-thread'),$final,$terminal)-join "`n") 'CODEX_SESSION_BINDING_MISMATCH'
$quoted = '{"type":"item.completed","item":{"type":"agent_message","text":"successful source discusses 429 quota sandbox provisioning failed"}}'
$null = Confirm-CodexCompletion -Stdout (@($start,$quoted,$terminal)-join "`n") -Answer 'successful source discusses 429 quota sandbox provisioning failed' -ExitCode 0 -ExpectedThreadId native-fixture
Write-Host 'Codex failure recovery: 12 stream checks passed.'

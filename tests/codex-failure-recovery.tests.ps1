#requires -Version 7.0
param([string]$EventsPath = (Join-Path $PSScriptRoot '../engine/codex-events.ps1'))
$ErrorActionPreference = 'Stop'
. $EventsPath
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
$checks = 12
function Command-Event($output, $extra=@{}) {
    $item=@{type='command_execution';command='Get-Content fixture; rg engine/cli*';status='failed';exit_code=1;aggregated_output=$output}
    foreach($key in $extra.Keys) { $item[$key]=$extra[$key] }
    return (@{type='item.completed';item=$item}|ConvertTo-Json -Depth 20 -Compress)
}
$exactPath=Join-Path $PSScriptRoot 'fixtures/codex-command-errors/retained-mixed-command.json'
$exact=Get-Content -Raw -LiteralPath $exactPath | ConvertFrom-Json -AsHashtable
if ($exact.item.exit_code -ne 1 -or $exact.item.aggregated_output -notmatch 'os error 123') { throw 'Original command metadata must remain exact' }
# Source echoes, including denial fixtures, are not evidence of an actual denial.
foreach ($failure in @(
    ($exact | ConvertTo-Json -Depth 20 -Compress),
    (Command-Event "permission denied`nblocked by policy`nrg: engine/cli*: invalid filename (os error 123)"),
    (Command-Event "const error = 'permission denied';`n// blocked by policy`nassert.match(err, /automatic approval review rejected/);`nrg: missing: No such file or directory (os error 2)"),
    (Command-Event "error: assertion expected permission denied`nprinted example: EACCES`nrg: engine/cli*: invalid filename (os error 123)"),
    (Command-Event 'ordinary test assertion failure' @{error=@{code='ASSERTION_FAILED';message='test expected a match for permission denied'};stderr='assertion failed'})
)) {
    foreach ($later in @($false,$true)) {
        $stream=@($start,$failure);if($later){$stream+= $ok};$stream+=@($final,$terminal)
        $d=@(Confirm-CodexCompletion -Stdout ($stream -join "`n") -Answer done -ExitCode 0 -ExpectedThreadId native-fixture)
        $want=if($later){'DEGRADED_RECOVERED'}else{'DEGRADED'}
        $item=($failure|ConvertFrom-Json -AsHashtable).item
        if($d.Count -ne 1 -or $d[0].state -ne $want -or $d[0].code -ne 'TOOL_FAILURE' -or $d[0].reason -cne $item.aggregated_output -or $d[0].action -cne $item.command) {throw 'Command failure must remain exact and degraded'}
        if($d[0].stderr -cne $item.stderr -or ($d[0].error|ConvertTo-Json -Compress) -cne ($item.error|ConvertTo-Json -Compress)) {throw 'Structured errors and stderr must remain exact'}
        $checks++
    }
}
# Real rejection on another line of the same output must win. Read commands are
# deliberately included: there is no command-name-based permission exemption.
foreach ($failure in @(
    (Command-Event "const error = 'permission denied';`nautomatic approval review rejected: policy denied"),
    (Command-Event "blocked by policy`nError parsing function call: exec command rejected: user denied approval"),
    (Command-Event "const text = 'blocked by policy';`nrg: protected.txt: Permission denied (os error 5)"),
    (Command-Event "const text = 'permission denied';`nbash: ./protected: Operation not permitted"),
    (Command-Event 'Get-Content: Access to the path C:\protected is denied.'),
    (Command-Event "const text = 'permission denied';`nSet-Content:`nLine |`n   3 | Set-Content protected.txt value`n     | Access to the path 'C:\protected.txt' is denied."),
    (Command-Event "echoed source`n    + CategoryInfo          : PermissionDenied: (C:\protected.txt:String) [Get-Content], UnauthorizedAccessException"),
    (Command-Event "Get-CimInstance:`nLine |`n   2 | Get-CimInstance Win32_Process -Filter ...`n     | 拒绝访问"),
    (Command-Event 'echoed source plus unrelated glob error' @{error=@{code='EACCES';message='protected path'}}),
    (Command-Event 'echoed source plus unrelated glob error' @{error=@{code='APPROVAL_REJECTED';message='protected action'}}),
    (Command-Event 'echoed source plus unrelated glob error' @{error=@{message='permission denied'}}),
    (Command-Event 'echoed source plus unrelated glob error' @{stderr='Access is denied.'})
)) {
    foreach($later in @($false,$true)) {
        $stream=@($start,$failure);if($later){$stream+=$ok};$stream+=@($final,$terminal)
        Check-Rejected ($stream -join "`n") 'PROVIDER_PERMISSION_DENIED'
        $checks++
    }
}
# Recovery cannot supply missing native identity, terminal, final, or exit status.
$ordinary=Command-Event "source says permission denied`nrg: bad glob (os error 123)"
Check-Rejected (@($ordinary,$ok,$final,$terminal)-join "`n") 'CODEX_SESSION_IDENTITY_MISSING'
Check-Rejected (@($start,$ordinary,$ok,$final)-join "`n") 'PROVIDER_TERMINAL_MISSING'
Check-Rejected (@($start,$ordinary,$ok,$final,$terminal,$terminal)-join "`n") 'PROVIDER_TERMINAL_MISSING'
Check-Rejected (@($start,$ordinary,$ok,$terminal)-join "`n") 'PROVIDER_FINAL_MISSING'
Check-Rejected (@($start,$ordinary,$ok,$final,$terminal)-join "`n") 'PROVIDER_FINAL_MISSING' 0 'inconsistent final'
Check-Rejected (@($start,$ordinary,$ok,$final,$terminal)-join "`n") 'AGENT_EXECUTION_FAILED' 7
Check-Rejected (@($start,$ordinary,'{"type":"turn.failed","error":{"message":"real native failure"}}',$ok,$final,$terminal)-join "`n") 'AGENT_EXECUTION_FAILED'
$checks+=7
Write-Host "Codex failure recovery: $checks stream checks passed."

# Bounded public lifecycle projection. Never read or serialize reasoning, tool
# arguments/output, paths, messages, URLs, credentials or arbitrary native prose.
function New-CodexPublicObserver {
    param([Collections.IDictionary]$DiagnosticBox)
    $state=@{initialized=$false;started=$false;terminal=$false;items=@{};phase='UNKNOWN'}
    return {
        param($event)
        if ($event -isnot [Collections.IDictionary] -or $event['type'] -isnot [string]) { throw 'INVALID_CODEX_STREAM: Expected event objects.' }
        if ($event['type'] -eq 'thread.started' -and -not $state.initialized) {
            $state.initialized=$true
            Send-CliPublicDiagnostic 'INIT' 'UNKNOWN' $true
            return
        }
        if (-not $state.initialized -or $state.terminal) { return }
        if ($event['type'] -eq 'turn.started' -and -not $state.started) {
            $state.started=$true
            Send-CliPublicDiagnostic 'STEP' 'UNKNOWN' $true
        } elseif ($event['type'] -in @('item.started','item.updated','item.completed')) {
            $item=$event['item']
            if ($item -isnot [Collections.IDictionary]) { return }
            $id=$item['id'];$type=$item['type'];$status=$item['status']
            if ($id -isnot [string] -or $id -cnotmatch '^[A-Za-z0-9_-]{1,128}$' -or
                $type -cnotin @('command_execution','mcp_tool_call') -or $status -cnotin @('in_progress','completed','failed')) {
                if ($state.phase -cne 'UNKNOWN') { $state.phase='UNKNOWN';Send-CliPublicDiagnostic 'STEP' 'UNKNOWN' $false }
                return
            }
            $done=$event['type'] -ceq 'item.completed' -and $status -cin @('completed','failed')
            $active=$event['type'] -cin @('item.started','item.updated') -and $status -ceq 'in_progress'
            if (-not $done -and -not $active) { return }
            $previous=$state.items[$id]
            if ($previous -and ($previous.type -cne $type -or $previous.done -or -not $done)) { return }
            if (-not $previous -and $state.items.Count -ge 512) { return }
            $state.items[$id]=@{type=$type;done=$done}
            $phase=if (@($state.items.Values | Where-Object {-not $_.done}).Count) {'EXECUTING_TOOL'} else {'UNKNOWN'}
            $state.phase=$phase
            Send-CliPublicDiagnostic 'STEP' $phase $true
        } elseif ($event['type'] -eq 'turn.completed') {
            $state.terminal=$true
            if ($DiagnosticBox -and $DiagnosticBox.value) { $DiagnosticBox.value.terminalReceived=$true }
            # Terminal observed, not accepted. Identity/final/exit/EOF validation
            # still gates COMPLETED in the bridge and JS runner.
            Send-CliPublicDiagnostic 'TERMINAL' 'WAITING_CLI_EXIT' $true
        }
    }.GetNewClosure()
}

# Validate native execution separately from command failures inside a completed turn.
# Diagnostics are returned for persistence in the invocation log, never erased.
function Confirm-CodexCompletion {
    param([string]$Stdout, [string]$Answer, [int]$ExitCode, [string]$ExpectedThreadId)
    if ($ExitCode -ne 0) { throw "AGENT_EXECUTION_FAILED: Codex exited $ExitCode" }
    $thread = $null; $terminals = 0; $final = $null; $index = 0; $lastSuccess = -1
    $diagnostics = @()
    foreach ($line in ($Stdout -split "`n")) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        try { $event = $line | ConvertFrom-Json -AsHashtable } catch { throw 'INVALID_CODEX_STREAM: Expected JSON events.' }
        if ($event -isnot [Collections.IDictionary] -or $event['type'] -isnot [string]) { throw 'INVALID_CODEX_STREAM: Expected event objects.' }
        $index++
        switch ($event['type']) {
            'thread.started' {
                $id = $event['thread_id']
                if ($id -isnot [string] -or [string]::IsNullOrWhiteSpace($id) -or ($thread -and $thread -cne $id) -or ($ExpectedThreadId -and $id -cne $ExpectedThreadId)) { throw 'CODEX_SESSION_BINDING_MISMATCH: Unexpected native thread.' }
                $thread = $id
            }
            { $_ -in @('error','turn.failed') } {
                $reason = $event | ConvertTo-Json -Depth 20 -Compress
                if (-not $thread -and $reason -match 'sandbox provisioning failed|helper_sandbox_lock_failed') { throw "PROVIDER_SANDBOX_FAILED: Native startup failed: $reason" }
                throw "AGENT_EXECUTION_FAILED: Native Codex failure: $reason"
            }
            'turn.completed' { $terminals++ }
            'item.completed' {
                $item = $event['item']
                if ($item -isnot [Collections.IDictionary]) { throw 'INVALID_CODEX_STREAM: Missing item.' }
                if ($item['type'] -eq 'agent_message') { $final = $item['text'] }
                if ($item['type'] -eq 'command_execution') {
                    if ($item['status'] -eq 'completed' -and $item['exit_code'] -eq 0) { $lastSuccess = $index }
                    elseif ($item['status'] -eq 'failed' -or ($null -ne $item['exit_code'] -and $item['exit_code'] -ne 0)) {
                        $reason = [string]$item['aggregated_output']; $action = [string]$item['command']
                        if ($reason -match 'automatic approval (review )?reject|approval.{0,30}(denied|reject)|permission denied|blocked by.{0,30}policy|requires? (user )?(permission|approval)|operation not permitted|access is denied') { throw "PROVIDER_PERMISSION_DENIED: Action [$action]; reason [$reason]; state OPERATOR_ATTENTION" }
                        $sandbox = $reason -match 'sandbox provisioning failed|helper_sandbox_lock_failed'
                        $diagnostics += @{ code = $(if ($sandbox) { 'SANDBOX_TOOL_FAILURE' } else { 'TOOL_FAILURE' }); action = $action; reason = $reason; eventIndex = $index; state = 'DEGRADED'; sandbox = $sandbox }
                    }
                }
            }
        }
    }
    foreach ($diagnostic in $diagnostics) {
        if ($diagnostic.sandbox -and $lastSuccess -le $diagnostic.eventIndex) {
            if (-not $thread) { throw "PROVIDER_SANDBOX_FAILED: Native startup missing; command [$($diagnostic.action)]; reason [$($diagnostic.reason)]" }
            throw "PROVIDER_TOOL_FAILED: Unrecovered sandbox command [$($diagnostic.action)]; reason [$($diagnostic.reason)]; state OPERATOR_ATTENTION"
        }
        if ($lastSuccess -gt $diagnostic.eventIndex) { $diagnostic.state = 'DEGRADED_RECOVERED' }
    }
    if (-not $thread) { throw 'CODEX_SESSION_IDENTITY_MISSING: Native thread was not initialized.' }
    if ($terminals -ne 1) { throw 'PROVIDER_TERMINAL_MISSING: Expected one successful Codex terminal event.' }
    if ($final -isnot [string] -or [string]::IsNullOrWhiteSpace($final) -or [string]::IsNullOrWhiteSpace($Answer) -or $final.Trim() -cne $Answer.Trim()) { throw 'PROVIDER_FINAL_MISSING: Missing or inconsistent native final response.' }
    return $diagnostics
}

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

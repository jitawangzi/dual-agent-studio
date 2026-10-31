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

# Command stdout can contain source, fixtures and quoted errors. Only explicit
# error provenance or complete diagnostic lines demonstrate a permission refusal.
# Never exempt commands by name: a read can also be denied, including in mixed output.
function Get-CodexPermissionEvidence {
    param([Collections.IDictionary]$Item)
    $errorDetail = $Item['error']
    if ($errorDetail -is [Collections.IDictionary]) {
        if ($errorDetail['code'] -is [string] -and $errorDetail['code'] -match '^(EACCES|EPERM|ERROR_ACCESS_DENIED|PERMISSION_DENIED|APPROVAL_(REJECTED|DENIED)|POLICY_DENIED)$') {
            return 'STRUCTURED_ERROR_CODE'
        }
        $errorDetail = $errorDetail['message']
    }
    foreach ($source in @('error','stderr','aggregated_output')) {
        $value = if ($source -eq 'error') { $errorDetail } else { $Item[$source] }
        if ($value -isnot [string]) { continue }
        foreach ($line in ($value -split "`r?`n")) {
            $line = $line.Trim()
            # Recognized approval-tool rejection envelopes, not substring hits
            # in JSON, code, comments, grep matches or natural-language discussion.
            if ($line -match '^(?:(?:error(?: parsing function call)?|tool error):\s*)?(?:automatic approval (?:review )?(?:rejected|denied)\b|exec command rejected\b|approval (?:request |review )?(?:rejected|denied)\b|(?:command|action|execution|request) (?:was )?blocked by (?:[\w-]+\s+){0,4}policy\b)') {
                return "$($source):APPROVAL_DIAGNOSTIC"
            }
            # OS diagnostics have a tool/error prefix or an OS error number.
            # Bare phrases in combined stdout have no demonstrable provenance.
            if ($line -match '^(?:bash|sh|zsh|cmd|pwsh|powershell|rg|git|node|python[0-9.]*|Get-Content|Set-Content|Copy-Item|Remove-Item|New-Item|Move-Item|icacls|chmod|rm|cp|mkdir|touch|cat|ls|error|exception|UnauthorizedAccessException):\s+(?:(?:.*:\s+)?(?:permission denied|operation not permitted|access is denied)|access to (?:the )?path .+ is denied)\.?\s*$' -or
                $line -match '^(?:.+:\s+|error:\s*).*\(os error (?:5|13)\)\s*$' -or
                $line -match '^(?:error|exception):\s+(?:EACCES|EPERM):\s+(?:permission denied|operation not permitted)\b' -or
                $line -match '^(?:[|+]\s*)?(?:Access to (?:the )?path .+ is denied\.|CategoryInfo\s*:\s*PermissionDenied:.*UnauthorizedAccessException)\s*$' -or
                $line -match '^\|\s*拒绝访问[。.]?\s*$' -or
                ($source -ne 'aggregated_output' -and $line -match '^(?:permission denied|operation not permitted|access is denied|blocked by (?:[\w-]+\s+){0,4}policy|requires? (?:user )?(?:permission|approval))\.?$')) {
                return "$($source):PERMISSION_DIAGNOSTIC"
            }
        }
    }
    return $null
}

function New-CodexCommandFailure {
    param([Collections.IDictionary]$Item, [int]$EventIndex, [string]$PermissionEvidence)
    $reason = [string]$Item['aggregated_output']
    $sandbox = $reason -match 'sandbox provisioning failed|helper_sandbox_lock_failed'
    $evidence = $PermissionEvidence
    return @{ code = $(if ($evidence) { 'PERMISSION_DENIED' } elseif ($sandbox) { 'SANDBOX_TOOL_FAILURE' } else { 'TOOL_FAILURE' });
        action = [string]$Item['command']; reason = $reason; eventIndex = $EventIndex;
        state = $(if ($evidence) { 'OPERATOR_ATTENTION' } else { 'DEGRADED' }); sandbox = $sandbox;
        exitCode = $Item['exit_code']; error = $Item['error']; stderr = $Item['stderr']; permissionEvidence = $evidence }
}

function Save-CodexCommandFailures {
    param([string]$Path, [array]$Commands)
    if ($Path) { [IO.File]::WriteAllText($Path, (@{version=1;commands=@($Commands)} | ConvertTo-Json -Depth 20), [Text.UTF8Encoding]::new($false)) }
}

# Validate native execution separately from command failures inside a completed turn.
# Diagnostics are returned for persistence in the invocation log, never erased.
function Confirm-CodexCompletion {
    param([string]$Stdout, [string]$Answer, [int]$ExitCode, [string]$ExpectedThreadId, [string]$CommandDiagnosticsPath)
    if ($ExitCode -ne 0) { throw "AGENT_EXECUTION_FAILED: Codex exited $ExitCode" }
    $thread = $null; $terminals = 0; $final = $null; $index = 0; $lastSuccess = -1
    $diagnostics = @()
    $parsedAll = $false
    try {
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
                        $diagnostic = New-CodexCommandFailure -Item $item -EventIndex $index -PermissionEvidence (Get-CodexPermissionEvidence -Item $item)
                        $diagnostics += $diagnostic
                        $permissionEvidence = $diagnostic.permissionEvidence
                        if ($permissionEvidence) {
                            $detail = if ($null -ne $item['error'] -or $null -ne $item['stderr']) { '; error metadata [' + (@{error=$item['error'];stderr=$item['stderr']} | ConvertTo-Json -Depth 20 -Compress) + ']' } else { '' }
                            throw "PROVIDER_PERMISSION_DENIED: Action [$action]; reason [$reason]$detail; evidence [$permissionEvidence]; state OPERATOR_ATTENTION"
                        }
                    }
                }
            }
        }
    }
    $parsedAll = $true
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
    } finally {
        # Separate invocation artifact: full failed-command evidence, never the
        # public activity journal/SSE. Preserve it even if final validation fails.
        # A rejection can stop validation at a prefix. The live collector may
        # already hold additional failed commands; never replace it with less.
        if ($parsedAll -or -not $CommandDiagnosticsPath -or -not [IO.File]::Exists($CommandDiagnosticsPath)) {
            Save-CodexCommandFailures -Path $CommandDiagnosticsPath -Commands $diagnostics
        }
    }
}

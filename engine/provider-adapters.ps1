# Shared provider contract for discussion, implementation and review.
# Prompts always use stdin or a UTF-8 file, never a quoted command-line prompt.
function Invoke-AgentText {
    param(
        [Parameter(Mandatory)][string]$Provider, [Parameter(Mandatory)][string]$Prompt,
        [Parameter(Mandatory)][string]$WorkspaceRoot, [string]$Role = 'dev',
        [string]$Model, [string]$ReasoningEffort, [string]$SessionId,
        [string]$SessionDirectory = (Join-Path $PSScriptRoot '../.studio/sessions'),
        [ValidateRange(1, 86400000)][int]$TimeoutMilliseconds = 1800000,
        [ValidateRange(0, [long]::MaxValue)][long]$DeadlineUnixMs = 0,
        [bool]$RequireSessionContinuation = $false,
        [string]$ResponseSchemaPath, [string]$ReviewOutputKind = 'review', [bool]$WholeChangeReview = $false, [string[]]$WholeChangeIds
    )
    $localDeadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $TimeoutMilliseconds
    if ($DeadlineUnixMs -eq 0 -or $localDeadline -lt $DeadlineUnixMs) { $DeadlineUnixMs = $localDeadline }
    if ($DeadlineUnixMs -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) { throw 'EXECUTION_TIMEOUT: Provider deadline exhausted.' }
    $providerName = $Provider.ToLowerInvariant()
    $isAgy = $providerName -in @('antigravity', 'agy1')
    $readOnly = $Role -ne 'dev'
    if ($providerName -eq 'mock') {
        if ($Role -eq 'plan-investigate') {
            $sampleFile = Get-ChildItem -LiteralPath $WorkspaceRoot -File | Select-Object -First 1
            if (-not $sampleFile) { throw 'MOCK_INVESTIGATION_REQUIRES_FILE' }
            return (@{summary='Mock：仅枚举文件，不代表真实工程调查';observations=@(@{file=$sampleFile.Name;evidence='文件存在；Mock 未分析实现'});constraints=@('Mock 仅测试流程');questions=@('请确认这是流程演示，还是需要真实模型分析？')} | ConvertTo-Json -Depth 8 -Compress)
        }
        if ($Role -eq 'plan-propose') { return '{"summary":"Mock 方案演示","questions":[],"proposals":[{"title":"补充回归测试（演示）","approach":"由真实 Agent 调查后确定测试范围","benefits":"展示人工决策流程","risks":"Mock 未分析代码，不能作为真实实施依据","acceptance":[{"criterion":"真实 Agent 明确测试范围","verification":"人工核对源码证据和测试结果"}],"outOfScope":["未经调查的代码改动"]}]}' }
        if ($Role -eq 'plan-challenge') {
            $proposalLine = [regex]::Match($Prompt, '(?m)^Other proposals: (.+)$').Groups[1].Value
            $otherProposals = $proposalLine | ConvertFrom-Json
            $mockReviews = @($otherProposals | ForEach-Object { @{proposalId=$_.id;position='NEEDS_INFO';reason='Mock 未评估真实可行性，请调用真实模型'} })
            return (@{reviews=$mockReviews;questions=@()} | ConvertTo-Json -Depth 8 -Compress)
        }
        if ($Role -eq 'plan-synthesize') {
            $allLine = [regex]::Match($Prompt, '(?m)^All proposals: (.+)$').Groups[1].Value
            $allProposals = $allLine | ConvertFrom-Json
            $firstId = if ($allProposals.Count -gt 0) { $allProposals[0].id } else { 'P-1-1' }
            $deferred = @($allProposals | Select-Object -Skip 1 | ForEach-Object { $_.id })
            return (@{
                recommendedSummary = 'Mock 收敛总结：采纳第一项演示方案，暂缓其余项（仅用于流程演示）。'
                recommendedProposalIds = @($firstId)
                deferredProposalIds = $deferred
                tradeoffs = @('Mock 演示权衡：真实模型将给出基于源码的权衡对比')
                blockingQuestions = @()
                unifiedPlan = "# Mock 推荐实施方案`n- 采纳提案 $firstId 并执行回归验证（Mock 流程演示）"
            } | ConvertTo-Json -Depth 8 -Compress)
        }
        if ($Role -eq 'verify-finding') { return '{"verdict":"INSUFFICIENT_EVIDENCE","summary":"Mock verification only","evidence":"Mock does not inspect source","steps":["Use a real verifier to inspect source and reproduce"],"expected":"Real source evidence","actual":"No actual model verification","limitations":"Mock cannot establish whether the finding is valid","executionQuote":""}' }
        if ($Role -eq 'arbitration') {
            $refCount = 0
            $match = [regex]::Match($Prompt, 'Provided Evidence References \((\d+) items\)')
            if ($match.Success) { $refCount = [int]$match.Groups[1].Value }
            $positions = @()
            if ($refCount -gt 0) {
                for ($i = 0; $i -lt [Math]::Min($refCount, 3); $i++) {
                    $positions += @{
                        referenceIndex = $i
                        claim = "Mock claim for reference $i"
                        support = "Mock evidence support for reference $i"
                        limitations = "Mock limitation for reference $i"
                    }
                }
            } else {
                $positions += @{
                    referenceIndex = 0
                    claim = "Default dispute position"
                    support = "Mock general boundary support"
                    limitations = "No specific reference supplied"
                }
            }
            $options = @(
                @{
                    id = "O-1"
                    action = "DEFER"
                    reason = "Mock arbitration suggests deferring to cluster milestone"
                    risks = "Concurrent race risk remains until cluster milestone"
                },
                @{
                    id = "O-2"
                    action = "CONFIRM"
                    reason = "Mock alternative recommends confirming bug immediately"
                    risks = "May require non-trivial architectural changes"
                }
            )
            $questions = @()
            return (@{
                summary = "Mock single-shot arbitration analysis for dispute"
                positions = $positions
                options = $options
                questions = $questions
            } | ConvertTo-Json -Depth 8 -Compress)
        }
        if ($Role -eq 'audit') { return '{"summary":"Mock audit: workflow verification only","scopeComplete":true,"coverage":["Mock scope; no real code review"],"findings":[]}' }
        if ($Role -eq 'review') {
            $criteriaLine = [regex]::Match($Prompt, '(?m)^Structured acceptance criteria: (.+)$').Groups[1].Value
            if ($criteriaLine) {
                $criteria = @($criteriaLine | ConvertFrom-Json)
                if ($criteria.Count -gt 0) {
                    return (@{verdict='NEEDS_DECISION';summary='Mock cannot verify real acceptance criteria';scopeComplete=$false;acceptanceComplete=$false;coverage=@('Mock workflow only');issues=@();verifications=@();acceptanceChecks=@($criteria | ForEach-Object { @{id=$_.id;result='BLOCKED';evidence='Mock does not inspect source or verify requirements'} })} | ConvertTo-Json -Depth 8 -Compress)
                }
            }
            return '{"verdict":"APPROVED","highestSeverity":"NONE","summary":"Mock review","scopeComplete":true,"acceptanceComplete":true,"coverage":["Mock scope"],"issues":[],"verifications":[],"nextPromptForDev":""}'
        }
        if ($Role -eq 'dev') { return '{"summary":"Mock implementation","needsDecision":false,"fixes":[]}' }
        return "Mock discussion. Inspect the project, compare options, and obtain human approval.`n[VERDICT: CONSENSUS_REACHED]"
    }
    $names = switch ($providerName) {
        'claude' { @('claude.exe', 'claude', 'claude.ps1', 'claude.cmd') }
        'copilot' { @('copilot', 'copilot.ps1', 'copilot.cmd') }
        'codex' { @('codex', 'codex.ps1', 'codex.cmd') }
        'antigravity' { @('agy', 'agy.exe', 'agy.ps1', 'agy.cmd') }
        'agy1' { @('agy1', 'agy1.exe', 'agy1.ps1', 'agy1.cmd') }
        'aider' { @('aider', 'aider.exe', 'aider.ps1', 'aider.cmd') }
        'pi' { @('pi', 'pi.ps1', 'pi.cmd') }
        'cursor' { @('agent', 'agent.exe', 'agent.ps1', 'agent.cmd') }
        default { throw "UNSUPPORTED_PROVIDER: $Provider" }
    }
    $command = Get-Command $names -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $command) { throw "PROVIDER_UNAVAILABLE: $Provider CLI is not installed." }
    $sessionKey = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes("$WorkspaceRoot|$providerName|$SessionId|$Role")))
    [void][IO.Directory]::CreateDirectory($SessionDirectory)
    $sessionFile = Join-Path $SessionDirectory "$sessionKey.json"
    $nativeSession = $null
    if (Test-Path -LiteralPath $sessionFile) { $nativeSession = Get-Content -LiteralPath $sessionFile -Raw | ConvertFrom-Json }
    $arguments = @(); $envMap = @{}; $stdin = $Prompt
    $promptFile = $null; $lastMessageFile = $null; $streamArguments = @{}
    $ownedSchemaDirectory = $null; $agyReviewOutput = $null
    try {
        if ($isAgy -and $Role -eq 'review') {
            if ($WholeChangeReview) { $envMap['GIT_OPTIONAL_LOCKS'] = '0' }
            . (Join-Path $PSScriptRoot 'agy-review-output.ps1')
            $agyReviewOutput = Get-AgyReviewOutput -Kind $ReviewOutputKind -WholeChangeIds $WholeChangeIds
            if (-not $PSBoundParameters.ContainsKey('ResponseSchemaPath')) {
                # Direct PowerShell callers own their file; JS bridge callers own
                # theirs until the bridge AND native child have actually exited.
                $ownedSchemaDirectory = Join-Path ([IO.Path]::GetTempPath()) ('studio-agy-schema-' + [guid]::NewGuid().ToString('N'))
                [void][IO.Directory]::CreateDirectory($ownedSchemaDirectory)
                $ResponseSchemaPath = Join-Path $ownedSchemaDirectory 'review-schema.json'
                [IO.File]::WriteAllText($ResponseSchemaPath, ($agyReviewOutput.Schema | ConvertTo-Json -Depth 30 -Compress), [Text.UTF8Encoding]::new($false))
            }
            Confirm-AgyReviewSchemaFile -Path $ResponseSchemaPath -Expected $agyReviewOutput.Schema
        } elseif ($ResponseSchemaPath) { throw 'INVALID_AGY_REVIEW_SCHEMA: Schema transport requires an AGY review role.' }
        switch ($providerName) {
            'claude' {
                $arguments = @('--print', '--dangerously-skip-permissions')
                if ($Model) { $arguments += @('--model', $Model) }
                if ($ReasoningEffort -in @('low','medium','high','xhigh','max')) { $arguments += @('--effort', $ReasoningEffort) }
                elseif ($ReasoningEffort -match '^\d+$') { $envMap['MAX_THINKING_TOKENS'] = $ReasoningEffort }
                elseif ($ReasoningEffort -in @('off', 'none')) { $envMap['MAX_THINKING_TOKENS'] = '0' }
                if ($SessionId) {
                    if ($nativeSession) { $arguments += @('--resume', $nativeSession.id) }
                    else { $arguments += @('--session-id', $SessionId) }
                }
                if ($readOnly) { $arguments += @('--tools', 'Read,Glob,Grep', '--strict-mcp-config') }
            }
            'copilot' {
                $arguments = @('-s', '--allow-all')
                if ($SessionId) { $arguments += "--session-id=$SessionId" }
                if ($Model) { $arguments += @('--model', $Model) }
                $effort = Format-CopilotReasoningEffort $ReasoningEffort
                if ($effort) { $arguments += @('--reasoning-effort', $effort) }
                if ($readOnly) { $arguments += @('--deny-tool', 'write', '--deny-tool', 'shell', '--available-tools', 'view', 'grep', 'glob') }
            }
            'codex' {
                $streamArguments.OutputProtocol = 'CodexJson'
                $streamArguments.SuppressOutput = $true
                . (Join-Path $PSScriptRoot 'codex-events.ps1')
                $codexDiagnosticBox = @{value=$null}
                $codexObserver = New-CodexPublicObserver -DiagnosticBox $codexDiagnosticBox
                # Persist native identity as soon as it is emitted, even if the call later
                # times out or is stopped before its final response can be accepted.
                $codexIdentity = @{ id = $(if ($nativeSession) { [string]$nativeSession.id } else { $null }) }
                $codexFailureLog = @{index=0;commands=@();path=$null}
                # GetNewClosure creates a dynamic module; capture helper bodies
                # explicitly instead of relying on the caller's function scope.
                $codexPermissionClassifier=${function:Get-CodexPermissionEvidence}
                $codexFailureFactory=${function:New-CodexCommandFailure}
                $codexFailureSaver=${function:Save-CodexCommandFailures}
                if (Get-Variable StudioCodexCommandDiagnosticsPath -Scope Script -ErrorAction SilentlyContinue) { $codexFailureLog.path=$script:StudioCodexCommandDiagnosticsPath }
                if ($nativeSession -and [string]::IsNullOrWhiteSpace($codexIdentity.id)) { throw 'CODEX_SESSION_BINDING_MISMATCH: Invalid saved native thread.' }
                $streamArguments.OnStdoutLine = {
                    param($line)
                    if ([string]::IsNullOrWhiteSpace($line)) { return }
                    try { $event = $line | ConvertFrom-Json -AsHashtable } catch { throw 'INVALID_CODEX_STREAM: Expected JSON events.' }
                    $codexFailureLog.index++
                    # Retain failed commands before native exit/EOF validation;
                    # a crash or missing terminal must not erase earlier evidence.
                    $item=$event['item']
                    if ($event['type'] -eq 'item.completed' -and $item -is [Collections.IDictionary] -and $item['type'] -eq 'command_execution' -and
                        ($item['status'] -eq 'failed' -or ($null -ne $item['exit_code'] -and $item['exit_code'] -ne 0))) {
                        $codexFailureLog.commands += & $codexFailureFactory -Item $item -EventIndex $codexFailureLog.index -PermissionEvidence (& $codexPermissionClassifier -Item $item)
                        & $codexFailureSaver -Path $codexFailureLog.path -Commands $codexFailureLog.commands
                    }
                    if ($event -is [System.Collections.IDictionary] -and $event['type'] -eq 'thread.started') {
                        if ($event['thread_id'] -isnot [string] -or [string]::IsNullOrWhiteSpace($event['thread_id'])) { throw 'CODEX_SESSION_BINDING_MISMATCH: Invalid native thread.' }
                        if ($codexIdentity.id -and $codexIdentity.id -cne $event['thread_id']) { throw 'CODEX_SESSION_BINDING_MISMATCH: Refusing another native thread.' }
                        $codexIdentity.id = $event['thread_id']
                        Write-MailboxState -MailboxPath $sessionFile -StateObj @{ id = $event['thread_id'] }
                    }
                    $null = & $codexObserver $event
                }.GetNewClosure()
                $arguments = @('exec')
                if ($nativeSession) { $arguments += @('resume', $nativeSession.id) }
                $arguments += @('--json', '--skip-git-repo-check')
                $codexDev = $Role -ceq 'dev'
                if ($codexDev) {
                    # Approval routing does not widen the sandbox. Require native support
                    # before enabling individual command reviews, including on resume.
                    $capability = Invoke-CliWithTimeout -ExecutablePath $command.Source -Arguments @('exec', '--help') -StdinText '' -WorkingDirectory $WorkspaceRoot -EnvironmentVariables $envMap -RoleName 'Codex auto-review capability' -TimeoutSeconds 60 -DeadlineUnixMs $DeadlineUnixMs
                    if ($capability.ExitCode -ne 0 -or -not $capability.Stdout.Contains('--approve-for-me')) { throw 'CODEX_AUTO_REVIEW_UNSUPPORTED: Codex development requires native automatic approval review support.' }
                    $arguments += @('-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="auto_review"')
                } else { $arguments += @('-c', 'approval_policy="never"') }
                $sandbox = if ($codexDev) { 'workspace-write' } else { 'read-only' }
                $arguments += @('-c', "sandbox_mode=`"$sandbox`"")
                if ($Role -in @('audit','verify-finding') -or $Role -like 'plan-*') {
                    # Sandbox policy does not restrict MCP/app tools. Disable them for this
                    # invocation only; never rewrite the user's global CLI configuration.
                    $readOnlyOverrides = @('-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'features.in_app_browser=false', '-c', 'features.skill_mcp_dependency_install=false')
                    $inventory = Invoke-CliWithTimeout -ExecutablePath $command.Source -Arguments (@('mcp', 'list', '--json') + $readOnlyOverrides) -StdinText '' -WorkingDirectory $WorkspaceRoot -EnvironmentVariables $envMap -RoleName 'Audit MCP inventory' -TimeoutSeconds 60 -DeadlineUnixMs $DeadlineUnixMs
                    if ($inventory.ExitCode -ne 0) { throw 'READ_ONLY_CONFIG_FAILED: Cannot enumerate Codex MCP servers.' }
                    $servers = ConvertFrom-Json -InputObject $inventory.Stdout -AsHashtable -NoEnumerate
                    if ($servers -isnot [array]) { throw 'READ_ONLY_CONFIG_FAILED: Invalid Codex MCP inventory.' }
                    foreach ($server in $servers) {
                        if ($server['name'] -notmatch '^[A-Za-z0-9_-]+$') { throw 'READ_ONLY_CONFIG_FAILED: Unsupported MCP server identifier.' }
                        $arguments += @('-c', "mcp_servers.$($server['name']).enabled=false")
                    }
                    $arguments += $readOnlyOverrides
                }
                if ($Model) { $arguments += @('--model', $Model) }
                $effort = Format-CopilotReasoningEffort $ReasoningEffort
                if ($ReasoningEffort -eq 'ultra') { $effort = 'ultra' }
                if ($effort) { $arguments += @('-c', "model_reasoning_effort=`"$effort`"") }
                $lastMessageFile = [IO.Path]::GetTempFileName()
                $arguments += @('--output-last-message', $lastMessageFile, '-')
            }
            'aider' {
                $promptFile = [IO.Path]::GetTempFileName()
                [IO.File]::WriteAllText($promptFile, $Prompt, [Text.UTF8Encoding]::new($false))
                $arguments = @('--message-file', $promptFile, '--yes-always', '--no-auto-commits')
                if ($Model) { $arguments += @('--model', $Model) }
                if ($readOnly) { $arguments += @('--chat-mode', 'ask') }
                $stdin = ''
            }
            { $_ -in @('antigravity', 'agy1') } {
                # Stream input preserves multiline prompts without asking the agent to
                # read a temporary file outside the target repository's read-only roots.
                $arguments = @('--dangerously-skip-permissions', '--print-timeout', '25m', '--input-format', 'stream-json', '--output-format', 'stream-json', '--print=')
                $stdin = (@{ event = 'user'; message = @{ role = 'user'; content = $Prompt } } | ConvertTo-Json -Depth 4 -Compress) + "`n"
                if ($Model) { $arguments += @('--model', $Model) }
                $effort = Format-AgyReasoningEffort $ReasoningEffort
                if ($effort) { $arguments += @('--effort', $effort) }
                if ($readOnly) { $arguments += @('--mode', 'plan') }
            }
            'pi' {
                $arguments = @('--print', '--session', (Join-Path $SessionDirectory "$sessionKey.pi.jsonl"))
                if ($Model) { $arguments += @('--model', $Model) }
                $effort = Format-CopilotReasoningEffort $ReasoningEffort
                if ($effort -eq 'none') { $effort = 'off' }
                if ($effort) { $arguments += @('--thinking', $effort) }
                if ($readOnly) { $arguments += @('--tools', 'read,grep,find,ls') }
            }
            'cursor' {
                $arguments = @('--print')
                if ($Model) { $arguments += @('--model', $Model) }
            }
        }
        if ($isAgy) {
            . (Join-Path $PSScriptRoot 'agy-session.ps1')
            $schemaPolicy = ''
            $expectedSchema = $null
            if ($agyReviewOutput) { $arguments += @('--json-schema', $ResponseSchemaPath); $schemaPolicy = $agyReviewOutput.Policy; $expectedSchema = $agyReviewOutput.Schema }
            $agySession = Initialize-AgyNativeSession -CliArguments $arguments -Prompt $Prompt -WorkspaceRoot $WorkspaceRoot -Role $Role -SessionId $SessionId -SessionFile $sessionFile -RequireSessionContinuation $RequireSessionContinuation -SchemaPolicy $schemaPolicy -ExpectedSchema $expectedSchema -Provider $providerName
            $arguments = $agySession.Arguments
            $stdin = $agySession.Stdin
            $streamArguments.OnStdoutLine = $agySession.OnStdoutLine
            $streamArguments.SuppressOutput = $true
            # Large stream-json prompts over Windows anonymous pipes can stall until dual Electron/Node CLIs finish cold start.
            $invokeCmd = $ExecutionContext.InvokeCommand.GetCommand('Invoke-CliWithTimeout', [System.Management.Automation.CommandTypes]::Function)
            if ($invokeCmd -and $invokeCmd.Parameters -and $invokeCmd.Parameters.ContainsKey('StdinTimeoutMilliseconds')) {
                $streamArguments.StdinTimeoutMilliseconds = 120000
            }
            # Replace only the deadline, preserving either legacy or stream transport args.
            $remainingMs = $DeadlineUnixMs - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            if ($remainingMs -lt 1) { throw 'EXECUTION_TIMEOUT: Provider deadline exhausted.' }
            $timeoutIndex = [Array]::IndexOf($arguments, '--print-timeout')
            if ($timeoutIndex -lt 0 -or $timeoutIndex + 1 -ge $arguments.Count) { throw 'INVALID_AGY_ARGUMENTS: Missing print deadline.' }
            $arguments[$timeoutIndex + 1] = $remainingMs.ToString([Globalization.CultureInfo]::InvariantCulture) + 'ms'
        }
        if ($providerName -eq 'codex' -and (Get-Variable StudioCodexDiagnosticAttemptId -Scope Script -ErrorAction SilentlyContinue)) {
            $script:StudioCliDiagnostic=@{attemptId=$script:StudioCodexDiagnosticAttemptId;sequence=0;lastProgressUnixMs=0;
                phase='UNKNOWN';terminalReceived=$false;processExited=$false;stdoutEof=$false;stderrEof=$false;cleanupComplete=$false;
                # Telemetry must not introduce AGY's post-terminal timeout into
                # Codex. The unchanged absolute invocation deadline still wins.
                postTerminalExitMs=[Math]::Max(1,$DeadlineUnixMs-[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())}
            $codexDiagnosticBox.value=$script:StudioCliDiagnostic
        }
        if ($WholeChangeReview) {
            if (-not $isAgy -or $Role -cne 'review' -or $ReviewOutputKind -cne 'whole' -or -not $readOnly -or $arguments -notcontains '--mode' -or $arguments -notcontains 'plan') { throw 'WHOLE_REVIEW_NATIVE_CONTRACT_INVALID' }
            $proofVariable = Get-Variable StudioAgyPublicProof -Scope Script -ErrorAction SilentlyContinue
            if (-not $proofVariable) { throw 'WHOLE_REVIEW_NATIVE_PROOF_REQUIRED' }
            $proofVariable.Value.value.nativeInvocation = @{provider=$providerName;model=$Model;reasoningEffort=$ReasoningEffort;wholeChangeReview=$true;readOnlyMode='plan';executable=$command.Source;hardWriteSandbox=$false;permissionLimitation='AGY plan mode only; no independently verified OS write sandbox';arguments=$arguments}
            Save-AgyPublicProof $proofVariable.Value
        }
        $result = Invoke-CliWithTimeout -ExecutablePath $command.Source -Arguments $arguments -StdinText $stdin -WorkingDirectory $WorkspaceRoot -EnvironmentVariables $envMap -RoleName "$Role ($Provider)" -TimeoutMilliseconds $TimeoutMilliseconds -DeadlineUnixMs $DeadlineUnixMs @streamArguments
        # Check exit status BEFORE accepting even syntactically valid JSON.
        if ($result.ExitCode -ne 0) {
            if ($isAgy) { throw (Get-AgyPublicFailure $result.Stderr) }
            throw "AGENT_EXECUTION_FAILED: $Provider exited $($result.ExitCode): $($result.Stderr)"
        }
        $answer = $result.Stdout.Trim()
        if ($providerName -eq 'codex') {
            $answer = [IO.File]::ReadAllText($lastMessageFile).Trim()
            . (Join-Path $PSScriptRoot 'codex-events.ps1')
            $expectedThread = if ($nativeSession) { [string]$nativeSession.id } else { '' }
            $commandDiagnostics = @{}
            if (Get-Variable StudioCodexCommandDiagnosticsPath -Scope Script -ErrorAction SilentlyContinue) { $commandDiagnostics.CommandDiagnosticsPath = $script:StudioCodexCommandDiagnosticsPath }
            $diagnostics = @(Confirm-CodexCompletion -Stdout $result.Stdout -Answer $answer -ExitCode $result.ExitCode -ExpectedThreadId $expectedThread @commandDiagnostics)
            foreach ($diagnostic in $diagnostics) {
                # Command strings, output and error prose may contain secrets.
                Write-Host ('PROVIDER_DEGRADED_DIAGNOSTIC ' + (@{code=$diagnostic.code;state=$diagnostic.state;eventIndex=$diagnostic.eventIndex} | ConvertTo-Json -Compress))
            }
        }
        if ($providerName -eq 'claude' -and $SessionId) { Write-MailboxState -MailboxPath $sessionFile -StateObj @{ id = $SessionId } }
        if ($isAgy) { $answer = & $agySession.Complete $result.Stdout }
        # Do not turn a wrong receipt into an execution failure: the caller's
        # authoritative validators retain their existing bounded correction path.
        # Reject empty/non-object/duplicated JSON here; never recover from ERROR.
        if ($agyReviewOutput -and -not (Test-Json -Json $answer -Schema '{"type":"object","minProperties":1}' -ErrorAction SilentlyContinue)) { throw 'INVALID_AGY_REVIEW_OUTPUT: Native SUCCESS response is not one non-empty JSON object; payload withheld.' }
        if ([string]::IsNullOrWhiteSpace($answer)) { throw "AGENT_OUTPUT_EMPTY: $Provider returned no answer." }
        return $answer
    } finally {
        if ($ownedSchemaDirectory) {
            $resolvedSchemaDirectory = [IO.Path]::GetFullPath($ownedSchemaDirectory)
            if ([IO.Path]::GetDirectoryName($resolvedSchemaDirectory) -cne [IO.Path]::GetTempPath().TrimEnd('\','/') -or [IO.Path]::GetFileName($resolvedSchemaDirectory) -notmatch '^studio-agy-schema-[0-9a-f]{32}$') { throw 'UNSAFE_AGY_SCHEMA_CLEANUP' }
            if (Test-Path -LiteralPath $ResponseSchemaPath) { Remove-Item -LiteralPath $ResponseSchemaPath -Force }
            [IO.Directory]::Delete($resolvedSchemaDirectory)
        }
        foreach ($temporary in @($promptFile, $lastMessageFile)) {
            if ($temporary -and (Test-Path -LiteralPath $temporary)) { Remove-Item -LiteralPath $temporary -Force }
        }
    }
}

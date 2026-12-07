#requires -Version 7.0

<#
.SYNOPSIS
    Core reusable library for Dual-Agent Studio Orchestrator.
.DESCRIPTION
    Provides thread-safe CLI process management, extension routing, stream-based Git diff extraction,
    error summary extraction, reasoning effort mapping, and atomic mailbox state management.
#>

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot 'cli-public-diagnostics.ps1')

function Invoke-CliWithTimeout {
    param(
        [Parameter(Mandatory=$true)][string]$ExecutablePath,
        [Parameter(Mandatory=$false)][string[]]$Arguments = @(),
        [Parameter(Mandatory=$false)][string]$StdinText = "",
        [Parameter(Mandatory=$false)][string]$WorkingDirectory = $PWD.Path,
        [Parameter(Mandatory=$false)][hashtable]$EnvironmentVariables = @{},
        [Parameter(Mandatory=$false)][ValidateRange(1, 86400)][int]$TimeoutSeconds = 1800,
        [ValidateRange(1, 86400000)][int]$TimeoutMilliseconds = 1800000,
        [ValidateRange(0, [long]::MaxValue)][long]$DeadlineUnixMs = 0,
        [Parameter(Mandatory=$false)][string]$RoleName = "CLI",
        [scriptblock]$OnStdoutLine,
        [ValidateSet('Text', 'CodexJson')][string]$OutputProtocol = 'Text',
        [ValidateRange(1000, 300000)][int]$StdinTimeoutMilliseconds = 30000,
        [switch]$SuppressOutput
    )

    $budgetMs = if ($PSBoundParameters.ContainsKey('TimeoutMilliseconds')) { $TimeoutMilliseconds } else { $TimeoutSeconds * 1000 }
    $localDeadline = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $budgetMs
    if ($DeadlineUnixMs -eq 0 -or $localDeadline -lt $DeadlineUnixMs) { $DeadlineUnixMs = $localDeadline }
    if ($DeadlineUnixMs -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) { throw 'EXECUTION_TIMEOUT: CLI deadline exhausted.' }

    $pinfo = [System.Diagnostics.ProcessStartInfo]::new()
    $pinfo.WorkingDirectory = $WorkingDirectory
    $pinfo.UseShellExecute = $false
    $pinfo.RedirectStandardInput = $true
    $pinfo.RedirectStandardOutput = $true
    $pinfo.RedirectStandardError = $true
    $pinfo.StandardInputEncoding = [System.Text.UTF8Encoding]::new($false)
    $pinfo.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
    $pinfo.StandardErrorEncoding = [System.Text.UTF8Encoding]::new($false)
    $pinfo.CreateNoWindow = $true

    # 1. Windows Extension Routing
    $ext = [System.IO.Path]::GetExtension($ExecutablePath).ToLowerInvariant()
    if ($IsWindows -or $env:OS -eq "Windows_NT") {
        if ($ext -in @(".cmd", ".bat")) {
            $pinfo.FileName = "cmd.exe"
            $pinfo.ArgumentList.Add("/d")
            $pinfo.ArgumentList.Add("/c")
            $pinfo.ArgumentList.Add($ExecutablePath)
            foreach ($arg in $Arguments) { $pinfo.ArgumentList.Add($arg) }
        } elseif ($ext -eq ".ps1") {
            $pinfo.FileName = "pwsh.exe"
            $pinfo.ArgumentList.Add("-NoProfile")
            $pinfo.ArgumentList.Add("-File")
            $pinfo.ArgumentList.Add($ExecutablePath)
            foreach ($arg in $Arguments) { $pinfo.ArgumentList.Add($arg) }
        } else {
            $pinfo.FileName = $ExecutablePath
            foreach ($arg in $Arguments) { $pinfo.ArgumentList.Add($arg) }
        }
    } else {
        $pinfo.FileName = $ExecutablePath
        foreach ($arg in $Arguments) { $pinfo.ArgumentList.Add($arg) }
    }

    # 2. Environment Variables Injection & Proxy Guarantee
    $proxy = if ($env:http_proxy) { $env:http_proxy } else { "http://127.0.0.1:10809" }
    foreach ($pk in @("http_proxy", "https_proxy", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "all_proxy", "grpc_proxy", "GRPC_PROXY")) {
        $pinfo.EnvironmentVariables[$pk] = $proxy
    }
    foreach ($k in $EnvironmentVariables.Keys) {
        $pinfo.EnvironmentVariables[$k] = [string]$EnvironmentVariables[$k]
    }

    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $pinfo
    $job = $null
    $started = $false
    $inputCancellation = [Threading.CancellationTokenSource]::new()
    $inputTask = $null
    $stdoutTask = $null
    $stdoutReader = $null
    $stderrReader = $null
    $stderrTask = $null
    $lineTask = $null
    $stdinClosed = $false
    $stdoutBuffer = [Text.StringBuilder]::new()
    $cleanupErrors = [Collections.Generic.List[string]]::new()
    $failure = $null
    $diagnosticVariable = Get-Variable StudioCliDiagnostic -Scope Script -ErrorAction SilentlyContinue
    $diagnostic = if ($diagnosticVariable) { $diagnosticVariable.Value } else { $null }
    $terminalDeadline = [long]::MaxValue
    $exitObserved = $false
    $lastHeartbeat = [long]0
    $launchKind=if ($ext -in @('.cmd','.bat')) {'CMD_WRAPPER'} elseif ($ext -eq '.ps1') {'POWERSHELL_WRAPPER'} else {'NATIVE'}
    $runtime = @{process=$process;job=$null;pid=$null;creationUnixMs=$null;handleRetained=$false;launchKind=$launchKind;stdout=$null;stderr=$null;stdinClosed=$false;inputTask=$null}
    try {
        if (-not ('DualAgentStudio.CliPipeReader' -as [type])) { Add-Type -Path (Join-Path $PSScriptRoot 'cli-pipe-reader.cs') }
        if ($IsWindows) {
            if (-not ('DualAgentStudio.CliProcessJob' -as [type])) {
                Add-Type -Path (Join-Path $PSScriptRoot 'cli-process-job.cs')
            }
            $job = [DualAgentStudio.CliProcessJob]::new()
        }
        if ($DeadlineUnixMs -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) { throw 'EXECUTION_TIMEOUT: CLI deadline exhausted before start.' }
        $started = $process.Start()
        if (-not $started) { throw 'AGENT_EXECUTION_FAILED: CLI did not start.' }
        # Retain the original OS handle. Cleanup never reopens a numeric PID.
        $null = $process.Handle
        if ($null -ne $job) { $job.Attach($process) }
        $runtime.job=$job;$runtime.pid=$process.Id;$runtime.handleRetained=$true
        $runtime.creationUnixMs=([DateTimeOffset]$process.StartTime.ToUniversalTime()).ToUnixTimeMilliseconds()
        if ($diagnostic) { $diagnostic.runtimeContext=$runtime }

        # Read/write tasks do I/O only. PowerShell callbacks always execute on
        # this calling runspace, interleaved with stdin and deadline checks.
        $stdoutReader = [DualAgentStudio.CliPipeReader]::new($process.StandardOutput, [bool]$OnStdoutLine, $OutputProtocol -eq 'CodexJson', $inputCancellation.Token)
        $stderrReader = [DualAgentStudio.CliPipeReader]::new($process.StandardError, $false, $false, $inputCancellation.Token)
        $stdoutTask = $stdoutReader.Completion
        $stderrTask = $stderrReader.Completion
        $runtime.stdout=$stdoutReader;$runtime.stderr=$stderrReader
        Send-CliPublicDiagnostic 'START'
        $inputDeadline = [Math]::Min($DeadlineUnixMs, [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + $StdinTimeoutMilliseconds)
        # Write bytes directly: no StreamWriter buffer/late synchronous flush
        # during Close, and no continuation can write after cleanup returns.
        $inputBytes = [Text.UTF8Encoding]::new($false).GetBytes($StdinText)
        if ($DeadlineUnixMs -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) { throw 'EXECUTION_TIMEOUT: CLI deadline exhausted before stdin write.' }
        $inputTask = $process.StandardInput.BaseStream.WriteAsync($inputBytes, 0, $inputBytes.Length, $inputCancellation.Token)
        $runtime.inputTask=$inputTask
        while ($true) {
            $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            if ($now -ge $DeadlineUnixMs) { throw "EXECUTION_TIMEOUT: $RoleName CLI timed out after $budgetMs milliseconds." }
            if ($diagnostic -and $now - $lastHeartbeat -ge 5000) {
                $lastHeartbeat = $now
                Send-CliPublicDiagnostic 'HEARTBEAT' $diagnostic.phase
            }
            if ($diagnostic -and $diagnostic.terminalReceived -and $terminalDeadline -eq [long]::MaxValue) {
                $terminalDeadline = [Math]::Min($DeadlineUnixMs, $now + $diagnostic.postTerminalExitMs)
            }
            if ($now -ge $terminalDeadline) { throw 'CLI_COMPLETION_EXIT_TIMEOUT: Terminal received but process/streams did not finish.' }
            if (-not $stdinClosed) {
                if ($inputTask.IsCompleted) {
                    try { $null = $inputTask.GetAwaiter().GetResult() }
                    catch { throw "STDIN_WRITE_FAILED: CLI did not receive the complete prompt: $($_.Exception.Message)" }
                    $process.StandardInput.Close()
                    $stdinClosed = $true
                    $runtime.stdinClosed=$true
                } elseif ($now -ge $inputDeadline) { throw 'STDIN_TIMEOUT: CLI did not consume the prompt.' }
            }
            # A finite batch prevents an always-ready stream starving input or
            # watchdog checks. Callback work must remain short and nonblocking.
            for ($batch = 0; $batch -lt 64 -and $OnStdoutLine; $batch++) {
                $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
                if ($now -ge $DeadlineUnixMs) { throw "EXECUTION_TIMEOUT: $RoleName CLI stdout drain exceeded its deadline." }
                if (-not $stdinClosed -and -not $inputTask.IsCompleted -and $now -ge $inputDeadline) { throw 'STDIN_TIMEOUT: CLI did not consume the prompt.' }
                $line = $null
                if (-not $stdoutReader.TryReadLine([ref]$line)) { break }
                $null = & $OnStdoutLine $line
                $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
                if ($now -ge $DeadlineUnixMs) { throw "EXECUTION_TIMEOUT: $RoleName CLI stdout callback exceeded its deadline." }
                if ($diagnostic -and $diagnostic.terminalReceived -and $terminalDeadline -eq [long]::MaxValue) {
                    $terminalDeadline = [Math]::Min($DeadlineUnixMs, $now + $diagnostic.postTerminalExitMs)
                }
                if ($now -ge $terminalDeadline) { throw 'CLI_COMPLETION_EXIT_TIMEOUT: Terminal received but process/streams did not finish.' }
                if (-not $process.StandardOutput.BaseStream.CanRead) { throw 'STDOUT_READ_FAILED: Output stream was closed.' }
            }
            if ($stdoutTask -and $stdoutTask.IsFaulted) { $stdoutTask.GetAwaiter().GetResult() }
            if ($stderrTask.IsFaulted) { $stderrTask.GetAwaiter().GetResult() }
            $outputComplete = $stdoutReader.Eof -and -not $stdoutReader.HasLines
            $stderrComplete = $stderrReader.Eof
            $newEof = $false
            $pv=Get-Variable StudioAgyPublicProof -Scope Script -ErrorAction SilentlyContinue
            foreach ($boundary in @(@('stdoutEof', $outputComplete), @('stderrEof', $stderrComplete))) {
                if ($boundary[1]) {
                    if ($diagnostic -and -not $diagnostic[$boundary[0]]) { $diagnostic[$boundary[0]]=$true; $newEof=$true }
                    if ($pv -and $pv.Value -and -not $pv.Value.value[$boundary[0]]) { $pv.Value.value[$boundary[0]]=$true; Save-AgyPublicProof $pv.Value }
                }
            }
            if ($newEof) { Send-CliPublicDiagnostic 'EOF' 'WAITING_CLI_EXIT' $true }
            if ($process.HasExited -and -not $exitObserved) {
                $exitObserved = $true
                $pv=Get-Variable StudioAgyPublicProof -Scope Script -ErrorAction SilentlyContinue
                if ($pv -and $pv.Value) { $pv.Value.value.nativeExitCode=$process.ExitCode; Save-AgyPublicProof $pv.Value }
                if ($diagnostic) { $diagnostic.processExited = $true }
                Send-CliPublicDiagnostic 'PROCESS_EXIT' 'WAITING_CLI_EXIT' $true
            }
            # Child exit is insufficient: finish input and drain callbacks and
            # stderr to EOF within the SAME absolute execution deadline.
            # Use the same EOF observation that was published above. A fresh
            # read here could exit just before publishing stderr's final EOF.
            if ($process.HasExited -and $stdinClosed -and $outputComplete -and $stderrComplete) { break }
            $remainingMs = [Math]::Min($DeadlineUnixMs, $(if ($stdinClosed) { $DeadlineUnixMs } else { $inputDeadline })) - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            if ($remainingMs -gt 0 -and -not $stdoutReader.HasLines -and
                -not ($stdoutTask.IsCompleted -and -not $stdoutReader.Eof) -and -not ($stderrTask.IsCompleted -and -not $stderrReader.Eof)) {
                Start-Sleep -Milliseconds ([int][Math]::Min(1, $remainingMs))
            }
        }
        if ($DeadlineUnixMs -le [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) { throw 'EXECUTION_TIMEOUT: CLI deadline exhausted during final drain.' }
        $null = $stdoutTask.GetAwaiter().GetResult()
        $null = $stderrTask.GetAwaiter().GetResult()
        $stdoutStr = $stdoutReader.Text
        $stderrStr = $stderrReader.Text
        $exitCode = $process.ExitCode
    } catch { $failure = $_; Send-CliPublicDiagnostic 'FAILURE' }
    finally {
        # Cancel then kill before closing stdin: disposing a writer with a pending
        # write must never block on a child that is no longer consuming input.
        try { $inputCancellation.Cancel() } catch { $cleanupErrors.Add($_.Exception.Message) }
        if ($null -ne $job) {
            try { $job.StopAndWait($DeadlineUnixMs) } catch { $cleanupErrors.Add($_.Exception.Message) }
            try { $job.Dispose() } catch { $cleanupErrors.Add($_.Exception.Message) }
        }
        if ($started) {
            try {
                if (-not $process.HasExited) { $process.Kill($true) }
                $cleanupWaitMs = [int][Math]::Max(0, [Math]::Min(5000, $DeadlineUnixMs - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()))
                if (-not $process.WaitForExit($cleanupWaitMs)) { throw 'PROCESS_TREE_CLEANUP_TIMEOUT: Original CLI is still active.' }
            } catch { $cleanupErrors.Add($_.Exception.Message) }
            # Kill releases pending pipe operations. Dispose the raw streams to
            # abort reads held open by a failed child, then observe every task.
            foreach ($stream in @($process.StandardInput.BaseStream, $process.StandardOutput, $process.StandardError)) {
                try { $stream.Dispose() } catch { $cleanupErrors.Add($_.Exception.Message) }
            }
        }
        if ($stdoutReader) { $stdoutReader.ReleaseWhenComplete() }
        if ($stderrReader) { $stderrReader.ReleaseWhenComplete() }
        foreach ($task in @($inputTask, $lineTask, $stdoutTask, $stderrTask)) {
            if ($null -eq $task) { continue }
            try {
                $cleanupWaitMs = [int][Math]::Max(0, [Math]::Min(1000, $DeadlineUnixMs - [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()))
                if (-not $task.IsCompleted -and -not $task.Wait($cleanupWaitMs)) { $cleanupErrors.Add('CLI_IO_CLEANUP_TIMEOUT: Pending pipe operation.') }
            } catch { $null = $task.Exception } # observed failed/cancelled I/O
            if ($task.IsCompleted) { try { $task.Dispose() } catch { $cleanupErrors.Add($_.Exception.Message) } }
            else { [DualAgentStudio.CliPipeReader]::ObserveCompletion($task) }
        }
        try { $inputCancellation.Dispose() } catch { $cleanupErrors.Add($_.Exception.Message) }
        try { $process.Dispose() } catch { $cleanupErrors.Add($_.Exception.Message) }
        if ($diagnostic) { $diagnostic.cleanupComplete = $cleanupErrors.Count -eq 0 }
        Send-CliPublicDiagnostic 'CLEANUP'
    }
    if ($cleanupErrors.Count) {
        $reason = if ($null -ne $failure) { $failure.Exception.Message } else { 'CLI_RESOURCE_CLEANUP_FAILED' }
        throw "$($reason): $($cleanupErrors -join '; ')"
    }
    if ($null -ne $failure) { throw $failure }

    if (-not $SuppressOutput -and -not $diagnostic -and -not [string]::IsNullOrEmpty($stdoutStr)) {
        Write-Host $stdoutStr.TrimEnd() -ForegroundColor Gray
    }
    if (-not $SuppressOutput -and -not $diagnostic -and -not [string]::IsNullOrEmpty($stderrStr)) {
        Write-Host $stderrStr.TrimEnd() -ForegroundColor DarkGray
    }

    return [ordered]@{
        ExitCode = $exitCode
        Stdout = $stdoutStr
        Stderr = $stderrStr
        Combined = ($stdoutStr + "`n" + $stderrStr).Trim()
    }
}

function Format-CopilotReasoningEffort {
    param([string]$effort)
    if ([string]::IsNullOrWhiteSpace($effort)) { return $null }
    $lower = $effort.Trim().ToLowerInvariant()
    switch ($lower) {
        { $_ -in @("none", "off", "disable", "disabled", "false") } { return "none" }
        { $_ -in @("minimal", "min") } { return "minimal" }
        { $_ -in @("low", "fast", "2048", "4096") } { return "low" }
        { $_ -in @("medium", "med", "8192", "16384") } { return "medium" }
        { $_ -in @("high", "think", "deepthink", "24576", "32768") } { return "high" }
        { $_ -in @("xhigh", "extra-high") } { return "xhigh" }
        { $_ -in @("max", "64000", "65536") } { return "max" }
        default {
            if ($lower -in @("none", "minimal", "low", "medium", "high", "xhigh", "max")) {
                return $lower
            }
            return "high"
        }
    }
}

function Format-AgyReasoningEffort {
    param([string]$effort)
    if ([string]::IsNullOrWhiteSpace($effort)) { return "" }
    $lower = $effort.Trim().ToLowerInvariant()
    switch ($lower) {
        { $_ -in @("none", "off", "disable", "disabled", "false", "0") } { return "" }
        { $_ -in @("low", "minimal", "min", "fast", "2048", "4096") } { return "low" }
        { $_ -in @("medium", "med", "8192", "16384") } { return "medium" }
        { $_ -in @("high", "max", "xhigh", "think", "deepthink", "24576", "32768", "64000", "65536") } { return "high" }
        default {
            if ($lower -in @("low", "medium", "high")) { return $lower }
            return "high"
        }
    }
}

function Format-ClaudeModel {
    param([string]$Model)
    if ([string]::IsNullOrWhiteSpace($Model)) { return "" }
    $m = $Model.ToLowerInvariant().Trim()
    if ($m -match "3-7-sonnet" -or $m -match "3.7-sonnet" -or $m -match "sonnet-5" -or $m -match "sonnet-4" -or $m -match "sonnet") {
        return "sonnet"
    }
    if ($m -match "opus") { return "opus" }
    if ($m -match "haiku") { return "haiku" }
    return $Model
}

function Get-ClaudeExecutable {
    $nativeCandidates = @(
        "$env:APPDATA\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe",
        "$env:LOCALAPPDATA\Programs\claude\claude.exe",
        "$env:USERPROFILE\.claude\bin\claude.exe"
    )
    foreach ($cand in $nativeCandidates) {
        if (Test-Path -LiteralPath $cand) { return $cand }
    }
    $claudeCmd = Get-Command "claude.exe", "claude", "claude.cmd", "claude.ps1" -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($claudeCmd) { return $claudeCmd.Source }
    return $null
}

function Sanitize-SessionId {
    param([string]$SessionId)
    if ([string]::IsNullOrWhiteSpace($SessionId)) { return $null }
    $trimmed = $SessionId.Trim()
    if ($trimmed -match '^[a-zA-Z0-9_-]{8,64}$') {
        return $trimmed
    }
    $cleaned = ($trimmed -replace '[^a-zA-Z0-9_-]', '')
    if ($cleaned.Length -ge 8) {
        if ($cleaned.Length -gt 64) { $cleaned = $cleaned.Substring(0, 64) }
        return $cleaned
    }
    return $null
}

function Resolve-EffectiveSessionId {
    param(
        [Parameter(Mandatory=$false)][string]$ExplicitId = "",
        [Parameter(Mandatory=$false)][string]$MailboxPath = "",
        [Parameter(Mandatory=$false)][string]$WorkspaceRoot = "",
        [Parameter(Mandatory=$false)][string]$Feature = "",
        [Parameter(Mandatory=$false)][string]$RoleName = "dev",
        [Parameter(Mandatory=$false)][switch]$ForceNew,
        [Parameter(Mandatory=$false)][switch]$AutoBind = $true
    )

    # 1. Explicit ID takes precedence if not forced new
    if (-not $ForceNew -and -not [string]::IsNullOrWhiteSpace($ExplicitId)) {
        $sanitized = Sanitize-SessionId $ExplicitId
        if (-not [string]::IsNullOrWhiteSpace($sanitized)) {
            return $sanitized
        }
    }

    # 2. Multi-tier resolution: Mailbox > requirement-discussion.json
    $isAutoBind = if ($AutoBind -is [System.Management.Automation.SwitchParameter]) { $AutoBind.IsPresent } else { [bool]$AutoBind }
    if (-not $ForceNew -and $isAutoBind) {
        # Check Mailbox
        if (-not [string]::IsNullOrWhiteSpace($MailboxPath) -and (Test-Path -LiteralPath $MailboxPath)) {
            try {
                $raw = [System.IO.File]::ReadAllText($MailboxPath, [System.Text.Encoding]::UTF8)
                $mb = $raw | ConvertFrom-Json
                $cand = if ($RoleName -eq "dev") { $mb.devSessionId } else {
                    if ($mb.reviewSessionId) { $mb.reviewSessionId } else { $mb.reviewerSessionId }
                }
                if (-not [string]::IsNullOrWhiteSpace($cand)) {
                    $cleanCand = Sanitize-SessionId $cand
                    if (-not [string]::IsNullOrWhiteSpace($cleanCand)) {
                        return $cleanCand
                    }
                }
            } catch {}
        }

        # Check Feature & Root Discussion
        if (-not [string]::IsNullOrWhiteSpace($WorkspaceRoot) -and (Test-Path -LiteralPath $WorkspaceRoot)) {
            if (-not [string]::IsNullOrWhiteSpace($Feature)) {
                $featDiscPath = Join-Path $WorkspaceRoot ".ai-workspace\specs\features\$Feature\discussion-history.json"
                if (Test-Path -LiteralPath $featDiscPath) {
                    try {
                        $fRaw = [System.IO.File]::ReadAllText($featDiscPath, [System.Text.Encoding]::UTF8)
                        $fDisc = $fRaw | ConvertFrom-Json
                        $cand = if ($RoleName -eq "dev") { $fDisc.devSessionId } else { $fDisc.reviewSessionId }
                        if (-not [string]::IsNullOrWhiteSpace($cand)) {
                            $cleanCand = Sanitize-SessionId $cand
                            if (-not [string]::IsNullOrWhiteSpace($cleanCand)) {
                                return $cleanCand
                            }
                        }
                    } catch {}
                }
            }

            $discPath = Join-Path $WorkspaceRoot "requirement-discussion.json"
            if (Test-Path -LiteralPath $discPath) {
                try {
                    $discRaw = [System.IO.File]::ReadAllText($discPath, [System.Text.Encoding]::UTF8)
                    $disc = $discRaw | ConvertFrom-Json
                    $cand = if ($RoleName -eq "dev") { $disc.devSessionId } else { $disc.reviewSessionId }
                    if (-not [string]::IsNullOrWhiteSpace($cand)) {
                        $cleanCand = Sanitize-SessionId $cand
                        if (-not [string]::IsNullOrWhiteSpace($cleanCand)) {
                            return $cleanCand
                        }
                    }
                } catch {}
            }
        }
    }

    # 3. Fallback to fresh UUIDv4
    return [guid]::NewGuid().ToString()
}

function Extract-JsonFromText {
    param([string]$Text)
    if ([string]::IsNullOrWhiteSpace($Text)) { return $null }

    $candidates = @()

    # 1. Try markdown code block extraction ```json ... ```
    if ($Text -match '(?ms)```(?:json)?\s*(\{\s*".*?"\s*:.*?\})\s*```') {
        $candidates += $Matches[1]
    }

    # 2. Try outer { ... } extraction
    if ($Text -match '(?ms)(\{.*\})') {
        $candidates += $Matches[1]
    }

    # 3. Direct JSON candidate
    $candidates += $Text

    foreach ($cand in $candidates) {
        try {
            $parsed = $cand | ConvertFrom-Json
            if ($null -ne $parsed -and $null -ne $parsed.PSObject.Properties['verdict'] -and -not [string]::IsNullOrWhiteSpace($parsed.verdict)) {
                $normVerdict = [string]$parsed.verdict.ToString().Trim().ToUpperInvariant()
                if ($normVerdict -in @("APPROVED", "REJECTED")) {
                    $parsed.verdict = $normVerdict
                    return $parsed
                }
            }
        } catch {}
    }

    return $null
}

function Extract-TestFailureSummary {
    param(
        [Parameter(Mandatory=$false)][string]$TestOutput = "",
        [Parameter(Mandatory=$false)][int]$MaxChars = 8192
    )

    if ([string]::IsNullOrWhiteSpace($TestOutput)) {
        return "Test gate failed with no console output."
    }

    $lines = $TestOutput -split "\r?\n"
    $interestingKeywords = @(
        'FAIL', 'FAILED', 'FAILURE', 'Error:', 'Exception', 'Assert', 'AssertionError',
        'StackTrace', 'Stack trace:', 'at ', 'Caused by:', 'SyntaxError', 'TypeError',
        'ReferenceError', 'NullReferenceException', 'BUILD FAILED', 'FAILURES!!!', 'ERR!'
    )

    $selectedIndices = [System.Collections.Generic.HashSet[int]]::new()
    for ($i = 0; $i -lt $lines.Length; $i++) {
        $lineText = $lines[$i]
        $matched = $false
        foreach ($kw in $interestingKeywords) {
            if ($lineText.IndexOf($kw, [System.StringComparison]::OrdinalIgnoreCase) -ge 0) {
                $matched = $true
                break
            }
        }
        if ($matched) {
            $start = [Math]::Max(0, $i - 3)
            $end = [Math]::Min($lines.Length - 1, $i + 3)
            for ($k = $start; $k -le $end; $k++) {
                [void]$selectedIndices.Add($k)
            }
        }
    }

    $summaryBuilder = [System.Text.StringBuilder]::new()
    if ($selectedIndices.Count -gt 0) {
        $sortedIndices = $selectedIndices | Sort-Object
        $lastIdx = -2
        foreach ($idx in $sortedIndices) {
            if ($idx -gt ($lastIdx + 1) -and $lastIdx -ge 0) {
                [void]$summaryBuilder.AppendLine("...")
            }
            [void]$summaryBuilder.AppendLine($lines[$idx])
            $lastIdx = $idx
            if ($summaryBuilder.Length -ge $MaxChars) { break }
        }
    } else {
        $count = [Math]::Min(50, $lines.Length)
        for ($i = 0; $i -lt $count; $i++) {
            [void]$summaryBuilder.AppendLine($lines[$i])
            if ($summaryBuilder.Length -ge $MaxChars) { break }
        }
    }

    $res = $summaryBuilder.ToString().Trim()
    if ($res.Length -gt $MaxChars) {
        $res = $res.Substring(0, $MaxChars) + "`n... [Test error output truncated to $MaxChars chars]"
    }
    return $res
}

function Get-SafeWorkspaceDiff {
    param(
        [Parameter(Mandatory=$true)][string]$WorkspacePath,
        [Parameter(Mandatory=$false)][int]$MaxTotalChars = 64000,
        [Parameter(Mandatory=$false)][int]$MaxFileBytes = 262144
    )

    $diffOutput = [System.Text.StringBuilder]::new()
    $blacklistPatterns = @(
        '\.lock$', 'package-lock\.json$', 'pnpm-lock\.yaml$',
        '\.jar$', '\.exe$', '\.dll$', '\.png$', '\.jpg$', '\.jpeg$', '\.gif$', '\.ico$',
        'node_modules[\\/]', '\.git[\\/]', 'build[\\/]', 'target[\\/]', 'dist[\\/]',
        'review-mailbox\.json$', 'projects\.json$', '\.log$', '\.tmp$'
    )

    Push-Location $WorkspacePath
    try {
        # Check if workspace is a git repo
        [void](git rev-parse --is-inside-work-tree 2>&1)
        if ($LASTEXITCODE -ne 0) {
            return "[Workspace is not a git repository or has no version control initialized. Diff inspection skipped.]"
        }

        # Check if HEAD exists (first commit created)
        $hasHead = $false
        [void](git rev-parse --verify HEAD 2>&1)
        if ($LASTEXITCODE -eq 0) { $hasHead = $true }

        # 1. Tracked Changes - File by File Stream using standard line output (avoiding NUL truncation)
        if ($hasHead) {
            $changedFilesRaw = git diff --name-only HEAD 2>&1 | Out-String
            if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($changedFilesRaw)) {
                $filesList = $changedFilesRaw -split "\r?\n"
                foreach ($relFile in $filesList) {
                    $relFile = $relFile.Trim()
                    if ([string]::IsNullOrWhiteSpace($relFile)) { continue }
                    $normalized = $relFile.Replace('\', '/')

                    $isBlacklisted = $false
                    foreach ($p in $blacklistPatterns) {
                        if ($normalized -match $p) { $isBlacklisted = $true; break }
                    }
                    if ($isBlacklisted) { continue }

                    $fullPath = Join-Path $WorkspacePath $relFile
                    if (Test-Path -LiteralPath $fullPath -PathType Leaf) {
                        $item = Get-Item -LiteralPath $fullPath
                        if ($item.Length -gt $MaxFileBytes) {
                            [void]$diffOutput.AppendLine("`n=== Tracked File: $relFile (Size: $($item.Length) bytes) - Exceeded 256KB limit, diff skipped ===")
                            continue
                        }
                    } else {
                        # File deleted or moved; check size in HEAD via git cat-file -s
                        $headSizeRaw = git cat-file -s "HEAD:$normalized" 2>&1 | Out-String
                        if ($LASTEXITCODE -eq 0 -and [int64]::TryParse($headSizeRaw.Trim(), [ref]$null)) {
                            $headSize = [int64]$headSizeRaw.Trim()
                            if ($headSize -gt $MaxFileBytes) {
                                [void]$diffOutput.AppendLine("`n=== Tracked File: $relFile (Deleted from HEAD, Size: $headSize bytes) - Exceeded 256KB limit, diff skipped ===")
                                continue
                            }
                        }
                    }

                    $fileDiff = git diff HEAD -- $relFile 2>&1 | Out-String
                    if (-not [string]::IsNullOrWhiteSpace($fileDiff)) {
                        if ($fileDiff.Length -gt $MaxFileBytes) {
                            [void]$diffOutput.AppendLine("`n=== Tracked File: $relFile (Diff size: $($fileDiff.Length) chars) - Exceeded 256KB limit, diff skipped ===")
                        } else {
                            [void]$diffOutput.AppendLine($fileDiff)
                        }
                    }

                    if ($diffOutput.Length -ge $MaxTotalChars) { break }
                }
            }
        }

        # 2. Untracked Files - File by File Stream
        if ($diffOutput.Length -lt $MaxTotalChars) {
            $untrackedStat = git status --porcelain -uall 2>&1 | Out-String -Stream
            foreach ($uLine in $untrackedStat) {
                if ($uLine.Trim() -match '^\?\?\s+(.*)$') {
                    $uPath = $Matches[1].Trim().Trim('"')
                    $normalizedU = $uPath.Replace('\', '/')

                    $isBlacklisted = $false
                    foreach ($p in $blacklistPatterns) {
                        if ($normalizedU -match $p) { $isBlacklisted = $true; break }
                    }
                    if ($isBlacklisted) { continue }

                    $fullUPath = Join-Path $WorkspacePath $uPath
                    if (Test-Path -LiteralPath $fullUPath -PathType Leaf) {
                        $item = Get-Item -LiteralPath $fullUPath
                        if ($item.Length -gt $MaxFileBytes) {
                            [void]$diffOutput.AppendLine("`n=== Untracked File: $uPath (Size: $($item.Length) bytes) - Exceeded 256KB limit, skipped ===")
                        } else {
                            try {
                                $content = [System.IO.File]::ReadAllText($fullUPath, [System.Text.Encoding]::UTF8)
                                [void]$diffOutput.AppendLine("`n=== Untracked File: $uPath ===`n$content")
                            } catch {}
                        }
                    }
                }
                if ($diffOutput.Length -ge $MaxTotalChars) { break }
            }
        }
    } finally {
        Pop-Location
    }

    $finalStr = $diffOutput.ToString()
    if ($finalStr.Length -gt $MaxTotalChars) {
        $finalStr = $finalStr.Substring(0, $MaxTotalChars) + "`n`n[WARNING: Git diff truncated at $MaxTotalChars characters to protect Reviewer context window. Remaining changes omitted.]"
    }

    return $finalStr
}

function Write-MailboxState {
    param(
        [Parameter(Mandatory=$true)][string]$MailboxPath,
        [Parameter(Mandatory=$true)][object]$StateObj
    )
    $parent = Split-Path -Parent $MailboxPath
    if (-not [string]::IsNullOrWhiteSpace($parent) -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $json = $StateObj | ConvertTo-Json -Depth 100
    $tmp = $MailboxPath + ".tmp_" + [guid]::NewGuid().ToString("N")
    [System.IO.File]::WriteAllText($tmp, $json, [System.Text.UTF8Encoding]::new($false))
    [System.IO.File]::Move($tmp, $MailboxPath, $true)
}

function Read-MailboxState {
    param(
        [Parameter(Mandatory=$true)][string]$MailboxPath
    )
    if (-not (Test-Path -LiteralPath $MailboxPath)) { return $null }
    $raw = [System.IO.File]::ReadAllText($MailboxPath, [System.Text.Encoding]::UTF8)
    return ($raw | ConvertFrom-Json -Depth 100)
}

function Invoke-DevTurn {
    param(
        [Parameter(Mandatory=$true)][string]$Provider,
        [Parameter(Mandatory=$true)][string]$Prompt,
        [Parameter(Mandatory=$false)][int]$Round = 1,
        [Parameter(Mandatory=$false)][string]$SessionId,
        [Parameter(Mandatory=$false)][string]$Model,
        [Parameter(Mandatory=$false)][string]$ReasoningEffort,
        [Parameter(Mandatory=$false)][scriptblock]$CustomHook,
        [Parameter(Mandatory=$true)][string]$WorkspaceRoot
    )

    Write-Host "`n🛠️ [Round $Round] Waking Developer Agent (Provider: $Provider)..." -ForegroundColor Yellow

    if ($null -ne $CustomHook) {
        & $CustomHook -Prompt $Prompt -Round $Round -Model $Model -ReasoningEffort $ReasoningEffort
        return
    }

    try {
        Invoke-AgentText -Provider $Provider -Prompt $Prompt -WorkspaceRoot $WorkspaceRoot -Role 'dev' -Model $Model -ReasoningEffort $ReasoningEffort -SessionId $SessionId | Out-Null
    } catch { throw "DEV_AGENT_EXECUTION_FAILED: $($_.Exception.Message)" }
}

function Invoke-ReviewerTurn {
    param(
        [Parameter(Mandatory=$true)][string]$Provider,
        [Parameter(Mandatory=$true)][string]$OriginalTask,
        [Parameter(Mandatory=$false)][string]$GitDiff = "",
        [Parameter(Mandatory=$false)][int]$Round = 1,
        [Parameter(Mandatory=$false)][string]$SessionId,
        [Parameter(Mandatory=$false)][string]$Model,
        [Parameter(Mandatory=$false)][string]$ReasoningEffort,
        [Parameter(Mandatory=$false)][scriptblock]$CustomHook,
        [Parameter(Mandatory=$true)][string]$WorkspaceRoot
    )

    Write-Host "`n🔍 [Round $Round] Waking Reviewer Agent (Provider: $Provider)..." -ForegroundColor Magenta

    if ($null -ne $CustomHook) {
        $result = & $CustomHook -OriginalTask $OriginalTask -GitDiff $GitDiff -Round $Round -Model $Model -ReasoningEffort $ReasoningEffort
        return $result
    }

    $systemInstruction = @"
You are an independent Senior Software Architect and Security/Logic Auditor.
Workspace: $WorkspaceRoot
Original Task: $OriginalTask
Current Git Diff of changes:
$GitDiff

Analyze the code changes critically for boundary errors, concurrency risks, resource leaks, or specification mismatches.
You MUST output a valid JSON object matching this structure (no markdown fences, just JSON):
{
  "verdict": "APPROVED" or "REJECTED",
  "highestSeverity": "NONE"|"LOW"|"MEDIUM"|"HIGH"|"CRITICAL",
  "summary": "Concise review summary",
  "issues": [
    {
      "file": "path/to/file",
      "lineRange": "10-20",
      "severity": "HIGH",
      "problem": "Specific defect description",
      "fixSuggestion": "Concrete fix instructions"
    }
  ],
  "nextPromptForDev": "Clear instructions for the developer on what to fix"
}
"@

    try {
        $answer = Invoke-AgentText -Provider $Provider -Prompt $systemInstruction -WorkspaceRoot $WorkspaceRoot -Role 'review' -Model $Model -ReasoningEffort $ReasoningEffort -SessionId $SessionId
        $jsonObj = Extract-JsonFromText -Text $answer
        if ($null -eq $jsonObj) { throw "PROVIDER_OUTPUT_INVALID: Non-JSON review output." }
        return $jsonObj
    } catch { throw "REVIEWER_EXECUTION_FAILED: $($_.Exception.Message)" }
}

. (Join-Path $PSScriptRoot 'provider-adapters.ps1')

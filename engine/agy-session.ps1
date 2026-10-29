# AGY native continuation, isolated from pre-existing adapter transport edits.
function Initialize-AgyNativeSession {
    param(
        [object[]]$CliArguments, [string]$Prompt, [string]$WorkspaceRoot,
        [string]$Role, [string]$SessionId, [string]$SessionFile,
        [bool]$RequireSessionContinuation = $false, [string]$SchemaPolicy = '',
        [Collections.IDictionary]$ExpectedSchema
    )
    # Also works on HEAD's legacy --print '' arguments. Never change permissions,
    # model, effort, mode or deadline while ensuring the identity-bearing protocol.
    $transport = @($CliArguments)
    if ($transport -contains '--continue' -or $transport -contains '-c' -or $transport -contains '--conversation') { throw 'INVALID_AGY_ARGUMENTS: Unbound continuation arguments.' }
    $inputIndex = [Array]::IndexOf($transport, '--input-format')
    $outputIndex = [Array]::IndexOf($transport, '--output-format')
    if ($inputIndex -lt 0 -and $outputIndex -lt 0) {
        $printIndex = [Array]::IndexOf($transport, '--print')
        if ($printIndex -lt 0 -or $printIndex + 1 -ge $transport.Count -or $transport[$printIndex + 1] -cne '') { throw 'INVALID_AGY_ARGUMENTS: Expected stdin print transport.' }
        $list = [Collections.Generic.List[object]]::new()
        foreach ($arg in $transport) { $list.Add($arg) }
        $list.RemoveRange($printIndex, 2)
        $list.InsertRange($printIndex, [object[]]@('--input-format', 'stream-json', '--output-format', 'stream-json', '--print='))
        $transport = $list.ToArray()
    } elseif ($inputIndex + 1 -ge $transport.Count -or $outputIndex + 1 -ge $transport.Count -or
        $inputIndex -lt 0 -or $outputIndex -lt 0 -or $transport[$inputIndex + 1] -cne 'stream-json' -or
        $transport[$outputIndex + 1] -cne 'stream-json' -or $transport -notcontains '--print=') { throw 'INVALID_AGY_ARGUMENTS: Native identity requires stream-json transport.' }
    $binding = @{ version = 1; provider = 'antigravity'; workspaceRoot = [IO.Path]::GetFullPath($WorkspaceRoot); role = $Role; sessionId = $SessionId }
    if ($SchemaPolicy) { $binding.schemaPolicy = $SchemaPolicy }
    if ($SchemaPolicy -and (-not $ExpectedSchema -or $ExpectedSchema.Count -eq 0)) { throw 'INVALID_AGY_REVIEW_SCHEMA: Schema policy requires the expected contract.' }
    if ($ExpectedSchema -and -not $SchemaPolicy) { throw 'INVALID_AGY_REVIEW_SCHEMA: Expected schema requires a policy binding.' }
    $jsonEqual = if ($SchemaPolicy) { ${function:Test-AgyJsonEqual} } else { $null }
    $state = @{ id = $null; seenIdentity = $false; linesSeen = 0 }
    if ($RequireSessionContinuation -and -not $SessionId) { throw 'AGY_SESSION_REQUIRED: Multipart continuation requires a logical session.' }
    if ($SessionId -and (Test-Path -LiteralPath $SessionFile)) {
        try { $saved = Get-Content -LiteralPath $SessionFile -Raw | ConvertFrom-Json -AsHashtable } catch { throw 'AGY_SESSION_INVALID: Unreadable native session record.' }
        if ($saved -isnot [Collections.IDictionary]) { throw 'AGY_SESSION_INVALID: Expected bound native session record.' }
        if ($saved['schemaPolicy'] -cne $SchemaPolicy -and ($saved['schemaPolicy'] -or $SchemaPolicy)) { throw 'AGY_SESSION_BINDING_MISMATCH: Native schema policy cannot be added, removed or changed.' }
        foreach ($key in $binding.Keys) {
            if (-not $saved.Contains($key) -or $saved[$key] -cne $binding[$key]) { throw 'AGY_SESSION_BINDING_MISMATCH: Native session belongs to another workspace/provider/role/session.' }
        }
        if ($saved['state'] -cne 'CAPTURED' -or $saved['id'] -isnot [string] -or $saved['id'] -notmatch '^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$') { throw 'AGY_SESSION_INVALID: Native identity missing, invalid or poisoned by a mismatch.' }
        $state.id = $saved['id']
        $transport += @('--conversation', $state.id)
    } elseif ($RequireSessionContinuation) { throw 'AGY_SESSION_MISSING: Refusing stateless multipart continuation.' }
    $onLine = {
        param($line)
        if ([string]::IsNullOrWhiteSpace($line)) { return }
        $state.linesSeen++
        try { $event = $line | ConvertFrom-Json -AsHashtable } catch { throw 'INVALID_AGY_STREAM: Expected JSON events.' }
        if ($event -isnot [Collections.IDictionary] -or $event['event'] -isnot [string]) { throw 'INVALID_AGY_STREAM: Expected an event object.' }
        if ($event['event'] -eq 'error') { throw ('AGENT_EXECUTION_FAILED: Antigravity error event: ' + (@{code=$event['code'];message=$event['message'];error=$event['error']} | ConvertTo-Json -Depth 20 -Compress)) }
        # These identity fields are observed in actual init/step_update/result
        # protocol events. Ignore arbitrary tool payload strings and source data.
        $ids = @()
        if ($event['event'] -eq 'init') { $ids += ,$event['conversation_id'] }
        if ($event['event'] -in @('step_update', 'result')) {
            if ($event.Contains('conversation_id')) { $ids += ,$event['conversation_id'] }
            $payload = $event[$event['event']]
            if ($payload -is [Collections.IDictionary] -and $payload.Contains('conversation_id')) { $ids += ,$payload['conversation_id'] }
        }
        foreach ($id in $ids) {
            if ($id -isnot [string] -or $id -notmatch '^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$') { throw 'INVALID_AGY_CONVERSATION_ID: Missing or invalid protocol identity.' }
            if ($state.id -and $state.id -cne $id) {
                if ($SessionId) {
                    $invalid = @{} + $binding; $invalid.id = $state.id; $invalid.state = 'INVALID'; $invalid.reason = 'CONVERSATION_ID_MISMATCH'
                    Write-MailboxState -MailboxPath $SessionFile -StateObj $invalid
                }
                throw 'AGY_CONVERSATION_ID_MISMATCH: Refusing another native conversation.'
            }
            $state.id = $id
            if (-not $state.seenIdentity -and $SessionId) {
                $record = @{} + $binding; $record.id = $id; $record.state = 'CAPTURED'
                # Atomic persistence happens before the final answer, including
                # calls later interrupted, timed out or rejected by the engine.
                # CAPTURED is only an identity checkpoint, never a success or
                # approval receipt. Failed turns resume this exact context.
                Write-MailboxState -MailboxPath $SessionFile -StateObj $record
            }
            $state.seenIdentity = $true
        }
        if ($SchemaPolicy -and $event['event'] -eq 'init' -and $event['init'] -is [Collections.IDictionary] -and $event['init'].Contains('json_schema')) {
            if (-not (& $jsonEqual -Left $event['init']['json_schema'] -Right $ExpectedSchema)) { throw 'INVALID_AGY_REVIEW_SCHEMA: Native init echoed a different contract.' }
        }
    }.GetNewClosure()
    $complete = {
        param($stdout)
        $replay = $state.linesSeen -eq 0
        $results = @()
        foreach ($line in ($stdout -split "`n")) {
            if ([string]::IsNullOrWhiteSpace($line)) { continue }
            if ($replay) { & $onLine $line }
            try { $event = $line | ConvertFrom-Json -AsHashtable } catch { throw 'INVALID_AGY_STREAM: Expected JSON events.' }
            if ($event -isnot [Collections.IDictionary]) { throw 'INVALID_AGY_STREAM: Expected event objects.' }
            if ($event['event'] -eq 'result') { $results += ,$event['result'] }
        }
        if ($results.Count -ne 1 -or $results[0] -isnot [Collections.IDictionary] -or $results[0]['status'] -cne 'SUCCESS') { throw ('AGENT_EXECUTION_FAILED: Antigravity did not return one successful terminal result: ' + ($results | ConvertTo-Json -Depth 20 -Compress)) }
        if (($SessionId -or $SchemaPolicy) -and -not $state.seenIdentity) { throw 'AGY_SESSION_IDENTITY_MISSING: Cannot establish native reviewer context.' }
        if ($SchemaPolicy) {
            if ($results[0]['json_schema'] -isnot [Collections.IDictionary] -or -not (& $jsonEqual -Left $results[0]['json_schema'] -Right $ExpectedSchema)) { throw 'INVALID_AGY_REVIEW_SCHEMA: Native result must echo the exact current contract.' }
            $structured = $results[0]['structured_output']
            if ($structured -isnot [Collections.IDictionary] -or $structured.Count -eq 0) { throw 'INVALID_AGY_REVIEW_OUTPUT: Native SUCCESS requires a non-empty structured_output object.' }
            # Version 2 explicitly uses the documented native schema final result.
            # response may concatenate assistant text and finish rendering. It is
            # never an approval authority in schema mode, nor a JSON-copy fallback.
            # Receipts/source/evidence and bounded correction remain caller-owned.
            return (ConvertTo-Json -InputObject $structured -Depth 100 -Compress)
        }
        if ($results[0]['response'] -isnot [string] -or [string]::IsNullOrWhiteSpace($results[0]['response'])) { throw 'AGENT_OUTPUT_EMPTY: Antigravity returned no answer.' }
        return $results[0]['response']
    }.GetNewClosure()
    return @{ Arguments = $transport; Stdin = (@{ event = 'user'; message = @{ role = 'user'; content = $Prompt } } | ConvertTo-Json -Depth 4 -Compress) + "`n"; OnStdoutLine = $onLine; Complete = $complete }
}

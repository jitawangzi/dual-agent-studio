# Shared formatting aid only. Source/receipt/evidence validation stays in the caller.
function Get-AgyReviewOutput {
    param([string]$Kind = 'review', [string[]]$WholeChangeIds)
    if ($Kind -cnotin @('review', 'targeted', 'whole')) { throw 'INVALID_AGY_REVIEW_SCHEMA: Unknown review output kind.' }
    $catalogPath = Join-Path $PSScriptRoot 'agy-review-output.json'
    $bytes = [IO.File]::ReadAllBytes($catalogPath)
    $catalog = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json -AsHashtable
    if ($null -ne $WholeChangeIds) {
        if ($Kind -cne 'whole') { throw 'INVALID_WHOLE_CHANGE_IDS' }
        for ($i=0; $i -lt $WholeChangeIds.Count; $i++) { if ($WholeChangeIds[$i] -cne ('change-'+($i+1))) { throw 'INVALID_WHOLE_CHANGE_IDS' } }
        $changes=$catalog.whole.properties.changeReviews
        $changes.minItems=$WholeChangeIds.Count; $changes.maxItems=$WholeChangeIds.Count
        if ($WholeChangeIds.Count) { $changes.items.properties.id.enum=@($WholeChangeIds) }
    }
    # One native conversation legitimately moves from targeted verification to
    # overall review. Bind the schema family; part identities also bind the kind.
    $hasher = [Security.Cryptography.SHA256]::Create()
    try { $digest = ([BitConverter]::ToString($hasher.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant() }
    finally { $hasher.Dispose() }
    $familyPolicy = 'agy-review-output:' + $digest
    return @{ Schema = $catalog[$Kind]; Policy = $familyPolicy; KindPolicy = $familyPolicy + ':' + $Kind }
}
# JSON equality with ordinal property names/string values, ordered arrays and
# exact scalar types/values. Never depend on Hashtable enumeration (PS 7.0+).
function Test-AgyJsonEqual {
    param([AllowNull()]$Left, [AllowNull()]$Right)
    # Keep recursion local so the scriptblock can also be used inside the native
    # session's isolated GetNewClosure module without depending on caller scope.
    function Compare-AgyJsonValue {
    param([AllowNull()]$Left, [AllowNull()]$Right)
    if ($null -eq $Left -or $null -eq $Right) { return ($null -eq $Left -and $null -eq $Right) }
    if ($Left -is [Collections.IDictionary] -or $Right -is [Collections.IDictionary]) {
        if ($Left -isnot [Collections.IDictionary] -or $Right -isnot [Collections.IDictionary] -or $Left.Count -ne $Right.Count) { return $false }
        foreach ($key in $Left.Keys) {
            $match = @($Right.Keys | Where-Object { [string]$_ -ceq [string]$key })
            if ($match.Count -ne 1 -or -not (Compare-AgyJsonValue -Left $Left[$key] -Right $Right[$match[0]])) { return $false }
        }
        return $true
    }
    if ($Left -is [Collections.IList] -or $Right -is [Collections.IList]) {
        if ($Left -isnot [Collections.IList] -or $Right -isnot [Collections.IList] -or $Left.Count -ne $Right.Count) { return $false }
        for ($i = 0; $i -lt $Left.Count; $i++) { if (-not (Compare-AgyJsonValue -Left $Left[$i] -Right $Right[$i])) { return $false } }
        return $true
    }
    return ((ConvertTo-Json -InputObject $Left -Depth 30 -Compress) -ceq (ConvertTo-Json -InputObject $Right -Depth 30 -Compress))
    }
    return (Compare-AgyJsonValue -Left $Left -Right $Right)
}
function Confirm-AgyReviewSchemaFile {
    param([string]$Path, [Collections.IDictionary]$Expected)
    if (-not $Path -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw 'INVALID_AGY_REVIEW_SCHEMA: Missing invocation schema file.' }
    try { $actual = Get-Content -Raw -LiteralPath $Path | ConvertFrom-Json -AsHashtable -ErrorAction Stop }
    catch { throw 'INVALID_AGY_REVIEW_SCHEMA: Invalid JSON schema file.' }
    if (-not (Test-AgyJsonEqual -Left $actual -Right $Expected)) { throw 'INVALID_AGY_REVIEW_SCHEMA: Schema does not match the current review contract.' }
}

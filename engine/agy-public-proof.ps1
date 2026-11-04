function Save-AgyPublicProof {
    param($Proof)
    if (-not $Proof) { return }
    try {
        $json = ConvertTo-Json -InputObject $Proof.value -Depth 100 -Compress
        if ([Text.Encoding]::UTF8.GetByteCount($json) -gt 2097152) { throw 'PUBLIC_PROOF_BYTE_LIMIT' }
        $temporary=$Proof.path+'.tmp_'+[guid]::NewGuid().ToString('N')
        [IO.File]::WriteAllText($temporary,$json,[Text.UTF8Encoding]::new($false))
        # Retry only this same-byte atomic replacement under a transient Windows
        # handle conflict. No native call, result, EOF or verdict is replayed.
        for($attempt=0;;$attempt++) {
            try { [IO.File]::Move($temporary,$Proof.path,$true); break }
            catch {
                $cause=$_.Exception.GetBaseException(); $win32=$cause.HResult -band 65535
                if (-not $IsWindows -or $attempt -ge 3 -or $win32 -notin @(5,32,33)) { throw }
                Start-Sleep -Milliseconds (25 * [Math]::Pow(2,$attempt))
            }
        }
    } catch {
        $cause=$_.Exception.GetBaseException()
        throw ('PUBLIC_PROOF_PERSIST_FAILED: '+$cause.GetType().Name+' (hresult='+$cause.HResult+').')
    }
}

function Save-AgyPublicProof {
    param($Proof)
    if (-not $Proof) { return }
    try {
        $json = ConvertTo-Json -InputObject $Proof.value -Depth 100 -Compress
        if ([Text.Encoding]::UTF8.GetByteCount($json) -gt 2097152) { throw 'PUBLIC_PROOF_BYTE_LIMIT' }
        $temporary=$Proof.path+'.tmp_'+[guid]::NewGuid().ToString('N')
        [IO.File]::WriteAllText($temporary,$json,[Text.UTF8Encoding]::new($false))
        [IO.File]::Move($temporary,$Proof.path,$true)
    } catch { throw 'PUBLIC_PROOF_PERSIST_FAILED' }
}

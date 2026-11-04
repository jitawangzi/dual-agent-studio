'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),{spawn,spawnSync}=require('node:child_process');
const {createFixture}=require('./helpers/studio-fixture');
const {atomicJson}=require('../engine/run-store');
async function hold(f,target){
    const script=path.join(f.root,'hold.ps1');
    fs.writeFileSync(script,`param([string]$Target)
$ErrorActionPreference='Stop'
$handle=[IO.File]::Open($Target,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
try {[Console]::Out.WriteLine('LOCKED');[Console]::Out.Flush();$null=[Console]::In.ReadLine()}finally{$handle.Dispose()}
`);
    const child=spawn('pwsh',['-NoProfile','-File',script,target],{windowsHide:true});
    const closed=new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',code=>code===0?resolve():reject(Error('LOCK_FIXTURE_EXIT_'+code)));});
    await new Promise((resolve,reject)=>{child.stdout.on('data',b=>{if(b.toString().includes('LOCKED'))resolve();});child.on('error',reject);child.on('close',()=>reject(Error('LOCK_FIXTURE_EARLY_EXIT')));});
    let released=false;
    return {release:()=>{if(!released){released=true;child.stdin.end('\n');}},closed};
}
test('Windows atomic JSON replacement survives a real transient handle conflict without rewriting the prepared bytes', {skip:process.platform!=='win32'}, async t=>{
    const f=createFixture(t),target=path.join(f.root,'state.json');fs.writeFileSync(target,'{"original":true}');
    const holder=await hold(f,target),rename=fs.renameSync;let attempts=0,conflict;const prepared=[];
    const spy=t.mock.method(fs,'renameSync',(a,b)=>{attempts++;prepared.push({path:a,bytes:fs.readFileSync(a)});try{return rename(a,b);}catch(error){conflict=error.code;holder.release();throw error;}});
    try {atomicJson(target,{final:true});assert(attempts>1);assert(['EPERM','EACCES','EBUSY'].includes(conflict));assert.deepEqual(JSON.parse(fs.readFileSync(target)),{final:true});for(const item of prepared){assert.equal(item.path,prepared[0].path);assert.deepEqual(item.bytes,prepared[0].bytes);}}
    finally {spy.mock.restore();holder.release();await holder.closed;}
});
test('atomic JSON never retries an unrelated storage failure or discards its prepared evidence',t=>{
    const f=createFixture(t),target=path.join(f.root,'state.json'),original='{"original":true}';fs.writeFileSync(target,original);
    let attempts=0,serializations=0;const failure=Object.assign(Error('owned EIO fixture'),{code:'EIO'});
    t.mock.method(fs,'renameSync',()=>{attempts++;throw failure;});
    assert.throws(()=>atomicJson(target,{toJSON(){serializations++;return {final:true};}}),e=>e===failure);
    assert.equal(attempts,1);assert.equal(serializations,1);assert.equal(fs.readFileSync(target,'utf8'),original);
    const prepared=fs.readdirSync(f.root).filter(n=>n.startsWith('state.json.tmp_'));assert.equal(prepared.length,1);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root,prepared[0]))),{final:true});
});
test('Windows atomic JSON permanent conflicts fail boundedly and retain original plus failed prepared evidence', {skip:process.platform!=='win32'}, async t=>{
    const f=createFixture(t),target=path.join(f.root,'state.json'),old='{"original":true}';fs.writeFileSync(target,old);
    const holder=await hold(f,target),rename=fs.renameSync;let attempts=0;
    const spy=t.mock.method(fs,'renameSync',(a,b)=>{attempts++;return rename(a,b);});
    try {assert.throws(()=>atomicJson(target,{final:true}),e=>['EPERM','EACCES','EBUSY'].includes(e.code));assert.equal(attempts,4);assert.equal(fs.readFileSync(target,'utf8'),old);const tmp=fs.readdirSync(f.root).filter(n=>n.startsWith('state.json.tmp_'));assert.equal(tmp.length,1);assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root,tmp[0]))),{final:true});}
    finally {spy.mock.restore();holder.release();await holder.closed;}
});
test('PowerShell proof replacement survives transient handles but never accepts a permanent persistence failure', {skip:process.platform!=='win32'}, t=>{
    const f=createFixture(t),target=path.join(f.root,'proof.json'),script=path.join(f.root,'proof-test.ps1'),quote=s=>"'"+s.replace(/'/g,"''")+"'";
    fs.writeFileSync(script,`$ErrorActionPreference='Stop'
. ${quote(path.resolve(__dirname,'../engine/agy-public-proof.ps1'))}
Add-Type -TypeDefinition @'
using System.IO;
using System.Threading.Tasks;
public static class FixtureLockRelease {public static Task After(FileStream s,int ms) {return Task.Delay(ms).ContinueWith(_ => s.Dispose());}}
'@
$target=${quote(target)};[IO.File]::WriteAllText($target,'{"original":true}')
$lock=[IO.File]::Open($target,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
try {
 $release=[FixtureLockRelease]::After($lock,75)
 Save-AgyPublicProof @{path=$target;value=@{nativeExitCode=0;stdoutEof=$true;stderrEof=$true;accepted=$false}}
 $release.GetAwaiter().GetResult()
 $old=[IO.File]::ReadAllText($target);$saved=$old|ConvertFrom-Json -AsHashtable
 if($saved.nativeExitCode -ne 0 -or $saved.accepted -ne $false){throw 'INVALID_PROOF'}
 $lock=[IO.File]::Open($target,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
 try {Save-AgyPublicProof @{path=$target;value=@{accepted=$true}};throw 'PERMANENT_LOCK_ACCEPTED'}
 catch {if($_.Exception.Message -notmatch '^PUBLIC_PROOF_PERSIST_FAILED: UnauthorizedAccessException'){throw};$failure=$_.Exception.Message}
 if([IO.File]::ReadAllText($target) -cne $old){throw 'FAILED_WRITE_CHANGED_ORIGINAL'}
 @{transient=$true;permanent=$failure;accepted=$saved.accepted}|ConvertTo-Json -Compress
} finally {$lock.Dispose()}
`);
    const r=spawnSync('pwsh',['-NoProfile','-File',script],{windowsHide:true,encoding:'utf8',timeout:15000});
    assert.equal(r.status,0,r.stderr);const result=JSON.parse(r.stdout);assert(result.transient);assert.equal(result.accepted,false);assert.match(result.permanent,/hresult=-2147024891/);
});

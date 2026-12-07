'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('fs'),path=require('path'),crypto=require('crypto'),{spawnSync}=require('child_process');
const {createFixture}=require('./helpers/studio-fixture');
const {Workflow}=require('../engine/workflow'),{invokeAgent}=require('../engine/process-runner');
const W=require('../engine/whole-change-review');
const quote=s=>"'"+s.replace(/'/g,"''")+"'";
function git(root,args){return W.command(root,args).toString();}
function init(root){git(root,['init','-q']);git(root,['add','--all']);git(root,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Owned disposable fixture']);}
function fixture(t,options={}){
    const f=createFixture(t);fs.writeFileSync(path.join(f.workspace,'.gitignore'),'ignored/\n');
    for(const name of ['delete.js','rename.js','prior.js'])fs.writeFileSync(path.join(f.workspace,name),`module.exports='${name}';\n`);
    init(f.workspace);
    // Original staged, unstaged and untracked changes must survive byte-for-byte.
    fs.writeFileSync(path.join(f.workspace,'prior.js'),"module.exports='unrelated staged baseline';\n");git(f.workspace,['add','prior.js']);
    fs.appendFileSync(path.join(f.workspace,'prior.js'),'// unrelated worktree baseline\n');
    fs.writeFileSync(path.join(f.workspace,'prior-new.txt'),'unrelated original new file\n');
    const control=path.join(f.root,'control.json'),capture=path.join(f.root,'native-calls.jsonl');
    fs.writeFileSync(control,JSON.stringify(options));
    fs.writeFileSync(path.join(f.root,'agy.ps1'),`
trap { [IO.File]::WriteAllText(${quote(path.join(f.root,'sentinel-error.txt'))},($_ | Out-String)); exit 1 }
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$a=@($args);$cfg=Get-Content -Raw -LiteralPath ${quote(control)}|ConvertFrom-Json -AsHashtable
$schema=Get-Content -Raw -LiteralPath $a[[Array]::IndexOf($a,'--json-schema')+1]|ConvertFrom-Json -AsHashtable
$p=([Console]::In.ReadToEnd()|ConvertFrom-Json).message.content
$manifestPath=[regex]::Match($p,'(?m)^Task manifest \\(read ENTIRE JSON, full change inventory and baseline/current file inventories\\): (.+)$').Groups[1].Value.Trim()
if(!$manifestPath){throw 'SENTINEL_REACHED_WRONG_REVIEW_BOUNDARY'}
$artifactBoundary=[IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($manifestPath)).TrimEnd([char]92,[char]47)+[IO.Path]::DirectorySeparatorChar
function Read-ReviewMaterial([string]$file) {
  $full=[IO.Path]::GetFullPath($file)
  $boundary=[IO.Path]::GetFullPath(${quote(f.workspace)}).TrimEnd([char]92,[char]47)+[IO.Path]::DirectorySeparatorChar
  if (!$full.StartsWith($boundary,[StringComparison]::OrdinalIgnoreCase)) { throw 'AI_SOP_GUARD_EDIT_PATH_OUTSIDE_WORKSPACE' }
  if (!$full.StartsWith($artifactBoundary,[StringComparison]::OrdinalIgnoreCase)) { throw 'WHOLE_REVIEW_ARTIFACT_OUTSIDE_SCOPE' }
  return ,[IO.File]::ReadAllBytes($full)
}
# The old authoritative Studio path MUST fail the same boundary fixture.
$oldDenied=$false
try { $null=Read-ReviewMaterial ${quote(path.join(f.root,'state','outside-manifest.json'))} } catch { if ($_.Exception.Message -match 'AI_SOP_GUARD_EDIT_PATH_OUTSIDE_WORKSPACE') { $oldDenied=$true } else { throw } }
if (!$oldDenied) { throw 'BOUNDARY_GUARD_DID_NOT_REJECT_OUTSIDE' }
$insideUnscopedDenied=$false
try { $null=Read-ReviewMaterial ${quote(path.join(f.workspace,'app.js'))} } catch { if ($_.Exception.Message -match 'WHOLE_REVIEW_ARTIFACT_OUTSIDE_SCOPE') { $insideUnscopedDenied=$true } else { throw } }
if (!$insideUnscopedDenied) { throw 'UNSCOPED_MATERIAL_WAS_ALLOWED' }
$bytes=Read-ReviewMaterial $manifestPath;$m=[Text.Encoding]::UTF8.GetString($bytes)|ConvertFrom-Json -AsHashtable
$digest=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
$dir=[IO.Path]::GetDirectoryName($manifestPath)
$diff=Read-ReviewMaterial (Join-Path $dir $m.diff.artifact)
# The sentinel actually reads the complete local diff and all changed before/after
# blobs. This proves the invocation boundary and availability, never model insight.
$readBytes=0
foreach($c in $m.changes){foreach($e in @($c.before,$c.after)){if($e -and $e.sha256){$readBytes += (Read-ReviewMaterial (Join-Path $dir ('blobs/'+$e.sha256))).Length}}}
$gate=[regex]::Match($p,'(?m)^Read actual gate artifact in full: (.+)$').Groups[1].Value.Trim()
$gateBytes=(Read-ReviewMaterial $gate).Length
$null=Read-ReviewMaterial (Join-Path $dir $m.baseline.artifact)
$null=Read-ReviewMaterial (Join-Path $dir 'inventory.json')
$gitMap=Get-Content -Raw -LiteralPath (Join-Path $dir 'git-read.json')|ConvertFrom-Json
for($n=0;$n -lt $gitMap.repositories.Count;$n++) {
  $null=& node (Join-Path $dir 'git-read.js') $n status
  if($LASTEXITCODE -ne 0){throw 'SENTINEL_GIT_SNAPSHOT_READ_FAILED'}
}
[IO.File]::AppendAllText(${quote(capture)},((@{arguments=$a;prompt=$p;manifest=$m;schema=$schema;gitOptionalLocks=$env:GIT_OPTIONAL_LOCKS;gitSnapshotRoots=$gitMap.repositories.Count;oldOutsideDenied=$oldDenied;insideUnscopedDenied=$insideUnscopedDenied;diffBytes=$diff.Length;blobBytes=$readBytes;gateBytes=$gateBytes}|ConvertTo-Json -Depth 80 -Compress)+[char]10))
$conversationIndex=[Array]::IndexOf($a,'--conversation')
$id=if($conversationIndex -ge 0){$a[$conversationIndex+1]}else{[guid]::NewGuid().ToString('D')}
[Console]::Out.WriteLine((@{event='init';conversation_id=$id;init=@{json_schema=$schema}}|ConvertTo-Json -Depth 80 -Compress))
$report=@{reviewMode='whole-workspace-change';scopeIdentity=$digest;verdict='APPROVED';summary='Local injected sentinel only; no actual AGY or independent model judgment';scopeComplete=$true;acceptanceComplete=$true;coverage=@('Complete task diff and blobs read by sentinel');changeReviews=@($m.changes|ForEach-Object {@{id=$_.id;status='CHECKED';evidence=('Synthetic local read of '+$_.plane+' '+$_.path)}});crossFileAnalysis='Synthetic fixture verifies transport and scope only';limitations=@();acceptedLimitations=@();issues=@();verifications=@();acceptanceChecks=@()}
if($cfg.variant -eq 'incomplete'){$report.scopeComplete=$false}
if($cfg.variant -eq 'coverage'){$report.changeReviews=@()}
if($cfg.variant -eq 'invented70'){$report.changeReviews=@(0..69|ForEach-Object {@{id=('root:file-'+[Math]::Floor($_/2)+':'+@('worktree','index')[$_%2]);status='CHECKED';evidence='Invented alias fixture'}})}
if($cfg.variant -eq 'schema'){$null=$report.Remove('crossFileAnalysis')}
if($cfg.variant -eq 'segmented'){$report.materialPart=@{partId='fake'}}
if($cfg.variant -eq 'identity'){$id=[guid]::NewGuid().ToString('D')}
if($cfg.variant -eq 'mutate'){[IO.File]::AppendAllText((Join-Path ${quote(f.workspace)} 'app.js'),'// forbidden mutation')}
if($cfg.variant -eq 'reject-first' -and $m.changes.Count -gt 0){
  $prior=@(Get-Content -LiteralPath ${quote(capture)}).Count
  if($prior -eq 1){$report.verdict='REJECTED';$report.issues=@(@{file='app.js';lineRange='1';severity='HIGH';problem='Sentinel simulated pending bug';evidence='Synthetic first-round behavior';acceptance='Second full review must retain all original scope';fixSuggestion='Apply fixture fix'})}
  else{$report.verifications=@(@{id='BUG-0001';result='RESOLVED';evidence='Synthetic second full task diff read'})}
}
[Console]::Out.WriteLine((@{event='result';result=@{status='SUCCESS';conversation_id=$id;structured_output=$report;json_schema=$schema}}|ConvertTo-Json -Depth 80 -Compress))
[Console]::Out.Flush()
if($cfg.variant -eq 'nonzero'){exit 7}
if($cfg.variant -eq 'hang'){Start-Sleep -Seconds 60}
`);
    if(process.platform!=='win32')fs.writeFileSync(path.join(f.root,'agy'),'#!/bin/sh\nexec pwsh -NoProfile -File "$(dirname "$0")/agy.ps1" "$@"\n',{mode:0o755});
    const old=process.env.PATH;process.env.PATH=f.root+path.delimiter+old;t.after(()=>{process.env.PATH=old;});
    let run;const roles=[];
    const w=new Workflow(f.store,{agent:async(req,opts)=>{
        roles.push(req.role);
        if(req.role==='dev'){
            if(options.develop)await options.develop(f,run);
            else fs.writeFileSync(path.join(f.workspace,'app.js'),`module.exports=${run.round};\n`);
            return JSON.stringify({summary:'Owned fixture changes',needsDecision:false,fixes:[]});
        }
        if(options.beforeReview)await options.beforeReview(f,run,opts);
        let result;try{result=await invokeAgent(req,opts);}catch(error){if(fs.existsSync(path.join(f.root,'sentinel-error.txt')))error.message+=' '+fs.readFileSync(path.join(f.root,'sentinel-error.txt'),'utf8');throw error;}
        if(options.afterReview)await options.afterReview(f,run,opts);
        return result;
    }});
    const config={workspaceRoot:f.workspace,mode:'direct',taskPrompt:'Inspect the complete task delta and its cross-file behavior',verifyCommand:'node --check app.js',reviewMode:W.MODE,
        devProvider:'mock',reviewProvider:'antigravity',reviewModel:'gemini-3.8-flash-high',reviewReasoningEffort:'high',maxRounds:1,cleanRoundsRequired:1,timeoutSeconds:120,reviewLiveness:{autoRecover:false,maxRunSeconds:120}};
    return {...f,w,roles,config,control,calls:()=>fs.existsSync(capture)?fs.readFileSync(capture,'utf8').trim().split('\n').map(JSON.parse):[],create:more=>(run=w.create({...config,...more})),set:value=>fs.writeFileSync(control,JSON.stringify(value))};
}
async function finish(f,run=f.create()){f.w.launch(run);await f.w.active.promise;return f.store.read('runs',run.id);}
test('real Workflow makes exactly one native invocation for large complete task delta; preserves original index and unrelated dirty files',async t=>{
    const f=fixture(t,{develop:({workspace})=>{
        for(let i=0;i<24;i++)fs.writeFileSync(path.join(workspace,`large-${i}.js`),`// task source ${i}\n`+'// complete source bytes and context\n'.repeat(1800));
        fs.writeFileSync(path.join(workspace,'app.js'),'module.exports=2;\n');git(workspace,['add','app.js']);fs.appendFileSync(path.join(workspace,'app.js'),'// additional unstaged task change\n');
        fs.unlinkSync(path.join(workspace,'delete.js'));fs.renameSync(path.join(workspace,'rename.js'),path.join(workspace,'renamed.js'));
        fs.writeFileSync(path.join(workspace,'binary.dat'),Buffer.from([0,1,2,3]));
    }});
    const prior=fs.readFileSync(path.join(f.workspace,'prior.js'));
    const staged=git(f.workspace,['show',':prior.js']);
    const run=await finish(f);assert.equal(run.status,'APPROVED',run.error);assert.deepEqual(f.roles,['dev','review']);
    const calls=f.calls();assert.equal(calls.length,1);const c=calls[0];assert(c.diffBytes>1000000);assert(c.blobBytes>1000000);assert(c.gateBytes>0);assert(c.oldOutsideDenied);assert(c.insideUnscopedDenied);assert.equal(c.schema.properties.changeReviews.minItems,c.manifest.changes.length);assert.equal(c.schema.properties.changeReviews.maxItems,c.manifest.changes.length);assert.deepEqual(c.schema.properties.changeReviews.items.properties.id.enum,c.manifest.changes.map(c=>c.id));
    assert(c.prompt.length<10000);assert(!/MATERIAL_PART|CHECKPOINT_ACK_REQUIRED|RECONCILIATION_REQUIRED|PUBLIC_RECONCILIATION_REQUIRED/.test(c.prompt));
    const changes=c.manifest.changes;const mirror=run.wholeReviewStage.directory;const expectedBlobs=[...new Set(changes.flatMap(c=>[c.before,c.after]).filter(e=>e?.sha256).map(e=>e.sha256))].sort();assert.deepEqual(fs.readdirSync(path.join(mirror,'blobs')).sort(),expectedBlobs);assert(!fs.existsSync(path.join(mirror,'server.js')));assert(changes.some(e=>e.path==='app.js'&&e.plane==='index'));assert(changes.some(e=>e.path==='app.js'&&e.plane==='worktree'));
    assert(changes.some(e=>e.path==='delete.js'&&e.operation==='DELETE'));assert(changes.some(e=>e.path==='rename.js'&&e.operation==='DELETE'));
    assert(changes.some(e=>e.path==='renamed.js'&&e.renameCandidates.includes('rename.js')));assert(changes.some(e=>e.path==='binary.dat'&&e.operation==='ADD'));
    assert(!changes.some(e=>e.path.startsWith('prior')));assert.deepEqual(fs.readFileSync(path.join(f.workspace,'prior.js')),prior);assert.equal(git(f.workspace,['show',':prior.js']),staged);
    assert.equal(run.materialReviewProgress,undefined);assert.equal(run.reviewEpoch,undefined);assert.equal(run.reviewMaterials,undefined);assert.equal(run.history.length,1);
    assert.equal(run.lastReview.changeReviews.length,changes.length);assert.equal(run.config.reviewLiveness.autoRecover,false);
    const proof=JSON.parse(fs.readFileSync(path.join(f.store.root,'runs',run.id,fs.readdirSync(path.dirname(f.store.file('runs',run.id))).find(n=>n.endsWith('.public-result.json')))));
    assert.equal(proof.nativeExitCode,0);assert(proof.stdoutEof&&proof.stderrEof);assert(proof.accepted);assert.equal(proof.nativeInvocation.model,f.config.reviewModel);assert.equal(proof.nativeInvocation.hardWriteSandbox,false);
    assert(c.arguments.includes('--mode')&&c.arguments.includes('plan'));assert(!c.arguments.includes('--conversation'));
    assert.equal(c.gitOptionalLocks,'0');assert.equal(c.gitSnapshotRoots,c.manifest.roots.length);
    if(process.env.STUDIO_WHOLE_PROOF_DIR){fs.mkdirSync(process.env.STUDIO_WHOLE_PROOF_DIR,{recursive:true});fs.writeFileSync(path.join(process.env.STUDIO_WHOLE_PROOF_DIR,'large-fixture-proof.json'),JSON.stringify({synthetic:true,run,callCount:calls.length,promptChars:c.prompt.length,diffBytes:c.diffBytes,blobBytes:c.blobBytes,gateBytes:c.gateBytes,changes,proof},null,2));}
});
for(const variant of ['incomplete','coverage','schema','segmented','identity','mutate','nonzero','hang'])test(`whole native ${variant} fails closed without correction/recovery/summary`,async t=>{
    const f=fixture(t,{variant});const run=await finish(f);assert.equal(run.status,'FAILED',run.error);assert.equal(f.calls().length,1);assert.equal(run.cleanRounds,0);assert.equal(run.lastReview,null);assert.deepEqual(f.roles,['dev','review']);
    assert.throws(()=>f.w.resume(run.id),/WHOLE_REVIEW_EXPLICIT_NEW_ROUND_REQUIRED/);
    if(variant==='hang'){assert.match(run.error,/CLI_COMPLETION_EXIT_TIMEOUT/);const directory=path.dirname(f.store.file('runs',run.id)),file=fs.readdirSync(directory).find(n=>n.endsWith('.public-result.json')),p=JSON.parse(fs.readFileSync(path.join(directory,file)));assert.equal(p.accepted,false);assert.equal(p.nativeExitCode,null);}
});
test('no EOF proof, missing proof, provider/model mismatch, config and gate tampering cannot be accepted',async t=>{
    for(const change of ['stdoutEof','stderrEof','model','missing','config','gate']){
        const f=fixture(t,{afterReview:(_f,run,opts)=>{
            if(change==='config'){run.config.scope='tampered scope';return;}
            if(change==='gate'){fs.appendFileSync(f.store.file('runs',run.id,run.testGate.artifact),'tampered gate');return;}
            if(change==='missing'){fs.unlinkSync(opts.publicProofPath);return;}
            const p=JSON.parse(fs.readFileSync(opts.publicProofPath));if(change==='model')p.nativeInvocation.model='wrong-model';else p[change]=false;
            fs.writeFileSync(opts.publicProofPath,JSON.stringify(p));
        }});
        const run=await finish(f);assert.equal(run.status,'FAILED',change+': '+run.error);assert.equal(f.calls().length,1);assert.equal(run.lastReview,null);
    }
});
test('fix round reviews complete original task scope and unresolved prior issues in one new invocation',async t=>{
    const f=fixture(t,{variant:'reject-first',develop:({workspace},run)=>{
        fs.writeFileSync(path.join(workspace,'app.js'),`module.exports=${run.round+1};\n`);
        if(run.round===1)fs.writeFileSync(path.join(workspace,'first-round.js'),'module.exports=1;\n');
        else fs.writeFileSync(path.join(workspace,'fix-round.js'),'module.exports=2;\n');
    }});
    const run=await finish(f,f.create({maxRounds:2}));assert.equal(run.status,'APPROVED',run.error);assert.deepEqual(f.roles,['dev','review','dev','review']);
    const calls=f.calls();assert.equal(calls.length,2);assert(calls[1].manifest.changes.some(c=>c.path==='first-round.js'));assert(calls[1].manifest.changes.some(c=>c.path==='fix-round.js'));
    assert(calls[1].prompt.includes('BUG-0001'));assert.equal(calls[0].manifest.startIdentity,calls[1].manifest.startIdentity);assert.equal(run.history.length,2);
});
test('nested real repositories each contribute index/worktree task delta',async t=>{
    const f=fixture(t,{develop:({workspace})=>{for(const name of ['server','protocol','specs','context'])fs.appendFileSync(path.join(workspace,name,'child.js'),'// task nested edit\n');}});
    fs.mkdirSync(path.join(f.workspace,'.ai-workspace'));fs.writeFileSync(path.join(f.workspace,'.ai-workspace','unrelated'),'keep');
    for(const name of ['server','protocol','specs','context']){const root=path.join(f.workspace,name);fs.mkdirSync(root);fs.writeFileSync(path.join(root,'child.js'),`module.exports='${name}';\n`);init(root);}
    const run=await finish(f);assert.equal(run.status,'APPROVED',run.error);const m=f.calls()[0].manifest;assert.equal(m.roots.length,5);assert.equal(new Set(m.changes.map(c=>c.root)).size,4);assert.equal(f.calls().length,1);assert.equal(fs.readFileSync(path.join(f.workspace,'.ai-workspace','unrelated'),'utf8'),'keep');assert(!m.changes.some(c=>c.path.includes('.ai-workspace')));
});
test('controller workflow defaults to whole mode, parks before gate, and validates frozen handoff before one review',async t=>{
    const f=fixture(t);const run=await finish(f,f.create({controllerManagedReview:true,reviewMode:undefined}));
    assert.equal(run.config.reviewMode,W.MODE);assert.equal(run.phase,'CONTROLLER_REVIEW_HANDOFF');assert.equal(run.status,'NEEDS_ATTENTION');assert.equal(run.testGate,null);assert.equal(f.calls().length,0);
    assert.throws(()=>f.w.decide(run.id,{note:'continue'}),/CONTROLLER_MATERIAL_PREPARATION_REQUIRED/);
    f.w.decide(run.id,{note:'Prepared whole-task scope',controllerReviewPrepared:true,reviewMaterials:{paths:[]}});await f.w.active.promise;
    const end=f.store.read('runs',run.id);assert.equal(end.status,'APPROVED',end.error);assert.deepEqual(f.roles,['dev','review']);
});
test('controller can import a digest-bound captured task start for one actual review of completed work; old verdicts are not imported',async t=>{
    const f=fixture(t),owned=[{root:f.workspace,path:'app.js'}];
    const original=await finish(f,f.create({taskOwnership:owned}));assert.equal(original.status,'APPROVED',original.error);
    const priorPath=f.store.file('runs',original.id,original.wholeTaskBaseline.artifact);
    const second=f.create({mode:'audit',taskOwnership:owned,reviewBaseline:{path:priorPath,digest:original.wholeTaskBaseline.digest}});
    const run=await finish(f,second);assert.equal(run.status,'APPROVED',run.error);assert.equal(run.history.length,1);assert.equal(run.bugs.length,0);
    const calls=f.calls();assert.equal(calls.length,2);assert(calls[1].manifest.changes.some(c=>c.path==='app.js'));assert.equal(calls[0].manifest.startIdentity,calls[1].manifest.startIdentity);
    assert.throws(()=>f.create({mode:'audit',taskOwnership:owned,reviewBaseline:{path:priorPath,digest:'0'.repeat(64)}}),/BASELINE_DIGEST_MISMATCH/);
});
test('explicit ignored generated source is captured and gate/source drift fails before reviewer launch',async t=>{
    const f=fixture(t,{develop:({workspace})=>{fs.mkdirSync(path.join(workspace,'ignored'));fs.writeFileSync(path.join(workspace,'ignored','generated.dat'),Buffer.from([0,4,5]));}});
    const run=await finish(f,f.create({taskOwnership:[{root:f.workspace,path:'ignored/generated.dat'}]}));assert.equal(run.status,'APPROVED',run.error);assert(f.calls()[0].manifest.changes.some(c=>c.path==='ignored/generated.dat'));
    const g=fixture(t);g.w.command=async()=>{fs.appendFileSync(path.join(g.workspace,'app.js'),'// gate changed source');return {code:0,stdout:'passing-looking gate',stderr:''};};
    const failed=await finish(g);assert.equal(failed.status,'FAILED');assert.match(failed.error,/SOURCE_CHANGED_DURING_GATE/);assert.equal(g.calls().length,0);
});
test('baseline, ownership, handoff source and gate mutations fail clearly',async t=>{
    const f=fixture(t);let run=f.create({controllerManagedReview:true});run=await finish(f,run);
    fs.appendFileSync(path.join(f.workspace,'app.js'),'// drift');assert.throws(()=>f.w.decide(run.id,{note:'release',controllerReviewPrepared:true,reviewMaterials:{}}),/HANDOFF_SOURCE_DRIFT/);
    const other=fixture(t);const start=other.create({taskOwnership:[{root:other.workspace,path:'unrelated-only.js'}]});const failed=await finish(other,start);assert.equal(failed.status,'FAILED');assert.match(failed.error,/OWNERSHIP_AMBIGUOUS/);assert.equal(other.calls().length,0);
    const third=fixture(t),created=third.create();fs.appendFileSync(third.store.file('runs',created.id,created.wholeTaskBaseline.artifact),' ');const bad=await finish(third,created);assert.match(bad.error,/ARTIFACT_DRIFT/);assert.equal(third.roles.length,0);
});
test('one-call normalization rejects segmented contexts, corrections, repeated clean review, and recovery',t=>{
    const f=fixture(t);
    for(const more of [{reviewContexts:{}},{reviewOutputCorrections:1},{cleanRoundsRequired:2},{reviewLiveness:{autoRecover:true}}])assert.throws(()=>f.create(more),/SINGLE_INVOCATION_REQUIRED/);
    assert.throws(()=>f.create({acceptedReviewLimitations:['Required artifact denied']}),/INVALID_ACCEPTED_REVIEW_LIMITATIONS/);
    assert.throws(()=>f.create({controllerManagedReview:true,reviewMode:'segmented'}),/CONTROLLER_WHOLE_REVIEW_REQUIRED/);
});
test('HTTP whole-mode controller configuration parks, releases and returns one native final report',async t=>{
    const f=fixture(t),old=process.env.STUDIO_DATA_DIR;process.env.STUDIO_DATA_DIR=path.join(f.root,'http-store');
    const {server}=require('../server');await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const base=`http://127.0.0.1:${server.address().port}`;
    // Each loopback request owns its connection. Long synchronous Git/material
    // reads in this same process must not race a pooled socket's idle expiry.
    // A failed request still fails this test immediately, with its actual cause.
    const request=async(route,body)=>{try{const r=await fetch(base+route,body===undefined?{headers:{Connection:'close'}}:{method:'POST',headers:{'Content-Type':'application/json',Connection:'close'},body:JSON.stringify(body)});return {code:r.status,value:await r.json()};}catch(error){t.diagnostic(JSON.stringify({route,serverListening:server.listening,error:error.message,cause:error.cause?.message,code:error.cause?.code}));throw error;}};
    t.after(async()=>{await request('/api/stop',{});await new Promise(resolve=>server.close(resolve));if(old===undefined)delete process.env.STUDIO_DATA_DIR;else process.env.STUDIO_DATA_DIR=old;});
    const poll=async id=>{const deadline=Date.now()+60000;while(Date.now()<deadline){const r=await request('/api/runs/'+id);if(r.value.status!=='RUNNING'&&r.value.status!=='CREATED')return r.value;await new Promise(resolve=>setTimeout(resolve,100));}throw Error('WHOLE_HTTP_FIXTURE_TIMEOUT');};
    const created=await request('/api/runs',{...f.config,controllerManagedReview:true,reviewMode:undefined});assert.equal(created.code,202,JSON.stringify(created.value));
    const parked=await poll(created.value.runId);assert.equal(parked.phase,'CONTROLLER_REVIEW_HANDOFF');assert.equal(parked.testGate,null);assert.equal(parked.config.reviewMode,W.MODE);assert.equal(f.calls().length,0);
    const bad=await request(`/api/runs/${parked.id}/decision`,{note:'unprepared'});assert.equal(bad.code,400);
    const released=await request(`/api/runs/${parked.id}/decision`,{note:'Controller prepared exact whole task',controllerReviewPrepared:true,reviewMaterials:{paths:[]}});assert.equal(released.code,202,JSON.stringify(released.value));
    const final=await poll(parked.id);assert.equal(final.status,'APPROVED',final.error);assert.equal(final.lastReview.reviewMode,W.MODE);assert.equal(f.calls().length,1);
});
test('real local SVN working copy is explicitly rejected, never silently reviewed as partial Git scope',t=>{
    const f=createFixture(t),local=fs.mkdtempSync(path.join(f.root,'whole-svn-')),repo=path.join(local,'svn-repository');
    assert.equal(path.dirname(local),f.root); // retained and removed by the owned fixture hook
    const tool=(name,args)=>spawnSync(name,args,{encoding:'utf8',windowsHide:true,timeout:30000});
    const probe=tool('svnadmin',['--version','--quiet']);if(probe.error?.code==='ENOENT'){t.skip('SVN tools unavailable; runtime route explicitly fails unsupported');return;}
    assert.equal(tool('svnadmin',['create',repo]).status,0);
    const url=require('url').pathToFileURL(repo).href;fs.mkdirSync(path.join(local,'wc'));const checkout=tool('svn',['checkout',url,path.join(local,'wc'),'--config-dir',path.join(local,'config')]);assert.equal(checkout.status,0,checkout.stderr);
    fs.writeFileSync(path.join(local,'wc','added.js'),'module.exports=1;\n');assert.equal(tool('svn',['add',path.join(local,'wc','added.js')]).status,0);
    const w=new Workflow(f.store);assert.throws(()=>w.create({workspaceRoot:path.join(local,'wc'),taskPrompt:'Review SVN additions',verifyCommand:'node --check added.js',reviewMode:W.MODE,reviewProvider:'antigravity',reviewModel:'gemini-3.8-flash-high',reviewReasoningEffort:'high'}),/WHOLE_REVIEW_SVN_UNSUPPORTED/);
});

test('62 exact manifest IDs pass; 70 invented path/plane aliases, duplicates, omissions and phantom index IDs fail closed',()=>{
    const changes=Array.from({length:62},(_,i)=>({id:'change-'+(i+1)})),material={ref:{digest:'a'.repeat(64)},manifest:{changes}},run={bugs:[],config:{}};
    const good={reviewMode:W.MODE,scopeIdentity:material.ref.digest,verdict:'APPROVED',scopeComplete:true,acceptanceComplete:true,summary:'fixture',issues:[],verifications:[],coverage:['35 files, 62 planes'],limitations:[],acceptedLimitations:[],changeReviews:changes.map(c=>({...c,status:'CHECKED',evidence:'Synthetic semantic evidence fixture only'})),crossFileAnalysis:'fixture checks behavior'};
    assert.equal(W.validate(structuredClone(good),material,run).changeReviews.length,62);
    for(const bad of [Array.from({length:70},(_,i)=>({id:'root:file-'+Math.floor(i/2)+':'+(i%2?'index':'worktree'),status:'CHECKED',evidence:'invented'})),good.changeReviews.slice(1),[...good.changeReviews,good.changeReviews[0]],[...good.changeReviews.slice(0,61),{id:'change-63',status:'CHECKED',evidence:'phantom'}]])assert.throws(()=>W.validate({...good,changeReviews:bad},material,run),/COVERAGE|SCOPE_INCOMPLETE/);
    const blocked={...good,scopeComplete:false,verdict:'NEEDS_DECISION',changeReviews:good.changeReviews.map((c,i)=>i?c:{...c,status:'BLOCKED'}),limitations:['Required artifact denied']};
    assert.equal(W.validate(blocked,material,run).verdict,'NEEDS_DECISION');assert.throws(()=>W.validate({...blocked,scopeComplete:true},material,run),/BLOCKED_SCOPE_CONTRADICTORY/);assert.throws(()=>W.validate({...blocked,verdict:'APPROVED'},material,run),/SCOPE_INCOMPLETE/);
    const constraint='Owned loopback tests do not establish deployed E2E behavior';
    run.config.acceptedReviewLimitations=[constraint];
    assert.equal(W.validate({...good,limitations:[constraint],acceptedLimitations:[constraint]},material,run).verdict,'APPROVED');
    assert.throws(()=>W.validate({...good,limitations:[constraint,'Required artifact denied'],acceptedLimitations:[constraint]},material,run),/CONTRADICTORY/);
});
test('mirror tampering before and after native invocation fails without repair calls',async t=>{
    for(const when of ['beforeReview','afterReview']){
        const f=fixture(t,{[when]:(_f,run)=>fs.appendFileSync(path.join(run.wholeReviewStage.directory,'inventory.json'),'tamper')});
        const run=await finish(f);assert.equal(run.status,'FAILED',run.error);assert.match(run.error,/WHOLE_STAGE_CONTENT_DRIFT/);assert.equal(f.calls().length,1);assert.equal(run.lastReview,null);
    }
});
test('stage paths reject traversal, absolute paths and symlinks; no unrelated runtime cleanup',t=>{
    const f=createFixture(t),S=require('../engine/whole-review-stage');
    for(const name of ['../outside','a/../../outside','a//b','C:/outside','a\\b','a/./b'])assert.throws(()=>S.local(f.workspace,name),/UNSAFE/);
    const target=path.join(f.root,'outside');fs.mkdirSync(target);fs.symlinkSync(target,path.join(f.workspace,'linked'),process.platform==='win32'?'junction':'dir');
    assert.throws(()=>S.local(f.workspace,'linked/file'),/SYMLINK/);
    fs.mkdirSync(path.join(f.workspace,'.ai-workspace'));fs.writeFileSync(path.join(f.workspace,'.ai-workspace','unrelated'),'keep');
    assert.equal(fs.readFileSync(path.join(f.workspace,'.ai-workspace','unrelated'),'utf8'),'keep');
});

test('owned external-workspace fixture mirrors all 35 files / 62 planes across three repositories; invented 70-entry report is preserved as failure',async t=>{
    for(const variant of ['exact62','invented70']){
        let targets=[];
        const f=fixture(t,{variant,develop:()=>{for(const [i,target] of targets.entries()){fs.appendFileSync(path.join(target.root,target.path),'// task delta\n');if(i<27)git(target.root,['add',target.path]);}}});
        const roots=[f.workspace,path.join(f.workspace,'server'),path.join(f.workspace,'protocol')];
        for(const [j,root] of roots.entries()){
            fs.mkdirSync(root,{recursive:true});for(let i=0;i<(j===2?11:12);i++){const name='case-'+i+'.js';fs.writeFileSync(path.join(root,name),'module.exports=1;\n');targets.push({root,path:name});}
            if(j)init(root);else{git(root,['add','.']);git(root,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Owned scope fixture']);}
        }
        fs.mkdirSync(path.join(f.workspace,'.ai-sop'));fs.writeFileSync(path.join(f.workspace,'.ai-sop','policy.txt'),'Unchanged owned context');
        const run=await finish(f);assert.equal(f.calls().length,1);const call=f.calls()[0];assert.equal(call.manifest.changes.length,62);assert.equal(call.manifest.roots.length,3);assert(call.oldOutsideDenied);assert(!call.manifest.changes.some(c=>c.path.includes('.ai-sop')));
        if(variant==='exact62'){assert.equal(run.status,'APPROVED',run.error);assert.equal(run.lastReview.changeReviews.length,62);}
        else{assert.equal(run.status,'FAILED',run.error);assert.match(run.error,/INVALID_WHOLE_REVIEW_COVERAGE/);assert.equal(run.lastReview,null);const response=JSON.parse(fs.readFileSync(f.store.file('runs',run.id,run.lastResponseArtifact),'utf8'));assert.equal(response.changeReviews.length,70);}
    }
});

test('mirror inventory rejects injected files/directories and linked leaves; source status only filters owned untracked files',t=>{
    const f=createFixture(t),S=require('../engine/whole-review-stage'),dir=path.join(f.workspace,'owned');fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'file'),'evidence');
    const receipt={relative:'owned',directory:dir,files:[{path:'file',sha256:crypto.createHash('sha256').update('evidence').digest('hex'),bytes:8}]};S.verify(f.workspace,receipt);
    fs.mkdirSync(path.join(dir,'injected'));assert.throws(()=>S.verify(f.workspace,receipt),/INVENTORY_DRIFT/);fs.rmdirSync(path.join(dir,'injected'));
    fs.writeFileSync(path.join(dir,'extra'),'x');assert.throws(()=>S.verify(f.workspace,receipt),/INVENTORY_DRIFT/);fs.unlinkSync(path.join(dir,'extra'));
    fs.linkSync(path.join(dir,'file'),path.join(f.workspace,'linked-evidence'));assert.throws(()=>S.verify(f.workspace,receipt),/LINKED_FILE/);
    const status=Buffer.from('?? owned/file\0 M owned/tracked\0?? unrelated/file\0R  renamed\0old-name\0');
    assert.equal(S.sourceStatus(status,f.workspace,[receipt]).toString(),' M owned/tracked\0?? unrelated/file\0R  renamed\0old-name\0');
});

for(const bindContext of [false,true])test(`mail layout stages 35 files / 62 planes including nested specs; distinct workspace context=${bindContext}`,async t=>{
    const S=require('../engine/whole-review-stage');
    let targets=[],afterDev,original;
    const f=fixture(t,{develop:()=>{
        for(const [i,target] of targets.entries()){
            fs.appendFileSync(path.join(target.root,target.path),'// task delta\n');
            if(i<27)git(target.root,['add',target.path]);
        }
        afterDev=W.capture(f.workspace,repositories,proofDir);
    }});
    const context=path.join(f.workspace,'.ai-workspace'),specs=path.join(context,'specs'),protocol=path.join(f.workspace,'protocol'),sop=path.join(f.workspace,'.ai-sop'),proofDir=path.join(f.root,'proof');
    fs.mkdirSync(proofDir);fs.mkdirSync(context);fs.writeFileSync(path.join(context,'context.md'),'Unchanged context\n');
    if(bindContext)init(context);
    for(const root of [protocol,specs,sop]){fs.mkdirSync(root,{recursive:true});fs.writeFileSync(path.join(root,'context.md'),'Original context\n');init(root);}
    git(f.workspace,['update-index','--add','--cacheinfo',`160000,${git(sop,['rev-parse','HEAD']).trim()},.ai-sop`]);
    if(bindContext)git(f.workspace,['update-index','--add','--cacheinfo',`160000,${git(context,['rev-parse','HEAD']).trim()},.ai-workspace`]);
    git(f.workspace,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Bind owned context gitlinks']);
    for(const [j,root] of [f.workspace,protocol,specs].entries()){
        for(let i=0;i<(j===2?11:12);i++){
            const name=j===2?['features/mail/acceptance.md','features/mail/tests/input.json','features/mail/input-receipt.json'][i]||`features/mail/case-${i}.md`:`case-${i}.js`;
            fs.mkdirSync(path.dirname(path.join(root,name)),{recursive:true});fs.writeFileSync(path.join(root,name),'// original input\n');targets.push({root,path:name});
        }
        if(j===2)for(const name of ['prior-staged.md','prior-deleted.md'])fs.writeFileSync(path.join(root,name),'Original unrelated input\n');
        git(root,['add','--',...targets.filter(e=>e.root===root).map(e=>e.path),...(j===2?['prior-staged.md','prior-deleted.md']:[])]);
        git(root,['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-qm','Owned mail inputs']);
    }
    fs.writeFileSync(path.join(specs,'prior-staged.md'),'Original staged data\n');git(specs,['add','prior-staged.md']);fs.appendFileSync(path.join(specs,'prior-staged.md'),'Original unstaged data\n');
    fs.writeFileSync(path.join(specs,'prior-untracked.md'),'Original untracked data\n');fs.unlinkSync(path.join(specs,'prior-deleted.md'));
    const repositories=[protocol,specs,...(bindContext?[context]:[])];
    original=W.capture(f.workspace,repositories,proofDir);
    const run=await finish(f,f.create({reviewRepositories:repositories}));assert.equal(run.status,'APPROVED',run.error);assert.equal(f.calls().length,1);
    const m=f.calls()[0].manifest;assert.equal(m.changes.length,62);assert.equal(new Set(m.changes.map(c=>c.root+'|'+c.path)).size,35);assert.equal(new Set(m.changes.map(c=>c.root)).size,3);
    assert.equal(m.roots.length,bindContext?5:4);assert(m.changes.some(c=>c.root===specs&&c.path==='features/mail/acceptance.md'&&c.plane==='index'));
    assert(!m.changes.some(c=>c.path.startsWith('prior-')||c.root===sop||c.root===context));
    const staged=W.capture(f.workspace,repositories,proofDir,[],run.wholeReviewStages);assert.equal(staged.identity,afterDev.identity);
    for(const before of afterDev.roots){const after=staged.roots.find(r=>r.root===before.root);assert.deepEqual(after.index,before.index);assert.deepEqual(after.indexBackup,before.indexBackup);}
    const originalSpecs=original.roots.find(r=>r.root===specs),finalSpecs=staged.roots.find(r=>r.root===specs);
    for(const plane of ['worktree','index'])for(const entry of originalSpecs[plane].filter(e=>e.path.startsWith('prior-')))assert.deepEqual(finalSpecs[plane].find(e=>e.path===entry.path),entry);
    assert(!fs.existsSync(path.join(specs,'prior-deleted.md')));
    S.verify(f.workspace,run.wholeReviewStage);
    if(bindContext){
        // Without exact receipt filtering, the mirror becomes false source drift
        // in the independently bound .ai-workspace context repository.
        const unfiltered=W.capture(f.workspace,repositories,proofDir);assert.notEqual(unfiltered.identity,afterDev.identity);
        assert(unfiltered.roots.find(r=>r.root===context).worktree.some(e=>e.path.startsWith('studio-whole-review/')));
        fs.writeFileSync(path.join(context,'unrelated-untracked.md'),'Must remain frozen\n');
        assert.notEqual(W.capture(f.workspace,repositories,proofDir,[],run.wholeReviewStages).identity,afterDev.identity);
        fs.unlinkSync(path.join(context,'unrelated-untracked.md'));
        const trackedMirror=path.relative(context,path.join(run.wholeReviewStage.directory,'inventory.json')).replace(/\\/g,'/');
        git(context,['add','--',trackedMirror]);
        const contaminated=W.capture(f.workspace,repositories,proofDir,[],run.wholeReviewStages);
        assert(contaminated.roots.find(r=>r.root===context).worktree.some(e=>e.path===trackedMirror));
        assert.throws(()=>S.stage(run,proofDir,{current:contaminated},original),/WHOLE_STAGE_TRACKED_RUNTIME/);
    }
    fs.appendFileSync(path.join(specs,'features/mail/acceptance.md'),'source tamper\n');
    assert.notEqual(W.capture(f.workspace,repositories,proofDir,[],run.wholeReviewStages).identity,afterDev.identity);
    const proof={synthetic:true,actualMailWritten:false,bindContext,files:35,planes:62,callCount:f.calls().length,sourceIdentityBeforeStage:afterDev.identity,sourceIdentityAfterStage:staged.identity,allOriginalIndexEntriesStableDuringStage:true,priorSpecsDataPreserved:true,changes:m.changes,roots:m.roots};
    if(process.env.STUDIO_WHOLE_PROOF_DIR){fs.mkdirSync(process.env.STUDIO_WHOLE_PROOF_DIR,{recursive:true});fs.writeFileSync(path.join(process.env.STUDIO_WHOLE_PROOF_DIR,`mail-layout-${bindContext}.json`),JSON.stringify(proof,null,2));}
});

test('tracked reserved mirror contamination fails from every bound owner before creating a mirror',t=>{
    const f=createFixture(t),S=require('../engine/whole-review-stage'),context=path.join(f.workspace,'.ai-workspace'),specs=path.join(context,'specs');
    for(const [root,file] of [[f.workspace,'.ai-workspace/studio-whole-review'],[f.workspace,'.ai-workspace/studio-whole-review/old/inventory.json'],[context,'studio-whole-review/old/inventory.json']]){
        assert.throws(()=>S.stage({workspaceRoot:f.workspace},f.root,{current:{roots:[{root,index:[{path:file}]}]}},{}),/WHOLE_STAGE_TRACKED_RUNTIME/);
        assert(!fs.existsSync(path.join(context,'studio-whole-review')));
    }
    assert.throws(()=>S.stage({workspaceRoot:f.workspace},f.root,{current:{roots:[{root:f.root,index:[]}]}},{}),/WHOLE_STAGE_SOURCE_ROOT_OUTSIDE_WORKSPACE/);
});

test('whole contract requires explicit exact acknowledgements with JS/PowerShell schema parity',()=>{
    const {reviewOutput}=require('../engine/agy-review-output.js'),ids=['change-1','change-2'],schema=reviewOutput('whole',ids).schema;
    const ps=spawnSync('pwsh',['-NoProfile','-Command',". ./engine/agy-review-output.ps1; (Get-AgyReviewOutput -Kind whole -WholeChangeIds @('change-1','change-2')).Schema | ConvertTo-Json -Depth 60 -Compress"],{cwd:path.resolve(__dirname,'..'),encoding:'utf8',windowsHide:true});
    assert.equal(ps.status,0,ps.stderr);assert.deepEqual(JSON.parse(ps.stdout),schema);
    assert(schema.required.includes('acceptedLimitations'));assert.deepEqual(schema.properties.acceptedLimitations.items.enum,W.ENVIRONMENT_LIMITATIONS);
    assert.deepEqual(schema.properties.changeReviews.items.properties.id.enum,ids);assert.equal(schema.properties.changeReviews.minItems,2);assert.equal(schema.properties.changeReviews.maxItems,2);
    const material={ref:{digest:'fixture'},manifest:{changes:ids.map(id=>({id}))}},run={bugs:[],config:{acceptedReviewLimitations:[...W.ENVIRONMENT_LIMITATIONS]}};
    const good={reviewMode:W.MODE,scopeIdentity:'fixture',verdict:'APPROVED',summary:'Contract fixture',scopeComplete:true,acceptanceComplete:true,coverage:['fixture'],changeReviews:ids.map(id=>({id,status:'CHECKED',evidence:'Fixture semantic check'})),crossFileAnalysis:'Fixture behavior',limitations:[...W.ENVIRONMENT_LIMITATIONS],acceptedLimitations:[...W.ENVIRONMENT_LIMITATIONS],issues:[],verifications:[]};
    assert.equal(W.validate(good,material,run),good);
    assert.equal(W.validate({...good,limitations:[],acceptedLimitations:[]},material,{...run,config:{}}).verdict,'APPROVED');
    const omitted={...good};delete omitted.acceptedLimitations;
    assert.throws(()=>W.validate(omitted,material,run),/explicit acceptedLimitations/);
    assert.throws(()=>W.validate({...omitted,limitations:[]},material,run),/explicit acceptedLimitations/);
    assert.throws(()=>W.validate({...good,acceptedLimitations:[]},material,run),/CONTRADICTORY/);
    for(const s of ['Unknown constraint','Required artifact denied',W.ENVIRONMENT_LIMITATIONS[0].toLowerCase()])assert.throws(()=>W.validate({...good,limitations:[s],acceptedLimitations:[s]},material,run),/UNACCEPTED_LIMITATION/);
    assert.throws(()=>W.validate(good,material,{...run,config:{acceptedReviewLimitations:[W.ENVIRONMENT_LIMITATIONS[0]]}}),/UNACCEPTED_LIMITATION/);
    assert.throws(()=>W.validate({...good,limitations:[]},material,run),/UNACCEPTED_LIMITATION/);
    assert.throws(()=>W.validate({...good,acceptedLimitations:[...good.acceptedLimitations,good.acceptedLimitations[0]]},material,run),/UNACCEPTED_LIMITATION/);
    assert.throws(()=>W.validate({...good,limitations:[...good.limitations,'Required material unreadable']},material,run),/CONTRADICTORY/);
    const blocked={...good,scopeComplete:false,verdict:'NEEDS_DECISION',limitations:[...good.limitations,'Required material unreadable'],changeReviews:good.changeReviews.map((c,i)=>i?c:{...c,status:'BLOCKED'})};
    assert.equal(W.validate(blocked,material,run).verdict,'NEEDS_DECISION');assert.throws(()=>W.validate({...blocked,verdict:'APPROVED'},material,run),/SCOPE_INCOMPLETE/);
    assert(!Object.hasOwn(omitted,'acceptedLimitations')); // Never controller-repair the returned object.
    const samplePrompt=W.prompt({taskPrompt:'Check contract',config:{scope:'repo',reviewProvider:'antigravity',reviewModel:'gemini-4-hydrogen-high',reviewReasoningEffort:'high',acceptedReviewLimitations:[]},bugs:[],testGate:{artifact:'gate.txt'}},{ref:{digest:'fixture',artifact:'m.json'},manifest:{diff:{artifact:'m.diff'},changes:[]}},'D:\\dir');
    assert.match(samplePrompt,/WHOLE_REVIEW_APPROVAL_CONTRADICTORY/);
    assert(samplePrompt.length<10000);
});

test('snapshot Git reads prevent reproducible stat-cache refresh without relying on inherited environment',t=>{
    const f=createFixture(t),S=require('../engine/whole-review-stage');
    const roots=[f.workspace,...['server','.ai-sop','protocol','.ai-workspace/specs'].map(p=>path.join(f.workspace,p))];
    for(const root of roots){fs.mkdirSync(root,{recursive:true});fs.writeFileSync(path.join(root,'tracked.txt'),'original public fixture\n');fs.writeFileSync(path.join(root,'stat-only.txt'),'unchanged public fixture\n');fs.writeFileSync(path.join(root,'deleted.txt'),'prior deletion\n');init(root);}
    const repositoryArgs=[roots[4]],directory=path.join(f.root,'material');fs.mkdirSync(directory);
    // Native read-tree constructs a valid zero-stat cache, exactly the class of
    // cache in the failed historical evidence. Only these owned repos are changed.
    for(const root of roots)git(root,['read-tree','HEAD']);
    const initial=W.capture(f.workspace,repositoryArgs,directory),control=[];
    for(const root of roots){
        const before=W.command(root,['ls-files','--stage','-z']),index=path.join(root,'.git','index'),bytes=fs.readFileSync(index);
        const env={...process.env};delete env.GIT_OPTIONAL_LOCKS;delete env.GIT_INDEX_FILE;
        const r=spawnSync('git',['status','--porcelain=v1'],{cwd:root,env,windowsHide:true,encoding:'utf8'});assert.equal(r.status,0,r.stderr);
        assert.notDeepEqual(fs.readFileSync(index),bytes,'Unprotected status must reproduce a cache rewrite');
        assert.deepEqual(W.command(root,['ls-files','--stage','-z']),before);control.push({root,rawChanged:true,stageEntriesEqual:true});
        // Reset the disposable fixture cache only; never restore a real index.
        git(root,['read-tree','HEAD']);
    }
    assert.equal(W.capture(f.workspace,repositoryArgs,directory).identity,initial.identity);
    // Preserve all original input planes and flags while reading snapshots.
    for(const root of roots){
        fs.writeFileSync(path.join(root,'tracked.txt'),'staged fixture\n');git(root,['add','tracked.txt']);fs.appendFileSync(path.join(root,'tracked.txt'),'worktree fixture\n');
        fs.writeFileSync(path.join(root,'untracked.txt'),'prior new\n');fs.writeFileSync(path.join(root,'intent.txt'),'intent fixture\n');git(root,['add','-N','intent.txt']);
        fs.writeFileSync(path.join(root,'skip.txt'),'skip fixture\n');git(root,['add','skip.txt']);git(root,['update-index','--skip-worktree','skip.txt']);
        fs.unlinkSync(path.join(root,'deleted.txt'));
        // add may refresh unchanged entries. Make one content-identical entry
        // deterministically stat-dirty AFTER all index writes, before capture.
        // Content changes alone do not trigger diff's auto-refresh writeback.
        const same=path.join(root,'stat-only.txt'),stat=fs.statSync(same);
        fs.utimesSync(same,stat.atime,new Date(stat.mtimeMs+5000));
    }
    const run={workspaceRoot:f.workspace,config:{reviewRepositories:repositoryArgs},round:1,taskPrompt:'public fixture',bugs:[]};
    W.baseline(run,directory);fs.appendFileSync(path.join(f.workspace,'tracked.txt'),'task change\n');
    const current=W.stableCapture(run,directory),material=W.prepare(run,directory,current);
    fs.writeFileSync(path.join(directory,'gate.txt'),'fixture gate');run.testGate={artifact:'gate.txt'};
    const receipt=S.stage(run,directory,material,W.read(directory,run.wholeTaskBaseline));
    const mapping=JSON.parse(fs.readFileSync(path.join(receipt.directory,'git-read.json')));assert.equal(mapping.repositories.length,5);
    for(const [i,repo] of mapping.repositories.entries()){
        const source=current.roots.find(r=>r.root===repo.root),copy=fs.readFileSync(path.join(receipt.directory,repo.index)),stageBefore=W.command(repo.root,['ls-files','--stage','-z']);assert.equal(crypto.createHash('sha256').update(copy).digest('hex'),source.indexBackup.sha256);
        for(const optionalLocks of ['0','1'])for(const autoRefresh of ['false','true'])for(const file of ['tracked.txt','stat-only.txt']){
            const controlIndex=path.join(f.root,`control-${i}-${optionalLocks}-${autoRefresh}-${file}.index`);fs.writeFileSync(controlIndex,copy);
            const refreshed=spawnSync('git',[...(optionalLocks==='0'?['--no-optional-locks']:[]),'-c',`diff.autoRefreshIndex=${autoRefresh}`,'diff','--no-ext-diff','--no-textconv','--',file],{cwd:repo.root,env:{...process.env,GIT_OPTIONAL_LOCKS:optionalLocks,GIT_INDEX_FILE:controlIndex},windowsHide:true,encoding:'utf8'});
            assert.equal(refreshed.status,0,refreshed.stderr);
            const rawChanged=!fs.readFileSync(controlIndex).equals(copy),expected=autoRefresh==='true'&&file==='stat-only.txt';
            assert.equal(rawChanged,expected,`diff control ${optionalLocks}/${autoRefresh}/${file}: only stat-dirty unchanged content auto-refreshes, even with optional locks off`);
            if(file==='tracked.txt')assert.match(refreshed.stdout,/worktree fixture/);else assert.equal(refreshed.stdout,'');
            const entries=spawnSync('git',['ls-files','--stage','-z'],{cwd:repo.root,env:{...process.env,GIT_INDEX_FILE:controlIndex},windowsHide:true});
            assert.equal(entries.status,0,entries.stderr?.toString());assert.deepEqual(entries.stdout,stageBefore,'control refresh must preserve staged entries');
            assert.deepEqual(W.command(repo.root,['ls-files','--stage','-z']),stageBefore);
            control.push({root:repo.root,operation:'diff',optionalLocks,autoRefresh,file,rawChanged});
        }
        const env={...process.env,GIT_OPTIONAL_LOCKS:'1',GIT_INDEX_FILE:'invalid-inherited-index',GIT_DIR:'invalid-inherited-dir',GIT_WORK_TREE:'invalid-inherited-tree',GIT_CONFIG_COUNT:'1',GIT_CONFIG_KEY_0:'diff.autoRefreshIndex',GIT_CONFIG_VALUE_0:'true'};
        for(const operation of ['status','diff','staged','entries']){
            const read=spawnSync(process.execPath,[path.join(receipt.directory,'git-read.js'),String(i),operation],{cwd:f.root,env,windowsHide:true,encoding:'utf8'});assert.equal(read.status,0,read.stderr);
            assert.deepEqual(fs.readFileSync(path.join(receipt.directory,repo.index)),copy,repo.root+' '+operation+' mutated snapshot');
            if(operation==='status'){assert.match(read.stdout,/ A intent\.txt/);assert.match(read.stdout,/\?\? untracked\.txt/);assert.match(read.stdout,/ D deleted\.txt/);}
            if(operation==='diff'){assert.match(read.stdout,/worktree fixture/);assert.match(read.stdout,/intent fixture/);assert.match(read.stdout,/-prior deletion/);assert(!read.stdout.includes('stat-only.txt'));}
            if(operation==='staged'){assert.match(read.stdout,/staged fixture/);assert.match(read.stdout,/skip fixture/);assert(!read.stdout.includes('worktree fixture'));}
            if(operation==='entries'){assert.match(read.stdout,/S .*skip\.txt/);assert.match(read.stdout,/H .* 0\s+intent\.txt/);}
        }
    }
    assert.equal(W.capture(f.workspace,repositoryArgs,directory,[],[receipt]).identity,current.identity);S.verify(f.workspace,receipt);
    const {readGit}=require('../engine/whole-review-git');for(const args of [['../0','status'],['0','update-index'],['100','diff']])assert.throws(()=>readGit(receipt.directory,...args),/READ_INVALID/);
    fs.appendFileSync(path.join(receipt.directory,mapping.repositories[0].index),'x');assert.throws(()=>S.verify(f.workspace,receipt),/CONTENT_DRIFT/);
    if(process.env.STUDIO_WHOLE_PROOF_DIR)fs.writeFileSync(path.join(process.env.STUDIO_WHOLE_PROOF_DIR,'git-stat-cache-proof.json'),JSON.stringify({synthetic:true,control,snapshotReads:20,sourceStable:true,rawIndexFreezeRetained:true},null,2));
});

for(const mutation of ['raw-stat-cache','skip-worktree','intent-to-add','index-mode','index-content','unmerged-stage'])test(`whole contract rejects real index mutation ${mutation} after native EOF without semantic acceptance`,async t=>{
    const f=fixture(t,{afterReview:()=>{
        if(mutation==='raw-stat-cache'){
            const index=path.join(f.workspace,'.git','index'),bytes=fs.readFileSync(index);assert.equal(bytes.readUInt32BE(4),2);
            bytes.writeUInt32BE((bytes.readUInt32BE(12)+1)>>>0,12);crypto.createHash('sha1').update(bytes.subarray(0,-20)).digest().copy(bytes,bytes.length-20);fs.writeFileSync(index,bytes);
        }else if(mutation==='skip-worktree')git(f.workspace,['update-index','--skip-worktree','app.js']);
        else if(mutation==='intent-to-add'){fs.writeFileSync(path.join(f.workspace,'intent.js'),'// intent\n');git(f.workspace,['add','-N','intent.js']);}
        else if(mutation==='index-mode')git(f.workspace,['update-index','--chmod=+x','app.js']);
        else if(mutation==='index-content')git(f.workspace,['add','app.js']);
        else {const oid=git(f.workspace,['rev-parse','HEAD:app.js']).trim();W.command(f.workspace,['update-index','--index-info'],[0],`0 ${'0'.repeat(40)}\tapp.js\n100644 ${oid} 1\tapp.js\n100644 ${oid} 2\tapp.js\n`);}
    }});
    const run=await finish(f);assert.equal(run.status,'FAILED',run.error);assert.match(run.error,/SOURCE_CHANGED_DURING_REVIEW|UNMERGED_INDEX/);assert.equal(f.calls().length,1);assert.equal(run.lastReview,null);assert.equal(run.cleanRounds,0);
});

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
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$a=@($args);$cfg=Get-Content -Raw -LiteralPath ${quote(control)}|ConvertFrom-Json -AsHashtable
$schema=Get-Content -Raw -LiteralPath $a[[Array]::IndexOf($a,'--json-schema')+1]|ConvertFrom-Json -AsHashtable
$p=([Console]::In.ReadToEnd()|ConvertFrom-Json).message.content
$manifestPath=[regex]::Match($p,'(?m)^Task manifest \\(read ENTIRE JSON, full change inventory and baseline/current file inventories\\): (.+)$').Groups[1].Value.Trim()
if(!$manifestPath){throw 'SENTINEL_REACHED_WRONG_REVIEW_BOUNDARY'}
$bytes=[IO.File]::ReadAllBytes($manifestPath);$m=[Text.Encoding]::UTF8.GetString($bytes)|ConvertFrom-Json -AsHashtable
$digest=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
$dir=[IO.Path]::GetDirectoryName($manifestPath)
$diff=[IO.File]::ReadAllBytes((Join-Path $dir $m.diff.artifact))
# The sentinel actually reads the complete local diff and all changed before/after
# blobs. This proves the invocation boundary and availability, never model insight.
$readBytes=0
foreach($c in $m.changes){foreach($e in @($c.before,$c.after)){if($e -and $e.sha256){$readBytes += [IO.File]::ReadAllBytes((Join-Path $dir ('blobs/'+$e.sha256))).Length}}}
$gate=[regex]::Match($p,'(?m)^Read actual gate artifact in full: (.+)$').Groups[1].Value.Trim()
$gateBytes=[IO.File]::ReadAllBytes($gate).Length
[IO.File]::AppendAllText(${quote(capture)},((@{arguments=$a;prompt=$p;manifest=$m;diffBytes=$diff.Length;blobBytes=$readBytes;gateBytes=$gateBytes}|ConvertTo-Json -Depth 80 -Compress)+[char]10))
$conversationIndex=[Array]::IndexOf($a,'--conversation')
$id=if($conversationIndex -ge 0){$a[$conversationIndex+1]}else{[guid]::NewGuid().ToString('D')}
[Console]::Out.WriteLine((@{event='init';conversation_id=$id;init=@{json_schema=$schema}}|ConvertTo-Json -Depth 80 -Compress))
$report=@{reviewMode='whole-workspace-change';scopeIdentity=$digest;verdict='APPROVED';summary='Local injected sentinel only; no actual AGY or independent model judgment';scopeComplete=$true;acceptanceComplete=$true;coverage=@('Complete task diff and blobs read by sentinel');changeReviews=@($m.changes|ForEach-Object {@{id=$_.id;status='CHECKED';evidence=('Synthetic local read of '+$_.plane+' '+$_.path)}});crossFileAnalysis='Synthetic fixture verifies transport and scope only';limitations=@();issues=@();verifications=@();acceptanceChecks=@()}
if($cfg.variant -eq 'incomplete'){$report.scopeComplete=$false}
if($cfg.variant -eq 'coverage'){$report.changeReviews=@()}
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
        const result=await invokeAgent(req,opts);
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
    const calls=f.calls();assert.equal(calls.length,1);const c=calls[0];assert(c.diffBytes>1000000);assert(c.blobBytes>1000000);assert(c.gateBytes>0);
    assert(c.prompt.length<10000);assert(!/MATERIAL_PART|CHECKPOINT_ACK_REQUIRED|RECONCILIATION_REQUIRED|PUBLIC_RECONCILIATION_REQUIRED/.test(c.prompt));
    const changes=c.manifest.changes;assert(changes.some(e=>e.path==='app.js'&&e.plane==='index'));assert(changes.some(e=>e.path==='app.js'&&e.plane==='worktree'));
    assert(changes.some(e=>e.path==='delete.js'&&e.operation==='DELETE'));assert(changes.some(e=>e.path==='rename.js'&&e.operation==='DELETE'));
    assert(changes.some(e=>e.path==='renamed.js'&&e.renameCandidates.includes('rename.js')));assert(changes.some(e=>e.path==='binary.dat'&&e.operation==='ADD'));
    assert(!changes.some(e=>e.path.startsWith('prior')));assert.deepEqual(fs.readFileSync(path.join(f.workspace,'prior.js')),prior);assert.equal(git(f.workspace,['show',':prior.js']),staged);
    assert.equal(run.materialReviewProgress,undefined);assert.equal(run.reviewEpoch,undefined);assert.equal(run.reviewMaterials,undefined);assert.equal(run.history.length,1);
    assert.equal(run.lastReview.changeReviews.length,changes.length);assert.equal(run.config.reviewLiveness.autoRecover,false);
    const proof=JSON.parse(fs.readFileSync(path.join(f.store.root,'runs',run.id,fs.readdirSync(path.dirname(f.store.file('runs',run.id))).find(n=>n.endsWith('.public-result.json')))));
    assert.equal(proof.nativeExitCode,0);assert(proof.stdoutEof&&proof.stderrEof);assert(proof.accepted);assert.equal(proof.nativeInvocation.model,f.config.reviewModel);assert.equal(proof.nativeInvocation.hardWriteSandbox,false);
    assert(c.arguments.includes('--mode')&&c.arguments.includes('plan'));assert(!c.arguments.includes('--conversation'));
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
    for(const name of ['server','protocol','specs','context']){const root=path.join(f.workspace,name);fs.mkdirSync(root);fs.writeFileSync(path.join(root,'child.js'),`module.exports='${name}';\n`);init(root);}
    const run=await finish(f);assert.equal(run.status,'APPROVED',run.error);const m=f.calls()[0].manifest;assert.equal(m.roots.length,5);assert.equal(new Set(m.changes.map(c=>c.root)).size,4);assert.equal(f.calls().length,1);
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
    assert.throws(()=>f.create({controllerManagedReview:true,reviewMode:'segmented'}),/CONTROLLER_WHOLE_REVIEW_REQUIRED/);
});
test('HTTP whole-mode controller configuration parks, releases and returns one native final report',async t=>{
    const f=fixture(t),old=process.env.STUDIO_DATA_DIR;process.env.STUDIO_DATA_DIR=path.join(f.root,'http-store');
    const {server}=require('../server');await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    const base=`http://127.0.0.1:${server.address().port}`;
    const request=async(route,body)=>{const r=await fetch(base+route,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});return {code:r.status,value:await r.json()};};
    t.after(async()=>{await request('/api/stop',{});await new Promise(resolve=>server.close(resolve));if(old===undefined)delete process.env.STUDIO_DATA_DIR;else process.env.STUDIO_DATA_DIR=old;});
    const poll=async id=>{const deadline=Date.now()+60000;while(Date.now()<deadline){const r=await request('/api/runs/'+id);if(r.value.status!=='RUNNING'&&r.value.status!=='CREATED')return r.value;await new Promise(resolve=>setTimeout(resolve,100));}throw Error('WHOLE_HTTP_FIXTURE_TIMEOUT');};
    const created=await request('/api/runs',{...f.config,controllerManagedReview:true,reviewMode:undefined});assert.equal(created.code,202,JSON.stringify(created.value));
    const parked=await poll(created.value.runId);assert.equal(parked.phase,'CONTROLLER_REVIEW_HANDOFF');assert.equal(parked.testGate,null);assert.equal(parked.config.reviewMode,W.MODE);assert.equal(f.calls().length,0);
    const bad=await request(`/api/runs/${parked.id}/decision`,{note:'unprepared'});assert.equal(bad.code,400);
    const released=await request(`/api/runs/${parked.id}/decision`,{note:'Controller prepared exact whole task',controllerReviewPrepared:true,reviewMaterials:{paths:[]}});assert.equal(released.code,202,JSON.stringify(released.value));
    const final=await poll(parked.id);assert.equal(final.status,'APPROVED',final.error);assert.equal(final.lastReview.reviewMode,W.MODE);assert.equal(f.calls().length,1);
});
test('real local SVN working copy is explicitly rejected, never silently reviewed as partial Git scope',t=>{
    const f=createFixture(t),local=fs.mkdtempSync(path.join(process.cwd(),'.studio','whole-svn-')),repo=path.join(local,'svn-repository');
    t.after(()=>{assert.equal(path.dirname(local),path.join(process.cwd(),'.studio'));fs.rmSync(local,{recursive:true,force:true});});
    const tool=(name,args)=>spawnSync(name,args,{encoding:'utf8',windowsHide:true,timeout:30000});
    const probe=tool('svnadmin',['--version','--quiet']);if(probe.error?.code==='ENOENT'){t.skip('SVN tools unavailable; runtime route explicitly fails unsupported');return;}
    assert.equal(tool('svnadmin',['create',repo]).status,0);
    const url=require('url').pathToFileURL(repo).href;fs.mkdirSync(path.join(local,'wc'));const checkout=tool('svn',['checkout',url,path.join(local,'wc'),'--config-dir',path.join(local,'config')]);assert.equal(checkout.status,0,checkout.stderr);
    fs.writeFileSync(path.join(local,'wc','added.js'),'module.exports=1;\n');assert.equal(tool('svn',['add',path.join(local,'wc','added.js')]).status,0);
    const w=new Workflow(f.store);assert.throws(()=>w.create({workspaceRoot:path.join(local,'wc'),taskPrompt:'Review SVN additions',verifyCommand:'node --check added.js',reviewMode:W.MODE,reviewProvider:'antigravity',reviewModel:'gemini-3.8-flash-high',reviewReasoningEffort:'high'}),/WHOLE_REVIEW_SVN_UNSUPPORTED/);
});

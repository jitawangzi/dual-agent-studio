'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {createFixture}=require('./helpers/studio-fixture');
const {invokeAgent}=require('../engine/process-runner');
const {Workflow}=require('../engine/workflow');
const quote=value=>"'"+value.replace(/'/g,"''")+"'";
function fixture(t,{startup=false}={}){
    const f=createFixture(t),capture=path.join(f.root,'capture.jsonl'),contexts=path.join(f.root,'fake-native-context.json'),identityFile=path.join(f.root,'fake-process-id.txt');
    const script=`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$arguments=@($args)
$index=[Array]::IndexOf($arguments,'--conversation')
$resume=if($index -ge 0){$arguments[$index+1]}else{''}
$capture=${quote(capture)}
$contextsPath=${quote(contexts)}
$contexts=if(Test-Path -LiteralPath $contextsPath){Get-Content -Raw -LiteralPath $contextsPath|ConvertFrom-Json -AsHashtable}else{@{}}
if($resume -and -not $contexts.Contains($resume)){throw 'UNKNOWN_FAKE_CONVERSATION'}
$id=if($resume){$resume}else{[guid]::NewGuid().ToString('D')}
$prior=@(if($contexts.Contains($id)){$contexts[$id]})
[IO.File]::WriteAllText(${quote(identityFile)},[string]$PID)
$contexts[$id]=$prior
[IO.File]::WriteAllText($contextsPath,($contexts|ConvertTo-Json -Depth 8 -Compress))
${startup ? `[Console]::Out.WriteLine((@{event='init';conversation_id=$id}|ConvertTo-Json -Compress))
for($n=0;$n -lt 1200;$n++){[Console]::Out.WriteLine((@{event='step_update';step_update=@{conversation_id=$id;step_index=$n};padding=('x'*1024)}|ConvertTo-Json -Depth 4 -Compress))}
[Console]::Out.Flush()
${startup==='hold' ? 'Start-Sleep -Seconds 30' : ''}
${startup==='malformed' ? "[Console]::Out.WriteLine('not JSON');[Console]::Out.Flush();Start-Sleep -Seconds 30" : ''}
${startup==='mismatch' ? "[Console]::Out.WriteLine((@{event='init';conversation_id=[guid]::NewGuid().ToString('D')}|ConvertTo-Json -Compress));[Console]::Out.Flush();Start-Sleep -Seconds 30" : ''}` : ''}
$promptText=([Console]::In.ReadToEnd()|ConvertFrom-Json).message.content
[IO.File]::AppendAllText($capture,((@{arguments=$arguments;id=$id;prompt=$promptText;priorPrompts=$prior}|ConvertTo-Json -Depth 8 -Compress)+([string][char]10)))
if($promptText -eq 'invalid-id'){$id='../invalid'}
if($promptText -eq 'init-mismatch'){$id=[guid]::NewGuid().ToString('D')}
if($promptText -notin @('missing-identity','step-only')){[Console]::Out.WriteLine((@{event='init';conversation_id=$id}|ConvertTo-Json -Compress));[Console]::Out.Flush()}
$contexts[$id]=@($prior)+@($promptText)
[IO.File]::WriteAllText($contextsPath,($contexts|ConvertTo-Json -Depth 8 -Compress))
if($promptText -eq 'hang'){Start-Sleep -Seconds 30}
if($promptText -eq 'malformed'){[Console]::Out.WriteLine('not JSON');exit 0}
if($promptText -eq 'error-event'){[Console]::Out.WriteLine('{"event":"error","error":"simulated"}')}
if($promptText -eq 'mismatch'){$stepId=[guid]::NewGuid().ToString('D')}else{$stepId=$id}
if($promptText -ne 'missing-identity'){[Console]::Out.WriteLine((@{event='step_update';step_update=@{conversation_id=$stepId;step_index=0}}|ConvertTo-Json -Depth 4 -Compress))}
$response=@{id=$id;resumed=$resume;priorPrompts=$prior;arguments=$arguments}|ConvertTo-Json -Depth 8 -Compress
$receiptLine=@($promptText -split ([string][char]10)|Where-Object { $_.StartsWith('MATERIAL_PART ') })
if($receiptLine.Count -gt 0){
    $receipt=$receiptLine[0].Substring(14)|ConvertFrom-Json -AsHashtable
    $report=@{verdict='APPROVED';summary='Fake CLI transport only';scopeComplete=$true;acceptanceComplete=$true;coverage=@('actual supplied chunk transport');issues=@();verifications=@();materialPart=$receipt}
    if($promptText.Contains('TASK1_FORMAT_FIXTURE') -and $receipt['partId'] -eq 'part-2' -and (-not $promptText.Contains('REVIEW_OUTPUT_CORRECTION') -or $promptText.Contains('TASK1_ALWAYS_INVALID'))){
        $report.materialPart=@{packageId=$receipt.packageId;partId=$receipt.partId;chunkHashes=$receipt.coverage}
    }
    if($receipt['partId'] -eq 'part-2' -and ($prior -join ([string][char]10)).Contains('CROSS_PART_SENTINEL')){
        $report['verdict']='REJECTED'
        $report['issues']=@(@{file='other.js';lineRange='1';severity='HIGH';problem='Fake cross-part check';evidence='Prior native conversation contains CROSS_PART_SENTINEL from part-1';acceptance='Compare the two supplied source chunks';fixSuggestion='Fake transport finding, not a real model review'})
    }
    $response=$report|ConvertTo-Json -Depth 8 -Compress
}
$result=@{event='result';result=@{status=if($promptText -eq 'terminal-error'){'ERROR'}else{'SUCCESS'};response=$response}}
if($promptText -ne 'missing-identity'){$result.result.conversation_id=$id}
if($promptText -eq 'terminal-mismatch'){$result.result.conversation_id=[guid]::NewGuid().ToString('D')}
$line=$result|ConvertTo-Json -Depth 5 -Compress
[Console]::Out.WriteLine($line)
if($promptText -eq 'duplicate'){[Console]::Out.WriteLine($line)}
if($promptText -eq 'nonzero'){exit 7}
`;
    fs.writeFileSync(path.join(f.root,'agy.ps1'),script);
    if(process.platform!=='win32')fs.writeFileSync(path.join(f.root,'agy'),'#!/bin/sh\nexec pwsh -NoProfile -File "$(dirname "$0")/agy.ps1" "$@"\n',{mode:0o755});
    const old=process.env.PATH;process.env.PATH=f.root+path.delimiter+old;t.after(()=>{process.env.PATH=old;});
    const request={provider:'antigravity',model:'gemini-3.8-flash-high',reasoningEffort:'high',workspaceRoot:f.workspace,role:'review',sessionId:crypto.randomUUID(),sessionDirectory:path.join(f.root,'sessions'),prompt:'first'};
    const key=req=>crypto.createHash('sha256').update(`${req.workspaceRoot}|antigravity|${req.sessionId}|${req.role}`).digest('hex').toUpperCase()+'.json';
    return {...f,request,capture,key,identityFile,record:req=>path.join(request.sessionDirectory,key(req||request)),calls:()=>fs.existsSync(capture)?fs.readFileSync(capture,'utf8').trim().split('\n').map(JSON.parse):[]};
}
async function call(req,options={}){return JSON.parse(await invokeAgent(req,{timeoutMs:15000,...options}));}
async function waitFor(fn){const until=Date.now()+10000;while(Date.now()<until){if(fn())return;await new Promise(r=>setTimeout(r,25));}throw Error('Native session checkpoint not persisted');}

test('real bridge multiple fresh processes reuse the exact native ID; workspace, role, provider and logical session stay bound',async t=>{
    const f=fixture(t),first=await call(f.request);
    const saved=JSON.parse(fs.readFileSync(f.record(),'utf8'));
    assert.equal(saved.id,first.id);assert.equal(saved.role,'review');assert.equal(saved.provider,'antigravity');assert.equal(saved.sessionId,f.request.sessionId);assert.equal(saved.workspaceRoot,f.workspace);
    const second=await call({...f.request,prompt:'second',requireSessionContinuation:true});
    assert.equal(second.id,first.id);assert.equal(second.resumed,first.id);assert.deepEqual(second.priorPrompts,['first']);
    assert(second.arguments.includes('--mode'));assert(second.arguments.includes('plan'));assert(second.arguments.includes('gemini-3.8-flash-high'));assert(second.arguments.includes('high'));assert(!second.arguments.includes('--continue'));
    for(const change of [{role:'dev'},{sessionId:crypto.randomUUID()}]){
        const isolated=await call({...f.request,...change,prompt:'isolated'});assert.notEqual(isolated.id,first.id);assert.equal(isolated.resumed,'');
    }
    const other=path.join(f.root,'other-workspace');fs.mkdirSync(other);
    const isolated=await call({...f.request,workspaceRoot:other});assert.notEqual(isolated.id,first.id);
    // Copying an otherwise valid record to another binding never authorizes reuse.
    for(const field of ['workspaceRoot','role','provider','sessionId','version']){
        const altered={...saved,[field]:'wrong'};fs.writeFileSync(f.record(),JSON.stringify(altered));const count=f.calls().length;
        await assert.rejects(call({...f.request,prompt:'must not launch'}),/AGY_SESSION_BINDING_MISMATCH/);assert.equal(f.calls().length,count);
    }
});

test('early authoritative native identity survives cancellation and exact restart recovery',async t=>{
    const f=fixture(t),controller=new AbortController();
    const running=call({...f.request,prompt:'hang'},{signal:controller.signal});
    // Attach rejection handler immediately while waiting for the atomic checkpoint.
    const rejected=assert.rejects(running,/RUN_CANCELLED/);
    await waitFor(()=>fs.existsSync(f.record()));const id=JSON.parse(fs.readFileSync(f.record(),'utf8')).id;
    controller.abort();await rejected;
    const resumed=await call({...f.request,prompt:'after restart',requireSessionContinuation:true});
    assert.equal(resumed.resumed,id);assert(resumed.priorPrompts.includes('hang'));
});

test('stream failures never count as success; captured identity is retained for the same conversation',async t=>{
    const f=fixture(t);
    for(const prompt of ['malformed','error-event','nonzero','terminal-error','duplicate']){
        const req={...f.request,sessionId:crypto.randomUUID(),prompt};
        await assert.rejects(call(req),/INVALID_AGY_STREAM|AGENT_EXECUTION_FAILED/);
        const record=JSON.parse(fs.readFileSync(f.record(req),'utf8'));assert.equal(record.state,'CAPTURED');
        const retry=await call({...req,prompt:'recovery',requireSessionContinuation:true});assert.equal(retry.resumed,record.id);
    }
});

test('conflicting native IDs poison the record without replacing it; future reuse fails before launching',async t=>{
    const f=fixture(t);
    for(const prompt of ['mismatch','init-mismatch','terminal-mismatch']){
        const req={...f.request,sessionId:crypto.randomUUID()},first=await call(req);
        await assert.rejects(call({...req,prompt}),/AGY_CONVERSATION_ID_MISMATCH/);
        const saved=JSON.parse(fs.readFileSync(f.record(req),'utf8'));assert.equal(saved.id,first.id);assert.equal(saved.state,'INVALID');
        const count=f.calls().length;await assert.rejects(call(req),/AGY_SESSION_INVALID/);assert.equal(f.calls().length,count);
    }
});

test('missing, invalid and unbound identity cannot silently become a stateless multipart review',async t=>{
    const f=fixture(t);
    await assert.rejects(call({...f.request,prompt:'missing-identity'}),/AGY_SESSION_IDENTITY_MISSING/);assert(!fs.existsSync(f.record()));
    await assert.rejects(call({...f.request,prompt:'invalid-id'}),/INVALID_AGY_CONVERSATION_ID/);assert(!fs.existsSync(f.record()));
    let count=f.calls().length;await assert.rejects(call({...f.request,requireSessionContinuation:true}),/AGY_SESSION_MISSING/);assert.equal(f.calls().length,count);
    fs.mkdirSync(f.request.sessionDirectory,{recursive:true});fs.writeFileSync(f.record(),'{broken');
    await assert.rejects(call(f.request),/JSON|AGY_SESSION_INVALID/);assert.equal(f.calls().length,count);
    fs.writeFileSync(f.record(),JSON.stringify({id:crypto.randomUUID()}));
    await assert.rejects(call(f.request),/AGY_SESSION_BINDING_MISMATCH/);assert.equal(f.calls().length,count);
});

test('nested step_update identity is authoritative even without init; empty logical sessions do not pollute later calls',async t=>{
    const f=fixture(t),first=await call({...f.request,prompt:'step-only'});
    assert.equal(JSON.parse(fs.readFileSync(f.record(),'utf8')).id,first.id);
    const req={...f.request,sessionId:''};const a=await call(req),b=await call(req);assert.notEqual(a.id,b.id);assert.equal(b.resumed,'');assert(!fs.existsSync(f.record(req)));
});

test('actual multipart workflow and real fake CLI preserve prior chunk context and aggregate its finding',async t=>{
    const f=fixture(t);fs.writeFileSync(path.join(f.workspace,'app.js'),"module.exports='CROSS_PART_SENTINEL';\n");fs.writeFileSync(path.join(f.workspace,'other.js'),'module.exports=2;\n');
    const w=new Workflow(f.store,{agent:invokeAgent});
    const r=w.create({workspaceRoot:f.workspace,mode:'audit',taskPrompt:'Fake provider transport test',verifyCommand:'node --check app.js',reviewProvider:'antigravity',reviewModel:'gemini-3.8-flash-high',reviewReasoningEffort:'high',reviewMaterials:{paths:['app.js','other.js'],maxFiles:1},maxRounds:1,cleanRoundsRequired:1});
    w.launch(r);await w.active.promise;const saved=f.store.read('runs',r.id);
    assert.equal(saved.status,'REJECTED_MAX_ROUNDS',saved.error);assert.equal(saved.lastReview.issues.length,1);assert.match(saved.lastReview.issues[0].evidence,/Prior native conversation/);
    const calls=f.calls();assert.equal(calls.length,2);assert.equal(calls[0].id,calls[1].id);assert(calls[1].arguments.includes('--conversation'));assert(calls[1].priorPrompts[0].includes('CROSS_PART_SENTINEL'));
});

test('lost native session between completed multipart calls blocks stateless continuation',async t=>{
    const f=fixture(t);fs.writeFileSync(path.join(f.workspace,'other.js'),'const other=2;');
    const w=new Workflow(f.store,{agent:invokeAgent,emit:(type,r)=>{
        if(type==='run_update'&&r.materialReviewProgress?.parts.length===1){
            const req={...f.request,sessionId:r.reviewSessionId,sessionDirectory:path.join(f.store.root,'sessions')};const record=path.join(req.sessionDirectory,f.key(req));if(fs.existsSync(record))fs.unlinkSync(record);
        }
    }});
    const r=w.create({workspaceRoot:f.workspace,mode:'audit',taskPrompt:'Fake transport session loss test',verifyCommand:'node --check app.js',reviewProvider:'antigravity',reviewModel:'gemini-3.8-flash-high',reviewReasoningEffort:'high',reviewMaterials:{paths:['app.js','other.js'],maxFiles:1},maxRounds:1,cleanRoundsRequired:1});
    w.launch(r);await w.active.promise;const saved=f.store.read('runs',r.id);
    assert.equal(saved.status,'FAILED');assert.match(saved.error,/AGY_SESSION_MISSING/);assert.equal(f.calls().length,1);assert.equal(saved.history.length,0);
});

for(const repeated of [false,true])test(`real Workflow/RunStore and native AGY bridge correct only the invalid part with bound receipts: repeated=${repeated}`,async t=>{
    const f=fixture(t);fs.writeFileSync(path.join(f.workspace,'other.js'),'module.exports=2;\n');let devs=0;
    const w=new Workflow(f.store,{agent:async(req,opts)=>{
        if(req.role==='dev'){devs++;return '{"summary":"Transport fixture","needsDecision":false,"fixes":[]}';}
        return invokeAgent(req,opts);
    }});
    const r=w.create({workspaceRoot:f.workspace,mode:'direct',taskPrompt:'TASK1_FORMAT_FIXTURE '+(repeated?'TASK1_ALWAYS_INVALID':''),verifyCommand:'node --check app.js',reviewProvider:'antigravity',reviewModel:'gemini-4-argon-high',reviewReasoningEffort:'high',reviewMaterials:{paths:['app.js','other.js'],maxFiles:1},maxRounds:1,cleanRoundsRequired:1});
    w.launch(r);await w.active.promise;const saved=f.store.read('runs',r.id),calls=f.calls();
    assert.equal(saved.status,repeated?'FAILED':'APPROVED',saved.error);assert.equal(devs,1);assert.equal(calls.length,3);
    assert.deepEqual(calls.map(c=>JSON.parse(c.prompt.split('\n').find(l=>l.startsWith('MATERIAL_PART ')).slice(14)).partId),['part-1','part-2','part-2']);
    assert.equal(new Set(calls.map(c=>c.id)).size,1);assert.equal(calls[2].arguments[calls[2].arguments.indexOf('--conversation')+1],calls[0].id);
    assert.equal(calls[2].priorPrompts.length,2);assert(calls[2].priorPrompts[1]===calls[1].prompt);assert(calls[2].prompt.startsWith(calls[1].prompt));
    assert.equal(saved.testGate.status,'PASS');assert.equal(fs.readdirSync(path.dirname(f.store.file('runs',r.id,'state.json'))).filter(n=>/^tests-.*\.txt$/.test(n)).length,1);
    const failed=saved.callLedger.attempts.find(a=>a.status==='INVALID_RESPONSE');assert(failed.responseArtifact);assert.match(fs.readFileSync(f.store.file('runs',r.id,failed.responseArtifact),'utf8'),/chunkHashes/);
    assert.equal(saved.callLedger.attempts.filter(a=>a.role==='review').length,3);assert.equal(saved.reviewOutputRecovery[1].correctionsUsed,1);
    assert.equal(saved.materialReviewProgress.parts.length,repeated?1:2);if(repeated)assert.equal(saved.history.length,0);
});

test('native identity survives a real deadline timeout; a resumed success must still confirm its identity',async t=>{
    const f=fixture(t);
    await assert.rejects(call({...f.request,prompt:'hang'},{timeoutMs:6000}),/EXECUTION_TIMEOUT/);
    const id=JSON.parse(fs.readFileSync(f.record(),'utf8')).id;
    const resumed=await call({...f.request,prompt:'after timeout',requireSessionContinuation:true});assert.equal(resumed.resumed,id);
    await assert.rejects(call({...f.request,prompt:'missing-identity',requireSessionContinuation:true}),/AGY_SESSION_IDENTITY_MISSING/);
    assert.equal(JSON.parse(fs.readFileSync(f.record(),'utf8')).id,id);
});


test('large actual JS to PS bridge drains startup events before reading prompt and resumes the exact captured native ID',async t=>{
    const f=fixture(t,{startup:true}),prompt='large multiline 行😀 "\n'.repeat(18000);
    const first=await call({...f.request,prompt},{timeoutMs:20000});
    const record=JSON.parse(fs.readFileSync(f.record(),'utf8'));assert.equal(record.id,first.id);assert.equal(crypto.createHash('sha256').update(f.calls()[0].prompt).digest('hex'),crypto.createHash('sha256').update(prompt).digest('hex'));
    const second=await call({...f.request,prompt:'resume large startup',requireSessionContinuation:true},{timeoutMs:20000});
    assert.equal(second.resumed,first.id);assert.equal(second.id,first.id);assert.equal(second.priorPrompts.length,1);assert.equal(crypto.createHash('sha256').update(second.priorPrompts[0]).digest('hex'),crypto.createHash('sha256').update(prompt).digest('hex'));
    const args=f.calls()[1].arguments;assert.equal(args[args.indexOf('--conversation')+1],first.id);
});

test('cancellation during pending large stdin preserves early native checkpoint and leaves no fake AGY writer',async t=>{
    const f=fixture(t,{startup:'hold'}),abort=new AbortController();let bridge;
    const pending=call({...f.request,prompt:'unconsumed\n'.repeat(40000)},{timeoutMs:20000,signal:abort.signal,onSpawn:proc=>{bridge=proc;}});
    const rejected=assert.rejects(pending,/RUN_CANCELLED/);
    await waitFor(()=>fs.existsSync(f.record()));const record=JSON.parse(fs.readFileSync(f.record(),'utf8'));assert.equal(record.state,'CAPTURED');
    assert.equal(f.calls().length,0,'checkpoint persisted before stdin consumption');
    abort.abort();await rejected;assert.throws(()=>process.kill(bridge.pid,0),/ESRCH/);
    const fakePid=Number(fs.readFileSync(f.identityFile,'utf8'));assert.throws(()=>process.kill(fakePid,0),/ESRCH/);
    assert.equal(JSON.parse(fs.readFileSync(f.record(),'utf8')).id,record.id);assert.equal(f.calls().length,0);
    const fake=path.join(f.root,'agy.ps1');fs.writeFileSync(fake,fs.readFileSync(fake,'utf8').replace('Start-Sleep -Seconds 30',''));
    const resumed=await call({...f.request,prompt:'resume after pending input cancellation',requireSessionContinuation:true},{timeoutMs:20000});
    assert.equal(resumed.resumed,record.id);assert.equal(resumed.id,record.id);assert.deepEqual(resumed.priorPrompts,[]);
});


for(const startup of ['malformed','mismatch'])test(`early ${startup} startup callback fails closed while large stdin is pending and cleans the native child`,async t=>{
    const f=fixture(t,{startup});
    await assert.rejects(call({...f.request,prompt:'pending\n'.repeat(40000)},{timeoutMs:20000}),startup==='malformed'?/INVALID_AGY_STREAM/:/AGY_CONVERSATION_ID_MISMATCH/);
    const saved=JSON.parse(fs.readFileSync(f.record(),'utf8'));assert.equal(saved.state,startup==='malformed'?'CAPTURED':'INVALID');
    assert.equal(f.calls().length,0);const fakePid=Number(fs.readFileSync(f.identityFile,'utf8'));assert.throws(()=>process.kill(fakePid,0),/ESRCH/);
});

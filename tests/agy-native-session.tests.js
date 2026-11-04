'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {createFixture}=require('./helpers/studio-fixture');
const {invokeAgent,execute}=require('../engine/process-runner');
const {Workflow}=require('../engine/workflow');
const quote=value=>"'"+value.replace(/'/g,"''")+"'";
function fixture(t,{startup=false,startupDelayMs=0}={}){
    const f=createFixture(t),capture=path.join(f.root,'capture.jsonl'),contexts=path.join(f.root,'fake-native-context.json'),identityFile=path.join(f.root,'fake-process-id.txt');
    const schemaCapture=path.join(f.root,'schema-capture.json');
    const script=`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
Start-Sleep -Milliseconds ${startupDelayMs}
$arguments=@($args)
$schemaIndex=[Array]::IndexOf($arguments,'--json-schema')
$schemaPath=if($schemaIndex -ge 0){$arguments[$schemaIndex+1]}else{''}
$schema=if($schemaPath){Get-Content -Raw -LiteralPath $schemaPath|ConvertFrom-Json -AsHashtable}else{$null}
[IO.File]::WriteAllText(${quote(schemaCapture)},(@{path=$schemaPath;schema=$schema}|ConvertTo-Json -Depth 30 -Compress))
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
[IO.File]::AppendAllText($capture,((@{arguments=$arguments;schemaPath=$schemaPath;schema=$schema;id=$id;prompt=$promptText;priorPrompts=$prior}|ConvertTo-Json -Depth 30 -Compress)+([string][char]10)))
if($promptText -eq 'unsupported-schema'){[Console]::Error.WriteLine('unknown flag: --json-schema');exit 2}
if($promptText -eq 'invalid-id'){$id='../invalid'}
if($promptText -eq 'init-mismatch'){$id=[guid]::NewGuid().ToString('D')}
# Startup-mode fixtures already emitted their single native init before stdin.
# Keep the large-stdin/cancel assertions on a valid stream, rather than adding
# an accidental second init unrelated to the transport behavior under test.
if(${startup ? '$false' : '$true'} -and $promptText -notin @('missing-identity','step-only')){[Console]::Out.WriteLine((@{event='init';conversation_id=$id;init=@{json_schema=if($promptText -eq 'wrong-init-echo'){@{type='array'}}else{$schema}}}|ConvertTo-Json -Depth 40 -Compress));[Console]::Out.Flush()}
$contexts[$id]=@($prior)+@($promptText)
[IO.File]::WriteAllText($contextsPath,($contexts|ConvertTo-Json -Depth 8 -Compress))
if($promptText -eq 'hang'){Start-Sleep -Seconds 30}
if($promptText -eq 'malformed'){[Console]::Out.WriteLine('not JSON');exit 0}
if($promptText -eq 'error-event'){[Console]::Out.WriteLine('{"event":"error","error":"simulated"}')}
if($promptText -eq 'mismatch'){$stepId=[guid]::NewGuid().ToString('D')}else{$stepId=$id}
if($promptText -ne 'missing-identity'){[Console]::Out.WriteLine((@{event='step_update';step_update=@{conversation_id=$stepId;step_index=0}}|ConvertTo-Json -Depth 4 -Compress))}
$response=@{summary='Fake diagnostic only';verdict='APPROVED';issues=@();verifications=@();id=$id;resumed=$resume;priorPrompts=$prior;arguments=$arguments}|ConvertTo-Json -Depth 8 -Compress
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
    if($schema -and $schema.required -notcontains 'verdict'){
        $issueLine=@($promptText -split ([string][char]10)|Where-Object {$_.StartsWith('Issues to verify (exact IDs required): ')})
        if($issueLine.Count){$bugs=$issueLine[0].Substring('Issues to verify (exact IDs required): '.Length)|ConvertFrom-Json;$report.verifications=@($bugs|ForEach-Object {@{id=$_.id;result='UNRESOLVED';evidence='Synthetic transport only; no source fix established'}})}
    }
    $response=$report|ConvertTo-Json -Depth 8 -Compress
}
if($promptText -eq 'empty-object'){$response='{}'}
if($promptText -eq 'duplicate-object'){$response=$response+$response}
if($schema -and $schema.required -notcontains 'verdict' -and $promptText -ne 'empty-object'){$object=$response|ConvertFrom-Json -AsHashtable;$null=$object.Remove('verdict');$response=$object|ConvertTo-Json -Depth 10 -Compress}
$result=@{event='result';result=@{status=if($promptText -eq 'terminal-error'){'ERROR'}else{'SUCCESS'};response=$response}}
if($schema){
    $result.result.json_schema=$schema
    $result.result.structured_output=if($promptText -eq 'duplicate-object'){@('corrupt','objects')}else{$response|ConvertFrom-Json -AsHashtable}
    if($promptText -eq 'canonical-duplicate'){$result.result.response=$response+$response}
    if($promptText -eq 'canonical-text-disagrees'){$result.result.response='{"verdict":"REJECTED","summary":"Text is not schema authority","issues":[]}'}
    if($promptText -eq 'canonical-no-text'){$null=$result.result.Remove('response')}
    if($promptText -eq 'missing-structured'){$null=$result.result.Remove('structured_output')}
    if($promptText -eq 'string-structured'){$result.result.structured_output=$response}
    if($promptText -eq 'array-structured'){$result.result.structured_output=@(@{verdict='APPROVED'})}
    if($promptText -eq 'missing-echo'){$null=$result.result.Remove('json_schema')}
    if($promptText -eq 'string-echo'){$result.result.json_schema=($schema|ConvertTo-Json -Depth 30 -Compress)}
    if($promptText -eq 'wrong-echo'){$result.result.json_schema=@{type='object'}}
    if($promptText -eq 'case-echo'){$result.result.json_schema=@{Type='object'}}
}
if($promptText -ne 'missing-identity'){$result.result.conversation_id=$id}
if($promptText -eq 'terminal-mismatch'){$result.result.conversation_id=[guid]::NewGuid().ToString('D')}
$line=$result|ConvertTo-Json -Depth 40 -Compress
[Console]::Out.WriteLine($line)
if($promptText -eq 'duplicate'){[Console]::Out.WriteLine($line)}
if($promptText -eq 'nonzero'){exit 7}
`;
    fs.writeFileSync(path.join(f.root,'agy.ps1'),script);
    if(process.platform!=='win32')fs.writeFileSync(path.join(f.root,'agy'),'#!/bin/sh\nexec pwsh -NoProfile -File "$(dirname "$0")/agy.ps1" "$@"\n',{mode:0o755});
    const old=process.env.PATH;process.env.PATH=f.root+path.delimiter+old;t.after(()=>{process.env.PATH=old;});
    const request={provider:'antigravity',model:'gemini-3.8-flash-high',reasoningEffort:'high',workspaceRoot:f.workspace,role:'review',sessionId:crypto.randomUUID(),sessionDirectory:path.join(f.root,'sessions'),prompt:'first'};
    const key=req=>crypto.createHash('sha256').update(`${req.workspaceRoot}|antigravity|${req.sessionId}|${req.role}`).digest('hex').toUpperCase()+'.json';
    return {...f,request,capture,key,identityFile,schemaInfo:()=>JSON.parse(fs.readFileSync(schemaCapture,'utf8')),record:req=>path.join(request.sessionDirectory,key(req||request)),calls:()=>fs.existsSync(capture)?fs.readFileSync(capture,'utf8').trim().split('\n').map(JSON.parse):[]};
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
    for(const field of ['workspaceRoot','role','provider','sessionId','version','schemaPolicy']){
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

test('deadline before native INIT cannot create a checkpoint or authorize continuation', {timeout:60000}, async t=>{
    const f=fixture(t,{startupDelayMs:6500});let bridge,init=false;
    await assert.rejects(call({...f.request,prompt:'hang'},{timeoutMs:6000,signal:t.signal,
        onSpawn:proc=>{bridge=proc;},onDiagnostic:d=>{init ||= d.events.some(e=>e.kind==='INIT');}}),/EXECUTION_TIMEOUT/);
    assert.equal(init,false);assert.equal(fs.existsSync(f.record()),false);
    assert(bridge.exitCode!==null||bridge.signalCode!==null,"the original bridge ChildProcess must have exited");
    assert.equal(f.calls().length,0);
    await assert.rejects(call({...f.request,requireSessionContinuation:true},{timeoutMs:45000,signal:t.signal}),/AGY_SESSION_MISSING/);
    assert.equal(f.calls().length,0,'missing checkpoint must refuse continuation before the CLI consumes a prompt');
    t.diagnostic(JSON.stringify({startupDelayMs:6500,absoluteTimeoutMs:6000,initReceived:init,checkpointExists:false}));
});

for(const startupDelayMs of [0,6500])test(`native identity survives a real deadline timeout; a resumed success must still confirm its identity (startup ${startupDelayMs}ms)`,{timeout:120000},async t=>{
    const f=fixture(t,{startupDelayMs}),started=Date.now();
    let readyAt,timeoutAt,bridge,lastDiagnostic,watchdogFired=false;
    // Checkpoint persistence precedes the delivered public INIT. Bound cold
    // startup independently; exercise the real deadline/owned-tree teardown
    // only after this invocation has a real native identity to preserve.
    await assert.rejects(call({...f.request,prompt:'hang'},{timeoutMs:45000,signal:t.signal,
        onSpawn:proc=>{bridge=proc;},
        onDiagnostic:d=>{
            lastDiagnostic=d;
            if(!readyAt&&d.events.some(e=>e.kind==='INIT')){
                assert.equal(JSON.parse(fs.readFileSync(f.record(),'utf8')).state,'CAPTURED');
                readyAt=Date.now();timeoutAt=readyAt+500;
            }
        },
        health:()=>{if(timeoutAt&&Date.now()>=timeoutAt){watchdogFired=true;return 'EXECUTION_TIMEOUT';}}
    }),error=>{assert.match(error.message,/^EXECUTION_TIMEOUT$/);assert.equal(error.cleanupVerified,true);return true;});
    assert(readyAt,'timeout must follow delivered INIT and persisted checkpoint');assert(watchdogFired);
    assert.equal(lastDiagnostic.terminalReceived,false);
    assert(bridge.exitCode!==null||bridge.signalCode!==null,"the original bridge ChildProcess must have exited");
    assert(Date.now()-started<60000,'startup, operational timeout and owned cleanup remain bounded');
    if(startupDelayMs)assert(readyAt-started>=startupDelayMs,'readiness exceeds the former absolute deadline');
    const id=JSON.parse(fs.readFileSync(f.record(),'utf8')).id;
    assert(!fs.existsSync(f.schemaInfo().path));assert(!fs.existsSync(path.dirname(f.schemaInfo().path)));
    assert.throws(()=>process.kill(Number(fs.readFileSync(f.identityFile,'utf8')),0),/ESRCH/);
    t.diagnostic(JSON.stringify({startupDelayMs,readyAfterMs:readyAt-started,timeoutAfterReadyMs:Date.now()-readyAt,watchdogFired}));
    const resumed=await call({...f.request,prompt:'after timeout',requireSessionContinuation:true},{timeoutMs:45000,signal:t.signal});assert.equal(resumed.resumed,id);assert.equal(resumed.id,id);
    assert(resumed.priorPrompts.includes('hang'));assert.equal(f.calls().at(-1).arguments[f.calls().at(-1).arguments.indexOf('--conversation')+1],id);
    await assert.rejects(call({...f.request,prompt:'missing-identity',requireSessionContinuation:true},{timeoutMs:45000,signal:t.signal}),/AGY_SESSION_IDENTITY_MISSING/);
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
    const schemaFile=f.schemaInfo().path;assert(fs.existsSync(schemaFile),'schema stays available while child is alive');
    abort.abort();await rejected;assert(bridge.exitCode!==null||bridge.signalCode!==null,"the original bridge ChildProcess must have exited");
    assert(!fs.existsSync(schemaFile));assert(!fs.existsSync(path.dirname(schemaFile)));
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

test('AGY review schema is an invocation-owned UTF8 file; targeted schema does not require a verdict',async t=>{
    const f=fixture(t);
    for(const reviewOutputKind of ['review','targeted']){
        await call({...f.request,sessionId:crypto.randomUUID(),reviewOutputKind});
        const c=f.calls().at(-1),info=f.schemaInfo();
        assert(c.arguments.includes('--json-schema'),'documented structured output flag required');
        assert.equal(c.arguments.filter(a=>a==='--json-schema').length,1);
        assert.equal(c.arguments[c.arguments.indexOf('--json-schema')+1],info.path);
        assert.equal(c.schema.type,'object');assert(c.schema.required.includes('summary'));
        assert.equal(c.schema.required.includes('verdict'),reviewOutputKind==='review');
        assert.equal(c.schema.required.includes('verifications'),reviewOutputKind==='targeted');
        assert.equal(c.schema.additionalProperties,true,'receipt/evidence/supplement fields must remain possible');
        assert.deepEqual(c.schema.properties.materialPart.required,['packageId','partId','coverage']);
        assert.equal(c.schema.properties.materialPart.properties.coverage.items.type,'string');
        assert(c.schema.properties.verifications.items.properties.evidenceRefs);
        if(reviewOutputKind==='review'){assert(c.schema.properties.issues.items.properties.evidenceRefs);assert(c.schema.properties.acceptanceChecks);assert(c.schema.properties.coverageDetails);}
        assert(!JSON.stringify(c.schema).includes('default'),'schema must never prefill approval or receipts');
        assert(!fs.existsSync(info.path));assert(!fs.existsSync(path.dirname(info.path)));
        assert.equal(c.arguments[c.arguments.indexOf('--model')+1],f.request.model);
        assert.equal(c.arguments[c.arguments.indexOf('--effort')+1],'high');
        assert.equal(c.arguments[c.arguments.indexOf('--mode')+1],'plan');
        assert(c.arguments.includes('--dangerously-skip-permissions'));
    }
});

test('AGY schema transport fails closed on empty/duplicated JSON and native ERROR containing plausible APPROVED',async t=>{
    const f=fixture(t);
    for(const prompt of ['empty-object','duplicate-object','terminal-error']){
        await assert.rejects(call({...f.request,sessionId:crypto.randomUUID(),prompt}),/INVALID_AGY_REVIEW_OUTPUT|AGENT_EXECUTION_FAILED/);
        assert(!fs.existsSync(f.schemaInfo().path));
    }
});

test('missing, invalid, escaped or stale bridge schema fails before the native CLI starts',async t=>{
    const f=fixture(t),input=path.join(f.root,'input.json'),output=path.join(f.root,'output.txt'),schema=path.join(f.root,'review-schema.json');
    for(const variant of ['missing-path','escaped-path','missing-file','invalid-json','wrong-contract','unknown-kind']){
        fs.rmSync(schema,{force:true});
        const request={...f.request,responseSchemaPath:schema};
        if(variant==='missing-path')delete request.responseSchemaPath;
        if(variant==='escaped-path')request.responseSchemaPath=path.join(f.root,'elsewhere','review-schema.json');
        if(variant==='invalid-json')fs.writeFileSync(schema,'{broken');
        if(variant==='wrong-contract')fs.writeFileSync(schema,JSON.stringify({type:'object'}));
        if(variant==='unknown-kind'){request.reviewOutputKind='invented';fs.writeFileSync(schema,'{}');}
        fs.writeFileSync(input,JSON.stringify(request));
        const result=await execute('pwsh',['-NoProfile','-File',path.join(__dirname,'../engine/agent-bridge.ps1'),'-RequestPath',input,'-OutputPath',output],{cwd:f.workspace,timeoutMs:15000});
        assert.equal(result.code,1,variant);assert.match(result.stderr,/INVALID_AGY_REVIEW_SCHEMA/,variant);
        assert.equal(f.calls().length,0);assert(!fs.existsSync(f.record()));assert(!fs.existsSync(output));
    }
});

test('schema family permits targeted then overall continuation but rejects pre-policy sessions',async t=>{
    const f=fixture(t);
    const target=await call({...f.request,reviewOutputKind:'targeted'});assert.equal(target.verdict,undefined);
    const overall=await call({...f.request,reviewOutputKind:'review',requireSessionContinuation:true});assert.equal(overall.id,target.id);assert.equal(overall.resumed,target.id);
    const saved=JSON.parse(fs.readFileSync(f.record(),'utf8'));assert.match(saved.schemaPolicy,/^agy-review-output:[a-f0-9]{64}$/);
    delete saved.schemaPolicy;fs.writeFileSync(f.record(),JSON.stringify(saved));const count=f.calls().length;
    await assert.rejects(call({...f.request,requireSessionContinuation:true}),/AGY_SESSION_BINDING_MISMATCH/);assert.equal(f.calls().length,count);
});

test('incompatible CLI reports its real flag error once without fallback; non-review roles have no schema',async t=>{
    const f=fixture(t);
    await assert.rejects(call({...f.request,prompt:'unsupported-schema'}),/unknown flag: --json-schema/);
    assert.equal(f.calls().length,1);assert(!fs.existsSync(f.schemaInfo().path));
    for(const role of ['dev','plan-propose','audit','verify-finding']){
        await call({...f.request,role,sessionId:crypto.randomUUID()});
        assert(!f.calls().at(-1).arguments.includes('--json-schema'));assert.equal(f.schemaInfo().path,'');
    }
});

test('actual targeted workflow transports a verdict-free schema then overall review in the same native conversation',async t=>{
    const f=fixture(t),requests=[];
    const w=new Workflow(f.store,{agent:async(req,opts)=>{
        if(req.role==='dev')return '{"summary":"Synthetic transport only","needsDecision":false,"fixes":[]}';
        requests.push(req);return invokeAgent(req,opts);
    }});
    const r=w.create({workspaceRoot:f.workspace,mode:'direct',taskPrompt:'Synthetic targeted transport only',verifyCommand:'node --check app.js',reviewProvider:'antigravity',reviewModel:'gemini-4-argon-high',reviewReasoningEffort:'high',maxRounds:1,cleanRoundsRequired:1});
    r.sourceAudit={id:'synthetic',verificationEvidence:[]};
    r.bugs=[{id:'BUG-0001',file:'app.js',severity:'HIGH',problem:'Synthetic finding',evidence:'Synthetic only',acceptance:'No repair claimed',status:'OPEN',history:[]}];
    w.launch(r);await w.active.promise;const saved=f.store.read('runs',r.id);
    assert.equal(saved.status,'REJECTED_MAX_ROUNDS',saved.error);assert.notEqual(saved.bugs[0].status,'VERIFIED_CLOSED');
    assert.deepEqual(requests.map(r=>r.reviewOutputKind),['targeted','review']);
    const calls=f.calls();assert.equal(calls.length,2);assert.equal(calls[0].id,calls[1].id);
    assert(!calls[0].schema.required.includes('verdict'));assert(calls[1].schema.required.includes('verdict'));
    assert.equal(saved.targetedReview.verifications[0].result,'UNRESOLVED');assert(saved.targetedReview.materialPart);
});

test('pre-schema cached partial approval cannot be reused under the new transport policy',async t=>{
    const f=fixture(t);let seeded=false;
    fs.writeFileSync(path.join(f.workspace,'other.js'),'module.exports=2;\n');
    const w=new Workflow(f.store,{agent:invokeAgent,emit:(type,r)=>{
        if(type==='run_update'&&r.reviewMaterials&&!r.materialReviewProgress&&!seeded){
            const oldIdentity=crypto.createHash('sha256').update(JSON.stringify({id:r.reviewMaterials.id,round:r.round,phase:r.phase,session:r.reviewSessionId,provider:r.config.reviewProvider,model:r.config.reviewModel,effort:r.config.reviewReasoningEffort})).digest('hex');
            r.materialReviewProgress={identity:oldIdentity,packageId:r.reviewMaterials.id,parts:[{id:'part-1',artifact:'obsolete-approval-must-not-be-read.txt'}]};seeded=true;
        }
    }});
    const r=w.create({workspaceRoot:f.workspace,mode:'audit',taskPrompt:'Synthetic policy change test',verifyCommand:'node --check app.js',reviewProvider:'antigravity',reviewModel:'gemini-4-argon-high',reviewReasoningEffort:'high',reviewMaterials:{paths:['app.js','other.js'],maxFiles:1},maxRounds:1,cleanRoundsRequired:1});
    w.launch(r);await w.active.promise;const saved=f.store.read('runs',r.id);
    assert(seeded);assert.equal(saved.status,'APPROVED',saved.error);assert.equal(f.calls().length,2);assert.equal(saved.materialReviewProgress.parts.length,2);
});

test('schema-mode canonical native object is authoritative with duplicate, disagreeing or absent rendered text',async t=>{
    const f=fixture(t);
    for(const prompt of ['canonical-duplicate','canonical-text-disagrees','canonical-no-text']){
        const answer=await call({...f.request,prompt});assert.equal(answer.verdict,'APPROVED');assert.equal(answer.summary,'Fake diagnostic only');
        assert(!fs.existsSync(f.schemaInfo().path));assert(!fs.existsSync(path.dirname(f.schemaInfo().path)));
        assert.throws(()=>process.kill(Number(fs.readFileSync(f.identityFile,'utf8')),0),/ESRCH/);
    }
});

test('schema-mode missing, non-object or mismatched native fields fail closed before downstream approval',async t=>{
    const f=fixture(t);
    for(const prompt of ['missing-structured','string-structured','array-structured','missing-echo','string-echo','wrong-echo','case-echo','wrong-init-echo']){
        await assert.rejects(call({...f.request,prompt}),/INVALID_AGY_REVIEW_OUTPUT|INVALID_AGY_REVIEW_SCHEMA/,prompt);
        assert(!fs.existsSync(f.schemaInfo().path));assert(!fs.existsSync(path.dirname(f.schemaInfo().path)));
    }
});

test('schema canonical receipt survives a 50k Unicode prompt through real bridge processes',async t=>{
    const f=fixture(t),receipt={packageId:'FAKE_NOT_SOURCE_APPROVAL_行',partId:'fake-😀',coverage:['exact-FAKE-行-😀']};
    const prompt='Synthetic inert 行😀 "quoted"\n'.repeat(2100)+'\nMATERIAL_PART '+JSON.stringify(receipt);
    assert(prompt.length>50000);
    const result=await call({...f.request,prompt},{timeoutMs:20000});assert.deepEqual(result.materialPart,receipt);assert.equal(f.calls()[0].prompt,prompt);
    assert(!fs.existsSync(f.schemaInfo().path));assert(!fs.existsSync(path.dirname(f.schemaInfo().path)));
});

test('non-schema native roles keep raw response behavior despite structured-looking text',async t=>{
    const f=fixture(t);
    const raw=await invokeAgent({...f.request,role:'dev',prompt:'duplicate-object'},{timeoutMs:15000});
    assert.match(raw,/\}\{/);assert.equal(f.schemaInfo().path,'');
});

test('native session schema policy binding rejects both downgrade and upgrade before process launch',async t=>{
    const f=fixture(t);await call(f.request);const original=JSON.parse(fs.readFileSync(f.record(),'utf8'));
    for(const variant of ['missing','different']){
        const saved={...original};if(variant==='missing')delete saved.schemaPolicy;else saved.schemaPolicy+='-stale';
        fs.writeFileSync(f.record(),JSON.stringify(saved));const count=f.calls().length;
        await assert.rejects(call({...f.request,requireSessionContinuation:true}),/AGY_SESSION_BINDING_MISMATCH/);assert.equal(f.calls().length,count);
    }
    // Same role, workspace and logical identity; a direct non-schema call cannot
    // downgrade the saved binding even though no policy is supplied by the caller.
    fs.writeFileSync(f.record(),JSON.stringify(original));const count=f.calls().length;
    const script=path.join(f.root,'policy-downgrade.ps1');
    fs.writeFileSync(script,`. ${quote(path.join(__dirname,'../engine/agy-session.ps1'))}\ntry { Initialize-AgyNativeSession -CliArguments @('--print','') -WorkspaceRoot ${quote(f.workspace)} -Role review -SessionId ${quote(f.request.sessionId)} -SessionFile ${quote(f.record())} -RequireSessionContinuation $true; exit 8 } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`);
    const result=await execute('pwsh',['-NoProfile','-File',script],{timeoutMs:15000});assert.equal(result.code,1);assert.match(result.stderr,/AGY_SESSION_BINDING_MISMATCH/);assert.equal(f.calls().length,count);
});

test('schema family and precise kind identities agree across Node and PowerShell and schemas cannot mutate shared state',async t=>{
    const f=fixture(t),{reviewOutput}=require('../engine/agy-review-output.js');
    const before=reviewOutput('review');assert(Object.isFrozen(before.schema));assert(Object.isFrozen(before.schema.properties.materialPart));
    assert.throws(()=>{before.schema.properties.materialPart.required.push('fabricated');},TypeError);
    const script=path.join(f.root,'schema-policy.ps1');fs.writeFileSync(script,`. ${quote(path.join(__dirname,'../engine/agy-review-output.ps1'))}\n@('review','targeted') | ForEach-Object { Get-AgyReviewOutput -Kind $_ } | ConvertTo-Json -Depth 40 -Compress`);
    const result=await execute('pwsh',['-NoProfile','-File',script],{timeoutMs:15000});assert.equal(result.code,0,result.stderr);
    const ps=JSON.parse(result.stdout);const digest=crypto.createHash('sha256').update(fs.readFileSync(path.join(__dirname,'../engine/agy-review-output.json'))).digest('hex');
    for(const [i,kind] of ['review','targeted'].entries()){
        const js=reviewOutput(kind);assert.equal(js.familyPolicy,`agy-review-output:${digest}`);assert.equal(js.policy,`${js.familyPolicy}:${kind}`);
        assert.equal(ps[i].Policy,js.familyPolicy);assert.equal(ps[i].KindPolicy,js.policy);assert.deepEqual(ps[i].Schema,js.schema);
    }
});

test('schema catalog digest stays fresh in a long-lived Node process; stale policy cannot resume',async t=>{
    const f=fixture(t),dir=path.join(f.root,'catalog');fs.mkdirSync(dir);
    for(const name of ['agy-review-output.js','agy-review-output.json'])fs.copyFileSync(path.join(__dirname,'../engine',name),path.join(dir,name));
    // Load the owned fixture module rather than modifying the repository catalog.
    const loadCatalog=require('node:module').createRequire(__filename);
    const {reviewOutput}=loadCatalog(path.join(dir,'agy-review-output.js')),before=reviewOutput();
    fs.appendFileSync(path.join(dir,'agy-review-output.json'),'\n');const after=reviewOutput();assert.notEqual(before.familyPolicy,after.familyPolicy);
    await call(f.request);const saved=JSON.parse(fs.readFileSync(f.record(),'utf8'));saved.schemaPolicy=after.familyPolicy;fs.writeFileSync(f.record(),JSON.stringify(saved));
    const count=f.calls().length;await assert.rejects(call(f.request),/AGY_SESSION_BINDING_MISMATCH/);assert.equal(f.calls().length,count);
});

test('deep JSON schema comparison ignores nested object key order but preserves array order, scalar types and case',async t=>{
    const f=fixture(t),script=path.join(f.root,'deep-schema.ps1');
    fs.writeFileSync(script,`. ${quote(path.join(__dirname,'../engine/agy-review-output.ps1'))}
$a=[ordered]@{type='object'; nested=[ordered]@{z=@(1,'Case',$true,$null,[ordered]@{b='B';a='A'});a=2}}
$b=[ordered]@{nested=[ordered]@{a=2;z=@(1,'Case',$true,$null,[ordered]@{a='A';b='B'})};type='object'}
$file=${quote(path.join(f.root,'deep-schema.json'))}
$b|ConvertTo-Json -Depth 30|Set-Content -LiteralPath $file
Confirm-AgyReviewSchemaFile -Path $file -Expected $a
Confirm-AgyReviewSchemaFile -Path $file -Expected @{type='object';nested=@{a=2;z=@(1,'Case',$true,$null,@{a='A';b='B'})}}
foreach($json in @('{"type":"Object","nested":{"a":2,"z":[1,"Case",true,null,{"a":"A","b":"B"}]}}','{"type":"object","nested":{"a":2,"z":[1,"case",true,null,{"a":"A","b":"B"}]}}','{"type":"object","nested":{"a":2,"z":["1","Case",true,null,{"a":"A","b":"B"}]}}','{"type":"object","nested":{"a":2,"z":[1,"Case",1,null,{"a":"A","b":"B"}]}}','{"Type":"object","nested":{"a":2,"z":[1,"Case",true,null,{"a":"A","b":"B"}]}}','{"type":"object","nested":{"a":2,"z":[1,"Case",null,true,{"a":"A","b":"B"}]}}')){
    [IO.File]::WriteAllText($file,$json);$rejected=$false
    try{Confirm-AgyReviewSchemaFile -Path $file -Expected $a}catch{$rejected=$_.Exception.Message -match 'INVALID_AGY_REVIEW_SCHEMA'}
    if(-not $rejected){throw 'DEEP_SCHEMA_MISMATCH_ACCEPTED'}
}
Write-Output 'PASS'
`);
    const result=await execute('pwsh',['-NoProfile','-File',script],{timeoutMs:15000});assert.equal(result.code,0,result.stderr);assert.match(result.stdout,/PASS/);
});

'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path');
const {Watchdog,options,eligible,DEFAULTS}=require('../engine/review-liveness');
const {execute}=require('../engine/process-runner');
const {createFixture}=require('./helpers/studio-fixture');
const {largeContextFixture,contextFixture,finish}=require('./helpers/context-native-fixture');
test('thresholds reject coercion/unknown fields, with honest 15 minute silence and 15 second terminal defaults',()=>{
    assert.equal(DEFAULTS.idleSeconds,900);assert.equal(DEFAULTS.postTerminalExitSeconds,15);
    for(const value of [null,[],{idleSeconds:'1'},{idleSeconds:0},{autoRecover:1},{maxRestarts:99},{startupGraceSeconds:601},{maxRunSeconds:86401}])assert.throws(()=>options(value),/INVALID_REVIEW_LIVENESS/);
});
test('fake clock: useful public lifecycle progress renews idle; heartbeat, repeated sequence and arbitrary clocks do not',()=>{
    const w=new Watchdog({idleSeconds:1,startupGraceSeconds:2},10000,20000);
    w.observe({sequence:1,lastProgressAt:new Date(10000).toISOString()});
    w.observe({sequence:2,lastTransportAt:new Date(11999).toISOString()});
    assert.equal(w.reason(11999),null);assert.equal(w.reason(12000),'CLI_IDLE_TIMEOUT');
    w.observe({sequence:3,lastProgressAt:new Date(11900).toISOString()});assert.equal(w.reason(12500),null);
    w.observe({sequence:3,lastProgressAt:new Date(12900).toISOString()});assert.equal(w.reason(12900),'CLI_IDLE_TIMEOUT');
    w.observe({sequence:4,lastProgressAt:new Date(25000).toISOString()});assert.equal(w.reason(20000),'EXECUTION_TIMEOUT');
});
test('terminal has its own immutable exit window, even with later progress and a slower WAITING_MODEL policy',()=>{
    const w=new Watchdog({idleSeconds:900,postTerminalExitSeconds:1,startupGraceSeconds:0},10000,20000);
    w.observe({sequence:1,lastProgressAt:new Date(11000).toISOString(),terminalReceived:true,events:[{kind:'TERMINAL',at:new Date(11000).toISOString()}]});
    w.observe({sequence:2,lastProgressAt:new Date(11999).toISOString(),terminalReceived:true});
    assert.equal(w.reason(12000),'CLI_COMPLETION_EXIT_TIMEOUT');assert.equal(w.reason(20000),'EXECUTION_TIMEOUT');
});
test('actual adapter same-index completion renews watchdog once; delayed heartbeat cannot renew it',async t=>{
    const f=contextFixture(t),file=path.join(f.root,'agy.ps1');
    const steps=[{step_index:3,step_type:'tool',tool_name:'run_command',state:'ACTIVE'},{step_index:3,step_type:'tool',tool_name:'run_command',state:'DONE'}];
    const lines=steps.map(step=>`[Console]::Out.WriteLine((@{event='step_update';step_update=(@{conversation_id=$id}+('${JSON.stringify(step)}'|ConvertFrom-Json -AsHashtable))}|ConvertTo-Json -Compress))\nStart-Sleep -Milliseconds 100`).join('\n');
    fs.writeFileSync(file,fs.readFileSync(file,'utf8').replace('$status=if($bad',lines+'\n'+lines.split('\n')[2]+'\n$status=if($bad'));
    const run=await finish(f.w,f.w.create({...f.config,reviewMaterials:{paths:['app.js']}}));assert.equal(run.status,'APPROVED',run.error);
    const dir=path.dirname(f.store.file('runs',run.id)),j=JSON.parse(fs.readFileSync(path.join(dir,fs.readdirSync(dir).find(n=>n.endsWith('.diagnostic.json')))));
    const events=j.events.filter(e=>e.kind==='STEP');assert.equal(events.length,2);
    const active=Date.parse(events[0].at),done=Date.parse(events[1].at),w=new Watchdog({idleSeconds:1,startupGraceSeconds:0},active,done+10000);
    w.observe({sequence:1,lastProgressAt:events[0].at});assert.equal(w.reason(active+1000),'CLI_IDLE_TIMEOUT');
    w.observe({sequence:2,lastProgressAt:events[1].at});assert.equal(w.reason(active+1000),null);
    w.observe({sequence:3,lastTransportAt:new Date(done+999).toISOString()});assert.equal(w.reason(done+1000),'CLI_IDLE_TIMEOUT');
});
test('real quiet-heartbeat child times out, journals failure before kill and verifies owned tree cleanup',async t=>{
    const f=createFixture(t),pidfile=path.join(f.root,'pid.json'),journal=path.join(f.root,'failure.json');let pid;
    const start=Date.now(),w=new Watchdog({idleSeconds:1,startupGraceSeconds:0},start,start+8000);
    await assert.rejects(execute(process.execPath,['-e',`require('fs').writeFileSync(${JSON.stringify(pidfile)},JSON.stringify(process.pid));setInterval(()=>console.log('heartbeat'),50);`],{
        timeoutMs:8000,onSpawn:p=>pid=p.pid,onOutput:()=>{},health:()=>w.reason(Date.now()),onFailure:code=>{
            process.kill(pid,0);fs.writeFileSync(journal,JSON.stringify({code,aliveBeforeCleanup:true}));
        }}),e=>{assert.match(e.message,/CLI_IDLE_TIMEOUT/);assert.equal(e.cleanupVerified,true);return true;});
    assert.equal(JSON.parse(fs.readFileSync(journal)).aliveBeforeCleanup,true);assert.throws(()=>process.kill(pid,0),/ESRCH/);
});
function recoveryFixture(t,{failures=1,cleanup=true}={}) {
    const f=largeContextFixture(t,{fileCount:2}),agent=f.w.agent,command=f.w.command;let attempts=0,gates=0;
    f.run.config.reviewOutputCorrections=2;
    f.w.command=async(...a)=>{gates++;return command(...a);};
    f.w.agent=async(...a)=>{attempts++;if(attempts<=failures){const e=Error('CLI_IDLE_TIMEOUT');e.cleanupVerified=cleanup;throw e;}return agent(...a);};
    return {...f,counts:()=>({attempts,gates})};
}
test('automatic recovery uses fresh whole epoch, preserves failed attempts and budget, and never reruns developer/gate',async t=>{
    const f=recoveryFixture(t),saved=await finish(f.w,f.run);
    assert.equal(saved.status,'APPROVED',saved.error);assert.equal(saved.reviewRestarts,1);
    assert.equal(saved.reviewEpochHistory[0].failure.error,'CLI_IDLE_TIMEOUT');assert.equal(saved.reviewEpochHistory[0].progress.parts.length,0);
    assert.equal(saved.reviewEpochHistory[0].reason,'AUTOMATIC_IDLE_RECOVERY');assert.equal(saved.callLedger.attempts[0].status,'TIMED_OUT');
    assert.equal(saved.idleRecovery.partialEvidenceAdopted,false);assert.equal(saved.idleRecovery.state,'FINISHED');
    assert(saved.reviewEpoch.deadlineUnixMs<=saved.reviewEpochHistory[0].epoch.deadlineUnixMs);
    assert.equal(saved.reviewEpoch.maxCalls,saved.reviewEpochHistory[0].epoch.maxCalls-saved.reviewEpochHistory[0].epoch.callsUsed);
    assert.equal(f.counts().gates,1);assert.equal(saved.callLedger.attempts.filter(a=>a.role==='dev').length,0);
});
test('two restart limit survives accounting and ends with actionable NEEDS_ATTENTION',async t=>{
    const f=recoveryFixture(t,{failures:99}),saved=await finish(f.w,f.run);
    assert.equal(saved.status,'NEEDS_ATTENTION',saved.error);assert.equal(saved.reviewRestarts,2);
    assert.match(saved.error,/REVIEW_RESTART_LIMIT/);assert.equal(saved.callLedger.attempts.length,3);
    assert(saved.callLedger.attempts.every(a=>a.status==='TIMED_OUT'));assert.equal(saved.reviewEpochHistory.length,2);assert.equal(f.counts().gates,1);
});
test('exhausted durable wall budget parks attention and cannot be renewed by a retry',async t=>{
    const f=recoveryFixture(t);f.w.agent=async()=>{f.run.livenessDeadlineUnixMs=Date.now()-1;const error=Error('EXECUTION_TIMEOUT');error.cleanupVerified=true;throw error;};
    const saved=await finish(f.w,f.run);assert.equal(saved.status,'NEEDS_ATTENTION');assert.equal(saved.error,'REVIEW_LIVENESS_RUN_DEADLINE_EXHAUSTED');
    assert.equal(saved.callLedger.attempts.length,1);assert.equal(saved.reviewRestarts,undefined);assert(saved.livenessDeadlineUnixMs<Date.now());
    assert.equal(saved.callLedger.attempts[0].errorCode,'EXECUTION_TIMEOUT');
});
test('uncertain cleanup, quota/schema failures, user stop, developer phases and legacy configs never auto recover',()=>{
    const run={status:'FAILED',mode:'audit',phase:'REVIEW',config:{reviewProvider:'antigravity',reviewContexts:{maxParts:1},reviewLiveness:{autoRecover:true}},lastCallCleanupVerified:true,error:'CLI_IDLE_TIMEOUT'};
    assert(eligible(run));for(const changed of [{lastCallCleanupVerified:false},{error:'CLI_COMPLETION_EXIT_TIMEOUT'},{error:'QUOTA_EXCEEDED'},{error:'INVALID_AGY_REVIEW_SCHEMA'},{phase:'DEV'},{status:'STOPPED'},{mode:'direct'},{config:{...run.config,reviewLiveness:undefined}}])assert(!eligible({...run,...changed}));
    assert(!eligible(run,{aborted:true}));
});
for(const drift of ['source','gate','model','schema','session','budget','deadline','cancel'])test(`automatic recovery rechecks ${drift} and sends no duplicate calls`,async t=>{
    const f=recoveryFixture(t);let changed=false;
    f.w.emit=(type,run)=>{
        if(type!=='run_update'||changed||run.idleRecovery?.state!=='PENDING')return;changed=true;
        if(drift==='source')fs.appendFileSync(path.join(f.workspace,'app.js'),'// drift');
        if(drift==='gate')fs.appendFileSync(f.store.file('runs',run.id,run.testGate.artifact),'drift');
        if(drift==='model')run.config.reviewModel='drift';
        if(drift==='schema')run.reviewEpoch.binding='drift';
        if(drift==='session')run.reviewSessionId='drift';
        if(drift==='budget')run.budget.limits.maxAttempts=1;
        if(drift==='deadline')run.reviewEpoch.deadlineUnixMs=Date.now()-1;
        if(drift==='cancel')f.w.active.controller.abort();
    };
    const saved=await finish(f.w,f.run);assert(changed);assert.equal(f.counts().attempts,1);assert.equal(f.counts().gates,1);
    assert.equal(saved.status,drift==='cancel'?'STOPPED':'NEEDS_ATTENTION',saved.error);assert.notEqual(saved.status,'APPROVED');
});
test('crash between failure and recovery never auto replays ambiguous calls; legacy and stopped history remains unchanged',async t=>{
    const f=recoveryFixture(t,{failures:1,cleanup:false}),saved=await finish(f.w,f.run);
    saved.idleRecovery={state:'PENDING',cause:'CLI_IDLE_TIMEOUT'};saved.reviewRestarts=1;f.store.save('runs',saved);
    f.w.recover();const recovered=f.store.read('runs',saved.id);
    assert.equal(recovered.status,'NEEDS_ATTENTION');assert.equal(recovered.reviewRestarts,1);assert.equal(recovered.idleRecovery.state,'INTERRUPTED');
    assert.equal(recovered.callLedger.attempts[0].status,'TIMED_OUT');assert.equal(f.counts().attempts,1);
    recovered.status='STOPPED';recovered.idleRecovery.state='PENDING';f.store.save('runs',recovered);f.w.recover();assert.equal(f.store.read('runs',saved.id).status,'STOPPED');
});
test('real owned AGY fixture terminal without exit is retained and cleaned without a full-review retry',async t=>{
    const f=contextFixture(t),file=path.join(f.root,'agy.ps1'),original=fs.readFileSync(file,'utf8');
    fs.writeFileSync(file,original+'\nif($cfg.hangAfterTerminal){while($true){Start-Sleep -Milliseconds 100}}\n');f.set({hangAfterTerminal:true});
    let recovered=false;f.w.emit=(type,run)=>{if(type==='run_update'&&!recovered&&run.idleRecovery?.state==='PENDING'){recovered=true;f.set({});}};
    const run=f.w.create({...f.config,reviewMaterials:{paths:['app.js']},reviewLiveness:{idleSeconds:30,startupGraceSeconds:10,postTerminalExitSeconds:1}});
    const saved=await finish(f.w,run);assert.equal(saved.status,'FAILED',saved.error);assert.equal(recovered,false);
    assert.equal(saved.reviewRestarts,undefined);assert.equal(saved.callLedger.attempts[0].errorCode,'CLI_COMPLETION_EXIT_TIMEOUT');
    assert.equal(saved.callLedger.attempts.length,1);assert.equal(saved.reviewEpochHistory?.length||0,0);
    assert.deepEqual(f.counts(),{gates:1,dev:0});assert.equal(saved.materialReviewProgress.parts.length,0);
    const diagnostics=fs.readdirSync(path.dirname(f.store.file('runs',saved.id))).filter(n=>n.endsWith('.diagnostic.json')).map(n=>JSON.parse(fs.readFileSync(f.store.file('runs',saved.id,n))));
    assert(diagnostics.some(d=>d.status==='FAILED'&&d.terminalReceived&&d.runnerCleanupComplete));
});
test('wrong-schema terminal followed by a hang is a schema failure, never an idle recovery',async t=>{
    const f=contextFixture(t),file=path.join(f.root,'agy.ps1');let source=fs.readFileSync(file,'utf8');
    source=source.replace("[Console]::Out.WriteLine((@{event='result';", "$schema=@{type='object'}\n[Console]::Out.WriteLine((@{event='result';");
    fs.writeFileSync(file,source+'\nwhile($true){Start-Sleep -Milliseconds 100}\n');
    const saved=await finish(f.w,f.w.create({...f.config,reviewMaterials:{paths:['app.js']},reviewLiveness:{postTerminalExitSeconds:1}}));
    assert.equal(saved.status,'FAILED');assert.match(saved.error,/INVALID_AGY_REVIEW_SCHEMA/);assert.equal(saved.reviewRestarts,undefined);
    assert.equal(saved.callLedger.attempts.length,1);assert.equal(saved.materialReviewProgress.parts.length,0);assert.deepEqual(f.counts(),{gates:1,dev:0});
});

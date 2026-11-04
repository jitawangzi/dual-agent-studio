'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),path=require('path');
const {createFixture}=require('./helpers/studio-fixture');
const {Workflow}=require('../engine/workflow');
const {classifyProviderError}=require('../engine/provider-errors');
const receipt=req=>JSON.parse(req.prompt.split('\n').find(l=>l.startsWith('MATERIAL_PART ')).slice(14));
function response(req,bad=false){const r=receipt(req);return JSON.stringify({verdict:'APPROVED',summary:'Fixture source review',scopeComplete:true,acceptanceComplete:true,coverage:['supplied source'],issues:[],verifications:[],materialPart:bad?{packageId:r.packageId,partId:r.partId,chunkHashes:r.coverage}:r});}
function setup(t,agent,options={}){
    const f=createFixture(t);fs.writeFileSync(path.join(f.workspace,'other.js'),'module.exports=2;\n');let gates=0,devs=0;
    const w=new Workflow(f.store,{agent:async(req,opts)=>{if(req.role==='dev'){devs++;return '{"summary":"fixture","needsDecision":false,"fixes":[]}';}return agent(req,opts,f,w);},command:async()=>{gates++;return {code:0,stdout:'exact executed gate',stderr:''};}});
    const r=w.create({workspaceRoot:f.workspace,mode:'direct',taskPrompt:'Fixture source review',verifyCommand:'node --check app.js',reviewProvider:'antigravity',reviewModel:'gemini-4-argon-high',reviewReasoningEffort:'high',maxRounds:1,cleanRoundsRequired:1,reviewMaterials:{paths:['app.js','other.js'],maxFiles:1},...options});
    return {f,w,r,counts:()=>({gates,devs}),finish:async()=>{w.launch(r);await w.active.promise;return f.store.read('runs',r.id);}};
}
test('invalid AGY receipt gets a second call for only the failed part with same session and deadline',async t=>{
    const calls=[];const x=setup(t,async(req,opts)=>{calls.push({req,opts});return response(req,calls.length===2);});
    const saved=await x.finish();assert.equal(saved.status,'APPROVED',saved.error);assert.deepEqual(x.counts(),{gates:1,devs:1});
    assert.equal(calls.length,3);assert.deepEqual(calls.map(c=>receipt(c.req).partId),['part-1','part-2','part-2']);
    assert.equal(calls[1].req.sessionId,calls[2].req.sessionId);assert.equal(calls[2].req.requireSessionContinuation,true);
    assert.equal(calls[1].opts.deadlineUnixMs,calls[2].opts.deadlineUnixMs);
    assert(calls[2].req.prompt.startsWith(calls[1].req.prompt));assert.match(calls[2].req.prompt,/REVIEW_OUTPUT_CORRECTION/);
    assert.deepEqual(saved.callLedger.attempts.map(a=>a.status),['COMPLETED','COMPLETED','INVALID_RESPONSE','COMPLETED']);
    const failure=saved.failureHistory.find(f=>f.code==='OUTPUT_FORMAT');assert(failure.responseArtifact);assert.match(fs.readFileSync(x.f.store.file('runs',saved.id,failure.responseArtifact),'utf8'),/chunkHashes/);
    assert.equal(saved.reviewOutputRecovery[0].correctionsUsed,0);assert.equal(saved.reviewOutputRecovery[1].correctionsUsed,1);
});
test('bad receipts stop after one correction and consumed correction allowance survives resume',async t=>{
    let calls=0;const x=setup(t,async req=>{calls++;return response(req,true);});let saved=await x.finish();
    assert.equal(saved.status,'FAILED');assert.equal(calls,2);assert.equal(saved.history.length,0);assert.equal(saved.materialReviewProgress.parts.length,0);
    x.w.resume(saved.id);await x.w.active.promise;saved=x.f.store.read('runs',saved.id);
    assert.equal(saved.status,'FAILED');assert.equal(calls,2);assert.deepEqual(x.counts(),{devs:1,gates:1});
    assert.equal(saved.callLedger.attempts.filter(a=>a.status==='INVALID_RESPONSE').length,2);
});
test('interrupted correction cannot gain another provider call through manual phase resume',async t=>{
    let calls=0;const x=setup(t,async req=>{calls++;if(calls===1)return response(req,true);throw Error('AGY_SESSION_IDENTITY_MISSING');});
    let saved=await x.finish();assert.equal(saved.status,'FAILED');assert.equal(calls,2);
    x.w.resume(saved.id);await x.w.active.promise;saved=x.f.store.read('runs',saved.id);
    assert.equal(saved.status,'FAILED');assert.equal(calls,2);assert.deepEqual(x.counts(),{devs:1,gates:1});assert.equal(saved.reviewOutputRecovery[0].correctionsUsed,1);
});
test('a valid corrected receipt arriving after the original deadline fails closed',async t=>{
    // Freeze wall time through setup/persistence, then cross the actual original
    // deadline inside the correction. Machine load must not expire the first call
    // before this test reaches the late-response behavior it is checking.
    let clock=Date.now(),calls=0,originalDeadline;
    t.mock.method(Date,'now',()=>clock);
    const x=setup(t,async(req,opts)=>{
        calls++;
        if(calls===1){originalDeadline=opts.deadlineUnixMs;return response(req,true);}
        assert.equal(opts.deadlineUnixMs,originalDeadline);
        clock=originalDeadline+1;
        return response(req);
    },{timeoutSeconds:1});
    const saved=await x.finish();assert.equal(calls,2);assert.equal(saved.status,'FAILED');assert.match(saved.error,/EXECUTION_TIMEOUT/);assert.equal(saved.history.length,0);assert.equal(saved.materialReviewProgress.parts.length,0);assert.equal(saved.callLedger.attempts.at(-1).status,'TIMED_OUT');
});
for(const mode of ['source','config','confirmation','evidence','cancel','budget','deadline','permission','binding','quota','arguments','timeout'])test(`correction blocks ${mode} without DEV/test replay`,async t=>{
    let calls=0;const x=setup(t,async(req,opts,f,w)=>{
        calls++;
        if(mode==='permission')throw Error('PROVIDER_PERMISSION_DENIED: automatic approval review rejected shell action: policy denied');
        if(mode==='binding')throw Error('AGY_SESSION_BINDING_MISMATCH');
        if(mode==='quota')throw Error('HTTP 429 insufficient_quota');
        if(mode==='arguments')throw Error('PROVIDER_INVALID_ARGUMENT_400');
        if(mode==='timeout')throw Error('EXECUTION_TIMEOUT');
        if(mode==='source')fs.appendFileSync(path.join(f.workspace,'app.js'),'// mutation\n');
        if(mode==='config')w.active.run.config.reviewModel='changed';
        if(mode==='confirmation')w.active.run.approval={approvalId:'changed-confirmation'};
        if(mode==='evidence')fs.appendFileSync(f.store.file('runs',w.active.run.id,w.active.run.testGate.artifact),'tampered');
        if(mode==='cancel')w.active.controller.abort();
        if(mode==='deadline')await new Promise(r=>setTimeout(r,1100));
        return response(req,true);
    },{...(mode==='budget'?{budget:{maxAttempts:2}}:{}),...(mode==='deadline'?{timeoutSeconds:1}:{})});
    // active stores the controller, while the record is deliberately shared for mutation tests.
    const launch=x.w.launch.bind(x.w);x.w.launch=r=>{const result=launch(r);x.w.active.run=r;return result;};
    const saved=await x.finish();assert.notEqual(saved.status,'APPROVED');assert.equal(calls,1,saved.error);assert.deepEqual(x.counts(),{gates:1,devs:1});assert.equal(saved.history.length,0);
});
for(const mode of ['source','evidence','config','cancel'])test(`changes during correction also fail closed: ${mode}`,async t=>{
    let calls=0;const x=setup(t,async(req,opts,f,w)=>{
        calls++;if(calls===1)return response(req,true);
        if(mode==='source')fs.appendFileSync(path.join(f.workspace,'app.js'),'// changed during correction\n');
        if(mode==='evidence')fs.appendFileSync(f.store.file('runs',w.active.run.id,w.active.run.testGate.artifact),'tampered');
        if(mode==='config')w.active.run.config.reviewReasoningEffort='changed';
        if(mode==='cancel')w.active.controller.abort();
        return response(req);
    });
    const launch=x.w.launch.bind(x.w);x.w.launch=r=>{const result=launch(r);x.w.active.run=r;return result;};
    const saved=await x.finish();assert.notEqual(saved.status,'APPROVED');assert.equal(calls,2);assert.equal(saved.history.length,0);assert.equal(saved.materialReviewProgress.parts.length,0);assert.deepEqual(x.counts(),{devs:1,gates:1});
});
test('classifier separates structured quota, permission, startup, tool failures and successful quoted data',()=>{
    assert.equal(classifyProviderError(new Error('HTTP 429 insufficient_quota')).code,'QUOTA_EXHAUSTED');
    for(const [message,code] of [['PROVIDER_PERMISSION_DENIED: action blocked','PERMISSION_DENIED'],['PROVIDER_SANDBOX_FAILED: initialization','PROVIDER_STARTUP'],['AGY_SESSION_BINDING_MISMATCH','NATIVE_BINDING'],['PROVIDER_TOOL_FAILED: command failed','TOOL_FAILURE'],['MATERIAL_PART_COVERAGE_MISSING','OUTPUT_FORMAT'],['TEST_GATE_FAILED','TEST_GATE_FAILURE'],['SOURCE_CHANGED_DURING_REVIEW','SOURCE_CHANGED'],['RUN_CANCELLED','CANCELLED']])assert.equal(classifyProviderError(new Error(message)).code,code,message);
    assert.equal(classifyProviderError({type:'result',status:'SUCCESS',response:'HTTP 429 quota credentials'}).code,'UNKNOWN');
    assert.equal(classifyProviderError({type:'item.completed',item:{type:'agent_message',text:'429 quota'}}).code,'UNKNOWN');
});

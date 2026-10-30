'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('fs'),path=require('path');
const {contextFixture,finish}=require('./helpers/context-native-fixture');
const actual=require('./fixtures/review-output/missing-source-endline.actual-response.json');
const refs=r=>['issues','verifications','acceptanceChecks'].flatMap(k=>(r[k]||[]).flatMap(x=>x.evidenceRefs||[]));
const source=()=>({kind:'SOURCE',file:'app.js',startLine:31,explanation:'Owned source concern'});
const finding=()=>({file:'app.js',problem:'Synthetic unresolved defect',severity:'HIGH',evidence:'Owned source observation',acceptance:'Independent verification required',evidenceRefs:[source()]});

// Owned fake AGY executable with production stdin/native/schema/ledger handling.
// The historical public response is data, never real approval or DB test proof.
function fixture(t,options={}) {
    const f=contextFixture(t),answer=path.join(f.root,'answer.json');
    fs.writeFileSync(path.join(f.workspace,'app.js'),Array.from({length:80},(_,i)=>`// Owned synthetic line ${i+1}\n`).join(''));
    const script=path.join(f.root,'agy.ps1');
    fs.writeFileSync(script,fs.readFileSync(script,'utf8').replace('$bad=$cfg.failPart',
        `$report=Get-Content -Raw -LiteralPath '${answer.replace(/'/g,"''")}'|ConvertFrom-Json -AsHashtable\nif($part.Count){$report.materialPart=$r}\nif($cfg.sourceSchemaDrift){$schema=@{type='object';properties=@{}}}\n$bad=$cfg.failPart`));
    let run;const calls=[],invoke=f.w.agent,nativeCalls=f.calls;
    f.w.agent=async(req,opts)=>{
        const report=structuredClone(actual);
        report.summary='Synthetic adaptation of historical public response; no server or DB execution.';
        report.coverage=['owned synthetic source'];report.coverageDetails=[];
        for(const ref of refs(report)){
            if(ref.kind==='TEST'){ref.artifact=run.testGate.artifact;ref.quote='Owned fixture gate PASS';ref.explanation='Owned synthetic gate only';}
            else {ref.file='app.js';if(calls.length||options.alwaysValid)ref.endLine=ref.startLine+1;}
        }
        for(const check of report.acceptanceChecks)check.evidence='Owned synthetic source/gate observation';
        options.report?.(report,calls.length,run,f);
        await options.beforeNative?.(calls.length,run,f);
        fs.writeFileSync(answer,JSON.stringify(report));calls.push({req,opts,report});
        const result=await invoke(req,opts);
        await options.afterNative?.(calls.length,run,f);
        return result;
    };
    const config={...f.config,reviewMaterials:{paths:['app.js','file1.js'],maxFiles:1},reviewContexts:options.legacy?undefined:{maxParts:4},...options.config};
    run=f.w.create(config);
    options.setup?.(run,f);
    return {...f,run,calls,nativeCalls,finish:()=>finish(f.w,run)};
}

for(const legacy of [true,false])test(`missing SOURCE endLine receives complete same-native correction (${legacy?'legacy':'bounded'})`,async t=>{
    const f=fixture(t,{legacy}),saved=await f.finish();
    assert.equal(saved.status,'APPROVED',saved.error);
    assert.equal(f.calls.length,3);assert.deepEqual(f.counts(),{dev:0,gates:1});
    const [a,b]=f.calls;
    assert.equal(a.opts.deadlineUnixMs,b.opts.deadlineUnixMs);
    assert.equal(a.req.sessionId,b.req.sessionId);assert.equal(b.req.requireSessionContinuation,true);
    assert.match(b.req.prompt,/REVIEW_OUTPUT_CORRECTION/);
    const native=f.nativeCalls();assert.equal(native.length,3);assert.equal(native[0].id,native[1].id);assert.equal(native[1].resume,native[0].id);
    assert.equal(saved.budget.reservations.filter(r=>r.status==='SETTLED').length,3);
    const ledger=saved.callLedger.attempts;assert.deepEqual(ledger.map(a=>a.status),['INVALID_RESPONSE','COMPLETED','COMPLETED']);
    assert.equal(saved.reviewOutputRecovery[0].correctionsUsed,1);
    assert.equal(saved.materialReviewProgress.parts.length,2);
    assert(refs(saved.lastReview).filter(r=>r.kind==='SOURCE').every(r=>Number.isInteger(r.endLine)));
    const original=fs.readFileSync(f.store.file('runs',saved.id,ledger[0].responseArtifact),'utf8');
    assert.equal(refs(JSON.parse(original)).filter(r=>r.kind==='SOURCE'&&!Object.hasOwn(r,'endLine')).length,4);
});

for(const limit of [0,1])test(`missing endLine fails closed after correction allowance ${limit}`,async t=>{
    const f=fixture(t,{config:{reviewOutputCorrections:limit},report:r=>{for(const ref of refs(r))if(ref.kind==='SOURCE')delete ref.endLine;}});
    let saved=await f.finish();assert.equal(saved.status,'FAILED');assert.match(saved.error,/MISSING_SOURCE_END_LINE/);
    assert.equal(f.calls.length,limit+1);assert.equal(saved.materialReviewProgress.parts.length,0);assert.equal(saved.history.length,0);
    f.w.resume(saved.id);await f.w.active.promise;saved=f.store.read('runs',saved.id);
    assert.equal(f.calls.length,limit+1);assert.deepEqual(f.counts(),{dev:0,gates:1});assert.equal(saved.status,'FAILED');
});

for(const mode of ['budget','deadline','late-correction','uncertain'])test(`missing endLine respects ${mode} without gate/DEV replay`,async t=>{
    const f=fixture(t,{
        config:mode==='budget'?{budget:{maxAttempts:1}}:{},
        beforeNative:(i,run,f)=>{if(mode==='uncertain'&&i===1)f.set({failPart:'part-1',error:'synthetic network failure'});},
        afterNative:(n,run)=>{if((mode==='deadline'&&n===1)||(mode==='late-correction'&&n===2))run.reviewOutputRecovery[0].deadlineUnixMs=Date.now()-1;}
    });
    let saved=await f.finish();assert.notEqual(saved.status,'APPROVED');
    assert.equal(f.calls.length,['late-correction','uncertain'].includes(mode)?2:1,saved.error);
    assert.equal(saved.history.length,0);assert.equal(saved.materialReviewProgress.parts.length,0);
    if(mode==='budget')assert.match(saved.error,/BUDGET_EXHAUSTED/);
    if(mode.includes('deadline')||mode==='late-correction')assert.match(saved.error,/EXECUTION_TIMEOUT/);
    if(mode==='uncertain'){
        assert(saved.reviewEpoch.pending);f.w.resume(saved.id);await f.w.active.promise;
        saved=f.store.read('runs',saved.id);assert.equal(f.calls.length,2);assert.notEqual(saved.status,'APPROVED');
    }
    assert.deepEqual(f.counts(),{dev:0,gates:1});
});

const invalids={
    'invalid-path':r=>{r.acceptanceChecks[3].evidenceRefs[1].file='../secret';},
    'missing-path':r=>{delete r.acceptanceChecks[3].evidenceRefs[1].file;},
    'zero-start':r=>{r.acceptanceChecks[3].evidenceRefs[1].startLine=0;},
    'negative-start':r=>{r.acceptanceChecks[3].evidenceRefs[1].startLine=-1;},
    'string-start':r=>{r.acceptanceChecks[3].evidenceRefs[1].startLine='44';},
    'null-end':r=>{r.acceptanceChecks[3].evidenceRefs[1].endLine=null;},
    'string-end':r=>{r.acceptanceChecks[3].evidenceRefs[1].endLine='45';},
    'zero-end':r=>{r.acceptanceChecks[3].evidenceRefs[1].endLine=0;},
    'reversed-end':r=>{r.acceptanceChecks[3].evidenceRefs[1].endLine=43;},
    'empty-explanation':r=>{r.acceptanceChecks[3].evidenceRefs[1].explanation='';},
    'malformed-ref':r=>{r.acceptanceChecks[3].evidenceRefs.push(null);},
    'forged-test':r=>{r.acceptanceChecks[3].evidenceRefs.push({kind:'TEST',artifact:'forged',quote:'Owned fixture gate PASS',explanation:'forged'});},
    'forged-quote':(r,run)=>{r.acceptanceChecks[3].evidenceRefs.push({kind:'TEST',artifact:run.testGate.artifact,quote:'never executed',explanation:'forged'});},
    'later-verification-field':r=>{r.issues=[finding()];r.verifications=[{id:'BUG-0001',result:'UNRESOLVED',evidence:'later hard error',evidenceRefs:[{kind:'SOURCE',file:'../secret',startLine:1,endLine:2,explanation:'invalid'}]}];},
    'later-acceptance-field':r=>{r.issues=[finding()];r.acceptanceChecks[3].evidenceRefs[1].endLine=-1;},
    'later-semantic-error':r=>{r.verifications=[{id:'UNKNOWN',result:'RESOLVED',evidence:'Must not be masked'}];}
};
for(const [name,mutate] of Object.entries(invalids))test(`early missing endLine cannot mask ${name}`,async t=>{
    const f=fixture(t,{report:(r,i,run)=>mutate(r,run)}),saved=await f.finish();
    assert.equal(saved.status,'FAILED',saved.error);assert.equal(f.calls.length,1,saved.error);
    assert.equal(saved.reviewOutputRecovery[0].correctionsUsed,0);assert.equal(saved.materialReviewProgress.parts.length,0);
    assert.equal(saved.history.length,0);assert.deepEqual(f.counts(),{dev:0,gates:1});
});

for(const error of ['synthetic native failure','insufficient_quota','HTTP 503 network unavailable'])test(`native ERROR is never an evidence correction: ${error}`,async t=>{
    const f=fixture(t,{setup:(_run,f)=>f.set({failPart:'part-1',error})}),saved=await f.finish();
    assert.equal(saved.status,'FAILED');assert.equal(f.calls.length,1);assert.equal(saved.reviewOutputRecovery[0].correctionsUsed,0);
    assert(saved.reviewEpoch.pending);assert.deepEqual(f.counts(),{dev:0,gates:1});
});

function conservative(r,i){
    r.summary=i?'Honestly rechecked summary; p99 need not be sub-millisecond.':'Inaccurate benign summary eligible for honest recheck';
    r.verdict='REJECTED';r.scopeComplete=false;r.acceptanceComplete=false;
    r.issues=[finding()];if(i)r.issues[0].evidenceRefs[0].endLine=32;
    r.verifications=[{id:'BUG-0099',result:'DISPUTED',evidence:'Owned disputed verification'}];
    r.acceptanceChecks[0].result='FAIL';r.acceptanceChecks[1].result='BLOCKED';
}
const seed=run=>{run.bugs.push({id:'BUG-0099',status:'OPEN',history:[],file:'file1.js',problem:'Existing synthetic concern'});};
for(const mutation of ['drop-finding','weaken-finding','drop-verification','resolve-verification','drop-fail','pass-fail','drop-blocked','pass-blocked'])test(`format correction cannot ${mutation}`,async t=>{
    const f=fixture(t,{setup:seed,report:(r,i)=>{
        conservative(r,i);if(!i)return;
        if(mutation==='drop-finding')r.issues=[];
        if(mutation==='weaken-finding')r.issues[0].severity='LOW';
        if(mutation==='drop-verification')r.verifications=[];
        if(mutation==='resolve-verification')r.verifications[0].result='RESOLVED';
        if(mutation==='drop-fail')r.acceptanceChecks.shift();
        if(mutation==='pass-fail')r.acceptanceChecks[0].result='PASS';
        if(mutation==='drop-blocked')r.acceptanceChecks.splice(1,1);
        if(mutation==='pass-blocked')r.acceptanceChecks[1].result='PASS';
    }}),saved=await f.finish();
    assert.equal(saved.status,'FAILED',saved.error);assert.match(saved.error,/REVIEW_CORRECTION_CONCERN_LOST/);
    assert.equal(f.calls.length,2);assert.equal(saved.history.length,0);assert.equal(saved.materialReviewProgress.parts.length,0);
    assert.equal(saved.bugs[0].status,'OPEN');assert.deepEqual(f.counts(),{dev:0,gates:1});
});

test('correction preserves concerns and permits honest summary changes and additional findings',async t=>{
    const f=fixture(t,{setup:seed,report:(r,i)=>{
        conservative(r,i);
        if(i)r.issues.push({...finding(),problem:'Additional conservative synthetic concern',evidenceRefs:[]});
    }}),saved=await f.finish();
    assert.notEqual(saved.status,'APPROVED');assert.equal(saved.materialReviewProgress.parts.length,2,saved.error);
    assert.equal(f.calls.length,3);assert.match(saved.lastReview.summary,/Honestly rechecked/);
    assert.equal(saved.lastReview.verifications[0].result,'DISPUTED');
    assert.equal(saved.lastReview.acceptanceChecks[0].result,'FAIL');assert.equal(saved.lastReview.acceptanceChecks[1].result,'BLOCKED');
    assert(saved.lastReview.issues.some(x=>x.problem==='Additional conservative synthetic concern'));
});

for(const mode of ['source','gate','model','session','schema'])test(`missing endLine cannot recover ${mode} drift`,async t=>{
    const f=fixture(t,{beforeNative:(i,run,f)=>{
        if(mode==='source')fs.appendFileSync(path.join(f.workspace,'app.js'),'// changed after packaging\n');
        if(mode==='gate')fs.appendFileSync(f.store.file('runs',run.id,run.testGate.artifact),'forged gate');
        if(mode==='model')run.config.reviewModel='changed-model';
        if(mode==='session')run.reviewSessionId=require('crypto').randomUUID();
        if(mode==='schema')f.set({sourceSchemaDrift:true});
    }}),saved=await f.finish();
    assert.equal(saved.status,'FAILED');assert.equal(f.calls.length,1,saved.error);
    assert.equal(saved.reviewOutputRecovery[0].correctionsUsed,0);assert.equal(saved.history.length,0);
    assert.deepEqual(f.counts(),{dev:0,gates:1});
});

test('native UUID mismatch on correction is a hard failure and never replayed',async t=>{
    const f=fixture(t,{beforeNative:(i,_run,f)=>{if(i===1)f.set({failPart:'part-1',error:'mismatch'});}});
    let saved=await f.finish();assert.equal(saved.status,'FAILED');assert.equal(f.calls.length,2);
    assert(saved.reviewEpoch.pending);assert.equal(saved.materialReviewProgress.parts.length,0);
    f.w.resume(saved.id);await f.w.active.promise;saved=f.store.read('runs',saved.id);
    assert.equal(f.calls.length,2);assert.equal(saved.status,'FAILED');assert.deepEqual(f.counts(),{dev:0,gates:1});
});

for(const result of ['UNRESOLVED','DISPUTED'])test(`targeted correction cannot falsely resolve ${result}`,async t=>{
    const f=fixture(t,{setup:run=>{seed(run);run.sourceAudit={fixtureOnly:true};},report:(r,i)=>{
        r.verifications=[{id:'BUG-0099',result:i?'RESOLVED':result,evidence:'Owned targeted observation',evidenceRefs:[i?{...source(),endLine:32}:source()]}];
    }}),saved=await f.finish();
    assert.equal(saved.status,'FAILED',saved.error);assert.match(saved.error,/REVIEW_CORRECTION_CONCERN_LOST/);
    assert.equal(f.calls.length,2);assert.equal(saved.materialReviewProgress.parts.length,0);assert.equal(saved.bugs[0].status,'OPEN');
    assert.deepEqual(f.counts(),{dev:0,gates:1});
});

test('a later schema-format correction cannot erase a newly reported concern',async t=>{
    const f=fixture(t,{setup:seed,config:{reviewOutputCorrections:2},report:(r,i)=>{
        conservative(r,i);
        if(i===1){r.summary='';r.issues.push({...finding(),problem:'New concern on malformed correction',evidenceRefs:[]});}
    }}),saved=await f.finish();
    assert.equal(saved.status,'FAILED',saved.error);assert.match(saved.error,/REVIEW_CORRECTION_CONCERN_LOST/);
    assert.equal(f.calls.length,3);assert.equal(saved.history.length,0);assert.equal(saved.materialReviewProgress.parts.length,0);
    assert.equal(saved.reviewOutputRecovery[0].sourceEvidenceFloors.length,2);
    assert.deepEqual(f.counts(),{dev:0,gates:1});
});

for(const mutation of ['drop-source-refs','replace-source-location'])test(`correction cannot bypass explicit endLine by ${mutation}`,async t=>{
    const f=fixture(t,{report:(r,i)=>{
        if(!i)return;
        const check=r.acceptanceChecks[2];
        if(mutation==='drop-source-refs')delete check.evidenceRefs;
        else check.evidenceRefs[0].startLine++;
    }}),saved=await f.finish();
    assert.equal(saved.status,'FAILED',saved.error);assert.match(saved.error,/REVIEW_CORRECTION_CONCERN_LOST/);
    assert.equal(f.calls.length,2);assert.equal(saved.history.length,0);assert.equal(saved.materialReviewProgress.parts.length,0);
    assert.deepEqual(f.counts(),{dev:0,gates:1});
});

'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs');
const {largeContextFixture,finish}=require('./helpers/context-native-fixture');
const {sourceRequest}=require('../engine/review-phase-contract');
const {validateReceipt,aggregate}=require('../engine/review-packages');
const {correctionPrompt}=require('../engine/review-output-recovery');
const path=require('path'),crypto=require('crypto');
test('checkpoint acknowledgement cannot be accepted as even a single source part without a receipt',async t=>{
    const f=require('./helpers/studio-fixture').createFixture(t),{Workflow}=require('../engine/workflow');
    const response=fs.readFileSync(path.join(__dirname,'fixtures/checkpoint-source-transition/source-original.response.txt'),'utf8');
    const w=new Workflow(f.store,{snapshot:async()=>'same-source',command:async()=>({code:0,stdout:'owned gate',stderr:''}),agent:async()=>response});
    const run=await finish(w,w.create({workspaceRoot:f.workspace,mode:'audit',taskPrompt:'owned single part',verifyCommand:'node --check app.js',reviewProvider:'mock',reviewMaterials:{paths:['app.js']},cleanRoundsRequired:1,maxRounds:1}));
    assert.equal(run.status,'FAILED');assert.equal(run.error,'MATERIAL_PART_COVERAGE_MISSING');assert.equal(run.lastReview,null);
    assert.equal(run.callLedger.attempts.at(-1).status,'INVALID_RESPONSE');assert.equal(run.materialReviewProgress.parts.length,0);
});
test('retained part-61 public failures remain failures; SOURCE explicitly supersedes checkpoint at both request boundaries',()=>{
    const dir=path.join(__dirname,'fixtures/checkpoint-source-transition');
    const read=name=>fs.readFileSync(path.join(dir,name),'utf8');
    const provenance=JSON.parse(read('provenance.json'));
    for(const a of provenance.artifacts)assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(dir,a.fixture))).digest('hex'),a.sha256);
    assert.equal(provenance.acceptedParts,60);assert.equal(provenance.recovery.correctionsUsed,1);assert.equal(provenance.recovery.state,'EXHAUSTED');
    const original=read('source-original.prompt.txt'),receipt=JSON.parse(original.split('\n').find(l=>l.startsWith('MATERIAL_PART ')).slice(14));
    assert.equal(receipt.partId,'part-61');assert(original.includes('SOURCE_FILE_DATA '));
    for(const phase of ['source-original','source-correction']){
        const response=JSON.parse(read(phase+'.response.txt')),proof=JSON.parse(read(phase+'.public-result.json'));
        assert.equal(proof.nativeExitCode,0);assert.equal(proof.stdoutEof,true);assert.equal(proof.stderrEof,true);
        assert.equal(proof.result.conversation_id,'c3374c1d-6897-478a-975e-84cd547ec085');assert.equal(proof.accepted,false);
        assert.throws(()=>validateReceipt(response,{id:receipt.packageId},{id:receipt.partId,coverage:receipt.coverage}),/MATERIAL_PART_COVERAGE_MISSING/);
        assert.throws(()=>validateReceipt({...response,materialPart:receipt},{id:receipt.packageId},{id:receipt.partId,coverage:receipt.coverage}),/MATERIAL_PART_COVERAGE_MISSING/,'adding receipt must never turn checkpoint into source');
    }
    const current=sourceRequest(original,receipt);
    assert(current.startsWith('STUDIO_REVIEW_PHASE SOURCE\n'));assert(current.includes(original));
    assert.match(current,/supersedes every earlier CHECKPOINT_ACK/);
    assert.deepEqual(JSON.parse(current.split('\n').find(l=>l.startsWith('ACTIVE_SOURCE_REPORT_REQUIRED ')).slice(30)),receipt);
    assert.match(correctionPrompt(current,Error('MATERIAL_PART_COVERAGE_MISSING'),receipt),/earlier CHECKPOINT_ACK instructions and candidate reports are superseded/);
    assert.throws(()=>aggregate(Array(60).fill({}),{complete:true},Array(61).fill({})),/MATERIAL_PARTS_INCOMPLETE/);
});
test('routine checkpoints acknowledge only verified digest manifest; source and final audit retain strictness',async t=>{
    const f=largeContextFixture(t,{fileCount:21,part:(r,i)=>{if(i===0){r.verdict='REJECTED';r.issues.push({file:'app.js',severity:'HIGH',problem:'Retain original finding',evidence:'IMMUTABLE_ORIGINAL_FINDING_EVIDENCE',acceptance:'Independent source verification required'});}}});
    const saved=await finish(f.w,f.run);assert.equal(saved.status,'REJECTED_MAX_ROUNDS',saved.error);
    for(const c of f.calls.filter(c=>c.prompt.includes('\nMATERIAL_PART '))){
        assert(c.prompt.startsWith('STUDIO_REVIEW_PHASE SOURCE\n'));
        assert(c.prompt.includes('ACTIVE_SOURCE_REPORT_REQUIRED '));
        assert.equal(c.report.materialPart.partId,JSON.parse(c.prompt.split('\n').find(l=>l.startsWith('MATERIAL_PART ')).slice(14)).partId);
    }
    const calls=f.calls.filter(c=>c.prompt.includes('CHECKPOINT_ACK_REQUIRED '));assert(calls.length>0);
    for(const c of calls){
        assert(c.prompt.length<4000,'Receipt acknowledgement must be independent of accumulated source/report size');
        assert.match(c.prompt,/Do not re-review sources/);assert.match(c.prompt,/Do not reread coordinator code/);
        assert.match(c.prompt,/Do not rerun already passing unchanged tests/);
        assert(!c.prompt.includes('SOURCE_FILE_DATA'));assert(!c.prompt.includes('IMMUTABLE_ORIGINAL_FINDING_EVIDENCE'));
        const data=JSON.parse(c.prompt.split('\n').find(l=>l.startsWith('CHECKPOINT_CAPSULE_DATA ')).slice(24));
        assert.equal(data.receiptOnly,true);assert(data.receiptCount>0);assert.equal(typeof data.findingsDigest,'string');
        assert.equal(c.report.scopeComplete,false);assert.equal(c.report.verdict,'REJECTED');assert.deepEqual(c.report.issues,[]);
    }
    assert(f.calls.at(-1).prompt.includes('IMMUTABLE_ORIGINAL_FINDING_EVIDENCE'),'Final reconciliation must retain exact original findings');
    assert(saved.bugs.some(b=>b.problem==='Retain original finding'&&b.status==='OPEN'));
    for(const context of saved.reviewEpoch.contexts)assert.equal(f.hash(fs.readFileSync(f.store.file('runs',saved.id,context.capsule.artifact))),context.capsule.digest);
});
test('checkpoint prompt size stays bounded as verified source history grows; all source calls remain charged',async t=>{
    const f=largeContextFixture(t),saved=await finish(f.w,f.run);assert.equal(saved.status,'APPROVED',saved.error);
    const calls=f.calls.filter(c=>c.prompt.includes('CHECKPOINT_ACK_REQUIRED '));assert.equal(calls.length,10);
    assert(Math.max(...calls.map(c=>c.prompt.length))<4000);assert.equal(saved.callLedger.attempts.length,54+saved.reviewEpoch.reconciliationSize.pages);
    assert.equal(saved.materialReviewProgress.parts.length,43);assert.equal(saved.reviewEpoch.callsUsed,saved.callLedger.attempts.length);
    t.diagnostic(JSON.stringify({checkpointCalls:calls.length,maxPromptChars:Math.max(...calls.map(c=>c.prompt.length)),totalChargedCalls:saved.callLedger.attempts.length}));
});

'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs');
const {largeContextFixture,finish}=require('./helpers/context-native-fixture');
test('routine checkpoints acknowledge only verified digest manifest; source and final audit retain strictness',async t=>{
    const f=largeContextFixture(t,{fileCount:21,part:(r,i)=>{if(i===0){r.verdict='REJECTED';r.issues.push({file:'app.js',severity:'HIGH',problem:'Retain original finding',evidence:'IMMUTABLE_ORIGINAL_FINDING_EVIDENCE',acceptance:'Independent source verification required'});}}});
    const saved=await finish(f.w,f.run);assert.equal(saved.status,'REJECTED_MAX_ROUNDS',saved.error);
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
    assert(Math.max(...calls.map(c=>c.prompt.length))<4000);assert.equal(saved.callLedger.attempts.length,54);
    assert.equal(saved.materialReviewProgress.parts.length,43);assert.equal(saved.reviewEpoch.callsUsed,54);
    t.diagnostic(JSON.stringify({checkpointCalls:calls.length,maxPromptChars:Math.max(...calls.map(c=>c.prompt.length)),totalChargedCalls:saved.callLedger.attempts.length}));
});

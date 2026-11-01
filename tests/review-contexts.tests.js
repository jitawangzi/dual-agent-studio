'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('fs'),path=require('path');
const {contextFixture,finish}=require('./helpers/context-native-fixture');
const {largeContextFixture}=require('./helpers/context-native-fixture');

test('actual context task sources package completely at 100k/65k with byte-exact mandatory source and schema',async t=>{
    const M=require('../engine/review-materials'),{hash}=require('../engine/run-store');
    const workspace=path.resolve(__dirname,'..');
    const paths=['engine/workflow.js','engine/review-contexts.js','engine/review-restart.js','server.js','docs/review-materials.md','package.json','tests/review-contexts.tests.js','tests/helpers/context-native-fixture.js'];
    const material=await M.prepare({workspace,config:{paths,maxPromptChars:100000,maxFileChars:65000,maxParts:128},requiredPaths:paths,
        snapshot:'ACTUAL_CONTEXT_SOURCE_READINESS_ONLY',gate:{artifact:'NO_TEST_GATE'},
        evidence:'Read-only packaging regression. No provider, native session, database or test gate invoked.',
        basePrompt:'Inspect the complete selected actual context task sources.',endInstructions:'Readiness only; independent approval is pending.'});
    const {manifest,parts}=material;
    t.diagnostic(JSON.stringify({readinessOnly:true,complete:manifest.complete,parts:parts.length,files:manifest.files.length,gaps:manifest.gaps}));
    assert.deepEqual(manifest.gaps.filter(g=>g.reason==='AMBIGUOUS_LOCAL_DEPENDENCY'),[],'Actual imports must uniquely resolve without weakening the source dependency guard');
    assert.equal(manifest.complete,true,JSON.stringify(manifest.gaps));
    assert.deepEqual(manifest.gaps,[]);
    assert(parts.length>1&&parts.length<=128,'Exercise realistic multipart transport');
    for(const part of parts)assert(part.prompt.length<=100000,part.id);
    for(const file of paths)assert(manifest.coverage.mandatoryPaths.includes(file),file+' must remain mandatory');
    for(const file of ['engine/agy-review-output.js','engine/agy-review-output.json'])assert(manifest.files.some(f=>f.path===file),file+' schema implementation/contract must be supplied');
    const chunks=parts.flatMap(p=>p.prompt.split('\n').filter(line=>line.startsWith('SOURCE_FILE_DATA ')).map(line=>JSON.parse(line.slice('SOURCE_FILE_DATA '.length))));
    for(const file of new Set([...manifest.coverage.mandatoryPaths,...manifest.files.map(f=>f.path)])){
        const item=manifest.files.find(f=>f.path===file);assert(item,file);
        assert.equal(item.status,'SUPPLIED',file);
        const original=fs.readFileSync(M.safeFile(fs.realpathSync(workspace),file));
        assert.equal(item.sha256,hash(original),file+' source identity');
        const supplied=chunks.filter(c=>c.path===file).sort((a,b)=>a.startLine-b.startLine);
        assert(supplied.length,file+' source chunks');let nextLine=1;
        for(const chunk of supplied){
            assert.equal(chunk.startLine,nextLine,file+' contiguous source ranges');
            assert.equal(chunk.endLine,chunk.startLine+chunk.lines.length-1,file+' source range length');
            assert.equal(chunk.sha256,item.sha256,file+' chunk identity');
            assert.equal(chunk.lineEndings.length,chunk.lines.length,file+' original terminators');nextLine=chunk.endLine+1;
        }
        const reconstructed=Buffer.from(supplied.flatMap(c=>c.lines.map((line,i)=>line+c.lineEndings[i])).join(''),'utf8');
        assert.deepEqual(reconstructed,original,file+' complete original bytes');
    }
});


test('real-size 167-file 43-part public review fits 100k/65k through checkpoints and whole-scope reconciliation',async t=>{
    const f=largeContextFixture(t,{framing:'Owned requirements and gate framing. '.repeat(160)}),saved=await finish(f.w,f.run);
    assert.equal(saved.status,'APPROVED',saved.error);
    const material=JSON.parse(fs.readFileSync(f.store.file('runs',saved.id,saved.reviewMaterials.artifact)));
    assert.equal(material.manifest.files.length,167);assert.equal(material.parts.length,43);
    assert.equal(f.reports.length,43);assert.equal(saved.materialReviewProgress.parts.length,43);
    assert.equal(f.calls.filter(c=>c.prompt.includes('CHECKPOINT_ACK_REQUIRED ')).length,10);
    assert.equal(f.calls.length,54+saved.reviewEpoch.reconciliationSize.pages);assert.equal(saved.reviewEpoch.state,'COMPLETED');
    const size=saved.reviewEpoch.reconciliationSize;assert(size.totalChars<=100000,JSON.stringify(size));
    for(const c of f.calls)assert(c.prompt.length<=100000);
    const former=JSON.stringify(f.reports.slice(0,21),null,2).length;
    assert(former>84000,`realistic reports must reproduce old cap failure: ${former}`);
    for(const context of saved.reviewEpoch.contexts){
        const bytes=fs.readFileSync(f.store.file('runs',saved.id,context.capsule.artifact));assert(bytes.length<=72000);
        assert.equal(f.hash(bytes),context.capsule.digest);
    }
    for(const entry of saved.materialReviewProgress.parts)assert.equal(f.hash(fs.readFileSync(f.store.file('runs',saved.id,entry.artifact))),entry.digest);
    t.diagnostic(JSON.stringify({files:167,parts:43,calls:f.calls.length,former21PrettyChars:former,...size}));
});

test('bounded public reconciliation preserves findings, disputed/omitted bug checks and acceptance obligations',async t=>{
    const f=largeContextFixture(t,{fileCount:17,part:(r,i)=>{
        r.verifications=i===1?[]:[{id:'BUG-0001',result:i===0?'DISPUTED':'RESOLVED',evidence:`Owned part ${i} observation; no independent closure claim`}];
        r.acceptanceChecks=[{id:'AC-1',result:i===0?'BLOCKED':'PASS',evidence:`Owned criterion observation ${i}`}];
        if(i===0){r.verdict='REJECTED';r.scopeComplete=false;r.acceptanceComplete=false;r.coverageDetails[0].status='DISPUTED';r.coverageDetails[0].checks='Exact disputed cross-part observation must survive normalization';r.issues=[{file:'app.js',severity:'HIGH',problem:'Owned cross-part concern',evidence:'Preserve this complete public finding',acceptance:'Independent verification required'}];}
    }});
    f.run.bugs.push({id:'BUG-0001',status:'OPEN',history:[],file:'file1.js',problem:'Existing owned bug'});
    f.run.acceptanceCriteria=[{id:'AC-1',text:'Owned required criterion'}];f.store.save('runs',f.run);
    const saved=await finish(f.w,f.run);
    assert.equal(saved.status,'NEEDS_ATTENTION',saved.error);assert.equal(saved.bugs[0].status,'DISPUTED');
    assert(saved.bugs.some(b=>b.problem==='Owned cross-part concern'&&b.status==='OPEN'));
    const last=f.calls.at(-1).report;assert.equal(last.verifications[0].result,'DISPUTED');assert.equal(last.acceptanceChecks[0].result,'BLOCKED');
    assert.equal(last.issues[0].evidence,'Preserve this complete public finding');
    assert(f.calls.at(-1).prompt.includes('Exact disputed cross-part observation must survive normalization'));
});

for(const mutation of ['issues','verification-omitted','false-closure','acceptance','coverage','new-concern','supplement'])test(`normalized final reconciliation blocks ${mutation}`,async t=>{
    const f=largeContextFixture(t,{fileCount:17,part:(r,i)=>{
        r.verifications=i===0?[]:[{id:'BUG-0001',result:'RESOLVED',evidence:`Owned observation ${i}`}];
        r.acceptanceChecks=[{id:'AC-1',result:'PASS',evidence:'Owned criterion check'}];
        if(i===0){r.verdict='REJECTED';r.issues=[{file:'app.js',severity:'HIGH',problem:'Retain finding',evidence:'Complete synthetic evidence',acceptance:'Independent review required'}];}
    },reconcile:r=>{
        if(mutation==='issues')r.issues=[];
        if(mutation==='verification-omitted')r.verifications=[];
        if(mutation==='false-closure')r.verifications[0].result='RESOLVED';
        if(mutation==='acceptance')r.acceptanceChecks=[];
        if(mutation==='coverage'){
            if(r.reconciliation)r.reconciliation.partIds.pop();
            else {const prefix='STUDIO_REVIEW_CONTEXT_V3:reconciliation:',receipt=JSON.parse(r.coverage[0].slice(prefix.length));receipt.partIds.pop();r.coverage[0]=prefix+JSON.stringify(receipt);}
        }
        if(mutation==='new-concern')r.issues.push({file:'file1.js',severity:'HIGH',problem:'New reconciliation concern',evidence:'Must remain in failed response artifact',acceptance:'New source review required'});
        if(mutation==='supplement'){r.verdict='REJECTED';r.scopeComplete=false;r.supplementalPaths=[{path:'file1.js',reason:'Need exact source for cross-part interaction'}];}
    }});
    f.run.bugs.push({id:'BUG-0001',status:'OPEN',history:[],file:'file1.js',problem:'Existing owned bug'});
    f.run.acceptanceCriteria=[{id:'AC-1',text:'Owned criterion'}];f.store.save('runs',f.run);
    const saved=await finish(f.w,f.run);assert.equal(saved.status,'FAILED',saved.error);assert.match(saved.error,/RECONCILIATION/);
    assert.equal(saved.bugs[0].status,'OPEN');assert.equal(saved.history.length,0);
    const attempt=saved.callLedger.attempts.at(-1);assert.equal(attempt.status,'INVALID_RESPONSE');
    const raw=JSON.parse(fs.readFileSync(f.store.file('runs',saved.id,attempt.responseArtifact)));
    if(mutation==='new-concern')assert(raw.issues.some(i=>i.problem==='New reconciliation concern'));
    if(mutation==='supplement')assert.match(saved.error,/file1.js/);
});

test('oversized atomic findings fail without truncation; final output and framing share the declared limit',async t=>{
    for(const kind of ['findings','framing']){
        const f=largeContextFixture(t,{fileCount:17,framing:kind==='framing'?'Owned required framing. '.repeat(1500):'',part:r=>{
            r.verdict='REJECTED';r.issues=[{file:'app.js',severity:'HIGH',problem:'Oversized finding',evidence:'x'.repeat(kind==='findings'?73000:30000),acceptance:'No truncation allowed'}];
        }});
        const saved=await finish(f.w,f.run);assert.equal(saved.status,'FAILED',saved.error);assert.equal(saved.history.length,0);
        assert.match(saved.error,kind==='findings'?/ATOMIC_OBLIGATION_TOO_LARGE/:/PROMPT_LIMIT/);
        if(kind==='findings'){
            assert(saved.materialReviewProgress.parts.length>0);
            const p=saved.materialReviewProgress.parts[0];assert.equal(JSON.parse(fs.readFileSync(f.store.file('runs',saved.id,p.artifact))).issues[0].evidence.length,73000);
        }
    }
});

test('cached normalized checkpoints bind raw reports, acknowledgements and provider provenance before another call',async t=>{
    const f=largeContextFixture(t,{fileCount:21});let stopped=false;
    f.w.emit=(type,r)=>{if(type==='run_update'&&!stopped&&r.materialReviewProgress?.parts.length===5){stopped=true;f.w.active.controller.abort();}};
    const partial=await finish(f.w,f.run);assert.equal(partial.status,'STOPPED');const calls=f.calls.length;
    const second=partial.reviewEpoch.contexts[1],entry=partial.materialReviewProgress.parts[0];
    const artifacts=[entry.artifact,second.capsule.artifact,second.checkpoint.artifact];
    const bytes=new Map(artifacts.map(a=>[a,fs.readFileSync(f.store.file('runs',partial.id,a))]));
    for(const kind of ['report','capsule','ack','part-provider','seed-model']){
        const run=structuredClone(partial);for(const [a,b] of bytes)fs.writeFileSync(f.store.file('runs',run.id,a),b);
        if(['report','capsule','ack'].includes(kind))fs.appendFileSync(f.store.file('runs',run.id,artifacts[['report','capsule','ack'].indexOf(kind)]),' ');
        if(kind==='part-provider')run.callLedger.attempts.find(a=>a.id===entry.context.attemptId).provider='other';
        if(kind==='seed-model')run.callLedger.attempts.find(a=>a.id===second.checkpoint.attemptId).model='other';
        f.store.save('runs',run);f.w.resume(run.id);await f.w.active.promise;
        const saved=f.store.read('runs',run.id);assert.equal(saved.status,'FAILED');assert.match(saved.error,/DIGEST|PROVENANCE/);assert.equal(f.calls.length,calls);
    }
});

test('opt-in four-part contexts use unique native IDs and a charged overall reconciliation; default stays one session',async t=>{
    for(const bounded of [false,true]){
        const f=contextFixture(t),config={...f.config};if(!bounded)delete config.reviewContexts;
        const r=f.w.create(config),saved=await finish(f.w,r),calls=f.calls();
        assert.equal(saved.status,'APPROVED',saved.error);assert.deepEqual(f.counts(),{gates:1,dev:0});
        assert.equal(calls.length,bounded?12:9);
        assert.equal(new Set(calls.map(c=>c.id)).size,bounded?4:1);
        if(bounded){
            const material=JSON.parse(fs.readFileSync(f.store.file('runs',r.id,saved.reviewMaterials.artifact),'utf8'));
            assert(material.manifest.metadataChunks.length>0,'real metadata chunks must be reconciled as well as source');
            assert.deepEqual(saved.reviewEpoch.contexts.map(c=>c.parts.length),[4,4,1,0]);
            assert(saved.reviewEpoch.attestation);assert.equal(saved.callLedger.attempts.filter(a=>a.role==='review').length,12);
            for(const c of calls){assert.equal(c.arguments[c.arguments.indexOf('--mode')+1],'plan');assert(c.arguments.includes('--json-schema'));assert(!c.arguments.includes('--continue'));}
            for(const c of calls.filter(c=>!c.resume).slice(1))assert(c.prompt.includes('CHECKPOINT_CAPSULE_DATA'));
        }
    }
});

test('fresh native reviewer scope cannot adopt a developer native ID; context option is explicit and strict',async t=>{
    const f=contextFixture(t),C=require('../engine/review-contexts');
    for(const reviewContexts of [null,{},[],{maxParts:0},{maxParts:17},{maxParts:'4'},{maxParts:1.5},{maxParts:4,model:'other'}])assert.throws(()=>f.w.create({...f.config,reviewContexts}),/INVALID_REVIEW_CONTEXT/);
    assert.throws(()=>f.w.create({...f.config,reviewProvider:'mock'}),/CONTEXT_PROVIDER/);
    const r=f.w.create(f.config),id='11111111-2222-4333-8444-555555555555',file=C.sessionFile(f.w,r,r.devSessionId,'dev');
    fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify({id}));f.set({reuseId:id});
    const saved=await finish(f.w,r);assert.equal(saved.status,'FAILED');assert.match(saved.error,/ID_REUSED/);assert.equal(f.calls().length,1);assert.equal(saved.materialReviewProgress.parts.length,0);
});

test('native network ERROR with plausible structured approval stays failed; explicit epoch restart rereads every part with the same gate',async t=>{
    const f=contextFixture(t,{failPart:'part-6',error:'Post daily-cloudcode streamGenerateContent: EOF'});
    const r=f.w.create(f.config),failed=await finish(f.w,r);
    assert.equal(failed.status,'FAILED');assert.equal(failed.materialReviewProgress.parts.length,5);assert.equal(failed.history.length,0);
    assert.equal(f.calls().length,7);const oldCalls=f.calls(),oldEpoch=failed.reviewEpoch.id,gate=structuredClone(failed.testGate);
    f.set({});const w=f.workflow();
    const body={expectedEpochId:oldEpoch,expectedMaterialId:failed.reviewMaterials.id,expectedGateDigest:gate.evidenceDigest,provider:failed.config.reviewProvider,model:failed.config.reviewModel,reasoningEffort:failed.config.reviewReasoningEffort,maxParts:4,maxCalls:16,maxActiveSeconds:120};
    await w.restartReview(r.id,body);await w.active.promise;
    const saved=f.store.read('runs',r.id);assert.equal(saved.status,'APPROVED',saved.error);
    assert.deepEqual(saved.testGate,gate);assert.deepEqual(f.counts(),{gates:1,dev:0});
    assert.equal(saved.reviewEpochHistory[0].epoch.id,oldEpoch);assert.equal(saved.reviewEpochHistory[0].progress.parts.length,5);
    assert.equal(saved.materialReviewProgress.parts.length,9);assert.equal(f.calls().length,19);
    assert.equal(saved.reviewSessionId,failed.reviewSessionId);assert.notEqual(saved.reviewEpoch.id,oldEpoch);
    for(const c of f.calls().slice(7))assert(!oldCalls.some(o=>o.id===c.id));
    await assert.rejects(w.restartReview(r.id,body),/RESTART|CONFLICT/);
});

for(const error of ['quota429','authentication','permission denied','SOPHook denied'])test(`${error} never automatically opens another context`,async t=>{
    const f=contextFixture(t,{failPart:'part-2',error}),r=f.w.create(f.config),saved=await finish(f.w,r);
    assert.equal(saved.status,'FAILED');assert.equal(f.calls().length,2);assert.equal(saved.materialReviewProgress.parts.length,1);assert.equal(saved.history.length,0);
});

for(const badAttestation of ['missing','coverage','issues','closure'])test(`incomplete or contradictory ${badAttestation} overall attestation cannot approve`,async t=>{
    const f=contextFixture(t,{badAttestation,issuePart:'part-1'}),saved=await finish(f.w,f.w.create(f.config));
    assert.equal(saved.status,'FAILED',saved.error);assert.match(saved.error,/RECONCILIATION/);assert.equal(saved.history.length,0);
});

test('reused prior native ID and within-context drift fail closed',async t=>{
    for(const mode of ['reuse','drift']){
        const f=contextFixture(t);let changed=false;
        f.w.emit=(type,r)=>{if(type==='run_update'&&!changed&&r.materialReviewProgress?.parts.length===(mode==='reuse'?4:1)){changed=true;f.set(mode==='reuse'?{reuseId:f.calls()[0].id}:{failPart:'part-2',error:'mismatch'});}};
        const saved=await finish(f.w,f.w.create(f.config));assert.equal(saved.status,'FAILED');assert.match(saved.error,/CONTEXT.*ID|CONVERSATION_ID_MISMATCH/);assert.equal(saved.history.length,0);
    }
});

for(const badReceipt of ['missing','duplicate','hash'])test(`${badReceipt} native receipt fails production coverage checks`,async t=>{
    const f=contextFixture(t,{badReceipt}),r=f.w.create({...f.config,reviewOutputCorrections:0});
    const saved=await finish(f.w,r);assert.equal(saved.status,'FAILED');assert.equal(saved.history.length,0);assert.equal(saved.materialReviewProgress.parts.length,0);assert.equal(f.calls().length,1);
});

test('bounded resume validates checkpoint provenance and refuses duplicate prefix or altered report bytes',async t=>{
    const f=contextFixture(t,{failPart:'part-2',error:'network EOF'}),r=f.w.create(f.config),failed=await finish(f.w,r),original=structuredClone(failed);
    for(const tamper of ['duplicate','missing','artifact','digest','attempt']){
        const run=structuredClone(original),entry=run.materialReviewProgress.parts[0];
        if(tamper==='duplicate')run.materialReviewProgress.parts.push({...entry});
        if(tamper==='missing')run.materialReviewProgress.parts=[];
        if(tamper==='artifact')entry.artifact='missing-foreign-response.txt';
        if(tamper==='digest')entry.digest='0'.repeat(64);
        if(tamper==='attempt')entry.context.attemptId='unknown';
        f.store.save('runs',run);const w=f.workflow();w.resume(r.id);await w.active.promise;
        const saved=f.store.read('runs',r.id);assert.equal(saved.status,'FAILED');assert.match(saved.error,/RECEIPTS_NOT_EXACT_PREFIX|RECEIPTS_INCOMPLETE|PROVENANCE|DIGEST/);assert.equal(f.calls().length,2);
    }
});

test('immutable epoch rejects model, effort, schema policy, config, bugs, budget, evidence and source drift without another native call',async t=>{
    const f=contextFixture(t,{failPart:'part-2',error:'network EOF'}),r=f.w.create(f.config),failed=await finish(f.w,r);
    const gatePath=f.store.file('runs',r.id,failed.testGate.artifact),gateBytes=fs.readFileSync(gatePath),source=fs.readFileSync(path.join(f.workspace,'app.js'));
    for(const kind of ['model','effort','schema','config','bugs','budget','gate','source','material']){
        const run=structuredClone(failed);fs.writeFileSync(gatePath,gateBytes);fs.writeFileSync(path.join(f.workspace,'app.js'),source);
        if(kind==='model')run.config.reviewModel='another-model';
        if(kind==='effort')run.config.reviewReasoningEffort='low';
        if(kind==='schema')run.reviewEpoch.binding='obsolete-schema-binding';
        if(kind==='config')run.config.reviewMaterials.maxParts=128;
        if(kind==='bugs')run.bugs.push({id:'BUG-0001',status:'OPEN'});
        if(kind==='budget')run.budget.limits.maxAttempts=100;
        if(kind==='gate')fs.writeFileSync(gatePath,'altered evidence');
        if(kind==='source')fs.appendFileSync(path.join(f.workspace,'app.js'),'\n// changed');
        if(kind==='material')run.reviewMaterials.digest='0'.repeat(64);
        f.store.save('runs',run);const w=f.workflow();w.resume(r.id);await w.active.promise;
        const saved=f.store.read('runs',r.id);assert.equal(saved.status,'FAILED');assert.match(saved.error,/BINDING_CHANGED|GATE_OR_SOURCE_CHANGED/);assert.equal(f.calls().length,2);
    }
});

test('persisted healthy boundary resumes without duplicate calls; uncertain interrupted call fails closed',async t=>{
    const f=contextFixture(t);let stopped=false;
    f.w.emit=(type,r)=>{if(type==='run_update'&&!stopped&&r.materialReviewProgress?.parts.length===4){stopped=true;f.w.active.controller.abort();}};
    const r=f.w.create(f.config),partial=await finish(f.w,r);assert.equal(partial.status,'STOPPED');assert.equal(f.calls().length,4);
    const w=f.workflow();w.recover();w.resume(r.id);await w.active.promise;
    const saved=f.store.read('runs',r.id);assert.equal(saved.status,'APPROVED',saved.error);assert.equal(f.calls().length,12);assert.deepEqual(f.counts(),{gates:1,dev:0});
    const interrupted=structuredClone(partial);interrupted.reviewEpoch.pending={partId:'part-5',generation:2};interrupted.status='RUNNING';f.store.save('runs',interrupted);
    const reboot=f.workflow();reboot.recover();reboot.resume(r.id);await reboot.active.promise;
    const final=f.store.read('runs',r.id);assert.equal(final.status,'FAILED');assert.match(final.error,/UNCERTAIN_CALL/);assert.equal(f.calls().length,12);
});

test('epoch call caps, absolute deadline and overall attempt budget include attestation and never reset on resume',async t=>{
    for(const mode of ['calls','deadline','budget']){
        const f=contextFixture(t);let changed=false;
        const r=f.w.create({...f.config,...(mode==='budget'?{budget:{maxAttempts:9}}:{})});
        f.w.emit=(type,run)=>{if(type==='run_update'&&!changed&&run.materialReviewProgress?.parts.length===1){changed=true;if(mode==='calls')run.reviewEpoch.maxCalls=1;if(mode==='deadline')run.reviewEpoch.deadlineUnixMs=Date.now()-1;}};
        const saved=await finish(f.w,r);assert(['FAILED','STOPPED'].includes(saved.status));assert.equal(saved.history.length,0);assert.match(saved.error,/CALL_LIMIT|DEADLINE_EXHAUSTED|BUDGET_EXHAUSTED/);
        assert.equal(f.calls().length,mode==='budget'?9:1);assert.equal(saved.reviewEpoch.attestation,undefined);
    }
});

test('HTTP whole-review restart migrates a failed legacy prefix, rejects stale identity/live children and concurrent replay',async t=>{
    const f=contextFixture(t,{failPart:'part-2',error:'streamGenerateContent EOF'}),config={...f.config,reviewMaterials:{paths:['app.js','file1.js'],maxFiles:1}};
    delete config.reviewContexts;
    const r=f.w.create(config),failed=await finish(f.w,r);assert.equal(failed.status,'FAILED');assert.equal(failed.materialReviewProgress.parts.length,1);
    const oldDir=process.env.STUDIO_DATA_DIR;process.env.STUDIO_DATA_DIR=f.store.root;
    const {server}=require('../server');await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(async()=>{await new Promise(resolve=>server.close(resolve));if(oldDir===undefined)delete process.env.STUDIO_DATA_DIR;else process.env.STUDIO_DATA_DIR=oldDir;});
    const url=`http://127.0.0.1:${server.address().port}/api/runs/${r.id}/restart-review`;
    const body={expectedEpochId:'legacy',expectedMaterialId:failed.reviewMaterials.id,expectedGateDigest:failed.testGate.evidenceDigest,provider:config.reviewProvider,model:config.reviewModel,reasoningEffort:config.reviewReasoningEffort,maxParts:1,maxCalls:6,maxActiveSeconds:120};
    const post=async b=>{const res=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});return {status:res.status,data:await res.json()};};
    for(const mutate of [b=>b.model='wrong-model',b=>b.reasoningEffort='low',b=>b.expectedGateDigest='wrong',b=>b.maxCalls=1,b=>b.maxParts=0]){
        const b=structuredClone(body);mutate(b);const result=await post(b);assert([400,409].includes(result.status),JSON.stringify(result));assert.equal(f.calls().length,2);
    }
    for(const state of ['DEV','RUNNING','LIVE_CHILD']){
        const invalid=structuredClone(failed);if(state==='DEV')invalid.phase='DEV';if(state==='RUNNING')invalid.status='RUNNING';if(state==='LIVE_CHILD')invalid.activePid=process.pid;
        f.store.save('runs',invalid);assert([400,409].includes((await post(body)).status));assert.equal(f.calls().length,2);
    }
    for(const key of ['reviewModel','reviewReasoningEffort']){
        const altered=structuredClone(failed);altered.config[key]='changed';f.store.save('runs',altered);
        const b={...body,[key==='reviewModel'?'model':'reasoningEffort']:'changed'};
        const denied=await post(b);assert([400,409].includes(denied.status));assert.match(denied.data.error,/LEGACY_BINDING_CHANGED/);assert.equal(f.calls().length,2);
    }
    f.store.save('runs',failed);f.set({});
    const result=await Promise.all([post(body),post(body)]);assert.deepEqual(result.map(r=>r.status).sort(),[202,409]);
    let saved;
    for(let i=0;i<300;i++){saved=f.store.read('runs',r.id);if(saved.status!=='RUNNING')break;await new Promise(resolve=>setTimeout(resolve,100));}
    assert.equal(saved.status,'APPROVED',saved.error);assert.equal(saved.reviewEpochHistory[0].reason,'EXPLICIT_WHOLE_REVIEW_RESTART');
    assert.equal(saved.reviewEpochHistory[0].progress.parts.length,1);assert.equal(saved.materialReviewProgress.parts.length,2);assert.equal(f.calls().length,6);
    assert.deepEqual(saved.testGate,failed.testGate);assert.deepEqual(f.counts(),{gates:1,dev:0});
    const oldIds=new Set(f.calls().slice(0,2).map(c=>c.id));for(const c of f.calls().slice(2))assert(!oldIds.has(c.id));
    assert([400,409].includes((await post(body)).status));
});

test('whole-review restart cannot advance into DEV or another test turn when rounds remain',async t=>{
    for(const mode of ['findings','more-clean-rounds','source-invalidated-after-review']){
        const f=contextFixture(t,{failPart:'part-2',error:'network EOF'}),config={...f.config,maxRounds:2,cleanRoundsRequired:mode==='more-clean-rounds'?2:1,reviewMaterials:{paths:['app.js','file1.js'],maxFiles:1}};
        const r=f.w.create(config),failed=await finish(f.w,r);assert.equal(failed.status,'FAILED');
        f.set(mode==='findings'?{issuePart:'part-1'}:{});const w=f.workflow();
        let changed=false;
        w.emit=(type,run)=>{if(mode==='source-invalidated-after-review'&&type==='run_update'&&run.phase==='DECIDE'&&!changed){changed=true;fs.appendFileSync(path.join(f.workspace,'app.js'),'\n// simulated concurrent source change');}};
        await w.restartReview(r.id,{expectedEpochId:failed.reviewEpoch.id,expectedMaterialId:failed.reviewMaterials.id,expectedGateDigest:failed.testGate.evidenceDigest,provider:config.reviewProvider,model:config.reviewModel,reasoningEffort:config.reviewReasoningEffort,maxParts:1,maxCalls:6,maxActiveSeconds:120});
        await w.active.promise;const saved=f.store.read('runs',r.id);
        assert.equal(saved.status,mode==='source-invalidated-after-review'?'FAILED':'NEEDS_ATTENTION',saved.error);assert.match(saved.error,/READ_ONLY_REVIEW_RESTART_(COMPLETED|PHASE_INVALID)/);assert.equal(saved.round,1);
        assert.deepEqual(f.counts(),{gates:1,dev:0});assert.deepEqual(saved.testGate,failed.testGate);assert.equal(f.calls().length,6);
        if(mode==='findings')assert.equal(saved.bugs[0].status,'OPEN');if(mode==='more-clean-rounds')assert.equal(saved.cleanRounds,1);
    }
});

for(const phase of ['checkpoint','reconciliation'])test(`declared native contract ${phase} omission corrects once in same UUID without DEV or gate replay`,async t=>{
    const f=contextFixture(t,{declaredOnly:phase,[phase+'Omissions']:1});
    const config={...f.config,reviewContexts:{maxParts:1},reviewMaterials:{paths:['app.js','file1.js'],maxFiles:1},reviewOutputCorrections:1};
    const saved=await finish(f.w,f.w.create(config)),calls=f.calls();
    assert.equal(saved.status,'APPROVED',saved.error);
    assert.deepEqual(f.counts(),{gates:1,dev:0});assert.equal(calls.length,5);
    assert.equal(saved.materialReviewProgress.parts.length,2);
    const attempts=saved.callLedger.attempts;assert.equal(attempts.filter(a=>a.status==='INVALID_RESPONSE').length,1);
    const corrections=calls.filter(c=>c.phase===phase);assert.equal(corrections.length,2);
    assert.equal(corrections[1].id,corrections[0].id);assert.equal(corrections[1].resume,corrections[0].id);
    assert.match(corrections[1].prompt,/MAINTENANCE_OUTPUT_CORRECTION/);
    assert.equal(saved.reviewEpoch.callsUsed,5);assert.equal(saved.reviewEpoch.maxCalls,12);
    const recovery=saved.reviewEpoch.contexts.find(c=>c.maintenance?.phase===phase).maintenance;
    assert.equal(recovery.correctionsUsed,1);assert.equal(recovery.state,'COMPLETED');
    const invalid=attempts.find(a=>a.status==='INVALID_RESPONSE');
    const raw=JSON.parse(fs.readFileSync(f.store.file('runs',saved.id,invalid.responseArtifact)));
    assert(!('checkpointAcknowledgement' in raw));assert(!('reconciliation' in raw));
    if(phase==='checkpoint')assert.deepEqual(raw,{acceptanceChecks:[],acceptanceComplete:false,coverage:[],issues:[],scopeComplete:false,summary:'Receipt acknowledged for checkpoint transport. Validated public prior reports across parts 1 through 4 are preserved; no source re-reading claimed.',verdict:'REJECTED',verifications:[]});
    for(const c of calls){assert(c.arguments.includes('--json-schema'));assert.equal(c.arguments[c.arguments.indexOf('--model')+1],config.reviewModel);}
});

const protocolConfig=f=>({...f.config,reviewContexts:{maxParts:1},reviewMaterials:{paths:['app.js','file1.js'],maxFiles:1},reviewOutputCorrections:1});
for(const phase of ['checkpoint','reconciliation']){
    for(const limit of [0,1])test(`maintenance ${phase} exhausted allowance ${limit} stays immutable and cannot resume past receipt`,async t=>{
        const f=contextFixture(t,{declaredOnly:true,[phase+'Omissions']:9});
        const saved=await finish(f.w,f.w.create({...protocolConfig(f),reviewOutputCorrections:limit}));
        assert.equal(saved.status,'FAILED');assert.match(saved.error,/RECEIPT_FORMAT/);
        const calls=f.calls(),attempts=saved.callLedger.attempts;
        assert.equal(calls.filter(c=>c.phase===phase).length,1+limit);
        assert.equal(attempts.filter(a=>a.status==='INVALID_RESPONSE').length,1+limit);
        const previous=attempts.map(a=>[a.id,a.status,a.responseArtifact]);
        const w=f.workflow();w.resume(saved.id);await w.active.promise;
        const resumed=f.store.read('runs',saved.id);assert.equal(resumed.status,'FAILED');assert.match(resumed.error,/UNCERTAIN_CALL/);
        assert.equal(f.calls().length,calls.length);assert.deepEqual(resumed.callLedger.attempts.map(a=>[a.id,a.status,a.responseArtifact]),previous);
        assert.deepEqual(f.counts(),{gates:1,dev:0});assert.equal(resumed.history.length,0);
    });
    test(`maintenance ${phase} malformed transport corrects without changing original deadline`,async t=>{
        const f=contextFixture(t,{malformedMarker:phase}),original=f.w.agent,deadlines=[];
        f.w.agent=(req,opts)=>{if(req.prompt.includes(phase==='checkpoint'?'CHECKPOINT_ACK_REQUIRED ':'RECONCILIATION_REQUIRED '))deadlines.push(opts.deadlineUnixMs);return original(req,opts);};
        const saved=await finish(f.w,f.w.create(protocolConfig(f)));
        assert.equal(saved.status,'APPROVED',saved.error);assert.equal(deadlines.length,2);assert.equal(deadlines[0],deadlines[1]);
        assert.equal(f.calls().length,5);assert.deepEqual(f.counts(),{gates:1,dev:0});
    });
    for(const mode of ['concern','binding','schema','native-error','native-id'])test(`maintenance ${phase} ${mode} never becomes an echo correction`,async t=>{
        const cfg={concern:{maintenanceConcern:phase,[phase+'Omissions']:1},binding:{wrongMarker:phase},schema:{maintenanceSchema:phase},'native-error':{maintenanceError:phase,[phase+'Omissions']:1},'native-id':{maintenanceMismatch:phase,[phase+'Omissions']:1}}[mode];
        const f=contextFixture(t,cfg),saved=await finish(f.w,f.w.create(protocolConfig(f)));
        assert.equal(saved.status,'FAILED',saved.error);assert.equal(saved.history.length,0);
        assert.equal(f.calls().filter(c=>c.phase===phase).length,mode==='native-id'?2:1);
        assert.equal(saved.reviewEpoch.state,'OPEN');assert.deepEqual(f.counts(),{gates:1,dev:0});
        if(mode==='concern'){
            assert.match(saved.error,/INVALID/);const a=saved.callLedger.attempts.at(-1);
            assert.equal(a.status,'INVALID_RESPONSE');assert(JSON.parse(fs.readFileSync(f.store.file('runs',saved.id,a.responseArtifact))).issues.some(i=>i.problem==='New maintenance concern'));
        }
        if(mode==='binding')assert.match(saved.error,/INVALID/);
        if(mode==='schema')assert.match(saved.error,/SCHEMA/);
        if(mode==='native-error')assert.equal(saved.callLedger.attempts.at(-1).status,'CALL_FAILED');
        if(mode==='native-id')assert.match(saved.error,/ID_MISMATCH/);
    });
    for(const mode of ['deadline','model','effort','budget','source','gate','material','capsule','report','session'])test(`maintenance ${phase} correction rechecks original ${mode} before another native call`,async t=>{
        const f=contextFixture(t,{[phase+'Omissions']:1}),C=require('../engine/review-contexts');let changed=false;
        f.w.emit=(type,r)=>{
            const context=r.reviewEpoch?.contexts.at(-1),recovery=context?.maintenance;
            if(type!=='run_update'||changed||recovery?.phase!==phase||recovery.state!=='CORRECTION_PENDING')return;
            changed=true;
            if(mode==='deadline')recovery.deadlineUnixMs=Date.now()-1;
            if(mode==='model')r.config.reviewModel='forbidden-model';
            if(mode==='effort')r.config.reviewReasoningEffort='low';
            if(mode==='budget')r.budget.timeTracking.totalActiveMs=60000;
            if(mode==='source')fs.appendFileSync(path.join(f.workspace,'app.js'),'// source drift');
            if(mode==='gate')fs.appendFileSync(f.store.file('runs',r.id,r.testGate.artifact),'gate drift');
            if(mode==='material')fs.appendFileSync(f.store.file('runs',r.id,r.reviewMaterials.artifact),' ');
            if(mode==='capsule')fs.appendFileSync(f.store.file('runs',r.id,context.capsule.artifact),' ');
            if(mode==='report')fs.appendFileSync(f.store.file('runs',r.id,r.materialReviewProgress.parts[0].artifact),' ');
            if(mode==='session'){
                const file=C.sessionFile(f.w,r,context.sessionId),saved=JSON.parse(fs.readFileSync(file));saved.id='11111111-2222-4333-8444-555555555555';fs.writeFileSync(file,JSON.stringify(saved));
            }
        };
        // For the active budget case, preserve configured limits and charge only
        // elapsed accounting at the known-completed response checkpoint.
        const saved=await finish(f.w,f.w.create({...protocolConfig(f),...(mode==='budget'?{budget:{maxActiveSeconds:60}}:{})}));
        assert(changed);assert(mode==='budget'?['FAILED','STOPPED'].includes(saved.status):saved.status==='FAILED',saved.error);assert.equal(f.calls().filter(c=>c.phase===phase).length,1);
        assert.equal(saved.history.length,0);assert.deepEqual(f.counts(),{gates:1,dev:0});
        assert.match(saved.error,/DEADLINE|BINDING|BUDGET|SOURCE_CHANGED|GATE_INVALID|DIGEST|ID_MISMATCH/);
    });
}

for(const oldVersion of [2,3])test(`VERSION${oldVersion} partial epoch requires explicit version migration, retains failure and rereads all parts with fresh IDs`,async t=>{
    const f=contextFixture(t,{failPart:'part-2',error:'network EOF'}),C=require('../engine/review-contexts');
    const failed=await finish(f.w,f.w.create(protocolConfig(f)));
    failed.reviewEpoch.version=oldVersion;failed.reviewEpoch.binding=C.binding(failed,false,oldVersion);f.store.save('runs',failed);
    const body={expectedEpochId:failed.reviewEpoch.id,expectedMaterialId:failed.reviewMaterials.id,expectedGateDigest:failed.testGate.evidenceDigest,provider:failed.config.reviewProvider,model:failed.config.reviewModel,reasoningEffort:failed.config.reviewReasoningEffort,maxParts:1,maxCalls:8,maxActiveSeconds:120};
    const w=f.workflow();await assert.rejects(w.restartReview(failed.id,body),/PROTOCOL_VERSION_REQUIRED/);
    assert.equal(f.calls().length,3);f.set({});
    await w.restartReview(failed.id,{...body,expectedProtocolVersion:oldVersion});await w.active.promise;
    const saved=f.store.read('runs',failed.id);assert.equal(saved.status,'APPROVED',saved.error);
    assert.equal(saved.reviewEpoch.version,C.VERSION);assert.equal(saved.materialReviewProgress.parts.length,2);
    assert.equal(saved.reviewEpochHistory[0].failure.error,failed.error);
    assert.equal(saved.reviewEpochHistory[0].progress.parts.length,1);
    assert.deepEqual(saved.reviewEpochHistory[0].protocolMigration,{from:oldVersion,to:C.VERSION,partialEvidenceAdopted:false});
    const old=new Set(f.calls().slice(0,3).map(c=>c.id));for(const c of f.calls().slice(3))assert(!old.has(c.id));
    assert.deepEqual(f.counts(),{gates:1,dev:0});assert.deepEqual(saved.testGate,failed.testGate);
});

for(const phase of ['checkpoint','reconciliation']){
    test(`maintenance ${phase} allows exactly two charged format corrections when configured`,async t=>{
        const f=contextFixture(t,{[phase+'Omissions']:2}),saved=await finish(f.w,f.w.create({...protocolConfig(f),reviewOutputCorrections:2}));
        assert.equal(saved.status,'APPROVED',saved.error);assert.equal(f.calls().length,6);assert.equal(saved.reviewEpoch.callsUsed,6);assert.equal(saved.reviewEpoch.maxCalls,18);
        const calls=f.calls().filter(c=>c.phase===phase);assert.equal(calls.length,3);assert.equal(new Set(calls.map(c=>c.id)).size,1);
        assert.equal(saved.callLedger.attempts.filter(a=>a.status==='INVALID_RESPONSE').length,2);assert.deepEqual(f.counts(),{gates:1,dev:0});
    });
    test(`maintenance ${phase} format retry cannot increase the global attempt budget`,async t=>{
        const maxAttempts=phase==='checkpoint'?2:4;
        const f=contextFixture(t,{[phase+'Omissions']:1}),saved=await finish(f.w,f.w.create({...protocolConfig(f),budget:{maxAttempts}}));
        assert(['STOPPED','FAILED'].includes(saved.status),saved.error);assert.match(saved.error,/BUDGET_EXHAUSTED/);
        assert.equal(f.calls().length,maxAttempts);assert.equal(saved.callLedger.attempts.length,maxAttempts);assert.equal(saved.budget.limits.maxAttempts,maxAttempts);
        assert.equal(saved.history.length,0);assert.deepEqual(f.counts(),{gates:1,dev:0});
    });
}

test('bounded targeted source calls retain targeted schema while maintenance uses declared review coverage contract',async t=>{
    const f=contextFixture(t,{declaredOnly:true,strictSchema:true});let targeted=false;
    f.w.emit=(type,r)=>{if(type==='run_update'&&!targeted&&r.phase==='REVIEW'&&r.testGate?.status==='PASS'){targeted=true;r.phase='TARGET_REVIEW';}};
    const saved=await finish(f.w,f.w.create(protocolConfig(f)));
    assert.equal(saved.status,'APPROVED',saved.error);assert(targeted);assert.deepEqual(f.counts(),{gates:1,dev:0});
    const calls=f.calls();assert.equal(calls.length,8);
    assert.deepEqual(calls.filter(c=>c.phase==='source').map(c=>c.declaredCoverage),[false,false,true,true]);
    assert(calls.filter(c=>c.phase!=='source').every(c=>c.declaredCoverage));
    const epoch=saved.reviewEpochHistory[0].epoch;assert.equal(epoch.phase,'TARGET_REVIEW');assert.equal(epoch.state,'COMPLETED');
    assert.equal(saved.reviewEpoch.state,'COMPLETED');assert.equal(saved.materialReviewHistory.length,2);
});

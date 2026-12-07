'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),path=require('path');
const {createFixture}=require('./helpers/studio-fixture');
const {Workflow}=require('../engine/workflow');
const {RunStore,hash}=require('../engine/run-store');
const M=require('../engine/review-materials');
function write(f,file,text){const dest=path.join(f.workspace,file);fs.mkdirSync(path.dirname(dest),{recursive:true});fs.writeFileSync(dest,text);}
function rows(prompt){return prompt.split('\n').filter(x=>x.startsWith('SOURCE_FILE_DATA ')).map(x=>JSON.parse(x.slice(17)));}
function receipt(req){return JSON.parse(req.prompt.split('\n').find(x=>x.startsWith('MATERIAL_PART ')).slice(14));}
function answer(req,extra={}){return JSON.stringify({verdict:'APPROVED',summary:'Actual supplied source checked',scopeComplete:true,acceptanceComplete:true,coverage:['actual chunks'],coverageDetails:[],issues:[],verifications:[],materialPart:receipt(req),...extra});}
function engine(f,agent,extra={}){return new Workflow(f.store,{agent,command:async()=>({code:0,stdout:'PASS recorded test evidence',stderr:''}),...extra});}
function create(e,f,extra={}){write(f,'other.js','module.exports=2;\n');return e.create({workspaceRoot:f.workspace,mode:'audit',taskPrompt:'Review both actual modules',verifyCommand:'node --check app.js',reviewProvider:'antigravity',reviewModel:'gemini-3.8-flash-high',reviewReasoningEffort:'high',maxRounds:1,cleanRoundsRequired:1,reviewMaterials:{paths:['app.js','other.js'],maxFiles:1},...extra});}
async function finish(e,r){e.launch(r);await e.active.promise;return e.store.read('runs',r.id);}
async function prepare(f,config={},extra={}){return M.prepare({workspace:f.workspace,config,gate:{artifact:'test.txt'},evidence:'TEST EVIDENCE',basePrompt:'STRICT JSON\nTEST EVIDENCE',endInstructions:'STRICT JSON END',snapshot:'fixture',...extra});}

function broadFramework(f) {
    const roots=[];
    for(let i=0;i<21;i++) {
        const file=`src/main/java/task/Root${i}.java`;roots.push(file);
        write(f,file,'package task; '+Array.from({length:i===0?153:0},(_,j)=>`import context.Helper${j};`).join('\n')+'\nclass Root'+i+' {'+Array.from({length:i===0?153:0},(_,j)=>` Helper${j} member${j};`).join('')+'}\n');
    }
    for(let i=0;i<153;i++)write(f,`src/main/java/context/Helper${i}.java`,'package context; '+Array.from({length:i===0?650:0},(_,j)=>`import deep.Leaf${j};`).join('\n')+'\nclass Helper'+i+' {'+Array.from({length:i===0?650:0},(_,j)=>` Leaf${j} member${j};`).join('')+'}\n');
    for(let i=0;i<650;i++)write(f,`src/main/java/deep/Leaf${i}.java`,'package deep; class Leaf'+i+' {}\n');
    return roots;
}
test('broad core packaging bounds repeated inventory and frontier overhead without dropping source or metadata',async t=>{
    const f=createFixture(t),roots=broadFramework(f);
    const m=await prepare(f,{paths:roots},{basePrompt:'Required bounded task instructions.\n'.repeat(800)});
    assert(m.manifest.complete,JSON.stringify(m.manifest.gaps));assert.equal(m.manifest.files.length,174);
    assert(m.parts.every(p=>p.prompt.length<=150000));assert(m.manifest.contextFrontier.length>=350);
    const all=m.parts.flatMap(p=>rows(p.prompt));
    for(const file of m.manifest.files)assert.deepEqual(all.filter(c=>c.path===file.path).flatMap(c=>c.lines),fs.readFileSync(path.join(f.workspace,file.path),'utf8').split(/\r\n|\n|\r/));
    const records=m.parts.flatMap(p=>p.prompt.split('\n').filter(l=>l.startsWith('CONTEXT_FRONTIER_DATA ')).flatMap(l=>JSON.parse(l.slice(22)).entries));
    assert.deepEqual(records,m.manifest.contextFrontier.concat(m.manifest.externalReferences));
    assert.deepEqual(await prepare(f,{paths:roots},{basePrompt:'Required bounded task instructions.\n'.repeat(800)}),m);
});

test('large fixed-base broad framework full Workflow resumes exact source and metadata receipts in the same native session',async t=>{
    const f=createFixture(t),roots=broadFramework(f);let tests=0,calls=0;
    const requests=[];
    const e=engine(f,async req=>{requests.push(req);calls++;if(calls===2)throw Error('PROVIDER_INVALID_ARGUMENT_400');return answer(req);},
        {command:async()=>{tests++;return {code:0,stdout:'PASS broad framework actual fixture gate',stderr:''};}});
    const r=create(e,f,{taskPrompt:'Required framework acceptance.\n'.repeat(850),reviewMaterials:{paths:roots}});
    const failed=await finish(e,r);assert.equal(failed.status,'FAILED',failed.error);assert.equal(tests,1);
    const raw=fs.readFileSync(f.store.file('runs',r.id,failed.reviewMaterials.artifact)),material=JSON.parse(raw);
    assert(material.manifest.complete,JSON.stringify(material.manifest.gaps));assert.equal(material.manifest.files.length,174);
    assert(material.parts.length>1);assert.equal(failed.materialReviewProgress.parts.length,1);
    assert.equal(failed.history.length,0);
    const store=new RunStore(f.store.root),continued=[];
    const fresh=new Workflow(store,{command:async()=>{throw Error('GATE_MUST_NOT_REPLAY');},agent:async req=>{
        continued.push(req);assert.equal(req.sessionId,failed.reviewSessionId);assert.equal(req.requireSessionContinuation,true);return answer(req);
    }});
    for(let i=0;i<2;i++)assert.equal(JSON.stringify(await fresh.prepareReviewMaterials(failed,failed.testGate.snapshot,new AbortController().signal,()=>fresh.reviewPrompt(failed,failed.testGate.snapshot)),null,2),raw.toString());
    fresh.resume(r.id);await fresh.active.promise;const saved=store.read('runs',r.id);
    assert.equal(saved.status,'APPROVED',saved.error);assert.equal(tests,1);assert.equal(continued[0].prompt,requests[1].prompt);
    assert.deepEqual(saved.reviewMaterials,failed.reviewMaterials);assert.equal(saved.materialReviewProgress.parts.length,material.parts.length);
    const P=require('../engine/review-packages');
    for(let i=0;i<material.parts.length;i++) {
        const part=material.parts[i],entry=saved.materialReviewProgress.parts.find(p=>p.id===part.id);
        P.validateReceipt(JSON.parse(fs.readFileSync(store.file('runs',r.id,entry.artifact))),material.manifest,part);
        const missing=JSON.parse(fs.readFileSync(store.file('runs',r.id,entry.artifact)));missing.materialPart.coverage.pop();
        assert.throws(()=>P.validateReceipt(missing,material.manifest,part),/COVERAGE_MISSING/);
    }
});

test('navigation is auditable optional context; precise test relevance avoids composition-root fanout and unresolved unrelated tests',async t=>{
    const f=createFixture(t);
    write(f,'README.md','[old results](docs/old.md) [runtime](.studio/log.json)\n');
    write(f,'docs/old.md','[more](more.md)');write(f,'docs/more.md','historical');
    write(f,'unit.js',"require('./app');");
    write(f,'tests/unit.test.js',"require('../unit');");
    write(f,'composition.js',"require('./app');require('./a');require('./b');require('./c');");
    for(const p of ['a.js','b.js','c.js'])write(f,p,'module.exports=1;');
    write(f,'tests/composition.test.js',"require('../composition');");
    write(f,'tests/unrelated.test.js','require(dynamic);');
    const m=await prepare(f,{paths:['README.md','app.js']});
    assert.equal(m.manifest.complete,true,JSON.stringify(m.manifest.gaps));
    const files=m.manifest.files.map(f=>f.path);
    assert(files.includes('unit.js'));assert(files.includes('tests/unit.test.js'));
    for(const file of ['composition.js','tests/composition.test.js','tests/unrelated.test.js','docs/old.md','docs/more.md'])assert(!files.includes(file),file);
    assert(m.manifest.externalReferences.some(r=>r.target==='.studio/log.json'&&r.reason==='DOCUMENTATION_NAVIGATION_NOT_REQUIRED_SOURCE'));
    assert(m.manifest.testSelection.some(r=>r.path==='tests/composition.test.js'&&r.reason==='NO_RESOLVED_ROOT_REFERENCE'));
    // Forward runtime closure has no fanout cutoff.
    const forward=await prepare(f,{paths:['composition.js']});
    for(const p of ['app.js','a.js','b.js','c.js'])assert(forward.manifest.files.some(f=>f.path===p));
});

test('explicit engineering context hashes exact allowed files without hidden traversal; runtime names/content and junctions remain blocked',async t=>{
    const f=createFixture(t),sop='.ai-workspace/context/coding-style.md';
    write(f,sop,'Use clear names.\n');write(f,'.ai-workspace/runtime/owner.json','DO_NOT_READ');
    assert(!(await M.manifest(f.workspace)).entries.some(e=>e.path===sop));
    const config={paths:['app.js',sop]},m=await prepare(f,config);
    assert(m.manifest.complete);assert(rows(m.prompt).some(r=>r.path===sop&&r.sha256===hash(Buffer.from('Use clear names.\n'))));
    assert(!m.prompt.includes('DO_NOT_READ'));assert(!m.sourceManifest.entries.some(e=>e.path.includes('/runtime/')));
    write(f,sop,'Use clear names and tests.');
    assert(!M.same(m.sourceManifest,await M.manifest(f.workspace,null,config.paths)));
    for(const p of ['.ai-workspace/context/runtime.md','.ai-workspace/context/permissions.md','.ai-workspace/context/session-policy.md','.ai-workspace/registry.json','.ai-workspace/context/nested/style.md'])assert.throws(()=>M.options({paths:[p]}),/UNSAFE/);
    write(f,sop,'password=DO_'+'NOT_EXPOSE_123456789');
    const blocked=await prepare(f,config);assert(!blocked.manifest.complete);assert(!blocked.prompt.includes('DO_NOT_EXPOSE'));
    const outside=path.join(f.root,'outside');fs.mkdirSync(outside);fs.writeFileSync(path.join(outside,'style.md'),'OUTSIDE');
    fs.symlinkSync(outside,path.join(f.workspace,'.ai-workspace','context','link'),process.platform==='win32'?'junction':'dir');
    assert.throws(()=>M.safeFile(fs.realpathSync(f.workspace),'.ai-workspace/context/link/style.md'),/LINK/);
    fs.unlinkSync(path.join(f.workspace,sop));fs.symlinkSync(path.join(outside,'style.md'),path.join(f.workspace,sop));
    await assert.rejects(prepare(f,config),/LINK/);
});

test('representative Java source/dependency/resource graph is completely reconstructed from bounded compact chunks with honest lines',async t=>{
    const f=createFixture(t);
    const service='src/main/java/com/acme/Service.java',helper='src/main/java/com/acme/Helper.java';
    write(f,service,'package com.acme; import com.acme.Helper; public class Service {\r\n'+Array.from({length:1800},(_,i)=>`  int value${i}() { return Helper.value(${i}); }`).join('\r\n')+'\r\n}\r\n');
    write(f,helper,'package com.acme; public class Helper { static int value(int v) { return v; } }\n');
    write(f,'src/test/java/com/acme/ServiceTest.java','package com.acme; import com.acme.Service; class ServiceTest { void test() { getResourceAsStream("/case.json"); } }');
    write(f,'src/test/resources/case.json','{"expected":1}');
    write(f,'README.md','[history](docs/history.md)');write(f,'docs/history.md','[runtime](../.studio/owner.json)');
    const m=await prepare(f,{paths:[service,'README.md'],maxPromptChars:18000,maxFileChars:6000});
    assert(m.manifest.complete,JSON.stringify(m.manifest.gaps));assert(m.parts.length>1);
    assert(m.parts.every(p=>p.prompt.length<=18000));
    const all=m.parts.flatMap(p=>rows(p.prompt));
    for(const file of m.manifest.files){
        const chunks=all.filter(r=>r.path===file.path).sort((a,b)=>a.startLine-b.startLine);
        let next=1;for(const c of chunks){assert.equal(c.startLine,next);assert.equal(c.endLine-c.startLine+1,c.lines.length);assert.equal(c.sha256,hash(fs.readFileSync(path.join(f.workspace,file.path))));next=c.endLine+1;}
        assert.deepEqual(chunks.flatMap(c=>c.lines),fs.readFileSync(path.join(f.workspace,file.path),'utf8').split(/\r\n|\n|\r/));
    }
    assert(m.manifest.files.some(f=>f.path==='src/test/resources/case.json'));
    assert(!m.manifest.files.some(f=>f.path==='docs/history.md'));
    assert(all.filter(c=>c.path===service).length>1);
    const fixed=await prepare(f,{paths:[helper],maxPromptChars:1000},{basePrompt:'e'.repeat(2000)});
    assert(!fixed.manifest.complete);assert(fixed.manifest.gaps.some(g=>g.reason==='WHOLE_PROMPT_BUDGET'));
    const evidenceBound=await prepare(f,{paths:[helper],maxPromptChars:5000},{evidence:'EXECUTED_EVIDENCE'.repeat(1500)});
    assert(!evidenceBound.manifest.complete);assert(evidenceBound.manifest.gaps.some(g=>g.reason==='WHOLE_PROMPT_BUDGET'));
    assert(evidenceBound.parts.every(p=>p.prompt.length<=5000));
});

test('multipart rejection keeps issue union and prevents one partial verification from closing a bug',async t=>{
    const f=createFixture(t);let n=0;
    const issue=(file,problem)=>({file,lineRange:'1',severity:'HIGH',problem,evidence:'Actual source trigger',acceptance:'Regression proves fixed',fixSuggestion:'Repair trigger'});
    const e=engine(f,async req=>{n++;return answer(req,{verdict:n===1?'REJECTED':'APPROVED',issues:n===1?[issue('app.js','First finding'),issue('other.js','Second finding')]:[],verifications:[{id:'BUG-0001',result:n===1?'UNRESOLVED':'RESOLVED',evidence:'Partial evidence'}]});});
    const r=create(e,f);r.bugs=[{id:'BUG-0001',status:'AWAITING_VERIFICATION',history:[]}];
    const saved=await finish(e,r);assert.equal(saved.status,'REJECTED_MAX_ROUNDS',saved.error);assert.equal(n,2);
    assert.equal(saved.bugs[0].status,'OPEN');assert.equal(saved.bugs.length,3);
    assert.equal(saved.lastReview.issues.length,2);assert.equal(saved.materialReviewProgress.parts.length,2);
});

test('missing or invalid partial receipts/JSON/coverage cannot approve or mutate bugs',async t=>{
    for(const mode of ['missing','wrong-package','missing-chunk','preface','contradictory']){
        const f=createFixture(t);let n=0;
        const e=engine(f,async req=>{n++;const r=JSON.parse(answer(req,{verifications:[{id:'BUG-0001',result:'RESOLVED',evidence:'Part source claim'}]}));
            if(n===2){if(mode==='missing')delete r.materialPart;if(mode==='wrong-package')r.materialPart.packageId='stale';if(mode==='missing-chunk')r.materialPart.coverage=[];if(mode==='contradictory')r.coverageDetails=[{target:'source',status:'UNCHECKED',checks:'missing',limitations:'missing'}];}
            return (n===2&&mode==='preface'?'Result:\n':'')+JSON.stringify(r);});
        const r=create(e,f,{reviewOutputCorrections:0});r.bugs=[{id:'BUG-0001',status:'OPEN',history:[]}];const saved=await finish(e,r);
        assert.equal(saved.status,'FAILED',mode+': '+saved.error);assert.equal(saved.bugs[0].status,'OPEN');assert.equal(saved.history.length,0);assert.equal(saved.materialReviewProgress.parts.length,1);
        assert.equal(saved.callLedger.attempts.at(-1).status,'INVALID_RESPONSE');
    }
});

async function interrupted(t){
    const f=createFixture(t);let entered;const ready=new Promise(r=>{entered=r;});let n=0;
    const e=engine(f,async(req,{signal})=>{n++;if(n===1)return answer(req);entered();return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('RUN_CANCELLED')),{once:true}));});
    const r=create(e,f);e.launch(r);await ready;await e.stop();
    assert.equal(f.store.read('runs',r.id).materialReviewProgress.parts.length,1);
    return {f,r};
}
test('persisted multipart resume reuses validated parts only on the same source, evidence, config and reviewer session',async t=>{
    const {f,r}=await interrupted(t);let calls=0;
    const store=new RunStore(f.store.root),fresh=new Workflow(store,{agent:async req=>{calls++;assert.equal(receipt(req).partId,'part-2');return answer(req);},command:async()=>{throw Error('gate must be reused');}});
    fresh.recover();fresh.resume(r.id);await fresh.active.promise;
    const saved=store.read('runs',r.id);assert.equal(saved.status,'APPROVED',saved.error);assert.equal(calls,1);assert.equal(saved.materialReviewProgress.parts.length,2);
});

for(const change of ['unchanged','source'])test(`direct selected consumer test survives preparation and failed REVIEW resume: ${change}`,async t=>{
    const f=createFixture(t),testPath='tests/consumer.test.js';
    write(f,'consumer.js',"module.exports=require('./app');\n");
    write(f,testPath,"require('../consumer');\n");
    write(f,'unrelated.js','const preExistingDirty=9;\n');
    const baselineBytes=fs.readFileSync(path.join(f.workspace,'unrelated.js'));
    const requests=[];let devCalls=0,tests=0;
    const e=engine(f,async req=>{
        if(req.role==='dev'){
            devCalls++;write(f,'app.js','const value=2;\n');
            return JSON.stringify({summary:'Updated app only',needsDecision:false,fixes:[]});
        }
        requests.push(req);
        if(receipt(req).partId==='part-2')throw Error('PROVIDER_INVALID_ARGUMENT_400');
        return answer(req);
    },{command:async()=>{tests++;return {code:0,stdout:'original exact gate evidence',stderr:''};}});
    const r=create(e,f,{mode:'direct',reviewMaterials:{paths:['app.js'],maxFiles:2}});
    const failed=await finish(e,r);
    assert.equal(failed.status,'FAILED',failed.error);assert.equal(failed.phase,'REVIEW');
    assert.match(failed.error,/PROVIDER_INVALID_ARGUMENT_400/);assert.equal(failed.history.length,0);
    assert.equal(failed.materialReviewProgress.parts.length,1);assert.equal(requests.length,2);
    const originalMaterial=fs.readFileSync(f.store.file('runs',r.id,failed.reviewMaterials.artifact));
    const material=JSON.parse(originalMaterial);
    assert.equal(material.parts.length,2);assert.equal(material.manifest.selectionMode,'DEV_BASELINE_CHANGES');
    assert.equal(material.manifest.files.find(f=>f.path===testPath).role,'RELEVANT_TEST');
    assert(material.manifest.testSelection.some(s=>s.path===testPath&&s.reason==='RESOLVED_ROOT_DEPENDENCY_OR_CONVENTIONAL_NAME'));
    assert(!material.manifest.files.some(f=>f.path==='unrelated.js'));
    const completed=structuredClone(failed.materialReviewProgress.parts[0]);
    const receiptBytes=fs.readFileSync(f.store.file('runs',r.id,completed.artifact));
    const promptBytes=fs.readFileSync(f.store.file('runs',r.id,completed.promptArtifact));
    const gateBytes=fs.readFileSync(f.store.file('runs',r.id,failed.testGate.artifact));
    const baseline=structuredClone(failed.materialBaseline),progress=structuredClone(failed.materialReviewProgress);
    const store=new RunStore(f.store.root),resumedRequests=[];
    const fresh=new Workflow(store,{agent:async req=>{
        assert.equal(req.role,'review','DEV must never replay');resumedRequests.push(req);return answer(req);
    },command:async()=>{tests++;assert.equal(change,'source','unchanged gate must never replay');return {code:0,stdout:'fresh source gate evidence',stderr:''};}});
    // Repeated preparation uses precisely the same input gate and instructions.
    // Compare entire persisted bytes, including roles, selection metadata and prompts.
    for(let i=0;i<2;i++){
        const repeated=await fresh.prepareReviewMaterials(failed,failed.testGate.snapshot,new AbortController().signal,()=>fresh.reviewPrompt(failed,failed.testGate.snapshot));
        assert(Buffer.from(JSON.stringify(repeated,null,2)).equals(originalMaterial),'repeated material must preserve every original byte');
        assert.deepEqual(failed.materialReviewProgress,progress);
    }
    if(change==='source')write(f,'app.js','const value=3;\n');
    fresh.resume(r.id);await fresh.active.promise;
    const saved=store.read('runs',r.id);
    assert.equal(saved.status,'APPROVED',saved.error);assert.equal(devCalls,1);
    assert.equal(tests,change==='unchanged'?1:2);
    assert.equal(resumedRequests.length,change==='unchanged'?1:2);
    assert.equal(resumedRequests[0].sessionId,failed.reviewSessionId);
    assert.deepEqual(saved.materialBaseline,baseline);
    assert.deepEqual(fs.readFileSync(path.join(f.workspace,'unrelated.js')),baselineBytes);
    if(change==='unchanged'){
        assert.deepEqual(saved.reviewMaterials,failed.reviewMaterials);
        assert.deepEqual(saved.testGate,failed.testGate);
        assert.equal(receipt(resumedRequests[0]).partId,'part-2');
        assert.equal(resumedRequests[0].prompt,requests[1].prompt);
        assert.deepEqual(saved.materialReviewProgress.parts[0],completed);
    }else{
        assert.notEqual(saved.reviewMaterials.id,failed.reviewMaterials.id);
        assert.notEqual(saved.testGate.artifact,failed.testGate.artifact);
        assert.equal(receipt(resumedRequests[0]).partId,'part-1');
        assert.notDeepEqual(saved.materialReviewProgress.parts[0],completed);
    }
    assert.deepEqual(fs.readFileSync(store.file('runs',r.id,failed.reviewMaterials.artifact)),originalMaterial);
    assert.deepEqual(fs.readFileSync(store.file('runs',r.id,completed.artifact)),receiptBytes);
    assert.deepEqual(fs.readFileSync(store.file('runs',r.id,completed.promptArtifact)),promptBytes);
    assert.deepEqual(fs.readFileSync(store.file('runs',r.id,failed.testGate.artifact)),gateBytes);
});
test('Java automatic test metadata remains deterministic while supplements and real binding changes invalidate the package',async t=>{
    const f=createFixture(t),source='src/main/java/task/Service.java',consumer='src/main/java/client/Consumer.java',testPath='src/test/java/checks/CleanupTest.java';
    write(f,source,'package task; public class Service { int value=1; }');
    write(f,consumer,'package client; import task.Service; public class Consumer { Service service; }');
    write(f,testPath,'package checks; import client.Consumer; class CleanupTest { Consumer consumer; }');
    write(f,'supplement.js','module.exports=1;');
    write(f,'tests/unrelated.test.js',"require('../supplement');");
    const before=await M.manifest(f.workspace);
    write(f,source,'package task; public class Service { int value=2; }');
    const config={paths:[source]},first=await prepare(f,config,{before});
    assert(first.manifest.complete,JSON.stringify(first.manifest.gaps));
    assert.equal(first.manifest.files.find(f=>f.path===testPath).role,'RELEVANT_TEST');
    const retained={before,requiredPaths:first.manifest.coverage.mandatoryPaths,testScopePaths:first.manifest.coverage.testScopePaths};
    assert.deepEqual(await prepare(f,config,retained),first);
    const supplement=await prepare(f,{paths:[source,'supplement.js']},retained);
    assert.notEqual(supplement.manifest.id,first.manifest.id);
    assert(supplement.manifest.files.some(f=>f.path==='supplement.js'&&f.role==='EXPLICIT'));
    assert.equal(supplement.manifest.files.find(f=>f.path===testPath).role,'RELEVANT_TEST');
    assert(!supplement.manifest.files.some(f=>f.path==='tests/unrelated.test.js'),'supplement must not redefine task-test roots');
    const next={...retained,requiredPaths:supplement.manifest.coverage.mandatoryPaths,testScopePaths:supplement.manifest.coverage.testScopePaths};
    assert.deepEqual(await prepare(f,{paths:[source,'supplement.js']},next),supplement);
    for(const extra of [
        {gate:{artifact:'new-gate.txt'}},{evidence:'different executed evidence'},
        {basePrompt:'different review instructions'},{endInstructions:'different schema'},
        {before:null}
    ])assert.notEqual((await prepare(f,config,{...retained,...extra})).manifest.id,first.manifest.id);
    assert.notEqual((await prepare(f,{...config,maxFiles:1},retained)).manifest.id,first.manifest.id);
});

test('source mutation between parts invalidates the gate and every old part on resume; response tampering fails closed',async t=>{
    for(const mode of ['source','config','session','response']){
        const {f,r}=await interrupted(t);const old=f.store.read('runs',r.id);const oldId=old.reviewMaterials.id;
        if(mode==='source')write(f,'app.js','const updated=3;');
        if(mode==='config'){old.config.reviewMaterials.paths.push('extra.js');write(f,'extra.js','extra');}
        if(mode==='session')old.reviewSessionId='new-independent-session';
        if(mode==='response')fs.writeFileSync(f.store.file('runs',r.id,old.materialReviewProgress.parts[0].artifact),'{}');
        f.store.save('runs',old);
        let tests=0,calls=0;const fresh=engine(f,async req=>{calls++;return answer(req);},{command:async()=>{tests++;return {code:0,stdout:'FRESH current gate',stderr:''};}});
        fresh.resume(r.id);await fresh.active.promise;const saved=f.store.read('runs',r.id);
        if(mode==='response'){assert.equal(saved.status,'FAILED');assert.match(saved.error,/RESPONSE_DIGEST/);assert.equal(calls,0);}
        else {assert.equal(saved.status,'APPROVED',saved.error);assert(calls>=2);assert.equal(tests,mode==='session'?0:1);if(mode!=='session')assert.notEqual(saved.reviewMaterials.id,oldId);}
    }
});
test('mutation during a part and provider failure preserve completed part evidence without accepting a whole review',async t=>{
    for(const mode of ['mutation','provider']){
        const f=createFixture(t);let n=0;const e=engine(f,async req=>{n++;if(n===2){if(mode==='mutation')write(f,'app.js','changed');else throw Error('PROVIDER_FAILURE');}return answer(req);});
        const saved=await finish(e,create(e,f));assert.equal(saved.status,'FAILED');assert.equal(saved.history.length,0);assert.equal(saved.materialReviewProgress.parts.length,1);
        assert.match(saved.error,mode==='mutation'?/SOURCE_CHANGED_DURING_REVIEW/:/PROVIDER_FAILURE/);
    }
});

test('targeted verification also aggregates every part before an overall review can close an existing bug',async t=>{
    const f=createFixture(t);let targeted=0,overall=0;
    const e=engine(f,async req=>{
        if(req.prompt.includes('TARGETED_REPAIR_REVIEW:')){
            targeted++;
            return JSON.stringify({summary:'Part verification',materialPart:receipt(req),verifications:[{id:'BUG-0001',result:targeted===1?'UNRESOLVED':'RESOLVED',evidence:'Only this part inspected'}]});
        }
        overall++;return answer(req,{verifications:[{id:'BUG-0001',result:'RESOLVED',evidence:'Overall claim cannot override targeted gap'}]});
    });
    const r=create(e,f);r.sourceAudit={id:'original-audit'};r.bugs=[{id:'BUG-0001',status:'OPEN',history:[]}];
    const saved=await finish(e,r);assert.equal(targeted,2);assert.equal(overall,2);
    assert.equal(saved.targetedReview.verifications[0].result,'UNRESOLVED');assert.equal(saved.bugs[0].status,'OPEN');
    assert.equal(saved.status,'FAILED');assert.match(saved.error,/TARGETED_VERIFICATION_REQUIRED/);
});

test('multipart transport respects existing provider call budgets and finite package ceilings',async t=>{
    const f=createFixture(t);let n=0;const e=engine(f,async req=>{n++;return answer(req);});
    const saved=await finish(e,create(e,f,{budget:{maxAttempts:1}}));
    assert.equal(saved.status,'STOPPED',saved.error);assert.match(saved.error,/BUDGET_EXHAUSTED/);assert.equal(n,1);
    assert.equal(saved.materialReviewProgress.parts.length,1);assert.equal(saved.history.length,0);
    const g=createFixture(t);
    for(let i=0;i<33;i++)write(g,`source-${i}.js`,'const value=1;');
    const material=await prepare(g,{maxFiles:1});
    assert(!material.manifest.complete);assert(material.manifest.gaps.some(g=>g.reason==='PART_COUNT_LIMIT'));
    assert(material.parts.length<=32);assert(material.parts.every(p=>p.prompt.length<=150000));
});

test('maxParts is a strict finite option with the existing default guard',()=>{
    assert.equal(M.options().maxParts,32);
    for(const maxParts of [1,32,83,128])assert.equal(M.options({maxParts}).maxParts,maxParts);
    for(const maxParts of [0,-1,1.5,'128',129,null,true,Infinity,NaN])assert.throws(()=>M.options({maxParts}),/INVALID_MATERIAL_LIMIT/);
});

test('explicit 128 transports over 83 small parts byte-exactly and validates late receipts without partial approval',async t=>{
    const {validateReceipt,aggregate}=require('../engine/review-packages');
    const f=createFixture(t);
    for(let i=0;i<83;i++)write(f,`source-${i}.js`,'// exact Unicode \u4e2d\r\nconst value=1;\n\r\n');
    const config={maxFiles:1,maxPromptChars:60000,maxFileChars:20000};
    const blocked=await prepare(f,config);
    assert.equal(blocked.manifest.complete,false);
    assert.deepEqual(blocked.manifest.gaps.find(g=>g.reason==='PART_COUNT_LIMIT'),{path:'.',reason:'PART_COUNT_LIMIT',requiredParts:84,limit:32});
    const material=await prepare(f,{...config,maxParts:128});
    assert(material.manifest.complete,JSON.stringify(material.manifest.gaps));assert.equal(material.parts.length,84);
    assert.equal(material.manifest.limits.maxParts,128);
    assert(material.parts.every(p=>p.prompt.length<=60000));
    const chunks=material.parts.flatMap(p=>rows(p.prompt));
    for(const file of material.manifest.files){
        const supplied=chunks.filter(c=>c.path===file.path);let next=1;
        for(const c of supplied){assert.equal(c.startLine,next);next=c.endLine+1;assert(JSON.stringify(c).length<=20000);}
        const bytes=Buffer.from(supplied.flatMap(c=>c.lines.map((l,i)=>l+c.lineEndings[i])).join(''));
        assert.deepEqual(bytes,fs.readFileSync(path.join(f.workspace,file.path)));assert.equal(hash(bytes),file.sha256);
    }
    const reports=material.parts.map(p=>JSON.parse(answer({prompt:p.prompt})));
    for(let i=32;i<material.parts.length;i++){
        const part=material.parts[i],report=reports[i];validateReceipt(report,material.manifest,part);
        for(const bad of [undefined,{...report.materialPart,coverage:[]},{...report.materialPart,coverage:[...part.coverage,...part.coverage]},
            {...report.materialPart,coverage:['0'.repeat(64)]},{...report.materialPart,packageId:'0'.repeat(64)},
            {...report.materialPart,partId:'part-1'}])assert.throws(()=>validateReceipt({materialPart:bad},material.manifest,part),/COVERAGE_MISSING/);
    }
    assert.equal(aggregate(reports,material.manifest,material.parts).verdict,'APPROVED');
    assert.throws(()=>aggregate(reports.slice(0,32),material.manifest,material.parts),/INCOMPLETE/);
    assert.throws(()=>aggregate(reports,blocked.manifest,material.parts),/INCOMPLETE/);
    reports[82].verdict='REJECTED';assert.equal(aggregate(reports,material.manifest,material.parts).verdict,'REJECTED');
    assert.deepEqual(await prepare(f,{...config,maxParts:128}),material);
    for(const extra of [{evidence:'changed evidence'},{basePrompt:'changed instructions'},{snapshot:'changed snapshot'}])
        assert.notEqual((await prepare(f,{...config,maxParts:128},extra)).manifest.id,material.manifest.id);
    assert.notEqual(blocked.manifest.binding.configIdentity,material.manifest.binding.configIdentity);
});

test('31-part default packaging remains unchanged when maxParts is explicitly 32',async t=>{
    const f=createFixture(t);for(let i=0;i<30;i++)write(f,`source-${i}.js`,'const value=1;');
    const implicit=await prepare(f,{maxFiles:1});assert(implicit.manifest.complete);assert.equal(implicit.parts.length,31);
    assert.deepEqual(await prepare(f,{maxFiles:1,maxParts:32}),implicit);
});

test('three-digit part IDs fit the whole prompt and the hard 128-part ceiling fails closed',async t=>{
    const f=createFixture(t);for(let i=0;i<128;i++)write(f,`source-${i}.js`,'// Unicode \u4e2d\n'.repeat(15));
    const config={maxFiles:1,maxParts:128,maxPromptChars:6000,maxFileChars:1000};
    const blocked=await prepare(f,config);
    assert.equal(blocked.manifest.complete,false);assert.equal(blocked.parts.length,128);
    assert.deepEqual(blocked.manifest.gaps.find(g=>g.reason==='PART_COUNT_LIMIT'),{path:'.',reason:'PART_COUNT_LIMIT',requiredParts:129,limit:128});
    fs.unlinkSync(path.join(f.workspace,'source-127.js'));
    const material=await prepare(f,config);assert(material.manifest.complete,JSON.stringify(material.manifest.gaps));
    assert.equal(material.parts.length,128);assert(material.parts.every(p=>p.prompt.length<=6000));
    assert.equal(receipt({prompt:material.parts[127].prompt}).partId,'part-128');
    require('../engine/review-packages').validateReceipt(JSON.parse(answer({prompt:material.parts[127].prompt})),material.manifest,material.parts[127]);
});

test('material decision raises only the part ceiling and preserves the gate and scope',async t=>{
    const f=createFixture(t);for(let i=0;i<33;i++)write(f,`source-${i}.js`,'const value=1;');
    let tests=0,calls=0;const e=engine(f,async req=>{
        calls++;
        if(receipt(req).partId==='part-33'&&!req.prompt.includes('REVIEW_OUTPUT_CORRECTION'))return answer(req,{materialPart:{...receipt(req),coverage:[]}});
        return answer(req);
    },{command:async()=>{tests++;return {code:0,stdout:'PASS',stderr:''};}});
    const r=create(e,f,{reviewMaterials:{maxFiles:1}});let saved=await finish(e,r);
    assert.equal(saved.status,'NEEDS_ATTENTION');assert.equal(calls,0);assert.equal(tests,1);
    const gate=saved.testGate,old=saved.reviewMaterials,scope=saved.materialScopePaths;
    e.decide(r.id,{note:'Complete smaller material transport',reviewMaterials:{maxFiles:1,maxParts:128}});await e.active.promise;
    saved=f.store.read('runs',r.id);assert.equal(saved.status,'APPROVED',saved.error);assert.equal(tests,1);assert.equal(calls,36);
    assert.deepEqual(saved.testGate,gate);assert.deepEqual(saved.materialScopePaths,scope);assert.equal(saved.round,1);
    assert.notEqual(saved.reviewMaterials.id,old.id);assert.equal(saved.materialReviewProgress.parts.length,35);
    const correction=saved.reviewOutputRecovery.find(p=>p.partId==='part-33');assert.equal(correction.correctionsUsed,1);assert.equal(correction.state,'COMPLETED');
});

test('changing maxParts on REVIEW resume invalidates every cached receipt and keeps the source gate',async t=>{
    const {f,r}=await interrupted(t),old=f.store.read('runs',r.id),id=old.reviewMaterials.id;
    old.config.reviewMaterials.maxParts=128;f.store.save('runs',old);
    let calls=0,tests=0;const e=engine(f,async req=>{calls++;if(calls===1)assert.equal(receipt(req).partId,'part-1');return answer(req);},
        {command:async()=>{tests++;throw Error('unchanged gate must be reused');}});
    e.resume(r.id);await e.active.promise;const saved=f.store.read('runs',r.id);
    assert.equal(saved.status,'APPROVED',saved.error);assert.equal(tests,0);assert.equal(calls,2);assert.notEqual(saved.reviewMaterials.id,id);
});

test('JS task roots and explicit broad-barrel tests retain mandatory files while deep module graphs stay bounded',async t=>{
    const f=createFixture(t);
    write(f,'app.js',"require('./critical');");write(f,'critical.js',"require('./deep');");write(f,'deep.js',"require('./tail');");write(f,'tail.js','module.exports=1;');
    write(f,'tests/selected.test.js',"require('./helpers/barrel');");
    write(f,'tests/helpers/barrel.js',Array.from({length:40},(_,i)=>`require('../../subsystems/module${i}');`).join('\n'));
    for(let i=0;i<40;i++)write(f,`subsystems/module${i}.js`,'module.exports=1;\n'.repeat(200));
    const before=await M.manifest(f.workspace);write(f,'deep.js',"require('./tail');\nmodule.exports=2;");
    const m=await prepare(f,{paths:['app.js','tests/selected.test.js']},{before});
    assert(m.manifest.complete,JSON.stringify(m.manifest.gaps));
    for(const p of ['app.js','critical.js','deep.js','tail.js','tests/selected.test.js','tests/helpers/barrel.js'])assert(m.manifest.files.some(f=>f.path===p&&f.status==='SUPPLIED'),p);
    assert(m.manifest.files.some(f=>f.path==='deep.js'&&f.role==='TASK_CHANGED'));
    assert(!m.manifest.files.some(f=>f.path.startsWith('subsystems/')));
    assert.equal(m.manifest.contextFrontier.filter(r=>r.from==='tests/helpers/barrel.js').length,40);
    assert(m.parts.every(p=>p.prompt.length<=150000));assert.equal(m.parts.length,1);
    assert(m.manifest.coverage.mandatoryPaths.includes('tests/selected.test.js'));
});

test('multipart frontier metadata is transported once with exact receipts and retains every declared deeper edge',async t=>{
    const f=createFixture(t);write(f,'app.js',"require('./context-a');");write(f,'other.js',"require('./context-b');");
    for(const name of ['a','b']){write(f,`context-${name}.js`,Array.from({length:12},(_,i)=>`require('./${name}${i}');`).join('\n'));for(let i=0;i<12;i++)write(f,`${name}${i}.js`,'module.exports=1;');}
    const m=await prepare(f,{paths:['app.js','other.js'],maxFiles:1});assert(m.manifest.complete);assert(m.parts.length>1);
    const all=[];
    for(const part of m.parts){
        const declared=part.prompt.split('\n').filter(l=>l.startsWith('CONTEXT_FRONTIER_DATA ')).map(l=>JSON.parse(l.slice(22)));
        for(const chunk of declared){assert(part.coverage.includes(chunk.id));all.push(...chunk.entries);}
        assert(part.prompt.length<=150000);
    }
    assert.deepEqual(all,m.manifest.contextFrontier);assert.equal(all.length,24);
});

test('fixed instruction budget scales with maxPromptChars up to 96k while still enforcing WHOLE_PROMPT_BUDGET',async t=>{
    const f=createFixture(t);
    const largePlan=await prepare(f,{paths:['app.js'],maxPromptChars:150000},{basePrompt:'p'.repeat(55000)});
    assert(largePlan.manifest.complete,JSON.stringify(largePlan.manifest.gaps));
    assert.equal(largePlan.manifest.limits.maxFixedChars,96000);
    assert(largePlan.parts.every(p=>p.prompt.length<=150000));

    const overCap=await prepare(f,{paths:['app.js'],maxPromptChars:150000},{basePrompt:'p'.repeat(97000)});
    assert(!overCap.manifest.complete);
    assert(overCap.manifest.gaps.some(g=>g.reason==='WHOLE_PROMPT_BUDGET'));
});

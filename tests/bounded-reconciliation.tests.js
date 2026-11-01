'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const C=require('../engine/review-contexts'),P=require('../engine/review-reconciliation'),{hash}=require('../engine/run-store');
const {aggregate}=require('../engine/review-packages'),{createFixture}=require('./helpers/studio-fixture');
// Coordinator-only durable receipt fixture. No source-provider loop, real AGY,
// DB or server. Native exit/EOF enforcement is tested by the owned CLI suite.
function fixture(t,{count=79,mutate,callError,corrections=0,part}={}){
    const f=createFixture(t),id=crypto.randomUUID(),calls=[],reports=[];
    const run={id,workspaceRoot:f.workspace,reviewSessionId:crypto.randomUUID(),devSessionId:crypto.randomUUID(),round:1,phase:'REVIEW',
        config:{reviewProvider:'antigravity',reviewModel:'owned-fixture',reviewReasoningEffort:'high',reviewContexts:{maxParts:4},reviewOutputCorrections:corrections,reviewMaterials:{maxPromptChars:100000}},
        testGate:{snapshot:'owned-source'},callLedger:{attempts:[]},materialReviewProgress:{parts:[]}};
    fs.mkdirSync(f.store.file('runs',id),{recursive:true});
    const write=(name,value)=>{const bytes=typeof value==='string'?value:JSON.stringify(value);fs.writeFileSync(f.store.file('runs',id,name),bytes);return hash(bytes);};
    const w={store:f.store,save(){},executionTimeout:()=>60000,reviewPrompt:()=>('Owned exact requirements and gate. '.repeat(1273))};
    const native=context=>{if(!context.nativeId)context.nativeId=crypto.randomUUID();const file=C.sessionFile(w,run,context.sessionId);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify({version:1,provider:'antigravity',role:'review',workspaceRoot:f.workspace,sessionId:context.sessionId,schemaPolicy:require('../engine/agy-review-output.js').reviewOutput().familyPolicy,state:'CAPTURED',id:context.nativeId}));};
    const epoch=run.reviewEpoch={version:C.VERSION,id:crypto.randomUUID(),packageId:'owned-package',round:1,phase:'REVIEW',contexts:[],maxParts:4,maxCalls:P.maxCalls(count,Math.ceil(count/4),corrections),callsUsed:0,deadlineUnixMs:Date.now()+60000,state:'OPEN'};
    for(let i=0;i<count;i++){
        if(i%4===0){const c={generation:epoch.contexts.length+1,sessionId:crypto.randomUUID(),parts:[],nativeId:null};native(c);c.capsule={artifact:`source-${i}.json`,digest:write(`source-${i}.json`,{receiptOnly:true})};epoch.contexts.push(c);}
        const c=epoch.contexts.at(-1),partId=`part-${i+1}`,receipt={packageId:epoch.packageId,partId,coverage:[`source-${i}`]};
        const r={summary:Array.from({length:22},(_,j)=>hash(`${i}:${j}`)).join(' '),verdict:'APPROVED',scopeComplete:true,acceptanceComplete:true,
            coverage:[`Complete scope ${i}; scope interactions remain subject to whole-review reconciliation.`],coverageDetails:[{target:`file-${i}.js`,status:'CHECKED',checks:`Complete original public checks ${i}`,limitations:`Scope ${i} deployment not verified`}],issues:[],verifications:[],acceptanceChecks:[],materialPart:receipt};
        if(i===0)r.coverage.push('Scope A exports a contract used by the last scope.');
        if(i===count-1)r.coverage.push('Final scope consumes the scope A contract; check higher-order lifetime interactions.');
        part?.(r,i);
        reports.push(r);c.parts.push(partId);
        const artifact=`report-${i}.json`,promptArtifact=`prompt-${i}.txt`,digest=write(artifact,r),attemptId=crypto.randomUUID();write(promptArtifact,'Owned historical source prompt');
        run.callLedger.attempts.push({id:attemptId,status:'COMPLETED',sessionId:c.sessionId,responseArtifact:artifact,promptArtifact,role:'review',provider:run.config.reviewProvider,model:run.config.reviewModel,reasoningEffort:run.config.reviewReasoningEffort});
        run.materialReviewProgress.parts.push({id:partId,artifact,promptArtifact,digest,context:{attemptId,sessionId:c.sessionId,nativeId:c.nativeId,generation:c.generation}});
    }
    epoch.binding=C.binding(run);epoch.callsUsed=count+Math.max(0,epoch.contexts.length-1);
    const material={complete:true,id:epoch.packageId},parts=reports.map(r=>({id:r.materialPart.partId,coverage:r.materialPart.coverage}));
    const report=aggregate(reports,material,parts);C.normalizeCoverage(report,reports,run.materialReviewProgress.parts);
    w.call=async(r,role,prompt,signal,accept,call)=>{
        const n=calls.length;calls.push({prompt,sessionId:call.sessionId,continuation:call.requireSessionContinuation,deadline:call.deadlineUnixMs});
        assert.equal(role,'review');assert.equal(call.sessionId,call.context.sessionId);native(call.context);
        const artifact=`new-response-${n}.json`,promptArtifact=`new-prompt-${n}.txt`;write(promptArtifact,prompt);
        const a={id:crypto.randomUUID(),sessionId:call.sessionId,status:'RUNNING',role,provider:run.config.reviewProvider,model:run.config.reviewModel,reasoningEffort:run.config.reviewReasoningEffort,responseArtifact:artifact,promptArtifact};run.callLedger.attempts.push(a);
        if(callError?.(n,prompt)){a.status='CALL_FAILED';throw Error('OWNED_NATIVE_FAILURE');}
        let raw;
        const line=prefix=>prompt.split('\n').find(l=>l.startsWith(prefix))?.slice(prefix.length);
        if(line('PUBLIC_RECONCILIATION_REQUIRED ')){
            const required=JSON.parse(line('PUBLIC_RECONCILIATION_REQUIRED '));
            raw={scopeComplete:true,acceptanceComplete:false,verdict:'APPROVED',summary:'Owned judgment: examined the supplied lifetime observations against all previous pages; deployment remains unverified. Higher-order interactions require final whole-scope judgment.',coverage:[required.coverageMarker],issues:[],verifications:[],acceptanceChecks:[]};
        }else if(line('RECONCILIATION_REQUIRED '))raw=JSON.parse(line('RECONCILIATION_REQUIRED ')).report;
        else if(line('CHECKPOINT_ACK_REQUIRED '))raw=JSON.parse(line('CHECKPOINT_ACK_REQUIRED ')).report;
        else throw Error('UNEXPECTED_FIXTURE_CALL');
        mutate?.(raw,n,prompt);write(artifact,raw);run.lastResponseArtifact=artifact;run.lastReviewPromptArtifact=promptArtifact;
        try{const result=await accept(JSON.stringify(raw));a.status='COMPLETED';return result;}catch(e){a.status='INVALID_RESPONSE';throw e;}
    };
    const reconcile=(assertCurrent=async()=>{})=>C.reconcile(w,run,epoch,report,reports,assertCurrent,new AbortController().signal);
    return {...f,w,run,epoch,reports,report,calls,reconcile,write};
}

test('79 complete public reports reconcile through bounded pages, one native identity, exact original facts and no source replay',async t=>{
    const f=fixture(t),before=structuredClone(f.report),result=await f.reconcile();assert.deepEqual(result,before);
    assert.equal(f.epoch.state,'COMPLETED');assert(f.epoch.reconciliationSize.paged);assert(f.calls.length<8,'Only a few reconciliation calls, no 79-provider loop');
    const c=f.epoch.contexts.at(-1);assert.equal(new Set(f.calls.map(c=>c.sessionId)).size,1);assert.equal(f.calls[0].continuation,false);assert(f.calls.slice(1).every(c=>c.continuation));
    const plan=JSON.parse(fs.readFileSync(f.store.file('runs',f.run.id,c.capsule.artifact)));P.exactCoverage(plan.pages,f.run.materialReviewProgress.parts);
    const all=plan.pages.flatMap(p=>JSON.parse(fs.readFileSync(f.store.file('runs',f.run.id,p.artifact))).reports);
    assert.deepEqual(all.map(r=>r[3]),f.reports);assert(plan.pages.every(p=>p.chars<=72000));assert(f.calls.every(c=>c.prompt.length<=100000));
    assert(f.calls.at(-1).prompt.includes('higher-order cross-scope interactions'));
    const used=f.epoch.callsUsed,calls=f.calls.length,deadline=f.epoch.deadlineUnixMs;
    await f.reconcile();assert.equal(f.calls.length,calls);assert.equal(f.epoch.callsUsed,used);assert.equal(f.epoch.deadlineUnixMs,deadline);
    t.diagnostic(JSON.stringify({parts:79,pages:plan.pages.length,reconciliationCalls:calls,...f.epoch.reconciliationSize}));
});

test('72-part cumulative overflow no longer constructs a cumulative source checkpoint',async t=>{
    const f=fixture(t,{count:72});
    assert(JSON.stringify(f.reports.map(r=>r.summary)).length>72000,'Mandatory summaries alone reproduce the cumulative overflow');
    const call=await C.prepareCall(f.w,f.run,f.epoch,'part-73',f.reports);
    const data=JSON.parse(fs.readFileSync(f.store.file('runs',f.run.id,call.context.capsule.artifact)));
    assert.equal(data.receiptOnly,true);assert.equal(data.receiptCount,72);assert(JSON.stringify(data).length<1000);
    assert.equal(f.calls.length,1);assert.equal(f.calls[0].prompt.includes(f.reports[0].summary),false);
});

for(const mutation of ['conflict','dissent','supplement','duplicate-marker','foreign-receipt','rejected','scope-incomplete','false-acceptance','new-verification','oversize-summary'])test(`partition fails closed for ${mutation}`,async t=>{
    const f=fixture(t,{mutate:(raw,n)=>{if(n!==1)return;
        if(mutation==='conflict')raw.issues.push({file:'a.js',severity:'HIGH',problem:'Cross-scope contract conflict',evidence:'Page A lifetime conflicts with page B',acceptance:'Independent source review'});
        if(mutation==='dissent')raw.coverage.push('Unresolved higher-order interaction');
        if(mutation==='supplement')raw.supplementalPaths=[{path:'a.js',reason:'Need exact cross-scope source'}];
        if(mutation==='duplicate-marker')raw.coverage.push(raw.coverage[0]);
        if(mutation==='foreign-receipt')raw.coverage[0]=raw.coverage[0].replace(f.epoch.binding,'0'.repeat(64));
        if(mutation==='rejected')raw.verdict='REJECTED';
        if(mutation==='scope-incomplete')raw.scopeComplete=false;
        if(mutation==='false-acceptance')raw.acceptanceComplete=true;
        if(mutation==='new-verification')raw.verifications=[{id:'owned-check',result:'RESOLVED',evidence:'A page cannot close anything'}];
        if(mutation==='oversize-summary')raw.summary='x'.repeat(2001);
    }});
    await assert.rejects(f.reconcile(),/PARTITION_INVALID/);assert.notEqual(f.epoch.state,'COMPLETED');assert.equal(f.calls.length,2);
    assert.equal(f.run.callLedger.attempts.at(-1).status,'INVALID_RESPONSE');assert(f.epoch.pending);
});

for(const kind of ['missing','duplicate','response','page','prompt','provider'])test(`durable reconciliation resume rejects ${kind} tampering before another call`,async t=>{
    const f=fixture(t);await f.reconcile();const c=f.epoch.contexts.at(-1),n=f.calls.length;
    if(kind==='missing')c.reconciliationPages.shift();
    if(kind==='duplicate')c.reconciliationPages[1]=c.reconciliationPages[0];
    if(kind==='response')fs.appendFileSync(f.store.file('runs',f.run.id,c.reconciliationPages[0].artifact),' ');
    if(kind==='prompt')fs.appendFileSync(f.store.file('runs',f.run.id,c.reconciliationPages[0].promptArtifact),' ');
    if(kind==='provider')f.run.callLedger.attempts.find(a=>a.id===c.reconciliationPages[0].attemptId).provider='other';
    if(kind==='page'){const p=JSON.parse(fs.readFileSync(f.store.file('runs',f.run.id,c.capsule.artifact))).pages[0];fs.appendFileSync(f.store.file('runs',f.run.id,p.artifact),' ');}
    await assert.rejects(f.reconcile(),/PARTITION|RECEIPT/);assert.equal(f.calls.length,n);
});

test('oversized atomic report, incomplete/duplicate source receipts and >200 targets remain closed',async t=>{
    const f=fixture(t);
    assert.throws(()=>P.plan([{summary:'x'.repeat(73000)}],[{id:'p'}],'bound',0,100000),/ATOMIC_OBLIGATION/);
    assert.throws(()=>P.plan(f.reports,f.run.materialReviewProgress.parts.slice(1),'bound',0,100000),/RECEIPTS/);
    assert.throws(()=>P.exactCoverage([{partIds:['a','a']}],[{id:'a'},{id:'b'}]),/COVERAGE/);
    assert.throws(()=>P.plan(Array.from({length:17},(_,i)=>({summary:String(i)+'x'.repeat(40000)})),Array.from({length:17},(_,i)=>({id:String(i)})),'bound',0,100000),/PARTITION_LIMIT/);
    assert.throws(()=>C.normalizeCoverage({coverageDetails:[]},[{coverageDetails:Array.from({length:201},(_,i)=>({target:String(i),status:'CHECKED',limitations:'none'}))}],[{id:'p'}]),/COVERAGE_LIMIT/);
});

test('uncertain native failure, budget exhaustion, cancellation, expired deadline and old protocol cannot replenish or replay',async t=>{
    for(const kind of ['native','budget','cancel','deadline','old']){
        const f=fixture(t,{callError:n=>kind==='native'&&n===1}),calls=f.epoch.callsUsed,deadline=f.epoch.deadlineUnixMs;
        if(kind==='budget')f.epoch.maxCalls=calls;
        if(kind==='deadline')f.epoch.deadlineUnixMs=Date.now()-1;
        if(kind==='old')f.epoch.version=3;
        const check=kind==='cancel'?async()=>{throw Error('RUN_CANCELLED');}:undefined;
        await assert.rejects(f.reconcile(check),/NATIVE_FAILURE|CALL_LIMIT|CANCELLED|DEADLINE|PROTOCOL_CHANGED/);
        const n=f.calls.length,used=f.epoch.callsUsed;
        await assert.rejects(f.reconcile(check));assert.equal(f.calls.length,n);assert.equal(f.epoch.callsUsed,used);
        if(kind!=='deadline')assert.equal(f.epoch.deadlineUnixMs,deadline);assert.notEqual(f.epoch.state,'COMPLETED');
    }
});

test('safe pause after an accepted page resumes that same native context without replay or budget/deadline reset',async t=>{
    const f=fixture(t),deadline=f.epoch.deadlineUnixMs;
    await assert.rejects(f.reconcile(async()=>{if(f.epoch.contexts.at(-1)?.reconciliationPages?.length===1)throw Error('RUN_CANCELLED');}),/CANCELLED/);
    assert.equal(f.calls.length,1);assert.equal(f.epoch.pending,null);const first=f.calls[0].sessionId,used=f.epoch.callsUsed;
    await f.reconcile();assert.equal(f.epoch.state,'COMPLETED');assert(f.epoch.callsUsed>used);assert.equal(f.epoch.deadlineUnixMs,deadline);
    assert(f.calls.every(c=>c.sessionId===first));assert.equal(f.calls.filter(c=>c.prompt.split('\n').some(l=>l.startsWith('PUBLIC_RECONCILIATION_REQUIRED ')&&JSON.parse(l.slice(31)).receipt.ordinal===1)).length,1);
});

test('partition transport correction is charged once in the same native UUID; exhausted correction is never replayed',async t=>{
    for(const omissions of [1,2]){
        const f=fixture(t,{corrections:1,mutate:(raw,n)=>{if(n<omissions)raw.coverage=[];}});
        if(omissions===1){await f.reconcile();assert.equal(f.epoch.state,'COMPLETED');}
        else {await assert.rejects(f.reconcile(),/RECEIPT_FORMAT/);const n=f.calls.length;await assert.rejects(f.reconcile(),/UNCERTAIN_CALL/);assert.equal(f.calls.length,n);}
        const c=f.epoch.contexts.at(-1);assert.equal(c.partitionCalls[0].maintenance.correctionsUsed,1);assert.equal(c.partitionCalls[0].maintenance.failures.length,omissions);
        assert.equal(f.calls[0].sessionId,f.calls[1].sessionId);assert.equal(f.calls[1].continuation,true);
    }
});

for(const fail of [false,true])test(`owned native CLI partition ${fail?'ERROR blocks':'exit0+EOF completes'} while preserving conversation identity`,async t=>{
    const {contextFixture,finish}=require('./helpers/context-native-fixture');
    const f=contextFixture(t,{pagingSummary:12000,...(fail?{maintenanceError:'partition'}:{})});
    const run=await finish(f.w,f.w.create(f.config));
    assert.equal(run.status,fail?'FAILED':'APPROVED',run.error);
    const calls=f.calls(),pages=calls.filter(c=>c.phase==='partition');assert(pages.length>0);
    const final=calls.filter(c=>c.phase==='reconciliation');
    if(fail){assert.equal(final.length,0);assert(run.reviewEpoch.pending);assert.match(run.error,/AGY|NATIVE|AGENT_EXECUTION_FAILED/);}
    else {
        assert.equal(final.length,1);assert(pages.every(c=>c.id===final[0].id));assert.equal(final[0].resume,final[0].id);assert.equal(run.reviewEpoch.reconciliationSize.paged,true);
        const session=run.reviewEpoch.contexts.at(-1).sessionId;
        for(const a of run.callLedger.attempts.filter(a=>a.sessionId===session)){
            const p=JSON.parse(fs.readFileSync(f.store.file('runs',run.id,a.responseArtifact.replace(/\.response\.txt$/,'.public-result.json'))));
            assert.equal(p.nativeExitCode,0);assert.equal(p.stdoutEof,true);assert.equal(p.stderrEof,true);assert.equal(p.result.status,'SUCCESS');assert.equal(p.nativeUUID,final[0].id);assert.equal(p.accepted,true);
        }
    }
});

test('paged reconciliation retains all findings, dissent, scope limitations and acceptance obligations without promoting original verdicts',async t=>{
    const f=fixture(t,{part:(r,i)=>{
        r.acceptanceChecks=[{id:'AC-1',result:i===0?'BLOCKED':'PASS',evidence:`Original acceptance observation ${i}`}];
        r.acceptanceComplete=i!==0;
        if(i===0){r.verdict='REJECTED';r.scopeComplete=false;r.coverageDetails[0].status='DISPUTED';r.coverageDetails[0].limitations='Original dissent and missing deployment evidence';r.issues=[{file:'file-0.js',severity:'HIGH',problem:'Original cross-scope concern',evidence:'Keep original full evidence',acceptance:'Independent verification required'}];}
    }});
    const before=structuredClone(f.report);await f.reconcile();assert.deepEqual(f.report,before);assert.equal(f.report.verdict,'REJECTED');
    assert.equal(f.report.acceptanceChecks[0].result,'BLOCKED');assert(f.calls.some(c=>c.prompt.includes('Original dissent and missing deployment evidence')));
    assert(f.calls.at(-1).prompt.includes('Keep original full evidence'));
});

test('successful pages do not waive an unresolved higher-order concern at the final reconciliation',async t=>{
    const f=fixture(t,{mutate:(r,n,p)=>{if(p.includes('\nRECONCILIATION_REQUIRED '))r.issues.push({file:'higher-order.js',severity:'HIGH',problem:'Three-scope lifetime conflict',evidence:'Original pages individually insufficient',acceptance:'Independent source review'});}});
    await assert.rejects(f.reconcile(),/RECONCILIATION_INVALID/);assert.notEqual(f.epoch.state,'COMPLETED');assert.equal(f.run.callLedger.attempts.at(-1).status,'INVALID_RESPONSE');
});

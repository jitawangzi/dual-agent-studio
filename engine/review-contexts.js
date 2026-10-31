'use strict';
// Public, source-bound checkpoints. Native session files remain adapter-owned.
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {hash,now}=require('./run-store');
const {reviewOutput}=require('./agy-review-output.js');
const VERSION=3,MAX_RESTARTS=2,MAX_CAPSULE_CHARS=72000;
const RECEIPT_PREFIX='STUDIO_REVIEW_CONTEXT_V3:';
const canonical=v=>Array.isArray(v)?v.map(canonical):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().filter(k=>v[k]!==undefined).map(k=>[k,canonical(v[k])])):v;
const digest=v=>hash(JSON.stringify(canonical(v))??'undefined');
const clone=v=>JSON.parse(JSON.stringify(v));
function options(value) {
    if(value===undefined)return null;
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>k!=='maxParts')||!Number.isInteger(value.maxParts)||value.maxParts<1||value.maxParts>16)throw Error('INVALID_REVIEW_CONTEXT_LIMIT: maxParts must be an integer 1..16.');
    return {maxParts:value.maxParts};
}
function binding(run,targeted=false,version=VERSION) {
    return digest({version,phaseContractVersion:require('./review-phase-contract').VERSION,config:run.config,logicalReviewer:run.reviewSessionId,developer:run.devSessionId,
        approval:run.approval,decisions:run.decisions,bugs:run.bugs,criteria:run.acceptanceCriteria,task:run.taskPrompt,
        gate:run.testGate,material:run.reviewMaterials,round:run.round,phase:targeted?'TARGET_REVIEW':'REVIEW',
        budgetLimits:run.budget?.limits,schemaPolicy:reviewOutput(targeted?'targeted':'review').policy});
}
function sessionFile(w,run,sessionId,role='review') {
    const key=hash(`${run.workspaceRoot}|antigravity|${sessionId}|${role}`).toUpperCase();
    return path.join(w.store.root,'sessions',key+'.json');
}
function native(w,run,context) {
    let saved;try{saved=JSON.parse(fs.readFileSync(sessionFile(w,run,context.sessionId),'utf8'));}catch{throw Error('REVIEW_CONTEXT_ID_MISSING: Adapter identity checkpoint unavailable.');}
    if(saved.version!==1||saved.provider!=='antigravity'||saved.role!=='review'||saved.workspaceRoot!==run.workspaceRoot||saved.sessionId!==context.sessionId||saved.schemaPolicy!==reviewOutput().familyPolicy||saved.state!=='CAPTURED'||!uuid(saved.id))throw Error('REVIEW_CONTEXT_ID_INVALID: Adapter identity binding invalid.');
    if(context.nativeId&&context.nativeId!==saved.id)throw Error('REVIEW_CONTEXT_ID_MISMATCH');
    const other=[...(run.reviewEpochHistory||[]).flatMap(h=>h.epoch?.contexts||[]),...(run.reviewEpoch?.contexts||[])].filter(c=>c!==context);
    const forbidden=new Set(other.flatMap(c=>[c.nativeId,c.capturedNativeId]).filter(Boolean).map(id=>id.toLowerCase()));
    for(const h of run.reviewEpochHistory||[])if(h.legacyNativeId)forbidden.add(h.legacyNativeId.toLowerCase());
    // Reviewer contexts may never adopt the developer's native scope.
    try{const dev=JSON.parse(fs.readFileSync(sessionFile(w,run,run.devSessionId,'dev'),'utf8'));if(dev.id)forbidden.add(dev.id.toLowerCase());}catch{}
    if(forbidden.has(saved.id.toLowerCase()))throw Error('REVIEW_CONTEXT_ID_REUSED: Fresh context returned a prior native ID.');
    context.nativeId=saved.id;return saved.id;
}
function uuid(s){return typeof s==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(s);}
function open(w,run,material,targeted) {
    const opt=options(run.config.reviewContexts===null?undefined:run.config.reviewContexts);
    if(!opt)return null;
    if(run.config.reviewProvider!=='antigravity')throw Error('REVIEW_CONTEXT_PROVIDER_REQUIRED');
    let epoch=run.reviewEpoch;
    if(epoch&&(epoch.round!==run.round||epoch.phase!==run.phase)){
        if(epoch.state!=='COMPLETED')throw Error('REVIEW_CONTEXT_EPOCH_INCOMPLETE');
        run.reviewEpochHistory||=[];run.reviewEpochHistory.push({epoch:clone(epoch),progress:clone(run.materialReviewProgress),reason:'HEALTHY_PHASE_BOUNDARY',at:now()});epoch=null;
        run.materialReviewProgress=null;
    }
    const expected=binding(run,targeted);
    if(!epoch){
        // No cross-native adoption of a legacy partial prefix.
        if(run.materialReviewProgress?.parts?.length&&!run.reviewEpoch)throw Error('REVIEW_CONTEXT_RESTART_REQUIRED: Legacy receipts need an explicit whole-review restart.');
        const groups=Math.ceil(material.parts.length/opt.maxParts);
        const maxCalls=(material.parts.length+(groups>1?groups:0))*(1+(run.config.reviewOutputCorrections??1));
        epoch={version:VERSION,id:crypto.randomUUID(),logicalReviewerId:run.reviewSessionId,round:run.round,phase:run.phase,
            binding:expected,packageId:material.manifest.id,maxParts:opt.maxParts,maxCalls,
            deadlineUnixMs:Date.now()+Math.min(86400000,maxCalls*run.config.timeoutSeconds*1000),callsUsed:0,contexts:[],state:'OPEN',createdAt:now()};
        run.reviewEpoch=epoch;w.save(run,'review_epoch_opened');
    }
    assertBinding(run,epoch,targeted);
    return epoch;
}
function assertBinding(run,epoch,targeted=false) {
    if(epoch.version!==VERSION)throw Error('REVIEW_CONTEXT_PROTOCOL_CHANGED: Old partial epoch receipts cannot continue; no evidence is adopted.');
    if(epoch.binding!==binding(run,targeted))throw Error('REVIEW_CONTEXT_BINDING_CHANGED: Source/gate/material/schema/config/bug/requirements/budget binding changed; no cached approval may be adopted.');
    if(Date.now()>=epoch.deadlineUnixMs)throw Error('REVIEW_CONTEXT_DEADLINE_EXHAUSTED: Explicit bounded whole-review restart required.');
}
function marker(phase,receipt){return RECEIPT_PREFIX+phase+':'+JSON.stringify(canonical(receipt));}
function maintenanceReport(raw,phase,receipt,candidate) {
    const invalid=()=>{throw Error(`REVIEW_CONTEXT_${phase.toUpperCase()}_INVALID: Semantic concern or receipt binding mismatch; immutable public response requires independent review.`);};
    const format=()=>{throw Error('REVIEW_CONTEXT_RECEIPT_FORMAT: Missing or malformed '+phase+' coverage transport marker.');};
    // Inspect semantics BEFORE permitting a format correction. Even a missing
    // receipt cannot excuse a new issue, false closure or acceptance conflict.
    if(!raw||typeof raw!=='object'||Array.isArray(raw))invalid();
    const coverage=raw.coverage;
    if(!Array.isArray(coverage)||coverage.some(s=>typeof s!=='string'))invalid();
    const transport=coverage.filter(s=>s.startsWith('STUDIO_REVIEW_CONTEXT_'));
    const semantic={...raw,coverage:coverage.filter(s=>!s.startsWith('STUDIO_REVIEW_CONTEXT_'))};
    if(phase==='checkpoint'){
        if(raw.scopeComplete!==false||raw.acceptanceComplete!==false||raw.verdict!=='REJECTED'||
            !Array.isArray(raw.issues)||raw.issues.length||!Array.isArray(raw.verifications)||raw.verifications.length||
            !Array.isArray(raw.acceptanceChecks)||raw.acceptanceChecks.length||semantic.coverage.length||
            Object.keys(raw).some(k=>!Object.hasOwn(candidate,k)))invalid();
        if(typeof raw.summary!=='string'||!raw.summary.trim())invalid();
    }else if(digest(semantic)!==digest(candidate))invalid();
    if(transport.length>1)invalid();
    if(!transport.length)format();
    const prefix=RECEIPT_PREFIX+phase+':';
    if(!transport[0].startsWith(prefix))invalid();
    let value;try{value=JSON.parse(transport[0].slice(prefix.length));}catch{format();}
    if(value&&typeof value==='object')for(const k of Object.keys(receipt)){
        if(Object.hasOwn(value,k)&&typeof value[k]===typeof receipt[k]&&digest(value[k])!==digest(receipt[k]))invalid();
    }
    // Exact typed shape; a well-formed foreign binding is never a format retry.
    const shape=(a,b)=>Array.isArray(b)?Array.isArray(a)&&a.every(x=>typeof x==='string'):
        b&&typeof b==='object'?a&&typeof a==='object'&&!Array.isArray(a)&&
            Object.keys(a).sort().join('|')===Object.keys(b).sort().join('|')&&Object.keys(b).every(k=>shape(a[k],b[k])):
            typeof a===typeof b;
    if(!shape(value,receipt))format();
    if(digest(value)!==digest(receipt))invalid();
    return raw;
}
async function maintenanceCall(w,run,epoch,context,phase,prompt,accept,assertCurrent,signal) {
    if(context.maintenance)throw Error('REVIEW_CONTEXT_UNCERTAIN_CALL: Maintenance cannot be automatically replayed.');
    const limit=run.config.reviewOutputCorrections??1;
    const recovery=context.maintenance={phase,deadlineUnixMs:Math.min(epoch.deadlineUnixMs,Date.now()+w.executionTimeout(run)),
        correctionsUsed:0,failures:[],state:'INITIAL'};
    const assertReceipts=()=>{
        if(hash(fs.readFileSync(w.store.file('runs',run.id,context.capsule.artifact)))!==context.capsule.digest)throw Error('REVIEW_CONTEXT_CHECKPOINT_DIGEST_MISMATCH');
        for(const entry of run.materialReviewProgress.parts){
            validateCached(w,run,epoch,entry);
            if(hash(fs.readFileSync(w.store.file('runs',run.id,entry.artifact)))!==entry.digest)throw Error('MATERIAL_PART_RESPONSE_DIGEST_MISMATCH');
        }
    };
    const correction='\nMAINTENANCE_OUTPUT_CORRECTION\nThe previous native SUCCESS omitted or malformed ONLY the typed coverage transport receipt. Continue in this SAME native conversation with the original source/gate/material binding and deadline. Return a new complete canonical JSON report using the exact domain-separated coverage string specified above. This is transport metadata, never source coverage. Preserve every finding, disagreement, verification and acceptance concern honestly; do not erase concerns to echo a candidate. No edits, test execution or new session.\n';
    let nextPrompt=prompt;
    for(;;){
        await assertCurrent();assertBinding(run,epoch,epoch.phase==='TARGET_REVIEW');
        assertReceipts();
        if(context.nativeId)native(w,run,context);
        if(Date.now()>=recovery.deadlineUnixMs)throw Error('REVIEW_CONTEXT_MAINTENANCE_DEADLINE_EXHAUSTED');
        reserve(w,run,epoch,context,phase==='checkpoint'?'checkpoint':'attestation');
        const call={context,sessionId:context.sessionId,requireSessionContinuation:!!context.nativeId,
            deadlineUnixMs:recovery.deadlineUnixMs,maintenance:true};
        try{
            await w.call(run,'review',nextPrompt,signal,async text=>{
                await assertCurrent();assertBinding(run,epoch,epoch.phase==='TARGET_REVIEW');assertReceipts();native(w,run,context);
                if(Date.now()>=recovery.deadlineUnixMs)throw Error('REVIEW_CONTEXT_MAINTENANCE_DEADLINE_EXHAUSTED');
                return accept(text);
            },call);
            const proof=completeCall(w,run,epoch,call,phase==='checkpoint'?'checkpoint':'attestation');
            recovery.state='COMPLETED';return {...proof,promptArtifact:run.lastReviewPromptArtifact,artifact:run.lastResponseArtifact,
                digest:hash(fs.readFileSync(w.store.file('runs',run.id,run.lastResponseArtifact)))};
        }catch(error){
            const attempt=run.callLedger?.attempts.at(-1);
            if(error.message.split(':')[0]!=='REVIEW_CONTEXT_RECEIPT_FORMAT'||attempt?.status!=='INVALID_RESPONSE'||
                attempt.sessionId!==context.sessionId||attempt.provider!==run.config.reviewProvider||
                attempt.model!==run.config.reviewModel||attempt.reasoningEffort!==run.config.reviewReasoningEffort)throw error;
            // Only known-completed native SUCCESS validation failures reach here.
            // ERROR, interrupted, uncertain and identity/schema failures retain pending.
            native(w,run,context);epoch.pending=null;
            recovery.failures.push({attemptId:attempt.id,responseArtifact:attempt.responseArtifact,promptArtifact:attempt.promptArtifact,error:error.message,at:now()});
            recovery.state=recovery.correctionsUsed<limit?'CORRECTION_PENDING':'EXHAUSTED';
            w.save(run,'review_context_receipt_invalid');
            if(recovery.state==='EXHAUSTED')throw error;
            await assertCurrent();assertBinding(run,epoch,epoch.phase==='TARGET_REVIEW');
            if(Date.now()>=recovery.deadlineUnixMs)throw Error('REVIEW_CONTEXT_MAINTENANCE_DEADLINE_EXHAUSTED');
            recovery.correctionsUsed++;recovery.state='CORRECTING';w.save(run,'review_context_receipt_correction');
            nextPrompt=prompt+correction;
        }
    }
}
function publicReport(r) {
    // Only normalized validated public fields, never native transcript events.
    const fields=['summary','verdict','scopeComplete','acceptanceComplete','coverage','coverageDetails','issues','verifications','acceptanceChecks','materialPart'];
    return Object.fromEntries(fields.filter(k=>r[k]!==undefined).map(k=>[k,clone(r[k])]));
}
function normalizeCoverage(report,reports,entries) {
    if(!report.coverageDetails)return;
    // The existing public report validator permits 200 targets, not 200
    // part-prefixed repeats of those targets. Preserve all limitations/dissent
    // and bind every verbose CHECKED observation to its immutable public report.
    const targets=new Map();
    reports.forEach((r,i)=>(r.coverageDetails||[]).forEach(d=>{
        let target=targets.get(d.target);
        if(!target){target={target:d.target,status:'CHECKED',checks:[],limitations:new Set()};targets.set(d.target,target);}
        if(d.status==='DISPUTED'||d.status==='UNCHECKED'&&target.status!=='DISPUTED')target.status=d.status;
        target.limitations.add(d.limitations);
        target.checks.push(`${entries[i].id}: ${entries[i].artifact} SHA256 ${entries[i].digest}; observation ${digest(d)}`);
    }));
    if(targets.size>200)throw Error('REVIEW_CONTEXT_COVERAGE_LIMIT: More than 200 distinct public coverage targets; explicit bounded scope reconciliation required. No targets dropped.');
    report.coverageDetails=[...targets.values()].map(d=>({target:d.target,status:d.status,
        checks:'Public observations, not source re-reading:\n'+d.checks.join('\n'),limitations:[...d.limitations].join('\n')}));
    if(report.coverageDetails.some(d=>d.checks.length>16000||d.limitations.length>16000))throw Error('REVIEW_CONTEXT_COVERAGE_LIMIT: Complete coverage provenance or limitations exceed public field bounds; explicit bounded scope reconciliation required.');
}
function compact(value) {
    // Lossless interning of repeated strings, including repeated path/limitation
    // text. A reference is data, never permission to infer unsupplied source.
    const counts=new Map(),strings=[];
    const visit=v=>{if(typeof v==='string'&&v.length>=24)counts.set(v,(counts.get(v)||0)+1);else if(v&&typeof v==='object')Object.values(v).forEach(visit);};visit(value);
    const index=new Map([...counts].filter(([,n])=>n>1).map(([s],i)=>{strings.push(s);return [s,i];}));
    const encode=v=>typeof v==='string'&&index.has(v)?{$string:index.get(v)}:Array.isArray(v)?v.map(encode):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,v])=>[k,encode(v)])):v;
    return {encoding:'Every {$string:n} means strings[n], recursively. All other values are literal public data.',strings,data:encode(value)};
}
function view(r) {
    // Summarize ONLY benign CHECKED prose. Keep every public finding, summary,
    // limitation, dissent and bug/acceptance observation in full. Digests bind
    // omitted coverage prose, never assert that this model re-read its source.
    return {...Object.fromEntries(['summary','verdict','scopeComplete','acceptanceComplete','issues','verifications','acceptanceChecks','supplementalPaths'].filter(k=>r[k]!==undefined).map(k=>[k,clone(r[k])])),
        coverage:{count:r.coverage?.length||0,
            checkedColumns:['target','status','limitations'],
            details:(r.coverageDetails||[]).map(d=>d.status==='CHECKED'?[d.target,d.status,d.limitations]:clone(d))}};
}
function capsule(w,run,epoch,reports) {
    const entries=run.materialReviewProgress.parts;
    if(entries.length!==reports.length)throw Error('REVIEW_CONTEXT_RECEIPTS_INCOMPLETE');
    entries.forEach(entry=>{
        validateCached(w,run,epoch,entry);
        if(hash(fs.readFileSync(w.store.file('runs',run.id,entry.artifact)))!==entry.digest)throw Error('MATERIAL_PART_RESPONSE_DIGEST_MISMATCH');
    });
    return {version:VERSION,epochId:epoch.id,binding:epoch.binding,packageId:epoch.packageId,
        provenance:'Validated public part reports only. CHECKED coverage prose is represented by target/status/limitations and digest; full original reports and exact source/metadata receipts remain immutable ledger artifacts. Summary text, issues, disagreements and all acceptance/bug observations are retained. Digest pointers are NOT source re-reading. Independently reconcile interactions and limitations; request precise safe supplementalPaths for missing source.',
        ledgerDigest:digest(entries),columns:['partId','artifact','artifactSHA256','report'],
        prior:compact(reports.map((r,i)=>[entries[i].id,entries[i].artifact,entries[i].digest,view(r)]))};
}
function checkpointManifest(run,epoch,context,reports) {
    // Construction follows capsule()/validateCached: counts and hashes bind
    // already verified evidence. An acknowledgement never claims source reading
    // or transfers model-authored coverage/findings into the authoritative ledger.
    const entries=run.materialReviewProgress.parts;
    return {version:1,receiptOnly:true,epochId:epoch.id,binding:epoch.binding,packageId:epoch.packageId,
        logicalSessionId:context.sessionId,capsuleDigest:context.capsule.digest,receiptCount:entries.length,
        receiptsDigest:digest(entries),coverageDigest:digest(reports.map(r=>({coverage:r.coverage,coverageDetails:r.coverageDetails}))),
        findingsDigest:digest(reports.map(r=>({summary:r.summary,issues:r.issues,verifications:r.verifications,acceptanceChecks:r.acceptanceChecks}))),
        findingsCount:reports.reduce((n,r)=>n+(r.issues?.length||0)+(r.verifications?.length||0),0)};
}
async function prepareCall(w,run,epoch,partId,reports,{attestation=false,signal,assertCurrent=async()=>{}}={}) {
    assertBinding(run,epoch,epoch.phase==='TARGET_REVIEW');
    if(epoch.pending)throw Error('REVIEW_CONTEXT_UNCERTAIN_CALL: Previous call failed or was interrupted. No automatic replay; use explicit whole-review restart.');
    if(epoch.contexts.at(-1)?.maintenance&&epoch.contexts.at(-1).maintenance.state!=='COMPLETED')throw Error('REVIEW_CONTEXT_UNCERTAIN_CALL: Exhausted or interrupted maintenance requires explicit whole-review restart.');
    if(epoch.callsUsed>=epoch.maxCalls)throw Error('REVIEW_CONTEXT_CALL_LIMIT');
    let context=epoch.contexts.at(-1);
    if(!context||attestation&&!context.attestation||!attestation&&context.parts.length>=epoch.maxParts){
        context={generation:epoch.contexts.length+1,sessionId:crypto.randomUUID(),nativeId:null,parts:[],attestation,createdAt:now()};
        if(fs.existsSync(sessionFile(w,run,context.sessionId)))throw Error('REVIEW_CONTEXT_SESSION_EXISTS');
        const data=capsule(w,run,epoch,reports),bytes=JSON.stringify(data),name=`review-checkpoint-${epoch.id}-${context.generation}.json`;
        if(bytes.length>MAX_CAPSULE_CHARS)throw Error('REVIEW_CONTEXT_CHECKPOINT_TOO_LARGE: Normalized public findings/obligations exceed 72000 characters. No truncation or approval. Explicitly partition the review with a separately bounded cross-scope reconciliation; this epoch remains incomplete.');
        fs.writeFileSync(w.store.file('runs',run.id,name),bytes,{flag:'wx'});context.capsule={artifact:name,digest:hash(bytes)};
        epoch.contexts.push(context);
    }
    const bytes=fs.readFileSync(w.store.file('runs',run.id,context.capsule.artifact));
    if(hash(bytes)!==context.capsule.digest)throw Error('REVIEW_CONTEXT_CHECKPOINT_DIGEST_MISMATCH');
    if(!attestation&&context.generation>1&&reports.length&&context.nativeId&&!context.checkpoint)throw Error('REVIEW_CONTEXT_UNCERTAIN_CALL: Checkpoint was not accepted; exhausted or interrupted maintenance cannot resume into source review.');
    // Seed a fresh source context in a separately charged call. The immutable
    // original source prompt keeps its existing hard whole-prompt ceiling.
    if(!attestation&&reports.length&&!context.nativeId){
        const receipt={epochId:epoch.id,binding:epoch.binding,capsuleDigest:context.capsule.digest};
        const candidate={scopeComplete:false,acceptanceComplete:false,verdict:'REJECTED',summary:'Checkpoint transport receipt only; no source coverage.',coverage:[],issues:[],verifications:[],acceptanceChecks:[]};
        const response={...candidate,coverage:[marker('checkpoint',receipt)]};
        const manifest=checkpointManifest(run,epoch,context,reports);
        const prompt='STUDIO_REVIEW_PHASE CHECKPOINT_ACK. This receipt-only contract and supplied candidate apply ONLY to this request. The next SOURCE request supersedes them and requires a new actual source-review report with its exact materialPart; never repeat this acknowledgement as source coverage. READ-ONLY lightweight receipt acknowledgement only. The controller has deterministically verified immutable part reports, their coverage/findings and logical/native session provenance before constructing this digest manifest. Confirm receipt of this binding, not the truth of unseen source. Complete original findings/refutations remain immutable artifacts and will be supplied to final reconciliation. Do not re-review sources. Do not reread coordinator code. Do not rerun already passing unchanged tests. Do not use tools for routine receipt acknowledgement. New concrete defects or missing evidence must be reported honestly and block the epoch; never suppress concerns to echo a candidate. A separate source review or final audit may request precise missing context and must retain strictness. This acknowledgement adds ZERO source coverage, ZERO gate executions, cannot close findings, reset budgets, or approve the final result. Use ONLY existing canonical schema fields and return the supplied conservative report with the exact domain-separated coverage marker.\nCHECKPOINT_CAPSULE_DATA '+JSON.stringify(manifest)+'\nCHECKPOINT_ACK_REQUIRED '+JSON.stringify({receipt,report:response});
        if(prompt.length+JSON.stringify(response).length+1000>run.config.reviewMaterials.maxPromptChars)throw Error('REVIEW_CONTEXT_PROMPT_LIMIT');
        context.checkpoint=await maintenanceCall(w,run,epoch,context,'checkpoint',prompt,text=>maintenanceReport(JSON.parse(text),'checkpoint',receipt,candidate),assertCurrent,signal);
        w.save(run,'review_context_seeded');
    }
    await assertCurrent();
    if(!attestation)reserve(w,run,epoch,context,partId);
    return {context,sessionId:context.sessionId,requireSessionContinuation:!!context.nativeId,
        deadlineUnixMs:epoch.deadlineUnixMs,prefix:attestation?'\nCHECKPOINT_CAPSULE_DATA '+bytes.toString('utf8').replace(/\n/g,' ')+'\n':''};
}
function reserve(w,run,epoch,context,partId){
    if(epoch.pending)throw Error('REVIEW_CONTEXT_UNCERTAIN_CALL');
    if(Date.now()>=epoch.deadlineUnixMs)throw Error('REVIEW_CONTEXT_DEADLINE_EXHAUSTED');
    if(epoch.callsUsed>=epoch.maxCalls)throw Error('REVIEW_CONTEXT_CALL_LIMIT');
    epoch.callsUsed++;epoch.pending={partId,generation:context.generation,ordinal:epoch.callsUsed,at:now()};
    w.save(run,'review_context_call_reserved',{epochId:epoch.id,generation:context.generation,partId});
}
function completeCall(w,run,epoch,call,partId) {
    native(w,run,call.context);
    const attempt=run.callLedger.attempts.at(-1);
    if(attempt.status!=='COMPLETED'||attempt.sessionId!==call.sessionId)throw Error('REVIEW_CONTEXT_CALL_NOT_ACCEPTED');
    const proof={attemptId:attempt.id,sessionId:call.sessionId,nativeId:call.context.nativeId,generation:call.context.generation};
    if(!['attestation','checkpoint'].includes(partId))call.context.parts.push(partId);
    epoch.pending=null;return proof;
}
function validateCached(w,run,epoch,entry) {
    const proof=entry.context,context=epoch.contexts.find(c=>c.generation===proof?.generation);
    const attempt=run.callLedger?.attempts.find(a=>a.id===proof?.attemptId);
    if(!context||context.sessionId!==proof.sessionId||context.nativeId!==proof.nativeId||!context.parts.includes(entry.id)||attempt?.status!=='COMPLETED'||attempt.responseArtifact!==entry.artifact||attempt.promptArtifact!==entry.promptArtifact||attempt.sessionId!==context.sessionId||attempt.role!=='review'||attempt.provider!==run.config.reviewProvider||attempt.model!==run.config.reviewModel||attempt.reasoningEffort!==run.config.reviewReasoningEffort)throw Error('REVIEW_CONTEXT_RECEIPT_PROVENANCE_INVALID');
    if(hash(fs.readFileSync(w.store.file('runs',run.id,context.capsule.artifact)))!==context.capsule.digest)throw Error('REVIEW_CONTEXT_CHECKPOINT_DIGEST_MISMATCH');
    if(context.checkpoint){
        const seed=run.callLedger.attempts.find(a=>a.id===context.checkpoint.attemptId);
        if(seed?.status!=='COMPLETED'||seed.sessionId!==context.sessionId||seed.responseArtifact!==context.checkpoint.artifact||seed.promptArtifact!==context.checkpoint.promptArtifact||seed.role!=='review'||seed.provider!==run.config.reviewProvider||seed.model!==run.config.reviewModel||seed.reasoningEffort!==run.config.reviewReasoningEffort)throw Error('REVIEW_CONTEXT_CHECKPOINT_PROVENANCE_INVALID');
        const bytes=fs.readFileSync(w.store.file('runs',run.id,context.checkpoint.artifact));
        if(hash(bytes)!==context.checkpoint.digest)throw Error('REVIEW_CONTEXT_CHECKPOINT_ACK_DIGEST_MISMATCH');
        const raw=JSON.parse(bytes),receipt={epochId:epoch.id,binding:epoch.binding,capsuleDigest:context.capsule.digest};
        maintenanceReport(raw,'checkpoint',receipt,{scopeComplete:false,acceptanceComplete:false,verdict:'REJECTED',summary:'',coverage:[],issues:[],verifications:[],acceptanceChecks:[]});
    }
    native(w,run,context);
}
async function reconcile(w,run,epoch,report,reports,assertCurrent,signal) {
    if(epoch.contexts.length<=1){epoch.state='COMPLETED';return report;}
    // One compact receipt binds the full ledger and every native context; no
    // duplicated verbose receipts or aggregate coverage narratives in the call.
    const sourceContexts=epoch.contexts.filter(c=>!c.attestation);
    const receipt={epochId:epoch.id,binding:epoch.binding,packageId:epoch.packageId,
        contextsDigest:digest(sourceContexts),partsDigest:digest(run.materialReviewProgress.parts),
        partIds:run.materialReviewProgress.parts.map(p=>p.id),reportDigest:digest(report),coverageComplete:true};
    // Targeted aggregates have no overall verdict/issues. Maintenance still
    // uses the declared review contract; conservative defaults are transport
    // metadata and never promote a targeted result into whole-source approval.
    const candidate={verdict:report.verdict??'REJECTED',scopeComplete:report.scopeComplete??false,
        acceptanceComplete:report.acceptanceComplete??false,issues:clone(report.issues||[]),verifications:clone(report.verifications||[]),
        ...(report.acceptanceChecks!==undefined?{acceptanceChecks:clone(report.acceptanceChecks)}:{}),
        summary:'Whole-scope public reconciliation; original aggregate is bound by reportDigest.',
        coverage:[`All ${reports.length} source and metadata parts; exact receipts bound by partsDigest.`]};
    const accept=text=>{
        const raw=JSON.parse(text);
        if(raw.supplementalPaths?.length){
            require('./review-materials').options({paths:raw.supplementalPaths.map(p=>{if(typeof p.reason!=='string'||!p.reason.trim())throw Error('INVALID_MATERIAL_SUPPLEMENT');return p.path;})});
            if(raw.scopeComplete!==false||raw.verdict==='APPROVED')throw Error('REVIEW_CONTEXT_RECONCILIATION_INVALID: Contradictory context request.');
            throw Error('REVIEW_CONTEXT_RECONCILIATION_CONTEXT_REQUIRED: '+JSON.stringify(raw.supplementalPaths)+'. The current epoch cannot approve. Start a new explicitly expanded review scope; checkpoint summaries never replace missing source.');
        }
        maintenanceReport(raw,'reconciliation',receipt,candidate);
        return report;
    };
    if(epoch.attestation){
        const bytes=fs.readFileSync(w.store.file('runs',run.id,epoch.attestation.artifact));
        if(hash(bytes)!==epoch.attestation.digest)throw Error('REVIEW_CONTEXT_RECONCILIATION_DIGEST_MISMATCH');
        const a=run.callLedger.attempts.find(a=>a.id===epoch.attestation.attemptId);
        const context=epoch.contexts.find(c=>c.generation===epoch.attestation.generation);
        if(a?.status!=='COMPLETED'||a.sessionId!==context?.sessionId||a.responseArtifact!==epoch.attestation.artifact||a.promptArtifact!==epoch.attestation.promptArtifact||a.role!=='review'||a.provider!==run.config.reviewProvider||a.model!==run.config.reviewModel||a.reasoningEffort!==run.config.reviewReasoningEffort)throw Error('REVIEW_CONTEXT_RECONCILIATION_PROVENANCE_INVALID');
        native(w,run,context);
        accept(bytes.toString());epoch.state='COMPLETED';return report;
    }
    const call=await prepareCall(w,run,epoch,'attestation',reports,{attestation:true,signal,assertCurrent});
    const response={...candidate,coverage:[marker('reconciliation',receipt),...candidate.coverage]};
    const prompt=`${w.reviewPrompt(run,run.testGate.snapshot)}\nFINAL CHECKPOINT RECONCILIATION. Prior contexts inspected the actual source. You are reconciling validated public reports, not re-reading that source. Independently check cross-part interactions, source AND metadata coverage, all findings, limitations, acceptance and bug checks. CHECKED prose is summarized, never independent evidence of source understanding. Do not merely collect APPROVED strings. If safe source context is missing, return supplementalPaths and scopeComplete:false; this blocks approval and requires a new source-bound package. Preserve every prior issue and conservative verification exactly. Return new concerns in issues; they block approval and remain in the response artifact pending explicit new review. Return the supplied compact candidate with the exact domain-separated coverage transport string only if justified. Use existing canonical fields only; this marker is metadata, not source coverage. Acceptance releases the unchanged digest-bound full aggregate, including original coverage/check evidence; it cannot mutate bugs or discard observations. No source edits or developer permissions.\n${call.prefix}\nRECONCILIATION_REQUIRED ${JSON.stringify({receipt,report:response})}`;
    // Reserve room for the entire required canonical response as well as the
    // prompt. Findings that cannot fit fail closed before a provider invocation.
    const responseChars=JSON.stringify(response).length;
    if(prompt.length+responseChars+1000>run.config.reviewMaterials.maxPromptChars)throw Error('REVIEW_CONTEXT_PROMPT_LIMIT: Reconciliation prompt plus required output and correction reserve exceed the declared bound; no complete review or approval. Explicit bounded scope reconciliation is required.');
    epoch.reconciliationSize={promptChars:prompt.length,responseChars,totalChars:prompt.length+responseChars,limit:run.config.reviewMaterials.maxPromptChars};
    epoch.attestation=await maintenanceCall(w,run,epoch,call.context,'reconciliation',prompt,accept,assertCurrent,signal);
    epoch.state='COMPLETED';w.save(run,'review_context_reconciled');return report;
}
module.exports={VERSION,MAX_RESTARTS,options,binding,sessionFile,native,open,assertBinding,prepareCall,completeCall,validateCached,reconcile,normalizeCoverage,digest};

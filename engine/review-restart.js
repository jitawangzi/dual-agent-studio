'use strict';
const fs=require('fs');
const {hash,now}=require('./run-store');
const M=require('./review-materials');
const C=require('./review-contexts');
const {remainingBudget}=require('./execution-budget');
function stopped(run){
    if(run.activePid){
        let alive=true;
        try{process.kill(run.activePid,0);}catch(e){if(e.code==='ESRCH')alive=false;else throw Error('REVIEW_RESTART_PROCESS_UNVERIFIABLE');}
        if(alive)throw Error('PREVIOUS_PROCESS_STILL_RUNNING');
    }
    if(run.callLedger?.attempts.some(a=>a.status==='RUNNING'))throw Error('REVIEW_RESTART_UNSETTLED_CALL: Recover interrupted ledger before restarting.');
}
async function restart(w,id,input={}) {
    if(w.active||w.store.guard.isBusy())throw Error('WORKFLOW_BUSY');
    const lease=w.store.guard.acquire({kind:'run',id,operation:'restart-review'});
    const controller=new AbortController(),reservation={id,controller,lease,promise:null};w.active=reservation;
    let run;
    reservation.promise=(async()=>{
        await lease;
        run=w.store.read('runs',id);const originalState=hash(JSON.stringify(run));stopped(run);
        if(run.status!=='FAILED'||run.phase!=='REVIEW'||run.config.reviewProvider!=='antigravity'||run.config.autoCommit||run.pendingReviewDecision)throw Error('REVIEW_RESTART_UNSAFE_STATE: Only failed read-only AGY REVIEW operations qualify.');
        if(/AGY_CONVERSATION_ID_MISMATCH|AGY_SESSION_|INVALID_AGY_CONVERSATION|INVALID_AGY_REVIEW_SCHEMA|REVIEW_CONTEXT_ID_|REVIEW_CONTEXT_BINDING_CHANGED/.test(run.error||''))throw Error('REVIEW_RESTART_UNSAFE_FAILURE: Native identity/schema/configuration errors require investigation, not context replacement.');
        if(run.round>run.maxRounds||(run.reviewRestarts||0)>=C.MAX_RESTARTS)throw Error('REVIEW_RESTART_LIMIT');
        if(input.expectedEpochId!==(run.reviewEpoch?.id||'legacy')||input.expectedMaterialId!==run.reviewMaterials?.id||input.expectedGateDigest!==run.testGate?.evidenceDigest)throw Error('REVIEW_RESTART_CONFLICT');
        if(input.provider!==run.config.reviewProvider||input.model!==run.config.reviewModel||input.reasoningEffort!==run.config.reviewReasoningEffort)throw Error('REVIEW_RESTART_IDENTITY_MISMATCH');
        const opt=C.options({maxParts:input.maxParts});
        if(!Number.isInteger(input.maxCalls)||input.maxCalls<1||input.maxCalls>512||!Number.isInteger(input.maxActiveSeconds)||input.maxActiveSeconds<1||input.maxActiveSeconds>86400)throw Error('REVIEW_RESTART_INVALID_ALLOWANCE');
        if(remainingBudget(run).exhausted)throw Error('BUDGET_EXHAUSTED: Whole-review restart preserves the overall run budget.');
        const snapshot=await w.snapshot(run.workspaceRoot,controller.signal);
        if(!w.reusableGate(run,snapshot)||!M.gateMatches(run.testGate,await M.manifest(run.workspaceRoot,controller.signal,run.config.reviewMaterials?.paths)))throw Error('REVIEW_RESTART_GATE_OR_SOURCE_CHANGED');
        const oldVersion=run.reviewEpoch?.version;
        const protocolMigration=oldVersion!==undefined&&oldVersion!==C.VERSION;
        if(protocolMigration&&(oldVersion!==2||input.expectedProtocolVersion!==2))throw Error('REVIEW_RESTART_PROTOCOL_VERSION_REQUIRED: Explicit expectedProtocolVersion:2 required to discard every VERSION2 partial receipt.');
        if(run.reviewEpoch&&run.reviewEpoch.binding!==C.binding(run,false,protocolMigration?2:C.VERSION))throw Error('REVIEW_RESTART_BINDING_CHANGED');
        // Production packer must reproduce the complete original artifact exactly.
        const material=await w.prepareReviewMaterials(run,snapshot,controller.signal,()=>w.reviewPrompt(run,snapshot),undefined,true);
        if(!run.reviewEpoch){
            const expected=hash(JSON.stringify({id:material.manifest.id,round:run.round,phase:run.phase,
                session:run.reviewSessionId,provider:run.config.reviewProvider,model:run.config.reviewModel,effort:run.config.reviewReasoningEffort,
                schemaPolicy:require('./agy-review-output.js').reviewOutput('review').policy}));
            if(run.materialReviewProgress?.identity!==expected)throw Error('REVIEW_RESTART_LEGACY_BINDING_CHANGED: Original provider/model/effort/schema/material identity must still match.');
        }
        const groups=Math.ceil(material.parts.length/opt.maxParts);
        if(input.maxCalls<material.parts.length+(groups>1?groups:0))throw Error('REVIEW_RESTART_INSUFFICIENT_ALLOWANCE');
        if(controller.signal.aborted)throw Error('RUN_CANCELLED');
        stopped(run);
        // Compare-and-swap after asynchronous validation, while holding the runtime lease.
        if(hash(JSON.stringify(w.store.read('runs',id)))!==originalState)throw Error('REVIEW_RESTART_CONFLICT');
        const epoch=run.reviewEpoch||null;
        if(epoch)for(const context of epoch.contexts){
            const file=C.sessionFile(w,run,context.sessionId);
            if(fs.existsSync(file)){
                const saved=JSON.parse(fs.readFileSync(file,'utf8'));
                // Identity capture from an ERROR is retained only as a forbidden
                // future identity, never as successful coverage or an answer.
                context.capturedNativeId=saved.id;
            }
        }
        let legacyNativeId=null;
        if(!epoch){
            const file=C.sessionFile(w,run,run.reviewSessionId);
            if(fs.existsSync(file)){
                const saved=JSON.parse(fs.readFileSync(file,'utf8'));
                if(typeof saved.id!=='string')throw Error('REVIEW_RESTART_LEGACY_ID_INVALID');
                legacyNativeId=saved.id;
            }
        }
        run.reviewEpochHistory||=[];
        run.reviewEpochHistory.push({epoch,legacyNativeId,progress:run.materialReviewProgress||null,recovery:run.reviewOutputRecovery||[],failure:{status:run.status,error:run.error},reason:'EXPLICIT_WHOLE_REVIEW_RESTART',...(protocolMigration?{protocolMigration:{from:oldVersion,to:C.VERSION,partialEvidenceAdopted:false}}:{}),at:now(),allowance:{maxCalls:input.maxCalls,maxActiveSeconds:input.maxActiveSeconds}});
        run.reviewRestarts=(run.reviewRestarts||0)+1;
        run.config.reviewContexts=opt;run.materialReviewProgress=null;
        run.reviewEpoch=null;
        const next=C.open({store:w.store,save:()=>{}},run,material,false);
        next.maxCalls=input.maxCalls;next.deadlineUnixMs=Date.now()+input.maxActiveSeconds*1000;next.restartOrdinal=run.reviewRestarts;
        run.continuation=null;run.status='RUNNING';run.error='';run.activePid=null;
        // Old calls, failures, artifacts, IDs, correction deadlines, budgets and time remain.
        w.save(run,'review_epoch_restarted',{epochId:next.id,supersededEpochId:epoch?.id||'legacy'});
    })();
    try{await reservation.promise;}finally{lease.release();if(w.active===reservation)w.active=null;}
    return w.launch(run);
}
module.exports={restart};

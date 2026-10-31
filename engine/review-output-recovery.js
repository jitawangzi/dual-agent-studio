'use strict';
// Only post-output JSON/schema/receipt failures may request another response.
// No transport failure, source/evidence mismatch or unverified closure is eligible.
const FORMAT_CODES=new Set(['INVALID_AGENT_JSON','MATERIAL_PART_COVERAGE_MISSING','INVALID_REVIEW_SCHEMA','INVALID_REVIEW','REVIEW_COVERAGE_MISSING','INVALID_COVERAGE_DETAILS','DUPLICATE_COVERAGE_TARGET','CONTRADICTORY_COVERAGE','INVALID_SEVERITY','INVALID_TARGETED_REVIEW','INCOMPLETE_TARGETED_REVIEW','PLAN_ACCEPTANCE_MISSING','INCOMPLETE_ACCEPTANCE_CHECKS','INVALID_ACCEPTANCE_CHECK','CONTRADICTORY_ACCEPTANCE_RESULT']);
function correctionLimit(value=1){
    if(!Number.isInteger(value)||value<0||value>2)throw Error('INVALID_REVIEW_CORRECTION_LIMIT: Expected 0, 1 or 2');
    return value;
}
function isOutputFormatError(error){
    const code=String(error?.message||'').split(':')[0];
    return FORMAT_CODES.has(code)||(code==='MISSING_SOURCE_END_LINE'&&!!error.sourceEvidenceFloor);
}
function sourceEvidenceFloor(report){
    // Summary/check prose may be rechecked honestly. Preserve concerns and
    // conservative outcomes, rather than requiring an inaccurate summary echo.
    return {
        issues:(report.issues||[]).map(({id,file,problem,severity})=>({id,file,problem,severity})),
        verifications:(report.verifications||[]).map(({id,result})=>({id,result})),
        acceptanceChecks:(report.acceptanceChecks||[]).map(({id,result})=>({id,result})),
        missingSources:['issues','verifications','acceptanceChecks'].flatMap(field=>(report[field]||[]).flatMap(item=>(item.evidenceRefs||[])
            .filter(ref=>ref.kind==='SOURCE'&&!Object.hasOwn(ref,'endLine'))
            .map(ref=>({field,id:item.id,file:item.file,problem:item.problem,sourceFile:ref.file,startLine:ref.startLine})))),
        gaps:(report.coverageDetails||[]).filter(x=>x.status!=='CHECKED'),
        supplementalPaths:report.supplementalPaths||[],
        verdict:report.verdict,scopeComplete:report.scopeComplete,acceptanceComplete:report.acceptanceComplete
    };
}
function assertSourceEvidenceFloor(report,floors){
    const severity=['LOW','MEDIUM','HIGH','CRITICAL'];
    const text=s=>String(s||'').trim().replace(/\\/g,'/').replace(/\s+/g,' ').toLowerCase();
    for(const floor of floors){
        const used=new Set();
        for(const old of floor.issues){
            const i=(report.issues||[]).findIndex((x,i)=>!used.has(i)&&(!old.id||x.id===old.id)&&text(x.file)===text(old.file)&&text(x.problem)===text(old.problem)&&severity.indexOf(x.severity)>=severity.indexOf(old.severity));
            if(i<0)throw Error('REVIEW_CORRECTION_CONCERN_LOST: Finding removed or weakened.');used.add(i);
        }
        for(const field of ['verifications','acceptanceChecks'])for(const old of floor[field]){
            const matches=(report[field]||[]).filter(x=>x.id===old.id);
            const positive=field==='verifications'?'RESOLVED':'PASS';
            if(matches.length!==1||(old.result!==positive&&matches[0].result!==old.result))throw Error('REVIEW_CORRECTION_CONCERN_LOST: Verification/acceptance removed or falsely resolved.');
        }
        for(const old of floor.missingSources||[]){
            const item=(report[old.field]||[]).find(x=>old.id?x.id===old.id:text(x.file)===text(old.file)&&text(x.problem)===text(old.problem));
            if(!item?.evidenceRefs?.some(ref=>ref.kind==='SOURCE'&&text(ref.file)===text(old.sourceFile)&&ref.startLine===old.startLine))throw Error('REVIEW_CORRECTION_CONCERN_LOST: Omitted SOURCE location removed or replaced instead of completing its explicit range.');
        }
        for(const gap of floor.gaps)if(!(report.coverageDetails||[]).some(x=>x.target===gap.target&&x.status===gap.status&&x.limitations===gap.limitations))throw Error('REVIEW_CORRECTION_CONCERN_LOST: Coverage limitation removed.');
        for(const item of floor.supplementalPaths)if(!(report.supplementalPaths||[]).some(x=>x.path===item.path&&x.reason===item.reason))throw Error('REVIEW_CORRECTION_CONCERN_LOST: Missing context removed.');
        if((floor.verdict==='REJECTED'&&report.verdict==='APPROVED')||(floor.verdict==='NEEDS_DECISION'&&report.verdict!=='NEEDS_DECISION')||
            (floor.scopeComplete===false&&report.scopeComplete!==false)||(floor.acceptanceComplete===false&&report.acceptanceComplete!==false))throw Error('REVIEW_CORRECTION_CONCERN_LOST: Conservative outcome promoted.');
    }
}
function correctionPrompt(prompt,error,receipt){
    return prompt+'\nREVIEW_OUTPUT_CORRECTION\nYour preceding response was rejected by strict validation: '+String(error.message).slice(0,300)+
        '\nContinue in this SAME native conversation. Return a NEW complete JSON response for ONLY this original material part. Recheck every required schema field and the original source/test evidence. Preserve every honest finding, unresolved/disputed verification, failed/blocked acceptance and coverage limitation; never drop or falsely resolve them to force approval. SOURCE references require a real explicit integer endLine >= startLine, checked against the supplied source; never invent or autofill a range. Recheck summary prose honestly; do not echo inaccurate claims. Never infer approval from this correction request. No edits or test execution. Do not rename/alias fields or submit a partial patch. Required materialPart receipt: '+JSON.stringify(receipt)+'. Use materialPart.coverage exactly as specified; chunkHashes is not coverage. The active phase is SOURCE: earlier CHECKPOINT_ACK instructions and candidate reports are superseded. All original source-review instructions and evidence floors still apply. Return actual source coverage, never a checkpoint marker.\n';
}
module.exports={correctionLimit,isOutputFormatError,correctionPrompt,sourceEvidenceFloor,assertSourceEvidenceFloor};

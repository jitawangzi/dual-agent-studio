'use strict';
// Only post-output JSON/schema/receipt failures may request another response.
// No transport failure, source/evidence mismatch or unverified closure is eligible.
const FORMAT_CODES=new Set(['INVALID_AGENT_JSON','MATERIAL_PART_COVERAGE_MISSING','INVALID_REVIEW_SCHEMA','INVALID_REVIEW','REVIEW_COVERAGE_MISSING','INVALID_COVERAGE_DETAILS','DUPLICATE_COVERAGE_TARGET','CONTRADICTORY_COVERAGE','INVALID_SEVERITY','INVALID_TARGETED_REVIEW','INCOMPLETE_TARGETED_REVIEW','PLAN_ACCEPTANCE_MISSING','INCOMPLETE_ACCEPTANCE_CHECKS','INVALID_ACCEPTANCE_CHECK','CONTRADICTORY_ACCEPTANCE_RESULT']);
function correctionLimit(value=1){
    if(!Number.isInteger(value)||value<0||value>2)throw Error('INVALID_REVIEW_CORRECTION_LIMIT: Expected 0, 1 or 2');
    return value;
}
function isOutputFormatError(error){return FORMAT_CODES.has(String(error?.message||'').split(':')[0]);}
function correctionPrompt(prompt,error,receipt){
    return prompt+'\nREVIEW_OUTPUT_CORRECTION\nYour preceding response was rejected by strict validation: '+String(error.message).slice(0,300)+
        '\nContinue in this SAME native conversation. Return a NEW complete JSON response for ONLY this original material part. Recheck every required schema field and the original source/test evidence. Preserve honest findings and completeness; never infer approval from this correction request. No edits or test execution. Do not rename/alias fields or submit a partial patch. Required materialPart receipt: '+JSON.stringify(receipt)+'. Use materialPart.coverage exactly as specified; chunkHashes is not coverage. All original review instructions still apply.\n';
}
module.exports={correctionLimit,isOutputFormatError,correctionPrompt};

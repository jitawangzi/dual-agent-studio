'use strict';
// Public prompt semantics are part of material/epoch identity, never a budget reset.
const VERSION=1;
function assertSourceReport(report){
    if(Array.isArray(report.coverage)&&report.coverage.some(s=>typeof s==='string'&&s.startsWith('STUDIO_REVIEW_CONTEXT_')))
        throw Error('MATERIAL_PART_COVERAGE_MISSING');
}
function sourceRequest(prompt,receipt){
    return 'STUDIO_REVIEW_PHASE SOURCE\nThis current SOURCE request supersedes every earlier CHECKPOINT_ACK receipt-only instruction and candidate report. Those instructions applied only to their checkpoint request. Independently review the actual supplied source and metadata, retaining all findings, evidence requirements and limitations. A checkpoint acknowledgement is not a source report.\n'+prompt+
        '\nACTIVE_SOURCE_REPORT_REQUIRED '+JSON.stringify(receipt)+'\nReturn a new complete canonical source-review JSON report with this exact materialPart, actual source coverage and honest completeness. Do not return CHECKPOINT_ACK or a STUDIO_REVIEW_CONTEXT checkpoint marker. No edits or test execution.\n';
}
module.exports={VERSION,sourceRequest,assertSourceReport};

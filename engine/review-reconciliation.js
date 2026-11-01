'use strict';
// Bounded public-report transport into ONE native reconciliation conversation.
// Pages are not child approvals and cannot replace any original observation.
const {hash}=require('./run-store');
const MAX_PAGE_CHARS=72000,MAX_PAGES=16,MAX_JUDGMENT_CHARS=2000;
function plan(reports,entries,binding,baseChars,maxPromptChars) {
    if(reports.length!==entries.length||!reports.length||new Set(entries.map(e=>e.id)).size!==entries.length)
        throw Error('REVIEW_CONTEXT_RECEIPTS_INCOMPLETE');
    // Budget includes framing, receipt, correction and response, measured again
    // on the exact actual prompt before every invocation.
    const limit=Math.min(MAX_PAGE_CHARS,maxPromptChars-baseChars-10000);
    const pages=[];let rows=[];
    const data=rows=>({version:1,binding,columns:['partId','artifact','artifactSHA256','publicReport'],reports:rows});
    const chars=rows=>JSON.stringify(data(rows)).length;
    for(let i=0;i<reports.length;i++){
        const e=entries[i],row=[e.id,e.artifact,e.digest,reports[i]];
        if(chars([row])>limit)throw Error('REVIEW_CONTEXT_ATOMIC_OBLIGATION_TOO_LARGE: One complete public report cannot fit the declared reconciliation envelope; no facts dropped.');
        if(rows.length&&chars([...rows,row])>limit){pages.push(data(rows));rows=[];}
        rows.push(row);
    }
    if(rows.length)pages.push(data(rows));
    if(pages.length>MAX_PAGES)throw Error('REVIEW_CONTEXT_PARTITION_LIMIT: Complete public reports require more than 16 pages in one bounded native reconciliation.');
    return pages.map((data,i)=>{const bytes=JSON.stringify(data);return {ordinal:i+1,partIds:data.reports.map(r=>r[0]),digest:hash(bytes),chars:bytes.length,bytes};});
}
function exactCoverage(pages,entries){
    const ids=pages.flatMap(p=>p.partIds);
    if(JSON.stringify(ids)!==JSON.stringify(entries.map(e=>e.id))||new Set(ids).size!==ids.length)
        throw Error('REVIEW_CONTEXT_PARTITION_COVERAGE_INVALID');
}
// Worst case: one page per source report, capped independently. This allowance
// is fixed when opening a NEW epoch; resume never replenishes it.
function maxCalls(parts,groups,corrections){
    return (parts+(groups>1?groups-1:0)+(groups>1?Math.min(parts,MAX_PAGES)+1:0))*(1+corrections);
}
module.exports={plan,exactCoverage,maxCalls,MAX_PAGE_CHARS,MAX_PAGES,MAX_JUDGMENT_CHARS};

'use strict';
const {PHASES}=require('./cli-diagnostics');
const { isAgyProvider } = require('./agy-providers');
// API/SSE projection is an allowlist, never a native transcript. Its timestamps
// are observations, not proof of hidden model work or billable usage.
function update(run,attemptId,value,at=Date.now()) {
    const attempt=run.callLedger?.attempts.at(-1);
    if(attempt?.id!==attemptId||attempt.status!=='RUNNING'||value?.attemptId!==attemptId||!Number.isSafeInteger(value.sequence)||value.sequence<0||!PHASES.has(value.phase))return false;
    const prior=run.reviewActivity;
    if(prior?.attemptId===attemptId&&(value.sequence<prior.sequence||value.sequence===prior.sequence&&value.status==='RUNNING'))return false;
    const date=v=>typeof v==='string'&&Number.isFinite(Date.parse(v))&&Date.parse(v)<=at+1000?new Date(Date.parse(v)).toISOString():null;
    const next={version:1,attemptId,sequence:value.sequence,phase:value.phase,
        provider:(attempt.provider==='codex'||isAgyProvider(attempt.provider))?attempt.provider:'UNKNOWN',
        role:['dev','review'].includes(attempt.role)?attempt.role:'UNKNOWN',
        status:['RUNNING','COMPLETED','FAILED'].includes(value.status)?value.status:'UNKNOWN',
        startedAt:date(value.startedAt),lastProgressAt:date(value.lastProgressAt),lastTransportAt:date(value.lastTransportAt),finishedAt:date(value.finishedAt),
        terminalReceived:value.terminalReceived===true,processExited:value.processExited===true,stdoutEof:value.stdoutEof===true,stderrEof:value.stderrEof===true,cleanupComplete:value.cleanupComplete===true};
    if(prior?.attemptId===attemptId&&prior.lastProgressAt&&(!next.lastProgressAt||next.lastProgressAt<prior.lastProgressAt))next.lastProgressAt=prior.lastProgressAt;
    run.reviewActivity=next;return true;
}
function interrupted(run) {
    if(run.reviewActivity?.status==='RUNNING')run.reviewActivity={...run.reviewActivity,status:'INTERRUPTED',phase:'UNKNOWN'};
}
module.exports={update,interrupted};

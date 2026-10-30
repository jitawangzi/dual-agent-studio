'use strict';
// Called only on errors or structured failure events. Successful model/source
// content is not a provider signal, even when it quotes quota/error text.
const ERROR_CODES = Object.fromEntries(['AUTH_REQUIRED','PERMISSION_DENIED','MODEL_UNAVAILABLE','RATE_LIMIT','QUOTA_EXHAUSTED','TIMEOUT','CANCELLED','SOURCE_CHANGED','CONFIG_CHANGED','BUDGET_EXHAUSTED','PROVIDER_STARTUP','NATIVE_EXECUTION','NATIVE_BINDING','TOOL_FAILURE','OUTPUT_FORMAT','TEST_GATE_FAILURE','INVALID_ARGUMENT','CLI_UPGRADE_REQUIRED','UNKNOWN'].map(c=>[c,c]));
function classifyProviderError(error) {
    const empty = {code:ERROR_CODES.UNKNOWN,retryable:false,retryAfterSeconds:null,message:''};
    if (!error) return empty;
    let message;
    if (error instanceof Error || typeof error==='string') message=typeof error==='string'?error:[error.code,error.statusCode,error.message].filter(Boolean).join(' ');
    else {
        // Explicit protocol failures only; never inspect arbitrary response/item text.
        const failure=error.type==='error'||error.type==='turn.failed'||error.event==='error'||
            ['ERROR','FAILED'].includes(error.status)||['ERROR','FAILED'].includes(error.result?.status)||
            (Number.isInteger(error.statusCode)&&error.statusCode>=400);
        if(!failure)return empty;
        const detail=error.error||error.result?.error;
        message=[error.code,error.message,typeof detail==='string'?detail:detail?.message,detail?.code,error.statusCode,error.result?.response].filter(Boolean).join(' ');
    }
    message=message.trim();
    const result=(code,retryable=false,retryAfterSeconds=null)=>({code,retryable,retryAfterSeconds,message:message.slice(0,1000)});
    // Explicit Studio boundaries take priority over text describing the problem.
    if(/RUN_CANCELLED|EXECUTION_CANCELLED/.test(message))return result('CANCELLED');
    if(/SOURCE_CHANGED/.test(message))return result('SOURCE_CHANGED');
    if(/REVIEW_CONFIG_CHANGED/.test(message))return result('CONFIG_CHANGED');
    if(/BUDGET_EXHAUSTED/.test(message))return result('BUDGET_EXHAUSTED');
    for(const label of ['AUTH_REQUIRED','QUOTA_EXHAUSTED','RATE_LIMIT','PERMISSION_DENIED'])if(new RegExp('\\b'+label+'\\b').test(message))return result(label);
    if(/PERMISSION_DENIED|automatic approval (review )?reject|permission denied|operation not permitted|approval.{0,25}(denied|reject)/i.test(message))return result('PERMISSION_DENIED');
    if(/(?:AGY|CODEX)_(?:SESSION|CONVERSATION)|INVALID_(?:AGY_CONVERSATION_ID|SESSION_CONTINUATION)/.test(message))return result('NATIVE_BINDING');
    if(/PROVIDER_SANDBOX_FAILED|PROVIDER_UNAVAILABLE|READ_ONLY_CONFIG_FAILED/.test(message))return result('PROVIDER_STARTUP');
    if(/PROVIDER_TOOL_FAILED/.test(message))return result('TOOL_FAILURE');
    if(/TEST_GATE/.test(message))return result('TEST_GATE_FAILURE');
    if(/INVALID_AGENT_JSON|MATERIAL_PART_COVERAGE_MISSING|INVALID_REVIEW|INVALID_COVERAGE|CONTRADICTORY_COVERAGE|REVIEW_COVERAGE_MISSING|REVIEW_OUTPUT_CORRECTION/.test(message))return result('OUTPUT_FORMAT');
    if(/requires a newer version|upgrade to the latest (app|CLI)/i.test(message))return result('CLI_UPGRADE_REQUIRED');
    if(/not logged in|unauthorized|authentication|invalid.api.key|sign in|auth required|api key missing|login required|token expired|credentials/i.test(message))return result('AUTH_REQUIRED');
    if(/model.*(not found|not supported|not available|does not exist)|unsupported.*(model|effort|thinking)|unknown model/i.test(message))return result('MODEL_UNAVAILABLE');
    // Quota often comes with HTTP 429, so it must precede rate-limit matching.
    if(/quota|insufficient credits|billing|credit limit|insufficient balance/i.test(message))return result('QUOTA_EXHAUSTED');
    if(/rate.limit|too many requests|\b429\b|resource exhausted.*rate/i.test(message)) {
        const header=error.headers?.['retry-after'] ?? error.retryAfter;
        const match=/(?:retry[- ]after[:=]?|try again in)\s*(\d+(?:\.\d+)?)/i.exec(message);
        const seconds=header===undefined ? Number(match?.[1]) : /^\d+(?:\.\d+)?$/.test(String(header)) ? Number(header) : Math.max(0,Math.ceil((Date.parse(header)-Date.now())/1000));
        return result('RATE_LIMIT',true,Number.isFinite(seconds)&&seconds>=0?seconds:null);
    }
    if(/timeout|timed out|EXECUTION_TIMEOUT/i.test(message))return result('TIMEOUT');
    if(/INVALID_ARGUMENT|INVALID_AGY_ARGUMENTS|invalid arguments?/i.test(message))return result('INVALID_ARGUMENT');
    if(/AGENT_EXECUTION_FAILED|INVALID_(?:CODEX|AGY)_STREAM|PROVIDER_(?:TERMINAL|FINAL)_MISSING|AGENT_OUTPUT_(?:EMPTY|MISSING)/.test(message))return result('NATIVE_EXECUTION');
    return result('UNKNOWN');
}
module.exports={ERROR_CODES,classifyProviderError};

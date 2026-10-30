'use strict';
// Separate from UI telemetry: only public native init/result fields are retained.
const fs=require('fs'),assert=require('assert/strict'),crypto=require('crypto');
const {atomicJson}=require('./run-store');
const MAX_BYTES=2*1024*1024;
function read(file){try{const b=fs.readFileSync(file);if(b.length>MAX_BYTES)throw Error();return JSON.parse(b);}catch{throw Error('PUBLIC_PROOF_INVALID');}}
function write(file,value){if(Buffer.byteLength(JSON.stringify(value))>MAX_BYTES)throw Error('PUBLIC_PROOF_BYTE_LIMIT');try{atomicJson(file,value);}catch{throw Error('PUBLIC_PROOF_PERSIST_FAILED');}}
function verify(file,{attemptId,sessionId,schema,text}){
    const p=read(file);
    try{
        assert.equal(p.version,1);assert.equal(p.attemptId,attemptId);assert.equal(p.sessionId,sessionId||'');
        assert([0,1].includes(p.initCount));assert.equal(p.terminalCount,1);assert.equal(p.nativeExitCode,0);
        assert.equal(p.nativeValidation,'PASSED');assert.equal(p.stdoutEof,true);assert.equal(p.stderrEof,true);
        assert.equal(p.identity.conversation_id,p.nativeUUID);assert(['init','step_update','result'].includes(p.identity.event));
        if(p.initCount===1)assert.equal(p.init.conversation_id,p.nativeUUID);
        // The protocol binds a stream at init. Every additional identity that
        // the terminal actually supplies must agree; never synthesize one.
        for(const id of [p.result.conversation_id,p.resultEventConversationId])if(id!==null&&id!==undefined)assert.equal(id,p.nativeUUID);
        assert.match(p.nativeUUID,/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i);
        assert.equal(p.result.status,'SUCCESS');assert.deepEqual(p.result.json_schema,schema);
        if(p.init?.json_schema!==null&&p.init?.json_schema!==undefined)assert.deepEqual(p.init.json_schema,schema);
        assert.deepEqual(p.result.structured_output,JSON.parse(text));
    }catch{throw Error('PUBLIC_PROOF_VALIDATION_FAILED');}
    p.responseSha256=crypto.createHash('sha256').update(text).digest('hex');
    p.transportValidation='PASSED';write(file,p);return p;
}
function outcome(file,status,code){const p=read(file);p.accepted=status==='ACCEPTED';p.validation=status;p.errorCode=/^[A-Z][A-Z0-9_]{2,80}$/.test(code||'')?code:null;p.finishedAt=new Date().toISOString();write(file,p);}
module.exports={MAX_BYTES,read,write,verify,outcome};

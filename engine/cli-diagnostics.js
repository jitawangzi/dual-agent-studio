'use strict';
const {atomicJson}=require('./run-store');
const KINDS=new Set(['START','INIT','STEP','TERMINAL','PROCESS_EXIT','EOF','CLEANUP','FAILURE','BRIDGE_COMPLETE','HEARTBEAT']);
const PHASES=new Set(['UNKNOWN','EXECUTING_TOOL','WAITING_SUBAGENT','WAITING_MODEL','WAITING_CLI_EXIT']);
// A bounded public journal. Native text and exception prose never enter it.
class CliDiagnostics {
    constructor({attemptId,file,onDiagnostic=()=>{},clock=Date.now}) {
        this.file=file;this.callback=onDiagnostic;this.clock=clock;this.pending='';
        this.value={version:1,attemptId,sequence:0,startedAt:new Date(clock()).toISOString(),lastProgressAt:null,
            phase:'UNKNOWN',terminalReceived:false,processExited:false,stdoutEof:false,stderrEof:false,cleanupComplete:false,status:'RUNNING',events:[]};
        this.flush();
    }
    feed(chunk) {
        this.pending+=chunk;
        for(let end;(end=this.pending.indexOf('\n'))>=0;){const line=this.pending.slice(0,end);this.pending=this.pending.slice(end+1);
            if(!line.startsWith('STUDIO_CLI_PUBLIC '))continue;
            this.accept(JSON.parse(line.slice(18)));
        }
        if(this.pending.length>65536)throw Error('PUBLIC_DIAGNOSTIC_LINE_LIMIT');
    }
    accept(raw) {
        const v=this.value;
        if(raw?.version!==1||raw.attemptId!==v.attemptId||!Number.isSafeInteger(raw.sequence)||raw.sequence<=v.sequence||
            !Number.isSafeInteger(raw.atUnixMs)||raw.atUnixMs<Date.parse(v.startedAt)-1000||raw.atUnixMs>this.clock()+1000||
            !KINDS.has(raw.kind)||!PHASES.has(raw.phase)||typeof raw.meaningful!=='boolean')return false;
        for(const k of ['terminalReceived','processExited','stdoutEof','stderrEof','cleanupComplete'])if(typeof raw[k]!=='boolean')return false;
        const event={sequence:raw.sequence,at:new Date(raw.atUnixMs).toISOString(),kind:raw.kind,phase:raw.phase,meaningful:raw.meaningful};
        if(v.lastTransportAt&&event.at<v.lastTransportAt)return false;
        const important=raw.kind!=='HEARTBEAT'&&raw.kind!=='STEP'||v.phase!==raw.phase;
        v.sequence=raw.sequence;v.phase=raw.phase;v.lastTransportAt=event.at;
        if(raw.meaningful)v.lastProgressAt=event.at;
        for(const k of ['terminalReceived','processExited','stdoutEof','stderrEof','cleanupComplete'])v[k]||=raw[k];
        v.events.push(event);if(v.events.length>128)v.events.shift();
        if(important||this.clock()-(this.lastFlush||0)>=1000){this.flush();this.callback(this.snapshot());}return true;
    }
    snapshot(){return JSON.parse(JSON.stringify(this.value));}
    flush(){if(this.file)atomicJson(this.file,this.value);this.lastFlush=this.clock();}
    finish(status,code='UNKNOWN') {
        this.value.status=status;this.value.finishedAt=new Date(this.clock()).toISOString();
        this.value.errorCode=/^[A-Z][A-Z0-9_]{2,80}$/.test(code)?code:'UNKNOWN';
        this.flush();this.callback(this.snapshot());
    }
}
module.exports={CliDiagnostics,PHASES};

'use strict';
const {atomicJson}=require('./run-store');
const KINDS=new Set(['START','INIT','STEP','TERMINAL','PROCESS_EXIT','EOF','CLEANUP','FAILURE','BRIDGE_COMPLETE','HEARTBEAT']);
const PHASES=new Set(['UNKNOWN','EXECUTING_TOOL','WAITING_SUBAGENT','WAITING_MODEL','WAITING_CLI_EXIT']);
const READER_STATES=new Set(['NOT_STARTED','UNAVAILABLE','Created','WaitingForActivation','WaitingToRun','Running','WaitingForChildrenToComplete','RanToCompletion','Canceled','Faulted']);
function runtimeSnapshot(raw){
    if(raw?.version!==1)return null;
    const integer=(v,max=Number.MAX_SAFE_INTEGER)=>Number.isSafeInteger(v)&&v>=0&&v<=max?v:null;
    const bool=v=>typeof v==='boolean'?v:null;
    const o=raw.original||{},j=raw.job||{},s=raw.stdin||{};
    const pipe=p=>({available:bool(p?.available),eof:bool(p?.eof),totalChars:integer(p?.totalChars,4194304),
        publishedChars:integer(p?.publishedChars,4194304),consumedChars:integer(p?.consumedChars,4194304),
        queuedChars:integer(p?.queuedChars,4194304),readerState:READER_STATES.has(p?.readerState)?p.readerState:'UNAVAILABLE'});
    return {version:1,original:{pid:integer(o.pid),creationUnixMs:integer(o.creationUnixMs),handleRetained:bool(o.handleRetained),hasExited:bool(o.hasExited),
        launchKind:['NATIVE','CMD_WRAPPER','POWERSHELL_WRAPPER'].includes(o.launchKind)?o.launchKind:'UNKNOWN',
        exitCode:Number.isSafeInteger(o.exitCode)?o.exitCode:null},job:{available:bool(j.available),membersComplete:bool(j.membersComplete),
        activeProcesses:integer(j.activeProcesses),totalProcesses:integer(j.totalProcesses),errorCode:integer(j.errorCode),
        members:Array.isArray(j.members)?j.members.slice(0,64).filter(m=>integer(m?.pid)!==null&&m.state==='MEMBER_AT_JOB_QUERY').map(m=>({pid:m.pid,state:'MEMBER_AT_JOB_QUERY'})):[]},
        stdout:pipe(raw.stdout),stderr:pipe(raw.stderr),stdin:{closed:bool(s.closed),writeCompleted:bool(s.writeCompleted)},
        // Current observed AGY stream has no authenticated child task lifecycle.
        // manage_task/tool prose cannot establish a child agent ID or completion.
        childAgents:{availability:'UNAVAILABLE_PUBLIC_PROTOCOL',tasks:[]}};
}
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
        if(['START','TERMINAL','PROCESS_EXIT','FAILURE'].includes(raw.kind)){
            const snapshot=runtimeSnapshot(raw.runtime);if(snapshot){
                event.runtime=snapshot;
                // Preserve the first sample of each boundary outside rolling
                // progress, so long calls cannot evict their original identity.
                v.runtimeBoundaries||={};v.runtimeBoundaries[raw.kind]??={sequence:event.sequence,at:event.at,runtime:snapshot};
            }
        }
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

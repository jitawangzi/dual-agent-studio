'use strict';
const DEFAULTS=Object.freeze({idleSeconds:900,startupGraceSeconds:120,postTerminalExitSeconds:15,maxRunSeconds:86400,autoRecover:true});
function options(value={}) {
    if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(k=>!Object.hasOwn(DEFAULTS,k)))throw Error('INVALID_REVIEW_LIVENESS');
    const result={...DEFAULTS,...value};
    for(const [key,min,max] of [['idleSeconds',1,86400],['startupGraceSeconds',0,600],['postTerminalExitSeconds',1,300],['maxRunSeconds',1,86400]]){
        if(!Number.isSafeInteger(result[key])||result[key]<min||result[key]>max)throw Error('INVALID_REVIEW_LIVENESS: '+key);
    }
    if(typeof result.autoRecover!=='boolean')throw Error('INVALID_REVIEW_LIVENESS: autoRecover');
    return result;
}
class Watchdog {
    constructor(config,startedAt,deadline){this.config=options(config);this.startedAt=startedAt;this.deadline=deadline;this.lastProgress=startedAt;this.terminalAt=null;this.sequence=-1;}
    observe(value){
        if(!Number.isSafeInteger(value?.sequence)||value.sequence<=this.sequence)return;
        this.sequence=value.sequence;
        const at=Date.parse(value.lastProgressAt);
        if(Number.isFinite(at)&&at>=this.lastProgress&&at<=this.deadline)this.lastProgress=at;
        if(value.terminalReceived&&this.terminalAt===null){
            // Terminal timestamp is controller-authored; repeated heartbeat/EOF
            // never renew the terminal exit window.
            this.terminalAt=Date.parse(value.events?.find(e=>e.kind==='TERMINAL')?.at)||this.lastProgress;
        }
    }
    reason(at){
        if(at>=this.deadline)return 'EXECUTION_TIMEOUT';
        if(this.terminalAt!==null)return at>=this.terminalAt+this.config.postTerminalExitSeconds*1000?'CLI_COMPLETION_EXIT_TIMEOUT':null;
        return at>=Math.max(this.startedAt+this.config.startupGraceSeconds*1000,this.lastProgress+this.config.idleSeconds*1000)?'CLI_IDLE_TIMEOUT':null;
    }
}
function eligible(run,signal) {
    return !signal?.aborted&&run.status==='FAILED'&&run.mode==='audit'&&run.phase==='REVIEW'&&!run.config.autoCommit&&
        run.config.reviewProvider==='antigravity'&&!!run.config.reviewContexts&&run.config.reviewLiveness?.autoRecover===true&&
        // A structured result followed by a stuck process/pipe is a transport
        // completion defect. Fresh context does not establish a changed condition
        // and must not automatically repeat an entire review after this failure.
        /^CLI_IDLE_TIMEOUT(:|$)/.test(run.error||'')&&run.lastCallCleanupVerified===true;
}
module.exports={DEFAULTS,options,Watchdog,eligible};

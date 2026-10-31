'use strict';
// Optional browser acceptance uses Node 22's built-in WebSocket and an owned
// temporary Chrome profile. No browser package/runtime dependency is installed.
const fs=require('fs'),os=require('os'),path=require('path'),assert=require('assert/strict');
const {spawnTracked,terminateProcessTree}=require('../engine/process-tree');
const {RunStore}=require('../engine/run-store'),{Workflow}=require('../engine/workflow');
const {beginAttempt,finishAttempt}=require('../engine/call-ledger');
const {update}=require('../engine/review-activity');
async function main(){
    if(typeof WebSocket!=='function')throw Error('Browser acceptance requires Node 22 built-in WebSocket');
    const chrome=process.env.STUDIO_CHROME_PATH||'C:/Program Files/Google/Chrome/Application/chrome.exe';
    if(!fs.existsSync(chrome))throw Error('Browser acceptance Chrome executable unavailable');
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'studio-liveness-ui-')),workspace=path.join(root,'project');fs.mkdirSync(workspace);fs.writeFileSync(path.join(workspace,'app.js'),'module.exports=1;\n');
    const report=path.resolve(process.env.STUDIO_LIVENESS_OUTPUT||'.studio/controller-reports/agy-liveness');fs.mkdirSync(report,{recursive:true});
    process.env.STUDIO_DATA_DIR=path.join(root,'store');
    const store=new RunStore(process.env.STUDIO_DATA_DIR),w=new Workflow(store);
    const codex=process.env.STUDIO_ACTIVITY_PROVIDER==='codex';
    const run=w.create({workspaceRoot:workspace,mode:'audit',taskPrompt:'Owned UI fixture; no real provider or test gate',verifyCommand:'node --check app.js',reviewProvider:'mock',devProvider:'mock'});
    const attemptId=beginAttempt(run,{stepId:'fixture',role:codex?'dev':'review',provider:codex?'codex':'mock'}),at=Date.now();
    update(run,attemptId,{attemptId,sequence:5,status:'FAILED',phase:'WAITING_CLI_EXIT',startedAt:new Date(at-120000).toISOString(),lastProgressAt:new Date(at-60000).toISOString(),finishedAt:new Date(at).toISOString(),terminalReceived:true,cleanupComplete:true});
    finishAttempt(run,attemptId,{status:'TIMED_OUT',errorCode:'CLI_COMPLETION_EXIT_TIMEOUT'});run.status='FAILED';run.phase='REVIEW';run.error='CLI_COMPLETION_EXIT_TIMEOUT';
    run.idleRecovery={state:'BLOCKED',cause:'CLI_COMPLETION_EXIT_TIMEOUT <img src=x onerror=alert(1)>'};store.save('runs',run);
    const {server}=require('../server');await new Promise(r=>server.listen(0,'127.0.0.1',r));const base=`http://127.0.0.1:${server.address().port}`;
    const child=spawnTracked(chrome,['--headless=new','--disable-gpu','--no-first-run','--no-default-browser-check','--remote-debugging-port=0','--user-data-dir='+path.join(root,'profile'),'about:blank'],{windowsHide:true,stdio:['ignore','pipe','pipe']});
    let socket;
    try{
        const endpoint=await new Promise((resolve,reject)=>{let text='';const timer=setTimeout(()=>reject(Error('CHROME_START_TIMEOUT')),15000);child.stderr.on('data',b=>{text+=b;const m=/DevTools listening on (ws:\/\/[^\s]+)/.exec(text);if(m){clearTimeout(timer);resolve(m[1]);}});child.on('error',reject);});
        socket=new WebSocket(endpoint);await new Promise((r,j)=>{socket.addEventListener('open',r,{once:true});socket.addEventListener('error',j,{once:true});});
        let ordinal=0;const pending=new Map();socket.addEventListener('message',e=>{const msg=JSON.parse(e.data);if(msg.id&&pending.has(msg.id)){const p=pending.get(msg.id);pending.delete(msg.id);clearTimeout(p.timer);msg.error?p.reject(Error(msg.error.message)):p.resolve(msg.result);}});
        const send=(method,params={},sessionId)=>new Promise((resolve,reject)=>{const id=++ordinal,timer=setTimeout(()=>{pending.delete(id);reject(Error('CDP_TIMEOUT '+method));},10000);pending.set(id,{resolve,reject,timer});socket.send(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})}));});
        const target=await send('Target.createTarget',{url:base});const {sessionId}=await send('Target.attachToTarget',{targetId:target.targetId,flatten:true});
        const evaluate=async expression=>{const r=await send('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true},sessionId);if(r.exceptionDetails)throw Error('BROWSER_EXCEPTION '+JSON.stringify(r.exceptionDetails));return r.result.value;};
        for(let n=0;n<100;n++){if(await evaluate("typeof renderRun==='function' && !!window.ReviewActivityUI"))break;await new Promise(r=>setTimeout(r,100));}
        const evidence=await evaluate(`(async()=>{const response=await fetch('/api/runs/${run.id}');const run=await response.json();renderRun(run);const box=document.getElementById('runActivity');return {apiStatus:response.status,activity:run.reviewActivity,text:box.textContent,childImages:box.querySelectorAll('img').length,scriptLoaded:!!window.ReviewActivityUI};})()`);
        assert.equal(evidence.apiStatus,200);assert.match(evidence.text,/等待 CLI/);assert.match(evidence.text,/60 秒/);assert.equal(evidence.childImages,0);assert(evidence.text.includes('<img'));
        if(codex)assert.match(evidence.text,/Codex.*开发/);
        const legacy=await evaluate("renderRun({...window.reviewActivityRecord,reviewActivity:null});document.getElementById('runActivity').textContent");assert.match(legacy,/历史记录无可用遥测/);
        await evaluate(`(async()=>{renderRun(await (await fetch('/api/runs/${run.id}')).json());})()`);
        const png=await send('Page.captureScreenshot',{format:'png'},sessionId);fs.writeFileSync(path.join(report,'ui-acceptance.png'),Buffer.from(png.data,'base64'));
        fs.writeFileSync(path.join(report,'ui-acceptance.json'),JSON.stringify({passed:true,fixtureOnly:true,noProviderCalled:true,base,checks:['production HTTP API','loaded cockpit renderer','Chinese wait/silence labels','historical unavailable telemetry','HTML rendered as text'],...evidence,legacy},null,2));
    }finally{
        socket?.close();await terminateProcessTree(child);server.closeAllConnections();await new Promise(r=>server.close(r));
        if(path.dirname(root)!==fs.realpathSync(os.tmpdir()))throw Error('UNSAFE_UI_FIXTURE_CLEANUP');fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});
    }
}
main().catch(e=>{console.error(e);process.exitCode=1;});

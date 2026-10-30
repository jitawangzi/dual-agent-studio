'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs');
const {createFixture}=require('./helpers/studio-fixture');
const {Workflow}=require('../engine/workflow');
const activity=require('../engine/review-activity');
const ui=require('../public/review-activity');
test('browser restoration expression parses as a standalone CDP evaluation with an awaited async IIFE',()=>{
    const source=fs.readFileSync(require('path').join(__dirname,'../scripts/review-activity-acceptance.cjs'),'utf8');
    const expression=source.split('\n').find(l=>l.includes('await evaluate(`(async()=>{renderRun'));
    assert(expression);new(require('vm').Script)(expression.slice(expression.indexOf('`')+1,expression.lastIndexOf('`')).replace('${run.id}','owned-fixture'));
    assert(!source.includes('--no-sandbox'));
});
test('actual cockpit SSE listener refreshes authoritative run state rather than rendering untrusted event bodies',()=>{
    const vm=require('vm'),path=require('path'),listeners={};
    const context=vm.createContext({window:{},document:{addEventListener:()=>{}},setInterval:()=>{},console,
        EventSource:class{addEventListener(name,callback){listeners[name]=callback;}close(){}}});
    vm.runInContext(fs.readFileSync(path.join(__dirname,'../public/app.js'),'utf8'),context);
    vm.runInContext('globalThis.refreshCount=0;refreshRuns=()=>{refreshCount++;};initSSE();',context);
    assert.equal(typeof listeners.run_update,'function');listeners.run_update({data:'private source text must never enter the DOM'});
    assert.equal(context.refreshCount,1);
});
test('attempt ordering rejects stale calls, sanitizes fields and preserves monotonic meaningful time',()=>{
    const run={callLedger:{attempts:[{id:'new',status:'RUNNING'}]}};
    const event={attemptId:'new',sequence:1,phase:'UNKNOWN',status:'RUNNING',lastProgressAt:'2026-01-01T00:00:00Z',secret:'jdbc:password'};
    assert(activity.update(run,'new',event));assert(!activity.update(run,'new',event));
    assert(!activity.update(run,'old',{...event,sequence:2,attemptId:'old'}));
    assert(activity.update(run,'new',{...event,sequence:2,lastProgressAt:'2025-01-01T00:00:00Z'}));
    assert.equal(run.reviewActivity.lastProgressAt,'2026-01-01T00:00:00.000Z');assert(!JSON.stringify(run).includes('jdbc'));
    run.callLedger.attempts[0].status='COMPLETED';assert(!activity.update(run,'new',{...event,sequence:3}));
});
test('UI distinguishes all evidence states, quiet time, completed and unavailable historical records',()=>{
    const run={status:'RUNNING',reviewActivity:{version:1,status:'RUNNING',phase:'WAITING_CLI_EXIT',lastProgressAt:'2026-01-01T00:00:00Z'}};
    assert.match(ui.describe(run,Date.parse('2026-01-01T00:01:00Z')),/60 秒.*运行中/);
    for(const [phase,label] of Object.entries({UNKNOWN:'未知',EXECUTING_TOOL:'执行工具',WAITING_MODEL:'等待模型',WAITING_SUBAGENT:'等待子代理',WAITING_CLI_EXIT:'CLI'})){
        run.reviewActivity.phase=phase;assert(ui.describe(run).includes(label));
    }
    run.status='FAILED';assert.match(ui.describe(run),/结束或中断/);assert.match(ui.describe({}),/无可用遥测/);
});
test('production Workflow persists activity and emits the existing API/SSE run_update; stop rejects late events and concurrent launch',async t=>{
    const f=createFixture(t);let entered,finish,late;const ready=new Promise(r=>entered=r),events=[];
    const w=new Workflow(f.store,{emit:(type,data)=>events.push({type,data:JSON.parse(JSON.stringify(data))}),snapshot:async()=>'source',command:async()=>({code:0,stdout:'pass',stderr:''}),agent:async(request,options)=>{
        const data={version:1,attemptId:options.attemptId,sequence:1,status:'RUNNING',phase:'UNKNOWN',startedAt:new Date().toISOString(),lastProgressAt:new Date().toISOString()};
        options.onDiagnostic(data);late=()=>options.onDiagnostic({...data,sequence:999,secret:'NEVER_PUBLIC'});entered();
        return new Promise((resolve,reject)=>{finish=resolve;options.signal.addEventListener('abort',()=>reject(Error('RUN_CANCELLED')),{once:true});});
    }});
    const run=w.create({workspaceRoot:f.workspace,mode:'audit',taskPrompt:'read only',reviewProvider:'antigravity',devProvider:'mock',verifyCommand:'node --check app.js',cleanRoundsRequired:1});
    w.launch(run);await ready;assert.throws(()=>w.launch(run),/WORKFLOW_BUSY/);
    const stored=f.store.read('runs',run.id);assert.equal(stored.reviewActivity.phase,'UNKNOWN');
    assert(events.some(e=>e.type==='run_update'&&e.data.reviewActivity?.attemptId===stored.reviewActivity.attemptId));
    await w.stop();late();finish('{}');assert.equal(f.store.read('runs',run.id).status,'STOPPED');
    assert(!JSON.stringify(f.store.read('runs',run.id)).includes('NEVER_PUBLIC'));
    assert(fs.readFileSync(f.store.file('runs',run.id,'events.jsonl'),'utf8').includes('review_activity'));
});
test('owned native fixture passes public activity through actual bridge, runner, run store and HTTP API',async t=>{
    const {contextFixture,finish}=require('./helpers/context-native-fixture');
    const f=contextFixture(t),updates=[];f.w.emit=(type,data)=>{if(type==='run_update'&&data.reviewActivity)updates.push(structuredClone(data.reviewActivity));};
    const path=require('path'),fixture=require('./fixtures/agy-public-lifecycle.json'),script=path.join(f.root,'agy.ps1');
    // Exact observed public event shapes plus duplicates, regressions and stale
    // ordinals. No private fields or tool arguments are supplied.
    const events=fixture.steps.flatMap(step=>[step,step,...(step.state!=='ACTIVE'?[{...step,state:'ACTIVE'}]:[])]);
    events.push({step_index:1,state:'DONE',step_type:'system_message'},{step_index:99,state:'UNPROVEN',step_type:'agent_response'});
    const inject=events.map(step=>`[Console]::Out.WriteLine((@{event='step_update';step_update=(@{conversation_id=$id}+('${JSON.stringify(step)}'|ConvertFrom-Json -AsHashtable))}|ConvertTo-Json -Compress))\n${step.state==='ACTIVE'?'Start-Sleep -Milliseconds 30':''}`).join('\n');
    fs.writeFileSync(script,fs.readFileSync(script,'utf8').replace('$status=if($bad',inject+'\n$status=if($bad'));
    const saved=await finish(f.w,f.w.create({...f.config,reviewMaterials:{paths:['app.js']}}));
    assert.equal(saved.status,'APPROVED',saved.error);
    assert(updates.some(a=>a.phase==='WAITING_CLI_EXIT'&&a.terminalReceived));
    assert(updates.some(a=>a.phase==='EXECUTING_TOOL'&&!a.terminalReceived));
    assert.equal(saved.reviewActivity.status,'COMPLETED');assert.equal(saved.reviewActivity.stdoutEof,true);
    const dir=path.dirname(f.store.file('runs',saved.id)),journal=JSON.parse(fs.readFileSync(path.join(dir,fs.readdirSync(dir).find(n=>n.endsWith('.diagnostic.json')))));
    const steps=journal.events.filter(e=>e.kind==='STEP');assert.equal(steps.length,fixture.steps.length);
    assert.deepEqual(steps.map(e=>e.phase),fixture.steps.map(e=>e.state==='ACTIVE'?'EXECUTING_TOOL':'UNKNOWN'));
    assert.equal(steps.at(-1).phase,'UNKNOWN');assert(steps[4].at>steps[3].at);
    const active=Date.parse(steps[3].at),done=Date.parse(steps[4].at);
    assert(done+1000>active+1000,'same-index completion moves the observable idle deadline forward');
    assert.equal(steps.length,fixture.steps.length,'duplicates/regressions/unknown states never advance the public sequence');
    const old=process.env.STUDIO_DATA_DIR;process.env.STUDIO_DATA_DIR=f.store.root;
    const {server}=require('../server');await new Promise(r=>server.listen(0,'127.0.0.1',r));
    try{
        const r=await fetch(`http://127.0.0.1:${server.address().port}/api/runs/${saved.id}`);assert.equal(r.status,200);
        const api=await r.json();assert.deepEqual(api.reviewActivity,saved.reviewActivity);
        assert.equal(api.reviewActivity.events,undefined);assert.equal(api.reviewActivity.prompt,undefined);
        // Real HTTP SSE uses the production server's own Workflow and bridge.
        const abort=new AbortController(),stream=await fetch(`http://127.0.0.1:${server.address().port}/api/events`,{signal:abort.signal});
        const frames=[];const pump=(async()=>{try{for await(const chunk of stream.body)frames.push(Buffer.from(chunk).toString());}catch(e){if(!abort.signal.aborted)throw e;}})();
        try {
            const launch=await fetch(`http://127.0.0.1:${server.address().port}/api/runs`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...f.config,reviewMaterials:{paths:['app.js']}})});
            const started=await launch.json();assert.equal(launch.status,202,JSON.stringify(started));let current;
            for(let n=0;n<150;n++){current=await(await fetch(`http://127.0.0.1:${server.address().port}/api/runs/${started.runId}`)).json();if(current.status!=='RUNNING')break;await new Promise(r=>setTimeout(r,100));}
            assert.equal(current.status,'APPROVED',current.error);
            const data=frames.join('');assert(data.includes('event: run_update'));assert(data.includes('EXECUTING_TOOL'));assert(data.includes('WAITING_CLI_EXIT'));
            assert(!data.includes('structured_output'));assert(!data.includes('tool_info'));assert(!data.includes('text_delta'));
        } finally {abort.abort();await pump;}
    }finally{server.closeAllConnections();await new Promise(r=>server.close(r));if(old===undefined)delete process.env.STUDIO_DATA_DIR;else process.env.STUDIO_DATA_DIR=old;}
});

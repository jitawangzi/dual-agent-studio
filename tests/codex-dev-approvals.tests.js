'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {createFixture}=require('./helpers/studio-fixture');
const {invokeAgent,execute}=require('../engine/process-runner');
const quote=value=>"'"+value.replace(/'/g,"''")+"'";

// All processes are owned protocol fixtures. No real Codex/AGY, protected Git
// writes or changes to the user's Codex configuration are involved.
function fixture(t){
    const f=createFixture(t),capture=path.join(f.root,'calls.jsonl'),home=path.join(f.root,'codex-home');
    fs.mkdirSync(home);
    const sop=path.join(f.root,'necessary-sop');fs.mkdirSync(sop);
    const config='[sandbox_workspace_write]\nwritable_roots = '+JSON.stringify([f.workspace,sop])+'\n';
    fs.writeFileSync(path.join(home,'config.toml'),config);
    const capability=path.join(f.root,'capability');fs.writeFileSync(capability,'supported');
    const script=`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$a=@($args);$promptText=[Console]::In.ReadToEnd()
$record=@{arguments=$a;prompt=$promptText;config=[IO.File]::ReadAllText((Join-Path $env:CODEX_HOME 'config.toml'));pid=$PID}
$help=$a -contains '--help';$inventory=$a[0] -eq 'mcp'
$resume=if($a.Count -ge 3 -and $a[1] -eq 'resume'){$a[2]}else{''}
$id=if($resume){$resume}else{[guid]::NewGuid().ToString('D')}
if($promptText -eq 'mismatch'){$id=[guid]::NewGuid().ToString('D')}
$record.id=$id;$record.resume=$resume
[IO.File]::AppendAllText(${quote(capture)},(($record|ConvertTo-Json -Depth 8 -Compress)+[char]10))
if($a[0] -eq '--version'){[Console]::Out.WriteLine('codex-cli 0.163.0');exit 0}
if($help){
    $capability=[IO.File]::ReadAllText(${quote(capability)})
    if($capability -eq 'slow'){Start-Sleep -Seconds 15}
    if($capability -eq 'failed'){[Console]::Error.WriteLine('help failed');exit 7}
    [Console]::Out.WriteLine('--json --config --output-last-message --skip-git-repo-check')
    if($capability -eq 'supported'){[Console]::Out.WriteLine('--approve-for-me')}
    exit 0
}
if($a[0] -eq 'login'){exit 0}
if($inventory){[Console]::Out.WriteLine('[{"name":"filesystem","enabled":true}]');exit 0}
if($promptText -eq 'unsupported-config'){[Console]::Error.WriteLine('unsupported approvals_reviewer auto_review');exit 2}
[Console]::Out.WriteLine((@{type='thread.started';thread_id=$id}|ConvertTo-Json -Compress))
if($promptText -eq 'native-error'){[Console]::Out.WriteLine('{"type":"error","message":"fixture native error"}')}
if($promptText -eq 'denied'){
    [Console]::Out.WriteLine('{"type":"item.completed","item":{"type":"command_execution","command":"git fixture-protected-operation","status":"failed","exit_code":1,"aggregated_output":"automatic approval review rejected: policy denied"}}')
    [Console]::Out.WriteLine('{"type":"item.completed","item":{"type":"command_execution","command":"echo later-success","status":"completed","exit_code":0,"aggregated_output":"ok"}}')
}
if($promptText -like 'large-json*'){
    # A structured tool result escapes control characters: 200 KiB of text is
    # over 1 MiB on the wire, still below the unchanged 4 MiB stream budget.
    $size=if($promptText -eq 'large-json-overflow'){800000}else{200000}
    $output=([string][char]1)*$size
    [Console]::Out.WriteLine((@{type='item.completed';item=@{type='command_execution';command='owned fixture';status='completed';exit_code=0;aggregated_output=$output}}|ConvertTo-Json -Depth 5 -Compress))
}
$answer=@{summary='Owned fake CLI only';needsDecision=$false;fixes=@()}|ConvertTo-Json -Compress
$index=[Array]::IndexOf($a,'--output-last-message')
[IO.File]::WriteAllText($a[$index+1],$answer)
[Console]::Out.WriteLine((@{type='item.completed';item=@{type='agent_message';text=$answer}}|ConvertTo-Json -Depth 5 -Compress))
[Console]::Out.WriteLine('{"type":"turn.completed"}')
if($promptText -eq 'nonzero'){[Console]::Error.WriteLine('fixture crash');exit 7}
`;
    fs.writeFileSync(path.join(f.root,'codex.ps1'),script);
    if(process.platform!=='win32')fs.writeFileSync(path.join(f.root,'codex'),'#!/bin/sh\nexec pwsh -NoProfile -File "$(dirname "$0")/codex.ps1" "$@"\n',{mode:0o755});
    const oldPath=process.env.PATH,oldHome=process.env.CODEX_HOME;
    process.env.PATH=f.root+path.delimiter+oldPath;process.env.CODEX_HOME=home;
    t.after(()=>{process.env.PATH=oldPath;if(oldHome===undefined)delete process.env.CODEX_HOME;else process.env.CODEX_HOME=oldHome;});
    const request={provider:'codex',model:'gpt-6.1-sol',reasoningEffort:'high',workspaceRoot:f.workspace,role:'dev',sessionId:crypto.randomUUID(),sessionDirectory:path.join(f.root,'sessions'),prompt:'first\n"quoted" 行'};
    const calls=()=>fs.existsSync(capture)?fs.readFileSync(capture,'utf8').trim().split('\n').map(JSON.parse):[];
    const record=req=>path.join(request.sessionDirectory,crypto.createHash('sha256').update(`${req.workspaceRoot}|codex|${req.sessionId}|${req.role}`).digest('hex').toUpperCase()+'.json');
    return {...f,request,calls,record,config,home,capability,execCalls:()=>calls().filter(c=>c.arguments[0]==='exec'&&!c.arguments.includes('--help'))};
}
const call=req=>invokeAgent(req,{timeoutMs:15000});
test('Codex structured tool result above 1 MiB preserves final response, identity and approval policy',async t=>{
    const f=fixture(t),answer=await call({...f.request,prompt:'large-json'});
    assert.equal(JSON.parse(answer).summary,'Owned fake CLI only');
    const before=fs.readFileSync(f.record(f.request));
    await call({...f.request,prompt:'large-json',requireSessionContinuation:true});
    assert.deepEqual(fs.readFileSync(f.record(f.request)),before);
    assert.equal(f.execCalls().length,2);
    for(const c of f.execCalls())assertPolicy(c,{dev:true});
    assert.equal(f.execCalls()[1].resume,JSON.parse(before).id);
});
test('Codex structured output still rejects the 4 MiB total overflow and keeps native identity',async t=>{
    const f=fixture(t);
    await assert.rejects(call({...f.request,prompt:'large-json-overflow'}),/OUTPUT_LIMIT_EXCEEDED/);
    assert.equal(f.execCalls().length,1);assertPolicy(f.execCalls()[0],{dev:true});
    assert.equal(JSON.parse(fs.readFileSync(f.record(f.request))).id,f.execCalls()[0].id);
});
function configs(args){
    const result={};
    for(let i=0;i<args.length;i++)if(args[i]==='-c'){
        const [key,...value]=args[++i].split('=');assert(!(key in result),'duplicate config '+key);result[key]=value.join('=');
    }
    return result;
}
function assertPolicy(c,{dev=false,restricted=false}={}){
    const a=c.arguments,expected={approval_policy:dev?'"on-request"':'"never"',sandbox_mode:dev?'"workspace-write"':'"read-only"',model_reasoning_effort:'"high"'};
    if(dev)expected.approvals_reviewer='"auto_review"';
    if(restricted)Object.assign(expected,{'mcp_servers.filesystem.enabled':'false','features.apps':'false','features.plugins':'false','features.in_app_browser':'false','features.skill_mcp_dependency_install':'false'});
    assert.deepEqual(configs(a),expected);
    assert.equal(a[a.indexOf('--model')+1],'gpt-6.1-sol');assert(a.includes('--json'));assert(a.includes('--skip-git-repo-check'));assert.equal(a.at(-1),'-');
    for(const flag of ['--yolo','--dangerously-bypass-approvals-and-sandbox','danger-full-access','--full-auto','--add-dir','--sandbox','-s','--profile','-p'])assert(!a.includes(flag),flag);
}

test('Codex fresh and resumed dev processes use per-command auto-review within workspace-write and preserve native UUID/configured SOP roots',async t=>{
    const f=fixture(t);await call(f.request);
    const first=f.execCalls()[0],saved=JSON.parse(fs.readFileSync(f.record(f.request),'utf8'));
    assert.match(saved.id,/^[0-9a-f-]{36}$/);assert.equal(saved.id,first.id);assert.equal(first.resume,'');assert.equal(first.prompt,f.request.prompt);
    await call({...f.request,prompt:'resume same developer',requireSessionContinuation:true});
    const second=f.execCalls()[1];assert.notEqual(first.pid,second.pid);assert.equal(second.resume,saved.id);assert.equal(second.id,saved.id);
    assert.deepEqual(second.arguments.slice(0,3),['exec','resume',saved.id]);
    for(const c of [first,second]){assertPolicy(c,{dev:true});assert.equal(c.config,f.config);}
    assert.equal(fs.readFileSync(path.join(f.home,'config.toml'),'utf8'),f.config);
    assert(!f.config.includes('.git'));assert.equal(f.calls().filter(c=>c.arguments.includes('--help')).length,2);
});

for(const role of ['review','audit','plan-investigate','plan-propose','plan-challenge','verify-finding','arbitration','health','health-probe','other','dev-audit','DEV'])test(`Codex ${role} keeps never/read-only and its existing MCP/app boundary`,async t=>{
    const f=fixture(t),restricted=['audit','verify-finding'].includes(role)||role.startsWith('plan-');
    await call({...f.request,role});await call({...f.request,role,prompt:'resumed read-only'});
    for(const c of f.execCalls()){assertPolicy(c,{restricted});assert.equal(c.config,f.config);}
    assert.equal(f.calls().filter(c=>c.arguments[0]==='mcp').length,restricted?2:0);
    assert.equal(f.calls().filter(c=>c.arguments.includes('--help')).length,0,'only dev probes auto-review capability');
});

test('Codex health diagnostics do not request developer approval privileges',async t=>{
    const f=fixture(t),r=await execute('pwsh',['-NoProfile','-File',path.join(__dirname,'../engine/agent-health.ps1'),'-Provider','codex'],{timeoutMs:15000});
    assert.equal(r.code,0,r.stderr);assert.equal(JSON.parse(r.stdout).ok,true);
    assert.deepEqual(f.calls().map(c=>c.arguments),[['--version'],['exec','--help'],['login','status']]);
    assert.equal(f.execCalls().length,0);
});

for(const capability of ['unsupported','failed'])test(`Codex dev fails closed when auto-review capability check is ${capability}`,async t=>{
    const f=fixture(t);fs.writeFileSync(f.capability,capability);
    await assert.rejects(call(f.request),/CODEX_AUTO_REVIEW_UNSUPPORTED/);
    assert.equal(f.execCalls().length,0);assert.equal(fs.existsSync(f.record(f.request)),false);
});

test('Codex dev capability probe shares the original absolute deadline and cannot launch a task after timeout',async t=>{
    const f=fixture(t);fs.writeFileSync(f.capability,'slow');
    const started=Date.now();
    await assert.rejects(invokeAgent(f.request,{timeoutMs:15000,deadlineUnixMs:started+2500}),/EXECUTION_TIMEOUT/);
    assert(Date.now()-started<7000);assert.equal(f.execCalls().length,0);assert.equal(fs.existsSync(f.record(f.request)),false);
});

for(const [prompt,error] of [['unsupported-config',/AGENT_EXECUTION_FAILED.*unsupported approvals_reviewer/s],['denied',/PROVIDER_PERMISSION_DENIED.*git fixture-protected-operation.*OPERATOR_ATTENTION/s],['native-error',/AGENT_EXECUTION_FAILED/],['nonzero',/AGENT_EXECUTION_FAILED.*fixture crash/s]])test(`Codex dev ${prompt} cannot accept successful-looking output or retry with broader permissions`,async t=>{
    const f=fixture(t);await assert.rejects(call({...f.request,prompt}),error);
    assert.equal(f.execCalls().length,1);assertPolicy(f.execCalls()[0],{dev:true});
});

test('Codex dev resume rejects a conflicting native thread without replacing the original binding',async t=>{
    const f=fixture(t);await call(f.request);const before=fs.readFileSync(f.record(f.request));
    await assert.rejects(call({...f.request,prompt:'mismatch',requireSessionContinuation:true}),/CODEX_SESSION_BINDING_MISMATCH/);
    assert.deepEqual(fs.readFileSync(f.record(f.request)),before);assert.equal(f.execCalls().length,2);
    assertPolicy(f.execCalls()[1],{dev:true});assert.equal(f.execCalls()[1].resume,JSON.parse(before).id);
});

test('Codex dev rejects an empty saved native identity before launching any CLI process',async t=>{
    const f=fixture(t);fs.mkdirSync(f.request.sessionDirectory);fs.writeFileSync(f.record(f.request),'{"id":""}');
    await assert.rejects(call({...f.request,requireSessionContinuation:true}),/CODEX_SESSION_BINDING_MISMATCH/);
    assert.equal(f.calls().length,0);assert.equal(fs.readFileSync(f.record(f.request),'utf8'),'{"id":""}');
});

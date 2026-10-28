'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {createFixture}=require('./helpers/studio-fixture');
const {execute}=require('../engine/process-runner');
const quote=value=>"'"+String(value).replace(/'/g,"''")+"'";
const library=path.join(__dirname,'../engine/orchestrator-lib.ps1');
async function runCli(f,{child,input='multiline input\n'.repeat(30000),callback='',budget=7000,deadline=0,executable=process.execPath,outerBudget=20000,observe=true}={}){
    const cli=path.join(f.root,'child.js'),script=path.join(f.root,'invoke.ps1'),output=path.join(f.root,'result.json');
    fs.writeFileSync(cli,child);fs.writeFileSync(path.join(f.root,'input.txt'),input);
    fs.writeFileSync(script,`
. ${quote(library)}
if($IsWindows){Add-Type -Path ${quote(path.join(__dirname,'../engine/cli-process-job.cs'))}}
$clock=[Diagnostics.Stopwatch]::StartNew()
$script:seen=0; $script:pending=$false; $failure=''; $result=$null
try {
    $result=Invoke-CliWithTimeout -ExecutablePath ${quote(executable)} -Arguments @(${quote(cli)}) -StdinText ([IO.File]::ReadAllText(${quote(path.join(f.root,'input.txt'))})) -TimeoutMilliseconds ${budget} -DeadlineUnixMs ${deadline} ${observe ? `-OnStdoutLine {
        param($line)
        $script:seen++
        ${callback}
    }` : ''} 6>$null
} catch { $failure=$_.Exception.Message }
[IO.File]::WriteAllText(${quote(output)},(@{failure=$failure;result=$result;seen=$script:seen;pending=$script:pending;elapsed=$clock.ElapsedMilliseconds}|ConvertTo-Json -Depth 5 -Compress))
`);
    const execution=await execute('pwsh',['-NoProfile','-File',script],{timeoutMs:outerBudget});
    assert.equal(execution.code,0,execution.stderr);
    return JSON.parse(fs.readFileSync(output,'utf8'));
}
const digest=text=>crypto.createHash('sha256').update(text).digest('hex');

test('full duplex drains many startup lines and stderr before large multiline stdin; callbacks run while input is pending',async t=>{
    const f=createFixture(t),consumed=path.join(f.root,'consumed'),callback=path.join(f.root,'callback');
    const input='unicode 行😀 and quotes "\n'.repeat(20000);
    const r=await runCli(f,{input,budget:7000,callback:`if(-not $script:pending -and -not $inputTask.IsCompleted -and -not (Test-Path -LiteralPath ${quote(consumed)})){$script:pending=$true;[IO.File]::WriteAllText(${quote(callback)},'callback')}`,child:`
const fs=require('fs'),crypto=require('crypto'),{once}=require('events');
(async()=>{
 for(let i=0;i<1500;i++){if(!process.stdout.write(i+':'+ 'x'.repeat(1024)+'\\n'))await once(process.stdout,'drain');}
 for(let i=0;i<300;i++){if(!process.stderr.write('e'.repeat(1024)+'\\n'))await once(process.stderr,'drain');}
 if(!fs.existsSync(${JSON.stringify(callback)}))throw Error('callback was not pumped');
 let chunks=[];for await(const c of process.stdin)chunks.push(c);
 const b=Buffer.concat(chunks);fs.writeFileSync(${JSON.stringify(consumed)},'complete');
 console.log(JSON.stringify({bytes:b.length,hash:crypto.createHash('sha256').update(b).digest('hex')}));
})();
`});
    assert.equal(r.failure,'',JSON.stringify({failure:r.failure,seen:r.seen,elapsed:r.elapsed}));
    assert.equal(r.result.ExitCode,0);assert.equal(r.seen,1501);assert.equal(r.pending,true);
    const last=JSON.parse(r.result.Stdout.trim().split('\n').at(-1));assert.equal(last.bytes,Buffer.byteLength(input));assert.equal(last.hash,digest(input));
    assert(r.result.Stderr.length>300000);
});

test('sustained bidirectional traffic preserves every input byte and callback line',async t=>{
    const f=createFixture(t),input='stream 行\n'.repeat(90000);
    const r=await runCli(f,{input,budget:10000,child:`
const crypto=require('crypto'),{once}=require('events');
(async()=>{let bytes=0,parts=0,h=crypto.createHash('sha256');
for await(const c of process.stdin){bytes+=c.length;h.update(c);parts++;
 for(let i=0;i<40;i++)if(!process.stdout.write(parts+':'+i+':'+ 'o'.repeat(1024)+'\\n'))await once(process.stdout,'drain');
 if(!process.stderr.write('e'.repeat(8192)))await once(process.stderr,'drain');
 await new Promise(r=>setTimeout(r,2));}
console.log(JSON.stringify({bytes,hash:h.digest('hex'),parts}));})();
`});
    assert.equal(r.failure,'');assert.equal(r.result.ExitCode,0);
    const last=JSON.parse(r.result.Stdout.trim().split('\n').at(-1));assert(last.parts>5);assert.equal(r.seen,last.parts*40+1);
    assert.equal(last.bytes,Buffer.byteLength(input));assert.equal(last.hash,digest(input));
});

function descendant(f,{exit=false}={}){
    const identities=path.join(f.root,'identities.json'),late=path.join(f.root,'late-write');
    return {identities,late,child:`
const fs=require('fs'),{spawn}=require('child_process');
const child=spawn(process.execPath,['-e',${JSON.stringify(`setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(late)},'orphan'),2500);setInterval(()=>{},1000);`)}],{stdio:['ignore','inherit','inherit'],windowsHide:true});
fs.writeFileSync(${JSON.stringify(identities)},JSON.stringify([process.pid,child.pid]));
console.log('ready');
${exit?'process.exit(0);':'setInterval(()=>{},1000);'}
`};
}
async function assertGone(f,d){
    assert(fs.existsSync(d.identities),'child started');
    for(const id of JSON.parse(fs.readFileSync(d.identities,'utf8')))assert.throws(()=>process.kill(id,0),/ESRCH/,'owned process still alive: '+id);
    await new Promise(r=>setTimeout(r,2700));assert.equal(fs.existsSync(d.late),false,'descendant performed a late write');
}

test('pending stdin respects the absolute deadline and removes original child and descendants',async t=>{
    const f=createFixture(t),d=descendant(f);
    const r=await runCli(f,{child:d.child,input:'pending\n'.repeat(200000),budget:1400});
    assert.match(r.failure,/EXECUTION_TIMEOUT/);assert(r.seen>0);assert(r.elapsed<3000,JSON.stringify(r));await assertGone(f,d);
});

test('expired absolute deadline never starts a child even with a fresh local budget',async t=>{
    const f=createFixture(t),marker=path.join(f.root,'started');
    const r=await runCli(f,{child:`require('fs').writeFileSync(${JSON.stringify(marker)},'wrong');`,budget:10000,deadline:Date.now()-1});
    assert.match(r.failure,/EXECUTION_TIMEOUT/);assert.equal(fs.existsSync(marker),false);
});

test('separate bounded stdin policy remains 30 seconds without renewing the execution deadline',async t=>{
    const f=createFixture(t);
    const r=await runCli(f,{child:`console.log('ready');setInterval(()=>{},1000);`,input:'pending\n'.repeat(200000),budget:40000,outerBudget:50000});
    assert.match(r.failure,/STDIN_TIMEOUT/);assert(r.elapsed>=30000&&r.elapsed<34000,JSON.stringify(r));
});

for(const code of [0,7])test(`early exit ${code} cannot accept partial stdin`,async t=>{
    const f=createFixture(t);
    const r=await runCli(f,{input:'unconsumed\n'.repeat(200000),child:`process.stdin.destroy();console.log('partial');setTimeout(()=>process.exit(${code}),30);`});
    assert.match(r.failure,/STDIN_WRITE_FAILED/);assert.equal(r.result,null);
});

test('callback failure while stdin is pending cleans the exact process tree',async t=>{
    const f=createFixture(t),d=descendant(f);
    const r=await runCli(f,{child:d.child,input:'pending\n'.repeat(200000),callback:"throw 'CALLBACK_MALFORMED'"});
    assert.match(r.failure,/CALLBACK_MALFORMED/);assert.equal(r.result,null);await assertGone(f,d);
});

test('callback drain continues after child exit; terminal buffered lines are delivered exactly once',async t=>{
    const f=createFixture(t),r=await runCli(f,{input:'',child:"for(let n=0;n<120;n++)console.log(n);",callback:'Start-Sleep -Milliseconds 2'});
    assert.equal(r.failure,'');assert.equal(r.result.ExitCode,0);assert.equal(r.seen,120);
    assert.deepEqual(r.result.Stdout.trim().split(/\r?\n/),Array.from({length:120},(_,n)=>String(n)));
});

test('an exited original process cannot leave descendants alive after output drain',async t=>{
    const f=createFixture(t),d=descendant(f,{exit:true});
    const r=await runCli(f,{child:d.child,input:'',budget:1400});
    assert.equal(r.failure,'');assert.equal(r.result.ExitCode,0);await assertGone(f,d);
});

test('process start failure fails cleanly before any callback',async t=>{
    const f=createFixture(t),r=await runCli(f,{child:'',executable:path.join(f.root,'does-not-exist.exe')});
    assert.match(r.failure,/does-not-exist\.exe/i);assert.equal(r.seen,0);assert.equal(r.result,null);
});


test('pending write obeys earlier caller absolute deadline rather than a new local execution budget',async t=>{
    const f=createFixture(t),d=descendant(f);
    const r=await runCli(f,{child:d.child,input:'pending\n'.repeat(200000),budget:12000,deadline:'([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()+1200)'});
    assert.match(r.failure,/EXECUTION_TIMEOUT/);assert(r.elapsed<2500,JSON.stringify(r));await assertGone(f,d);
});

test('stdout read failure tears down a child with pending stdin and its descendants',async t=>{
    const f=createFixture(t),d=descendant(f);
    const r=await runCli(f,{child:d.child,input:'pending\n'.repeat(200000),callback:'$process.StandardOutput.Dispose()'});
    assert(r.failure.length>0);assert.equal(r.result,null);await assertGone(f,d);
});


test('callback-free stdout and stderr are drained concurrently with complete stdin',async t=>{
    const f=createFixture(t),input='plain multiline\n'.repeat(30000);
    const r=await runCli(f,{input,observe:false,child:`
const {once}=require('events'),crypto=require('crypto');
(async()=>{for(let n=0;n<1200;n++){if(!process.stdout.write('o'.repeat(1024)+'\\n'))await once(process.stdout,'drain');}
let chunks=[];for await(const c of process.stdin)chunks.push(c);console.log(crypto.createHash('sha256').update(Buffer.concat(chunks)).digest('hex'));})();
`});
    assert.equal(r.failure,'');assert.equal(r.result.ExitCode,0);assert.equal(r.seen,0);assert.equal(r.result.Stdout.trim().split('\n').at(-1),digest(input));
});

'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {createFixture}=require('./helpers/studio-fixture');
const {execute}=require('../engine/process-runner');
const {CliDiagnostics}=require('../engine/cli-diagnostics');
const q=s=>"'"+s.replace(/'/g,"''")+"'";
async function fixture(t,body,{budget=6000,terminalMs=200,callback,powershell=false,eofRace=false,wrapper=false}={}) {
    const f=createFixture(t),script=path.join(f.root,'invoke.ps1'),child=path.join(f.root,powershell?'child.ps1':'child.cjs'),result=path.join(f.root,'result.json');
    const id=crypto.randomUUID();fs.writeFileSync(child,typeof body==='function'?body(f):body);
    if(typeof callback==='function')callback=callback(f);
    let readerPrelude='';
    if(eofRace){
        // Retain real OS pipes and reader tasks, but schedule stderr's EOF
        // observation between the pump's publication and completion checks.
        const reader=fs.readFileSync(path.join(__dirname,'../engine/cli-pipe-reader.cs'),'utf8').replace(/CliPipeReader/g,'RealCliPipeReader');
        const wrapper=`
namespace DualAgentStudio {
 public sealed class CliPipeReader {
  readonly RealCliPipeReader inner; readonly bool stderr; bool held; static bool stdoutReady;
  public CliPipeReader(System.IO.StreamReader r,bool lines,bool codex,System.Threading.CancellationToken token){inner=new RealCliPipeReader(r,lines,codex,token);stderr=!lines;}
  public System.Threading.Tasks.Task Completion {get{return inner.Completion;}}
  public bool HasLines {get{return inner.HasLines;}}
  public int TotalChars {get{return inner.TotalChars;}}
  public int PublishedChars {get{return inner.PublishedChars;}}
  public int ConsumedChars {get{return inner.ConsumedChars;}}
  public string Text {get{return inner.Text;}}
  public bool Eof {get{
   if(!stderr){bool done=inner.Eof;stdoutReady|=done&&!inner.HasLines;return done;}
   if(!stdoutReady)return false;
   if(!held){inner.Completion.GetAwaiter().GetResult();held=true;return false;}
   return inner.Eof;
  }}
  public bool TryReadLine(out string line){return inner.TryReadLine(out line);}
  public static void ObserveCompletion(System.Threading.Tasks.Task t){RealCliPipeReader.ObserveCompletion(t);}
  public void ReleaseWhenComplete(){inner.ReleaseWhenComplete();}
 }
}`;
        const readerFile=path.join(f.root,'scheduled-reader.cs');fs.writeFileSync(readerFile,reader+wrapper);
        readerPrelude=`Add-Type -Path ${q(readerFile)}`;
    }
    fs.writeFileSync(script,`
${readerPrelude}
. ${q(path.resolve(__dirname,'../engine/orchestrator-lib.ps1'))}
. ${q(path.resolve(__dirname,'../engine/agy-session.ps1'))}
$script:StudioCliDiagnostic=@{attemptId='${id}';sequence=0;lastProgressUnixMs=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();phase='UNKNOWN';terminalReceived=$false;processExited=$false;stdoutEof=$false;stderrEof=$false;cleanupComplete=$false;postTerminalExitMs=${terminalMs}}
$session=Initialize-AgyNativeSession -CliArguments @('--print','') -Prompt 'safe' -WorkspaceRoot ${q(f.workspace)} -Role review
$failure='';$r=$null
try {$r=Invoke-CliWithTimeout -ExecutablePath ${q(wrapper?child:powershell?'pwsh':process.execPath)} -Arguments @(${wrapper?'':(powershell?"'-NoProfile','-File',":'')+q(child)}) -StdinText '' -TimeoutMilliseconds ${budget} -OnStdoutLine ${callback||'$session.OnStdoutLine'}}catch{$failure=$_.Exception.Message}
[IO.File]::WriteAllText(${q(result)},(@{failure=$failure;result=$r}|ConvertTo-Json -Depth 8 -Compress))
`);
    const journal=new CliDiagnostics({attemptId:id,file:path.join(f.root,'journal.json')});
    const r=await execute('pwsh',['-NoProfile','-File',script],{timeoutMs:15000,onOutput:(text,stream)=>{if(stream==='stdout')journal.feed(text);}});
    assert.equal(r.code,0,r.stderr);return {f,journal,r,...JSON.parse(fs.readFileSync(result))};
}
const init=JSON.stringify({event:'init',conversation_id:'986b43b9-3e2c-45e1-af47-2b4f76ee92a4'});
const terminal=JSON.stringify({event:'result',result:{status:'SUCCESS',response:'safe'}});
test('EOF becoming visible between publication and completion cannot leave successful stderr diagnostics false',async t=>{
    const r=await fixture(t,`console.log(${JSON.stringify(init)});console.log(${JSON.stringify(terminal)});`,{eofRace:true});
    assert.equal(r.failure,'');assert.equal(r.result.ExitCode,0);
    for(const field of ['terminalReceived','processExited','stdoutEof','stderrEof','cleanupComplete'])assert.equal(r.journal.value[field],true,field);
});
test('native terminal callback may wait for independently drained shutdown pipes and normal exit',async t=>{
    const r=await fixture(t,f=>`
const fs=require('fs'),path=require('path'),{once}=require('events');
(async()=>{
 console.log(${JSON.stringify(init)});console.log(${JSON.stringify(terminal)});
 while(!fs.existsSync(${JSON.stringify(path.join(f.root,'terminal-callback'))}))await new Promise(r=>setTimeout(r,5));
 for(let n=0;n<256;n++)if(!process.stdout.write(JSON.stringify({event:'shutdown_log',text:'x'.repeat(1024)})+'\\n'))await once(process.stdout,'drain');
 for(let n=0;n<256;n++)if(!process.stderr.write('e'.repeat(1024)+'\\n'))await once(process.stderr,'drain');
 fs.writeFileSync(${JSON.stringify(path.join(f.root,'shutdown-drained'))},'normal shutdown');
})();`,{budget:8000,terminalMs:2000,callback:f=>`{
 param($line)
 $null=& $session.OnStdoutLine $line
 if($line -eq ${q(terminal)}){
  [IO.File]::WriteAllText(${q(path.join(f.root,'terminal-callback'))},'entered')
  $until=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()+2500
  while(-not (Test-Path -LiteralPath ${q(path.join(f.root,'shutdown-drained'))})){
   if([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $until){throw 'NATIVE_SHUTDOWN_PIPES_BLOCKED'}
   Start-Sleep -Milliseconds 5
  }
 }
}`});
    assert.equal(r.failure,'');assert.equal(r.result.ExitCode,0);
    assert.equal(fs.readFileSync(path.join(r.f.root,'shutdown-drained'),'utf8'),'normal shutdown');
    for(const key of ['terminalReceived','processExited','stdoutEof','stderrEof','cleanupComplete'])assert.equal(r.journal.value[key],true,key);
});
test('native terminal without process exit fails specifically and keeps public journal',async t=>{
    const r=await fixture(t,`console.log(${JSON.stringify(init)});console.log(${JSON.stringify(terminal)});setInterval(()=>{},1000);`);
    assert.match(r.failure,/CLI_COMPLETION_EXIT_TIMEOUT/);assert.equal(r.result,null);
    assert.equal(r.journal.value.terminalReceived,true);assert.equal(r.journal.value.cleanupComplete,true);
    assert.equal(r.journal.value.processExited,false);assert(r.journal.value.events.some(e=>e.kind==='FAILURE'));
    const start=r.journal.value.events.find(e=>e.kind==='START').runtime;
    const terminalSnapshot=r.journal.value.events.find(e=>e.kind==='TERMINAL').runtime;
    const failure=r.journal.value.events.find(e=>e.kind==='FAILURE').runtime;
    assert(start.original.pid>0);assert(start.original.creationUnixMs>0);assert.equal(start.original.handleRetained,true);
    assert.equal(terminalSnapshot.original.pid,start.original.pid);assert.equal(terminalSnapshot.original.creationUnixMs,start.original.creationUnixMs);
    assert.equal(failure.original.hasExited,false);assert.equal(failure.stdin.closed,true);
    assert.equal(failure.childAgents.availability,'UNAVAILABLE_PUBLIC_PROTOCOL');
    assert.equal(failure.stdout.eof,false);assert.equal(failure.stdout.queuedChars,0);
    if(process.platform==='win32'){assert.equal(failure.job.available,true);assert(failure.job.activeProcesses>=1);assert(failure.job.members.some(m=>m.pid===start.original.pid));}
});
test('partial stdout EOF is retained separately when native process stays alive with stderr open',async t=>{
    const r=await fixture(t,`
Add-Type 'using System; using System.Runtime.InteropServices; public static class FixturePipe { [DllImport("kernel32.dll")] public static extern IntPtr GetStdHandle(int n); [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h); [DllImport("libc")] public static extern int close(int fd); }'
[Console]::Out.WriteLine(${q(init)})
[Console]::Out.WriteLine(${q(terminal)})
[Console]::Out.Flush()
if($IsWindows){$null=[FixturePipe]::CloseHandle([FixturePipe]::GetStdHandle(-11))}else{$null=[FixturePipe]::close(1)}
Start-Sleep -Seconds 60
`,{powershell:true,terminalMs:500});
    assert.match(r.failure,/CLI_COMPLETION_EXIT_TIMEOUT/);assert.equal(r.journal.value.stdoutEof,true);
    assert.equal(r.journal.value.stderrEof,false);assert.equal(r.journal.value.processExited,false);assert.equal(r.journal.value.terminalReceived,true);
});

test('exited parent with child-owned pipes is distinguished before cleanup from a live parent',async t=>{
    const nativeChild=process.platform==='win32'?`
Add-Type @'
using System;using System.Text;using System.Runtime.InteropServices;
public static class InheritedPipeFixture {
 [StructLayout(LayoutKind.Sequential,CharSet=CharSet.Unicode)] struct Startup {public int cb;public string reserved,desktop,title;public int x,y,xs,ys,xc,yc,fill,flags;public short show,reservedBytes;public IntPtr reservedPtr,input,output,error;}
 [StructLayout(LayoutKind.Sequential)] struct Info {public IntPtr process,thread;public int pid,tid;}
 [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int n);
 [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
 [DllImport("kernel32.dll",SetLastError=true)] static extern bool DuplicateHandle(IntPtr s,IntPtr h,IntPtr t,out IntPtr copy,uint access,bool inherit,uint options);
 [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] static extern bool CreateProcess(string app,StringBuilder command,IntPtr pa,IntPtr ta,bool inherit,uint flags,IntPtr env,string dir,ref Startup startup,out Info info);
 [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
 public static void Start(string command){
  IntPtr owner=GetCurrentProcess(),output=IntPtr.Zero,error=IntPtr.Zero;
  if(!DuplicateHandle(owner,GetStdHandle(-11),owner,out output,0,true,2)||!DuplicateHandle(owner,GetStdHandle(-12),owner,out error,0,true,2))throw new Exception("FIXTURE_DUPLICATE_FAILED");
  try{var si=new Startup();si.cb=Marshal.SizeOf<Startup>();si.flags=256;si.output=output;si.error=error;Info info;
   if(!CreateProcess(null,new StringBuilder(command),IntPtr.Zero,IntPtr.Zero,true,0x08000000,IntPtr.Zero,null,ref si,out info))throw new Exception("FIXTURE_CREATE_FAILED");
   CloseHandle(info.thread);CloseHandle(info.process);
  }finally{CloseHandle(output);CloseHandle(error);}
 }
}
'@
[InheritedPipeFixture]::Start(${q('"'+process.execPath+'" -e "setInterval(()=>{},1000)"')})
[Console]::Out.WriteLine(${q(init)})
[Console]::Out.WriteLine(${q(terminal)})
[Console]::Out.Flush()
Start-Sleep -Milliseconds 80
[Environment]::Exit(0)
`:`
console.log(${JSON.stringify(init)});console.log(${JSON.stringify(terminal)});
require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore',1,2]});
setTimeout(()=>process.exit(0),40);
`;
    const r=await fixture(t,nativeChild,{powershell:process.platform==='win32',terminalMs:800});
    assert.match(r.failure,/CLI_COMPLETION_EXIT_TIMEOUT/);assert.equal(r.result,null);
    const boundary=r.journal.value.events.find(e=>e.kind==='FAILURE').runtime;
    assert.equal(boundary.original.hasExited,true);assert.equal(boundary.original.exitCode,0);
    assert.equal(boundary.stdout.eof,false);assert.equal(boundary.stderr.eof,false);
    assert.equal(r.journal.value.cleanupComplete,true);
    if(process.platform==='win32'){
        // Job accounting/list samples are not an atomic liveness inventory;
        // Windows may retain the exited original while its handle is retained.
        assert(boundary.job.activeProcesses>=1);assert(boundary.job.totalProcesses>=2);
        assert(boundary.job.members.some(m=>m.pid!==boundary.original.pid));assert.equal(boundary.job.membersComplete,true);
    }
});

for(const completed of [false,true])test(`owned child task completed=${completed} has real job evidence without inferring child-agent lifecycle`,async t=>{
    const r=await fixture(t,f=>`
const fs=require('fs');
const child=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(completed?'setTimeout(()=>{},80)':'setInterval(()=>{},1000)')}],{stdio:['ignore','ignore','ignore']});
const result=()=>{fs.writeFileSync(${JSON.stringify(path.join(f.root,'owned-child.json'))},JSON.stringify({pid:child.pid,exitCode:child.exitCode}));console.log(${JSON.stringify(init)});console.log(JSON.stringify({event:'step_update',child_agent_id:'public-looking-but-unverified',status:${JSON.stringify(completed?'DONE':'ACTIVE')},tool_arguments:'PRIVATE_SENTINEL'}));console.log(${JSON.stringify(terminal)});setInterval(()=>{},1000);};
${completed?"child.on('exit',result);":"setTimeout(result,80);"}
`,{terminalMs:500});
    assert.match(r.failure,/CLI_COMPLETION_EXIT_TIMEOUT/);
    const boundary=r.journal.value.events.find(e=>e.kind==='FAILURE').runtime;
    const child=JSON.parse(fs.readFileSync(path.join(r.f.root,'owned-child.json')));
    assert(child.pid>0);assert.equal(child.exitCode,completed?0:null);
    assert.equal(boundary.original.hasExited,false);assert.equal(boundary.childAgents.availability,'UNAVAILABLE_PUBLIC_PROTOCOL');
    assert(!JSON.stringify(r.journal.value).includes('PRIVATE_SENTINEL'));
    if(process.platform==='win32'){
        assert(boundary.job.activeProcesses>=1);assert(boundary.job.totalProcesses>=2);
        assert(boundary.job.members.some(m=>m.pid===boundary.original.pid));
        if(!completed)assert(boundary.job.members.some(m=>m.pid===child.pid));
    }
});

test('clean delayed exit retains natural exit0, drained pipes and the original handle identity',async t=>{
    const r=await fixture(t,`console.log(${JSON.stringify(init)});console.log(${JSON.stringify(terminal)});setTimeout(()=>{},180);`,{terminalMs:1000});
    assert.equal(r.failure,'');assert.equal(r.result.ExitCode,0);
    const exit=r.journal.value.events.find(e=>e.kind==='PROCESS_EXIT').runtime;
    assert.equal(exit.original.hasExited,true);assert.equal(exit.original.exitCode,0);
    assert.equal(r.journal.value.stdoutEof,true);assert.equal(r.journal.value.stderrEof,true);
    assert(exit.stdout.queuedChars>=0);assert.equal(exit.stdin.closed,true);
    assert.equal(exit.stdin.closed,true);
});

test('PowerShell wrapper natural nonzero exit remains nonzero in pre-cleanup evidence',async t=>{
    const r=await fixture(t,`[Console]::Out.WriteLine(${q(init)})\n[Console]::Out.WriteLine(${q(terminal)})\nexit 7`,{powershell:true,wrapper:process.platform==='win32',terminalMs:1000});
    assert.equal(r.failure,'');assert.equal(r.result.ExitCode,7);
    const exit=r.journal.value.events.find(e=>e.kind==='PROCESS_EXIT').runtime;
    assert.equal(exit.original.exitCode,7);assert.equal(exit.original.launchKind,process.platform==='win32'?'POWERSHELL_WRAPPER':'NATIVE');
});
test('intermediate finish acknowledgement is not a terminal event or approval',async t=>{
    const incident=require('./fixtures/agy-completion-incident.json');
    const r=await fixture(t,`console.log(${JSON.stringify(init)});console.log(JSON.stringify({event:'step_update',step_update:{public_tool_result:${JSON.stringify(incident.acknowledgement)}}}));setInterval(()=>{},1000);`,{budget:1000});
    assert.match(r.failure,/EXECUTION_TIMEOUT/);assert.equal(r.journal.value.terminalReceived,false);assert.equal(r.result,null);
    assert(!r.r.stdout.includes(incident.acknowledgement));assert(!r.r.stdout.includes('public_tool_result'));
});
test('partial final line and EOF are handled, with separate exit and terminal evidence',async t=>{
    const r=await fixture(t,`console.log(${JSON.stringify(init)});process.stdout.write(${JSON.stringify(terminal)});`);
    assert.equal(r.failure,'');assert.equal(r.result.ExitCode,0);
    for(const field of ['terminalReceived','processExited','stdoutEof','stderrEof','cleanupComplete'])assert.equal(r.journal.value[field],true,field);
});
for(const stream of ['stdout','stderr'])test(`${stream} flood is bounded before EOF`,async t=>{
    const r=await fixture(t,`process.${stream}.write('x'.repeat(5*1024*1024));setInterval(()=>{},1000);`);
    assert.match(r.failure,/OUTPUT_(LINE_)?LIMIT_EXCEEDED/);assert.equal(r.result,null);
});
test('non-Codex stdout retains its 1 MiB line cap below the total output ceiling',async t=>{
    const r=await fixture(t,`process.stdout.write('x'.repeat(1024*1024+1));setInterval(()=>{},1000);`);
    assert.match(r.failure,/OUTPUT_LINE_LIMIT_EXCEEDED/);assert.equal(r.result,null);
    assert.equal(r.journal.value.cleanupComplete,true);
});
test('journal drops stale/foreign events and arbitrary native fields; bounded rolling storage',()=>{
    const j=new CliDiagnostics({attemptId:'a',clock:()=>10000});
    const event={version:1,attemptId:'a',sequence:1,atUnixMs:10000,kind:'INIT',phase:'UNKNOWN',meaningful:true,terminalReceived:false,processExited:false,stdoutEof:false,stderrEof:false,cleanupComplete:false,secret:'password=secret'};
    assert(j.accept(event));assert(!j.accept(event));assert(!j.accept({...event,sequence:2,attemptId:'b'}));
    const unchanged=JSON.stringify(j.value);
    assert(!j.accept({...event,sequence:2,atUnixMs:9999,kind:'TERMINAL',runtime:{version:1,original:{pid:999}}}));
    assert.equal(JSON.stringify(j.value),unchanged);
    for(let n=2;n<1000;n++)j.accept({...event,sequence:n});
    assert.equal(j.value.events.length,128);assert(!JSON.stringify(j.value).includes('secret'));
    assert(j.accept({...event,sequence:1000,kind:'TERMINAL',runtime:{version:1,original:{pid:42,creationUnixMs:1,secret:'PRIVATE_SENTINEL'},job:{members:[{pid:42,state:'MEMBER_AT_JOB_QUERY',arguments:'PRIVATE_SENTINEL'}]},stdout:{readerState:'PRIVATE_SENTINEL'},childAgents:{tasks:[{id:'PRIVATE_SENTINEL'}]},privateReasoning:'PRIVATE_SENTINEL'}}));
    assert(!JSON.stringify(j.value).includes('PRIVATE_SENTINEL'));assert.equal(j.value.events.at(-1).runtime.original.pid,42);
    for(let n=1001;n<1200;n++)j.accept({...event,sequence:n});
    assert.equal(j.value.events.length,128);assert.equal(j.value.runtimeBoundaries.TERMINAL.runtime.original.pid,42);
});
test('explicit native quota failure keeps classification while private deltas/tool text and credentials never enter run artifacts or UI events',async t=>{
    const {contextFixture,finish}=require('./helpers/context-native-fixture');
    const f=contextFixture(t),secret='JDBC_PASSWORD_PRIVATE_FIXTURE_75421',file=path.join(f.root,'agy.ps1'),events=[];
    let source=fs.readFileSync(file,'utf8');source=source.replace("$status=if($bad",`[Console]::Out.WriteLine('{"event":"text_delta","text":"${secret}"}')\n$status=if($bad`);fs.writeFileSync(file,source);
    f.set({failPart:'part-1',error:'quota exceeded '+secret});f.w.emit=(type,data)=>events.push(JSON.stringify({type,data}));
    const saved=await finish(f.w,f.w.create({...f.config,reviewMaterials:{paths:['app.js']}}));
    assert.equal(saved.status,'FAILED');assert.equal(saved.callLedger.attempts[0].failure.code,'QUOTA_EXHAUSTED');
    assert.equal(saved.materialReviewProgress.parts.length,0);assert(!events.join('\n').includes(secret));
    for(const name of fs.readdirSync(path.dirname(f.store.file('runs',saved.id))))assert(!fs.readFileSync(f.store.file('runs',saved.id,name),'utf8').includes(secret),name);
});
test('public diagnostic callbacks fail closed without exporting arbitrary callback prose',async()=>{
    await assert.rejects(execute(process.execPath,['-e',"console.log('ready');setInterval(()=>{},1000);"],{
        timeoutMs:5000,publicDiagnostics:true,onOutput:()=>{throw Error('PRIVATE_CALLBACK_SENTINEL');}
    }),error=>{assert.equal(error.message,'PROCESS_CALLBACK_FAILED');assert.equal(error.cleanupVerified,true);return true;});
});

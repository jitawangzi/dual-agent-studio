'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict');
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {createFixture}=require('./helpers/studio-fixture');
const {execute}=require('../engine/process-runner');
const {CliDiagnostics}=require('../engine/cli-diagnostics');
const q=s=>"'"+s.replace(/'/g,"''")+"'";
async function fixture(t,body,{budget=6000,terminalMs=200,callback,powershell=false,eofRace=false}={}) {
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
try {$r=Invoke-CliWithTimeout -ExecutablePath ${q(powershell?'pwsh':process.execPath)} -Arguments @(${powershell?"'-NoProfile','-File',":''}${q(child)}) -StdinText '' -TimeoutMilliseconds ${budget} -OnStdoutLine ${callback||'$session.OnStdoutLine'}}catch{$failure=$_.Exception.Message}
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
    for(let n=2;n<1000;n++)j.accept({...event,sequence:n});
    assert.equal(j.value.events.length,128);assert(!JSON.stringify(j.value).includes('secret'));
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

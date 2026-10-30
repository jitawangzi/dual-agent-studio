'use strict';
const {test}=require('node:test'),assert=require('assert/strict'),fs=require('fs'),path=require('path');
const {contextFixture,finish}=require('./helpers/context-native-fixture');
const proof=require('../engine/agy-public-proof');
function mutate(f,fn){const p=path.join(f.root,'agy.ps1');fs.writeFileSync(p,fn(fs.readFileSync(p,'utf8')));}
function artifacts(f,run){const dir=path.dirname(f.store.file('runs',run.id));return fs.readdirSync(dir).filter(n=>n.endsWith('.public-result.json')).map(n=>({file:path.join(dir,n),value:proof.read(path.join(dir,n))}));}
test('public proof is invocation-bound, exact native schema/output matches saved response, separate from UI metadata',async t=>{
    const f=contextFixture(t),run=await finish(f.w,f.w.create({...f.config,reviewMaterials:{paths:['app.js']}}));
    assert.equal(run.status,'APPROVED',run.error);const rows=artifacts(f,run);assert(rows.length);
    for(const {file,value:p} of rows){
        assert.equal(p.accepted,true);assert.equal(p.validation,'ACCEPTED');assert.equal(p.nativeExitCode,0);assert(p.stdoutEof&&p.stderrEof);
        const a=run.callLedger.attempts.find(a=>a.id===p.attemptId);assert(a);assert.equal(p.sessionId,a.sessionId);
        const text=fs.readFileSync(path.join(path.dirname(file),a.responseArtifact),'utf8');
        assert.deepEqual(p.result.structured_output,JSON.parse(text));assert.equal(p.responseSha256,require('crypto').createHash('sha256').update(text).digest('hex'));
        assert.deepEqual(p.result.json_schema,require('../engine/agy-review-output.js').reviewOutput().schema);
        assert(!JSON.stringify(p).includes('SOURCE_FILE_DATA'));assert.equal(p.result.response,undefined);
        assert(!JSON.stringify(run.reviewActivity||{}).includes('structured_output'));
        assert.throws(()=>proof.verify(file,{attemptId:'foreign',sessionId:p.sessionId,schema:p.result.json_schema,text}),/PUBLIC_PROOF_VALIDATION_FAILED/);
        assert.throws(()=>proof.verify(file,{attemptId:p.attemptId,sessionId:p.sessionId,schema:p.result.json_schema,text:'{"spoof":true}'}),/PUBLIC_PROOF_VALIDATION_FAILED/);
    }
});
for(const mode of ['nonzero','error','missing','duplicate','schema','identity','truncated','timeout','duplicate-init','receipt','proof-bytes'])test(`real bridge retains UNACCEPTED proof on ${mode}`,async t=>{
    const f=contextFixture(t);let suffix='';
    if(mode==='receipt')f.set({badReceipt:'hash'});
    mutate(f,s=>{
        const line=s.split('\n').find(l=>l.startsWith("[Console]::Out.WriteLine((@{event='result'"));
        if(mode==='nonzero')suffix='\nexit 7\n';
        if(mode==='error')s=s.replace(line,"$status='ERROR'\n"+line);
        if(mode==='timeout')suffix='\nStart-Sleep -Seconds 60\n';
        if(mode==='missing')s=s.replace(line,'');
        if(mode==='duplicate')s=s.replace(line,line+'\n'+line);
        if(mode==='duplicate-init'){const init=s.split('\n').find(l=>l.startsWith("[Console]::Out.WriteLine((@{event='init'"));s=s.replace(init,init+'\n'+init);}
        if(mode==='schema')s=s.replace(line,"$schema=@{type='string'}\n"+line);
        if(mode==='identity')s=s.replace(line,"$id=[guid]::NewGuid().ToString('D')\n"+line);
        if(mode==='truncated')s=s.replace(line,"[Console]::Out.Write('{\"event\":\"result\",')");
        if(mode==='proof-bytes')s=s.replace(line,"$report.summary=('汉'*750000)\n"+line.replace("response=($report|ConvertTo-Json -Depth 50 -Compress)","response='withheld'"));
        return s+suffix;
    });
    const run=await finish(f.w,f.w.create({...f.config,reviewOutputCorrections:0,reviewMaterials:{paths:['app.js']},reviewLiveness:{postTerminalExitSeconds:1,autoRecover:false}}));
    assert.equal(run.status,'FAILED');const rows=artifacts(f,run);assert(rows.length);
    const p=rows.at(-1).value;assert.equal(p.accepted,false);assert.equal(p.validation,'FAILED');assert.notEqual(p.errorCode,null);
    if(mode==='nonzero'){assert.equal(p.nativeExitCode,7);assert.equal(p.result.status,'SUCCESS');}
    if(mode==='timeout'){assert.equal(p.terminalCount,1);assert.equal(p.nativeExitCode,null);assert.equal(p.result.status,'SUCCESS');}
    if(mode==='duplicate')assert.equal(p.terminalCount,2);
    if(mode==='duplicate-init')assert.equal(p.initCount,2);
    if(mode==='proof-bytes')assert.match(run.error,/PUBLIC_PROOF_PERSIST_FAILED/);
});
test('proof persistence failure prevents real native process launch and cannot approve',async t=>{
    const f=contextFixture(t),target=path.join(f.root,'directory');fs.mkdirSync(target);
    const invoke=require('../engine/process-runner').invokeAgent;
    f.w.agent=(req,options)=>invoke(req,{...options,publicProofPath:target});
    const run=await finish(f.w,f.w.create({...f.config,reviewMaterials:{paths:['app.js']}}));
    assert.equal(run.status,'FAILED');assert.equal(f.calls().length,0);assert.equal(run.materialReviewProgress.parts.length,0);
});
test('public proof byte limits, truncated proof, identity drift and persistence faults fail closed',t=>{
    const {createFixture}=require('./helpers/studio-fixture'),f=createFixture(t),p=path.join(f.root,'proof.json');
    assert.throws(()=>proof.write(p,{data:'x'.repeat(proof.MAX_BYTES)}),/PUBLIC_PROOF_BYTE_LIMIT/);
    fs.writeFileSync(p,'{"version":');assert.throws(()=>proof.read(p));
    fs.mkdirSync(path.join(f.root,'occupied'));assert.throws(()=>proof.write(path.join(f.root,'occupied'),{}),/PUBLIC_PROOF_PERSIST_FAILED/);
});

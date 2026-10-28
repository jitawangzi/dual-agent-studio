'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { createFixture } = require('./helpers/studio-fixture');
const { RunStore, hash } = require('../engine/run-store');
const { Workflow, applyReview } = require('../engine/workflow');
const { invokeAgent } = require('../engine/process-runner');
const M = require('../engine/review-materials');

const verdict = JSON.stringify({verdict:'APPROVED',summary:'Inspected actual source',scopeComplete:true,acceptanceComplete:true,coverage:['actual files'],issues:[],verifications:[]});
const dev = JSON.stringify({summary:'Implemented with tests',needsDecision:false,fixes:[]});
function write(f,file,text) { const target=path.join(f.workspace,file); fs.mkdirSync(path.dirname(target),{recursive:true}); fs.writeFileSync(target,text); }
function rows(prompt) { return prompt.split('\n').filter(s=>s.startsWith('SOURCE_FILE_DATA ')).map(s=>JSON.parse(s.slice('SOURCE_FILE_DATA '.length))); }
function git(f,...args) { return execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','core.autocrlf=false',...args],{cwd:f.workspace,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim(); }
function engine(f,extra={}) {
    return new Workflow(f.store,{command:async()=>({code:0,stdout:'PASS exact fixture evidence',stderr:''}),agent:async req=>req.role==='dev'?dev:verdict,...extra});
}
function create(e,f,extra={}) { return e.create({workspaceRoot:f.workspace,taskPrompt:'Implement the selected task',verifyCommand:'node --check app.js',devProvider:'mock',reviewProvider:'antigravity',reviewModel:'gemini-3.8-flash-high',reviewReasoningEffort:'high',maxRounds:1,cleanRoundsRequired:1,...extra}); }
async function finish(e,run) { e.launch(run); await e.active.promise; return e.store.read('runs',run.id); }
function artifact(f,run) { return JSON.parse(fs.readFileSync(f.store.file('runs',run.id,run.reviewMaterials.artifact),'utf8')); }
async function prepare(f,extra={}) {
    const source=await M.manifest(f.workspace);
    return M.prepare({workspace:f.workspace,current:source,snapshot:'test-snapshot',gate:{artifact:'gate.txt'},evidence:'exact passing evidence',basePrompt:'STRICT JSON\n',endInstructions:'STRICT JSON END',...extra});
}

test('DEV-start manifest separates pre-existing dirty work; actual changed/untracked source, tests, dependencies, fixtures and docs reach reviewer',async t=>{
    const f=createFixture(t);
    git(f,'init'); write(f,'other.js','const baseline = 1;\n'); git(f,'add','.'); git(f,'commit','-m','fixture');
    write(f,'other.js','const preExistingDirty = 9;\n');
    write(f,'preexisting-untracked.js','const untouched = true;\n');
    const original=fs.readFileSync(path.join(f.workspace,'other.js'));
    let request;
    const e=engine(f,{agent:async req=>{
        if(req.role==='dev') {
            write(f,'app.js',"const value = require('./lib/helper');\r\nmodule.exports = value;\r\n");
            write(f,'lib/helper.js','module.exports = 42;\n');
            write(f,'tests/case.test.js',"const app = require('../app');\nconst fs = require('fs');\nconst path = require('path');\nfs.readFileSync(path.join(__dirname, 'fixtures', 'case.json'));\n");
            write(f,'tests/fixtures/case.json','{"expected":42}\n');
            write(f,'docs/change.md','The behavior now returns 42.\n');
            return dev;
        }
        request=req; return verdict;
    }});
    const run=await finish(e,create(e,f)); assert.equal(run.status,'APPROVED',run.error);
    assert.equal(request.provider,'antigravity'); assert.equal(request.model,'gemini-3.8-flash-high'); assert.equal(request.reasoningEffort,'high');
    assert.notEqual(request.sessionId,run.devSessionId);
    assert(request.prompt.startsWith('Return ONLY one JSON object'));
    assert(request.prompt.endsWith('missing source/test evidence.'));
    const material=artifact(f,run), actual=rows(request.prompt);
    assert.equal(material.manifest.selectionMode,'DEV_BASELINE_CHANGES');
    assert(!material.manifest.changedFiles.includes('other.js')); assert(!material.manifest.changedFiles.includes('preexisting-untracked.js'));
    for(const file of ['app.js','lib/helper.js','tests/case.test.js','tests/fixtures/case.json','docs/change.md']) {
        const row=actual.find(r=>r.path===file); assert(row,file);
        const bytes=fs.readFileSync(path.join(f.workspace,file)); assert.equal(row.sha256,hash(bytes));
        assert.deepEqual(row.lines,bytes.toString('utf8').split(/\r\n|\n|\r/));
        assert.equal(row.startLine,1); assert.equal(row.endLine,row.lines.length);
    }
    assert.deepEqual(fs.readFileSync(path.join(f.workspace,'other.js')),original);
    const baseline=JSON.parse(fs.readFileSync(f.store.file('runs',run.id,run.materialBaseline.artifact)));
    assert.equal(baseline.entries.find(x=>x.path==='other.js').sha256,hash(original));
    assert.equal(material.manifest.binding.snapshot,run.testGate.snapshot);
    assert.equal(material.manifest.binding.evidenceDigest,run.testGate.evidenceDigest);
    assert.equal(material.manifest.binding.baselineIdentity,baseline.snapshot);
    assert.equal(request.prompt.split('PASS exact fixture evidence').length-1,1,'Exact compact evidence is supplied once, with its metadata/digest retained'); assert(material.manifest.complete);
});

test('unchanged local dependencies, related tests, Java same-package/import/static classes and resource fixtures are included',async t=>{
    const f=createFixture(t);
    write(f,'lib/helper.js','module.exports = 1;\n');
    write(f,'tests/strange.test.js',"require('../app');\n");
    write(f,'src/main/java/com/acme/Helper.java','package com.acme; public class Helper {}\n');
    write(f,'src/main/java/com/acme/Value.java','package com.acme; public class Value {}\n');
    write(f,'src/main/java/com/util/Numbers.java','package com.util; public class Numbers { public static int ONE=1; }\n');
    write(f,'src/main/java/com/acme/Service.java','package com.acme; public class Service {}\n');
    write(f,'src/test/java/com/acme/ServiceTest.java','package com.acme; import com.acme.Service; class ServiceTest { void test() { getResourceAsStream("/case.json"); } }\n');
    write(f,'src/test/resources/case.json','{"value":1}\n');
    const before=await M.manifest(f.workspace);
    write(f,'app.js',"module.exports=require('./lib/helper');\n");
    write(f,'src/main/java/com/acme/Service.java','package com.acme; import com.acme.Helper; import static com.util.Numbers.ONE; public class Service { Helper h; Value v; }\n');
    const result=await prepare(f,{before}); assert.equal(result.manifest.complete,true,JSON.stringify(result.manifest.gaps));
    const actual=rows(result.prompt).map(r=>r.path);
    for(const file of ['lib/helper.js','tests/strange.test.js','src/main/java/com/acme/Helper.java','src/main/java/com/acme/Value.java','src/main/java/com/util/Numbers.java','src/test/java/com/acme/ServiceTest.java','src/test/resources/case.json']) assert(actual.includes(file),file);
});

test('audit has explicit selection; zero DEV delta and legacy records use honest full safe source fallback, never zero-diff approval',async t=>{
    const f=createFixture(t); write(f,'extra.js','const extra=2;');
    const explicit=await prepare(f,{config:{paths:['app.js','app.js']}});
    assert.equal(explicit.manifest.selectionMode,'EXPLICIT_AUDIT'); assert.deepEqual(rows(explicit.prompt).map(r=>r.path),['app.js']);
    const before=await M.manifest(f.workspace), fallback=await prepare(f,{before});
    assert.equal(fallback.manifest.selectionMode,'NO_DEV_DELTA_FULL_SAFE_WORKSPACE_AUDIT'); assert.deepEqual(fallback.manifest.changedFiles,[]);
    assert.equal(rows(fallback.prompt).length,2);
    const all=await prepare(f); assert.equal(all.manifest.selectionMode,'FULL_SAFE_WORKSPACE_AUDIT');
});

test('selection rejects traversal, absolute/ADS/backslash/control paths and secret/runtime paths',()=>{
    for(const p of ['../a.js','/a.js','C:/a.js','a/../b.js','a\\b.js','a.js:stream','a\n.js','a./b.js','.git/config','.studio/state.json','.env','config/private-jdbc.xml','key.pem','owners/registry.json','node_modules/x.js']) assert.throws(()=>M.options({paths:[p]}),/INVALID|UNSAFE/,p);
    assert.throws(()=>M.options({maxPromptChars:150001}),/INVALID/);
    assert.throws(()=>M.options({paths:'app.js'}),/INVALID/);
    assert.throws(()=>M.options({unknown:true}),/INVALID/);
});

test('never traverses excluded directories or junctions; secret, runtime, binary and archive data are not supplied',async t=>{
    const f=createFixture(t), outside=path.join(f.root,'outside'); fs.mkdirSync(outside); fs.writeFileSync(path.join(outside,'leak.js'),'OUTSIDE_SENTINEL');
    fs.symlinkSync(outside,path.join(f.workspace,'escape'),process.platform==='win32'?'junction':'dir');
    write(f,'.studio/owner.json','RUNTIME_SENTINEL'); write(f,'.env','SECRET_SENTINEL');
    write(f,'projects.json','RECENT_WORKSPACE_SENTINEL');
    write(f,'node_modules/package/index.js','DEPENDENCY_SENTINEL'); write(f,'target/output.js','BUILD_SENTINEL');
    write(f,'config/private-jdbc.xml','PRIVATE_SENTINEL'); write(f,'owners/owner.json','OWNER_SENTINEL');
    write(f,'archive.zip','ARCHIVE_SENTINEL'); write(f,'binary.js',Buffer.from([65,0,66]));
    write(f,'credential.json','CREDENTIAL_SENTINEL'); write(f,'runtime-config.properties','password=DO_'+'NOT_DUMP_SECRET');
    const result=await prepare(f,{config:{paths:['app.js']}});
    for(const word of ['OUTSIDE_SENTINEL','RUNTIME_SENTINEL','SECRET_SENTINEL','RECENT_WORKSPACE_SENTINEL','DEPENDENCY_SENTINEL','BUILD_SENTINEL','PRIVATE_SENTINEL','OWNER_SENTINEL','ARCHIVE_SENTINEL','CREDENTIAL_SENTINEL','DO_NOT_DUMP_SECRET']) assert(!result.prompt.includes(word),word);
    assert(!result.sourceManifest.entries.some(e=>e.path.includes('node_modules/')||e.path.includes('.studio/')||e.path.includes('escape/')));
    const blocked=await prepare(f,{config:{paths:['escape/leak.js']}}); assert.equal(blocked.manifest.complete,false);
    const binary=await prepare(f,{config:{paths:['binary.js']}}); assert.equal(binary.manifest.files[0].reason,'BINARY_CONTENT');
    write(f,'innocent.json','{"password":"LONG_'+'SECRET_LITERAL_12345"}');
    const secret=await prepare(f,{config:{paths:['innocent.json']}}); assert.equal(secret.manifest.files[0].reason,'POSSIBLE_SECRET_CONTENT'); assert(!secret.prompt.includes('LONG_SECRET_LITERAL'));
});

test('whole prompt budget accounts for evidence/schema; oversized/omitted/deleted/unresolved data has explicit gaps and no fake ranges',async t=>{
    const f=createFixture(t); write(f,'huge.js','x'.repeat(70000));
    const huge=await prepare(f); assert.equal(huge.manifest.complete,false);
    assert.deepEqual(huge.manifest.files.find(f=>f.path==='huge.js').ranges,[]); assert(huge.manifest.gaps.some(g=>g.reason==='OVERSIZED_FILE'));
    const budget=await prepare(f,{config:{paths:['app.js'],maxPromptChars:20000},basePrompt:'evidence'.repeat(3000)});
    assert.equal(budget.manifest.complete,false); assert(budget.manifest.gaps.some(g=>g.reason==='WHOLE_PROMPT_BUDGET'));
    fs.unlinkSync(path.join(f.workspace,'huge.js'));
    write(f,'app.js',"require('./missing');\n"); const missing=await prepare(f); assert.equal(missing.manifest.complete,false); assert(missing.manifest.gaps.some(g=>g.reference==='./missing'));
    const before=await M.manifest(f.workspace); fs.renameSync(path.join(f.workspace,'app.js'),path.join(f.workspace,'renamed.js'));
    const deleted=await prepare(f,{before}); assert(deleted.manifest.files.some(f=>f.path==='app.js'&&f.reason==='DELETED_OR_MISSING_FILE'&&f.beforeSha256));
    assert.equal(deleted.manifest.renameCandidates[0].to,'renamed.js');
});

test('source mutation invalidates preparation and review even with an unchanged injected legacy snapshot',async t=>{
    const f=createFixture(t), current=await M.manifest(f.workspace); write(f,'app.js','mutated');
    await assert.rejects(prepare(f,{current}),/SOURCE_CHANGED_DURING_MATERIALS/);
    const e=engine(f,{snapshot:async()=>'same',agent:async req=>{ if(req.role==='review')write(f,'app.js','reviewer mutation');return req.role==='dev'?dev:verdict; }});
    const run=await finish(e,create(e,f)); assert.equal(run.status,'FAILED'); assert.match(run.error,/SOURCE_CHANGED_DURING_REVIEW/); assert.equal(run.history.length,0);
});

test('failed/tampered gate or critical missing content prevents provider approval and never repeats tests for a packaging gap',async t=>{
    const f=createFixture(t); let tests=0,reviews=0;
    const e=engine(f,{command:async()=>{tests++;return {code:0,stdout:'verified',stderr:''};},agent:async req=>{if(req.role==='dev'){write(f,'app.js',"require('./missing');");return dev;}reviews++;return verdict;}});
    const run=await finish(e,create(e,f)); assert.equal(run.status,'NEEDS_ATTENTION'); assert.match(run.error,/REVIEW_MATERIALS_INCOMPLETE/); assert.equal(tests,1); assert.equal(reviews,0);
    assert.equal(run.cleanRounds,0); assert(run.reviewMaterials.artifact); assert.equal(artifact(f,run).manifest.complete,false);
    for(const mode of ['failed','tampered']) {
        const g=createFixture(t), w=engine(g,{emit:(type,r)=>{if(type==='run_update'&&r.phase==='REVIEW'&&r.testGate){if(mode==='failed')r.testGate.status='FAIL';else fs.writeFileSync(g.store.file('runs',r.id,r.testGate.artifact),'tampered');}}});
        const saved=await finish(w,create(w,g,{mode:'audit'})); assert.equal(saved.status,'FAILED'); assert.match(saved.error,/REVIEW_MATERIAL_GATE_INVALID/);
    }
});

test('persistent artifacts resume across fresh Workflow/RunStore instances only with matching source/evidence/config identities',async t=>{
    const f=createFixture(t); let entered; const ready=new Promise(r=>{entered=r;}); let testCalls=0;
    const e=engine(f,{command:async()=>{testCalls++;return {code:0,stdout:'gate proof',stderr:''};},agent:async(req,{signal})=>{
        if(req.role==='dev')return dev;
        entered();return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(new Error('RUN_CANCELLED')),{once:true}));
    }});
    const run=create(e,f); e.launch(run); await ready; await e.stop();
    const stopped=f.store.read('runs',run.id), original=stopped.reviewMaterials;
    const store=new RunStore(f.store.root); let actual;
    const fresh=new Workflow(store,{command:async()=>{throw Error('gate must be reused');},agent:async req=>{actual=req;return verdict;}});
    fresh.recover(); fresh.resume(run.id); await fresh.active.promise;
    let saved=store.read('runs',run.id); assert.equal(saved.status,'APPROVED',saved.error); assert.equal(testCalls,1); assert.equal(saved.reviewMaterials.id,original.id); assert.equal(rows(actual.prompt)[0].path,'app.js');
    // Explicit interrupted checkpoint with changed selection regenerates a new
    // material identity, while an unchanged exact gate remains reusable.
    saved.status='INTERRUPTED'; saved.phase='REVIEW'; saved.continuationCheckpoint={version:1,phase:'REVIEW',round:saved.round}; saved.config.reviewMaterials.paths=['app.js']; store.save('runs',saved);
    fresh.resume(saved.id); await fresh.active.promise; saved=store.read('runs',saved.id);
    assert.equal(saved.status,'APPROVED',saved.error); assert.notEqual(saved.reviewMaterials.id,original.id);
});

test('real AGY bridge fake receives inline source in read-only reviewer role, Flash/high, without file-reading tools',async t=>{
    const f=createFixture(t), cli=path.join(f.root,'agy.ps1'), capture=path.join(f.root,'capture.json');
    const quote=value=>"'"+value.replace(/'/g,"''")+"'";
    fs.writeFileSync(cli,`$inputText = [Console]::In.ReadToEnd()\n$promptText = $inputText\nif ($args -contains '--input-format') { $promptText = ($inputText | ConvertFrom-Json).message.content }\n[IO.File]::WriteAllText(${quote(capture)}, (@{prompt=$promptText;arguments=@($args)} | ConvertTo-Json -Depth 6))\nif ($args -contains '--output-format') { [Console]::Out.WriteLine('{"event":"init","conversation_id":"12345678-1234-1234-1234-123456789abc"}'); [Console]::Out.WriteLine((@{event='result';result=@{status='SUCCESS';response=${quote(verdict)}}}|ConvertTo-Json -Depth 5 -Compress)) } else { [Console]::Out.WriteLine(${quote(verdict)}) }\n`);
    if(process.platform!=='win32')fs.writeFileSync(path.join(f.root,'agy'),'#!/bin/sh\nexec pwsh -NoProfile -File "$(dirname "$0")/agy.ps1" "$@"\n',{mode:0o755});
    const old=process.env.PATH; process.env.PATH=f.root+path.delimiter+old; t.after(()=>{process.env.PATH=old;});
    const e=engine(f,{agent:invokeAgent}),run=await finish(e,create(e,f,{mode:'audit'}));
    assert.equal(run.status,'APPROVED',run.error);
    const seen=JSON.parse(fs.readFileSync(capture,'utf8'));
    assert.equal(rows(seen.prompt)[0].sha256,hash(fs.readFileSync(path.join(f.workspace,'app.js'))));
    assert(seen.arguments.includes('gemini-3.8-flash-high')); assert(seen.arguments.includes('--print=')||seen.arguments.includes('--print'));
    assert.equal(seen.arguments[seen.arguments.indexOf('--mode')+1],'plan');
    assert.equal(seen.arguments[seen.arguments.indexOf('--effort')+1],'high');
    assert.equal(run.config.reviewReasoningEffort,'high');
});

test('selection retry preserves a valid gate and current round, and validates the selection before launch',async t=>{
    const f=createFixture(t); write(f,'large.js','x'.repeat(2000)); let tests=0;
    const e=engine(f,{command:async()=>{tests++;return {code:0,stdout:'real gate',stderr:''};}});
    let run=await finish(e,create(e,f,{mode:'audit',reviewMaterials:{paths:['app.js','large.js'],maxFileChars:1000}}));
    assert.equal(run.status,'NEEDS_ATTENTION'); const gate=run.testGate.artifact;
    assert.throws(()=>e.decide(run.id,{note:'unsafe',reviewMaterials:{paths:['../secret']}}),/INVALID/);
    e.decide(run.id,{note:'Supply complete safe files under the default limits',reviewMaterials:{paths:['app.js','large.js']}});
    await e.active.promise; run=f.store.read('runs',run.id);
    assert.equal(run.status,'APPROVED',run.error); assert.equal(tests,1); assert.equal(run.round,1); assert.equal(run.testGate.artifact,gate);
    assert.equal(rows(artifact(f,run).prompt).length,2);
});

test('missing material coverage is rejected before any bug closure, and malformed prefixed output is never repaired into approval',async t=>{
    const run={reviewMaterials:{complete:false,binding:{snapshot:'v1'}},bugs:[{id:'BUG-0001',status:'OPEN'}]};
    assert.throws(()=>applyReview(run,JSON.parse(verdict),'v1'),/REVIEW_MATERIALS_NOT_VALID/); assert.equal(run.bugs[0].status,'OPEN');
    const f=createFixture(t),e=engine(f,{agent:async()=> 'Here is the result:\n'+verdict});
    const saved=await finish(e,create(e,f,{mode:'audit'})); assert.equal(saved.status,'FAILED'); assert.match(saved.error,/INVALID_AGENT_JSON/); assert.equal(saved.history.length,0);
});

test('safe snapshot catches ignored-source mutation during continued REVIEW and retests before supplying new material',async t=>{
    const f=createFixture(t); git(f,'init'); write(f,'.gitignore','ignored.js\n'); git(f,'add','.'); git(f,'commit','-m','fixture');
    write(f,'ignored.js','const ignored=1;'); let entered;const ready=new Promise(r=>{entered=r;});
    const e=engine(f,{agent:async(req,{signal})=>{if(req.role==='dev')return dev;entered();return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('RUN_CANCELLED')),{once:true}));}});
    const run=create(e,f,{mode:'audit'}); e.launch(run);await ready;await e.stop();
    const original=f.store.read('runs',run.id).reviewMaterials.id; write(f,'ignored.js','const ignored=2;');
    let tests=0; const fresh=engine(f,{command:async()=>{tests++;return {code:0,stdout:'new gate',stderr:''};}});
    fresh.resume(run.id);await fresh.active.promise; const saved=f.store.read('runs',run.id);
    assert.equal(saved.status,'APPROVED',saved.error); assert.equal(tests,1); assert.notEqual(saved.reviewMaterials.id,original);
    assert(rows(artifact(f,saved).prompt).find(r=>r.path==='ignored.js').lines[0].includes('=2'));
});

test('file count, non-UTF8, dynamic dependencies and hard hash-size limits produce explicit critical gaps',async t=>{
    const f=createFixture(t); write(f,'second.js','const second=2;');
    let material=await prepare(f,{config:{maxFiles:1}});assert.equal(material.manifest.complete,true);assert.equal(material.parts.length,2);assert(material.parts.every(p=>rows(p.prompt).length===1));
    write(f,'invalid.js',Buffer.from([0xff,0xfe,0xff])); material=await prepare(f,{config:{paths:['invalid.js']}});assert.equal(material.manifest.files[0].reason,'NON_UTF8_CONTENT');
    write(f,'dynamic.js','const mod=require(selectedModule);'); material=await prepare(f,{config:{paths:['dynamic.js']}});assert(material.manifest.gaps.some(g=>g.reason==='DYNAMIC_DEPENDENCY_REQUIRES_REVIEW'));
    write(f,'enormous.js',Buffer.alloc(4*1024*1024+1,65));material=await prepare(f,{config:{paths:['enormous.js']}});assert.equal(material.manifest.files[0].reason,'HASH_SIZE_LIMIT');assert.equal(material.manifest.files[0].sha256,null);
});

test('resolver ignores quoted fixture programs/comments and follows tests through an unchanged local consumer',async t=>{
    const f=createFixture(t);
    write(f,'lib/value.js','module.exports=1;'); write(f,'app.js',"module.exports=require('./lib/value');");
    write(f,'tests/consumer.test.js',"const app=require('../app');\nconst fixture=\"require('./not-a-real-import')\";\n// require('./also-not-an-import')\nconst pattern=/require('ignored')/;\n");
    const before=await M.manifest(f.workspace);write(f,'lib/value.js','module.exports=2;');
    const material=await prepare(f,{before});assert.equal(material.manifest.complete,true,JSON.stringify(material.manifest.gaps));
    const actual=rows(material.prompt);assert(actual.some(r=>r.path==='tests/consumer.test.js'));assert(actual.some(r=>r.path==='app.js'));
    assert(!material.manifest.files.some(r=>r.path.includes('not-a-real')));
});

test('Java source log packages and enclosing nested/static types resolve without opening runtime or ownership trees',async t=>{
    const f=createFixture(t),entry='game/src/main/java/cn/game/games/Payment.java';
    const logger='game/src/main/java/cn/game/games/core/log/GameLogger.java',type='util/src/main/java/cn/game/util/log/LoggerType.java';
    const reward='protocol/src/main/java/cn/game/protocol/protobuf/RewardMsg.java',registry='core/src/main/java/cn/game/core/base/VirtualServerRegistry.java';
    write(f,entry,'package cn.game.games; import cn.game.games.core.log.GameLogger; import cn.game.util.log.LoggerType; import cn.game.protocol.protobuf.RewardMsg.RewardInfo; import cn.game.core.base.VirtualServerRegistry.VirtualServerView; import static cn.game.protocol.protobuf.RewardMsg.RewardInfo.DEFAULT; import static cn.game.core.base.VirtualServerRegistry.VirtualServerView.*; class Payment {}');
    for(const p of [logger,type,reward,registry])write(f,p,'class Source {}');
    for(const p of ['logs/leak.java','game/log/leak.java','game/src/main/java/cn/game/log/runtime/leak.java','game/src/main/java/cn/game/ownership/leak.java','game/src/main/java/cn/game/log/secrets/Leak.java'])write(f,p,'RUNTIME_SENTINEL');
    const m=await prepare(f,{config:{paths:[entry]}});
    assert(m.manifest.complete,JSON.stringify(m.manifest.gaps));
    for(const p of [entry,logger,type,reward,registry])assert(m.manifest.files.some(f=>f.path===p&&f.status==='SUPPLIED'),p);
    assert(!m.prompt.includes('RUNTIME_SENTINEL'));
    for(const p of ['logs/leak.java','game/log/leak.java','game/src/main/java/cn/game/log/runtime/leak.java','game/src/main/java/cn/game/ownership/leak.java'])assert.throws(()=>M.options({paths:[p]}),/UNSAFE/);
    write(f,entry,'package cn.game.games; import cn.game.missing.DoesNotExist.Inner; class Payment {}');
    const missing=await prepare(f,{config:{paths:[entry]}});assert(!missing.manifest.complete);assert(missing.manifest.gaps.some(g=>g.reason==='UNRESOLVED_LOCAL_JAVA_IMPORT'));
});

test('direct critical context and fixtures stay complete; deeper Java source and broad test-helper graphs form an explicit supplement frontier',async t=>{
    const f=createFixture(t),entry='game/src/main/java/cn/game/Payment.java',direct='game/src/main/java/cn/game/Store.java',deeper='game/src/main/java/cn/game/Database.java',test='game/src/test/java/cn/game/PaymentIT.java',helper='game/src/test/java/cn/game/TestBarrel.java';
    write(f,entry,'package cn.game; import cn.game.Store; class Payment {}');
    write(f,direct,'package cn.game; import cn.game.Database; class Store { void load() { getResourceAsStream("/schema.sql"); } }');
    write(f,deeper,'package cn.game; class Database {}');
    write(f,test,'package cn.game; import cn.game.TestBarrel; class PaymentIT {}');
    write(f,helper,'package cn.game; '+Array.from({length:20},(_,i)=>'import cn.game.unrelated.Module'+i+';').join(' ')+'class TestBarrel {}');
    for(let i=0;i<20;i++)write(f,'other/src/main/java/cn/game/unrelated/Module'+i+'.java','package cn.game.unrelated; class Module'+i+' {}');
    write(f,'game/src/test/resources/schema.sql','select 1;');
    let m=await prepare(f,{config:{paths:[entry,test]}});
    assert(m.manifest.complete,JSON.stringify(m.manifest.gaps));
    for(const p of [entry,direct,test,helper,'game/src/test/resources/schema.sql'])assert(m.manifest.files.some(f=>f.path===p&&f.status==='SUPPLIED'),p);
    assert(!m.manifest.files.some(f=>f.path===deeper||f.path.includes('unrelated/')));
    assert(m.manifest.contextFrontier.some(e=>e.from===direct&&e.to===deeper&&e.supplementPath===deeper));
    assert.equal(m.manifest.contextFrontier.filter(e=>e.from===helper).length,20);
    m=await prepare(f,{config:{paths:[entry,test,deeper]}});assert(m.manifest.files.some(f=>f.path===deeper&&f.role==='EXPLICIT'));
    write(f,entry,'package cn.game; import cn.game.Missing; class Payment {}');
    m=await prepare(f,{config:{paths:[entry,test]}});assert(!m.manifest.complete,'missing first-degree dependency must block');
});

test('reviewer specific context request pauses and supplements the same scope and gate without replaying tests or applying partial bug state',async t=>{
    const f=createFixture(t);write(f,'app.js',"require('./direct');");write(f,'direct.js',"require('./deeper');");write(f,'deeper.js',"require('./last');");write(f,'last.js',"require('./leaf');");write(f,'leaf.js','module.exports=42;');
    write(f,'tests/unrelated-deeper.test.js',"require('../deeper');");
    let tests=0,reviews=0;
    const e=engine(f,{command:async()=>{tests++;return {code:0,stdout:'verified',stderr:''};},agent:async req=>{
        reviews++;
        return reviews<=2?JSON.stringify({...JSON.parse(verdict),verdict:'REJECTED',scopeComplete:false,acceptanceComplete:false,supplementalPaths:[{path:reviews===1?'deeper.js':'leaf.js',reason:'Need transaction semantics'}]}):verdict;
    }});
    let r=await finish(e,create(e,f,{mode:'audit',reviewMaterials:{paths:['app.js']}}));
    assert.equal(r.status,'NEEDS_ATTENTION',r.error);assert.match(r.error,/REVIEW_MATERIALS_INCOMPLETE/);assert.equal(r.history.length,0);assert.equal(r.bugs.length,0);
    assert.equal(r.materialGaps[0].path,'deeper.js');const gate=r.testGate.artifact,previous=r.reviewMaterials.id;
    e.decide(r.id,{note:'Supplement requested transaction implementation',reviewMaterials:{paths:['deeper.js']}});await e.active.promise;r=f.store.read('runs',r.id);
    assert.equal(r.status,'NEEDS_ATTENTION',r.error);assert(!artifact(f,r).manifest.files.some(f=>f.path==='tests/unrelated-deeper.test.js'));
    e.decide(r.id,{note:'Second specific supplement retains original task-test roots',reviewMaterials:{paths:['leaf.js']}});await e.active.promise;r=f.store.read('runs',r.id);
    assert.equal(r.status,'APPROVED',r.error);assert.equal(tests,1);assert.equal(r.testGate.artifact,gate);assert.equal(r.round,1);assert.notEqual(r.reviewMaterials.id,previous);
    assert.deepEqual(r.config.reviewMaterials.paths,['app.js','deeper.js','leaf.js']);
    assert(!artifact(f,r).manifest.files.some(f=>f.path==='tests/unrelated-deeper.test.js'),'supplements must not broaden task-test discovery');
    for(const p of ['app.js','direct.js','deeper.js','last.js','leaf.js'])assert(artifact(f,r).manifest.files.some(f=>f.path===p&&f.status==='SUPPLIED'));
});

test('supplement requests cannot approve, select unsafe paths, or erase the original full-audit scope',async t=>{
    for(const fields of [
        {supplementalPaths:[{path:'deep.js',reason:'Need source'}]},
        {verdict:'REJECTED',scopeComplete:false,supplementalPaths:[{path:'.studio/owner.json',reason:'Forbidden'}]},
        {verdict:'REJECTED',scopeComplete:false,supplementalPaths:[{path:'deep.js',reason:''}]}
    ]) {
        const f=createFixture(t),e=engine(f,{agent:async()=>JSON.stringify({...JSON.parse(verdict),...fields})});
        const r=await finish(e,create(e,f,{mode:'audit'}));assert.equal(r.status,'FAILED');assert.equal(r.history.length,0);assert.equal(r.cleanRounds,0);
    }
    const f=createFixture(t);write(f,'unrelated.js','module.exports=2;');write(f,'deep.js','module.exports=3;');
    const first=await prepare(f),second=await prepare(f,{config:{paths:['deep.js']},requiredPaths:first.manifest.coverage.mandatoryPaths});
    for(const p of first.manifest.coverage.mandatoryPaths)assert(second.manifest.files.some(f=>f.path===p&&f.status==='SUPPLIED'),p);
});

test('required fixtures from direct context remain blocking when missing; unresolved deeper source stays explicitly uncertified',async t=>{
    const f=createFixture(t);write(f,'app.js',"require('./context');");
    write(f,'context.js',"require('./deeper-missing');require('fs').readFileSync('fixtures/required.json');");
    const m=await prepare(f,{config:{paths:['app.js']}});
    assert(!m.manifest.complete);assert(m.manifest.gaps.some(g=>g.reference==='fixtures/required.json'&&g.requiredFixture===true));
    assert(m.manifest.contextFrontier.some(r=>r.reference==='./deeper-missing'&&r.resolutionReason==='UNRESOLVED_LOCAL_DEPENDENCY'));
    write(f,'fixtures/required.json','{"ok":true}');const repaired=await prepare(f,{config:{paths:['app.js']}});
    assert(repaired.manifest.complete);assert(repaired.manifest.files.some(f=>f.path==='fixtures/required.json'&&f.status==='SUPPLIED'));
});

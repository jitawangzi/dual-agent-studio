'use strict';
const {test}=require('node:test'),assert=require('assert/strict'),fs=require('fs'),path=require('path');
const {contextFixture,finish}=require('./helpers/context-native-fixture');
test('foreign native UUID fails before lifecycle progress; no wrong-tool or unknown-state clock renewal',async t=>{
    const f=contextFixture(t),p=path.join(f.root,'agy.ps1');
    const inject=`
[Console]::Out.WriteLine((@{event='step_update';step_update=@{conversation_id=$id;step_index=3;state='ACTIVE';step_type='tool';tool_name='read_file'}}|ConvertTo-Json -Compress))
[Console]::Out.WriteLine((@{event='step_update';step_update=@{conversation_id=$id;step_index=3;state='DONE';step_type='tool';tool_name='run_command'}}|ConvertTo-Json -Compress))
[Console]::Out.WriteLine((@{event='step_update';step_update=@{conversation_id=$id;step_index=999;state='UNPROVEN';step_type='tool';tool_name='read_file'}}|ConvertTo-Json -Compress))
[Console]::Out.WriteLine((@{event='step_update';step_update=@{conversation_id=[guid]::NewGuid().ToString('D');step_index=999;state='DONE';step_type='tool';tool_name='read_file'}}|ConvertTo-Json -Compress))
`;
    fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace('$status=if($bad',inject+'\n$status=if($bad'));
    const run=await finish(f.w,f.w.create({...f.config,reviewMaterials:{paths:['app.js']}}));assert.equal(run.status,'FAILED');assert.match(run.error,/AGY_CONVERSATION_ID_MISMATCH/);
    const dir=path.dirname(f.store.file('runs',run.id)),j=JSON.parse(fs.readFileSync(path.join(dir,fs.readdirSync(dir).find(n=>n.endsWith('.diagnostic.json')))));
    assert.equal(j.events.filter(e=>e.kind==='STEP').length,1);assert.equal(j.phase,'EXECUTING_TOOL');assert.equal(j.terminalReceived,false);
});

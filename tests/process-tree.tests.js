'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),path=require('path'),vm=require('vm');
const {EventEmitter}=require('events'),{PassThrough}=require('stream');
const production=path.resolve(__dirname,'../engine/process-tree.js');
function fixture(){
    const child=new EventEmitter();Object.assign(child,{pid:12345,exitCode:null,signalCode:null});
    const helper=new EventEmitter();Object.assign(helper,{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill(){throw Error('Unexpected fallback');}});
    let launches=0;const module={exports:{}};
    vm.runInNewContext(fs.readFileSync(production,'utf8'),{module,require:name=>name==='child_process'?{spawn:()=>++launches===1?child:helper}:require(name),__dirname:path.dirname(production),process:{platform:'win32'},Date,WeakMap,Promise,Error,setTimeout,clearTimeout,setImmediate});
    const owned=module.exports.spawnTracked('fixture',[],{});
    return {...module.exports,owned,helper,exit(){child.exitCode=0;child.emit('exit',0,null);},launches:()=>launches};
}
test('original child exit during identity lookup cannot turn a safe PID-reuse refusal into cleanup failure',async()=>{
    const f=fixture(),result=f.terminateProcessTree(f.owned);f.exit();
    f.helper.stderr.write('PROCESS_TREE_IDENTITY_MISMATCH: Refusing to terminate a reused PID.');f.helper.emit('close',1);
    const ended=await result;assert.equal(ended.alreadyExited,true);assert.deepEqual(Object.keys(ended),['alreadyExited']);
    assert.equal(f.launches(),2);assert.equal(f.helper.stdin.readableLength,0);assert.equal(f.terminateProcessTree(f.owned),result);
});
test('identity mismatch while original is live still fails closed without authorizing termination',async()=>{
    const f=fixture(),result=f.terminateProcessTree(f.owned);
    f.helper.stderr.write('PROCESS_TREE_IDENTITY_MISMATCH: Refusing to terminate a reused PID.');f.helper.emit('close',1);
    await assert.rejects(result,/PROCESS_TREE_CLEANUP_FAILED.*PROCESS_TREE_IDENTITY_MISMATCH/);assert.equal(f.helper.stdin.readableLength,0);
});
test('original exit does not hide unrelated termination-helper failure',async()=>{
    const f=fixture(),result=f.terminateProcessTree(f.owned);f.exit();
    f.helper.stderr.write('owned unrelated helper failure');f.helper.emit('close',1);
    await assert.rejects(result,/PROCESS_TREE_CLEANUP_FAILED.*owned unrelated helper failure/);
});
test('an identity error after READY remains fatal even when the original child exits',async()=>{
    const f=fixture(),result=f.terminateProcessTree(f.owned);
    f.helper.stdout.write('READY\n');f.exit();
    f.helper.stderr.write('PROCESS_TREE_IDENTITY_MISMATCH: unexpected post-READY error');f.helper.emit('close',1);
    await assert.rejects(result,/PROCESS_TREE_CLEANUP_FAILED.*unexpected post-READY error/);
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(f.helper.stdin.read().toString(),'CANCEL\n');
});

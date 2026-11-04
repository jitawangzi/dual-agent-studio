'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),os=require('os'),path=require('path'),{spawn}=require('child_process');
const {createFixture}=require('./helpers/studio-fixture');
async function holdDirectory(directory){
    const child=spawn(process.execPath,['-e',"console.log('READY');process.stdin.once('data',()=>process.exit(0));"],{cwd:directory,windowsHide:true});
    const watchdog=setTimeout(()=>child.kill(),15000);
    const closed=new Promise((resolve,reject)=>{child.on('error',reject);child.on('close',()=>{clearTimeout(watchdog);resolve();});});
    await new Promise((resolve,reject)=>{child.stdout.on('data',b=>{if(b.toString().includes('READY'))resolve();});child.on('error',reject);child.on('close',()=>reject(Error('DIRECTORY_HOLDER_EARLY_EXIT')));});
    let released=false;
    return {child,closed,release(){if(released)return;released=true;child.stdin.end('\n');}};
}
function capturedFixture(t){
    let cleanup;const f=createFixture({after(fn){cleanup=fn;}});
    t.after(async()=>{assert.equal(path.dirname(f.root),fs.realpathSync(os.tmpdir()));await fs.promises.rm(f.root,{recursive:true,force:true,maxRetries:3,retryDelay:50});});
    return {...f,cleanup};
}
test('owned fixture cleanup waits for a real transient Windows current-directory handle',{skip:process.platform!=='win32'},async t=>{
    const f=capturedFixture(t),holder=await holdDirectory(f.workspace);
    try{holder.release();await f.cleanup();assert.equal(fs.existsSync(f.root),false);}finally{holder.release();await holder.closed;}
});
test('owned fixture cleanup keeps permanent Windows directory locks fatal and bounded',{skip:process.platform!=='win32'},async t=>{
    const f=capturedFixture(t),holder=await holdDirectory(f.workspace),started=Date.now();
    try{
        await assert.rejects(async()=>f.cleanup(),e=>e.code==='EBUSY');
        // Recursive removal retries both the child and its parent. This bound
        // includes those filesystem retries, without timing child startup.
        assert(Date.now()-started<5000);assert(fs.existsSync(f.workspace));assert.equal(holder.child.exitCode,null);
        t.diagnostic(JSON.stringify({permanentLockRejected:true,elapsedMs:Date.now()-started}));
    }finally{holder.release();await holder.closed;}
});

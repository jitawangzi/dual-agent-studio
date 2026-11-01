'use strict';
// A task-only mirror. Studio remains authoritative; no workspace policy changes,
// source copies, symlink following, cleanup or reuse of someone else's directory.
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {hash}=require('./run-store');
const normalize=s=>process.platform==='win32'?s.toLowerCase():s;
function local(root,relative) {
    if(typeof relative!=='string'||!relative||relative.includes('\\')||relative.includes(':')||/[<>"|?*\x00-\x1f]/.test(relative)||relative.split('/').some(s=>/[. ]$/.test(s))||relative.split('/').some(s=>!s||s==='.'||s==='..'))throw Error('WHOLE_STAGE_UNSAFE_PATH');
    const base=path.resolve(root),file=path.resolve(base,relative);
    if(!normalize(file).startsWith(normalize(base+path.sep)))throw Error('WHOLE_STAGE_UNSAFE_PATH');
    let at=base;
    for(const part of relative.split('/')){at=path.join(at,part);try{if(fs.lstatSync(at).isSymbolicLink())throw Error('WHOLE_STAGE_SYMLINK');}catch(e){if(e.code!=='ENOENT')throw e;}}
    if(fs.lstatSync(base).isSymbolicLink()||normalize(fs.realpathSync(base))!==normalize(base))throw Error('WHOLE_STAGE_SYMLINK');
    return file;
}
function stage(run,directory,material,baseline) {
    for(const root of material.current.roots){const relativeRoot=path.relative(run.workspaceRoot,root.root);if(relativeRoot==='..'||relativeRoot.startsWith('..'+path.sep)||path.isAbsolute(relativeRoot))throw Error('WHOLE_STAGE_SOURCE_ROOT_OUTSIDE_WORKSPACE');}
    const relative='.ai-workspace/studio-whole-review/'+crypto.randomUUID();
    const destination=local(run.workspaceRoot,relative);
    // Only the reserved mirror namespace is runtime here. Bound source/context
    // repositories may legitimately live elsewhere under .ai-workspace.
    const reserved=path.join(run.workspaceRoot,'.ai-workspace','studio-whole-review');
    for(const root of material.current.roots)for(const entry of root.index){
        const file=path.resolve(root.root,entry.path);
        if(normalize(file)===normalize(reserved)||normalize(file).startsWith(normalize(reserved+path.sep)))throw Error('WHOLE_STAGE_TRACKED_RUNTIME');
    }
    fs.mkdirSync(path.dirname(destination),{recursive:true});fs.mkdirSync(destination);
    const files=[];
    const put=(name,bytes)=>{const dst=local(destination,name);fs.mkdirSync(path.dirname(dst),{recursive:true});fs.writeFileSync(dst,bytes,{flag:'wx'});files.push({path:name,sha256:hash(bytes),bytes:bytes.length});};
    const copy=(name,digest)=>{
        const src=local(directory,name),bytes=fs.readFileSync(src);
        if(hash(bytes)!==digest)throw Error('WHOLE_STAGE_AUTHORITY_DRIFT');
        const dst=local(destination,name);fs.mkdirSync(path.dirname(dst),{recursive:true});fs.writeFileSync(dst,bytes,{flag:'wx'});
        files.push({path:name,sha256:digest,bytes:bytes.length});
    };
    copy(material.ref.artifact,material.ref.digest);copy(material.manifest.diff.artifact,material.manifest.diff.digest);
    copy(run.wholeTaskBaseline.artifact,run.wholeTaskBaseline.digest);
    const gate=fs.readFileSync(local(directory,run.testGate.artifact));copy(run.testGate.artifact,hash(gate));
    const blobs=new Set(material.manifest.changes.flatMap(c=>[c.before,c.after]).filter(e=>e?.sha256).map(e=>e.sha256));
    for(const digest of [...blobs].sort()){if(!/^[a-f0-9]{64}$/.test(digest))throw Error('WHOLE_STAGE_UNSAFE_BLOB');copy('blobs/'+digest,digest);}
    const repositories=material.current.roots.map((root,i)=>{
        if(!root.indexBackup)throw Error('WHOLE_STAGE_INDEX_MISSING');
        const bytes=fs.readFileSync(local(directory,'blobs/'+root.indexBackup.sha256));
        if(hash(bytes)!==root.indexBackup.sha256||bytes.length!==root.indexBackup.bytes)throw Error('WHOLE_STAGE_AUTHORITY_DRIFT');
        const index='git-indexes/'+i+'.index';put(index,bytes);return {root:root.root,index};
    });
    put('git-read.json',Buffer.from(JSON.stringify({repositories},null,2)));
    put('git-read.js',fs.readFileSync(path.join(__dirname,'whole-review-git.js')));
    const inventory={version:1,scopeIdentity:material.ref.digest,sourceIdentity:material.current.identity,baselineIdentity:baseline.identity,gate:run.testGate,changes:material.manifest.changes.map(c=>({id:c.id,root:c.root,path:c.path,plane:c.plane,before:c.before?.sha256||null,after:c.after?.sha256||null})),files};
    const bytes=Buffer.from(JSON.stringify(inventory,null,2));fs.writeFileSync(local(destination,'inventory.json'),bytes,{flag:'wx'});
    const receipt={relative,directory:destination,files:[...files,{path:'inventory.json',sha256:hash(bytes),bytes:bytes.length}]};
    // Expected hashes live in Studio, never trust the workspace's own inventory.
    const authority=path.join(directory,path.basename(destination)+'.stage.json'),authorityBytes=Buffer.from(JSON.stringify(receipt,null,2));
    fs.writeFileSync(authority,authorityBytes,{flag:'wx'});receipt.authority={path:authority,digest:hash(authorityBytes)};
    verify(run.workspaceRoot,receipt);return receipt;
}
function verify(workspace,receipt){
    if(receipt.authority&&hash(fs.readFileSync(receipt.authority.path))!==receipt.authority.digest)throw Error('WHOLE_STAGE_AUTHORITY_DRIFT');
    const directory=local(workspace,receipt.relative);
    if(normalize(directory)!==normalize(receipt.directory))throw Error('WHOLE_STAGE_OWNERSHIP');
    const actual=[],directories=new Set(receipt.files.flatMap(f=>{const parts=f.path.split('/');return parts.slice(0,-1).map((_,i)=>parts.slice(0,i+1).join('/'));}));
    const walk=(dir,prefix='')=>{for(const entry of fs.readdirSync(dir,{withFileTypes:true})){const name=prefix+entry.name,file=local(directory,name);if(entry.isDirectory()){if(!directories.has(name))throw Error('WHOLE_STAGE_INVENTORY_DRIFT');walk(file,name+'/');}else if(entry.isFile()){if(fs.lstatSync(file).nlink!==1)throw Error('WHOLE_STAGE_LINKED_FILE');actual.push(name);}else throw Error('WHOLE_STAGE_UNSAFE_ENTRY');}};
    walk(directory);
    if(JSON.stringify(actual.sort())!==JSON.stringify(receipt.files.map(f=>f.path).sort()))throw Error('WHOLE_STAGE_INVENTORY_DRIFT');
    for(const entry of receipt.files){const bytes=fs.readFileSync(local(directory,entry.path));if(bytes.length!==entry.bytes||hash(bytes)!==entry.sha256)throw Error('WHOLE_STAGE_CONTENT_DRIFT');}
}
// Porcelain -z records include a second path only for renames/copies. Only the
// exact owned untracked mirror is omitted; tracked paths are never suppressed.
function ownedUntracked(file,receipt){
    const receipts=Array.isArray(receipt)?receipt:receipt?[receipt]:[];
    return receipts.some(r=>normalize(file).startsWith(normalize(r.directory+path.sep)));
}
function sourceStatus(bytes,root,receipt){
    if(!receipt)return bytes;
    const records=bytes.toString('utf8').split('\0'),out=[];
    for(let i=0;i<records.length;i++){const row=records[i];if(!row)continue;const file=path.resolve(root,row.slice(3));
        if(!(row.startsWith('?? ')&&ownedUntracked(file,receipt)))out.push(row);
        if(/[RC]/.test(row.slice(0,2)))out.push(records[++i]);
    }
    return Buffer.from(out.length?out.join('\0')+'\0':'');
}
module.exports={stage,verify,local,sourceStatus,ownedUntracked};

'use strict';
// Read-only target probe. Only a Studio-local RunStore copy may be written.
const fs=require('fs'),path=require('path'),assert=require('node:assert/strict');
const {Workflow}=require('../engine/workflow');
const {RunStore,hash}=require('../engine/run-store');
const M=require('../engine/review-materials');
const studio=path.resolve(__dirname,'..');
const runId='11c9a3dc-e17e-476c-aa8b-2905fbc4c7a4';
const taskFiles=['engine/review-materials.js','engine/review-packages.js','engine/workflow.js',
    'docs/review-materials.md','tests/review-materials.tests.js','tests/review-packages.tests.js','scripts/framework-material-readiness.cjs'];
function tree(root,metadata=false) {
    const result={};
    function walk(dir) {
        let entries;try{entries=fs.readdirSync(dir,{withFileTypes:true});}catch(e){result[path.relative(root,dir).replace(/\\/g,'/')]={unreadable:e.code};return;}
        for(const entry of entries) {
            const file=path.join(dir,entry.name),stat=fs.lstatSync(file),rel=path.relative(root,file).replace(/\\/g,'/');
            if(stat.isSymbolicLink())result[rel]={link:true,size:stat.size,mtime:stat.mtimeMs};
            else if(entry.isDirectory()){if(entry.name!=='.git')walk(file);}
            else result[rel]=metadata?{size:stat.size,mtime:stat.mtimeMs}:hash(fs.readFileSync(file));
        }
    }
    walk(root);return result;
}
function protectedMetadata(workspace) {
    const result={};
    for(const name of ['.ai-workspace','.ai-sop','.git','protocol/.git']) {
        const file=path.join(workspace,name);if(!fs.existsSync(file))continue;
        const stat=fs.statSync(file);result[name]=stat.isDirectory()?tree(file,true):{size:stat.size,mtime:stat.mtimeMs};
    }
    return result;
}
function rows(material) {return material.parts.flatMap(p=>p.prompt.split('\n').filter(l=>l.startsWith('SOURCE_FILE_DATA ')).map(l=>JSON.parse(l.slice(17))));}
function verifyBytes(material,workspace) {
    const chunks=rows(material),proof=[];
    for(const item of material.manifest.files) {
        assert.equal(item.status,'SUPPLIED',item.path);
        const bytes=fs.readFileSync(M.safeFile(fs.realpathSync(workspace),item.path));
        const supplied=chunks.filter(c=>c.path===item.path).sort((a,b)=>a.startLine-b.startLine);let next=1;
        for(const chunk of supplied){assert.equal(chunk.startLine,next);assert.equal(chunk.sha256,hash(bytes));next=chunk.endLine+1;}
        const original=Buffer.from(supplied.flatMap(c=>c.lines.map((l,i)=>l+c.lineEndings[i])).join(''));
        assert(original.equals(bytes),item.path+' raw bytes');assert.equal(item.sha256,hash(bytes));
        proof.push({path:item.path,role:item.role,sha256:item.sha256,bytes:bytes.length,byteExact:true});
    }
    for(const part of material.parts){assert(part.prompt.length<=material.manifest.limits.maxPromptChars);assert.equal(hash(part.prompt),material.manifest.parts.find(p=>p.id===part.id).promptDigest);assert(new Set(rows({parts:[part]}).map(c=>c.path)).size<=80);}
    for(const c of chunks)assert(JSON.stringify(c).length<=65000);
    return proof;
}
async function probe({workspace=process.env.STUDIO_JDBC_READONLY_WORKSPACE,self=true}={}) {
    assert(workspace,'STUDIO_JDBC_READONLY_WORKSPACE is required for the read-only probe');
    const reports=path.join(studio,'.studio/controller-reports'),original=path.join(studio,'.studio/runs',runId);
    const raw=fs.readFileSync(path.join(original,'state.json')),run=JSON.parse(raw);
    assert.equal(fs.realpathSync(workspace).toLowerCase(),fs.realpathSync(run.workspaceRoot).toLowerCase());
    // Per-process, read-only Git trust; no global/local configuration writes.
    const envKeys=['GIT_CONFIG_COUNT','GIT_OPTIONAL_LOCKS'],saved=new Map(envKeys.map(k=>[k,process.env[k]]));
    const offset=Number(process.env.GIT_CONFIG_COUNT||0);
    for(const [i,value] of [run.workspaceRoot,path.join(run.workspaceRoot,'.ai-sop')].entries()) {
        for(const [key,val] of [[`GIT_CONFIG_KEY_${offset+i}`,'safe.directory'],[`GIT_CONFIG_VALUE_${offset+i}`,value.replace(/\\/g,'/')]]){saved.set(key,process.env[key]);process.env[key]=val;}
    }
    process.env.GIT_CONFIG_COUNT=String(offset+2);process.env.GIT_OPTIONAL_LOCKS='0';
    try {
        const beforeArtifacts=tree(original),beforeMetadata=protectedMetadata(workspace);
        const store=new RunStore(path.join(reports,'framework-material-readonly-store'));
        fs.mkdirSync(path.dirname(store.file('runs',runId)),{recursive:true});
        for(const file of ['state.json',run.testGate.artifact,run.materialBaseline.artifact,run.reviewMaterials.artifact,run.changeEvidence.artifact])fs.copyFileSync(path.join(original,file),store.file('runs',runId,file));
        let providerCalls=0,gateCalls=0;
        const workflow=new Workflow(store,{agent:async()=>{providerCalls++;throw Error('PROVIDER_FORBIDDEN_IN_PROBE');},command:async()=>{gateCalls++;throw Error('GATE_FORBIDDEN_IN_PROBE');}});
        const snapshot=await workflow.snapshot(workspace);assert.equal(snapshot,run.testGate.snapshot);assert(workflow.reusableGate(run,snapshot));
        const gate=JSON.stringify(run.testGate),old=JSON.parse(fs.readFileSync(path.join(original,run.reviewMaterials.artifact)));
        const material=await workflow.prepareReviewMaterials(run,snapshot,null,()=>workflow.reviewPrompt(run,snapshot));
        assert(material.manifest.complete,JSON.stringify(material.manifest.gaps));assert.equal(JSON.stringify(run.testGate),gate);
        assert.deepEqual(material.manifest.changedFiles,old.manifest.changedFiles);assert.equal(material.manifest.changedFiles.length,21);
        for(const file of old.manifest.coverage.mandatoryPaths)assert(material.manifest.coverage.mandatoryPaths.includes(file),file+' retained mandatory');
        const byteProof=verifyBytes(material,workspace);
        const repeated=await workflow.prepareReviewMaterials(run,snapshot,null,()=>workflow.reviewPrompt(run,snapshot));assert.deepEqual(repeated,material);
        assert.equal(await workflow.snapshot(workspace),snapshot);assert.deepEqual(tree(original),beforeArtifacts);assert.deepEqual(protectedMetadata(workspace),beforeMetadata);
        assert.equal(providerCalls,0);assert.equal(gateCalls,0);
        let selfReadiness=null;
        if(self) {
            const input={workspace:studio,config:{paths:taskFiles},requiredPaths:taskFiles,snapshot:'SELF_READINESS_ONLY_NOT_A_GATE',gate:{artifact:'NOT_A_TEST_GATE'},evidence:'READINESS ONLY: no provider or test gate invoked',basePrompt:'Read all current Studio material repair sources, documentation and regression tests. Independent review is pending.',endInstructions:'Readiness probe only.'};
            const own=await M.prepare(input);assert(own.manifest.complete,JSON.stringify(own.manifest.gaps));
            const bytes=verifyBytes(own,studio);assert.deepEqual(await M.prepare(input),own);
            const name=`framework-self-material-${own.manifest.id}.json`;fs.writeFileSync(path.join(reports,name),JSON.stringify(own,null,2));
            selfReadiness={files:bytes,parts:own.manifest.parts,artifact:name,complete:true};
        }
        const result={status:'READINESS_ONLY_INDEPENDENT_GEMINI_REVIEW_PENDING',run:runId,providerInvoked:false,testGateInvoked:false,nativeSessionInvoked:false,sopInvoked:false,
            originalArtifactsUnchanged:true,protectedMetadataUnchanged:true,gateUnchanged:true,gateArtifact:run.testGate.artifact,gateDigest:run.testGate.evidenceDigest,snapshot,
            oldMaterial:old.manifest.id,newMaterial:material.manifest.id,sourceIdentity:material.manifest.binding.sourceIdentity,legacySourceIdentity:material.sourceManifest.legacySnapshot,
            originalGapCount:old.manifest.gaps.length,originalFailurePreserved:run.failure,changedFiles:material.manifest.changedFiles,mandatoryPaths:material.manifest.coverage.mandatoryPaths,
            files:byteProof,frontier:material.manifest.contextFrontier,externalReferences:material.manifest.externalReferences,parts:material.manifest.parts,
            chunks:material.manifest.chunks.length,metadataChunks:material.manifest.metadataChunks.length,gaps:material.manifest.gaps,deterministicRepeat:true,
            changeProvenance:material.manifest.changeProvenance,artifact:path.relative(studio,store.file('runs',runId,run.reviewMaterials.artifact)).replace(/\\/g,'/'),selfReadiness};
        fs.writeFileSync(path.join(reports,'next-three-framework-material-readiness.json'),JSON.stringify(result,null,2)+'\n');return result;
    } finally {for(const [key,value] of saved)if(value===undefined)delete process.env[key];else process.env[key]=value;}
}
module.exports={probe,tree,protectedMetadata,verifyBytes,taskFiles};
if(require.main===module)probe().then(r=>console.log(JSON.stringify({status:r.status,files:r.files.length,parts:r.parts.map(p=>p.promptChars),gaps:r.gaps,selfFiles:r.selfReadiness.files.length}))).catch(e=>{console.error(e);process.exitCode=1;});

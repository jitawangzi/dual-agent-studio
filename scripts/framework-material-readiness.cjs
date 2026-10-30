'use strict';
// READINESS/PACKAGING ONLY. Live source is read-only; synthetic evidence is never acceptance.
const fs=require('fs'),path=require('path'),assert=require('node:assert/strict');
const {Workflow}=require('../engine/workflow');
const {RunStore,hash}=require('../engine/run-store');
const M=require('../engine/review-materials');
const studio=path.resolve(__dirname,'..');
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
// Build an owned source copy without copying Git, runtime records, secrets or gates.
// The baseline is genuinely manifested from 21 temporarily annotated source files;
// restoring their original bytes produces exactly 21 changes, even after live HEAD moves.
async function readinessFixture({workspace,sourcePaths,explicitPaths=[],root}) {
    const live=fs.realpathSync(workspace),owned=fs.realpathSync(root);
    assert(owned.toLowerCase()!==live.toLowerCase()&&!owned.toLowerCase().startsWith(live.toLowerCase()+path.sep));
    const project=path.join(owned,'project');fs.mkdirSync(project);
    const current=await M.manifest(live,null,explicitPaths),copied=[],omitted=[];
    for(const entry of current.entries) {
        if(entry.reason||!entry.sha256){omitted.push({path:entry.path,reason:entry.reason});continue;}
        // Use the actual material content guard before writing anything to the copy.
        try {M.content(live,entry);} catch(error) {
            if(!/^(RUNTIME_CONFIG|POSSIBLE_SECRET_CONTENT|NON_UTF8_CONTENT|BINARY_CONTENT)$/.test(error.message))throw error;
            omitted.push({path:entry.path,reason:error.message});continue;
        }
        const bytes=fs.readFileSync(M.safeFile(live,entry.path));assert.equal(hash(bytes),entry.sha256);
        const target=path.join(project,entry.path);fs.mkdirSync(path.dirname(target),{recursive:true});fs.writeFileSync(target,bytes);
        copied.push({path:entry.path,sha256:entry.sha256});
    }
    const changed=[...new Set(sourcePaths)].sort();assert.equal(changed.length,21);
    const originals=new Map();
    for(const file of changed) {
        assert(copied.some(e=>e.path===file),'Task2 source must be safe and copied: '+file);
        const target=M.safeFile(project,file),bytes=fs.readFileSync(target);originals.set(file,bytes);
        fs.appendFileSync(target,'\n// SYNTHETIC READINESS BASELINE ONLY; never production acceptance.\n');
    }
    const before=await M.manifest(project,null,explicitPaths);
    for(const [file,bytes] of originals)fs.writeFileSync(M.safeFile(project,file),bytes);
    const store=new RunStore(path.join(owned,'store'));let providerCalls=0,gateCalls=0;
    const workflow=new Workflow(store,{agent:async()=>{providerCalls++;throw Error('PROVIDER_FORBIDDEN_IN_PROBE');},command:async()=>{gateCalls++;throw Error('GATE_FORBIDDEN_IN_PROBE');}});
    const run=workflow.create({workspaceRoot:project,mode:'audit',taskPrompt:'READINESS ONLY: pack actual Task2 bytes and dependency coverage. No acceptance or real gate execution.',
        verifyCommand:'READINESS_ONLY_NOT_EXECUTABLE',devProvider:'mock',reviewProvider:'mock',maxRounds:1,cleanRoundsRequired:1,reviewMaterials:{paths:explicitPaths}});
    const baseline=JSON.stringify(before);fs.writeFileSync(store.file('runs',run.id,'synthetic-baseline.json'),baseline);
    run.materialBaseline={artifact:'synthetic-baseline.json',digest:hash(baseline)};
    const snapshot=await workflow.snapshot(project),source=await M.manifest(project,null,explicitPaths);
    const evidence='SYNTHETIC READINESS ONLY: source binding for packaging; no tests, DB, providers, native sessions or SOP invoked. Not real330/DB acceptance.';
    fs.writeFileSync(store.file('runs',run.id,'synthetic-readiness-only.txt'),evidence);
    run.testGate={status:'PASS',exitCode:0,sourceChanged:false,beforeSnapshot:snapshot,snapshot,command:run.config.verifyCommand,
        artifact:'synthetic-readiness-only.txt',evidenceDigest:hash(evidence),output:evidence,truncated:false,materialSourceIdentity:source.snapshot,materialPolicyVersion:M.VERSION,
        syntheticReadinessOnly:true};
    return {project,store,workflow,run,snapshot,source,changed,copied,omitted,counters:()=>({providerCalls,gateCalls})};
}
async function probe({workspace=process.env.STUDIO_JDBC_READONLY_WORKSPACE,self=true}={}) {
    assert(workspace,'STUDIO_JDBC_READONLY_WORKSPACE is required for the read-only packaging probe');
    const reportRoot=path.join(studio,'.studio/controller-reports');
    const reports=process.env.STUDIO_READINESS_OUTPUT_DIR?path.resolve(process.env.STUDIO_READINESS_OUTPUT_DIR):reportRoot;
    const reportRelative=path.relative(reportRoot,reports);
    if(path.isAbsolute(reportRelative)||reportRelative==='..'||reportRelative.startsWith('..'+path.sep))throw Error('READINESS_REPORT_DIRECTORY_ESCAPE');
    fs.mkdirSync(reports,{recursive:true});
    const provenanceFile=M.safeFile(fs.realpathSync(workspace),'.ai-workspace/.runtime/controller-reports/s4-request-timing-baseline.json');
    const provenanceBytes=fs.readFileSync(provenanceFile),provenance=JSON.parse(provenanceBytes.toString('utf8').replace(/^\uFEFF/,''));
    const sourcePaths=provenance.sourcePaths.map(e=>path.relative(workspace,e.path).replace(/\\/g,'/'));
    assert.equal(sourcePaths.length,21);
    for(const entry of provenance.sourcePaths)assert.equal(hash(fs.readFileSync(M.safeFile(fs.realpathSync(workspace),path.relative(workspace,entry.path).replace(/\\/g,'/')))),entry.sha256.toLowerCase());
    const beforeMetadata=protectedMetadata(workspace),beforeLive=await M.manifest(workspace,null,['.ai-workspace/context/coding-style.md']);
    const root=fs.mkdtempSync(path.join(reports,'framework-readiness-only-'));
    const f=await readinessFixture({workspace,sourcePaths,explicitPaths:['.ai-workspace/context/coding-style.md'],root});
    const {workflow,run,snapshot,project,store}=f;
    const gate=JSON.stringify(run.testGate);
    const material=await workflow.prepareReviewMaterials(run,snapshot,null,()=>workflow.reviewPrompt(run,snapshot));
    assert(material.manifest.complete,JSON.stringify(material.manifest.gaps));assert.equal(JSON.stringify(run.testGate),gate);
    assert.deepEqual(material.manifest.changedFiles,f.changed);assert(material.parts.length<=32);
    for(const file of sourcePaths)assert(material.manifest.coverage.mandatoryPaths.includes(file),file+' mandatory');
    // Compare all supplied dependency bytes against BOTH the owned copy and live source.
    const byteProof=verifyBytes(material,project);assert.deepEqual(verifyBytes(material,workspace),byteProof);
    const repeated=await workflow.prepareReviewMaterials(run,snapshot,null,()=>workflow.reviewPrompt(run,snapshot));assert.deepEqual(repeated,material);
    assert.equal(await workflow.snapshot(project),snapshot);assert.deepEqual(await M.manifest(workspace,null,['.ai-workspace/context/coding-style.md']),beforeLive);
    assert.deepEqual(protectedMetadata(workspace),beforeMetadata);assert.equal(hash(fs.readFileSync(provenanceFile)),hash(provenanceBytes));
    assert.deepEqual(f.counters(),{providerCalls:0,gateCalls:0});
    let selfReadiness=null;
    if(self) {
        // Self readiness declares its exact task tests; generic engine roots must not select unrelated concurrent feature tests.
        const input={workspace:studio,config:{paths:taskFiles},requiredPaths:taskFiles,testScopePaths:taskFiles.filter(file=>file.startsWith('tests/')),snapshot:'SELF_READINESS_ONLY_NOT_A_GATE',gate:{artifact:'NOT_A_TEST_GATE'},evidence:'READINESS ONLY: no provider or test gate invoked',basePrompt:'Read all current Studio material repair sources, documentation and regression tests. Independent review is pending.',endInstructions:'Readiness probe only.'};
        const own=await M.prepare(input);assert(own.manifest.complete,JSON.stringify(own.manifest.gaps));
        const bytes=verifyBytes(own,studio);assert.deepEqual(await M.prepare(input),own);
        const name=`framework-self-material-${own.manifest.id}.json`;fs.writeFileSync(path.join(reports,name),JSON.stringify(own,null,2));
        selfReadiness={files:bytes,parts:own.manifest.parts,artifact:name,complete:true};
    }
    const result={status:'SYNTHETIC_READINESS_ONLY_INDEPENDENT_REVIEW_PENDING',acceptanceClaimed:false,realGateValidated:false,
        providerInvoked:false,testGateInvoked:false,nativeSessionInvoked:false,sopInvoked:false,databaseInvoked:false,
        protectedMetadataUnchanged:true,liveSourceUnchanged:true,syntheticGateUnchanged:true,
        fixture:{root,source:'Actual safe Task2 source bytes and dependency graph copied read-only',provenancePath:provenanceFile,provenanceSha256:hash(provenanceBytes),
            baseline:'Owned annotated baseline restored to actual bytes: exactly 21 changes independent of live Git HEAD',gate:'Synthetic readiness-only binding; not real330/DB acceptance',copied:f.copied,omitted:f.omitted},
        syntheticGateArtifact:run.testGate.artifact,syntheticGateDigest:run.testGate.evidenceDigest,snapshot,
        material:material.manifest.id,sourceIdentity:material.manifest.binding.sourceIdentity,changedFiles:material.manifest.changedFiles,mandatoryPaths:material.manifest.coverage.mandatoryPaths,
        files:byteProof,frontier:material.manifest.contextFrontier,externalReferences:material.manifest.externalReferences,parts:material.manifest.parts,
        chunks:material.manifest.chunks.length,metadataChunks:material.manifest.metadataChunks.length,gaps:material.manifest.gaps,deterministicRepeat:true,
        artifact:path.relative(studio,store.file('runs',run.id,run.reviewMaterials.artifact)).replace(/\\/g,'/'),selfReadiness};
    fs.writeFileSync(path.join(reports,'next-three-framework-material-readiness.json'),JSON.stringify(result,null,2)+'\n');return result;
}
module.exports={probe,readinessFixture,tree,protectedMetadata,verifyBytes,taskFiles};
if(require.main===module)probe().then(r=>console.log(JSON.stringify({status:r.status,acceptanceClaimed:r.acceptanceClaimed,files:r.files.length,parts:r.parts.map(p=>p.promptChars),gaps:r.gaps,selfFiles:r.selfReadiness?.files.length}))).catch(e=>{console.error(e);process.exitCode=1;});

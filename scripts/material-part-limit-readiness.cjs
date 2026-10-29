'use strict';
// Read-only readiness: never launch a workflow, provider, gate or SOP command.
// Only the disposable Studio-local RunStore copy is written.
const fs=require('fs'),path=require('path'),assert=require('node:assert/strict');
const {Workflow}=require('../engine/workflow');
const {RunStore,hash}=require('../engine/run-store');
const M=require('../engine/review-materials');
const {validateReceipt}=require('../engine/review-packages');
const {tree,protectedMetadata,verifyBytes}=require('./framework-material-readiness.cjs');
const studio=path.resolve(__dirname,'..'),reports=path.join(studio,'.studio/controller-reports');
const runId='34bf7795-aa4e-4140-8919-b056f168c5c2';
async function probe(){
    const original=path.join(studio,'.studio/runs',runId),raw=fs.readFileSync(path.join(original,'state.json')),run=JSON.parse(raw);
    assert.equal(run.status,'NEEDS_ATTENTION');assert.equal(run.phase,'REVIEW');
    const workspace=fs.realpathSync(run.workspaceRoot),originalTree=tree(original),runtimeBefore=tree(workspace,true),protectedBefore=protectedMetadata(workspace);
    const oldBytes=fs.readFileSync(path.join(original,run.reviewMaterials.artifact)),old=JSON.parse(oldBytes);
    assert.equal(hash(oldBytes),run.reviewMaterials.digest);
    assert.deepEqual(old.manifest.gaps,[{path:'.',reason:'PART_COUNT_LIMIT',requiredParts:83,limit:32}]);
    const store=new RunStore(path.join(reports,'material-part-limit-readonly-store'));
    fs.cpSync(original,path.dirname(store.file('runs',runId)),{recursive:true});
    let providerCalls=0,gateCalls=0;
    const workflow=new Workflow(store,{agent:async()=>{providerCalls++;throw Error('PROVIDER_FORBIDDEN');},command:async()=>{gateCalls++;throw Error('GATE_FORBIDDEN');}});
    const keys=new Map(),offset=Number(process.env.GIT_CONFIG_COUNT||0);
    function env(key,value){keys.set(key,process.env[key]);process.env[key]=value;}
    // Per-process read-only Git trust. No repository/global config writes.
    env('GIT_CONFIG_COUNT',String(offset+2));env('GIT_OPTIONAL_LOCKS','0');
    for(const [i,dir] of [workspace,path.join(workspace,'.ai-sop')].entries()){
        env(`GIT_CONFIG_KEY_${offset+i}`,'safe.directory');env(`GIT_CONFIG_VALUE_${offset+i}`,dir.replace(/\\/g,'/'));
    }
    try{
        const snapshot=await workflow.snapshot(workspace);assert.equal(snapshot,run.testGate.snapshot);assert(workflow.reusableGate(run,snapshot));
        const gate=JSON.stringify(run.testGate),config=JSON.stringify(run.config),budget=JSON.stringify(run.budget);
        const current=await M.manifest(workspace,null,run.config.reviewMaterials.paths);assert(M.gateMatches(run.testGate,current));
        const gateOutput=fs.readFileSync(path.join(original,run.testGate.artifact),'utf8'),gateReport=JSON.parse(gateOutput.trim());
        assert.equal(gateReport.status,'PASSED');assert.equal(gateReport.compile,'PASS_ALL_SIX_MODULES_TEST_COMPILE');
        assert.equal(gateReport.suites.reduce((n,s)=>n+s.executed,0),330);
        assert(gateReport.suites.every(s=>s.expected===s.executed&&s.mavenExit===0&&!s.problems.length));
        assert(gateReport.fixtureColdEmpty);assert(gateReport.configRemoved);assert.equal(gateReport.benchmark.length,6);
        assert.equal(run.config.reviewProvider,'antigravity');assert.equal(run.config.reviewModel,'gemini-4-argon-high');assert.equal(run.config.reviewReasoningEffort,'high');
        // Reproduce the default guard in the copy, preserving original evidence.
        await assert.rejects(workflow.prepareReviewMaterials(run,snapshot,null,()=>workflow.reviewPrompt(run,snapshot)),/REVIEW_MATERIALS_INCOMPLETE/);
        const blocked=JSON.parse(fs.readFileSync(store.file('runs',runId,run.reviewMaterials.artifact)));
        assert.deepEqual(blocked.manifest.gaps,old.manifest.gaps);assert.equal(blocked.parts.length,32);
        const defaultFailure={artifact:path.relative(studio,store.file('runs',runId,run.reviewMaterials.artifact)).replace(/\\/g,'/'),id:blocked.manifest.id,gaps:blocked.manifest.gaps};
        // Readiness-only configuration of the COPY. Operator uses decision API.
        run.config.reviewMaterials=M.options({...run.config.reviewMaterials,maxParts:128});
        const material=await workflow.prepareReviewMaterials(run,snapshot,null,()=>workflow.reviewPrompt(run,snapshot));
        assert(material.manifest.complete,JSON.stringify(material.manifest.gaps));assert.equal(material.parts.length,83);
        assert.equal(material.manifest.files.length,167);assert.equal(material.manifest.coverage.mandatoryPaths.length,42);
        assert.deepEqual(material.manifest.coverage,old.manifest.coverage);
        assert.deepEqual(material.manifest.files.map(({path,sha256,role,size})=>({path,sha256,role,size})),old.manifest.files.map(({path,sha256,role,size})=>({path,sha256,role,size})));
        for(const key of ['sourceIdentity','snapshot','gateIdentity','evidenceDigest','instructionsIdentity','baselineIdentity','changeProvenanceIdentity'])assert.equal(material.manifest.binding[key],old.manifest.binding[key],key);
        assert.notEqual(material.manifest.binding.configIdentity,old.manifest.binding.configIdentity);
        const files=verifyBytes(material,workspace);
        const ids=[];
        for(const part of material.parts){
            assert(part.prompt.length<=60000);
            const receipt=JSON.parse(part.prompt.split('\n').find(l=>l.startsWith('MATERIAL_PART ')).slice(14));
            // Protocol validation only: no reviewer report or approval is invented.
            validateReceipt({materialPart:receipt},material.manifest,part);
            for(const line of part.prompt.split('\n').filter(l=>/^(SOURCE_FILE_DATA|CONTEXT_FRONTIER_DATA) /.test(l))){
                const chunk=JSON.parse(line.slice(line.indexOf(' ')+1)),{id,...data}=chunk;
                assert.equal(hash(JSON.stringify(data)),id);assert(JSON.stringify(chunk).length<=20000);ids.push(id);
            }
        }
        assert.equal(new Set(ids).size,ids.length);
        assert.deepEqual(ids,material.manifest.chunks.concat(material.manifest.metadataChunks).map(c=>c.id));
        const again=await workflow.prepareReviewMaterials(run,snapshot,null,()=>workflow.reviewPrompt(run,snapshot));assert.deepEqual(again,material);
        assert.equal(JSON.stringify(run.testGate),gate);assert.equal(JSON.stringify(run.budget),budget);
        const unchangedConfig=JSON.parse(JSON.stringify(run.config));delete unchangedConfig.reviewMaterials.maxParts;
        assert.deepEqual(unchangedConfig,JSON.parse(config));
        assert.equal(await workflow.snapshot(workspace),snapshot);assert.deepEqual(tree(original),originalTree);
        assert.deepEqual(tree(workspace,true),runtimeBefore);assert.deepEqual(protectedMetadata(workspace),protectedBefore);
        assert.equal(providerCalls,0);assert.equal(gateCalls,0);assert.deepEqual(fs.readFileSync(path.join(original,'state.json')),raw);
        const result={status:'READINESS_ONLY_INDEPENDENT_AGY_GEMINI4_REVIEW_PENDING',runId,providerCalls,gateCalls,nativeSessionInvoked:false,sopInvoked:false,
            originalArtifactsUnchanged:true,workspaceSourceRuntimeMetadataUnchanged:true,protectedMetadataUnchanged:true,nativeBindingUnchanged:true,
            originalFailure:{artifact:path.relative(studio,path.join(original,JSON.parse(raw).reviewMaterials.artifact)).replace(/\\/g,'/'),sha256:hash(oldBytes),gaps:old.manifest.gaps},defaultFailure,
            gate:{unchanged:true,artifact:run.testGate.artifact,sha256:hash(gateOutput),snapshot,sourceIdentity:current.snapshot,executed:330,compile:gateReport.compile,suites:gateReport.suites,benchmarkCases:gateReport.benchmark.length,fixtureColdEmpty:gateReport.fixtureColdEmpty,configRemoved:gateReport.configRemoved},
            budget:run.budget.limits,reviewProvider:run.config.reviewProvider,reviewModel:run.config.reviewModel,reviewReasoningEffort:run.config.reviewReasoningEffort,reviewSessionId:run.reviewSessionId,
            mandatoryCountDiscrepancy:{requested:44,actualPersisted:42,originalStateCount:JSON.parse(raw).materialScopePaths.length,originalManifestCount:old.manifest.coverage.mandatoryPaths.length,scopeAltered:false,explanation:'Both original paused state and failure manifest enumerate 42 mandatory paths; every enumerated mandatory path and all 167 files are retained byte-exactly. No additional mandatory paths are invented.'},
            config:run.config.reviewMaterials,binding:material.manifest.binding,files,mandatoryPaths:material.manifest.coverage.mandatoryPaths,parts:material.manifest.parts,gaps:material.manifest.gaps,
            deterministicRepeat:true,allSourceByteExact:true,allChunkHashesValid:true,allReceiptsStructurallyValid:true,reviewerReceiptsGenerated:false,
            artifact:path.relative(studio,store.file('runs',runId,run.reviewMaterials.artifact)).replace(/\\/g,'/')};
        fs.writeFileSync(path.join(reports,'material-part-limit-readiness.json'),JSON.stringify(result,null,2)+'\n');return result;
    }finally{for(const [key,value] of keys)if(value===undefined)delete process.env[key];else process.env[key]=value;}
}
module.exports={probe};
if(require.main===module)probe().then(r=>console.log(JSON.stringify({status:r.status,files:r.files.length,mandatory:r.mandatoryPaths.length,parts:r.parts.length,maxPromptChars:Math.max(...r.parts.map(p=>p.promptChars)),gate:r.gate.executed,providerCalls:r.providerCalls,gateCalls:r.gateCalls}))).catch(e=>{console.error(e);process.exitCode=1;});

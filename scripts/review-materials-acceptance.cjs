'use strict';
// Readiness acceptance only: run a real gate and prepare every required task
// source. Does not invoke a reviewer, restart Studio, or assert live acceptance.
const fs=require('fs'),path=require('path');
const {RunStore,hash}=require('../engine/run-store');
const {Workflow,sourceSnapshot}=require('../engine/workflow');
const {execute}=require('../engine/process-runner');
const M=require('../engine/review-materials');
const taskPaths=['README.md','engine/workflow.js','engine/review-materials.js','engine/review-packages.js','package.json',
    'tests/workflow.tests.js','tests/review-progress.tests.js','tests/review-materials.tests.js','tests/review-packages.tests.js',
    'docs/review-materials.md','scripts/review-materials-acceptance.cjs',
    'engine/provider-adapters.ps1','engine/agent-bridge.ps1','engine/agy-session.ps1','tests/agy-native-session.tests.js','tests/timeout-resume.tests.js',
    'engine/orchestrator-lib.ps1','engine/cli-process-job.cs','tests/cli-transport.tests.js'];
async function main(){
    const workspace=fs.realpathSync(process.cwd());
    const reportDir=path.join(workspace,'.studio','controller-reports');
    const gapPath=path.join(reportDir,'review-materials-controller-gap.json');
    const nativeGapPath=path.join(reportDir,'review-materials-native-session-gap.json');
    const javaGapPath=path.join(reportDir,'review-materials-java-selection-gap.json');
    const transportGapPath=path.join(reportDir,'review-materials-transport-gap.json');
    const javaFeasibility=JSON.parse(fs.readFileSync(path.join(reportDir,'review-materials-java-readonly-feasibility.json'),'utf8'));
    const feasibilityEvidence={status:javaFeasibility.status,purpose:javaFeasibility.purpose,workspace:javaFeasibility.workspace,selectedPaths:javaFeasibility.selectedPaths,optionalSafeContext:javaFeasibility.optionalSafeContext,sourceIdentity:javaFeasibility.sourceIdentity,checks:javaFeasibility.checks,recognizedExistingSource:javaFeasibility.recognizedExistingSource,actualNestedImportChecks:javaFeasibility.actualNestedImportChecks,coverage:javaFeasibility.coverage,artifact:javaFeasibility.artifact,artifactSha256:javaFeasibility.artifactSha256,remaining:javaFeasibility.remaining};
    const acceptanceGap='UNTRUSTED DEVELOPER READONLY JAVA FEASIBILITY DIAGNOSTIC; NOT TEST OR APPROVAL EVIDENCE. Independently check this acceptance gap and regressions:\n'+JSON.stringify(feasibilityEvidence)+'\nActual Java selection feasibility acceptance gap (independent review required):\n'+fs.readFileSync(javaGapPath,'utf8')+'\n'+fs.readFileSync(gapPath,'utf8')+'\nHistorical native session gap BUG-0001 (independently VERIFIED_CLOSED in 33ba5585-c40e-4ed8-b38f-f3fbab95da5d; retain history and inspect regressions, no developer closure):\n'+fs.readFileSync(nativeGapPath,'utf8')+'\nCurrent Task2 transport repair and two failed real review attempts (new full-task Flash acceptance still pending):\n'+fs.readFileSync(transportGapPath,'utf8');
    const baselinePath=path.join(workspace,'.studio','controller-baselines','20261028-review-materials','manifest.json');
    const baseline=JSON.parse(fs.readFileSync(baselinePath,'utf8').replace(/^\uFEFF/,''));
    const store=new RunStore(path.join(workspace,'.studio','material-readiness'));
    const workflow=new Workflow(store);
    const run=workflow.create({workspaceRoot:workspace,mode:'audit',taskPrompt:'Task2 FULL CURRENT 19-FILE AUDIT including latest Java and concurrent transport/owned cleanup repair: review every selected task file and dependencies. Read and verify this actual controller acceptance gap, not just fixture tests: '+acceptanceGap,
        scope:'All 19 Task2 files including full duplex transport, owned process cleanup, native continuation repairs and actual Java target acceptance gap: source log packages, nested/static imports, bounded direct context, declared frontier and supplements without test replay. Full selected source/tests/direct dependencies required; whole-project semantics not certified. Baseline dirty changes are context, not attributed to Task2.',
        verifyCommand:'npm test',devProvider:'codex',reviewProvider:'antigravity',reviewModel:'gemini-3.8-flash-high',reviewReasoningEffort:'high',reviewMaterials:{paths:taskPaths},maxRounds:1,cleanRoundsRequired:1});
    const before=await M.manifest(workspace),snapshot=await sourceSnapshot(workspace);
    const startedAt=new Date().toISOString();
    const result=await execute('pwsh',['-NoProfile','-Command',run.config.verifyCommand],{cwd:workspace,timeoutMs:600000});
    const evidence=result.stdout+'\n'+result.stderr;
    const artifact='tests-readiness.txt';fs.writeFileSync(store.file('runs',run.id,artifact),evidence);
    const after=await M.manifest(workspace),afterSnapshot=await sourceSnapshot(workspace);
    run.testGate={status:result.code===0&&M.same(before,after)&&snapshot===afterSnapshot?'PASS':'FAIL',exitCode:result.code,artifact,evidenceDigest:hash(evidence),
        beforeSnapshot:snapshot,snapshot:afterSnapshot,command:run.config.verifyCommand,output:evidence.slice(-16000),truncated:evidence.length>16000,
        at:new Date().toISOString(),startedAt,sourceChanged:!M.same(before,after)||snapshot!==afterSnapshot,materialSourceIdentity:after.snapshot};
    store.save('runs',run);
    if(run.testGate.status!=='PASS')throw Error('ACTUAL_GATE_FAILED_OR_SOURCE_CHANGED: '+store.file('runs',run.id,artifact));
    let material;
    try {material=await workflow.prepareReviewMaterials(run,afterSnapshot,new AbortController().signal,()=>workflow.reviewPrompt(run,afterSnapshot));}
    catch(error){
        if(!/^REVIEW_MATERIALS_INCOMPLETE/.test(error.message)||!run.reviewMaterials)throw error;
        material=JSON.parse(fs.readFileSync(store.file('runs',run.id,run.reviewMaterials.artifact),'utf8'));
    }
    const supplied=material.parts.flatMap(p=>p.prompt.split('\n').filter(l=>l.startsWith('SOURCE_FILE_DATA ')).map(l=>JSON.parse(l.slice(17))));
    for(const file of material.manifest.complete?material.manifest.files:[]){
        const chunks=supplied.filter(c=>c.path===file.path).sort((a,b)=>a.startLine-b.startLine);
        let next=1;for(const c of chunks){if(c.startLine!==next||c.endLine!==c.startLine+c.lines.length-1)throw Error('NONCONTIGUOUS_SOURCE: '+file.path);next=c.endLine+1;}
        const raw=fs.readFileSync(M.safeFile(workspace,file.path));
        if(hash(raw)!==file.sha256||JSON.stringify(chunks.flatMap(c=>c.lines))!==JSON.stringify(raw.toString('utf8').split(/\r\n|\n|\r/)))throw Error('INCOMPLETE_SOURCE: '+file.path);
    }
    if(!M.same(after,await M.manifest(workspace))||afterSnapshot!==await sourceSnapshot(workspace))throw Error('SOURCE_CHANGED_DURING_ACCEPTANCE');
    const record={status:material.manifest.complete?'MATERIAL_READY_PENDING_CONTROLLER_RESTART_AND_REAL_FLASH_REVIEW':'MATERIALS_BLOCKED',liveReviewAccepted:false,runId:run.id,
        method:'Fresh independently executed npm gate, explicit full Task2 audit; actual current files reconstructed from all inline chunks. No provider invoked.',
        originalHead:baseline.head,baselineManifestSha256:hash(fs.readFileSync(baselinePath)),
        gate:run.testGate,gateArtifact:store.file('runs',run.id,artifact),materialArtifact:store.file('runs',run.id,run.reviewMaterials.artifact),
        requiredTaskFiles:taskPaths,requiredFilesAllSupplied:taskPaths.every(p=>material.manifest.files.some(f=>f.path===p&&f.status==='SUPPLIED')),
        sourceReconstructionPassed:material.manifest.complete,binding:material.manifest.binding,complete:material.manifest.complete,
        selectedFiles:material.manifest.files.length,chunks:material.manifest.chunks.length,
        parts:material.manifest.parts,files:material.manifest.files,gaps:material.manifest.gaps,requiredReferences:material.manifest.requiredReferences,
        coverage:material.manifest.coverage,contextFrontier:material.manifest.contextFrontier,
        optionalContextReferences:material.manifest.externalReferences.filter(r=>r.reason==='DOCUMENTATION_NAVIGATION_NOT_REQUIRED_SOURCE'),testSelection:material.manifest.testSelection,
        remaining:'Controller must restart the existing Studio after terminal and perform an actual Flash/high full-task audit through this new material flow. Earlier first-run approval did not waive the controller gap.'};
    const recordPath=path.join(reportDir,'review-materials-real-readiness.json');
    if(fs.existsSync(recordPath))fs.copyFileSync(recordPath,path.join(reportDir,'review-materials-real-readiness-history-'+Date.now()+'.json'));
    fs.writeFileSync(recordPath,JSON.stringify(record,null,2)+'\n');
    console.log(JSON.stringify({runId:run.id,complete:record.complete,selectedFiles:record.selectedFiles,chunks:record.chunks,parts:record.parts.map(p=>p.promptChars),gate:run.testGate.status,liveReviewAccepted:false}));
    if(!record.complete)process.exitCode=1;
}
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1;});
module.exports={taskPaths};

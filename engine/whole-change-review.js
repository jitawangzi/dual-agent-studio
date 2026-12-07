'use strict';
// One task, one native review. These artifacts identify scope; hashes do not
// establish understanding. Never feed this scope through the legacy packer.
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const {spawnSync}=require('child_process');
const {hash}=require('./run-store');
const MODE='whole-workspace-change', VERSION=1;
// Closed catalog: an inaccessible artifact can never be configured as accepted.
const ENVIRONMENT_LIMITATIONS=['Owned loopback tests do not establish deployed E2E behavior','Microbenchmarks do not establish production SLA'];
const posix=s=>s.replace(/\\/g,'/');
const key=s=>process.platform==='win32'?s.toLowerCase():s;
function command(root,args,ok=[0],input) {
    const r=spawnSync('git',['-c',`safe.directory=${posix(root)}`,...args],{cwd:root,windowsHide:true,encoding:null,input,timeout:60000,maxBuffer:256*1024*1024,env:{...process.env,GIT_OPTIONAL_LOCKS:'0'}});
    if(r.error||!ok.includes(r.status))throw Error('WHOLE_REVIEW_GIT_FAILED: '+args[0]+' '+(r.error?.message||r.stderr?.toString()||r.status));
    return r.stdout;
}
function safePath(root,relative) {
    root=path.resolve(root);
    if(!relative||relative.includes('\0')||path.isAbsolute(relative)||relative.split(/[\\/]/).some(p=>p==='..'||p===''))throw Error('WHOLE_REVIEW_UNSAFE_PATH');
    const absolute=path.resolve(root,relative);
    if(!key(absolute).startsWith(key(root+path.sep)))throw Error('WHOLE_REVIEW_UNSAFE_PATH');
    // No traversal through directory symlinks/junctions into unbound repositories.
    let parent=path.dirname(absolute);
    while(key(parent)!==key(root)){if(path.dirname(parent)===parent)throw Error('WHOLE_REVIEW_UNSAFE_PATH');if(fs.existsSync(parent)&&fs.lstatSync(parent).isSymbolicLink())throw Error('WHOLE_REVIEW_SYMLINK_PARENT: '+relative);parent=path.dirname(parent);}
    return absolute;
}
function discover(workspace,explicit=[]) {
    if(!Array.isArray(explicit)||explicit.some(r=>typeof r!=='string'))throw Error('INVALID_REVIEW_REPOSITORIES');
    const roots=new Set(),seen=new Set();
    const walk=directory=>{
        const real=fs.realpathSync(directory);if(seen.has(key(real)))return;seen.add(key(real));
        if(fs.existsSync(path.join(real,'.svn')))throw Error('WHOLE_REVIEW_SVN_UNSUPPORTED: '+real+'; no SVN approval is possible in this mode yet.');
        if(fs.existsSync(path.join(real,'.git')))roots.add(real);
        for(const entry of fs.readdirSync(real,{withFileTypes:true})){
            if(!entry.isDirectory()||entry.isSymbolicLink()||['.git','.svn','.studio','.ai-workspace','node_modules','.venv'].includes(entry.name))continue;
            walk(path.join(real,entry.name));
        }
    };
    for(const input of [workspace,...explicit])walk(fs.realpathSync(input));
    const top=command(workspace,['rev-parse','--show-toplevel']).toString().trim();
    if(key(fs.realpathSync(top))!==key(workspace))throw Error('WHOLE_REVIEW_ROOT_AMBIGUOUS: workspace must be a real repository root');
    return [...roots].sort();
}
function blob(directory,bytes) {
    const sha256=hash(bytes),file=path.join(directory,'blobs',sha256);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    if(!fs.existsSync(file))fs.writeFileSync(file,bytes,{flag:'wx'});
    else if(hash(fs.readFileSync(file))!==sha256)throw Error('WHOLE_REVIEW_BLOB_DRIFT');
    return {sha256,bytes:bytes.length};
}
function capture(workspace,repositories,directory,ownership=[],stageReceipt) {
    if(!Array.isArray(ownership)||ownership.some(e=>!e||typeof e.root!=='string'||typeof e.path!=='string'))throw Error('INVALID_TASK_OWNERSHIP');
    const roots=discover(workspace,repositories),result={version:VERSION,workspace,roots:[]};
    for(const root of roots){
        const head=command(root,['rev-parse','--verify','HEAD']).toString().trim();
        const stage=command(root,['ls-files','--stage','-z']);
        const status=command(root,['status','--porcelain=v1','-z','--untracked-files=all']);
        const indexPath=command(root,['rev-parse','--git-path','index']).toString().trim();
        const indexAbsolute=path.resolve(root,indexPath);
        const indexBackup=fs.existsSync(indexAbsolute)?blob(directory,fs.readFileSync(indexAbsolute)):null;
        const index=[],worktree=[];
        const objects=new Map();
        const oids=[...new Set(stage.toString('utf8').split('\0').filter(Boolean).map(row=>/^(?!160000)\d+ ([a-f0-9]+) 0\t/.exec(row)?.[1]).filter(Boolean))];
        if(oids.length){
            const bytes=command(root,['cat-file','--batch'],[0],oids.join('\n')+'\n');let offset=0;
            for(const oid of oids){const end=bytes.indexOf(10,offset),header=bytes.subarray(offset,end).toString(),m=/^([a-f0-9]+) blob (\d+)$/.exec(header);if(!m||m[1]!==oid)throw Error('WHOLE_REVIEW_INDEX_OBJECT_MISSING');const size=Number(m[2]);offset=end+1;objects.set(oid,blob(directory,bytes.subarray(offset,offset+size)));offset+=size+1;}
            if(offset!==bytes.length)throw Error('WHOLE_REVIEW_INDEX_OBJECT_INVALID');
        }
        for(const row of stage.toString('utf8').split('\0').filter(Boolean)){
            const match=/^(\d+) ([a-f0-9]+) (\d)\t([\s\S]+)$/.exec(row);
            if(!match||match[3]!=='0')throw Error('WHOLE_REVIEW_UNMERGED_INDEX');
            const [,mode,oid,,relative]=match;
            if(mode==='160000'){
                const child=safePath(root,relative);
                if(!roots.some(r=>key(r)===key(child)))throw Error('WHOLE_REVIEW_SUBMODULE_UNAVAILABLE: '+child);
                index.push({path:relative,mode,oid,kind:'gitlink'});continue;
            }
            index.push({path:relative,mode,oid,kind:'file',...objects.get(oid)});
        }
        const listing=command(root,['ls-files','--cached','--others','--exclude-standard','-z']).toString('utf8').split('\0').filter(Boolean);
        for(const entry of ownership.filter(e=>key(path.resolve(e.root))===key(root))){safePath(root,entry.path);listing.push(entry.path);}
        for(const relative of [...new Set(listing)].sort()){
            if(roots.some(r=>key(r)===key(path.resolve(root,relative))))continue; // Bound nested repositories have their own frozen inventory, including gitlinks.
            if(/^(\.studio|\.ai-workspace)(\/|$)/.test(relative)){
                if(index.some(e=>e.path===relative))throw Error('WHOLE_REVIEW_TRACKED_INTERNAL_ARTIFACT: '+relative);
                continue;
            }
            const absolute=safePath(root,relative);
            if(!index.some(e=>e.path===relative)&&!ownership.some(e=>key(path.resolve(e.root))===key(root)&&e.path===relative)&&require('./whole-review-stage').ownedUntracked(absolute,stageReceipt))continue;
            let stat;try{stat=fs.lstatSync(absolute);}catch(e){if(e.code==='ENOENT')continue;throw e;}
            if(stat.isDirectory())throw Error('WHOLE_REVIEW_UNBOUND_DIRECTORY: '+absolute);
            const link=stat.isSymbolicLink();
            worktree.push({path:relative,kind:link?'symlink':'file',mode:link?'120000':(stat.mode&0o111?'100755':'100644'),...blob(directory,link?Buffer.from(fs.readlinkSync(absolute)):fs.readFileSync(absolute))});
        }
        index.sort((a,b)=>a.path.localeCompare(b.path));
        result.roots.push({root,head,index,worktree,status:require('./whole-review-stage').sourceStatus(status,root,stageReceipt).toString('base64'),indexBackup});
    }
    // Freeze even the raw index, including stat cache. All our Git reads disable
    // optional locks; reviewer-triggered refreshes must not evade the freeze.
    result.identity=hash(JSON.stringify(result.roots));
    return result;
}
function write(directory,name,value){const file=path.join(directory,name);fs.writeFileSync(file,JSON.stringify(value,null,2));return {artifact:name,digest:hash(fs.readFileSync(file))};}
function read(directory,ref){if(!ref||path.basename(ref.artifact)!==ref.artifact)throw Error('WHOLE_REVIEW_BASELINE_MISSING');const bytes=fs.readFileSync(path.join(directory,ref.artifact));if(hash(bytes)!==ref.digest)throw Error('WHOLE_REVIEW_ARTIFACT_DRIFT');return JSON.parse(bytes);}
function taskBinding(run){return hash(JSON.stringify({workspace:run.workspaceRoot,repositories:run.config.reviewRepositories,ownership:run.config.taskOwnership,task:run.taskPrompt,scope:run.config.scope,criteria:run.acceptanceCriteria,command:run.config.verifyCommand,provider:run.config.reviewProvider,model:run.config.reviewModel,effort:run.config.reviewReasoningEffort}));}
function stableCapture(run,directory){const a=capture(run.workspaceRoot,run.config.reviewRepositories,directory,run.config.taskOwnership,run.wholeReviewStages),b=capture(run.workspaceRoot,run.config.reviewRepositories,directory,run.config.taskOwnership,run.wholeReviewStages);if(a.identity!==b.identity)throw Error('WHOLE_REVIEW_SOURCE_DRIFT_DURING_CAPTURE');return a;}
function baseline(run,directory) {
    if(run.wholeTaskBaseline)return read(directory,run.wholeTaskBaseline);
    if(run.continuation||run.history?.length||run.currentDevSubmission)throw Error('WHOLE_REVIEW_BASELINE_AMBIGUOUS');
    if(run.config.reviewBaseline){
        const ref=run.config.reviewBaseline;
        if(run.mode!=='audit'||!run.config.taskOwnership||!ref||typeof ref.path!=='string'||!path.isAbsolute(ref.path)||!/^[a-f0-9]{64}$/.test(ref.digest||''))throw Error('WHOLE_REVIEW_IMPORT_REQUIRES_EXACT_SCOPE');
        const bytes=fs.readFileSync(ref.path);if(hash(bytes)!==ref.digest)throw Error('WHOLE_REVIEW_BASELINE_DIGEST_MISMATCH');
        const state=JSON.parse(bytes),source=path.dirname(ref.path);
        if(state.version!==VERSION||key(state.workspace)!==key(run.workspaceRoot)||state.taskBinding!==taskBinding(run)||!Array.isArray(state.roots)||state.identity!==hash(JSON.stringify(state.roots)))throw Error('WHOLE_REVIEW_IMPORTED_BASELINE_INVALID');
        const seen=new Set();
        for(const root of state.roots){
            if(seen.has(key(root.root))||!Array.isArray(root.index)||!Array.isArray(root.worktree))throw Error('WHOLE_REVIEW_IMPORTED_BASELINE_INVALID');seen.add(key(root.root));
            for(const plane of ['index','worktree']){
                const paths=new Set();
                for(const entry of root[plane]){
                    safePath(root.root,entry.path);if(paths.has(entry.path))throw Error('WHOLE_REVIEW_IMPORTED_BASELINE_INVALID');paths.add(entry.path);
                    if(entry.kind!=='gitlink'&&!/^[a-f0-9]{64}$/.test(entry.sha256||''))throw Error('WHOLE_REVIEW_IMPORTED_BASELINE_INVALID');
                }
            }
            for(const entry of [...root.index,...root.worktree,root.indexBackup].filter(e=>e?.sha256)){
                if(!/^[a-f0-9]{64}$/.test(entry.sha256))throw Error('WHOLE_REVIEW_IMPORTED_BASELINE_INVALID');
                const content=fs.readFileSync(path.join(source,'blobs',entry.sha256));if(hash(content)!==entry.sha256||content.length!==entry.bytes)throw Error('WHOLE_REVIEW_BLOB_DRIFT');blob(directory,content);
            }
        }
        inventory(state,stableCapture(run,directory),run.config.taskOwnership);
        run.wholeTaskBaseline=write(directory,'whole-task-start.json',state);return state;
    }
    const state={...stableCapture(run,directory),taskBinding:taskBinding(run)};
    run.wholeTaskBaseline=write(directory,'whole-task-start.json',state);return state;
}
function inventory(before,after,ownership) {
    if(JSON.stringify(before.roots.map(r=>[r.root,r.head]))!==JSON.stringify(after.roots.map(r=>[r.root,r.head])))throw Error('WHOLE_REVIEW_REPOSITORY_OR_HEAD_DRIFT');
    if(ownership!==undefined&&(!Array.isArray(ownership)||ownership.some(e=>!e||typeof e.root!=='string'||typeof e.path!=='string')))throw Error('INVALID_TASK_OWNERSHIP');
    const changes=[];
    for(let i=0;i<before.roots.length;i++)for(const plane of ['worktree','index']){
        const a=new Map(before.roots[i][plane].map(e=>[e.path,e])),b=new Map(after.roots[i][plane].map(e=>[e.path,e]));
        for(const file of [...new Set([...a.keys(),...b.keys()])].sort()){
            if(JSON.stringify(a.get(file))===JSON.stringify(b.get(file)))continue;
            const root=before.roots[i].root;
            if(ownership&&!ownership.some(e=>key(path.resolve(e.root))===key(root)&&e.path===file))throw Error('WHOLE_REVIEW_OWNERSHIP_AMBIGUOUS: '+root+'/'+file);
            changes.push({id:`change-${changes.length+1}`,root,plane,path:file,operation:!a.has(file)?'ADD':!b.has(file)?'DELETE':'MODIFY',before:a.get(file)||null,after:b.get(file)||null});
        }
    }
    // Renames remain explicit delete+add entries, including non-identical moves.
    for(const c of changes.filter(c=>c.operation==='ADD'))c.renameCandidates=changes.filter(d=>d.root===c.root&&d.plane===c.plane&&d.operation==='DELETE'&&d.before.sha256&&d.before.sha256===c.after.sha256).map(d=>d.path);
    return changes;
}
function bytesFor(directory,entry){if(!entry)return Buffer.alloc(0);if(entry.kind==='gitlink')return Buffer.from(entry.oid+'\n');const file=path.join(directory,'blobs',entry.sha256),bytes=fs.readFileSync(file);if(hash(bytes)!==entry.sha256)throw Error('WHOLE_REVIEW_BLOB_DRIFT');return bytes;}
function prepare(run,directory,current) {
    const before=read(directory,run.wholeTaskBaseline),changes=inventory(before,current,run.config.taskOwnership);
    if(before.taskBinding!==taskBinding(run))throw Error('WHOLE_REVIEW_TASK_BINDING_DRIFT');
    const prefix=`whole-round-${run.round}-${crypto.randomUUID()}`;
    const diffName=prefix+'.diff',diffPath=path.join(directory,diffName),out=fs.openSync(diffPath,'wx');
    try{for(const c of changes){
        fs.writeSync(out,Buffer.from('\n# '+JSON.stringify({id:c.id,root:c.root,plane:c.plane,path:c.path,before:c.before,after:c.after})+'\n'));
        // Exact bytes live in immutable content-addressed blobs; native git creates
        // the diff without touching the real repository, index or worktree.
        const oldBytes=bytesFor(directory,c.before),newBytes=bytesFor(directory,c.after);
        const oldPath=path.join(directory,'blobs',hash(oldBytes)),newPath=path.join(directory,'blobs',hash(newBytes));
        blob(directory,oldBytes);blob(directory,newBytes);
        fs.writeSync(out,command(run.workspaceRoot,['diff','--no-index','--no-ext-diff','--no-textconv','--binary','--',oldPath,newPath],[0,1]));
    }}finally{fs.closeSync(out);}
    const limitations=['Coverage is self-reported, never inferred from hashes.','Git-ignored files require exact taskOwnership root/path entries declared at task start; tracked generated/binary files are included automatically. Declare additional real repository roots explicitly.','Symlink targets are recorded as link text and never traversed. Binary and generated changes require appropriate validation; report gaps honestly.','SVN working copies are explicitly unsupported and fail before development/review; no partial Git-only approval.'];
    const manifest={version:VERSION,reviewMode:MODE,baseline:run.wholeTaskBaseline,startIdentity:before.identity,endIdentity:current.identity,
        roots:current.roots.map(r=>({root:r.root,head:r.head})),changes,completeFileInventory:current.roots.map(r=>({root:r.root,worktree:r.worktree,index:r.index})),
        rawIndexIdentities:current.roots.map((r,i)=>({root:r.root,before:before.roots[i].indexBackup,after:r.indexBackup})),
        priorDirty:before.roots.map(r=>({root:r.root,status:r.status})),ownershipPolicy:run.config.taskOwnership?'explicit exact root/path allowlist; unexpected deltas fail':'All index/worktree deltas since captured task start belong to this isolated task; pre-existing dirty bytes remain the baseline.',
        diff:{artifact:diffName,digest:hash(fs.readFileSync(diffPath))},limitations};
    const ref=write(directory,prefix+'.json',manifest);
    return {manifest,ref,current};
}
function binding(run){return hash(JSON.stringify({config:run.config,task:run.taskPrompt,approval:run.approval,criteria:run.acceptanceCriteria,decisions:run.decisions,gate:run.testGate,baseline:run.wholeTaskBaseline,session:run.reviewSessionId,bugs:run.bugs,schema:require('./agy-review-output').reviewOutput('whole').policy,stages:run.wholeReviewStages}));}
function validate(report,material,run) {
    if(!report||report.reviewMode!==MODE||report.scopeIdentity!==material.ref.digest||!['APPROVED','REJECTED','NEEDS_DECISION'].includes(report.verdict)||typeof report.scopeComplete!=='boolean'||typeof report.acceptanceComplete!=='boolean'||typeof report.summary!=='string'||!report.summary.trim()||!Array.isArray(report.issues)||!Array.isArray(report.verifications)||!Array.isArray(report.coverage)||!report.coverage.length||!Array.isArray(report.limitations)||!Array.isArray(report.changeReviews)||typeof report.crossFileAnalysis!=='string'||!report.crossFileAnalysis.trim())throw Error('INVALID_WHOLE_REVIEW_SCHEMA');
    if(['materialPart','reconciliation','checkpointAcknowledgement'].some(k=>Object.hasOwn(report,k)))throw Error('INVALID_WHOLE_REVIEW_SEGMENTED_OUTPUT');
    const ids=new Set();
    if(report.limitations.some(s=>typeof s!=='string'||!s.trim())||(report.acceptanceChecks!==undefined&&!Array.isArray(report.acceptanceChecks)))throw Error('INVALID_WHOLE_REVIEW_SCHEMA');
    for(const issue of report.issues)for(const field of ['file','lineRange','problem','evidence','acceptance','fixSuggestion'])if(typeof issue?.[field]!=='string'||!issue[field].trim())throw Error('INVALID_WHOLE_REVIEW_FINDING: '+field);
    for(const c of report.changeReviews){if(!material.manifest.changes.some(e=>e.id===c.id)||ids.has(c.id)||!['CHECKED','BLOCKED'].includes(c.status)||typeof c.evidence!=='string'||!c.evidence.trim())throw Error('INVALID_WHOLE_REVIEW_COVERAGE');ids.add(c.id);}
    if(ids.size!==material.manifest.changes.length)throw Error('WHOLE_REVIEW_SCOPE_INCOMPLETE');
    const pending=run.bugs.filter(b=>b.status!=='VERIFIED_CLOSED');
    for(const bug of pending)if(!report.issues.some(i=>i.id===bug.id)&&!report.verifications.some(v=>v.id===bug.id))throw Error('WHOLE_REVIEW_UNRESOLVED_ISSUE_OMITTED');
    if(!Object.hasOwn(report,'acceptedLimitations')||!Array.isArray(report.acceptedLimitations))throw Error('INVALID_WHOLE_REVIEW_SCHEMA: explicit acceptedLimitations required');
    if(new Set(report.acceptedLimitations).size!==report.acceptedLimitations.length||report.acceptedLimitations.some(s=>!ENVIRONMENT_LIMITATIONS.includes(s)||!run.config.acceptedReviewLimitations?.includes(s)||!report.limitations.includes(s)))throw Error('WHOLE_REVIEW_UNACCEPTED_LIMITATION');
    if(report.scopeComplete&&report.changeReviews.some(c=>c.status==='BLOCKED'))throw Error('WHOLE_REVIEW_BLOCKED_SCOPE_CONTRADICTORY');
    if((!report.scopeComplete||report.changeReviews.some(c=>c.status!=='CHECKED'))&&report.verdict!=='NEEDS_DECISION')throw Error('WHOLE_REVIEW_SCOPE_INCOMPLETE');
    if(report.verdict==='APPROVED'&&(!report.acceptanceComplete||report.limitations.some(s=>!(report.acceptedLimitations||[]).includes(s))||report.issues.length))throw Error('WHOLE_REVIEW_APPROVAL_CONTRADICTORY');
    return report;
}
function prompt(run,material,directory) {
    return `WHOLE_WORKSPACE_CHANGE_REVIEW: ONE independent native invocation reviews ALL task modifications and cross-file behavior. Multiple read-only local tool reads in this invocation are allowed. No delegation, edits, commits, external server/DB access or additional review/summary stages.
Requirements: ${run.taskPrompt}
Scope: ${run.config.scope}
Structured acceptance criteria: ${JSON.stringify(run.acceptanceCriteria||[])}
For every criterion return acceptanceChecks [{id,result:"PASS|FAIL|BLOCKED",evidence}]. Include precise actionable issues {id (only existing),file,lineRange,severity:"LOW|MEDIUM|HIGH|CRITICAL",problem,evidence,acceptance,fixSuggestion}. Verify every unresolved prior issue explicitly {id,result:"RESOLVED|UNRESOLVED|DISPUTED",evidence}; omission never closes it.
Known issues: ${JSON.stringify(run.bugs)}
Human decisions: ${JSON.stringify(run.decisions||[])}
Task manifest (read ENTIRE JSON, full change inventory and baseline/current file inventories): ${path.join(directory,material.ref.artifact)}
Exact task delta (read ENTIRE diff, ALL index and worktree entries): ${path.join(directory,material.manifest.diff.artifact)}
Each diff block maps to a root, path and plane. ADD/DELETE/mode/rename candidates are explicit in the manifest even when byte diff is empty. Baseline/current complete bytes are in ${path.join(directory,'blobs')} by sha256. Read source at the listed real roots plus relevant tests, specifications and context. Do not recursively expand the entire repository into your prompt. git diff HEAD alone includes prior dirt and omits new files; use captured task delta as authority. A hash proves identity only, never understanding. All task changes remain in scope after fixes, including unresolved prior findings.
Exact canonical IDs: read inventory.json beside the task manifest. Use each changes[].id exactly once; never invent root:path:plane aliases, both planes, or entries absent from changes.
Git reads: use ONLY node "${path.join(directory,'git-read.js')}" <repository-number> <operation>. Read git-read.json for the numbered real repository roots. Operations are status, diff (worktree), staged (complete cached delta), entries. This invocation-local helper explicitly selects a byte-exact index snapshot for EACH repository and disables optional locks; it does not depend on AGY tool environment inheritance. Never invoke Git directly, refresh/update an index, change routing/environment, or edit the helper/snapshots. The captured task delta remains authoritative. A denied helper/material read is blocking; do not bypass it. Original indexes and snapshots remain frozen; this is not an OS write sandbox.
Accepted environment limitations (only these exact strings may be acknowledged in acceptedLimitations; required unreadable material is always blocking): ${JSON.stringify(run.config.acceptedReviewLimitations||[])}
Always return acceptedLimitations explicitly, including [] when none are acknowledged.
STRICT RULE on limitations vs verdict: ANY entry in limitations that is NOT also present verbatim in acceptedLimitations (which may ONLY contain exact verbatim strings from Accepted environment limitations above) strictly FORBIDS verdict:"APPROVED" and fails validation (WHOLE_REVIEW_APPROVAL_CONTRADICTORY).
- If an unaccepted evidence gap or unreadable material prevents approval, record it in limitations and return verdict:"NEEDS_DECISION" (or "REJECTED" if bugs exist), NEVER "APPROVED".
- If you conclude verdict:"APPROVED" because the full task delta is checked and criteria pass within the configured test gate, keep limitations:[] and acceptedLimitations:[] (or mirror ONLY exact verbatim strings from Accepted environment limitations in both arrays); put details about which test suites verifyCommand executed, conditional OS skips inside a passing suite, or external deployed tests outside the local gate into coverage and summary, NOT limitations.
Latest test evidence: ${JSON.stringify({...run.testGate,output:undefined})}
Read actual gate artifact in full: ${path.join(directory,run.testGate.artifact)}
Native provider/model/effort requested: ${run.config.reviewProvider}/${run.config.reviewModel}/${run.config.reviewReasoningEffort}.
Permissions: invocation uses AGY plan mode; it has no independently verified OS write sandbox. Do not write. Source/config/gate drift fails approval. Record actual evidence limitations; do not equate passing gate with correctness. Binary/generated or unreadable changes need honest validation constraints. If full scope cannot be reviewed, report scopeComplete:false, verdict:NEEDS_DECISION and limitations. Never truncate and approve.
Return ONLY one complete JSON object matching whole schema: {reviewMode:"${MODE}",scopeIdentity:"${material.ref.digest}",verdict:"APPROVED|REJECTED|NEEDS_DECISION",summary,scopeComplete,acceptanceComplete,coverage:["actual files/checks"],changeReviews:[{id:"exact change ID",status:"CHECKED|BLOCKED",evidence:"specific review evidence; not a hash receipt"}],crossFileAnalysis:"behavior across changed files and relevant callers",limitations:[],acceptedLimitations:[],issues:[],verifications:[],acceptanceChecks:[]}.
APPROVED requires the complete final task scope, every change checked, all criteria satisfied and no unresolved evidence gaps. No part receipts or pagination attestations. Stop after the final response; SUCCESS still requires actual native exit0, stdout EOF and stderr EOF.`;
}
module.exports={MODE,VERSION,ENVIRONMENT_LIMITATIONS,command,discover,capture,stableCapture,baseline,inventory,prepare,read,binding,taskBinding,validate,prompt};

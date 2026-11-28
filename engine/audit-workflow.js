'use strict';
const {applyChecklist,auditGaps,supplementVersion}=require('./audit-assignment');
const closureActions=require('./audit-closure-actions');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const { trackedCall, interruptOpenAttempts } = require('./call-ledger');
const { ensureBudget, startActiveTracking, stopActiveTracking, recoverBudget, remainingBudget } = require('./execution-budget');
const {evidenceRefs, coverageDetails, evidenceInstructions}=require('./review-evidence');
const { invokeAgent, execute } = require('./process-runner');
const { sourceSnapshot, parseObject } = require('./workflow');
const { now, hash, workspaceKey } = require('./run-store');
const { normalizeReviewer } = require('./audit-config');
const { checkReviewers } = require('./agent-health');
const { applyTriage, canRepair, presentAudit } = require('./audit-triage');
const { createVerification, driveVerification } = require('./finding-verification');
const { buildManifest } = require('./source-manifest');
const { buildTargetedPlan } = require('./targeted-review-plan');

function text(value, field) {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`INVALID_AUDIT: ${field} is required`);
    return value.trim();
}
function limit(value, fallback, max) {
    const n = value === undefined ? fallback : Number(value);
    if (!Number.isInteger(n) || n < 1 || n > max) throw new Error('INVALID_AUDIT_LIMIT');
    return n;
}
function parseReport(answer, snapshot, checklist=[]) {
    const report = parseObject(answer);
    if (typeof report.scopeComplete !== 'boolean' || !Array.isArray(report.coverage) || !Array.isArray(report.findings) || report.findings.length > 200) throw new Error('INVALID_AUDIT_REPORT');
    const summary = text(report.summary, 'summary');
    const coverage = report.coverage.map(v => text(v, 'coverage'));
    if (report.scopeComplete && !coverage.length) throw new Error('INVALID_AUDIT_COVERAGE');
    const findings = report.findings.map(f => {
        if (!f || !['BUG','RISK','SUGGESTION','QUESTION'].includes(f.category) || !['LOW','MEDIUM','HIGH','CRITICAL'].includes(f.severity)) throw new Error('INVALID_AUDIT_FINDING');
        const file = text(f.file, 'file').replace(/\\/g, '/');
        if (path.isAbsolute(file) || /^[a-z]:/i.test(file) || file.split('/').includes('..')) throw new Error('INVALID_FINDING_PATH');
        return { evidenceRefs:evidenceRefs(f.evidenceRefs,null,snapshot), category: f.category, severity: f.severity, file,
            lineRange: typeof f.lineRange === 'string' ? f.lineRange : '', problem: text(f.problem,'problem'),
            evidence: text(f.evidence,'evidence'), acceptance: text(f.acceptance,'acceptance'),
            fixSuggestion: typeof f.fixSuggestion === 'string' ? f.fixSuggestion : '' };
    });
    return applyChecklist({summary, taskChecks:report.taskChecks, coverageDetails:coverageDetails(report.coverageDetails,report.scopeComplete), scopeComplete: report.scopeComplete, coverage, findings},checklist);
}
function aggregate(record) {
    const groups = new Map();
    const severity = ['LOW','MEDIUM','HIGH','CRITICAL'];
    for (const reviewer of record.reviewers) {
        if (reviewer.status !== 'COMPLETED') continue;
        for (const f of reviewer.report.findings) {
            const key = hash([f.category, process.platform === 'win32' ? f.file.toLowerCase() : f.file,
                f.problem.toLowerCase().replace(/\s+/g,' ')].join('\n'));
            let item = groups.get(key);
            if (!item) { item = { ...f, id: `F-${key.slice(0,20)}`, sources: [] }; groups.set(key,item); }
            if (severity.indexOf(f.severity) > severity.indexOf(item.severity)) item.severity = f.severity;
            item.sources.push({ reviewerId: reviewer.id, reviewerName: reviewer.name, provider: reviewer.provider,
                model: reviewer.model, ...f });
        }
    }
    return [...groups.values()];
}
function ensureReviewersStopped(record) {
    const processes=[...record.reviewers,...(record.closureTests||[]),...(record.verificationRuns||[]).flatMap(run=>[run,...run.items])];
    for (const reviewer of processes) if (reviewer.activePid) {
        let alive = false;
        try { process.kill(reviewer.activePid, 0); alive = true; } catch (error) { if (error.code !== 'ESRCH') alive = true; }
        if (alive) throw new Error('PREVIOUS_PROCESS_STILL_RUNNING');
        reviewer.activePid = null;
    }
}
function detectGitChangedFiles(workspaceRoot) {
    try {
        const gitOpts = {
            cwd: workspaceRoot, windowsHide: true, encoding: 'utf8', timeout: 15000,
            env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
        };
        const res = spawnSync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'], gitOpts);
        if (res.status !== 0) return { isGit: false, files: [], source: 'none' };
        const files = (res.stdout || '').split(/\r?\n/).filter(Boolean).map(line => {
            let p = line.slice(3).trim();
            if (p.includes(' -> ')) p = p.split(' -> ').pop().trim();
            return p.replace(/^"|"$/g, '').replace(/\\/g, '/');
        }).filter(p => p && !p.startsWith('.studio/') && !p.startsWith('.ai-workspace/'));
        if (files.length) return { isGit: true, files: [...new Set(files)], source: 'working-tree' };
        let last = spawnSync('git', ['-c', 'core.quotepath=false', 'diff', '--name-only', 'HEAD~1..HEAD'], gitOpts);
        if (last.status !== 0) {
            // Single-commit repository fallback
            last = spawnSync('git', ['-c', 'core.quotepath=false', 'show', '--name-only', '--pretty=format:', 'HEAD'], gitOpts);
        }
        const prevFiles = last.status === 0
            ? (last.stdout || '').split(/\r?\n/).map(s => s.trim().replace(/^"|"$/g, '').replace(/\\/g, '/')).filter(p => p && !p.startsWith('.studio/') && !p.startsWith('.ai-workspace/'))
            : [];
        return { isGit: true, files: [...new Set(prevFiles)], source: prevFiles.length ? 'last-commit' : 'clean' };
    } catch {
        return { isGit: false, files: [], source: 'none' };
    }
}
class AuditWorkflow {
    constructor(store, {agent=invokeAgent, command=execute, snapshot=sourceSnapshot, catalog={}, preflight=checkReviewers, emit=()=>{}} = {}) {
        this.store=store; this.agent=agent; this.snapshot=snapshot; this.catalog=catalog; this.emit=emit; this.active=null;
        this.preflight=preflight;
        this.command=command;
    }
    save(record) { this.store.save('audits',record); this.emit('audit_update',{id:record.id,workspaceRoot:record.workspaceRoot,status:record.status}); }
    hasLiveClosureTest(){
        return this.store.list('audits').some(a=>(a.closureTests||[]).some(g=>{if(!g.activePid)return false;try{process.kill(g.activePid,0);return true;}catch(e){return e.code!=='ESRCH';}}));
    }
    acceptClosure(id,input){return closureActions.acceptClosure(this,id,input);}
    testClosure(id,input){return closureActions.testClosure(this,id,input);}
    recheckClosure(id,input){return closureActions.recheckClosure(this,id,input);}
    triage(id,input){
        if(this.active)throw new Error('WORKFLOW_BUSY');
        const record=this.store.read('audits',id);ensureReviewersStopped(record);
        applyTriage(record,input);this.save(record);return presentAudit(record);
    }
    recover() {
        for (const record of this.store.list('audits')) {
          let changed=false;
          for(const gate of record.closureTests||[])if(gate.status==='RUNNING'){gate.status='INTERRUPTED';gate.error='服务重启，测试未完成';changed=true;}
          if (['RUNNING','CREATED'].includes(record.status)) {
            record.status='INTERRUPTED'; record.error='服务重启，审核未完成；可在同一源码版本上重试。';
            for (const reviewer of record.reviewers) if (['RUNNING','QUEUED'].includes(reviewer.status)) reviewer.status='INTERRUPTED';
            changed=true;
          }
          for(const run of record.verificationRuns||[])if(['RUNNING','QUEUED'].includes(run.status)){
            run.status='INTERRUPTED';run.error='服务重启，验证未完成；请重新发起验证。';run.finishedAt=now();changed=true;
            if(['RUNNING','QUEUED'].includes(run.reproduction.status))run.reproduction.status='INTERRUPTED';
            for(const item of run.items)if(['RUNNING','QUEUED'].includes(item.status)){item.status='INTERRUPTED';item.error=run.error;}
          }
          if(interruptOpenAttempts(record)>0)changed=true;
          if(recoverBudget(record))changed=true;
          if(changed)this.save(record);
        }
    }
    verify(id,config){
        if(this.active||this.store?.guard?.isBusy())throw new Error('WORKFLOW_BUSY');
        const record=this.store.read('audits',id);ensureReviewersStopped(record);
        if(workspaceKey(config.workspaceRoot)!==record.workspaceKey)throw new Error('AUDIT_WORKSPACE_MISMATCH');
        const run=createVerification(record,config,typeof this.catalog==='function'?this.catalog():this.catalog);
        record.verificationRuns||=[];record.verificationRuns.push(run);this.save(record);
        const lease=this.store?.guard?this.store.guard.acquire({kind:'verification',id,workspaceKey:record.workspaceKey}):null;
        const controller=new AbortController();this.active={id,kind:'verification',verificationId:run.id,controller,promise:null,lease};
        this.active.promise=(async()=>{
            try {
                if (lease) await lease;
                await driveVerification(this,record,run,controller.signal);
            } catch (err) {
                run.status='FAILED';run.error=err.message;this.save(record);
            }
        })().finally(()=>{this.active?.lease?.release?.();this.active=null;this.emit('audit_idle',{id});});return run;
    }
    create(config) {
        if (this.active) throw new Error('WORKFLOW_BUSY');
        const workspaceRoot=fs.realpathSync(text(config.workspaceRoot,'workspaceRoot'));
        if (!fs.statSync(workspaceRoot).isDirectory()) throw new Error('INVALID_WORKSPACE');
        if (!Array.isArray(config.reviewers) || !config.reviewers.length || config.reviewers.length>8) throw new Error('INVALID_REVIEWER_COUNT');
        const catalog=typeof this.catalog==='function'?this.catalog():this.catalog;
        let effectiveScope = config.scope || '自有源码、测试和配置';
        let gitDiffFiles = null;
        if (config.scopeMode === 'git-diff') {
            const detected = detectGitChangedFiles(workspaceRoot);
            gitDiffFiles = detected;
            if (!detected.isGit) {
                throw new Error('NOT_A_GIT_REPOSITORY: 当前目录不是 Git 仓库，请切换为「审整个工程」或指定自定义范围。');
            }
            if (!detected.files.length) {
                throw new Error('NO_GIT_CHANGES_FOUND: 当前仓库没有任何 Git 改动文件，请切换为「审整个工程」或指定自定义范围。');
            }
            const listed = detected.files.slice(0, 60).join(', ');
            const more = detected.files.length > 60 ? ` 等共 ${detected.files.length} 个文件` : '';
            effectiveScope = `仅审查当前 Git 改动文件（来源: ${detected.source}）：${listed}${more}。可只读查看直接关联调用方与测试。`;
        }
        const record={id:crypto.randomUUID(),schemaVersion:'1.0',workspaceRoot,workspaceKey:workspaceKey(workspaceRoot),
            feature:typeof config.feature==='string'&&config.feature.trim()?config.feature.trim():'并行工程审核',
            commonPrompt:text(config.commonPrompt,'commonPrompt'),scope:text(effectiveScope,'scope'),
            scopeMode:config.scopeMode||'full',...(gitDiffFiles?{gitDiffFiles}:{}),
            concurrency:limit(config.concurrency,3,4),timeoutSeconds:limit(config.timeoutSeconds,1200,7200),
            reviewers:config.reviewers.map((r,i)=>({...normalizeReviewer(r,i,catalog),id:crypto.randomUUID(),sessionId:crypto.randomUUID(),
                status:'QUEUED',report:null,error:'',activePid:null,attempt:0})),
            status:'CREATED',snapshot:null,findings:[],triage:{},repairRuns:[],error:'',createdAt:now()};
        ensureBudget(record, config.budget);
        this.save(record); return record;
    }
    launch(record) {
        if(this.active||this.store?.guard?.isBusy())throw new Error('WORKFLOW_BUSY');
        const controller=new AbortController();
        const lease=this.store?.guard?this.store.guard.acquire({kind:'audit',id:record.id,workspaceKey:record.workspaceKey}):null;
        this.active={id:record.id,controller,promise:null,lease};
        this.active.promise=(async()=>{
            try {
                if (lease) await lease;
                if (controller.signal.aborted) throw new Error('RUN_CANCELLED');
                startActiveTracking(record);
                record.status='RUNNING';record.error='';this.save(record);
                await this.drive(record,controller.signal);
            } catch (err) {
                record.status=controller.signal.aborted?'STOPPED':'FAILED';record.error=err.message;this.save(record);
            }
        })().finally(()=>{
            stopActiveTracking(record);
            try { this.save(record); } catch {}
            this.active?.lease?.release?.();
            this.active=null;
            this.emit('audit_idle',{id:record.id});
        });
        return record;
    }
    retry(id) {
        if(this.active)throw new Error('WORKFLOW_BUSY');
        const record=this.store.read('audits',id);
        if(!['PARTIAL','FAILED','STOPPED','INTERRUPTED'].includes(record.status))throw new Error('AUDIT_NOT_RETRYABLE');
        ensureReviewersStopped(record);
        for(const r of record.reviewers)if(r.status!=='COMPLETED'||!r.report?.scopeComplete){r.status='QUEUED';r.error='';r.report=null;}
        record.findings=aggregate(record); return this.launch(record);
    }
    async supplement(id,input){
        if(this.active)throw new Error('WORKFLOW_BUSY');
        const parent=this.store.read('audits',id);ensureReviewersStopped(parent);
        if(!['COMPLETED','PARTIAL','FAILED','STOPPED','INTERRUPTED'].includes(parent.status))throw new Error('AUDIT_NOT_READY');
        if(workspaceKey(input.workspaceRoot)!==parent.workspaceKey)throw new Error('AUDIT_WORKSPACE_MISMATCH');
        if(input.version!==supplementVersion(parent))throw new Error('SUPPLEMENT_VERSION_CONFLICT');
        if(!Array.isArray(input.selections)||!input.selections.length||input.selections.length>20)throw new Error('INVALID_SUPPLEMENT_SELECTION');
        const gaps=auditGaps(parent),seen=new Set();
        const selected=input.selections.map(s=>{
            const gap=gaps.find(g=>g.reviewerId===s?.reviewerId&&g.taskId===s?.taskId),key=JSON.stringify([s?.reviewerId,s?.taskId]);
            if(!gap||seen.has(key))throw new Error('INVALID_SUPPLEMENT_SELECTION');seen.add(key);return gap;
        });
        const controller=new AbortController();
        const lease=this.store?.guard?this.store.guard.acquire({kind:'audit',id,workspaceKey:parent.workspaceKey}):null;
        const active={id,controller,promise:null,lease};this.active=active;
        active.promise=(async()=>{
            if (lease) await lease;
            const snapshot=await this.snapshot(parent.workspaceRoot,controller.signal);
            if(controller.signal.aborted)throw new Error('RUN_CANCELLED');
            if(parent.snapshot&&snapshot!==parent.snapshot)throw new Error('AUDIT_SOURCE_CHANGED');
            const reviewers=parent.reviewers.filter(r=>selected.some(g=>g.reviewerId===r.id)).map(r=>({
                ...r,scope:selected.filter(g=>g.reviewerId===r.id).map(g=>g.task).join('；'),checklist:selected.filter(g=>g.reviewerId===r.id).map(g=>g.taskId.startsWith('C-')?g.task:`[${g.taskId}] ${g.task.length>1900?`${g.task.slice(0,1900)}…（完整要求见原缺口及限制）`:g.task}`),
                prompt:`${r.prompt}\n本次只补审必查清单中的选中缺口，不重复宣称原审核整体完成。原缺口及限制：${JSON.stringify(selected.filter(g=>g.reviewerId===r.id))}`
            }));
            const child=this.createUnlockedSupplement(parent,reviewers,selected,snapshot);
            return child;
        })();
        let child;try{child=await active.promise;}finally{if(this.active===active){active.lease?.release?.();this.active=null;}}
        if(controller.signal.aborted)throw new Error('RUN_CANCELLED');
        return this.launch(child);
    }
    createUnlockedSupplement(parent,reviewers,selected,snapshot){
        // create() is synchronous; keep the reservation intact across all asynchronous work.
        const reservation=this.active;this.active=null;
        let child;
        try{child=this.create({workspaceRoot:parent.workspaceRoot,feature:`补审：${parent.feature}`,
            commonPrompt:parent.commonPrompt,scope:`仅补审选中缺口：${selected.map(g=>g.task).join('；')}。原范围仅作上下文：${parent.scope}`,concurrency:parent.concurrency,timeoutSeconds:parent.timeoutSeconds,reviewers});}
        finally{this.active=reservation;}
        child.snapshot=snapshot;
        child.parentAudit={id:parent.id,feature:parent.feature,snapshot:parent.snapshot,version:supplementVersion(parent),selections:selected};
        this.save(child);
        parent.supplementRuns||=[];parent.supplementRuns.push({auditId:child.id,selections:selected,at:now()});this.save(parent);
        return child;
    }
    async stop(){const active=this.active;if(active){active.controller.abort();await active.promise.catch(()=>{});active.lease?.release?.();}}
    prompt(record, reviewer) {
        return `You are an independent READ-ONLY code auditor. Never edit files, commit, fix code, or delegate edits.
Workspace: ${record.workspaceRoot}
Source fingerprint: ${record.snapshot}
Common audit requirements: ${record.commonPrompt}
Shared scope: ${record.scope}
Your additional scope: ${reviewer.scope || 'same as shared scope'}
Required checklist (IDs belong to YOUR report): ${JSON.stringify((reviewer.checklist||[]).map((task,i)=>({id:`C-${i+1}`,task})))}
Return taskChecks [{id:"C-1",status:"CHECKED|UNCHECKED|DISPUTED",evidence:"specific checks performed, or why incomplete"}] for EVERY required item. CHECKED means inspected, not bug-free. Missing results remain UNCHECKED. Any UNCHECKED or DISPUTED item requires scopeComplete=false.
Your additional instructions: ${reviewer.prompt || 'Review correctness and implementation risks.'}
Inspect actual source even without a git diff. Report concrete evidence; distinguish bugs, conditional design risks, optional suggestions and questions requiring business input. Do not invent execution results or assume missing requirements. State missing checks in summary and scopeComplete=false when scope is incomplete. A suggestion is not automatically a bug.
${evidenceInstructions}
Return ONLY JSON:
{"summary":"findings and limitations","scopeComplete":true,"coverage":["actual files and checks"],"findings":[{"category":"BUG|RISK|SUGGESTION|QUESTION","severity":"LOW|MEDIUM|HIGH|CRITICAL","file":"relative/path","lineRange":"10-20","problem":"specific issue","evidence":"code evidence, trigger and impact","acceptance":"what would resolve or verify this","fixSuggestion":"optional approach"}]}
Use findings:[] if no issue is found; never claim absolute bug-freedom.`;
    }
    async drive(record,signal){
        const remAtStart = remainingBudget(record);
        if (remAtStart.exhausted) {
            const err = new Error(`BUDGET_EXHAUSTED: ${remAtStart.reason}`);
            err.code = 'BUDGET_EXHAUSTED';
            throw err;
        }
        const budgetController = new AbortController();
        let budgetTimer = null;
        if (remAtStart.remainingActiveSeconds !== null) {
            budgetTimer = setTimeout(() => {
                budgetController.abort(new Error('BUDGET_EXHAUSTED: MAX_ACTIVE_SECONDS_EXCEEDED'));
            }, Math.max(0, remAtStart.remainingActiveSeconds * 1000));
        }

        const effectiveSignal = (typeof AbortSignal.any === 'function')
            ? AbortSignal.any([signal, budgetController.signal])
            : (() => {
                const c = new AbortController();
                const abort = s => c.abort(s.reason);
                if (signal.aborted) c.abort(signal.reason);
                else if (budgetController.signal.aborted) c.abort(budgetController.signal.reason);
                else {
                    signal.addEventListener('abort', () => abort(signal), { once: true });
                    budgetController.signal.addEventListener('abort', () => abort(budgetController.signal), { once: true });
                }
                return c.signal;
            })();

        try{
            record.preflight=await this.preflight(record.reviewers.filter(r=>r.status==='QUEUED'),{signal:effectiveSignal});this.save(record);
            if(!record.preflight.ok)throw new Error('AGENT_PREFLIGHT_FAILED: 请检查审核员环境诊断结果。');
            const snapshot=await this.snapshot(record.workspaceRoot,effectiveSignal);
            if(record.snapshot&&record.snapshot!==snapshot)throw new Error('AUDIT_SOURCE_CHANGED');
            record.snapshot=snapshot;
            try {
                record.manifest = await buildManifest(record.workspaceRoot, { signal: effectiveSignal });
            } catch (_) {}
            this.save(record);
            const queue=record.reviewers.filter(r=>r.status==='QUEUED');
            let cursor=0;
            const worker=async()=>{
                while(cursor<queue.length&&!effectiveSignal.aborted&&!record.sourceChanged){
                    const reviewer=queue[cursor++]; await this.review(record,reviewer,effectiveSignal,budgetController);
                }
            };
            // Every child catches its failure; Promise.all waits for all process cleanup.
            const results=await Promise.allSettled(Array.from({length:Math.min(record.concurrency,queue.length)},worker));
            const rejected=results.find(r=>r.status==='rejected');if(rejected)throw rejected.reason;
            if(!effectiveSignal.aborted&&await this.snapshot(record.workspaceRoot,effectiveSignal)!==record.snapshot)record.sourceChanged=true;
            record.findings=aggregate(record);
            const success=record.reviewers.filter(r=>r.status==='COMPLETED');
            const remEnd = remainingBudget(record);
            const timeExhausted = remEnd.remainingActiveSeconds === 0 && remEnd.maxActiveSeconds !== null;
            const hasStoppedRev = record.reviewers.some(r=>r.status==='STOPPED'&&r.pauseReason==='BUDGET_EXHAUSTED');
            const budgetExhausted = timeExhausted || budgetController.signal.aborted || hasStoppedRev;
            if (budgetExhausted) {
                record.status='STOPPED';
                record.pauseReason='BUDGET_EXHAUSTED';
                record.allowedActions=['INCREASE_BUDGET','MANUAL_RESUME'];
                record.error=`BUDGET_EXHAUSTED: ${remEnd.reason || '调用次数或运行时间已达到上限，请调整预算后继续。'}`;
            } else {
                record.status=record.sourceChanged?'INVALIDATED':signal.aborted?'STOPPED':
                    success.length===record.reviewers.length&&success.every(r=>r.report.scopeComplete)?'COMPLETED':success.length?'PARTIAL':'FAILED';
            }
            if(record.sourceChanged)record.error='审核期间源码变化，报告已失效，请重新审核。';
        }catch(error){
            const remCatch = remainingBudget(record);
            const timeExhausted = remCatch.remainingActiveSeconds === 0 && remCatch.maxActiveSeconds !== null;
            if(error.code==='BUDGET_EXHAUSTED'||/BUDGET_EXHAUSTED/.test(error.message)||timeExhausted||budgetController.signal.aborted){
                record.status='STOPPED';
                record.pauseReason='BUDGET_EXHAUSTED';
                record.allowedActions=['INCREASE_BUDGET','MANUAL_RESUME'];
                record.error=error.message.includes('BUDGET_EXHAUSTED')?error.message:`BUDGET_EXHAUSTED: ${remCatch.reason||'运行时间已达上限'}`;
            } else {
                record.status=error.message==='AUDIT_SOURCE_CHANGED'?'INVALIDATED':signal.aborted?'STOPPED':'FAILED';
                record.error=error.message;
            }
        }
        finally{
            if (budgetTimer) clearTimeout(budgetTimer);
            for(const reviewer of record.reviewers)if(['QUEUED','RUNNING'].includes(reviewer.status)) {
                reviewer.status=(signal.aborted||budgetController.signal.aborted)?'STOPPED':'INTERRUPTED';
                if (budgetController.signal.aborted) reviewer.pauseReason = 'BUDGET_EXHAUSTED';
            }
            record.findings=aggregate(record);this.save(record);
        }
        return record;
    }
    async review(record,reviewer,signal,budgetController=null){
        reviewer.status='RUNNING';reviewer.attempt++;reviewer.startedAt=now();reviewer.error='';delete reviewer.pauseReason;this.save(record);
        const prefix=`${reviewer.id}-${reviewer.attempt}`;
        const file=name=>this.store.file('audits',record.id,`${prefix}.${name}`);
        const meta={
            stepId:`reviewer:${reviewer.id}:${reviewer.attempt}`,
            role:'audit',
            phase:'review',
            provider:reviewer.provider,
            model:reviewer.model,
            reasoningEffort:reviewer.reasoningEffort,
            sessionId:reviewer.sessionId
        };
        try{
            const rem = remainingBudget(record);
            if (rem.exhausted) {
                const err = new Error(`BUDGET_EXHAUSTED: ${rem.reason}`);
                err.code = 'BUDGET_EXHAUSTED';
                throw err;
            }
            let callTimeoutMs = record.timeoutSeconds * 1000;
            if (rem.remainingActiveSeconds !== null) {
                callTimeoutMs = Math.min(callTimeoutMs, Math.max(0, rem.remainingActiveSeconds * 1000));
            }

            if(await this.snapshot(record.workspaceRoot,signal)!==record.snapshot){record.sourceChanged=true;throw new Error('AUDIT_SOURCE_CHANGED');}
            const prompt=this.prompt(record,reviewer);fs.writeFileSync(file('prompt.txt'),prompt);
            reviewer.promptArtifact=path.basename(file('prompt.txt'));
            reviewer.report=await trackedCall(record,meta,{
                signal,
                persist:()=>this.save(record),
                invoke:async(attemptId, innerSignal)=>{
                    const effectiveSignal = innerSignal || signal;
                    let answer;
                    try{
                        answer=await this.agent({provider:reviewer.provider,model:reviewer.model,reasoningEffort:reviewer.reasoningEffort,
                            workspaceRoot:record.workspaceRoot,sessionId:reviewer.sessionId,role:'audit',prompt,
                            sessionDirectory:path.join(this.store.root,'sessions')},{signal:effectiveSignal,timeoutMs:callTimeoutMs,
                            onSpawn:proc=>{reviewer.activePid=proc.pid;this.save(record);},
                            onOutput:(value,type)=>{fs.appendFileSync(file('log.txt'),value);this.emit('log',{message:`[${reviewer.name}] ${value}`,type,time:now()});}});
                    }finally{
                        reviewer.activePid=null;
                    }
                    if(effectiveSignal.aborted)throw effectiveSignal.reason || new Error(budgetController?.signal?.aborted?'BUDGET_EXHAUSTED: MAX_ACTIVE_SECONDS_EXCEEDED':'RUN_CANCELLED');
                    fs.writeFileSync(file('response.txt'),answer);
                    reviewer.responseArtifact=path.basename(file('response.txt'));
                    return answer;
                },
                accept:async answer=>{
                    if(await this.snapshot(record.workspaceRoot,signal)!==record.snapshot){record.sourceChanged=true;throw new Error('AUDIT_SOURCE_CHANGED');}
                    return parseReport(answer,record.snapshot,reviewer.checklist);
                }
            });
            reviewer.status='COMPLETED';
        }catch(error){
            const isBudget = error.code==='BUDGET_EXHAUSTED'||/BUDGET_EXHAUSTED/.test(error.message)||budgetController?.signal?.aborted;
            reviewer.status=(isBudget || signal.aborted)?'STOPPED':'FAILED';
            reviewer.error=error.message;
            if(isBudget){
                reviewer.status='STOPPED';
                reviewer.pauseReason='BUDGET_EXHAUSTED';
                if (/MAX_ACTIVE_SECONDS_EXCEEDED/.test(error.message)) {
                    budgetController?.abort(error);
                }
            }
        }
        finally{reviewer.activePid=null;reviewer.finishedAt=now();record.findings=aggregate(record);this.save(record);}
    }
    async repair(workflow,id,config){
        if(this.active||workflow.active)throw new Error('WORKFLOW_BUSY');
        const record=this.store.read('audits',id);
        if(record.status==='INVALIDATED')throw new Error('AUDIT_INVALIDATED');
        if(!['COMPLETED','PARTIAL','STOPPED','INTERRUPTED'].includes(record.status))throw new Error('AUDIT_NOT_READY');
        ensureReviewersStopped(record);
        if(record.status!=='COMPLETED'&&config.acceptPartial!==true)throw new Error('PARTIAL_AUDIT_REQUIRES_ACKNOWLEDGEMENT');
        if(config.workspaceRoot&&workspaceKey(config.workspaceRoot)!==record.workspaceKey)throw new Error('AUDIT_WORKSPACE_MISMATCH');
        if(!Array.isArray(config.findingIds)||!config.findingIds.length||new Set(config.findingIds).size!==config.findingIds.length)throw new Error('INVALID_FINDING_SELECTION');
        const selected=config.findingIds.map(id=>{const f=record.findings.find(f=>f.id===id);if(!f)throw new Error('UNKNOWN_FINDING_ID');if(f.category==='QUESTION')throw new Error('QUESTION_REQUIRES_CLARIFICATION');return f;});
        if(selected.some(f=>!canRepair(record,f)))throw new Error('FINDING_REQUIRES_TRIAGE');
        const controller=new AbortController();this.active={id,controller,promise:null};
        const perform=async()=>{
            if(await this.snapshot(record.workspaceRoot,controller.signal)!==record.snapshot){record.status='INVALIDATED';record.error='源码已经改变，请重新审核。';this.save(record);throw new Error('AUDIT_SOURCE_CHANGED');}
            if(controller.signal.aborted)throw new Error('RUN_CANCELLED');
            const decisions=selected.map(f=>({findingId:f.id,...record.triage[f.id]}));
            const verificationEvidence=presentAudit(record).findings.filter(f=>selected.some(s=>s.id===f.id)).map(f=>({findingId:f.id,verification:f.verification}));
            const taskPrompt=`人工选择以下审核发现进行修复。只实施选中事项及必要回归测试，未选建议不在本次范围。审查时逐项验证验收条件，保留来源证据；发现新的阻塞缺陷按现有闭环处理。\n${JSON.stringify(selected)}\n人工分诊依据：${JSON.stringify(decisions)}\n独立验证记录（仅供证据参考，仍需修复后独立复核）：${JSON.stringify(verificationEvidence)}`;
            const run=workflow.create({...config,workspaceRoot:record.workspaceRoot,taskPrompt,mode:'direct',autoCommit:false,
                feature:`审核修复：${record.feature}`,scope:record.scope});
            run.sourceAudit={id:record.id,snapshot:record.snapshot,findingIds:selected.map(f=>f.id),decisions,verificationEvidence,acceptedPartial:record.status!=='COMPLETED'};
            run.bugs=selected.map((f,i)=>({id:`BUG-${String(i+1).padStart(4,'0')}`,fingerprint:hash(`${f.file.toLowerCase()}\n${f.problem.toLowerCase().replace(/\s+/g,' ')}`),
                status:'OPEN',firstSeenRound:0,lastSeenRound:0,category:f.category,file:f.file,lineRange:f.lineRange,severity:f.severity,problem:f.problem,
                evidence:f.sources.map(s=>`[${s.reviewerName}] ${s.evidence}`).join('\n'),acceptance:[...new Set(f.sources.map(s=>s.acceptance))].join('\n'),
                fixSuggestion:f.fixSuggestion,sourceFindingId:f.id,history:[{round:0,status:'OPEN',evidence:'人工选择审核发现',snapshot:record.snapshot,at:now()}]}));
            workflow.save(run,'audit_findings_selected',{auditId:id});
            record.repairRuns.push({runId:run.id,findingIds:selected.map(f=>f.id),at:now()});this.save(record);
            workflow.launch(run);return run;
        };
        this.active.promise=perform().finally(()=>{this.active=null;});return this.active.promise;
    }
    async quickRepair(workflow, id, config = {}) {
        if (this.active || workflow.active) throw new Error('WORKFLOW_BUSY');
        const record = this.store.read('audits', id);
        if (record.status === 'INVALIDATED') throw new Error('AUDIT_INVALIDATED');
        if (!['COMPLETED', 'PARTIAL', 'STOPPED', 'INTERRUPTED'].includes(record.status)) throw new Error('AUDIT_NOT_READY');
        ensureReviewersStopped(record);
        if (config.workspaceRoot && workspaceKey(config.workspaceRoot) !== record.workspaceKey) throw new Error('AUDIT_WORKSPACE_MISMATCH');
        const presented = presentAudit(record);
        const sevSet = new Set((Array.isArray(config.severities) && config.severities.length ? config.severities : ['CRITICAL', 'HIGH']).map(s => String(s).toUpperCase()));
        const includeSuggestions = config.includeSuggestions === true;
        let selected;
        if (Array.isArray(config.findingIds) && config.findingIds.length) {
            const want = new Set(config.findingIds);
            selected = presented.findings.filter(f => want.has(f.id) && f.category !== 'QUESTION');
        } else {
            selected = presented.findings.filter(f =>
                (f.category === 'BUG' || f.category === 'RISK' || (includeSuggestions && f.category === 'SUGGESTION')) &&
                sevSet.has(f.severity)
            );
        }
        if (!selected.length) throw new Error('NO_MATCHING_FINDINGS_FOR_REPAIR');
        const note = typeof config.note === 'string' && config.note.trim()
            ? config.note.trim()
            : `一键自动修复：筛选 [${[...sevSet].join('/')}] 级发现进入无人修复-复审闭环`;
        for (const f of selected) {
            if (!f.repairable) {
                applyTriage(record, {
                    findingId: f.id,
                    evidenceKey: f.evidenceKey,
                    verificationKey: f.verificationKey || '',
                    version: f.triageVersion || 0,
                    status: f.category === 'SUGGESTION' ? 'ACCEPTED' : 'CONFIRMED',
                    note
                });
            }
        }
        this.save(record);
        return this.repair(workflow, id, {
            ...config,
            workspaceRoot: record.workspaceRoot,
            findingIds: selected.map(f => f.id),
            acceptPartial: config.acceptPartial !== false
        });
    }
    async targetedPreview(id, body = {}) {
        const record = this.store.read('audits', id);
        const wsRoot = body.workspaceRoot ? fs.realpathSync(text(body.workspaceRoot, 'workspaceRoot')) : record.workspaceRoot;
        if (workspaceKey(wsRoot) !== record.workspaceKey) {
            throw new Error('WORKSPACE_MISMATCH: Target workspace does not match base audit workspace');
        }
        let manifestAfter;
        if (body.manifestAfter && Array.isArray(body.manifestAfter.entries)) {
            manifestAfter = body.manifestAfter;
        } else {
            manifestAfter = await buildManifest(wsRoot);
        }
        const manifestBefore = body.manifestBefore || record.manifest || null;
        const findings = presentAudit(record).findings || record.findings || [];
        const plan = buildTargetedPlan({
            audit: record,
            manifestBefore,
            manifestAfter,
            findings,
            reviewers: record.reviewers
        });
        return plan;
    }
    async targetedStart(id, body = {}) {
        if (this.active || this.store?.guard?.isBusy()) throw new Error('WORKFLOW_BUSY');
        const parent = this.store.read('audits', id);
        const wsRoot = body.workspaceRoot ? fs.realpathSync(text(body.workspaceRoot, 'workspaceRoot')) : parent.workspaceRoot;
        if (workspaceKey(wsRoot) !== parent.workspaceKey) {
            throw new Error('WORKSPACE_MISMATCH: Target workspace does not match base audit workspace');
        }

        // 1. Re-calculate plan on server side directly from current disk state and persistent parent
        const currentManifest = await buildManifest(wsRoot);
        const manifestBefore = parent.manifest || null;
        const findings = presentAudit(parent).findings || parent.findings || [];
        const plan = buildTargetedPlan({
            audit: parent,
            manifestBefore,
            manifestAfter: currentManifest,
            findings,
            reviewers: parent.reviewers
        });

        // 2. Validate version
        if (!body.version || body.version !== plan.version) {
            throw new Error('PLAN_VERSION_CONFLICT: 计划版本已失效或工作区源码已发生变动，请重新预览计划');
        }

        // 3. Validate task selection
        if (!Array.isArray(body.taskIds) || body.taskIds.length === 0) {
            throw new Error('EMPTY_TASK_SELECTION: 请至少选择一项定向复查任务');
        }
        if (new Set(body.taskIds).size !== body.taskIds.length) {
            throw new Error('DUPLICATE_TASK_SELECTION: 任务选择包含重复项');
        }
        const availableTaskMap = new Map(plan.proposedTasks.map(t => [t.id, t]));
        for (const taskId of body.taskIds) {
            if (!availableTaskMap.has(taskId)) {
                throw new Error(`UNKNOWN_TASK_ID: 包含未知的定向任务 ID '${taskId}'`);
            }
        }

        // 4. Validate requiresFullAudit acknowledgment
        if (plan.requiresFullAudit && !body.acknowledgeFullAudit && !body.allowPartialScope) {
            throw new Error('FULL_AUDIT_REQUIRED: 本次变更包含全局或高风险改动，必须显式确认仅执行定向任务且知晓完整审核仍待完成');
        }

        // 5. Build child reviewers from selected tasks
        const selectedTasks = body.taskIds.map(tid => availableTaskMap.get(tid));
        const childReviewers = selectedTasks.map(task => {
            const parentRev = parent.reviewers.find(r => r.id === task.reviewerId);
            return {
                id: crypto.randomUUID(),
                sessionId: crypto.randomUUID(),
                name: task.totalBatches > 1 ? `${task.reviewerName} (批次 ${task.batch}/${task.totalBatches})` : task.reviewerName,
                provider: task.provider || parentRev?.provider || 'mock',
                model: task.model || parentRev?.model || '',
                reasoningEffort: task.reasoningEffort || parentRev?.reasoningEffort || '',
                scope: `定向复查任务 [${task.id}] 范围: ${task.scope}。原全局范围仅作参考。`,
                prompt: `${parentRev?.prompt || ''}\n本次仅复查选定的定向任务清单。`,
                checklist: task.checklist,
                taskId: task.id,
                sourceFindingIds: task.sourceFindingIds || [],
                status: 'QUEUED',
                report: null,
                error: '',
                activePid: null,
                attempt: 0
            };
        });

        const childSnapshot = await this.snapshot(wsRoot);
        const childRecord = {
            id: crypto.randomUUID(),
            schemaVersion: '1.0',
            workspaceRoot: wsRoot,
            workspaceKey: parent.workspaceKey,
            feature: `定向复查：${parent.feature}`,
            commonPrompt: parent.commonPrompt,
            scope: `定向复查（${selectedTasks.length} 项任务）`,
            concurrency: Math.min(parent.concurrency, childReviewers.length),
            timeoutSeconds: parent.timeoutSeconds,
            reviewers: childReviewers,
            status: 'CREATED',
            snapshot: childSnapshot,
            manifest: currentManifest,
            findings: [],
            triage: {},
            repairRuns: [],
            error: '',
            createdAt: now(),
            targetedPlan: {
                version: plan.version,
                baseAuditId: parent.id,
                selectedTaskIds: body.taskIds,
                changedFiles: plan.changedFiles,
                uncoveredScopes: plan.uncoveredScopes,
                requiresFullAudit: plan.requiresFullAudit,
                reasons: plan.reasons,
                note: (body.note || '').trim()
            },
            parentAudit: {
                id: parent.id,
                feature: parent.feature,
                mode: 'TARGETED',
                snapshot: parent.snapshot,
                version: plan.version,
                selectedTaskIds: body.taskIds,
                requiresFullAudit: plan.requiresFullAudit,
                reasons: plan.reasons
            }
        };

        ensureBudget(childRecord, body.budget);
        this.save(childRecord);

        parent.targetedRuns ||= [];
        parent.targetedRuns.push({
            auditId: childRecord.id,
            version: plan.version,
            selectedTaskIds: body.taskIds,
            at: now()
        });
        this.save(parent);

        return this.launch(childRecord);
    }
}
module.exports={AuditWorkflow,parseReport,aggregate,detectGitChangedFiles};

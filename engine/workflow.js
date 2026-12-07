'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execute, invokeAgent, boundedTimeout } = require('./process-runner');
const { trackedCall, interruptOpenAttempts } = require('./call-ledger');
const { ensureBudget, startActiveTracking, stopActiveTracking, recoverBudget, remainingActiveMilliseconds } = require('./execution-budget');
const { hash, now, workspaceKey } = require('./run-store');
const {trackProgress,parseTargetedReview}=require('./review-progress');

const {evidenceRefs,coverageDetails,evidenceInstructions,missingSourceEndLines}=require('./review-evidence');
const materials = require('./review-materials');
const { validateReceipt, aggregate } = require('./review-packages');
const { correctionLimit, isOutputFormatError, correctionPrompt, sourceEvidenceFloor, assertSourceEvidenceFloor } = require('./review-output-recovery');
const { classifyProviderError } = require('./provider-errors');
const { reviewOutput } = require('./agy-review-output.js');
const { isAgyProvider } = require('./agy-providers');
const contexts = require('./review-contexts');
const activity = require('./review-activity');
const liveness = require('./review-liveness');
const whole = require('./whole-change-review');

const reviewSchema = `Return ONLY one JSON object, no preface or markdown. New issues omit IDs; the engine assigns them.
{"verdict":"APPROVED|REJECTED|NEEDS_DECISION","summary":"string","scopeComplete":true,"acceptanceComplete":true,"coverage":["actual files/checks"],"issues":[],"verifications":[],"coverageDetails":[{"target":"file/check","status":"CHECKED","checks":"string","limitations":"string"}]}
Boolean values above describe the schema, not a prefilled verdict. Set completeness honestly. Findings use {file,lineRange,severity:"LOW|MEDIUM|HIGH|CRITICAL",problem,evidence,acceptance,fixSuggestion}; existing bug verifications use {id,result:"RESOLVED|UNRESOLVED|DISPUTED",evidence}. Never approve on developer narrative or missing source/test evidence.`;

const CLOSED = 'VERIFIED_CLOSED';
const TERMINAL = ['APPROVED', 'FAILED', 'STOPPED', 'INTERRUPTED', 'NEEDS_ATTENTION', 'REJECTED_MAX_ROUNDS'];
function parseObject(text) {
    const clean = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
    let result;
    try { result = JSON.parse(clean); } catch { throw new Error('INVALID_AGENT_JSON: 必须返回完整 JSON 对象'); }
    if (!result || Array.isArray(result) || typeof result !== 'object') throw new Error('INVALID_AGENT_JSON');
    return result;
}
function requiredText(value, field) {
    if (typeof value !== 'string' || !value.trim()) throw new Error(`INVALID_REVIEW: ${field} is required`);
    return value.trim();
}
function parseDevSubmission(text) {
    let result;
    try {
        result = parseObject(text);
    } catch (error) {
        // AGY CLI concatenates earlier assistant progress turns into response in non-schema mode.
        // For DEV submissions only (never REVIEW), accept a single trailing JSON object after plain-text lines.
        const lines = String(text || '').trim().split(/\r?\n/);
        const lastJsonStart = lines.findLastIndex(line => line.trim().startsWith('{'));
        if (lastJsonStart <= 0) throw error;
        for (const line of lines.slice(0, lastJsonStart)) {
            const trimmed = line.trim();
            if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
                try {
                    const earlier = JSON.parse(trimmed);
                    if (earlier && typeof earlier === 'object' && !Array.isArray(earlier)) {
                        throw new Error('INVALID_AGENT_JSON: 存在多个 JSON 对象，拒绝歧义解析');
                    }
                } catch (e) {
                    if (/存在多个 JSON 对象/.test(e.message)) throw e;
                }
            }
        }
        result = parseObject(lines.slice(lastJsonStart).join('\n'));
    }
    requiredText(result.summary, 'developer summary');
    if (typeof result.needsDecision !== 'boolean' || (!result.needsDecision && !Array.isArray(result.fixes))) {
        throw new Error('INVALID_DEV_SCHEMA');
    }
    return result;
}
function applyReview(run, report, snapshot) {
    if (run.reviewMaterials && (!run.reviewMaterials.complete || run.reviewMaterials.binding.snapshot !== snapshot)) throw new Error('REVIEW_MATERIALS_NOT_VALID');
    if (!['APPROVED', 'REJECTED', 'NEEDS_DECISION'].includes(report.verdict) ||
        !Array.isArray(report.issues) || !Array.isArray(report.verifications) ||
        !Array.isArray(report.coverage) || typeof report.scopeComplete !== 'boolean') throw new Error('INVALID_REVIEW_SCHEMA');
    requiredText(report.summary, 'summary');
    if (report.scopeComplete && !report.coverage.length) throw new Error('REVIEW_COVERAGE_MISSING');
    for (const item of report.coverage) requiredText(item, 'coverage');
    report.coverageDetails=coverageDetails(report.coverageDetails,report.scopeComplete);
    for(const item of [...report.issues,...report.verifications,...(report.acceptanceChecks||[])]) item.evidenceRefs=evidenceRefs(item.evidenceRefs,run.testGate,snapshot);
    const seen = new Set();
    const blockingSeverities = Array.isArray(run.config?.blockingSeverities) && run.config.blockingSeverities.length
        ? run.config.blockingSeverities
        : null;
    const isBlockingSeverity = severity => !blockingSeverities || blockingSeverities.includes(severity);
    let added = 0, reopened = 0, blockingAdded = 0, blockingReopened = 0;
    for (const finding of report.issues) {
        const file = requiredText(finding.file, 'file').replace(/\\/g, '/');
        const problem = requiredText(finding.problem, 'problem');
        const evidence = requiredText(finding.evidence, 'evidence');
        const acceptance = requiredText(finding.acceptance, 'acceptance');
        if (!['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(finding.severity)) throw new Error('INVALID_SEVERITY');
        const fingerprint = hash(`${file.toLowerCase()}\n${problem.toLowerCase().replace(/\s+/g, ' ')}`);
        const isExistingBugId = typeof finding.id === 'string' && /^BUG-\d+$/i.test(finding.id);
        let bug = isExistingBugId ? run.bugs.find(b => b.id.toUpperCase() === finding.id.toUpperCase()) : run.bugs.find(b => b.fingerprint === fingerprint);
        if (isExistingBugId && !bug) throw new Error('UNKNOWN_BUG_ID');
        if (!bug) {
            bug = { id: `BUG-${String(run.bugs.length + 1).padStart(4, '0')}`, fingerprint,
                firstSeenRound: run.round, status: 'OPEN', history: [] };
            run.bugs.push(bug); added++;
            if (isBlockingSeverity(finding.severity)) blockingAdded++;
        } else if (bug.status === CLOSED) {
            reopened++; bug.status = 'REOPENED';
            if (isBlockingSeverity(finding.severity)) blockingReopened++;
        }
        else { bug.status = 'OPEN'; }
        if (seen.has(bug.id)) throw new Error('DUPLICATE_FINDING');
        seen.add(bug.id);
        Object.assign(bug, { evidenceRefs:finding.evidenceRefs, file, problem, evidence, acceptance, severity: finding.severity,
            lineRange: String(finding.lineRange || ''), fixSuggestion: String(finding.fixSuggestion || ''), lastSeenRound: run.round });
        bug.history.push({ round: run.round, status: bug.status, evidence, evidenceRefs:finding.evidenceRefs, snapshot, at: now() });
    }
    const verified = new Set();
    for (const check of report.verifications) {
        const bug = run.bugs.find(b => b.id === check.id);
        if (!bug || verified.has(check.id) || seen.has(check.id)) throw new Error('INVALID_BUG_VERIFICATION');
        verified.add(check.id);
        const evidence = requiredText(check.evidence, 'verification evidence');
        if (!['RESOLVED', 'UNRESOLVED', 'DISPUTED'].includes(check.result)) throw new Error('INVALID_VERIFICATION_RESULT');
        // An omitted finding is never considered fixed. Only the reviewer can close it,
        // and only after the test gate passed on this exact source snapshot.
        const canClose = run.testGate?.status === 'PASS' && run.testGate.snapshot === snapshot;
        if (check.result === 'RESOLVED' && !canClose) throw new Error('UNVERIFIED_BUG_CLOSURE');
        bug.status = check.result === 'RESOLVED' ? CLOSED : check.result === 'DISPUTED' ? 'DISPUTED' : 'OPEN';
        bug.history.push({ round: run.round, status: bug.status, evidence, evidenceRefs:check.evidenceRefs, snapshot, at: now() });
    }
    const pending = run.bugs.filter(b => b.status !== CLOSED);
    const blockingPending = blockingSeverities ? pending.filter(b => blockingSeverities.includes(b.severity)) : pending;
    let criteriaPassed=true,criteriaBlocked=false;
    if(run.acceptanceCriteria?.length){
        const checks=report.acceptanceChecks;
        if(!Array.isArray(checks)||checks.length!==run.acceptanceCriteria.length)throw new Error('INCOMPLETE_ACCEPTANCE_CHECKS');
        const checked=new Set();
        for(const check of checks){
            if(!run.acceptanceCriteria.some(c=>c.id===check.id)||checked.has(check.id)||!['PASS','FAIL','BLOCKED'].includes(check.result))throw new Error('INVALID_ACCEPTANCE_CHECK');
            requiredText(check.evidence,'acceptance evidence');checked.add(check.id);
            criteriaPassed&&=check.result==='PASS';criteriaBlocked||=check.result==='BLOCKED';
        }
        if(report.acceptanceComplete!==criteriaPassed)throw new Error('CONTRADICTORY_ACCEPTANCE_RESULT');
    }
    if (run.mode === 'plan' && typeof report.acceptanceComplete !== 'boolean') throw new Error('PLAN_ACCEPTANCE_MISSING');
    const clean = criteriaPassed && report.verdict === 'APPROVED' && report.scopeComplete && (run.mode !== 'plan' || report.acceptanceComplete) && !blockingPending.length && !blockingAdded && !blockingReopened &&
        run.testGate?.status === 'PASS' && run.testGate.snapshot === snapshot;
    run.cleanRounds = clean ? run.cleanRounds + 1 : 0;
    run.lastReview = { ...report, snapshot, added, reopened, pending: pending.length, blockingPending: blockingPending.length, approval: run.approval, at: now() };
    run.history.push({ round: run.round, devSubmission: run.currentDevSubmission,
        reviewVerdict: { ...report, verdict: clean ? 'APPROVED' : 'REJECTED' }, snapshot, approval: run.approval, acceptanceCriteria: run.acceptanceCriteria, testGate:run.testGate, changeEvidence:run.changeEvidence, reviewMaterials:run.reviewMaterials, ...(run.config?.reviewMode===whole.MODE?{wholeTaskBaseline:run.wholeTaskBaseline,wholeReviewMaterial:run.wholeReviewMaterial,wholeReviewAttempt:run.wholeReviewAttempt}:{}), reviewArtifact:run.lastResponseArtifact, reviewPromptArtifact:run.lastReviewPromptArtifact });
    return { clean, pending, blockingPending, needsDecision: criteriaBlocked || report.verdict === 'NEEDS_DECISION' || blockingPending.some(b => b.status === 'DISPUTED') };
}
async function git(workspace, args, signal) {
    return execute('git', args, { cwd: workspace, signal, timeoutMs: 60000 });
}
const { computeLegacySnapshot } = require('./source-manifest');
async function sourceSnapshot(workspace, signal) {
    return computeLegacySnapshot(workspace, signal);
}

class Workflow {
    constructor(store, { agent = invokeAgent, command = execute, snapshot = sourceSnapshot, emit = () => {} } = {}) {
        this.store = store; this.agent = agent; this.command = command; this.snapshot = snapshot; this.emit = emit;
        this.active = null;
    }
    recover() {
        for (const run of this.store.list('runs')) {
            let changed = false;
            if (['RUNNING', 'CREATED'].includes(run.status)) {
                run.status = 'INTERRUPTED'; run.error = '服务重启；显式继续时将检查持久化阶段和当前源码。';
                interruptOpenAttempts(run);
                activity.interrupted(run);
                changed = true;
            }
            if(['PENDING','RESTARTING'].includes(run.idleRecovery?.state)){
                run.idleRecovery={...run.idleRecovery,state:'INTERRUPTED',blockedBy:'SERVICE_RESTARTED: Verify old workers and use the explicit review recovery path.'};
                if(!['STOPPED','APPROVED'].includes(run.status)){run.status='NEEDS_ATTENTION';run.error=run.idleRecovery.blockedBy;}
                changed=true;
            }
            if (recoverBudget(run)) changed = true;
            if (changed) this.save(run, 'interrupted');
        }
    }
    save(run, type, detail = {}) {
        run.continuationCheckpoint = { version: 1, phase: run.phase, round: run.round, at: now() };
        this.store.save('runs', run);
        this.store.event(run, type, { phase: run.phase, round: run.round, ...detail });
        this.emit('run_update', run);
    }
    create(config) {
        if (this.active) throw new Error('WORKFLOW_BUSY');
        const workspaceRoot = fs.realpathSync(requiredText(config.workspaceRoot, 'workspaceRoot'));
        if (!fs.statSync(workspaceRoot).isDirectory()) throw new Error('WORKSPACE_NOT_FOUND');
        const mode = config.mode || 'direct';
        if (!['plan', 'audit', 'direct'].includes(mode)) throw new Error('INVALID_WORKFLOW_MODE');
        if(config.controllerManagedReview!==undefined&&typeof config.controllerManagedReview!=='boolean')throw new Error('INVALID_CONTROLLER_MANAGED_REVIEW');
        if(config.acceptedReviewLimitations!==undefined&&(!Array.isArray(config.acceptedReviewLimitations)||config.acceptedReviewLimitations.some(s=>!whole.ENVIRONMENT_LIMITATIONS.includes(s))))throw Error('INVALID_ACCEPTED_REVIEW_LIMITATIONS');
        const reviewMode=config.reviewMode||(config.controllerManagedReview===true?whole.MODE:'segmented');
        if(![whole.MODE,'segmented'].includes(reviewMode))throw Error('INVALID_REVIEW_MODE');
        if(config.controllerManagedReview===true&&reviewMode!==whole.MODE)throw Error('CONTROLLER_WHOLE_REVIEW_REQUIRED');
        if(reviewMode===whole.MODE&&(config.reviewContexts!==undefined||config.reviewOutputCorrections>0||config.cleanRoundsRequired>1||config.reviewLiveness?.autoRecover===true))throw Error('WHOLE_REVIEW_SINGLE_INVOCATION_REQUIRED');
        if(reviewMode===whole.MODE&&!(isAgyProvider(config.reviewProvider)&&config.reviewModel&&config.reviewReasoningEffort))throw Error('WHOLE_REVIEW_NATIVE_IDENTITY_REQUIRED: explicit antigravity model and effort are required');
        const plan = mode === 'plan' ? this.store.approvedPlan({ ...config, workspaceRoot }) : null;
        const taskPrompt = plan ? plan.finalPlan : requiredText(config.taskPrompt, 'taskPrompt');
        const int = (value, fallback, max) => {
            const n = value === undefined ? fallback : Number(value);
            if (!Number.isInteger(n) || n < 1 || n > max) throw new Error('INVALID_RUN_LIMIT');
            return n;
        };
        const allowNoTestGate = config.allowNoTestGate === true;
        const blockingSeverities = config.blockingSeverities === undefined || config.blockingSeverities === null
            ? null
            : (() => {
                if (!Array.isArray(config.blockingSeverities) || !config.blockingSeverities.length) throw new Error('INVALID_BLOCKING_SEVERITIES');
                const normalizedSevs = [...new Set(config.blockingSeverities.map(s => String(s || '').trim().toUpperCase()))];
                if (normalizedSevs.some(s => !['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'].includes(s))) throw new Error('INVALID_BLOCKING_SEVERITIES');
                return normalizedSevs;
            })();
        const rawVerify = typeof config.verifyCommand === 'string' ? config.verifyCommand.trim() : '';
        const verifyCommand = allowNoTestGate && !rawVerify ? 'NO_TEST_GATE' : requiredText(config.verifyCommand, 'verifyCommand');
        const normalized = { workspaceRoot, mode, taskPrompt,
            reviewMode, reviewRepositories:config.reviewRepositories||[], ...(config.taskOwnership===undefined?{}:{taskOwnership:config.taskOwnership}),...(config.reviewBaseline===undefined?{}:{reviewBaseline:config.reviewBaseline}),
            reviewMaterials: materials.options(config.reviewMaterials),
            feature: String(config.feature || (mode === 'audit' ? '工程审查与修复' : '方案实施')),
            scope: String(plan?.scope || config.scope || '整个工程：自有源码、测试、配置；排除依赖、构建产物与生成文件'),
            verifyCommand,
            allowNoTestGate,
            ...(blockingSeverities ? { blockingSeverities } : {}),
            maxRounds: int(config.maxRounds, 6, 50), cleanRoundsRequired: int(config.cleanRoundsRequired, reviewMode===whole.MODE?1:2, 5),
            maxSelfHealAttempts: int(config.maxSelfHealAttempts, 3, 10),
            acceptedReviewLimitations: Array.isArray(config.acceptedReviewLimitations)?config.acceptedReviewLimitations.map(s=>String(s)):[],
            reviewOutputCorrections: reviewMode===whole.MODE?0:correctionLimit(config.reviewOutputCorrections),
            maxNoProgressRounds: int(config.maxNoProgressRounds, 3, 10),
            timeoutSeconds: int(config.timeoutSeconds, 1200, 7200),
            autoCommit: config.autoCommit === true,
            controllerManagedReview: config.controllerManagedReview === true,
            devProvider: config.devProvider || 'claude', reviewProvider: config.reviewProvider || 'copilot',
            devModel: String(config.devModel || ''), reviewModel: String(config.reviewModel || ''),
            devReasoningEffort: String(config.devReasoningEffort || ''), reviewReasoningEffort: String(config.reviewReasoningEffort || ''),
            devSessionId: crypto.randomUUID(), reviewSessionId: crypto.randomUUID() };
        if(config.reviewContexts!==undefined){normalized.reviewContexts=contexts.options(config.reviewContexts);if(!isAgyProvider(normalized.reviewProvider))throw new Error('REVIEW_CONTEXT_PROVIDER_REQUIRED');}
        if(config.reviewLiveness!==undefined&&!isAgyProvider(normalized.reviewProvider))throw new Error('REVIEW_LIVENESS_PROVIDER_REQUIRED');
        if(isAgyProvider(normalized.reviewProvider))normalized.reviewLiveness=liveness.options(reviewMode===whole.MODE?{...config.reviewLiveness,autoRecover:false,postTerminalExitSeconds:15}:config.reviewLiveness);
        if (normalized.maxRounds < normalized.cleanRoundsRequired) throw new Error('MAX_ROUNDS_BELOW_CLEAN_ROUNDS');
        if (!allowNoTestGate && /^\s*(exit\s+0|true|echo\s+.*)\s*;?\s*$/i.test(normalized.verifyCommand)) throw new Error('REAL_TEST_COMMAND_REQUIRED');
        const supported = ['claude', 'copilot', 'codex', 'antigravity', 'agy1', 'aider', 'pi', 'cursor', 'mock'];
        if (![normalized.devProvider, normalized.reviewProvider].every(p => supported.includes(p))) throw new Error('UNSUPPORTED_PROVIDER');
        const run = { id: crypto.randomUUID(), schemaVersion: '2.0', workspaceRoot, workspaceKey: workspaceKey(workspaceRoot),
            config: normalized, mode, feature: normalized.feature, taskPrompt, status: 'CREATED',
            phase: mode === 'audit' ? 'TEST' : 'DEV', round: 1, maxRounds: normalized.maxRounds,
            cleanRounds: 0, bugs: [], history: [], currentDevSubmission: null, testGate: null,
            devSessionId: normalized.devSessionId, reviewSessionId: normalized.reviewSessionId,
            approval: plan ? { planId: plan.id, ...plan.approval } : null, failures: 0,
            acceptanceCriteria:plan?.requirements||[],planSourceSnapshot:plan?.sourceSnapshot||null,
            createdAt: now(), error: '', lastReview: null };
        run.materialsVersion = materials.VERSION;
        ensureBudget(run, config.budget);
        this.save(run, 'created');
        if(reviewMode===whole.MODE){
            try{whole.baseline(run,path.dirname(this.store.file('runs',run.id)));this.save(run,'whole_task_baseline');}
            catch(error){run.status='FAILED';run.error=error.message;this.save(run,'whole_task_baseline_failed');throw error;}
        }
        return run;
    }
    launch(run) {
        if (this.active || this.store?.guard?.isBusy()) throw new Error('WORKFLOW_BUSY');
        const controller = new AbortController();
        const lease = this.store?.guard ? this.store.guard.acquire({ kind: 'run', id: run.id, workspaceKey: run.workspaceKey }) : null;
        this.active = { id: run.id, controller, promise: null, lease }; run.status = 'RUNNING'; run.error = '';


        let acquired = false;
        this.active.promise = (async () => {
            try {
                if (lease) await lease;
                acquired = true;
                if (controller.signal.aborted) throw new Error('RUN_CANCELLED');

                if (run.continuation) await this.prepareContinuation(run, controller.signal);
                startActiveTracking(run);
                if(run.config.reviewLiveness&&!run.livenessDeadlineUnixMs)run.livenessDeadlineUnixMs=Date.now()+run.config.reviewLiveness.maxRunSeconds*1000;
                this.save(run, 'started');
                for(;;){
                    await this.drive(run, controller.signal);
                    if(!liveness.eligible(run,controller.signal)){
                        if(run.status==='FAILED'&&run.livenessDeadlineUnixMs&&Date.now()>=run.livenessDeadlineUnixMs){
                            run.status='NEEDS_ATTENTION';run.error='REVIEW_LIVENESS_RUN_DEADLINE_EXHAUSTED';
                            run.attention={reason:run.error,summary:'审核硬时间预算已用尽；保留全部失败证据，检查后通过控制器处理，不能延长或自动续跑。'};
                            this.save(run,'review_liveness_deadline_exhausted');
                        }
                        if(run.idleRecovery?.state==='RESTARTING'){
                            run.idleRecovery={...run.idleRecovery,state:run.reviewEpoch?.state==='COMPLETED'?'FINISHED':run.status,finishedAt:now()};this.save(run,'review_idle_recovery_finished');
                        }
                        break;
                    }
                    try{await require('./review-restart').automatic(this,run,controller.signal);}
                    catch(error){
                        run.status=controller.signal.aborted?'STOPPED':'NEEDS_ATTENTION';
                        run.error=error.message;run.idleRecovery={...run.idleRecovery,state:controller.signal.aborted?'STOPPED':'BLOCKED',blockedBy:error.message};
                        this.save(run,'review_idle_recovery_blocked');break;
                    }
                }
            } catch (err) {
                // A rejected lease must never overwrite the record of its active owner.
                if (!acquired) {
                    this.emit('log', { time: now(), type: 'error', message: err.message, runId: run.id });
                    throw err;
                }
                if (err.code === 'BUDGET_EXHAUSTED' || /BUDGET_EXHAUSTED/.test(err.message)) {
                    run.status = 'STOPPED';
                    run.pauseReason = 'BUDGET_EXHAUSTED';
                    run.allowedActions = ['INCREASE_BUDGET', 'MANUAL_RESUME'];
                    run.error = err.message;
                    this.save(run, 'budget_exhausted');
                } else {
                    run.status = controller.signal.aborted ? 'STOPPED' : 'FAILED'; run.error = err.message;
                    this.save(run, 'failed');
                }
            }
        })().finally(() => {
            if (acquired) {
                stopActiveTracking(run);
                try { this.save(run, 'stopped_tracking'); } catch {}
            }
            this.active?.lease?.release?.();
            this.active = null; this.emit('run_idle', { id: run.id });
        });
        this.active.promise.catch(() => {});
        return run;
    }
    resume(id, options = {}) {
        if (this.active || this.store?.guard?.isBusy()) throw new Error('WORKFLOW_BUSY');
        // Check the persisted lease too; acquire() still repeats ownership checks
        // after this preflight to close cross-instance races.
        const lockFile = this.store?.guard?.lockFile;
        if (lockFile && fs.existsSync(lockFile)) {
            let lock;
            try { lock = JSON.parse(fs.readFileSync(lockFile, 'utf8')); }
            catch { throw new Error('WORKFLOW_BUSY: RUNTIME_LEASE_UNVERIFIABLE'); }
            if (!Number.isInteger(lock.pid) || lock.pid < 1) throw new Error('WORKFLOW_BUSY: RUNTIME_LEASE_UNVERIFIABLE');
            let alive = true;
            try { process.kill(lock.pid, 0); } catch (error) { alive = error.code !== 'ESRCH'; }
            if (alive) throw new Error('WORKFLOW_BUSY: RUNTIME_LEASE_HELD');
        }
        const run = this.store.read('runs', id);
        if (!['STOPPED', 'FAILED', 'INTERRUPTED'].includes(run.status)) throw new Error('RUN_NOT_RESUMABLE');
        if(run.config.reviewMode===whole.MODE&&run.wholeReviewAttempt)throw Error('WHOLE_REVIEW_EXPLICIT_NEW_ROUND_REQUIRED: Failed review is preserved; no automatic replay or correction.');
        let timeoutAdjustment = null;
        if (options && typeof options === 'object' && !Array.isArray(options) && options.timeoutSeconds !== undefined && options.timeoutSeconds !== null) {
            const reviewBoundInRound = !['DEV', 'TEST'].includes(run.phase)
                || !!run.wholeReviewAttempt
                || (run.reviewEpoch && (run.reviewEpoch.round === run.round || run.reviewEpoch.state !== 'COMPLETED'))
                || (run.targetedReview && run.targetedReview.round === run.round)
                || (run.history || []).some(h => h.round === run.round);
            if (reviewBoundInRound) throw new Error('REVIEW_CONFIG_CHANGE_FORBIDDEN');
            const rawTimeout = options.timeoutSeconds;
            const validType = typeof rawTimeout === 'number' || (typeof rawTimeout === 'string' && /^\d+$/.test(rawTimeout.trim()));
            const nextTimeout = validType ? Number(rawTimeout) : NaN;
            if (!Number.isInteger(nextTimeout) || nextTimeout < 1 || nextTimeout > 7200) throw new Error('INVALID_RUN_LIMIT');
            const previousTimeoutSeconds = run.config.timeoutSeconds ?? 1200;
            if (nextTimeout !== previousTimeoutSeconds) {
                timeoutAdjustment = { previousTimeoutSeconds, timeoutSeconds: nextTimeout };
                run.config.timeoutSeconds = nextTimeout;
            }
        }
        if (run.activePid) {
            let alive = false;
            try { process.kill(run.activePid, 0); alive = true; } catch (error) { if (error.code !== 'ESRCH') alive = true; }
            if (alive) throw new Error(`PREVIOUS_PROCESS_STILL_RUNNING: ${run.activePid}，请先确认旧进程已结束。`);
            run.activePid = null;
        }
        if (run.round > run.maxRounds) throw new Error('RUN_BUDGET_EXHAUSTED');
        // Persisted phase is the next unfinished operation, never an instruction to replay edits.
        run.continuation = { fromPhase: run.phase, requestedAt: now(),
            checkpoint: run.continuationCheckpoint || null,
            ...(timeoutAdjustment || {}) };
        interruptOpenAttempts(run);
        recoverBudget(run);
        return this.launch(run);
    }
    restartReview(id,input){return require('./review-restart').restart(this,id,input);}
    reusableGate(run, snapshot) {
        const gate = run.testGate;
        if (gate?.status !== 'PASS' || gate.exitCode !== 0 || gate.sourceChanged !== false ||
            gate.beforeSnapshot !== snapshot || gate.snapshot !== snapshot || gate.command !== run.config.verifyCommand ||
            typeof gate.artifact !== 'string' || !/^[a-f0-9]{64}$/.test(gate.evidenceDigest || '')) return false;
        try {
            return hash(fs.readFileSync(this.store.file('runs', run.id, gate.artifact))) === gate.evidenceDigest;
        } catch { return false; }
    }
    async sourceIdentity(run,signal){
        if(signal?.aborted)throw Error('RUN_CANCELLED');
        return run.config.reviewMode===whole.MODE?whole.stableCapture(run,path.dirname(this.store.file('runs',run.id))).identity:this.snapshot(run.workspaceRoot,signal);
    }
    async materialManifest(run,signal){return run.config.reviewMode===whole.MODE?{snapshot:await this.sourceIdentity(run,signal),workspaceKey:run.workspaceKey}:materials.manifest(run.workspaceRoot,signal,run.config.reviewMaterials?.paths);}
    async reviewWholeChange(run,snapshot,signal){
        const directory=path.dirname(this.store.file('runs',run.id));
        if(!this.reusableGate(run,snapshot)||run.testGate.wholeSourceIdentity!==snapshot)throw Error('WHOLE_REVIEW_GATE_INVALID');
        if(run.wholeReviewAttempt?.round===run.round)throw Error('WHOLE_REVIEW_ALREADY_INVOKED');
        const current=whole.stableCapture(run,directory);
        if(current.identity!==snapshot)throw Error('SOURCE_CHANGED_AFTER_TEST');
        const material=whole.prepare(run,directory,current);
        // New mode never consumes old parts, receipts, targeted verdicts or epochs.
        if(run.reviewMaterials||run.materialReviewProgress||run.reviewEpoch||run.targetedReview)throw Error('WHOLE_REVIEW_LEGACY_EVIDENCE_FORBIDDEN');
        run.wholeReviewMaterial=material.ref;
        const mirror=require('./whole-review-stage');
        run.wholeReviewStage=mirror.stage(run,directory,material,whole.read(directory,run.wholeTaskBaseline));
        run.wholeReviewStages=[...(run.wholeReviewStages||[]),run.wholeReviewStage];
        const binding=whole.binding(run);
        run.wholeReviewAttempt={round:run.round,scopeIdentity:material.ref.digest,sourceIdentity:snapshot,binding,startedAt:now()};
        this.save(run,'whole_review_started');
        const assertFrozen=()=>{
            for(const staged of run.wholeReviewStages)mirror.verify(run.workspaceRoot,staged);
            if(binding!==whole.binding(run))throw Error('WHOLE_REVIEW_CONFIG_OR_GATE_DRIFT');
            if(whole.stableCapture(run,directory).identity!==snapshot)throw Error('SOURCE_CHANGED_DURING_REVIEW');
            whole.read(directory,material.ref);whole.read(directory,run.wholeTaskBaseline);
            if(hash(fs.readFileSync(path.join(directory,material.manifest.diff.artifact)))!==material.manifest.diff.digest)throw Error('WHOLE_REVIEW_ARTIFACT_DRIFT');
            if(!this.reusableGate(run,snapshot))throw Error('WHOLE_REVIEW_GATE_INVALID');
            // Validate every source blob, including before-bytes needed for deletes.
            for(const root of [...whole.read(directory,run.wholeTaskBaseline).roots,...current.roots])for(const plane of ['worktree','index'])for(const e of root[plane])if(e.sha256&&hash(fs.readFileSync(path.join(directory,'blobs',e.sha256)))!==e.sha256)throw Error('WHOLE_REVIEW_BLOB_DRIFT');
        };
        assertFrozen();
        const report=await this.call(run,'review',whole.prompt(run,material,run.wholeReviewStage.directory),signal,text=>{
            assertFrozen();const report=whole.validate(parseObject(text),material,run);
            applyReview(JSON.parse(JSON.stringify(run)),report,snapshot);
            return report;
        });
        assertFrozen();run.wholeReviewFinalIdentity=snapshot;run.wholeReviewAttempt.completedAt=now();
        return {material,report};
    }
    async prepareContinuation(run, signal) {
        const continuation = run.continuation;
        const phase = continuation.fromPhase;
        if(phase==='CONTROLLER_REVIEW_HANDOFF'){
            run.phase=phase;run.continuation=null;run.resumeFrom=null;
            return; // A transport interruption cannot release controller ownership.
        }
        const checkpoint = continuation.checkpoint;
        const snapshot = await this.sourceIdentity(run,signal);
        const materialSource = await this.materialManifest(run,signal);
        const gateReusable = this.reusableGate(run,snapshot) && materials.gateMatches(run.testGate,materialSource);
        if(run.reviewEpoch&&run.reviewEpoch.phase===phase&&run.reviewEpoch.round===run.round){
            contexts.assertBinding(run,run.reviewEpoch,run.reviewEpoch.phase==='TARGET_REVIEW');
            if(!gateReusable)throw new Error('REVIEW_CONTEXT_GATE_OR_SOURCE_CHANGED: Whole-review restart cannot adopt stale evidence.');
        }
        const trustedPhase = checkpoint?.version === 1 && checkpoint.round === run.round && checkpoint.phase === phase;
        // Old DEV records still need developer finalization. Uncertain review evidence is retested.
        run.phase = ['TEST', 'REVIEW', 'TARGET_REVIEW', 'DECIDE', 'COMPLETE'].includes(phase) ||
            (run.mode === 'audit' && phase !== 'DEV') ? 'TEST' : 'DEV';
        if (trustedPhase && ['REVIEW', 'TARGET_REVIEW', 'DECIDE'].includes(phase) && gateReusable &&
            (phase !== 'DECIDE' || run.pendingReviewDecision?.snapshot === snapshot)) run.phase = phase;
        if (run.phase === 'DECIDE' && run.reviewMaterials && run.reviewMaterials.binding.configIdentity !== hash(JSON.stringify(materials.options(run.config.reviewMaterials)))) run.phase = 'REVIEW';
        if (!gateReusable) {
            run.cleanRounds = 0;
            run.targetedReview = null;
        }
        run.resumeFrom = phase;
        run.continuation = { ...continuation, preparedAt: now(), snapshot, nextPhase: run.phase };
    }
    async stop() {
        const active = this.active;
        if (active) { active.controller.abort(); await active.promise.catch(() => {}); active.lease?.release?.(); }
    }
    decide(id, { note, extraRounds = 4, planId, approvalId, reviewMaterials, controllerReviewPrepared }) {
        if (this.active) throw new Error('WORKFLOW_BUSY');
        const run = this.store.read('runs', id);
        if (!['NEEDS_ATTENTION', 'REJECTED_MAX_ROUNDS'].includes(run.status)) throw new Error('RUN_NOT_AWAITING_DECISION');
        requiredText(note, 'human decision');
        if(run.phase==='CONTROLLER_REVIEW_HANDOFF'){
            const handoff=run.controllerReviewHandoff;
            if(!run.config.controllerManagedReview||handoff?.state!=='PARKED'||handoff.round!==run.round||
                handoff.submissionDigest!==hash(JSON.stringify(run.currentDevSubmission)))throw new Error('CONTROLLER_HANDOFF_INVALID');
            if(controllerReviewPrepared!==true||!reviewMaterials)throw new Error('CONTROLLER_MATERIAL_PREPARATION_REQUIRED');
            if(run.config.reviewMode===whole.MODE){
                const directory=path.dirname(this.store.file('runs',run.id));
                if(handoff.afterIdentity!==whole.stableCapture(run,directory).identity)throw Error('WHOLE_REVIEW_HANDOFF_SOURCE_DRIFT');
                whole.read(directory,run.wholeTaskBaseline);
            }
            const selection=materials.options(reviewMaterials);
            selection.paths=materials.options({paths:[...new Set([...run.config.reviewMaterials.paths,...selection.paths])]}).paths;
            run.config.reviewMaterials=selection;
            run.decisions=[...(run.decisions||[]),{note:note.trim(),kind:'CONTROLLER_MATERIAL_HANDOFF',at:now(),reviewMaterials:selection}];
            run.controllerReviewHandoff={...handoff,state:'RELEASED',releasedAt:now()};
            run.attention=null;run.phase='TEST';run.continuation=null;run.resumeFrom=null;
            this.save(run,'controller_material_handoff_released');
            return this.launch(run);
        }
        if(controllerReviewPrepared!==undefined)throw new Error('RUN_NOT_AWAITING_CONTROLLER_HANDOFF');
        if (reviewMaterials !== undefined) {
            if (!run.materialGaps?.length || !/^REVIEW_MATERIALS_INCOMPLETE/.test(run.error)) throw new Error('RUN_NOT_AWAITING_MATERIAL_SELECTION');
            const selection=materials.options(reviewMaterials);
            // Supplements add to the established task scope; they cannot drop
            // earlier explicit roots merely to escape an incomplete review.
            selection.paths=materials.options({paths:[...new Set([...run.config.reviewMaterials.paths,...selection.paths])]}).paths;
            run.config.reviewMaterials = selection;
            run.decisions = [...(run.decisions || []), {note:note.trim(),at:now(),kind:'REVIEW_MATERIAL_SELECTION'}];
            run.phase = run.phase === 'TARGET_REVIEW' ? 'TARGET_REVIEW' : 'REVIEW';
            run.continuationCheckpoint = {version:1,phase:run.phase,round:run.round};
            run.continuation = {fromPhase:run.phase,requestedAt:now(),checkpoint:run.continuationCheckpoint};
            this.save(run,'review_material_selection');
            return this.launch(run);
        }
        if (!Number.isInteger(extraRounds) || extraRounds < 1 || extraRounds > 20) throw new Error('INVALID_RUN_LIMIT');
        if (run.mode === 'plan') {
            // Human decisions cannot silently expand a previously approved plan.
            const plan = this.store.approvedPlan({ workspaceRoot: run.workspaceRoot, planId, approvalId });
            if(run.approval?.planId!==plan.id){run.planSourceSnapshot=plan.sourceSnapshot||null;run.planSourceValidated=false;run.lastReview=null;}
            if(plan.scope)run.config.scope=plan.scope;
            run.acceptanceCriteria=plan.requirements||[];
            run.taskPrompt = plan.finalPlan; run.config.taskPrompt = plan.finalPlan;
            run.approval = { planId: plan.id, ...plan.approval };
        }
        run.decisions = [...(run.decisions || []), { note: note.trim(), at: now(), approval: run.approval }];
        run.progressCheckpoint=null;run.attention=null;
        run.round++; run.maxRounds = run.round + extraRounds - 1;
        run.config.maxRounds = run.maxRounds;
        run.phase = 'TEST'; run.resumeFrom = 'HUMAN_DECISION'; run.cleanRounds = 0; run.failures = 0;
        this.save(run, 'human_decision', { note });
        return this.launch(run);
    }
    executionTimeout(run, nowMs = Date.now()) {
        const configuredMs = boundedTimeout((run.config.timeoutSeconds ?? 1200) * 1000);
        const remainingMs = remainingActiveMilliseconds(run, nowMs);
        if (remainingMs !== null && remainingMs < 1) throw new Error('BUDGET_EXHAUSTED: MAX_ACTIVE_SECONDS_EXCEEDED');
        const wallRemaining=run.livenessDeadlineUnixMs===undefined?Infinity:run.livenessDeadlineUnixMs-nowMs;
        if(wallRemaining<1)throw new Error('REVIEW_LIVENESS_RUN_DEADLINE_EXHAUSTED');
        return Math.min(configuredMs, remainingMs ?? Infinity,wallRemaining);
    }
    async call(run, role, prompt, signal, accept = value => value, recovery = {}) {
        if (signal.aborted) throw new Error('RUN_CANCELLED');
        if(role==='review'&&run.config.reviewContexts&&prompt.length>run.config.reviewMaterials.maxPromptChars)throw new Error('REVIEW_CONTEXT_PROMPT_LIMIT');
        const prefix = role === 'review' ? 'review' : 'dev';
        const invocation = `${run.round}-${role}-${crypto.randomUUID()}`;
        const artifact = name => this.store.file('runs', run.id, `${invocation}.${name}`);
        fs.writeFileSync(artifact('prompt.txt'), prompt);
        if (role === 'review') run.lastReviewPromptArtifact = path.basename(artifact('prompt.txt'));
        const request = { provider: run.config[`${prefix}Provider`], model: run.config[`${prefix}Model`],
            reasoningEffort: run.config[`${prefix}ReasoningEffort`], sessionId: run[`${prefix}SessionId`],
            workspaceRoot: run.workspaceRoot, role, prompt,
            requireSessionContinuation: role === 'review' && isAgyProvider(run.config.reviewProvider) && (recovery.requireSessionContinuation || (run.materialReviewProgress?.parts.length || 0) > 0),
            sessionDirectory: path.join(this.store.root, 'sessions') };
        if(role==='review'&&recovery.context){request.sessionId=recovery.sessionId;request.requireSessionContinuation=recovery.requireSessionContinuation;}
        if (role === 'review' && isAgyProvider(request.provider)) request.reviewOutputKind = recovery.maintenance ? 'review' : run.phase === 'TARGET_REVIEW' ? 'targeted' : 'review';
        if(role==='review'&&run.config.reviewMode===whole.MODE){request.reviewOutputKind='whole';request.wholeChangeReview=true;request.wholeChangeIds=whole.read(path.dirname(this.store.file('runs',run.id)),run.wholeReviewMaterial).changes.map(c=>c.id);request.requireSessionContinuation=false;}
        // Ledger checkpoints: before the provider, after output, after validation (accept).
        const meta = { stepId: `round-${run.round}:${run.phase}`, role, phase: run.phase, provider: request.provider,
            promptArtifact: path.basename(artifact('prompt.txt')),
            model: request.model, reasoningEffort: request.reasoningEffort, sessionId: request.sessionId };
        const proofPath=artifact('public-result.json');
        try {
        const result=await trackedCall(run, meta, { signal, accept, persist: () => this.save(run, 'call_ledger'),
            invoke: async (attemptId, innerSignal) => {
                let response;
                const effectiveSignal = innerSignal || signal;
                const at = Date.now();
                if(role==='review'&&run.config.reviewLiveness&&!run.livenessDeadlineUnixMs){run.livenessDeadlineUnixMs=at+run.config.reviewLiveness.maxRunSeconds*1000;this.save(run,'review_liveness_deadline');}
                const deadlineUnixMs = Math.min(at + this.executionTimeout(run, at), recovery.deadlineUnixMs ?? Infinity);
                const timeoutMs = deadlineUnixMs - at;
                if (timeoutMs < 1) throw new Error('EXECUTION_TIMEOUT: Original review part deadline exhausted.');
                try { response = await this.agent(request, { signal: effectiveSignal, timeoutMs, deadlineUnixMs,
                    attemptId, diagnosticPath:artifact('diagnostic.json'), publicProofPath:proofPath,
                    reviewLiveness:role==='review'?run.config.reviewLiveness:undefined,
                    onDiagnostic:value=>{
                        if(!effectiveSignal.aborted&&activity.update(run,attemptId,value))this.save(run,'review_activity');
                    },
                    onOutput: (text, stream) => {
                        fs.appendFileSync(artifact('log.txt'), text);
                        this.emit('log', { time: now(), type: stream, message: text, runId: run.id });
                    }, onSpawn: proc => { run.activePid = proc.pid; this.save(run, 'process_started', { pid: proc.pid, invocation }); } });
                } catch(error){run.lastCallCleanupVerified=error.cleanupVerified===true;throw error;} finally {
                    if(recovery.context&&run.activePid){
                        let alive=true;try{process.kill(run.activePid,0);}catch(error){alive=error.code!=='ESRCH';}
                        if(alive)throw new Error('REVIEW_CONTEXT_PROCESS_STILL_RUNNING: Previous bridge cleanup is not proven; restart is blocked.');
                    }
                    run.activePid = null;
                }
                if (effectiveSignal.aborted) throw effectiveSignal.reason || new Error('RUN_CANCELLED');
                fs.writeFileSync(artifact('response.txt'), response);
                run.lastResponseArtifact=path.basename(artifact('response.txt'));
                const attempt = run.callLedger.attempts.find(a=>a.id===attemptId);
                attempt.responseArtifact=run.lastResponseArtifact;
                attempt.promptArtifact=path.basename(artifact('prompt.txt'));
                if(role==='review'&&run.config.reviewMode===whole.MODE){
                    const proof=require('./agy-public-proof');
                    const p=proof.verify(proofPath,{attemptId,sessionId:request.sessionId,schema:reviewOutput('whole',request.wholeChangeIds).schema,text:response});
                    if(p.nativeInvocation?.provider!==request.provider||p.nativeInvocation?.model!==request.model||p.nativeInvocation?.reasoningEffort!==request.reasoningEffort||p.nativeInvocation?.wholeChangeReview!==true||p.nativeInvocation?.readOnlyMode!=='plan'||!p.nativeInvocation?.executable)throw Error('WHOLE_REVIEW_NATIVE_IDENTITY_MISMATCH');
                }
                return response;
            } });
        if(fs.existsSync(proofPath))require('./agy-public-proof').outcome(proofPath,'ACCEPTED');
        return result;
        } catch(error) {
            if(fs.existsSync(proofPath))require('./agy-public-proof').outcome(proofPath,'FAILED',/^([A-Z][A-Z0-9_]+)/.exec(error.message)?.[1]);
            throw error;
        }
    }
    reviewPrompt(run, snapshot) {
        return `${reviewSchema}
You are the independent reviewer. Inspect the actual source supplied inline for ${run.workspaceRoot}.
This is a READ-ONLY review. Do not modify files, commit, or delegate edits. Do not trust the developer's claims.
Mode: ${run.mode}. Scope: ${run.config.scope}
Task / approved requirements: ${run.taskPrompt}
Structured acceptance criteria: ${JSON.stringify(run.acceptanceCriteria||[])}
${run.acceptanceCriteria?.length?'For EVERY structured criterion return acceptanceChecks [{id,result:"PASS|FAIL|BLOCKED",evidence:"concrete source/test evidence"}]. Every ID exactly once. acceptanceComplete is true only if every criterion is PASS; insufficient business information is BLOCKED. Do not fabricate test execution.':''}
Human decisions (review the evidence, do not close bugs merely on instruction): ${JSON.stringify(run.decisions || [])}
Source snapshot: ${snapshot}
Audit the existing source even if there is NO git diff. Check regressions and new bugs across the stated scope.
${run.mode === 'plan' ? 'Verify all approved acceptance criteria. If the scope must change, return NEEDS_DECISION with reasons; do not extend the approved plan.' : ''}
Known bug inventory (reuse IDs; re-report a closed bug with its ID if it regresses):
${JSON.stringify(run.bugs)}
Latest test evidence: ${JSON.stringify({...run.testGate,output:undefined,outputLocation:'BEGIN_STUDIO_GATE_EVIDENCE_DATA below'})}
Developer report (untrusted): ${JSON.stringify(run.currentDevSubmission)}
Targeted verification of this source (independent evidence, still check regressions): ${JSON.stringify(run.targetedReview?.snapshot===snapshot?run.targetedReview:null)}
For EVERY non-closed bug, provide a verification with concrete code/test evidence. Omission does NOT close a bug.
Only mark RESOLVED when its acceptance condition is actually satisfied. Disagreements/false-positive claims use DISPUTED.
${evidenceInstructions}
List actual files/modules inspected in coverage. scopeComplete must be false if coverage or required validation is incomplete.
Return ONLY JSON:
{"verdict":"APPROVED|REJECTED|NEEDS_DECISION","summary":"...","scopeComplete":true,"acceptanceComplete":true,"coverage":["files inspected and checks performed; acceptance criteria and their evidence"],
"issues":[{"file":"relative path","lineRange":"10-20","severity":"LOW|MEDIUM|HIGH|CRITICAL","problem":"...","evidence":"reproduction or code evidence","acceptance":"how to prove fixed","fixSuggestion":"..."}],
"verifications":[{"id":"BUG-0001","result":"RESOLVED|UNRESOLVED|DISPUTED","evidence":"..."}]}
Do not list the same bug in both issues and verifications. ${run.config?.blockingSeverities?.length ? `Blocking severities for approval: ${run.config.blockingSeverities.join(', ')}. Non-blocking observations may still be reported without blocking APPROVED.` : 'APPROVED requires no outstanding confirmed bugs and complete scope.'}`;
    }
    async prepareReviewMaterials(run, snapshot, signal, basePrompt, endInstructions = reviewSchema, validateOnly = false) {
        if (!this.reusableGate(run,snapshot)) throw new Error('REVIEW_MATERIAL_GATE_INVALID');
        const gate = run.testGate;
        const evidence = fs.readFileSync(this.store.file('runs',run.id,gate.artifact),'utf8');
        // Restore the exact compact output from the verified artifact, never trust a
        // separately edited state.output. The full output remains in the run store.
        gate.output = evidence.slice(-16000); gate.truncated = evidence.length > 16000;
        if (materials.sensitive(gate.output)) throw new Error('REVIEW_EVIDENCE_UNSAFE: compact test output contains possible credentials; use a gate that does not print secrets.');
        let before = null;
        if (run.materialBaseline) {
            const bytes = fs.readFileSync(this.store.file('runs',run.id,run.materialBaseline.artifact));
            if (hash(bytes) !== run.materialBaseline.digest) throw new Error('REVIEW_BASELINE_DIGEST_MISMATCH');
            before = JSON.parse(bytes);
            if (before.workspaceKey !== run.workspaceKey) throw new Error('REVIEW_BASELINE_WORKSPACE_MISMATCH');
        }
        const current = await this.materialManifest(run,signal);
        if (!materials.gateMatches(gate,current)) throw new Error('SOURCE_CHANGED_AFTER_TEST');
        if (await this.sourceIdentity(run,signal) !== snapshot) throw new Error('SOURCE_CHANGED_AFTER_TEST');
        let changeProvenance=null;
        if(run.changeEvidence?.artifact) {
            const bytes=fs.readFileSync(this.store.file('runs',run.id,run.changeEvidence.artifact));
            changeProvenance={artifact:run.changeEvidence.artifact,sha256:hash(bytes),bytes:bytes.length,available:run.changeEvidence.available,
                supplied:'Full current selected source inline with file-level baseline/current digests. Original HEAD diff retained as artifact, not supplied inline; before-lines were not supplied for review.',limitations:run.changeEvidence.limitations};
        }
        const material = await materials.prepare({workspace:run.workspaceRoot,before,current,config:run.config.reviewMaterials,
            gate,evidence,snapshot,signal,basePrompt:basePrompt(),endInstructions,changeProvenance,requiredPaths:run.materialScopePaths||[],testScopePaths:run.materialTestScopePaths||null});
        run.materialScopePaths=material.manifest.coverage.mandatoryPaths;
        run.materialTestScopePaths=material.manifest.coverage.testScopePaths;
        if (await this.sourceIdentity(run,signal) !== snapshot) throw new Error('SOURCE_CHANGED_DURING_MATERIALS');
        // Deterministic identity permits reuse only when source, baseline, gate,
        // evidence, selection, policy and instructions all still match.
        const existing = run.reviewMaterials;
        let reused = false;
        if (existing?.id === material.manifest.id) try {
            const bytes = fs.readFileSync(this.store.file('runs',run.id,existing.artifact));
            reused = hash(bytes) === existing.digest && bytes.equals(Buffer.from(JSON.stringify(material,null,2)));
        } catch {}
        if(validateOnly){if(!reused||!material.manifest.complete)throw new Error('REVIEW_RESTART_MATERIAL_CHANGED');return material;}
        run.reviewMaterials = reused ? existing : materials.persist(this.store,run,material);
        this.save(run,reused?'review_materials_reused':'review_materials_prepared');
        if (!material.manifest.complete) {
            run.materialGaps = material.manifest.gaps;
            throw new Error('REVIEW_MATERIALS_INCOMPLETE: Inspect ' + run.reviewMaterials.artifact + '; inspect explicit gaps and supply missing safe context. Required source is packaged into bounded parts automatically.');
        }
        run.materialGaps = [];
        return material;
    }
    async reviewMaterialParts(run, material, snapshot, signal, targeted = false) {
        const multipart = material.parts.length > 1;
        const pending = run.bugs.filter(b=>b.status!==CLOSED);
        const epoch=contexts.open(this,run,material,targeted);
        const identity = hash(JSON.stringify({id:material.manifest.id,round:run.round,phase:run.phase,
            session:run.reviewSessionId,provider:run.config.reviewProvider,model:run.config.reviewModel,effort:run.config.reviewReasoningEffort,
            ...(isAgyProvider(run.config.reviewProvider)?{schemaPolicy:reviewOutput(targeted?'targeted':'review').policy}:{}),...(epoch?{epochId:epoch.id}:{})}));
        if(epoch&&run.materialReviewProgress?.identity&&run.materialReviewProgress.identity!==identity)throw new Error('REVIEW_CONTEXT_PROGRESS_BINDING_CHANGED');
        if(run.materialReviewProgress?.identity!==identity)run.materialReviewProgress={identity,packageId:material.manifest.id,parts:[]};
        const progress=run.materialReviewProgress;
        if(epoch&&(!Array.isArray(progress.parts)||progress.parts.some((p,i)=>p.id!==material.parts[i]?.id)))throw new Error('REVIEW_CONTEXT_RECEIPTS_NOT_EXACT_PREFIX');
        if(epoch&&JSON.stringify(epoch.contexts.flatMap(c=>c.parts))!==JSON.stringify(progress.parts.map(p=>p.id)))throw new Error('REVIEW_CONTEXT_RECEIPTS_INCOMPLETE: Context membership must exactly equal durable accepted receipts.');
        // Capture all review inputs, including approval and test metadata, before any
        // call. Revalidate before correction AND after it, without replaying DEV/tests.
        const binding=()=>hash(JSON.stringify({config:run.config,session:run.reviewSessionId,approval:run.approval,decisions:run.decisions,
            ...(isAgyProvider(run.config.reviewProvider)?{schemaPolicy:reviewOutput(targeted?'targeted':'review').policy}:{}),
            criteria:run.acceptanceCriteria,task:run.taskPrompt,gate:run.testGate,material:run.reviewMaterials}));
        const originalBinding=binding();
        const assertCurrent=async()=>{
            if(epoch)contexts.assertBinding(run,epoch,targeted);
            if(signal.aborted)throw new Error('RUN_CANCELLED');
            if(binding()!==originalBinding)throw new Error('REVIEW_CONFIG_CHANGED: Original review binding changed.');
            if(snapshot!==await this.sourceIdentity(run,signal) || !materials.same(material.sourceManifest,await this.materialManifest(run,signal)))throw new Error('SOURCE_CHANGED_DURING_REVIEW');
            if(!this.reusableGate(run,snapshot))throw new Error('REVIEW_MATERIAL_GATE_INVALID');
            const bytes=fs.readFileSync(this.store.file('runs',run.id,run.reviewMaterials.artifact));
            if(hash(bytes)!==run.reviewMaterials.digest)throw new Error('REVIEW_MATERIAL_DIGEST_MISMATCH');
            if(signal.aborted)throw new Error('RUN_CANCELLED');
            if(binding()!==originalBinding)throw new Error('REVIEW_CONFIG_CHANGED: Original review binding changed.');
        };
        const reports=[];
        for(const part of material.parts) {
            await assertCurrent();
            let evidenceFloors=[];
            const accept=text=>{
                const raw=parseObject(text);
                require('./review-phase-contract').assertSourceReport(raw);
                const missing=missingSourceEndLines(raw,run.testGate,snapshot);
                assertSourceEvidenceFloor(raw,evidenceFloors);
                const floor=missing.length||evidenceFloors.length?sourceEvidenceFloor(raw):null;
                const validate=()=>{
                    if(multipart || raw.materialPart!==undefined)validateReceipt(raw,material.manifest,part);
                    if(raw.supplementalPaths!==undefined) {
                        if(!Array.isArray(raw.supplementalPaths)||raw.supplementalPaths.length>80)throw new Error('INVALID_MATERIAL_SUPPLEMENT');
                        if(raw.supplementalPaths.length) {
                            if(raw.scopeComplete!==false || raw.verdict==='APPROVED')throw new Error('CONTRADICTORY_MATERIAL_SUPPLEMENT');
                            materials.options({paths:raw.supplementalPaths.map(p=>{requiredText(p.reason,'supplement reason');return p.path;})});
                        }
                    }
                    // Evidence has been inspected in every field. For the omission
                    // case ONLY, validate all remaining report semantics on a throwaway
                    // projection without evidenceRefs. Never fill a range or accept
                    // this projection: a new complete strictly valid answer is required.
                    const candidate=missing.length?JSON.parse(JSON.stringify(raw)):raw;
                    if(missing.length)for(const field of ['issues','verifications','acceptanceChecks'])for(const item of candidate[field]||[])delete item.evidenceRefs;
                    const report=targeted?{...parseTargetedReview(candidate,pending,run.testGate,snapshot),materialPart:raw.materialPart,supplementalPaths:raw.supplementalPaths}:candidate;
                    // Validate against a disposable clone; no partial bug mutation.
                    if(!targeted)applyReview(JSON.parse(JSON.stringify(run)),report,snapshot);
                    if(missing.length){
                        const error=new Error('MISSING_SOURCE_END_LINE: '+missing.join(', '));
                        error.sourceEvidenceFloor=sourceEvidenceFloor(raw);throw error;
                    }
                    return report;
                };
                try{return validate();}catch(error){
                    // Once omission recovery starts, even a later schema-format
                    // failure cannot discard new public concerns on the next call.
                    if(floor&&isOutputFormatError(error))error.sourceEvidenceFloor=floor;
                    throw error;
                }
            };
            const cached=progress.parts.find(p=>p.id===part.id);
            let report;
            if(cached) {
                if(epoch)contexts.validateCached(this,run,epoch,cached);
                const bytes=fs.readFileSync(this.store.file('runs',run.id,cached.artifact));
                if(hash(bytes)!==cached.digest)throw new Error('MATERIAL_PART_RESPONSE_DIGEST_MISMATCH');
                report=accept(bytes.toString('utf8'));
            } else {
                const limit=correctionLimit(run.config.reviewOutputCorrections);
                run.reviewOutputRecovery ||= [];
                let recovery=run.reviewOutputRecovery.find(r=>r.identity===identity&&r.partId===part.id);
                if(!recovery){
                    recovery={identity,partId:part.id,binding:originalBinding,deadlineUnixMs:Date.now()+this.executionTimeout(run),correctionsUsed:0,failures:[],state:'INITIAL'};
                    run.reviewOutputRecovery.push(recovery);this.save(run,'review_output_recovery_created');
                }
                if(recovery.binding!==originalBinding)throw new Error('REVIEW_CONFIG_CHANGED: Cannot reset correction binding.');
                evidenceFloors=recovery.sourceEvidenceFloors||[];
                if(['EXHAUSTED','CORRECTING','CORRECTION_PENDING'].includes(recovery.state))throw new Error('REVIEW_OUTPUT_CORRECTION_EXHAUSTED: Previous correction failed or was interrupted; allowance is not reset by resume.');
                let prompt=part.prompt,continuation=recovery.correctionsUsed>0,correctionError;
                if(continuation && recovery.failures.length){
                    const failure=recovery.failures.at(-1);
                    correctionError=new Error(failure.error);
                    prompt=correctionPrompt(part.prompt,correctionError,{packageId:material.manifest.id,partId:part.id,coverage:part.coverage});
                }
                while(true){
                    await assertCurrent();
                    if(Date.now()>=recovery.deadlineUnixMs)throw new Error('EXECUTION_TIMEOUT: Original review part deadline exhausted.');
                    let contextCall;
                    try {
                        if(epoch)contextCall=await contexts.prepareCall(this,run,epoch,part.id,reports,{signal,assertCurrent});
                        if(contextCall){
                            prompt=contexts.sourcePrompt(this,run,epoch,contextCall,part);
                            if(correctionError)prompt=correctionPrompt(prompt,correctionError,{packageId:material.manifest.id,partId:part.id,coverage:part.coverage});
                            contextCall.sourceFraming.promptDigest=hash(prompt);
                        }
                        report=await this.call(run,'review',(contextCall?.prefix||'')+prompt,signal,async text=>{
                            await assertCurrent();
                            if(contextCall)contexts.native(this,run,contextCall.context);
                            if(Date.now()>=recovery.deadlineUnixMs)throw new Error('EXECUTION_TIMEOUT: Response exceeded original review part deadline.');
                            return accept(text);
                        },
                            {...contextCall,deadlineUnixMs:Math.min(recovery.deadlineUnixMs,epoch?.deadlineUnixMs??Infinity),requireSessionContinuation:contextCall?contextCall.requireSessionContinuation:continuation});
                        if(contextCall)recovery.contextProof=contexts.completeCall(this,run,epoch,contextCall,part.id);
                        recovery.state='COMPLETED';break;
                    } catch(error){
                        // trackedCall has already persisted INVALID_RESPONSE and charged
                        // its attempt. Never catch/retry a failed native invocation here.
                        const attempt=run.callLedger?.attempts.at(-1);
                        const eligible=isAgyProvider(run.config.reviewProvider)&&attempt?.status==='INVALID_RESPONSE'&&isOutputFormatError(error);
                        if(!eligible)throw error;
                        if(error.sourceEvidenceFloor){
                            evidenceFloors.push(error.sourceEvidenceFloor);
                            recovery.sourceEvidenceFloors=evidenceFloors;
                        }
                        if(epoch)epoch.pending=null;
                        recovery.failures.push({attemptId:attempt.id,error:error.message,responseArtifact:attempt.responseArtifact,promptArtifact:attempt.promptArtifact,at:now()});
                        recovery.state=recovery.correctionsUsed<limit?'CORRECTION_PENDING':'EXHAUSTED';
                        this.save(run,'review_output_invalid',{partId:part.id,attemptId:attempt.id,correctionsUsed:recovery.correctionsUsed,limit});
                        if(recovery.state==='EXHAUSTED')throw error;
                        await assertCurrent();
                        if(Date.now()>=recovery.deadlineUnixMs)throw new Error('EXECUTION_TIMEOUT: Original review part deadline exhausted.');
                        recovery.correctionsUsed++;recovery.state='CORRECTING';
                        this.save(run,'review_output_correction',{partId:part.id,correction:recovery.correctionsUsed,deadlineUnixMs:recovery.deadlineUnixMs});
                        correctionError=error;
                        prompt=correctionPrompt(part.prompt,error,{packageId:material.manifest.id,partId:part.id,coverage:part.coverage});
                        continuation=true;
                    }
                }
                await assertCurrent();
                const artifact=run.lastResponseArtifact;
                progress.parts.push({id:part.id,artifact,digest:hash(fs.readFileSync(this.store.file('runs',run.id,artifact))),promptArtifact:run.lastReviewPromptArtifact,...(epoch?{context:recovery.contextProof}:{})});
                this.save(run,'review_material_part_completed',{partId:part.id,packageId:material.manifest.id});
            }
            reports.push(report);
            if(report.supplementalPaths?.length) {
                // Retain the independent response/receipt without applying any
                // partial findings or bug verifications to the real inventory.
                run.materialGaps=report.supplementalPaths.map(p=>({path:p.path,reason:'REVIEWER_REQUESTED_CONTEXT',detail:p.reason}));
                this.save(run,'review_material_supplement_requested',{partId:part.id,requests:run.materialGaps});
                throw new Error('REVIEW_MATERIALS_INCOMPLETE: Reviewer requires specific supplemental paths: '+JSON.stringify(run.materialGaps)+'. Add them through reviewMaterials.paths; unchanged source/evidence reuses the gate.');
            }
        }
        await assertCurrent();
        const report=multipart?aggregate(reports,material.manifest,material.parts,pending,targeted):reports[0];
        if(epoch&&!targeted)contexts.normalizeCoverage(report,reports,progress.parts);
        if(epoch)await contexts.reconcile(this,run,epoch,report,reports,assertCurrent,signal);
        run.materialReviewHistory ||= [];
        run.materialReviewHistory.push({identity,packageId:material.manifest.id,phase:run.phase,round:run.round,parts:JSON.parse(JSON.stringify(progress.parts))});
        this.save(run,'review_material_parts_completed');
        return report;
    }
    async drive(run, signal) {
        try {
            if(run.config.reviewMode===whole.MODE){
                if(!run.wholeTaskBaseline)throw Error('WHOLE_REVIEW_BASELINE_MISSING');
                const directory=path.dirname(this.store.file('runs',run.id));
                whole.read(directory,run.wholeTaskBaseline);
                if(!run.currentDevSubmission&&!run.history.length&&run.phase==='DEV'&&whole.stableCapture(run,directory).identity!==whole.read(directory,run.wholeTaskBaseline).identity)throw Error('WHOLE_REVIEW_TASK_START_DRIFT');
            }
            if(run.planSourceSnapshot&&!run.planSourceValidated){
                if(await this.snapshot(run.workspaceRoot,signal)!==run.planSourceSnapshot)throw new Error('APPROVED_PLAN_SOURCE_CHANGED');
                run.planSourceValidated=true;this.save(run,'approved_source_checked');
            }
            if (run.baselineClean === undefined) {
                const status = await git(run.workspaceRoot, ['status', '--porcelain'], signal);
                run.baselineClean = status.code === 0 && !status.stdout.trim();
                if (run.config.autoCommit && !run.baselineClean) throw new Error('AUTO_COMMIT_REQUIRES_CLEAN_WORKSPACE');
            }
            while (run.round <= run.maxRounds) {
                if (signal.aborted) throw new Error('RUN_CANCELLED');
                if(run.reviewEpoch?.restartOrdinal&&run.reviewEpoch.round===run.round&&!['REVIEW','DECIDE'].includes(run.phase))throw new Error('READ_ONLY_REVIEW_RESTART_PHASE_INVALID: Gate/source invalidation or additional work requires explicit controller handling; DEV/test replay is blocked.');
                this.save(run, 'phase');
                if(run.phase==='CONTROLLER_REVIEW_HANDOFF'){
                    run.status='NEEDS_ATTENTION';run.error='CONTROLLER_MATERIAL_HANDOFF';
                    run.attention={reason:run.error,summary:'Developer completed; controller must prepare the full review material before TEST/REVIEW.'};
                    this.save(run,'controller_material_handoff_parked');break;
                }
                if (run.phase === 'DEV') {
                    const beforeDev=await this.sourceIdentity(run,signal);
                    if (!run.materialBaseline && (run.continuation || run.materialsVersion !== materials.VERSION)) run.materialBaselineUnavailable = true;
                    if (run.config.reviewMode!==whole.MODE&&!run.materialBaseline && !run.materialBaselineUnavailable) {
                        const baseline = await this.materialManifest(run,signal);
                        const confirm = await this.materialManifest(run,signal);
                        if (!materials.same(baseline,confirm) || beforeDev !== await this.sourceIdentity(run,signal)) throw new Error('SOURCE_CHANGED_DURING_BASELINE');
                        const name = 'review-source-before-dev.json';
                        fs.writeFileSync(this.store.file('runs',run.id,name),JSON.stringify(baseline,null,2));
                        run.materialBaseline = {artifact:name,digest:hash(fs.readFileSync(this.store.file('runs',run.id,name)))};
                        this.save(run,'dev_source_baseline');
                    }
                    const continuationPrompt = run.continuation ? `EXPLICIT CONTINUATION of interrupted ${run.resumeFrom} in the SAME independent developer session.
Read actual files, persisted evidence and current task state before acting. Preserve already-completed source changes and evidence; do not blindly replay mutations. Finish unfinished implementation, validation reporting and developer/SOP finalization for this task. Obey the target repository's SOP takeover/ownership rules if applicable; do not automatically claim or alter an ownership registry. Do not invent successful tests. Previous output may be partial or unvalidated.
` : '';
                    const openBugs = run.bugs.filter(b => b.status !== CLOSED);
                    const blockingSevs = Array.isArray(run.config?.blockingSeverities) && run.config.blockingSeverities.length ? run.config.blockingSeverities : null;
                    const bugsSection = blockingSevs
                        ? `Blocking bugs (MUST fix; severities ${blockingSevs.join('/')}):\n${JSON.stringify(openBugs.filter(b => blockingSevs.includes(b.severity)))}\nNon-blocking observations (optional; do NOT waste extra rounds on these):\n${JSON.stringify(openBugs.filter(b => !blockingSevs.includes(b.severity)))}`
                        : JSON.stringify(openBugs);
                    const prompt = `${continuationPrompt}Implement the task in ${run.workspaceRoot}. Do not commit or push.
Task / approved plan: ${run.taskPrompt}
Human decisions: ${JSON.stringify(run.decisions || [])}
Scope: ${run.config.scope}
${run.mode === 'plan' ? 'Implement ONLY the human-approved plan. If it requires scope changes, return JSON {"needsDecision":true,"summary":"reason and proposed change"} without extending scope.' : ''}
Fix the outstanding bugs; add regression tests where appropriate. Never close bugs yourself.
${bugsSection}
Last independent review: ${JSON.stringify(run.lastReview)}
Last test evidence: ${JSON.stringify(run.testGate)}
Return ONLY JSON {"summary":"changes and validation","needsDecision":boolean,"fixes":[{"id":"BUG-0001","summary":"fix or disagreement evidence"}]}. Set needsDecision honestly; controllerManagedReview=${run.config.controllerManagedReview===true} structurally parks successful completion for controller material preparation regardless of this flag.`;
                    let submission;
                    let devPrompt = prompt;
                    for (let devAttempt = 0; devAttempt <= 1; devAttempt++) {
                        try {
                            submission = await this.call(run, 'dev', devPrompt, signal, parseDevSubmission);
                            break;
                        } catch (error) {
                            const code = String(error?.message || '').split(':')[0];
                            if (devAttempt === 0 && ['INVALID_AGENT_JSON', 'INVALID_DEV_SCHEMA', 'INVALID_REVIEW'].includes(code) && !signal.aborted) {
                                this.emit('log', { time: now(), type: 'stderr', message: `DEV 输出格式校验失败，自动发起格式纠正重试 (${error.message})`, runId: run.id });
                                devPrompt = `${prompt}\n\nDEV_OUTPUT_CORRECTION\nYour previous response was rejected (${error.message}). Continue in this SAME session without re-editing files or outputting any status/progress preface. Return ONLY one raw JSON object: {"summary":"changes and validation","needsDecision":boolean,"fixes":[{"id":"BUG-0001","summary":"fix or disagreement evidence"}]}.`;
                                continue;
                            }
                            throw error;
                        }
                    }
                    run.currentDevSubmission = submission;
                    const afterDev=await this.sourceIdentity(run,signal);
                    const wholeEnd=run.config.reviewMode===whole.MODE?whole.stableCapture(run,path.dirname(this.store.file('runs',run.id))):null;
                    if(wholeEnd){whole.inventory(whole.read(path.dirname(this.store.file('runs',run.id)),run.wholeTaskBaseline),wholeEnd,run.config.taskOwnership);run.wholeTaskEndIdentity=wholeEnd.identity;}
                    if(wholeEnd){
                        const material=whole.prepare(run,path.dirname(this.store.file('runs',run.id)),wholeEnd);
                        run.changeEvidence={beforeSnapshot:material.manifest.startIdentity,afterSnapshot:wholeEnd.identity,artifact:material.manifest.diff.artifact,inventory:material.ref,available:true,limitations:'Exact task-start to current index/worktree delta across bound roots, including full new/deleted bytes; baseline dirty edits remain baseline. Binary/generated and repository limitations are explicit in the inventory.'};
                    }else{
                    let diff;
                    try { diff=await git(run.workspaceRoot,['diff','HEAD','--'],signal); }
                    catch(error) { if(signal.aborted)throw error;diff={code:null,stderr:error.message}; }
                    const diffArtifact=`changes-${run.round}-${crypto.randomUUID()}.txt`;
                    fs.writeFileSync(this.store.file('runs',run.id,diffArtifact),diff.code===0?diff.stdout:'Git diff unavailable: '+diff.stderr);
                    run.changeEvidence={beforeSnapshot:beforeDev,afterSnapshot:afterDev,artifact:diffArtifact,available:diff.code===0,limitations:'Diff is against HEAD, includes pre-existing tracked changes, and excludes untracked files. Snapshot fingerprints identify before/after source states, not a standalone patch.'};
                    }
                    if(run.config.controllerManagedReview){
                        run.controllerReviewHandoff={state:'PARKED',round:run.round,submissionDigest:hash(JSON.stringify(submission)),afterSnapshot:afterDev,...(wholeEnd?{afterIdentity:wholeEnd.identity,reviewMode:whole.MODE,baseline:run.wholeTaskBaseline}:{}),createdAt:now()};
                        run.continuation=null;run.resumeFrom=null;run.phase='CONTROLLER_REVIEW_HANDOFF';
                        this.save(run,'dev_completed');continue;
                    }
                    if (submission.needsDecision) { run.status = 'NEEDS_ATTENTION'; run.error = submission.summary; break; }
                    for (const bug of run.bugs.filter(b => b.status !== CLOSED)) bug.status = 'AWAITING_VERIFICATION';
                    run.continuation = null; run.resumeFrom = null;
                    run.phase = 'TEST'; this.save(run, 'dev_completed');
                }
                if (run.phase === 'TEST') {
                    const wholeDirectory=path.dirname(this.store.file('runs',run.id));
                    const wholeBefore=run.config.reviewMode===whole.MODE?whole.stableCapture(run,wholeDirectory):null;
                    if(wholeBefore&&run.wholeTaskEndIdentity&&wholeBefore.identity!==run.wholeTaskEndIdentity)throw Error('WHOLE_REVIEW_SOURCE_CHANGED_BEFORE_TEST');
                    const before = wholeBefore?wholeBefore.identity:await this.sourceIdentity(run,signal);
                    const materialBefore = wholeBefore?{snapshot:before,workspaceKey:run.workspaceKey}:await this.materialManifest(run,signal);
                    if (run.lastReview && run.lastReview.snapshot !== before) run.cleanRounds = 0;
                    const testStartedAt = Date.now();
                    const testTimeoutMs = this.executionTimeout(run, testStartedAt);
                    const skipTestGate = run.config.allowNoTestGate === true && (!run.config.verifyCommand || run.config.verifyCommand === 'NO_TEST_GATE' || /^\s*(exit\s+0|true)\s*;?\s*$/i.test(run.config.verifyCommand));
                    let result;
                    if (skipTestGate) {
                        result = { code: 0, stdout: 'Test gate skipped by configuration (allowNoTestGate=true). Code review remains enforced.\n', stderr: '' };
                    } else {
                        try { result = await this.command('pwsh', ['-NoProfile', '-Command', run.config.verifyCommand], {
                            cwd: run.workspaceRoot, signal, timeoutMs: testTimeoutMs, deadlineUnixMs: testStartedAt + testTimeoutMs,
                            onSpawn: proc => { run.activePid = proc.pid; this.save(run, 'test_process_started', { pid: proc.pid }); },
                            onOutput: (text, type) => this.emit('log', { time: now(), type, message: text, runId: run.id }) });
                        } catch (error) {
                            if (/EXECUTION_TIMEOUT/.test(error.message) && remainingActiveMilliseconds(run) === 0) throw new Error('BUDGET_EXHAUSTED: MAX_ACTIVE_SECONDS_EXCEEDED');
                            throw error;
                        }
                    }
                    run.activePid = null;
                    const wholeAfter=wholeBefore?whole.stableCapture(run,wholeDirectory):null;
                    const after = wholeAfter?wholeAfter.identity:await this.sourceIdentity(run,signal);
                    const materialAfter = wholeAfter?{snapshot:after,workspaceKey:run.workspaceKey}:await this.materialManifest(run,signal);
                    const sourceChanged = before !== after || !materials.same(materialBefore,materialAfter) || (!!wholeBefore&&wholeBefore.identity!==wholeAfter.identity);
                    const output = `${result.stdout}\n${result.stderr}`;
                    const testArtifact=`tests-${run.round}-${run.failures}-${crypto.randomUUID()}.txt`;
                    fs.writeFileSync(this.store.file('runs', run.id, testArtifact), output);
                    run.testGate = { status: result.code === 0 && !sourceChanged ? 'PASS' : 'FAIL', exitCode: result.code, skipped: skipTestGate,
                        artifact:testArtifact, evidenceDigest:hash(output), truncated:output.length>16000, beforeSnapshot:before, snapshot: after, command: run.config.verifyCommand, output: output.slice(-16000), at: now(),
                        sourceChanged, materialSourceIdentity:materialAfter.snapshot,materialPolicyVersion:materials.VERSION };
                    if(wholeAfter)run.testGate.wholeSourceIdentity=wholeAfter.identity;
                    if(wholeAfter&&sourceChanged)throw Error('WHOLE_REVIEW_SOURCE_CHANGED_DURING_GATE');
                    if (run.currentDevSubmission) run.currentDevSubmission.testGateStatus = run.testGate.status;
                    // On the initial audit and on recovery, always inspect before allowing a mutation.
                    if (run.testGate.status !== 'PASS' && !(run.mode === 'audit' && !run.lastReview) && !run.resumeFrom) {
                        run.cleanRounds = 0; run.failures++;
                        if (run.failures >= run.config.maxSelfHealAttempts) {
                            run.status='NEEDS_ATTENTION';run.error='TEST_GATE_SELF_HEAL_EXCEEDED: 测试连续失败，请查看输出并调整方案后继续。';
                            run.attention={reason:'TEST_GATE_STALLED',summary:run.error,testGate:run.testGate,attempts:run.failures};break;
                        }
                        run.phase = 'DEV'; this.save(run, 'test_failed'); continue;
                    }
                    for(const bug of run.bugs)if(bug.status===CLOSED&&bug.history?.at(-1)?.snapshot!==after){
                        bug.status='AWAITING_VERIFICATION';bug.history||=[];
                        bug.history.push({round:run.round,status:bug.status,snapshot:after,at:now(),evidence:'源码已变化，先前关闭证据需要在当前版本重新验证。'});
                    }
                    run.continuation = null; run.resumeFrom = null; run.phase = run.config.reviewMode!==whole.MODE&&run.sourceAudit&&run.bugs.some(b=>b.status!==CLOSED)?'TARGET_REVIEW':'REVIEW'; this.save(run, 'test_completed');
                }
                if(run.phase==='TARGET_REVIEW'){
                    const before=await this.sourceIdentity(run,signal);
                    if(before!==run.testGate.snapshot)throw new Error('SOURCE_CHANGED_AFTER_TEST');
                    const pending=run.bugs.filter(b=>b.status!==CLOSED);
                    const targetedSchema = 'Return ONLY JSON {"summary":"checks and limitations","verifications":[{"id":"BUG-0001","result":"RESOLVED|UNRESOLVED|DISPUTED","evidence":"concrete source/test evidence"}]}. Include every requested ID exactly once. No new issue IDs in this step.';
                    const makePrompt=()=>`${targetedSchema}
TARGETED_REPAIR_REVIEW: Read-only independent verification in ${run.workspaceRoot}. Do not edit, commit or delegate fixes.
For EACH listed issue, inspect its original trigger, acceptance condition, changed source and regression tests. Do not trust developer claims or equate a passing test command with proof. Missing/insufficient evidence means UNRESOLVED; business or design disagreement means DISPUTED. The overall regression review happens separately afterwards.
Source fingerprint: ${before}
Original audit and verification evidence: ${JSON.stringify(run.sourceAudit)}
Issues to verify (exact IDs required): ${JSON.stringify(pending)}
Test evidence: ${JSON.stringify({...run.testGate,output:undefined,outputLocation:'BEGIN_STUDIO_GATE_EVIDENCE_DATA below'})}
Developer claims: ${JSON.stringify(run.currentDevSubmission)}
Human decisions: ${JSON.stringify(run.decisions||[])}
The bounded source package below includes actual files; a HEAD diff is not used as source evidence.
${evidenceInstructions}
Return ONLY JSON {"summary":"checks and limitations","verifications":[{"id":"BUG-0001","result":"RESOLVED|UNRESOLVED|DISPUTED","evidence":"concrete source/test evidence for this acceptance condition"}]}. Include every requested ID exactly once. No new issue IDs in this step.`;
                    const material = await this.prepareReviewMaterials(run,before,signal,makePrompt,targetedSchema);
                    const report=await this.reviewMaterialParts(run,material,before,signal,true);
                    if(before!==await this.sourceIdentity(run,signal))throw new Error('SOURCE_CHANGED_DURING_REVIEW');
                    if (!materials.same(material.sourceManifest,await this.materialManifest(run,signal))) throw new Error('SOURCE_CHANGED_DURING_REVIEW');
                    if(report.verifications.some(v=>v.result==='RESOLVED')&&run.testGate.status!=='PASS')throw new Error('UNVERIFIED_BUG_CLOSURE');
                    run.targetedReview={...report,responseArtifact:run.lastResponseArtifact,snapshot:before,round:run.round,at:now()};
                    run.targetedReviewHistory||=[];run.targetedReviewHistory.push(run.targetedReview);
                    this.save(run,'targeted_review_completed');
                    if(report.verifications.some(v=>v.result==='DISPUTED')){
                        for(const check of report.verifications.filter(v=>v.result==='DISPUTED')){
                            const bug=run.bugs.find(b=>b.id===check.id);bug.status='DISPUTED';bug.history.push({round:run.round,status:'DISPUTED',evidence:check.evidence,snapshot:before,at:now()});
                        }
                        run.status='NEEDS_ATTENTION';run.error='定向复查存在争议，请查看逐项证据并决定下一步。';
                        run.attention={reason:'TARGETED_DISPUTE',summary:run.error,verifications:report.verifications};break;
                    }
                    run.phase='REVIEW';this.save(run,'regression_review_started');
                }
                if (run.phase === 'REVIEW') {
                    const before = await this.sourceIdentity(run,signal);
                    if (before !== run.testGate.snapshot) throw new Error('SOURCE_CHANGED_AFTER_TEST');
                    const isWhole=run.config.reviewMode===whole.MODE;
                    let material,report;
                    if(isWhole){({material,report}=await this.reviewWholeChange(run,before,signal));}
                    else {material=await this.prepareReviewMaterials(run,before,signal,()=>this.reviewPrompt(run,before));report=await this.reviewMaterialParts(run,material,before,signal);}
                    if (before !== await this.sourceIdentity(run,signal)) throw new Error('SOURCE_CHANGED_DURING_REVIEW');
                    if (!isWhole&&!materials.same(material.sourceManifest,await this.materialManifest(run,signal))) throw new Error('SOURCE_CHANGED_DURING_REVIEW');
                    if (!this.reusableGate(run,before)) throw new Error('REVIEW_MATERIAL_GATE_INVALID');
                    if(run.sourceAudit&&!isWhole){
                        for(const check of report.verifications||[])if(check.result==='RESOLVED'&&run.bugs.some(b=>b.id===check.id&&b.status!==CLOSED)){
                            if(run.targetedReview?.snapshot!==before||run.targetedReview.round!==run.round||!run.targetedReview.verifications.some(v=>v.id===check.id&&v.result==='RESOLVED'))throw new Error('TARGETED_VERIFICATION_REQUIRED');
                        }
                    }
                    // Apply atomically in memory too: a malformed partial report must not close bugs.
                    const candidate = JSON.parse(JSON.stringify(run));
                    const outcome = applyReview(candidate, report, before);
                    const noProgress=trackProgress(candidate,outcome,before);
                    Object.assign(run, candidate);
                    if (run.currentDevSubmission) run.currentDevSubmission = null;
                    run.pendingReviewDecision = { clean: outcome.clean, needsDecision: outcome.needsDecision, noProgress, summary: report.summary, snapshot: before };
                    run.phase = 'DECIDE'; this.save(run, 'review_completed');
                }
                if (run.phase === 'DECIDE') {
                    const { clean, needsDecision, noProgress, summary, snapshot: before } = run.pendingReviewDecision;
                    if(run.config.reviewMode===whole.MODE&&run.wholeReviewFinalIdentity!==whole.stableCapture(run,path.dirname(this.store.file('runs',run.id))).identity)throw Error('WHOLE_REVIEW_SOURCE_CHANGED_BEFORE_DECISION');
                    if (before !== await this.sourceIdentity(run,signal) || !this.reusableGate(run,before) ||
                        !materials.gateMatches(run.testGate,await this.materialManifest(run,signal))) {
                        run.cleanRounds = 0; run.phase = 'TEST'; this.save(run, 'decision_source_changed'); continue;
                    }
                    if (signal.aborted) throw new Error('RUN_CANCELLED');
                    if (remainingActiveMilliseconds(run) === 0) throw new Error('BUDGET_EXHAUSTED: MAX_ACTIVE_SECONDS_EXCEEDED');
                    if (needsDecision) { run.status = 'NEEDS_ATTENTION'; run.error = summary; run.attention={reason:'REVIEW_DISPUTE',summary}; break; }
                    if(noProgress){run.status='NEEDS_ATTENTION';run.error=run.attention.summary;break;}
                    if (run.cleanRounds >= run.config.cleanRoundsRequired) {
                        if (run.config.autoCommit) {
                            const add = await git(run.workspaceRoot, ['add', '-A'], signal);
                            if (add.code !== 0) throw new Error('GIT_ADD_FAILED: ' + add.stderr);
                            if (before !== await this.sourceIdentity(run,signal)) throw new Error('SOURCE_CHANGED_BEFORE_COMMIT');
                            const staged = await git(run.workspaceRoot, ['diff', '--cached', '--quiet'], signal);
                            if (staged.code === 1) {
                                const commit = await git(run.workspaceRoot, ['commit', '-m', `fix: ${run.feature} (dual-agent verified)`], signal);
                                if (commit.code !== 0) throw new Error('GIT_COMMIT_FAILED: ' + commit.stderr);
                                run.commit = commit.stdout;
                            } else if (staged.code !== 0) throw new Error('GIT_STATUS_FAILED');
                        }
                        run.status = 'APPROVED'; run.phase = 'COMPLETE'; break;
                    }
                    if (run.round === run.maxRounds) { run.status = 'REJECTED_MAX_ROUNDS'; run.error = '达到审查轮数上限；尚未满足全部完成条件。'; break; }
                    if(run.reviewEpoch?.restartOrdinal&&run.reviewEpoch.round===run.round){
                        run.status='NEEDS_ATTENTION';run.error='READ_ONLY_REVIEW_RESTART_COMPLETED: Review epoch finished; remaining findings or clean-round requirements need explicit controller handling. No DEV or test replay is authorized by this restart.';
                        run.attention={reason:'READ_ONLY_REVIEW_RESTART_COMPLETED',summary:run.error};break;
                    }
                    run.round++;
                    // A clean pass needs another independent review, not another code edit.
                    run.phase = clean ? 'TEST' : 'DEV';
                    run.pendingReviewDecision = null; run.continuation = null; run.resumeFrom = null;
                    run.failures = 0;
                    this.save(run, 'round_advanced');
                }
            }
        } catch (error) {
            run.failure = { ...classifyProviderError(error), phase: run.phase, at: now(), action: 'OPERATOR_ATTENTION' };
            run.failureHistory ||= [];
            run.failureHistory.push(run.failure);
            if (error.code === 'BUDGET_EXHAUSTED' || /BUDGET_EXHAUSTED/.test(error.message)) {
                run.status = 'STOPPED';
                run.pauseReason = 'BUDGET_EXHAUSTED';
                run.allowedActions = ['INCREASE_BUDGET', 'MANUAL_RESUME'];
                run.error = error.message;
            } else {
                run.status = signal.aborted ? 'STOPPED' : /^REVIEW_MATERIALS_INCOMPLETE/.test(error.message) ? 'NEEDS_ATTENTION' : 'FAILED'; run.error = error.message;
            }
        } finally {
            if (signal.aborted && run.status !== 'APPROVED') run.status = 'STOPPED';
            this.save(run, 'finished', { status: run.status, error: run.error });
        }
        return run;
    }
}
module.exports = { Workflow, parseObject, applyReview, sourceSnapshot, TERMINAL };

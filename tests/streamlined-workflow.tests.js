'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { TeamProfiles } = require('../engine/team-profiles');
const { RunStore } = require('../engine/run-store');
const { PlanningWorkflow } = require('../engine/planning-workflow');
const { Workflow, applyReview } = require('../engine/workflow');
const { AuditWorkflow, detectGitChangedFiles } = require('../engine/audit-workflow');
const { runCli } = require('../bin/studio-cli');
const { handleRpcMessage, TOOLS } = require('../bin/studio-mcp');

function makeTemp(t, prefix = 'studio-streamlined-') {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const workspace = path.join(root, 'repo');
    fs.mkdirSync(workspace, { recursive: true });
    fs.writeFileSync(path.join(workspace, 'app.js'), 'const x = 1;\nmodule.exports = { x };\n');
    t.after(() => {
        assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir()));
        fs.rmSync(root, { recursive: true, force: true });
    });
    return { root, workspace, store: new RunStore(path.join(root, 'state')) };
}

test('TeamProfiles manages built-in and custom profiles and resolves role configs', t => {
    const { root } = makeTemp(t);
    const profiles = new TeamProfiles(path.join(root, 'state'));
    const initial = profiles.list();
    assert(initial.length >= 4);
    assert(initial.some(p => p.id === 'heterogeneous-default' && p.default));

    const saved = profiles.save({
        id: 'my-team',
        name: '我的跨模型小队',
        dev: { provider: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'high' },
        reviewer: { provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
        loopDefaults: { blockingSeverities: ['CRITICAL', 'HIGH'], allowNoTestGate: true }
    });
    assert.equal(saved.id, 'my-team');
    assert.equal(saved.builtin, false);

    profiles.setDefault('my-team');
    assert.equal(profiles.get().id, 'my-team');
    assert.equal(profiles.get('default').id, 'my-team');

    // Explicitly clearing default on the active default profile resets defaultProfileId
    profiles.save({ ...saved, default: false });
    assert.equal(profiles.get('default').id, 'heterogeneous-default');

    profiles.setDefault('my-team');
    const resolvedRun = profiles.resolveRunConfig('my-team', { maxRounds: 7, blockingSeverities: null });
    assert.equal(resolvedRun.config.devProvider, 'claude');
    assert.equal(resolvedRun.config.reviewProvider, 'codex');
    assert.equal(resolvedRun.config.maxRounds, 7);
    assert.equal(resolvedRun.config.blockingSeverities, null);
    assert.equal(resolvedRun.config.allowNoTestGate, true);

    assert.throws(() => profiles.save({ ...saved, loopDefaults: { ...saved.loopDefaults, acceptedReviewLimitations: ['Arbitrary prose'] } }), /INVALID_ACCEPTED_REVIEW_LIMITATIONS/);
    const withLimits = profiles.save({
        ...saved,
        loopDefaults: { ...saved.loopDefaults, acceptedReviewLimitations: ['Owned loopback tests do not establish deployed E2E behavior'] }
    });
    assert.deepEqual(withLimits.loopDefaults.acceptedReviewLimitations, ['Owned loopback tests do not establish deployed E2E behavior']);
    assert.deepEqual(profiles.resolveRunConfig('my-team').config.acceptedReviewLimitations, ['Owned loopback tests do not establish deployed E2E behavior']);

    assert.throws(() => profiles.remove('heterogeneous-default'), /CANNOT_DELETE_BUILTIN/);
    assert.equal(profiles.remove('my-team').ok, true);
    assert.equal(profiles.get().id, 'heterogeneous-default');
});

test('PlanningWorkflow synthesis converges proposals and quickApprove locks plan in one step', async t => {
    const { workspace, store } = makeTemp(t);
    const roles = [];
    const engine = new PlanningWorkflow(store, {
        snapshot: async () => 'snap-1',
        preflight: async () => ({ ok: true }),
        agent: async req => {
            roles.push(req.role);
            if (req.role === 'plan-investigate') {
                return JSON.stringify({
                    summary: 'Small module',
                    observations: [{ file: 'app.js', evidence: 'Exports x' }],
                    constraints: ['Zero deps'],
                    questions: ['Should x be configurable?', 'Need logging?']
                });
            }
            if (req.role === 'plan-propose') {
                return JSON.stringify({
                    summary: 'Proposal',
                    questions: [],
                    proposals: [{
                        title: `Plan by ${req.name}`,
                        approach: 'Add config helper',
                        benefits: 'Cleaner',
                        risks: 'Minor',
                        acceptance: [{ criterion: 'Config works', verification: 'Run unit test' }],
                        outOfScope: ['Rewrite']
                    }]
                });
            }
            if (req.role === 'plan-challenge') {
                const others = JSON.parse(/^Other proposals: (.+)$/m.exec(req.prompt)[1]);
                return JSON.stringify({
                    reviews: others.map(p => ({ proposalId: p.id, position: 'SUPPORT', reason: 'Looks solid' })),
                    questions: []
                });
            }
            if (req.role === 'plan-synthesize') {
                return JSON.stringify({
                    recommendedSummary: '推荐采纳第一套方案，改动最小。',
                    recommendedProposalIds: ['P-1-1'],
                    deferredProposalIds: ['P-2-1'],
                    tradeoffs: ['方案一改动最小，暂不做大规模重构'],
                    blockingQuestions: ['是否需要保留旧导出名？'],
                    unifiedPlan: '# 推荐实施方案\n- 在 app.js 中增加配置参数'
                });
            }
            throw new Error('Unexpected role ' + req.role);
        }
    });

    const rec = engine.create({
        workspaceRoot: workspace,
        idea: 'Make x configurable',
        synthesize: true,
        members: [{ name: 'Arch', provider: 'mock' }, { name: 'QA', provider: 'mock' }]
    });
    engine.launch(rec);
    await engine.active.promise;

    const ready = store.read('discussions', rec.id);
    assert.equal(ready.status, 'READY', ready.error);
    assert(roles.includes('plan-synthesize'));
    assert.equal(ready.synthesis.recommendedProposalIds[0], 'P-1-1');
    assert.equal(ready.questions.length, 1);
    assert.equal(ready.allQuestions.length, 2);

    const plan = await engine.quickApprove(rec.id, {
        workspaceRoot: workspace,
        note: '保留旧导出名，直接实施',
        answers: { 'Q-1': '保留旧导出名' }
    });
    assert.equal(plan.status, 'APPROVED');
    assert.match(plan.finalPlan, /推荐实施方案/);
    assert.equal(store.read('discussions', rec.id).status, 'APPROVED');
});

test('Workflow supports blockingSeverities exit gate and allowNoTestGate fallback', async t => {
    const { workspace, store } = makeTemp(t);
    let reviewRound = 0;
    let commandInvoked = false;
    const wf = new Workflow(store, {
        snapshot: async () => 'snap-v1',
        command: async () => { commandInvoked = true; return { code: 0, stdout: 'ok', stderr: '' }; },
        agent: async req => {
            if (req.role === 'dev') {
                return JSON.stringify({ summary: 'Implemented feature', needsDecision: false, fixes: [] });
            }
            reviewRound++;
            if (reviewRound === 1) {
                return JSON.stringify({
                    verdict: 'REJECTED',
                    summary: 'Found one HIGH bug and one LOW nit',
                    scopeComplete: true,
                    coverage: ['app.js'],
                    issues: [
                        { file: 'app.js', lineRange: '1', severity: 'HIGH', problem: 'Missing null check', evidence: 'line 1', acceptance: 'guard null', fixSuggestion: 'check null' },
                        { file: 'app.js', lineRange: '2', severity: 'LOW', problem: 'Prefer descriptive name', evidence: 'line 2', acceptance: 'rename x', fixSuggestion: 'rename' }
                    ],
                    verifications: []
                });
            }
            return JSON.stringify({
                verdict: 'APPROVED',
                summary: 'HIGH bug resolved; LOW nit remains non-blocking',
                scopeComplete: true,
                coverage: ['app.js'],
                issues: [],
                verifications: [{ id: 'BUG-0001', result: 'RESOLVED', evidence: 'Null check added' }]
            });
        }
    });

    const run = wf.create({
        workspaceRoot: workspace,
        taskPrompt: 'Add guard',
        devProvider: 'mock',
        reviewProvider: 'mock',
        verifyCommand: '',
        allowNoTestGate: true,
        blockingSeverities: ['CRITICAL', 'HIGH'],
        cleanRoundsRequired: 1,
        maxRounds: 4
    });
    wf.launch(run);
    await wf.active.promise;

    const done = store.read('runs', run.id);
    assert.equal(done.status, 'APPROVED', done.error);
    assert.equal(commandInvoked, false);
    assert.equal(done.testGate.skipped, true);
    assert.equal(done.round, 2);
    assert.equal(done.bugs.length, 2);
    assert.equal(done.bugs.find(b => b.severity === 'HIGH').status, 'VERIFIED_CLOSED');
    assert.notEqual(done.bugs.find(b => b.severity === 'LOW').status, 'VERIFIED_CLOSED');
    assert.equal(done.lastReview.blockingPending, 0);

    // Direct applyReview check: LOW issue alone does not block when blockingSeverities=['CRITICAL','HIGH']
    const base = {
        mode: 'direct',
        config: { blockingSeverities: ['CRITICAL', 'HIGH'] },
        bugs: [],
        history: [],
        round: 1,
        cleanRounds: 0,
        testGate: { status: 'PASS', snapshot: 's1' }
    };
    const out = applyReview(base, {
        verdict: 'APPROVED',
        summary: 'Only nitpick',
        scopeComplete: true,
        coverage: ['app.js'],
        issues: [{ file: 'app.js', lineRange: '1', severity: 'LOW', problem: 'Nit', evidence: 'line 1', acceptance: 'optional' }],
        verifications: []
    }, 's1');
    assert.equal(out.clean, true);
    assert.equal(out.blockingPending.length, 0);
    assert.equal(out.pending.length, 1);
});

test('AuditWorkflow supports git-diff scope detection and one-click quickRepair', async t => {
    const { workspace, store } = makeTemp(t);
    const gitInit = spawnSync('git', ['init'], { cwd: workspace, windowsHide: true });
    assert.equal(gitInit.status, 0);
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: workspace, windowsHide: true });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: workspace, windowsHide: true });
    spawnSync('git', ['add', '-A'], { cwd: workspace, windowsHide: true });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: workspace, windowsHide: true });
    fs.writeFileSync(path.join(workspace, 'app.js'), 'const x = 2;\nmodule.exports = { x };\n');
    fs.writeFileSync(path.join(workspace, 'new-feature.js'), 'module.exports = () => null;\n');
    fs.writeFileSync(path.join(workspace, '中文说明.txt'), '非 ASCII 路径测试\n');

    const detected = detectGitChangedFiles(workspace);
    assert.equal(detected.isGit, true);
    assert(detected.files.includes('app.js'));
    assert(detected.files.includes('new-feature.js'));
    assert(detected.files.includes('中文说明.txt'), `Expected unescaped non-ASCII filename, got ${JSON.stringify(detected.files)}`);

    // Non-git directory fails clearly when scopeMode='git-diff'
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-nongit-'));
    t.after(() => fs.rmSync(nonGit, { recursive: true, force: true }));
    fs.writeFileSync(path.join(nonGit, 'a.js'), '1\n');
    const probeAudit = new AuditWorkflow(store, { catalog: require('../models-config.json'), preflight: async () => ({ ok: true, results: [] }) });
    assert.throws(() => probeAudit.create({
        workspaceRoot: nonGit, scopeMode: 'git-diff', commonPrompt: 'Check', reviewers: [{ provider: 'mock' }]
    }), /NOT_A_GIT_REPOSITORY/);

    const catalog = require('../models-config.json');
    const auditEngine = new AuditWorkflow(store, {
        catalog,
        preflight: async () => ({ ok: true, results: [] }),
        snapshot: async () => 'git-snap-1',
        agent: async () => JSON.stringify({
            summary: 'Checked diff files',
            scopeComplete: true,
            coverage: ['app.js', 'new-feature.js'],
            findings: [
                { category: 'BUG', severity: 'HIGH', file: 'new-feature.js', lineRange: '1', problem: 'Returns null unexpectedly', evidence: 'always null', acceptance: 'return object' },
                { category: 'SUGGESTION', severity: 'LOW', file: 'app.js', lineRange: '1', problem: 'Add JSDoc', evidence: 'no doc', acceptance: 'jsdoc' }
            ]
        })
    });

    const auditRec = auditEngine.create({
        workspaceRoot: workspace,
        scopeMode: 'git-diff',
        commonPrompt: 'Review changed files',
        reviewers: [{ name: 'RevA', provider: 'mock' }, { name: 'RevB', provider: 'codex' }]
    });
    assert.match(auditRec.scope, /new-feature\.js/);
    auditEngine.launch(auditRec);
    await auditEngine.active.promise;

    const wf = new Workflow(store, {
        snapshot: async () => 'git-snap-1',
        command: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
        agent: async req => req.role === 'dev'
            ? JSON.stringify({ summary: 'Fixed null return', needsDecision: false, fixes: [{ id: 'BUG-0001', summary: 'Fixed' }] })
            : JSON.stringify({ verdict: 'APPROVED', summary: 'All fixed', scopeComplete: true, coverage: ['new-feature.js'], issues: [], verifications: [{ id: 'BUG-0001', result: 'RESOLVED', evidence: 'Verified' }] })
    });

    const repairRun = await auditEngine.quickRepair(wf, auditRec.id, {
        severities: ['CRITICAL', 'HIGH'],
        devProvider: 'mock',
        reviewProvider: 'mock',
        allowNoTestGate: true,
        cleanRoundsRequired: 1,
        blockingSeverities: ['CRITICAL', 'HIGH']
    });
    await wf.active.promise;
    const finished = store.read('runs', repairRun.id);
    assert.equal(finished.status, 'APPROVED', finished.error);
    assert.equal(finished.bugs.length, 1);
    assert.equal(finished.bugs[0].severity, 'HIGH');
});

test('CLI and MCP server orchestrate profiles, discussion, review, and autopilot loop over HTTP', async t => {
    const { root, workspace } = makeTemp(t, 'studio-cli-mcp-');
    process.env.STUDIO_DATA_DIR = path.join(root, 'state');
    delete require.cache[require.resolve('../server')];
    const { server } = require('../server');
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    t.after(async () => {
        await fetch(`${baseUrl}/api/stop`, { method: 'POST' }).catch(() => {});
        await new Promise(r => server.close(r));
    });

    // 1. CLI profiles
    const out = [];
    const profiles = await runCli(['profiles', '--json'], { baseUrl, stdout: s => out.push(s), stderr: () => {} });
    assert(profiles.some(p => p.id === 'mock-demo'));

    // 2. CLI discuss --wait + approve --launch --wait (with mock-demo profile)
    const discussed = await runCli(['discuss', 'Add config option', '--workspace', workspace, '--profile', 'mock-demo', '--wait', '--json'], {
        baseUrl, stdout: () => {}, stderr: () => {}
    });
    assert.equal(discussed.status, 'READY', discussed.error);
    assert(discussed.synthesis && discussed.synthesis.unifiedPlan);

    const approved = await runCli(['approve', discussed.id, '--note', 'Ship it', '--launch', '--profile', 'mock-demo', '--wait', '--json'], {
        baseUrl, stdout: () => {}, stderr: () => {}
    });
    assert(approved.planId);
    assert(approved.run && approved.run.id);
    // Mock provider intentionally returns NEEDS_ATTENTION for plan acceptance criteria
    assert(['APPROVED', 'NEEDS_ATTENTION'].includes(approved.run.status), approved.run.error);

    // 2b. CLI direct autopilot loop --wait with mock-demo completes APPROVED
    const looped = await runCli(['loop', 'Add smoke check', '--workspace', workspace, '--profile', 'mock-demo', '--no-test', '--wait', '--json'], {
        baseUrl, stdout: () => {}, stderr: () => {}
    });
    assert.equal(looped.status, 'APPROVED', looped.error);

    // 3. MCP protocol handshake & tool calls
    const pkg = require('../package.json');
    const initResp = await handleRpcMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { baseUrl });
    assert.equal(initResp.result.serverInfo.name, 'dual-agent-studio');
    assert.equal(initResp.result.serverInfo.version, pkg.version);

    const listResp = await handleRpcMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { baseUrl });
    assert.equal(listResp.result.tools.length, TOOLS.length);

    // Setting default profile to mock-demo is respected by CLI/MCP when profileId is omitted!
    await fetch(`${baseUrl}/api/profiles/default`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: 'mock-demo' })
    });

    const profilesCall = await handleRpcMessage({
        jsonrpc: '2.0', id: 3, method: 'tools/call',
        params: { name: 'studio_list_profiles', arguments: {} }
    }, { baseUrl });
    assert.equal(profilesCall.result.isError, false);
    assert.match(profilesCall.result.content[0].text, /heterogeneous-default/);

    // Non-git workspace with scopeMode='full' uses default mock-demo profile without explicit profileId
    const reviewCall = await handleRpcMessage({
        jsonrpc: '2.0', id: 4, method: 'tools/call',
        params: { name: 'studio_parallel_review', arguments: { workspaceRoot: workspace, scopeMode: 'full', wait: true } }
    }, { baseUrl });
    assert.equal(reviewCall.result.isError, false);
    const reviewSummary = JSON.parse(reviewCall.result.content[0].text);
    assert.equal(reviewSummary.status, 'COMPLETED');

    // Explicit allowNoTestGate=false without verifyCommand on a repo with no test framework is NOT silently overridden
    const strictReject = await fetch(`${baseUrl}/api/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceRoot: workspace, taskPrompt: 'No test', profileId: 'mock-demo', allowNoTestGate: false })
    });
    assert.equal(strictReject.status, 400);
    assert.match((await strictReject.json()).error, /verifyCommand|REAL_TEST_COMMAND_REQUIRED/);

    // quick-approve with autoLaunch=true returns 200 with plan + launchError if launch fails (never loses approved plan)
    const d2 = await runCli(['discuss', 'Second check', '--workspace', workspace, '--wait', '--json'], {
        baseUrl, stdout: () => {}, stderr: () => {}
    });
    assert.equal(d2.status, 'READY');
    const qaRes = await fetch(`${baseUrl}/api/planning/${d2.id}/quick-approve`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workspaceRoot: workspace, autoLaunch: true, profileId: 'mock-demo', allowNoTestGate: false })
    });
    assert.equal(qaRes.status, 200);
    const qaData = await qaRes.json();
    assert.equal(qaData.plan.status, 'APPROVED');
    assert.equal(qaData.runId, null);
    assert.match(qaData.launchError, /verifyCommand|REAL_TEST_COMMAND_REQUIRED/);
});

test('Focus Mode workbench UI preserves user input/details across polling and sends explicit ALL/verifyCommand', async () => {
    const vm = require('vm');
    const elements = new Map();
    const requests = [];
    const loaded = [];
    class MockEl {
        constructor(id = '') {
            this.id = id; this.value = ''; this.textContent = ''; this.checked = false; this.disabled = false;
            this.hidden = false; this.open = false; this.children = []; this.options = []; this.dataset = {};
            this.style = {}; this.listeners = {}; this.classList = { set: new Set(), toggle(c, f) { f ? this.set.add(c) : this.set.delete(c); } };
        }
        set innerHTML(html) {
            this._html = html;
            for (const m of html.matchAll(/<([a-z][a-z0-9]*)\b([^>]*)>/gi)) {
                const attrs = m[2];
                const id = /\bid="([^"]+)"/.exec(attrs)?.[1];
                if (id) {
                    const el = new MockEl(id);
                    el.value = /\bvalue="([^"]*)"/.exec(attrs)?.[1] || '';
                    elements.set(id, el);
                }
            }
        }
        get innerHTML() { return this._html || ''; }
        add(opt) { this.options.push(opt); this.children.push(opt); }
        appendChild(n) { this.children.push(n); return n; }
        replaceChildren(...n) { this.children = n; this.options = n; }
        addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); }
        querySelector() { return null; }
        querySelectorAll() { return []; }
        focus() { doc.activeElement = this; }
    }
    const html = fs.readFileSync(path.join(__dirname, '../public/index.html'), 'utf8');
    new MockEl().innerHTML = html;
    // Populate select options for wbBlockingSeverities
    const sevEl = elements.get('wbBlockingSeverities');
    for (const v of ['CRITICAL,HIGH', 'CRITICAL,HIGH,MEDIUM', 'ALL']) sevEl.add({ value: v, textContent: v });
    const doc = {
        activeElement: null,
        body: new MockEl('body'),
        getElementById: id => elements.get(id) || null,
        createElement: () => new MockEl(),
        querySelectorAll: () => [],
        addEventListener: (ev, cb) => { if (ev === 'DOMContentLoaded') loaded.push(cb); }
    };
    const discussRec = {
        id: 'd1', workspaceRoot: 'D:\\repo', status: 'READY', phase: 'HUMAN_DECISION', version: 1, updatedAt: 't1',
        feature: 'Demo', members: [], questions: [], synthesis: { recommendedSummary: 'ok', unifiedPlan: '# plan', tradeoffs: [] }
    };
    const context = {
        document: doc, window: {}, console, setTimeout, clearTimeout, setInterval: () => 0,
        Option: class { constructor(text, value) { this.textContent = text; this.value = value; } },
        localStorage: { getItem: () => null, setItem: () => {} },
        escapeHtml: v => String(v), showToast: () => {}, updateRunningState: () => {},
        fetch: async (url, init) => {
            const body = init?.body ? JSON.parse(init.body) : undefined;
            requests.push({ url, body });
            if (url === '/api/profiles') return { ok: true, json: async () => [{ id: 'p1', name: 'P1', default: true, dev: { provider: 'claude' }, reviewer: { provider: 'codex' }, planners: [{}, {}], auditors: [{}], loopDefaults: { blockingSeverities: ['CRITICAL', 'HIGH'], allowNoTestGate: false } }] };
            if (url.startsWith('/api/planning?')) return { ok: true, json: async () => [discussRec] };
            if (url.startsWith('/api/detect-workspace')) return { ok: true, json: async () => ({ verifyCommand: 'npm test', framework: 'Node.js' }) };
            if (url.startsWith('/api/workspace-changes')) return { ok: true, json: async () => ({ isGit: true, files: ['a.js'], source: 'working-tree' }) };
            if (url.startsWith('/api/status')) return { ok: true, json: async () => ({ isRunning: false }) };
            return { ok: true, json: async () => (url === '/api/runs' ? { runId: 'r1' } : []) };
        }
    };
    elements.get('workspaceRoot').value = 'D:\\repo';
    vm.createContext(context);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/workbench.js'), 'utf8'), context);
    for (const cb of loaded) await cb();

    // Switch to discuss card, type into #wbQuickNote, poll refresh -> input MUST survive
    context.window.workbenchApp.selectCard('discuss');
    assert(elements.get('wbQuickNote'));
    elements.get('wbQuickNote').value = 'Typing my decision...';
    await context.window.workbenchApp.refresh(false);
    assert.equal(elements.get('wbQuickNote').value, 'Typing my decision...');

    // Even when record updatedAt changes, input value is preserved across re-render
    discussRec.updatedAt = 't2';
    await context.window.workbenchApp.refresh(false);
    assert.equal(elements.get('wbQuickNote').value, 'Typing my decision...');

    // Selecting ALL sends explicit blockingSeverities: null and detected verifyCommand
    context.window.workbenchApp.selectCard('loop');
    elements.get('wbLoopPrompt').value = 'Do work';
    elements.get('wbBlockingSeverities').value = 'ALL';
    assert.equal(elements.get('wbVerifyCommand').value, 'npm test');
    await elements.get('wbBtnStartLoop').listeners.click[0]();
    const runReq = requests.find(r => r.url === '/api/runs');
    assert(runReq, 'Expected POST /api/runs');
    assert.equal(runReq.body.blockingSeverities, null);
    assert.equal(runReq.body.verifyCommand, 'npm test');
});

test('model-sync parses AGY/Copilot/Codex/Pi outputs and merges safely without dropping existing catalog models', async () => {
    const {
        parseAgyModelsOutput,
        parseCopilotHelpOutput,
        parseCodexModelsCache,
        parsePiModelsOutput,
        mergeDiscoveredModels,
        syncModelsFromLocalClis
    } = require('../engine/model-sync');

    const agyModels = parseAgyModelsOutput([
        'Fetching available models...',
        'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
        'gemini-pro-orchestrator-neon\tOrchestrator (Neon)'
    ].join('\n'));
    assert.equal(agyModels.length, 2);
    assert.equal(agyModels[0].id, 'gemini-4-neon-xhigh');
    assert.deepEqual(agyModels[0].efforts.map(e => e.value), ['xhigh']);
    assert.equal(agyModels[1].id, 'gemini-pro-orchestrator-neon');
    assert(agyModels[1].efforts.some(e => e.value === 'xhigh'));

    const copilotModels = parseCopilotHelpOutput('--model <model> Set the AI model to use (choices: "gpt-5.1", "claude-sonnet-4.5")');
    assert.deepEqual(copilotModels.map(m => m.id), ['gpt-5.1', 'claude-sonnet-4.5']);

    const codexModels = parseCodexModelsCache({
        models: [
            { slug: 'gpt-hidden', visibility: 'hide', supported_in_api: true },
            { slug: 'gpt-6.2-nova', display_name: 'GPT-6.2 Nova', visibility: 'list', supported_in_api: true, default_reasoning_level: 'high', supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }] }
        ]
    });
    assert.deepEqual(codexModels.map(m => m.id), ['gpt-6.2-nova']);

    const piModels = parsePiModelsOutput([
        'provider  model                 context  max-out  thinking  images',
        'google    gemini-4-argon        1.0M     32.8K    yes       yes'
    ].join('\n'));
    assert.equal(piModels.length, 1);
    assert.equal(piModels[0].id, 'google/gemini-4-argon');
    assert(piModels[0].efforts.some(e => e.value === 'high'));

    const actualCatalog = require('../models-config.json');
    const mergedCodex = mergeDiscoveredModels(actualCatalog, 'codex', codexModels, { replaceExisting: false, source: 'test' });
    assert(mergedCodex.catalog.engineModels.codex.some(m => m.id === 'gpt-6.2-nova'));
    const existingSol = mergedCodex.catalog.engineModels.codex.find(m => m.id === 'gpt-6.1-sol');
    assert(existingSol && existingSol.efforts.some(e => e.value === 'ultra'), 'Must preserve existing gpt-6.1-sol ultra effort');

    const syncRes = await syncModelsFromLocalClis(actualCatalog, {
        providers: ['antigravity', 'copilot'],
        deps: {
            runCommand: async (cmd) => {
                if (cmd === 'agy') return { stdout: 'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\n' };
                throw new Error('CLI_NOT_FOUND');
            }
        }
    });
    assert.equal(syncRes.anyUpdated, true);
    assert.equal(syncRes.results.find(r => r.provider === 'antigravity').ok, true);
    assert.equal(syncRes.results.find(r => r.provider === 'copilot').ok, false);
    assert.deepEqual(syncRes.catalog.engineModels.antigravity.map(m => m.id), ['gemini-4-neon-xhigh']);

    // agy1 multi-instance discovery & backend contract support
    const agy1Sync = await syncModelsFromLocalClis(actualCatalog, {
        providers: ['agy1'],
        deps: {
            runCommand: async (cmd, args) => {
                assert.equal(cmd, 'agy1');
                assert.deepEqual(args, ['models']);
                return { stdout: 'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)\n' };
            }
        }
    });
    assert.equal(agy1Sync.anyUpdated, true);
    assert.deepEqual(agy1Sync.catalog.engineModels.agy1.map(m => m.id), ['gemini-4-hydrogen-high']);
});

test('agy1 secondary AGY instance is supported across TeamProfiles, PlanningCapabilities, Workflow, and process-runner', async t => {
    const tmp = makeTemp(t);
    spawnSync('git', ['init'], { cwd: tmp.workspace, stdio: 'ignore' });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmp.workspace, stdio: 'ignore' });
    spawnSync('git', ['config', 'user.name', 'Test'], { cwd: tmp.workspace, stdio: 'ignore' });
    spawnSync('git', ['add', '.'], { cwd: tmp.workspace, stdio: 'ignore' });
    spawnSync('git', ['commit', '-m', 'init'], { cwd: tmp.workspace, stdio: 'ignore' });
    const { planningCapabilities } = require('../engine/audit-config');
    const catalog = require('../models-config.json');

    const caps = planningCapabilities(catalog);
    const agy1Cap = caps.providers.find(p => p.id === 'agy1');
    assert(agy1Cap, 'planningCapabilities should expose agy1');
    assert(agy1Cap.models.some(m => m.id.startsWith('gemini-')), 'agy1 should inherit or expose Gemini models');

    const profiles = new TeamProfiles(path.join(tmp.root, 'state-profiles'));
    const saved = profiles.save({
        id: 'agy1-combo',
        name: 'AGY1 Combo',
        dev: { provider: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'high' },
        reviewer: { provider: 'agy1', model: 'gemini-4-hydrogen-high', reasoningEffort: 'high' },
        planners: [
            { name: '主案', provider: 'agy1', model: 'gemini-4-hydrogen-high', reasoningEffort: 'high', prompt: 'Check' },
            { name: '复核', provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high', prompt: 'Challenge' }
        ],
        auditors: [{ name: 'A', provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high', prompt: 'Audit' }]
    });
    assert.equal(saved.loopDefaults.reviewMode, 'whole-workspace-change');

    const wf = new Workflow(tmp.store);
    const run = wf.create({
        workspaceRoot: tmp.workspace,
        taskPrompt: 'Test agy1 support',
        verifyCommand: 'node --check app.js',
        devProvider: 'mock',
        reviewProvider: 'agy1',
        reviewModel: 'gemini-4-hydrogen-high',
        reviewReasoningEffort: 'high',
        reviewMode: 'whole-workspace-change',
        maxRounds: 1,
        cleanRoundsRequired: 1
    });
    assert.equal(run.config.reviewProvider, 'agy1');
});

test('Workbench whole-workspace-change failed loop renders relaunch instead of blocked resume and preserves planId on continue', async () => {
    const vm = require('vm');
    const elements = new Map();
    const makeEl = id => {
        const listeners = {};
        const el = {
            id, value: '', innerHTML: '', checked: false, hidden: false, disabled: false, style: {}, dataset: {},
            options: [], children: [],
            classList: { toggle: () => {}, add: () => {}, remove: () => {}, contains: () => true },
            add: opt => { el.options.push(opt); el.children.push(opt); },
            replaceChildren: (...n) => { el.children = n; el.options = n; },
            addEventListener: (ev, fn) => { (listeners[ev] ||= []).push(fn); },
            trigger: async ev => { for (const fn of (listeners[ev] || [])) await fn({ target: el }); },
            querySelectorAll: () => [], querySelector: () => null, focus: () => {}, appendChild: n => el.children.push(n)
        };
        elements.set(id, el);
        return el;
    };
    ['workspaceRoot', 'wbWorkspace', 'wbProfileSelect', 'wbStage', 'wbVerifyCommand', 'wbAllowNoTest', 'wbBlockingSeverities', 'wbLoopDecisionNote'].forEach(makeEl);
    elements.get('workspaceRoot').value = 'D:\\repo';
    const requests = [];
    let currentRun = {
        id: 'r-whole-fail', workspaceRoot: 'D:\\repo', feature: 'Whole test', mode: 'plan',
        status: 'FAILED', phase: 'REVIEW', round: 1, maxRounds: 5,
        taskPrompt: 'Implement patch', approval: { id: 'apr-1', planId: 'plan-1' },
        config: { reviewMode: 'whole-workspace-change', blockingSeverities: ['CRITICAL', 'HIGH'], verifyCommand: 'npm test', scope: 'all' },
        wholeReviewAttempt: { round: 1 }, error: 'WHOLE_REVIEW_APPROVAL_CONTRADICTORY', bugs: [], history: []
    };
    const loaded = [];
    const doc = {
        body: { dataset: {}, classList: { toggle: () => {}, add: () => {}, remove: () => {}, contains: () => true } },
        documentElement: { style: {} },
        activeElement: null,
        getElementById: id => elements.get(id) || null,
        querySelectorAll: () => [],
        querySelector: () => null,
        createElement: tag => makeEl(tag),
        addEventListener: (ev, fn) => { if (ev === 'DOMContentLoaded') loaded.push(fn); }
    };
    const ctx = {
        document: doc, window: {}, console, setTimeout, clearTimeout, setInterval: () => 0,
        Option: class { constructor(text, value) { this.textContent = text; this.value = value; } },
        localStorage: { getItem: () => null, setItem: () => {} },
        escapeHtml: v => String(v), showToast: () => {}, updateRunningState: () => {},
        fetch: async (url, init) => {
            const body = init?.body ? JSON.parse(init.body) : undefined;
            requests.push({ url, body });
            if (url === '/api/profiles') return { ok: true, json: async () => [{ id: 'p1', name: 'P1', default: true, dev: { provider: 'antigravity' }, reviewer: { provider: 'antigravity' }, planners: [{}, {}], auditors: [{}], loopDefaults: { reviewMode: 'whole-workspace-change', blockingSeverities: ['CRITICAL', 'HIGH'], allowNoTestGate: false } }] };
            if (url.startsWith('/api/runs?')) return { ok: true, json: async () => [currentRun] };
            if (url.startsWith('/api/detect-workspace')) return { ok: true, json: async () => ({ verifyCommand: 'npm test' }) };
            if (url.startsWith('/api/status')) return { ok: true, json: async () => ({ isRunning: false }) };
            return { ok: true, json: async () => (url === '/api/runs' ? { runId: 'r-new' } : []) };
        }
    };
    // Intercept stage.innerHTML to expose dynamic action buttons in elements map
    Object.defineProperty(elements.get('wbStage'), 'innerHTML', {
        get() { return this._html || ''; },
        set(val) {
            this._html = val;
            for (const btnId of ['wbBtnLoopResume', 'wbBtnLoopRelaunch', 'wbBtnLoopContinue']) {
                if (val.includes(`id="${btnId}"`)) makeEl(btnId);
                else elements.delete(btnId);
            }
        }
    });
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/workbench.js'), 'utf8'), ctx);
    for (const cb of loaded) await cb();

    ctx.window.workbenchApp.selectCard('loop');
    await ctx.window.workbenchApp.refresh(false);
    assert.equal(elements.has('wbBtnLoopResume'), false, 'must not show dead resume button for failed whole review');
    assert.equal(elements.has('wbBtnLoopRelaunch'), true, 'must show explicit relaunch button for failed whole review');
    await elements.get('wbBtnLoopRelaunch').trigger('click');
    const relaunch = requests.find(r => r.url === '/api/runs' && r.body);
    assert(relaunch, 'clicking relaunch must post /api/runs');
    assert.equal(relaunch.body.mode, 'plan');
    assert.equal(relaunch.body.planId, 'plan-1');
    assert.equal(relaunch.body.approvalId, 'apr-1');

    currentRun = { ...currentRun, status: 'NEEDS_ATTENTION', error: 'Need decision', wholeReviewAttempt: null };
    await ctx.window.workbenchApp.refresh(false);
    elements.get('wbLoopDecisionNote').value = 'Proceed with minimal fix';
    await elements.get('wbBtnLoopContinue').trigger('click');
    const decision = requests.find(r => r.url === '/api/runs/r-whole-fail/decision');
    assert(decision, 'clicking continue must post /decision');
    assert.equal(decision.body.planId, 'plan-1');
    assert.equal(decision.body.approvalId, 'apr-1');
});

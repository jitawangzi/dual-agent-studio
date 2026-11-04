'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execute, invokeAgent, boundedTimeout } = require('../engine/process-runner');
const { Workflow } = require('../engine/workflow');
const { RunStore, hash } = require('../engine/run-store');
const { remainingActiveMilliseconds, startActiveTracking } = require('../engine/execution-budget');
const { spawnTracked, terminateProcessTree } = require('../engine/process-tree');

const dev = JSON.stringify({ summary: 'Inspected partial changes and finished finalization', needsDecision: false, fixes: [] });
const review = JSON.stringify({ verdict: 'APPROVED', summary: 'Checked actual source', scopeComplete: true,
    acceptanceComplete: true, coverage: ['app.js'], issues: [], verifications: [] });
function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-timeout-resume-'));
    const workspace = path.join(root, 'workspace'); fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, 'app.js'), 'partial implementation');
    t.after(() => {
        assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir()));
        fs.rmSync(root, { recursive: true, force: true });
    });
    return { root, workspace, store: new RunStore(path.join(root, 'state')) };
}
function setup(t, options = {}) {
    const f = fixture(t), calls = [];
    const engine = new Workflow(f.store, { snapshot: async () => 'v1',
        command: async () => { calls.push('TEST'); return { code: 0, stdout: 'actual test evidence', stderr: '' }; },
        agent: async request => { calls.push(request); return request.role === 'dev' ? dev : review; }, ...options });
    const run = engine.create({ workspaceRoot: f.workspace, taskPrompt: 'Finish the current task', verifyCommand: 'node --check app.js',
        devProvider: 'mock', reviewProvider: 'mock', timeoutSeconds: 3600, maxRounds: 4, cleanRoundsRequired: 1 });
    return { ...f, engine, run, calls };
}
function checkpoint(f, phase, { legacy = false, snapshot = 'v1', artifact = true } = {}) {
    const { run, store } = f;
    run.status = 'INTERRUPTED'; run.phase = phase;
    if (!legacy) run.continuationCheckpoint = { version: 1, phase, round: run.round };
    const output = 'persisted independent test evidence';
    if (artifact) fs.writeFileSync(store.file('runs', run.id, 'gate.txt'), output);
    run.testGate = { status: 'PASS', exitCode: 0, sourceChanged: false, beforeSnapshot: snapshot, snapshot,
        command: run.config.verifyCommand, artifact: 'gate.txt', evidenceDigest: hash(output) };
    store.save('runs', run);
}
async function resume(f) {
    f.engine.resume(f.run.id); await f.engine.active.promise;
    return f.store.read('runs', f.run.id);
}

test('DEV continuation uses same dev session, preserves edits, bugs and progress, and requires finalization', async t => {
    const f = setup(t); checkpoint(f, 'DEV');
    const originalSession = f.run.devSessionId;
    f.run.bugs = [{ id: 'BUG-0042', status: 'OPEN', history: [{ evidence: 'old evidence' }] }];
    f.run.progressCheckpoint = { pending: ['BUG-0042'], stalledRounds: 2, snapshot: 'old' };
    f.run.failures = 1;
    f.store.save('runs', f.run);
    const saved = await resume(f);
    const request = f.calls.find(c => c.role === 'dev');
    assert.equal(request.sessionId, originalSession);
    assert.notEqual(request.sessionId, saved.reviewSessionId);
    assert.match(request.prompt, /Read actual files/);
    assert.match(request.prompt, /SOP takeover\/ownership/);
    assert.match(request.prompt, /Do not invent successful tests/);
    assert.equal(fs.readFileSync(path.join(f.workspace, 'app.js'), 'utf8'), 'partial implementation');
    assert.equal(saved.bugs[0].id, 'BUG-0042');
    assert.equal(saved.bugs[0].history[0].evidence, 'old evidence');
    assert.notEqual(saved.bugs[0].status, 'VERIFIED_CLOSED');
    assert.equal(saved.status, 'NEEDS_ATTENTION');
    assert.equal(saved.progressCheckpoint.stalledRounds, 3);
    assert.equal(f.calls[0].role, 'dev');
    assert.equal(f.calls[1], 'TEST');
});

test('TEST continuation retests current files before any review and preserves failed-test retry count', async t => {
    const f = setup(t); checkpoint(f, 'TEST');
    f.run.failures = 2; f.run.progressCheckpoint = { pending: [], stalledRounds: 2 };
    f.run.progressHistory = [{ sentinel: 'keep' }]; f.store.save('runs', f.run);
    const saved = await resume(f);
    assert.equal(f.calls[0], 'TEST'); assert.equal(f.calls[1].role, 'review');
    assert.equal(saved.failures, 2); assert.equal(saved.status, 'APPROVED');
    assert.equal(saved.progressHistory[0].sentinel, 'keep');
});

for (const scenario of ['unchanged', 'changed', 'legacy', 'missing artifact', 'tampered artifact', 'changed command', 'failed gate']) {
    test(`REVIEW continuation: ${scenario} evidence`, async t => {
        const f = setup(t);
        checkpoint(f, 'REVIEW', { legacy: scenario === 'legacy', snapshot: scenario === 'changed' ? 'old' : 'v1', artifact: scenario !== 'missing artifact' });
        if (scenario === 'tampered artifact') fs.writeFileSync(f.store.file('runs', f.run.id, 'gate.txt'), 'forged');
        if (scenario === 'changed command') f.run.testGate.command = 'old command';
        if (scenario === 'failed gate') f.run.testGate.status = 'FAIL';
        f.store.save('runs', f.run);
        const saved = await resume(f);
        assert.equal(saved.status, 'APPROVED');
        assert.equal(f.calls.filter(c => c === 'TEST').length, scenario === 'unchanged' ? 0 : 1);
        assert.equal(f.calls.find(c => c !== 'TEST').role, 'review');
    });
}

test('changed source during continued review fails without approving', async t => {
    let source = 'v1';
    const f = setup(t, { snapshot: async () => source, agent: async () => { source = 'v2'; return review; } });
    checkpoint(f, 'REVIEW');
    const saved = await resume(f);
    assert.equal(saved.status, 'FAILED'); assert.match(saved.error, /SOURCE_CHANGED_DURING_REVIEW/);
    assert.equal(saved.history.length, 0);
});

test('DECIDE checkpoint consumes applied review once; no repeated clean round or review', async t => {
    const f = setup(t); checkpoint(f, 'DECIDE');
    f.run.cleanRounds = 1;
    f.run.history.push({ round: 1, reviewVerdict: { verdict: 'APPROVED' } });
    f.run.pendingReviewDecision = { clean: true, needsDecision: false, noProgress: false, summary: 'review complete', snapshot: 'v1' };
    f.store.save('runs', f.run);
    const saved = await resume(f);
    assert.equal(saved.status, 'APPROVED'); assert.equal(saved.cleanRounds, 1);
    assert.equal(saved.history.length, 1); assert.equal(f.calls.length, 0);
});

test('legacy DEV and unknown direct-workflow phase conservatively finish developer work', async t => {
    for (const phase of ['DEV', 'UNKNOWN']) {
        const f = setup(t); checkpoint(f, phase, { legacy: true });
        const saved = await resume(f);
        assert.equal(saved.status, 'APPROVED');
        assert.equal(f.calls[0].role, 'dev');
    }
});

test('live old PID and concurrent runtime lease block continuation without rewriting record', async t => {
    const f = setup(t); checkpoint(f, 'DEV');
    f.run.activePid = process.pid; f.store.save('runs', f.run);
    assert.throws(() => f.engine.resume(f.run.id), /PREVIOUS_PROCESS_STILL_RUNNING/);
    f.run.activePid = null; f.store.save('runs', f.run);
    const lease = await f.store.guard.acquire({ kind: 'run', id: f.run.id });
    try { assert.throws(() => f.engine.resume(f.run.id), /WORKFLOW_BUSY/); }
    finally { lease.release(); }
    assert.equal(f.store.read('runs', f.run.id).status, 'INTERRUPTED');
    f.engine.resume(f.run.id);
    assert.throws(() => f.engine.resume(f.run.id), /WORKFLOW_BUSY/);
    await f.engine.active.promise;
    assert.throws(() => f.engine.resume(f.run.id), /RUN_NOT_RESUMABLE/);
});

test('persisted foreign lease and acquire-time race cannot overwrite another owner record', async t => {
    const f = setup(t); checkpoint(f, 'DEV');
    fs.writeFileSync(f.store.guard.lockFile, JSON.stringify({ pid: process.pid, token: 'foreign', owner: { id: 'other' } }));
    assert.throws(() => f.engine.resume(f.run.id), /WORKFLOW_BUSY: RUNTIME_LEASE_HELD/);
    fs.unlinkSync(f.store.guard.lockFile);
    f.store.guard.acquire = () => Promise.reject(new Error('INSTANCE_LOCKED: race'));
    f.engine.resume(f.run.id);
    await assert.rejects(f.engine.active.promise, /INSTANCE_LOCKED/);
    assert.equal(f.store.read('runs', f.run.id).status, 'INTERRUPTED');
    assert.equal(f.calls.length, 0);
});

test('exhausted attempts survive resume and prevent provider invocation', async t => {
    const f = setup(t); checkpoint(f, 'DEV');
    f.run.budget.limits.maxAttempts = 1;
    f.run.budget.reservations.push({ id: 'old', status: 'SETTLED', outcome: { status: 'TIMED_OUT' } });
    f.store.save('runs', f.run);
    const saved = await resume(f);
    assert.equal(saved.status, 'STOPPED'); assert.match(saved.error, /BUDGET_EXHAUSTED/);
    assert.equal(f.calls.length, 0); assert.equal(saved.budget.reservations.length, 1);
});

test('fractional active budget is never rounded upward for provider or test watchdog', t => {
    const f = setup(t);
    f.run.budget.limits.maxActiveSeconds = 2;
    startActiveTracking(f.run, { nowMs: 1000 });
    assert.equal(remainingActiveMilliseconds(f.run, 2501), 499);
    f.run.budget.timeTracking.activeIntervals = [];
    f.run.budget.timeTracking.totalActiveMs = 1999;
    assert.equal(f.engine.executionTimeout(f.run), 1);
    f.run.budget.timeTracking.totalActiveMs = 2000;
    assert.throws(() => f.engine.executionTimeout(f.run), /BUDGET_EXHAUSTED/);
});

test('timeouts reject invalid values and preserve the bounded legacy default', async t => {
    const { workspace } = fixture(t);
    assert.equal(boundedTimeout(), 1800000);
    for (const value of [0, -1, null, '3600', NaN, Infinity, 1.5, 86400001]) {
        assert.throws(() => boundedTimeout(value), /INVALID_EXECUTION_TIMEOUT/);
        await assert.rejects(invokeAgent({ workspaceRoot: workspace }, { timeoutMs: value }), /INVALID_EXECUTION_TIMEOUT/);
        await assert.rejects(execute(process.execPath, ['-e', 'process.exit(0)'], { timeoutMs: value }), /INVALID_EXECUTION_TIMEOUT/);
    }
});

// Real fake CLI processes, not quota models. Capture arguments after JS -> bridge -> provider routing.
function fakeAgy(t) {
    const f = fixture(t);
    const cli = path.join(f.root, 'agy.ps1');
    fs.writeFileSync(cli, `
$text = [Console]::In.ReadToEnd()
$message = $text | ConvertFrom-Json
$arguments = @($args)
$index = [Array]::IndexOf($arguments, '--print-timeout')
$response = @{ deadline = $arguments[$index + 1]; prompt = $message.message.content; model = $arguments[[Array]::IndexOf($arguments, '--model') + 1]; arguments = $arguments }
if ($message.message.content -like 'sleep*') { Start-Sleep -Seconds 15 }
if ($message.message.content -eq 'nonzero') { [Console]::Out.WriteLine('{"event":"result","result":{"status":"SUCCESS","response":"APPROVED"}}'); exit 7 }
if ($message.message.content -eq 'malformed') { [Console]::Out.WriteLine('not-json'); exit 0 }
$answer = @{ event = 'result'; result = @{ status = 'SUCCESS'; response = ($response | ConvertTo-Json -Compress) } } | ConvertTo-Json -Depth 5 -Compress
[Console]::Out.WriteLine($answer)
`);
    // On Unix Get-Command needs an executable; on Windows agy.ps1 is resolved directly.
    if (process.platform !== 'win32') {
        fs.writeFileSync(path.join(f.root, 'agy'), '#!/bin/sh\nexec pwsh -NoProfile -File "$(dirname "$0")/agy.ps1" "$@"\n', { mode: 0o755 });
    }
    const oldPath = process.env.PATH;
    process.env.PATH = f.root + path.delimiter + oldPath;
    t.after(() => { process.env.PATH = oldPath; });
    const request = { provider: 'antigravity', model: 'gemini-3.8-flash-high', reasoningEffort: 'high', role: 'dev',
        workspaceRoot: f.workspace, sessionDirectory: path.join(f.root, 'sessions'), prompt: 'Line one\n"quoted" line two' };
    return { ...f, request };
}

test('real JS -> PowerShell -> AGY fake preserves a 3600s budget without the hidden 25m cap', async t => {
    const { request } = fakeAgy(t);
    const answer = JSON.parse(await invokeAgent(request, { timeoutMs: 3600000 }));
    const ms = Number(answer.deadline.replace(/ms$/, ''));
    assert(ms > 3500000 && ms <= 3600000, answer.deadline);
    assert.equal(answer.prompt, request.prompt); assert.equal(answer.model, request.model);
    assert.deepEqual(answer.arguments.slice(3, 8), ['--input-format', 'stream-json', '--output-format', 'stream-json', '--print=']);
});

test('AGY deadline replacement also preserves original HEAD legacy argument shape', async t => {
    const f = fakeAgy(t), adapter = path.join(f.root, 'legacy-adapter.ps1');
    const source = fs.readFileSync(path.join(__dirname, '../engine/provider-adapters.ps1'), 'utf8');
    const streamArgs = "@('--dangerously-skip-permissions', '--print-timeout', '25m', '--input-format', 'stream-json', '--output-format', 'stream-json', '--print=')";
    const legacyArgs = "@('--dangerously-skip-permissions', '--print-timeout', '25m', '--print', '')";
    // The preserved original dirty delta uses streamArgs; a clean HEAD task
    // projection already uses legacyArgs. Exercise the same legacy wire input
    // from either exact source form, with a single unambiguous replacement.
    const forms = [streamArgs, legacyArgs].filter(form => source.includes(form));
    assert.equal(forms.length, 1);
    assert.equal(source.split(forms[0]).length, 2);
    fs.copyFileSync(path.join(__dirname, '../engine/agy-session.ps1'), path.join(f.root, 'agy-session.ps1'));
    fs.writeFileSync(adapter, source.replace(forms[0], legacyArgs));
    const script = path.join(f.root, 'legacy.ps1'), output = path.join(f.root, 'legacy-result.json');
    const quote = value => "'" + value.replace(/'/g, "''") + "'";
    fs.writeFileSync(script, `
. ${quote(path.join(__dirname, '../engine/orchestrator-lib.ps1'))}
. ${quote(adapter)}
$answer = Invoke-AgentText -Provider antigravity -Prompt legacy -WorkspaceRoot ${quote(f.workspace)} -SessionDirectory ${quote(f.request.sessionDirectory)} -Model gemini-3.8-flash-high -TimeoutMilliseconds 3600000
[IO.File]::WriteAllText(${quote(output)}, $answer)
`);
    const result = await execute('pwsh', ['-NoProfile', '-File', script], { timeoutMs: 15000 });
    assert.equal(result.code, 0, result.stderr);
    const answer = JSON.parse(fs.readFileSync(output, 'utf8'));
    assert.deepEqual(answer.arguments.slice(3, 8), ['--input-format', 'stream-json', '--output-format', 'stream-json', '--print=']);
    assert(answer.arguments.includes('--input-format'), 'HEAD legacy shape must gain authoritative native-session protocol');
    const ms = Number(answer.deadline.replace(/ms$/, ''));
    assert(ms > 3500000 && ms <= 3600000, answer.deadline);
});

test('real bridge/provider enforces request deadline even when outer watchdog allows longer', async t => {
    const f = fakeAgy(t), input = path.join(f.root, 'input.json'), output = path.join(f.root, 'output.txt');
    fs.writeFileSync(input, JSON.stringify({ ...f.request, prompt: 'sleep', timeoutMs: 2500, deadlineUnixMs: Date.now() + 2500 }));
    const start = Date.now();
    const result = await execute('pwsh', ['-NoProfile', '-File', path.join(__dirname, '../engine/agent-bridge.ps1'), '-RequestPath', input, '-OutputPath', output], { timeoutMs: 12000 });
    assert.notEqual(result.code, 0); assert.match(result.stderr, /EXECUTION_TIMEOUT/);
    assert(Date.now() - start < 10000); assert.equal(fs.existsSync(output), false);
});

test('real bridge rejects malformed budgets and the provider keeps its bounded default', async t => {
    const f = fakeAgy(t), input = path.join(f.root, 'request.json'), output = path.join(f.root, 'answer.txt');
    for (const timeoutMs of [0, -1, '3000', 1.5, null]) {
        fs.writeFileSync(input, JSON.stringify({ ...f.request, timeoutMs }));
        const result = await execute('pwsh', ['-NoProfile', '-File', path.join(__dirname, '../engine/agent-bridge.ps1'), '-RequestPath', input, '-OutputPath', output], { timeoutMs: 12000 });
        assert.notEqual(result.code, 0); assert.match(result.stderr, /INVALID_EXECUTION_TIMEOUT/);
        assert.equal(fs.existsSync(output), false);
    }
    const answer = JSON.parse(await invokeAgent(f.request));
    const ms = Number(answer.deadline.replace(/ms$/, ''));
    assert(ms > 1700000 && ms <= 1800000, answer.deadline);
});

test('real provider rejects nonzero exit and malformed stream instead of accepting APPROVED', async t => {
    const { request } = fakeAgy(t);
    await assert.rejects(invokeAgent({ ...request, prompt: 'nonzero' }, { timeoutMs: 15000 }), /AGENT_EXECUTION_FAILED/);
    await assert.rejects(invokeAgent({ ...request, prompt: 'malformed' }, { timeoutMs: 15000 }), /INVALID_AGY_STREAM/);
});

for (const startupDelayMs of [0, 4500]) {
test(`Codex native thread is checkpointed before timeout and reused by the next real bridge call${startupDelayMs ? ' after delayed capability probe' : ''}`, { timeout: 90000 }, async t => {
    const f = fakeAgy(t);
    fs.writeFileSync(path.join(f.root, 'codex.ps1'), `
$prompt = [Console]::In.ReadToEnd()
if ($args -contains '--help') { Start-Sleep -Milliseconds ${startupDelayMs}; [Console]::Out.WriteLine('--approve-for-me'); exit 0 }
if ($prompt -eq 'malformed') { [Console]::Out.WriteLine('not-json'); exit 0 }
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'native.pid'), [string]$PID)
[Console]::Out.WriteLine('{"type":"thread.started","thread_id":"native-checkpoint-thread"}')
if ($prompt -eq 'sleep') { Start-Sleep -Seconds 120 }
$arguments = @($args)
$outputIndex = [Array]::IndexOf($arguments, '--output-last-message')
$isResume = $arguments -contains 'resume' -and $arguments -contains 'native-checkpoint-thread'
[IO.File]::WriteAllText($arguments[$outputIndex + 1], (@{ resumed = $isResume } | ConvertTo-Json -Compress))
[Console]::Out.WriteLine((@{type='item.completed';item=@{type='agent_message';text=(@{resumed=$isResume}|ConvertTo-Json -Compress)}}|ConvertTo-Json -Depth 5 -Compress))
[Console]::Out.WriteLine('{"type":"turn.completed"}')
`);
    if (process.platform !== 'win32') fs.copyFileSync(path.join(f.root, 'agy'), path.join(f.root, 'codex'));
    if (process.platform !== 'win32') {
        fs.writeFileSync(path.join(f.root, 'codex'), '#!/bin/sh\nexec pwsh -NoProfile -File "$(dirname "$0")/codex.ps1" "$@"\n', { mode: 0o755 });
    }
    const request = { ...f.request, provider: 'codex', sessionId: 'isolated-dev-session', model: '', prompt: 'sleep' };
    // Cold bridge/helper compilation, the capability probe and the wrapper all
    // precede native INIT. An absolute 4 s deadline can expire before any thread
    // exists. Measure this checkpoint test's watchdog from the *delivered* INIT:
    // provider-adapters writes the session before publishing that diagnostic.
    // The independent absolute deadline still bounds startup/readiness failures;
    // the real bridge deadline itself is exercised by the separate budget test.
    const started = Date.now();
    let readyAt, timeoutAt, bridge, invocationDirectory, checkpointFile, watchdogFired = false;
    let lastDiagnostic;
    await assert.rejects(invokeAgent(request, { timeoutMs: 45000, signal: t.signal,
        onSpawn: proc => {
            bridge = proc;
            invocationDirectory = path.dirname(proc.spawnargs[proc.spawnargs.indexOf('-RequestPath') + 1]);
        },
        onDiagnostic: diagnostic => {
            lastDiagnostic = diagnostic;
            if (!readyAt && diagnostic.events.some(event => event.kind === 'INIT')) {
                const files = fs.readdirSync(request.sessionDirectory).filter(file => file.endsWith('.json'));
                assert.equal(files.length, 1, 'INIT must be delivered after checkpoint persistence');
                checkpointFile = path.join(request.sessionDirectory, files[0]);
                assert.equal(JSON.parse(fs.readFileSync(checkpointFile, 'utf8')).id, 'native-checkpoint-thread');
                readyAt = Date.now();
                timeoutAt = readyAt + 250;
            }
        },
        health: () => {
            if (timeoutAt && Date.now() >= timeoutAt) {
                watchdogFired = true;
                return 'EXECUTION_TIMEOUT';
            }
        }
    }), error => {
        assert.match(error.message, /^EXECUTION_TIMEOUT$/);
        assert.equal(error.cleanupVerified, true);
        return true;
    });
    assert(readyAt, 'the timeout must follow actual native INIT, not cold startup');
    assert(watchdogFired, 'the readiness-relative watchdog must trigger before the absolute startup bound');
    assert.equal(lastDiagnostic.terminalReceived, false, 'timeout must interrupt an unfinished native turn');
    assert(bridge.exitCode !== null || bridge.signalCode !== null, "the original bridge ChildProcess must have exited");
    const nativePid = Number(fs.readFileSync(path.join(f.root, 'native.pid'), 'utf8'));
    assert(Number.isInteger(nativePid) && nativePid > 0);
    assert.throws(() => process.kill(nativePid, 0), /ESRCH/);
    assert.equal(fs.existsSync(invocationDirectory), false);
    assert(Date.now() - started < 60000, 'timeout and owned-tree cleanup must remain bounded');
    if (startupDelayMs) assert(readyAt - started >= startupDelayMs, 'exercise startup beyond the former 4 s deadline');
    t.diagnostic(JSON.stringify({ startupDelayMs, readyAfterMs: readyAt - started, timeoutAfterReadyMs: Date.now() - readyAt, watchdogFired }));
    const sessionFiles = fs.readdirSync(request.sessionDirectory).filter(f => f.endsWith('.json'));
    assert.equal(sessionFiles.length, 1);
    assert.equal(JSON.parse(fs.readFileSync(path.join(request.sessionDirectory, sessionFiles[0]), 'utf8')).id, 'native-checkpoint-thread');
    const checkpointBytes = fs.readFileSync(checkpointFile);
    const answer = JSON.parse(await invokeAgent({ ...request, prompt: 'finish' }, { timeoutMs: 15000, signal: t.signal }));
    assert.equal(answer.resumed, true);
    await assert.rejects(invokeAgent({ ...request, prompt: 'malformed' }, { timeoutMs: 15000, signal: t.signal }), /INVALID_CODEX_STREAM/);
    assert.deepEqual(fs.readFileSync(checkpointFile), checkpointBytes, 'failed stream must preserve the reusable native thread');
});
}

test('cancellation terminates a real descendant with ignored stdio before releasing the caller', async t => {
    const { workspace } = fixture(t), marker = path.join(workspace, 'late-write');
    const childCode = `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(marker)}, 'late'), 3000);`;
    const parentCode = `const p=require('child_process').spawn(process.execPath,['-e',${JSON.stringify(childCode)}],{stdio:'ignore',windowsHide:true}); console.log(p.pid); setInterval(()=>{},1000);`;
    const controller = new AbortController(); let parentPid, childPid;
    await assert.rejects(execute(process.execPath, ['-e', parentCode], { cwd: workspace, signal: controller.signal,
        onSpawn: p => { parentPid = p.pid; },
        onOutput: data => { childPid = Number(data.trim()); controller.abort(); }
    }), /RUN_CANCELLED/);
    assert(Number.isInteger(childPid) && childPid > 0);
    assert.throws(() => process.kill(parentPid, 0), /ESRCH/);
    assert.throws(() => process.kill(childPid, 0), /ESRCH/);
    await new Promise(resolve => setTimeout(resolve, 3100));
    assert.equal(fs.existsSync(marker), false);
});

test('abort waits for real child cleanup; cancelled bridge leaves no invocation temp directory', async t => {
    const { request } = fakeAgy(t);
    const controller = new AbortController(); let pid, invocationDirectory;
    const started = Date.now();
    const invocation = invokeAgent({ ...request, prompt: 'sleep' }, { timeoutMs: 15000, signal: controller.signal,
        onSpawn: proc => { pid = proc.pid;
            invocationDirectory = path.dirname(proc.spawnargs[proc.spawnargs.indexOf('-RequestPath') + 1]);
            setTimeout(() => controller.abort(), 1000); } });
    await assert.rejects(invocation, /RUN_CANCELLED/);
    assert(Date.now() - started < 8000, 'abort must terminate promptly, not await natural exit');
    assert.throws(() => process.kill(pid, 0), /ESRCH/);
    assert.equal(fs.existsSync(invocationDirectory), false);
    const aborted = new AbortController(); aborted.abort();
    await assert.rejects(invokeAgent(request, { signal: aborted.signal }), /RUN_CANCELLED/);
});

test('concurrent process-tree cleanup is exactly once and waits for the original child', async () => {
    const child = spawnTracked(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'],
        { windowsHide: true, detached: process.platform !== 'win32', stdio: 'ignore' });
    const first = terminateProcessTree(child), second = terminateProcessTree(child);
    assert.equal(first, second);
    const result = await first;
    assert.equal(await second, result);
    assert.throws(() => process.kill(child.pid, 0), /ESRCH/);
    assert.equal(terminateProcessTree(child), first);
});

test('exited and untracked processes never start PID-only fallback cleanup', async () => {
    await assert.rejects(terminateProcessTree({ pid: process.pid }), /UNTRACKED_CHILD/);
    const child = spawnTracked(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise(resolve => child.once('exit', resolve));
    assert.deepEqual(await terminateProcessTree(child), { alreadyExited: true });
    process.kill(process.pid, 0);
});

// Exercise the same helper with a controlled failed taskkill. The target is a
// real owned child; no executable/quota provider or unrelated PID is terminated.
for (const failure of ['nonzero', 'throw']) {
    test(`Windows checked tree fallback runs once after taskkill ${failure}`, { skip: process.platform !== 'win32' }, async t => {
        const f = fixture(t), marker = path.join(f.root, 'taskkill-calls');
        const target = spawnTracked(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
        t.after(() => terminateProcessTree(target));
        const wrapper = path.join(f.root, 'failed-taskkill.ps1');
        const helperPath = path.join(__dirname, '../engine/terminate-process-tree.ps1');
        const quote = value => "'" + value.replace(/'/g, "''") + "'";
        fs.writeFileSync(wrapper, `
function taskkill.exe {
    [IO.File]::AppendAllText(${quote(marker)}, "called\n")
    ${failure === 'throw' ? "throw 'taskkill unavailable'" : '$global:LASTEXITCODE = 5'}
}
& ${quote(helperPath)} -TargetPid ${target.pid} -StartedAfterUnixMs 0 -StartedBeforeUnixMs ${Date.now()}
`);
        const helper = spawnTracked('pwsh', ['-NoProfile', '-File', wrapper], { windowsHide: true });
        let output = '', stderr = '', sent = false;
        helper.stderr.on('data', data => { stderr += data; });
        helper.stdout.on('data', data => {
            output += data;
            if (!sent && /READY\r?\n/.test(output)) { sent = true; helper.stdin.end('GO\n'); }
        });
        const code = await new Promise((resolve, reject) => { helper.once('error', reject); helper.once('close', resolve); });
        assert.equal(code, 0, stderr);
        const result = JSON.parse(output.trim().split(/\r?\n/).at(-1));
        assert.equal(result.taskkillExitCode, failure === 'throw' ? -1 : 5);
        assert.equal(result.fallbackUsed, true);
        assert.equal(fs.readFileSync(marker, 'utf8'), 'called\n');
        assert.throws(() => process.kill(target.pid, 0), /ESRCH/);
    });
}

test('Windows helper rejects a mismatched process identity and cancellation leaves it alive', { skip: process.platform !== 'win32' }, async t => {
    const f = fixture(t);
    const target = spawnTracked(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore', windowsHide: true });
    t.after(() => terminateProcessTree(target));
    const helperPath = path.join(__dirname, '../engine/terminate-process-tree.ps1');
    const mismatch = await execute('pwsh', ['-NoProfile', '-File', helperPath, '-TargetPid', String(target.pid),
        '-StartedAfterUnixMs', '0', '-StartedBeforeUnixMs', '1'], { cwd: f.workspace, timeoutMs: 10000 });
    assert.notEqual(mismatch.code, 0); assert.match(mismatch.stderr, /PROCESS_TREE_IDENTITY_MISMATCH/);
    process.kill(target.pid, 0);
    // execute closes stdin: the helper opens the correct handle but receives no
    // GO authorization and must leave the original process untouched.
    const cancelled = await execute('pwsh', ['-NoProfile', '-File', helperPath, '-TargetPid', String(target.pid),
        '-StartedAfterUnixMs', '0', '-StartedBeforeUnixMs', String(Date.now())], { cwd: f.workspace, timeoutMs: 10000 });
    assert.equal(cancelled.code, 0, cancelled.stderr);
    assert.equal(JSON.parse(cancelled.stdout.trim().split(/\r?\n/).at(-1)).alreadyExited, true);
    process.kill(target.pid, 0);
});

for (const staysAlive of [false, true]) {
    test(`stdout callback deadline bounds continuously ready lines with child ${staysAlive ? 'alive' : 'exited'}`, async t => {
        const f = fixture(t), script = path.join(f.root, 'drain.ps1'), resultFile = path.join(f.root, 'drain.json');
        const cli = path.join(f.root, 'lines.js'), identity = path.join(f.root, 'child.pid');
        fs.writeFileSync(cli, `require('fs').writeFileSync(${JSON.stringify(identity)},String(process.pid)); for(let n=0;n<120;n++) console.log(n); ${staysAlive ? 'setInterval(()=>{},1000);' : ''}`);
        const quote = value => "'" + value.replace(/'/g, "''") + "'";
        fs.writeFileSync(script, `
. ${quote(path.join(__dirname, '../engine/orchestrator-lib.ps1'))}
if($IsWindows){Add-Type -Path ${quote(path.join(__dirname, '../engine/cli-process-job.cs'))}}
# Exercise the production function with only its wall-clock reads substituted.
# Real process, pipes and callback loop remain unchanged. Freeze time through
# startup, then advance 20ms per delivered line: cold child scheduling must not
# turn this callback-drain test into a zero-callback startup timeout. Absolute
# real-time startup/transport deadlines are tested separately above.
Add-Type -Path ${quote(path.join(__dirname, '../engine/cli-pipe-reader.cs'))}
$production = (Get-Command Invoke-CliWithTimeout).ScriptBlock.ToString()
$clockExpression = '[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()'
if(-not $production.Contains($clockExpression)){throw 'CLOCK_SUBSTITUTION_MISSING'}
function Get-FixtureUnixMs { return $script:fixtureNow }
# Keep the C# job's independent real-time cleanup clock within its normal bound.
$script:fixtureNow = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + 60000
Set-Item Function:\\Invoke-CliWithTimeout ([scriptblock]::Create($production.Replace($clockExpression,'(Get-FixtureUnixMs)')))
$script:seen = 0
$failure = ''
$clock = [Diagnostics.Stopwatch]::StartNew()
try {
    $null = Invoke-CliWithTimeout -ExecutablePath ${quote(process.execPath)} -Arguments @(${quote(cli)}) -WorkingDirectory ${quote(f.workspace)} -TimeoutMilliseconds 400 -OnStdoutLine { param($line); $script:seen++; $script:fixtureNow += 20; Start-Sleep -Milliseconds 20 }
} catch { $failure = $_.Exception.Message }
[IO.File]::WriteAllText(${quote(resultFile)}, (@{ seen = $script:seen; failure = $failure; elapsed = $clock.ElapsedMilliseconds } | ConvertTo-Json -Compress))
`);
        const result = await execute('pwsh', ['-NoProfile', '-File', script], { timeoutMs: 10000 });
        assert.equal(result.code, 0, result.stderr);
        const drained = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
        t.diagnostic(JSON.stringify(drained));
        assert.match(drained.failure, /EXECUTION_TIMEOUT.*stdout callback exceeded its deadline/);
        assert.equal(drained.seen, 20, JSON.stringify(drained));
        assert(drained.elapsed < 2500, JSON.stringify(drained));
        assert(fs.existsSync(identity), 'the measured child actually started');
        assert.throws(() => process.kill(Number(fs.readFileSync(identity, 'utf8')), 0), /ESRCH/);
    });
}

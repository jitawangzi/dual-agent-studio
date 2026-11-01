'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { setTimeout: delay } = require('node:timers/promises');

test('HTTP workflow: discuss, edit and approve a version, enforce approval, audit and persist evidence', { timeout: 180000 }, async t => {
    const startedAt = Date.now(), deadline = startedAt + 170000;
    // Hold one real mock bridge dispatch beyond the former 200 * 50 ms poll
    // budget. Keep the actual server, bridge, gate and persistence underneath.
    const runner = require('../engine/process-runner'), invoke = runner.invokeAgent;
    const invocations = []; let delayed = false;
    t.mock.method(runner, 'invokeAgent', async (req, opts = {}) => {
        const entry = { role: req.role, startedAt: Date.now(), spawnedAt: null };
        invocations.push(entry);
        if (req.role === 'dev' && !delayed) { delayed = true; await delay(11000, undefined, { signal: opts.signal }); }
        try {
            return await invoke(req, { ...opts, onSpawn: proc => { entry.spawnedAt = Date.now(); opts.onSpawn?.(proc); } });
        } finally { entry.finishedAt = Date.now(); }
    });
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-api-v2-'));
    const workspace = path.join(root, "project with spaces ' quote");
    fs.mkdirSync(workspace); fs.writeFileSync(path.join(workspace, 'app.js'), 'const valid = true;');
    process.env.STUDIO_DATA_DIR = path.join(root, 'records');
    const { server } = require('../server');
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const request = async (endpoint, body, cleanup = false) => {
        const signal = cleanup ? AbortSignal.timeout(5000) : AbortSignal.any([t.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]);
        const response = await fetch(base + endpoint, body === undefined ? { signal } : {
            method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal
        });
        return { code: response.status, data: await response.json() };
    };
    t.after(async () => {
        await request('/api/stop', {}, true);
        await new Promise(resolve => server.close(resolve));
        assert.equal(path.dirname(root), fs.realpathSync(os.tmpdir()));
        fs.rmSync(root, { recursive: true, force: true });
    });
    const observations = [];
    const poll = async (check, label = 'discussion') => {
        const began = Date.now(), until = Math.min(deadline, began + 60000);
        let last;
        while (Date.now() < until) {
            last = await check(); if (last) { observations.push({ label, elapsedMs: Date.now() - began }); return last; }
            await delay(Math.min(50, Math.max(1, until - Date.now())), undefined, { signal: t.signal });
        }
        throw new Error('Timed out waiting for workflow: ' + JSON.stringify({ label, elapsedMs: Date.now() - began,
            status: (await request('/api/status')).data, runs: (await request('/api/runs')).data, invocations,
            logs: (await request('/api/logs')).data }));
    };
    const options = { workspaceRoot: workspace, mode: 'audit', taskPrompt: 'Audit existing source',
        devProvider: 'mock', reviewProvider: 'mock', verifyCommand: 'node --check app.js', maxRounds: 2, cleanRoundsRequired: 2 };
    assert.equal((await request('/api/runs', { ...options, verifyCommand: 'exit 0' })).code, 400);
    for(const maxParts of [0,-1,1.5,'128',129,null,true]) {
        const rejected=await request('/api/runs',{...options,reviewMaterials:{maxParts}});
        assert.equal(rejected.code,400);assert.match(JSON.stringify(rejected.data),/INVALID_MATERIAL_LIMIT/);
    }
    const discussion = await request('/api/discuss', { workspaceRoot: workspace, vaguePrompt: 'Improve reliability',
        devProvider: 'mock', reviewProvider: 'mock', maxDiscussionRounds: 1 });
    assert.equal(discussion.code, 202);
    const plan = await poll(async () => {
        const result = await request('/api/discuss?workspace=' + encodeURIComponent(workspace));
        return result.data.discussion?.planId ? result.data.discussion : null;
    });
    await poll(async () => !(await request('/api/status')).data.isDiscussing);
    assert.equal(fs.existsSync(path.join(workspace, 'IMPLEMENTATION_PLAN.md')), false, 'Discussion must not overwrite target repository files');
    const unapproved = await request('/api/runs', { ...options, mode: 'plan', planId: plan.id });
    assert.equal(unapproved.code, 409);
    const approved = await request(`/api/plans/${plan.id}/approve`, { workspaceRoot: workspace, version: 1,
        text: 'Human approved plan: keep app.js valid, no architecture changes.' });
    assert.equal(approved.code, 200); assert.equal(approved.data.version, 2);
    assert.equal((await request(`/api/plans/${plan.id}/approve`, { workspaceRoot: workspace, version: 1, text: 'stale' })).code, 409);
    assert.equal((await request('/api/runs', { ...options, mode: 'plan', planId: plan.id,
        approvalId: approved.data.approval.id, taskPrompt: 'unapproved changes' })).code, 409);
    const started = await request('/api/runs', { ...options, mode: 'plan', planId: plan.id,
        approvalId: approved.data.approval.id, taskPrompt: approved.data.finalPlan });
    assert.equal(started.code, 202);
    assert.equal((await request('/api/runs', options)).code, 409);
    let activeAfterOldBudget;
    const runStartedAt = Date.now();
    const completed = await poll(async () => {
        const { data } = await request('/api/runs/' + started.data.runId);
        if (data.status === 'RUNNING' && Date.now() - runStartedAt >= 10000 && !activeAfterOldBudget) {
            activeAfterOldBudget = { status: data.status, phase: data.phase, activePid: data.activePid,
                cleanRounds: data.cleanRounds, elapsedMs: Date.now() - runStartedAt };
        }
        return data.status !== 'RUNNING' ? data : null;
    }, 'approved plan execution');
    assert(delayed);assert(activeAfterOldBudget,'the lifecycle must outlive the former polling budget while still active');
    assert.equal(activeAfterOldBudget.phase,'DEV');assert.equal(activeAfterOldBudget.cleanRounds,0);
    assert.equal(completed.status, 'APPROVED', completed.error);
    assert.equal(completed.approval.version, 2); assert.equal(completed.cleanRounds, 2);
    const artifacts = await request('/api/runs/' + completed.id + '/artifacts');
    assert(artifacts.data.some(name => name.endsWith('.response.txt')));
    assert(artifacts.data.includes('events.jsonl'));
    const reviewOnly = await request('/api/runs', {...options,reviewMaterials:{maxParts:128}}); assert.equal(reviewOnly.code, 202);
    const audit = await poll(async () => {
        const { data } = await request('/api/runs/' + reviewOnly.data.runId); return data.status !== 'RUNNING' ? data : null;
    }, 'clean audit');
    assert.equal(audit.status, 'APPROVED', audit.error);
    assert.equal(audit.config.reviewMaterials.maxParts,128);
    const auditArtifacts = (await request('/api/runs/' + audit.id + '/artifacts')).data;
    assert(!auditArtifacts.some(name => name.includes('-dev-')), 'Clean initial audit must never invoke developer');
    assert.equal((await request('/api/runs?workspace=' + encodeURIComponent(workspace))).data.length, 2);
    const invalidController=await request('/api/runs',{...options,mode:'direct',controllerManagedReview:true,cleanRoundsRequired:1,maxRounds:1});
    assert.equal(invalidController.code,400);assert.match(invalidController.data.error,/WHOLE_REVIEW_NATIVE_IDENTITY_REQUIRED/);
    const segmentedController=await request('/api/runs',{...options,controllerManagedReview:true,reviewMode:'segmented'});
    assert.equal(segmentedController.code,400);assert.match(segmentedController.data.error,/CONTROLLER_WHOLE_REVIEW_REQUIRED/);
    assert(invocations.every(i => i.spawnedAt && i.finishedAt),'all mocked provider turns still use real subprocesses');
    t.diagnostic(JSON.stringify({ injectedDispatchDelayMs: 11000, formerPollBudgetMs: 10000, activeAfterOldBudget,
        observations, invocations: invocations.map(i => ({ role: i.role, dispatchToSpawnMs: i.spawnedAt - i.startedAt,
            spawnToFinishMs: i.finishedAt - i.spawnedAt })), totalMs: Date.now() - startedAt }));
});

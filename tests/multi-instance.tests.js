'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const {
    sanitizeInstanceName,
    isPortAvailable,
    findAvailablePort,
    resolveInstanceDataDir,
    getInstanceInfo,
    spawnInstance
} = require('../engine/instance-manager');

function tempRoot(t, prefix = 'studio-multi-inst-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    t.after(() => {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });
    return dir;
}

function occupyPort(t, host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
        const srv = net.createServer();
        srv.once('error', reject);
        srv.listen(0, host, () => {
            const { port } = srv.address();
            t.after(() => new Promise(r => srv.close(() => r())));
            resolve({ server: srv, port });
        });
    });
}

test('sanitizeInstanceName accepts safe names and rejects traversal or empty input', () => {
    assert.equal(sanitizeInstanceName('project-b_1'), 'project-b_1');
    assert.equal(sanitizeInstanceName('  Slot_02  '), 'Slot_02');
    assert.throws(() => sanitizeInstanceName(''), /INVALID_INSTANCE_NAME/);
    assert.throws(() => sanitizeInstanceName('   '), /INVALID_INSTANCE_NAME/);
    assert.throws(() => sanitizeInstanceName('../escape'), /INVALID_INSTANCE_NAME/);
    assert.throws(() => sanitizeInstanceName('a/b'), /INVALID_INSTANCE_NAME/);
    assert.throws(() => sanitizeInstanceName('a\\b'), /INVALID_INSTANCE_NAME/);
    assert.throws(() => sanitizeInstanceName('x'.repeat(49)), /INVALID_INSTANCE_NAME/);
});

test('resolveInstanceDataDir isolates slot directories strictly inside instancesRoot', (t) => {
    const root = tempRoot(t);
    const instancesRoot = path.join(root, '.studio-instances');

    const byPort = resolveInstanceDataDir({ instancesRoot, port: 3701 });
    assert.equal(byPort, path.join(path.resolve(instancesRoot), '3701'));

    const byName = resolveInstanceDataDir({ instancesRoot, port: 3701, name: 'worktree-auth' });
    assert.equal(byName, path.join(path.resolve(instancesRoot), 'worktree-auth'));

    assert.throws(
        () => resolveInstanceDataDir({ instancesRoot, port: 3701, name: '../outside' }),
        /INVALID_INSTANCE_NAME/
    );
});

test('isPortAvailable and findAvailablePort skip occupied ports', async (t) => {
    const occupied = await occupyPort(t);
    assert.equal(await isPortAvailable(occupied.port), false);

    const free = await findAvailablePort({ startPort: occupied.port, maxPort: occupied.port + 20 });
    assert.ok(free > occupied.port && free <= occupied.port + 20);
    assert.equal(await isPortAvailable(free), true);
});

test('getInstanceInfo distinguishes primary and secondary instances and sharedProfiles', (t) => {
    const root = tempRoot(t);
    const defaultDataDir = path.join(root, '.studio');
    const instancesRoot = path.join(root, '.studio-instances');

    const primary = getInstanceInfo({
        port: 3700,
        dataDir: defaultDataDir,
        defaultDataDir,
        profilesDir: defaultDataDir,
        instancesRoot,
        pid: 1234
    });
    assert.equal(primary.isPrimary, true);
    assert.equal(primary.name, '主实例');
    assert.equal(primary.sharedProfiles, false);
    assert.equal(primary.port, 3700);
    assert.equal(primary.pid, 1234);

    const secondaryDataDir = path.join(instancesRoot, '3701');
    const secondary = getInstanceInfo({
        port: 3701,
        dataDir: secondaryDataDir,
        defaultDataDir,
        profilesDir: defaultDataDir,
        instancesRoot,
        pid: 5678
    });
    assert.equal(secondary.isPrimary, false);
    assert.equal(secondary.name, '副实例 :3701');
    assert.equal(secondary.sharedProfiles, true);
    assert.equal(secondary.profilesDir, path.resolve(defaultDataDir));
    assert.equal(secondary.dataDir, path.resolve(secondaryDataDir));
});

test('spawnInstance fails fast on occupied port or immediate child exit', async (t) => {
    const root = tempRoot(t);
    const occupied = await occupyPort(t);

    await assert.rejects(
        () => spawnInstance({
            repoRoot: root,
            serverEntry: path.join(root, 'missing.js'),
            instancesRoot: path.join(root, '.studio-instances'),
            profilesDir: path.join(root, '.studio'),
            modelsFile: path.join(root, 'models-config.json'),
            preferredPort: occupied.port
        }),
        /PORT_IN_USE/
    );

    const crashScript = path.join(root, 'crash-server.js');
    fs.writeFileSync(crashScript, 'process.exit(2);\n', 'utf8');
    await assert.rejects(
        () => spawnInstance({
            repoRoot: root,
            serverEntry: crashScript,
            instancesRoot: path.join(root, '.studio-instances'),
            profilesDir: path.join(root, '.studio'),
            modelsFile: path.join(root, 'models-config.json'),
            startPort: occupied.port + 1,
            maxPort: occupied.port + 30,
            readyTimeoutMs: 3000
        }),
        /INSTANCE_SPAWN_FAILED/
    );
});

async function fetchJson(baseUrl, route, body) {
    const res = await fetch(`${baseUrl}${route}`, body === undefined ? {} : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: res.status, data };
}

function killPid(pid) {
    if (!pid) return;
    try { process.kill(pid, 'SIGTERM'); } catch {}
}

async function waitForRunTerminal(baseUrl, runId, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const { status, data } = await fetchJson(baseUrl, `/api/runs/${runId}`);
        if (status === 200 && ['APPROVED', 'FAILED', 'STOPPED', 'INTERRUPTED', 'NEEDS_ATTENTION', 'REJECTED_MAX_ROUNDS'].includes(data.status)) {
            return data;
        }
        await new Promise(r => setTimeout(r, 150));
    }
    throw new Error(`Timed out waiting for run ${runId}`);
}

test('multi-instance HTTP servers share team profiles, isolate projects/history, persist slot history, and run concurrently', async (t) => {
    const root = tempRoot(t, 'studio-e2e-multi-');
    const primaryDataDir = path.join(root, '.studio');
    const instancesRoot = path.join(root, '.studio-instances');
    const ws1 = path.join(root, 'repo-alpha');
    const ws2 = path.join(root, 'repo-beta');
    fs.mkdirSync(ws1, { recursive: true });
    fs.mkdirSync(ws2, { recursive: true });
    fs.writeFileSync(path.join(ws1, 'app.js'), 'module.exports = 1;\n', 'utf8');
    fs.writeFileSync(path.join(ws2, 'app.js'), 'module.exports = 2;\n', 'utf8');

    const repoRoot = path.resolve(__dirname, '..');
    const serverEntry = path.join(repoRoot, 'server.js');
    const modelsFile = path.join(repoRoot, 'models-config.json');

    const spawnedPids = [];
    t.after(() => {
        for (const pid of spawnedPids) killPid(pid);
    });

    const port1 = await findAvailablePort({ startPort: 14100, maxPort: 14800 });
    const inst1 = await spawnInstance({
        repoRoot,
        serverEntry,
        instancesRoot: root,
        profilesDir: primaryDataDir,
        modelsFile,
        preferredPort: port1,
        name: '.studio',
        env: { ...process.env, STUDIO_DATA_DIR: primaryDataDir }
    }).catch(() => null);
    // Start primary directly so its dataDir is primaryDataDir and instancesRoot is instancesRoot
    assert.equal(inst1, null, '.studio should be rejected by sanitizeInstanceName due to leading dot');

    const { spawn } = require('child_process');
    const primaryChild = spawn(process.execPath, [serverEntry], {
        cwd: repoRoot,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
            ...process.env,
            PORT: String(port1),
            STUDIO_DATA_DIR: primaryDataDir,
            STUDIO_PROFILES_DIR: primaryDataDir,
            STUDIO_INSTANCES_DIR: instancesRoot,
            STUDIO_MODELS_FILE: modelsFile,
            STUDIO_INSTANCE_NAME: '测试主实例'
        }
    });
    spawnedPids.push(primaryChild.pid);
    const base1 = `http://127.0.0.1:${port1}`;

    // Wait for primary /api/instance
    let info1 = null;
    const readyDeadline = Date.now() + 10000;
    while (Date.now() < readyDeadline) {
        try {
            const res = await fetchJson(base1, '/api/instance');
            if (res.status === 200 && res.data.pid === primaryChild.pid) {
                info1 = res.data;
                break;
            }
        } catch {}
        await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(info1, 'Primary instance must expose GET /api/instance');
    assert.equal(info1.port, port1);
    assert.equal(info1.name, '测试主实例');

    const status1 = await fetchJson(base1, '/api/status');
    assert.equal(status1.status, 200);
    assert.equal(status1.data.instance.port, port1);

    // Reject traversal name and occupied port cleanly
    const badName = await fetchJson(base1, '/api/instances/spawn', { name: '../escape' });
    assert.equal(badName.status, 400);
    assert.match(badName.data.error, /INVALID_INSTANCE_NAME/);

    const busyPort = await fetchJson(base1, '/api/instances/spawn', { port: port1 });
    assert.equal(busyPort.status, 409);
    assert.match(busyPort.data.error, /PORT_IN_USE/);

    // Spawn Instance 2 via HTTP API
    const port2 = await findAvailablePort({ startPort: port1 + 1, maxPort: 14900 });
    const spawn2 = await fetchJson(base1, '/api/instances/spawn', { port: port2, name: 'slot-beta' });
    assert.equal(spawn2.status, 200, JSON.stringify(spawn2.data));
    spawnedPids.push(spawn2.data.pid);
    const base2 = `http://127.0.0.1:${port2}`;

    const info2Res = await fetchJson(base2, '/api/instance');
    assert.equal(info2Res.status, 200);
    assert.equal(info2Res.data.port, port2);
    assert.equal(info2Res.data.isPrimary, false);
    assert.equal(info2Res.data.sharedProfiles, true);
    assert.equal(info2Res.data.profilesDir, path.resolve(primaryDataDir));
    assert.equal(info2Res.data.dataDir, path.join(path.resolve(instancesRoot), 'slot-beta'));

    // 1) Shared team profiles (both directions)
    const saveP1 = await fetchJson(base1, '/api/profiles', {
        id: 'shared-from-inst1',
        name: 'Shared Team 1',
        dev: { provider: 'mock' },
        reviewer: { provider: 'mock' },
        planners: [{ name: 'P1', provider: 'mock' }, { name: 'P2', provider: 'mock' }],
        auditors: [{ name: 'A1', provider: 'mock' }],
        loopDefaults: { allowNoTestGate: true, maxRounds: 2 }
    });
    assert.equal(saveP1.status, 200);

    const listP2 = await fetchJson(base2, '/api/profiles');
    assert.equal(listP2.status, 200);
    assert.ok(listP2.data.some(p => p.id === 'shared-from-inst1'), 'Instance 2 must see profile saved by Instance 1');

    const saveP2 = await fetchJson(base2, '/api/profiles', {
        id: 'shared-from-inst2',
        name: 'Shared Team 2',
        dev: { provider: 'mock' },
        reviewer: { provider: 'mock' },
        planners: [{ name: 'P1', provider: 'mock' }, { name: 'P2', provider: 'mock' }],
        auditors: [{ name: 'A1', provider: 'mock' }],
        loopDefaults: { allowNoTestGate: true, maxRounds: 2 }
    });
    assert.equal(saveP2.status, 200);

    const listP1 = await fetchJson(base1, '/api/profiles');
    assert.ok(listP1.data.some(p => p.id === 'shared-from-inst2'), 'Instance 1 must see profile saved by Instance 2');

    // 2) Isolated project lists
    assert.equal((await fetchJson(base1, '/api/projects', { path: ws1, name: 'repo-alpha' })).status, 200);
    assert.equal((await fetchJson(base2, '/api/projects', { path: ws2, name: 'repo-beta' })).status, 200);

    const proj1 = (await fetchJson(base1, '/api/projects')).data;
    const proj2 = (await fetchJson(base2, '/api/projects')).data;
    assert.ok(proj1.some(p => p.path === ws1) && !proj1.some(p => p.path === ws2), 'Instance 1 projects must be isolated');
    assert.ok(proj2.some(p => p.path === ws2) && !proj2.some(p => p.path === ws1), 'Instance 2 projects must be isolated');

    // 3) Parallel runs + isolated history
    const [run1Start, run2Start] = await Promise.all([
        fetchJson(base1, '/api/runs', {
            workspaceRoot: ws1,
            taskPrompt: 'mock alpha task',
            profileId: 'shared-from-inst1',
            allowNoTestGate: true
        }),
        fetchJson(base2, '/api/runs', {
            workspaceRoot: ws2,
            taskPrompt: 'mock beta task',
            profileId: 'shared-from-inst2',
            allowNoTestGate: true
        })
    ]);
    assert.equal(run1Start.status, 202, JSON.stringify(run1Start.data));
    assert.equal(run2Start.status, 202, JSON.stringify(run2Start.data));
    const run1Id = run1Start.data.runId;
    const run2Id = run2Start.data.runId;
    assert.ok(run1Id && run2Id);

    // Also spawn Instance 3 from Instance 2 while tasks are running -> must succeed and inherit primary profilesDir
    const port3 = await findAvailablePort({ startPort: port2 + 1, maxPort: 14950 });
    const spawn3 = await fetchJson(base2, '/api/instances/spawn', { port: port3 });
    assert.equal(spawn3.status, 200, JSON.stringify(spawn3.data));
    spawnedPids.push(spawn3.data.pid);
    const info3Res = await fetchJson(`http://127.0.0.1:${port3}`, '/api/instance');
    assert.equal(info3Res.data.profilesDir, path.resolve(primaryDataDir), 'Instance 3 spawned from Instance 2 must still inherit primary profilesDir');
    killPid(spawn3.data.pid);

    const [run1Done, run2Done] = await Promise.all([
        waitForRunTerminal(base1, run1Id),
        waitForRunTerminal(base2, run2Id)
    ]);
    assert.equal(run1Done.status, 'APPROVED');
    assert.equal(run2Done.status, 'APPROVED');

    const runs1 = (await fetchJson(base1, '/api/runs')).data;
    const runs2 = (await fetchJson(base2, '/api/runs')).data;
    assert.ok(runs1.some(r => r.id === run1Id) && !runs1.some(r => r.id === run2Id), 'Instance 1 history must not contain Instance 2 runs');
    assert.ok(runs2.some(r => r.id === run2Id) && !runs2.some(r => r.id === run1Id), 'Instance 2 history must not contain Instance 1 runs');

    // 4) Stopping Instance 2 and respawning same slot preserves its projects and history
    killPid(spawn2.data.pid);
    // Wait until port2 is freed
    const freeDeadline = Date.now() + 5000;
    while (Date.now() < freeDeadline && !(await isPortAvailable(port2))) {
        await new Promise(r => setTimeout(r, 100));
    }
    const respawn2 = await fetchJson(base1, '/api/instances/spawn', { port: port2, name: 'slot-beta' });
    assert.equal(respawn2.status, 200, JSON.stringify(respawn2.data));
    spawnedPids.push(respawn2.data.pid);

    const proj2After = (await fetchJson(base2, '/api/projects')).data;
    const runs2After = (await fetchJson(base2, '/api/runs')).data;
    assert.ok(proj2After.some(p => p.path === ws2), 'Respawned slot must retain its project list');
    assert.ok(runs2After.some(r => r.id === run2Id), 'Respawned slot must retain its run history');
});

test('UI exposes instance badge and one-click new-instance spawn button with popup fallback', async () => {
    const vm = require('vm');
    const repoRoot = path.resolve(__dirname, '..');
    const html = fs.readFileSync(path.join(repoRoot, 'public', 'index.html'), 'utf8');
    assert.ok(html.includes('id="instanceBadge"'), 'index.html must include #instanceBadge');
    assert.ok(html.includes('id="btnNewInstance"'), 'index.html must include #btnNewInstance');

    const wbCode = fs.readFileSync(path.join(repoRoot, 'public', 'workbench.js'), 'utf8');
    assert.equal(/\balert\s*\(/.test(wbCode), false, 'workbench.js must not call native alert()');

    const elements = new Map();
    const makeEl = (id) => {
        const classes = new Set();
        const listeners = new Map();
        return {
            id,
            value: '',
            textContent: '',
            innerHTML: '',
            title: '',
            disabled: false,
            hidden: false,
            style: {},
            dataset: {},
            classList: {
                add: (...c) => c.forEach(x => classes.add(x)),
                remove: (...c) => c.forEach(x => classes.delete(x)),
                toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
                contains: (c) => classes.has(c)
            },
            addEventListener: (ev, cb) => {
                if (!listeners.has(ev)) listeners.set(ev, []);
                listeners.get(ev).push(cb);
            },
            trigger: async (ev, payload = {}) => {
                for (const cb of listeners.get(ev) || []) await cb(payload);
            },
            querySelectorAll: () => [],
            querySelector: () => null,
            replaceChildren: () => {},
            appendChild: () => {}
        };
    };

    const getEl = (id) => {
        if (!elements.has(id)) elements.set(id, makeEl(id));
        return elements.get(id);
    };

    const loaded = [];
    const toasts = [];
    const openedWindows = [];
    let popupAllowed = true;
    let spawnShouldFail = false;
    let profileFetches = 0;

    const context = {
        console,
        setTimeout: () => 0,
        clearTimeout: () => {},
        setInterval: () => 0,
        clearInterval: () => {},
        localStorage: { getItem: () => null, setItem: () => {} },
        showToast: (msg, type) => toasts.push({ msg, type }),
        escapeHtml: s => String(s),
        fetch: async (url, opts) => {
            if (url === '/api/instance') {
                return {
                    ok: true,
                    json: async () => ({
                        port: 3701,
                        name: '副实例 :3701',
                        isPrimary: false,
                        dataDir: 'D:\\repo\\.studio-instances\\3701',
                        profilesDir: 'D:\\repo\\.studio',
                        sharedProfiles: true,
                        pid: 4321
                    })
                };
            }
            if (url === '/api/instances/spawn') {
                if (spawnShouldFail) {
                    return { ok: false, status: 500, json: async () => ({ error: 'NO_AVAILABLE_PORT' }) };
                }
                return {
                    ok: true,
                    json: async () => ({
                        ok: true,
                        port: 3702,
                        url: 'http://localhost:3702',
                        name: '副实例 :3702',
                        pid: 9876
                    })
                };
            }
            if (url === '/api/profiles') { profileFetches++; return { ok: true, json: async () => [] }; }
            if (url === '/api/instances') {
                return {
                    ok: true,
                    json: async () => ({
                        current: { port: 3701 },
                        instances: [
                            { port: 3700, name: '主实例', url: 'http://localhost:3700', isPrimary: true, pid: 1000, dataDir: 'D:\\repo\\.studio' },
                            { port: 3701, name: '副实例 :3701', url: 'http://localhost:3701', isPrimary: false, pid: 4321, dataDir: 'D:\\repo\\.studio-instances\\3701' }
                        ]
                    })
                };
            }
            if (url === '/api/models') return { ok: true, json: async () => ({ series: [] }) };
            if (url.startsWith('/api/status')) return { ok: true, json: async () => ({ isRunning: false }) };
            return { ok: true, json: async () => [] };
        },
        document: {
            title: 'Dual-Agent Studio | 通用双 Agent 研发协同与审查驾驶舱',
            body: makeEl('body'),
            activeElement: null,
            getElementById: getEl,
            createElement: () => makeEl(''),
            querySelectorAll: () => [],
            addEventListener: (ev, cb) => { if (ev === 'DOMContentLoaded') loaded.push(cb); }
        },
        window: {
            open: (url) => {
                if (!popupAllowed) return null;
                const w = { location: { href: url }, closed: false, close() { this.closed = true; } };
                openedWindows.push(w);
                return w;
            }
        }
    };
    vm.createContext(context);
    vm.runInContext(wbCode, context);
    for (const cb of loaded) await cb();

    const badge = elements.get('instanceBadge');
    assert.match(badge.textContent, /3701/);
    assert.equal(badge.classList.contains('secondary'), true, 'Secondary instance badge should carry .secondary class');
    assert.match(context.document.title, /3701/, 'Document title should include instance port');

    // Click spawn button with popup allowed
    await elements.get('btnNewInstance').trigger('click');
    assert.equal(openedWindows.length, 1);
    assert.equal(openedWindows[0].location.href, 'http://localhost:3702');
    assert.equal(elements.get('btnNewInstance').disabled, false);

    // Click spawn button when browser blocks popup -> toast contains URL
    popupAllowed = false;
    await elements.get('btnNewInstance').trigger('click');
    assert.ok(toasts.some(t => t.msg.includes('http://localhost:3702')), 'Popup-blocked fallback must toast the launched URL');

    // Click spawn button when server errors -> closes blank tab and shows error toast
    popupAllowed = true;
    spawnShouldFail = true;
    await elements.get('btnNewInstance').trigger('click');
    assert.equal(openedWindows[1].closed, true, 'Blank tab must close when spawn fails');
    assert.ok(toasts.some(t => t.type === 'error' && t.msg.includes('NO_AVAILABLE_PORT')));

    // Opening profile manager refreshes /api/profiles so cross-instance edits appear immediately
    const fetchesBeforeOpen = profileFetches;
    getEl('profileModal').style.display = 'none';
    await context.window.workbenchApp.openProfileManager();
    assert.equal(profileFetches, fetchesBeforeOpen + 1, 'openProfileManager must refresh /api/profiles');

    // Clicking #instanceBadge opens #instanceManagerModal and renders live instances
    getEl('instanceManagerModal').style.display = 'none';
    await elements.get('instanceBadge').trigger('click');
    assert.equal(getEl('instanceManagerModal').style.display, 'flex');
    assert.match(getEl('instanceListBox').innerHTML, /3700/);
    assert.match(getEl('instanceListBox').innerHTML, /3701/);
});

test('startup scripts support safe multi-instance launch and .gitignore excludes .studio-instances/', () => {
    const { execFileSync } = require('child_process');
    const repoRoot = path.resolve(__dirname, '..');

    const gitignore = fs.readFileSync(path.join(repoRoot, '.gitignore'), 'utf8');
    assert.match(gitignore, /^\.studio-instances\/?$/m, '.gitignore must ignore .studio-instances/');

    const startPs1 = fs.readFileSync(path.join(repoRoot, 'start.ps1'), 'utf8');
    assert.equal(/Stop-Process/.test(startPs1), false, 'start.ps1 must not silently kill an already running primary instance');
    assert.match(startPs1, /STUDIO_DATA_DIR/, 'start.ps1 must clear secondary env vars');

    const restartPs1 = fs.readFileSync(path.join(repoRoot, 'restart.ps1'), 'utf8');
    assert.match(restartPs1, /STUDIO_DATA_DIR/, 'restart.ps1 must clear secondary env vars');

    const startBat = fs.readFileSync(path.join(repoRoot, 'start.bat'), 'utf8');
    assert.equal(/taskkill/i.test(startBat), false, 'start.bat must not silently kill an already running primary instance');
    assert.match(startBat, /findstr\s+\/R\s+\/C:":3700 "/i, 'start.bat must use exact port boundary match for :3700');

    const instPs1Path = path.join(repoRoot, 'start-instance.ps1');
    const instBatPath = path.join(repoRoot, 'start-instance.bat');
    assert.ok(fs.existsSync(instPs1Path), 'start-instance.ps1 must exist');
    assert.ok(fs.existsSync(instBatPath), 'start-instance.bat must exist');

    const instPs1 = fs.readFileSync(instPs1Path, 'utf8');
    assert.match(instPs1, /STUDIO_DATA_DIR/);
    assert.match(instPs1, /STUDIO_PROFILES_DIR/);
    assert.match(instPs1, /finally\s*\{/, 'start-instance.ps1 must restore session env vars in a finally block');
    assert.match(instPs1, /server\.pid\.json/, 'start-instance.ps1 must check slot occupancy via server.pid.json');
    assert.equal(/Stop-Process/.test(instPs1), false, 'start-instance.ps1 must never kill running instances');

    // Verify all PowerShell startup scripts parse cleanly with zero syntax errors
    const checkScript = `
        $errors = @()
        foreach ($p in @('${path.join(repoRoot, 'start.ps1').replace(/'/g, "''")}', '${path.join(repoRoot, 'restart.ps1').replace(/'/g, "''")}', '${instPs1Path.replace(/'/g, "''")}')) {
            $tokens = $null; $errs = $null
            [void][System.Management.Automation.Language.Parser]::ParseFile($p, [ref]$tokens, [ref]$errs)
            if ($errs.Count -gt 0) { $errors += $errs.Message }
        }
        if ($errors.Count -gt 0) { throw ($errors -join '; ') }
    `;
    execFileSync('pwsh', ['-NoProfile', '-Command', checkScript], { encoding: 'utf8' });
});

test('slot occupancy prevents duplicate servers on the same STUDIO_DATA_DIR and concurrent spawns never collide on port', async (t) => {
    const { spawn } = require('child_process');
    const root = tempRoot(t, 'studio-slot-race-');
    const primaryDataDir = path.join(root, '.studio');
    const instancesRoot = path.join(root, '.studio-instances');
    const repoRoot = path.resolve(__dirname, '..');
    const serverEntry = path.join(repoRoot, 'server.js');
    const modelsFile = path.join(repoRoot, 'models-config.json');

    const pids = [];
    t.after(() => { for (const pid of pids) killPid(pid); });

    const port1 = await findAvailablePort({ startPort: 14400, maxPort: 14900 });
    const primary = spawn(process.execPath, [serverEntry], {
        cwd: repoRoot,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
            ...process.env,
            PORT: String(port1),
            STUDIO_DATA_DIR: primaryDataDir,
            STUDIO_PROFILES_DIR: primaryDataDir,
            STUDIO_INSTANCES_DIR: instancesRoot,
            STUDIO_MODELS_FILE: modelsFile
        }
    });
    pids.push(primary.pid);
    const base1 = `http://127.0.0.1:${port1}`;

    let ready = false;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        try {
            const res = await fetchJson(base1, '/api/instance');
            if (res.status === 200 && res.data.pid === primary.pid) { ready = true; break; }
        } catch {}
        await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, 'Primary server must start');

    // A) Direct startup on an already-occupied port MUST exit non-zero (not silent code 0)
    const dupPortExit = await new Promise((resolve) => {
        const dup = spawn(process.execPath, [serverEntry], {
            cwd: repoRoot,
            stdio: 'ignore',
            windowsHide: true,
            env: {
                ...process.env,
                PORT: String(port1),
                STUDIO_DATA_DIR: path.join(instancesRoot, 'dup-port-test'),
                STUDIO_PROFILES_DIR: primaryDataDir,
                STUDIO_INSTANCES_DIR: instancesRoot,
                STUDIO_MODELS_FILE: modelsFile
            }
        });
        dup.once('exit', (code) => resolve(code));
    });
    assert.notEqual(dupPortExit, 0, 'server.js must exit non-zero on EADDRINUSE');

    // B) Direct startup on an already-occupied STUDIO_DATA_DIR (different port) MUST exit non-zero
    const freePortForDupSlot = await findAvailablePort({ startPort: port1 + 1, maxPort: 14950 });
    const dupSlotExit = await new Promise((resolve) => {
        const dup = spawn(process.execPath, [serverEntry], {
            cwd: repoRoot,
            stdio: 'ignore',
            windowsHide: true,
            env: {
                ...process.env,
                PORT: String(freePortForDupSlot),
                STUDIO_DATA_DIR: primaryDataDir,
                STUDIO_PROFILES_DIR: primaryDataDir,
                STUDIO_INSTANCES_DIR: instancesRoot,
                STUDIO_MODELS_FILE: modelsFile
            }
        });
        dup.once('exit', (code) => resolve(code));
    });
    assert.notEqual(dupSlotExit, 0, 'server.js must exit non-zero when STUDIO_DATA_DIR is already owned by a live server');

    // C) Calling POST /api/instances/spawn twice with the same name must reject the second with 409 INSTANCE_SLOT_IN_USE
    const portSlot = await findAvailablePort({ startPort: freePortForDupSlot + 1, maxPort: 14950 });
    const firstNamed = await fetchJson(base1, '/api/instances/spawn', { port: portSlot, name: 'shared-slot' });
    assert.equal(firstNamed.status, 200, JSON.stringify(firstNamed.data));
    pids.push(firstNamed.data.pid);

    const secondNamed = await fetchJson(base1, '/api/instances/spawn', { name: 'shared-slot' });
    assert.equal(secondNamed.status, 409, JSON.stringify(secondNamed.data));
    assert.match(secondNamed.data.error, /INSTANCE_SLOT_IN_USE/);
    assert.equal(secondNamed.data.existing?.port, portSlot);

    // D) Two concurrent POST /api/instances/spawn calls without port must succeed on two distinct ports
    const [c1, c2] = await Promise.all([
        fetchJson(base1, '/api/instances/spawn', {}),
        fetchJson(base1, '/api/instances/spawn', {})
    ]);
    assert.equal(c1.status, 200, JSON.stringify(c1.data));
    assert.equal(c2.status, 200, JSON.stringify(c2.data));
    pids.push(c1.data.pid, c2.data.pid);
    assert.notEqual(c1.data.port, c2.data.port, 'Concurrent spawns must receive distinct ports');
    assert.notEqual(c1.data.dataDir, c2.data.dataDir, 'Concurrent spawns must receive distinct data directories');

    // E) Invalid JSON and non-object body on /api/instances/spawn return 400 (never 500)
    const rawInvalidJson = await fetch(`${base1}/api/instances/spawn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{bad json'
    });
    assert.equal(rawInvalidJson.status, 400);

    const nullBody = await fetch(`${base1}/api/instances/spawn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'null'
    });
    assert.equal(nullBody.status, 400);
});

test('TeamProfiles refuses to overwrite corrupted/unreadable file and preserves concurrent cross-process saves', async (t) => {
    const { spawn } = require('child_process');
    const { TeamProfiles } = require('../engine/team-profiles');
    const root = tempRoot(t, 'studio-profiles-lock-');
    const tp = new TeamProfiles(root);

    // 1) Corrupted team-profiles.json must fail-closed on save/setDefault/remove instead of wiping custom profiles
    fs.writeFileSync(tp.file, '{corrupted json', 'utf8');
    assert.throws(() => tp.save({
        id: 'new-p',
        name: 'New Profile',
        dev: { provider: 'mock' },
        reviewer: { provider: 'mock' }
    }), /PROFILES_READ_FAILED/);
    assert.equal(fs.readFileSync(tp.file, 'utf8'), '{corrupted json', 'Corrupted file must not be overwritten');

    // Reset clean file
    fs.unlinkSync(tp.file);

    // 2) Concurrent cross-process saves must not lose updates
    const helper = path.join(root, 'save-worker.js');
    fs.writeFileSync(helper, `
        const { TeamProfiles } = require(${JSON.stringify(path.resolve(__dirname, '../engine/team-profiles.js'))});
        const tp = new TeamProfiles(process.argv[2]);
        const idx = process.argv[3];
        tp.save({
            id: 'worker-' + idx,
            name: 'Worker ' + idx,
            dev: { provider: 'mock' },
            reviewer: { provider: 'mock' }
        });
    `, 'utf8');

    const workers = Array.from({ length: 6 }, (_, i) => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [helper, root, String(i)], { stdio: 'pipe', windowsHide: true });
        let stderr = '';
        child.stderr.on('data', d => { stderr += d; });
        child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Worker ${i} failed (${code}): ${stderr}`)));
    }));
    await Promise.all(workers);

    const savedIds = tp.list().map(p => p.id);
    for (let i = 0; i < 6; i++) {
        assert.ok(savedIds.includes(`worker-${i}`), `Missing worker-${i} after concurrent cross-process saves`);
    }
});

test('GET /api/instances lists live instances and POST /api/instances/stop safely shuts down idle secondary instances', async (t) => {
    const { spawn } = require('child_process');
    const root = tempRoot(t, 'studio-inst-stop-');
    const primaryDataDir = path.join(root, '.studio');
    const instancesRoot = path.join(root, '.studio-instances');
    const repoRoot = path.resolve(__dirname, '..');
    const serverEntry = path.join(repoRoot, 'server.js');
    const modelsFile = path.join(repoRoot, 'models-config.json');

    const pids = [];
    t.after(() => { for (const pid of pids) killPid(pid); });

    const port1 = await findAvailablePort({ startPort: 14500, maxPort: 14900 });
    const primary = spawn(process.execPath, [serverEntry], {
        cwd: repoRoot,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
            ...process.env,
            PORT: String(port1),
            STUDIO_DATA_DIR: primaryDataDir,
            STUDIO_PROFILES_DIR: primaryDataDir,
            STUDIO_INSTANCES_DIR: instancesRoot,
            STUDIO_MODELS_FILE: modelsFile
        }
    });
    pids.push(primary.pid);
    const base1 = `http://127.0.0.1:${port1}`;

    let ready = false;
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        try {
            const res = await fetchJson(base1, '/api/instance');
            if (res.status === 200 && res.data.pid === primary.pid) { ready = true; break; }
        } catch {}
        await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, 'Primary server must start');

    const port2 = await findAvailablePort({ startPort: port1 + 1, maxPort: 14950 });
    const spawned = await fetchJson(base1, '/api/instances/spawn', { port: port2, name: 'stop-me' });
    assert.equal(spawned.status, 200, JSON.stringify(spawned.data));
    pids.push(spawned.data.pid);

    const listed = await fetchJson(base1, '/api/instances');
    assert.equal(listed.status, 200);
    assert.ok(listed.data.instances.some(x => x.port === port1 && x.isPrimary === true));
    assert.ok(listed.data.instances.some(x => x.port === port2 && x.isPrimary === false));

    // Stopping primary via API must be forbidden (403)
    const stopPrimary = await fetchJson(base1, '/api/instances/stop', { port: port1 });
    assert.equal(stopPrimary.status, 403);
    assert.match(stopPrimary.data.error, /PRIMARY_INSTANCE_SHUTDOWN_FORBIDDEN/);

    // Stopping secondary succeeds cleanly and releases port + slot meta
    const stopSec = await fetchJson(base1, '/api/instances/stop', { port: port2 });
    assert.equal(stopSec.status, 200, JSON.stringify(stopSec.data));

    const freeDeadline = Date.now() + 5000;
    while (Date.now() < freeDeadline && !(await isPortAvailable(port2))) {
        await new Promise(r => setTimeout(r, 100));
    }
    assert.equal(await isPortAvailable(port2), true, 'Stopped secondary port must be released');

    const listedAfter = await fetchJson(base1, '/api/instances');
    assert.equal(listedAfter.data.instances.some(x => x.port === port2), false, 'Stopped secondary must disappear from GET /api/instances');

    // UI contract: instance manager modal & profile refresh on open
    const html = fs.readFileSync(path.join(repoRoot, 'public', 'index.html'), 'utf8');
    assert.ok(html.includes('id="instanceManagerModal"'), 'index.html must include #instanceManagerModal');
    assert.ok(html.includes('id="instanceListBox"'), 'index.html must include #instanceListBox');
});

test('review regressions: ps1 UTC slot check, concurrent reservation isolation, immediate stop visibility, fresh lock preservation, and modal button lock', async (t) => {
    const { spawn, execFileSync } = require('child_process');
    const { TeamProfiles } = require('../engine/team-profiles');
    const root = tempRoot(t, 'studio-review-fix-');
    const repoRoot = path.resolve(__dirname, '..');

    // 1) start-instance.ps1 Get-LiveSlotMeta must detect live process even when processStartedAt is UTC ISO in non-UTC timezone
    const slotDir = path.join(root, '.studio-instances', 'tz-slot');
    fs.mkdirSync(slotDir, { recursive: true });
    const ownStartIso = new Date(Date.now() - process.uptime() * 1000).toISOString();
    fs.writeFileSync(path.join(slotDir, 'server.pid.json'), JSON.stringify({
        pid: process.pid,
        port: 3777,
        url: 'http://localhost:3777',
        processStartedAt: ownStartIso
    }), 'utf8');

    const psCheck = `
        $src = Get-Content -LiteralPath '${path.join(repoRoot, 'start-instance.ps1').replace(/'/g, "''")}' -Raw
        $ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$null, [ref]$null)
        $fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-LiveSlotMeta' }, $true)
        Invoke-Expression $fn.Extent.Text
        $res = Get-LiveSlotMeta -SlotDir '${slotDir.replace(/'/g, "''")}'
        if ($null -eq $res) { Write-Output 'NULL' } else { Write-Output $res.pid }
    `;
    const psOut = execFileSync('pwsh', ['-NoProfile', '-Command', psCheck], { encoding: 'utf8' }).trim();
    assert.equal(psOut, String(process.pid), 'start-instance.ps1 Get-LiveSlotMeta must detect live PID with UTC processStartedAt');

    // 2) Concurrent spawnInstance on same name: B failing with INSTANCE_SLOT_IN_USE must NOT erase A's reservation so C also fails
    const slowEntry = path.join(root, 'slow-entry.js');
    fs.writeFileSync(slowEntry, 'setTimeout(() => process.exit(1), 700);\n', 'utf8');
    const instRoot = path.join(root, '.studio-instances-race');
    const profDir = path.join(root, '.studio-race');
    const pA = spawnInstance({
        repoRoot,
        serverEntry: slowEntry,
        instancesRoot: instRoot,
        profilesDir: profDir,
        modelsFile: path.join(repoRoot, 'models-config.json'),
        name: 'same-slot',
        startPort: 14600,
        maxPort: 14650,
        readyTimeoutMs: 2000
    });
    await new Promise(r => setTimeout(r, 80));
    await assert.rejects(
        () => spawnInstance({
            repoRoot,
            serverEntry: slowEntry,
            instancesRoot: instRoot,
            profilesDir: profDir,
            modelsFile: path.join(repoRoot, 'models-config.json'),
            name: 'same-slot',
            startPort: 14600,
            maxPort: 14650,
            readyTimeoutMs: 2000
        }),
        /INSTANCE_SLOT_IN_USE/
    );
    // C arrives right after B failed, while A is still in-flight -> MUST still be rejected with INSTANCE_SLOT_IN_USE
    await assert.rejects(
        () => spawnInstance({
            repoRoot,
            serverEntry: slowEntry,
            instancesRoot: instRoot,
            profilesDir: profDir,
            modelsFile: path.join(repoRoot, 'models-config.json'),
            name: 'same-slot',
            startPort: 14600,
            maxPort: 14650,
            readyTimeoutMs: 2000
        }),
        /INSTANCE_SLOT_IN_USE/,
        'B failing must not clear A reservation from RESERVED_DATA_DIRS'
    );
    await assert.rejects(() => pA, /INSTANCE_SPAWN_FAILED/);

    // 3) POST /api/instances/stop must wait for secondary exit/slot release so immediate GET /api/instances no longer shows it
    const primaryDataDir = path.join(root, '.studio-stop-imm');
    const instancesStopRoot = path.join(root, '.studio-instances-stop-imm');
    const pids = [];
    t.after(() => { for (const pid of pids) killPid(pid); });
    const port1 = await findAvailablePort({ startPort: 14660, maxPort: 14750 });
    const primary = spawn(process.execPath, [path.join(repoRoot, 'server.js')], {
        cwd: repoRoot,
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
            ...process.env,
            PORT: String(port1),
            STUDIO_DATA_DIR: primaryDataDir,
            STUDIO_PROFILES_DIR: primaryDataDir,
            STUDIO_INSTANCES_DIR: instancesStopRoot,
            STUDIO_MODELS_FILE: path.join(repoRoot, 'models-config.json')
        }
    });
    pids.push(primary.pid);
    const base1 = `http://127.0.0.1:${port1}`;
    const readyDeadline = Date.now() + 10000;
    while (Date.now() < readyDeadline) {
        try {
            const res = await fetchJson(base1, '/api/instance');
            if (res.status === 200 && res.data.pid === primary.pid) break;
        } catch {}
        await new Promise(r => setTimeout(r, 100));
    }
    const port2 = await findAvailablePort({ startPort: port1 + 1, maxPort: 14850 });
    const sp2 = await fetchJson(base1, '/api/instances/spawn', { port: port2, name: 'imm-stop' });
    assert.equal(sp2.status, 200, JSON.stringify(sp2.data));
    pids.push(sp2.data.pid);

    const stopRes = await fetchJson(base1, '/api/instances/stop', { port: port2 });
    assert.equal(stopRes.status, 200, JSON.stringify(stopRes.data));
    // Immediately query GET /api/instances with ZERO sleep
    const listedNow = await fetchJson(base1, '/api/instances');
    assert.equal(listedNow.data.instances.some(x => x.port === port2), false, 'Stopped instance must not appear in immediate GET /api/instances');
    assert.equal(await isPortAvailable(port2), true, 'Stopped instance port must already be free when /api/instances/stop returns');

    // 4) TeamProfiles lock must NOT unlink a freshly created (0-byte, mtime < 5s) lock file immediately
    const lockRoot = path.join(root, 'fresh-lock');
    const tp = new TeamProfiles(lockRoot);
    fs.mkdirSync(lockRoot, { recursive: true });
    fs.writeFileSync(tp.lockFile, '', 'utf8'); // simulates process A right after wx open before content flush
    // Run a short contender in a child process; release the fresh lock after 200ms and verify contender waited instead of deleting it
    const worker = spawn(process.execPath, ['-e', `
        const { TeamProfiles } = require(${JSON.stringify(path.resolve(__dirname, '../engine/team-profiles.js'))});
        const tp = new TeamProfiles(${JSON.stringify(lockRoot)});
        const t0 = Date.now();
        tp.save({ id: 'after-wait', name: 'After Wait', dev: { provider: 'mock' }, reviewer: { provider: 'mock' } });
        process.stdout.write(String(Date.now() - t0));
    `], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    worker.stdout.on('data', d => { stdout += d; });
    await new Promise(r => setTimeout(r, 250));
    // Fresh lock file must still exist until holder releases it
    assert.equal(fs.existsSync(tp.lockFile), true, 'Contender must not delete a fresh unreadable lock file');
    fs.unlinkSync(tp.lockFile);
    const workerCode = await new Promise(resolve => worker.once('exit', resolve));
    assert.equal(workerCode, 0);
    assert.ok(Number(stdout) >= 200, `Expected contender to wait >=200ms for fresh lock, waited ${stdout}ms`);

    // Stale (>5s) unreadable lock file MUST be reclaimed
    fs.writeFileSync(tp.lockFile, '', 'utf8');
    const oldTime = new Date(Date.now() - 10000);
    fs.utimesSync(tp.lockFile, oldTime, oldTime);
    tp.save({ id: 'after-stale', name: 'After Stale', dev: { provider: 'mock' }, reviewer: { provider: 'mock' } });
    assert.ok(tp.list().some(p => p.id === 'after-stale'));
});

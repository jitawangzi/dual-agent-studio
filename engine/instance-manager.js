'use strict';
const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const { spawn } = require('child_process');
const { atomicJson } = require('./run-store');
const { inspectProcess, getOwnProcessStartTime } = require('./process-owner');

const SAFE_NAME_RE = /^[a-zA-Z0-9_-]{1,48}$/;
const SLOT_META_FILENAME = 'server.pid.json';
const SLOT_LOCK_FILENAME = 'server.pid.lock';

const EXIT_CODE_PORT_IN_USE = 42;
const EXIT_CODE_SLOT_IN_USE = 43;

const RESERVED_PORTS = new Set();
const RESERVED_DATA_DIRS = new Set();

function normalizePathKey(target) {
    const resolved = path.resolve(target);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sanitizeInstanceName(name) {
    if (typeof name !== 'string') throw new Error('INVALID_INSTANCE_NAME');
    const trimmed = name.trim();
    if (!trimmed || !SAFE_NAME_RE.test(trimmed)) {
        throw new Error('INVALID_INSTANCE_NAME');
    }
    return trimmed;
}

function validatePort(port) {
    const num = Number(port);
    if (!Number.isInteger(num) || num < 1024 || num > 65535) {
        throw new Error('INVALID_PORT');
    }
    return num;
}

function probeSingleHostPort(port, host) {
    return new Promise((resolve) => {
        const probe = net.createServer();
        probe.unref();
        probe.once('error', (err) => {
            if (host === '::1' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EINVAL', 'ENOPROTOOPT'].includes(err.code)) {
                return resolve(true);
            }
            resolve(false);
        });
        probe.once('listening', () => {
            probe.close(() => resolve(true));
        });
        probe.listen({ port, host, exclusive: true });
    });
}

async function isPortAvailable(port, host = '127.0.0.1') {
    const validPort = validatePort(port);
    const primaryOk = await probeSingleHostPort(validPort, host);
    if (!primaryOk) return false;
    if (host === '127.0.0.1') {
        const ipv6Ok = await probeSingleHostPort(validPort, '::1');
        if (!ipv6Ok) return false;
    }
    return true;
}

function slotMetaFile(dataDir) {
    return path.join(path.resolve(dataDir), SLOT_META_FILENAME);
}

async function readSlotOwner(dataDir) {
    const file = slotMetaFile(dataDir);
    if (!fs.existsSync(file)) {
        return { state: 'FREE', meta: null };
    }
    let meta = null;
    try {
        meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
        return { state: 'STALE', meta: null };
    }
    if (!meta || !Number.isInteger(meta.pid) || meta.pid <= 0) {
        return { state: 'STALE', meta: null };
    }
    const proc = await inspectProcess(meta.pid, meta.processStartedAt || meta.startedAt || null);
    if (proc.state === 'ALIVE') return { state: 'ALIVE', meta };
    if (proc.state === 'UNKNOWN') return { state: 'UNKNOWN', meta };
    return { state: 'STALE', meta };
}

async function acquireSlotMutex(dataDir) {
    const lockFile = path.join(path.resolve(dataDir), SLOT_LOCK_FILENAME);
    fs.mkdirSync(path.resolve(dataDir), { recursive: true });
    for (let i = 0; i < 30; i++) {
        try {
            fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, time: Date.now() }), { flag: 'wx' });
            return lockFile;
        } catch (err) {
            if (err.code !== 'EEXIST') throw err;
            try {
                const raw = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
                if (raw && raw.pid === process.pid) return lockFile;
                if (raw && raw.pid) {
                    const proc = await inspectProcess(raw.pid);
                    if (proc.state === 'EXITED' || Date.now() - (raw.time || 0) > 5000) {
                        try { fs.unlinkSync(lockFile); } catch {}
                        continue;
                    }
                }
            } catch {
                try {
                    const st = fs.statSync(lockFile);
                    if (Date.now() - st.mtimeMs > 5000) {
                        try { fs.unlinkSync(lockFile); } catch {}
                        continue;
                    }
                } catch {}
            }
            await new Promise(r => setTimeout(r, 50));
        }
    }
    throw new Error('INSTANCE_SLOT_LOCK_TIMEOUT');
}

function releaseSlotMutex(lockFile) {
    if (!lockFile) return;
    try {
        if (fs.existsSync(lockFile)) {
            const raw = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
            if (raw && raw.pid === process.pid) fs.unlinkSync(lockFile);
        }
    } catch {}
}

function makeSlotInUseError(dataDir, existing) {
    const detail = existing?.url ? ` (${existing.url}, PID ${existing.pid})` : '';
    const err = new Error(`INSTANCE_SLOT_IN_USE: Data directory is already in use by another instance${detail}`);
    err.code = 'INSTANCE_SLOT_IN_USE';
    err.dataDir = path.resolve(dataDir);
    err.existing = existing || null;
    return err;
}

async function claimInstanceSlot(dataDir, { port, name = '', isPrimary = false, pid = process.pid } = {}) {
    const resolvedDir = path.resolve(dataDir);
    const lockFile = await acquireSlotMutex(resolvedDir);
    try {
        const current = await readSlotOwner(resolvedDir);
        if (current.meta && current.meta.pid !== pid && (current.state === 'ALIVE' || current.state === 'UNKNOWN')) {
            throw makeSlotInUseError(resolvedDir, current.meta);
        }
        const ownStartTime = await getOwnProcessStartTime();
        const numericPort = Number(port);
        const payload = {
            pid,
            port: numericPort,
            name: (typeof name === 'string' && name.trim()) ? name.trim() : (isPrimary ? '主实例' : `副实例 :${numericPort}`),
            isPrimary: !!isPrimary,
            url: `http://localhost:${numericPort}`,
            dataDir: resolvedDir,
            processStartedAt: ownStartTime,
            startedAt: new Date().toISOString()
        };
        atomicJson(slotMetaFile(resolvedDir), payload);
        return payload;
    } finally {
        releaseSlotMutex(lockFile);
    }
}

function updateInstanceSlotPort(dataDir, port, pid = process.pid) {
    const file = slotMetaFile(dataDir);
    try {
        if (!fs.existsSync(file)) return false;
        const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!meta || meta.pid !== pid) return false;
        meta.port = Number(port);
        meta.url = `http://localhost:${meta.port}`;
        atomicJson(file, meta);
        return true;
    } catch {
        return false;
    }
}

function releaseInstanceSlot(dataDir, pid = process.pid) {
    const file = slotMetaFile(dataDir);
    try {
        if (!fs.existsSync(file)) return false;
        const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (meta && meta.pid === pid) {
            fs.unlinkSync(file);
            return true;
        }
    } catch {}
    return false;
}

async function findAvailablePort({
    startPort = 3701,
    maxPort = 3799,
    host = '127.0.0.1',
    skipPorts = null,
    instancesRoot = null,
    checkSlotFree = false
} = {}) {
    const start = validatePort(startPort);
    const end = validatePort(maxPort);
    if (end < start) throw new Error('INVALID_PORT');
    for (let port = start; port <= end; port++) {
        if (RESERVED_PORTS.has(port)) continue;
        if (skipPorts && skipPorts.has(port)) continue;
        if (checkSlotFree && instancesRoot) {
            const candidateDir = path.resolve(instancesRoot, String(port));
            if (RESERVED_DATA_DIRS.has(normalizePathKey(candidateDir))) continue;
            const owner = await readSlotOwner(candidateDir);
            if (owner.state === 'ALIVE' || owner.state === 'UNKNOWN') continue;
        }
        if (await isPortAvailable(port, host)) {
            return port;
        }
    }
    throw new Error('NO_AVAILABLE_PORT');
}

function resolveInstanceDataDir({ instancesRoot, port, name } = {}) {
    if (!instancesRoot || typeof instancesRoot !== 'string') {
        throw new Error('INVALID_INSTANCES_ROOT');
    }
    const base = path.resolve(instancesRoot);
    const hasName = name !== undefined && name !== null && String(name).trim() !== '';
    const slot = hasName ? sanitizeInstanceName(String(name)) : String(validatePort(port));
    const target = path.resolve(base, slot);
    if (normalizePathKey(path.dirname(target)) !== normalizePathKey(base)) {
        throw new Error('INVALID_INSTANCE_NAME');
    }
    return target;
}

function getInstanceInfo({
    port,
    dataDir,
    defaultDataDir,
    profilesDir,
    instancesRoot,
    name = '',
    pid = process.pid
}) {
    const resolvedDataDir = path.resolve(dataDir);
    const resolvedDefaultDir = path.resolve(defaultDataDir);
    const resolvedProfilesDir = path.resolve(profilesDir);
    const resolvedInstancesRoot = path.resolve(instancesRoot);
    const isPrimary = normalizePathKey(resolvedDataDir) === normalizePathKey(resolvedDefaultDir);
    const sharedProfiles = normalizePathKey(resolvedProfilesDir) !== normalizePathKey(resolvedDataDir);
    const trimmedName = typeof name === 'string' ? name.trim() : '';
    const resolvedName = trimmedName || (isPrimary ? '主实例' : `副实例 :${port}`);

    return {
        port: Number(port),
        name: resolvedName,
        isPrimary,
        dataDir: resolvedDataDir,
        profilesDir: resolvedProfilesDir,
        instancesRoot: resolvedInstancesRoot,
        sharedProfiles,
        pid
    };
}

function probeInstanceReady(port, expectedPid, host = '127.0.0.1') {
    return new Promise((resolve) => {
        const req = http.get({ host, port, path: '/api/instance', timeout: 800 }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { body += chunk; });
            res.on('end', () => {
                if (res.statusCode !== 200) return resolve(null);
                try {
                    const data = JSON.parse(body);
                    if (data && data.pid === expectedPid) return resolve(data);
                } catch {}
                resolve(null);
            });
        });
        req.on('error', () => resolve(null));
        req.on('timeout', () => {
            req.destroy();
            resolve(null);
        });
    });
}

function requestJson(method, { host = '127.0.0.1', port, pathname, body = null, timeout = 3000 }) {
    return new Promise((resolve, reject) => {
        const payload = body === null ? null : JSON.stringify(body);
        const req = http.request({
            host,
            port,
            path: pathname,
            method,
            timeout,
            headers: payload === null ? {} : {
                'Content-Type': 'application/json',
                'Content-Length': Buffer.byteLength(payload)
            }
        }, (res) => {
            let text = '';
            res.setEncoding('utf8');
            res.on('data', chunk => { text += chunk; });
            res.on('end', () => {
                let data = null;
                try { data = JSON.parse(text); } catch { data = { raw: text }; }
                resolve({ status: res.statusCode, data });
            });
        });
        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy(new Error('REQUEST_TIMEOUT'));
        });
        if (payload !== null) req.write(payload);
        req.end();
    });
}

async function listInstances({ defaultDataDir, instancesRoot } = {}) {
    const candidates = [];
    if (defaultDataDir) {
        candidates.push({ dir: path.resolve(defaultDataDir), isPrimary: true });
    }
    if (instancesRoot && fs.existsSync(instancesRoot)) {
        try {
            const entries = fs.readdirSync(instancesRoot, { withFileTypes: true });
            for (const ent of entries) {
                if (ent.isDirectory()) {
                    candidates.push({ dir: path.join(path.resolve(instancesRoot), ent.name), isPrimary: false });
                }
            }
        } catch {}
    }

    const seen = new Set();
    const live = [];
    for (const item of candidates) {
        const key = normalizePathKey(item.dir);
        if (seen.has(key)) continue;
        seen.add(key);
        const owner = await readSlotOwner(item.dir);
        if (owner.state !== 'ALIVE' || !owner.meta) continue;
        live.push({
            pid: owner.meta.pid,
            port: owner.meta.port,
            name: owner.meta.name || (item.isPrimary ? '主实例' : `副实例 :${owner.meta.port}`),
            url: owner.meta.url || `http://localhost:${owner.meta.port}`,
            isPrimary: item.isPrimary || owner.meta.isPrimary === true,
            dataDir: item.dir,
            startedAt: owner.meta.startedAt || owner.meta.processStartedAt || null
        });
    }

    live.sort((a, b) => (a.isPrimary === b.isPrimary ? a.port - b.port : (a.isPrimary ? -1 : 1)));
    return live;
}

async function stopSecondaryInstance({ port, defaultDataDir, instancesRoot, host = '127.0.0.1' } = {}) {
    const validPort = validatePort(port);
    const live = await listInstances({ defaultDataDir, instancesRoot });
    const target = live.find(item => item.port === validPort);
    if (!target) {
        const err = new Error(`INSTANCE_NOT_FOUND: port ${validPort}`);
        err.code = 'INSTANCE_NOT_FOUND';
        throw err;
    }
    if (target.isPrimary) {
        const err = new Error('PRIMARY_INSTANCE_SHUTDOWN_FORBIDDEN');
        err.code = 'PRIMARY_INSTANCE_SHUTDOWN_FORBIDDEN';
        throw err;
    }
    const res = await requestJson('POST', { host, port: validPort, pathname: '/api/instance/shutdown', body: {} });
    if (res.status !== 200) {
        const msg = res.data?.error || `INSTANCE_STOP_FAILED: HTTP ${res.status}`;
        const err = new Error(msg);
        err.status = res.status;
        throw err;
    }
    if (target.pid && target.pid !== process.pid) {
        const waitDeadline = Date.now() + 2500;
        while (Date.now() < waitDeadline) {
            const [proc, portFree] = await Promise.all([
                inspectProcess(target.pid),
                isPortAvailable(validPort, host)
            ]);
            if (proc.state === 'EXITED' && portFree) break;
            await new Promise(r => setTimeout(r, 60));
        }
    }
    return { ok: true, stopped: target };
}

async function spawnInstance({
    repoRoot,
    serverEntry,
    instancesRoot,
    profilesDir,
    modelsFile,
    preferredPort,
    name,
    env = process.env,
    host = '127.0.0.1',
    startPort = 3701,
    maxPort = 3799,
    readyTimeoutMs = 10000
} = {}) {
    const hasName = name !== undefined && name !== null && String(name).trim() !== '';
    const validatedName = hasName ? sanitizeInstanceName(String(name)) : '';
    const hasPreferredPort = preferredPort !== undefined && preferredPort !== null && preferredPort !== '';
    const fixedPort = hasPreferredPort ? validatePort(preferredPort) : null;

    const resolvedProfilesDir = path.resolve(profilesDir);
    const resolvedModelsFile = path.resolve(modelsFile);
    const resolvedInstancesRoot = path.resolve(instancesRoot);

    const triedPorts = new Set();
    const maxAttempts = hasPreferredPort ? 1 : 3;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        let port = null;
        let portReserved = false;
        let dataDir = null;
        let dataDirKey = null;
        let dataDirReserved = false;
        try {
            if (hasPreferredPort) {
                if (RESERVED_PORTS.has(fixedPort) || !(await isPortAvailable(fixedPort, host)) || RESERVED_PORTS.has(fixedPort)) {
                    throw new Error(`PORT_IN_USE: ${fixedPort}`);
                }
                port = fixedPort;
            } else {
                port = await findAvailablePort({
                    startPort,
                    maxPort,
                    host,
                    skipPorts: triedPorts,
                    instancesRoot: resolvedInstancesRoot,
                    checkSlotFree: !hasName
                });
            }

            if (RESERVED_PORTS.has(port)) {
                if (hasPreferredPort) throw new Error(`PORT_IN_USE: ${port}`);
                triedPorts.add(port);
                continue;
            }
            RESERVED_PORTS.add(port);
            portReserved = true;

            dataDir = resolveInstanceDataDir({ instancesRoot: resolvedInstancesRoot, port, name: validatedName || undefined });
            dataDirKey = normalizePathKey(dataDir);
            if (RESERVED_DATA_DIRS.has(dataDirKey)) {
                throw makeSlotInUseError(dataDir, null);
            }
            RESERVED_DATA_DIRS.add(dataDirKey);
            dataDirReserved = true;

            const owner = await readSlotOwner(dataDir);
            if (owner.state === 'ALIVE' || owner.state === 'UNKNOWN') {
                throw makeSlotInUseError(dataDir, owner.meta);
            }

            const instanceName = validatedName || `副实例 :${port}`;
            fs.mkdirSync(dataDir, { recursive: true });

            const childEnv = {
                ...env,
                PORT: String(port),
                STUDIO_DATA_DIR: dataDir,
                STUDIO_PROFILES_DIR: resolvedProfilesDir,
                STUDIO_MODELS_FILE: resolvedModelsFile,
                STUDIO_INSTANCES_DIR: resolvedInstancesRoot,
                STUDIO_INSTANCE_NAME: instanceName
            };

            const child = spawn(process.execPath, [serverEntry], {
                cwd: repoRoot,
                detached: true,
                stdio: 'ignore',
                windowsHide: true,
                env: childEnv
            });

            let exited = false;
            let exitCode = null;
            let spawnError = null;
            child.once('error', (err) => {
                spawnError = err;
                exited = true;
            });
            child.once('exit', (code) => {
                exitCode = code;
                exited = true;
            });

            const deadline = Date.now() + readyTimeoutMs;
            let shouldRetryPort = false;
            while (Date.now() < deadline) {
                if (spawnError) {
                    throw new Error(`INSTANCE_SPAWN_FAILED: ${spawnError.message}`);
                }
                if (exited) {
                    if (exitCode === EXIT_CODE_PORT_IN_USE) {
                        if (!hasPreferredPort && attempt + 1 < maxAttempts) {
                            triedPorts.add(port);
                            shouldRetryPort = true;
                            break;
                        }
                        throw new Error(`PORT_IN_USE: ${port}`);
                    }
                    if (exitCode === EXIT_CODE_SLOT_IN_USE) {
                        const liveOwner = await readSlotOwner(dataDir);
                        throw makeSlotInUseError(dataDir, liveOwner.meta);
                    }
                    throw new Error(`INSTANCE_SPAWN_FAILED: exited with code ${exitCode}`);
                }
                const ready = await probeInstanceReady(port, child.pid, host);
                if (ready) {
                    child.unref();
                    return {
                        ok: true,
                        pid: child.pid,
                        port,
                        url: `http://localhost:${port}`,
                        name: instanceName,
                        dataDir,
                        profilesDir: resolvedProfilesDir
                    };
                }
                await new Promise(r => setTimeout(r, 100));
            }

            if (shouldRetryPort) {
                continue;
            }

            try { process.kill(child.pid); } catch {}
            throw new Error(`INSTANCE_START_TIMEOUT: port ${port}`);
        } finally {
            if (portReserved) RESERVED_PORTS.delete(port);
            if (dataDirReserved) RESERVED_DATA_DIRS.delete(dataDirKey);
        }
    }

    throw new Error('NO_AVAILABLE_PORT');
}

module.exports = {
    SLOT_META_FILENAME,
    EXIT_CODE_PORT_IN_USE,
    EXIT_CODE_SLOT_IN_USE,
    sanitizeInstanceName,
    validatePort,
    isPortAvailable,
    findAvailablePort,
    resolveInstanceDataDir,
    getInstanceInfo,
    readSlotOwner,
    claimInstanceSlot,
    updateInstanceSlotPort,
    releaseInstanceSlot,
    listInstances,
    stopSecondaryInstance,
    spawnInstance
};

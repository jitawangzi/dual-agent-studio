'use strict';
const { spawnTracked, terminateProcessTree } = require('./process-tree');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { reviewOutput } = require('./agy-review-output.js');

const DEFAULT_TIMEOUT_MS = 1800000;
const MAX_TIMEOUT_MS = 86400000;
function boundedTimeout(value = DEFAULT_TIMEOUT_MS) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) throw new Error('INVALID_EXECUTION_TIMEOUT');
    return value;
}

function deadlineFor(timeoutMs, deadlineUnixMs, at = Date.now()) {
    const local = at + boundedTimeout(timeoutMs);
    if (deadlineUnixMs === undefined) return local;
    if (!Number.isSafeInteger(deadlineUnixMs) || deadlineUnixMs < 1) throw new Error('INVALID_EXECUTION_TIMEOUT');
    return Math.min(local, deadlineUnixMs);
}

function execute(command, args, { cwd, signal, timeoutMs = 1800000, deadlineUnixMs, onOutput = () => {}, onSpawn = () => {} } = {}) {
    return new Promise((resolve, reject) => {
        const deadline = deadlineFor(timeoutMs, deadlineUnixMs);
        if (deadline <= Date.now()) return reject(new Error('EXECUTION_TIMEOUT'));
        if (signal?.aborted) return reject(new Error('RUN_CANCELLED'));
        const proc = spawnTracked(command, args, { cwd, windowsHide: true, shell: false,
            detached: process.platform !== 'win32', env: { ...process.env,
                http_proxy: process.env.http_proxy || 'http://127.0.0.1:10809',
                https_proxy: process.env.https_proxy || 'http://127.0.0.1:10809' } });
        let stdout = '', stderr = '', failure = null, settled = false;
        const limit = 4 * 1024 * 1024;
        let termination = null;
        const kill = reason => {
            if (failure) return;
            failure = new Error(reason);
            // Await cleanup before releasing callers or deleting invocation files.
            termination = terminateProcessTree(proc);
            termination.catch(() => {}); // reported by done, never unhandled
        };
        const abort = () => kill('RUN_CANCELLED');
        const timer = setTimeout(() => kill('EXECUTION_TIMEOUT'), Math.max(0, deadline - Date.now()));
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        proc.stdout.setEncoding('utf8'); proc.stderr.setEncoding('utf8');
        const notify = (callback, ...args) => {
            try { callback(...args); } catch (error) { kill(`PROCESS_CALLBACK_FAILED: ${error.message}`); }
        };
        proc.stdout.on('data', data => { stdout += data; notify(onOutput, data, 'stdout'); if (stdout.length > limit) kill('OUTPUT_LIMIT_EXCEEDED'); });
        proc.stderr.on('data', data => { stderr += data; notify(onOutput, data, 'stderr'); if (stderr.length > limit) kill('OUTPUT_LIMIT_EXCEEDED'); });
        proc.on('spawn', () => notify(onSpawn, proc));
        const done = async (error, code) => {
            if (settled) return; settled = true;
            clearTimeout(timer); signal?.removeEventListener('abort', abort);
            try { if (termination) await termination; }
            catch (cleanupError) { return reject(new Error(`${failure?.message || 'PROCESS_FAILED'}: ${cleanupError.message}`, { cause: cleanupError })); }
            if (error || failure) reject(error || failure); else resolve({ code, stdout, stderr });
        };
        proc.on('error', error => done(error));
        proc.on('close', code => done(null, code));
        proc.stdin.on('error', () => {}); proc.stdin.end();
    });
}
async function invokeAgent(request, options = {}) {
    const timeoutMs = boundedTimeout(options.timeoutMs);
    const deadlineUnixMs = deadlineFor(timeoutMs, options.deadlineUnixMs);
    if (deadlineUnixMs <= Date.now()) throw new Error('EXECUTION_TIMEOUT');
    if (options.signal?.aborted) throw new Error('RUN_CANCELLED');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-agent-'));
    const input = path.join(directory, 'input.json'), output = path.join(directory, 'output.txt');
    const schemaFile = path.join(directory, 'review-schema.json');
    try {
        const transport = { ...request, timeoutMs, deadlineUnixMs };
        if (request.provider?.toLowerCase() === 'antigravity' && request.role === 'review') {
            const contract = reviewOutput(request.reviewOutputKind);
            fs.writeFileSync(schemaFile, JSON.stringify(contract.schema), { encoding: 'utf8', flag: 'wx' });
            transport.responseSchemaPath = schemaFile;
        }
        fs.writeFileSync(input, JSON.stringify(transport));
        const remainingMs = deadlineUnixMs - Date.now();
        if (remainingMs < 1) throw new Error('EXECUTION_TIMEOUT');
        const result = await execute('pwsh', ['-NoProfile', '-File', path.join(__dirname, 'agent-bridge.ps1'),
            '-RequestPath', input, '-OutputPath', output], { ...options, timeoutMs: remainingMs, deadlineUnixMs, cwd: request.workspaceRoot });
        if (result.code !== 0) throw new Error(`AGENT_EXECUTION_FAILED (${result.code}): ${result.stderr || result.stdout}`);
        if (!fs.existsSync(output)) throw new Error('AGENT_OUTPUT_MISSING');
        const text = fs.readFileSync(output, 'utf8').trim();
        if (!text) throw new Error('AGENT_OUTPUT_EMPTY');
        return text;
    } finally {
        // Only remove the exact files created by this invocation.
        for (const file of [input, output, schemaFile]) { if (fs.existsSync(file)) fs.unlinkSync(file); }
        fs.rmdirSync(directory);
    }
}
module.exports = { execute, invokeAgent, boundedTimeout };

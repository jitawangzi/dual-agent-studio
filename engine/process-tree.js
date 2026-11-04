'use strict';
const { spawn } = require('child_process');
const path = require('path');

// Only children created here are eligible. Keep the original ChildProcess alive
// through cleanup; never fall back to a naked PID after its exit event.
const children = new WeakMap();
function spawnTracked(command, args, options) {
    const before = Date.now();
    const child = spawn(command, args, options);
    const state = { before, after: Date.now(), exited: false, termination: null };
    children.set(child, state);
    child.once('exit', () => { state.exited = true; });
    return child;
}

function terminateProcessTree(child) {
    const state = children.get(child);
    if (!state) return Promise.reject(new Error('PROCESS_TREE_UNTRACKED_CHILD'));
    // Idempotent even when callers race or both error and close are delivered.
    if (state.termination) return state.termination;
    state.termination = new Promise((resolve, reject) => {
        if (state.exited || !child.pid || child.exitCode !== null || child.signalCode !== null) return resolve({ alreadyExited: true });
        const exited = new Promise(done => child.once('exit', done));
        if (process.platform !== 'win32') {
            try { process.kill(-child.pid, 'SIGKILL'); }
            catch (error) { if (error.code !== 'ESRCH') return reject(error); }
            exited.then(() => resolve({ fallbackUsed: false }));
            return;
        }
        const helper = spawn('pwsh', ['-NoProfile', '-File', path.join(__dirname, 'terminate-process-tree.ps1'),
            '-TargetPid', String(child.pid), '-StartedAfterUnixMs', String(state.before), '-StartedBeforeUnixMs', String(state.after)],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
        let stdout = '', stderr = '', sent = false, settled = false;
        const finish = (error, result) => {
            if (settled) return;
            settled = true; clearTimeout(timer);
            if (error) reject(error); else resolve(result);
        };
        const timer = setTimeout(() => {
            helper.kill();
            finish(new Error('PROCESS_TREE_CLEANUP_TIMEOUT'));
        }, 15000);
        helper.stdin.on('error', () => {});
        helper.stderr.on('data', data => { stderr += data; });
        helper.stdout.on('data', data => {
            stdout += data;
            if (!sent && /READY\r?\n/.test(stdout)) {
                sent = true;
                // Give an already queued exit event a chance to invalidate the
                // request, then authorize only the held original process handle.
                setImmediate(() => helper.stdin.end(state.exited || child.exitCode !== null || child.signalCode !== null ? 'CANCEL\n' : 'GO\n'));
            }
        });
        helper.once('error', error => finish(error));
        helper.once('close', async code => {
            // The original ChildProcess can exit while this helper starts. A
            // reused PID is correctly refused before READY/GO; the original
            // exit event then proves only that our child has already exited.
            // Do not turn this into native exit/EOF or descendant-cleanup proof.
            if (code !== 0 && !sent && state.exited && /PROCESS_TREE_IDENTITY_MISMATCH:/.test(stderr)) {
                return finish(null, { alreadyExited: true });
            }
            if (code !== 0) return finish(new Error(`PROCESS_TREE_CLEANUP_FAILED (${code}): ${stderr.trim()}`));
            try {
                const result = JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
                if (!result.alreadyExited) await exited;
                finish(null, result);
            } catch (error) { finish(error); }
        });
    });
    return state.termination;
}

module.exports = { spawnTracked, terminateProcessTree };

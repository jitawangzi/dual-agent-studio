'use strict';
const { spawnTracked, terminateProcessTree } = require('./process-tree');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { reviewOutput } = require('./agy-review-output.js');
const { CliDiagnostics } = require('./cli-diagnostics');
const { Watchdog } = require('./review-liveness');
const publicProof=require('./agy-public-proof');
const { isAgyProvider } = require('./agy-providers');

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

function execute(command, args, { cwd, signal, timeoutMs = 1800000, deadlineUnixMs, onOutput = () => {}, onSpawn = () => {}, health, onFailure=()=>{}, publicDiagnostics=false } = {}) {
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
        let termination = null, cleanupVerified = false, healthTimer = null;
        const kill = reason => {
            if (failure || settled) return;
            failure = new Error(reason);
            try { onFailure(reason); } catch { failure = new Error('DIAGNOSTIC_PERSIST_FAILED'); }
            // Await cleanup before releasing callers or deleting invocation files.
            termination = terminateProcessTree(proc);
            termination.catch(() => {}); // reported by done, never unhandled
            // close can be held forever by inherited pipe handles. Failure owns
            // settlement after verified teardown, independently of streams EOF.
            termination.then(result=>{
                cleanupVerified=result.alreadyExited!==true;
                proc.stdin.destroy();proc.stdout.destroy();proc.stderr.destroy();
                return done(null,null);
            },()=>done(null,null));
        };
        const abort = () => kill('RUN_CANCELLED');
        const timer = setTimeout(() => kill('EXECUTION_TIMEOUT'), Math.max(0, deadline - Date.now()));
        if(health)healthTimer=setInterval(()=>{try{const reason=health();if(reason)kill(reason);}catch{kill('PROCESS_CALLBACK_FAILED');}},100);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
        proc.stdout.setEncoding('utf8'); proc.stderr.setEncoding('utf8');
        const notify = (callback, ...args) => {
            try { callback(...args); } catch(error) { kill(publicDiagnostics?'PROCESS_CALLBACK_FAILED':`PROCESS_CALLBACK_FAILED: ${error.message}`); }
        };
        proc.stdout.on('data', data => { if(stdout.length+data.length>limit)return kill('OUTPUT_LIMIT_EXCEEDED'); stdout += data; notify(onOutput, data, 'stdout'); });
        proc.stderr.on('data', data => { if(stderr.length+data.length>limit)return kill('OUTPUT_LIMIT_EXCEEDED'); stderr += data; notify(onOutput, data, 'stderr'); });
        proc.stdout.on('error',()=>kill('STDOUT_READ_FAILED'));
        proc.stderr.on('error',()=>kill('STDERR_READ_FAILED'));
        proc.on('spawn', () => notify(onSpawn, proc));
        const done = async (error, code) => {
            if (settled) return; settled = true;
            clearTimeout(timer);clearInterval(healthTimer); signal?.removeEventListener('abort', abort);
            try { if (termination) cleanupVerified=(await termination).alreadyExited!==true; }
            catch (cleanupError) { return reject(new Error(`${failure?.message || 'PROCESS_FAILED'}: ${cleanupError.message}`, { cause: cleanupError })); }
            if (error || failure) {const e=error||failure;e.cleanupVerified=cleanupVerified;
                e.transportExited=proc.exitCode!==null&&proc.stdout.readableEnded&&proc.stderr.readableEnded;reject(e);
            } else resolve({ code, stdout, stderr, cleanupVerified:true });
        };
        proc.on('error', error => done(error));
        proc.on('close', code => done(null, code));
        proc.stdin.on('error', () => kill('STDIN_WRITE_FAILED')); proc.stdin.end();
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
    const provider=request.provider?.toLowerCase();
    const isAgy = isAgyProvider(provider);
    const diagnostic = (isAgy || provider === 'codex') ? new CliDiagnostics({attemptId:options.attemptId||crypto.randomUUID(),file:options.diagnosticPath,onDiagnostic:options.onDiagnostic}) : null;
    const proofFile=isAgy&&diagnostic&&request.role==='review'?(options.publicProofPath||(options.diagnosticPath?options.diagnosticPath.replace(/\.diagnostic\.json$/,'')+'.public-result.json':directory+'.public-result.json')):null;
    const watchdog=isAgy&&diagnostic&&options.reviewLiveness?new Watchdog(options.reviewLiveness,Date.now(),deadlineUnixMs):null;
    let cleanupVerified=false;
    try {
        const transport = { ...request, timeoutMs, deadlineUnixMs };
        if(diagnostic)transport.diagnosticAttemptId=diagnostic.value.attemptId;
        // Full failed commands belong in a separate artifact, never public activity.
        if(provider==='codex'&&options.diagnosticPath)transport.commandDiagnosticsPath=path.resolve(options.diagnosticPath+'.command-errors.json');
        if(proofFile){
            publicProof.write(proofFile,{version:1,attemptId:diagnostic.value.attemptId,sessionId:request.sessionId||'',nativeUUID:null,initCount:0,terminalCount:0,init:null,result:null,
                nativeExitCode:null,stdoutEof:false,stderrEof:false,nativeValidation:'PENDING',transportValidation:'PENDING',validation:'UNACCEPTED',accepted:false,startedAt:new Date().toISOString()});
            transport.publicProofPath=path.resolve(proofFile);
        }
        if(watchdog)transport.postTerminalExitMs=watchdog.config.postTerminalExitSeconds*1000;
        if (isAgy && request.role === 'review') {
            const contract = reviewOutput(request.reviewOutputKind,request.wholeChangeIds);
            fs.writeFileSync(schemaFile, JSON.stringify(contract.schema), { encoding: 'utf8', flag: 'wx' });
            transport.responseSchemaPath = schemaFile;
        }
        fs.writeFileSync(input, JSON.stringify(transport));
        const remainingMs = deadlineUnixMs - Date.now();
        if (remainingMs < 1) throw new Error('EXECUTION_TIMEOUT');
        const result = await execute('pwsh', ['-NoProfile', '-File', path.join(__dirname, 'agent-bridge.ps1'),
            '-RequestPath', input, '-OutputPath', output], { ...options, timeoutMs: remainingMs, deadlineUnixMs, cwd: request.workspaceRoot,
                onOutput:diagnostic?(text,stream)=>{if(stream==='stdout')diagnostic.feed(text);}:options.onOutput,publicDiagnostics:!!diagnostic,
                health:watchdog?()=>{
                    watchdog.observe(diagnostic.value);const at=Date.now(),reason=watchdog.reason(at);
                    // The inner pump enforces the native terminal window. Allow
                    // only two seconds to report its exact job cleanup; never
                    // extend the original absolute deadline.
                    if(reason==='CLI_COMPLETION_EXIT_TIMEOUT'&&at<Math.min(deadlineUnixMs,watchdog.terminalAt+watchdog.config.postTerminalExitSeconds*1000+2000))return null;
                    return reason;
                }:options.health,
                onFailure:diagnostic?reason=>diagnostic.finish('FAILED',reason):options.onFailure });
        cleanupVerified=result.cleanupVerified&&(!diagnostic||diagnostic.value.cleanupComplete);
        if (result.code !== 0) {
            const code=diagnostic?/^(CLI_IDLE_TIMEOUT|CLI_COMPLETION_EXIT_TIMEOUT)\b/.exec(result.stderr.trim())?.[1]:null;
            throw new Error(code||`AGENT_EXECUTION_FAILED (${result.code}): ${result.stderr || result.stdout}`);
        }
        if (!fs.existsSync(output)) throw new Error('AGENT_OUTPUT_MISSING');
        const text = fs.readFileSync(output, 'utf8').trim();
        if (!text) throw new Error('AGENT_OUTPUT_EMPTY');
        if(proofFile)publicProof.verify(proofFile,{attemptId:diagnostic.value.attemptId,sessionId:request.sessionId,schema:reviewOutput(request.reviewOutputKind,request.wholeChangeIds).schema,text});
        diagnostic?.finish('COMPLETED','NONE');
        return text;
    } catch(error) {
        if(proofFile&&fs.existsSync(proofFile))publicProof.outcome(proofFile,'FAILED',/^([A-Z][A-Z0-9_]+)/.exec(error.message)?.[1]);
        error.cleanupVerified=error.cleanupVerified===true||cleanupVerified===true||!!(diagnostic?.value.cleanupComplete&&error.transportExited);
        if(diagnostic){diagnostic.value.runnerCleanupComplete=error.cleanupVerified;}
        diagnostic?.finish('FAILED',/^([A-Z][A-Z0-9_]+)/.exec(error.message)?.[1]);
        throw error;
    } finally {
        // Only remove the exact files created by this invocation.
        for (const file of [input, output, schemaFile]) { if (fs.existsSync(file)) fs.unlinkSync(file); }
        fs.rmdirSync(directory);
    }
}
module.exports = { execute, invokeAgent, boundedTimeout };

#!/usr/bin/env node
'use strict';
const path = require('path');

const DEFAULT_URL = (process.env.STUDIO_URL || 'http://127.0.0.1:3700').replace(/\/+$/, '');

function parseArgs(argv) {
    const positional = [];
    const flags = {};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (!arg.startsWith('--')) {
            positional.push(arg);
            continue;
        }
        const eq = arg.indexOf('=');
        if (eq > 0) {
            flags[arg.slice(2, eq)] = arg.slice(eq + 1);
            continue;
        }
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next === undefined || next.startsWith('--')) {
            flags[key] = true;
        } else {
            flags[key] = next;
            i++;
        }
    }
    return { command: positional[0] || 'help', args: positional.slice(1), flags };
}

async function httpJson(baseUrl, route, body) {
    const res = await fetch(`${baseUrl}${route}`, body === undefined ? {} : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    if (!res.ok) {
        const err = new Error(data.error || `HTTP ${res.status}`);
        err.status = res.status;
        err.data = data;
        throw err;
    }
    return data;
}

const TERMINAL_STATUS = {
    planning: ['READY', 'APPROVED', 'FAILED', 'STOPPED', 'INTERRUPTED', 'INVALIDATED'],
    audit: ['COMPLETED', 'PARTIAL', 'FAILED', 'STOPPED', 'INTERRUPTED', 'INVALIDATED'],
    run: ['APPROVED', 'FAILED', 'STOPPED', 'INTERRUPTED', 'NEEDS_ATTENTION', 'REJECTED_MAX_ROUNDS']
};

async function waitForRecord(baseUrl, kind, id, { intervalMs = 1500, timeoutMs = 3600000, onTick = () => {} } = {}) {
    const routeMap = { planning: '/api/planning/', audit: '/api/audits/', run: '/api/runs/' };
    const terminal = TERMINAL_STATUS[kind];
    const start = Date.now();
    let lastSig = '';
    while (true) {
        const rec = await httpJson(baseUrl, `${routeMap[kind]}${encodeURIComponent(id)}`);
        const sig = `${rec.status}:${rec.phase || ''}:${rec.round || ''}`;
        if (sig !== lastSig) {
            lastSig = sig;
            onTick(rec);
        }
        if (terminal.includes(rec.status)) return rec;
        if (Date.now() - start >= timeoutMs) throw new Error(`CLI_WAIT_TIMEOUT: ${kind} ${id} still ${rec.status}`);
        await new Promise(r => setTimeout(r, intervalMs));
    }
}

function usage() {
    return [
        'Dual-Agent Studio CLI — 跨模型多 Agent 讨论 / 并发审核 / 无人值守闭环',
        '',
        '用法:',
        '  studio profiles [--url <baseUrl>] [--json]',
        '  studio discuss "<需求想法>" [--workspace <dir>] [--feature "<名称>"] [--profile <id>] [--no-synth] [--wait] [--json]',
        '  studio approve <discussionId> [--workspace <dir>] [--note "<备注>"] [--launch] [--profile <id>] [--verify "<cmd>"] [--no-test] [--wait] [--json]',
        '  studio review [--workspace <dir>] [--diff | --full | --scope "<范围>"] [--prompt "<重点>"] [--profile <id>] [--wait] [--json]',
        '  studio repair <auditId> [--severities CRITICAL,HIGH] [--profile <id>] [--verify "<cmd>"] [--no-test] [--wait] [--json]',
        '  studio loop "<任务描述>" [--workspace <dir>] [--feature "<名称>"] [--profile <id>] [--blocking CRITICAL,HIGH] [--verify "<cmd>"] [--no-test] [--wait] [--json]',
        '  studio status [id] [--kind run|audit|planning] [--workspace <dir>] [--json]',
        '  studio stop',
        '',
        '全局参数: --url <baseUrl>（覆盖 STUDIO_URL，默认 http://127.0.0.1:3700）'
    ].join('\n');
}

function summarizeRecord(kind, rec) {
    if (kind === 'planning') {
        return {
            id: rec.id,
            status: rec.status,
            phase: rec.phase,
            feature: rec.feature,
            synthesis: rec.synthesis || null,
            questions: rec.questions || [],
            planId: rec.planId || null,
            error: rec.error || ''
        };
    }
    if (kind === 'audit') {
        const findings = (rec.findings || []).map(f => ({
            id: f.id,
            severity: f.severity,
            category: f.category,
            file: f.file,
            lineRange: f.lineRange,
            problem: f.problem,
            sources: (f.sources || []).map(s => s.reviewerName || s.provider)
        }));
        return {
            id: rec.id,
            status: rec.status,
            scope: rec.scope,
            reviewers: (rec.reviewers || []).map(r => ({ name: r.name, provider: r.provider, model: r.model, status: r.status })),
            findingCount: findings.length,
            findings,
            error: rec.error || ''
        };
    }
    return {
        id: rec.id,
        status: rec.status,
        phase: rec.phase,
        round: rec.round,
        maxRounds: rec.maxRounds,
        testGate: rec.testGate ? { status: rec.testGate.status, skipped: !!rec.testGate.skipped } : null,
        openBugs: (rec.bugs || []).filter(b => b.status !== 'VERIFIED_CLOSED').map(b => ({ id: b.id, severity: b.severity, file: b.file, problem: b.problem })),
        summary: rec.lastReview?.summary || '',
        error: rec.error || ''
    };
}

async function runCli(argv, { baseUrl = DEFAULT_URL, stdout = s => process.stdout.write(s + '\n'), stderr = s => process.stderr.write(s + '\n') } = {}) {
    const { command, args, flags } = parseArgs(argv);
    const url = String(flags.url || baseUrl).replace(/\/+$/, '');
    const asJson = Boolean(flags.json);
    const ws = path.resolve(typeof flags.workspace === 'string' ? flags.workspace : process.cwd());
    const emit = (obj, humanText) => stdout(asJson ? JSON.stringify(obj, null, 2) : humanText);

    if (command === 'help' || command === '--help' || command === '-h') {
        stdout(usage());
        return { ok: true };
    }

    if (command === 'profiles') {
        const list = await httpJson(url, '/api/profiles');
        const lines = list.map(p => `${p.default ? '★' : ' '} ${p.id} — ${p.name} (Dev:${p.dev.provider}, Rev:${p.reviewer.provider}, 讨论:${p.planners.length}, 审核:${p.auditors.length})`);
        emit(list, lines.join('\n'));
        return list;
    }

    if (command === 'discuss') {
        const idea = args.join(' ').trim() || (typeof flags.idea === 'string' ? flags.idea.trim() : '');
        if (!idea) throw new Error('请提供需求想法，例如: studio discuss "给服务加缓存"');
        const res = await httpJson(url, '/api/planning', {
            workspaceRoot: ws,
            idea,
            feature: typeof flags.feature === 'string' ? flags.feature : idea.slice(0, 32),
            profileId: typeof flags.profile === 'string' ? flags.profile : 'default',
            ...(flags['no-synth'] === true ? { synthesize: false } : {})
        });
        if (!flags.wait) {
            emit(res, `💬 多模型讨论已启动: ${res.discussionId}\n查看状态: studio status ${res.discussionId} --kind planning`);
            return res;
        }
        const finalRec = await waitForRecord(url, 'planning', res.discussionId, {
            onTick: r => !asJson && stderr(`[planning] ${r.status} · ${r.phase}`)
        });
        const summary = summarizeRecord('planning', finalRec);
        const text = [
            `💬 讨论结束: ${summary.id} (${summary.status})`,
            summary.synthesis ? `\n✨ 推荐结论:\n${summary.synthesis.recommendedSummary}\n\n📋 推荐方案:\n${summary.synthesis.unifiedPlan}` : '',
            summary.questions.length ? `\n❓ 待拍板问题:\n${summary.questions.map(q => `- ${q.id}: ${q.question}`).join('\n')}` : '\n✅ 无阻塞业务问题，可直接执行: studio approve ' + summary.id + ' --launch'
        ].filter(Boolean).join('\n');
        emit(summary, text);
        return summary;
    }

    if (command === 'approve') {
        const id = args[0];
        if (!id) throw new Error('请提供讨论 ID，例如: studio approve <discussionId> --launch');
        const res = await httpJson(url, `/api/planning/${encodeURIComponent(id)}/quick-approve`, {
            workspaceRoot: typeof flags.workspace === 'string' ? ws : undefined,
            note: typeof flags.note === 'string' ? flags.note : '',
            autoLaunch: Boolean(flags.launch),
            profileId: typeof flags.profile === 'string' ? flags.profile : 'default',
            ...(typeof flags.verify === 'string' ? { verifyCommand: flags.verify } : {}),
            ...(flags['no-test'] === true ? { allowNoTestGate: true } : {})
        });
        if (res.launchError) {
            emit(res, `✅ 方案已锁定 (${res.plan.id})，但自动启动闭环失败: ${res.launchError}`);
            return res;
        }
        if (flags.launch && flags.wait && res.runId) {
            const finalRun = await waitForRecord(url, 'run', res.runId, {
                onTick: r => !asJson && stderr(`[run] R${r.round}/${r.maxRounds} ${r.status} · ${r.phase}`)
            });
            const summary = summarizeRecord('run', finalRun);
            emit({ planId: res.plan.id, run: summary }, `🚀 闭环完成: ${summary.id} (${summary.status})\n${summary.summary || summary.error}`);
            return { planId: res.plan.id, run: summary };
        }
        emit(res, res.runId
            ? `✅ 方案已锁定 (${res.plan.id})，无人值守闭环已启动: ${res.runId}`
            : `✅ 方案已锁定: ${res.plan.id}`);
        return res;
    }

    if (command === 'review') {
        const scopeMode = flags.full ? 'full' : (typeof flags.scope === 'string' ? 'custom' : 'git-diff');
        const body = {
            workspaceRoot: ws,
            profileId: typeof flags.profile === 'string' ? flags.profile : 'default',
            scopeMode: scopeMode === 'git-diff' ? 'git-diff' : 'full',
            ...(typeof flags.scope === 'string' ? { scope: flags.scope } : {}),
            ...(typeof flags.prompt === 'string' ? { commonPrompt: flags.prompt } : {}),
            feature: scopeMode === 'git-diff' ? 'Git 改动多模型并发审' : '多模型并发审核'
        };
        const res = await httpJson(url, '/api/audits', body);
        if (!flags.wait) {
            emit(res, `👥 多模型并发审核已启动: ${res.auditId}\n查看状态: studio status ${res.auditId} --kind audit`);
            return res;
        }
        const finalAudit = await waitForRecord(url, 'audit', res.auditId, {
            onTick: r => !asJson && stderr(`[audit] ${r.status} (${(r.reviewers || []).filter(x => x.status === 'COMPLETED').length}/${(r.reviewers || []).length})`)
        });
        const summary = summarizeRecord('audit', finalAudit);
        const lines = [
            `👥 并发审核完成: ${summary.id} (${summary.status}) · 共 ${summary.findingCount} 项发现`,
            ...summary.findings.map(f => `  [${f.severity}][${f.category}] ${f.file}${f.lineRange ? ':' + f.lineRange : ''} — ${f.problem}`),
            summary.findingCount ? `\n一键修复高危问题: studio repair ${summary.id} --wait` : ''
        ].filter(Boolean);
        emit(summary, lines.join('\n'));
        return summary;
    }

    if (command === 'repair') {
        const id = args[0];
        if (!id) throw new Error('请提供审核 ID，例如: studio repair <auditId>');
        const severities = typeof flags.severities === 'string'
            ? flags.severities.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
            : ['CRITICAL', 'HIGH'];
        const res = await httpJson(url, `/api/audits/${encodeURIComponent(id)}/quick-repair`, {
            severities,
            profileId: typeof flags.profile === 'string' ? flags.profile : 'default',
            blockingSeverities: severities,
            ...(flags['no-test'] === true ? { allowNoTestGate: true } : {}),
            ...(typeof flags.verify === 'string' ? { verifyCommand: flags.verify } : {})
        });
        if (!flags.wait) {
            emit(res, `🔧 已将 ${res.findingCount} 项发现送入自动修复闭环: ${res.runId}`);
            return res;
        }
        const finalRun = await waitForRecord(url, 'run', res.runId, {
            onTick: r => !asJson && stderr(`[repair] R${r.round}/${r.maxRounds} ${r.status} · ${r.phase}`)
        });
        const summary = summarizeRecord('run', finalRun);
        emit(summary, `🏆 修复闭环结束: ${summary.id} (${summary.status})\n${summary.summary || summary.error}`);
        return summary;
    }

    if (command === 'loop') {
        const taskPrompt = args.join(' ').trim() || (typeof flags.task === 'string' ? flags.task.trim() : '');
        if (!taskPrompt) throw new Error('请提供开发任务描述，例如: studio loop "修复登录超时处理"');
        const blockingSeverities = typeof flags.blocking === 'string'
            ? (flags.blocking.toUpperCase() === 'ALL' ? null : flags.blocking.split(',').map(s => s.trim().toUpperCase()).filter(Boolean))
            : undefined;
        const res = await httpJson(url, '/api/runs', {
            workspaceRoot: ws,
            taskPrompt,
            feature: typeof flags.feature === 'string' ? flags.feature : taskPrompt.slice(0, 32),
            mode: 'direct',
            profileId: typeof flags.profile === 'string' ? flags.profile : 'default',
            ...(blockingSeverities !== undefined ? { blockingSeverities } : {}),
            ...(typeof flags.verify === 'string' ? { verifyCommand: flags.verify } : {}),
            ...(flags['no-test'] === true ? { allowNoTestGate: true } : {})
        });
        if (!flags.wait) {
            emit(res, `🚀 无人值守闭环已启动: ${res.runId}\n查看状态: studio status ${res.runId} --kind run`);
            return res;
        }
        const finalRun = await waitForRecord(url, 'run', res.runId, {
            onTick: r => !asJson && stderr(`[run] R${r.round}/${r.maxRounds} ${r.status} · ${r.phase}`)
        });
        const summary = summarizeRecord('run', finalRun);
        emit(summary, `🚀 闭环结束: ${summary.id} (${summary.status}) · R${summary.round}/${summary.maxRounds}\n${summary.summary || summary.error}`);
        return summary;
    }

    if (command === 'status') {
        const id = args[0];
        if (id) {
            const kind = typeof flags.kind === 'string' ? flags.kind : 'run';
            const routeMap = { planning: '/api/planning/', audit: '/api/audits/', run: '/api/runs/' };
            if (!routeMap[kind]) throw new Error(`未知类型: ${kind}（可选 run|audit|planning）`);
            const rec = await httpJson(url, `${routeMap[kind]}${encodeURIComponent(id)}`);
            const summary = summarizeRecord(kind, rec);
            emit(summary, `[${kind}] ${summary.id} · ${summary.status}${summary.phase ? ' · ' + summary.phase : ''}${summary.error ? '\n错误: ' + summary.error : ''}`);
            return summary;
        }
        const st = await httpJson(url, '/api/status?workspace=' + encodeURIComponent(ws));
        emit(st, `Studio 状态: ${st.isRunning ? '运行中' : '空闲'} · Run=${st.activeRunId || '-'} · Audit=${st.activeAuditId || '-'} · Planning=${st.activePlanningId || '-'}`);
        return st;
    }

    if (command === 'stop') {
        const res = await httpJson(url, '/api/stop', {});
        emit(res, `⏹ ${res.message || '已发送停止指令'}`);
        return res;
    }

    throw new Error(`未知命令: ${command}\n\n${usage()}`);
}

if (require.main === module) {
    runCli(process.argv.slice(2)).catch(err => {
        process.stderr.write(`❌ ${err.message}\n`);
        process.exit(1);
    });
}

module.exports = { parseArgs, runCli, summarizeRecord, waitForRecord };

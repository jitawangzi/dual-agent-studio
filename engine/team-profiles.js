'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { atomicJson } = require('./run-store');
const { isAgyProvider } = require('./agy-providers');

const VALID_SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const SUPPORTED_PROVIDERS = ['claude', 'copilot', 'codex', 'antigravity', 'agy1', 'aider', 'pi', 'cursor', 'mock'];

const BUILTIN_PROFILES = [
    {
        id: 'heterogeneous-default',
        name: '跨模型标准闭环（推荐）',
        description: 'Claude 编码 + Codex 独立复核；多模型讨论自动收敛；3 模型并发审高危缺陷一键自愈。',
        builtin: true,
        default: true,
        dev: { provider: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'high' },
        reviewer: { provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'high' },
        planners: [
            {
                name: '架构与实现',
                provider: 'codex',
                model: 'gpt-6.1-sol',
                reasoningEffort: 'high',
                prompt: '先核对真实源码与约束，提出改动边界清晰、性价比高的技术方案。',
                scope: ''
            },
            {
                name: '质量与边界',
                provider: 'claude',
                model: 'claude-sonnet-5-5',
                reasoningEffort: 'high',
                prompt: '重点挑出边界异常、并发/状态风险、回归影响和可落地的验收条件，避免过度设计。',
                scope: ''
            }
        ],
        auditors: [
            {
                name: '缺陷与边界审',
                provider: 'codex',
                model: 'gpt-6.1-sol',
                reasoningEffort: 'high',
                prompt: '聚焦逻辑 Bug、空值/越界、异步竞态和错误吞没，只报告有代码实证的问题。',
                scope: '',
                checklist: []
            },
            {
                name: '架构与回归审',
                provider: 'claude',
                model: 'claude-sonnet-5-5',
                reasoningEffort: 'high',
                prompt: '聚焦接口契约兼容性、跨文件耦合、状态一致性与遗漏的回归路径。',
                scope: '',
                checklist: []
            },
            {
                name: '安全与健壮性审',
                provider: 'copilot',
                model: 'gpt-6.1-sol',
                reasoningEffort: 'high',
                prompt: '聚焦输入校验、资源泄漏、权限/路径安全与异常恢复路径。',
                scope: '',
                checklist: []
            }
        ],
        loopDefaults: {
            maxRounds: 5,
            cleanRoundsRequired: 1,
            maxSelfHealAttempts: 3,
            maxNoProgressRounds: 3,
            timeoutSeconds: 1200,
            blockingSeverities: ['CRITICAL', 'HIGH'],
            allowNoTestGate: false,
            reviewMode: 'segmented',
            synthesizeDiscussion: true,
            auditConcurrency: 3
        }
    },
    {
        id: 'strict-multi-review',
        name: '深度严格闭环（含 AGY 整包审核）',
        description: '3 模型深度讨论 + Antigravity 整包变更审核；阻断 CRITICAL/HIGH/MEDIUM，适合核心发布前把关。',
        builtin: true,
        default: false,
        dev: { provider: 'claude', model: 'claude-opus-5-5', reasoningEffort: 'high' },
        reviewer: { provider: 'antigravity', model: 'gemini-3.8-flash-high', reasoningEffort: 'high' },
        planners: [
            {
                name: '架构主案',
                provider: 'codex',
                model: 'gpt-6.1-sol',
                reasoningEffort: 'high',
                prompt: '基于源码给出最小侵入与可扩展性平衡的实施方案。',
                scope: ''
            },
            {
                name: '严审与反方',
                provider: 'claude',
                model: 'claude-opus-5-5',
                reasoningEffort: 'high',
                prompt: '专门挑刺：挖掘隐藏假设、兼容性破坏点与边界死角。',
                scope: ''
            },
            {
                name: '全局上下文视角',
                provider: 'antigravity',
                model: 'gemini-3.8-flash-medium',
                reasoningEffort: 'medium',
                prompt: '跨模块核对依赖与配置一致性，补齐端到端验证方式。',
                scope: ''
            }
        ],
        auditors: [
            {
                name: '核心逻辑严审',
                provider: 'codex',
                model: 'gpt-6.1-sol',
                reasoningEffort: 'high',
                prompt: '深入审查核心算法、状态机转换与错误恢复。',
                scope: '',
                checklist: []
            },
            {
                name: '契约与安全严审',
                provider: 'claude',
                model: 'claude-opus-5-5',
                reasoningEffort: 'high',
                prompt: '审查接口契约、并发安全、注入/路径穿越与数据一致性。',
                scope: '',
                checklist: []
            },
            {
                name: '回归与测试覆盖审',
                provider: 'copilot',
                model: 'gpt-6.1-sol',
                reasoningEffort: 'high',
                prompt: '审查变更对现有流程的回归影响与测试盲区。',
                scope: '',
                checklist: []
            }
        ],
        loopDefaults: {
            maxRounds: 6,
            cleanRoundsRequired: 1,
            maxSelfHealAttempts: 3,
            maxNoProgressRounds: 3,
            timeoutSeconds: 1200,
            blockingSeverities: ['CRITICAL', 'HIGH', 'MEDIUM'],
            allowNoTestGate: false,
            reviewMode: 'whole-workspace-change',
            synthesizeDiscussion: true,
            auditConcurrency: 3
        }
    },
    {
        id: 'fast-autopilot',
        name: '轻量快速闭环',
        description: '中档推理速度优先；仅阻断高危缺陷；允许无测试命令仓库直接跑审核-修复闭环。',
        builtin: true,
        default: false,
        dev: { provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'medium' },
        reviewer: { provider: 'claude', model: 'claude-sonnet-5-5', reasoningEffort: 'medium' },
        planners: [
            {
                name: '快速方案',
                provider: 'codex',
                model: 'gpt-6.1-sol',
                reasoningEffort: 'medium',
                prompt: '给出直接可落地的最小改动方案。',
                scope: ''
            },
            {
                name: '风险复核',
                provider: 'claude',
                model: 'claude-sonnet-5-5',
                reasoningEffort: 'medium',
                prompt: '快速核对遗漏点和核心验收条件。',
                scope: ''
            }
        ],
        auditors: [
            {
                name: '高危缺陷速审',
                provider: 'codex',
                model: 'gpt-6.1-sol',
                reasoningEffort: 'medium',
                prompt: '快速扫描致命与高危 Bug，忽略风格吹毛求疵。',
                scope: '',
                checklist: []
            },
            {
                name: '交叉复核',
                provider: 'claude',
                model: 'claude-sonnet-5-5',
                reasoningEffort: 'medium',
                prompt: '独立交叉复核核心改动，关注隐性回归。',
                scope: '',
                checklist: []
            }
        ],
        loopDefaults: {
            maxRounds: 4,
            cleanRoundsRequired: 1,
            maxSelfHealAttempts: 2,
            maxNoProgressRounds: 2,
            timeoutSeconds: 900,
            blockingSeverities: ['CRITICAL', 'HIGH'],
            allowNoTestGate: true,
            reviewMode: 'segmented',
            synthesizeDiscussion: true,
            auditConcurrency: 2
        }
    },
    {
        id: 'mock-demo',
        name: 'Mock 本地流程验证（零额度）',
        description: '全部角色使用 Mock 仿真引擎，不消耗任何模型额度，用于快速体验与验证闭环。',
        builtin: true,
        default: false,
        dev: { provider: 'mock', model: '', reasoningEffort: '' },
        reviewer: { provider: 'mock', model: '', reasoningEffort: '' },
        planners: [
            { name: 'Mock 架构师', provider: 'mock', model: '', reasoningEffort: '', prompt: 'Mock 方案提案', scope: '' },
            { name: 'Mock 质量官', provider: 'mock', model: '', reasoningEffort: '', prompt: 'Mock 边界质询', scope: '' }
        ],
        auditors: [
            { name: 'Mock 审核员 A', provider: 'mock', model: '', reasoningEffort: '', prompt: 'Mock 缺陷审查', scope: '', checklist: [] },
            { name: 'Mock 审核员 B', provider: 'mock', model: '', reasoningEffort: '', prompt: 'Mock 架构审查', scope: '', checklist: [] }
        ],
        loopDefaults: {
            maxRounds: 3,
            cleanRoundsRequired: 1,
            maxSelfHealAttempts: 2,
            maxNoProgressRounds: 2,
            timeoutSeconds: 120,
            blockingSeverities: ['CRITICAL', 'HIGH'],
            allowNoTestGate: true,
            reviewMode: 'segmented',
            synthesizeDiscussion: true,
            auditConcurrency: 2
        }
    }
];

function clone(value) {
    return JSON.parse(JSON.stringify(value));
}

function sanitizeAgent(agent, fallbackProvider = 'claude') {
    if (!agent || typeof agent !== 'object') throw new Error('INVALID_PROFILE_AGENT');
    const provider = String(agent.provider || fallbackProvider).trim();
    if (!SUPPORTED_PROVIDERS.includes(provider)) throw new Error(`UNSUPPORTED_PROFILE_PROVIDER: ${provider}`);
    return {
        ...(agent.name !== undefined ? { name: String(agent.name || '').trim() } : {}),
        provider,
        model: String(agent.model || '').trim(),
        reasoningEffort: String(agent.reasoningEffort || '').trim(),
        ...(agent.prompt !== undefined ? { prompt: String(agent.prompt || '').trim() } : {}),
        ...(agent.scope !== undefined ? { scope: String(agent.scope || '').trim() } : {}),
        ...(Array.isArray(agent.checklist) ? { checklist: agent.checklist.map(s => String(s || '').trim()).filter(Boolean) } : {})
    };
}

function sanitizeBlockingSeverities(list) {
    if (list === null || list === undefined) return null;
    if (!Array.isArray(list) || !list.length) throw new Error('INVALID_BLOCKING_SEVERITIES');
    const cleaned = [...new Set(list.map(s => String(s || '').trim().toUpperCase()))];
    if (cleaned.some(s => !VALID_SEVERITIES.includes(s))) throw new Error('INVALID_BLOCKING_SEVERITIES');
    return cleaned;
}

function sanitizeAcceptedReviewLimitations(list) {
    if (list === undefined || list === null) return [];
    const { ENVIRONMENT_LIMITATIONS } = require('./whole-change-review');
    if (!Array.isArray(list) || list.some(s => typeof s !== 'string' || !ENVIRONMENT_LIMITATIONS.includes(s))) {
        throw new Error('INVALID_ACCEPTED_REVIEW_LIMITATIONS');
    }
    return [...new Set(list)];
}

function normalizeProfile(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('INVALID_PROFILE');
    const name = String(input.name || '').trim();
    if (!name || name.length > 80) throw new Error('INVALID_PROFILE_NAME');
    const rawId = String(input.id || '').trim();
    const id = rawId
        ? rawId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64)
        : `custom-${crypto.randomUUID().slice(0, 8)}`;
    if (!id) throw new Error('INVALID_PROFILE_ID');

    const dev = sanitizeAgent(input.dev || { provider: 'claude' }, 'claude');
    const reviewer = sanitizeAgent(input.reviewer || { provider: 'codex' }, 'codex');

    const plannersInput = Array.isArray(input.planners) && input.planners.length >= 2
        ? input.planners.slice(0, 6)
        : BUILTIN_PROFILES[0].planners;
    const planners = plannersInput.map((m, i) => ({
        name: String(m?.name || `讨论员 ${i + 1}`).trim(),
        ...sanitizeAgent(m || { provider: i % 2 === 0 ? 'codex' : 'claude' }),
        prompt: String(m?.prompt || '').trim(),
        scope: String(m?.scope || '').trim()
    }));

    const auditorsInput = Array.isArray(input.auditors) && input.auditors.length >= 1
        ? input.auditors.slice(0, 8)
        : BUILTIN_PROFILES[0].auditors;
    const auditors = auditorsInput.map((m, i) => ({
        name: String(m?.name || `审核员 ${i + 1}`).trim(),
        ...sanitizeAgent(m || { provider: 'codex' }),
        prompt: String(m?.prompt || '').trim(),
        scope: String(m?.scope || '').trim(),
        checklist: Array.isArray(m?.checklist) ? m.checklist.map(s => String(s || '').trim()).filter(Boolean) : []
    }));

    const ld = input.loopDefaults || {};
    const clamp = (val, fallback, min, max) => {
        const n = val === undefined || val === null || val === '' ? fallback : Number(val);
        if (!Number.isInteger(n) || n < min || n > max) return fallback;
        return n;
    };
    const reviewMode = ['segmented', 'whole-workspace-change'].includes(ld.reviewMode)
        ? ld.reviewMode
        : (isAgyProvider(reviewer.provider) && reviewer.model && reviewer.reasoningEffort ? 'whole-workspace-change' : 'segmented');

    return {
        id,
        name,
        description: String(input.description || '').trim().slice(0, 300),
        builtin: false,
        default: input.default === true,
        dev,
        reviewer,
        planners,
        auditors,
        loopDefaults: {
            maxRounds: clamp(ld.maxRounds, 5, 1, 50),
            cleanRoundsRequired: clamp(ld.cleanRoundsRequired, 1, 1, 5),
            maxSelfHealAttempts: clamp(ld.maxSelfHealAttempts, 3, 1, 10),
            maxNoProgressRounds: clamp(ld.maxNoProgressRounds, 3, 1, 10),
            timeoutSeconds: clamp(ld.timeoutSeconds, 1200, 1, 7200),
            blockingSeverities: ld.blockingSeverities === undefined
                ? ['CRITICAL', 'HIGH']
                : sanitizeBlockingSeverities(ld.blockingSeverities),
            allowNoTestGate: ld.allowNoTestGate === true,
            reviewMode,
            acceptedReviewLimitations: sanitizeAcceptedReviewLimitations(ld.acceptedReviewLimitations),
            synthesizeDiscussion: ld.synthesizeDiscussion !== false,
            auditConcurrency: clamp(ld.auditConcurrency, Math.min(3, auditors.length), 1, 4)
        },
        updatedAt: new Date().toISOString()
    };
}

function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isPidAliveSync(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err.code === 'EPERM';
    }
}

class TeamProfiles {
    constructor(storeRoot) {
        this.file = path.join(storeRoot, 'team-profiles.json');
        this.lockFile = `${this.file}.lock`;
    }
    readCustomRaw({ strict = false } = {}) {
        if (!fs.existsSync(this.file)) return { profiles: [], defaultProfileId: null };
        let lastErr = null;
        for (let attempt = 0; attempt < 4; attempt++) {
            try {
                const raw = fs.readFileSync(this.file, 'utf8');
                const parsed = JSON.parse(raw);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    throw new Error('INVALID_PROFILES_STORAGE');
                }
                return {
                    profiles: Array.isArray(parsed.profiles) ? parsed.profiles : [],
                    defaultProfileId: typeof parsed.defaultProfileId === 'string' ? parsed.defaultProfileId : null
                };
            } catch (err) {
                lastErr = err;
                if (['EPERM', 'EACCES', 'EBUSY'].includes(err.code) && attempt < 3) {
                    sleepSync(25 * (2 ** attempt));
                    continue;
                }
                break;
            }
        }
        if (strict) {
            throw new Error(`PROFILES_READ_FAILED: ${lastErr?.message || 'unknown error'}`);
        }
        return { profiles: [], defaultProfileId: null };
    }
    readCustom() {
        return this.readCustomRaw({ strict: false });
    }
    readCustomStrict() {
        return this.readCustomRaw({ strict: true });
    }
    withWriteLock(fn) {
        fs.mkdirSync(path.dirname(this.lockFile), { recursive: true });
        const token = crypto.randomUUID();
        let acquired = false;
        for (let attempt = 0; attempt < 80; attempt++) {
            try {
                fs.writeFileSync(this.lockFile, JSON.stringify({ pid: process.pid, token, time: Date.now() }), { flag: 'wx', encoding: 'utf8' });
                acquired = true;
                break;
            } catch (err) {
                if (err.code !== 'EEXIST') {
                    if (['EPERM', 'EACCES', 'EBUSY'].includes(err.code) && attempt < 79) {
                        sleepSync(25);
                        continue;
                    }
                    throw err;
                }
                try {
                    const data = JSON.parse(fs.readFileSync(this.lockFile, 'utf8'));
                    const stale = !data || !data.pid || !isPidAliveSync(data.pid) || (Date.now() - (data.time || 0) > 5000);
                    if (stale) {
                        try { fs.unlinkSync(this.lockFile); } catch {}
                        continue;
                    }
                } catch {
                    try {
                        const st = fs.statSync(this.lockFile);
                        if (Date.now() - st.mtimeMs > 5000) {
                            try { fs.unlinkSync(this.lockFile); } catch {}
                            continue;
                        }
                    } catch {}
                }
                sleepSync(40);
            }
        }
        if (!acquired) throw new Error('PROFILES_LOCK_TIMEOUT');
        try {
            return fn();
        } finally {
            try {
                if (fs.existsSync(this.lockFile)) {
                    const data = JSON.parse(fs.readFileSync(this.lockFile, 'utf8'));
                    if (data && data.token === token) fs.unlinkSync(this.lockFile);
                }
            } catch {}
        }
    }
    writeCustom(data) {
        atomicJson(this.file, data);
    }
    list() {
        const custom = this.readCustom();
        const customIds = new Set(custom.profiles.map(p => p.id));
        const combined = [
            ...BUILTIN_PROFILES.filter(p => !customIds.has(p.id)).map(clone),
            ...custom.profiles.map(p => ({ ...clone(p), builtin: false }))
        ];
        const defaultId = custom.defaultProfileId && combined.some(p => p.id === custom.defaultProfileId)
            ? custom.defaultProfileId
            : 'heterogeneous-default';
        return combined.map(p => ({ ...p, default: p.id === defaultId }));
    }
    get(id) {
        const all = this.list();
        if (id && id !== 'default') {
            const match = all.find(p => p.id === id);
            if (!match) throw new Error(`PROFILE_NOT_FOUND: ${id}`);
            return match;
        }
        return all.find(p => p.default) || all[0];
    }
    save(input) {
        const normalized = normalizeProfile(input);
        return this.withWriteLock(() => {
            const state = this.readCustomStrict();
            const idx = state.profiles.findIndex(p => p.id === normalized.id);
            if (idx >= 0) state.profiles[idx] = normalized;
            else state.profiles.push(normalized);
            if (normalized.default) state.defaultProfileId = normalized.id;
            else if (state.defaultProfileId === normalized.id) state.defaultProfileId = null;
            this.writeCustom(state);
            return this.get(normalized.id);
        });
    }
    setDefault(id) {
        return this.withWriteLock(() => {
            const state = this.readCustomStrict();
            const customIds = new Set(state.profiles.map(p => p.id));
            const exists = customIds.has(id) || BUILTIN_PROFILES.some(p => p.id === id) || !id || id === 'default';
            if (!exists) throw new Error(`PROFILE_NOT_FOUND: ${id}`);
            const resolvedId = (!id || id === 'default')
                ? (state.defaultProfileId || 'heterogeneous-default')
                : id;
            state.defaultProfileId = resolvedId;
            this.writeCustom(state);
            return this.get(resolvedId);
        });
    }
    remove(id) {
        if (!id) throw new Error('INVALID_PROFILE_ID');
        return this.withWriteLock(() => {
            const state = this.readCustomStrict();
            const idx = state.profiles.findIndex(p => p.id === id);
            if (idx < 0) {
                if (BUILTIN_PROFILES.some(p => p.id === id)) throw new Error('CANNOT_DELETE_BUILTIN_PROFILE');
                throw new Error(`PROFILE_NOT_FOUND: ${id}`);
            }
            state.profiles.splice(idx, 1);
            if (state.defaultProfileId === id) state.defaultProfileId = null;
            this.writeCustom(state);
            return { ok: true, deletedId: id };
        });
    }
    resolveRunConfig(profileId, overrides = {}) {
        const profile = this.get(profileId);
        const ld = profile.loopDefaults || {};
        const merged = {
            devProvider: profile.dev.provider,
            devModel: profile.dev.model,
            devReasoningEffort: profile.dev.reasoningEffort,
            reviewProvider: profile.reviewer.provider,
            reviewModel: profile.reviewer.model,
            reviewReasoningEffort: profile.reviewer.reasoningEffort,
            maxRounds: ld.maxRounds,
            cleanRoundsRequired: ld.cleanRoundsRequired,
            maxSelfHealAttempts: ld.maxSelfHealAttempts,
            maxNoProgressRounds: ld.maxNoProgressRounds,
            timeoutSeconds: ld.timeoutSeconds,
            blockingSeverities: ld.blockingSeverities,
            allowNoTestGate: ld.allowNoTestGate,
            reviewMode: ld.reviewMode,
            ...(Array.isArray(ld.acceptedReviewLimitations) ? { acceptedReviewLimitations: ld.acceptedReviewLimitations } : {}),
            ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined))
        };
        // Avoid whole-workspace-change hard failure if reviewer was overridden to a non-antigravity provider
        if (merged.reviewMode === 'whole-workspace-change' && overrides.reviewMode === undefined && !isAgyProvider(merged.reviewProvider)) {
            merged.reviewMode = 'segmented';
        }
        return { profile, config: merged };
    }
    resolvePlanningConfig(profileId, overrides = {}) {
        const profile = this.get(profileId);
        const ld = profile.loopDefaults || {};
        const config = {
            members: clone(profile.planners),
            timeoutSeconds: ld.timeoutSeconds || 1200,
            synthesize: ld.synthesizeDiscussion !== false,
            ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined))
        };
        return { profile, config };
    }
    resolveAuditConfig(profileId, overrides = {}) {
        const profile = this.get(profileId);
        const ld = profile.loopDefaults || {};
        const config = {
            reviewers: clone(profile.auditors),
            concurrency: ld.auditConcurrency || Math.min(3, profile.auditors.length),
            timeoutSeconds: ld.timeoutSeconds || 1200,
            commonPrompt: '检查程序缺陷与实现方式是否合理。提供具体代码证据，区分确认缺陷、条件性风险、优化建议和待确认业务问题。',
            ...Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined))
        };
        return { profile, config };
    }
}

module.exports = { TeamProfiles, BUILTIN_PROFILES, VALID_SEVERITIES, sanitizeBlockingSeverities, sanitizeAcceptedReviewLimitations };

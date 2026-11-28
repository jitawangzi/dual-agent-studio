#!/usr/bin/env node
'use strict';
const path = require('path');
const pkg = require('../package.json');
const { summarizeRecord, waitForRecord } = require('./studio-cli');

const DEFAULT_URL = (process.env.STUDIO_URL || 'http://127.0.0.1:3700').replace(/\/+$/, '');
const SERVER_INFO = { name: 'dual-agent-studio', version: pkg.version || '2.14.0' };
const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
    {
        name: 'studio_list_profiles',
        description: 'List available cross-model Team Profiles configured in Dual-Agent Studio (dev, reviewer, discussion planners, parallel auditors, severity gates).',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    },
    {
        name: 'studio_discuss',
        description: 'Start a read-only multi-agent heterogeneous design discussion (investigate -> propose -> challenge -> synthesize 1 recommendation + blocking questions).',
        inputSchema: {
            type: 'object',
            required: ['workspaceRoot', 'idea'],
            properties: {
                workspaceRoot: { type: 'string', description: 'Absolute path to target repository root.' },
                idea: { type: 'string', description: 'Requirement, design question, or rough idea to discuss.' },
                profileId: { type: 'string', description: 'Team profile ID (defaults to default profile).' },
                feature: { type: 'string', description: 'Short feature name.' },
                wait: { type: 'boolean', description: 'Wait until discussion reaches READY or terminal state (default false).' }
            }
        }
    },
    {
        name: 'studio_approve_plan',
        description: 'One-step approve a READY multi-agent discussion plan, optionally launching the unattended implement->test->review->fix loop immediately.',
        inputSchema: {
            type: 'object',
            required: ['discussionId'],
            properties: {
                discussionId: { type: 'string' },
                note: { type: 'string', description: 'Optional human decision note or preference.' },
                adoptProposalIds: { type: 'array', items: { type: 'string' } },
                answers: { type: 'object', description: 'Map of questionId -> answer string.' },
                autoLaunch: { type: 'boolean', description: 'If true, immediately start the unattended execution loop.' },
                verifyCommand: { type: 'string', description: 'Optional test gate command override when autoLaunch=true.' },
                allowNoTestGate: { type: 'boolean', description: 'Optional no-test-gate flag when autoLaunch=true.' },
                wait: { type: 'boolean', description: 'Wait for launched run to reach terminal state when autoLaunch=true.' },
                profileId: { type: 'string' }
            }
        }
    },
    {
        name: 'studio_parallel_review',
        description: 'Run multiple heterogeneous read-only reviewer agents in parallel to catch blind spots. Defaults to reviewing current Git working-tree changes.',
        inputSchema: {
            type: 'object',
            required: ['workspaceRoot'],
            properties: {
                workspaceRoot: { type: 'string', description: 'Absolute path to target repository root.' },
                scopeMode: { type: 'string', enum: ['git-diff', 'full'], description: 'Default "git-diff" scopes to changed files.' },
                scope: { type: 'string', description: 'Optional explicit custom scope.' },
                focusPrompt: { type: 'string', description: 'Optional review focus instructions.' },
                profileId: { type: 'string' },
                wait: { type: 'boolean', description: 'Wait until parallel review completes (default false).' }
            }
        }
    },
    {
        name: 'studio_quick_repair',
        description: 'Send selected high/medium severity findings from a parallel review straight into an unattended fix -> test -> re-review closed loop.',
        inputSchema: {
            type: 'object',
            required: ['auditId'],
            properties: {
                auditId: { type: 'string' },
                severities: { type: 'array', items: { type: 'string', enum: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] }, description: 'Defaults to ["CRITICAL","HIGH"].' },
                findingIds: { type: 'array', items: { type: 'string' }, description: 'Optional explicit finding IDs.' },
                profileId: { type: 'string' },
                allowNoTestGate: { type: 'boolean' },
                verifyCommand: { type: 'string' },
                wait: { type: 'boolean' }
            }
        }
    },
    {
        name: 'studio_start_loop',
        description: 'Start an unattended Implement -> Test Gate -> Independent Review -> Fix -> Re-Review closed loop.',
        inputSchema: {
            type: 'object',
            required: ['workspaceRoot', 'taskPrompt'],
            properties: {
                workspaceRoot: { type: 'string' },
                taskPrompt: { type: 'string' },
                profileId: { type: 'string' },
                feature: { type: 'string' },
                blockingSeverities: { type: 'array', items: { type: 'string', enum: ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] }, description: 'Only issues with these severities block APPROVED (e.g. ["CRITICAL","HIGH"]).' },
                verifyCommand: { type: 'string' },
                allowNoTestGate: { type: 'boolean' },
                wait: { type: 'boolean' }
            }
        }
    },
    {
        name: 'studio_get_status',
        description: 'Get live Studio status or inspect a specific run, audit, or planning discussion summary.',
        inputSchema: {
            type: 'object',
            properties: {
                kind: { type: 'string', enum: ['run', 'audit', 'planning', 'global'] },
                id: { type: 'string' },
                workspaceRoot: { type: 'string' }
            }
        }
    },
    {
        name: 'studio_stop',
        description: 'Stop any active Dual-Agent Studio workflow or review process.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false }
    }
];

async function apiJson(baseUrl, route, body) {
    const res = await fetch(`${baseUrl}${route}`, body === undefined ? {} : {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
}

async function callTool(name, args = {}, { baseUrl = DEFAULT_URL } = {}) {
    const profileId = args.profileId || 'default';
    if (name === 'studio_list_profiles') {
        return apiJson(baseUrl, '/api/profiles');
    }
    if (name === 'studio_discuss') {
        const res = await apiJson(baseUrl, '/api/planning', {
            workspaceRoot: path.resolve(args.workspaceRoot),
            idea: args.idea,
            feature: args.feature || String(args.idea || '').slice(0, 32),
            profileId,
            ...(args.synthesize !== undefined ? { synthesize: Boolean(args.synthesize) } : {})
        });
        if (!args.wait) return res;
        return summarizeRecord('planning', await waitForRecord(baseUrl, 'planning', res.discussionId));
    }
    if (name === 'studio_approve_plan') {
        const res = await apiJson(baseUrl, `/api/planning/${encodeURIComponent(args.discussionId)}/quick-approve`, {
            note: args.note || '',
            adoptProposalIds: args.adoptProposalIds,
            answers: args.answers,
            autoLaunch: args.autoLaunch === true,
            ...(args.verifyCommand !== undefined ? { verifyCommand: args.verifyCommand } : {}),
            ...(args.allowNoTestGate !== undefined ? { allowNoTestGate: args.allowNoTestGate } : {}),
            profileId
        });
        if (args.autoLaunch === true && args.wait === true && res.runId) {
            return { planId: res.plan?.id, run: summarizeRecord('run', await waitForRecord(baseUrl, 'run', res.runId)) };
        }
        return res;
    }
    if (name === 'studio_parallel_review') {
        const res = await apiJson(baseUrl, '/api/audits', {
            workspaceRoot: path.resolve(args.workspaceRoot),
            profileId,
            scopeMode: args.scope ? 'full' : (args.scopeMode || 'git-diff'),
            ...(args.scope ? { scope: args.scope } : {}),
            ...(args.focusPrompt ? { commonPrompt: args.focusPrompt } : {}),
            feature: 'MCP 多模型并发审核'
        });
        if (!args.wait) return res;
        return summarizeRecord('audit', await waitForRecord(baseUrl, 'audit', res.auditId));
    }
    if (name === 'studio_quick_repair') {
        const res = await apiJson(baseUrl, `/api/audits/${encodeURIComponent(args.auditId)}/quick-repair`, {
            severities: args.severities || ['CRITICAL', 'HIGH'],
            findingIds: args.findingIds,
            profileId,
            blockingSeverities: args.severities || ['CRITICAL', 'HIGH'],
            ...(args.allowNoTestGate !== undefined ? { allowNoTestGate: args.allowNoTestGate } : {}),
            ...(args.verifyCommand ? { verifyCommand: args.verifyCommand } : {})
        });
        if (!args.wait) return res;
        return summarizeRecord('run', await waitForRecord(baseUrl, 'run', res.runId));
    }
    if (name === 'studio_start_loop') {
        const res = await apiJson(baseUrl, '/api/runs', {
            workspaceRoot: path.resolve(args.workspaceRoot),
            taskPrompt: args.taskPrompt,
            feature: args.feature || String(args.taskPrompt || '').slice(0, 32),
            mode: 'direct',
            profileId,
            ...(args.blockingSeverities ? { blockingSeverities: args.blockingSeverities } : {}),
            ...(args.verifyCommand ? { verifyCommand: args.verifyCommand } : {}),
            ...(args.allowNoTestGate !== undefined ? { allowNoTestGate: args.allowNoTestGate } : {})
        });
        if (!args.wait) return res;
        return summarizeRecord('run', await waitForRecord(baseUrl, 'run', res.runId));
    }
    if (name === 'studio_get_status') {
        const kind = args.kind || (args.id ? 'run' : 'global');
        if (kind === 'global' || !args.id) {
            const qs = args.workspaceRoot ? '?workspace=' + encodeURIComponent(path.resolve(args.workspaceRoot)) : '';
            return apiJson(baseUrl, '/api/status' + qs);
        }
        const routeMap = { planning: '/api/planning/', audit: '/api/audits/', run: '/api/runs/' };
        const rec = await apiJson(baseUrl, `${routeMap[kind]}${encodeURIComponent(args.id)}`);
        return summarizeRecord(kind, rec);
    }
    if (name === 'studio_stop') {
        return apiJson(baseUrl, '/api/stop', {});
    }
    throw new Error(`UNKNOWN_TOOL: ${name}`);
}

async function handleRpcMessage(msg, options = {}) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null;
    if (method === 'initialize') {
        return {
            jsonrpc: '2.0',
            id,
            result: {
                protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
                capabilities: { tools: {} },
                serverInfo: SERVER_INFO
            }
        };
    }
    if (method === 'ping') {
        return { jsonrpc: '2.0', id, result: {} };
    }
    if (method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
    }
    if (method === 'tools/call') {
        try {
            const data = await callTool(params?.name, params?.arguments || {}, options);
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
                    isError: false
                }
            };
        } catch (err) {
            return {
                jsonrpc: '2.0',
                id,
                result: {
                    content: [{ type: 'text', text: `Error: ${err.message}` }],
                    isError: true
                }
            };
        }
    }
    if (id === undefined) return null;
    return {
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` }
    };
}

function startStdioServer(options = {}) {
    let buffer = '';
    const send = obj => {
        if (!obj) return;
        process.stdout.write(JSON.stringify(obj) + '\n');
    };
    const processLine = async line => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('Content-Length:')) return;
        try {
            const msg = JSON.parse(trimmed);
            const resp = await handleRpcMessage(msg, options);
            if (resp) send(resp);
        } catch (err) {
            send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
        }
    };
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
        buffer += chunk;
        let idx;
        while ((idx = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            processLine(line);
        }
    });
}

if (require.main === module) {
    startStdioServer();
}

module.exports = { TOOLS, callTool, handleRpcMessage, startStdioServer };

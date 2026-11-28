'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { agyCliCommand, isAgyProvider } = require('./agy-providers');

const AGY_ALL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'].map(v => ({ value: v, label: v }));
const COPILOT_EFFORTS = ['high', 'medium', 'low', 'xhigh', 'max', 'none'].map(v => ({ value: v, label: v }));
const PI_THINKING_EFFORTS = ['high', 'medium', 'low', 'minimal', 'xhigh', 'max', 'off'].map(v => ({ value: v, label: v }));

function runCommandText(command, args, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
        execFile(command, args, {
            shell: process.platform === 'win32',
            timeout: timeoutMs,
            maxBuffer: 4 * 1024 * 1024,
            windowsHide: true,
            env: process.env
        }, (err, stdout, stderr) => {
            if (err) {
                const detail = (stderr || stdout || err.message || '').trim().slice(0, 240);
                reject(new Error(detail || `${command} exited with error`));
                return;
            }
            resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
        });
    });
}

function parseAgyModelsOutput(stdout) {
    const models = [];
    const seen = new Set();
    for (const rawLine of String(stdout || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || /^fetching\b/i.test(line) || /^error\b/i.test(line) || /^usage:/i.test(line)) continue;
        let id = '';
        let name = '';
        if (line.includes('\t')) {
            const parts = line.split('\t').map(s => s.trim()).filter(Boolean);
            id = parts[0] || '';
            name = parts.slice(1).join(' ') || id;
        } else {
            const match = line.match(/^([a-zA-Z0-9._:/-]+)\s{2,}(.+)$/);
            if (!match) continue;
            id = match[1].trim();
            name = match[2].trim();
        }
        if (!id || !/^[a-zA-Z0-9._:/-]+$/.test(id) || seen.has(id)) continue;
        seen.add(id);
        const suffixMatch = id.match(/-(low|medium|high|xhigh|max)$/i);
        const efforts = suffixMatch
            ? [{ value: suffixMatch[1].toLowerCase(), label: suffixMatch[1].toLowerCase() }]
            : AGY_ALL_EFFORTS.map(e => ({ ...e }));
        models.push({
            id,
            name: name || id,
            defaultEffort: suffixMatch ? suffixMatch[1].toLowerCase() : 'high',
            efforts
        });
    }
    return models;
}

function parseCopilotHelpOutput(stdout) {
    const text = String(stdout || '');
    const match = text.match(/--model\s+<model>[\s\S]*?\(choices:\s*([\s\S]*?)\)/i);
    if (!match) return [];
    const models = [];
    const seen = new Set();
    const tokenRe = /"([^"]+)"/g;
    let m;
    while ((m = tokenRe.exec(match[1])) !== null) {
        const id = m[1].trim();
        if (!id || seen.has(id)) continue;
        seen.add(id);
        models.push({
            id,
            name: id,
            defaultEffort: 'high',
            efforts: COPILOT_EFFORTS.map(e => ({ ...e }))
        });
    }
    return models;
}

function parseCodexModelsCache(rawJson) {
    const parsed = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson;
    if (!parsed || !Array.isArray(parsed.models)) return [];
    const models = [];
    const seen = new Set();
    for (const item of parsed.models) {
        const id = String(item?.slug || item?.id || '').trim();
        if (!id || seen.has(id)) continue;
        if (item.supported_in_api === false) continue;
        if (item.visibility === 'hide') continue;
        seen.add(id);
        const efforts = Array.isArray(item.supported_reasoning_levels) && item.supported_reasoning_levels.length
            ? item.supported_reasoning_levels
                .map(r => {
                    const val = String(r?.effort || r?.value || r || '').trim();
                    if (!val) return null;
                    return { value: val, label: r?.description ? `${val} (${r.description})` : val };
                })
                .filter(Boolean)
            : [
                { value: 'low', label: 'low' },
                { value: 'medium', label: 'medium' },
                { value: 'high', label: 'high' },
                { value: 'xhigh', label: 'xhigh' }
            ];
        models.push({
            id,
            name: String(item.display_name || id).trim(),
            defaultEffort: String(item.default_reasoning_level || efforts[0]?.value || 'high').trim(),
            efforts
        });
    }
    return models;
}

function parsePiModelsOutput(stdout) {
    const models = [];
    const seen = new Set();
    for (const rawLine of String(stdout || '').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || /^provider\s+model\b/i.test(line) || /^[-=]+/.test(line)) continue;
        const cols = line.split(/\s{2,}/).map(s => s.trim()).filter(Boolean);
        if (cols.length < 2) continue;
        const provider = cols[0];
        const model = cols[1];
        if (!provider || !model || !/^[a-zA-Z0-9._-]+$/.test(provider) || !/^[a-zA-Z0-9._:/-]+$/.test(model)) continue;
        const id = `${provider}/${model}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const thinking = (cols[4] || '').toLowerCase() === 'yes';
        models.push({
            id,
            name: `${model} (${provider})`,
            defaultEffort: thinking ? 'high' : '',
            efforts: thinking ? PI_THINKING_EFFORTS.map(e => ({ ...e })) : []
        });
    }
    return models;
}

function existingModelsForProvider(catalog, providerId) {
    if (Array.isArray(catalog?.engineModels?.[providerId]) && catalog.engineModels[providerId].length) {
        return catalog.engineModels[providerId].map(m => JSON.parse(JSON.stringify(m)));
    }
    const allowedSeries = catalog?.engineSeriesRules?.[providerId] || [];
    return (catalog?.series || [])
        .filter(s => allowedSeries.includes(s.id))
        .flatMap(s => (s.models || []).map(m => JSON.parse(JSON.stringify(m))));
}

function mergeDiscoveredModels(catalog, providerId, discoveredModels, options = {}) {
    const next = JSON.parse(JSON.stringify(catalog || { engineSeriesRules: {}, series: [] }));
    if (!next.engineModels || typeof next.engineModels !== 'object') next.engineModels = {};
    const prev = existingModelsForProvider(next, providerId);
    const prevIds = new Set(prev.map(m => m.id));
    const addedIds = discoveredModels.filter(m => !prevIds.has(m.id)).map(m => m.id);

    if (options.replaceExisting) {
        next.engineModels[providerId] = discoveredModels.map(m => JSON.parse(JSON.stringify(m)));
    } else {
        const merged = [];
        const seen = new Set();
        for (const m of discoveredModels) {
            if (!m?.id || seen.has(m.id)) continue;
            seen.add(m.id);
            const existing = prev.find(p => p.id === m.id);
            if (existing && Array.isArray(existing.efforts) && existing.efforts.length) {
                const effSeen = new Set((m.efforts || []).map(e => String(e.value || e.id)));
                const extraEfforts = existing.efforts.filter(e => e.value && !effSeen.has(String(e.value)));
                merged.push({ ...m, efforts: [...(m.efforts || []), ...extraEfforts] });
            } else {
                merged.push(JSON.parse(JSON.stringify(m)));
            }
        }
        for (const m of prev) {
            if (!m?.id || seen.has(m.id)) continue;
            seen.add(m.id);
            merged.push(JSON.parse(JSON.stringify(m)));
        }
        next.engineModels[providerId] = merged;
    }

    if (!next.syncMeta || typeof next.syncMeta !== 'object') next.syncMeta = {};
    next.syncMeta[providerId] = {
        syncedAt: new Date().toISOString(),
        discoveredCount: discoveredModels.length,
        totalCount: next.engineModels[providerId].length,
        source: options.source || 'cli'
    };
    next.syncedAt = next.syncMeta[providerId].syncedAt;
    return {
        catalog: next,
        addedIds,
        discoveredCount: discoveredModels.length,
        totalCount: next.engineModels[providerId].length
    };
}

async function discoverProviderModels(providerId, deps = {}) {
    const execFn = deps.runCommand || runCommandText;
    const timeoutMs = deps.timeoutMs || 15000;
    if (isAgyProvider(providerId)) {
        const cli = agyCliCommand(providerId);
        const { stdout } = await execFn(cli, ['models'], timeoutMs);
        const models = parseAgyModelsOutput(stdout);
        if (!models.length) throw new Error(`NO_MODELS_PARSED_FROM_${cli.toUpperCase()}`);
        return { models, replaceExisting: true, source: `${cli} models` };
    }
    if (providerId === 'copilot') {
        const { stdout } = await execFn('copilot', ['--help'], timeoutMs);
        const models = parseCopilotHelpOutput(stdout);
        if (!models.length) throw new Error('NO_MODELS_PARSED_FROM_COPILOT');
        return { models, replaceExisting: false, source: 'copilot --help' };
    }
    if (providerId === 'codex') {
        const candidates = [
            deps.codexCachePath,
            process.env.CODEX_HOME ? path.join(process.env.CODEX_HOME, 'models_cache.json') : null,
            path.join(os.homedir(), '.codex', 'models_cache.json')
        ].filter(Boolean);
        const found = candidates.find(p => {
            try { return fs.existsSync(p); } catch { return false; }
        });
        if (!found) throw new Error('CODEX_MODELS_CACHE_NOT_FOUND');
        const models = parseCodexModelsCache(fs.readFileSync(found, 'utf8'));
        if (!models.length) throw new Error('NO_MODELS_IN_CODEX_CACHE');
        return { models, replaceExisting: false, source: 'codex models_cache.json' };
    }
    if (providerId === 'pi') {
        const { stdout } = await execFn('pi', ['--list-models'], timeoutMs);
        const models = parsePiModelsOutput(stdout);
        if (!models.length) throw new Error('NO_MODELS_PARSED_FROM_PI');
        return { models, replaceExisting: false, source: 'pi --list-models' };
    }
    throw new Error(`SYNC_NOT_SUPPORTED_FOR_PROVIDER: ${providerId}`);
}

const DEFAULT_SYNC_PROVIDERS = ['antigravity', 'agy1', 'codex', 'copilot', 'pi'];

async function syncModelsFromLocalClis(catalog, options = {}) {
    const requested = Array.isArray(options.providers) && options.providers.length
        ? options.providers.map(p => String(p || '').trim()).filter(Boolean)
        : DEFAULT_SYNC_PROVIDERS;
    const settled = await Promise.all(requested.map(async provider => {
        try {
            const discovered = await discoverProviderModels(provider, options.deps || {});
            return { provider, ok: true, ...discovered };
        } catch (err) {
            return { provider, ok: false, error: err.message };
        }
    }));

    let updated = JSON.parse(JSON.stringify(catalog || { engineSeriesRules: {}, series: [] }));
    const results = [];
    for (const item of settled) {
        if (!item.ok) {
            results.push({ provider: item.provider, ok: false, error: item.error });
            continue;
        }
        const merged = mergeDiscoveredModels(updated, item.provider, item.models, {
            replaceExisting: item.replaceExisting,
            source: item.source
        });
        updated = merged.catalog;
        results.push({
            provider: item.provider,
            ok: true,
            source: item.source,
            discoveredCount: merged.discoveredCount,
            totalCount: merged.totalCount,
            addedIds: merged.addedIds
        });
    }
    return {
        catalog: updated,
        anyUpdated: results.some(r => r.ok),
        results
    };
}

module.exports = {
    DEFAULT_SYNC_PROVIDERS,
    parseAgyModelsOutput,
    parseCopilotHelpOutput,
    parseCodexModelsCache,
    parsePiModelsOutput,
    mergeDiscoveredModels,
    discoverProviderModels,
    syncModelsFromLocalClis
};

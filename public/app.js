let currentPlanRecord = null;
let selectedRunId = null;
let selectedRunRecord = null;
let runsWorkspace = null;
let discussionActive = false;
// Dual-Agent Studio Frontend Controller (Multi-Engine, Cascading Models & Discussion Support)

let activeTab = 'timeline';
let isRunning = false;
let modelsConfig = { series: [], engineSeriesRules: {} };

// Folder Picker State
let explorerCurrentPath = '';
let explorerParentPath = null;
let explorerSelectedPath = '';

const PREF_KEY = 'dual_agent_studio_prefs';

// --- LIGHTWEIGHT TOAST NOTIFICATION SYSTEM ---
function showToast(message, type = 'info', duration = 3500) {
  const container = document.getElementById('toastContainer') || document.body;
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;

  const iconMap = {
    success: '✅',
    error: '❌',
    warning: '⚠️',
    info: 'ℹ️'
  };
  const icon = iconMap[type] || 'ℹ️';

  toast.innerHTML = `<span style="font-size: 16px;">${icon}</span><span>${escapeHtml(String(message))}</span>`;
  
  toast.onclick = () => {
    toast.classList.add('toast-hiding');
    setTimeout(() => toast.remove(), 250);
  };

  container.appendChild(toast);

  setTimeout(() => {
    if (toast.parentElement) {
      toast.classList.add('toast-hiding');
      setTimeout(() => toast.remove(), 250);
    }
  }, duration);
}

document.addEventListener('DOMContentLoaded', async () => {
  await loadModelsConfig();
  loadUserPreferences();
  await initProjects();
  initSSE();
  fetchInitialLogs();
  
  const currentWs = document.getElementById('workspaceRoot')?.value;
  if (currentWs) {
    updateRecentBadgesHighlight(currentWs);
    autoDetectWorkspace(currentWs);
    fetchDiff();
    loadWorkspaceDiscussion(currentWs);
    fetchSessions(currentWs);
  }
  fetchStatus();
  setInterval(fetchStatus, 3000);

  // Auto-refresh sessions when feature changes
  document.getElementById('featureName')?.addEventListener('change', () => {
    const ws = document.getElementById('workspaceRoot')?.value?.trim();
    const feat = document.getElementById('featureName')?.value?.trim();
    if (ws) {
      fetchSessions(ws, feat);
      fetchStatus();
    }
  });

  // Auto-save preferences on input changes
  document.querySelectorAll('input, select, textarea').forEach(el => {
    el.addEventListener('change', saveUserPreferences);
  });
});

function saveUserPreferences() {
  try {
    const prefs = {
      workspaceRoot: document.getElementById('workspaceRoot')?.value || '',
      featureName: document.getElementById('featureName')?.value || '',
      maxRounds: document.getElementById('maxRounds')?.value || '4',
      maxSelfHealAttempts: document.getElementById('maxSelfHealAttempts')?.value || '3',
      autoCommit: document.getElementById('autoCommit')?.checked ?? false,
      mode: document.querySelector('input[name="reqMode"]:checked')?.value || 'direct',
      auditScope: document.getElementById('auditScope').value.trim(),
      cleanRoundsRequired: document.getElementById('cleanRoundsRequired').value,
      maxNoProgressRounds: document.getElementById('maxNoProgressRounds').value,
      timeoutSeconds: document.getElementById('timeoutSeconds').value,
      verifyCommand: document.getElementById('verifyCommand')?.value || '',
      devProvider: document.getElementById('devProvider')?.value || 'claude',
      devSeries: document.getElementById('devSeries')?.value || '',
      devModel: document.getElementById('devModel')?.value || '',
      devModelCustom: document.getElementById('devModelCustom')?.value || '',
      devReasoningEffort: document.getElementById('devReasoningEffort')?.value || '',
      devSessionId: document.getElementById('devSessionId')?.value || '',
      reviewProvider: document.getElementById('reviewProvider')?.value || 'copilot',
      reviewSeries: document.getElementById('reviewSeries')?.value || '',
      reviewModel: document.getElementById('reviewModel')?.value || '',
      reviewModelCustom: document.getElementById('reviewModelCustom')?.value || '',
      reviewReasoningEffort: document.getElementById('reviewReasoningEffort')?.value || '',
      reviewSessionId: document.getElementById('reviewSessionId')?.value || '',
      vaguePrompt: document.getElementById('vaguePrompt')?.value || '',
      taskPrompt: document.getElementById('taskPrompt')?.value || ''
    };
    localStorage.setItem(PREF_KEY, JSON.stringify(prefs));
  } catch (e) {
    console.error('Failed to save preferences:', e);
  }
}

function loadUserPreferences() {
  try {
    const raw = localStorage.getItem(PREF_KEY);
    if (!raw) return;
    const p = JSON.parse(raw);
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el && val !== undefined && val !== null) el.value = val;
    };
    const setChecked = (id, val) => {
      const el = document.getElementById(id);
      if (el && val !== undefined && val !== null) el.checked = !!val;
    };

    setVal('workspaceRoot', p.workspaceRoot);
    setVal('featureName', p.featureName);
    setVal('maxRounds', p.maxRounds);
    setVal('maxSelfHealAttempts', p.maxSelfHealAttempts);
    setChecked('autoCommit', p.autoCommit);
    setVal('verifyCommand', p.verifyCommand);
    setVal('devSessionId', p.devSessionId);
    setVal('reviewSessionId', p.reviewSessionId);
    setVal('vaguePrompt', p.vaguePrompt);
    setVal('taskPrompt', p.taskPrompt);
    setVal('auditScope', p.auditScope);
    setVal('cleanRoundsRequired', p.cleanRoundsRequired);
    setVal('maxNoProgressRounds', p.maxNoProgressRounds);
    setVal('timeoutSeconds', p.timeoutSeconds);

    if (p.devProvider && document.getElementById('devProvider')) {
      document.getElementById('devProvider').value = p.devProvider;
      onDevEngineChange();
      if (p.devSeries && document.getElementById('devSeries')) {
        document.getElementById('devSeries').value = p.devSeries;
        onDevSeriesChange();
        if (p.devModel && document.getElementById('devModel')) {
          document.getElementById('devModel').value = p.devModel;
          onDevModelChange();
        }
      }
      if (p.devModelCustom && document.getElementById('devModelCustom')) {
        document.getElementById('devModelCustom').value = p.devModelCustom;
      }
      if (p.devReasoningEffort && document.getElementById('devReasoningEffort')) {
        document.getElementById('devReasoningEffort').value = p.devReasoningEffort;
      }
    }

    if (p.reviewProvider && document.getElementById('reviewProvider')) {
      document.getElementById('reviewProvider').value = p.reviewProvider;
      onReviewEngineChange();
      if (p.reviewSeries && document.getElementById('reviewSeries')) {
        document.getElementById('reviewSeries').value = p.reviewSeries;
        onReviewSeriesChange();
        if (p.reviewModel && document.getElementById('reviewModel')) {
          document.getElementById('reviewModel').value = p.reviewModel;
          onReviewModelChange();
        }
      }
      if (p.reviewModelCustom && document.getElementById('reviewModelCustom')) {
        document.getElementById('reviewModelCustom').value = p.reviewModelCustom;
      }
      if (p.reviewReasoningEffort && document.getElementById('reviewReasoningEffort')) {
        document.getElementById('reviewReasoningEffort').value = p.reviewReasoningEffort;
      }
    }
    if (['direct', 'discuss', 'audit', 'parallel'].includes(p.mode)) {
      document.querySelector(`input[name="reqMode"][value="${p.mode}"]`).checked = true;
      toggleReqMode(p.mode);
    }
  } catch (e) {
    console.error('Failed to load preferences:', e);
  }
}

function renderMarkdown(md) {
  if (!md) return '';
  const codeBlocks = [];
  let text = String(md).replace(/```([a-zA-Z0-9_\-\.]*)\r?\n([\s\S]*?)```/g, (match, lang, code) => {
    const id = `___CODE_BLOCK_${codeBlocks.length}___`;
    codeBlocks.push(`<pre class="code-block"><code class="lang-${escapeHtml(lang)}">${escapeHtml(code.trim())}</code></pre>`);
    return id;
  });

  text = escapeHtml(text);

  text = text.replace(/^### (.*$)/gim, '<h4 class="md-h4">$1</h4>');
  text = text.replace(/^## (.*$)/gim, '<h3 class="md-h3">$1</h3>');
  text = text.replace(/^# (.*$)/gim, '<h2 class="md-h2">$1</h2>');
  text = text.replace(/^---$/gim, '<hr class="md-hr">');

  text = text.replace(/^- \[x\] (.*$)/gim, '<div class="md-task-item done"><span class="check-box checked">☑</span> <span>$1</span></div>');
  text = text.replace(/^- \[ \] (.*$)/gim, '<div class="md-task-item"><span class="check-box">☐</span> <span>$1</span></div>');

  text = text.replace(/^\* (.*$)/gim, '<li class="md-li">$1</li>');
  text = text.replace(/^- (.*$)/gim, '<li class="md-li">$1</li>');
  text = text.replace(/^(\d+)\. (.*$)/gim, '<li class="md-num-li"><span class="num-badge">$1.</span> $2</li>');

  text = text.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/\*(.*?)\*/g, '<em>$1</em>');
  text = text.replace(/`([^`]+)`/g, '<code class="inline-code">$1</code>');

  codeBlocks.forEach((cb, idx) => {
    text = text.replace(`___CODE_BLOCK_${idx}___`, cb);
  });

  text = text.replace(/\r?\n/g, '<br>');
  text = text.replace(/(<\/h[1-6]>|<hr[^>]*>|<\/pre>|<\/div>|<\/li>)<br>/g, '$1');
  text = text.replace(/<br>(<h[1-6]>|<hr[^>]*>|<pre|<div|<li)/g, '$1');

  return `<div class="markdown-body">${text}</div>`;
}

// --- TAB SWITCHING ---
function switchTab(tab) {
  activeTab = tab;
  document.querySelectorAll('.tab-btn').forEach(btn => btn.classList.remove('active'));
  document.querySelectorAll('.tab-content').forEach(content => content.classList.remove('active'));

  const activeBtn = Array.from(document.querySelectorAll('.tab-btn')).find(b => b.getAttribute('onclick')?.includes(tab));
  if (activeBtn) activeBtn.classList.add('active');

  const content = document.getElementById(`tab-${tab}`);
  if (content) content.classList.add('active');

  if (tab === 'diff') {
    fetchDiff();
  } else if (tab === 'decisions') {
    window.decisionsApp?.refresh();
  }
}

// --- REQUIREMENT MODE TOGGLE ---
function toggleReqMode(mode) {
  const directBox = document.getElementById('directReqBox');
  const discussBox = document.getElementById('discussReqBox');
  if (mode === 'direct' || mode === 'audit') {
    if (directBox) directBox.style.display = 'block';
    if (discussBox) discussBox.style.display = 'none';
  } else if (mode === 'parallel') {
    if (directBox) directBox.style.display = 'none';
    if (discussBox) discussBox.style.display = 'none';
    switchTab('audit');
  } else {
    if (directBox) directBox.style.display = 'none';
    if (discussBox) discussBox.style.display = 'block';
  }
  const banner = document.querySelector('#directReqBox .mode-tip-banner');
  if (banner) banner.textContent = mode === 'audit' ? '先审查已有工程，再修复与独立复核。任务描述可留空，也可补充关注点。' : '执行明确需求，运行测试并由独立 Agent 复核。';
  const start = document.getElementById('btnStart');
  if (start) start.textContent = mode === 'parallel' ? '▶ 启动并行审核' : mode === 'audit' ? '▶ 启动工程审查与修复' : '▶ 启动执行与验收';
  saveUserPreferences();
}

// --- NATIVE FOLDER PICKER & EXPLORER DIALOG ---
async function openFolderPickerModal() {
  const currentVal = document.getElementById('workspaceRoot')?.value?.trim() || '';
  try {
    const res = await fetch('/api/browse-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initialPath: currentVal })
    });
    const data = await res.json();
    if (data.path && !data.cancelled) {
      setWorkspace(data.path, true);
    } else if (data.useFallback || data.error) {
      openFolderModal(currentVal || 'D:\\');
    }
  } catch (e) {
    openFolderModal(currentVal || 'D:\\');
  }
}

function closeFolderPickerModal() {
  const modal = document.getElementById('folderModal');
  if (modal) modal.style.display = 'none';
}

function navigateUpFolder() {
  if (explorerParentPath) {
    fetchDirectory(explorerParentPath);
  }
}

function confirmSelectedFolder() {
  const selected = explorerSelectedPath || explorerCurrentPath;
  if (selected) {
    closeFolderPickerModal();
    setWorkspace(selected, true);
  }
}

// Legacy aliases for backward compatibility
function openFolderPicker() { return openFolderPickerModal(); }
function openFolderModal(startPath) {
  const modal = document.getElementById('folderModal');
  if (modal) modal.style.display = 'flex';
  loadDrives();
  fetchDirectory(startPath || '');
}
function closeFolderModal() { return closeFolderPickerModal(); }
function navigateParentFolder() { return navigateUpFolder(); }
function confirmFolderSelection() { return confirmSelectedFolder(); }

async function loadDrives() {
  const drivesContainer = document.getElementById('quickDrives');
  if (!drivesContainer) return;
  drivesContainer.innerHTML = '';
  try {
    const res = await fetch('/api/list-dirs');
    const data = await res.json();
    if (data && data.dirs) {
      data.dirs.forEach(d => {
        const chip = document.createElement('span');
        chip.className = 'drive-chip';
        chip.textContent = d.name;
        chip.onclick = () => fetchDirectory(d.path);
        drivesContainer.appendChild(chip);
      });
    }
  } catch (e) {
    console.error('Failed to load drives:', e);
  }
}

async function fetchDirectory(targetPath) {
  const listEl = document.getElementById('folderList');
  const pathDisplay = document.getElementById('folderCurrentPath');
  const btnUp = document.getElementById('btnNavUp');
  if (!listEl || !pathDisplay) return;

  listEl.innerHTML = '<div class="folder-loading">正在读取目录...</div>';
  pathDisplay.textContent = targetPath || '根目录';

  try {
    const url = targetPath ? `/api/list-dirs?path=${encodeURIComponent(targetPath)}` : '/api/list-dirs';
    const res = await fetch(url);
    const data = await res.json();

    if (!res.ok || data.error) {
      listEl.innerHTML = `<div class="folder-empty">⚠️ 无法读取目录: ${data.error || '未知错误'}</div>`;
      return;
    }

    explorerCurrentPath = data.currentPath || targetPath;
    explorerParentPath = data.parentPath;
    explorerSelectedPath = explorerCurrentPath;
    pathDisplay.textContent = explorerCurrentPath;
    if (btnUp) btnUp.disabled = !explorerParentPath;

    listEl.innerHTML = '';
    if (!data.dirs || data.dirs.length === 0) {
      listEl.innerHTML = '<div class="folder-empty">此目录下无可见子文件夹</div>';
      return;
    }

    data.dirs.forEach(item => {
      const row = document.createElement('div');
      row.className = 'folder-item';
      row.innerHTML = `
        <span class="folder-item-icon">${item.isDrive ? '💾' : '📁'}</span>
        <span class="folder-item-name">${item.name}</span>
      `;
      row.onclick = () => {
        document.querySelectorAll('.folder-item').forEach(el => el.classList.remove('selected'));
        row.classList.add('selected');
        explorerSelectedPath = item.path;
        pathDisplay.textContent = item.path;
      };
      row.ondblclick = () => {
        fetchDirectory(item.path);
      };
      listEl.appendChild(row);
    });
  } catch (e) {
    listEl.innerHTML = `<div class="folder-empty">请求异常: ${e.message}</div>`;
  }
}

// --- AUTO DETECT WORKSPACE TEST COMMAND ---
async function autoDetectWorkspace(wsPath) {
  if (!wsPath) return;
  try {
    const res = await fetch('/api/detect-workspace', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceRoot: wsPath })
    });
    const data = await res.json();
    const recommended = data.verifyCommand || data.recommendedCommand;
    if (recommended) {
      const cmdInput = document.getElementById('verifyCommand');
      if (cmdInput && (!cmdInput.value || cmdInput.value === 'exit 0' || cmdInput.value.includes('gradlew') || cmdInput.value.includes('mvn') || cmdInput.value.includes('npm') || cmdInput.value.includes('pwsh'))) {
        cmdInput.value = recommended;
      }
    }
  } catch (e) {
    console.error('Failed to auto detect workspace:', e);
  }
}

function setWorkspace(wsPath, updateServerProjects = true) {
  if (!wsPath) return;
  const input = document.getElementById('workspaceRoot');
  if (input) input.value = wsPath;

  // Update active highlight in recent projects badges
  updateRecentBadgesHighlight(wsPath);

  // Save to localStorage immediately
  saveUserPreferences();

  // Auto detect framework & test command
  autoDetectWorkspace(wsPath);

  // Refresh git diff & mailbox status for this workspace
  fetchDiff();
  fetchStatus();

  // Load saved discussion & blueprint for this workspace
  loadWorkspaceDiscussion(wsPath);

  // Load active sessions for this workspace
  fetchSessions(wsPath);

  // Register in recent projects on backend
  if (updateServerProjects) {
    fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: wsPath })
    }).then(res => res.json()).then(data => {
      if (data.projects) {
        renderRecentProjects(data.projects);
      }
    }).catch(() => {});
  }
}

function updateRecentBadgesHighlight(wsPath) {
  const norm = (wsPath || '').trim().toLowerCase().replace(/\\/g, '/');
  document.querySelectorAll('#recentProjects .recent-badge').forEach(badge => {
    const badgePath = (badge.title || '').trim().toLowerCase().replace(/\\/g, '/');
    if (badgePath && badgePath === norm) {
      badge.classList.add('active');
    } else {
      badge.classList.remove('active');
    }
  });
}

// --- RECENT PROJECTS ---
function renderRecentProjects(projects) {
  const container = document.getElementById('recentProjects');
  if (!container) return;
  container.innerHTML = '';
  const currentWs = document.getElementById('workspaceRoot')?.value;

  projects.forEach(p => {
    const badge = document.createElement('span');
    badge.className = 'recent-badge';
    badge.textContent = `📁 ${p.name}`;
    badge.title = p.path;
    badge.onclick = () => {
      setWorkspace(p.path, true);
    };
    container.appendChild(badge);
  });

  if (currentWs) {
    updateRecentBadgesHighlight(currentWs);
  }
}

async function initProjects() {
  try {
    const res = await fetch('/api/projects');
    const projects = await res.json();
    const currentWs = document.getElementById('workspaceRoot')?.value;

    renderRecentProjects(projects);

    if (currentWs) {
      updateRecentBadgesHighlight(currentWs);
    } else if (projects.length > 0) {
      setWorkspace(projects[0].path, false);
    }
  } catch (e) {
    console.error('Failed to load projects:', e);
  }
}

// --- ENGINE & MODEL CASCADE RULES ---
async function loadModelsConfig() {
  try {
    const res = await fetch('/api/models');
    modelsConfig = await res.json();
    onDevEngineChange();
    onReviewEngineChange();
  } catch (e) {
    console.error('Failed to load models config:', e);
  }
}

function groupAgyEngineModels(rawModels) {
  const order = ['high', 'xhigh', 'medium', 'low', 'max'];
  const labels = {
    high: 'High (深度推理 · 推荐)',
    xhigh: 'XHigh (极致深度推理)',
    medium: 'Medium (均衡推理)',
    low: 'Low (快速轻量响应)',
    max: 'Max (最高算力)'
  };
  const groups = [];
  const byBase = new Map();
  for (const m of (rawModels || [])) {
    const id = String(m.id || '').trim();
    if (!id) continue;
    const match = id.match(/^(.+)-(low|medium|high|xhigh|max)$/i);
    if (match) {
      const baseId = match[1];
      const eff = match[2].toLowerCase();
      const cleanName = String(m.name || baseId).replace(/\s*\((low|medium|high|xhigh|max)\)\s*$/i, '').trim() || baseId;
      let g = byBase.get(baseId);
      if (!g) {
        g = { id: baseId, name: cleanName, variants: {}, efforts: [], defaultEffort: '' };
        byBase.set(baseId, g);
        groups.push(g);
      }
      g.variants[eff] = id;
      if (!g.efforts.some(e => e.value === eff)) {
        g.efforts.push({ value: eff, label: labels[eff] || eff });
      }
    } else {
      groups.push({
        id,
        name: m.name || id,
        variants: null,
        defaultEffort: m.defaultEffort || 'high',
        efforts: (m.efforts || []).map(e => {
          const v = String(e.value || e.id || '').trim();
          return { value: v, label: labels[v] || e.label || v };
        }).filter(e => e.value)
      });
    }
  }
  for (const g of groups) {
    if (g.variants) {
      g.efforts.sort((a, b) => (order.indexOf(a.value) === -1 ? 99 : order.indexOf(a.value)) - (order.indexOf(b.value) === -1 ? 99 : order.indexOf(b.value)));
      g.defaultEffort = g.variants.high ? 'high' : (g.variants.medium ? 'medium' : (g.efforts[0]?.value || ''));
    }
  }
  return groups;
}

function isAgyEngine(engine) {
  return engine === 'antigravity' || engine === 'agy' || engine === 'agy1';
}

function getSeriesForEngine(engine) {
  const result = [];
  const rawSpecific = modelsConfig.engineModels?.[engine];
  const engineSpecific = (Array.isArray(rawSpecific) && rawSpecific.length > 0)
    ? rawSpecific
    : (isAgyEngine(engine) ? modelsConfig.engineModels?.antigravity : null);
  if (Array.isArray(engineSpecific) && engineSpecific.length > 0) {
    const list = isAgyEngine(engine) ? groupAgyEngineModels(engineSpecific) : engineSpecific;
    result.push({
      id: '__engine__',
      name: `⚡ ${engine} 专属 / 本机同步模型 (${list.length})`,
      models: list
    });
  }
  const rules = modelsConfig.engineSeriesRules || {};
  const allowed = rules[engine] || (isAgyEngine(engine) ? ['gemini', 'custom'] : ['claude', 'gpt', 'gemini', 'deepseek', 'grok', 'glm', 'qwen', 'custom']);
  for (const s of (modelsConfig.series || [])) {
    if (allowed.includes(s.id)) result.push(s);
  }
  return result;
}

function onDevEngineChange() {
  const engineEl = document.getElementById('devProvider');
  const devSeries = document.getElementById('devSeries');
  if (!engineEl || !devSeries) return;
  const engine = engineEl.value;
  const allowedSeries = getSeriesForEngine(engine);

  devSeries.innerHTML = '';
  allowedSeries.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name;
    devSeries.appendChild(opt);
  });

  if (allowedSeries.length > 0) {
    devSeries.value = allowedSeries[0].id;
  }
  onDevSeriesChange();
}

function onDevSeriesChange() {
  const engine = document.getElementById('devProvider')?.value;
  const seriesEl = document.getElementById('devSeries');
  const devModel = document.getElementById('devModel');
  if (!seriesEl || !devModel) return;
  const seriesId = seriesEl.value;
  const series = getSeriesForEngine(engine).find(s => s.id === seriesId);
  devModel.innerHTML = '';

  if (series && series.models) {
    series.models.forEach(m => {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.name || m.id;
      devModel.appendChild(opt);
    });
  }
  onDevModelChange();
}

function getEffortsForEngineAndModel(engine, model) {
  if (model?.effortType === 'reasoning_effort' && model.efforts?.length) {
    return model.efforts.filter(eff => eff.value !== 'ultra' || engine === 'codex').map(eff => ({
      value: eff.value || eff.id,
      label: eff.label,
      default: (eff.id === model.defaultEffort || eff.value === model.defaultEffort)
    }));
  }
  if (model && model.effortType === 'none') {
    return [
      { value: 'none', label: 'N/A (非思考模型，直接输出)', default: true }
    ];
  }

  if (engine === 'copilot') {
    return [
      { value: 'high', label: 'High (深度推理 / 严密代码审查 - 推荐)', default: true },
      { value: 'medium', label: 'Medium (均衡推理)', default: false },
      { value: 'low', label: 'Low (快速轻量响应)', default: false },
      { value: 'xhigh', label: 'Extra High (极致长程深度推理)', default: false },
      { value: 'max', label: 'Max (最高算力推理)', default: false },
      { value: 'none', label: 'None (关闭思考 / 常规模式)', default: false }
    ];
  }

  if (engine === 'claude' || engine === 'claude_code') {
    return [
      { value: '16384', label: 'High (16,384 Thinking Tokens - 推荐)', default: true },
      { value: '8192', label: 'Medium (8,192 Thinking Tokens)', default: false },
      { value: '2048', label: 'Low (2,048 Thinking Tokens)', default: false },
      { value: '64000', label: 'Max (64,000 Thinking Tokens)', default: false },
      { value: '0', label: 'Off (关闭思考)', default: false }
    ];
  }

  if (isAgyEngine(engine)) {
    if (model?.efforts?.length) {
      return model.efforts.map((eff, idx) => ({
        value: eff.value || eff.id,
        label: eff.label || eff.value || eff.id,
        default: model.defaultEffort ? (eff.value === model.defaultEffort || eff.id === model.defaultEffort) : idx === 0
      }));
    }
    return [
      { value: 'high', label: 'High (深度推理 / 复杂架构规划 - 推荐)', default: true },
      { value: 'xhigh', label: 'XHigh (极致深度推理)', default: false },
      { value: 'medium', label: 'Medium (均衡推理 / 日常编码)', default: false },
      { value: 'low', label: 'Low (快速轻量响应)', default: false },
      { value: 'none', label: 'Default / None (默认模式)', default: false }
    ];
  }

  if (model && model.efforts && model.efforts.length > 0) {
    return model.efforts.map(eff => ({
      value: eff.value || eff.id,
      label: eff.label,
      default: (eff.id === model.defaultEffort || eff.value === model.defaultEffort)
    }));
  }

  return [
    { value: 'high', label: 'High (深度推理 - 推荐)', default: true },
    { value: 'medium', label: 'Medium (均衡推理)', default: false },
    { value: 'low', label: 'Low (常规快速)', default: false },
    { value: 'none', label: 'None (关闭思考)', default: false }
  ];
}

function resolveEffectiveModelId(model, effort) {
  if (!model) return '';
  if (model.variants) {
    return model.variants[effort] || model.variants[model.defaultEffort] || Object.values(model.variants)[0] || model.id;
  }
  return model.id;
}

function onDevModelChange() {
  const engine = document.getElementById('devProvider')?.value;
  const seriesId = document.getElementById('devSeries')?.value;
  const modelId = document.getElementById('devModel')?.value;
  const series = getSeriesForEngine(engine).find(s => s.id === seriesId);
  const model = series?.models?.find(m => m.id === modelId);

  const effortSelect = document.getElementById('devReasoningEffort');
  if (effortSelect) {
    effortSelect.innerHTML = '';
    const options = getEffortsForEngineAndModel(engine, model);
    options.forEach(eff => {
      const opt = document.createElement('option');
      opt.value = eff.value;
      opt.textContent = eff.label;
      if (eff.default) {
        opt.selected = true;
      }
      effortSelect.appendChild(opt);
    });
  }

  const customInput = document.getElementById('devModelCustom');
  if (customInput && model) {
    customInput.value = resolveEffectiveModelId(model, effortSelect?.value);
  }
}

function onDevEffortChange() {
  const engine = document.getElementById('devProvider')?.value;
  const seriesId = document.getElementById('devSeries')?.value;
  const modelId = document.getElementById('devModel')?.value;
  const series = getSeriesForEngine(engine).find(s => s.id === seriesId);
  const model = series?.models?.find(m => m.id === modelId);
  const effort = document.getElementById('devReasoningEffort')?.value;
  const customInput = document.getElementById('devModelCustom');
  if (customInput && model?.variants) {
    customInput.value = resolveEffectiveModelId(model, effort);
  }
}

function onReviewEngineChange() {
  const engineEl = document.getElementById('reviewProvider');
  const reviewSeries = document.getElementById('reviewSeries');
  if (!engineEl || !reviewSeries) return;
  const engine = engineEl.value;
  const allowedSeries = getSeriesForEngine(engine);
  reviewSeries.innerHTML = '';
  allowedSeries.forEach(s => {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name;
    reviewSeries.appendChild(opt);
  });

  if (allowedSeries.length > 0) {
    reviewSeries.value = allowedSeries[0].id;
  }
  onReviewSeriesChange();
}

function onReviewSeriesChange() {
  const engine = document.getElementById('reviewProvider')?.value;
  const seriesEl = document.getElementById('reviewSeries');
  const reviewModel = document.getElementById('reviewModel');
  if (!seriesEl || !reviewModel) return;
  const seriesId = seriesEl.value;
  const series = getSeriesForEngine(engine).find(s => s.id === seriesId);
  reviewModel.innerHTML = '';

  if (series && series.models) {
    series.models.forEach(m => {
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.name || m.id;
      reviewModel.appendChild(opt);
    });
  }
  onReviewModelChange();
}

function onReviewModelChange() {
  const engine = document.getElementById('reviewProvider')?.value;
  const seriesId = document.getElementById('reviewSeries')?.value;
  const modelId = document.getElementById('reviewModel')?.value;
  const series = getSeriesForEngine(engine).find(s => s.id === seriesId);
  const model = series?.models?.find(m => m.id === modelId);

  const effortSelect = document.getElementById('reviewReasoningEffort');
  if (effortSelect) {
    effortSelect.innerHTML = '';
    const options = getEffortsForEngineAndModel(engine, model);
    options.forEach(eff => {
      const opt = document.createElement('option');
      opt.value = eff.value;
      opt.textContent = eff.label;
      if (eff.default) {
        opt.selected = true;
      }
      effortSelect.appendChild(opt);
    });
  }

  const customInput = document.getElementById('reviewModelCustom');
  if (customInput && model) {
    customInput.value = resolveEffectiveModelId(model, effortSelect?.value);
  }
}

function onReviewEffortChange() {
  const engine = document.getElementById('reviewProvider')?.value;
  const seriesId = document.getElementById('reviewSeries')?.value;
  const modelId = document.getElementById('reviewModel')?.value;
  const series = getSeriesForEngine(engine).find(s => s.id === seriesId);
  const model = series?.models?.find(m => m.id === modelId);
  const effort = document.getElementById('reviewReasoningEffort')?.value;
  const customInput = document.getElementById('reviewModelCustom');
  if (customInput && model?.variants) {
    customInput.value = resolveEffectiveModelId(model, effort);
  }
}

// --- MODEL MANAGER MODAL & CLI AUTO-SYNC ---
function renderModelSyncSummary() {
  const el = document.getElementById('modelSyncSummary');
  if (!el) return;
  const meta = modelsConfig?.syncMeta || {};
  const entries = Object.entries(meta);
  if (!entries.length) {
    const agyCount = modelsConfig?.engineModels?.antigravity?.length || 0;
    el.textContent = agyCount
      ? `当前已内置 AGY 模型 ${agyCount} 个；点击右侧按钮可拉取本机 CLI 最新列表`
      : '点击右侧按钮自动扫描本机 CLI 最新模型列表';
    return;
  }
  const parts = entries.map(([k, v]) => `${k}: ${v.totalCount || v.discoveredCount || 0} 个`);
  const lastTime = modelsConfig.syncedAt ? new Date(modelsConfig.syncedAt).toLocaleString() : '';
  el.textContent = `已同步：${parts.join(' · ')}${lastTime ? `（${lastTime}）` : ''}`;
}

function openModelManager() {
  const editor = document.getElementById('modelsJsonEditor');
  if (editor) editor.value = JSON.stringify(modelsConfig, null, 2);
  renderModelSyncSummary();
  const modal = document.getElementById('modelModal');
  if (modal) modal.style.display = 'flex';
}

function closeModelManager() {
  const modal = document.getElementById('modelModal');
  if (modal) modal.style.display = 'none';
}

async function syncModelsFromCli(triggerBtn = null) {
  const origText = triggerBtn ? triggerBtn.textContent : '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = '⏳ 正在扫描本机 CLI...';
  }
  try {
    const res = await fetch('/api/models/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (data.models) {
      modelsConfig = data.models;
      onDevEngineChange();
      onReviewEngineChange();
      const editor = document.getElementById('modelsJsonEditor');
      if (editor) editor.value = JSON.stringify(modelsConfig, null, 2);
      renderModelSyncSummary();
      window.workbenchApp?.onModelsUpdated?.(modelsConfig);
      window.planningApp?.reloadCapabilities?.();
      window.auditApp?.reloadCapabilities?.();
    }
    const okList = (data.results || []).filter(r => r.ok);
    const failList = (data.results || []).filter(r => !r.ok);
    if (okList.length) {
      const msg = okList.map(r => `${r.provider}: ${r.discoveredCount}个${r.addedIds?.length ? `(+${r.addedIds.length}新)` : ''}`).join('，');
      showToast(`模型同步完成！${msg}`, 'success', 5500);
    } else {
      const reasons = failList.map(r => `${r.provider}(${r.error})`).join('；');
      showToast(`未检测到可同步的本机 CLI 模型：${reasons || '请检查 CLI 登录状态'}`, 'warning', 5500);
    }
    return data;
  } catch (e) {
    showToast('同步本机模型失败: ' + e.message, 'error');
    return null;
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = origText;
    }
  }
}

async function saveModelsManager() {
  try {
    const raw = document.getElementById('modelsJsonEditor').value;
    const parsed = JSON.parse(raw);
    const res = await fetch('/api/models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(parsed)
    });
    if (res.ok) {
      modelsConfig = parsed;
      onDevEngineChange();
      onReviewEngineChange();
      renderModelSyncSummary();
      window.workbenchApp?.onModelsUpdated?.(modelsConfig);
      window.planningApp?.reloadCapabilities?.();
      window.auditApp?.reloadCapabilities?.();
      closeModelManager();
      showToast('模型与规则配置已成功保存并实时生效！', 'success');
    } else {
      const err = await res.json();
      showToast('保存失败: ' + err.error, 'error');
    }
  } catch (e) {
    showToast('JSON 格式有误: ' + e.message, 'error');
  }
}

// --- REQUIREMENT DISCUSSION PHASE ---
async function startDiscussion(refinement = null) {
  if (window.planningApp && !refinement) return window.planningApp.start();
  const ws = document.getElementById('workspaceRoot')?.value?.trim() || '';
  const vague = document.getElementById('vaguePrompt')?.value?.trim() || '';
  const maxDiscussionRounds = parseInt(document.getElementById('maxDiscussionRounds')?.value, 10) || 2;

  if (!ws) {
    showToast('请填写项目物理根目录路径！', 'warning');
    return;
  }
  if (!vague) {
    showToast('请输入您的初步需求或想法！', 'warning');
    return;
  }

  const effectiveDevModel = document.getElementById('devModelCustom')?.value?.trim() || document.getElementById('devModel')?.value;
  const effectiveReviewModel = document.getElementById('reviewModelCustom')?.value?.trim() || document.getElementById('reviewModel')?.value;

  const btn = document.getElementById('btnStartDiscuss');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '⏳ 双 Agent 正在多轮推演讨论中...';
  }

  switchTab('discussion');
  const container = document.getElementById('discussionMessages');
  const statusBadge = document.getElementById('discussionStatusBadge');
  if (statusBadge) {
    statusBadge.className = 'discussion-status-badge running';
    statusBadge.textContent = `多轮推演中 (最大 ${maxDiscussionRounds} 轮)...`;
  }
  if (container) {
    container.innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">💭</div>
        <p>正在由开发方 (${document.getElementById('devProvider')?.value || 'Dev'}) 与审查方 (${document.getElementById('reviewProvider')?.value || 'Reviewer'}) 展开多轮需求辩论与架构共识推演...</p>
      </div>
    `;
  }
  const gate = document.getElementById('humanDecisionGate');
  if (gate) gate.style.display = 'none';

  const payload = {
    workspaceRoot: ws,
    vaguePrompt: vague,
    parentPlanId: refinement?.planId,
    humanFeedback: refinement?.feedback,
    maxDiscussionRounds,
    devProvider: document.getElementById('devProvider')?.value,
    devModel: effectiveDevModel,
    devReasoningEffort: document.getElementById('devReasoningEffort')?.value,
    devSessionId: document.getElementById('devSessionId')?.value?.trim() || undefined,
    reviewProvider: document.getElementById('reviewProvider')?.value,
    reviewModel: effectiveReviewModel,
    reviewReasoningEffort: document.getElementById('reviewReasoningEffort')?.value,
    reviewSessionId: document.getElementById('reviewSessionId')?.value?.trim() || undefined
  };

  try {
    const res = await fetch('/api/discuss', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const result = await res.json();

    if (res.status === 202) {
      showToast('双 Agent 需求推演已在后台启动...', 'info');
    } else if (!res.ok) {
      if (btn) {
        btn.disabled = false;
        btn.textContent = '💬 启动双 Agent 多轮对齐与共识推演';
      }
      showToast('需求讨论启动失败: ' + (result.error || '未知错误'), 'error');
      if (statusBadge) {
        statusBadge.className = 'discussion-status-badge error';
        statusBadge.textContent = '推演异常';
      }
    }
  } catch (e) {
    if (btn) {
      btn.disabled = false;
      btn.textContent = '💬 启动双 Agent 多轮对齐与共识推演';
    }
    if (statusBadge) {
      statusBadge.className = 'discussion-status-badge error';
      statusBadge.textContent = '推演异常';
    }
    showToast('请求异常: ' + e.message, 'error');
  }
}

async function loadWorkspaceDiscussion(wsPath) {
  if (!wsPath) return;
  try {
    const res = await fetch(`/api/discuss?workspace=${encodeURIComponent(wsPath)}`);
    const data = await res.json();
    let disc = (data && data.success && data.discussion) ? data.discussion : null;

    if (!disc) {
      try {
        const cached = localStorage.getItem('dual_studio_discussion_' + wsPath);
        if (cached) disc = JSON.parse(cached);
      } catch (e) {}
    }

    currentPlanRecord = disc?.planId ? { ...disc, id: disc.planId, version: disc.planVersion } : null;
    document.getElementById('consensusBadge').textContent = currentPlanRecord?.status === 'APPROVED' ? `已批准 · 版本 ${currentPlanRecord.version}` : '待人工决策与批准';
    if (disc) {
      const vagueInput = document.getElementById('vaguePrompt');
      if (vagueInput && !vagueInput.value && disc.vaguePrompt) {
        vagueInput.value = disc.vaguePrompt;
      }

      const statusBadge = document.getElementById('discussionStatusBadge');
      if (statusBadge) {
        statusBadge.className = 'discussion-status-badge success';
        statusBadge.textContent = disc.consensusReached ? '🏆 双方已达成共识 (历史已恢复)' : '🏁 推演完成 (历史已恢复)';
      }

      if (disc.rounds && disc.rounds.length > 0) {
        renderDiscussionRounds(disc.rounds);
      }

      const gate = document.getElementById('humanDecisionGate');
      const editor = document.getElementById('finalPlanEditor');
      if (gate && editor && disc.finalPlan) {
        editor.value = disc.finalPlan;
        if (disc.suggestedFeature && !document.getElementById('featureName').value) {
          document.getElementById('featureName').value = disc.suggestedFeature;
        }
        gate.style.display = 'block';
      }

      if (disc.devSessionId && document.getElementById('devSessionId')) {
        document.getElementById('devSessionId').value = disc.devSessionId;
      }
      if (disc.reviewSessionId && document.getElementById('reviewSessionId')) {
        document.getElementById('reviewSessionId').value = disc.reviewSessionId;
      }
    }
  } catch (e) {
    console.error('Failed to load saved discussion:', e);
  }
}

// --- WORKSPACE SESSION RESOLUTION & RESET ---
async function fetchSessions(wsPath, feature) {
  if (!wsPath) return;
  try {
    const feat = feature || document.getElementById('featureName')?.value?.trim() || '';
    const res = await fetch(`/api/sessions?workspace=${encodeURIComponent(wsPath)}${feat ? `&feature=${encodeURIComponent(feat)}` : ''}`);
    if (res.ok) {
      const data = await res.json();
      if (data && data.success) {
        const devInput = document.getElementById('devSessionId');
        const revInput = document.getElementById('reviewSessionId');
        if (devInput && data.devSessionId) {
          devInput.value = data.devSessionId;
        }
        if (revInput && data.reviewSessionId) {
          revInput.value = data.reviewSessionId;
        }
      }
    }
  } catch (e) {
    console.error('Failed to fetch sessions:', e);
  }
}

async function resetWorkspaceSessions() {
  const ws = document.getElementById('workspaceRoot')?.value?.trim();
  if (!ws) {
    showToast('请先选择或输入工作区物理根目录！', 'warning');
    return;
  }
  const feat = document.getElementById('featureName')?.value?.trim() || '';
  try {
    const res = await fetch('/api/sessions/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceRoot: ws, feature: feat })
    });
    const data = await res.json();
    if (res.ok && data.success) {
      const devInput = document.getElementById('devSessionId');
      const revInput = document.getElementById('reviewSessionId');
      if (devInput) devInput.value = data.devSessionId;
      if (revInput) revInput.value = data.reviewSessionId;
      showToast('Agent 会话 ID 已成功重置并持久化到工作区！', 'success');
      saveUserPreferences();
    } else {
      showToast(`重置会话失败: ${data.error || '未知错误'}`, 'error');
    }
  } catch (e) {
    showToast(`重置会话请求异常: ${e.message}`, 'error');
  }
}

function renderDiscussionRounds(rounds) {
  const container = document.getElementById('discussionMessages');
  if (!rounds || rounds.length === 0 || !container) return;

  container.innerHTML = '';
  rounds.forEach(msg => {
    const isDev = msg.sender === 'DEV';
    const card = document.createElement('div');
    card.className = `discussion-card ${isDev ? 'dev' : 'reviewer'} ${msg.consensus ? 'consensus' : ''}`;
    
    card.innerHTML = `
      <div class="discussion-card-header">
        <span class="sender-tag">
          ${isDev ? '🛠️ ' : '🔍 '}${escapeHtml(msg.role || (isDev ? '开发方' : '审查方'))}
        </span>
        <div class="round-badge-group">
          <span class="round-chip">Round ${msg.round}</span>
          ${msg.consensus ? '<span class="consensus-chip">🏆 达成共识</span>' : ''}
        </div>
      </div>
      <div class="discussion-body">${renderMarkdown(msg.content)}</div>
    `;
    container.appendChild(card);
  });
}

async function approvePlanOnly() {
  try {
    const workspaceRoot = document.getElementById('workspaceRoot').value.trim();
    const text = document.getElementById('finalPlanEditor').value.trim();
    if (!currentPlanRecord) throw new Error('请先完成新版方案讨论，再批准。');
    if (currentPlanRecord.status === 'APPROVED') {
      if (text !== currentPlanRecord.finalPlan) throw new Error('已批准的方案有改动，请继续讨论生成新版后重新批准。');
      return currentPlanRecord;
    }
    const res = await fetch('/api/plans/' + currentPlanRecord.id + '/approve', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workspaceRoot, version: currentPlanRecord.version, text })
    });
    const result = await res.json();
    if (!res.ok) throw new Error(result.error);
    currentPlanRecord = result;
    document.getElementById('consensusBadge').textContent = '已批准 · 版本 ' + result.version;
    showToast('批准版本已保存。', 'success');
    return result;
  } catch (error) { showToast(error.message, 'error'); return null; }
}
async function approvePlanAndStart() {
  const plan = await approvePlanOnly();
  if (plan) await startLoop({ mode: 'plan', planId: plan.id, approvalId: plan.approval.id, taskPrompt: plan.finalPlan });
}
function refinePlan() {
  const feedback = document.getElementById('humanPlanFeedback').value.trim();
  if (!currentPlanRecord || !feedback) { showToast('请先填写补充意见。', 'warning'); return; }
  startDiscussion({ planId: currentPlanRecord.id, feedback });
}

// --- SSE EVENT HANDLING ---
let currentEventSource = null;
let sseReconnectTimer = null;

function initSSE() {
  if (currentEventSource) {
    try { currentEventSource.close(); } catch {}
    currentEventSource = null;
  }

  const eventSource = new EventSource('/api/events');
  currentEventSource = eventSource;

  eventSource.onopen = () => {
    if (sseReconnectTimer) {
      clearTimeout(sseReconnectTimer);
      sseReconnectTimer = null;
    }
    fetchStatus();
  };

  eventSource.addEventListener('log', (e) => {
    try {
      const data = JSON.parse(e.data);
      appendLogLine(data);
    } catch {}
  });

  eventSource.addEventListener('state_change', (e) => {
    try {
      const data = JSON.parse(e.data);
      updateRunningState(data.isRunning);
      refreshRuns();
      if (data.mailbox && !selectedRunId) {
        renderTimeline(data.mailbox);
      }
      window.workbenchApp?.onRealtimeEvent?.('state_change', data);
    } catch {}
  });

  // Fetch the durable projection; do not render native/event bodies. The
  // refresh request sequence already rejects stale workspace/attempt responses.
  eventSource.addEventListener('run_update', () => { refreshRuns(); window.workbenchApp?.onRealtimeEvent?.('run_update'); });
  eventSource.addEventListener('run_idle', () => { fetchStatus(); window.workbenchApp?.onRealtimeEvent?.('run_idle'); });
  eventSource.addEventListener('audit_update', () => window.workbenchApp?.onRealtimeEvent?.('audit_update'));
  eventSource.addEventListener('audit_idle', () => window.workbenchApp?.onRealtimeEvent?.('audit_idle'));
  eventSource.addEventListener('planning_update', () => window.workbenchApp?.onRealtimeEvent?.('planning_update'));
  eventSource.addEventListener('planning_idle', () => window.workbenchApp?.onRealtimeEvent?.('planning_idle'));

  eventSource.addEventListener('mailbox_update', (e) => {
    try {
      const mailbox = JSON.parse(e.data);
      if (mailbox && !selectedRunId) {
        renderTimeline(mailbox);
      }
    } catch {}
  });

  eventSource.addEventListener('discussion_message', (e) => {
    try {
      const msg = JSON.parse(e.data);
      if (msg) {
        const container = document.getElementById('discussionMessages');
        if (container) {
          const empty = container.querySelector('.empty-state');
          if (empty) empty.remove();

          const isDev = msg.sender === 'DEV';
          const card = document.createElement('div');
          card.className = `discussion-card ${isDev ? 'dev' : 'reviewer'} ${msg.consensus ? 'consensus' : ''}`;
          card.innerHTML = `
            <div class="discussion-card-header">
              <span class="sender-tag">
                ${isDev ? '🛠️ ' : '🔍 '}${escapeHtml(msg.role || (isDev ? '开发方' : '审查方'))}
              </span>
              <div class="round-badge-group">
                <span class="round-chip">Round ${msg.round}</span>
                ${msg.consensus ? '<span class="consensus-chip">🏆 达成共识</span>' : ''}
              </div>
            </div>
            <div class="discussion-body">${renderMarkdown(msg.content)}</div>
          `;
          container.appendChild(card);
        }
      }
    } catch {}
  });

  eventSource.addEventListener('discussion_error', (e) => {
    try {
      const data = JSON.parse(e.data);
      const btn = document.getElementById('btnStartDiscuss');
      if (btn) {
        btn.disabled = false;
        btn.textContent = '💬 启动双 Agent 多轮对齐与共识推演';
      }
      const statusBadge = document.getElementById('discussionStatusBadge');
      if (statusBadge) {
        statusBadge.className = 'discussion-status-badge error';
        statusBadge.textContent = '推演异常/已中止';
      }
      showToast(data.error || '需求推演异常', 'error');
    } catch {}
  });

  eventSource.addEventListener('discussion_complete', (e) => {
    try {
      const data = JSON.parse(e.data);
      if (data) {
        currentPlanRecord = { ...data, id: data.planId, version: data.planVersion, status: 'AWAITING_APPROVAL' };
        document.getElementById('consensusBadge').textContent = data.consensusReached ? '技术共识达成 / 待人工批准' : '仍有分歧 / 待人工决策';
        const statusBadge = document.getElementById('discussionStatusBadge');
        if (statusBadge) {
          statusBadge.className = 'discussion-status-badge success';
          statusBadge.textContent = data.consensusReached ? '🏆 双方已达成共识' : '🏁 推演完成';
        }
        const gate = document.getElementById('humanDecisionGate');
        const editor = document.getElementById('finalPlanEditor');
        if (gate && editor && data.finalPlan) {
          editor.value = data.finalPlan;
          if (data.suggestedFeature && !document.getElementById('featureName').value) {
            document.getElementById('featureName').value = data.suggestedFeature;
          }
          gate.style.display = 'block';
          setTimeout(() => gate.scrollIntoView({ behavior: 'smooth', block: 'start' }), 120);
        }
        if (data.devSessionId && document.getElementById('devSessionId')) {
          document.getElementById('devSessionId').value = data.devSessionId;
        }
        if (data.reviewSessionId && document.getElementById('reviewSessionId')) {
          document.getElementById('reviewSessionId').value = data.reviewSessionId;
        }
        const btn = document.getElementById('btnStartDiscuss');
        if (btn) {
          btn.disabled = false;
          btn.textContent = '💬 启动双 Agent 多轮对齐与共识推演';
        }
        showToast(data.consensusReached ? '双 Agent 达成共识方案！' : '需求推演完成！', 'success');
      }
    } catch {}
  });

  eventSource.onerror = () => {
    console.warn('SSE connection lost, reconnecting...');
    if (eventSource.readyState === EventSource.CLOSED) {
      if (!sseReconnectTimer) {
        sseReconnectTimer = setTimeout(() => {
          sseReconnectTimer = null;
          initSSE();
        }, 3000);
      }
    }
  };
}

function appendLogLine(log) {
  const consoleEl = document.getElementById('logsConsole');
  if (!consoleEl) return;
  const line = document.createElement('div');
  line.className = `log-line ${log.type || 'stdout'}`;

  const time = document.createElement('span');
  time.className = 'log-time';
  time.textContent = new Date(log.time).toLocaleTimeString();

  const msg = document.createElement('span');
  msg.className = 'log-msg';
  msg.textContent = log.message;

  line.appendChild(time);
  line.appendChild(msg);
  consoleEl.appendChild(line);

  if (document.getElementById('autoScroll')?.checked) {
    consoleEl.scrollTop = consoleEl.scrollHeight;
  }
}

function clearLogs() {
  const consoleEl = document.getElementById('logsConsole');
  if (consoleEl) consoleEl.innerHTML = '';
}

async function fetchInitialLogs() {
  try {
    const res = await fetch('/api/logs');
    const logsList = await res.json();
    if (Array.isArray(logsList) && logsList.length > 0) {
      const consoleEl = document.getElementById('logsConsole');
      if (consoleEl && consoleEl.children.length === 0) {
        logsList.forEach(l => appendLogLine(l));
      }
    }
  } catch (e) {
    console.error('Error fetching initial logs:', e);
  }
}

async function fetchStatus() {
  try {
    const ws = document.getElementById('workspaceRoot')?.value?.trim() || '';
    const res = await fetch(`/api/status${ws ? `?workspace=${encodeURIComponent(ws)}` : ''}`);
    const data = await res.json();
    updateRunningState(data.isRunning, data.isDiscussing);
    await refreshRuns();
    await window.auditApp?.refresh(data);
    await window.planningApp?.refresh(data);
    if (data.mailbox && !selectedRunId) {
      renderTimeline(data.mailbox);
    }
  } catch (e) {
    console.error('Error fetching status:', e);
  }
}

function updateRunningState(running, discussing = false) {
  isRunning = running;
  discussionActive = discussing;
  window.auditApp?.setBusy(running || discussing);
  window.planningApp?.setBusy(running || discussing);
  const statusBadge = document.getElementById('statusBadge');
  const statusText = document.getElementById('statusText');
  const btnStart = document.getElementById('btnStart');
  const btnStop = document.getElementById('btnStop');
  const btnStartDiscuss = document.getElementById('btnStartDiscuss');

  if (running) {
    if (statusBadge) statusBadge.className = 'status-badge running';
    if (statusText) statusText.textContent = '运行中 (RUNNING)';
    if (btnStart) btnStart.disabled = true;
    if (btnStop) btnStop.disabled = false;
  } else {
    if (btnStart) btnStart.disabled = discussing;
    if (btnStop) btnStop.disabled = !discussing;
  }

  if (btnStartDiscuss) {
    if (discussing) {
      btnStartDiscuss.disabled = true;
      btnStartDiscuss.textContent = '⏳ 团队正在调查与讨论…';
      if (statusText) statusText.textContent = '方案讨论中';
    } else {
      btnStartDiscuss.disabled = running;
      btnStartDiscuss.textContent = '💬 调查工程并启动团队讨论';
    }
  }
}

function renderTimeline(mb) {
  if (!mb) return;

  const emptyState = document.getElementById('emptyTimeline');
  const roundsList = document.getElementById('roundsList');
  const roundBadge = document.getElementById('roundBadge');
  const currentRoundText = document.getElementById('currentRoundText');
  const maxRoundText = document.getElementById('maxRoundText');
  const statusBadge = document.getElementById('statusBadge');
  const statusText = document.getElementById('statusText');

  if (roundBadge) roundBadge.style.display = 'inline-block';
  if (currentRoundText) currentRoundText.textContent = mb.round;
  if (maxRoundText) maxRoundText.textContent = mb.maxRounds;

  if (statusBadge && statusText) {
    if (mb.status === 'APPROVED') {
      statusBadge.className = 'status-badge approved';
      statusText.textContent = '🏆 审核通过 (APPROVED)';
    } else if (mb.status === 'REJECTED_MAX_ROUNDS') {
      statusBadge.className = 'status-badge rejected';
      statusText.textContent = '🚫 达到最大轮次 (REJECTED)';
    } else if (mb.status === 'FAILED' || mb.status === 'ERROR') {
      statusBadge.className = 'status-badge rejected';
      statusText.textContent = '❌ 任务执行失败 (FAILED)';
    } else if (mb.status === 'WAITING_DEV') {
      if (isRunning) {
        statusBadge.className = 'status-badge running';
        statusText.textContent = `🛠️ 正在进行第 ${mb.round} 轮开发方自主编码中...`;
      } else {
        statusBadge.className = 'status-badge waiting';
        statusText.textContent = `⏸️ 第 ${mb.round} 轮就绪 (点击启动继续闭环)`;
      }
    } else if (mb.status === 'WAITING_REVIEW') {
      if (isRunning) {
        statusBadge.className = 'status-badge running';
        statusText.textContent = `🔍 正在进行第 ${mb.round} 轮审查方深度评审中...`;
      } else {
        statusBadge.className = 'status-badge waiting';
        statusText.textContent = `⏸️ 第 ${mb.round} 轮待审查 (点击启动继续)`;
      }
    }
  }

  if (emptyState) emptyState.style.display = 'none';
  if (roundsList) roundsList.innerHTML = '';

  if (mb.status === 'FAILED' || mb.status === 'ERROR' || mb.error) {
    const errCard = document.createElement('div');
    errCard.className = 'round-card error-card';
    errCard.innerHTML = `
      <div class="round-card-header" style="background: rgba(239, 68, 68, 0.15); border-left: 4px solid #ef4444; padding: 10px 14px;">
        <span class="round-title" style="color: #f87171; font-weight: 700;">❌ 执行异常中断 (FAILED)</span>
      </div>
      <div class="round-card-body" style="padding: 12px 16px;">
        <p style="color: #fca5a5; margin: 0 0 8px 0; font-size: 13px; font-weight: 600;">${escapeHtml(mb.error || '执行过程中发生未捕获异常，已停止闭环推进。')}</p>
        <p style="color: #94a3b8; font-size: 11.5px; margin: 0;">建议：请查看下方【终端实时日志】查看详细报错输出，修复配置或环境后重新启动。</p>
      </div>
    `;
    if (roundsList) roundsList.appendChild(errCard);
  }

  if (mb.devSessionId && document.getElementById('devSessionId')) {
    document.getElementById('devSessionId').value = mb.devSessionId;
  }
  if ((mb.reviewSessionId || mb.reviewerSessionId) && document.getElementById('reviewSessionId')) {
    document.getElementById('reviewSessionId').value = mb.reviewSessionId || mb.reviewerSessionId;
  }

  const allRounds = [...(mb.history || [])];
  if (mb.currentDevSubmission || mb.currentReviewVerdict) {
    allRounds.push({
      round: mb.round,
      devSubmission: mb.currentDevSubmission,
      reviewVerdict: mb.currentReviewVerdict,
      isLive: true
    });
  }

  allRounds.forEach(r => {
    const card = document.createElement('div');
    card.className = `round-card ${r.isLive ? 'current' : ''}`;

    const verdict = r.reviewVerdict ? r.reviewVerdict.verdict : (r.devSubmission ? 'WAITING_REVIEW' : 'IN_PROGRESS');
    const verdictClass = verdict === 'APPROVED' ? 'approved' : (verdict === 'REJECTED' ? 'rejected' : 'waiting');

    let issuesHtml = '';
    if (r.reviewVerdict && r.reviewVerdict.issues && r.reviewVerdict.issues.length > 0) {
      const rows = r.reviewVerdict.issues.map(iss => `
        <tr>
          <td><code>${escapeHtml(iss.file || '-')}:${escapeHtml(iss.lineRange || '')}</code></td>
          <td><span class="severity-pill ${iss.severity}">${iss.severity}</span></td>
          <td>${escapeHtml(iss.problem || '')}</td>
          <td>${escapeHtml(iss.fixSuggestion || '')}</td>
        </tr>
      `).join('');
      issuesHtml = `
        <div class="section-label">审查缺陷列表 (${r.reviewVerdict.issues.length}):</div>
        <table class="issues-table">
          <thead>
            <tr>
              <th>文件位置</th>
              <th>严重度</th>
              <th>问题描述</th>
              <th>修复建议</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      `;
    }

    card.innerHTML = `
      <div class="round-card-header">
        <span class="round-title">🎯 第 ${r.round} 轮迭代 ${r.isLive ? '(进行中...)' : ''}</span>
        <span class="verdict-tag ${verdictClass}">${verdict}</span>
      </div>
      ${r.devSubmission ? `
        <div class="card-section">
          <div class="section-label">🛠️ 开发方提交:</div>
          <div class="section-content">${renderMarkdown(r.devSubmission.summary || '无描述')}</div>
          <div style="font-size: 11px; color: #94a3b8; margin-top: 6px;">测试门禁状态: <b class="gate-status ${r.devSubmission.testGateStatus === 'PASS' ? 'pass' : 'fail'}">${r.devSubmission.testGateStatus || 'PENDING'}</b></div>
        </div>
      ` : ''}
      ${r.reviewVerdict ? `
        <div class="card-section">
          <div class="section-label">🔍 审查方报告:</div>
          <div class="section-content">${renderMarkdown(r.reviewVerdict.summary || '无总结')}</div>
          ${issuesHtml}
          ${r.reviewVerdict.nextPromptForDev ? `
            <div class="next-prompt-box">
              <div class="next-prompt-title">⚡ 下轮自愈指令:</div>
              <div class="next-prompt-content">${renderMarkdown(r.reviewVerdict.nextPromptForDev)}</div>
            </div>
          ` : ''}
        </div>
      ` : ''}
    `;

    if (roundsList) roundsList.appendChild(card);
  });
}

// --- LAUNCH & CONTROL LOOP ---
async function startLoop(overrides = {}) {
  const mode = document.querySelector('input[name="reqMode"]:checked')?.value || 'direct';
  if (mode === 'parallel' && !overrides.mode) { await window.auditApp?.start(); return; }
  if (mode === 'discuss' && !overrides.mode) { showToast('请先讨论并批准方案。', 'warning'); return; }
  const ws = document.getElementById('workspaceRoot')?.value?.trim() || '';
  const prompt = overrides.taskPrompt || document.getElementById('taskPrompt')?.value?.trim() || (mode === 'audit' ? '审查约定范围内的现有工程，发现并修复已确认 Bug，独立复核旧 Bug 和新增问题。' : '');

  if (!ws) {
    showToast('请填写项目物理根目录路径！', 'warning');
    return;
  }
  if (!prompt) {
    showToast('请填写开发任务描述！', 'warning');
    return;
  }

  const effectiveDevModel = document.getElementById('devModelCustom')?.value?.trim() || document.getElementById('devModel')?.value;
  const effectiveReviewModel = document.getElementById('reviewModelCustom')?.value?.trim() || document.getElementById('reviewModel')?.value;

  const payload = {
    workspaceRoot: ws,
    taskPrompt: prompt,
    feature: document.getElementById('featureName')?.value?.trim() || undefined,
    devProvider: document.getElementById('devProvider')?.value,
    devModel: effectiveDevModel || undefined,
    devReasoningEffort: document.getElementById('devReasoningEffort')?.value,
    devSessionId: document.getElementById('devSessionId')?.value?.trim() || undefined,
    reviewProvider: document.getElementById('reviewProvider')?.value,
    reviewModel: effectiveReviewModel || undefined,
    reviewReasoningEffort: document.getElementById('reviewReasoningEffort')?.value,
    reviewSessionId: document.getElementById('reviewSessionId')?.value?.trim() || undefined,
    verifyCommand: document.getElementById('verifyCommand')?.value?.trim() || undefined,
    maxRounds: parseInt(document.getElementById('maxRounds')?.value, 10) || 4,
    maxSelfHealAttempts: parseInt(document.getElementById('maxSelfHealAttempts')?.value, 10) || 3,
    autoCommit: document.getElementById('autoCommit')?.checked ?? false,
    mode: mode === 'audit' ? 'audit' : 'direct',
    reviewMode: mode === 'audit' ? 'segmented' : 'whole-workspace-change',
    scope: document.getElementById('auditScope').value.trim(),
    cleanRoundsRequired: mode === 'audit' ? Number(document.getElementById('cleanRoundsRequired').value) : 1,
    maxNoProgressRounds: Number(document.getElementById('maxNoProgressRounds').value),
    timeoutSeconds: Number(document.getElementById('timeoutSeconds').value),
    budget: (window.ExecutionBudgetUI ? window.ExecutionBudgetUI.getBudgetConfig() : null) || undefined,
    ...overrides
  };

  try {
    const res = await fetch('/api/runs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const result = await res.json();
    if (!res.ok) {
      showToast(`启动失败: ${result.error}`, 'error');
    } else {
      updateRunningState(true);
      selectedRunId = result.runId;
      await refreshRuns();
      showToast('运行已创建并保存。', 'success');
      switchTab('timeline');
    }
  } catch (e) {
    showToast(`请求异常: ${e.message}`, 'error');
  }
}

async function stopLoop() {
  try {
    const res = await fetch('/api/stop', { method: 'POST' });
    const result = await res.json();
    updateRunningState(false);
    showToast(result.message || '已停止运行', 'info');
  } catch (e) {
    showToast(`停止失败: ${e.message}`, 'error');
  }
}

// --- GIT DIFF VIEWER ---
window.lastRawDiff = '';

async function copyDiffToClipboard() {
  const rawDiff = window.lastRawDiff || '';
  if (!rawDiff) {
    showToast('当前工作区无 Diff 内容可复制', 'info');
    return;
  }
  try {
    await navigator.clipboard.writeText(rawDiff);
    const btn = document.getElementById('btnCopyDiff');
    if (btn) {
      const originalText = btn.textContent;
      btn.textContent = '✅ 已复制!';
      setTimeout(() => { btn.textContent = originalText; }, 2000);
    }
    showToast('Diff 已成功复制到剪贴板！', 'success');
  } catch (e) {
    showToast('复制失败: ' + e.message, 'error');
  }
}

async function fetchDiff() {
  const ws = document.getElementById('workspaceRoot')?.value?.trim() || '';
  if (!ws) return;

  const diffCode = document.getElementById('diffCode');
  const diffStats = document.getElementById('diffStats');
  if (diffCode) diffCode.textContent = '正在获取 Git 变更...';

  try {
    const res = await fetch(`/api/diff?workspace=${encodeURIComponent(ws)}`);
    const data = await res.json();
    if (data.error) {
      if (diffCode) diffCode.textContent = `错误: ${data.error}`;
      window.lastRawDiff = '';
      return;
    }

    if (!data.diff && !data.status) {
      if (diffCode) diffCode.textContent = '工作区干净，无未提交的 Git 变更。';
      if (diffStats) diffStats.textContent = '0 files changed';
      window.lastRawDiff = '';
      return;
    }

    window.lastRawDiff = (data.status ? `# Status:\n${data.status}\n\n` : '') + (data.diff || '');

    const lines = (data.diff || '').split('\n');
    let adds = 0, dels = 0;
    const formatted = lines.map(line => {
      if (line.startsWith('+') && !line.startsWith('+++')) {
        adds++;
        return `<span class="diff-line-add">${escapeHtml(line)}</span>`;
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        dels++;
        return `<span class="diff-line-del">${escapeHtml(line)}</span>`;
      } else if (line.startsWith('diff --git') || line.startsWith('index ') || line.startsWith('=== Tracked File:') || line.startsWith('=== Untracked File:')) {
        return `<span class="diff-line-hdr">${escapeHtml(line)}</span>`;
      } else if (line.includes('[WARNING: Git diff truncated') || line.includes('Exceeded 256KB limit')) {
        return `<span class="diff-line-warn" style="color: #f59e0b; font-weight: bold;">${escapeHtml(line)}</span>`;
      }
      return escapeHtml(line);
    }).join('\n');

    if (diffStats) diffStats.textContent = `+${adds} / -${dels}`;
    if (diffCode) diffCode.innerHTML = formatted;
  } catch (e) {
    if (diffCode) diffCode.textContent = `获取 Diff 失败: ${e.message}`;
    window.lastRawDiff = '';
  }
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

let runsRequestSequence = 0;
async function refreshRuns() {
  const workspace = document.getElementById('workspaceRoot').value.trim();
  if (!workspace) return;
  const sequence = ++runsRequestSequence;
  try {
    const response = await fetch('/api/runs?workspace=' + encodeURIComponent(workspace));
    const runs = await response.json();
    if (!response.ok || sequence !== runsRequestSequence || workspace !== document.getElementById('workspaceRoot').value.trim()) return;
    if (runsWorkspace !== workspace) { selectedRunId = null; runsWorkspace = workspace; }
    if (!runs.some(r => r.id === selectedRunId)) selectedRunId = runs[0]?.id || null;
    const select = document.getElementById('runHistory');
    select.replaceChildren();
    for (const run of runs) {
      const option = document.createElement('option'); option.value = run.id;
      option.textContent = `${run.feature} · ${run.status} · ${new Date(run.createdAt).toLocaleString()}`;
      option.selected = run.id === selectedRunId; select.appendChild(option);
    }
    if (!runs.length) { const option = document.createElement('option'); option.textContent = '暂无运行'; select.appendChild(option); }
    selectedRunRecord = runs.find(r => r.id === selectedRunId) || null;
    renderRun(selectedRunRecord);
  } catch (error) { console.error('读取运行记录失败', error); }
}
async function selectRun(id) {
  selectedRunId = id;
  await refreshRuns();
}
let decisionPlans = [], decisionPlansRunId = '';
function renderRun(run) {
  window.reviewActivityRecord = run;
  const activityBox = document.getElementById('runActivity');
  if (activityBox && window.ReviewActivityUI) activityBox.textContent = window.ReviewActivityUI.describe(run);
  const summary = document.getElementById('runSummary'), ledger = document.getElementById('bugLedger');
  const resume = document.getElementById('btnResumeRun');
  document.getElementById('runDecision').hidden = !run || !['NEEDS_ATTENTION', 'REJECTED_MAX_ROUNDS'].includes(run.status);
  document.getElementById('runPlanChoice').hidden = run?.mode !== 'plan';
  if (run?.mode === 'plan' && ['NEEDS_ATTENTION','REJECTED_MAX_ROUNDS'].includes(run.status)) {
    const choice=document.getElementById('runDecisionPlan');
    if(decisionPlansRunId!==run.id){decisionPlansRunId=run.id;decisionPlans=[];choice.replaceChildren(new Option('正在读取已批准方案…',''));}
    fetch('/api/plans?workspace='+encodeURIComponent(run.workspaceRoot)).then(r=>r.json()).then(plans=>{
      if(selectedRunId!==run.id||!Array.isArray(plans))return;
      decisionPlans=plans.filter(p=>p.status==='APPROVED');const desired=choice.value||run.approval?.planId;
      choice.replaceChildren(new Option('请选择已批准方案',''));
      for(const p of decisionPlans)choice.add(new Option(`${p.feature||p.suggestedFeature||'方案'} · v${p.version} · ${new Date(p.approval.approvedAt).toLocaleString()}${p.id===run.approval?.planId?' · 当前方案':''}`,p.id));
      choice.value=decisionPlans.some(p=>p.id===desired)?desired:'';
    }).catch(()=>{});
  }
  resume.disabled = !run || isRunning || !['STOPPED', 'FAILED', 'INTERRUPTED'].includes(run.status);
  const budgetBox = document.getElementById('runBudgetBox');
  if (!run) {
    summary.textContent = '暂无运行记录。';
    if (budgetBox) budgetBox.replaceChildren();
    ledger.replaceChildren();
    document.getElementById('runArtifacts').replaceChildren();
    document.getElementById('runReviewProgress').replaceChildren();
    return;
  }
  if (budgetBox && window.ExecutionBudgetUI) {
    budgetBox.innerHTML =
      window.ExecutionBudgetUI.renderBudgetPauseBanner(run, 'run', () => refreshRuns()) +
      window.ExecutionBudgetUI.renderBudgetSummaryHtml(run) +
      window.ExecutionBudgetUI.renderCallAttemptsHtml(run.callLedger?.calls);
  }
  const statusLabels = { RUNNING: '运行中', APPROVED: '已完成验收', FAILED: '执行失败', STOPPED: '已停止',
    INTERRUPTED: '服务中断', NEEDS_ATTENTION: '等待人工决策', REJECTED_MAX_ROUNDS: '轮数用尽，尚未完成' };
  const pending = run.bugs.filter(b => b.status !== 'VERIFIED_CLOSED').length;
  const phaseLabels={DEV:'开发修复',TEST:'测试门禁',TARGET_REVIEW:'逐项定向复查',REVIEW:run.config.reviewMode==='whole-workspace-change'?'一次完整变更审核':'整体回归审核',CONTROLLER_REVIEW_HANDOFF:'控制器材料交接',COMPLETE:'验收完成'};
  summary.textContent = `${statusLabels[run.status] || run.status} · ${run.mode} · 阶段：${phaseLabels[run.phase]||run.phase}\n` +
    `第 ${run.round}/${run.maxRounds} 轮 · 待解决 ${pending} 项 · 连续验收通过 ${run.cleanRounds}/${run.config.cleanRoundsRequired} 轮\n` +
    `测试：${run.testGate?.status || '尚未执行'}${run.approval ? ` · 已批准方案 v${run.approval.version}` : ''}\n` +
    (run.error || run.lastReview?.summary || '正在准备任务');
  const status = document.getElementById('statusText');
  if (!discussionActive && (!isRunning || run.status === 'RUNNING')) {
    if (status) status.textContent = statusLabels[run.status] || run.status;
    document.getElementById('statusBadge').className = 'status-badge ' + (run.status === 'APPROVED' ? 'approved' : run.status === 'RUNNING' ? 'running' : 'waiting');
  }
  document.getElementById('roundBadge').style.display = 'inline-block';
  document.getElementById('currentRoundText').textContent = run.round;
  document.getElementById('maxRoundText').textContent = run.maxRounds;
  ledger.innerHTML = `<table class="issues-table"><thead><tr><th>Bug / 状态</th><th>位置 / 严重度</th><th>问题与验收条件</th><th>最新复核证据</th></tr></thead><tbody>${run.bugs.map(b => `<tr>
    <td>${escapeHtml(b.id)}<br>${escapeHtml(b.status)}</td>
    <td>${escapeHtml(b.file)}:${escapeHtml(b.lineRange)}<br>${escapeHtml(b.severity)}</td>
    <td>${escapeHtml(b.problem)}<hr>${escapeHtml(b.acceptance)}</td>
    <td>${escapeHtml(b.history.at(-1)?.evidence || b.evidence)}${reviewEvidenceUI.refs(b.history.at(-1)?.evidenceRefs||b.evidenceRefs,'runs',run.id)}</td></tr>`).join('')}</tbody></table>`;
  document.getElementById('runReviewProgress').innerHTML=`<p>无进展计数：${escapeHtml(String(run.progressCheckpoint?.stalledRounds||0))} / ${escapeHtml(String(run.config.maxNoProgressRounds||3))}。关闭已有问题或通过完整审核会重置计数。</p>`+
    reviewEvidenceUI.coverage(run.lastReview)+
    (run.testGate?`<p>最近测试：${escapeHtml(run.testGate.command)} · ${escapeHtml(run.testGate.status)} · 退出码 ${escapeHtml(String(run.testGate.exitCode))} ${reviewEvidenceUI.link('runs',run.id,run.testGate.artifact,'完整测试输出')}</p>`:'')+
    (run.acceptanceCriteria?.length?`<h4>已批准的验收条件</h4><table class="issues-table"><thead><tr><th>条件 / 验证方法</th><th>独立复核结果 / 证据</th></tr></thead><tbody>${run.acceptanceCriteria.map(c=>{const check=run.lastReview?.acceptanceChecks?.find(v=>v.id===c.id);return `<tr><td>${escapeHtml(c.id)} ${escapeHtml(c.criterion)}<br>${escapeHtml(c.verification)}</td><td>${escapeHtml({PASS:'通过',FAIL:'未通过',BLOCKED:'需人工决策'}[check?.result]||'尚未复核')}<br>${escapeHtml(check?.evidence||'')}${reviewEvidenceUI.refs(check?.evidenceRefs,'runs',run.id)}</td></tr>`;}).join('')}</tbody></table>`:'')+
    (run.attention?`<p class="audit-warning">${escapeHtml(run.attention.summary)}</p>`:'')+
    (run.targetedReviewHistory||[]).map(r=>`<article class="audit-verification"><h4>第 ${escapeHtml(r.round)} 轮定向复查</h4><p>${escapeHtml(r.summary)}</p>${r.verifications.map(v=>`<p>${escapeHtml(v.id)} · ${escapeHtml({RESOLVED:'满足验收条件',UNRESOLVED:'尚未解决',DISPUTED:'待人工处理争议'}[v.result]||v.result)}：${escapeHtml(v.evidence)}${reviewEvidenceUI.refs(v.evidenceRefs,'runs',run.id)}</p>`).join('')}${reviewEvidenceUI.link('runs',run.id,r.responseArtifact,'定向复查原始回答')}</article>`).join('')+
    `<details><summary>各轮进展依据</summary><pre>${escapeHtml(JSON.stringify(run.progressHistory||[],null,2))}</pre></details>`;
  document.getElementById('emptyTimeline').style.display = 'none';
  document.getElementById('roundsList').replaceChildren();
  for (const round of run.history) {
    const card = document.createElement('div'); card.className = 'round-card';
    const body = document.createElement('div'); body.className = 'card-section';
    body.textContent = `第 ${round.round} 轮 · ${round.reviewVerdict.verdict} — ${round.reviewVerdict.summary}`;
    const proof=document.createElement('div');proof.innerHTML=(round.changeEvidence?`<p>开发前源码指纹：${escapeHtml(round.changeEvidence.beforeSnapshot)}<br>开发后源码指纹：${escapeHtml(round.changeEvidence.afterSnapshot)}<br>${reviewEvidenceUI.link('runs',run.id,round.changeEvidence.artifact,'开发后 Git diff')}（相对 HEAD，含原有修改，不含未跟踪文件；${round.changeEvidence.available?'已记录':'不可用'}）</p>`:'')+reviewEvidenceUI.coverage(round.reviewVerdict)+reviewEvidenceUI.link('runs',run.id,round.testGate?.artifact,'本轮测试输出')+' '+reviewEvidenceUI.link('runs',run.id,round.reviewArtifact,'本轮审核原始回答');card.appendChild(body);card.appendChild(proof); document.getElementById('roundsList').appendChild(card);
  }
  fetch('/api/runs/' + run.id + '/artifacts').then(r => r.json()).then(names => {
    if (selectedRunId !== run.id || !Array.isArray(names)) return;
    const container = document.getElementById('runArtifacts'); container.replaceChildren();
    for (const name of names) {
      const link = document.createElement('a'); link.textContent = name;
      link.href = '/api/runs/' + run.id + '/artifacts?name=' + encodeURIComponent(name);
      link.target = '_blank'; link.rel = 'noopener'; container.appendChild(link);
    }
  }).catch(() => {});
}

setInterval(() => {
  const box = document.getElementById('runActivity');
  if (box && window.ReviewActivityUI) box.textContent = window.ReviewActivityUI.describe(window.reviewActivityRecord);
}, 1000);
async function resumeRun() {
  if (!selectedRunId) return;
  try {
    const response = await fetch('/api/runs/' + selectedRunId + '/resume', { method: 'POST' });
    const data = await response.json(); if (!response.ok) throw new Error(data.error);
    updateRunningState(true); await refreshRuns(); showToast('恢复后先重新测试和审查。', 'success');
  } catch (error) { showToast(error.message, 'error'); }
}
async function continueRunWithDecision() {
  if (!selectedRunRecord) return;
  try {
    const note = document.getElementById('runDecisionText').value.trim();
    if (!note) throw new Error('请填写人工决策依据。');
    const body = { note, extraRounds: Number(document.getElementById('runExtraRounds').value) };
    if (selectedRunRecord.mode === 'plan') {
      const plan=decisionPlansRunId===selectedRunId&&decisionPlans.find(p=>p.id===document.getElementById('runDecisionPlan').value);
      if (!plan) throw new Error('请先批准方案，并选择本次继续使用的版本。');
      body.planId = plan.id; body.approvalId = plan.approval.id;
    }
    const response = await fetch('/api/runs/' + selectedRunId + '/decision', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body)
    });
    const data = await response.json(); if (!response.ok) throw new Error(data.error);
    updateRunningState(true); await refreshRuns();
  } catch (error) { showToast(error.message, 'error'); }
}

let currentStoragePlan = null;

async function openStorageMaintenance() {
  const modal = document.getElementById('storageModal');
  if (modal) modal.style.display = 'flex';
  await refreshStorageMaintenance();
}

function closeStorageMaintenance() {
  const modal = document.getElementById('storageModal');
  if (modal) modal.style.display = 'none';
}

async function refreshStorageMaintenance() {
  const wsInput = document.getElementById('workspaceRoot');
  const ws = wsInput ? wsInput.value.trim() : '';
  const pendingEl = document.getElementById('storagePendingCount');
  const corruptEl = document.getElementById('storageCorruptedCount');
  const totalEl = document.getElementById('storageTotalCount');
  const planDetailsEl = document.getElementById('storagePlanDetails');
  const errorsListEl = document.getElementById('storageErrorsList');
  const btnApply = document.getElementById('btnApplyMigration');
  const resultEl = document.getElementById('storageActionResult');

  if (resultEl) resultEl.innerHTML = '';
  if (planDetailsEl) planDetailsEl.textContent = '正在获取诊断信息...';

  try {
    const res = await fetch(`/api/maintenance/storage?workspace=${encodeURIComponent(ws)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    currentStoragePlan = data.plan;

    const pendingCount = data.diagnostics?.summary?.pending ?? 0;
    const corruptedCount = data.diagnostics?.summary?.corrupted ?? 0;
    const totalCount = data.diagnostics?.summary?.totalRecords ?? 0;
    const activeOpId = data.plan?.activeOperationId;

    if (pendingEl) pendingEl.textContent = pendingCount;
    if (corruptEl) corruptEl.textContent = corruptedCount;
    if (totalEl) totalEl.textContent = totalCount;

    if (planDetailsEl) {
      if (data.plan?.entries?.length > 0) {
        let text = `<b>发现 ${data.plan.entries.length} 条待升级记录 (v0 ➔ v${data.plan.targetVersion})：</b><br>` +
          data.plan.entries.map(e => `• <code>[${escapeHtml(e.kind)}] ${escapeHtml(e.id.slice(0, 8))}...</code> (当前版本: v${e.from})`).join('<br>');
        if (activeOpId) {
          text += `<br><span style="color: var(--accent);">🔄 关联中断或未完成操作: <code>${escapeHtml(activeOpId)}</code></span>`;
        }
        planDetailsEl.innerHTML = text;
      } else if (corruptedCount > 0) {
        planDetailsEl.innerHTML = `<span style="color: #ff4d4f;">⚠️ 检测到 ${corruptedCount} 处存储异常或中断日志损坏${activeOpId ? ` (操作 ID: <code>${escapeHtml(activeOpId)}</code>)` : ''}，请先排查修复后再进行数据迁移。</span>`;
      } else if (activeOpId) {
        planDetailsEl.innerHTML = `<span style="color: var(--accent);">🔄 检测到未完成的迁移操作 (操作 ID: <code>${escapeHtml(activeOpId)}</code>)。所有业务记录已处于最新版本，可点击下方按钮完成最终状态确认。</span>`;
      } else {
        planDetailsEl.innerHTML = `<span style="color: var(--success, #52c41a);">✔ 所有记录均处于当前存储版本 (v${data.plan?.targetVersion || 1})，无需迁移。</span>`;
      }
    }

    if (errorsListEl) {
      if (data.diagnostics?.errors?.length > 0) {
        errorsListEl.innerHTML = `<b>⚠️ 发现 ${data.diagnostics.errors.length} 项损坏或异常记录：</b><br>` +
          data.diagnostics.errors.map(err => {
            const pathInfo = err.path ? ` <span style="font-size:11px; color:var(--text-muted);">(${escapeHtml(err.path)})</span>` : '';
            return `• <code>[${escapeHtml(err.kind || 'maintenance')}] ${escapeHtml(err.id || '未知')}</code> [${escapeHtml(err.code || 'ERROR')}]: ${escapeHtml(err.message || '')}${pathInfo}`;
          }).join('<br>');
      } else {
        errorsListEl.innerHTML = '';
      }
    }

    const canApply = (data.plan?.entries?.length > 0 || Boolean(activeOpId)) && corruptedCount === 0;
    if (btnApply) {
      btnApply.disabled = !canApply;
      btnApply.textContent = (activeOpId && !(data.plan?.entries?.length > 0)) ? '⚡ 完成挂起迁移' : '⚡ 执行显式迁移';
    }
  } catch (err) {
    if (planDetailsEl) planDetailsEl.textContent = `加载诊断失败: ${err.message}`;
    if (btnApply) btnApply.disabled = true;
  }
}

async function applyStorageMigration() {
  if (!currentStoragePlan || !currentStoragePlan.version) return;
  const btnApply = document.getElementById('btnApplyMigration');
  const resultEl = document.getElementById('storageActionResult');
  if (btnApply) btnApply.disabled = true;
  if (resultEl) resultEl.innerHTML = '<span style="color: var(--accent);">正在备份与执行迁移...</span>';

  try {
    const res = await fetch('/api/maintenance/migrate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: currentStoragePlan.version })
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

    if (resultEl) {
      resultEl.innerHTML = `<span style="color: var(--success, #52c41a);">✔ 成功迁移 ${data.result?.migrated || 0} 条记录！备份已安全保存至 <code>${escapeHtml(data.result?.backupDir)}</code></span>`;
    }
    showToast('存储迁移执行成功', 'success');
    await refreshStorageMaintenance();
  } catch (err) {
    if (resultEl) {
      resultEl.innerHTML = `<span style="color: #ff4d4f;">❌ 迁移失败: ${escapeHtml(err.message)}</span>`;
    }
    showToast(`迁移失败: ${err.message}`, 'error');
    if (btnApply) btnApply.disabled = false;
  }
}

// Global Exports
if (typeof window !== 'undefined') {
  window.openFolderPickerModal = openFolderPickerModal;
  window.closeFolderPickerModal = closeFolderPickerModal;
  window.navigateUpFolder = navigateUpFolder;
  window.confirmSelectedFolder = confirmSelectedFolder;
  window.openFolderPicker = openFolderPicker;
  window.openFolderModal = openFolderModal;
  window.closeFolderModal = closeFolderModal;
  window.navigateParentFolder = navigateParentFolder;
  window.confirmFolderSelection = confirmFolderSelection;
  window.showToast = showToast;
  window.startDiscussion = startDiscussion;
  window.approvePlanAndStart = approvePlanAndStart;
  window.startLoop = startLoop;
  window.stopLoop = stopLoop;
  window.fetchDiff = fetchDiff;
  window.copyDiffToClipboard = copyDiffToClipboard;
  window.switchTab = switchTab;
  window.toggleReqMode = toggleReqMode;
  window.openModelManager = openModelManager;
  window.closeModelManager = closeModelManager;
  window.saveModelsManager = saveModelsManager;
  window.onDevEffortChange = onDevEffortChange;
  window.onReviewEffortChange = onReviewEffortChange;
  window.syncModelsFromCli = syncModelsFromCli;
  window.reloadModelsConfig = loadModelsConfig;
  window.getStudioModelsConfig = () => modelsConfig;
  window.clearLogs = clearLogs;
  window.fetchSessions = fetchSessions;
  window.resetWorkspaceSessions = resetWorkspaceSessions;
  window.openStorageMaintenance = openStorageMaintenance;
  window.closeStorageMaintenance = closeStorageMaintenance;
  window.refreshStorageMaintenance = refreshStorageMaintenance;
  window.applyStorageMigration = applyStorageMigration;
}

'use strict';
(() => {
  const $ = id => document.getElementById(id);
  const esc = v => (typeof escapeHtml === 'function' ? escapeHtml(String(v ?? '')) : String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])));
  const MODE_KEY = 'studio_ui_view_mode';
  const CARD_KEY = 'studio_focus_card';
  const PROFILE_KEY = 'studio_selected_profile';
  const THEME_KEY = 'studio_ui_theme';
  const FONT_SIZE_KEY = 'studio_ui_font_size';
  const VALID_THEMES = ['dark', 'light-clean', 'light-warm', 'light-sky'];
  const VALID_FONT_SIZES = ['normal', 'large', 'xlarge'];
  const ALL_PROVIDERS = [
    { id: 'claude', label: 'Claude Code (claude)' },
    { id: 'codex', label: 'OpenAI Codex (codex)' },
    { id: 'antigravity', label: 'Google Antigravity (agy)' },
    { id: 'agy1', label: 'Google Antigravity 实例 1 (agy1)' },
    { id: 'copilot', label: 'GitHub Copilot (copilot)' },
    { id: 'pi', label: 'Pi Coding Agent (pi)' },
    { id: 'cursor', label: 'Cursor (cursor)' },
    { id: 'aider', label: 'Aider (aider)' },
    { id: 'mock', label: 'Mock 仿真 (零额度)' }
  ];
  const PLANNING_PROVIDER_IDS = ['claude', 'codex', 'antigravity', 'agy1', 'copilot', 'pi', 'mock'];
  const isAgyProvider = id => id === 'antigravity' || id === 'agy1';
  const AUDIT_PROVIDER_IDS = ['claude', 'codex', 'copilot', 'pi', 'mock'];

  let viewMode = 'focus'; // 'focus' | 'expert'
  let activeTheme = 'dark';
  let activeFontSize = 'normal';
  let activeCard = 'review'; // 'discuss' | 'review' | 'loop'
  let profiles = [];
  let modelsCatalog = null;
  let selectedProfileId = '';
  let workspaceChanges = null;
  let reviewScopeMode = 'git-diff'; // 'git-diff' | 'full' | 'custom'
  let latestDiscuss = null;
  let latestAudit = null;
  let latestRun = null;
  let busy = false;
  let editingProfileId = null;
  let editingDraft = null;
  let profileEditorTab = 'visual'; // 'visual' | 'json'
  let lastStageSignature = '';
  let realtimeTimer = null;
  let detectedWorkspaceForCmd = '';
  let instanceInfo = null;
  let spawningInstance = false;
  const baseDocumentTitle = (typeof document !== 'undefined' && document.title) ? document.title : 'Dual-Agent Studio';

  async function loadInstanceInfo() {
    try {
      const info = await api('/api/instance');
      if (!info || typeof info !== 'object' || !info.port) return;
      instanceInfo = info;
      const badge = $('instanceBadge');
      const label = info.isPrimary
        ? `主实例 :${info.port}`
        : (String(info.name || '').includes(String(info.port)) ? info.name : `${info.name} :${info.port}`);
      if (badge) {
        badge.textContent = label;
        badge.classList.toggle('secondary', !info.isPrimary);
        badge.title = [
          `实例: ${label} (PID ${info.pid || '-'})`,
          `数据目录（独立历史与项目列表）: ${info.dataDir || ''}`,
          `团队预设目录（${info.sharedProfiles ? '共享主目录' : '当前目录'}）: ${info.profilesDir || ''}`
        ].join('\n');
      }
      if (typeof document !== 'undefined') {
        document.title = `[${label}] ${baseDocumentTitle}`;
      }
    } catch {}
  }

  async function spawnNewInstance() {
    if (spawningInstance) return null;
    spawningInstance = true;
    const btns = [$('btnNewInstance'), $('btnModalSpawnInstance')].filter(Boolean);
    const prevTexts = btns.map(b => b.textContent);
    for (const b of btns) {
      b.disabled = true;
      b.textContent = '⏳ 启动中...';
    }
    let popup = null;
    try {
      if (typeof window !== 'undefined' && typeof window.open === 'function') {
        popup = window.open('about:blank', '_blank');
      }
    } catch {
      popup = null;
    }
    try {
      const res = await api('/api/instances/spawn', {});
      const targetUrl = res.url || `http://localhost:${res.port}`;
      if (popup && !popup.closed) {
        popup.location.href = targetUrl;
        showToast?.(`已启动新实例 ${res.name || `:${res.port}`}（团队预设共享，项目与历史独立）`, 'success', 4500);
      } else {
        showToast?.(`新实例已启动：${targetUrl}（浏览器拦截了弹窗，请手动在新标签页打开）`, 'info', 7000);
      }
      if ($('instanceManagerModal')?.style?.display === 'flex') {
        refreshInstanceList();
      }
      return res;
    } catch (err) {
      try { if (popup && !popup.closed) popup.close(); } catch {}
      showToast?.(`新开实例失败: ${err.message}`, 'error', 5000);
      return null;
    } finally {
      spawningInstance = false;
      btns.forEach((b, i) => {
        b.disabled = false;
        b.textContent = prevTexts[i] || '➕ 新开实例';
      });
    }
  }

  async function refreshInstanceList() {
    const box = $('instanceListBox');
    if (!box) return;
    box.innerHTML = '<div class="wb-meta">正在探测运行中的实例...</div>';
    try {
      const data = await api('/api/instances');
      const list = Array.isArray(data.instances) ? data.instances : [];
      const curPort = data.current?.port || instanceInfo?.port;
      if (!list.length) {
        box.innerHTML = '<div class="wb-meta">暂无运行中的实例记录</div>';
        return;
      }
      box.innerHTML = list.map(item => {
        const isCurrent = item.port === curPort;
        const badgeText = item.isPrimary ? '主实例' : '副实例';
        const openBtn = isCurrent
          ? '<span class="wb-meta">当前页面</span>'
          : `<button type="button" class="btn btn-sm btn-secondary inst-open-btn" data-url="${esc(item.url)}">↗ 打开</button>`;
        const stopBtn = item.isPrimary
          ? ''
          : `<button type="button" class="btn btn-sm btn-danger inst-stop-btn" data-port="${esc(item.port)}">⏹ 关闭</button>`;
        return `
          <div class="inst-row ${isCurrent ? 'current' : ''}">
            <div class="inst-row-info">
              <div><b>${esc(item.name)}</b> <span class="wb-meta">(${badgeText} · :${esc(item.port)} · PID ${esc(item.pid)})</span></div>
              <div class="wb-meta inst-path" title="${esc(item.dataDir)}">数据目录: ${esc(item.dataDir)}</div>
            </div>
            <div class="inst-row-actions">
              ${openBtn}
              ${stopBtn}
            </div>
          </div>`;
      }).join('');
      box.querySelectorAll('.inst-open-btn').forEach(el => {
        el.addEventListener('click', () => {
          if (typeof window !== 'undefined' && typeof window.open === 'function') {
            window.open(el.dataset.url, '_blank');
          }
        });
      });
      box.querySelectorAll('.inst-stop-btn').forEach(el => {
        el.addEventListener('click', async () => {
          const targetPort = Number(el.dataset.port);
          el.disabled = true;
          try {
            await api('/api/instances/stop', { port: targetPort });
            showToast?.(`已关闭副实例 :${targetPort}`, 'success', 3500);
            if (targetPort === curPort) {
              closeInstanceManager();
            } else {
              await refreshInstanceList();
            }
          } catch (err) {
            el.disabled = false;
            const hint = /WORKFLOW_BUSY/.test(err.message)
              ? '该副实例正在执行任务，请先在其页面点击停止任务后再关闭。'
              : err.message;
            showToast?.(`关闭副实例失败: ${hint}`, 'error', 5000);
          }
        });
      });
    } catch (err) {
      box.innerHTML = `<div class="wb-meta">获取实例列表失败: ${esc(err.message)}</div>`;
    }
  }

  async function openInstanceManager() {
    const modal = $('instanceManagerModal');
    if (!modal) return;
    modal.style.display = 'flex';
    await refreshInstanceList();
  }

  function closeInstanceManager() {
    const modal = $('instanceManagerModal');
    if (modal) modal.style.display = 'none';
  }

  async function api(url, body) {
    const res = await fetch(url, body === undefined ? {} : {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  function currentWorkspace() {
    return ($('wbWorkspace')?.value || $('workspaceRoot')?.value || '').trim();
  }

  function currentProfile() {
    return profiles.find(p => p.id === selectedProfileId) || profiles.find(p => p.default) || profiles[0] || null;
  }

  function currentVerifyCommand() {
    const raw = ($('wbVerifyCommand')?.value || '').trim();
    return raw && raw !== 'exit 0' ? raw : '';
  }

  function applyTheme(theme) {
    activeTheme = VALID_THEMES.includes(theme) ? theme : 'dark';
    try { localStorage.setItem(THEME_KEY, activeTheme); } catch {}
    if (document.body) {
      if (document.body.dataset) document.body.dataset.theme = activeTheme;
      document.body.classList.toggle('dark-theme', activeTheme === 'dark');
      document.body.classList.toggle('light-theme', activeTheme !== 'dark');
    }
    const sel = $('themeSelect');
    if (sel && sel.value !== activeTheme) sel.value = activeTheme;
  }

  function applyFontSize(size) {
    activeFontSize = VALID_FONT_SIZES.includes(size) ? size : 'normal';
    try { localStorage.setItem(FONT_SIZE_KEY, activeFontSize); } catch {}
    if (document.body && document.body.dataset) {
      document.body.dataset.fontSize = activeFontSize;
    }
    const sel = $('fontSizeSelect');
    if (sel && sel.value !== activeFontSize) sel.value = activeFontSize;
  }

  function applyViewMode(mode) {
    viewMode = mode === 'expert' ? 'expert' : 'focus';
    try { localStorage.setItem(MODE_KEY, viewMode); } catch {}
    document.body.classList.toggle('focus-mode', viewMode === 'focus');
    const btnFocus = $('btnViewFocus');
    const btnExpert = $('btnViewExpert');
    if (btnFocus) btnFocus.classList.toggle('active', viewMode === 'focus');
    if (btnExpert) btnExpert.classList.toggle('active', viewMode === 'expert');
    if (viewMode === 'focus') {
      syncWorkspaceFromLegacy();
      refreshWorkbench(true);
    }
  }

  function selectCard(card) {
    if (!['discuss', 'review', 'loop'].includes(card)) return;
    activeCard = card;
    try { localStorage.setItem(CARD_KEY, card); } catch {}
    document.querySelectorAll('.wb-mode-card').forEach(el => {
      el.classList.toggle('active', el.dataset.card === card);
    });
    for (const id of ['wbComposerDiscuss', 'wbComposerReview', 'wbComposerLoop']) {
      const el = $(id);
      if (el) el.hidden = id !== `wbComposer${card[0].toUpperCase()}${card.slice(1)}`;
    }
    renderStage(true);
  }

  function syncWorkspaceFromLegacy() {
    const legacy = $('workspaceRoot')?.value?.trim() || '';
    const wbInput = $('wbWorkspace');
    if (wbInput && document.activeElement !== wbInput && wbInput.value.trim() !== legacy) {
      wbInput.value = legacy;
    }
    renderRecentPills();
  }

  function setWorkbenchWorkspace(wsPath) {
    const trimmed = (wsPath || '').trim();
    const wbInput = $('wbWorkspace');
    if (wbInput) wbInput.value = trimmed;
    if (typeof setWorkspace === 'function') {
      setWorkspace(trimmed, true);
    } else if ($('workspaceRoot')) {
      $('workspaceRoot').value = trimmed;
    }
    lastStageSignature = '';
    refreshWorkspaceChanges();
    refreshWorkbench(true);
  }

  function renderRecentPills() {
    const target = $('wbRecentProjects');
    const source = $('recentProjects');
    if (!target || !source) return;
    const current = currentWorkspace().toLowerCase().replace(/\\/g, '/');
    target.replaceChildren();
    source.querySelectorAll('.recent-badge').forEach(badge => {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'wb-chip' + ((badge.title || '').toLowerCase().replace(/\\/g, '/') === current ? ' active' : '');
      pill.textContent = badge.textContent;
      pill.title = badge.title;
      pill.onclick = () => setWorkbenchWorkspace(badge.title);
      target.appendChild(pill);
    });
  }

  async function loadProfiles() {
    try {
      profiles = await api('/api/profiles');
      let saved = '';
      try { saved = localStorage.getItem(PROFILE_KEY) || ''; } catch {}
      selectedProfileId = profiles.some(p => p.id === saved)
        ? saved
        : (profiles.find(p => p.default)?.id || profiles[0]?.id || '');
      renderProfileSelector();
    } catch (err) {
      console.error('Failed to load profiles:', err);
    }
  }

  function renderProfileSelector() {
    const sel = $('wbProfileSelect');
    if (!sel) return;
    sel.replaceChildren();
    for (const p of profiles) {
      const opt = new Option(`${p.name}${p.default ? ' ★' : ''}`, p.id);
      sel.add(opt);
    }
    if (selectedProfileId) sel.value = selectedProfileId;
    renderProfileSummary();
  }

  function renderProfileSummary() {
    const box = $('wbProfileSummary');
    const p = currentProfile();
    if (!box || !p) return;
    const sevs = p.loopDefaults?.blockingSeverities?.join('/') || 'ALL';
    box.innerHTML =
      `<span class="wb-tag">🛠️ 开发: ${esc(p.dev.provider)}${p.dev.model ? '/' + esc(p.dev.model) : ''}</span>` +
      `<span class="wb-tag">🔍 复审: ${esc(p.reviewer.provider)}${p.reviewer.model ? '/' + esc(p.reviewer.model) : ''}</span>` +
      `<span class="wb-tag">💬 讨论: ${p.planners.length} 位</span>` +
      `<span class="wb-tag">👥 并发审: ${p.auditors.length} 位</span>` +
      `<span class="wb-tag">🚦 阻断: ${esc(sevs)}</span>`;
    const sevSel = $('wbBlockingSeverities');
    if (sevSel) {
      const key = p.loopDefaults?.blockingSeverities ? p.loopDefaults.blockingSeverities.join(',') : 'ALL';
      if ([...sevSel.options].some(o => o.value === key)) sevSel.value = key;
    }
    const noTest = $('wbAllowNoTest');
    if (noTest) noTest.checked = !!p.loopDefaults?.allowNoTestGate;
  }

  async function refreshWorkspaceChanges() {
    const ws = currentWorkspace();
    const badge = $('wbGitBadge');
    const cmdBadge = $('wbVerifyBadge');
    const cmdInput = $('wbVerifyCommand');
    if (!ws) {
      workspaceChanges = null;
      detectedWorkspaceForCmd = '';
      if (badge) badge.textContent = '请先选择项目目录';
      if (cmdBadge) cmdBadge.textContent = '';
      return;
    }
    try {
      const [changes, detected] = await Promise.all([
        api('/api/workspace-changes?workspace=' + encodeURIComponent(ws)).catch(() => null),
        api('/api/detect-workspace', { workspaceRoot: ws }).catch(() => null)
      ]);
      if (ws !== currentWorkspace()) return;
      workspaceChanges = changes;
      if (badge) {
        if (!changes) badge.textContent = '无法读取工作区改动';
        else if (!changes.isGit) badge.textContent = '非 Git 仓库（请选全工程或自定义范围）';
        else if (changes.files.length) badge.textContent = `Git ${changes.source === 'working-tree' ? '未提交改动' : '最近提交'}: ${changes.files.length} 个文件`;
        else badge.textContent = 'Git 工作区干净（无改动）';
      }
      if (detected) {
        const recommended = detected.verifyCommand && detected.verifyCommand !== 'exit 0' ? detected.verifyCommand : '';
        if (cmdInput && detectedWorkspaceForCmd !== ws && document.activeElement !== cmdInput) {
          cmdInput.value = recommended;
          detectedWorkspaceForCmd = ws;
        }
        if (cmdBadge) {
          cmdBadge.textContent = recommended
            ? `已探测 (${detected.framework || 'Auto'})`
            : '未探测到测试框架（可手动填写或勾选跳过）';
        }
      }
    } catch {
      if (badge) badge.textContent = '无法读取工作区改动';
    }
  }

  function setReviewScopeMode(mode) {
    reviewScopeMode = mode;
    document.querySelectorAll('.wb-scope-pill').forEach(el => {
      el.classList.toggle('active', el.dataset.scope === mode);
    });
    const customBox = $('wbCustomScopeBox');
    if (customBox) customBox.hidden = mode !== 'custom';
  }

  function computeStageSignature() {
    if (activeCard === 'discuss') {
      const r = latestDiscuss;
      return JSON.stringify(['discuss', busy, r ? [r.id, r.status, r.phase, r.updatedAt, r.version, r.error, r.planId] : null]);
    }
    if (activeCard === 'review') {
      const a = latestAudit;
      return JSON.stringify(['review', busy, a ? [a.id, a.status, a.updatedAt, a.error, (a.findings || []).length, (a.reviewers || []).map(x => `${x.status}:${x.report?.findings?.length ?? 0}`)] : null]);
    }
    const run = latestRun;
    return JSON.stringify(['loop', busy, run ? [run.id, run.status, run.phase, run.round, run.updatedAt, run.error, run.testGate?.status, (run.bugs || []).map(b => `${b.id}:${b.status}`), (run.history || []).length] : null]);
  }

  function captureStageUiState(stage) {
    const state = {
      quickNote: $('wbQuickNote')?.value ?? null,
      loopDecisionNote: $('wbLoopDecisionNote')?.value ?? null,
      questionAnswers: {},
      detailsOpen: {},
      activeId: document.activeElement?.id || null,
      activeQid: document.activeElement?.dataset?.qid || null,
      selectionStart: typeof document.activeElement?.selectionStart === 'number' ? document.activeElement.selectionStart : null,
      selectionEnd: typeof document.activeElement?.selectionEnd === 'number' ? document.activeElement.selectionEnd : null
    };
    stage.querySelectorAll('.wb-q-input').forEach(inp => {
      if (inp.dataset.qid) state.questionAnswers[inp.dataset.qid] = inp.value;
    });
    stage.querySelectorAll('details[data-detail-key]').forEach(el => {
      state.detailsOpen[el.dataset.detailKey] = el.open;
    });
    return state;
  }

  function restoreStageUiState(stage, state) {
    if (!state) return;
    if (state.quickNote !== null && $('wbQuickNote')) $('wbQuickNote').value = state.quickNote;
    if (state.loopDecisionNote !== null && $('wbLoopDecisionNote')) $('wbLoopDecisionNote').value = state.loopDecisionNote;
    stage.querySelectorAll('.wb-q-input').forEach(inp => {
      const qid = inp.dataset.qid;
      if (qid && Object.prototype.hasOwnProperty.call(state.questionAnswers, qid)) {
        inp.value = state.questionAnswers[qid];
      }
    });
    stage.querySelectorAll('details[data-detail-key]').forEach(el => {
      const k = el.dataset.detailKey;
      if (Object.prototype.hasOwnProperty.call(state.detailsOpen, k)) {
        el.open = state.detailsOpen[k];
      }
    });
    let refocus = null;
    if (state.activeId && $(state.activeId)) refocus = $(state.activeId);
    else if (state.activeQid) refocus = stage.querySelector(`.wb-q-input[data-qid="${CSS.escape ? CSS.escape(state.activeQid) : state.activeQid}"]`);
    if (refocus && typeof refocus.focus === 'function') {
      refocus.focus();
      if (state.selectionStart !== null && typeof refocus.setSelectionRange === 'function') {
        try { refocus.setSelectionRange(state.selectionStart, state.selectionEnd ?? state.selectionStart); } catch {}
      }
    }
  }

  async function refreshWorkbench(forceRender = false) {
    const ws = currentWorkspace();
    renderRecentPills();
    if (!ws) {
      latestDiscuss = null;
      latestAudit = null;
      latestRun = null;
      renderStage(forceRender);
      return;
    }
    try {
      const [status, discussions, audits, runs] = await Promise.all([
        api('/api/status?workspace=' + encodeURIComponent(ws)).catch(() => null),
        api('/api/planning?workspace=' + encodeURIComponent(ws)).catch(() => []),
        api('/api/audits?workspace=' + encodeURIComponent(ws)).catch(() => []),
        api('/api/runs?workspace=' + encodeURIComponent(ws)).catch(() => [])
      ]);
      if (ws !== currentWorkspace()) return;
      busy = !!status?.isRunning;
      const stopBtn = $('wbBtnStop');
      if (stopBtn) stopBtn.disabled = !busy;
      latestDiscuss = Array.isArray(discussions) ? (discussions[0] || null) : null;
      latestAudit = Array.isArray(audits) ? (audits[0] || null) : null;
      latestRun = Array.isArray(runs) ? (runs[0] || null) : null;
      renderStage(forceRender);
    } catch (err) {
      console.error('Workbench refresh error:', err);
    }
  }

  function renderStage(force = false) {
    const stage = $('wbStage');
    if (!stage) return;
    const sig = computeStageSignature();
    if (!force && sig === lastStageSignature) {
      updateActionButtons();
      return;
    }
    const prevState = captureStageUiState(stage);
    lastStageSignature = sig;
    if (activeCard === 'discuss') renderDiscussStage(stage);
    else if (activeCard === 'review') renderReviewStage(stage);
    else renderLoopStage(stage);
    restoreStageUiState(stage, prevState);
    updateActionButtons();
  }

  function updateActionButtons() {
    for (const id of ['wbBtnStartDiscuss', 'wbBtnStartReview', 'wbBtnStartLoop']) {
      const el = $(id);
      if (el) el.disabled = busy;
    }
    const stopBtn = $('wbBtnStop');
    if (stopBtn) stopBtn.disabled = !busy;
  }

  function renderDiscussStage(stage) {
    const r = latestDiscuss;
    if (!r) {
      stage.innerHTML = `<div class="wb-empty">💬 输入一个想法或设计难题，多个异构模型会先读源码、各自提案、交叉质询并自动收敛出 1 份推荐方案，你只需最后拍板即可。</div>`;
      return;
    }
    const phaseOrder = ['INVESTIGATE', 'PROPOSE', 'CHALLENGE', 'SYNTHESIZE', 'HUMAN_DECISION'];
    const phaseNames = { PREFLIGHT: '环境检查', INVESTIGATE: '源码调查', PROPOSE: '独立提案', CHALLENGE: '交叉质询', SYNTHESIZE: '方案收敛', HUMAN_DECISION: '等待拍板' };
    const statusMap = { RUNNING: '讨论进行中', READY: '已收敛 · 等你拍板', APPROVED: '已批准锁定', FAILED: '讨论失败', STOPPED: '已停止', INTERRUPTED: '已中断', INVALIDATED: '源码变化已失效' };
    const activeIdx = phaseOrder.indexOf(r.phase);
    const stepper = phaseOrder.map((ph, i) => {
      const cls = r.status === 'APPROVED' || (activeIdx > i) || (r.status === 'READY' && i < 4) ? 'done' : (r.phase === ph ? 'current' : '');
      return `<div class="wb-step ${cls}"><span class="wb-step-dot"></span><span>${esc(phaseNames[ph])}</span></div>`;
    }).join('');

    const syn = r.synthesis;
    const allProposals = (r.members || []).flatMap(m => m.proposal?.proposals || []);
    const questionsHtml = (r.questions || []).length
      ? `<div class="wb-subcard"><h5>❓ 需要你确认的关键问题（${r.questions.length}）</h5>${r.questions.map(q =>
          `<label class="wb-q-row"><span>${esc(q.id)} · ${esc(q.question)}</span><input type="text" class="wb-q-input" data-qid="${esc(q.id)}" placeholder="留空则按推荐方案或下方备注处理"></label>`
        ).join('')}</div>`
      : '';

    const decisionBar = r.status === 'READY'
      ? `<div class="wb-decision-bar">
          <div class="wb-subcard">
            <label for="wbQuickNote">你的拍板备注 / 补充要求（可选，留空直接按推荐方案执行）</label>
            <input id="wbQuickNote" type="text" placeholder="例如：采纳推荐方案，注意保持向后兼容，不引入新依赖">
          </div>
          ${questionsHtml}
          <div class="wb-btn-row">
            <button type="button" class="btn btn-primary" id="wbBtnQuickApproveLaunch" ${busy ? 'disabled' : ''}>🚀 一键采纳并启动无人闭环</button>
            <button type="button" class="btn btn-secondary" id="wbBtnQuickApproveOnly" ${busy ? 'disabled' : ''}>✅ 仅锁定方案（我手动实现）</button>
            <button type="button" class="btn btn-secondary" id="wbBtnQuickRefine" ${busy ? 'disabled' : ''}>💬 按备注再讨论一轮</button>
          </div>
        </div>`
      : (r.status === 'APPROVED' && r.decision?.finalPlan
        ? `<div class="wb-btn-row" style="margin-top:12px;">
            <button type="button" class="btn btn-primary" id="wbBtnLaunchApproved" ${busy ? 'disabled' : ''}>🚀 用此已批准方案启动无人闭环</button>
            <button type="button" class="btn btn-secondary" id="wbBtnCopyPlan">📋 复制方案 Markdown</button>
          </div>`
        : '');

    stage.innerHTML = `
      <div class="wb-stage-head">
        <div>
          <h4>💬 ${esc(r.feature || '多模型方案讨论')}</h4>
          <span class="wb-meta">状态: <b>${esc(statusMap[r.status] || r.status)}</b> · 当前阶段: ${esc(phaseNames[r.phase] || r.phase)} · 成员: ${(r.members || []).map(m => esc(`${m.name}(${m.provider})`)).join(' / ')}</span>
        </div>
        <span class="wb-pill status-${esc(String(r.status || '').toLowerCase())}">${esc(statusMap[r.status] || r.status)}</span>
      </div>
      <div class="wb-stepper">${stepper}</div>
      ${r.error ? `<div class="wb-alert error">⚠️ ${esc(r.error)}</div>` : ''}
      ${syn ? `
        <div class="wb-highlight-card">
          <h5>✨ 多模型收敛推荐结论</h5>
          <p>${esc(syn.recommendedSummary)}</p>
          ${syn.tradeoffs?.length ? `<div class="wb-tradeoffs"><b>关键权衡：</b><ul>${syn.tradeoffs.map(t => `<li>${esc(t)}</li>`).join('')}</ul></div>` : ''}
          <details data-detail-key="discuss-unified" open style="margin-top:8px;"><summary>📋 推荐实施方案正文</summary><pre class="wb-pre">${esc(syn.unifiedPlan)}</pre></details>
        </div>` : ''}
      ${decisionBar}
      <details data-detail-key="discuss-raw" style="margin-top:12px;"><summary>查看原始提案与交叉质询（${allProposals.length} 项提案）</summary>
        <div class="wb-details-list">
          ${allProposals.map(p => `<div class="wb-mini-card"><b>${esc(p.id)} · ${esc(p.title)}</b> <span class="wb-meta">(${esc(p.author)})</span><p>${esc(p.approach)}</p><p class="wb-meta">风险: ${esc(p.risks)}</p></div>`).join('') || '<p class="wb-meta">暂无提案</p>'}
        </div>
      </details>
    `;

    $('wbBtnQuickApproveLaunch')?.addEventListener('click', () => quickApproveDiscuss(true));
    $('wbBtnQuickApproveOnly')?.addEventListener('click', () => quickApproveDiscuss(false));
    $('wbBtnQuickRefine')?.addEventListener('click', () => refineDiscuss());
    $('wbBtnLaunchApproved')?.addEventListener('click', () => launchFromApprovedDiscuss(r));
    $('wbBtnCopyPlan')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(r.decision?.finalPlan || '');
        showToast('已复制实施方案到剪贴板', 'success');
      } catch (e) { showToast('复制失败: ' + e.message, 'error'); }
    });
  }

  function renderReviewStage(stage) {
    const a = latestAudit;
    if (!a) {
      stage.innerHTML = `<div class="wb-empty">👥 写完一段功能后，点上方「并发启动多模型审核」，多个异构模型会并行只读体检，并支持一键把高危问题直接扔进无人修复闭环。</div>`;
      return;
    }
    const statusMap = { RUNNING: '并发审核中', COMPLETED: '审核完成', PARTIAL: '部分完成', FAILED: '审核失败', STOPPED: '已停止', INTERRUPTED: '已中断', INVALIDATED: '源码变化已失效' };
    const findings = a.findings || [];
    const highList = findings.filter(f => ['CRITICAL', 'HIGH'].includes(f.severity) && f.category !== 'QUESTION');
    const medList = findings.filter(f => f.severity === 'MEDIUM' && f.category !== 'QUESTION');
    const lowList = findings.filter(f => f.severity === 'LOW' && f.category !== 'QUESTION');
    const qList = findings.filter(f => f.category === 'QUESTION');

    const reviewerPills = (a.reviewers || []).map(rev => {
      const icon = rev.status === 'COMPLETED' ? '✅' : rev.status === 'RUNNING' ? '⏳' : rev.status === 'FAILED' ? '❌' : '⏸️';
      const count = rev.report?.findings?.length ?? 0;
      return `<span class="wb-tag">${icon} ${esc(rev.name)} (${esc(rev.provider)}/${esc(rev.model || '默认')}) · ${count} 发现</span>`;
    }).join('');

    const canQuickRepair = ['COMPLETED', 'PARTIAL', 'STOPPED', 'INTERRUPTED'].includes(a.status);
    const renderGroup = (key, title, items, cls, open) => {
      if (!items.length) return '';
      return `<details data-detail-key="${esc(key)}" class="wb-finding-group ${cls}" ${open ? 'open' : ''}>
        <summary>${title}（${items.length}）</summary>
        ${items.map(f => `
          <div class="wb-finding-item">
            <div class="wb-finding-head">
              <span class="wb-sev sev-${esc(f.severity.toLowerCase())}">${esc(f.severity)}</span>
              <span class="wb-cat">${esc(f.category)}</span>
              <code>${esc(f.file)}${f.lineRange ? ':' + esc(f.lineRange) : ''}</code>
              <span class="wb-meta">来源: ${(f.sources || []).map(s => esc(s.reviewerName || s.provider)).join(', ') || '审核员'}</span>
            </div>
            <div class="wb-finding-body"><b>${esc(f.problem)}</b><p>${esc(f.evidence)}</p>${f.fixSuggestion ? `<p class="wb-meta">建议: ${esc(f.fixSuggestion)}</p>` : ''}</div>
          </div>`).join('')}
      </details>`;
    };

    const needsTestGateHint = !currentVerifyCommand() && !($('wbAllowNoTest')?.checked);

    stage.innerHTML = `
      <div class="wb-stage-head">
        <div>
          <h4>👥 ${esc(a.feature || '并行多模型审核')}</h4>
          <span class="wb-meta">范围: ${esc(a.scope || '')}</span>
        </div>
        <span class="wb-pill status-${esc(String(a.status || '').toLowerCase())}">${esc(statusMap[a.status] || a.status)}</span>
      </div>
      <div class="wb-tag-row">${reviewerPills}</div>
      ${a.error ? `<div class="wb-alert error">⚠️ ${esc(a.error)}</div>` : ''}
      ${canQuickRepair && (highList.length || medList.length) ? `
        <div class="wb-action-banner">
          <div>
            <div><b>发现汇总：</b>🔴 高危 ${highList.length} 项 · 🟡 中危 ${medList.length} 项 · ⚪ 低危 ${lowList.length} 项 · ❓ 业务问题 ${qList.length} 项</div>
            ${needsTestGateHint ? `<div class="wb-meta" style="margin-top:4px;">💡 当前仓库未探测到测试命令，一键修复前请先 <button type="button" class="btn btn-sm btn-secondary" id="wbBtnGotoTestGate" style="padding:1px 7px;font-size:11px;">⚙️ 去「无人闭环」配置测试命令或勾选跳过</button></div>` : ''}
          </div>
          <div class="wb-btn-row">
            ${highList.length ? `<button type="button" class="btn btn-primary" id="wbBtnRepairHigh" ${busy ? 'disabled' : ''}>🔧 一键自动修复高危问题并复审（${highList.length}）</button>` : ''}
            ${(highList.length + medList.length) > 0 ? `<button type="button" class="btn btn-secondary" id="wbBtnRepairMed" ${busy ? 'disabled' : ''}>🔧 自动修复全部中高危并复审（${highList.length + medList.length}）</button>` : ''}
          </div>
        </div>` : (a.status === 'COMPLETED' && !findings.length ? `<div class="wb-alert success">✅ 所有并发审核员均未发现阻断性问题。</div>` : '')}
      ${renderGroup('rev-high', '🔴 高危阻断（CRITICAL / HIGH）', highList, 'group-high', true)}
      ${renderGroup('rev-med', '🟡 中危问题（MEDIUM）', medList, 'group-med', !highList.length)}
      ${renderGroup('rev-low', '⚪ 低危 / 优化建议（LOW）', lowList, 'group-low', false)}
      ${renderGroup('rev-q', '❓ 待业务确认（QUESTION）', qList, 'group-q', false)}
    `;

    $('wbBtnGotoTestGate')?.addEventListener('click', () => {
      selectCard('loop');
      $('wbVerifyCommand')?.focus();
    });
    $('wbBtnRepairHigh')?.addEventListener('click', () => quickRepairAudit(a.id, ['CRITICAL', 'HIGH']));
    $('wbBtnRepairMed')?.addEventListener('click', () => quickRepairAudit(a.id, ['CRITICAL', 'HIGH', 'MEDIUM']));
  }

  function renderLoopStage(stage) {
    const run = latestRun;
    if (!run) {
      stage.innerHTML = `<div class="wb-empty">🚀 启动无人值守闭环后，系统会自动执行「开发实现 → 测试门禁 → 独立审核 → 修复 → 复审」，直到达到严重度通过门槛，中间无需人工干预。</div>`;
      return;
    }
    const phaseOrder = ['DEV', 'TEST', 'REVIEW', 'DECIDE', 'COMPLETE'];
    const phaseNames = { DEV: '实现 / 修复', TEST: '测试门禁', TARGET_REVIEW: '定向复查', REVIEW: '独立审核', DECIDE: '收敛判定', COMPLETE: '验收交付', CONTROLLER_REVIEW_HANDOFF: '交接等待' };
    const statusMap = { RUNNING: '自动运行中', APPROVED: '✅ 已验收通过', FAILED: '执行失败', STOPPED: '已停止', INTERRUPTED: '已中断', NEEDS_ATTENTION: '需要你拍板', REJECTED_MAX_ROUNDS: '达到轮次上限' };
    const activePhase = run.phase === 'TARGET_REVIEW' ? 'REVIEW' : run.phase;
    const activeIdx = phaseOrder.indexOf(activePhase);
    const stepper = phaseOrder.map((ph, i) => {
      const cls = run.status === 'APPROVED' || activeIdx > i ? 'done' : (activePhase === ph ? 'current' : '');
      return `<div class="wb-step ${cls}"><span class="wb-step-dot"></span><span>${esc(phaseNames[ph])}</span></div>`;
    }).join('');

    const blockingSevs = run.config?.blockingSeverities || null;
    const openBugs = (run.bugs || []).filter(b => b.status !== 'VERIFIED_CLOSED');
    const blockingBugs = blockingSevs ? openBugs.filter(b => blockingSevs.includes(b.severity)) : openBugs;
    const nonBlockingBugs = blockingSevs ? openBugs.filter(b => !blockingSevs.includes(b.severity)) : [];
    const closedBugs = (run.bugs || []).filter(b => b.status === 'VERIFIED_CLOSED');

    const escalation = ['NEEDS_ATTENTION', 'REJECTED_MAX_ROUNDS'].includes(run.status)
      ? `<div class="wb-decision-bar">
          <div class="wb-alert warn">⚖️ 闭环暂停（${esc(run.error || run.attention?.summary || '需要人工决策')}）</div>
          <div class="wb-subcard">
            <label for="wbLoopDecisionNote">回复一句指示，让闭环继续自动跑完</label>
            <input id="wbLoopDecisionNote" type="text" placeholder="例如：先按最小改动修复高危项，忽略非核心重构">
          </div>
          <button type="button" class="btn btn-primary" id="wbBtnLoopContinue" ${busy ? 'disabled' : ''}>▶ 提交指示并继续闭环</button>
        </div>` : '';

    const isWholeFailed = run.status === 'FAILED' && run.config?.reviewMode === 'whole-workspace-change' && !!run.wholeReviewAttempt;
    const isContradictoryReview = /WHOLE_REVIEW_APPROVAL_CONTRADICTORY/.test(String(run.error || ''));
    const canResume = ['STOPPED', 'FAILED', 'INTERRUPTED'].includes(run.status) && !isWholeFailed;

    stage.innerHTML = `
      <div class="wb-stage-head">
        <div>
          <h4>🚀 ${esc(run.feature || '无人值守闭环')}</h4>
          <span class="wb-meta">第 <b>${run.round}/${run.maxRounds}</b> 轮 · Dev: ${esc(run.config?.devProvider)} · Rev: ${esc(run.config?.reviewProvider)} · 阻断门槛: ${esc(blockingSevs ? blockingSevs.join('/') : '全部')} · 测试: ${esc(run.testGate?.skipped ? '已跳过' : (run.testGate?.status || '待执行'))}</span>
        </div>
        <span class="wb-pill status-${esc(String(run.status || '').toLowerCase())}">${esc(statusMap[run.status] || run.status)}</span>
      </div>
      <div class="wb-stepper">${stepper}</div>
      <div class="wb-tag-row">
        <span class="wb-tag">🔴 待修阻断: ${blockingBugs.length}</span>
        <span class="wb-tag">⚪ 非阻断观察: ${nonBlockingBugs.length}</span>
        <span class="wb-tag">✅ 已验证关闭: ${closedBugs.length}</span>
        ${canResume ? `<button type="button" class="btn btn-sm btn-secondary" id="wbBtnLoopResume" ${busy ? 'disabled' : ''}>🔄 断点恢复</button>` : ''}
        ${isWholeFailed ? `<button type="button" class="btn btn-sm btn-secondary" id="wbBtnLoopRelaunch" ${busy ? 'disabled' : ''}>🔁 保留记录并重开新闭环</button>` : ''}
      </div>
      ${run.error && !escalation ? `<div class="wb-alert error">⚠️ ${esc(run.error)}${isContradictoryReview ? '<div class="wb-meta" style="margin-top:6px;">整包复核严格模式下，审核员返回 APPROVED 时不能附带未在 preset 中声明的 limitations；原失败记录已锁定保留，请点击「🔁 保留记录并重开新闭环」重新启动。</div>' : (isWholeFailed ? '<div class="wb-meta" style="margin-top:6px;">整包变更复核失败会保留原记录作为证据，无法原地断点恢复，请点击「🔁 保留记录并重开新闭环」发起新一轮完整验证。</div>' : '')}</div>` : ''}
      ${run.status === 'APPROVED' ? `<div class="wb-alert success">🏆 闭环已完成交付！${esc(run.lastReview?.summary || '')}</div>` : ''}
      ${escalation}
      ${(run.bugs || []).length ? `<details data-detail-key="loop-bugs" open style="margin-top:10px;"><summary>问题台账（共 ${run.bugs.length} 项）</summary>
        <div class="wb-details-list">
          ${run.bugs.map(b => `<div class="wb-finding-item">
            <div class="wb-finding-head">
              <span class="wb-sev sev-${esc((b.severity || 'LOW').toLowerCase())}">${esc(b.severity)}</span>
              <b>${esc(b.id)}</b> · <span>${esc(b.status)}</span> · <code>${esc(b.file)}${b.lineRange ? ':' + esc(b.lineRange) : ''}</code>
            </div>
            <div class="wb-finding-body">${esc(b.problem)}</div>
          </div>`).join('')}
        </div>
      </details>` : ''}
      ${(run.history || []).length ? `<details data-detail-key="loop-history" style="margin-top:8px;"><summary>轮次流转记录（${run.history.length} 轮）</summary>
        <div class="wb-details-list">
          ${run.history.map(h => `<div class="wb-mini-card"><b>第 ${h.round} 轮 · ${esc(h.reviewVerdict?.verdict)}</b><p>${esc(h.reviewVerdict?.summary || '')}</p></div>`).join('')}
        </div>
      </details>` : ''}
    `;

    $('wbBtnLoopResume')?.addEventListener('click', async () => {
      try {
        const reviewBoundInRound = !!run.wholeReviewAttempt
          || (run.reviewEpoch && (run.reviewEpoch.round === run.round || run.reviewEpoch.state !== 'COMPLETED'))
          || (run.targetedReview && run.targetedReview.round === run.round)
          || (run.history || []).some(h => h.round === run.round);
        const timedOutDevOrTest = /EXECUTION_TIMEOUT/.test(String(run.error || ''))
          && ['DEV', 'TEST'].includes(run.phase)
          && !reviewBoundInRound;
        const curTimeout = Number(run.config?.timeoutSeconds) || 1200;
        const nextTimeout = timedOutDevOrTest && curTimeout < 7200
          ? Math.min(7200, Math.max(3600, curTimeout * 2))
          : null;
        const resumeBody = nextTimeout ? { timeoutSeconds: nextTimeout } : {};
        await api(`/api/runs/${run.id}/resume`, resumeBody);
        showToast(nextTimeout ? `已恢复闭环执行（单步超时已提升至 ${nextTimeout} 秒）` : '已恢复闭环执行', 'success');
        refreshWorkbench(true);
      } catch (e) { showToast(e.message, 'error'); }
    });
    $('wbBtnLoopRelaunch')?.addEventListener('click', async () => {
      try {
        const verifyCommand = currentVerifyCommand() || run.config?.verifyCommand || '';
        const allowNoTestGate = $('wbAllowNoTest')?.checked ?? !!run.config?.allowNoTestGate;
        const body = {
          workspaceRoot: run.workspaceRoot,
          feature: run.feature || String(run.taskPrompt || '').slice(0, 32),
          mode: run.mode === 'plan' && run.approval?.planId ? 'plan' : 'direct',
          ...(run.mode === 'plan' && run.approval?.planId ? { planId: run.approval.planId, approvalId: run.approval.id } : {}),
          taskPrompt: run.taskPrompt,
          ...(run.config?.scope ? { scope: run.config.scope } : {}),
          profileId: selectedProfileId || 'default',
          blockingSeverities: run.config?.blockingSeverities !== undefined ? run.config.blockingSeverities : ['CRITICAL', 'HIGH'],
          ...(verifyCommand ? { verifyCommand } : {}),
          allowNoTestGate
        };
        await api('/api/runs', body);
        showToast('已保留失败记录并发起新一轮整包闭环！', 'success');
        if (typeof updateRunningState === 'function') updateRunningState(true);
        refreshWorkbench(true);
      } catch (e) { showToast('重开闭环失败: ' + e.message, 'error'); }
    });
    $('wbBtnLoopContinue')?.addEventListener('click', async () => {
      const note = $('wbLoopDecisionNote')?.value?.trim();
      if (!note) return showToast('请填写继续指示', 'warning');
      try {
        await api(`/api/runs/${run.id}/decision`, {
          note,
          extraRounds: 3,
          ...(run.mode === 'plan' && run.approval?.planId ? { planId: run.approval.planId, approvalId: run.approval.id } : {})
        });
        if ($('wbLoopDecisionNote')) $('wbLoopDecisionNote').value = '';
        showToast('已继续无人闭环', 'success');
        refreshWorkbench(true);
      } catch (e) { showToast(e.message, 'error'); }
    });
  }

  async function startDiscuss() {
    const ws = currentWorkspace();
    const idea = $('wbDiscussIdea')?.value?.trim();
    if (!ws) return showToast('请先选择目标项目目录', 'warning');
    if (!idea) return showToast('请输入你想讨论的需求或设计想法', 'warning');
    try {
      await api('/api/planning', {
        workspaceRoot: ws,
        idea,
        feature: idea.slice(0, 32),
        profileId: selectedProfileId || 'default'
      });
      showToast('已启动多模型方案讨论（结束后自动收敛）', 'success');
      if (typeof updateRunningState === 'function') updateRunningState(true, true);
      await refreshWorkbench(true);
    } catch (err) {
      showToast('启动讨论失败: ' + err.message, 'error');
    }
  }

  async function quickApproveDiscuss(autoLaunch) {
    const r = latestDiscuss;
    if (!r) return;
    const note = $('wbQuickNote')?.value?.trim() || '';
    const answers = {};
    document.querySelectorAll('.wb-q-input').forEach(inp => {
      if (inp.value.trim()) answers[inp.dataset.qid] = inp.value.trim();
    });
    const verifyCommand = currentVerifyCommand();
    const allowNoTestGate = $('wbAllowNoTest')?.checked ?? false;
    const sevVal = $('wbBlockingSeverities')?.value || 'CRITICAL,HIGH';
    const blockingSeverities = sevVal === 'ALL' ? null : sevVal.split(',');
    try {
      const res = await api(`/api/planning/${r.id}/quick-approve`, {
        workspaceRoot: r.workspaceRoot,
        version: r.version,
        note,
        answers,
        autoLaunch,
        profileId: selectedProfileId || 'default',
        ...(verifyCommand ? { verifyCommand } : {}),
        allowNoTestGate,
        blockingSeverities
      });
      if (res.launchError) {
        const friendly = /verifyCommand|REAL_TEST_COMMAND_REQUIRED/.test(res.launchError)
          ? '未检测到测试命令：请切到「🚀 3. 无人值守闭环」填写测试命令或勾选「无测试命令时跳过测试门禁」后再启动'
          : res.launchError;
        showToast(`方案已锁定，但自动启动闭环失败: ${friendly}`, 'warning', 6500);
      } else if (autoLaunch && res.runId) {
        showToast('方案已锁定，无人值守闭环已启动！', 'success');
        selectCard('loop');
      } else {
        showToast('方案已批准锁定', 'success');
      }
      await refreshWorkbench(true);
    } catch (err) {
      showToast('操作失败: ' + err.message, 'error');
    }
  }

  async function launchFromApprovedDiscuss(r) {
    if (!r?.planId) return;
    const verifyCommand = currentVerifyCommand();
    const allowNoTestGate = $('wbAllowNoTest')?.checked ?? false;
    const sevVal = $('wbBlockingSeverities')?.value || 'CRITICAL,HIGH';
    const blockingSeverities = sevVal === 'ALL' ? null : sevVal.split(',');
    try {
      const plan = await api('/api/plans/' + r.planId);
      await api('/api/runs', {
        workspaceRoot: r.workspaceRoot,
        mode: 'plan',
        planId: plan.id,
        approvalId: plan.approval.id,
        taskPrompt: plan.finalPlan,
        scope: plan.scope,
        feature: plan.feature,
        profileId: selectedProfileId || 'default',
        ...(verifyCommand ? { verifyCommand } : {}),
        allowNoTestGate,
        blockingSeverities
      });
      showToast('无人值守闭环已启动！', 'success');
      selectCard('loop');
      await refreshWorkbench(true);
    } catch (err) {
      showToast('启动失败: ' + err.message, 'error');
    }
  }

  async function refineDiscuss() {
    const r = latestDiscuss;
    const feedback = $('wbQuickNote')?.value?.trim();
    if (!r) return;
    if (!feedback) return showToast('请在上方备注框输入你的修改意见', 'warning');
    try {
      await api('/api/planning', {
        workspaceRoot: r.workspaceRoot,
        idea: r.idea,
        feature: r.feature,
        parentId: r.id,
        feedback,
        profileId: selectedProfileId || 'default'
      });
      if ($('wbQuickNote')) $('wbQuickNote').value = '';
      showToast('已带着你的意见发起新一轮讨论', 'success');
      await refreshWorkbench(true);
    } catch (err) {
      showToast('发起失败: ' + err.message, 'error');
    }
  }

  async function startReview() {
    const ws = currentWorkspace();
    if (!ws) return showToast('请先选择目标项目目录', 'warning');
    const extraPrompt = $('wbReviewFocus')?.value?.trim();
    const customScope = $('wbReviewCustomScope')?.value?.trim();
    const body = {
      workspaceRoot: ws,
      profileId: selectedProfileId || 'default',
      scopeMode: reviewScopeMode === 'git-diff' ? 'git-diff' : 'full',
      ...(reviewScopeMode === 'custom' && customScope ? { scope: customScope } : {}),
      ...(extraPrompt ? { commonPrompt: extraPrompt } : {}),
      feature: reviewScopeMode === 'git-diff' ? '当前改动多模型并发审' : '工程多模型并发审'
    };
    try {
      await api('/api/audits', body);
      showToast('多模型并发审核已启动！', 'success');
      if (typeof updateRunningState === 'function') updateRunningState(true);
      await refreshWorkbench(true);
    } catch (err) {
      showToast('启动并发审核失败: ' + err.message, 'error');
    }
  }

  async function quickRepairAudit(auditId, severities) {
    const ws = currentWorkspace();
    const verifyCommand = currentVerifyCommand();
    const allowNoTestGate = $('wbAllowNoTest')?.checked ?? false;
    try {
      const res = await api(`/api/audits/${auditId}/quick-repair`, {
        workspaceRoot: ws,
        severities,
        profileId: selectedProfileId || 'default',
        blockingSeverities: severities,
        ...(verifyCommand ? { verifyCommand } : {}),
        allowNoTestGate
      });
      showToast(`已将 ${res.findingCount} 项问题送入无人修复-复审闭环！`, 'success');
      selectCard('loop');
      await refreshWorkbench(true);
    } catch (err) {
      const msg = /verifyCommand|REAL_TEST_COMMAND_REQUIRED/.test(err.message)
        ? '当前仓库未检测到测试命令：请切到「🚀 3. 无人值守闭环」填写测试命令，或勾选「无测试命令时跳过测试门禁」后再试。'
        : '启动自动修复失败: ' + err.message;
      showToast(msg, 'error', 6500);
    }
  }

  async function startAutopilotLoop() {
    const ws = currentWorkspace();
    const taskPrompt = $('wbLoopPrompt')?.value?.trim();
    if (!ws) return showToast('请先选择目标项目目录', 'warning');
    if (!taskPrompt) return showToast('请输入需要实现的任务描述或方案', 'warning');
    const sevVal = $('wbBlockingSeverities')?.value || 'CRITICAL,HIGH';
    const blockingSeverities = sevVal === 'ALL' ? null : sevVal.split(',');
    const verifyCommand = currentVerifyCommand();
    const allowNoTestGate = $('wbAllowNoTest')?.checked ?? false;
    try {
      await api('/api/runs', {
        workspaceRoot: ws,
        taskPrompt,
        feature: taskPrompt.slice(0, 32),
        mode: 'direct',
        profileId: selectedProfileId || 'default',
        blockingSeverities,
        ...(verifyCommand ? { verifyCommand } : {}),
        allowNoTestGate
      });
      showToast('无人值守闭环已启动！', 'success');
      if (typeof updateRunningState === 'function') updateRunningState(true);
      await refreshWorkbench(true);
    } catch (err) {
      showToast('启动闭环失败: ' + err.message, 'error');
    }
  }

  // --- TEAM PROFILE MODAL (VISUAL FORM + ADVANCED JSON + LIVE CLI MODEL SYNC) ---
  async function ensureModelsCatalog(force = false) {
    if (!force && modelsCatalog) return modelsCatalog;
    if (!force && typeof window.getStudioModelsConfig === 'function') {
      const shared = window.getStudioModelsConfig();
      if (shared && (Array.isArray(shared.series) && shared.series.length || shared.engineModels)) {
        modelsCatalog = shared;
        return modelsCatalog;
      }
    }
    try {
      modelsCatalog = await api('/api/models');
    } catch {
      modelsCatalog = modelsCatalog || { series: [], engineSeriesRules: {}, engineModels: {} };
    }
    return modelsCatalog;
  }

  const EFFORT_SORT_ORDER = ['high', 'xhigh', 'medium', 'low', 'max', 'minimal', 'none', 'off'];
  const EFFORT_LABELS = {
    low: 'low（快速轻量）',
    medium: 'medium（均衡）',
    high: 'high（深度推理 · 推荐）',
    xhigh: 'xhigh（极致深度）',
    max: 'max（最高算力）'
  };

  function getProviderModels(providerId) {
    const cat = modelsCatalog || {};
    if (Array.isArray(cat.engineModels?.[providerId]) && cat.engineModels[providerId].length) {
      return cat.engineModels[providerId];
    }
    if (isAgyProvider(providerId) && Array.isArray(cat.engineModels?.antigravity) && cat.engineModels.antigravity.length) {
      return cat.engineModels.antigravity;
    }
    const allowed = cat.engineSeriesRules?.[providerId] || (isAgyProvider(providerId) ? cat.engineSeriesRules?.antigravity : []) || [];
    return (cat.series || [])
      .filter(s => allowed.includes(s.id))
      .flatMap(s => s.models || []);
  }

  function getGroupedProviderModels(providerId) {
    const raw = getProviderModels(providerId);
    if (!isAgyProvider(providerId)) {
      return raw.map(m => ({
        baseId: m.id,
        name: m.name || m.id,
        variants: null,
        defaultEffort: m.defaultEffort || '',
        efforts: (m.efforts || [])
          .map(e => ({ value: String(e.value || e.id || '').trim(), label: String(e.label || e.value || e.id || '').trim() }))
          .filter(e => e.value && (e.value !== 'ultra' || providerId === 'codex'))
      }));
    }
    const groups = [];
    const byBase = new Map();
    for (const m of raw) {
      const id = String(m.id || '').trim();
      if (!id) continue;
      const suffix = id.match(/^(.+)-(low|medium|high|xhigh|max)$/i);
      if (suffix) {
        const baseId = suffix[1];
        const eff = suffix[2].toLowerCase();
        const cleanName = String(m.name || baseId).replace(/\s*\((low|medium|high|xhigh|max)\)\s*$/i, '').trim() || baseId;
        let g = byBase.get(baseId);
        if (!g) {
          g = { baseId, name: cleanName, variants: {}, efforts: [], defaultEffort: '' };
          byBase.set(baseId, g);
          groups.push(g);
        }
        g.variants[eff] = id;
        if (!g.efforts.some(e => e.value === eff)) {
          g.efforts.push({ value: eff, label: EFFORT_LABELS[eff] || eff });
        }
      } else {
        groups.push({
          baseId: id,
          name: m.name || id,
          variants: null,
          defaultEffort: m.defaultEffort || 'high',
          efforts: (m.efforts || []).map(e => {
            const v = String(e.value || e.id || '').trim();
            return { value: v, label: EFFORT_LABELS[v] || e.label || v };
          }).filter(e => e.value)
        });
      }
    }
    for (const g of groups) {
      if (g.variants) {
        g.efforts.sort((a, b) => {
          const ia = EFFORT_SORT_ORDER.indexOf(a.value);
          const ib = EFFORT_SORT_ORDER.indexOf(b.value);
          return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
        });
        g.defaultEffort = g.variants.high ? 'high' : (g.variants.medium ? 'medium' : (g.efforts[0]?.value || ''));
      }
    }
    return groups;
  }

  function resolveModelGroup(providerId, modelId) {
    const groups = getGroupedProviderModels(providerId);
    if (!modelId) return { groups, group: null, matchedEffort: '' };
    for (const g of groups) {
      if (g.baseId === modelId) return { groups, group: g, matchedEffort: '' };
      if (g.variants) {
        for (const [eff, vid] of Object.entries(g.variants)) {
          if (vid === modelId) return { groups, group: g, matchedEffort: eff };
        }
      }
    }
    return { groups, group: null, matchedEffort: '' };
  }

  function resolveVariantModelId(group, effort) {
    if (!group) return '';
    if (!group.variants) return group.baseId;
    if (effort && group.variants[effort]) return group.variants[effort];
    if (group.defaultEffort && group.variants[group.defaultEffort]) return group.variants[group.defaultEffort];
    return Object.values(group.variants)[0] || group.baseId;
  }

  function getProviderEfforts(providerId, modelId) {
    const { group } = resolveModelGroup(providerId, modelId);
    if (group?.efforts?.length) return group.efforts;
    if (providerId === 'mock') return [];
    if (isAgyProvider(providerId)) return ['high', 'xhigh', 'medium', 'low', 'max'].map(v => ({ value: v, label: EFFORT_LABELS[v] || v }));
    if (providerId === 'codex') return ['low', 'medium', 'high', 'xhigh', 'max'].map(v => ({ value: v, label: v }));
    if (providerId === 'claude') return ['medium', 'high', '16384', '8192', '2048'].map(v => ({ value: v, label: v }));
    if (providerId === 'copilot') return ['low', 'medium', 'high', 'xhigh', 'max', 'none'].map(v => ({ value: v, label: v }));
    if (providerId === 'pi') return ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map(v => ({ value: v, label: v }));
    return ['low', 'medium', 'high'].map(v => ({ value: v, label: v }));
  }

  function updateProfileSyncInfoText() {
    const el = $('profileModelSyncInfo');
    if (!el) return;
    const agyRaw = modelsCatalog?.engineModels?.antigravity?.length || 0;
    const agy1Raw = modelsCatalog?.engineModels?.agy1?.length || 0;
    const agyGroups = agyRaw ? getGroupedProviderModels('antigravity').length : 0;
    const agy1Groups = agy1Raw ? getGroupedProviderModels('agy1').length : 0;
    const syncedAt = modelsCatalog?.syncedAt ? new Date(modelsCatalog.syncedAt).toLocaleTimeString() : '';
    const extra = agy1Groups ? ` · agy1 ${agy1Groups} 款` : '';
    el.textContent = agyGroups
      ? `AGY 可用模型 ${agyGroups} 款（${agyRaw} 档${extra}）${syncedAt ? ` · 上次同步 ${syncedAt}` : ''}`
      : '点击右侧同步本机 CLI 最新模型';
  }

  function syncDraftToJsonEditor() {
    if ($('profileEditorJson') && editingDraft) {
      $('profileEditorJson').value = JSON.stringify(editingDraft, null, 2);
    }
  }

  function switchProfileEditorTab(tab) {
    if (tab === 'visual' && profileEditorTab === 'json') {
      try {
        const raw = $('profileEditorJson')?.value || '';
        if (raw.trim()) editingDraft = JSON.parse(raw);
      } catch (e) {
        showToast('JSON 格式有误，请修正后再切回可视化编辑: ' + e.message, 'error');
        return;
      }
      renderProfileVisualEditor();
    } else if (tab === 'json') {
      syncDraftToJsonEditor();
    }
    profileEditorTab = tab === 'json' ? 'json' : 'visual';
    $('btnProfileTabVisual')?.classList.toggle('active', profileEditorTab === 'visual');
    $('btnProfileTabJson')?.classList.toggle('active', profileEditorTab === 'json');
    if ($('profileVisualEditor')) $('profileVisualEditor').hidden = profileEditorTab !== 'visual';
    if ($('profileJsonWrap')) $('profileJsonWrap').hidden = profileEditorTab !== 'json';
  }

  function providerOptionsHtml(allowedIds, selected) {
    const list = allowedIds ? ALL_PROVIDERS.filter(p => allowedIds.includes(p.id)) : ALL_PROVIDERS;
    const hasSelected = list.some(p => p.id === selected);
    const items = hasSelected ? list : [...list, { id: selected, label: selected }];
    return items.map(p => `<option value="${esc(p.id)}" ${p.id === selected ? 'selected' : ''}>${esc(p.label)}</option>`).join('');
  }

  function modelOptionsHtml(providerId, selectedModel) {
    const { groups, group } = resolveModelGroup(providerId, selectedModel);
    const selectedBase = group ? group.baseId : '';
    return `<option value="">CLI 默认 / 手动填写下方模型 ID</option>` +
      groups.map(g => `<option value="${esc(g.baseId)}" ${g.baseId === selectedBase ? 'selected' : ''}>${esc(g.name || g.baseId)}</option>`).join('') +
      (!group && selectedModel ? `<option value="${esc(selectedModel)}" selected>自定义：${esc(selectedModel)}</option>` : '');
  }

  function effortOptionsHtml(providerId, modelId, selectedEffort) {
    const { group, matchedEffort } = resolveModelGroup(providerId, modelId);
    const efforts = getProviderEfforts(providerId, modelId);
    const effective = selectedEffort || matchedEffort || '';
    const hasMatch = efforts.some(e => e.value === effective);
    const allowDefault = !(isAgyProvider(providerId) && group?.variants);
    return (allowDefault ? `<option value="">默认强度</option>` : '') +
      efforts.map(e => `<option value="${esc(e.value)}" ${e.value === effective ? 'selected' : ''}>${esc(e.label)}</option>`).join('') +
      (!hasMatch && effective ? `<option value="${esc(effective)}" selected>${esc(effective)}</option>` : '');
  }

  function renderAgentCardHtml(title, prefix, agent, allowedProviders) {
    const prov = agent?.provider || 'claude';
    const model = agent?.model || '';
    const effort = agent?.reasoningEffort || '';
    return `
      <div class="pf-agent-card" data-agent-prefix="${esc(prefix)}">
        <div class="pf-agent-title">${title}</div>
        <div class="pf-field">
          <label>引擎 (Provider)</label>
          <select data-role="${esc(prefix)}" data-field="provider">${providerOptionsHtml(allowedProviders, prov)}</select>
        </div>
        <div class="pf-field">
          <label>选择模型（已自动同步最新目录）</label>
          <select data-role="${esc(prefix)}" data-field="modelPreset">${modelOptionsHtml(prov, model)}</select>
        </div>
        <div class="pf-row-2">
          <div class="pf-field">
            <label title="可直接手输自定义模型 ID">模型 ID（可手输）</label>
            <input type="text" data-role="${esc(prefix)}" data-field="model" value="${esc(model)}" placeholder="留空使用 CLI 默认模型">
          </div>
          <div class="pf-field">
            <label>思考强度</label>
            <select data-role="${esc(prefix)}" data-field="reasoningEffort">${effortOptionsHtml(prov, model, effort)}</select>
          </div>
        </div>
      </div>`;
  }

  function renderMemberListHtml(listKey, items, allowedProviders, minCount, roleLabel) {
    return items.map((m, idx) => `
      <div class="pf-member-card" data-list="${esc(listKey)}" data-index="${idx}">
        <div class="pf-member-head">
          <input type="text" class="pf-member-name" data-list="${esc(listKey)}" data-index="${idx}" data-field="name" value="${esc(m.name || '')}" placeholder="${esc(roleLabel)}名称">
          <button type="button" class="btn btn-sm btn-secondary pf-remove-member" data-remove-list="${esc(listKey)}" data-index="${idx}" ${items.length <= minCount ? 'disabled' : ''}>删除</button>
        </div>
        <div class="pf-row-3">
          <div class="pf-field">
            <label>引擎</label>
            <select data-list="${esc(listKey)}" data-index="${idx}" data-field="provider">${providerOptionsHtml(allowedProviders, m.provider || 'codex')}</select>
          </div>
          <div class="pf-field">
            <label>模型预设</label>
            <select data-list="${esc(listKey)}" data-index="${idx}" data-field="modelPreset">${modelOptionsHtml(m.provider || 'codex', m.model || '')}</select>
          </div>
          <div class="pf-field">
            <label>思考强度</label>
            <select data-list="${esc(listKey)}" data-index="${idx}" data-field="reasoningEffort">${effortOptionsHtml(m.provider || 'codex', m.model || '', m.reasoningEffort || '')}</select>
          </div>
        </div>
        <div class="pf-row-2">
          <div class="pf-field">
            <label>模型 ID（可覆盖）</label>
            <input type="text" data-list="${esc(listKey)}" data-index="${idx}" data-field="model" value="${esc(m.model || '')}" placeholder="留空使用默认模型">
          </div>
          <div class="pf-field">
            <label>角色侧重提示词</label>
            <input type="text" data-list="${esc(listKey)}" data-index="${idx}" data-field="prompt" value="${esc(m.prompt || '')}" placeholder="说明该角色重点关注什么">
          </div>
        </div>
      </div>`).join('');
  }

  function renderProfileVisualEditor() {
    const box = $('profileVisualEditor');
    if (!box || !editingDraft) return;
    const p = editingDraft;
    p.dev = p.dev || { provider: 'claude', model: '', reasoningEffort: '' };
    p.reviewer = p.reviewer || { provider: 'codex', model: '', reasoningEffort: '' };
    p.planners = Array.isArray(p.planners) && p.planners.length ? p.planners : [
      { name: '架构与实现', provider: 'codex', model: '', reasoningEffort: '', prompt: '' },
      { name: '质量与边界', provider: 'claude', model: '', reasoningEffort: '', prompt: '' }
    ];
    p.auditors = Array.isArray(p.auditors) && p.auditors.length ? p.auditors : [
      { name: '缺陷审核员', provider: 'codex', model: '', reasoningEffort: '', prompt: '' }
    ];
    p.loopDefaults = p.loopDefaults || {};
    const ld = p.loopDefaults;
    const sevKey = ld.blockingSeverities === null ? 'ALL' : (Array.isArray(ld.blockingSeverities) ? ld.blockingSeverities.join(',') : 'CRITICAL,HIGH');
    const reviewMode = ld.reviewMode === 'whole-workspace-change' ? 'whole-workspace-change' : 'segmented';

    box.innerHTML = `
      <div class="pf-section">
        <div class="pf-section-head">
          <h4>📋 基本信息</h4>
          ${p.builtin ? '<span class="wb-meta">内置预设：直接修改并保存将存为本地自定义覆盖版本</span>' : ''}
        </div>
        <div class="pf-row-2">
          <div class="pf-field">
            <label for="pfName">预设名称</label>
            <input type="text" id="pfName" value="${esc(p.name || '')}" placeholder="例如：我的 AGY + Claude 黄金组合">
          </div>
          <div class="pf-field">
            <label for="pfDesc">简介说明</label>
            <input type="text" id="pfDesc" value="${esc(p.description || '')}" placeholder="简述适用场景">
          </div>
        </div>
      </div>

      <div class="pf-section">
        <div class="pf-section-head"><h4>🚀 无人闭环主引擎（开发 + 独立复审）</h4></div>
        <div class="pf-grid-2">
          ${renderAgentCardHtml('🛠️ 开发方 (Dev)', 'dev', p.dev, null)}
          ${renderAgentCardHtml('🔍 独立复审方 (Reviewer)', 'reviewer', p.reviewer, null)}
        </div>
      </div>

      <div class="pf-section">
        <div class="pf-section-head">
          <h4>💬 多模型方案讨论成员 (${p.planners.length}/6)</h4>
          <button type="button" id="pfBtnAddPlanner" class="btn btn-sm btn-secondary" ${p.planners.length >= 6 ? 'disabled' : ''}>➕ 添加讨论成员</button>
        </div>
        <div class="pf-member-list">
          ${renderMemberListHtml('planners', p.planners, PLANNING_PROVIDER_IDS, 2, '讨论成员')}
        </div>
      </div>

      <div class="pf-section">
        <div class="pf-section-head">
          <h4>👥 并发只读审核员 (${p.auditors.length}/8)</h4>
          <button type="button" id="pfBtnAddAuditor" class="btn btn-sm btn-secondary" ${p.auditors.length >= 8 ? 'disabled' : ''}>➕ 添加审核员</button>
        </div>
        <div class="pf-member-list">
          ${renderMemberListHtml('auditors', p.auditors, AUDIT_PROVIDER_IDS, 1, '审核员')}
        </div>
      </div>

      <div class="pf-section">
        <div class="pf-section-head"><h4>🚦 闭环规则与默认参数</h4></div>
        <div class="pf-row-3">
          <div class="pf-field">
            <label for="pfBlockingSev">阻断退出门槛</label>
            <select id="pfBlockingSev">
              <option value="CRITICAL,HIGH" ${sevKey === 'CRITICAL,HIGH' ? 'selected' : ''}>仅阻断 CRITICAL / HIGH（推荐）</option>
              <option value="CRITICAL,HIGH,MEDIUM" ${sevKey === 'CRITICAL,HIGH,MEDIUM' ? 'selected' : ''}>阻断 CRITICAL / HIGH / MEDIUM</option>
              <option value="ALL" ${sevKey === 'ALL' ? 'selected' : ''}>全部阻断（含 LOW）</option>
            </select>
          </div>
          <div class="pf-field">
            <label for="pfReviewMode">复审模式</label>
            <select id="pfReviewMode">
              <option value="segmented" ${reviewMode === 'segmented' ? 'selected' : ''}>分片审核 (通用)</option>
              <option value="whole-workspace-change" ${reviewMode === 'whole-workspace-change' ? 'selected' : ''}>整包变更审核 (仅 AGY 复审方)</option>
            </select>
          </div>
          <div class="pf-field">
            <label for="pfMaxRounds">最大自愈轮次</label>
            <input type="number" id="pfMaxRounds" min="1" max="20" value="${Number(ld.maxRounds || 5)}">
          </div>
        </div>
        <div class="pf-row-3">
          <div class="pf-field">
            <label for="pfAuditConcurrency">审核并发数 (1–4)</label>
            <input type="number" id="pfAuditConcurrency" min="1" max="4" value="${Number(ld.auditConcurrency || Math.min(3, p.auditors.length))}">
          </div>
          <div class="pf-field">
            <label for="pfTimeoutSeconds">单次超时 (秒)</label>
            <input type="number" id="pfTimeoutSeconds" min="30" max="7200" value="${Number(ld.timeoutSeconds || 1200)}">
          </div>
          <div class="pf-field pf-checks-col">
            <label class="wb-check"><input type="checkbox" id="pfSynthesize" ${ld.synthesizeDiscussion !== false ? 'checked' : ''}> 讨论自动收敛成 1 份方案</label>
            <label class="wb-check"><input type="checkbox" id="pfAllowNoTest" ${ld.allowNoTestGate ? 'checked' : ''}> 无测试命令时跳过测试门禁</label>
          </div>
        </div>
        <div class="pf-field" style="margin-top:8px;">
          <label>整包审核默认允许的环境边界说明（acceptedReviewLimitations）</label>
          <div class="pf-checks-col">
            <label class="wb-check"><input type="checkbox" class="pf-limitation-cb" value="Owned loopback tests do not establish deployed E2E behavior" ${(ld.acceptedReviewLimitations || []).includes('Owned loopback tests do not establish deployed E2E behavior') ? 'checked' : ''}> 允许仅以本机/单测门禁验证（Owned loopback tests do not establish deployed E2E behavior）</label>
            <label class="wb-check"><input type="checkbox" class="pf-limitation-cb" value="Microbenchmarks do not establish production SLA" ${(ld.acceptedReviewLimitations || []).includes('Microbenchmarks do not establish production SLA') ? 'checked' : ''}> 允许微基准代替生产 SLA 压测（Microbenchmarks do not establish production SLA）</label>
          </div>
        </div>
      </div>`;

    bindProfileVisualEvents(box);
    syncDraftToJsonEditor();
    updateProfileSyncInfoText();
  }

  function applyModelPresetChange(agentObj, selectedBaseId) {
    if (!selectedBaseId) {
      agentObj.model = '';
      agentObj.reasoningEffort = '';
      return;
    }
    const { group } = resolveModelGroup(agentObj.provider, selectedBaseId);
    if (!group) {
      agentObj.model = selectedBaseId;
      return;
    }
    const preferredEffort = agentObj.reasoningEffort && group.efforts.some(e => e.value === agentObj.reasoningEffort)
      ? agentObj.reasoningEffort
      : (group.defaultEffort || group.efforts[0]?.value || '');
    agentObj.reasoningEffort = preferredEffort;
    agentObj.model = resolveVariantModelId(group, preferredEffort);
  }

  function applyEffortChange(agentObj, newEffort) {
    agentObj.reasoningEffort = newEffort;
    const { group } = resolveModelGroup(agentObj.provider, agentObj.model);
    if (group?.variants && newEffort && group.variants[newEffort]) {
      agentObj.model = group.variants[newEffort];
      return true;
    }
    return false;
  }

  function bindProfileVisualEvents(box) {
    const p = editingDraft;
    $('pfName')?.addEventListener('input', e => { p.name = e.target.value; syncDraftToJsonEditor(); });
    $('pfDesc')?.addEventListener('input', e => { p.description = e.target.value; syncDraftToJsonEditor(); });
    $('pfBlockingSev')?.addEventListener('change', e => {
      p.loopDefaults.blockingSeverities = e.target.value === 'ALL' ? null : e.target.value.split(',');
      syncDraftToJsonEditor();
    });
    $('pfReviewMode')?.addEventListener('change', e => { p.loopDefaults.reviewMode = e.target.value; syncDraftToJsonEditor(); });
    $('pfMaxRounds')?.addEventListener('change', e => { p.loopDefaults.maxRounds = Math.max(1, parseInt(e.target.value, 10) || 5); syncDraftToJsonEditor(); });
    $('pfAuditConcurrency')?.addEventListener('change', e => { p.loopDefaults.auditConcurrency = Math.min(4, Math.max(1, parseInt(e.target.value, 10) || 2)); syncDraftToJsonEditor(); });
    $('pfTimeoutSeconds')?.addEventListener('change', e => { p.loopDefaults.timeoutSeconds = Math.max(30, parseInt(e.target.value, 10) || 1200); syncDraftToJsonEditor(); });
    $('pfSynthesize')?.addEventListener('change', e => { p.loopDefaults.synthesizeDiscussion = e.target.checked; syncDraftToJsonEditor(); });
    $('pfAllowNoTest')?.addEventListener('change', e => { p.loopDefaults.allowNoTestGate = e.target.checked; syncDraftToJsonEditor(); });
    box.querySelectorAll('.pf-limitation-cb').forEach(cb => cb.addEventListener('change', () => {
      p.loopDefaults.acceptedReviewLimitations = Array.from(box.querySelectorAll('.pf-limitation-cb'))
        .filter(el => el.checked)
        .map(el => el.value);
      syncDraftToJsonEditor();
    }));

    // Dev & Reviewer controls
    box.querySelectorAll('[data-role]').forEach(el => {
      const role = el.dataset.role;
      const field = el.dataset.field;
      const ev = el.tagName === 'INPUT' ? 'input' : 'change';
      el.addEventListener(ev, () => {
        const target = p[role];
        if (!target) return;
        if (field === 'provider') {
          target.provider = el.value;
          const groups = getGroupedProviderModels(target.provider);
          if (groups.length && !resolveModelGroup(target.provider, target.model).group) {
            applyModelPresetChange(target, groups[0].baseId);
          } else {
            target.model = '';
            target.reasoningEffort = '';
          }
          renderProfileVisualEditor();
        } else if (field === 'modelPreset') {
          applyModelPresetChange(target, el.value);
          renderProfileVisualEditor();
        } else if (field === 'model') {
          target.model = el.value.trim();
          const card = el.closest('[data-agent-prefix]');
          const effSel = card?.querySelector('[data-field="reasoningEffort"]');
          const { matchedEffort } = resolveModelGroup(target.provider, target.model);
          if (matchedEffort) target.reasoningEffort = matchedEffort;
          if (effSel) effSel.innerHTML = effortOptionsHtml(target.provider, target.model, target.reasoningEffort);
          syncDraftToJsonEditor();
        } else if (field === 'reasoningEffort') {
          const modelChanged = applyEffortChange(target, el.value);
          if (modelChanged) {
            const card = el.closest('[data-agent-prefix]');
            const modelInp = card?.querySelector('input[data-field="model"]');
            if (modelInp) modelInp.value = target.model;
          }
          syncDraftToJsonEditor();
        }
      });
    });

    // Planners & Auditors controls
    box.querySelectorAll('[data-list]').forEach(el => {
      const listKey = el.dataset.list;
      const idx = Number(el.dataset.index);
      const field = el.dataset.field;
      if (!field || !Array.isArray(p[listKey]) || !p[listKey][idx]) return;
      const ev = el.tagName === 'INPUT' ? 'input' : 'change';
      el.addEventListener(ev, () => {
        const member = p[listKey][idx];
        if (field === 'provider') {
          member.provider = el.value;
          const groups = getGroupedProviderModels(member.provider);
          if (groups.length && !resolveModelGroup(member.provider, member.model).group) {
            applyModelPresetChange(member, groups[0].baseId);
          } else {
            member.model = '';
            member.reasoningEffort = '';
          }
          renderProfileVisualEditor();
        } else if (field === 'modelPreset') {
          applyModelPresetChange(member, el.value);
          renderProfileVisualEditor();
        } else if (field === 'model') {
          member.model = el.value.trim();
          const card = el.closest('.pf-member-card');
          const effSel = card?.querySelector('[data-field="reasoningEffort"]');
          const { matchedEffort } = resolveModelGroup(member.provider, member.model);
          if (matchedEffort) member.reasoningEffort = matchedEffort;
          if (effSel) effSel.innerHTML = effortOptionsHtml(member.provider, member.model, member.reasoningEffort);
          syncDraftToJsonEditor();
        } else if (field === 'reasoningEffort') {
          const modelChanged = applyEffortChange(member, el.value);
          if (modelChanged) {
            const card = el.closest('.pf-member-card');
            const modelInp = card?.querySelector('input[data-field="model"]');
            if (modelInp) modelInp.value = member.model;
          }
          syncDraftToJsonEditor();
        } else {
          member[field] = el.value;
          syncDraftToJsonEditor();
        }
      });
    });

    box.querySelectorAll('[data-remove-list]').forEach(btn => {
      btn.addEventListener('click', () => {
        const listKey = btn.dataset.removeList;
        const idx = Number(btn.dataset.index);
        if (Array.isArray(p[listKey])) {
          p[listKey].splice(idx, 1);
          renderProfileVisualEditor();
        }
      });
    });

    $('pfBtnAddPlanner')?.addEventListener('click', () => {
      if (p.planners.length >= 6) return;
      const agyGroups = getGroupedProviderModels('antigravity');
      const useAgy = p.planners.every(m => !isAgyProvider(m.provider)) && agyGroups.length > 0;
      if (useAgy) {
        const g = agyGroups[0];
        const eff = g.defaultEffort || g.efforts[0]?.value || 'high';
        p.planners.push({
          name: `讨论员 ${p.planners.length + 1}`,
          provider: 'antigravity',
          model: resolveVariantModelId(g, eff),
          reasoningEffort: eff,
          prompt: '从跨模块上下文和边界风险视角补充方案。',
          scope: ''
        });
      } else {
        p.planners.push({ name: `讨论员 ${p.planners.length + 1}`, provider: 'claude', model: '', reasoningEffort: '', prompt: '', scope: '' });
      }
      renderProfileVisualEditor();
    });

    $('pfBtnAddAuditor')?.addEventListener('click', () => {
      if (p.auditors.length >= 8) return;
      p.auditors.push({ name: `审核员 ${p.auditors.length + 1}`, provider: 'codex', model: '', reasoningEffort: '', prompt: '', scope: '', checklist: [] });
      renderProfileVisualEditor();
    });
  }

  async function openProfileManager() {
    const modal = $('profileModal');
    if (!modal) return;
    await Promise.all([loadProfiles(), ensureModelsCatalog(false)]);
    modal.style.display = 'flex';
    const p = currentProfile();
    editingProfileId = p?.id || null;
    renderProfileModalList();
    if (p) loadProfileIntoEditor(p);
    switchProfileEditorTab('visual');
  }

  function closeProfileManager() {
    const modal = $('profileModal');
    if (modal) modal.style.display = 'none';
  }

  function renderProfileModalList() {
    const list = $('profileListBox');
    if (!list) return;
    list.innerHTML = profiles.map(p => `
      <div class="wb-profile-item ${p.id === editingProfileId ? 'active' : ''}" data-pid="${esc(p.id)}">
        <div><b>${esc(p.name)}</b> ${p.default ? '★' : ''}</div>
        <div class="wb-meta">${p.builtin ? '内置预设' : '自定义'} · Dev:${esc(p.dev.provider)} / Rev:${esc(p.reviewer.provider)}</div>
      </div>`).join('');
    list.querySelectorAll('.wb-profile-item').forEach(el => {
      el.onclick = () => {
        const p = profiles.find(x => x.id === el.dataset.pid);
        if (p) { editingProfileId = p.id; renderProfileModalList(); loadProfileIntoEditor(p); }
      };
    });
  }

  function loadProfileIntoEditor(p) {
    editingDraft = JSON.parse(JSON.stringify(p));
    syncDraftToJsonEditor();
    renderProfileVisualEditor();
    if ($('btnDeleteProfile')) $('btnDeleteProfile').disabled = !!p.builtin;
  }

  async function syncCliModelsFromProfileModal() {
    const btn = $('btnSyncCliModels');
    if (typeof window.syncModelsFromCli === 'function') {
      await window.syncModelsFromCli(btn);
      await ensureModelsCatalog(true);
    } else {
      if (btn) { btn.disabled = true; btn.textContent = '⏳ 正在扫描本机 CLI...'; }
      try {
        const res = await api('/api/models/sync', {});
        if (res.models) modelsCatalog = res.models;
        const okList = (res.results || []).filter(r => r.ok);
        showToast(okList.length
          ? '模型同步完成：' + okList.map(r => `${r.provider}(${r.discoveredCount})`).join('，')
          : '未发现可同步的本机 CLI 模型', okList.length ? 'success' : 'warning');
      } catch (e) {
        showToast('同步失败: ' + e.message, 'error');
      } finally {
        if (btn) { btn.disabled = false; btn.textContent = '🔄 同步本机 CLI 最新模型'; }
      }
    }
    if (editingDraft) renderProfileVisualEditor();
  }

  function onModelsUpdated(catalog) {
    if (catalog) modelsCatalog = catalog;
    updateProfileSyncInfoText();
    const modal = $('profileModal');
    if (modal && modal.style.display !== 'none' && editingDraft) {
      renderProfileVisualEditor();
    }
  }

  async function saveProfileFromEditor() {
    try {
      const parsed = profileEditorTab === 'json'
        ? JSON.parse($('profileEditorJson').value)
        : JSON.parse(JSON.stringify(editingDraft));
      const saved = await api('/api/profiles', parsed);
      await loadProfiles();
      selectedProfileId = saved.id;
      editingProfileId = saved.id;
      try { localStorage.setItem(PROFILE_KEY, saved.id); } catch {}
      renderProfileSelector();
      renderProfileModalList();
      loadProfileIntoEditor(saved);
      showToast(`预设「${saved.name}」已保存！`, 'success');
    } catch (err) {
      showToast('保存预设失败: ' + err.message, 'error');
    }
  }

  async function setCurrentProfileDefault() {
    if (!editingProfileId) return;
    try {
      await api('/api/profiles/default', { id: editingProfileId });
      await loadProfiles();
      renderProfileModalList();
      showToast('已设为默认团队预设', 'success');
    } catch (err) { showToast(err.message, 'error'); }
  }

  async function deleteEditingProfile() {
    if (!editingProfileId) return;
    try {
      await api('/api/profiles/delete', { id: editingProfileId });
      await loadProfiles();
      editingProfileId = profiles[0]?.id || null;
      renderProfileModalList();
      if (profiles[0]) loadProfileIntoEditor(profiles[0]);
      showToast('自定义预设已删除', 'success');
    } catch (err) { showToast(err.message, 'error'); }
  }

  function createBlankProfile() {
    const base = currentProfile() || profiles[0] || {
      id: 'custom',
      name: '新团队预设',
      description: '',
      dev: { provider: 'claude', model: '', reasoningEffort: 'high' },
      reviewer: { provider: 'codex', model: '', reasoningEffort: 'high' },
      planners: [{ name: '架构', provider: 'codex', model: '', reasoningEffort: '', prompt: '' }, { name: '质量', provider: 'claude', model: '', reasoningEffort: '', prompt: '' }],
      auditors: [{ name: '缺陷审', provider: 'codex', model: '', reasoningEffort: '', prompt: '' }],
      loopDefaults: { maxRounds: 5, cleanRoundsRequired: 1, blockingSeverities: ['CRITICAL', 'HIGH'], allowNoTestGate: false }
    };
    const copy = JSON.parse(JSON.stringify(base));
    copy.id = 'custom-' + Date.now().toString(36);
    copy.name = (base.name || '新团队预设') + ' (副本)';
    copy.builtin = false;
    copy.default = false;
    editingProfileId = copy.id;
    renderProfileModalList();
    loadProfileIntoEditor(copy);
  }

  async function refreshQuickDrawerDiff() {
    const ws = currentWorkspace();
    const box = $('wbDiffPreview');
    if (!ws || !box) return;
    box.textContent = '加载中...';
    try {
      const data = await api('/api/diff?workspace=' + encodeURIComponent(ws));
      box.textContent = (data.status ? `# Status\n${data.status}\n\n` : '') + (data.diff || '工作区干净，无未提交变更。');
    } catch (e) { box.textContent = '读取失败: ' + e.message; }
  }

  async function refreshQuickDrawerLogs() {
    const box = $('wbLogsPreview');
    if (!box) return;
    try {
      const list = await api('/api/logs');
      box.textContent = list.slice(-80).map(l => `[${(l.time || '').slice(11, 19)}] ${l.message}`).join('\n') || '暂无日志';
      box.scrollTop = box.scrollHeight;
    } catch {}
  }

  function onRealtimeEvent() {
    if (viewMode !== 'focus') return;
    clearTimeout(realtimeTimer);
    realtimeTimer = setTimeout(() => {
      refreshWorkbench(false);
      if ($('wbDrawerLogs')?.open) refreshQuickDrawerLogs();
    }, 150);
  }

  document.addEventListener('DOMContentLoaded', async () => {
    try {
      const savedMode = localStorage.getItem(MODE_KEY);
      if (savedMode === 'expert' || savedMode === 'focus') viewMode = savedMode;
      const savedCard = localStorage.getItem(CARD_KEY);
      if (['discuss', 'review', 'loop'].includes(savedCard)) activeCard = savedCard;
      const savedTheme = localStorage.getItem(THEME_KEY);
      if (VALID_THEMES.includes(savedTheme)) activeTheme = savedTheme;
      const savedFont = localStorage.getItem(FONT_SIZE_KEY);
      if (VALID_FONT_SIZES.includes(savedFont)) activeFontSize = savedFont;
    } catch {}

    applyTheme(activeTheme);
    applyFontSize(activeFontSize);
    $('themeSelect')?.addEventListener('change', e => applyTheme(e.target.value));
    $('fontSizeSelect')?.addEventListener('change', e => applyFontSize(e.target.value));
    $('btnViewFocus')?.addEventListener('click', () => applyViewMode('focus'));
    $('btnViewExpert')?.addEventListener('click', () => applyViewMode('expert'));
    $('btnOpenProfiles')?.addEventListener('click', openProfileManager);
    $('btnNewInstance')?.addEventListener('click', spawnNewInstance);
    $('instanceBadge')?.addEventListener('click', openInstanceManager);
    $('btnRefreshInstances')?.addEventListener('click', refreshInstanceList);
    $('btnModalSpawnInstance')?.addEventListener('click', spawnNewInstance);
    $('wbBtnEditProfile')?.addEventListener('click', openProfileManager);
    $('wbProfileSelect')?.addEventListener('change', e => {
      selectedProfileId = e.target.value;
      try { localStorage.setItem(PROFILE_KEY, selectedProfileId); } catch {}
      renderProfileSummary();
    });
    $('wbWorkspace')?.addEventListener('change', e => setWorkbenchWorkspace(e.target.value));
    $('wbBtnBrowse')?.addEventListener('click', () => {
      if (typeof openFolderPickerModal === 'function') openFolderPickerModal();
    });
    $('wbBtnStop')?.addEventListener('click', () => {
      if (typeof stopLoop === 'function') stopLoop();
    });

    document.querySelectorAll('.wb-mode-card').forEach(el => {
      el.addEventListener('click', () => selectCard(el.dataset.card));
    });
    document.querySelectorAll('.wb-scope-pill').forEach(el => {
      el.addEventListener('click', () => setReviewScopeMode(el.dataset.scope));
    });

    $('wbBtnStartDiscuss')?.addEventListener('click', startDiscuss);
    $('wbBtnStartReview')?.addEventListener('click', startReview);
    $('wbBtnStartLoop')?.addEventListener('click', startAutopilotLoop);
    $('wbDrawerDiff')?.addEventListener('toggle', e => { if (e.target.open) refreshQuickDrawerDiff(); });
    $('wbDrawerLogs')?.addEventListener('toggle', e => { if (e.target.open) refreshQuickDrawerLogs(); });

    $('btnSaveProfile')?.addEventListener('click', saveProfileFromEditor);
    $('btnSetDefaultProfile')?.addEventListener('click', setCurrentProfileDefault);
    $('btnDeleteProfile')?.addEventListener('click', deleteEditingProfile);
    $('btnNewProfile')?.addEventListener('click', createBlankProfile);
    $('btnProfileTabVisual')?.addEventListener('click', () => switchProfileEditorTab('visual'));
    $('btnProfileTabJson')?.addEventListener('click', () => switchProfileEditorTab('json'));
    $('btnSyncCliModels')?.addEventListener('click', syncCliModelsFromProfileModal);

    await Promise.all([loadProfiles(), ensureModelsCatalog(false), loadInstanceInfo()]);
    let lastFocusProfileRefresh = 0;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('focus', () => {
        const nowTs = Date.now();
        if (nowTs - lastFocusProfileRefresh < 2000) return;
        const modal = $('profileModal');
        if (modal && modal.style && modal.style.display === 'flex') return;
        lastFocusProfileRefresh = nowTs;
        loadProfiles();
      });
    }
    syncWorkspaceFromLegacy();
    applyViewMode(viewMode);
    selectCard(activeCard);
    setReviewScopeMode('git-diff');
    await refreshWorkspaceChanges();
    await refreshWorkbench(true);

    setInterval(() => {
      if (viewMode !== 'focus') return;
      const legacy = $('workspaceRoot')?.value?.trim() || '';
      const wbEl = $('wbWorkspace');
      const wb = wbEl?.value?.trim() || '';
      if (legacy && legacy !== wb && document.activeElement !== wbEl) {
        wbEl.value = legacy;
        refreshWorkspaceChanges();
      }
      renderRecentPills();
      refreshWorkbench(false);
      if ($('wbDrawerLogs')?.open) refreshQuickDrawerLogs();
    }, 3000);
  });

  window.workbenchApp = {
    applyTheme,
    applyFontSize,
    applyViewMode,
    selectCard,
    refresh: refreshWorkbench,
    onRealtimeEvent,
    onModelsUpdated,
    openProfileManager,
    closeProfileManager,
    switchProfileEditorTab,
    loadInstanceInfo,
    spawnNewInstance,
    openInstanceManager,
    closeInstanceManager,
    refreshInstanceList
  };
})();

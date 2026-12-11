# AGENTS.md — Dual-Agent Studio AI 开发者接手手册

> 本文档面向接手本仓库开发的 **AI Agent 与工程师**，帮助你用最短时间掌握当前代码架构、核心不变量、接口契约、测试红线与 Windows 开发规范。
> 面向最终用户的操作指南见 [README.md](README.md)。

---

## 1. 核心架构与硬性红线

1. **零外部运行时依赖**：后端、CLI、MCP Server 与前端全部基于 **Node.js 18+ 内置标准库 + PowerShell 7+ + 原生 JS/CSS**（注：`npm run acceptance:liveness` 依赖 Node.js 22+ 内置 `WebSocket`），严禁向仓库引入 `node_modules` 或在 `package.json` 添加运行时 `dependencies`。
2. **跨 CLI 异构编排（不绑定厂商/模型）**：通过 `engine/process-runner.js` → `engine/agent-bridge.ps1` → `engine/provider-adapters.ps1` 统一调度本机已登录的 CLI（`claude`、`codex`、`copilot`、`antigravity`、`pi`、`cursor`、`aider`、`mock`），自由混搭不同模型与订阅额度。
3. **Fail-Fast 与源码防漂移**：
   - 只读阶段（讨论、并发审核、审核员）不得修改源码；引擎通过源码快照/指纹校验检测漂移并 fail-closed。
   - 外部 CLI 非零退出、畸形 JSON、测试门禁失败、未关闭高优 Bug 绝不允许静默通过为 `APPROVED`。
4. **存储原子持久化**：状态持久化位于 `.studio/`（可通过 `STUDIO_DATA_DIR` 覆盖），必须复用 [engine/run-store.js](engine/run-store.js) 的 `atomicJson`（含 Windows `EPERM/EACCES/EBUSY` 退避重试），并受 `RuntimeGuard` 全局租约保护，防止多任务并发互相覆盖。
5. **现役底层契约文档（不可随意破坏或删除）**：
   - [docs/whole-change-review.md](docs/whole-change-review.md)：控制器托管的整包变更单次原生审核契约（`reviewMode: "whole-workspace-change"`）。
   - [docs/review-materials.md](docs/review-materials.md)：复核源码材料打包契约（被 `tests/review-materials.tests.js` 与 `tests/review-contexts.tests.js` 直接读取验证）。

---

## 2. 目录结构与核心模块地图

```text
dual-agent-studio/
├── server.js                      # HTTP REST + SSE 服务（默认端口 3700）与静态资源托管
├── models-config.json             # 引擎-模型系列-思考强度字典
├── projects.json                  # 最近打开的工作区列表（运行时生成，已加入 .gitignore）
├── package.json                   # npm scripts (start / test / acceptance) 与 bin 入口
├── start.bat / start.ps1          # Windows 主实例启动脚本（3700 已运行时不强杀；未设代理时默认注入 127.0.0.1:10809）
├── start-instance.bat / .ps1      # Windows 多实例启动脚本（自动顺延 3701+，支持 -Port/-Name/-Watch）
├── restart.bat / restart.ps1      # Windows 一键强制重启主实例（3700）脚本
├── bin/
│   ├── studio-cli.js              # 零依赖 CLI（profiles / discuss / approve / review / repair / loop / status / stop）
│   └── studio-mcp.js              # 零依赖 Stdio MCP Server（8 个工具，供外部主 Agent 直接调用）
├── engine/
│   ├── team-profiles.js           # 统一团队预设（TeamProfiles）：一次配置，讨论/并发审/无人闭环三处复用
│   ├── planning-workflow.js       # 多模型方案讨论引擎：INVESTIGATE → PROPOSE → CHALLENGE → SYNTHESIZE → quickApprove
│   ├── audit-workflow.js          # 并行只读审核引擎（1–8 审核员、git-diff 自动识别范围、triage、quickRepair、定向复查）
│   ├── workflow.js                # 无人值守闭环引擎：DEV → TEST → (TARGET_REVIEW) → REVIEW → DECIDE → APPROVED
│   ├── whole-change-review.js     # whole-workspace-change 整包增量快照、diff 与只读镜像边界
│   ├── review-materials.js        # segmented 模式源码材料打包、敏感信息拦截与分片管理
│   ├── process-runner.js          # Node 侧跨进程调用、超时/取消、活跃监控与公共证明校验
│   ├── agent-bridge.ps1           # Node ↔ PowerShell 适配器桥接
│   ├── provider-adapters.ps1      # 各 CLI 适配实现（含 mock 仿真引擎）
│   ├── run-store.js               # 原子 JSON 持久化（atomicJson）、计划/运行/审核/讨论存储
│   ├── runtime-guard.js           # 跨实例运行时文件锁与孤儿进程防冲突
│   ├── instance-manager.js        # 多实例槽位锁（server.pid.json）、双栈端口探测、后台拉起与安全关闭
│   ├── execution-budget.js        # 调用次数与活跃时长硬预算控制
│   ├── call-ledger.js             # 每次模型调用的审计账本
│   ├── audit-config.js            # 审核与讨论可用 Provider 能力白名单（注意：audit 与 planning 列表有独立单测校验）
│   ├── decision-cases.js          # 争议决策工作台与单次只读仲裁
│   ├── issue-ledger.js            # 跨次项目问题台账
│   ├── evidence-export.js / record-archive.js / storage-migration.js / diagnostics.js
│   └── orchestrator.ps1 / orchestrator-lib.ps1  # 历史兼容的 PowerShell Mailbox 闭环引擎
├── public/
│   ├── index.html                 # 主页面：默认「极简工作台 (#focusWorkbench)」+ 可切换「专家驾驶舱 (.main-content)」
│   ├── workbench.js               # 极简工作台控制器（3 大场景卡片、团队预设管理、主题切换、脏检查与输入保活、SSE）
│   ├── app.js                     # 专家驾驶舱主控、SSE 连接、Diff/Logs、模型级联
│   ├── planning.js / audit.js / audit-closure.js / decisions.js / issues.js / maintenance.js / ...
│   └── style.css                  # 深色主题 + 3 套浅色主题（light-clean / light-warm / light-sky）与全宽布局
├── scripts/
│   ├── browser-acceptance.cjs     # 基于本机 Chrome + playwright-core 的真浏览器端到端验收（32–35 项检查，含可选存储迁移分支）
│   └── run-all-tests.ps1          # PowerShell 辅助测试入口
└── tests/
    ├── multi-instance.tests.js        # 多实例槽位互斥、并发 spawn、共享团队预设写锁、安全关闭与启动脚本测试
    ├── streamlined-workflow.tests.js  # TeamProfiles / 收敛讨论 / 严重度门槛 / git-diff / quickRepair / CLI / MCP / Workbench UI
    ├── frontend-contract.tests.js     # 前端强制 DOM ID、全局函数挂载与禁用原生 alert() 契约校验
    └── *.tests.js / *.tests.ps1       # 60+ 套引擎、API、UI、容错与协议自动化测试
```

---

## 3. 核心业务流与关键状态机

### 3.1 统一团队预设（`engine/team-profiles.js`）
- 持久化于 `<STUDIO_PROFILES_DIR>/team-profiles.json`（未设置 `STUDIO_PROFILES_DIR` 时默认等于 `<STUDIO_DATA_DIR>`），内置 4 套预设（`heterogeneous-default`、`strict-multi-review`、`fast-autopilot`、`mock-demo`）；写路径使用跨进程锁（`team-profiles.json.lock`）和严格读取（`readCustomStrict`），防止并发覆盖或读取异常清空已有自定义预设。
- `TeamProfiles.get(id)` 在 `id` 为 `'default'` 或省略时解析用户通过 `POST /api/profiles/default` 指定的默认预设；但 **HTTP REST 接口（`/api/planning`、`/api/audits`、`/api/runs`、`quick-approve`、`quick-repair`）仅在请求体显式传入 `profileId`（如 `profileId: 'default'` 或具体预设 ID）时才会套用团队预设**，省略 `profileId` 则保持旧版裸配置参数兼容。
- 关键配置：`dev`、`reviewer`、`planners`、`auditors`、`loopDefaults`（`maxRounds`、`cleanRoundsRequired`、`blockingSeverities`、`allowNoTestGate`、`reviewMode`、`synthesizeDiscussion`、`auditConcurrency`）。

### 3.2 多模型方案讨论（`engine/planning-workflow.js`）
- 阶段流转：`PREFLIGHT` → `INVESTIGATE`（首位成员调查真实源码）→ `PROPOSE`（并发独立提案）→ `CHALLENGE`（并发交叉质询）→ `SYNTHESIZE`（当 `synthesize: true` 时收敛为 1 份推荐方案 + 权衡点 + 0–3 个阻塞问题）→ `READY`（等待人工拍板）。
- 两种批准路径：
  - **严格分项批准**：`POST /api/planning/:id/preview` → `POST /api/planning/:id/approve`（供专家模式与既有单测使用）。
  - **一键快速批准**：`POST /api/planning/:id/quick-approve`，支持 `autoLaunch: true` 直接拉起无人闭环；若拉起失败返回 `200 { plan, runId: null, launchError }`，保证已批准的 `plan` 不会丢失。

### 3.3 并行多模型只读审核（`engine/audit-workflow.js`）
- 并发调度 1–8 位审核员（并发上限 4），所有结果按 `(category, file, problem)` 去重聚合，保留全部来源证据。
- `scopeMode: 'git-diff'` 调用 `detectGitChangedFiles()`（带 `-c core.quotepath=false` 支持中文路径，单 commit 仓库回退 `git show`）；非 Git 仓库或无改动文件时显式抛出 `NOT_A_GIT_REPOSITORY` / `NO_GIT_CHANGES_FOUND`，绝不静默退化为全工程审查。
- 两种进入修复路径：
  - **严格人工分诊**：`POST /api/audits/:id/triage` → `POST /api/audits/:id/repair`。
  - **一键自动修复**：`POST /api/audits/:id/quick-repair`，按 `severities`（默认 `['CRITICAL', 'HIGH']`）自动写入分诊轨迹并拉起无人修复-复审闭环。

### 3.4 无人值守闭环（`engine/workflow.js`）
- 阶段流转：`DEV` → `TEST` → (`TARGET_REVIEW`) → `REVIEW` → `DECIDE` → `COMPLETE`（或进入下一轮 `DEV` 修复）。
- **严重度退出门槛（`blockingSeverities`）**：
  - 未设置或为 `null` 时，任意未关闭 Bug 均阻塞 `APPROVED`（保持旧契约兼容）。
  - 设为数组（如 `['CRITICAL', 'HIGH']`）时，仅阻断对应级别问题；非阻断观察项仍记入 `run.bugs`，且在 DEV 提示词中明确区分 `Blocking bugs (MUST fix)` 与 `Non-blocking observations (optional)`。
- **可选跳过测试门禁（`allowNoTestGate: true`）**：默认严格要求真实测试命令（`REAL_TEST_COMMAND_REQUIRED`）；仅当调用方或预设显式开启 `allowNoTestGate: true` 且无测试命令时跳过测试执行，仍强制执行独立代码审核。

### 3.5 多实例隔离与共享（`engine/instance-manager.js`）
- **环境变量契约**：`PORT`（端口）、`STUDIO_DATA_DIR`（独立数据目录，副实例默认 `.studio-instances/<端口或实例名>/`，已加入 `.gitignore`）、`STUDIO_PROFILES_DIR`（共享团队预设目录，副实例自动指向主 `.studio/`）、`STUDIO_INSTANCES_DIR`（副实例根目录）、`STUDIO_INSTANCE_NAME`（实例显示名）。
- **槽位占用与退出码**：`server.js` 启动时先调用 `claimInstanceSlot` 认领 `<STUDIO_DATA_DIR>/server.pid.json`、再绑定端口，监听成功后才执行 `runStartupRecovery()`；端口冲突以退出码 `42`（`EXIT_CODE_PORT_IN_USE`）退出，槽位已被活实例占用以退出码 `43`（`EXIT_CODE_SLOT_IN_USE`）退出，绝不静默以 `0` 退出。
- **并发与安全关闭**：`spawnInstance` 通过双栈端口探测（`127.0.0.1` + `::1`）和进程内预约集合防止并发 TOCTOU 撞端口；`POST /api/instances/stop` 禁止关闭主实例（`403`）、拒绝关闭执行中任务的副实例（`409 WORKFLOW_BUSY`），空闲关闭时释放 `server.pid.json` 并等待目标进程退出和端口释放。

---

## 4. 核心 REST API 速查（`server.js`）

| 模块 | 关键接口 |
| :--- | :--- |
| 多实例管理 | `GET /api/instance`、`GET /api/instances`、`POST /api/instances/spawn`、`POST /api/instances/stop`、`POST /api/instance/shutdown` |
| 团队预设 | `GET /api/profiles`、`POST /api/profiles`、`POST /api/profiles/default`、`POST /api/profiles/delete` |
| 工作区探测 | `GET /api/workspace-changes?workspace=...`、`POST /api/detect-workspace`、`GET /api/diff?workspace=...` |
| 方案讨论 | `GET/POST /api/planning`、`POST /api/planning/:id/quick-approve`、`POST /api/planning/:id/preview`、`POST /api/planning/:id/approve`、`POST /api/planning/:id/retry` |
| 并行审核 | `GET/POST /api/audits`、`POST /api/audits/:id/quick-repair`、`POST /api/audits/:id/triage`、`POST /api/audits/:id/repair`、`POST /api/audits/:id/verify`、`POST /api/audits/:id/targeted-start` |
| 无人闭环 | `GET/POST /api/runs`、`POST /api/runs/:id/resume`、`POST /api/runs/:id/decision`、`POST /api/runs/:id/restart-review` |
| 全局控制 | `GET /api/status`、`POST /api/stop`、`GET /api/events` (SSE)、`GET /api/logs`、`GET/POST /api/models` |

---

## 5. 前端开发注意事项（`public/`）

1. **双视图共享 DOM 契约**：
   - 默认加载 `body.focus-mode` 展示 `#focusWorkbench`，通过 CSS 隐藏 `.main-content`；点击 `#btnViewExpert` 切换回专家驾驶舱。
   - **严禁删除或改名** [tests/frontend-contract.tests.js](tests/frontend-contract.tests.js)、[tests/planning-ui.tests.js](tests/planning-ui.tests.js)、[tests/audit-ui.tests.js](tests/audit-ui.tests.js) 所校验的现有 DOM ID 和 `window.*` 函数。
   - **禁止使用原生 `alert()`**，全部提示走 `showToast(msg, type, duration)`。
2. **极简工作台渲染保活**：
   - `workbench.js` 结合 SSE 事件（`app.js` 派发 `window.workbenchApp.onRealtimeEvent`）和 3 秒兜底轮询，依赖 `computeStageSignature()` 做脏检查并在重绘前后通过 `captureStageUiState / restoreStageUiState` 保留用户输入、焦点与 `<details>` 展开状态。新增交互控件时注意同步纳入保活逻辑。
3. **多主题适配**：
   - `style.css` 支持 `dark`、`light-clean`、`light-warm`、`light-sky` 四套主题（挂载于 `body[data-theme="..."]`）。新增组件优先使用 CSS 变量（`--bg-dark`、`--bg-card`、`--bg-input`、`--border-color`、`--text-main`、`--text-muted`），并在浅色主题段补充必要覆盖。

---

## 6. Windows / PowerShell 关键开发规范

1. **多行 Prompt 禁止用 `-p "<text>"` 传参**：Windows 命令行和 npm `.cmd`/`.ps1` 包装器会在换行符处截断参数，必须通过 **Stdin 管道或临时文件** 传递 Prompt。
2. **外部 CLI 必须立即检查 `$LASTEXITCODE`**：PowerShell 中外部命令返回非零不会自动抛异常，调用后必须显式判断 `$LASTEXITCODE -ne 0`。
3. **字符串插值防作用域歧义**：在双引号内紧跟冒号时必须写作 `$($var):`，避免被解析为命名空间前缀。
4. **本地代理**：网络访问或 Git 推送统一使用 `http://127.0.0.1:10809`（`http_proxy` / `https_proxy`）。

---

## 7. 测试、验收与服务重启命令

```powershell
# 1. 快速回归（修改核心流/前端/CLI/MCP 后优先跑，约 20–30 秒）
node --check server.js && node --check engine/instance-manager.js && node --check public/workbench.js && node tests/frontend-contract.tests.js && node --test tests/multi-instance.tests.js tests/streamlined-workflow.tests.js tests/planning-workflow.tests.js tests/planning-api.tests.js tests/planning-ui.tests.js tests/workflow.tests.js tests/workflow-api.tests.js tests/audit-workflow.tests.js tests/audit-api.tests.js tests/audit-ui.tests.js && node tests/server.tests.js

# 2. 全量自动化测试（700+ Node 用例 + Server/Contract + 3 套 PowerShell 套件）
npm test

# 3. 真浏览器端到端验收（32–35 项检查；自动探测本机 Chrome 与 playwright-core）
npm run acceptance

# 4. 修改 server.js 后重启本地服务（端口 3700）
Get-NetTCPConnection -LocalPort 3700 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { Stop-Process -Id $_ -Force }
node server.js
```

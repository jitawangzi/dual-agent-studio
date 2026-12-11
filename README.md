# 🚀 Dual-Agent Studio — 跨模型多 Agent 协同工作台

> **不绑定单一厂商或模型**，复用你本机已登录的 CLI 工具（Claude Code、Codex CLI、GitHub Copilot、Antigravity 等），通过确定性状态机驱动 **多模型方案讨论 → 并发只读审核 → 无人值守「实现 ↔ 测试 ↔ 审核 ↔ 修复」闭环**。
>
> **运行环境**：Windows 10/11 · Node.js 18+ · PowerShell 7+（**零外部 npm 运行时依赖**）

---

## 一、核心理念与适用场景

如果你日常已经在跨模型/跨 Agent 开发，Dual-Agent Studio 的定位是你的**外挂多脑智囊团 + 自动质检车间**：

```text
[1. 多模型方案讨论] ──(仅此处你参与拍板)──▶ [2. 无人值守闭环]
     可独立使用                            实现 → 测试门禁 → 独立复审 → 自动修复 → 复审…
                                            ▲
[3. 并发多模型审核] ──(高危问题一键送入)─────┘
  可独立使用（默认扫当前 Git 改动）
```

- **避免单模型视野盲区**：同模型自审容易出现共同盲区与迎合偏差；跨模型并发审核能抓出更多逻辑、边界、并发与架构问题。
- **跨订阅灵活混搭**：用 A 厂商模型写代码、B 厂商模型审代码、多模型并发讨论或交叉挑刺，充分利用不同模型的优势与额度。
- **确定性闭环**：由引擎代码强制执行测试门禁、源码防漂移校验、Bug 台账跟踪与严重度退出门槛，而不是靠 Prompt 祈祷模型自觉。
- **三端一致复用**：**网页极简工作台**、**命令行 CLI**、**MCP Server** 共用同一套「团队预设」，在网页或日常主 Agent 对话里随时拉起。

---

## 二、快速启动

### 1. 启动与重启主实例
- **方式 A（推荐）**：直接双击根目录的 `start.bat`（自动启动主实例并打开 `http://localhost:3700`）；如果 `3700` 已在运行，`start.bat` / `start.ps1` 不会强杀运行中的任务，而是直接打开已有页面。需要强制重启主实例时请使用 `restart.bat` / `restart.ps1`。
- **方式 B（终端启动）**：
  ```powershell
  node server.js
  # 或使用 PowerShell 启动脚本：
  pwsh -NoProfile -File ./start.ps1
  ```

> **代理提示**：`start.bat`、`start.ps1`、`start-instance.bat`、`start-instance.ps1`、`restart.bat`、`restart.ps1` 在未设置代理环境变量时，会默认注入 `http://127.0.0.1:10809`。如果你本机不使用该代理端口，请直接用 `node server.js` 启动，或提前按实际环境设置 `http_proxy` / `https_proxy`。

### 2. 多实例并行运行（同时跑多个项目）
同一份仓库支持同时启动多个独立实例（如 `:3700`、`:3701`、`:3702`…），无需复制目录：
- **实时共享**：所有实例共用主目录 `.studio/team-profiles.json`（团队预设，带跨进程写锁）和根目录 `models-config.json`（模型字典）；任一实例修改预设后，其他实例打开预设弹窗或切回窗口即同步。
- **各自独立并持久保留**：每个副实例的数据目录独立存放在 `.studio-instances/<端口或实例名>/` 下，各自保存自己的最近项目列表（`projects.json`）、运行/审核/讨论历史和 `instance.lock`，关闭重启同槽位后仍保留历史。
- **防冲突保护**：每个数据槽位通过 `server.pid.json` 做存活占用检测，避免两个实例同时读写同一个数据目录。

**启动副实例的两种方式：**
1. **网页一键多开**：在顶部状态栏点击 **「➕ 新开实例」**，服务端自动分配下一个空闲端口（`3701+`）拉起副实例并在新标签页打开；点击顶部 **实例标签（如 `主实例 :3700`）** 可打开「运行中的多实例管理」弹窗，随时查看、跳转或安全关闭空闲的副实例（运行中的副实例需先停止任务才允许关闭）。
2. **脚本多开（支持固定命名槽位）**：
   - 直接双击 `start-instance.bat`，或在终端运行：
     ```powershell
     # 自动分配空闲端口（3701+），历史保存在 .studio-instances/<端口>/
     pwsh -NoProfile -File ./start-instance.ps1

     # 指定固定命名槽位（例如给长期并行的第二个项目保留独立历史与项目列表）
     pwsh -NoProfile -File ./start-instance.ps1 -Name project-b

     # 同时指定端口与名称（可选 -Watch 开启热重载）
     pwsh -NoProfile -File ./start-instance.ps1 -Port 3705 -Name project-b
     ```
   - CLI / MCP 也可通过 `--url http://127.0.0.1:3701` 或设置 `STUDIO_URL=http://127.0.0.1:3701` 指向指定副实例。

> **并行安全提醒**：多实例适合并行处理**不同代码仓库**；如需对**同一个 Git 仓库**并行跑两个任务，请先使用 `git worktree` 检出独立工作目录，避免两个实例同时修改同一份源码触发源码防漂移拦截。

### 3. 前置条件
- 本机已安装并登录你打算使用的 CLI（如 `claude`、`codex`、`copilot`、`agy` 等）。
- 如果只想先体验流程、不消耗任何模型额度，直接选用内置的 **「Mock 本地流程验证（零额度）」** 预设即可。

---

## 三、网页端使用指南（默认「✨ 极简工作台」）

打开 `http://localhost:3700` 默认进入 **极简工作台**，顶栏支持：
- **视图切换**：`✨ 极简工作台`（日常 90% 场景，零填表干扰） / `🔧 专家驾驶舱`（展开 7 个专业标签：时间轴、分项讨论、审核报告、争议决策、项目台账、Diff、实时日志）。
- **界面主题切换**：`🌙 深邃暗夜`、`☀️ 极简纯白`、`📄 暖纸护眼`、`🌤️ 清新晴蓝`（自动记忆）。
- **🎛️ 团队预设**：一次配好你的 Dev、Reviewer、讨论成员、并发审核团及阻断门槛，三处场景、多实例与 CLI/MCP 自动共享。
- **➕ 新开实例 & 实例管理**：点击 **「➕ 新开实例」** 快速拉起独立端口副实例；点击顶栏 **实例标识（如 `主实例 :3700`）** 可查看全部运行中实例、跳转标签页或安全关闭空闲副实例。

### 场景 1：💬 多模型方案讨论（仅此阶段你参与拍板）
1. 顶部选好 **目标项目** 与 **团队预设**，切换到 **「💬 1. 多模型方案讨论」**。
2. 输入你的想法或架构难题，点击 **「发起多模型讨论」**。
3. 系统自动完成：`源码调查 → 独立提案 → 交叉质询 → 收敛成 1 份推荐方案`，并过滤出 0–3 个真正需要你拍板的业务问题。
4. 审阅推荐结论后，写一句可选备注，三选一：
   - **🚀 一键采纳并启动无人闭环**：锁定方案后立即进入后台全自动实现-审核-修复；
   - **✅ 仅锁定方案**：复制 Markdown 方案带回你的日常开发流自己写；
   - **💬 按备注再讨论一轮**：带着你的约束重新推演。

### 场景 2：👥 并发多模型审核（随时给刚写完的代码体检）
1. 切换到 **「👥 2. 并发多模型审核」**，默认选中 **「🎯 仅审当前 Git 改动」**（也可切为「审整个工程」或「自定义范围」）。
2. 可选填一句重点关注项，点击 **「并发启动多模型审核」**。
3. 多个异构模型并行只读检查，结果自动去重并按 `🔴 高危 (CRITICAL/HIGH)`、`🟡 中危 (MEDIUM)`、`⚪ 低危/建议`、`❓ 业务问题` 分层呈现。
4. 确认问题后，点击 **「🔧 一键自动修复高危问题并复审」**（或全部中高危），直接扔进无人修复闭环，无需手工逐条填分诊表。

### 场景 3：🚀 无人值守闭环（实现 ↔ 测试 ↔ 审核 ↔ 修复）
1. 切换到 **「🚀 3. 无人值守闭环」**，粘贴明确需求或已定方案。
2. 检查底部轻量参数：
   - **阻断门槛**：推荐 **仅阻断 `CRITICAL / HIGH`**（`LOW` 级建议记入报告但不阻塞通过，避免无休止拉锯）；也可选择阻断中高危或全部阻断。
   - **测试命令**：自动探测仓库测试命令（支持 `npm test`、`pytest`、`mvn test`、`.\gradlew test`、`go test`、`cargo test` 等），可手动修改；若仓库暂无测试框架，可勾选 **「无测试命令时跳过测试门禁」**。
3. 点击 **「🚀 启动无人值守闭环」** 即可离开，系统自动跑完多轮修复与复审，仅在遇到业务歧义、连续无进展或达到轮次上限时暂停等你一句指示。

---

## 四、团队预设配置说明

内置 4 套开箱即用的预设（点击右上角 **🎛️ 团队预设** 可查看、克隆、自定义或设为 `★ 默认`）：

| 预设 ID | 名称 | 适用场景 |
| :--- | :--- | :--- |
| `heterogeneous-default` | **跨模型标准闭环（推荐）** | Claude 编码 + Codex 复审；2 角色讨论自动收敛；3 模型并发审；仅阻断 `CRITICAL/HIGH` |
| `strict-multi-review` | **深度严格闭环（含 AGY 整包审核）** | 3 模型深度讨论 + Antigravity 整包变更单次审核；阻断 `CRITICAL/HIGH/MEDIUM` |
| `fast-autopilot` | **轻量快速闭环** | 中档思考强度速度优先；允许无测试命令跳过门禁 |
| `mock-demo` | **Mock 本地流程验证（零额度）** | 全程本地仿真，零额度体验完整流程 |

---

## 五、CLI 命令行用法（适合脚本与终端日常流）

确保本地服务正在运行（默认 `http://127.0.0.1:3700`，可通过环境变量 `STUDIO_URL` 修改）：

```powershell
# 查看所有团队预设（★ 表示当前默认预设）
node bin/studio-cli.js profiles

# 1. 多模型讨论并等待收敛结论（--no-synth 可关闭自动收敛，--feature 可指定特性名）
node bin/studio-cli.js discuss "为导出接口增加流式分页和并发限制" --workspace D:\your-repo --wait

# 拍板并直接拉起无人闭环（支持 --workspace / --verify / --no-test）
node bin/studio-cli.js approve <discussionId> --note "采纳推荐方案，保持接口兼容" --launch --wait

# 2. 对当前 Git 改动发起并发多模型审核（--full 审全工程，--scope 指定路径，--prompt 补充重点）
node bin/studio-cli.js review --workspace D:\your-repo --diff --wait

# 将高危发现一键送入自动修复-复审闭环（支持 --verify / --no-test）
node bin/studio-cli.js repair <auditId> --severities CRITICAL,HIGH --wait

# 3. 直接发起无人值守 实现-测试-审核-修复 闭环
node bin/studio-cli.js loop "修复并发写入时的临时文件残留问题" --workspace D:\your-repo --blocking CRITICAL,HIGH --wait

# 查看状态 / 中止当前运行
node bin/studio-cli.js status [id] --kind run|audit|planning
node bin/studio-cli.js stop
```

> 全局及常用可选参数：`--url <baseUrl>`（覆盖 `STUDIO_URL`）、`--profile <id>`（默认使用预设中心的 `★ 默认预设`）、`--feature "<名称>"`、`--verify "<测试命令>"`、`--no-test`、`--no-synth`、`--json`。

---

## 六、MCP Server 接入（让你的主 Agent 直接调用）

如果你习惯在 **Antigravity、Claude Code、Codex 或 Cursor** 里用对话驱动一切，可以把 Studio 注册为本地 Stdio MCP Server，直接在聊天中让主 Agent 帮你拉起跨模型讨论、并发审核或无人修复闭环：

> **前置要求**：`studio-mcp.js` 通过 `STUDIO_URL` 调用本地 Studio HTTP 服务，使用前请确保 `node server.js`（或 `start.bat`）已处于运行状态，并将下方 `<仓库绝对路径>` 替换为你本机克隆路径。

```json
{
  "mcpServers": {
    "dual-agent-studio": {
      "command": "node",
      "args": ["<仓库绝对路径>/bin/studio-mcp.js"],
      "env": {
        "STUDIO_URL": "http://127.0.0.1:3700"
      }
    }
  }
}
```

暴露的 8 个工具：
- `studio_list_profiles`：查看团队预设
- `studio_discuss`：发起多模型方案讨论并自动收敛
- `studio_approve_plan`：一键批准方案（可选 `autoLaunch: true` 直接启动闭环）
- `studio_parallel_review`：并发多模型只读审核（默认 `scopeMode: "git-diff"`）
- `studio_quick_repair`：将审核高危/中危发现一键送入无人修复-复审闭环
- `studio_start_loop`：直接启动无人值守开发-测试-审核-修复闭环
- `studio_get_status`：查询全局状态或指定任务的精简摘要
- `studio_stop`：中止当前活动任务

---

## 七、运行测试与真浏览器验收

```powershell
# 运行全量单元测试、集成测试与 PowerShell 测试
npm test

# 运行真浏览器端到端验收（复用本机 Chrome + playwright-core）
npm run acceptance

# 运行活跃度监控专项验收（需要 Node.js 22+ 内置 WebSocket）
npm run acceptance:liveness
```

> 浏览器验收如需首次准备 `playwright-core`（跳过浏览器内核下载，不污染仓库依赖）：
> ```powershell
> $env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD="1"
> npm install -g playwright-core
> ```

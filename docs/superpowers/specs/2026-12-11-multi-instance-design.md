# Multi-Instance Support Design

## Intent & Why
Users primarily run one task at a time on `http://localhost:3700/`, but occasionally need to run a second independent task in parallel (typically on a different repository or a separate `git worktree`). Copying the whole repository causes duplicate code maintenance, split `team-profiles.json` presets, and accidental port `3700` process kills from `start.ps1`/`start.bat`.

## Goals
- Run multiple concurrent Dual-Agent Studio server instances from a single codebase on distinct ports (`3700`, `3701`, `3702`, …).
- **Share** `team-profiles.json` (via `STUDIO_PROFILES_DIR`) and `models-config.json` in real time across all instances.
- **Isolate** per-instance project lists (`projects.json`), run/audit/planning history (`STUDIO_DATA_DIR`), and `RuntimeGuard` locks (`instance.lock`).
- **Persist** each secondary instance's own history and project list by slot/port or custom name under `.studio-instances/<slot>/`.
- Support two ergonomic launch paths: a one-click **"➕ 新开实例"** button in the web header (with visible port/instance badge & tab title), and `start-instance.ps1` / `start-instance.bat` scripts.
- Protect `start.ps1` / `start.bat` from silently killing an already-running primary `:3700` instance (leave forced restart to `restart.ps1` / `restart.bat`).

## Non-Goals & Anti-Goals
- Do NOT introduce external npm dependencies (zero runtime dependencies rule).
- Do NOT rewrite `Workflow`, `AuditWorkflow`, `PlanningWorkflow`, or `RuntimeGuard` single-slot state machines.
- Do NOT break any existing DOM IDs, global `window.*` functions, or `tests/runtime-guard.tests.js` / `tests/frontend-contract.tests.js` contracts.
- Do NOT add cross-instance filesystem locking across different `STUDIO_DATA_DIR` roots (users run different repos or `git worktree` directories).

## Constraints
- Node.js 18+ built-in standard library + PowerShell 7+ + vanilla JS/CSS.
- Windows-safe atomic persistence (`atomicJson` in `engine/run-store.js`) and detached child spawning (`windowsHide: true`, `detached: true`, `unref()`).
- `.studio-instances/` must be git-ignored in `.gitignore`.
- `POST /api/instances/spawn` must succeed even while the current instance has an active workflow or closure test running.

## Approaches Considered
1. **Shared `.studio/` + per-workspace `RuntimeGuard` locks**: Keeps history unified, but requires rewriting `RuntimeGuard` and startup `recover()` across all engines and does not match the user's desire to keep project lists and histories separated per instance.
2. **Copy-once isolated directories**: Isolates history, but team presets diverge immediately after creation.
3. **Single codebase + `STUDIO_PROFILES_DIR` shared presets + persistent `.studio-instances/<slot>/` data dirs (Selected)**: Matches the exact isolation boundary requested (shared team presets & models, isolated project lists & persistent per-instance history) with zero changes to core workflow engines or `RuntimeGuard`.

## Decided Architecture
- **`engine/instance-manager.js`**:
  - `getInstanceInfo({ port, dataDir, defaultDataDir, profilesDir, instancesRoot, name, pid })`
  - `sanitizeInstanceName(name)` — safe `[a-zA-Z0-9_-]{1,48}` validation, rejects traversal.
  - `isPortAvailable(port, host)` & `findAvailablePort({ startPort, maxPort, host })` via `net.createServer`.
  - `resolveInstanceDataDir({ instancesRoot, port, name })` — defaults to `<instancesRoot>/<port>` or `<instancesRoot>/<sanitizedName>`, verifying containment inside `instancesRoot`.
  - `spawnInstance(options)` — picks free port, creates data dir, spawns detached `node server.js` with `PORT`, `STUDIO_DATA_DIR`, `STUDIO_PROFILES_DIR`, `STUDIO_MODELS_FILE`, `STUDIO_INSTANCES_DIR`, `STUDIO_INSTANCE_NAME`, polls `GET /api/instance` until `pid` matches or times out / child exits early, then `unref()`.
- **`server.js`**:
  - `PROFILES_DIR = process.env.STUDIO_PROFILES_DIR ? path.resolve(process.env.STUDIO_PROFILES_DIR) : runStore.root` passed to `new TeamProfiles(PROFILES_DIR)`.
  - `saveProjects` uses `atomicJson`.
  - `GET /api/instance` returns current instance info (with live `server.address()?.port` fallback to `PORT`).
  - `GET /api/status` includes additive `instance` metadata.
  - `POST /api/instances/spawn` launches a new secondary instance (exempt from busy / live-closure-test 409 gate).
- **Frontend (`public/index.html`, `public/workbench.js`, `public/style.css`)**:
  - Add `#instanceBadge` and `#btnNewInstance` to `.header-status`; update `document.title` with instance tag.
  - Clicking `#btnNewInstance` opens a tab synchronously (with popup-block fallback toast) and navigates to the spawned URL once ready.
- **Scripts & Git**:
  - Add `start-instance.ps1` and `start-instance.bat` for CLI/double-click secondary instance launch (`-Port`, `-Name`, `-Watch`).
  - Update `start.ps1` and `start.bat` to open existing `:3700` instead of killing it when already listening.
  - Add `.studio-instances/` to `.gitignore`.

## Left to Builder
- Exact CSS styling details for `#instanceBadge` across all 4 themes (`dark`, `light-clean`, `light-warm`, `light-sky`).
- Exact toast messages and tooltip copy.

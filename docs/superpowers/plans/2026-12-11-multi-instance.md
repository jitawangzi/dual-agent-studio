# Multi-Instance Support Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enable running multiple concurrent Dual-Agent Studio instances from one repository with shared `team-profiles.json` and isolated per-instance project lists, histories, ports, and locks.

**Architecture:** Add a zero-dependency `engine/instance-manager.js` module for port probing, safe slot directory resolution, and detached child-instance spawning with readiness verification. Wire `STUDIO_PROFILES_DIR`, `GET /api/instance`, and `POST /api/instances/spawn` into `server.js`, add an instance badge and one-click spawn button to the web header, and add Windows `start-instance` scripts while protecting `start.ps1`/`start.bat` from killing running `:3700` instances.

**Tech Stack:** Node.js 18+ built-ins (`http`, `net`, `child_process`, `fs`, `path`), PowerShell 7+, vanilla HTML/CSS/JS, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-11-multi-instance-design.md`

## Global Constraints
- Zero external runtime dependencies (`package.json` must remain dependency-free).
- Must not break any existing DOM IDs or `window.*` functions checked by `tests/frontend-contract.tests.js`.
- Never use native `alert()`; use `showToast()`.
- Must not break `tests/runtime-guard.tests.js` or any existing workflow engine tests.
- Windows-compatible detached spawning (`detached: true`, `windowsHide: true`, `unref()`) and `atomicJson` persistence.

## Review Focus
- Path traversal or unsafe characters in custom instance `name` (e.g., `../escape`, `a/b`, empty whitespace) must be rejected with `INVALID_INSTANCE_NAME` before touching disk.
- Requesting an already-occupied `port` in `POST /api/instances/spawn` must fail fast with `409 PORT_IN_USE` without killing the existing listener.
- Spawning a child server that crashes immediately or hangs without binding must reject cleanly with `INSTANCE_SPAWN_FAILED` / `INSTANCE_START_TIMEOUT` and never leave an orphan process behind.
- Calling `POST /api/instances/spawn` while the primary instance has an active workflow or closure test must still succeed (never blocked by `409 WORKFLOW_BUSY` / `PREVIOUS_PROCESS_STILL_RUNNING`).
- A secondary instance spawning a third instance must inherit the same shared `STUDIO_PROFILES_DIR` (pointing to primary `.studio`), not its own isolated `STUDIO_DATA_DIR`, so all instances share one `team-profiles.json`.

---

### Task 1: Implement `engine/instance-manager.js` with TDD

**Files:**
- Create: `engine/instance-manager.js`
- Test: `tests/multi-instance.tests.js`

**Interfaces:**
- Produces:
  - `sanitizeInstanceName(name: string) -> string` (throws `INVALID_INSTANCE_NAME`)
  - `isPortAvailable(port: number, host?: string) -> Promise<boolean>`
  - `findAvailablePort({ startPort?: number, maxPort?: number, host?: string }) -> Promise<number>` (throws `NO_AVAILABLE_PORT`)
  - `resolveInstanceDataDir({ instancesRoot: string, port: number, name?: string }) -> string`
  - `getInstanceInfo({ port: number, dataDir: string, defaultDataDir: string, profilesDir: string, instancesRoot: string, name?: string, pid?: number }) -> object`
  - `spawnInstance(options) -> Promise<{ ok: true, pid: number, port: number, url: string, name: string, dataDir: string, profilesDir: string }>`

- [ ] **Step 1: Write failing unit tests in `tests/multi-instance.tests.js`**
  Tests covering:
  - `sanitizeInstanceName` accepts `project-b_1`, rejects `../evil`, `a/b`, empty string.
  - `resolveInstanceDataDir` uses `<instancesRoot>/<port>` when unnamed and `<instancesRoot>/<name>` when named, strictly contained in `instancesRoot`.
  - `isPortAvailable` and `findAvailablePort` skip an actively listening TCP server port and return the next free port.
  - `getInstanceInfo` distinguishes primary vs secondary instance and `sharedProfiles` flag.
  - `spawnInstance` fails fast with `PORT_IN_USE` when requested port is busy, and fails fast with `INSTANCE_SPAWN_FAILED` when child exits immediately.
- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test tests/multi-instance.tests.js`
  Expected: FAIL (`Cannot find module '../engine/instance-manager'`).
- [ ] **Step 3: Implement `engine/instance-manager.js`**
  Implement all exported functions using Node built-ins (`net`, `http`, `fs`, `path`, `child_process`). Verify readiness via `GET http://127.0.0.1:<port>/api/instance` checking `data.pid === child.pid`, cleaning up child on timeout.
- [ ] **Step 4: Run test to verify it passes**
  Run: `node --test tests/multi-instance.tests.js`
  Expected: PASS.

---

### Task 2: Wire `STUDIO_PROFILES_DIR`, `GET /api/instance`, and `POST /api/instances/spawn` in `server.js`

**Files:**
- Modify: `server.js`
- Test: `tests/multi-instance.tests.js`

**Interfaces:**
- Consumes: `getInstanceInfo`, `spawnInstance` from `engine/instance-manager.js`.
- Produces:
  - `GET /api/instance` -> `200 { port, name, isPrimary, dataDir, profilesDir, sharedProfiles, pid }`
  - `GET /api/status` -> adds `instance` field with same metadata
  - `POST /api/instances/spawn` -> `200 { ok: true, pid, port, url, name, dataDir, profilesDir }` (or `409` for `PORT_IN_USE`, `400` for `INVALID_INSTANCE_NAME` / `INVALID_PORT`)

- [ ] **Step 1: Add failing end-to-end HTTP multi-instance tests to `tests/multi-instance.tests.js`**
  Tests covering:
  - Spawning a real secondary instance from a running primary server via `POST /api/instances/spawn` (with isolated temp `STUDIO_DATA_DIR`, `STUDIO_PROFILES_DIR`, `STUDIO_INSTANCES_DIR`).
  - Verifying `GET /api/instance` and `GET /api/status` report distinct ports, distinct `dataDir`, and identical `profilesDir` (`sharedProfiles: true`).
  - Verifying saving a custom Team Profile on Instance 1 is immediately readable via `GET /api/profiles` on Instance 2, and vice versa.
  - Verifying `POST /api/projects` and creating a workflow/planning/audit record on Instance 1 do NOT appear in Instance 2 (`projects.json` and history strictly isolated), and restarting Instance 2 on the same slot preserves its own `projects.json` and history.
  - Verifying spawning a third instance from Instance 2 inherits the primary `STUDIO_PROFILES_DIR`.
  - Verifying two instances can execute mock workflows concurrently without `WORKFLOW_BUSY` or `INSTANCE_LOCKED`, and that `POST /api/instances/spawn` succeeds even while Instance 1 is actively running a task.
  - Cleanly terminating all spawned child servers in `t.after(...)`.
- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test tests/multi-instance.tests.js`
  Expected: FAIL (endpoints `/api/instance` and `/api/instances/spawn` missing).
- [ ] **Step 3: Update `server.js`**
  - Support `STUDIO_PROFILES_DIR` and `STUDIO_INSTANCES_DIR` and `STUDIO_INSTANCE_NAME`.
  - Switch `saveProjects` to `atomicJson`.
  - Add `GET /api/instance`, `instance` field on `GET /api/status`, and `POST /api/instances/spawn` (exempt from live closure-test 409 check).
- [ ] **Step 4: Run test to verify it passes**
  Run: `node --test tests/multi-instance.tests.js`
  Expected: PASS.

---

### Task 3: Add UI Instance Badge, Tab Title, and "➕ 新开实例" Button

**Files:**
- Modify: `public/index.html`
- Modify: `public/workbench.js`
- Modify: `public/style.css`
- Test: `tests/multi-instance.tests.js`

**Interfaces:**
- Consumes: `GET /api/instance`, `POST /api/instances/spawn`.
- Produces: DOM elements `#instanceBadge`, `#btnNewInstance`; helper methods on `window.workbenchApp`.

- [ ] **Step 1: Add failing UI contract & behavior tests to `tests/multi-instance.tests.js`**
  Tests covering:
  - `public/index.html` contains `#instanceBadge` and `#btnNewInstance`.
  - `public/workbench.js` initializes instance badge & `document.title` from `/api/instance`, marks secondary instances cleanly, and handles `#btnNewInstance` click (including popup-blocked fallback and error toast without native `alert()`).
- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test tests/multi-instance.tests.js`
  Expected: FAIL.
- [ ] **Step 3: Update `public/index.html`, `public/workbench.js`, and `public/style.css`**
  - Add `#instanceBadge` and `#btnNewInstance` to `.header-status`.
  - Wire load + click handlers in `public/workbench.js`.
  - Add theme-aware styles for `.instance-badge` and `.instance-badge.secondary` in `public/style.css` (dark + 3 light themes).
- [ ] **Step 4: Run tests**
  Run: `node --test tests/multi-instance.tests.js && node tests/frontend-contract.tests.js`
  Expected: PASS.

---

### Task 4: Windows Startup Scripts, `.gitignore`, and `package.json` Test Registration

**Files:**
- Create: `start-instance.ps1`
- Create: `start-instance.bat`
- Modify: `start.ps1`
- Modify: `start.bat`
- Modify: `.gitignore`
- Modify: `package.json`
- Test: `tests/multi-instance.tests.js`

- [ ] **Step 1: Add failing script/config contract checks to `tests/multi-instance.tests.js`**
  Verify `.gitignore` ignores `.studio-instances/`, `start-instance.ps1` & `start-instance.bat` exist and pass PowerShell syntax parsing (`pwsh`), and `start.ps1` / `start.bat` do not unconditionally kill port `3700`.
- [ ] **Step 2: Run test to verify it fails**
  Run: `node --test tests/multi-instance.tests.js`
  Expected: FAIL.
- [ ] **Step 3: Create `start-instance.ps1` & `start-instance.bat`, update `start.ps1`, `start.bat`, `.gitignore`, and `package.json`**
  - `start-instance.ps1`: supports `-Port`, `-Name`, `-Watch`, auto-picks first free port `3701..3799`, sets `STUDIO_DATA_DIR` to `.studio-instances/<name-or-port>` and `STUDIO_PROFILES_DIR` to `.studio`, opens browser, starts `node server.js`.
  - `start-instance.bat`: launches `start-instance.ps1` via `pwsh`.
  - `start.ps1` / `start.bat`: if port `3700` is already listening, open `http://localhost:3700` and notify user instead of killing the running process.
  - `.gitignore`: add `.studio-instances/`.
  - `package.json`: include `node --check engine/instance-manager.js` and `tests/multi-instance.tests.js` in `npm test`.
- [ ] **Step 4: Run full verification**
  Run: `npm test`
  Expected: All Node tests, frontend contract tests, server tests, and PowerShell test suites pass with 0 failures.

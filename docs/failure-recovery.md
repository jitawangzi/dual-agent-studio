# Workflow failure and recovery contract

The independent executed test gate remains authoritative. A developer's final response or a provider exit code of zero alone cannot approve a run. No new runtime dependencies or automatic model switches are used.

## Native execution and diagnostics

Codex must emit a bound native thread, exactly one successful `turn.completed`, and a nonempty `agent_message` matching its last-message file. Nonzero CLI exit, native error/failed turn, conflicting identity, malformed events, missing final output or missing terminal result fail closed. Identity is checkpointed before final output; a conflicting thread cannot replace the saved identity.

A failed `command_execution` is distinct from CLI startup failure. A sandbox provisioning failure inside a command can be a degraded diagnostic when a later command succeeds and native completion is valid. An unrecovered sandbox failure blocks completion. Other command failures remain degraded diagnostics. These are not evidence that the independent test gate executed or passed. Full events remain in invocation logs; `PROVIDER_DEGRADED_DIAGNOSTIC` records the command, reason, event position and recovered/degraded state.

An actual failed command reporting denied permission or automatic approval rejection blocks completion, even if later commands succeed. The error exposes the blocked action, reason and `OPERATOR_ATTENTION` state. Recovery never requests escalation or replays that action automatically. Successful response/source text quoting a refusal, HTTP 429 or quota is not itself a provider failure.

## Bounded reviewer output correction

`Workflow.create` accepts `reviewOutputCorrections`: integer 0–2, default **1** additional response per material part. Zero disables correction. Only the Antigravity reviewer is enabled because its adapter enforces native conversation identity and binding. Other workflows/providers retain their existing explicit phase-resume behavior.

After a real reviewer response fails an allowlisted JSON/schema/receipt validation, the engine requests a new full response in the **same independent native conversation**, for **only that failed material part**. The original complete prompt, source chunks, package and receipt are retained. Completed parts are reused; DEV and the test command do not replay. No field aliasing (including `chunkHashes` to `coverage`), fabricated coverage, partial findings, manual verdict repair or receipt waiver occurs. A supplied receipt is validated; multipart responses require the exact package ID, part ID and chunk coverage.

Every real invocation has its own call-ledger entry and consumes the existing execution budget. Original invalid response and prompt artifacts, `INVALID_RESPONSE` attempts, `failureHistory`, and `reviewOutputRecovery` entries persist. Correction counters and the original absolute part deadline persist across phase resume; a resume cannot replenish the allowance or replay an interrupted correction. Even a valid response arriving after that deadline fails with `TIMED_OUT`. Repeated malformed output stops after the configured finite allowance. A new package/round has a distinct review identity, while the existing run budget continues to apply.

Before correction and after its response, the engine rechecks actual source, source snapshot, material artifact digest, test gate artifact/digest, test command, all run configuration, reviewer session, approval, decisions and acceptance criteria. Changes fail closed. Missing/poisoned native bindings, cancellation, exhausted budget, expired original deadline or insufficient gate evidence block correction. Context requests and unverified bug closure are not format corrections. No partial response changes the bug inventory.

## Failure metadata and remaining limits

Call attempts and run failures expose categories for startup/native execution, native binding, permission/tool failure, quota, rate limit, authentication, unavailable models, invalid arguments, output format, test gate failure, timeout, cancellation, source/config changes and budget exhaustion. The full error remains in private artifacts/logs; metadata is bounded for display. Original failures remain in history after a successful correction.

Quota/billing takes precedence over HTTP 429 rate-limit classification. Structured successful protocol events are excluded from classification. Rate-limit metadata can expose parsed `Retry-After` seconds/date; **this change does not automatically retry rate limits**. `retryable` describes a potentially transient provider category, not authorization to replay a phase. Authentication, quota, permission, invalid arguments, model unavailability and unknown execution/timeout state require operator attention. DEV is never automatically replayed for provider timeout or unknown execution state; existing test-gate self-healing remains separate.

This is a runtime/transport contract, not evidence of real-model acceptance. Independent AGY review remains a controller/workbench step. Load backend changes only after the controller confirms a terminal run and no remaining native processes; do not restart during an active workflow.

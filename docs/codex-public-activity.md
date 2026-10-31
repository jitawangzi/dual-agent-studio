# Codex public activity

The provider bridge streams controller-authored lifecycle metadata for Codex through the existing bounded CLI diagnostic journal and run_update/API activity projection. The cockpit identifies Codex developer activity and displays observed tool execution, last meaningful progress and transport silence. There is no new frontend configuration.

Only thread/turn startup, known command_execution/mcp_tool_call lifecycle transitions, terminal receipt, exit, EOF and cleanup are observed. Tool IDs are used internally for bounded deduplication (512 items); duplicate/regressing updates cannot refresh progress. Unknown tool types or unsupported states display UNKNOWN without claiming model work. No reasoning, messages, command arguments, output, URLs, tool parameters or credentials enter activity records. The journal retains at most 128 metadata events. Heartbeats update transport time only.

Capability and inventory probe exits do not mark task exit. Terminal receipt remains RUNNING/WAITING_CLI_EXIT until the existing native thread, final response, exit status, EOF and cleanup checks succeed. Missing terminal, native failure and conflicting identity remain failures. Native stdout/stderr continue draining under the existing stream limits and absolute deadlines. Public telemetry does not weaken completion validation or count as review approval.

Regression tests use owned executable fixtures through the production bridge/stream pump and an isolated workflow. They are not a claim of real Codex/AGY native acceptance. The controller reloads the guarded idle hosting server after deployment and performs live acceptance separately; developer work must not stop or restart that host.

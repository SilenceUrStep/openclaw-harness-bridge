# Configuration reference

All keys live in `openclaw.json → plugins.entries["harness-bridge"].config`.
**Every key is optional** — the plugin is fully functional with zero configuration
(data directory, ledger, adapters, status line, turn injection, metrics, agent-ops log,
watchdog and daily report all come with working defaults). This table is generated from
the same source the `harness_doctor` config check uses (`src/lifecycle/doctor.ts → CONFIG_KEY_TABLE`).

> **Repo layout (2026-12 module reorg)**: `src/core/` (ledger/adapters/transport/params + shared types) ·
> `src/runner/` (cli/http/dsh runners + resilience/routing/worktree/permission) ·
> `src/observability/` (metrics/statusline/agent-ops-log/daily-report/selfcheck/diagnose) ·
> `src/lifecycle/` (watchdog/health/doctor/doctor-schedule/lost-sweep) ·
> `src/assistant/` (turnprepare/taskboard-auto/wake-agent/mount/sync) ·
> `src/config/` + `src/tools/` (config schema + tool definitions split from the entry) ·
> `src/index.ts` (entry wiring only).

| Key | Default (unset behavior) | Description |
|-----|--------------------------|-------------|
| `dataDir` | `~/.openclaw/harness-bridge` | Data directory (SQLite ledger / task logs / user adapters) |
| `adaptersDir` | `<dataDir>/adapters` | Extra adapter directory (same-name file overrides a built-in) |
| `paramsFile` | built-in `params/model_params.json` | Model parameter dictionary JSON path |
| `notifyCommand` | *(none — alert & daily-report push disabled, everything else runs)* | Shell command executed on task finish / alerts. v0.4.8 event types: `task_failed` (default) / `task_success` / `task_stall` / `health_change` / `selfcheck` / `daily_report` / `doctor_report`; v0.4.12 adds `permission_ask` / `permission_timeout`; v0.4.13 adds `onboarding` |
| `defaultTimeoutMs` | `600000` | Default `harness_run` timeout ms (when no taskType applies) |
| `defaultTimeoutByTaskType` | `{coding: 2700000, general/analysis/search: 600000}` | taskType → default timeout ms map (overrides built-ins when `timeoutMs` omitted) |
| `globalWorkspace` | *(none — serve process cwd is used)* | v0.4.4 fallback workspace when `harness_run` omits `cwd` |
| `successNotifyMinDurationMs` | `60000` | notify on success only when duration ≥ threshold (`<=0` disables). v0.4.13 silent-dead-zone fix: default lowered from 300000 (5 min) to 60000 (1 min) — with `wakeAgent.enabled` off, the success notification is the orchestrator's only completion signal for short tasks |
| `statusLineEnabled` | `true` | v0.4 append a background-tasks status line to every outbound reply |
| `taskboardFile` | *(none — status line uses the ledger only)* | v0.4 markdown taskboard path (status line merge + auto dispatch logging) |
| `turnPrepareEnabled` | `true` | v0.4.1 inject running-task list into every agent turn (zero injection when idle) |
| `metricsEnabled` | `true` | v0.4.1 in-process metrics sampler (memory / event-loop p99, 24h ring) |
| `eventRetentionDays` | `30` | v0.4.1 `task_event` retention days (`0` disables cleanup) |
| `agentOpsLogEnabled` | `true` | v0.4.5 agent-layer tool-call ops log |
| `agentOpsLogFile` | `<dataDir>/agent-ops.log` | v0.4.5 ops log file path |
| `agentOpsLogMaxBytes` | `10485760` | v0.4.6 ops log rotation threshold bytes (`0` disables rotation) |
| `agentOpsLogKeep` | `7` | v0.4.6 ops log rotation kept files (`.1`–`.N`) |
| `dailyReport.enabled` | `true` | v0.4.6 daily ledger report push (via `notifyCommand`, fail-open) |
| `dailyReport.hour` | `21` | v0.4.6 push hour (Asia/Shanghai), once per day |
| `healthWatchdog.enabled` | `true` | v0.4.3 periodic adapter health probing |
| `healthWatchdog.intervalMs` | `300000` | v0.4.3 probe interval ms (5 min) |
| `delegate.backend` | `official-acp` | v0.5-phase2 delegation-backend dual track. `official-acp` (default, also when unset): a `harness_run` routed to `opencode` becomes a **thin-shell dispatch** — the tool returns a ready-to-run `sessions_spawn` call plan (`runtime:"acp"`, `agentId:"opencode"`, translated task prompt, label/cwd/timeout/resume shaped from the request) plus an instruction to execute it verbatim; the plugin never runs the task itself (the official ACP spawn authority stays with the model — 2026-12-10 audit), and the run lands in the ledger via the official collector (`source=official-subagent`, `harness=official`). `wait=true` degrades to async with an explicit note, `worktree=true` is ignored (ACP does not support worktrees), `retryOf` translates to ACP `resumeSessionId`. `plugin-runner` is the config-only fallback that keeps the v0.4 plugin http/cli runner chain untouched (ledger `source=harness-bridge`) — flip back if official ACP misbehaves, no code changes needed. dsh / echo and all other adapters are unaffected by this key |
| `routing.mode` | `guided` | v0.5-phase2 turn routing-injection mode. `guided` (default, also when unset) injects a short delegation-routing prompt on idle turns (coding → official ACP `sessions_spawn(runtime:"acp", agentId:"opencode")`; chores/retrieval → `harness_run harness="dsh"`; pure reasoning → native subagent) and keeps the running-task list on turns that have tasks (list wins, never both — bounded context growth); `manual` restores the v0.4 behavior (zero injection when idle) |
| `routing.retryAttempts` | `1` when a `routing` section exists; `0` (no retry/fallback, v0.4.2 behavior) when the section is absent | v0.4.3 same-harness auto-retry count after failure |
| `routing.default` | *(none — capabilities / taskType routing decides)* | v0.4.3 default harness when nothing matches |
| `routing.rules` | *(none — capability-based routing)* | v0.4.3 taskType → harness routing rule overrides |
| `routing.fallback` | *(none)* | v0.4.3 harness → fallback chain |
| `timeouts.idleTimeoutMs` | `300000` | v0.4.3 HTTP SSE idle-silence check threshold ms (`0` disables) |
| `timeouts.maxDurationMs` | `7200000` | v0.4.3 HTTP total-duration backstop ms (`0` disables); check-then-settle, never a blind kill |
| `timeouts.sessionCheckMaxRetries` | `3` | v0.4.3 consecutive still-running checks before a stall alert |
| `permissionAsk.enabled` | `true` | v0.4.12 OpenCode permission-ask human-approval channel (http tasks): probe pending permissions during the runner loop, push `HB_ALERT=permission_ask` once per requestID, expose `harness_permission` list/reply |
| `permissionAsk.timeoutMs` | `1800000` | v0.4.12 pending-permission timeout ms (30 min); on expiry auto-`POST /permission/{id}/reply` with `reject` and push `HB_ALERT=permission_timeout` |
| `wakeAgent.enabled` | `false` (default off; explicitly set `true` to enable) | v0.4.12 wake the orchestrating agent on task terminal states: after the terminal notification is delivered, inject a one-line wake text via `openclaw system event --mode now` (success requires duration ≥ `successNotifyMinDurationMs`; failed/timeout follow the 60s notify throttle window; deduped per task+status; fail-open) |
| `wakeAgent.timeoutMs` | `15000` | v0.4.12 openclaw injection timeout ms; a missing/unresponsive `openclaw` CLI only logs a one-line warning and skips |
| `wakeAgent.sessionKey` | (unset) | v0.4.12 target session key for the wake injection (e.g. `agent:main:openclaw-weixin:direct:xxx`); unset keeps the default `agent main session` (backward compatible). Configure this to wake a user-visible session so the wrap-up report is actually seen; when the key is a `direct:` session, the wake text's confirmation instruction automatically carries an explicit message target (extracted from the key, with `channel`/`accountId` matching `HB_NOTIFY_TARGET` in `scripts/hb_notify.sh`) |
| `worktree.enabled` | `false` | v0.4.8 allow `harness_run` `worktree=true` to run the task in an isolated git worktree (`<dataDir>/worktrees/<taskId>`, branch `hb-wt/<taskId>`); `false` degrades to normal execution with a ledger event |
| `doctorSchedule.enabled` | `true` | v0.4.8 scheduled doctor run (v0.4.7 checks on a daily timer); error-level findings push `HB_ALERT=doctor_report` via `notifyCommand`, green/warn-only runs stay ledger-only |
| `doctorSchedule.hour` | `8` | v0.4.8 doctor schedule hour (Asia/Shanghai), once per day |
| `hostVersionOverride` | *(none — auto-detect via api / `OPENCLAW_VERSION` env / `openclaw` package.json)* | v0.4.8 pin the host version reported by self-check / doctor, skipping the feature-detect fallback chain (for hosts without a version API) |
| `sampler.enabled` | `false` | v0.4.10 in-process metrics sampler switch (default off = no sampling timer started at all); when on, samples memory / event-loop p99 every minute with daily archiving |
| `sampler.archiveDays` | `30` | v0.4.10 sampler daily-archive retention days (expired archive files are auto-cleaned) |
| `firstRun.onboarding` | `false` | v0.4.13 first-run onboarding switch (opt-in, default off). When `true`, the first plugin load probes harness availability via `probeAllAdapters`; if **zero** harnesses are available and `notifyCommand` is set, a Quick Start guide is pushed once (`HB_ALERT=onboarding`). A marker file `<dataDir>/onboarding-done.json` (`{ ts, harnessProbe }`) is written after every first probe — including failed ones (fail-safe: no repeated nagging on network jitter); once the marker exists, onboarding never fires again |
| `observe.officialSubagents` | `true` | v0.5-phase1 official-subagent observation projection switch. When on (default), the plugin consumes the official typed hooks `subagent_spawned` / `subagent_progress` / `subagent_ended` and projects official subagent & ACP runs into the ledger (`source=official-subagent`, `harness=official`), the WeChat status line, failure alerts (`HB_ALERT=official_task_failed` on error/timeout/killed) and the daily report; per-run output tokens are collected via the agent-events `usage` stream. Set to `false` to disable collection entirely |

Adapter credentials are not plugin config: e.g. the OpenCode HTTP transport reads
`OPENCODE_SERVER_USERNAME` / `OPENCODE_SERVER_PASSWORD` from the gateway environment.

Machine-specific alert delivery values are env-injected into `scripts/hb_notify.sh`:
`HB_NOTIFY_TARGET` (required to actually send), `HB_NOTIFY_CHANNEL` (default `openclaw-weixin`),
`HB_NOTIFY_BIN` (default `openclaw` from PATH).

/**
 * tools/task-tools.ts — 任务生命周期工具（harness_run / harness_status / harness_permission）
 *
 * 从 index.ts 抽出（2026-12-03 批4 瘦身）。工具对象原文搬运，deps 注入闭包引用。
 */
import { getAdapter, listAdapters } from "../core/adapters.js";
import { openLedgerAt, type Ledger, type TaskRecord } from "../core/ledger.js";
import { runHttpTask } from "../runner/runner-http.js";
import { runDshTask } from "../runner/runner-dsh.js";
import { describePermission, fetchPendingPermissions, replyPermission } from "../runner/permission.js";
import { wakeAgent } from "../assistant/wake-agent.js";
import { Type } from "typebox";
import { expandHome, resolveDataDir, type BridgeConfig } from "../core/adapters.js";
import { resolveRoute, resolvePolicy } from "../runner/routing.js";
import { resolveWorkspace, silentDeadZoneWarning } from "../runner/runner.js";
import {
  buildThinShellResponse,
  isThinShellTarget,
  resolveDelegateBackend,
} from "../runner/thin-shell.js";
import { WorktreeDecision, planWorktree, createWorktree } from "../runner/worktree.js";
import { DispatchMeta, DispatchResult } from "../runner/resilience.js";
import path from "node:path";
import { mkdirSync } from "node:fs";
import { resolveTransport, StdioRpcTransport, HttpTransport, probeHttpHealth, cliFallbackOf } from "../core/transport.js";
import { runTask, fillTemplate, extractSessionId, formatTaskLine, resolveTaskTimeout } from "../runner/runner.js";
import { spawnSync } from "node:child_process";
import { OrchestrationOutcome, orchestrate } from "../runner/resilience.js";
import { probeAvailability } from "../lifecycle/health.js";
import { LedgerEvent } from "../core/ledger.js";
import { processAlive } from "../observability/statusline.js";
import { summarizeCost } from "../core/ledger.js";
import { resolveEventLimit } from "../index.js";

/**
 * v0.4.13 静默死区预警（harness_run 派单响应内联，纯提示不阻断派发）：
 * 后台派发（wait=false，同步等待无死区）且 wakeAgent.enabled !== true 且任务为短任务
 * （无预估时长或预估 ≤ 成功通知门槛）→ 返回警告文案，追加在返回体 notes 字段。
 */
export function harnessRunSilentWarning(input: {
  wait: boolean;
  wakeAgentEnabled?: boolean;
  successNotifyMinDurationMs?: number;
  estimatedDurationMs?: number | null;
}): string | undefined {
  if (input.wait) return undefined;
  return silentDeadZoneWarning({
    wakeAgentEnabled: input.wakeAgentEnabled,
    estimatedDurationMs: input.estimatedDurationMs,
    successNotifyMinDurationMs: input.successNotifyMinDurationMs,
  });
}

/** 接线层注入的依赖（index.ts tools() 构造；对齐 index.ts 模块级引用） */
export interface ToolDeps {
  metricsSampler: any; // 类型随接线层对齐收紧
  openLedger: any; // 类型随接线层对齐收紧
  runResponse: any; // 类型随接线层对齐收紧
}

export function buildTaskTools(deps: ToolDeps, tool: any) {
  return [
    tool({
          name: "harness_run",
          label: "Harness Run",
          description:
            "把编码任务委派给指定 harness。默认后台执行（台账记录，完成后可用 harness_status 查询）；wait=true 同步等待并返回输出尾部。v0.4.3：harness 可省略，按 taskType 的 capabilities 路由或 routing.default 兜底；失败自动重试（默认 1 次）+ harness 不可用时按降级链接管，全程记事件台账。v0.5-phase2 双轨（delegate.backend，默认 official-acp）：opencode 目标走薄壳直派——返回 sessions_spawn 调用计划（runtime=acp, agentId=opencode），你必须立即按返回体 instruction 原样执行该 spawn；plugin-runner 回退走插件 runner。",
          parameters: Type.Object({
            harness: Type.Optional(
              Type.String({ description: "adapter id（见 harness_list）；省略时按 taskType/路由配置选择" }),
            ),
            taskType: Type.Optional(
              Type.String({ description: "v0.4.3 任务类型（如 coding/general/analysis/search），按 capabilities 路由" }),
            ),
            prompt: Type.String({ description: "任务指令全文" }),
            resumeSessionId: Type.Optional(
              Type.String({ description: "续接会话 ID（adapter 需支持 resume）" }),
            ),
            cwd: Type.Optional(
              Type.String({
                description:
                  "工作目录（编码任务推荐显式传项目文件夹）；不传时用 globalWorkspace 兜底，仍未配置则用 serve 进程默认目录",
              }),
            ),
            wait: Type.Optional(
              Type.Boolean({ description: "同步等待完成，默认 false（后台执行）" }),
            ),
            timeoutMs: Type.Optional(
              Type.Number({
                description:
                  "超时毫秒；省略时按 taskType 默认（v0.4.4：coding 2700000，general/analysis/search 600000，无 taskType 600000）",
              }),
            ),
            retryOf: Type.Optional(
              Type.String({
                description:
                  "重试指定失败任务（fork-before-retry）：先 fork 原会话再续跑，幂等不污染原会话。值 = 原 taskId（须为 failed/timeout/lost 且有 sessionId）",
              }),
            ),
            worktree: Type.Optional(
              Type.Boolean({
                description:
                  "v0.4.8 在独立 git worktree 中执行（默认 false）：需配置 worktree.enabled=true；在 <dataDir>/worktrees/<taskId> 建基于 HEAD 的 worktree（分支 hb-wt/<taskId>），任务结束后保留供人工审查合并；非 git 仓库/未开开关时降级为普通执行并记台账事件",
              }),
            ),
          }),
          execute: async (params: any, config: any) => {
            const cfg = config as BridgeConfig;
            const adapters = listAdapters(cfg);
            const route = resolveRoute(cfg, adapters, {
              harness: params.harness,
              taskType: params.taskType,
            });
            if ("error" in route) return { error: route.error };
            const target = adapters.find((a) => a.id === route.harness);
            if (!target) {
              const known = adapters.map((a) => a.id).join(", ");
              return { error: `未知 harness: ${route.harness}（可用: ${known}）` };
            }
            const dataDir = resolveDataDir(cfg);
            const tasksDir = path.join(dataDir, "tasks");
            mkdirSync(tasksDir, { recursive: true });
            const ledger = deps.openLedger(cfg);
            const wait = params.wait === true;

            // manual retryOf（fork-before-retry）保持 0.4.2 语义：仅首次派发生效。
            // v0.5-phase2 前移：薄壳直派分支同样需要 forkFromSessionId（→ ACP resume），且与 worktree/工作区无依赖
            let forkFromSessionId: string | undefined;
            let cliResumeSessionId = params.resumeSessionId;
            if (params.retryOf) {
              const old = ledger.getById(params.retryOf);
              if (!old) return { error: `retryOf 任务不存在: ${params.retryOf}` };
              if (!["failed", "timeout", "lost"].includes(old.status)) {
                return { error: `仅失败任务可重试（原任务状态: ${old.status}）` };
              }
              if (!old.sessionId) return { error: "原任务无 sessionId，无法 fork 续跑" };
              forkFromSessionId = old.sessionId;
            }

            // v0.4.4 工作区三级解析：显式 cwd > globalWorkspace 兜底 > serve 进程默认（不再兜底插件数据目录）
            let ws = resolveWorkspace(params.cwd, cfg.globalWorkspace);

            // v0.5-phase2（RFC T2.2/T2.3）双轨分流：delegate.backend=official-acp（默认）且路由目标在
            // 薄壳白名单（当前仅 opencode）→ 薄壳直派：不落 running 台账、不建 worktree，参数整形+
            // 指令翻译后由调用方 agent 执行官方 sessions_spawn（插件侧无 ACP 派发权——2026-12-10 审计实锤）；
            // 官方任务由阶段 1 采集器投影入台账（source=official-subagent）。
            // plugin-runner（配置回退）或非白名单目标（dsh/echo 等）走原 runner 链路不动。
            if (resolveDelegateBackend(cfg) === "official-acp" && isThinShellTarget(route.harness)) {
              return buildThinShellResponse({
                adapterId: route.harness,
                prompt: params.prompt,
                cwd: ws.cwd,
                cwdSource: ws.source,
                timeoutMs: resolveTaskTimeout({
                  explicitTimeoutMs: params.timeoutMs,
                  taskType: params.taskType,
                  defaultTimeoutMs: cfg.defaultTimeoutMs,
                  defaultTimeoutByTaskType: cfg.defaultTimeoutByTaskType,
                  maxDurationMs: cfg.timeouts?.maxDurationMs,
                  isHttp: false,
                }).timeoutMs,
                resumeSessionId: cliResumeSessionId,
                retryResumeSessionId: forkFromSessionId,
                wait,
                worktreeRequested: params.worktree === true,
              });
            }

            // v0.4.8 worktree 隔离：请求 worktree 且开关开启 → 建独立 worktree 接管 cwd（后续重试/降级同样在 worktree 内执行）；
            // 未开开关 / 无 cwd / 非 git 仓库 / 创建失败 → 降级为普通执行（原因记台账 worktree 事件）
            let worktreePlan: WorktreeDecision = { action: "skip" };
            if (params.worktree === true) {
              worktreePlan = planWorktree({
                requested: true,
                enabled: cfg.worktree?.enabled === true,
                cwd: ws.cwd,
                dataDir,
              });
              if (worktreePlan.action === "create") {
                const created = createWorktree({ baseCwd: ws.cwd as string, dataDir, taskId: worktreePlan.taskId });
                if (created.ok && created.path && created.branch) {
                  ws = { ...ws, cwd: created.path };
                  worktreePlan = { action: "create", taskId: worktreePlan.taskId, path: created.path, branch: created.branch };
                } else {
                  worktreePlan = { action: "degrade", reason: created.reason ?? "worktree 创建失败，降级为普通执行" };
                }
              }
            }

            const policy = resolvePolicy(cfg, route);
            let onFinalHandler: ((rec: TaskRecord) => void) | undefined;
            const onFinalRef = wait ? undefined : (rec: TaskRecord) => onFinalHandler?.(rec);
            const dispatch = async (harnessId: string, meta: DispatchMeta): Promise<DispatchResult> => {
              const adapter = harnessId === route.harness ? target : adapters.find((a) => a.id === harnessId);
              if (!adapter) return { ok: false, error: `路由目标 harness 未注册: ${harnessId}` };
              const transport = resolveTransport(adapter);
              // v0.4.4 统一超时解析：显式 > taskType 显式配置 > http 全局兜底 > 内置 taskType 默认 > 全局默认
              const resolved = resolveTaskTimeout({
                explicitTimeoutMs: params.timeoutMs,
                taskType: params.taskType,
                defaultTimeoutMs: cfg.defaultTimeoutMs,
                defaultTimeoutByTaskType: cfg.defaultTimeoutByTaskType,
                maxDurationMs: cfg.timeouts?.maxDurationMs,
                isHttp: transport.kind === "http",
              });
              const timeoutMs = resolved.timeoutMs;
              const trackResolved = (rec: TaskRecord): TaskRecord => {
                try {
                  ledger.addEvents(rec.id, [
                    {
                      type: "timeout_resolved",
                      payload: {
                        timeoutMs: resolved.timeoutMs,
                        source: resolved.source,
                        taskType: params.taskType ?? null,
                        transport: transport.kind,
                      },
                      ts: new Date().toISOString(),
                    },
                    {
                      type: "workspace_resolved",
                      payload: {
                        cwd: ws.cwd ?? null,
                        source: ws.source,
                        transport: transport.kind,
                      },
                      ts: new Date().toISOString(),
                    },
                  ]);
                } catch {
                  // 事件写入失败不影响派发
                }
                return rec;
              };
              const runCommon = {
                adapter,
                prompt: params.prompt,
                cwd: ws.cwd,
                wait,
                timeoutMs,
                timeoutSource: resolved.source,
                successNotifyMinDurationMs: cfg.successNotifyMinDurationMs,
                ledger,
                tasksDir,
                notifyCommand: cfg.notifyCommand,
                // v0.4.12 任务终态唤醒 agent：默认关闭落在接线层（存在同会话 writer 竞争等不稳定因素，用户显式配置 enabled: true 才启用）；sessionKey 定向唤醒用户可见会话
                wakeAgent: {
                  enabled: cfg.wakeAgent?.enabled ?? false,
                  timeoutMs: cfg.wakeAgent?.timeoutMs,
                  sessionKey: cfg.wakeAgent?.sessionKey,
                },
                // v0.4.8 worktree 隔离：仅首次派发沿用计划好的 taskId（与 worktree 目录/分支名一致）；重试/降级任务自生成 ID
                ...(worktreePlan.action === "create" && meta.isInitial ? { taskId: worktreePlan.taskId } : {}),
                ...(onFinalRef ? { onFinal: onFinalRef } : {}),
              };
              if (transport.kind === "stdio-rpc") {
                const rec = await runDshTask({
                  ...runCommon,
                  transport: (transport.config ?? {
                    type: "stdio-rpc",
                    command: adapter.binary,
                  }) as StdioRpcTransport,
                  dshHome: path.join(dataDir, "dsh-home"),
                  sessionCheckMaxRetries: cfg.timeouts?.sessionCheckMaxRetries,
                });
                return { ok: true, rec: trackResolved(rec) };
              }
              if (transport.kind === "http") {
                const ht = transport.config as HttpTransport;
                const probe = await probeHttpHealth(ht, { cwd: ws.cwd });
                if (!probe.ok && cliFallbackOf(adapter)) {
                  const rec = runTask({ ...runCommon, resumeSessionId: cliResumeSessionId });
                  ledger.append({ ...rec, transport: "cli", fallbackUsed: true });
                  return { ok: true, rec: { ...rec, transport: "cli", fallbackUsed: true } };
                }
                if (!probe.ok) {
                  return {
                    ok: false,
                    error: `http 探活失败: ${probe.error ?? `HTTP ${probe.status}`}，adapter 未配置 fallback，任务未执行`,
                  };
                }
                const rec = await runHttpTask({
                  ...runCommon,
                  transport: ht,
                  resumeSessionId: cliResumeSessionId,
                  forkFromSessionId: meta.isInitial ? forkFromSessionId : undefined,
                  maxDurationMs: timeoutMs,
                  idleTimeoutMs: cfg.timeouts?.idleTimeoutMs,
                  sessionCheckMaxRetries: cfg.timeouts?.sessionCheckMaxRetries,
                  // v0.4.12 权限 ask 人工批准通道：探测/告警/超时守护经 runner-http 循环节拍执行
                  permissionAsk: cfg.permissionAsk,
                });
                return { ok: true, rec: trackResolved(rec) };
              }
              // cli：fork-before-retry 走 delegate.fork argv 模板，输出按 idPattern 提取新会话（仅首次派发）
              let effectiveResume = cliResumeSessionId;
              if (meta.isInitial && forkFromSessionId) {
                const forkTpl = adapter.delegate.fork;
                if (!Array.isArray(forkTpl) || forkTpl.length === 0) {
                  return {
                    ok: false,
                    fatal: true,
                    error: "adapter 未配置 delegate.fork（argv 模板），cli 模式不支持 fork-before-retry",
                  };
                }
                const forkArgv = fillTemplate(forkTpl, { sessionId: forkFromSessionId, prompt: params.prompt });
                const fr = spawnSync(forkArgv[0], forkArgv.slice(1), {
                  cwd: ws.cwd ?? dataDir,
                  timeout: 30000,
                  encoding: "utf8",
                });
                const forked = extractSessionId(
                  `${fr.stdout ?? ""}${fr.stderr ?? ""}`,
                  adapter.session?.idPattern,
                );
                if (!forked) {
                  return { ok: false, fatal: true, error: `fork 命令未产出新会话 ID（exit=${fr.status}）` };
                }
                effectiveResume = forked;
              }
              const rec = runTask({ ...runCommon, resumeSessionId: effectiveResume });
              return { ok: true, rec: trackResolved(rec) };
            };

            // v0.4.3 兼容门控：未配置 routing（不重试不降级）时单次派发，行为与 0.4.2 完全一致
            const orchestrationActive = policy.retryAttempts > 0 || policy.fallbackChain.length > 0;
            let outcome: OrchestrationOutcome;
            if (orchestrationActive) {
              outcome = await orchestrate({
                ledger,
                wait,
                initialHarness: route.harness,
                retryAttempts: policy.retryAttempts,
                fallbackChain: policy.fallbackChain,
                probe: (hid) => probeAvailability(cfg, hid),
                dispatch,
                ...(wait ? {} : { setOnFinal: (fn: (rec: TaskRecord) => void) => { onFinalHandler = fn; } }),
              });
            } else {
              const res = await dispatch(route.harness, { isInitial: true }).catch(
                (err): DispatchResult => ({ ok: false, error: (err as Error).message }),
              );
              outcome = res.ok
                ? { rec: res.rec, attempts: 1, fallbackUsed: false, retryOfChain: [] }
                : { rec: null, error: res.error, attempts: 1, fallbackUsed: false, retryOfChain: [] };
            }

            // 路由决策入事件台账（挂首个任务记录：选了谁、为什么）
            if (outcome.rec) {
              // v0.4.8 worktree 决策入台账：created = worktree 接管 cwd（挂 worktreePath/branch 字段）；degraded = 降级原因
              try {
                if (worktreePlan.action === "create") {
                  ledger.append({
                    ...outcome.rec,
                    worktreePath: worktreePlan.path,
                    worktreeBranch: worktreePlan.branch,
                  });
                  ledger.addEvents(outcome.rec.id, [
                    {
                      type: "worktree",
                      payload: {
                        decision: "created",
                        path: worktreePlan.path,
                        branch: worktreePlan.branch,
                        ownerTaskId: worktreePlan.taskId,
                        attempt: outcome.rec.id,
                      },
                      ts: new Date().toISOString(),
                    },
                  ]);
                } else if (worktreePlan.action === "degrade") {
                  ledger.addEvents(outcome.rec.id, [
                    {
                      type: "worktree",
                      payload: { decision: "degraded", reason: worktreePlan.reason },
                      ts: new Date().toISOString(),
                    },
                  ]);
                }
              } catch {
                // 事件写入失败不影响响应
              }
              try {
                ledger.addEvents(outcome.rec.id, [
                  {
                    type: "route",
                    payload: {
                      decision: { harness: route.harness, reason: route.reason, detail: route.detail },
                      taskType: params.taskType ?? null,
                      policy,
                      fallbackUsed: outcome.fallbackUsed,
                      retryOfChain: outcome.retryOfChain,
                    },
                    ts: new Date().toISOString(),
                  },
                ]);
              } catch {
                // 事件写入失败不影响响应
              }
              // v0.4.13 静默死区预警：派单时刻暴露「短任务 + wakeAgent 关闭」的完成信号死区（纯提示不阻断）
              return deps.runResponse(
                outcome.rec,
                wait,
                harnessRunSilentWarning({
                  wait,
                  wakeAgentEnabled: cfg.wakeAgent?.enabled,
                  successNotifyMinDurationMs: cfg.successNotifyMinDurationMs,
                }),
              );
            }
            return { error: outcome.error ?? "任务派发失败" };
          },
        }),
    tool({
          name: "harness_status",
          label: "Harness Status",
          description:
            "查询委派任务台账（SQLite）：状态/退出码/会话 ID/耗时/输出尾部/成本与 token 聚合/失败归因（fail_reason）。running 任务若进程已消失且无退出记录，自动标记 lost。新增：events=taskId 输出单任务事件时间线（v0.4.11 默认只回最新 50 条，传 limit 调整，上限 1000；返回体含 total 事件总数与 truncated 是否截断）；since/until 时间窗过滤；legacy=true 只读查看 v0.1 JSON Lines 旧台账；metrics=true 输出进程内存/事件循环延迟观测摘要（v0.4.1）；v0.4.7 摘要模式（默认开）：一行一任务（taskId/harness/状态/耗时/成本），summary=false 保留原始 JSON 输出。",
          parameters: Type.Object({
            taskId: Type.Optional(Type.String({ description: "精确查询单个任务" })),
            harness: Type.Optional(Type.String({ description: "按 harness 过滤" })),
            status: Type.Optional(
              Type.String({ description: "按状态过滤: running/success/failed/timeout/lost" }),
            ),
            limit: Type.Optional(
              Type.Number({
                description:
                  "任务列表返回条数上限（默认 20）；events 查询时为事件条数上限（v0.4.11 默认 50、上限 1000，非法值回落默认）",
              }),
            ),
            summary: Type.Optional(
              Type.Boolean({
                description:
                  "v0.4.7 摘要模式（默认 true）：一行一任务（taskId/harness/状态/耗时/成本）方便人看；false 返回原始 JSON 任务列表",
              }),
            ),
            events: Type.Optional(
              Type.String({
                description: "输出指定任务的事件时间线（值 = taskId）；v0.4.11 默认只回最新 50 条，传 limit 调整（上限 1000）",
              }),
            ),
            since: Type.Optional(Type.String({ description: "时间窗起点（ISO 时间，含边界）" })),
            until: Type.Optional(Type.String({ description: "时间窗终点（ISO 时间，含边界）" })),
            legacy: Type.Optional(
              Type.Boolean({ description: "只读查看 v0.1 JSON Lines 旧台账（不迁移不写入）" }),
            ),
            metrics: Type.Optional(
              Type.Boolean({
                description: "v0.4.1 输出进程观测摘要：RSS/堆/事件循环延迟峰值与堆压力判断",
              }),
            ),
          }),
          execute: async (params: any, config: any) => {
            const cfg = config as BridgeConfig;
            if (params.metrics === true) {
              const summary = deps.metricsSampler.summary();
              const pressure = deps.metricsSampler.heapPressure();
              return {
                metrics: summary,
                heapLimitMb: deps.metricsSampler.heapLimitMb(),
                heapPressure: pressure,
                hint: pressure.pressured
                  ? `堆已用 ${pressure.usedPct}% 超过阈值 85%，建议排查泄漏或调堆`
                  : `堆已用 ${pressure.usedPct}%，正常范围（阈值 85%）`,
              };
            }
            const ledger = deps.openLedger(cfg);
            const limit = params.limit ?? 20;
            if (params.events) {
              const task = ledger.getById(params.events) ?? null;
              // v0.4.11 事件查询限流：默认只回最新 50 条（上限 1000，非法值回落默认），防止大任务
              // 全量事件（如 hb_watchdog 7000+ 条）撑爆调用方上下文；total=事件总数、truncated=是否截断
              const total = ledger.countEvents(params.events);
              const events: LedgerEvent[] = ledger.getEvents(params.events, resolveEventLimit(params.limit));
              return { task, events, total, truncated: total > events.length };
            }
            const filter = {
              taskId: params.taskId,
              harness: params.harness,
              status: params.status,
              since: params.since,
              until: params.until,
            };
            if (params.legacy === true) {
              const recs = ledger.legacyLatest(filter);
              return { legacy: true, total: recs.length, returned: Math.min(recs.length, limit), tasks: recs.slice(0, limit) };
            }
            // v0.4.14（audit F11）：过滤 __system__ 合成父行（watchdog/doctor 等常驻事件流）
            // —— statusline 已过滤，harness_status 摘要模式同样剔除，不再计假任务/假成本
            const recs = ledger.latest(filter).filter((r: TaskRecord) => r.harness !== "__system__");
            const tasks: TaskRecord[] = recs.slice(0, limit).map((r: any) => {
              if (r.status === "running" && r.pid && !processAlive(r.pid)) {
                const lost: TaskRecord = {
                  ...r,
                  status: "lost",
                  error: "进程已不存在且无退出记录（可能 gateway 重启）",
                };
                ledger.append(lost);
                return lost;
              }
              return r;
            });
            // v0.4.7 摘要模式（默认 true）：一行一任务方便人看；summary=false 保留原始 JSON 输出
            if (params.summary !== false) {
              const lines = tasks.map(formatTaskLine);
              // v0.4.8 worktree 提示：有 worktree 隔离任务时输出产出位置与清理方式（人工审查合并后清理）
              const wtTasks = tasks.filter((t) => t.worktreePath);
              const worktreeHint =
                wtTasks.length > 0
                  ? `worktree 隔离任务 ${wtTasks.length} 个：${wtTasks
                      .map((t) => `${t.id} → ${t.worktreePath}（${t.worktreeBranch}，${t.status}）`)
                      .join("；")}；产出在专属分支上，人工审查合并后可 git worktree remove 清理`
                  : undefined;
              return {
                total: recs.length,
                returned: tasks.length,
                lines,
                text: lines.join("\n"),
                summary: summarizeCost(recs),
                ...(worktreeHint ? { worktreeHint } : {}),
                hint: worktreeHint
                  ? `摘要模式（每行: taskId ｜ harness ｜ 状态 ｜ 耗时 ｜ 成本）；${worktreeHint}；summary=false 返回原始 JSON 任务列表`
                  : "摘要模式（每行: taskId ｜ harness ｜ 状态 ｜ 耗时 ｜ 成本）；summary=false 返回原始 JSON 任务列表",
              };
            }
            return {
              total: recs.length,
              returned: tasks.length,
              tasks,
              summary: summarizeCost(recs),
            };
          },
        }),
    tool({
          name: "harness_permission",
          label: "Harness Permission",
          description:
            "v0.4.12 OpenCode 权限 ask 人工批准通道：action=list 列出当前挂起的权限请求（requestID/sessionID/权限名/参数详情，并尝试映射所属任务 taskId），action=reply 对指定 requestID 提交审批（reply=once 仅本次放行 | always 永久放行 | reject 拒绝）。配合微信 permission_ask 告警使用：收到告警后用本工具查看详情并放行/拒绝，挂起超 permissionAsk.timeoutMs（默认 30 分钟）会被自动 reject。",
          parameters: Type.Object({
            action: Type.Union([Type.Literal("list"), Type.Literal("reply")], {
              description: "list=列出挂起权限请求；reply=提交审批",
            }),
            harness: Type.Optional(
              Type.String({ description: "指定 harness（默认取第一个 http transport 的 harness，即 OpenCode）" }),
            ),
            sessionId: Type.Optional(Type.String({ description: "list 时按会话过滤（不传列全部）" })),
            requestId: Type.Optional(
              Type.String({ description: "reply 时必填：权限请求 ID（per_ 前缀，来自 list 或告警 HB_REQUEST_ID）" }),
            ),
            reply: Type.Optional(
              Type.Union([Type.Literal("once"), Type.Literal("always"), Type.Literal("reject")], {
                description: "reply 时必填：once=仅本次放行；always=永久放行该规则；reject=拒绝",
              }),
            ),
            message: Type.Optional(Type.String({ description: "reply 时可选附言（透传给 OpenCode）" })),
          }),
          execute: async (params: any, config: any) => {
            const cfg = config as BridgeConfig;
            const all = listAdapters(cfg);
            let adapter = params.harness ? all.find((a) => a.id === params.harness) : undefined;
            if (params.harness && !adapter) {
              return { error: `未知 harness: ${params.harness}（可用: ${all.map((a) => a.id).join(", ")}）` };
            }
            if (!adapter) {
              adapter = all.find((a) => resolveTransport(a).kind === "http");
              if (!adapter) return { error: "无 http transport 的 harness（权限 ask 通道仅支持 OpenCode http）" };
            }
            const resolved = resolveTransport(adapter);
            if (resolved.kind !== "http") {
              return { error: `harness ${adapter.id} 非 http transport，权限 ask 通道不适用` };
            }
            const ht = resolved.config as HttpTransport;
            if (params.action === "reply") {
              if (!params.requestId) return { error: "reply 需要 requestId（来自 harness_permission list 或告警 HB_REQUEST_ID）" };
              if (!params.reply) return { error: "reply 需要 reply 参数（once | always | reject）" };
              try {
                await replyPermission(ht, params.requestId, params.reply, {
                  cwd: cfg.globalWorkspace ? expandHome(cfg.globalWorkspace) : undefined,
                  message: params.message,
                });
                return { ok: true, requestId: params.requestId, reply: params.reply };
              } catch (err) {
                return { ok: false, requestId: params.requestId, error: (err as Error).message };
              }
            }
            // action=list
            try {
              const pending = await fetchPendingPermissions(ht, {
                sessionId: params.sessionId,
                cwd: cfg.globalWorkspace ? expandHome(cfg.globalWorkspace) : undefined,
              });
              // sessionId → taskId 映射：台账 latest 后按会话过滤（v0.4.12）
              const ledger = deps.openLedger(cfg);
              const bySession = new Map<string, TaskRecord>();
              for (const rec of ledger.latest({ harness: adapter.id }, 100)) {
                if (rec.sessionId && !bySession.has(rec.sessionId)) bySession.set(rec.sessionId, rec);
              }
              const requests = pending.map((p) => {
                const task = bySession.get(p.sessionId);
                return {
                  requestId: p.requestId,
                  sessionId: p.sessionId,
                  permission: p.permission,
                  patterns: p.patterns,
                  metadata: p.metadata,
                  ...(task ? { taskId: task.id, taskStatus: task.status } : {}),
                  detail: describePermission(p),
                  hint: `审批: harness_permission action=reply requestId=${p.requestId} reply=once|always|reject`,
                };
              });
              return {
                ok: true,
                total: requests.length,
                requests,
                hint:
                  requests.length > 0
                    ? "挂起权限会阻塞任务；配合微信 permission_ask 告警人工批准，超时未批将自动 reject"
                    : undefined,
              };
            } catch (err) {
              return { ok: false, error: `权限探测失败（不影响任务执行）: ${(err as Error).message}` };
            }
          },
        }),
  ];
}
/**
 * harness-bridge 插件入口（tool plugin，official Tool Plugin API）。
 *
 * 核心职责：
 * 1. 工具注册——六个面向 agent 的工具（harness_list / harness_doctor / harness_sync_models /
 *    harness_run / harness_status / harness_mount，另有 harness_permission），定义在
 *    toolEntry（下方 defineToolPlugin）内，外层 definePluginEntry 复用其 register。
 * 2. 配置接线——configSchema（JSON Schema）→ BridgeConfig，全部键有默认值（零配置可跑），
 *    全量键/默认值清单见 docs/config-reference.md，harness_doctor 按同一张表做配置审计。
 * 3. 数据目录初始化——resolveDataDir + mkdirSync，默认 ~/.openclaw/harness-bridge，
 *    台账（ledger.db）/ 任务日志 / 用户 adapter / 观测归档都在这个目录下。
 * 4. 钩子接线——message_sending（v0.4 状态行）/ agent_turn_prepare（v0.4.1 回合任务注入）/
 *    before·after_tool_call（v0.4.2 派发自动登记 + v0.4.5 agent-ops 日志）/
 *    subagent_spawned·progress·ended（v0.5-phase1 官方子代理观测投影，T1.2/T1.4/T1.5）。
 * 5. 常驻组件启停——HealthWatchdog / doctor-schedule / daily-report / WAL checkpoint /
 *    lost-sweep / 观测采样器 / 事件保留等 7 类定时器统一走 stopAllTimers 收口（v0.4.11 防重入）。
 *
 * 定位：官方插件面（Agent Harness / CLI backend / Tool / Channel·Provider）是会话级接入；
 * 本插件是任务级编排层——助手指挥 harness 干活，台账/路由/告警为本插件自有实现。
 */
import { spawnSync } from "node:child_process";
import { Type } from "typebox";
import { configSchema } from "./config/schema.js";
import { buildLifecycleTools } from "./tools/lifecycle-tools.js";
import { buildConfigTools } from "./tools/config-tools.js";
import { buildTaskTools } from "./tools/task-tools.js";
import {
  defineToolPlugin,
  getToolPluginMetadata,
} from "openclaw/plugin-sdk/tool-plugin";
import {
  buildJsonPluginConfigSchema,
  definePluginEntry,
} from "openclaw/plugin-sdk/core";
import { mkdirSync } from "node:fs";
import path from "node:path";
import {
  PKG_ROOT,
  expandHome,
  getAdapter,
  listAdapters,
  resolveDataDir,
  type BridgeConfig,
} from "./core/adapters.js";
import { Ledger, openLedgerAt, summarizeCost, type LedgerEvent, type TaskRecord } from "./core/ledger.js";
import {
  extractSessionId,
  fillTemplate,
  formatTaskLine,
  resolveTaskTimeout,
  resolveWorkspace,
  runTask,
} from "./runner/runner.js";
import { runHttpTask } from "./runner/runner-http.js";
import { runDshTask } from "./runner/runner-dsh.js";
import { describePermission, fetchPendingPermissions, replyPermission } from "./runner/permission.js";
import {
  cliFallbackOf,
  probeHttpHealth,
  resolveTransport,
  type HttpTransport,
  type StdioRpcTransport,
} from "./core/transport.js";
import { loadParamDict } from "./core/params.js";
import { switchDefaultModel, syncAdapterModels, syncDshPatch, switchDshDefaultModel } from "./assistant/sync.js";
import { mountAdapterKnowledge } from "./assistant/mount.js";
import { appendStatusLine, buildStatusLine, processAlive, reconcileAutoSection } from "./observability/statusline.js";
import { buildTurnContext } from "./assistant/turnprepare.js";
import { MetricsSampler } from "./observability/metrics.js";
import {
  registerDispatch,
  bindTaskId,
  removeEntry,
  pruneFinished,
  shouldRegisterExec,
  extractSessionIdFromResult,
} from "./assistant/taskboard-auto.js";
import { logAgentOps, shouldLogAgentOps } from "./observability/agent-ops-log.js";
import { registerDailyReport } from "./observability/daily-report.js";
import { registerDoctorSchedule } from "./lifecycle/doctor-schedule.js";
import { registerLostSweeper } from "./lifecycle/lost-sweep.js";
import { createWorktree, planWorktree, type WorktreeDecision } from "./runner/worktree.js";
import { resolvePolicy, resolveRoute } from "./runner/routing.js";
import {
  orchestrate,
  type DispatchMeta,
  type DispatchResult,
  type OrchestrationOutcome,
} from "./runner/resilience.js";
import { probeAllAdapters, probeAvailability } from "./lifecycle/health.js";
import { renderDoctorReport, runDoctor } from "./lifecycle/doctor.js";
import { HealthWatchdog } from "./lifecycle/watchdog.js";
import { createOfficialCollector, type OfficialCollector } from "./observability/official-collector.js";
import { runOnboarding } from "./lifecycle/onboarding.js";
import { startupVersionCheck, type HostVersionApi } from "./observability/selfcheck.js";

/** v0.4.1 进程内观测采样器（模块级单例，register 时启动） */
const metricsSampler = new MetricsSampler();
let cleanupTimer: NodeJS.Timeout | null = null;
let metricsSaveTimer: NodeJS.Timeout | null = null;
let checkpointTimer: NodeJS.Timeout | null = null;
/** v0.4.8 running 残留定时清扫（启动 + 每小时） */
let lostSweepTimer: NodeJS.Timeout | null = null;
/** v0.4.8 doctor 定时体检（每分钟 tick，到点执行） */
let doctorScheduleTimer: NodeJS.Timeout | null = null;
/** v0.4.8 台账日报定时器（每分钟 tick，到点执行） */
let dailyReportTimer: NodeJS.Timeout | null = null;
/** v0.4.11 watchdog 提升为模块级：插件 reload 不经 gateway_stop，闭包局部引用重建后旧实例失控 */
let watchdog: HealthWatchdog | null = null;
/** v0.4.2 自动登记：toolCallId → 预登记条目 key（before/after 钩子串联） */
const autoRegMap = new Map<string, string>();
/** v0.5-phase1 官方子代理采集器（register 时重建，gateway_stop 无需清理——纯 hook 无定时器） */
let officialCollector: OfficialCollector | null = null;

/**
 * v0.4.11 统一定时器收口：停 watchdog + 全部周期 timer（每类均有 null 守卫，幂等可重复调用）。
 * register 重载入口先调一次防多实例并行累积；gateway_stop 复用同一收口。
 */
function stopAllTimers(): void {
  try {
    watchdog?.stop();
    watchdog = null;
  } catch {
    // fail-open：清理失败不影响其余定时器与主功能
  }
  for (const t of [cleanupTimer, metricsSaveTimer, checkpointTimer, lostSweepTimer, doctorScheduleTimer, dailyReportTimer]) {
    if (t) clearInterval(t);
  }
  cleanupTimer = null;
  metricsSaveTimer = null;
  checkpointTimer = null;
  lostSweepTimer = null;
  doctorScheduleTimer = null;
  dailyReportTimer = null;
}

/** v0.4.2 惰性清理用：台账中仍 running（pid 存活）的 taskId 集合 */
function aliveRunningTaskIds(cfg: BridgeConfig): Set<string> {
  try {
    const ledger = openLedger(cfg);
    const recs = ledger.latest({ status: "running" }, 50);
    const ids = new Set<string>();
    for (const r of recs) {
      if (r.pid ? processAlive(r.pid) : true) ids.add(r.id);
    }
    return ids;
  } catch {
    return new Set();
  }
}

function paramDictFile(cfg: BridgeConfig): string {
  return expandHome(cfg.paramsFile ?? path.join(PKG_ROOT, "params", "model_params.json"));
}

function openLedger(cfg: BridgeConfig): Ledger {
  const dataDir = resolveDataDir(cfg);
  return openLedgerAt(path.join(dataDir, "ledger.db"), {
    legacyFile: path.join(dataDir, "ledger.jsonl"),
  });
}

/**
 * v0.4.11 harness_status events 查询限流参数解析：
 * 默认 50、上限 1000、非法值（非有限数字 / <1）回落默认。导出仅供单测复用。
 */
export function resolveEventLimit(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 1 ? Math.min(Math.floor(raw), 1000) : 50;
}

/** harness_run 返回体（cli/http 共用，字段与 v0.1 完全兼容，http 额外追加成本/归因字段；v0.4.13 支持内联 notes 警告行） */
export function runResponse(rec: TaskRecord, wait: boolean, notes?: string): Record<string, unknown> {
  if (wait) {
    return {
      taskId: rec.id,
      harness: rec.harness,
      status: rec.status,
      exitCode: rec.exitCode ?? null,
      sessionId: rec.sessionId ?? null,
      durationMs: rec.durationMs ?? null,
      outputTail: rec.outputTail ?? "",
      logFile: rec.logFile ?? null,
      error: rec.error ?? null,
      ...(rec.transport ? { transport: rec.transport } : {}),
      ...(rec.fallbackUsed ? { fallbackUsed: true } : {}),
      ...(rec.retryOf ? { retryOf: rec.retryOf } : {}),
      ...(rec.failReason ? { failReason: rec.failReason } : {}),
      ...(rec.forkedFrom ? { forkedFrom: rec.forkedFrom } : {}),
      ...(rec.hasOutput != null ? { hasOutput: rec.hasOutput } : {}),
      ...(notes ? { notes } : {}),
      ...(rec.cost != null ? { cost: rec.cost } : {}),
      ...(rec.costTotal != null ? { costTotal: rec.costTotal } : {}),
      ...(rec.costInputTokens != null ? { costInputTokens: rec.costInputTokens } : {}),
      ...(rec.costOutputTokens != null ? { costOutputTokens: rec.costOutputTokens } : {}),
      ...(rec.costReasoningTokens != null ? { costReasoningTokens: rec.costReasoningTokens } : {}),
      ...(rec.costCacheReadTokens != null ? { costCacheReadTokens: rec.costCacheReadTokens } : {}),
      ...(rec.tokensInput != null ? { tokensInput: rec.tokensInput } : {}),
      ...(rec.tokensOutput != null ? { tokensOutput: rec.tokensOutput } : {}),
      ...(rec.tokensReasoning != null ? { tokensReasoning: rec.tokensReasoning } : {}),
      ...(rec.tokensCacheRead != null ? { tokensCacheRead: rec.tokensCacheRead } : {}),
      ...(rec.tokensCacheWrite != null ? { tokensCacheWrite: rec.tokensCacheWrite } : {}),
      ...(rec.worktreePath ? { worktreePath: rec.worktreePath, worktreeBranch: rec.worktreeBranch } : {}),
    };
  }
  return {
    taskId: rec.id,
    harness: rec.harness,
    status: rec.status,
    pid: rec.pid ?? null,
    logFile: rec.logFile ?? null,
    hint: "后台执行中，用 harness_status 查询进度与结果",
    ...(notes ? { notes } : {}),
    ...(rec.transport ? { transport: rec.transport } : {}),
    ...(rec.fallbackUsed ? { fallbackUsed: true } : {}),
    ...(rec.worktreePath ? { worktreePath: rec.worktreePath, worktreeBranch: rec.worktreeBranch } : {}),
  };
}

/** 工具返回里 changes 最多带多少条，防止刷屏 */
const MAX_CHANGES = 100;

const toolEntry = defineToolPlugin({
  id: "harness-bridge",
  name: "Harness Bridge",
  description:
    "Register, configure, delegate and monitor coding-agent harnesses (OpenCode, Claude Code, Codex CLI, ...) from OpenClaw.",
  configSchema,
  tools: (tool) => {
    const deps = {
      runResponse,
      MAX_CHANGES,
      paramDictFile,
      openLedger,
      metricsSampler,
      aliveRunningTaskIds,
      autoRegMap,
    };
    return [
      ...buildLifecycleTools(deps, tool),
      ...buildConfigTools(deps, tool),
      ...buildTaskTools(deps, tool),
    ];
  },
});

/**
 * v0.4 session transparency：出站消息强制追加「后台任务」状态行（message_sending hook）。
 * 外层 definePluginEntry 包装 tool entry（工具注册复用 toolEntry.register），追加消息钩子。
 */
const entry: ReturnType<typeof definePluginEntry> = definePluginEntry({
  id: "harness-bridge",
  name: "Harness Bridge",
  description:
    "Register, configure, delegate and monitor coding-agent harnesses (OpenCode, Claude Code, Codex CLI, ...) from OpenClaw.",
  configSchema: buildJsonPluginConfigSchema(configSchema as unknown as Record<string, unknown>),
  register(api) {
    // v0.4.11 防重入清理：插件 reload 不触发 gateway_stop，先收口上一实例的全部定时器/watchdog，
    // 否则 HealthWatchdog/doctor-schedule/dailyReport 等多实例并行累积（task_event 6 倍速佐证）
    stopAllTimers();
    toolEntry.register(api);
    const cfg = (api.pluginConfig ?? {}) as BridgeConfig & {
      statusLineEnabled?: boolean;
      taskboardFile?: string;
      turnPrepareEnabled?: boolean;
      metricsEnabled?: boolean;
      eventRetentionDays?: number;
      /** v0.4.10 观测采样器开关（默认 false，不配置则采样器完全不启动） */
      sampler?: { enabled?: boolean; archiveDays?: number };
      /** v0.4.13 首次加载有感引导开关（默认 false） */
      firstRun?: { onboarding?: boolean };
    };
    const dataDir = resolveDataDir(cfg);
    const ledgerDbPath = path.join(dataDir, "ledger.db");
    const ledgerLegacyFile = path.join(dataDir, "ledger.jsonl");
    /** v0.4.3 自检用：已注册 hook 名单（按实际注册顺序记录） */
    const activeHooks: string[] = [];

    // v0.4 状态行钩子：出站消息强制追加「后台任务」状态行
    if (cfg.statusLineEnabled !== false) {
      activeHooks.push("message_sending");
      /** v0.4.15 双源自愈：内存计数器每 20 条出站消息触发一次，不落盘（重启重置无妨） */
      let outboundSinceReconcile = 0;
      const RECONCILE_EVERY = 20;
      api.on("message_sending", async (event) => {
        try {
          let driftNote = "";
          outboundSinceReconcile += 1;
          if (outboundSinceReconcile >= RECONCILE_EVERY) {
            outboundSinceReconcile = 0;
            const fixed = reconcileAutoSection(cfg.taskboardFile, aliveRunningTaskIds(cfg), ledgerDbPath);
            if (fixed > 0) driftNote = ` ⚠ taskboard 漂移已自动修正 ${fixed} 条`;
          }
          const line =
            buildStatusLine({
              ledgerDbPath,
              ledgerLegacyFile,
              taskboardFile: cfg.taskboardFile,
            }) + driftNote;
          const next = appendStatusLine(event.content, line);
          if (next === event.content) return;
          return { content: next };
        } catch (err) {
          // v0.4.14（audit P0-4）：fail-open 保留，但留痕供排障（告警链坏掉不再零信号）
          try { console.error(`[harness-bridge] statusline hook failed: ${(err as Error).message}`); } catch { /* 忽略 */ }
          return;
        }
      });
    }

    // v0.4.1 透明度补全：每回合注入后台任务清单（无任务零注入）
    if (cfg.turnPrepareEnabled !== false) {
      activeHooks.push("agent_turn_prepare");
      api.on("agent_turn_prepare", async () => {
        try {
          const ctx = buildTurnContext({
            ledgerDbPath,
            ledgerLegacyFile,
            taskboardFile: cfg.taskboardFile,
            // v0.5-phase2（RFC T2.1）：guided（默认）无任务回合注入委派路由提示
            routingMode: cfg.routing?.mode,
          });
          return ctx ? { appendContext: ctx } : undefined;
        } catch (err) {
          // v0.4.14（audit P0-4）：留痕
          try { console.error(`[harness-bridge] turn_prepare hook failed: ${(err as Error).message}`); } catch { /* 忽略 */ }
          return;
        }
      });
    }

    // v0.4.10 观测采样器：默认关闭（不配置 sampler 则完全不启动）；
    // sampler.enabled 开启后内存/事件循环延迟每分钟采样，环形缓冲 24h，并每小时落盘 + 按天归档
    if (cfg.sampler?.enabled === true) {
      try {
        metricsSampler.start();
        // v0.4.2 落盘：启动恢复 + 每小时持久化，网关重启观测数据不断档
        const metricsFile = path.join(dataDir, "metrics.json");
        metricsSampler.loadFromDisk(metricsFile);
        if (metricsSaveTimer) clearInterval(metricsSaveTimer);
        metricsSaveTimer = setInterval(() => {
          try {
            metricsSampler.saveToDisk(metricsFile);
            // v0.4.10 每小时落盘时顺带按天归档 + 清理过期归档（失败不影响落盘）
            try {
              metricsSampler.archiveToDisk(
                metricsFile,
                path.join(dataDir, "metrics-archive"),
                cfg.sampler?.archiveDays ?? 30,
              );
            } catch {
              // 归档失败不影响落盘
            }
          } catch {
            // 落盘失败不影响采样
          }
        }, 3600_000);
        metricsSaveTimer.unref?.();
      } catch {
        // 采样器启动失败不影响插件主功能
      }
    }

    // v0.4.2 自动登记：harness_run 派发自动写 taskboard「🤖 自动登记」段，治承诺悬空
    // v0.4.15 扩展：exec 后台任务（background=true / yieldMs>0）同样自动登记，补 exec 盲区
    if (cfg.turnPrepareEnabled !== false && cfg.taskboardFile) {
      activeHooks.push("before_tool_call", "after_tool_call");
      const tbFile = cfg.taskboardFile as string;
      api.on("before_tool_call", async (event) => {
        try {
          if (!event.toolCallId) return;
          if (event.toolName === "harness_run") {
            if (event.params?.wait === true) return; // 同步任务不登记
            pruneFinished(tbFile, aliveRunningTaskIds(cfg));
            const key = registerDispatch(tbFile, String(event.params?.harness ?? ""), String(event.params?.prompt ?? ""));
            if (key) autoRegMap.set(event.toolCallId, key);
            return;
          }
          // exec：仅后台（background=true 或 yieldMs>0）登记，同步 exec 不登记
          if (event.toolName === "exec" && shouldRegisterExec(event.params)) {
            pruneFinished(tbFile, aliveRunningTaskIds(cfg)); // 顺带时间兜底清理超期 exec 条目
            const command = String(event.params?.command ?? "");
            const key = registerDispatch(tbFile, "exec", command, { snippetLength: 40, withDate: true });
            if (key) autoRegMap.set(event.toolCallId, key);
          }
        } catch {
          return; // fail-open：登记失败不阻断派发
        }
      });
      api.on("after_tool_call", async (event) => {
        try {
          if (!event.toolCallId) return;
          if (event.toolName === "harness_run") {
            const key = autoRegMap.get(event.toolCallId);
            if (!key) return;
            autoRegMap.delete(event.toolCallId);
            const result = (event.result as { taskId?: string; details?: { taskId?: string } } | undefined);
            const taskId = result?.taskId ?? result?.details?.taskId;
            if (taskId) {
              bindTaskId(tbFile, key, taskId);
            } else {
              removeEntry(tbFile, key); // 派发未成功不留痕
            }
            return;
          }
          // exec：process 会话句柄 sessionId 替代 taskId，条目格式 [auto:exec:<sessionId>]
          if (event.toolName === "exec") {
            const key = autoRegMap.get(event.toolCallId);
            if (!key) return;
            autoRegMap.delete(event.toolCallId);
            const sessionId = extractSessionIdFromResult(event.result);
            if (sessionId) {
              bindTaskId(tbFile, key, `exec:${sessionId}`);
            } else {
              removeEntry(tbFile, key); // 未拿到后台句柄（可能前台执行/失败）不留痕
            }
          }
        } catch {
          return; // fail-open
        }
      });
    }

    // v0.4.5 agent-ops 日志：agent 层工具调用自动打进统一日志，治「agent 层操作无自动日志」缺口
    if (cfg.agentOpsLogEnabled !== false) {
      activeHooks.push("agent_ops_log");
      const agentOpsLogFile = cfg.agentOpsLogFile ?? path.join(dataDir, "agent-ops.log");
      /** toolCallId → 开始时间（仅需计时的工具：非只读即记） */
      const agentOpsTimers = new Map<string, number>();
      api.on("before_tool_call", async (event) => {
        try {
          if (!event.toolCallId || !shouldLogAgentOps(event.toolName)) return;
          agentOpsTimers.set(event.toolCallId, Date.now());
        } catch {
          return; // fail-open
        }
      });
      api.on("after_tool_call", async (event) => {
        try {
          const start = event.toolCallId ? agentOpsTimers.get(event.toolCallId) : undefined;
          if (event.toolCallId) agentOpsTimers.delete(event.toolCallId); // 用完即删，防泄漏
          const durationMs = start !== undefined ? Date.now() - start : undefined;
          // 工具抛错时宿主把错误放 event.error，包成 { error } 传给日志记 [ERROR]
          const result = event.error !== undefined ? { error: event.error } : event.result;
          logAgentOps({
            toolName: event.toolName,
            params: event.params,
            result,
            durationMs,
            logFile: agentOpsLogFile,
            maxBytes: cfg.agentOpsLogMaxBytes ?? 10_485_760,
            keep: cfg.agentOpsLogKeep ?? 7,
          });
        } catch {
          return; // fail-open：日志失败绝不阻断工具调用
        }
      });
    }

    // v0.5-phase1（RFC T1.2/T1.4/T1.5）官方子代理观测投影：typed hooks → 台账/告警/用量。
    // 事件形状见 official-collector.ts 宽松接口（对宿主 SDK 双版本结构兼容），全链路 fail-open。
    if (cfg.observe?.officialSubagents !== false) {
      activeHooks.push("subagent_spawned", "subagent_progress", "subagent_ended", "agent_event_usage", "agent_event_lifecycle");
      try {
        officialCollector = createOfficialCollector({
          ledger: () => openLedger(cfg),
          notifyCommand: cfg.notifyCommand,
        });
        api.on("subagent_spawned", async (event, ctx) => {
          officialCollector?.onSpawned(event, ctx?.requesterSessionKey);
        });
        api.on("subagent_progress", async (event) => {
          officialCollector?.onProgress(event);
        });
        api.on("subagent_ended", async (event) => {
          officialCollector?.onEnded(event);
        });
        // per-run 用量（RFC T1.5）：usage 流只在支持的宿主存在，optional-chaining 兜底
        api.agent?.events?.registerAgentEventSubscription?.({
          id: "harness-bridge-official-usage",
          streams: ["usage"],
          handle: (event) => {
            officialCollector?.onUsageEvent(event);
          },
        });
        // v0.5-phase1-fix ACP run 终态兜底：宿主 ACP spawn 不派发 subagent_spawned/
        // subagent_ended（2026-12-12 隔离实测），lifecycle 流对子 run 完整派发终态
        // 相位（phase:end / phase:error）→ 经 onLifecycleEvent 结算；与官方 hook
        // 双路幂等（ledger 终态保护+告警去重）。
        api.agent?.events?.registerAgentEventSubscription?.({
          id: "harness-bridge-official-lifecycle",
          streams: ["lifecycle"],
          handle: (event) => {
            officialCollector?.onLifecycleEvent(event);
          },
        });
      } catch (err) {
        try { console.error(`[harness-bridge] official collector registration failed: ${(err as Error).message}`); } catch { /* ignore */ }
      }
    }

    // v0.4.3 宿主版本感知 + 升级自检（异步，不阻塞注册）
    try {
      void startupVersionCheck({
        cfg,
        ledger: openLedger(cfg),
        hooks: [...activeHooks],
        dataDir,
        api: api as unknown as HostVersionApi,
      }).catch(() => {
        // 自检失败不影响主功能
      });
    } catch {
      // ignore
    }

    // v0.4.13 首次加载有感引导（异步 fire-and-forget，不阻塞加载、失败不影响主功能）
    if (cfg.firstRun?.onboarding === true) {
      try {
        void runOnboarding(cfg).catch(() => {
          // 引导失败不影响主功能
        });
      } catch {
        // ignore
      }
    }

    // v0.4.3 定时探活 + 状态变化告警（默认开启，间隔 5 分钟）
    if (cfg.healthWatchdog?.enabled !== false) {
      try {
        watchdog = new HealthWatchdog({
          cfg,
          intervalMs: cfg.healthWatchdog?.intervalMs ?? 300_000,
          ledger: openLedger(cfg),
          notifyCommand: cfg.notifyCommand,
        });
        watchdog.start();
      } catch {
        // 探活启动失败不影响主功能
      }
    }

    // v0.4.6 台账日报：每天固定时间（默认 21 点 Asia/Shanghai）聚合昨日数据经 notifyCommand 推送
    // （内部自带 setInterval，不是 hook，不进 activeHooks；v0.4.11 返回 timer 供统一收口清理）
    if (cfg.dailyReport?.enabled !== false) {
      try {
        dailyReportTimer = registerDailyReport({
          cfg,
          ledgerDbPath,
          notifyCommand: cfg.notifyCommand,
        });
      } catch {
        // 日报启动失败不影响主功能
      }
    }

    // v0.4.8 running 残留定时清扫：启动时 + 每小时主动扫台账，pid 已消失且无退出记录的 running 任务标记 lost
    try {
      lostSweepTimer = registerLostSweeper({ ledger: openLedger(cfg) });
    } catch {
      // 清扫启动失败不影响主功能
    }

    // v0.4.8 doctor 定时体检：每天固定时刻（默认 8 点 Asia/Shanghai）自动体检，
    // 结果写台账事件，error 级异常经 notifyCommand 推送（默认开启）
    if (cfg.doctorSchedule?.enabled !== false) {
      try {
        doctorScheduleTimer = registerDoctorSchedule({
          cfg,
          ledger: openLedger(cfg),
          notifyCommand: cfg.notifyCommand,
          // v0.4.11 「今日已推」标记持久化：重载后新实例读回标记，不再同秒重复推送
          stateFile: path.join(dataDir, "doctor-sent-dates.json"),
        });
      } catch {
        // 定时体检启动失败不影响主功能
      }
    }

    // v0.4.1 台账自动清理：task_event 保留 N 天（默认 30，0=不清理）
    const retentionDays = cfg.eventRetentionDays ?? 30;
    if (retentionDays > 0) {
      const cleanup = () => {
        try {
          const n = openLedger(cfg).cleanupEvents(retentionDays);
          if (n > 0) {
            console.log(`[harness-bridge] task_event 清理 ${n} 条（保留 ${retentionDays} 天）`);
          }
        } catch {
          // 清理失败不影响主流程
        }
      };
      cleanup();
      if (cleanupTimer) clearInterval(cleanupTimer);
      cleanupTimer = setInterval(cleanup, 24 * 3600_000);
      cleanupTimer.unref?.();
    }

    // v0.4.4 WAL 定期 checkpoint：每小时 TRUNCATE 合并（防长驻进程 WAL 膨胀），失败 fail-open
    const checkpoint = () => {
      try {
        const r = openLedger(cfg).checkpoint();
        if (r) {
          try {
            openLedger(cfg).addEvents("hb_checkpoint", [
              {
                type: "checkpoint",
                payload: { busy: r.busy, log: r.log, checkpointed: r.checkpointed },
                ts: new Date().toISOString(),
              },
            ]);
          } catch {
            // 事件写入失败不影响 checkpoint 本身
          }
        }
      } catch {
        // fail-open：checkpoint 失败不影响主流程
      }
    };
    checkpoint();
    if (checkpointTimer) clearInterval(checkpointTimer);
    checkpointTimer = setInterval(checkpoint, 3600_000);
    checkpointTimer.unref?.();

    // 网关停止时释放采样器与定时器（v0.4.2：停止前 flush 观测数据）
    // v0.4.11 定时器/watchdog 收口统一走 stopAllTimers()（与 register 重载入口共用）
    api.on("gateway_stop", async () => {
      // v0.4.10 采样器关闭时安全跳过（未启动即无数据可 flush）；flush 需 dataDir，保留在此处
      if (cfg.sampler?.enabled === true) {
        try {
          metricsSampler.saveToDisk(path.join(dataDir, "metrics.json"));
        } catch {
          // ignore
        }
      }
      stopAllTimers();
      if (cfg.sampler?.enabled === true) {
        try {
          metricsSampler.stop();
        } catch {
          // ignore
        }
      }
    });
  },
});

// 保留 tool-plugin 元数据（openclaw plugins build 生成 manifest 依赖）
const toolMeta = getToolPluginMetadata(toolEntry);
if (toolMeta) {
  Object.defineProperty(entry, Symbol.for("openclaw.plugin-sdk.tool-plugin.metadata"), {
    value: toolMeta,
    enumerable: false,
  });
}

export default entry;

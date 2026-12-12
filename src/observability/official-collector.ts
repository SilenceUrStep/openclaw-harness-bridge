/**
 * v0.5-phase1（RFC T1.2/T1.4/T1.5）官方子代理任务采集器：
 * 经官方 typed hooks（subagent_spawned / subagent_progress / subagent_ended）把
 * 官方子代理与 ACP run 投影进台账（source=official-subagent），失败经 notifyCommand
 * 微信告警（复用 watchdog 通道），per-run token 用量经 agent events usage 流采集。
 *
 * 设计要点（2026-12-11 侦察实锤）：
 * - 三 hook 无需 conversationAccess 权限，只对子代理/ACP run 派发，无需 sessionKey 前缀过滤；
 * - spawned.childSessionKey == ended.targetSessionKey（同一 childSessionKey 变量），可直连关联；
 * - ended 带 outcome（ok/error/timeout/killed/reset/deleted）+ error + endedAt；
 *   progress.ended outcome 还可能是 unknown —— unknown 只记事件不定态，终态留给 subagent_ended；
 * - per-run stats：usage 流事件 data.outputTokens 为该 run 累计输出 token（生命周期内），
 *   无 input/cache/cost 细分（官方仅透出 outputTokens），日报成本行只覆盖插件任务。
 * - 台账 append 自带终态保护与 COALESCE 合并：progress.ended 与 subagent_ended 双路结算
 *   幂等安全，后写覆盖前写（ richer 数据取胜），告警用内存 set 去重防双发。
 * - 全链路 fail-open：钩子/用量异常不阻断宿主。
 *
 * v0.5-phase1-fix（2026-12-12 隔离网关复现实锤，宿主 2026.12.2）：
 * - ACP spawn 路径宿主从不派发 subagent_spawned（仅 subagent_progress(started)，
 *   靠 onProgress started 回补）；run 终态的 progress(ended)/subagent_ended 从不
 *   派发——registry completion wait 对 ACP run 静默挂死（agent.wait RPC 本身能
 *   返回 ok/end_turn，断点在 registry wait 门禁，插件侧无法修）。
 * - 修复：订阅 agent events lifecycle 流（对 ACP 子 run 完整派发终态相位
 *   phase:end / phase:error，sessionKey == childSessionKey 可关联），经
 *   onLifecycleEvent 第三路结算；与官方 hook 结算幂等（append 终态保护 +
 *   last-write-wins + 告警去重）。
 */
import type { TaskRecord, TaskStatus } from "../core/ledger.js";
import type { Ledger } from "../core/ledger.js";
import type { Mailbox } from "../core/mailbox.js";
import { spawnAlert, type AlertSpawnOptions } from "../core/alert-spawn.js";

// ---------- 宽松事件形状（对宿主 2026.9.4 / 2026.12.2 双版本 SDK 均可结构赋值） ----------

/** subagent_spawned / subagent_progress(started) 事件（字段全可选：窄化在运行时做） */
export interface OfficialSpawnEvent {
  runId?: string;
  childSessionKey?: string;
  agentId?: string;
  label?: string;
  mode?: string;
  resolvedModel?: string;
  resolvedProvider?: string;
}

/** subagent_ended / subagent_progress(ended) 事件 */
export interface OfficialEndEvent {
  targetSessionKey?: string;
  childSessionKey?: string;
  targetKind?: string;
  reason?: string;
  runId?: string;
  endedAt?: number;
  outcome?: string;
  error?: string;
}

/**
 * agent events lifecycle 流事件（2026-12-12 隔离实测宿主 2026.12.2）：
 * ACP spawn 路径宿主只发 subagent_progress(started)，run 终态的
 * subagent_progress(ended)/subagent_ended 从不派发（registry completion wait
 * 对 ACP run 静默挂死）——但 agent events 的 lifecycle 流对 ACP 子 run 完整
 * 派发终态相位（phase:end 正常/超时、phase:error 崩溃/结果错误，runId=子会话
 * agent run id ≠ spawn runId，sessionKey == childSessionKey 可直连关联），
 * 故以此作为第三结算路径兜底。
 */
export interface OfficialLifecycleEvent {
  runId?: string;
  stream?: string;
  sessionKey?: string;
  data?: {
    phase?: string;
    startedAt?: number;
    endedAt?: number;
    aborted?: boolean;
    stopReason?: string;
    error?: string;
    executionSettled?: boolean;
    timeoutPhase?: string;
    terminalReply?: { disposition?: string; text?: string };
  };
}

/** agent events usage 流事件（data.outputTokens 为该 run 累计输出 token） */
export interface OfficialUsageEvent {
  runId?: string;
  stream?: string;
  data?: { outputTokens?: unknown; usageReport?: unknown };
}

// ---------- 纯函数（单测直测） ----------

/** 终态枚举 → 台账状态映射（reset/deleted/未知按 cancelled 处理） */
export function mapOutcomeToStatus(outcome?: string): TaskStatus {
  switch (outcome) {
    case "ok":
      return "success";
    case "error":
      return "failed";
    case "timeout":
      return "timeout";
    case "killed":
    case "reset":
    case "deleted":
      return "cancelled";
    default:
      return "cancelled";
  }
}

/** 失败告警判定：error / timeout / killed 需要微信告警（RFC T1.4） */
export function isFailureOutcome(outcome?: string): boolean {
  return outcome === "error" || outcome === "timeout" || outcome === "killed";
}

/**
 * v0.5-comm（P0）task.result payload 摘要：有 error 取截断 error（300 字符），
 * 否则「完成：<label>」。payload 只放引用与摘要（taskId 可反查台账），大对象走文件黑板。
 */
export function buildResultSummary(error?: string, label?: string): string {
  const err = error?.trim();
  if (err) return err.length > 300 ? `${err.slice(0, 300)}…` : err;
  return label ? `完成：${label}` : "任务结束";
}

/**
 * lifecycle 流 phase:end 数据 → 官方 outcome 枚举（复用 mapOutcomeToStatus 映射）：
 * 超时终态（timeoutPhase 或 stopReason=timeout，宿主 emitTerminalPhase 对 timeout run
 * 附加 timeoutPhase + error 文本）→ timeout；有 error 文本 → error；aborted →
 * cancelled；有 stopReason 或 terminalReply（ACP 子 run 成功终态实测形状：
 * terminalReply{disposition,text}，无 stopReason）→ ok；其余（无终态证据）→
 * unknown（不定态，等官方 subagent_ended 更正）。
 */
export function lifecycleToOutcome(data?: OfficialLifecycleEvent["data"]): string {
  if (!data) return "unknown";
  const stop = data.stopReason?.trim();
  if (data.timeoutPhase || stop === "timeout") return "timeout";
  if (typeof data.error === "string" && data.error.trim()) return "error";
  if (data.aborted === true) return "cancelled";
  if (stop) return "ok";
  const reply = data.terminalReply;
  if (data.executionSettled === true && typeof reply === "object" && reply != null) return "ok";
  return "unknown";
}

/** fnv-1a 32bit：无 runId 时从 sessionKey 派生稳定短 id */
export function hashSessionKey(key: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i += 1) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** 台账任务 id：有 runId 用 official:<runId>，否则从 sessionKey 派生（跨进程稳定） */
export function officialTaskId(runId?: string | null, sessionKey?: string): string {
  const rid = runId?.trim();
  if (rid) return `official:${rid}`;
  const sk = sessionKey?.trim();
  return sk ? `official:sk:${hashSessionKey(sk)}` : "official:unknown";
}

// ---------- 采集器 ----------

export interface OfficialCollectorDeps {
  /** 惰性取台账（复用 openLedgerAt 进程内缓存） */
  ledger: () => Ledger;
  /** 失败告警命令（watchdog 同通道）；未配置则只落台账不告警 */
  notifyCommand?: string;
  /**
   * v0.5-comm（P0）消息信箱工厂（同库 message 表）：终态结算写 task.result / 相位写 task.progress；
   * 未接线（mailbox.enabled=false 或调用方不传）时只落台账不写消息
   */
  mailbox?: () => Mailbox | undefined;
  /** v0.5-comm：消息 TTL 毫秒（mailbox.ttlMs，缺省 7 天，由 Mailbox.insert 兜底） */
  messageTtlMs?: number;
  /** 测试注入时间；默认 Date.now */
  now?: () => number;
  /** 测试注入告警出口；默认 spawnAlert */
  alert?: (command: string, opts?: AlertSpawnOptions) => void;
  /** 内存用量条目上限（默认 1000，防长驻膨胀） */
  maxUsageEntries?: number;
}

export interface OfficialCollector {
  /** subagent_spawned（含 progress started 回填共用） */
  onSpawned(event: OfficialSpawnEvent, requesterSessionKey?: string): void;
  /** subagent_progress（v0.5-comm：started 相位带 spawn 同构字段 label/agentId/resolvedModel） */
  onProgress(event: OfficialSpawnEvent & OfficialEndEvent & { phase?: string }): void;
  /** subagent_ended */
  onEnded(event: OfficialEndEvent): void;
  /** agent events lifecycle 流（ACP run 终态兜底结算，宿主官方 ended hook 缺失时补位） */
  onLifecycleEvent(event: OfficialLifecycleEvent): void;
  /** agent events usage 流 handle */
  onUsageEvent(event: OfficialUsageEvent): void;
  /** 测试/清理：清空内存态 */
  reset(): void;
  /** 测试观察用：当前待结算 run 元数据 */
  pendingCount(): number;
}

interface PendingRunMeta {
  taskId: string;
  runId: string;
  sessionKey: string;
  startedMs: number;
  /** spawn 时登记的 label（告警文案用） */
  label?: string;
  /** v0.5-comm：spawn 时的请求方会话（task.result to_agent 寻址；缺省落 '*' 开放信封） */
  requester?: string;
}

/** 内存态上限（待结算 run 元数据） */
const MAX_PENDING = 500;
/** 告警去重集上限 */
const MAX_ALERT_KEYS = 500;

export function createOfficialCollector(deps: OfficialCollectorDeps): OfficialCollector {
  const now = deps.now ?? (() => Date.now());
  const alert = deps.alert ?? spawnAlert;
  /** sessionKey → run 元数据（spawned 时登记，ended 时消费/清除） */
  const pendingRuns = new Map<string, PendingRunMeta>();
  /** runId → 累计 outputTokens（usage 流，生命周期内官方已累计） */
  const usageByRun = new Map<string, number>();
  /** 已告警任务 id（progress.ended + subagent_ended 双路结算去重） */
  const alertedTasks = new Set<string>();

  const boundedInsert = <K, V>(map: Map<K, V>, key: K, value: V, max: number): void => {
    map.set(key, value);
    if (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  };

  const writeEvent = (
    taskId: string,
    type: string,
    payload: Record<string, unknown>,
    ensureRecord?: () => void,
  ): void => {
    try {
      // 事件流合成父行兜底：记录不存在时先补一行真实任务（避免 __system__ 假父行）
      if (!deps.ledger().getById(taskId)) ensureRecord?.();
      deps.ledger().addEvents(taskId, [{ type, payload, ts: new Date(now()).toISOString() }]);
    } catch {
      // 台账事件失败不影响采集主流程
    }
  };

  /** v0.5-comm：写消息信箱（fail-open，信箱失败不影响采集主流程；未接线时跳过） */
  const writeMessage = (msg: Parameters<Mailbox["insert"]>[0]): void => {
    try {
      deps.mailbox?.()?.insert(msg);
    } catch {
      // 信箱写入失败不影响采集主流程
    }
  };

  /**
   * v0.5-comm（P1）task.progress：相位进度消息。corrId=runId 与 task.result 同链；
   * msgId 按 phase 稳定（m:<taskId>:progress:<phase>）→ 每 run 每相位至多一条（信箱源头防刷屏）；
   * 只写消息不落台账行（running 行由 trackSpawn 维护，P1 明确：progress 不覆盖台账 task 行状态）。
   */
  const writeProgressMessage = (
    sessionKey: string,
    runId: string | undefined,
    phase: string,
    extra: Record<string, unknown> = {},
  ): void => {
    const meta = pendingRuns.get(sessionKey);
    const taskId = officialTaskId(runId, sessionKey);
    writeMessage({
      msgId: `m:${taskId}:progress:${phase}`,
      corrId: runId,
      fromAgent: sessionKey,
      toAgent: meta?.requester ?? "*",
      type: "task.progress",
      ttl: deps.messageTtlMs,
      payload: { taskId, phase, ...extra },
    });
  };

  /** spawned / progress.started 共用：登记 pending + 落 running 记录（幂等 upsert，不重置已有 startedAt） */
  const trackSpawn = (event: OfficialSpawnEvent, requesterSessionKey?: string, backfilled = false): void => {
    const runId = event.runId?.trim();
    const sessionKey = event.childSessionKey?.trim();
    if (!runId || !sessionKey) return;
    const taskId = officialTaskId(runId, sessionKey);
    const existing = pendingRuns.get(sessionKey);
    const startedMs = existing?.startedMs ?? now();
    const startedIso = new Date(startedMs).toISOString();
    try {
      deps.ledger().append({
        id: taskId,
        harness: "official",
        source: "official-subagent",
        status: "running",
        sessionId: sessionKey,
        title: event.label?.trim() || event.agentId || runId,
        // 已登记（progress.started 先行回填）时不重置时间字段（append COALESCE 保旧值）
        ...(existing ? {} : { createdAt: startedIso, startedAt: startedIso }),
      });
    } catch (err) {
      try { console.error(`[harness-bridge] official spawn ledger write failed: ${(err as Error).message}`); } catch { /* ignore */ }
      return;
    }
    if (!existing) {
      boundedInsert(pendingRuns, sessionKey, { taskId, runId, sessionKey, startedMs, label: event.label?.trim(), requester: requesterSessionKey?.trim() || undefined }, MAX_PENDING);
    }
    writeEvent(taskId, "official_spawned", {
      runId,
      childSessionKey: sessionKey,
      agentId: event.agentId,
      label: event.label,
      mode: event.mode,
      resolvedModel: event.resolvedModel,
      requesterSessionKey: requesterSessionKey ?? undefined,
      ...(backfilled ? { backfilled: true } : {}),
    });
  };

  /** 终态结算：progress.ended（已知 outcome）/ subagent_ended / lifecycle 流三路共用；告警按 taskId 去重 */
  const settleRun = (event: OfficialEndEvent, viaProgress = false, viaLifecycle = false): void => {
    const sessionKey = event.targetSessionKey?.trim() || event.childSessionKey?.trim();
    if (!sessionKey && !event.runId) return;
    const meta = sessionKey ? pendingRuns.get(sessionKey) : undefined;
    const runId = event.runId?.trim() || meta?.runId;
    const taskId = officialTaskId(runId, sessionKey);
    const outcome = event.outcome?.trim();
    const status = mapOutcomeToStatus(outcome);
    const endedMs = typeof event.endedAt === "number" && Number.isFinite(event.endedAt) ? event.endedAt : now();
    const endedIso = new Date(endedMs).toISOString();
    // 时长优先用内存元数据；无 meta（重启后补结算）时从台账已有 startedAt 推算
    let existing: TaskRecord | undefined;
    try {
      existing = deps.ledger().getById(taskId);
    } catch {
      // 台账不可读时按无 meta 处理
    }
    const startedMsFallback =
      existing?.startedAt != null && Number.isFinite(Date.parse(existing.startedAt))
        ? Date.parse(existing.startedAt)
        : undefined;
    const startedMs = meta?.startedMs ?? startedMsFallback;
    const durationMs = startedMs != null ? Math.max(0, endedMs - startedMs) : undefined;
    const tokensOutput = runId ? usageByRun.get(runId) : undefined;
    try {
      deps.ledger().append({
        id: taskId,
        harness: "official",
        source: "official-subagent",
        status,
        sessionId: sessionKey,
        finishedAt: endedIso,
        durationMs,
        error: event.error,
        failReason: event.reason,
        ...(tokensOutput != null && tokensOutput > 0 ? { tokensOutput } : {}),
        // 全新记录（spawn/progress 均漏接）：至少给时间窗锚点；已有记录不动 startedAt
        ...(startedMs == null && !existing ? { startedAt: endedIso } : {}),
      });
    } catch (err) {
      try { console.error(`[harness-bridge] official settle ledger write failed: ${(err as Error).message}`); } catch { /* ignore */ }
    }
    writeEvent(taskId, "official_ended", {
      runId: runId ?? undefined,
      childSessionKey: sessionKey,
      targetKind: event.targetKind,
      reason: event.reason,
      outcome: outcome ?? "unknown",
      error: event.error,
      endedAt: endedIso,
      durationMs,
      tokensOutput,
      ...(viaProgress ? { viaProgress: true } : {}),
      ...(viaLifecycle ? { viaLifecycle: true } : {}),
    });
    // 失败告警（RFC T1.4）：error/timeout/killed，按 taskId 去重（双路结算只发一条）
    let alerted = false;
    if (isFailureOutcome(outcome) && !alertedTasks.has(taskId)) {
      alertedTasks.add(taskId);
      alerted = true;
      if (alertedTasks.size > MAX_ALERT_KEYS) {
        const oldest = alertedTasks.values().next().value;
        if (oldest) alertedTasks.delete(oldest);
      }
      const cmd = deps.notifyCommand;
      if (cmd) {
        alert(cmd, {
          alert: "official_task_failed",
          env: {
            HB_ALERT: "official_task_failed",
            HB_TASK_ID: taskId,
            HB_SESSION_KEY: sessionKey ?? "",
            HB_OUTCOME: outcome,
            HB_LABEL: meta?.label,
            HB_ERROR: (event.error ?? "").length > 800 ? `${(event.error ?? "").slice(0, 800)}…` : (event.error ?? ""),
            HB_TIME: endedIso,
          },
        });
      }    }
    // v0.5-comm（P0）task.result 可靠回传：终态结算自动写消息（corrId=runId，复用 retryOf 链语义做关联溯源）。
    // msgId 稳定 → 双路结算（progress.ended/subagent_ended/lifecycle）INSERT OR IGNORE 幂等只落一条；
    // payload 只放引用与摘要（taskId 可反查台账全量记录），大对象走文件黑板（path+hash）由调用方落盘；
    // 失败告警仍走上方 hb_notify 链（official_task_failed 分支），消息不重复触发告警——alerted 仅作标记透出。
    writeMessage({
      msgId: `m:${taskId}:result`,
      corrId: runId,
      fromAgent: sessionKey ?? "official",
      toAgent: meta?.requester ?? "*",
      type: "task.result",
      ts: endedMs,
      ttl: deps.messageTtlMs,
      payload: {
        taskId,
        status,
        outcome: outcome ?? "unknown",
        ...(durationMs != null ? { durationMs } : {}),
        ...(tokensOutput != null && tokensOutput > 0 ? { tokensOutput } : {}),
        summary: buildResultSummary(event.error, meta?.label),
        ...(alerted ? { alerted: true } : {}),
      },
    });
    // 清理内存态
    if (sessionKey) pendingRuns.delete(sessionKey);
    if (runId) usageByRun.delete(runId);
  };

  return {
    onSpawned(event, requesterSessionKey) {
      try {
        trackSpawn(event, requesterSessionKey);
      } catch (err) {
        try { console.error(`[harness-bridge] official spawned hook failed: ${(err as Error).message}`); } catch { /* ignore */ }
      }
    },
    onProgress(event) {
      try {
        if (event.phase === "started") {
          // spawn 事件漏接（插件重载窗口）时回填；已有记录时 append 幂等覆盖 startedAt
          const sessionKey = event.childSessionKey?.trim();
          if (sessionKey && !pendingRuns.has(sessionKey)) {
            trackSpawn(event, undefined, true);
          }
          // v0.5-comm（P1）task.progress：started 相位 → 进度消息（台账行由 trackSpawn 幂等维护，不另改状态）
          if (sessionKey) {
            const meta = pendingRuns.get(sessionKey);
            const runId = event.runId?.trim() || meta?.runId;
            writeProgressMessage(sessionKey, runId, "started", {
              ...(event.label?.trim() ? { label: event.label.trim() } : {}),
              ...(event.agentId?.trim() ? { agentId: event.agentId.trim() } : {}),
              ...(event.resolvedModel?.trim() ? { resolvedModel: event.resolvedModel.trim() } : {}),
            });
          }
          return;
        }
        if (event.phase === "ended") {
          if (event.outcome && event.outcome !== "unknown") {
            settleRun(event, true);
          } else {
            // unknown：只留事件不定态，终态等 subagent_ended（记录不存在时补 running 行承载事件）
            const sessionKey = event.childSessionKey?.trim();
            const taskId = officialTaskId(event.runId, sessionKey);
            writeEvent(taskId, "official_progress", {
              runId: event.runId,
              childSessionKey: sessionKey,
              outcome: "unknown",
            }, () => {
              try {
                deps.ledger().append({
                  id: taskId,
                  harness: "official",
                  source: "official-subagent",
                  status: "running",
                  sessionId: sessionKey,
                  title: event.runId ?? "official run",
                  createdAt: new Date(now()).toISOString(),
                  startedAt: new Date(now()).toISOString(),
                });
                if (sessionKey && event.runId && !pendingRuns.has(sessionKey)) {
                  boundedInsert(pendingRuns, sessionKey, {
                    taskId, runId: event.runId as string, sessionKey, startedMs: now(),
                  }, MAX_PENDING);
                }
              } catch { /* fail-open */ }
            });
          }
        }
      } catch (err) {
        try { console.error(`[harness-bridge] official progress hook failed: ${(err as Error).message}`); } catch { /* ignore */ }
      }
    },
    onEnded(event) {
      try {
        settleRun(event);
      } catch (err) {
        try { console.error(`[harness-bridge] official ended hook failed: ${(err as Error).message}`); } catch { /* ignore */ }
      }
    },
    onLifecycleEvent(event) {
      try {
        if (event.stream && event.stream !== "lifecycle") return;
        const data = event.data;
        // v0.5-comm（P1）task.progress：finishing 相位（run 收尾）→ 进度消息（附累计输出 token）。
        // 仅对已知子 run 写（pendingRuns 命中）：主会话/未知会话的生命周期事件不写，防主回合刷屏。
        if (data?.phase === "finishing") {
          const sk = event.sessionKey?.trim();
          const meta = sk ? pendingRuns.get(sk) : undefined;
          if (sk && meta) {
            const tokens = usageByRun.get(meta.runId);
            writeProgressMessage(sk, meta.runId, "finishing", {
              ...(tokens != null && tokens > 0 ? { tokensSoFar: tokens } : {}),
            });
          }
          return;
        }
        // 终态相位：end（正常/超时，宿主 emitEnd）与 error（崩溃/结果错误，宿主
        // emitLifecycleError/emitPostTurnError 置 lifecycleEnded=true 后不再发 end，
        // error 相位即最终终态）；start/model 中间态不处理（finishing 已由上方 P1 分支处理）。
        if (data?.phase !== "end" && data?.phase !== "error") return;
        const sessionKey = event.sessionKey?.trim();
        if (!sessionKey) return;
        const outcome = lifecycleToOutcome(data);
        if (outcome === "unknown") {
          // 无终态证据（无 error/aborted/stopReason）：只留事件不定态，等官方 subagent_ended
          // 注意 lifecycle 事件的 runId 是子会话 agent run id（≠ spawn runId），taskId 一律从内存/会话派生
          const meta = pendingRuns.get(sessionKey);
          const taskId = officialTaskId(meta?.runId, sessionKey);
          writeEvent(taskId, "official_lifecycle", {
            runId: meta?.runId,
            childSessionKey: sessionKey,
            phase: "end",
            outcome: "unknown",
          }, meta ? undefined : () => {
            // 记录不存在时补 running 行承载事件（与 progress.ended unknown 同策略）
            try {
              deps.ledger().append({
                id: taskId,
                harness: "official",
                source: "official-subagent",
                status: "running",
                sessionId: sessionKey,
                title: "official run",
                createdAt: new Date(now()).toISOString(),
                startedAt: new Date(now()).toISOString(),
              });
            } catch { /* fail-open */ }
          });
          return;
        }
        const endedMs = typeof data.endedAt === "number" && Number.isFinite(data.endedAt) ? data.endedAt : now();
        const settleWithRunId = (runId: string | undefined): void => {
          settleRun({
            childSessionKey: sessionKey,
            runId,
            outcome: lifecycleToOutcome(data),
            error: data?.error,
            reason: "lifecycle-stream",
            endedAt: endedMs,
          }, false, true);
        };
        const meta = pendingRuns.get(sessionKey);
        if (meta) {
          settleWithRunId(meta.runId);
          return;
        }
        // 插件重载丢内存：按 sessionId 扫台账 running 官方行补结算（parent/announce 会话不匹配则忽略）
        let running: TaskRecord[] = [];
        try {
          running = deps.ledger().latest({ harness: "official", status: "running" }, 200);
        } catch {
          return; // 台账不可读放弃
        }
        const match = running.find((r) => r.sessionId === sessionKey);
        if (!match) return;
        // official:<runId> → 还原 runId；official:sk:<hash>（无 runId）→ undefined（taskId 同式重算一致）
        const rid = match.id.startsWith("official:") && !match.id.startsWith("official:sk:")
          ? match.id.slice("official:".length)
          : undefined;
        settleWithRunId(rid || undefined);
      } catch (err) {
        try { console.error(`[harness-bridge] official lifecycle hook failed: ${(err as Error).message}`); } catch { /* ignore */ }
      }
    },
    onUsageEvent(event) {
      try {
        if (event.stream && event.stream !== "usage") return;
        const runId = event.runId?.trim();
        const tokens = event.data?.outputTokens;
        if (!runId || typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) return;
        boundedInsert(usageByRun, runId, Math.floor(tokens), deps.maxUsageEntries ?? 1000);
      } catch {
        // 用量采集失败静默
      }
    },
    reset() {
      pendingRuns.clear();
      usageByRun.clear();
      alertedTasks.clear();
    },
    pendingCount() {
      return pendingRuns.size;
    },
  };
}

// ---------- 宿主接线 ----------
//
// 不在本模块做 api.on 包装：SDK 的 on 是泛型属性签名（on: <K extends PluginHookName>(...)
// => void），宽松 string 参数接口与它结构不兼容。由 index.ts 以 SDK typed api 直接
// api.on("subagent_spawned", ...) 接线（事件形状与本模块宽松接口结构兼容），
// agent events usage 流订阅同样在 index.ts 做（optional-chaining 兜底旧宿主）。

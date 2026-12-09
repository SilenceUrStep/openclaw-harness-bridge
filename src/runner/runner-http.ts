/**
 * OpenCode HTTP transport runner（生产主力链路）。
 *
 * 对长驻 opencode serve 直连：POST /session 建会话 → prompt_async 异步派发 → SSE 事件流逐块解析 →
 * idle 结算。与 runner.ts（CLI spawn）、runner-dsh.ts（stdio JSON-RPC）并列，三路共用 ledger 台账
 * 与 buildBaseTaskRecord / notify 等公共件，runner 层按 adapter.transport 调度。
 *
 * 核心机制：
 * - 两级超时（v0.4.3）：idle 超时（timeouts.idleTimeoutMs，默认 5min 无事件）触发 GET /session 核查
 *   会话状态——running 则重挂 SSE 继续观察、idle 则结算成功、missing 则工作区产出探测
 *   （probeWorkspaceOutput，git status 探测）标 hasOutput 后按失败结算，已完成的产出不会被误判为垃圾
 *   而重派。总时长兑底（timeouts.maxDurationMs，默认 2h）走同一核查流程，绝不盲杀进程。
 * - 断点续传：Last-Event-ID + 指数退避重挂 SSE，事件逐条写台账（structuredToLedger）。
 * - 权限 ask 通道（v0.4.12）：循环内轮询 GET /permission，挂起请求推 permission_ask 告警，
 *   超时（permissionAsk.timeoutMs）由守护自动 reject（replyPermission）。
 * - 成本/token 核算：SSE 事件内的 usage 字段累计进台账（cost_input_tokens 等列）。
 */
import { appendFileSync } from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import type { Adapter } from "../core/adapters.js";
import {
  truncate2kb,
  type Ledger,
  type LedgerEventType,
  type TaskRecord,
  type TaskStatus,
  type TimeoutSource,
} from "../core/ledger.js";
import { buildHttpHeaders, type HttpTransport } from "../core/transport.js";
import {
  describePermission,
  fetchPendingPermissions,
  replyPermission,
  resolvePermissionAskConfig,
  type PendingPermissionRequest,
  type PermissionAskConfig,
} from "./permission.js";
import {
  buildBaseTaskRecord,
  newTaskId,
  notify,
  sendPermissionAlert,
  sendStallAlert,
  truncatePrompt,
} from "./runner.js";
import type { WakeAgentOptions } from "../assistant/wake-agent.js";
import { httpPaths, promptBody, sessionReadPrefix } from "../core/transport.js";

const SSE_ACCEPT = "text/event-stream";
const EVENT_FLUSH_BATCH = 25;
const MAX_SSE_RECONNECT = 30;
/** v0.3.1：指数退避 1s/2s/4s/... 上限 30s */
const BACKOFF_BASE_MS = 1000;
const BACKOFF_MAX_MS = 30000;
const OUTPUT_TAIL_CHARS = 2000;
/** opencode fork 端点缺省（RFC §7 delegate.fork）；v0.4.14 起优先取 transport.paths.fork */
const DEFAULT_FORK_PATH = "/session/{sessionId}/fork";
/** 超时两级判定默认值：SSE 静默 5 分钟核查一次，总时长兜底 2 小时 */
const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_DURATION_MS = 7_200_000;
const DEFAULT_SESSION_CHECK_RETRIES = 3;
/** 产出探测 git 命令超时 */
const OUTPUT_PROBE_TIMEOUT_MS = 10_000;

export type StructuredKind =
  | "step_start"
  | "step_finish"
  | "tool_use"
  | "text"
  | "error"
  | "status"
  | "retry"
  | "permission";

export interface StructuredEvent {
  kind: StructuredKind;
  ts: string;
  phase?: string;
  tool?: string;
  toolState?: string;
  input?: unknown;
  output?: unknown;
  error?: string;
  text?: string;
  status?: string;
  attempt?: number;
  reason?: string;
  nextAttemptAt?: string;
  permissionId?: string;
  permissionTitle?: string;
  permissionKind?: string;
  permissionResponse?: string;
  durationMs?: number;
  messageId?: string;
  sessionId?: string;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export function truncateText(text: string, max = OUTPUT_TAIL_CHARS): string {
  return text.length > max ? `…${text.slice(-max)}` : text;
}

/** SSE 块（以空行分隔）→ {data, id}；忽略注释行与 [DONE]；id 行用于 Last-Event-ID 续传 */
export function parseSseBlock(block: string): { data: string; id?: string } | null {
  const data: string[] = [];
  let id: string | undefined;
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
    else if (line.startsWith("id:")) id = line.slice(3).trim();
  }
  if (data.length === 0) return null;
  const joined = data.join("\n");
  if (!joined || joined === "[DONE]") return null;
  return { data: joined, id };
}

export function extractEventSessionId(env: Record<string, unknown>): string | undefined {
  const p = env?.properties as Record<string, unknown> | undefined;
  const part = p?.part as Record<string, unknown> | undefined;
  const info = p?.info as Record<string, unknown> | undefined;
  const perm = p?.permission as Record<string, unknown> | undefined;
  // v0.4.14 v2 事件帧：{type, data:{sessionID,...}}（无 properties 信封）
  const d = env?.data as Record<string, unknown> | undefined;
  return (
    (env?.sessionID as string | undefined) ??
    (p?.sessionID as string | undefined) ??
    (part?.sessionID as string | undefined) ??
    (info?.sessionID as string | undefined) ??
    (perm?.sessionID as string | undefined) ??
    (d?.sessionID as string | undefined)
  );
}

function messageOf(e: unknown): string | undefined {
  if (typeof e === "string") return e;
  if (e && typeof e === "object") {
    const m = (e as Record<string, unknown>).message;
    if (typeof m === "string") return m;
  }
  return undefined;
}

/** 会话核查状态：missing=404 不存在；error=非 404 HTTP 错误或网络失败；unknown=响应无状态字段（保守按 running 处理） */
export type SessionState = "idle" | "running" | "missing" | "error" | "unknown";

/**
 * /session/{id} 响应 → 会话状态。兼容三种形态：
 * status 字符串、status 对象 {type}（与 SSE session.status 信封同构）、time.finished 时间戳。
 * 枚举：busy/running/active/retry/working → running；idle/completed/finished/done → idle；
 * error/failed/errored → error；无字段 → unknown（保守视为 running，绝不据此杀任务）。
 */
export function parseSessionState(session: unknown): SessionState {
  if (!session || typeof session !== "object") return "unknown";
  const s = session as Record<string, unknown>;
  // v0.4.14 v2 兼容：GET /api/session/{id} → {data:{...}} 信封；v2 info 无 status 字段，
  // 终态语义 = outcome(succeeded/failed/interrupted) 或 time.busy/time.idle 存在性判定。
  if (s.data && typeof s.data === "object") {
    const inner = s.data as Record<string, unknown>;
    if (inner.outcome && typeof inner.outcome === "string") {
      const o = (inner.outcome as string).toLowerCase();
      if (o === "succeeded" || o === "failed" || o === "interrupted") return "idle";
      return "unknown";
    }
    const t2 = inner.time as Record<string, unknown> | undefined;
    if (t2 && typeof t2 === "object") {
      if (typeof t2.busy === "number") return "running";
      if (typeof t2.idle === "number") return "idle";
    }
    // v2 无 outcome 且无 busy/idle 时间戳：新会话尚未开跑 → running（保守）
    return "running";
  }
  const status = s.status;
  const raw =
    typeof status === "string"
      ? status
      : status && typeof status === "object"
        ? ((status as Record<string, unknown>).type as string | undefined)
        : undefined;
  if (raw) {
    const v = raw.toLowerCase();
    if (["busy", "running", "active", "retry", "working"].includes(v)) return "running";
    if (["idle", "completed", "finished", "done"].includes(v)) return "idle";
    if (["error", "failed", "errored"].includes(v)) return "error";
    return "unknown";
  }
  const time = s.time as Record<string, unknown> | undefined;
  if (time && typeof time === "object" && typeof time.finished === "string") return "idle";
  return "unknown";
}

/**
 * 产出探测：cwd 下执行 git status --porcelain，非空输出即视为有未提交产出。
 * 非 git 仓库 / 命令失败 / 无 cwd 一律视为无产出，不抛错。
 */
export function probeWorkspaceOutput(cwd?: string): boolean {
  if (!cwd) return false;
  try {
    const out = execSync("git status --porcelain", {
      cwd,
      encoding: "utf8",
      timeout: OUTPUT_PROBE_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return String(out).trim().length > 0;
  } catch {
    return false;
  }
}

/** message part → 结构化事件（SSE 与 /message 补拉共用） */
export function mapPart(part: Record<string, unknown>, ts = new Date().toISOString()): StructuredEvent | null {
  const t = part?.type as string | undefined;
  if (t === "step-start" || t === "step_start") {
    return { kind: "step_start", ts, phase: "start" };
  }
  if (t === "step-finish" || t === "step_finish") {
    return { kind: "step_finish", ts, phase: "finish" };
  }
  if (t === "tool") {
    const st = (part.state ?? {}) as Record<string, unknown>;
    return {
      kind: "tool_use",
      ts,
      tool: (part.tool as string | undefined) ?? (part.name as string | undefined),
      toolState: (st.status as string | undefined) ?? (st.state as string | undefined),
      input: st.input,
      output: st.output,
      error: messageOf(st.error),
    };
  }
  if (t === "text") {
    return { kind: "text", ts, text: part.text as string | undefined };
  }
  return null;
}

/** opencode SSE 信封（{type, properties}）→ 结构化事件；未知类型返回 null */
export function mapEnvelope(env: Record<string, unknown>, ts = new Date().toISOString()): StructuredEvent | null {
  const type = env?.type as string | undefined;
  const props = (env?.properties ?? {}) as Record<string, unknown>;
  const part = props.part as Record<string, unknown> | undefined;
  // ── v0.4.14 opencode v2 事件层兼容（实测 2026-12-09）────────────────────────
  // v2 帧：{type:"session.text.delta", data:{sessionID, delta}}；信封 data 即 payload
  const v2d = (env?.data ?? {}) as Record<string, unknown>;
  const v1props = ((env?.properties ?? {}) as Record<string, unknown>); // v1 信封字段（permission.asked 等双形态兼容）
  if (type === "session.execution.succeeded" || type === "session.execution.failed" || type === "session.execution.interrupted") {
    // v2 执行终态 ≈ v1 session.idle（会话结算信号）
    if (type === "session.execution.succeeded") return { kind: "status", ts, status: "idle" };
    const errText =
      messageOf(v2d.error) ??
      (typeof v2d.error === "string" ? (v2d.error as string) : undefined) ??
      (type === "session.execution.failed" ? "session execution failed" : "session execution interrupted");
    return { kind: "error", ts, error: errText };
  }
  if (type === "session.step.started" || type === "session.step.started.v2") {
    return { kind: "step_start", ts, phase: "start" };
  }
  if (type === "session.step.ended" || type === "session.step.failed") {
    return {
      kind: type === "session.step.failed" ? "error" : "step_finish",
      ts,
      ...(type === "session.step.failed"
        ? { error: messageOf(v2d.error) ?? "session step failed" }
        : { durationMs: undefined }),
      phase: "finish",
      // v2 step 结束自带 usage（成本聚合备用）
      ...(v2d.tokens ? { status: "step_usage" } : {}),
      ...(typeof v2d.cost === "number" ? { durationMs: undefined } : {}),
    };
  }
  if (type === "session.text.delta" || type === "session.text.ended") {
    return { kind: "text", ts, text: (v2d.text as string | undefined) ?? (v2d.delta as string | undefined) };
  }
  if (type === "session.tool.success" || type === "session.tool.failed" || type === "session.tool.called") {
    const failed = type === "session.tool.failed";
    return {
      kind: failed ? "error" : "tool_use",
      ts,
      tool: (v2d.tool as string | undefined),
      toolState: failed ? "error" : "completed",
      input: v2d.input,
      output: v2d.output,
      error: failed ? (messageOf(v2d.error) ?? "tool failed") : undefined,
    };
  }
  if (type === "permission.asked" || type === "permission.replied" || type === "permission.rejected") {
    if (type === "permission.asked") {
      return {
        kind: "permission",
        ts,
        // v1 形态 {properties:{id,title}} 与 v2 形态 {data:{id,action}} 双兼容
        permissionId: (v2d.id as string | undefined) ?? (v1props.id as string | undefined),
        permissionTitle:
          (v1props.title as string | undefined) ??
          (v1props.pattern as string | undefined) ??
          (v2d.action as string | undefined) ??
          (v2d.permission as string | undefined),
        permissionKind: ((v1props.type ?? v2d.action) as string | undefined),
        permissionResponse: undefined,
      };
    }
    const reply = (v2d.reply ?? v1props.response) as string | undefined;
    return {
      kind: "permission",
      ts,
      permissionId: (v2d.requestID as string | undefined) ?? (v2d.id as string | undefined),
      permissionResponse: reply,
    };
  }
  if (type === "message.part.updated" || type === "message.part.updated.v2") {
    const raw = (part ?? (props.delta as Record<string, unknown> | undefined)?.part ?? {}) as Record<string, unknown>;
    const se = mapPart(raw, ts);
    if (se) {
      se.messageId = part?.messageID as string | undefined;
      se.sessionId = part?.sessionID as string | undefined;
    }
    return se;
  }
  if (type === "session.status") {
    const s = props.status as Record<string, unknown> | string | undefined;
    const statusType =
      typeof s === "string" ? s : s && typeof s === "object" ? ((s.type as string | undefined) ?? undefined) : undefined;
    if (statusType === "retry") {
      const obj = (typeof s === "object" ? s : {}) as Record<string, unknown>;
      const next = obj.next as Record<string, unknown> | string | undefined;
      const nextTime =
        typeof next === "string"
          ? next
          : next && typeof next === "object"
            ? ((next.time as string | undefined) ?? undefined)
            : undefined;
      return {
        kind: "retry",
        ts,
        status: "retry",
        attempt: typeof obj.attempt === "number" ? obj.attempt : undefined,
        reason: typeof obj.reason === "string" ? obj.reason : undefined,
        nextAttemptAt: nextTime,
      };
    }
    return { kind: "status", ts, status: statusType };
  }
  if (type === "session.idle") return { kind: "status", ts, status: "idle" };
  if (type === "session.error") {
    return { kind: "error", ts, error: messageOf(props.error) ?? messageOf(env.error) };
  }
  if (type === "permission.asked" || type === "permission.updated" || type === "permission.ask") {
    const response = (props.response ?? props.status) as string | undefined;
    return {
      kind: "permission",
      ts,
      permissionId: props.id as string | undefined,
      permissionTitle: (props.title as string | undefined) ?? (props.pattern as string | undefined),
      permissionKind: props.type as string | undefined,
      permissionResponse: typeof response === "string" ? response : undefined,
    };
  }
  if (type === "step_start" || type === "step_start.v2") return { kind: "step_start", ts, phase: "start" };
  if (type === "step_finish" || type === "step_finish.v2") return { kind: "step_finish", ts, phase: "finish" };
  if (type === "tool_use") {
    return {
      kind: "tool_use",
      ts,
      tool: (env.tool as string | undefined) ?? (props.tool as string | undefined),
      toolState: (props.state as string | undefined) ?? (props.status as string | undefined),
      input: props.input,
      output: props.output,
      error: messageOf(props.error),
    };
  }
  if (type === "text") return { kind: "text", ts, text: (env.text as string | undefined) ?? (props.text as string | undefined) };
  if (type === "error") {
    return { kind: "error", ts, error: messageOf(env.error) ?? (env.message as string | undefined) };
  }
  return null;
}

function isDeny(response?: string): boolean {
  return ["deny", "denied", "reject", "rejected", "no"].includes(String(response ?? "").toLowerCase());
}

export function structuredToLedger(e: StructuredEvent): { type: LedgerEventType; payload: unknown } {
  switch (e.kind) {
    case "step_start":
      return { type: "step", payload: { phase: "start" } };
    case "step_finish":
      return { type: "step", payload: { phase: "finish", durationMs: e.durationMs } };
    case "tool_use":
      return {
        type: "tool_use",
        payload: {
          tool: e.tool,
          state: e.toolState,
          input: typeof e.input === "string" ? truncate2kb(e.input) : e.input,
          output: typeof e.output === "string" ? truncate2kb(e.output) : e.output,
          error: e.error,
          messageId: e.messageId,
        },
      };
    case "text":
      return { type: "text", payload: { text: truncate2kb(e.text ?? ""), messageId: e.messageId } };
    case "error":
      return { type: "error", payload: { message: e.error ?? "" } };
    case "retry":
      return {
        type: "retry",
        payload: { attempt: e.attempt, reason: e.reason, nextAttemptAt: e.nextAttemptAt },
      };
    case "permission":
      return {
        type: "permission",
        payload: {
          id: e.permissionId,
          title: e.permissionTitle,
          kind: e.permissionKind,
          response: e.permissionResponse,
        },
      };
    case "status":
      return { type: "status", payload: { status: e.status } };
  }
}

/** opencode session 结算数据 → 台账聚合列 */
export function extractUsage(session: Record<string, unknown>): {
  cost?: number | null;
  tokensInput?: number | null;
  tokensOutput?: number | null;
  tokensReasoning?: number | null;
  tokensCacheRead?: number | null;
  tokensCacheWrite?: number | null;
} {
  const tokens = (session?.tokens ?? {}) as Record<string, unknown>;
  const cache = (tokens.cache ?? {}) as Record<string, unknown>;
  const num = (v: unknown): number | null => (typeof v === "number" ? v : null);
  return {
    cost: typeof session?.cost === "number" ? (session.cost as number) : num(tokens.cost),
    tokensInput: num(tokens.input),
    tokensOutput: num(tokens.output),
    tokensReasoning: num(tokens.reasoning),
    tokensCacheRead: num(cache.read),
    tokensCacheWrite: num(cache.write),
  };
}

async function consumeSse(
  body: ReadableStream<Uint8Array>,
  onData: (data: string, id?: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (;;) {
        const m = /(?:\r?\n){2}/.exec(buf);
        if (!m) break;
        const block = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        const parsed = parseSseBlock(block);
        if (parsed) onData(parsed.data, parsed.id);
      }
    }
    buf += decoder.decode();
    const parsed = parseSseBlock(buf);
    if (parsed) onData(parsed.data, parsed.id);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // 流可能已被取消
    }
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new Error("aborted"));
      },
      { once: true },
    );
  });
}

export interface HttpRunOptions {
  adapter: Adapter;
  transport: HttpTransport;
  prompt: string;
  resumeSessionId?: string;
  /** fork-before-retry：先 fork 源会话再续跑，原会话历史不被污染 */
  forkFromSessionId?: string;
  cwd?: string;
  /** v0.4.8 worktree 隔离：显式指定任务 ID（worktree 分支/目录名与之一致），缺省自动生成 */
  taskId?: string;
  wait: boolean;
  /** 旧版总时长超时（保留映射兼容）：未显式传 maxDurationMs 时作为总时长兜底 */
  timeoutMs: number;
  /** SSE 流静默核查阈值毫秒（默认 300000，0=禁用静默核查） */
  idleTimeoutMs?: number;
  /** 总时长兜底毫秒（默认 7200000，0=禁用兜底），触发后核查会话状态而非直接判失败 */
  maxDurationMs?: number;
  /** 连续会话核查仍 running 的告警阈值次数（默认 3） */
  sessionCheckMaxRetries?: number;
  /** v0.4.4 实际生效超时的来源（resolveTaskTimeout 解析结果，记台账） */
  timeoutSource?: TimeoutSource;
  /** v0.4.13 静默死区修复：成功通知阈值毫秒，任务时长达到阈值才推成功通知；≤0 禁用（默认 60000=1 分钟，v0.4.4 起为 300000） */
  successNotifyMinDurationMs?: number;
  /** v0.4.12 权限 ask 人工批准通道配置（enabled 默认 true，timeoutMs 挂起超时默认 30 分钟） */
  permissionAsk?: PermissionAskConfig;
  ledger: Ledger;
  tasksDir: string;
  notifyCommand?: string;
  /** v0.4.12 任务终态唤醒 agent（openclaw system event 注入）；缺省不注入 */
  wakeAgent?: WakeAgentOptions;
  fallbackUsed?: boolean;
  /** v0.4.3 后台任务终态回调（重试/降级编排用）；wait=true 不触发 */
  onFinal?: (rec: TaskRecord) => void;
}

/**
 * opencode HTTP 直调任务：POST /session → prompt_async → SSE /event（sessionID 过滤，
 * 断线退避重连 + /message 补拉）→ idle 结算（GET /session 读 cost/tokens）。
 * 超时两级判定：流静默超 idleTimeoutMs 触发会话核查（不判死，按会话真实状态分流）；
 * 总时长 maxDurationMs 兜底（核查后按会话状态结算，绝不直接 abort 判 failed）。
 * wait=true 返回终态记录；wait=false 后台执行并立即返回运行中快照。
 */
export async function runHttpTask(opts: HttpRunOptions): Promise<TaskRecord> {
  const id = opts.taskId ?? newTaskId();
  const startedAt = new Date().toISOString();
  const logFile = path.join(opts.tasksDir, `${id}.log`);
  const base: TaskRecord = {
    ...buildBaseTaskRecord({
      id,
      adapterId: opts.adapter.id,
      transport: "http",
      prompt: opts.prompt,
      cwd: opts.cwd,
      startedAt,
      logFile,
      timeoutMs: opts.timeoutMs,
      timeoutSource: opts.timeoutSource,
      fallbackUsed: opts.fallbackUsed,
    }),
    ...(opts.forkFromSessionId ? { forkedFrom: opts.forkFromSessionId } : {}),
  };
  opts.ledger.append(base);
  const exec = executeHttpTask(opts, base);
  if (opts.wait) return exec;
  exec
    .then((rec) => {
      try {
        opts.onFinal?.(rec);
      } catch {
        // 编排回调失败不影响台账
      }
    })
    .catch((err) => {
      // v0.4.14（audit ⑤-5）：finalize 内部落台账失败时留痕
      try { console.error(`[harness-bridge] http task ${base.id} finalize failed: ${(err as Error).message}`); } catch { /* 忽略 */ }
    });
  return { ...base };
}

async function executeHttpTask(opts: HttpRunOptions, base: TaskRecord): Promise<TaskRecord> {
  const { transport, ledger, adapter } = opts;
  const baseUrl = transport.baseUrl.replace(/\/$/, "");
  const paths = httpPaths(transport);
  const headers = buildHttpHeaders(transport, opts.cwd);
  const jsonHeaders = { ...headers, "content-type": "application/json" };
  /** v2 信封取数：{data:{...}}（v2）或裸对象（v1）都归一成裸对象 */
  const unwrap = (data: unknown): Record<string, unknown> => {
    const rec = (data ?? {}) as Record<string, unknown>;
    const d = rec.data;
    return d && typeof d === "object" && !Array.isArray(d) ? (d as Record<string, unknown>) : rec;
  };
  const startedMs = Date.now();
  const ac = new AbortController();
  let streamAc = new AbortController();

  const maxDurationMs = opts.maxDurationMs ?? opts.timeoutMs ?? DEFAULT_MAX_DURATION_MS;
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const sessionCheckMaxRetries = opts.sessionCheckMaxRetries ?? DEFAULT_SESSION_CHECK_RETRIES;

  let settled = false;
  let finished = false;
  let maxFired = false;
  /** 待处理的核查请求（idle 定时器/兜底定时器打断 SSE 读循环时置位，循环顶部消费） */
  let checkCause: "idle_silence" | "max_duration" | null = null;
  let sessionId: string | null = opts.resumeSessionId ?? null;
  let lastEventAt = Date.now();
  let consecutiveRunningChecks = 0;
  let consecutiveErrorChecks = 0; // v0.4.14：核查 error 连续计数（瞬时抖动不判死）
  let stallAlerted = false;
  let lastText = "";
  let failReason: string | undefined;
  let permissionPending: { id?: string; title?: string } | null = null;
  const seenKeys = new Set<string>();
  const pendingEvents: Array<{ type: string; payload: unknown; ts: string }> = [];

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let maxTimer: ReturnType<typeof setTimeout> | null = null;

  const flush = (): void => {
    if (pendingEvents.length === 0) return;
    ledger.addEvents(base.id, pendingEvents.splice(0));
  };

  /** 超时两级判定的核查过程事件（idle_triggered/session_check/...）即时落台账 */
  const trackEvent = (type: string, payload: unknown): void => {
    if (finished) return;
    pendingEvents.push({ type, payload, ts: new Date().toISOString() });
    flush();
  };

  const logEvent = (e: StructuredEvent): void => {
    try {
      appendFileSync(base.logFile as string, `${JSON.stringify(e)}\n`);
    } catch {
      // 日志落盘失败不阻断
    }
  };

  /** 核查请求：打断当前 SSE 读循环（会话核查自身用独立 controller，不受影响） */
  const requestCheck = (cause: "idle_silence" | "max_duration"): void => {
    if (settled || finished) return;
    if (cause === "idle_silence" && maxFired) return;
    if (cause === "max_duration") {
      if (maxFired) return;
      maxFired = true;
      try {
        ac.abort(); // 打断派发阶段挂起的请求，防止任务悬挂
      } catch {
        // 已 abort
      }
    }
    checkCause = cause;
    try {
      streamAc.abort();
    } catch {
      // 已 abort
    }
  };

  const armIdle = (): void => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (idleTimeoutMs <= 0) return; // 0=禁用 idle 检测
    idleTimer = setTimeout(() => {
      if (settled || finished) return;
      trackEvent("idle_triggered", {
        silentMs: idleTimeoutMs,
        lastEventAt: new Date(lastEventAt).toISOString(),
      });
      requestCheck("idle_silence");
    }, idleTimeoutMs);
  };

  /** SSE 事件活性：刷新 lastEventAt、重置连续核查计数、重挂 idle 定时器 */
  const touchActivity = (): void => {
    lastEventAt = Date.now();
    consecutiveRunningChecks = 0;
    stallAlerted = false;
    armIdle();
  };

  maxTimer = maxDurationMs > 0 ? setTimeout(() => requestCheck("max_duration"), maxDurationMs) : null;

  const finalize = (status: TaskStatus, reason?: string, extra?: Partial<TaskRecord>): TaskRecord => {
    if (finished) return { ...base, status };
    finished = true;
    if (maxTimer) clearTimeout(maxTimer);
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    // v0.4.14：权限守护 interval 随终态清理（防泄漏）
    if (permGuardTimer) {
      clearInterval(permGuardTimer);
      permGuardTimer = null;
    }
    try {
      streamAc.abort();
    } catch {
      // 已 abort
    }
    flush();
    const fr = reason ?? failReason;
    const rec: TaskRecord = {
      ...base,
      sessionId,
      status,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      outputTail: truncateText(lastText),
      ...(fr ? { failReason: fr } : {}),
      ...extra,
    };
    try {
      appendFileSync(
        base.logFile as string,
        `${JSON.stringify({ summary: { status, failReason: fr ?? null, durationMs: rec.durationMs } })}\n`,
      );
    } catch {
      // 日志落盘失败不阻断
    }
    ledger.append(rec);
    notify(opts.notifyCommand, rec, opts.successNotifyMinDurationMs, opts.wakeAgent);
    return rec;
  };

  const handleStructured = (e: StructuredEvent): void => {
    if (settled || finished) return;
    touchActivity();
    logEvent(e);
    const le = structuredToLedger(e);
    pendingEvents.push({ type: le.type, payload: le.payload, ts: e.ts });
    if (pendingEvents.length >= EVENT_FLUSH_BATCH) flush();
    if (e.kind === "text" && e.text) {
      lastText = e.text;
      if (permissionPending) {
        permissionPending = null;
        perm = null; // v0.4.12 会话已恢复产出，挂起权限视为已批准
        ledger.append({ ...base, sessionId, status: "running" });
      }
    } else if (e.kind === "error") {
      if (!failReason && e.error) failReason = e.error;
    } else if (e.kind === "permission") {
      if (isDeny(e.permissionResponse)) {
        failReason ??= `permission denied: ${e.permissionTitle ?? e.permissionId ?? "unknown"}`;
        permissionPending = null;
        perm = null;
      } else {
        permissionPending = { id: e.permissionId, title: e.permissionTitle };
        // v0.4.12 记录挂起起点（SSE 事件即探针），并即时触发探测补齐详情 + 推 permission_ask 告警
        if (e.permissionId && (!perm || perm.requestId !== e.permissionId)) {
          perm = {
            requestId: e.permissionId,
            title: e.permissionTitle ?? "unknown",
            askedAt: Date.now(),
            alerted: false,
            rejected: false,
          };
        }
        ledger.append({ ...base, sessionId, status: "waiting_permission" });
        void syncPermissions().catch(() => {});
      }
    } else if (e.kind === "status" && e.status === "idle") {
      settled = true;
      try {
        streamAc.abort(); // 退出 consumeSse 的阻塞读，进入结算
      } catch {
        // 已 abort
      }
    } else if ((e.kind === "step_start" || e.kind === "tool_use") && permissionPending) {
      permissionPending = null;
      perm = null; // v0.4.12 权限已批准，会话恢复执行
      ledger.append({ ...base, sessionId, status: "running" });
    }
  };

  const handleData = (data: string): void => {
    let env: Record<string, unknown>;
    try {
      env = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return; // 非法帧跳过（stdout 纯度契约同款语义）
    }
    touchActivity();
    const sid = extractEventSessionId(env);
    if (sessionId && sid && sid !== sessionId) return;
    const part = (env?.properties as Record<string, unknown> | undefined)?.part as
      | Record<string, unknown>
      | undefined;
    if (part?.id) {
      const key = String(part.id);
      if (seenKeys.has(key)) return;
      seenKeys.add(key);
    }
    const se = mapEnvelope(env);
    if (se) handleStructured(se);
  };

  // ── v0.4.12 权限 ask 人工批准通道（OpenCode http）───────────────────────────
  // 探测/告警/超时守护全挂既有循环节拍（while 循环顶部 + permission 事件即时触发），不新增独立定时器。
  const permissionCfg = resolvePermissionAskConfig(opts.permissionAsk);
  /** 当前挂起权限（单请求模型：OpenCode 每 session 一次只阻塞一个 ask） */
  let perm: { requestId: string; title: string; askedAt: number; alerted: boolean; rejected: boolean } | null = null;

  /**
   * 权限挂起探测（fail-open）：GET /permission 按当前 session 过滤，发现新挂起请求即推
   * HB_ALERT=permission_ask（env 含 HB_REQUEST_ID/HB_PERMISSION_DETAIL；同 requestID 只推一次，
   * 60s 节流见 runner.sendPermissionAlert）。探测失败静默返回，绝不影响任务执行。
   */
  const syncPermissions = async (): Promise<void> => {
    if (!permissionCfg.enabled || settled || finished || !sessionId) return;
    let pending: PendingPermissionRequest[];
    try {
      pending = await fetchPendingPermissions(transport, { sessionId, cwd: opts.cwd });
    } catch {
      return; // 探测失败不影响任务执行（fail-open）
    }
    const cur = pending[0];
    if (!cur) return;
    if (!perm || perm.requestId !== cur.requestId) {
      perm = { requestId: cur.requestId, title: cur.permission, askedAt: Date.now(), alerted: false, rejected: false };
    }
    if (!perm.alerted) {
      perm.alerted = true;
      const detail = describePermission(cur);
      sendPermissionAlert(opts.notifyCommand, "permission_ask", {
        taskId: base.id,
        sessionId,
        requestId: cur.requestId,
        detail,
      });
      trackEvent("permission_alert", { requestId: cur.requestId, permission: cur.permission, detail });
    }
  };

  /**
   * 挂起超时守护：挂起超 permissionAsk.timeoutMs（默认 30 分钟）→ 自动 POST reject（fail-open）
   * + 推 HB_ALERT=permission_timeout。挂在 while 循环节拍上（SSE 静默期由 idle 定时器驱动节拍）。
   */
  const guardPermissionTimeout = async (): Promise<void> => {
    if (!permissionCfg.enabled || settled || finished || !sessionId) return;
    await syncPermissions(); // 顺带补探测（同 requestID 去重内建）
    if (!perm || perm.rejected || Date.now() - perm.askedAt < permissionCfg.timeoutMs) return;
    perm.rejected = true;
    let rejected = false;
    let rejectError: string | undefined;
    try {
      await replyPermission(transport, perm.requestId, "reject", { cwd: opts.cwd });
      rejected = true;
    } catch (err) {
      rejectError = (err as Error).message; // reject 失败不阻断任务（fail-open），仍推告警请人工介入
    }
    const snapshot: PendingPermissionRequest = {
      requestId: perm.requestId,
      sessionId,
      permission: perm.title,
      patterns: [],
    };
    sendPermissionAlert(opts.notifyCommand, "permission_timeout", {
      taskId: base.id,
      sessionId,
      requestId: perm.requestId,
      detail: `权限挂起超 ${permissionCfg.timeoutMs}ms 已自动${rejected ? "" : "尝试"}拒绝${
        rejectError ? `（reject 失败: ${rejectError}）` : ""
      }，请人工核查：${describePermission(snapshot)}`,
    });
    trackEvent("permission_auto_reject", {
      requestId: perm.requestId,
      permission: perm.title,
      pendingMs: Date.now() - perm.askedAt,
      rejected,
      ...(rejectError ? { error: rejectError } : {}),
    });
    permissionPending = null; // 已代为拒绝，终态结算不再记「permission.asked 未响应」
    ledger.append({ ...base, sessionId, status: "running" });
  };

  const backfill = async (): Promise<void> => {
    if (!sessionId || settled) return;
    const res = await fetch(`${baseUrl}${sessionReadPrefix(transport)}/session/${sessionId}/message`, { headers, signal: ac.signal });
    if (!res.ok) return;
    const data = (await res.json()) as unknown;
    // v0.4.14 v2 信封兼容：{data:[...]}（v2 分页）或裸数组/裸 {messages}（v1）
    const list =
      Array.isArray(data)
        ? data
        : Array.isArray((data as Record<string, unknown>)?.data)
          ? ((data as Record<string, unknown>).data as unknown[])
          : Array.isArray((data as Record<string, unknown>)?.messages)
            ? ((data as Record<string, unknown>).messages as unknown[])
            : [];
    const messages = list;
    for (const m of messages) {
      const msg = (m ?? {}) as Record<string, unknown>;
      const info = (msg.info ?? {}) as Record<string, unknown>;
      const messageId = (info.id as string | undefined) ?? (msg.id as string | undefined);
      // v0.4.14 v2：{type:"idle", outcome} 消息 = 会话终态补结算信号（事件断线窗口丢失时兜底）
      if (msg.type === "idle") {
        handleStructured({ kind: "status", ts: new Date().toISOString(), status: "idle" });
        continue;
      }
      // v0.4.14 v2 assistant 消息：content:[{type:"text",text}]（v1 是 parts 数组）
      const contents = Array.isArray(msg.content) ? (msg.content as Record<string, unknown>[]) : [];
      if (contents.length > 0) {
        contents.forEach((c, i) => {
          if (!c) return;
          const ctype = c.type as string | undefined;
          const key = String(c.id ?? `${messageId}:${i}:${ctype ?? "unknown"}`);
          if (seenKeys.has(key)) return;
          seenKeys.add(key);
          if (ctype === "text" && typeof c.text === "string") {
            handleStructured({ kind: "text", ts: new Date().toISOString(), text: c.text, messageId: messageId ?? undefined });
          } else if (ctype === "tool" || ctype === "toolCall") {
            handleStructured({
              kind: "tool_use",
              ts: new Date().toISOString(),
              tool: (c.tool as string | undefined) ?? (c.name as string | undefined),
              toolState: typeof c.state === "string" ? c.state : "completed",
              input: c.input,
              output: c.output,
              messageId: messageId ?? undefined,
            });
          }
        });
        continue;
      }
      const parts = Array.isArray(msg.parts) ? (msg.parts as Record<string, unknown>[]) : [];
      parts.forEach((part, i) => {
        if (!part) return;
        const key = String(part.id ?? `${messageId}:${i}:${part.type ?? "unknown"}`);
        if (seenKeys.has(key)) return;
        seenKeys.add(key);
        const se = mapPart(part);
        if (se) {
          se.messageId = messageId ?? undefined;
          handleStructured(se);
        }
      });
    }
  };

  /** 正常结算（session.idle 或核查发现已 idle）：读 cost/tokens → success（带 failReason 时 failed） */
  const settleSuccess = async (sessionJson?: Record<string, unknown>): Promise<TaskRecord> => {
    settled = true;
    let usage: ReturnType<typeof extractUsage> = {};
    try {
      if (sessionJson) {
        usage = extractUsage(sessionJson);
      } else {
        const res = await fetch(`${baseUrl}${sessionReadPrefix(transport)}/session/${sessionId}`, { headers, signal: ac.signal });
        if (res.ok) {
          const raw = (await res.json()) as Record<string, unknown>;
          usage = extractUsage(raw.data && typeof raw.data === "object" ? (raw.data as Record<string, unknown>) : raw);
        }
      }
    } catch {
      // 结算读不到 session 数据不阻断终态写入
    }
    if (permissionPending && !failReason) {
      const pending = permissionPending as { id?: string; title?: string };
      failReason = `permission.asked 未响应: ${pending.title ?? pending.id ?? "unknown"}`;
    }
    const extra: Partial<TaskRecord> = {
      ...usage,
      ...(usage.cost != null ? { costTotal: usage.cost } : {}),
      ...(usage.tokensInput != null ? { costInputTokens: usage.tokensInput } : {}),
      ...(usage.tokensOutput != null ? { costOutputTokens: usage.tokensOutput } : {}),
      ...(usage.tokensReasoning != null ? { costReasoningTokens: usage.tokensReasoning } : {}),
      ...(usage.tokensCacheRead != null ? { costCacheReadTokens: usage.tokensCacheRead } : {}),
    };
    return finalize(failReason ? "failed" : "success", undefined, extra);
  };

  /**
   * 会话核查（两级判定核心）：GET /session/{id} 按真实状态分流，绝不直接判死。
   * 返回 null = 会话仍存活，调用方重挂 SSE 继续观察；否则已落终态并返回记录。
   */
  const runSessionCheck = async (cause: "idle_silence" | "max_duration"): Promise<TaskRecord | null> => {
    if (finished) return null;
    if (!sessionId) {
      // 会话尚未创建（兜底在派发阶段触发）：无会话可查，直接按总时长兜底落终态
      return cause === "max_duration" ? finalize("timeout", `timeout after ${maxDurationMs}ms`) : null;
    }
    trackEvent("session_check", { cause, sessionId });
    // v0.4.14（audit P1-4/F5）：核查 fetch 加 10s 超时 —— 旧版 checkAc 从未挂 timer，
    // serve 悬挂时任务永久 running 且无 lost 兜底（pid=serve 恒活）
    const checkAc = new AbortController();
    const checkTimer = setTimeout(() => checkAc.abort(), 10_000);
    let state: SessionState = "error";
    let httpStatus: number | undefined;
    let sessionJson: Record<string, unknown> | undefined;
    try {
      const res = await fetch(`${baseUrl}${sessionReadPrefix(transport)}/session/${sessionId}`, { headers, signal: checkAc.signal });
      httpStatus = res.status;
      if (res.ok) {
        const raw = (await res.json()) as Record<string, unknown>;
        sessionJson = raw.data && typeof raw.data === "object" ? (raw.data as Record<string, unknown>) : raw;
        state = parseSessionState(sessionJson);
      } else {
        state = res.status === 404 ? "missing" : "error";
      }
    } catch {
      state = "error"; // 网络失败/超时按「报错」分支处理，产出探测兜底
    } finally {
      clearTimeout(checkTimer);
    }
    if (cause === "idle_silence" && maxFired) return null; // 核查期间总时长兜底已触发，交由 max 流程结算

    if (state === "idle") {
      // idle 事件在断线窗口丢失：补走正常结算
      trackEvent("session_settled", { cause, sessionId });
      return await settleSuccess(sessionJson);
    }
    if (state === "missing" || state === "error") {
      // v0.4.14（audit P1-3/F4）：瞬时错误不立即判死 —— error 态走与 running 相同的
      // 连续核查计数，连续 sessionCheckMaxRetries 次仍 error 才结算（网络抖动/反代 502 可自愈）；
      // missing（404 会话真不存在）仍立即判死
      if (state === "error") {
        consecutiveErrorChecks += 1;
        trackEvent("session_check_error", { cause, consecutive: consecutiveErrorChecks, httpStatus: httpStatus ?? null });
        if (cause === "max_duration" && consecutiveErrorChecks >= 2) {
          const hasOutput = probeWorkspaceOutput(opts.cwd);
          trackEvent("output_detected", { hasOutput });
          return finalize("timeout", `timeout after ${maxDurationMs}ms（核查连续失败 ${consecutiveErrorChecks} 次）`, { hasOutput });
        }
        if (cause === "idle_silence" && consecutiveErrorChecks >= sessionCheckMaxRetries) {
          const hasOutput = probeWorkspaceOutput(opts.cwd);
          trackEvent("output_detected", { hasOutput, state, httpStatus: httpStatus ?? null });
          const detail = `会话核查连续 ${consecutiveErrorChecks} 次失败（GET /session/${sessionId} → ${httpStatus ? `HTTP ${httpStatus}` : "连接失败"}）；提示：opencode v2 端点为 /api/session，如 adapter 未配 paths 请更新配置`;
          const reason = hasOutput ? `${detail}；工作区有未提交产出，建议核查而非重派` : detail;
          return finalize("failed", reason, { hasOutput });
        }
        return null; // 继续观察（重挂 SSE）
      }
      consecutiveErrorChecks = 0;
      const hasOutput = probeWorkspaceOutput(opts.cwd);
      trackEvent("output_detected", { hasOutput, state, httpStatus: httpStatus ?? null });
      const detail =
        state === "missing"
          ? `会话不存在（GET /session/${sessionId} → HTTP ${httpStatus}）`
          : `会话核查失败（GET /session/${sessionId} → ${httpStatus ? `HTTP ${httpStatus}` : "连接失败"}）`;
      const reason = hasOutput ? `${detail}；工作区有未提交产出，建议核查而非重派` : detail;
      return finalize("failed", reason, { hasOutput });
    }
    // running / unknown：会话仍存活（顺带重置 error 计数）
    consecutiveErrorChecks = 0;
    consecutiveRunningChecks += 1;
    trackEvent("session_still_running", { cause, consecutive: consecutiveRunningChecks });
    if (cause === "max_duration") {
      const hasOutput = probeWorkspaceOutput(opts.cwd);
      trackEvent("output_detected", { hasOutput });
      return finalize("timeout", `timeout after ${maxDurationMs}ms`, { hasOutput });
    }
    if (consecutiveRunningChecks >= sessionCheckMaxRetries && !stallAlerted) {
      stallAlerted = true;
      sendStallAlert(
        opts.notifyCommand,
        base.id,
        sessionId,
        `SSE 静默 ${idleTimeoutMs}ms，连续 ${consecutiveRunningChecks} 次会话核查仍 running，请人工介入`,
      );
    }
    return null; // 重挂 SSE（Last-Event-ID 续传 + /message 补拉）继续观察
  };

  // v0.4.14（audit P1-10③/②-1）：权限超时守护独立 interval —— 旧版只在 SSE 循环节拍执行，
  // 长事件流/禁 idle（idleTimeoutMs=0）时永不触发，30 分钟自动 reject 形同虚设。
  // 60s 轻量节拍；任务终态后清理（finally 段）。
  let permGuardTimer: ReturnType<typeof setInterval> | null = null;
  if (permissionCfg.enabled && opts.idleTimeoutMs !== 0) {
    permGuardTimer = setInterval(() => {
      void guardPermissionTimeout().catch(() => {});
    }, 60_000);
    permGuardTimer.unref?.();
  }

  try {
    if (opts.forkFromSessionId) {
      const forkTemplate =
        (adapter.delegate as { fork?: string | { path?: string } } | undefined)?.fork ?? undefined;
      const forkCfg =
        typeof forkTemplate === "string" ? { path: forkTemplate } : (forkTemplate ?? undefined);
      // v0.4.14：adapter delegate.fork > transport.paths.fork > v1 缺省
      const forkPath = (forkCfg?.path ?? paths.fork).replace(
        "{sessionId}",
        opts.forkFromSessionId,
      );
      const res = await fetch(`${baseUrl}${forkPath}`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ title: base.title }),
        signal: ac.signal,
      });
      if (!res.ok) throw new HttpError(res.status, `POST ${forkPath} → HTTP ${res.status}`);
      const data = unwrap(await res.json());
      const forked = (data?.id as string | undefined) ?? ((data?.session as Record<string, unknown>)?.id as string | undefined);
      if (!forked) throw new Error(`POST ${forkPath} 响应缺少 id`);
      sessionId = forked;
      ledger.append({ ...base, sessionId });
    } else if (!opts.resumeSessionId) {
      const res = await fetch(`${baseUrl}${paths.session}`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ title: base.title }),
        signal: ac.signal,
      });
      if (!res.ok) throw new HttpError(res.status, `POST ${paths.session} → HTTP ${res.status}`);
      const data = unwrap(await res.json());
      const created = (data?.id as string | undefined) ?? ((data?.session as Record<string, unknown>)?.id as string | undefined);
      if (!created) throw new Error(`POST ${paths.session} 响应缺少 id`);
      sessionId = created;
      ledger.append({ ...base, sessionId });
    } else {
      ledger.append({ ...base, sessionId });
    }

    const promptPath = paths.prompt.replace("{sessionId}", sessionId as string);
    const promptRes = await fetch(`${baseUrl}${promptPath}`, {
      method: "POST",
      headers: jsonHeaders,
      body: promptBody(transport, opts.prompt),
      signal: ac.signal,
    });
    if (!promptRes.ok) {
      throw new HttpError(promptRes.status, `POST ${promptPath} → HTTP ${promptRes.status}`);
    }

    let reconnects = 0;
    let lastEventId: string | undefined;
    armIdle();
    while (!settled && !maxFired) {
      // v0.4.12 权限挂起守护：复用循环节拍检查挂起超时（SSE 静默期由 idle 定时器驱动节拍，不新增定时器）
      await guardPermissionTimeout().catch(() => {});
      // 核查分流：idle/兜底定时器置位的核查请求统一在循环顶部消费
      if (checkCause === "max_duration") {
        const rec = await runSessionCheck("max_duration");
        if (rec) return rec;
        break;
      }
      if (checkCause === "idle_silence") {
        checkCause = null;
        const rec = await runSessionCheck("idle_silence");
        if (rec) return rec;
        if (maxFired || settled || finished) break;
        // 会话仍存活：重挂 SSE（Last-Event-ID 续传 + /message 补拉）继续观察
        reconnects = 0;
        streamAc = new AbortController();
        await backfill().catch(() => {});
        armIdle();
        continue;
      }
      try {
        const res = await fetch(`${baseUrl}${paths.event}`, {
          headers: {
            ...headers,
            accept: SSE_ACCEPT,
            ...(lastEventId ? { "last-event-id": lastEventId } : {}),
          },
          signal: streamAc.signal,
        });
        if (!res.ok || !res.body) throw new HttpError(res.status, `SSE ${paths.event} → HTTP ${res.status}`);
        reconnects = 0;
        await consumeSse(res.body, (data, id) => {
          if (id) lastEventId = id;
          handleData(data);
        });
      } catch (err) {
        if (settled || finished) break;
        if (ac.signal.aborted) break;
        if (err instanceof HttpError && [401, 403, 404].includes(err.status)) {
          return finalize("failed", `SSE 订阅失败: ${err.message}`);
        }
      }
      if (settled || finished) break;
      if (checkCause) continue;
      reconnects += 1;
      if (reconnects > MAX_SSE_RECONNECT) {
        return finalize("failed", "SSE 重连次数超限");
      }
      await backfill().catch(() => {});
      const delay = Math.min(BACKOFF_BASE_MS * 2 ** (reconnects - 1), BACKOFF_MAX_MS);
      await sleep(delay, ac.signal).catch(() => {});
    }

    if (settled && !finished) return await settleSuccess();
    if (maxFired && !finished) {
      const rec = await runSessionCheck("max_duration");
      if (rec) return rec;
    }
    if (!finished) return finalize("failed", "SSE 连接中断且任务未结算");
    return { ...base, status: "running" };
  } catch (err) {
    if ((err as Error).name === "AbortError" || ac.signal.aborted) {
      if (maxFired) {
        const rec = await runSessionCheck("max_duration");
        if (rec) return rec;
        return finalize("timeout", `timeout after ${maxDurationMs}ms`);
      }
      return finalize("failed", "aborted");
    }
    return finalize("failed", (err as Error).message);
  }
}

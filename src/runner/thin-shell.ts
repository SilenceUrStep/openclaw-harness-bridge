/**
 * v0.5-phase2（RFC T2.2）harness_run 薄壳化：opencode 路径的参数整形 + 指令翻译。
 *
 * 架构约束（2026-12-10 三路审计实锤）：插件侧运行时**不暴露 ACP spawn 能力**——
 * 官方 ACP 派发权在调用方 agent 手里的 sessions_spawn 工具，插件永远无法自己派生
 * ACP 任务。因此薄壳不代跑任务：把 harness_run 请求翻译成一份可直接执行的
 * sessions_spawn 调用计划（参数整形 + task 指令翻译），由调用方 agent 原样执行；
 * 官方任务台账投影由阶段 1 采集器完成（source=official-subagent），本模块
 * **不写 running 台账**（避免双轨期同一逻辑任务重复登记——RFC 风险表对策）。
 *
 * 双轨（RFC T2.3）：delegate.backend=plugin-runner（配置回退）或目标非薄壳
 * adapter（dsh/echo 等）时不经过本模块，走原 runner 链路。
 */
import type { BridgeConfig, DelegateBackend } from "../core/adapters.js";

/** 官方 ACP runtime 标识（sessions_spawn runtime 参数） */
export const OFFICIAL_ACP_RUNTIME = "acp" as const;

/** sessions_spawn 工具名（官方内置 model tool） */
export const SESSIONS_SPAWN_TOOL = "sessions_spawn" as const;

/**
 * 薄壳直派目标 adapter 白名单：官方 ACP harness 表中存在同名 agentId 的 adapter。
 * v0.5-phase2 仅收编 opencode（RFC T2.2 明确：dsh 维持 stdio-rpc 直派、echo 联调不动）；
 * claude-code/codex 待阶段 3 对位验证后再扩。
 */
const THIN_SHELL_TARGETS: ReadonlySet<string> = new Set(["opencode"]);

/** 目标 adapter 是否走薄壳直派 */
export function isThinShellTarget(adapterId: string): boolean {
  return THIN_SHELL_TARGETS.has(adapterId);
}

/** ACP spawn 计划（与官方 sessions_spawn 工具参数 schema 对齐的子集） */
export interface ThinShellSpawnPlan {
  tool: typeof SESSIONS_SPAWN_TOOL;
  params: {
    runtime: typeof OFFICIAL_ACP_RUNTIME;
    /** 官方 ACP harness 表 agentId（opencode adapter 同名直映射） */
    agentId: string;
    /** 翻译后的任务指令全文（translateDelegatePrompt 产物） */
    task: string;
    /** 短标题（官方 UI 列表/台账 title 投影用，双轨关联锚点） */
    label: string;
    /** 子代理工作目录 */
    cwd?: string;
    /** per-run 超时秒（harness_run timeoutMs 整形换算） */
    runTimeoutSeconds?: number;
    /** ACP 续跑 id（manual retryOf / resumeSessionId 透传） */
    resumeSessionId?: string;
  };
}

/** 薄壳响应体（harness_run 返回，调用方按 instruction 执行 spawn） */
export interface ThinShellResponse {
  /** 委派后端标记：官方 ACP 直派 */
  dispatch: "official-acp";
  /** 薄壳标记：插件未代跑，任务由官方 ACP 执行 */
  thinShell: true;
  spawn: ThinShellSpawnPlan;
  /** 调用方执行指令（要求原样执行 spawn.params） */
  instruction: string;
  /** 整形说明（wait/worktree/retryOf/workspace 等降级与透传注记） */
  notes: string[];
}

/** 薄壳请求（task-tools harness_run 整形后的输入） */
export interface ThinShellRequest {
  /** 路由目标 adapter id（=官方 ACP agentId） */
  adapterId: string;
  /** 原始任务指令全文 */
  prompt: string;
  /** 解析后的工作目录（显式 cwd > globalWorkspace 兜底；undefined=serve 默认） */
  cwd?: string;
  /** cwd 来源（workspace_resolved 同源，globalWorkspace 兜底时写 notes） */
  cwdSource?: string;
  /** 统一超时解析产物毫秒（resolveTaskTimeout） */
  timeoutMs?: number;
  /** 显式续跑会话 id（params.resumeSessionId 透传） */
  resumeSessionId?: string;
  /** manual retryOf 解析出的原会话 id（fork-before-retry → ACP resume 语义） */
  retryResumeSessionId?: string;
  /** 是否同步等待请求（薄壳仅支持异步派发） */
  wait: boolean;
  /** worktree 隔离请求（官方 ACP 不支持，忽略并注记） */
  worktreeRequested: boolean;
}

/** label 最长字符数（官方 label 为短标题；台账 title/状态行投影同源） */
const LABEL_MAX_CHARS = 40;

/**
 * 从 prompt 派生短 label：取首个非空行，折叠空白，截断 40 字符。
 * 双轨关联锚点：官方采集器把 spawn 事件的 label 投影进台账 title（状态行「官方·<label>」），
 * 与 harness_run 薄壳响应里的 spawn.params.label 同值可人工对齐。
 */
export function deriveTaskLabel(prompt: string): string {
  const firstLine = prompt
    .split("\n")
    .map((l) => l.replace(/\s+/g, " ").trim())
    .find((l) => l.length > 0);
  const base = firstLine ?? "（空任务）";
  return base.length > LABEL_MAX_CHARS ? `${base.slice(0, LABEL_MAX_CHARS)}…` : base;
}

/**
 * 指令翻译：原 prompt 全文原样保留（编码指令对结构敏感，禁止改写正文），
 * 仅追加一行收尾要求——让 ACP 子代理产出可查收的结果小结（完成回执/台账投影可读）。
 */
export function translateDelegatePrompt(prompt: string): string {
  const trimmed = prompt.trim();
  if (!trimmed) return trimmed;
  return `${trimmed}\n\n（harness-bridge 委派任务：完成后输出一段简短结果小结——做了什么/改动或产出位置/验证结果/遗留风险，便于主会话查收收口。）`;
}

/** 调用方执行指令（固定模板，要求原样执行 spawn.params） */
function buildSpawnInstruction(): string {
  return (
    `立即调用 ${SESSIONS_SPAWN_TOOL} 工具，参数必须与 spawn.params 完全一致` +
    `（task 全文原样传递，不得改写或截断）；派发即完成本次委派，任务由官方 ACP 执行` +
    `并自动入台账（source=official-subagent），完成后用 harness_status 查收并收口。` +
    `spawn receipt 返回的 runId 即本次委派的 corrId，可用 mailbox_fetch(corrId=<runId>) ` +
    `拉取 task.result / task.progress 消息（中途进度与结果回传）。`
  );
}

/**
 * v0.5-phase2（RFC T2.3）委派后端双轨解析：delegate.backend 未配置 = official-acp（编码默认值）；
 * 显式 plugin-runner 为配置回退（官方 ACP 有坑时只改配置不动代码）。切换后 harness_run 行为随之切换：
 * official-acp → opencode 薄壳直派（台账 source=official-subagent）；plugin-runner → 插件 runner（source=harness-bridge）。
 */
export function resolveDelegateBackend(cfg: Pick<BridgeConfig, "delegate">): DelegateBackend {
  return cfg.delegate?.backend === "plugin-runner" ? "plugin-runner" : "official-acp";
}

/**
 * 参数整形 + 指令翻译：harness_run 请求 → sessions_spawn 调用计划。
 * 纯函数不落台账不派发；wait/worktree/retryOf 的语义差异全部落 notes 显式告知调用方。
 */
export function buildThinShellResponse(req: ThinShellRequest): ThinShellResponse {
  const notes: string[] = [];
  if (req.wait) {
    notes.push(
      "wait=true 已降级：薄壳直派仅支持异步模式（官方 ACP 任务由调用方派发后才存在，无法在本次调用内同步等待）；完成回执与台账投影（source=official-subagent）到达后用 harness_status 查收。",
    );
  }
  if (req.worktreeRequested) {
    notes.push(
      "worktree=true 已忽略：官方 ACP 不支持 worktree 隔离（插件侧 worktree 模块已于 v0.5-phase3 退役）；如需隔离请用 sessions_spawn 的官方 worktreeName 参数（native 子代理）。",
    );
  }
  const resumeSessionId = req.retryResumeSessionId ?? req.resumeSessionId;
  if (req.retryResumeSessionId) {
    notes.push(
      `retryOf 已翻译为 ACP 续跑：resumeSessionId=${req.retryResumeSessionId}（fork-before-retry → 官方 resume 语义）。`,
    );
  }
  if (!req.cwd && req.cwdSource === "serve_default") {
    notes.push("cwd 未显式传入且未配置 globalWorkspace：子代理将使用官方 agent 工作区默认目录（编码任务推荐显式传 cwd）。");
  } else if (req.cwdSource === "globalWorkspace") {
    notes.push(`cwd 未显式传入，已用 globalWorkspace 兜底：${req.cwd}`);
  }
  const runTimeoutSeconds =
    req.timeoutMs != null && Number.isFinite(req.timeoutMs) && req.timeoutMs > 0
      ? Math.round(req.timeoutMs / 1000)
      : undefined;
  return {
    dispatch: "official-acp",
    thinShell: true,
    spawn: {
      tool: SESSIONS_SPAWN_TOOL,
      params: {
        runtime: OFFICIAL_ACP_RUNTIME,
        agentId: req.adapterId,
        task: translateDelegatePrompt(req.prompt),
        label: deriveTaskLabel(req.prompt),
        ...(req.cwd ? { cwd: req.cwd } : {}),
        ...(runTimeoutSeconds != null ? { runTimeoutSeconds } : {}),
        ...(resumeSessionId ? { resumeSessionId } : {}),
      },
    },
    instruction: buildSpawnInstruction(),
    notes,
  };
}

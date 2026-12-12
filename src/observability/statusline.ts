import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { openLedgerAt } from "../core/ledger.js";
import type { MessageRecord } from "../core/mailbox.js";
import { expandHome } from "../core/adapters.js";
import { EXEC_TTL_MS, parseEntryTime } from "../assistant/taskboard-auto.js";

export interface StatusLineSources {
  /** SQLite 台账路径（openLedgerAt 进程内单连接缓存，重复调用无 fd 泄漏） */
  ledgerDbPath?: string;
  /** 旧 JSONL 台账（兼容读取） */
  ledgerLegacyFile?: string;
  /** taskboard.md 路径（合并其「🔄 进行中」段） */
  taskboardFile?: string;
}

export interface RunningItem {
  name: string;
  detail?: string;
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

function formatElapsed(startedAt?: string): string {
  if (!startedAt) return "";
  const t = Date.parse(startedAt);
  if (Number.isNaN(t)) return "";
  const ms = Math.max(0, Date.now() - t);
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h${m % 60}m`;
}

function snippet(s: string, n: number): string {
  const oneLine = s.replace(/\s+/g, " ").trim();
  return oneLine.length > n ? `${oneLine.slice(0, n)}…` : oneLine;
}

const MAX_ITEMS = 5;

/**
 * v0.5-comm（P1）：official:<runId> → runId（即消息 corrId）。
 * official:sk:<hash>（无 runId 的会话派生 id）与 official:unknown 无 corrId，返回 undefined。
 */
export function officialRunIdOf(taskId: string): string | undefined {
  if (!taskId.startsWith("official:")) return undefined;
  if (taskId.startsWith("official:sk:") || taskId === "official:unknown") return undefined;
  return taskId.slice("official:".length) || undefined;
}

/** v0.5-comm（P1）progress 相位 → 状态行中文标签（查询侧每任务只取最新一条，防刷屏） */
const PROGRESS_PHASE_LABELS: Record<string, string> = {
  started: "运行中",
  finishing: "收尾中",
};

/**
 * v0.5-comm（P1）progress 消息 payload → 状态行摘要后缀：
 * finishing + 累计 token → 「收尾中·3.2k tok」；started → 「运行中」；
 * 未知相位 / 无 payload 返回 undefined（状态行退回纯时长显示）。
 */
export function formatProgressSuffix(payload: unknown): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const phase = (payload as { phase?: unknown }).phase;
  if (typeof phase !== "string") return undefined;
  const label = PROGRESS_PHASE_LABELS[phase];
  if (!label) return undefined;
  const tokens = (payload as { tokensSoFar?: unknown }).tokensSoFar;
  if (typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0) {
    const k = (tokens / 1000).toFixed(1).replace(/\.0$/, "");
    return `${label}·${k}k tok`;
  }
  return label;
}

/** harness 台账 running 任务（pid 存活校验，死进程剔除；v0.5-phase1 官方任务纳入 + 同 sessionKey 去重） */
export function ledgerRunningItems(sources: StatusLineSources): RunningItem[] {
  if (!sources.ledgerDbPath) return [];
  try {
    const ledger = openLedgerAt(
      sources.ledgerDbPath,
      sources.ledgerLegacyFile ? { legacyFile: sources.ledgerLegacyFile } : undefined,
    );
    const recs = ledger.latest({ status: "running" }, 50);
    // v0.5-comm（P1）状态行聚合：运行中官方任务的最新 progress 摘要（latestProgressByCorr
    // 每 corrId 只回最新一条——查询侧保证每任务只显最新进度，防刷屏）；信箱不可读 fail-open 退回纯时长
    let progressByCorr: Map<string, MessageRecord> | undefined;
    try {
      const corrIds = recs.map((r) => officialRunIdOf(r.id)).filter((x): x is string => !!x);
      if (corrIds.length > 0) progressByCorr = ledger.mailbox().latestProgressByCorr(corrIds);
    } catch {
      progressByCorr = undefined;
    }
    // v0.5-phase1 双源去重：同一 sessionKey（sessionId）只显示一条（官方 session 模式多 run 共享
    // 同一 child sessionKey；插件 retry/fork 复用同子会话同理），保留最新一条（latest 已按时间倒序）
    const seenSessionKeys = new Set<string>();
    const items: RunningItem[] = [];
    for (const r of recs) {
      // __system__ 为 watchdog/doctor/selfcheck/checkpoint 等常驻事件流的合成父行，
      // 非真实后台任务，状态行/回合注入不展示（v0.4.14 修正：此前 4 条系统流常驻假任务）
      if (r.harness === "__system__") continue;
      if (r.pid && !processAlive(r.pid)) continue;
      const dedupeKey = r.sessionId ?? r.id;
      if (seenSessionKeys.has(dedupeKey)) continue;
      seenSessionKeys.add(dedupeKey);
      const corrId = officialRunIdOf(r.id);
      const progSuffix = corrId ? progressByCorr?.get(corrId) : undefined;
      const progress = progSuffix ? formatProgressSuffix(progSuffix.payload) : undefined;
      items.push({
        name:
          r.source === "official-subagent"
            ? `官方·${snippet(r.title || r.id, 20)}`
            : `${r.harness}·${snippet(r.title || r.prompt || r.id, 20)}`,
        detail: [formatElapsed(r.startedAt), progress].filter((x): x is string => !!x).join(" · "),
      });
    }
    return items;
  } catch {
    return [];
  }
}

/**
 * v0.4.1 性能优化：taskboard 内容缓存（mtime + 30s TTL 双重检查），
 * 每条出站消息不再重复读盘。
 */
const TASKBOARD_CACHE_TTL_MS = 30_000;
const taskboardCache = new Map<string, { mtimeMs: number; cachedAt: number; items: RunningItem[] }>();

export function clearTaskboardCache(): void {
  taskboardCache.clear();
}

/** taskboard.md「🔄 进行中」段顶层条目（缩进子项不计；mtime+TTL 缓存） */
export function taskboardRunningItems(taskboardFile?: string): RunningItem[] {
  if (!taskboardFile) return [];
  const file = expandHome(taskboardFile);
  if (!existsSync(file)) return [];
  try {
    const stat = statSync(file);
    const cached = taskboardCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs && Date.now() - cached.cachedAt < TASKBOARD_CACHE_TTL_MS) {
      return cached.items;
    }
    const text = readFileSync(file, "utf8");
    const block = text.split(/^##\s+/m).find((b) => b.startsWith("🔄 进行中"));
    const items: RunningItem[] = [];
    if (block) {
      for (const raw of block.split("\n").slice(1)) {
        const m = raw.match(/^[-*]\s+(.*)$/);
        if (!m) continue;
        const item = m[1].replace(/\*\*/g, "").trim();
        if (!item) continue;
        items.push({ name: snippet(item, 40) });
      }
    }
    taskboardCache.set(file, { mtimeMs: stat.mtimeMs, cachedAt: Date.now(), items });
    return items;
  } catch {
    return [];
  }
}

/** 自动登记段标题（含「自动登记」即可） */
const AUTO_SECTION_RE = /^##\s+.*自动登记/;
/** 等拍板段标题（含「等拍板」即可） */
const WAITING_SECTION_RE = /^##\s+/;

function inferMmDd(mm: number, dd: number, hh: number, mi: number, now: number): number {
  const year = new Date(now).getFullYear();
  let t = new Date(year, mm - 1, dd, hh, mi, 0, 0).getTime();
  if (t - now > 24 * 3600_000) t = new Date(year - 1, mm - 1, dd, hh, mi, 0, 0).getTime();
  return t;
}

/** 等待项行内日期括注（MM-DD 或 MM-DD HH:MM），无日期返回 null */
function parseWaitingDate(line: string, now: number): number | null {
  const m = line.match(/[（(]\s*(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{2}))?\s*[）)]/);
  if (!m) return null;
  return inferMmDd(Number(m[1]), Number(m[2]), Number(m[3] ?? 0), Number(m[4] ?? 0), now);
}

export interface ReconcileOptions {
  /** 当前时间（测试注入） */
  now?: number;
  /** exec 条目超期时限（默认 24h） */
  execTtlMs?: number;
}

/**
 * v0.4.15 状态行双源自愈：只处理「🤖 自动登记」段内的 [auto: 条目。
 * - [auto:exec:<sid>]：超 24h（或已带「超期自动核销」标记）即移除；
 * - [auto:<taskId>]：taskId 存活或台账状态仍 running 则保留，否则视为漂移移除；
 * - pending 条目保留（after_tool_call 未回，不能擅判）。
 * 🧑 等拍板段等其它段一律不触碰。返回移除条数；任何异常 fail-open 返回 0。
 */
export function reconcileAutoSection(
  taskboardFile: string | undefined,
  aliveTaskIds: Set<string>,
  ledgerDbPath?: string,
  opts: ReconcileOptions = {},
): number {
  if (!taskboardFile) return 0;
  const file = expandHome(taskboardFile);
  if (!file || !existsSync(file)) return 0;
  try {
    const now = opts.now ?? Date.now();
    const execTtlMs = opts.execTtlMs ?? EXEC_TTL_MS;
    const text = readFileSync(file, "utf8");
    const lines = text.split("\n");
    let start = -1;
    for (let i = 0; i < lines.length; i += 1) {
      if (AUTO_SECTION_RE.test(lines[i])) {
        start = i;
        break;
      }
    }
    if (start < 0) return 0;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
      if (WAITING_SECTION_RE.test(lines[i])) {
        end = i;
        break;
      }
    }
    let ledger: ReturnType<typeof openLedgerAt> | null = null;
    const ledgerStatus = (id: string): string => {
      if (!ledgerDbPath) return "unknown";
      try {
        ledger ??= openLedgerAt(ledgerDbPath);
        return ledger.getById(id)?.status ?? "missing";
      } catch {
        return "unknown"; // 台账不可读时不误删
      }
    };
    const kept: string[] = [];
    let removed = 0;
    for (let i = start; i < end; i += 1) {
      const line = lines[i];
      const m = line.match(/^- \[auto:([^\]]+)\]/);
      if (!m) {
        kept.push(line);
        continue;
      }
      const id = m[1];
      if (id.startsWith("pending:")) {
        kept.push(line);
        continue;
      }
      if (id.startsWith("exec:")) {
        const expired = line.includes("超期自动核销");
        const t = parseEntryTime(line, now);
        if (expired || (t !== null && now - t > execTtlMs)) {
          removed += 1;
          continue;
        }
        kept.push(line);
        continue;
      }
      if (aliveTaskIds.has(id)) {
        kept.push(line);
        continue;
      }
      const st = ledgerStatus(id);
      if (st === "running" || st === "unknown") {
        kept.push(line);
        continue;
      }
      removed += 1; // 非 running / 台账无记录 = 漂移
    }
    if (removed === 0) return 0;
    const next = [...lines.slice(0, start), ...kept, ...lines.slice(end)].join("\n");
    const tmp = `${file}.hbreconcile.tmp`;
    writeFileSync(tmp, next, "utf8");
    renameSync(tmp, file);
    return removed;
  } catch {
    return 0;
  }
}

export interface WaitingOptions {
  /** 当前时间（测试注入） */
  now?: number;
  /** 超期天数阈值（默认 7） */
  overdueDays?: number;
}

/**
 * v0.4.15 等拍板段超期统计（纯提醒不删除）：
 * 模糊匹配含「等拍板」的标题段，行内 MM-DD 日期括注早于阈值（默认 7 天）即计数；
 * 无日期条目跳过（不猜）。返回超期条数；异常 fail-open 返回 0。
 */
export function countOverdueWaiting(taskboardFile?: string, opts: WaitingOptions = {}): number {
  if (!taskboardFile) return 0;
  const file = expandHome(taskboardFile);
  if (!file || !existsSync(file)) return 0;
  try {
    const now = opts.now ?? Date.now();
    const cutoff = now - (opts.overdueDays ?? 7) * 24 * 3600_000;
    const text = readFileSync(file, "utf8");
    const block = text.split(/^##\s+/m).find((b) => b.split("\n")[0].includes("等拍板"));
    if (!block) return 0;
    let n = 0;
    for (const line of block.split("\n").slice(1)) {
      if (!/^\s*[-*]\s+/.test(line)) continue;
      const t = parseWaitingDate(line, now);
      if (t !== null && t < cutoff) n += 1;
    }
    return n;
  } catch {
    return 0;
  }
}

export function formatStatusLine(items: RunningItem[]): string {
  if (items.length === 0) return "后台任务：无";
  const shown = items
    .slice(0, MAX_ITEMS)
    .map((i) => (i.detail ? `${i.name}（${i.detail}）` : i.name));
  const more = items.length > MAX_ITEMS ? " 等" : "";
  return `后台任务：${items.length}个（${shown.join("｜")}${more}）`;
}

/**
 * v0.4.1 软超时预算：buildStatusLine 各步骤间检查耗时，
 * 超预算（默认 50ms）跳过后续数据源，返回已有结果（fail-open 不阻断消息发送）。
 */
export function buildStatusLine(sources: StatusLineSources, budgetMs = 50): string {
  const start = Date.now();
  const items: RunningItem[] = [];
  items.push(...ledgerRunningItems(sources));
  if (Date.now() - start < budgetMs) {
    items.push(...taskboardRunningItems(sources.taskboardFile));
  }
  let overdueWaitings = 0;
  if (Date.now() - start < budgetMs) {
    // v0.4.15 等拍板段超期提醒（尾部追加，不改原状态行格式）
    overdueWaitings = countOverdueWaiting(sources.taskboardFile);
  }
  const line = formatStatusLine(items);
  return overdueWaitings > 0 ? `${line}（${overdueWaitings} 条等待项超 7 天待复核）` : line;
}

const STATUS_LINE_RE = /^后台任务[：:]/m;

/**
 * 出站消息追加状态行：
 * - 空 / NO_REPLY 跳过
 * - 已有状态行（AI 手写）尊重原文不重复
 * - MEDIA 指令行前插入，保证 MEDIA 指令仍在独立末行
 */
export function appendStatusLine(content: string, line: string): string {
  if (!content || !content.trim()) return content;
  if (/^\s*NO_REPLY\s*$/.test(content)) return content;
  if (STATUS_LINE_RE.test(content)) return content;
  const mediaMatch = content.match(/^MEDIA:.*$/m);
  if (mediaMatch && mediaMatch.index !== undefined) {
    const before = content.slice(0, mediaMatch.index).replace(/\n+$/, "");
    const rest = content.slice(mediaMatch.index);
    return before ? `${before}\n${line}\n\n${rest}` : `${line}\n\n${rest}`;
  }
  return `${content.replace(/\s+$/, "")}\n${line}`;
}

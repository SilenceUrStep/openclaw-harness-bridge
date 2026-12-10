import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { expandHome } from "../core/adapters.js";

/**
 * v0.4.2 before_tool_call 自动登记：harness_run 派发时自动往 taskboard.md
 * 「🤖 自动登记」段写条目，治承诺悬空（AI 派任务自动留痕，不依赖手写）。
 *
 * 生命周期：before_tool_call 预登记(pending) → after_tool_call 绑定 taskId
 *   → 任务终态后由下次登记前的惰性清理(pruneFinished)移除。
 * 全链路 fail-open：登记失败绝不阻断派发主流程。
 */

const AUTO_SECTION = "## 🤖 自动登记";
const PENDING_PREFIX = "pending:";
/** v0.4.15 exec 后台任务条目：绑定 process 会话句柄（[auto:exec:<sessionId>]），不依赖 harness 台账 */
const EXEC_PREFIX = "exec:";
/** exec 会话无台账可查，超期兜底的默认时限（24h） */
export const EXEC_TTL_MS = 24 * 3600_000;
/** 超期核销留痕（先打标、下一轮再移除，避免静默删除） */
const EXPIRE_MARK = "（超期自动核销）";

export interface RegisterDispatchOptions {
  /** 摘要截断长度（默认 30；exec 用 40） */
  snippetLength?: number;
  /** 条目时间戳带 MM-DD 日期（exec 类条目 24h 超期判定需要） */
  withDate?: boolean;
}

export interface PruneOptions {
  /** 当前时间（测试注入） */
  now?: number;
  /** exec 条目超期时限（默认 24h） */
  execTtlMs?: number;
}

/** 条目派发时间戳：默认 HH:MM，withDate 时 MM-DD HH:MM */
function entryStamp(withDate?: boolean): string {
  const d = new Date();
  const hm = d.toTimeString().slice(0, 5);
  if (!withDate) return hm;
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}-${dd} ${hm}`;
}

/** MM-DD( HH:MM) 推断年份：未来超 1 天视为跨年（去年） */
function inferDate(mm: number, dd: number, hh: number, mi: number, now: number): number {
  const year = new Date(now).getFullYear();
  let t = new Date(year, mm - 1, dd, hh, mi, 0, 0).getTime();
  if (t - now > 24 * 3600_000) t = new Date(year - 1, mm - 1, dd, hh, mi, 0, 0).getTime();
  return t;
}

/**
 * v0.4.15 解析自动登记条目的派发时刻（需 MM-DD HH:MM 格式；旧 HH:MM 条目返回 null）。
 * 供 pruneFinished / 状态行 reconcile 判定 exec 条目是否超 24h。
 */
export function parseEntryTime(line: string, now = Date.now()): number | null {
  const m = line.match(/（(\d{1,2})-(\d{1,2}) (\d{1,2}):(\d{2})派发）/);
  if (!m) return null;
  return inferDate(Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4]), now);
}

/**
 * v0.4.15 exec 是否后台执行：显式 background=true，或 yieldMs>0（延迟弃等仍属后台）。
 * 同步 exec（background=false 且无 yieldMs）不登记，避免把前台命令写进 taskboard。
 */
export function shouldRegisterExec(params: Record<string, unknown> | null | undefined): boolean {
  if (!params) return false;
  if (params.background === true) return true;
  const y = typeof params.yieldMs === "number" ? params.yieldMs : Number(params.yieldMs);
  return Number.isFinite(y) && y > 0;
}

function readJsonSessionId(text: unknown): string | null {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
  try {
    return pickSessionId(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

function pickSessionId(value: unknown, depth = 0): string | null {
  if (!value || typeof value !== "object" || depth > 4) return null;
  const o = value as Record<string, unknown>;
  if (typeof o.sessionId === "string" && o.sessionId) return o.sessionId;
  if (o.details) {
    const s = pickSessionId(o.details, depth + 1);
    if (s) return s;
  }
  if (Array.isArray(o.content)) {
    for (const item of o.content) {
      const s = readJsonSessionId((item as { text?: unknown } | null)?.text) ?? pickSessionId(item, depth + 1);
      if (s) return s;
    }
  }
  if (typeof o.content === "string") {
    const s = readJsonSessionId(o.content);
    if (s) return s;
  }
  if (typeof o.text === "string") {
    const s = readJsonSessionId(o.text);
    if (s) return s;
  }
  return null;
}

/**
 * v0.4.15 exec after_tool_call：从结果（宿主包装 {content,details} 或 content JSON）
 * 提取 process 会话句柄 sessionId；取不到返回 null。
 */
export function extractSessionIdFromResult(result: unknown): string | null {
  try {
    return pickSessionId(result);
  } catch {
    return null;
  }
}

/**
 * v0.4.14 修复（audit P0-2）：读失败返回 null 并让调用方放弃本次写入。
 * 旧版读失败返回空串继续覆写 —— 用户手工 taskboard 内容会被一行自动登记永久覆盖。
 * 文件不存在（ENOENT）视为首次创建（返回空串可写）；其他读失败（权限/IO 竞争）返回 null。
 */
function readTaskboard(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return existsSync(file) ? null : ""; // ENOENT 但文件存在 = 竞争窗口，放弃
    return null;
  }
}

/** 读到 null（不可读）时静默放弃写入；返回 null 表示本轮跳过 */
function withTaskboard(file: string, fn: (text: string) => string): boolean {
  const text = readTaskboard(file);
  if (text === null) return false;
  return writeTaskboardAtomic(file, fn(text));
}

function writeTaskboardAtomic(file: string, content: string): boolean {
  try {
    const tmp = `${file}.hbtmp`;
    writeFileSync(tmp, content, "utf8");
    renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

function snippet(s: string, n = 30): string {
  const oneLine = s.replace(/\s+/g, " ").trim();
  return oneLine.length > n ? `${oneLine.slice(0, n)}…` : oneLine || "(无描述)";
}

/**
 * 派发预登记：自动段追加条目，返回条目 key（供 after_tool_call 绑定 taskId）。
 * 条目格式：- [auto:pending:<key>] harness·摘要（HH:MM派发）
 */
export function registerDispatch(
  taskboardFile: string,
  harness: string,
  prompt: string,
  opts: RegisterDispatchOptions = {},
): string | null {
  try {
    const file = expandHome(taskboardFile);
    if (!file) return null;
    const key = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`;
    const time = entryStamp(opts.withDate);
    const entry = `- [auto:${PENDING_PREFIX}${key}] ${harness}·${snippet(prompt, opts.snippetLength ?? 30)}（${time}派发）`;
    const ok = withTaskboard(file, (text) => {
      if (text.includes(AUTO_SECTION)) {
        return text.replace(AUTO_SECTION, `${AUTO_SECTION}\n${entry}`);
      }
      const base = text.trimEnd();
      return (base ? `${base}\n\n` : "") + `${AUTO_SECTION}\n${entry}\n`;
    });
    return ok ? key : null;
  } catch {
    return null; // fail-open
  }
}

/** after_tool_call 成功：pending 条目绑定真实 taskId（未命中不写盘） */
export function bindTaskId(taskboardFile: string, key: string, taskId: string): boolean {
  try {
    const file = expandHome(taskboardFile);
    let changed = false;
    const ok = withTaskboard(file, (text) => {
      const updated = text.replace(`[auto:${PENDING_PREFIX}${key}]`, `[auto:${taskId}]`);
      if (updated === text) return text;
      changed = true;
      return updated;
    });
    return ok && changed;
  } catch {
    return false;
  }
}

/** after_tool_call 失败/无 taskId：移除 pending 条目（派发未成功不留痕） */
export function removeEntry(taskboardFile: string, key: string): boolean {
  try {
    const file = expandHome(taskboardFile);
    let changed = false;
    const ok = withTaskboard(file, (text) => {
      const lines = text.split("\n");
      const out = lines.filter((l) => !l.includes(`[auto:${PENDING_PREFIX}${key}]`));
      if (out.length === lines.length) return text;
      changed = true;
      return out.join("\n");
    });
    return ok && changed;
  } catch {
    return false;
  }
}

/**
 * 惰性清理：移除自动段中已终态任务的条目（taskId 不在 alive 集合即已终态）。
 * pending 条目跳过（由 after_tool_call 负责成败分流）。返回移除条数。
 *
 * v0.4.15 exec 条目：exec 会话不在 harness 台账，不能复用 aliveTaskIds，
 * 改为时间兜底——超 24h 先追加「（超期自动核销）」留痕，下一轮再移除（不静默删除）。
 */
export function pruneFinished(
  taskboardFile: string,
  aliveTaskIds: Set<string>,
  opts: PruneOptions = {},
): number {
  try {
    const file = expandHome(taskboardFile);
    const now = opts.now ?? Date.now();
    const execTtlMs = opts.execTtlMs ?? EXEC_TTL_MS;
    let removed = 0;
    let changed = false;
    const ok = withTaskboard(file, (text) => {
      if (!text.includes(AUTO_SECTION)) return text;
      const lines = text.split("\n");
      const out: string[] = [];
      for (const line of lines) {
        const m = line.match(/^- \[auto:([^\]]+)\]/);
        if (!m) {
          out.push(line);
          continue;
        }
        const id = m[1];
        // pending：派发中，交给 after_tool_call 成败分流
        if (id.startsWith(PENDING_PREFIX)) {
          out.push(line);
          continue;
        }
        // exec 类：时间兜底（24h）；先打核销标记，下一轮移除
        if (id.startsWith(EXEC_PREFIX)) {
          if (line.includes(EXPIRE_MARK)) {
            removed += 1;
            changed = true;
            continue;
          }
          const t = parseEntryTime(line, now);
          if (t !== null && now - t > execTtlMs) {
            out.push(`${line}${EXPIRE_MARK}`);
            changed = true;
            continue;
          }
          out.push(line);
          continue;
        }
        // harness 类：仍存活则保留，终态移除
        if (!aliveTaskIds.has(id)) {
          removed += 1;
          changed = true;
          continue;
        }
        out.push(line);
      }
      return changed ? out.join("\n") : text;
    });
    return ok ? removed : 0;
  } catch {
    return 0;
  }
}

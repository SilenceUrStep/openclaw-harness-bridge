/**
 * core/mailbox.ts — v0.5-comm（P0）消息信箱：ledger 同库 message 表。
 *
 * 蓝本：2026-12-12 agent-comm 三路评估合并终版 + eval-opencode 推荐路径（插件内轻量实现，
 * pull-only 消费，明确不做：注册中心/广播/pub-sub/WebSocket/独立进程/死信队列）。
 *
 * 统一信封（schema 与 design-v2 信封结构对齐）：
 *   msg_id TEXT PK    —— 幂等去重锚点：生产侧多路写（如官方双路结算）INSERT OR IGNORE 只落一条
 *   corr_id TEXT      —— 关联链：官方子代理 = spawn runId（复用台账 retryOf 链语义做任务关联溯源）
 *   from/to_agent     —— 收发双方；to_agent='*' 为开放信封（requester 未知时的兜底，仍单行单投非广播）
 *   type TEXT         —— 首批仅两种：task.result（结果回传）/ task.progress（中途进度）
 *   ts INTEGER        —— 写入时刻毫秒
 *   ttl INTEGER       —— 过期毫秒数（默认 7 天）；清理钩子把超时 queued/delivered 标 expired
 *   status TEXT       —— queued → delivered → acked；expired 为 TTL 终态（dead 预留）
 *   payload TEXT JSON —— 只放引用与摘要（2KB 纪律，与 task_event 同一 truncatePayload）；
 *                        大对象走文件黑板（引用 path+hash 字段），本表不存大文本
 *
 * 投递语义：生产侧 at-least-once（多路写靠 msg_id 幂等收敛为一行）；消费侧 pull-only
 * （mailbox_fetch markRead=true 认领 queued→delivered，不重复投递；ack 显式确认）。
 * 物理清理：expired/acked 行按 eventRetentionDays（默认 30 天）二次清除，挂现有清理钩子。
 *
 * 表结构沿用 ledger 迁移机制：CREATE TABLE IF NOT EXISTS 幂等建表，由 Ledger.init() 执行
 * （旧 ledger.db 打开即自动补表，无需手工迁移）。
 */
import type { SqlDriver } from "./ledger.js";
import { truncatePayload } from "./payload-guard.js";

/** v0.5-comm message 表 DDL（由 Ledger.init() 与 SCHEMA_SQL 一起执行，幂等） */
export const MESSAGE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS message (
  msg_id TEXT PRIMARY KEY,
  corr_id TEXT,
  from_agent TEXT NOT NULL DEFAULT '',
  to_agent TEXT NOT NULL DEFAULT '',
  type TEXT NOT NULL,
  ts INTEGER NOT NULL,
  ttl INTEGER,
  status TEXT NOT NULL DEFAULT 'queued',
  payload TEXT
);
CREATE INDEX IF NOT EXISTS idx_message_to_status ON message(to_agent, status, ts);
CREATE INDEX IF NOT EXISTS idx_message_corr_type ON message(corr_id, type, ts);
CREATE INDEX IF NOT EXISTS idx_message_status_ts ON message(status, ts);
`;

/** 首批消息类型（type 列不设 CHECK 约束，宽松枚举：新类型零迁移扩展） */
export type MessageType = "task.result" | "task.progress";

/** 消息状态机：queued → delivered → acked；expired = TTL 到期（dead 预留，v0.5-comm 不产生） */
export type MessageStatus = "queued" | "delivered" | "acked" | "expired" | "dead";

/** 消息默认 TTL：7 天（mailbox.ttlMs 可覆盖） */
export const DEFAULT_MESSAGE_TTL_MS = 7 * 86400_000;

export interface MessageEnvelope {
  /** 幂等去重锚点（调用方负责稳定性：同一逻辑消息多路写共用同一 msgId） */
  msgId: string;
  /** 关联链（官方子代理 = spawn runId） */
  corrId?: string;
  fromAgent?: string;
  /** 收件人；'*' = 开放信封（收件人未知时的兜底） */
  toAgent?: string;
  type: MessageType | string;
  /** 写入时刻毫秒；缺省 Date.now() */
  ts?: number;
  /** 过期毫秒数；缺省 DEFAULT_MESSAGE_TTL_MS（7 天） */
  ttl?: number;
  /** 只放引用与摘要（2KB 截断守卫），大对象走文件黑板 path+hash */
  payload?: unknown;
}

export interface MessageRecord {
  msgId: string;
  corrId?: string;
  fromAgent: string;
  toAgent: string;
  type: string;
  ts: number;
  ttl?: number;
  status: MessageStatus;
  payload?: unknown;
}

export interface MessageFilter {
  /** 按收件人过滤：to_agent 精确匹配，'*' 开放信封同时命中 */
  agentId?: string;
  corrId?: string;
  type?: string;
  /** 按状态过滤（单值）；缺省：markRead=true 时只投 queued，否则不过滤 */
  status?: string;
  /** true = 认领（返回行 queued→delivered）；默认 false 只读不认领 */
  markRead?: boolean;
  /** 返回条数上限（默认 20，上限 200），ts 正序 FIFO */
  limit?: number;
}

export interface MailboxCleanupOptions {
  /** 无显式 ttl 行的过期判定默认值（默认 7 天） */
  defaultTtlMs?: number;
  /** terminal 行（expired/acked）物理清除保留天数（默认 30，对齐 eventRetentionDays） */
  retentionDays?: number;
}

interface MessageRow {
  msg_id: string;
  corr_id: string | null;
  from_agent: string | null;
  to_agent: string | null;
  type: string;
  ts: number | bigint;
  ttl: number | bigint | null;
  status: string;
  payload: string | null;
}

const MESSAGE_COLS = "msg_id, corr_id, from_agent, to_agent, type, ts, ttl, status, payload";

function rowToRecord(r: MessageRow): MessageRecord {
  let payload: unknown;
  if (r.payload != null) {
    try {
      payload = JSON.parse(r.payload);
    } catch {
      payload = r.payload; // 坏 JSON 保留原文
    }
  }
  return {
    msgId: r.msg_id,
    ...(r.corr_id != null ? { corrId: r.corr_id } : {}),
    fromAgent: r.from_agent ?? "",
    toAgent: r.to_agent ?? "",
    type: r.type,
    ts: Number(r.ts),
    ...(r.ttl != null ? { ttl: Number(r.ttl) } : {}),
    status: r.status as MessageStatus,
    ...(payload !== undefined ? { payload } : {}),
  };
}

/** fetch limit 解析：默认 20、上限 200、非法值回落默认（与 resolveEventLimit 同风格） */
export function resolveMailboxLimit(raw: unknown): number {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 1 ? Math.min(Math.floor(raw), 200) : 20;
}

export class Mailbox {
  constructor(private driver: SqlDriver) {}

  /**
   * 写入消息（INSERT OR IGNORE）：同 msgId 已存在时静默跳过（幂等去重）。
   * 返回是否真正落库（false = 已有同 msgId 行，生产侧多路写收敛）。
   */
  insert(msg: MessageEnvelope): boolean {
    const ts = typeof msg.ts === "number" && Number.isFinite(msg.ts) ? Math.floor(msg.ts) : Date.now();
    const ttl =
      typeof msg.ttl === "number" && Number.isFinite(msg.ttl) && msg.ttl > 0
        ? Math.floor(msg.ttl)
        : DEFAULT_MESSAGE_TTL_MS;
    const payload = msg.payload === undefined ? null : truncatePayload(msg.payload);
    const r = this.driver
      .prepare(
        `INSERT OR IGNORE INTO message (msg_id, corr_id, from_agent, to_agent, type, ts, ttl, status, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
      )
      .run(
        msg.msgId,
        msg.corrId ?? null,
        msg.fromAgent ?? "",
        msg.toAgent ?? "",
        msg.type,
        ts,
        ttl,
        payload,
      );
    return Number((r as { changes?: number | bigint }).changes ?? 0) > 0;
  }

  /**
   * pull-only 消费/查看：
   * - markRead=true：只取 queued 行并认领（→delivered），at-least-once 语义下同 msgId 不会重复入账；
   * - markRead=false（默认）：只读（全部状态可见），status 参数可缩窄。
   * 排序 ts 正序 FIFO（同一 msgId 稳定），limit 默认 20 上限 200。
   */
  fetch(filter: MessageFilter = {}): MessageRecord[] {
    const conds: string[] = [];
    const params: unknown[] = [];
    if (filter.agentId) {
      // '*' 开放信封：收件人未知的兜底行，任何指定 agentId 的拉取都可命中（仍单行单投，非广播）
      conds.push("(to_agent = ? OR to_agent = '*')");
      params.push(filter.agentId);
    }
    if (filter.corrId) {
      conds.push("corr_id = ?");
      params.push(filter.corrId);
    }
    if (filter.type) {
      conds.push("type = ?");
      params.push(filter.type);
    }
    if (filter.status) {
      conds.push("status = ?");
      params.push(filter.status);
    } else if (filter.markRead) {
      conds.push("status = 'queued'");
    }
    const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
    const limit = resolveMailboxLimit(filter.limit);
    const rows = this.driver
      .prepare(
        `SELECT ${MESSAGE_COLS} FROM message ${where} ORDER BY ts ASC, msg_id ASC LIMIT ${limit}`,
      )
      .all(...params) as MessageRow[];
    let records = rows.map(rowToRecord);
    if (filter.markRead) {
      const claimIds = records.filter((m) => m.status === "queued").map((m) => m.msgId);
      if (claimIds.length > 0) {
        const ph = claimIds.map(() => "?").join(", ");
        this.driver
          .prepare(`UPDATE message SET status = 'delivered' WHERE msg_id IN (${ph}) AND status = 'queued'`)
          .run(...claimIds);
        records = records.map((m) => (m.status === "queued" ? { ...m, status: "delivered" as const } : m));
      }
    }
    return records;
  }

  /**
   * 按关联链取每条 corrId 的最新 task.progress 消息（状态行聚合专用，peek 不认领）：
   * 一次查询覆盖全部运行中任务，每 corrId 只回最新一条（防刷屏的查询侧保证）。
   */
  latestProgressByCorr(corrIds: string[]): Map<string, MessageRecord> {
    const out = new Map<string, MessageRecord>();
    const ids = corrIds.filter((x) => typeof x === "string" && x.length > 0);
    if (ids.length === 0) return out;
    const ph = ids.map(() => "?").join(", ");
    const rows = this.driver
      .prepare(
        `SELECT ${MESSAGE_COLS} FROM message
         WHERE type = 'task.progress' AND status IN ('queued', 'delivered', 'acked') AND corr_id IN (${ph})
         ORDER BY ts ASC, msg_id ASC`,
      )
      .all(...ids) as MessageRow[];
    for (const r of rows) {
      const corr = r.corr_id as string;
      out.set(corr, rowToRecord(r)); // ts 正序遍历，后写覆盖 = 最新一条
    }
    return out;
  }

  /** 显式确认消费完成：queued/delivered → acked（acked 行仍可按 status 过滤回看，到期统一清理）。返回确认条数 */
  markAcked(msgIds: string[]): number {
    const ids = msgIds.filter((x) => typeof x === "string" && x.length > 0).slice(0, 200);
    if (ids.length === 0) return 0;
    const ph = ids.map(() => "?").join(", ");
    const r = this.driver
      .prepare(
        `UPDATE message SET status = 'acked' WHERE msg_id IN (${ph}) AND status IN ('queued', 'delivered')`,
      )
      .run(...ids);
    return Number((r as { changes?: number | bigint }).changes ?? 0);
  }

  /**
   * TTL 清理（挂 index.ts 现有 eventRetentionDays 类清理钩子）：
   * ① 超时未终态行（queued/delivered，ts+ttl < now）标 expired（评估口径：TTL 到期不投递即终态）；
   * ② terminal 行（expired/acked）按 retentionDays（默认 30，对齐 eventRetentionDays）物理删除。
   * 返回 { expired, deleted }。
   */
  cleanup(now = Date.now(), opts: MailboxCleanupOptions = {}): { expired: number; deleted: number } {
    const defaultTtl = opts.defaultTtlMs ?? DEFAULT_MESSAGE_TTL_MS;
    const retentionDays = opts.retentionDays ?? 30;
    const exp = this.driver
      .prepare(
        `UPDATE message SET status = 'expired'
         WHERE status IN ('queued', 'delivered') AND (ts + COALESCE(ttl, ?)) < ?`,
      )
      .run(defaultTtl, now);
    const cutoff = now - retentionDays * 86400_000;
    const del = this.driver
      .prepare(`DELETE FROM message WHERE status IN ('expired', 'acked') AND ts < ?`)
      .run(cutoff);
    return {
      expired: Number((exp as { changes?: number | bigint }).changes ?? 0),
      deleted: Number((del as { changes?: number | bigint }).changes ?? 0),
    };
  }
}

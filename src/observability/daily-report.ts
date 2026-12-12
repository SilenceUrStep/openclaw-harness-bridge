import { spawnAlert } from "../core/alert-spawn.js";
import type { BridgeConfig } from "../core/adapters.js";
import { openDriverSync, type SqlDriver } from "../core/ledger.js";
import { existsSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * v0.4.6 台账日报：每天固定时间（Asia/Shanghai，默认 21 点）聚合昨日任务数据，
 * 经 notifyCommand 推送微信友好的一段报告文本。
 * - 聚合项：任务总数 / 成功数 / 失败数（failed+timeout+lost）/ 成功率 / token 合计 /
 *   平均耗时 / 最长耗时 / 失败任务明细（最多 5 条）。
 * - 「今日未发过」状态存内存 Map（日期→已发），发过跳过；进程重启最多重发一次。
 * - 全链路 fail-open：打开台账失败 / 推送失败都静默吞掉，下一分钟重试，绝不阻断主流程。
 */

const TZ = "Asia/Shanghai";

/** 上海时区（固定 UTC+8 无夏令时）当前日期与小时 */
export function shanghaiNow(d: Date = new Date()): { date: string; hour: number } {
  const s = d.toLocaleString("sv-SE", {
    timeZone: TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  return { date: s.slice(0, 10), hour: Number(s.slice(11, 13)) };
}

/** 解析目标日期（YYYY-MM-DD）：缺省昨日；兼容 MM-DD（补当前上海年份） */
function resolveTargetDate(date?: string): string {
  if (!date) return shanghaiNow(new Date(Date.now() - 86400_000)).date;
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
  if (/^\d{2}-\d{2}$/.test(date)) return `${shanghaiNow().date.slice(0, 5)}${date}`;
  return date;
}

/** 上海某一天 [00:00, 24:00) 对应的 UTC ISO 窗口（半开区间，台账时间为 ISO UTC 串可直接字典序比较） */
function shanghaiDayWindow(date: string): { since: string; until: string } {
  const startMs = Date.parse(`${date}T00:00:00+08:00`);
  return { since: new Date(startMs).toISOString(), until: new Date(startMs + 86400_000).toISOString() };
}

/** 耗时格式化（对齐 statusline 的 m/h 风格；均值保留一位小数，缺失显示 —） */
function formatDuration(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  const s = ms / 1000;
  if (s < 60) return `${Math.round(s)}s`;
  const m = s / 60;
  if (m < 60) return `${m < 10 ? m.toFixed(1) : Math.round(m)}m`;
  return `${Math.floor(m / 60)}h${Math.round(m % 60)}m`;
}

function formatInt(n: number): string {
  return n.toLocaleString("en-US");
}

interface DailyStatsRow {
  total?: number | bigint;
  successCount?: number | bigint | null;
  failedCount?: number | bigint | null;
  tokens?: number | bigint | null;
  costTotal?: number | bigint | null;
  avgDuration?: number | null;
  maxDuration?: number | null;
}

interface FailedRow {
  id?: unknown;
  harness?: unknown;
  status?: unknown;
  duration_ms?: unknown;
}

const WINDOW_COND = "COALESCE(time_created, time_started) >= ? AND COALESCE(time_created, time_started) < ?";
// __system__（hb_watchdog/hb_doctor/hb_selfcheck/hb_checkpoint）为常驻事件流合成父行，非真实任务，统计剔除
const SYSTEM_EXCLUDE = " AND harness != '__system__'";

/**
 * 聚合台账（task 表）昨日（或指定日期，上海时区）数据，返回微信友好的报告文本。
 * 台账打开失败时抛错（由 registerDailyReport 的 fail-open 兜底），无任务返回简短文本。
 */
export function buildDailyReport(ledgerDbPath: string, date?: string): string {
  const target = resolveTargetDate(date);
  const { since, until } = shanghaiDayWindow(target);
  const db: SqlDriver = openDriverSync(ledgerDbPath);
  const title = `📊 harness 台账日报 ${resolveTargetDate(date).slice(5)}`;
  try {
    db.exec("PRAGMA busy_timeout=5000");
    // 台账从未初始化（task 表不存在）视同无任务
    const hasTable = db
      .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'task'")
      .get() as { n?: number | bigint };
    if (Number(hasTable?.n ?? 0) === 0) {
      return date ? `${title}\n${target} 无任务` : `${title}\n昨日无任务`;
    }
    const stats = db
      .prepare(
        `SELECT COUNT(*) AS total,
           SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS successCount,
           SUM(CASE WHEN status IN ('failed', 'timeout', 'lost') THEN 1 ELSE 0 END) AS failedCount,
           SUM(COALESCE(tokens_input, 0) + COALESCE(tokens_output, 0) + COALESCE(tokens_cache_read, 0)) AS tokens,
           SUM(COALESCE(cost_total, cost, 0)) AS costTotal,
           AVG(duration_ms) AS avgDuration,
           MAX(duration_ms) AS maxDuration
         FROM task WHERE ${WINDOW_COND}${SYSTEM_EXCLUDE}`,
      )
      .get(since, until) as DailyStatsRow | undefined;
    const total = Number(stats?.total ?? 0);
    if (total === 0) return date ? `${title}\n${target} 无任务` : `${title}\n昨日无任务`;

    const success = Number(stats?.successCount ?? 0);
    const failed = Number(stats?.failedCount ?? 0);
    const tokens = Number(stats?.tokens ?? 0);
    const costTotal = Number(stats?.costTotal ?? 0);
    const rate = `${Math.round((success / total) * 100)}%`;
    const lines = [
      title,
      `任务：${total} 个｜成功 ${success}｜失败 ${failed}｜成功率 ${rate}`,
      `Token 消耗：${formatInt(tokens)}`,
      // v0.4.8 补成本行：仅在有成本样本时展示（避免 0 污染旧台账可读性）
      ...(costTotal > 0 ? [`成本：$${costTotal.toFixed(4)}`] : []),
      // AVG/MAX 无耗时样本时为 null，Number(null)=0 会误显示 0ms，需先判空
      `耗时：平均 ${formatDuration(stats?.avgDuration == null ? undefined : Number(stats.avgDuration))}｜最长 ${formatDuration(stats?.maxDuration == null ? undefined : Number(stats.maxDuration))}`,
    ];
    if (failed > 0) {
      const rows = db
        .prepare(
          `SELECT id, harness, status, duration_ms FROM task
           WHERE status IN ('failed', 'timeout', 'lost') AND ${WINDOW_COND}${SYSTEM_EXCLUDE}
           ORDER BY COALESCE(time_created, time_started) DESC LIMIT 5`,
        )
        .all(since, until) as FailedRow[];
      if (rows.length > 0) {
        lines.push("失败明细：");
        for (const r of rows) {
          const dur = r.duration_ms == null ? undefined : Number(r.duration_ms);
          lines.push(`- ${String(r.id)}｜${String(r.harness)}｜${String(r.status)}｜${formatDuration(dur)}`);
        }
      }
    }
    // v0.5-phase1（RFC T1.5）双源合并输出：主统计已天然合并两源（同一 task 表），
    // 这里补一条来源拆分行（仅当日存在官方子代理/exec 任务时展示，纯插件日不添噪）。
    // 官方行 token 目前只有 outputTokens（usage 流仅透出 output），input/cache 合计里天然缺省。
    const srcRows = db
      .prepare(
        `SELECT COALESCE(source, 'harness-bridge') AS src, COUNT(*) AS n,
           SUM(COALESCE(tokens_input, 0) + COALESCE(tokens_output, 0) + COALESCE(tokens_cache_read, 0)) AS tokens
         FROM task WHERE ${WINDOW_COND}${SYSTEM_EXCLUDE} GROUP BY src ORDER BY n DESC`,
      )
      .all(since, until) as Array<{ src?: unknown; n?: unknown; tokens?: unknown }>;
    const SRC_LABELS: Record<string, string> = {
      "official-subagent": "官方子代理",
      "harness-bridge": "插件任务",
      exec: "exec 后台",
    };
    const srcParts = srcRows
      .filter((r) => String(r.src) !== "harness-bridge")
      .map((r) => `${SRC_LABELS[String(r.src)] ?? String(r.src)} ${Number(r.n ?? 0)}（token ${formatInt(Number(r.tokens ?? 0))}）`);
    if (srcParts.length > 0) {
      const bridge = srcRows.find((r) => String(r.src) === "harness-bridge");
      if (bridge) {
        srcParts.push(
          `插件任务 ${Number(bridge.n ?? 0)}（token ${formatInt(Number(bridge.tokens ?? 0))}）`,
        );
      }
      lines.push(`来源：${srcParts.join("｜")}`);
    }
    return lines.join("\n");
  } finally {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
}

export interface DailyReportOptions {
  cfg: BridgeConfig;
  ledgerDbPath: string;
  notifyCommand?: string;
}

/** 「今日未发过」状态（日期→已发），进程内存态 + v0.4.14 持久化落盘（重启加载，防重启后重发旧日期报告） */
const sentDates = new Map<string, boolean>();
/**
 * v0.4.14（audit F20/⑥-3 + 测试隔离）：sent 文件路径跟随 HB_SENT_FILE env 优先，
 * 默认 homedir/.openclaw/harness-bridge/（与 dataDir 解耦的老口径保留；自定义 dataDir
 * 的完整收口留 v0.5 一并做，避免本轮动 register 签名）。测试经 env 指向临时目录隔离。
 */
function sentFilePath(): string {
  return process.env.HB_SENT_FILE?.trim() || join(homedir(), ".openclaw", "harness-bridge", "daily-report-sent.json");
}

function loadSentDates(): void {
  try {
    const file = sentFilePath();
    if (!existsSync(file)) return;
    const obj = JSON.parse(readFileSync(file, "utf8")) as Record<string, boolean>;
    for (const [k, v] of Object.entries(obj)) sentDates.set(k, Boolean(v));
  } catch {
    // fail-open：读不了就当没发过
  }
}

function saveSentDates(): void {
  try {
    const file = sentFilePath();
    const obj: Record<string, boolean> = {};
    for (const [k, v] of sentDates) obj[k] = v;
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(obj));
    renameSync(tmp, file);
  } catch {
    // fail-open：写不进不影响发送
  }
}

// 模块加载即读盘（register 前恢复状态）
loadSentDates();

/**
 * 注册台账日报定时器：每分钟检查上海时间到达 cfg.dailyReport.hour（默认 21）点
 * 且今日未发过 → buildDailyReport → 经 notifyCommand 推送（HB_NOTIFY 环境变量注入，同 watchdog 通道）。
 * 未配置 notifyCommand 时不发送。timer.unref()，全链路 fail-open。
 * v0.4.11 返回 timer 供 register 防重入清理（重载时先 clearInterval 旧实例，防多实例并行）。
 */
export function registerDailyReport(opts: DailyReportOptions): NodeJS.Timeout {
  // v0.4.14：register 时重读 sent 状态（env 隔离的测试/多实例下保证以当前 HB_SENT_FILE 为准，幂等）
  sentDates.clear();
  loadSentDates();
  const hour = opts.cfg.dailyReport?.hour ?? 21;
  const tick = (): void => {
    try {
      const now = shanghaiNow();
      if (now.hour < hour) return; // 未到推送时刻
      // v0.5-comm: 每次 tick 前重读持久化标记——12-12 日报四连发事故根因：长跑 official run
      // retain 多代插件实例，每代 register 各建定时器且内存 sentDates 互不可见，21:00 齐鸣。
      // 以文件为唯一真源做跨实例/跨进程去重（读盘 fail-open 保持原语义）。
      loadSentDates();
      if (sentDates.has(now.date)) return; // 今日已发过（含其他实例/进程已发的）
      const cmd = opts.notifyCommand;
      if (!cmd) return; // 未配置推送通道，跳过（不标记已发）
      const report = buildDailyReport(opts.ledgerDbPath);
      // v0.5-comm: claim-then-send——先落标记再发送，宁可极端情况漏发（可经 harness_status
      // 补看）不可重复轰炸；同时关闭 spawn 与 set 之间的并发窗口
      sentDates.set(now.date, true);
      // 只留最近 7 天标记，防长驻进程缓慢膨胀
      if (sentDates.size > 7) {
        const oldest = sentDates.keys().next().value;
        if (oldest) sentDates.delete(oldest);
      }
      saveSentDates();
      // v0.4.7 补 HB_ALERT 类型标记：通知脚本按 daily_report 分支直接渲染报告原文，
      // 不再因缺类型掉进 task_failed 分支被误报成「任务失败」
      // v0.4.14：统一 spawnAlert（治 P0-4）
      spawnAlert(cmd, {
        alert: "daily_report",
        env: {
          HB_ALERT: "daily_report",
          HB_NOTIFY: report,
          HB_REPORT_DATE: now.date,
        },
      });
    } catch {
      // fail-open：日报失败静默，下一分钟重试
    }
  };
  tick();
  const timer = setInterval(tick, 60_000);
  timer.unref?.();
  return timer;
}

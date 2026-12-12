import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { buildDailyReport } from "../../src/observability/daily-report.js";
import { Ledger, type TaskRecord } from "../../src/core/ledger.js";

const spawnMock = vi.fn();
vi.mock("node:child_process", () => ({
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function tmpLedger(): Ledger {
  const dir = mkdtempSync(path.join(tmpdir(), "hb-daily-"));
  dirs.push(dir);
  return new Ledger(path.join(dir, "ledger.db"));
}

/** 造任务：显式 createdAt（time_created，ISO UTC）决定归属日期（上海时区窗口） */
function rec(
  partial: Partial<TaskRecord> & { id: string; harness: string; status: TaskRecord["status"]; createdAt: string },
): TaskRecord {
  return { transport: "cli", ...partial };
}

describe("buildDailyReport（v0.4.6 台账日报）", () => {
  it("全成功：总数/成功率/token 合计/平均与最长耗时，无失败明细段", () => {
    const l = tmpLedger();
    l.append(rec({ id: "s1", harness: "opencode", status: "success", createdAt: "2026-10-26T01:00:00.000Z", tokensInput: 100, tokensOutput: 50, tokensCacheRead: 10, durationMs: 60_000 }));
    l.append(rec({ id: "s2", harness: "codex", status: "success", createdAt: "2026-10-26T05:00:00.000Z", tokensInput: 200, tokensOutput: 100, tokensCacheRead: 40, durationMs: 120_000 }));
    l.append(rec({ id: "s3", harness: "opencode", status: "success", createdAt: "2026-10-26T07:30:00.000Z", tokensInput: 1000, durationMs: 180_000 }));
    const report = buildDailyReport(l.dbPath, "2026-10-26");
    expect(report.startsWith("📊 harness 台账日报 10-26")).toBe(true);
    expect(report).toContain("任务：3 个｜成功 3｜失败 0｜成功率 100%");
    expect(report).toContain("Token 消耗：1,500"); // 160+340+1000
    expect(report).toContain("平均 2.0m｜最长 3.0m"); // (60+120+180)/3 / 180
    expect(report).not.toContain("失败明细");
  });

  it("含失败：失败数/成功率/失败明细（含上海时区窗口边界取舍）", () => {
    const l = tmpLedger();
    l.append(rec({ id: "s1", harness: "opencode", status: "success", createdAt: "2026-10-26T01:00:00.000Z", tokensInput: 10, tokensOutput: 10, tokensCacheRead: 10, durationMs: 30_000 }));
    // 边界：上海 10-26 00:00 整（UTC 前一日 16:00）计入
    l.append(rec({ id: "b3", harness: "opencode", status: "success", createdAt: "2026-10-25T16:00:00.000Z", tokensInput: 60, durationMs: 60_000 }));
    // cancelled 不计入失败
    l.append(rec({ id: "c1", harness: "opencode", status: "cancelled", createdAt: "2026-10-26T05:00:00.000Z", durationMs: 45_000 }));
    l.append(rec({ id: "f1", harness: "opencode", status: "failed", createdAt: "2026-10-26T01:30:00.000Z", durationMs: 60_000 }));
    l.append(rec({ id: "f2", harness: "codex", status: "failed", createdAt: "2026-10-26T02:00:00.000Z", durationMs: 120_000 }));
    l.append(rec({ id: "t1", harness: "codex", status: "timeout", createdAt: "2026-10-26T03:00:00.000Z", durationMs: 300_000 }));
    l.append(rec({ id: "l1", harness: "codex", status: "lost", createdAt: "2026-10-26T04:00:00.000Z" }));
    // 窗口外：上海 10-27 00:00 整 / 上海 10-25 23:59:59，均不计入
    l.append(rec({ id: "x1", harness: "opencode", status: "success", createdAt: "2026-10-26T16:00:00.000Z" }));
    l.append(rec({ id: "x2", harness: "opencode", status: "failed", createdAt: "2026-10-25T15:59:59.000Z" }));
    const report = buildDailyReport(l.dbPath, "2026-10-26");
    expect(report).toContain("任务：7 个｜成功 2｜失败 4｜成功率 29%");
    expect(report).toContain("Token 消耗：90"); // 30+60
    expect(report).toContain("失败明细：");
    // 按时间倒序，l1 无耗时显示 —
    expect(report).toContain("- l1｜codex｜lost｜—");
    expect(report).toContain("- t1｜codex｜timeout｜5.0m");
    expect(report).toContain("- f2｜codex｜failed｜2.0m");
    expect(report).toContain("- f1｜opencode｜failed｜1.0m");
    expect(report).not.toContain("x1");
    expect(report).not.toContain("x2");
    // 纯插件日不出现来源拆分行（不添噪）
    expect(report).not.toContain("来源：");
  });

  // v0.5-phase1（RFC T1.5）：官方任务并入日报，双源合并 + 来源拆分行
  it("官方子代理任务并入主统计并出现来源拆分行；纯官方日只列官方", () => {
    const l = tmpLedger();
    // 官方行：usage 流只透出 outputTokens，input/cache 缺省
    l.append(rec({ id: "official:o1", harness: "official", source: "official-subagent", status: "success", createdAt: "2026-10-26T02:00:00.000Z", tokensOutput: 1200, durationMs: 90_000 }));
    l.append(rec({ id: "official:o2", harness: "official", source: "official-subagent", status: "failed", createdAt: "2026-10-26T03:00:00.000Z", tokensOutput: 300, durationMs: 30_000 }));
    // 插件行
    l.append(rec({ id: "p1", harness: "opencode", source: "harness-bridge", status: "success", createdAt: "2026-10-26T04:00:00.000Z", tokensInput: 100, tokensOutput: 50, tokensCacheRead: 10, durationMs: 60_000 }));
    const report = buildDailyReport(l.dbPath, "2026-10-26");
    // 主统计双源合并：3 个任务，token = 1200+300+160
    expect(report).toContain("任务：3 个｜成功 2｜失败 1｜成功率 67%");
    expect(report).toContain("Token 消耗：1,660");
    expect(report).toContain("来源：官方子代理 2（token 1,500）｜插件任务 1（token 160）");
    // 失败明细带官方行（harness 列显示 official）
    expect(report).toContain("- official:o2｜official｜failed｜30s");
  });

  it("纯官方日来源行只列官方子代理", () => {
    const l = tmpLedger();
    l.append(rec({ id: "official:e1", harness: "official", source: "official-subagent", status: "success", createdAt: "2026-10-26T02:00:00.000Z", tokensOutput: 800, durationMs: 45_000 }));
    const report = buildDailyReport(l.dbPath, "2026-10-26");
    expect(report).toContain("任务：1 个｜成功 1｜失败 0｜成功率 100%");
    expect(report).toContain("来源：官方子代理 1（token 800）");
    expect(report).not.toContain("插件任务");
  });

  it("失败明细最多 5 条；MM-DD 简写自动补当前上海年份", () => {
    const l = tmpLedger();
    const year = new Date().toLocaleString("sv-SE", { timeZone: "Asia/Shanghai", year: "numeric" });
    const base = Date.parse(`${year}-10-26T01:00:00+08:00`);
    for (let i = 0; i < 6; i++) {
      l.append(rec({ id: `ft${i}`, harness: "opencode", status: "failed", createdAt: new Date(base + i * 60_000).toISOString(), durationMs: 1000 }));
    }
    const report = buildDailyReport(l.dbPath, "10-26");
    expect(report.startsWith("📊 harness 台账日报 10-26")).toBe(true);
    expect(report).toContain("任务：6 个｜成功 0｜失败 6｜成功率 0%");
    expect(report.split("\n").filter((x) => x.startsWith("- "))).toHaveLength(5);
  });

  it("空库：返回简短无任务文本", () => {
    const l = tmpLedger();
    const report = buildDailyReport(l.dbPath, "2026-10-26");
    expect(report.startsWith("📊 harness 台账日报 10-26")).toBe(true);
    expect(report).toContain("无任务");
  });

  it("v0.4.8 成本行：窗口内 cost_total（缺省回落 cost）合计，窗口外不计", () => {
    const l = tmpLedger();
    l.append(rec({ id: "m1", harness: "opencode", status: "success", createdAt: "2026-10-26T01:00:00.000Z", costTotal: 0.0123, durationMs: 60_000 }));
    l.append(rec({ id: "m2", harness: "codex", status: "failed", createdAt: "2026-10-26T02:00:00.000Z", cost: 0.004, durationMs: 60_000 }));
    l.append(rec({ id: "m0", harness: "opencode", status: "success", createdAt: "2026-10-26T03:00:00.000Z", durationMs: 60_000 }));
    l.append(rec({ id: "mx", harness: "codex", status: "success", createdAt: "2026-10-25T12:00:00.000Z", costTotal: 9.99 }));
    const report = buildDailyReport(l.dbPath, "2026-10-26");
    expect(report).toContain("成本：$0.0163"); // 0.0123 + 0.004
    expect(report).not.toContain("9.99"); // 窗口外成本不计
  });

  it("v0.4.8 跨日过滤：库里有历史任务但昨日窗口为空 → 昨日无任务（绝不累计全库）", () => {
    const l = tmpLedger();
    l.append(rec({ id: "old1", harness: "opencode", status: "failed", createdAt: "2026-10-20T01:00:00.000Z", durationMs: 60_000 }));
    l.append(rec({ id: "old2", harness: "codex", status: "success", createdAt: "2026-10-27T01:00:00.000Z", durationMs: 60_000 }));
    const report = buildDailyReport(l.dbPath, "2026-10-26");
    expect(report.startsWith("📊 harness 台账日报 10-26")).toBe(true);
    expect(report).toContain("2026-10-26 无任务");
    expect(report).not.toContain("old1");
    expect(report).not.toContain("old2");
  });

  it("缺省日期：聚合上海昨日数据", () => {
    const l = tmpLedger();
    const yest = new Date(Date.now() - 86400_000).toLocaleString("sv-SE", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    l.append(rec({ id: "y1", harness: "opencode", status: "success", createdAt: new Date(Date.parse(`${yest}T12:00:00+08:00`)).toISOString() }));
    const report = buildDailyReport(l.dbPath);
    expect(report).toContain(`台账日报 ${yest.slice(5)}`);
    expect(report).toContain("任务：1 个｜成功 1｜失败 0｜成功率 100%");
  });
});

describe("registerDailyReport 推送类型标记（v0.4.7）", () => {
  beforeEach(() => {
    spawnMock.mockReset();
    spawnMock.mockReturnValue({ unref: () => {} });
    // v0.4.14：sent 状态文件隔离到临时目录（防真实 SENT_FILE 预置当日标记导致 spawn 0 次）
    process.env.HB_SENT_FILE = path.join(tmpdir(), `hb-daily-sent-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  });
  afterEach(() => {
    try { rmSync(process.env.HB_SENT_FILE, { force: true }); } catch { /* 隔离文件清理失败不影响 */ }
    delete process.env.HB_SENT_FILE;
  });

  it("推送时 env 带 HB_ALERT=daily_report，不再掉进 task_failed 分支", async () => {
    const { registerDailyReport } = await import("../../src/observability/daily-report.js");
    const dir = mkdtempSync(path.join(tmpdir(), "hb-daily-push-"));
    dirs.push(dir);
    const l = new Ledger(path.join(dir, "ledger.db"));
    const now = new Date().toLocaleString("sv-SE", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const today = now.slice(0, 10);
    const curHour = Number(now.slice(11, 13));
    // 今日已过整点即可触发（tick 立即执行一次）：把 hour 设为当前小时
    l.append(rec({ id: "p1", harness: "opencode", status: "success", createdAt: new Date(Date.now() - 86400_000).toISOString() }));
    await l.close();
    registerDailyReport({
      cfg: { dailyReport: { hour: curHour } },
      ledgerDbPath: path.join(dir, "ledger.db"),
      notifyCommand: "echo sent",
    });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const opts = spawnMock.mock.calls[0][2] as { env: Record<string, string> };
    expect(opts.env.HB_ALERT).toBe("daily_report");
    expect(opts.env.HB_REPORT_DATE).toBe(today);
    expect(opts.env.HB_NOTIFY).toContain("台账日报");
    expect(opts.env.HB_NOTIFY).toContain("任务：1 个｜成功 1｜失败 0｜成功率 100%");
  });

  it("v0.5-comm claim-then-send：spawn 时持久化标记已先落盘（防多实例并发窗口）", async () => {
    const { registerDailyReport } = await import("../../src/observability/daily-report.js");
    const dir = mkdtempSync(path.join(tmpdir(), "hb-daily-claim-"));
    dirs.push(dir);
    const l = new Ledger(path.join(dir, "ledger.db"));
    const now = new Date().toLocaleString("sv-SE", {
      timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    });
    const today = now.slice(0, 10);
    const curHour = Number(now.slice(11, 13));
    l.append(rec({ id: "p1", harness: "opencode", status: "success", createdAt: new Date(Date.now() - 86400_000).toISOString() }));
    await l.close();
    let markerAtSpawn = false;
    spawnMock.mockImplementation((_cmd: unknown, opts: { env: Record<string, string> }) => {
      // spawn 瞬间读 sent 文件：claim 必须已先落盘（旧实现 set 在 spawn 之后，此处为 false）
      markerAtSpawn = JSON.parse(readFileSync(process.env.HB_SENT_FILE!, "utf8"))[today] === true;
      return { unref: () => {} };
    });
    registerDailyReport({
      cfg: { dailyReport: { hour: curHour } },
      ledgerDbPath: path.join(dir, "ledger.db"),
      notifyCommand: "echo sent",
    });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(markerAtSpawn).toBe(true);
  });

  it("v0.5-comm 跨实例去重：新代际实例 register 时从文件读回当日标记不重发（12-12 四连发回归）", async () => {
    // 实例 A：发送一次（标记落盘）
    const { registerDailyReport } = await import("../../src/observability/daily-report.js");
    const dir = mkdtempSync(path.join(tmpdir(), "hb-daily-xinst-"));
    dirs.push(dir);
    const l = new Ledger(path.join(dir, "ledger.db"));
    const now = new Date().toLocaleString("sv-SE", {
      timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
    });
    const curHour = Number(now.slice(11, 13));
    l.append(rec({ id: "p1", harness: "opencode", status: "success", createdAt: new Date(Date.now() - 86400_000).toISOString() }));
    await l.close();
    registerDailyReport({
      cfg: { dailyReport: { hour: curHour } },
      ledgerDbPath: path.join(dir, "ledger.db"),
      notifyCommand: "echo sent",
    });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    // 实例 B：重置模块缓存拿全新模块实例（内存 sentDates 为空——模拟长跑 run retain 的
    // 旧代际在标记落盘前创建的场景），sent 文件已有当日标记 → register 读回 → 不重发
    vi.resetModules();
    const { registerDailyReport: registerB } = await import("../../src/observability/daily-report.js");
    spawnMock.mockClear();
    registerB({
      cfg: { dailyReport: { hour: curHour } },
      ledgerDbPath: path.join(dir, "ledger.db"),
      notifyCommand: "echo sent",
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });
});

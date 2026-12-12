import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Ledger, openDriverSync } from "../../src/core/ledger.js";
import { DEFAULT_MESSAGE_TTL_MS, Mailbox, resolveMailboxLimit } from "../../src/core/mailbox.js";

const dirs: string[] = [];
const ledgers: Ledger[] = [];

function tmpLedger(): Ledger {
  const dir = mkdtempSync(path.join(tmpdir(), "hb-mailbox-"));
  dirs.push(dir);
  const l = new Ledger(path.join(dir, "ledger.db"));
  ledgers.push(l);
  return l;
}

function env(): { ledger: Ledger; mb: Mailbox } {
  const ledger = tmpLedger();
  return { ledger, mb: ledger.mailbox() };
}

afterAll(() => {
  for (const l of ledgers) l.close();
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function envelope(partial: { msgId: string; type?: string; toAgent?: string; corrId?: string; ts?: number; payload?: unknown }) {
  return {
    type: "task.result",
    fromAgent: "official:sk:abc",
    toAgent: "*",
    ...partial,
  };
}

describe("Mailbox (v0.5-comm message 表)", () => {
  it("insert/fetch 往返：payload JSON 可解析，信封字段齐备", () => {
    const { mb } = env();
    mb.insert(
      envelope({
        msgId: "m:t1:result",
        toAgent: "sess-main",
        corrId: "run-1",
        ts: 1000,
        payload: { taskId: "official:run-1", status: "success", summary: "完成" },
      }),
    );
    const msgs = mb.fetch({ agentId: "sess-main" });
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      msgId: "m:t1:result",
      corrId: "run-1",
      fromAgent: "official:sk:abc",
      toAgent: "sess-main",
      type: "task.result",
      ts: 1000,
      status: "queued",
    });
    expect(msgs[0].ttl).toBe(DEFAULT_MESSAGE_TTL_MS);
    expect(msgs[0].payload).toEqual({ taskId: "official:run-1", status: "success", summary: "完成" });
  });

  it("msgId 幂等去重：同 msgId 多路写只落一条（insert 第二次返回 false）", () => {
    const { mb } = env();
    expect(mb.insert(envelope({ msgId: "m:dup", ts: 1, payload: { v: 1 } }))).toBe(true);
    expect(mb.insert(envelope({ msgId: "m:dup", ts: 2, payload: { v: 2 } }))).toBe(false);
    const msgs = mb.fetch({});
    expect(msgs).toHaveLength(1);
    expect(msgs[0].ts).toBe(1); // 先写优先：幂等去重不覆盖
  });

  it("fetch 过滤：agentId 精确 + '*' 开放信封兜底；corrId/type/status 组合", () => {
    const { mb } = env();
    mb.insert(envelope({ msgId: "m:1", toAgent: "sess-a", corrId: "run-1", type: "task.result", ts: 1 }));
    mb.insert(envelope({ msgId: "m:2", toAgent: "sess-b", corrId: "run-2", type: "task.progress", ts: 2 }));
    mb.insert(envelope({ msgId: "m:3", toAgent: "*", corrId: "run-3", type: "task.result", ts: 3 }));
    // agentId 精确 + 开放信封兜底
    expect(mb.fetch({ agentId: "sess-a" }).map((m) => m.msgId)).toEqual(["m:1", "m:3"]);
    expect(mb.fetch({ agentId: "sess-b" }).map((m) => m.msgId)).toEqual(["m:2", "m:3"]);
    // corrId + type 组合
    expect(mb.fetch({ corrId: "run-1" }).map((m) => m.msgId)).toEqual(["m:1"]);
    expect(mb.fetch({ type: "task.progress" }).map((m) => m.msgId)).toEqual(["m:2"]);
    // status 过滤
    expect(mb.fetch({ status: "acked" })).toHaveLength(0);
  });

  it("markRead 认领：queued→delivered 不重复投递；peek 可回看；ack 后仍可按 status 过滤", () => {
    const { mb } = env();
    mb.insert(envelope({ msgId: "m:claim", ts: 1 }));
    // 认领：返回行已置 delivered
    const claimed = mb.fetch({ agentId: "sess-a", markRead: true });
    expect(claimed).toHaveLength(1);
    expect(claimed[0].status).toBe("delivered");
    // 再次认领：无新消息（不重复投递）
    expect(mb.fetch({ agentId: "sess-a", markRead: true })).toHaveLength(0);
    // peek（不过滤状态）可回看 delivered 行
    expect(mb.fetch({ agentId: "sess-a" })[0].status).toBe("delivered");
    // 显式确认消费
    expect(mb.markAcked(["m:claim"])).toBe(1);
    expect(mb.fetch({ status: "acked" }).map((m) => m.msgId)).toEqual(["m:claim"]);
    // queued 行 ack 与重复 ack 计数
    mb.insert(envelope({ msgId: "m:ack2", ts: 2 }));
    expect(mb.markAcked(["m:ack2", "m:ack2", "m:missing"])).toBe(1);
  });

  it("FIFO：ts 正序返回，limit 截断保留最早", () => {
    const { mb } = env();
    for (let i = 0; i < 5; i += 1) mb.insert(envelope({ msgId: `m:f${i}`, ts: 100 - i }));
    const msgs = mb.fetch({ limit: 3 });
    expect(msgs.map((m) => m.msgId)).toEqual(["m:f4", "m:f3", "m:f2"]);
  });

  it("latestProgressByCorr：每 corrId 只取最新一条，task.result 与 expired 不可见", () => {
    const { mb } = env();
    const now = 10 * 86400_000;
    mb.insert({ msgId: "p1", type: "task.progress", corrId: "run-1", toAgent: "*", ts: now - 40, payload: { phase: "started" } });
    mb.insert({ msgId: "p2", type: "task.progress", corrId: "run-1", toAgent: "*", ts: now - 30, payload: { phase: "finishing" } });
    mb.insert({ msgId: "p3", type: "task.progress", corrId: "run-2", toAgent: "*", ts: now - 20, payload: { phase: "started" } });
    mb.insert({ msgId: "p4", type: "task.result", corrId: "run-1", toAgent: "*", ts: now - 10, payload: { outcome: "ok" } });
    mb.insert({ msgId: "p5", type: "task.progress", corrId: "run-3", toAgent: "*", ts: now - 5, payload: { phase: "started" } });
    // p6 用短 TTL 经 cleanup 走到 expired：聚合不可见
    mb.insert({ msgId: "p6", type: "task.progress", corrId: "run-4", toAgent: "*", ts: now - 2, payload: { phase: "started" }, ttl: 1 });
    mb.cleanup(now, { defaultTtlMs: 7 * 86400_000 });
    const map = mb.latestProgressByCorr(["run-1", "run-2", "run-3", "run-4"]);
    expect(map.size).toBe(3); // run-4 已 expired 不计入
    expect(map.get("run-1")?.msgId).toBe("p2");
    expect((map.get("run-1")?.payload as { phase?: string }).phase).toBe("finishing");
    expect(map.get("run-2")?.msgId).toBe("p3");
    expect(map.get("run-3")?.msgId).toBe("p5");
    // task.result 不进 progress 聚合（run-1 只回 p2 不回 p4）
    expect(map.get("run-1")?.type).toBe("task.progress");
  });

  it("cleanup：超 TTL queued/delivered 标 expired；expired/acked 超 retentionDays 物理删除", () => {
    const { mb } = env();
    const now = 10 * 86400_000;
    // 未超 TTL（6 天前写入，默认 7 天）
    mb.insert(envelope({ msgId: "m:fresh", ts: now - 6 * 86400_000 }));
    // 超 TTL（8 天前 queued）
    mb.insert(envelope({ msgId: "m:stale", ts: now - 8 * 86400_000 }));
    // 超 TTL 但已 acked（healthy 终态不标 expired）
    mb.insert(envelope({ msgId: "m:acked-old", ts: now - 8 * 86400_000 }));
    mb.markAcked(["m:acked-old"]);
    // 40 天前的 expired 行（超过 30 天保留期 → 物理删除）
    mb.insert({ msgId: "m:expired-old", type: "task.result", ts: now - 40 * 86400_000, ttl: 86400_000 });
    mb.markAcked(["m:expired-old"]);
    const r = mb.cleanup(now);
    expect(r.expired).toBe(1); // 仅 m:stale
    expect(r.deleted).toBe(1); // 仅 m:expired-old
    expect(mb.fetch({ status: "expired" }).map((m) => m.msgId)).toEqual(["m:stale"]);
    // peek 不过滤状态：expired 墓碑可见（消费路径 markRead=true 只投 queued，不受影响）
    expect(mb.fetch({}).map((m) => m.msgId).sort()).toEqual(["m:acked-old", "m:fresh", "m:stale"]);
    // 自定义 TTL：per-row ttl 优先于 defaultTtlMs
    mb.insert({ msgId: "m:short", type: "task.result", ts: now - 1000, ttl: 500 });
    const r2 = mb.cleanup(now, { defaultTtlMs: 10 * 86400_000 });
    expect(r2.expired).toBe(1);
  });

  it("payload 2KB 纪律：超长 payload 字段级截断后仍可 JSON 解析", () => {
    const { mb } = env();
    mb.insert(
      envelope({
        msgId: "m:big",
        payload: { summary: "x".repeat(5000), ref: { path: "/tmp/board.md", hash: "abc" } },
      }),
    );
    const m = mb.fetch({})[0];
    const raw = JSON.stringify(m.payload) as string;
    expect(raw.length).toBeLessThanOrEqual(2048);
    expect(() => JSON.parse(raw)).not.toThrow();
    // 引用字段保留
    expect((m.payload as { ref?: { hash?: string } }).ref?.hash).toBe("abc");
  });

  it("resolveMailboxLimit：默认 20、上限 200、非法回落", () => {
    expect(resolveMailboxLimit(undefined)).toBe(20);
    expect(resolveMailboxLimit(5)).toBe(5);
    expect(resolveMailboxLimit(1000)).toBe(200);
    expect(resolveMailboxLimit(-1)).toBe(20);
    expect(resolveMailboxLimit(Number.NaN)).toBe(20);
  });

  it("旧 ledger.db 迁移：message 表被删后重开自动补表（沿用 init 幂等建表机制）", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "hb-mailbox-mig-"));
    dirs.push(dir);
    const dbPath = path.join(dir, "ledger.db");
    const l1 = new Ledger(dbPath);
    l1.mailbox().insert(envelope({ msgId: "m:pre", ts: 1 }));
    l1.close();
    // 模拟旧库：物理删掉 message 表
    const drv = openDriverSync(dbPath);
    drv.exec("DROP TABLE message");
    drv.close();
    // 重开：init 幂等建表自动补齐，数据层继续可用
    const l2 = new Ledger(dbPath);
    expect(l2.mailbox().insert(envelope({ msgId: "m:post", ts: 2 }))).toBe(true);
    expect(l2.mailbox().fetch({}).map((m) => m.msgId)).toEqual(["m:post"]);
    l2.close();
  });

  it("task 台账与 message 同库共存：append 与 mailbox 互不影响", () => {
    const { ledger, mb } = env();
    ledger.append({ id: "hb_x", harness: "echo", status: "running", transport: "cli" });
    mb.insert(envelope({ msgId: "m:x", ts: 1 }));
    expect(ledger.getById("hb_x")?.id).toBe("hb_x");
    expect(mb.fetch({})[0].msgId).toBe("m:x");
  });
});

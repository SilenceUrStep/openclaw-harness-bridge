import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { Ledger } from "../../src/core/ledger.js";
import { buildMailboxTools } from "../../src/tools/mailbox-tools.js";

const dirs: string[] = [];
const ledgers: Ledger[] = [];

function tmpLedger(): Ledger {
  const dir = mkdtempSync(path.join(tmpdir(), "hb-mbtools-"));
  dirs.push(dir);
  const l = new Ledger(path.join(dir, "ledger.db"));
  ledgers.push(l);
  return l;
}

/** tool wrapper 直通（取定义对象，直调 execute） */
const passthroughTool = (def: any) => def;

function buildTools(ledger: Ledger) {
  const tools = buildMailboxTools({ openLedger: () => ledger }, passthroughTool);
  return tools[0];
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

describe("mailbox_fetch 工具（v0.5-comm）", () => {
  it("corrId 拉取 + markRead 认领：queued→delivered，再拉不重复", async () => {
    const ledger = tmpLedger();
    const tool = buildTools(ledger);
    ledger.mailbox().insert({
      msgId: "m:r1:result",
      corrId: "r1",
      fromAgent: "subagent:main:a1",
      toAgent: "sess-main",
      type: "task.result",
      ts: 1,
      payload: { taskId: "official:r1", status: "success", summary: "完成：评测" },
    });
    // 只读拉取
    const peek = await tool.execute({ corrId: "r1" }, {});
    expect(peek.total).toBe(1);
    expect(peek.messages[0].status).toBe("queued");
    // 认领
    const claimed = await tool.execute({ corrId: "r1", markRead: true }, {});
    expect(claimed.messages[0].status).toBe("delivered");
    // 再认领：无重复投递
    const again = await tool.execute({ corrId: "r1", markRead: true }, {});
    expect(again.total).toBe(0);
  });

  it("agentId 过滤命中 '*' 开放信封；ack 确认返回计数；limit/非法参数回落", async () => {
    const ledger = tmpLedger();
    const tool = buildTools(ledger);
    const mb = ledger.mailbox();
    mb.insert({ msgId: "m:a", corrId: "ra", toAgent: "*", type: "task.result", ts: 1, payload: { v: 1 } });
    mb.insert({ msgId: "m:b", corrId: "rb", toAgent: "sess-x", type: "task.result", ts: 2, payload: { v: 2 } });
    const res = await tool.execute({ agentId: "sess-main" }, {});
    expect(res.messages.map((m: { msgId: string }) => m.msgId)).toEqual(["m:a"]);
    // ack 与 markRead 同调用：ack 先行 → 行终态 acked，markRead 只投 queued 自然为空（幂等不重复投递）
    const res2 = await tool.execute({ agentId: "sess-main", markRead: true, ack: ["m:a"] }, {});
    expect(res2.acked).toBe(1);
    expect(res2.total).toBe(0);
    // status 过滤回看 acked
    const res3 = await tool.execute({ agentId: "sess-main", status: "acked" }, {});
    expect(res3.messages.map((m: { msgId: string }) => m.msgId)).toEqual(["m:a"]);
    // 非法 limit 回落默认 20
    const res4 = await tool.execute({ limit: -5 }, {});
    expect(res4.returned).toBe(res4.total);
  });

  it("mailbox.enabled=false：消费面关闭返回 error，不读库", async () => {
    const ledger = tmpLedger();
    const tool = buildTools(ledger);
    const res = await tool.execute({}, { mailbox: { enabled: false } });
    expect(res.error).toContain("mailbox 已关闭");
  });

  it("hint 提示 pull-only 语义与 corrId 用法", async () => {
    const ledger = tmpLedger();
    const tool = buildTools(ledger);
    const res = await tool.execute({}, {});
    expect(res.hint).toContain("markRead=true");
    expect(res.hint).toContain("corrId");
  });
});

import { describe, expect, it, afterAll } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { buildTurnContext, buildRoutingPrompt } from "../../src/assistant/turnprepare.js";
import { openLedgerAt, closeAllLedgers } from "../../src/core/ledger.js";

const dirs: string[] = [];

afterAll(async () => {
  await closeAllLedgers();
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function tmpSources() {
  const dir = mkdtempSync(path.join(tmpdir(), "hb-tp-"));
  dirs.push(dir);
  return {
    dir,
    sources: {
      ledgerDbPath: path.join(dir, "ledger.db"),
      taskboardFile: path.join(dir, "taskboard.md"),
    },
  };
}

describe("buildTurnContext", () => {
  it("manual 模式无任务返回 undefined（零注入；v0.5-phase2 起默认 guided 注入路由提示）", () => {
    const { sources } = tmpSources();
    expect(buildTurnContext({ ...sources, routingMode: "manual" })).toBeUndefined();
  });

  it("台账 running 任务注入清单", async () => {
    const { sources } = tmpSources();
    const ledger = openLedgerAt(sources.ledgerDbPath!);
    const { spawn: sp } = { spawn };
    const child = sp("sleep", ["5"]);
    ledger.append({
      id: "hb_test_tp1",
      harness: "opencode",
      prompt: "修复登录bug",
      status: "running",
      transport: "cli",
      startedAt: new Date().toISOString(),
      pid: child.pid,
    });
    const ctx = buildTurnContext(sources);
    expect(ctx).toBeDefined();
    expect(ctx).toContain("后台任务 1 个");
    expect(ctx).toContain("opencode·");
    expect(ctx).toContain("harness_status");
    child.kill("SIGKILL");
  });

  it("taskboard 进行中段合并注入", () => {
    const { sources } = tmpSources();
    writeFileSync(
      sources.taskboardFile!,
      "# 任务台账\n\n## 🔄 进行中\n\n- **测试任务A**（进行中）\n- **测试任务B**\n\n## ✅ 已完成\n\n- 旧任务\n",
    );
    const ctx = buildTurnContext(sources);
    expect(ctx).toBeDefined();
    expect(ctx).toContain("测试任务A");
    expect(ctx).toContain("测试任务B");
    expect(ctx).not.toContain("旧任务");
  });

  it("maxItems 截断并提示总数", () => {
    const { sources } = tmpSources();
    writeFileSync(
      sources.taskboardFile!,
      "## 🔄 进行中\n\n- 任务1\n- 任务2\n- 任务3\n- 任务4\n- 任务5\n- 任务6\n- 任务7\n",
    );
    const ctx = buildTurnContext({ ...sources, maxItems: 3 });
    expect(ctx).toContain("共 7 个");
    expect(ctx).toContain("- 任务3");
    expect(ctx).not.toContain("- 任务4");
  });
});

describe("buildTurnContext 路由注入（v0.5-phase2 RFC T2.1 guided 默认化）", () => {
  it("guided（默认/未配置）：无任务回合注入路由提示", () => {
    const { sources } = tmpSources();
    // 未配置 routingMode = guided 默认
    const ctxDefault = buildTurnContext(sources);
    expect(ctxDefault).toBeDefined();
    expect(ctxDefault).toContain("委派路由指引");
    expect(ctxDefault).toContain('agentId="opencode"');
    expect(ctxDefault).toContain('harness="dsh"');
    expect(ctxDefault).toContain("harness_status");
    // 显式 guided 同样注入
    const ctxExplicit = buildTurnContext({ ...sources, routingMode: "guided" });
    expect(ctxExplicit).toContain("委派路由指引");
  });

  it("guided 路由提示控制在几百字符内（上下文膨胀约束）", () => {
    const prompt = buildRoutingPrompt();
    expect(prompt.length).toBeGreaterThan(50);
    expect(prompt.length).toBeLessThanOrEqual(500);
  });

  it("guided：有任务回合清单优先（注入清单且不含路由提示）", async () => {
    const { sources } = tmpSources();
    const ledger = openLedgerAt(sources.ledgerDbPath!);
    const child = spawn("sleep", ["5"]);
    ledger.append({
      id: "hb_test_tp_guided1",
      harness: "dsh",
      prompt: "采集数据",
      status: "running",
      transport: "stdio-rpc",
      startedAt: new Date().toISOString(),
      pid: child.pid,
    });
    const ctx = buildTurnContext({ ...sources, routingMode: "guided" });
    expect(ctx).toBeDefined();
    expect(ctx).toContain("后台任务 1 个");
    expect(ctx).toContain("dsh·");
    expect(ctx).not.toContain("委派路由指引");
    child.kill("SIGKILL");
  });

  it("manual：无任务回合零注入（现状不变）", () => {
    const { sources } = tmpSources();
    expect(buildTurnContext({ ...sources, routingMode: "manual" })).toBeUndefined();
  });

  it("manual：有任务回合仍注入清单", async () => {
    const { sources } = tmpSources();
    const ledger = openLedgerAt(sources.ledgerDbPath!);
    const child = spawn("sleep", ["5"]);
    ledger.append({
      id: "hb_test_tp_manual1",
      harness: "opencode",
      prompt: "修复登录bug",
      status: "running",
      transport: "cli",
      startedAt: new Date().toISOString(),
      pid: child.pid,
    });
    const ctx = buildTurnContext({ ...sources, routingMode: "manual" });
    expect(ctx).toContain("后台任务 1 个");
    child.kill("SIGKILL");
  });
});

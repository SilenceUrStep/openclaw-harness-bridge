import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { Ledger } from "../../src/core/ledger.js";
import {
  buildResultSummary,
  createOfficialCollector,
  hashSessionKey,
  isFailureOutcome,
  lifecycleToOutcome,
  mapOutcomeToStatus,
  officialTaskId,
  type OfficialCollectorDeps,
} from "../../src/observability/official-collector.js";

const dirs: string[] = [];
let ledger: Ledger;
let nowMs: number;
let alerts: Array<{ command: string; opts?: { alert?: string; env?: Record<string, string | undefined> } }>;

function tmpLedger(): Ledger {
  const dir = mkdtempSync(path.join(tmpdir(), "hb-official-"));
  dirs.push(dir);
  return new Ledger(path.join(dir, "ledger.db"));
}

function buildCollector(overrides?: Partial<OfficialCollectorDeps>) {
  return createOfficialCollector({
    ledger: () => ledger,
    notifyCommand: "echo", // 默认配置告警通道，专测告警去重用 overrides 覆盖
    now: () => nowMs,
    alert: (command, opts) => alerts.push({ command, opts }),
    ...overrides,
  });
}

beforeEach(() => {
  ledger = tmpLedger();
  nowMs = Date.parse("2026-12-12T00:00:00Z");
  alerts = [];
});

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("official-collector 纯函数", () => {
  it("mapOutcomeToStatus：官方 outcome → 台账状态", () => {
    expect(mapOutcomeToStatus("ok")).toBe("success");
    expect(mapOutcomeToStatus("error")).toBe("failed");
    expect(mapOutcomeToStatus("timeout")).toBe("timeout");
    expect(mapOutcomeToStatus("killed")).toBe("cancelled");
    expect(mapOutcomeToStatus("reset")).toBe("cancelled");
    expect(mapOutcomeToStatus("deleted")).toBe("cancelled");
    expect(mapOutcomeToStatus(undefined)).toBe("cancelled");
    expect(mapOutcomeToStatus("unknown")).toBe("cancelled");
  });

  it("isFailureOutcome：error/timeout/killed 才告警", () => {
    expect(isFailureOutcome("error")).toBe(true);
    expect(isFailureOutcome("timeout")).toBe(true);
    expect(isFailureOutcome("killed")).toBe(true);
    expect(isFailureOutcome("ok")).toBe(false);
    expect(isFailureOutcome("reset")).toBe(false);
    expect(isFailureOutcome(undefined)).toBe(false);
  });

  it("officialTaskId：runId 优先，缺省从 sessionKey 派生稳定短 id", () => {
    expect(officialTaskId("run-1", "subagent:main:x")).toBe("official:run-1");
    const derived = officialTaskId(null, "agent:main:openclaw-weixin:direct:abc");
    expect(derived.startsWith("official:sk:")).toBe(true);
    expect(derived).toBe(`official:sk:${hashSessionKey("agent:main:openclaw-weixin:direct:abc")}`);
    // 同 key 派生稳定（跨进程）
    expect(officialTaskId(undefined, "agent:main:openclaw-weixin:direct:abc")).toBe(derived);
    expect(officialTaskId()).toBe("official:unknown");
  });
});

describe("official-collector hook 采集", () => {
  it("spawned → 落 running 记录（source=official-subagent，sessionId=childSessionKey）", () => {
    const c = buildCollector();
    c.onSpawned({
      runId: "r1",
      childSessionKey: "subagent:main:abc",
      agentId: "main",
      label: "侦察任务",
      mode: "run",
      resolvedModel: "opencode/glm-5.3-flash",
    });
    const rec = ledger.getById("official:r1");
    expect(rec).toBeDefined();
    expect(rec?.source).toBe("official-subagent");
    expect(rec?.harness).toBe("official");
    expect(rec?.status).toBe("running");
    expect(rec?.sessionId).toBe("subagent:main:abc");
    expect(rec?.title).toBe("侦察任务");
    expect(rec?.startedAt).toBe("2026-12-12T00:00:00.000Z");
    const ev = ledger.getEvents("official:r1");
    expect(ev[0]?.type).toBe("official_spawned");
    expect(ev[0]?.payload).toMatchObject({ runId: "r1", label: "侦察任务", mode: "run" });
  });

  it("ended ok → success + durationMs（endedAt - startedMs），不告警", () => {
    const c = buildCollector();
    c.onSpawned({ runId: "r2", childSessionKey: "subagent:main:b2", agentId: "main" });
    nowMs += 65_000;
    c.onEnded({
      targetSessionKey: "subagent:main:b2",
      runId: "r2",
      targetKind: "subagent",
      outcome: "ok",
      endedAt: nowMs,
      reason: "done",
    });
    const rec = ledger.getById("official:r2");
    expect(rec?.status).toBe("success");
    expect(rec?.durationMs).toBe(65_000);
    expect(rec?.finishedAt).toBe("2026-12-12T00:01:05.000Z");
    expect(alerts).toHaveLength(0);
  });

  it("ended error → failed + 微信告警一次（progress.ended 与 subagent_ended 双路去重）", () => {
    const c = buildCollector();
    c.onSpawned({ runId: "r3", childSessionKey: "subagent:main:c3", agentId: "main" });
    nowMs += 10_000;
    c.onProgress({ phase: "ended", runId: "r3", childSessionKey: "subagent:main:c3", outcome: "error" });
    c.onEnded({
      targetSessionKey: "subagent:main:c3",
      runId: "r3",
      outcome: "error",
      error: "boom",
      endedAt: nowMs + 500,
    });
    const rec = ledger.getById("official:r3");
    expect(rec?.status).toBe("failed");
    expect(rec?.error).toBe("boom");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.opts?.alert).toBe("official_task_failed");
    expect(alerts[0]?.opts?.env?.HB_OUTCOME).toBe("error");
    expect(alerts[0]?.opts?.env?.HB_SESSION_KEY).toBe("subagent:main:c3");
    expect(alerts[0]?.opts?.env?.HB_LABEL).toBeUndefined(); // 无 label 不注入
    // 结算后 pending 清理
    expect(c.pendingCount()).toBe(0);
  });

  it("带 label 的 spawn：失败告警注入 HB_LABEL", () => {
    const c = buildCollector();
    c.onSpawned({ runId: "rl", childSessionKey: "subagent:main:cl", label: "编码子任务" });
    c.onEnded({ targetSessionKey: "subagent:main:cl", runId: "rl", outcome: "timeout" });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.opts?.env?.HB_LABEL).toBe("编码子任务");
    expect(alerts[0]?.opts?.env?.HB_OUTCOME).toBe("timeout");
  });

  it("progress.ended unknown → 不定态只记事件，等 subagent_ended 结算", () => {
    const c = buildCollector();
    c.onProgress({ phase: "started", runId: "r4", childSessionKey: "subagent:main:d4" });
    c.onProgress({ phase: "ended", runId: "r4", childSessionKey: "subagent:main:d4", outcome: "unknown" });
    expect(ledger.getById("official:r4")?.status).toBe("running");
    expect(alerts).toHaveLength(0);
    const ev = ledger.getEvents("official:r4").find((e) => e.type === "official_progress");
    expect(ev).toBeDefined();
    nowMs += 30_000;
    c.onEnded({ targetSessionKey: "subagent:main:d4", runId: "r4", outcome: "timeout", endedAt: nowMs });
    expect(ledger.getById("official:r4")?.status).toBe("timeout");
    expect(alerts).toHaveLength(1);
  });

  it("spawn 漏接时 progress.started 回填（backfilled 事件 + running 记录）", () => {
    const c = buildCollector();
    c.onProgress({ phase: "started", runId: "r5", childSessionKey: "subagent:main:e5" });
    const rec = ledger.getById("official:r5");
    expect(rec?.status).toBe("running");
    expect(rec?.source).toBe("official-subagent");
    const ev = ledger.getEvents("official:r5").find((e) => e.type === "official_spawned");
    expect(ev?.payload).toMatchObject({ backfilled: true });
    // spawned 再到不重置 startedAt、不重复登记 pending
    nowMs += 5_000;
    c.onSpawned({ runId: "r5", childSessionKey: "subagent:main:e5", agentId: "main", label: "L" });
    expect(ledger.getById("official:r5")?.startedAt).toBe(rec?.startedAt);
    expect(c.pendingCount()).toBe(1);
  });

  it("usage 流 token 采集：ended 时写 tokensOutput；无用量不写", () => {
    const c = buildCollector();
    c.onSpawned({ runId: "r6", childSessionKey: "subagent:main:f6" });
    c.onUsageEvent({ runId: "r6", stream: "usage", data: { outputTokens: 1234 } });
    c.onUsageEvent({ runId: "r6", stream: "usage", data: { outputTokens: 9999 } }); // 累计值覆盖
    c.onEnded({ targetSessionKey: "subagent:main:f6", runId: "r6", outcome: "ok" });
    expect(ledger.getById("official:r6")?.tokensOutput).toBe(9999);

    c.onSpawned({ runId: "r7", childSessionKey: "subagent:main:f7" });
    c.onEnded({ targetSessionKey: "subagent:main:f7", runId: "r7", outcome: "ok" });
    expect(ledger.getById("official:r7")?.tokensOutput).toBeUndefined();
  });

  it("killed/timeout 均 trigger 告警；ok/reset 不告警", () => {    const c = buildCollector();
    c.onSpawned({ runId: "k1", childSessionKey: "subagent:main:k1" });
    c.onEnded({ targetSessionKey: "subagent:main:k1", runId: "k1", outcome: "killed" });
    c.onSpawned({ runId: "k2", childSessionKey: "subagent:main:k2" });
    c.onEnded({ targetSessionKey: "subagent:main:k2", runId: "k2", outcome: "timeout" });
    c.onSpawned({ runId: "k3", childSessionKey: "subagent:main:k3" });
    c.onEnded({ targetSessionKey: "subagent:main:k3", runId: "k3", outcome: "reset" });
    expect(alerts.map((a) => a.opts?.env?.HB_OUTCOME)).toEqual(["killed", "timeout"]);
  });

  it("重启后补结算：无 spawn 元数据也落终态（failReason 带原因）", () => {
    const c = buildCollector();
    c.onEnded({
      targetSessionKey: "subagent:main:z9",
      targetKind: "acp",
      runId: "r9",
      outcome: "error",
      error: "acp backend crashed",
      reason: "spawn-failed",
      endedAt: nowMs,
    });
    const rec = ledger.getById("official:r9");
    expect(rec?.status).toBe("failed");
    expect(rec?.source).toBe("official-subagent");
    expect(rec?.failReason).toBe("spawn-failed");
    expect(rec?.sessionId).toBe("subagent:main:z9");
    expect(rec?.startedAt).toBe(rec?.finishedAt); // 无起点锚点：以终态时间兜底
  });

  it("reset() 清空内存态", () => {
    const c = buildCollector();
    c.onSpawned({ runId: "rx", childSessionKey: "subagent:main:x" });
    expect(c.pendingCount()).toBe(1);
    c.reset();
    expect(c.pendingCount()).toBe(0);
  });
});

describe("official-collector lifecycle 流结算（v0.5-phase1-fix：ACP run 终态兜底）", () => {
  const SK = "agent:main:acp:5764fac6-98db-42b1-bdf0-68231e238e30";

  it("lifecycleToOutcome：终态证据 → 官方 outcome 枚举", () => {
    expect(lifecycleToOutcome({ phase: "end", stopReason: "end_turn" })).toBe("ok");
    expect(lifecycleToOutcome({ phase: "end", aborted: true, stopReason: "aborted" })).toBe("cancelled");
    expect(lifecycleToOutcome({ phase: "end", error: "AbortError", stopReason: "stop" })).toBe("error");
    expect(lifecycleToOutcome({ phase: "end" })).toBe("unknown");
    expect(lifecycleToOutcome(undefined)).toBe("unknown");
    // ACP 子 run 成功终态实测形状：无 stopReason，terminalReply + executionSettled
    expect(lifecycleToOutcome({
      phase: "end",
      endedAt: 1,
      terminalReply: { disposition: "visible", text: "就绪" },
      executionSettled: true,
    })).toBe("ok");
    // terminalReply 无 executionSettled：不算终态证据
    expect(lifecycleToOutcome({ phase: "end", terminalReply: { disposition: "visible", text: "就绪" } })).toBe("unknown");
    // 超时终态：timeoutPhase / stopReason=timeout（宿主 emitTerminalPhase 对 timeout run 附加）优先于 error
    expect(lifecycleToOutcome({ phase: "end", timeoutPhase: "provider", error: "prompt timed out" })).toBe("timeout");
    expect(lifecycleToOutcome({ phase: "end", stopReason: "timeout", error: "run timed out" })).toBe("timeout");
  });

  it("lifecycle end（stopReason）→ success + viaLifecycle 事件；与官方 hook 双路幂等", () => {
    const c = buildCollector();
    // ACP 实况：progress.started 回填 spawn（无 subagent_spawned），lifecycle 流送终态
    c.onProgress({ phase: "started", runId: "spawn-r1", childSessionKey: "agent:main:acp:aaa" });
    nowMs += 3_000;
    c.onLifecycleEvent({
      runId: "agent-run-1", // 子会话 agent run id ≠ spawn runId
      stream: "lifecycle",
      sessionKey: "agent:main:acp:aaa",
      data: { phase: "end", startedAt: nowMs - 3_000, endedAt: nowMs, stopReason: "end_turn", executionSettled: true },
    });
    const rec = ledger.getById("official:spawn-r1");
    expect(rec?.status).toBe("success");
    expect(rec?.finishedAt).toBe("2026-12-12T00:00:03.000Z");
    const ev = ledger.getEvents("official:spawn-r1").find((e) => e.type === "official_ended");
    expect(ev?.payload).toMatchObject({ outcome: "ok", viaLifecycle: true, childSessionKey: "agent:main:acp:aaa" });
    expect(alerts).toHaveLength(0);
    expect(c.pendingCount()).toBe(0);
    // 官方 subagent_ended 迟到：双路幂等，终态不被回退
    c.onEnded({ targetSessionKey: "agent:main:acp:aaa", runId: "spawn-r1", outcome: "ok", endedAt: nowMs + 100 });
    expect(ledger.getById("official:spawn-r1")?.status).toBe("success");
    expect(alerts).toHaveLength(0);
  });

  it("lifecycle end（error/aborted）→ failed/cancelled + 告警一次", () => {
    const c = buildCollector();
    c.onProgress({ phase: "started", runId: "spawn-e1", childSessionKey: "agent:main:acp:e1" });
    c.onLifecycleEvent({
      stream: "lifecycle",
      sessionKey: "agent:main:acp:e1",
      data: { phase: "end", endedAt: nowMs + 500, aborted: true },
    });
    expect(ledger.getById("official:spawn-e1")?.status).toBe("cancelled");
    expect(alerts).toHaveLength(0); // cancelled 不告警（isFailureOutcome）

    c.onProgress({ phase: "started", runId: "spawn-e2", childSessionKey: "agent:main:acp:e2" });
    nowMs += 10_000;
    c.onLifecycleEvent({
      runId: "agent-run-e2",
      stream: "lifecycle",
      sessionKey: "agent:main:acp:e2",
      data: { phase: "end", endedAt: nowMs, error: "acp backend crashed" },
    });
    expect(ledger.getById("official:spawn-e2")?.status).toBe("failed");
    expect(ledger.getById("official:spawn-e2")?.error).toBe("acp backend crashed");
    expect(alerts).toHaveLength(1);
    // 官方 subagent_ended 同错误再来：告警去重
    c.onEnded({ targetSessionKey: "agent:main:acp:e2", runId: "spawn-e2", outcome: "error", error: "acp backend crashed" });
    expect(alerts).toHaveLength(1);
  });

  it("lifecycle phase:error（宿主 emitLifecycleError/emitPostTurnError 终态，无后续 end）→ failed + 告警", () => {
    const c = buildCollector();
    c.onProgress({ phase: "started", runId: "spawn-x1", childSessionKey: "agent:main:acp:x1" });
    nowMs += 5_000;
    c.onLifecycleEvent({
      stream: "lifecycle",
      sessionKey: "agent:main:acp:x1",
      data: { phase: "error", endedAt: nowMs, error: "model stream crashed", executionSettled: true },
    });
    expect(ledger.getById("official:spawn-x1")?.status).toBe("failed");
    expect(ledger.getById("official:spawn-x1")?.error).toBe("model stream crashed");
    const ev = ledger.getEvents("official:spawn-x1").find((e) => e.type === "official_ended");
    expect(ev?.payload).toMatchObject({ outcome: "error", viaLifecycle: true, reason: "lifecycle-stream" });
    expect(alerts).toHaveLength(1);
    // 官方 subagent_ended 迟到：终态不回退、告警不双发
    c.onEnded({ targetSessionKey: "agent:main:acp:x1", runId: "spawn-x1", outcome: "error", error: "model stream crashed" });
    expect(ledger.getById("official:spawn-x1")?.status).toBe("failed");
    expect(alerts).toHaveLength(1);
    expect(c.pendingCount()).toBe(0);
  });

  it("lifecycle end 超时终态（timeoutPhase/error）→ timeout 状态 + 告警", () => {
    const c = buildCollector();
    c.onProgress({ phase: "started", runId: "spawn-t1", childSessionKey: "agent:main:acp:t1" });
    nowMs += 120_000;
    c.onLifecycleEvent({
      stream: "lifecycle",
      sessionKey: "agent:main:acp:t1",
      data: { phase: "end", endedAt: nowMs, timeoutPhase: "provider", error: "prompt timed out", executionSettled: true },
    });
    expect(ledger.getById("official:spawn-t1")?.status).toBe("timeout");
    const ev = ledger.getEvents("official:spawn-t1").find((e) => e.type === "official_ended");
    expect(ev?.payload).toMatchObject({ outcome: "timeout", viaLifecycle: true });
    expect(alerts).toHaveLength(1); // timeout 属 isFailureOutcome
  });

  it("非目标会话（parent/announce）与中间 phase、非 lifecycle 流：忽略不落行", () => {
    const c = buildCollector();
    c.onLifecycleEvent({
      stream: "lifecycle",
      sessionKey: "agent:main:hb-parent",
      data: { phase: "end", endedAt: nowMs, stopReason: "stop" },
    });
    c.onLifecycleEvent({
      stream: "lifecycle",
      runId: "child-1",
      sessionKey: "agent:main:acp:c1",
      data: { phase: "start", startedAt: nowMs },
    });
    c.onLifecycleEvent({ stream: "usage", sessionKey: "agent:main:acp:c1", data: { phase: "end", stopReason: "stop" } });
    expect(ledger.latest({ harness: "official" }, 10)).toHaveLength(0);
  });

  it("lifecycle end 无终态证据 → 只记 official_lifecycle 事件不定态，行保持 running", () => {
    const c = buildCollector();
    c.onSpawned({ runId: "r-lu", childSessionKey: "agent:main:acp:lu" });
    c.onLifecycleEvent({
      stream: "lifecycle",
      sessionKey: "agent:main:acp:lu",
      data: { phase: "end", endedAt: nowMs }, // 无 stopReason/aborted/error
    });
    expect(ledger.getById("official:r-lu")?.status).toBe("running");
    const ev = ledger.getEvents("official:r-lu").find((e) => e.type === "official_lifecycle");
    expect(ev?.payload).toMatchObject({ outcome: "unknown" });
  });

  it("插件重载丢内存：按 sessionId 扫台账 running 官方行补结算", () => {
    const c = buildCollector();
    c.onSpawned({ runId: "spawn-r8", childSessionKey: "agent:main:acp:reload1" });
    c.reset(); // 模拟插件重载：内存清空，ledger 留 running 行
    expect(c.pendingCount()).toBe(0);
    nowMs += 60_000;
    c.onLifecycleEvent({
      runId: "agent-run-8",
      stream: "lifecycle",
      sessionKey: "agent:main:acp:reload1",
      data: { phase: "end", startedAt: nowMs - 60_000, endedAt: nowMs, stopReason: "end_turn", executionSettled: true },
    });
    const rec = ledger.getById("official:spawn-r8");
    expect(rec?.status).toBe("success");
    expect(rec?.finishedAt).toBe("2026-12-12T00:01:00.000Z");
    const ev = ledger.getEvents("official:spawn-r8").find((e) => e.type === "official_ended");
    expect(ev?.payload).toMatchObject({ viaLifecycle: true, reason: "lifecycle-stream" });
  });
});

describe("official-collector task.result 消息回传（v0.5-comm P0）", () => {
  it("终态结算自动写 task.result：corrId=runId、to_agent=requester、payload 引用+摘要", () => {
    const c = buildCollector({ mailbox: () => ledger.mailbox() });
    c.onSpawned({ runId: "r9", childSessionKey: "subagent:main:i9", agentId: "main", label: "评测任务" }, "sess-requester-1");
    nowMs += 30_000;
    c.onEnded({ targetSessionKey: "subagent:main:i9", runId: "r9", outcome: "ok", endedAt: nowMs });
    const msgs = ledger.mailbox().fetch({ corrId: "r9" });
    expect(msgs).toHaveLength(1);
    const msg = msgs[0];
    expect(msg.type).toBe("task.result");
    expect(msg.msgId).toBe("m:official:r9:result");
    expect(msg.corrId).toBe("r9");
    expect(msg.fromAgent).toBe("subagent:main:i9");
    expect(msg.toAgent).toBe("sess-requester-1");
    expect(msg.status).toBe("queued");
    expect(msg.ts).toBe(nowMs);
    expect(msg.payload).toMatchObject({
      taskId: "official:r9",
      status: "success",
      outcome: "ok",
      durationMs: 30_000,
      summary: "完成：评测任务",
    });
    expect((msg.payload as { alerted?: boolean }).alerted).toBeUndefined();
  });

  it("双路结算幂等：progress.ended + subagent_ended 只落一条 task.result（msgId 去重）", () => {
    const c = buildCollector({ mailbox: () => ledger.mailbox() });
    c.onSpawned({ runId: "r10", childSessionKey: "subagent:main:j10" });
    nowMs += 10_000;
    c.onProgress({ phase: "ended", runId: "r10", childSessionKey: "subagent:main:j10", outcome: "error", error: "boom" });
    c.onEnded({ targetSessionKey: "subagent:main:j10", runId: "r10", outcome: "error", error: "boom", endedAt: nowMs + 500 });
    const msgs = ledger.mailbox().fetch({ corrId: "r10", type: "task.result" });
    expect(msgs).toHaveLength(1);
    expect(msgs[0].payload).toMatchObject({ outcome: "error", summary: "boom" });
  });

  it("失败终态：task.result 带 alerted 标记且告警只发一条（不重复告警并轨）", () => {
    const c = buildCollector({ mailbox: () => ledger.mailbox() });
    c.onSpawned({ runId: "r11", childSessionKey: "subagent:main:k11" });
    nowMs += 5_000;
    c.onEnded({ targetSessionKey: "subagent:main:k11", runId: "r11", outcome: "timeout", endedAt: nowMs });
    c.onEnded({ targetSessionKey: "subagent:main:k11", runId: "r11", outcome: "timeout", endedAt: nowMs + 1 });
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.opts?.alert).toBe("official_task_failed");
    const msgs = ledger.mailbox().fetch({ corrId: "r11", type: "task.result" });
    expect(msgs).toHaveLength(1);
    expect(msgs[0].payload).toMatchObject({ status: "timeout", outcome: "timeout", alerted: true });
  });

  it("信箱未接线（enabled=false）：只落台账不写消息，不抛错", () => {
    const c = buildCollector({ mailbox: undefined });
    c.onSpawned({ runId: "r12", childSessionKey: "subagent:main:l12" });
    nowMs += 5_000;
    expect(() =>
      c.onEnded({ targetSessionKey: "subagent:main:l12", runId: "r12", outcome: "ok", endedAt: nowMs }),
    ).not.toThrow();
    expect(ledger.getById("official:r12")?.status).toBe("success");
    expect(ledger.mailbox().fetch({})).toHaveLength(0);
  });

  it("信箱写入失败 fail-open：结算主流程不受影响", () => {
    const c = buildCollector({ mailbox: () => undefined });
    c.onSpawned({ runId: "r13", childSessionKey: "subagent:main:m13" });
    nowMs += 5_000;
    expect(() =>
      c.onEnded({ targetSessionKey: "subagent:main:m13", runId: "r13", outcome: "ok", endedAt: nowMs }),
    ).not.toThrow();
    expect(ledger.getById("official:r13")?.status).toBe("success");
  });

  it("buildResultSummary：error 截断 300 字符，无 error 用 label，双缺兜底", () => {
    expect(buildResultSummary("boom")).toBe("boom");
    expect(buildResultSummary("x".repeat(301))).toBe(`${"x".repeat(300)}…`);
    expect(buildResultSummary(undefined, "长任务")).toBe("完成：长任务");
    expect(buildResultSummary()).toBe("任务结束");
  });
});

describe("official-collector task.progress 进度消息（v0.5-comm P1）", () => {
  it("progress started → task.progress 消息（corrId=runId、to_agent=requester、带 label/model），台账行不被覆盖", () => {
    const c = buildCollector({ mailbox: () => ledger.mailbox() });
    c.onSpawned({ runId: "r20", childSessionKey: "subagent:main:t20" }, "sess-req-20");
    nowMs += 1000;
    c.onProgress({ phase: "started", runId: "r20", childSessionKey: "subagent:main:t20", label: "评测", agentId: "opencode", resolvedModel: "glm-5" });
    const msgs = ledger.mailbox().fetch({ corrId: "r20", type: "task.progress" });
    expect(msgs).toHaveLength(1);
    expect(msgs[0].msgId).toBe("m:official:r20:progress:started");
    expect(msgs[0].toAgent).toBe("sess-req-20");
    expect(msgs[0].payload).toMatchObject({ taskId: "official:r20", phase: "started", label: "评测", agentId: "opencode", resolvedModel: "glm-5" });
    // 台账行保持 running（progress 不覆盖台账 task 行状态）
    expect(ledger.getById("official:r20")?.status).toBe("running");
  });

  it("重复 started 相位幂等：同 msgId 只落一条", () => {
    const c = buildCollector({ mailbox: () => ledger.mailbox() });
    c.onProgress({ phase: "started", runId: "r21", childSessionKey: "subagent:main:u21" });
    c.onProgress({ phase: "started", runId: "r21", childSessionKey: "subagent:main:u21" });
    expect(ledger.mailbox().fetch({ corrId: "r21", type: "task.progress" })).toHaveLength(1);
  });

  it("lifecycle finishing → task.progress 附 tokensSoFar；未知会话与 start/model 相位不写", () => {
    const c = buildCollector({ mailbox: () => ledger.mailbox() });
    c.onSpawned({ runId: "r22", childSessionKey: "subagent:main:v22" });
    c.onUsageEvent({ runId: "r22", stream: "usage", data: { outputTokens: 3200 } });
    nowMs += 2000;
    c.onLifecycleEvent({ stream: "lifecycle", sessionKey: "subagent:main:v22", data: { phase: "model" } });
    expect(ledger.mailbox().fetch({ corrId: "r22", type: "task.progress" })).toHaveLength(0);
    c.onLifecycleEvent({ stream: "lifecycle", sessionKey: "subagent:main:v22", data: { phase: "finishing" } });
    const msgs = ledger.mailbox().fetch({ corrId: "r22", type: "task.progress" });
    expect(msgs).toHaveLength(1);
    expect(msgs[0].payload).toMatchObject({ taskId: "official:r22", phase: "finishing", tokensSoFar: 3200 });
    // 台账行仍 running
    expect(ledger.getById("official:r22")?.status).toBe("running");
    // 未知会话（主回合）finishing 不写
    c.onLifecycleEvent({ stream: "lifecycle", sessionKey: "agent:main:own-turn", data: { phase: "finishing" } });
    expect(ledger.mailbox().fetch({ type: "task.progress" })).toHaveLength(1);
  });

  it("终态结算后 finishing 不再写（pending 已清）；消息仍走 task.result", () => {
    const c = buildCollector({ mailbox: () => ledger.mailbox() });
    c.onSpawned({ runId: "r23", childSessionKey: "subagent:main:w23" });
    nowMs += 3000;
    c.onEnded({ targetSessionKey: "subagent:main:w23", runId: "r23", outcome: "ok", endedAt: nowMs });
    c.onLifecycleEvent({ stream: "lifecycle", sessionKey: "subagent:main:w23", data: { phase: "finishing" } });
    expect(ledger.mailbox().fetch({ corrId: "r23", type: "task.progress" })).toHaveLength(0);
    expect(ledger.mailbox().fetch({ corrId: "r23", type: "task.result" })).toHaveLength(1);
  });
});

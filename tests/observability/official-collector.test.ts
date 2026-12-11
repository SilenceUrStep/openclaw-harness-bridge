import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { Ledger } from "../../src/core/ledger.js";
import {
  createOfficialCollector,
  hashSessionKey,
  isFailureOutcome,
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

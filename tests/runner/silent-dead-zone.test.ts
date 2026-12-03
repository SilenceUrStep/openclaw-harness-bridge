import { describe, expect, it } from "vitest";
import { runResponse } from "../../src/index.js";
import {
  DEFAULT_SUCCESS_NOTIFY_MIN_MS,
  SILENT_DEAD_ZONE_WARNING,
  silentDeadZoneWarning,
} from "../../src/runner/runner.js";
import { harnessRunSilentWarning } from "../../src/tools/task-tools.js";

type TaskRecord = Parameters<typeof runResponse>[0];

function rec(partial: Partial<TaskRecord>): TaskRecord {
  return {
    id: "hb_test_sdz1",
    harness: "opencode",
    prompt: "p",
    status: "running",
    transport: "cli",
    startedAt: new Date().toISOString(),
    ...partial,
  } as TaskRecord;
}

describe("v0.4.13 静默死区修复：成功通知门槛默认 1 分钟", () => {
  it("DEFAULT_SUCCESS_NOTIFY_MIN_MS 默认 60000（原 300000 造成静默死区）", () => {
    expect(DEFAULT_SUCCESS_NOTIFY_MIN_MS).toBe(60_000);
  });
});

describe("v0.4.13 派单时静默预警（silentDeadZoneWarning）", () => {
  it("① wakeAgent 关闭（缺省）+ 无预估时长 → 返回警告文案", () => {
    const warning = silentDeadZoneWarning({});
    expect(warning).toBe(SILENT_DEAD_ZONE_WARNING);
    // ③ 文案含关键字
    expect(warning).toContain("⚠️ 静默风险");
    expect(warning).toContain("wakeAgent 未开启");
    expect(warning).toContain("成功通知门槛");
    expect(warning).toContain("请同步等待或登记自动跟进");
  });

  it("② wakeAgent 显式开启 → 不警告", () => {
    expect(silentDeadZoneWarning({ wakeAgentEnabled: true })).toBeUndefined();
  });

  it("wakeAgent 关闭 + 预估时长 ≥ 门槛（长任务）→ 不警告", () => {
    expect(
      silentDeadZoneWarning({ wakeAgentEnabled: false, estimatedDurationMs: 120_000 }),
    ).toBeUndefined();
  });

  it("wakeAgent 关闭 + 预估时长 ≤ 门槛（短任务）→ 警告", () => {
    expect(
      silentDeadZoneWarning({ wakeAgentEnabled: false, estimatedDurationMs: 60_000 }),
    ).toBe(SILENT_DEAD_ZONE_WARNING);
    expect(
      silentDeadZoneWarning({ wakeAgentEnabled: false, estimatedDurationMs: 1_000 }),
    ).toBe(SILENT_DEAD_ZONE_WARNING);
  });

  it("显式门槛配置生效：门槛调大后中等任务也预警", () => {
    expect(
      silentDeadZoneWarning({
        wakeAgentEnabled: false,
        estimatedDurationMs: 120_000,
        successNotifyMinDurationMs: 300_000,
      }),
    ).toBe(SILENT_DEAD_ZONE_WARNING);
  });

  it("门槛 ≤0（成功通知禁用）→ 必然静默，始终预警", () => {
    expect(
      silentDeadZoneWarning({
        wakeAgentEnabled: false,
        estimatedDurationMs: 999_999,
        successNotifyMinDurationMs: 0,
      }),
    ).toBe(SILENT_DEAD_ZONE_WARNING);
  });
});

describe("v0.4.13 派单响应内联警告（harnessRunSilentWarning + runResponse notes）", () => {
  it("① wakeAgent 关闭 + 后台派发 → harness_run 返回体 notes 含警告", () => {
    const warning = harnessRunSilentWarning({ wait: false });
    expect(warning).toBe(SILENT_DEAD_ZONE_WARNING);
    const body = runResponse(rec({}), false, warning);
    expect(body.notes).toBe(SILENT_DEAD_ZONE_WARNING);
    expect(String(body.hint)).toContain("harness_status");
  });

  it("② wakeAgent 开启 → 返回体无 notes 字段", () => {
    const warning = harnessRunSilentWarning({ wait: false, wakeAgentEnabled: true });
    expect(warning).toBeUndefined();
    expect(runResponse(rec({}), false, warning)).not.toHaveProperty("notes");
    expect(runResponse(rec({}), false)).not.toHaveProperty("notes");
  });

  it("wait=true 同步等待无死区 → 不预警", () => {
    expect(harnessRunSilentWarning({ wait: true })).toBeUndefined();
    expect(
      harnessRunSilentWarning({ wait: true, wakeAgentEnabled: false, estimatedDurationMs: 1 }),
    ).toBeUndefined();
  });

  it("wait 模式返回体同样支持 notes（成功响应可携带警告）", () => {
    const body = runResponse(rec({ status: "success", durationMs: 1_000 }), true, SILENT_DEAD_ZONE_WARNING);
    expect(body.notes).toBe(SILENT_DEAD_ZONE_WARNING);
  });
});

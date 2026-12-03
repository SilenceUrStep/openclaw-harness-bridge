import { describe, expect, it, vi, beforeEach } from "vitest";

const spawnSyncMock = vi.fn();
const spawnMock = vi.fn();
vi.mock("node:child_process", () => ({
  spawnSync: (...args: unknown[]) => spawnSyncMock(...args),
  spawn: (...args: unknown[]) => spawnMock(...args),
}));

const { notify, resetNotifyThrottle } = await import("../../src/runner/runner.js");
type TaskRecord = Parameters<typeof notify>[1];

function rec(partial: Partial<TaskRecord>): TaskRecord {
  return {
    id: "hb_test_n1",
    harness: "opencode",
    prompt: "p",
    status: "failed",
    transport: "cli",
    startedAt: new Date().toISOString(),
    ...partial,
  } as TaskRecord;
}

beforeEach(() => {
  spawnSyncMock.mockReset();
  spawnSyncMock.mockReturnValue({ status: 0, error: null }); // 默认送达成功，首次即返回
  spawnMock.mockReset();
  // 成功通知走异步 spawn：返回伪 child（带 on 链）
  spawnMock.mockImplementation(() => ({ on: () => {} }));
  resetNotifyThrottle();
});

describe("notify 节流（v0.4.1）", () => {
  it("未配置 notifyCommand 不通知", () => {
    notify(undefined, rec({}));
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it("success 不通知（成功不打扰）", () => {
    notify("echo ok", rec({ status: "success" }));
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it("失败触发通知，env 带 HB_* 变量", () => {
    notify("echo ok", rec({ status: "failed", exitCode: 1 }));
    expect(spawnSyncMock).toHaveBeenCalledTimes(1);
    const opts = spawnSyncMock.mock.calls[0][2] as { env: Record<string, string> };
    expect(opts.env.HB_TASK_ID).toBe("hb_test_n1");
    expect(opts.env.HB_STATUS).toBe("failed");
    expect(opts.env.HB_EXIT_CODE).toBe("1");
  });

  it("同 harness 60s 窗口内第二次失败被抑制", () => {
    notify("echo ok", rec({ id: "t1", status: "failed" }));
    notify("echo ok", rec({ id: "t2", status: "failed" }));
    expect(spawnSyncMock).toHaveBeenCalledTimes(1);
  });

  it("不同 harness 不互相抑制", () => {
    notify("echo ok", rec({ id: "t1", harness: "opencode", status: "failed" }));
    notify("echo ok", rec({ id: "t2", harness: "dsh", status: "failed" }));
    expect(spawnSyncMock).toHaveBeenCalledTimes(2);
  });

  it("窗口过后再通知，HB_SUPPRESSED 带抑制计数", async () => {
    vi.useFakeTimers();
    try {
      notify("echo ok", rec({ id: "t1", status: "failed" }));
      notify("echo ok", rec({ id: "t2", status: "failed" }));
      notify("echo ok", rec({ id: "t3", status: "failed" }));
      vi.advanceTimersByTime(61_000);
      notify("echo ok", rec({ id: "t4", status: "failed" }));
      expect(spawnSyncMock).toHaveBeenCalledTimes(2);
      const opts = spawnSyncMock.mock.calls[1][2] as { env: Record<string, string> };
      expect(opts.env.HB_SUPPRESSED).toBe("2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("timeout 状态也触发通知", () => {
    notify("echo ok", rec({ status: "timeout" }));
    expect(spawnSyncMock).toHaveBeenCalledTimes(1);
  });

  it("送达失败时重试穿透（v0.4.2 兑底，最多3次尝试）", () => {
    spawnSyncMock.mockReturnValue({ status: 1, error: null }); // 模拟微信重连窗口内发送失败
    notify("echo ok", rec({ status: "failed" }));
    expect(spawnSyncMock).toHaveBeenCalledTimes(3);
  }, 15000); // 真实重试间隔 3s×2，放宽超时

  it("送达失败重试后成功则提前返回", () => {
    spawnSyncMock.mockReturnValueOnce({ status: 1, error: null }).mockReturnValueOnce({ status: 1, error: null }).mockReturnValue({ status: 0, error: null });
    notify("echo ok", rec({ status: "failed" }));
    expect(spawnSyncMock).toHaveBeenCalledTimes(3);
  }, 15000);
});

describe("节流抑制信息保全（v0.4.7）", () => {
  it("窗口内被抑制的 taskId 攒列表，下条告警带 HB_SUPPRESSED_IDS", () => {
    notify("echo ok", rec({ id: "t1", status: "failed" }));
    notify("echo ok", rec({ id: "t2", status: "failed" }));
    notify("echo ok", rec({ id: "t3", status: "failed" }));
    expect(spawnSyncMock).toHaveBeenCalledTimes(1);
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(61_000);
      notify("echo ok", rec({ id: "t4", status: "failed" }));
      expect(spawnSyncMock).toHaveBeenCalledTimes(2);
      const opts = spawnSyncMock.mock.calls[1][2] as { env: Record<string, string> };
      expect(opts.env.HB_SUPPRESSED).toBe("2");
      expect(opts.env.HB_SUPPRESSED_IDS).toBe("t2, t3");
    } finally {
      vi.useRealTimers();
    }
  });

  it("发出下条告警后抑制列表清空（再触发不带旧 id）", () => {
    notify("echo ok", rec({ id: "a1", status: "failed" }));
    notify("echo ok", rec({ id: "a2", status: "failed" }));
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(61_000);
      notify("echo ok", rec({ id: "a3", status: "failed" })); // 带 a2，发出后列表清空
      notify("echo ok", rec({ id: "a4", status: "failed" })); // 窗口内被抑制
      notify("echo ok", rec({ id: "a5", status: "failed" })); // 窗口内被抑制
      vi.advanceTimersByTime(61_000);
      notify("echo ok", rec({ id: "a6", status: "failed" })); // 只带 a4/a5，不带旧 a2
      const opts = spawnSyncMock.mock.calls[2][2] as { env: Record<string, string> };
      expect(opts.env.HB_SUPPRESSED).toBe("2");
      expect(opts.env.HB_SUPPRESSED_IDS).toBe("a4, a5");
      expect(opts.env.HB_SUPPRESSED_IDS).not.toContain("a2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("无抑制时不带 HB_SUPPRESSED_IDS（首次告警）", () => {
    notify("echo ok", rec({ status: "failed" }));
    const opts = spawnSyncMock.mock.calls[0][2] as { env: Record<string, string> };
    expect(opts.env.HB_SUPPRESSED_IDS).toBeUndefined();
    expect(opts.env.HB_SUPPRESSED).toBeUndefined();
  });

  it("抑制列表封顶 20 条（超出只记条数，防 env 膨胀）", () => {
    notify("echo ok", rec({ id: "first", status: "failed" }));
    for (let i = 1; i <= 25; i++) {
      notify("echo ok", rec({ id: `s${i}`, status: "failed" }));
    }
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(61_000);
      notify("echo ok", rec({ id: "last", status: "failed" }));
      const opts = spawnSyncMock.mock.calls[1][2] as { env: Record<string, string> };
      expect(opts.env.HB_SUPPRESSED).toBe("25");
      const ids = (opts.env.HB_SUPPRESSED_IDS as string).split(", ");
      expect(ids).toHaveLength(20);
      expect(ids[0]).toBe("s1");
      expect(ids[19]).toBe("s20");
      expect(opts.env.HB_SUPPRESSED_IDS).not.toContain("s21");
    } finally {
      vi.useRealTimers();
    }
  });

  it("不同 harness 的抑制列表互不串扰", () => {
    notify("echo ok", rec({ id: "h1t1", harness: "opencode", status: "failed" }));
    notify("echo ok", rec({ id: "h1t2", harness: "opencode", status: "failed" }));
    notify("echo ok", rec({ id: "h2t1", harness: "dsh", status: "failed" }));
    notify("echo ok", rec({ id: "h2t2", harness: "dsh", status: "failed" }));
    expect(spawnSyncMock).toHaveBeenCalledTimes(2);
    vi.useFakeTimers();
    try {
      vi.advanceTimersByTime(61_000);
      notify("echo ok", rec({ id: "h2t3", harness: "dsh", status: "failed" }));
      const opts = spawnSyncMock.mock.calls[2][2] as { env: Record<string, string> };
      expect(opts.env.HB_SUPPRESSED_IDS).toBe("h2t2");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("notify 成功通知（v0.4.4 长任务完成）", () => {
  it("时长达到阈值（默认 5min）推 task_success 通知，env 齐全", () => {
    notify(
      "echo ok",
      rec({ id: "s1", status: "success", durationMs: 400_000, tokensInput: 100, tokensOutput: 50 }),
    );
    expect(spawnMock).toHaveBeenCalledTimes(1);
    const opts = spawnMock.mock.calls[0][2] as { env: Record<string, string> };
    expect(opts.env.HB_ALERT).toBe("task_success");
    expect(opts.env.HB_TASK_ID).toBe("s1");
    expect(opts.env.HB_HARNESS).toBe("opencode");
    expect(opts.env.HB_DURATION).toBe("6m40s");
    expect(opts.env.HB_COST_TOKENS).toBe("150");
    expect(opts.env.HB_TIME).toBeTruthy();
  });

  it("短于阈值的成功维持静默", () => {
    notify("echo ok", rec({ id: "s2", status: "success", durationMs: 1000 }));
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("阈值显式配置生效", () => {
    notify(
      "echo ok",
      rec({ id: "s3", status: "success", durationMs: 2000 }),
      1000,
    );
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("阈值 ≤0 禁用成功通知", () => {
    notify(
      "echo ok",
      rec({ id: "s4", status: "success", durationMs: 400_000 }),
      0,
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("同一任务只发一次成功通知", () => {
    notify("echo ok", rec({ id: "s5", status: "success", durationMs: 400_000 }));
    notify("echo ok", rec({ id: "s5", status: "success", durationMs: 400_000 }));
    expect(spawnMock).toHaveBeenCalledTimes(1);
  });

  it("成功通知不参与失败节流：随后同 harness 失败照常通知", () => {
    notify("echo ok", rec({ id: "s6", status: "success", durationMs: 400_000 }));
    notify("echo ok", rec({ id: "s7", status: "failed" }));
    // v0.4.13：成功通知走异步 spawn，失败告警走 spawnSync —— 两个通道各 1 次
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(spawnSyncMock).toHaveBeenCalledTimes(1);
    const opts = spawnSyncMock.mock.calls[0][2] as { env: Record<string, string> };
    expect(opts.env.HB_ALERT).toBeUndefined();
    expect(opts.env.HB_STATUS).toBe("failed");
  });

  it("无 tokens 字段时不带 HB_COST_TOKENS", () => {
    notify("echo ok", rec({ id: "s8", status: "success", durationMs: 400_000 }));
    const opts = spawnMock.mock.calls[0][2] as { env: Record<string, string> };
    expect(opts.env.HB_COST_TOKENS).toBeUndefined();
  });
});

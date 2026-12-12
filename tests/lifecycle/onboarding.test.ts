/**
 * tests/lifecycle/onboarding.test.ts — v0.4.13 首次加载有感引导
 *
 * 覆盖：
 * ① enabled 关闭 → 不引导；② 标记文件已存在 → 不引导；③ 有可用 harness → 不引导；
 * ④ 开启+无标记+零可用 → 返回 reason；⑤ 标记写入后 JSON 可回读（ts/harnessProbe）；
 * ⑥ Quick Start 文案包含 README Quick Start / harness_doctor 指引词。
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  ONBOARDING_QUICKSTART,
  onboardingDonePath,
  onboardingMarkerExists,
  readOnboardingMarker,
  runOnboarding,
  shouldOnboard,
  writeOnboardingMarker,
} from "../../src/lifecycle/onboarding.js";

const dirs: string[] = [];
function tmpDataDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hb-onboarding-"));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) {
    const dir = dirs.pop() as string;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  vi.restoreAllMocks();
});

describe("shouldOnboard（纯判定）", () => {
  it("① enabled 关闭 → 不引导（undefined）", () => {
    expect(
      shouldOnboard({ enabled: false, stateFileExists: false, hasAvailableHarness: false }),
    ).toBeUndefined();
    expect(
      shouldOnboard({ enabled: undefined, stateFileExists: false, hasAvailableHarness: false }),
    ).toBeUndefined();
  });

  it("② 标记文件已存在 → 不引导", () => {
    expect(
      shouldOnboard({ enabled: true, stateFileExists: true, hasAvailableHarness: false }),
    ).toBeUndefined();
  });

  it("③ 有可用 harness → 不引导", () => {
    expect(
      shouldOnboard({ enabled: true, stateFileExists: false, hasAvailableHarness: true }),
    ).toBeUndefined();
  });

  it("④ 开启+无标记+零可用 → 返回 reason", () => {
    const r = shouldOnboard({ enabled: true, stateFileExists: false, hasAvailableHarness: false });
    expect(r).toBeDefined();
    expect(r?.reason).toContain("firstRun.onboarding");
    expect(r?.reason).toContain("harness");
  });
});

describe("writeOnboardingMarker / readOnboardingMarker（标记文件）", () => {
  it("⑤ 写入后内容可回读（JSON 含 ts/harnessProbe）", () => {
    const dir = tmpDataDir();
    expect(onboardingMarkerExists(dir)).toBe(false);
    writeOnboardingMarker(dir, "0/2 available");
    expect(onboardingMarkerExists(dir)).toBe(true);
    const raw = JSON.parse(readFileSync(onboardingDonePath(dir), "utf-8")) as Record<string, unknown>;
    expect(typeof raw.ts).toBe("string");
    expect(raw.harnessProbe).toBe("0/2 available");
    const parsed = readOnboardingMarker(dir);
    expect(parsed?.ts).toBe(raw.ts);
    expect(parsed?.harnessProbe).toBe("0/2 available");
  });
});

describe("runOnboarding（编排）", () => {
  it("有可用 harness → 只写标记不通知", async () => {
    const dir = tmpDataDir();
    const probe = vi.fn(async () => [
      { id: "opencode", healthy: true },
      { id: "dsh", healthy: false },
    ]);
    const spawnFn = vi.fn(() => ({ on: vi.fn() })) as never;
    const result = await runOnboarding(
      { dataDir: dir, notifyCommand: "echo ok", firstRun: { onboarding: true } },
      { probe: probe as never, spawnFn },
    );
    expect(result?.onboarded).toBe(false);
    expect(result?.markerWritten).toBe(true);
    expect(result?.harnessProbe).toBe("1/2 available");
    expect(readOnboardingMarker(dir)?.harnessProbe).toBe("1/2 available");
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("零可用 + notifyCommand 存在 → spawn 推送 onboarding + 写标记", async () => {
    const dir = tmpDataDir();
    const probe = vi.fn(async () => [
      { id: "opencode", healthy: false },
      { id: "dsh", healthy: false },
    ]);
    const on = vi.fn();
    const spawnFn = vi.fn(() => ({ on })) as never;
    const result = await runOnboarding(
      { dataDir: dir, notifyCommand: "echo ok", firstRun: { onboarding: true } },
      { probe: probe as never, spawnFn },
    );
    expect(result?.onboarded).toBe(true);
    expect(result?.markerWritten).toBe(true);
    expect(spawnFn).toHaveBeenCalledTimes(1);
    const call = (spawnFn as unknown as ReturnType<typeof vi.fn>).mock.calls[0] as unknown[];
    expect(call[0]).toBe("bash");
    const env = (call[2] as { env: Record<string, string> }).env;
    expect(env.HB_ALERT).toBe("onboarding");
    expect(env.HB_NOTIFY).toBe(ONBOARDING_QUICKSTART);
  });

  it("标记已存在 → 不再引导（幂等）", async () => {
    const dir = tmpDataDir();
    writeFileSync(onboardingDonePath(dir), '{"ts":"t","harnessProbe":"0/1 available"}\n');
    const probe = vi.fn(async () => [{ id: "opencode", healthy: false }]);
    const spawnFn = vi.fn(() => ({ on: vi.fn() })) as never;
    const result = await runOnboarding(
      { dataDir: dir, notifyCommand: "echo ok", firstRun: { onboarding: true } },
      { probe: probe as never, spawnFn },
    );
    expect(result?.onboarded).toBe(false);
    expect(result?.markerWritten).toBe(false);
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it("探测抛错（fail-safe）→ 也写标记，不抛出", async () => {
    const dir = tmpDataDir();
    const probe = vi.fn(async () => {
      throw new Error("network jitter");
    });
    const spawnFn = vi.fn(() => ({ on: vi.fn() })) as never;
    const result = await runOnboarding(
      { dataDir: dir, notifyCommand: "echo ok", firstRun: { onboarding: true } },
      { probe: probe as never, spawnFn },
    );
    expect(result?.markerWritten).toBe(true);
    expect(result?.onboarded).toBe(false);
    expect(readOnboardingMarker(dir)?.harnessProbe).toBe("probe-failed");
  });
});

describe("ONBOARDING_QUICKSTART（指引文案）", () => {
  it("⑥ 文案包含 README Quick Start / harness_doctor 指引词", () => {
    expect(ONBOARDING_QUICKSTART).toContain("Quick Start");
    expect(ONBOARDING_QUICKSTART).toContain("harness_doctor");
    expect(ONBOARDING_QUICKSTART).toContain("opencode serve");
    expect(ONBOARDING_QUICKSTART).toContain("dsh");
    expect(ONBOARDING_QUICKSTART).toContain("notifyCommand");
    expect(ONBOARDING_QUICKSTART).toContain("successNotifyMinDurationMs");
  });
});

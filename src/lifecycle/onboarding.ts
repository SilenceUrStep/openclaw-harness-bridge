/**
 * lifecycle/onboarding.ts — v0.4.13 首次加载有感引导
 *
 * 背景外部用户装完插件是「静默」的：不会主动扫描环境。本模块在
 * firstRun.onboarding 开启时，于首次加载探测 harness 可用性；若全部
 * 不可用，经 notifyCommand 推送一条 Quick Start 指引（仅一次）。
 *
 * fail-safe 约定：探测完成后无论结果如何都写入
 * <dataDir>/onboarding-done.json 标记（探测失败也写，避免网络抖动
 * 导致反复打扰用户）；标记存在即不再引导。
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BridgeConfig } from "../core/adapters.js";
import { probeAllAdapters } from "./health.js";

/** v0.4.13 Quick Start 指引文案（经 notifyCommand 的 HB_ALERT=onboarding 推送） */
export const ONBOARDING_QUICKSTART = [
  "[harness-bridge] 首次加载体检：未检测到任何可用 harness（opencode/dsh 等）。",
  "Quick Start（README「Quick Start」章节）：",
  "1. 启动 opencode serve（默认端口 4096），或安装 dsh 并确认其在 PATH 中；",
  "2. 配置 notifyCommand（后台任务完成/告警经它推送）；",
  "3. 短任务后台派发有完成信号静默风险，可用 successNotifyMinDurationMs 调整成功通知门槛（≤0 禁用成功通知）；",
  "4. 随时可用 harness_doctor 工具体检环境（配置键见 docs/config-reference.md）。",
].join("\n");

/** 引导标记文件名（写入 <dataDir>/ 下） */
export const ONBOARDING_MARKER_FILE = "onboarding-done.json";

export interface OnboardingCheckInput {
  /** firstRun.onboarding 显式开启（true 才可能引导） */
  enabled?: boolean;
  /** 标记文件已存在（引导过了） */
  stateFileExists: boolean;
  /** probeAllAdapters 结果中存在可用 harness */
  hasAvailableHarness: boolean;
}

/**
 * 纯判定：是否需要引导。
 * enabled 开启 && 标记文件不存在 && 零可用 harness → 返回 reason；否则 undefined。
 */
export function shouldOnboard(
  input: OnboardingCheckInput,
): { reason: string } | undefined {
  if (input.enabled !== true) return undefined;
  if (input.stateFileExists) return undefined;
  if (input.hasAvailableHarness) return undefined;
  return { reason: "firstRun.onboarding 开启且首次加载探测零可用 harness" };
}

/** 标记文件路径 */
export function onboardingDonePath(dataDir: string): string {
  return path.join(dataDir, ONBOARDING_MARKER_FILE);
}

/** 标记文件是否已存在 */
export function onboardingMarkerExists(dataDir: string): boolean {
  return existsSync(onboardingDonePath(dataDir));
}

/**
 * 写引导标记（fail-safe：探测失败也写，避免反复打扰）。
 * 内容：{ ts, harnessProbe }（探测摘要字符串）。
 */
export function writeOnboardingMarker(
  dataDir: string,
  harnessProbe: string,
): void {
  try {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      onboardingDonePath(dataDir),
      JSON.stringify({ ts: new Date().toISOString(), harnessProbe }, null, 2) + "\n",
    );
  } catch (err) {
    console.warn(
      `[harness-bridge] onboarding 标记写入失败（忽略）: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** 读取标记内容（用于测试/诊断；不存在或损坏返回 undefined） */
export function readOnboardingMarker(
  dataDir: string,
): { ts: string; harnessProbe: string } | undefined {
  try {
    const raw = readFileSync(onboardingDonePath(dataDir), "utf-8");
    const parsed = JSON.parse(raw) as { ts?: unknown; harnessProbe?: unknown };
    if (typeof parsed.ts === "string" && typeof parsed.harnessProbe === "string") {
      return { ts: parsed.ts, harnessProbe: parsed.harnessProbe };
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export interface OnboardingResult {
  /** 是否触发了引导（推送了 Quick Start） */
  onboarded: boolean;
  /** 探测摘要（如 "0/3 available"） */
  harnessProbe: string;
  /** 标记是否写入成功 */
  markerWritten: boolean;
}

/**
 * 引导编排（异步，fire-and-forget；失败只 console.warn，不影响主功能）：
 * 标记存在 → 只补写探测摘要不引导；零可用 && notifyCommand 存在 → spawn 推送；
 * 最终写标记。
 */
export async function runOnboarding(
  cfg: BridgeConfig & { notifyCommand?: string },
  deps: {
    probe?: typeof probeAllAdapters;
    spawnFn?: typeof spawn;
  } = {},
): Promise<OnboardingResult | undefined> {
  const dataDir = cfg.dataDir ?? path.join(
    process.env.HOME ?? "~",
    ".openclaw",
    "harness-bridge",
  );
  try {
    const probe = deps.probe ?? probeAllAdapters;
    const statuses = await probe(cfg);
    const available = statuses.filter((s) => s.healthy).length;
    const harnessProbe = `${available}/${statuses.length} available`;
    const markerExists = onboardingMarkerExists(dataDir);
    const need = shouldOnboard({
      enabled: cfg.firstRun?.onboarding,
      stateFileExists: markerExists,
      hasAvailableHarness: available > 0,
    });
    if (need && !markerExists && cfg.notifyCommand) {
      const spawnFn = deps.spawnFn ?? spawn;
      const child = spawnFn("bash", ["-c", cfg.notifyCommand], {
        timeout: 15000,
        env: {
          ...process.env,
          HB_ALERT: "onboarding",
          HB_NOTIFY: ONBOARDING_QUICKSTART,
          HB_TIME: new Date().toISOString(),
        },
        stdio: "ignore",
      });
      child.on("error", (err) => {
        console.warn(`[harness-bridge] onboarding 通知失败（忽略）: ${err.message}`);
      });
    }
    if (markerExists) {
      return { onboarded: false, harnessProbe, markerWritten: false };
    }
    writeOnboardingMarker(dataDir, harnessProbe);
    return {
      onboarded: Boolean(need) && Boolean(cfg.notifyCommand),
      harnessProbe,
      markerWritten: true,
    };
  } catch (err) {
    // fail-safe：探测抛错也写标记，避免网络抖动反复打扰
    console.warn(
      `[harness-bridge] onboarding 探测失败（写标记跳过）: ${err instanceof Error ? err.message : String(err)}`,
    );
    try {
      writeOnboardingMarker(dataDir, "probe-failed");
      return { onboarded: false, harnessProbe: "probe-failed", markerWritten: true };
    } catch {
      return undefined;
    }
  }
}

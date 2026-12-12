import { describe, expect, it } from "vitest";
import {
  buildThinShellResponse,
  deriveTaskLabel,
  isThinShellTarget,
  resolveDelegateBackend,
  translateDelegatePrompt,
  type ThinShellRequest,
} from "../../src/runner/thin-shell.js";
import type { BridgeConfig } from "../../src/core/adapters.js";

function baseReq(overrides?: Partial<ThinShellRequest>): ThinShellRequest {
  return {
    adapterId: "opencode",
    prompt: "修复登录 bug 并补单测",
    wait: false,
    worktreeRequested: false,
    ...overrides,
  };
}

describe("isThinShellTarget（v0.5-phase2 RFC T2.2 薄壳目标白名单）", () => {
  it("opencode 命中薄壳白名单", () => {
    expect(isThinShellTarget("opencode")).toBe(true);
  });

  it("dsh / echo / 未知 adapter 不走薄壳（维持原 runner 链路）", () => {
    expect(isThinShellTarget("dsh")).toBe(false);
    expect(isThinShellTarget("echo")).toBe(false);
    expect(isThinShellTarget("claude-code")).toBe(false);
    expect(isThinShellTarget("no-such")).toBe(false);
  });
});

describe("deriveTaskLabel", () => {
  it("取首个非空行并折叠空白", () => {
    expect(deriveTaskLabel("\n  修复  登录 bug \n第二行")).toBe("修复 登录 bug");
  });

  it("超长截断到 40 字符加省略号", () => {
    const long = "x".repeat(50);
    const label = deriveTaskLabel(long);
    expect(label.length).toBe(41);
    expect(label.endsWith("…")).toBe(true);
  });

  it("空 prompt 兜底占位", () => {
    expect(deriveTaskLabel("   \n")).toBe("（空任务）");
  });
});

describe("translateDelegatePrompt（指令翻译）", () => {
  it("原 prompt 全文保留并追加收尾要求", () => {
    const out = translateDelegatePrompt("修复登录 bug");
    expect(out.startsWith("修复登录 bug")).toBe(true);
    expect(out).toContain("结果小结");
    expect(out).toContain("harness-bridge 委派任务");
  });

  it("prompt 首尾空白被修剪，正文不被改写", () => {
    const body = "line1\nline2 缩进  保持";
    const out = translateDelegatePrompt(`  ${body}  `);
    expect(out.startsWith("line1\nline2 缩进  保持")).toBe(true);
  });

  it("空 prompt 原样返回", () => {
    expect(translateDelegatePrompt("  ")).toBe("");
  });
});

describe("resolveDelegateBackend（v0.5-phase2 RFC T2.3 委派后端双轨）", () => {
  it("未配置 delegate = official-acp（编码默认值）", () => {
    expect(resolveDelegateBackend({})).toBe("official-acp");
    expect(resolveDelegateBackend({ delegate: {} })).toBe("official-acp");
    expect(resolveDelegateBackend({ delegate: { backend: "official-acp" } })).toBe("official-acp");
  });

  it("显式 plugin-runner 为配置回退", () => {
    expect(resolveDelegateBackend({ delegate: { backend: "plugin-runner" } })).toBe("plugin-runner");
  });

  it("双轨切换判定：official-acp + opencode 目标 → 薄壳；其余组合走原 runner 链路", () => {
    const thinShell = (cfg: BridgeConfig, harness: string) =>
      resolveDelegateBackend(cfg) === "official-acp" && isThinShellTarget(harness);
    expect(thinShell({}, "opencode")).toBe(true);
    expect(thinShell({}, "dsh")).toBe(false);
    expect(thinShell({ delegate: { backend: "plugin-runner" } }, "opencode")).toBe(false);
    expect(thinShell({ delegate: { backend: "plugin-runner" } }, "dsh")).toBe(false);
  });
});

describe("buildThinShellResponse（参数整形）", () => {
  it("基础整形：runtime/agentId/task/label 齐备，instruction 指向 sessions_spawn", () => {
    const res = buildThinShellResponse(baseReq());
    expect(res.dispatch).toBe("official-acp");
    expect(res.thinShell).toBe(true);
    expect(res.spawn.tool).toBe("sessions_spawn");
    expect(res.spawn.params.runtime).toBe("acp");
    expect(res.spawn.params.agentId).toBe("opencode");
    expect(res.spawn.params.task).toContain("修复登录 bug");
    expect(res.spawn.params.label).toBe("修复登录 bug 并补单测");
    expect(res.spawn.params.runTimeoutSeconds).toBeUndefined();
    expect(res.spawn.params.cwd).toBeUndefined();
    expect(res.instruction).toContain("sessions_spawn");
    expect(res.instruction).toContain("official-subagent");
    expect(res.instruction).toContain("harness_status");
    // v0.5-comm：指令带 corrId 指引（spawn receipt runId → mailbox_fetch 拉取）
    expect(res.instruction).toContain("corrId");
    expect(res.instruction).toContain("mailbox_fetch");
  });

  it("cwd / 超时整形：timeoutMs 换算为秒（45min→2700）", () => {
    const res = buildThinShellResponse(
      baseReq({ cwd: "/Users/liguanhua/code_project/demo", timeoutMs: 2_700_000 }),
    );
    expect(res.spawn.params.cwd).toBe("/Users/liguanhua/code_project/demo");
    expect(res.spawn.params.runTimeoutSeconds).toBe(2700);
  });

  it("timeoutMs 非法或 ≤0 时不输出 runTimeoutSeconds（0=官方禁用超时语义不误触）", () => {
    expect(
      buildThinShellResponse(baseReq({ timeoutMs: 0 })).spawn.params.runTimeoutSeconds,
    ).toBeUndefined();
    expect(
      buildThinShellResponse(baseReq({ timeoutMs: Number.NaN })).spawn.params.runTimeoutSeconds,
    ).toBeUndefined();
  });

  it("wait=true 降级：异步派发写 notes，不阻断整形", () => {
    const res = buildThinShellResponse(baseReq({ wait: true }));
    expect(res.notes.join("\n")).toContain("wait=true 已降级");
    expect(res.spawn.params.runtime).toBe("acp");
  });

  it("worktree=true 忽略并注记（官方 ACP 不支持 worktree）", () => {
    const res = buildThinShellResponse(baseReq({ worktreeRequested: true }));
    expect(res.notes.join("\n")).toContain("worktree=true 已忽略");
    expect(res.spawn.params.cwd).toBeUndefined();
  });

  it("retryOf → ACP resume 翻译（优先于显式 resumeSessionId）并注记", () => {
    const res = buildThinShellResponse(
      baseReq({ retryResumeSessionId: "ses_old123", resumeSessionId: "ses_explicit" }),
    );
    expect(res.spawn.params.resumeSessionId).toBe("ses_old123");
    expect(res.notes.join("\n")).toContain("resumeSessionId=ses_old123");
  });

  it("显式 resumeSessionId 透传（无 retryOf 时）", () => {
    const res = buildThinShellResponse(baseReq({ resumeSessionId: "ses_explicit" }));
    expect(res.spawn.params.resumeSessionId).toBe("ses_explicit");
    expect(res.notes.join("\n")).not.toContain("retryOf");
  });

  it("globalWorkspace 兜底 cwd 写注记；serve 默认目录提示显式传 cwd", () => {
    const withGlobal = buildThinShellResponse(
      baseReq({ cwd: "/ws/fallback", cwdSource: "globalWorkspace" }),
    );
    expect(withGlobal.notes.join("\n")).toContain("globalWorkspace 兜底");
    const serveDefault = buildThinShellResponse(baseReq({ cwdSource: "serve_default" }));
    expect(serveDefault.notes.join("\n")).toContain("官方 agent 工作区默认目录");
    const explicit = buildThinShellResponse(baseReq({ cwd: "/x", cwdSource: "explicit" }));
    expect(explicit.notes).toHaveLength(0);
  });

  it("双轨关联锚点：label 与官方采集器投影的台账 title 同源（spawn.params.label 存在）", () => {
    const res = buildThinShellResponse(baseReq());
    // 官方采集器 trackSpawn：title = event.label —— 薄壳 label 必须进 spawn.params
    expect(res.spawn.params).toHaveProperty("label");
  });
});

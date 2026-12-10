import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  bindTaskId,
  extractSessionIdFromResult,
  parseEntryTime,
  pruneFinished,
  registerDispatch,
  shouldRegisterExec,
} from "../../src/assistant/taskboard-auto.js";

const dirs: string[] = [];

afterAll(() => {
  for (const d of dirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function tmpTaskboard(initial: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hb-tba-exec-"));
  dirs.push(dir);
  const file = path.join(dir, "taskboard.md");
  writeFileSync(file, initial);
  return file;
}

/** 生成本地时间 MM-DD HH:MM（用于构造 exec 条目时间戳） */
function stamp(ms: number): string {
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

describe("shouldRegisterExec（v0.4.15 exec 后台判定）", () => {
  it("background=true 登记", () => {
    expect(shouldRegisterExec({ background: true })).toBe(true);
  });

  it("yieldMs>0 登记", () => {
    expect(shouldRegisterExec({ yieldMs: 800 })).toBe(true);
  });

  it("同步 exec（background=false 且无 yieldMs）不登记", () => {
    expect(shouldRegisterExec({ background: false })).toBe(false);
    expect(shouldRegisterExec({})).toBe(false);
    expect(shouldRegisterExec(undefined)).toBe(false);
  });

  it("yieldMs=0 视为同步不登记", () => {
    expect(shouldRegisterExec({ yieldMs: 0 })).toBe(false);
  });
});

describe("registerDispatch exec 条目（v0.4.15）", () => {
  it("exec 条目带 MM-DD 日期戳，摘要截 40 字", () => {
    const file = tmpTaskboard("# t\n");
    const command = `sleep 120 ${"很长的后台命令".repeat(8)}`;
    const key = registerDispatch(file, "exec", command, { snippetLength: 40, withDate: true });
    expect(key).toBeTruthy();
    const text = readFileSync(file, "utf8");
    expect(text).toContain("## 🤖 自动登记");
    expect(text).toMatch(/- \[auto:pending:\w+\] exec·.{1,41}…（\d{2}-\d{2} \d{2}:\d{2}派发）/);
  });

  it("bindTaskId 复用：exec 条目绑定会话句柄为 [auto:exec:<sessionId>]", () => {
    const file = tmpTaskboard("# t\n");
    const key = registerDispatch(file, "exec", "sleep 120", { snippetLength: 40, withDate: true }) as string;
    expect(bindTaskId(file, key, "exec:sess-abc123")).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("[auto:exec:sess-abc123]");
    expect(text).not.toContain(`[auto:pending:${key}]`);
  });

  it("parseEntryTime 能解析 exec 日期戳", () => {
    const now = Date.now();
    const t = parseEntryTime(`- [auto:exec:s1] exec·cmd（${stamp(now - 3600_000)}派发）`, now);
    expect(t).not.toBeNull();
    expect(Math.abs((now - 3600_000) - (t as number))).toBeLessThan(60_000);
  });
});

describe("extractSessionIdFromResult（v0.4.15）", () => {
  it("details.sessionId", () => {
    expect(extractSessionIdFromResult({ details: { sessionId: "s1" } })).toBe("s1");
  });

  it("顶层 sessionId", () => {
    expect(extractSessionIdFromResult({ sessionId: "s2" })).toBe("s2");
  });

  it("content JSON 字符串", () => {
    expect(extractSessionIdFromResult({ content: '{"sessionId":"s3"}' })).toBe("s3");
  });

  it("content 数组内 text JSON", () => {
    expect(
      extractSessionIdFromResult({ content: [{ type: "text", text: '{"sessionId":"s4"}' }] }),
    ).toBe("s4");
  });

  it("取不到返回 null", () => {
    expect(extractSessionIdFromResult({})).toBeNull();
    expect(extractSessionIdFromResult(undefined)).toBeNull();
    expect(extractSessionIdFromResult({ content: "no json" })).toBeNull();
  });
});

describe("pruneFinished exec 24h 时间兜底（v0.4.15）", () => {
  it("超 24h 先追加超期核销标记，下一轮再移除（不静默删除）", () => {
    const now = Date.now();
    const old = stamp(now - 30 * 3600_000);
    const file = tmpTaskboard(
      `# t\n\n## 🤖 自动登记\n\n- [auto:exec:old] exec·sleep 120（${old}派发）\n`,
    );
    const first = pruneFinished(file, new Set(), { now });
    expect(first).toBe(0);
    let text = readFileSync(file, "utf8");
    expect(text).toContain("[auto:exec:old]");
    expect(text).toContain("（超期自动核销）");

    const second = pruneFinished(file, new Set(), { now });
    expect(second).toBe(1);
    text = readFileSync(file, "utf8");
    expect(text).not.toContain("[auto:exec:old]");
  });

  it("未超 24h 的 exec 条目保留（不依赖 aliveTaskIds）", () => {
    const now = Date.now();
    const fresh = stamp(now - 60_000);
    const file = tmpTaskboard(
      `# t\n\n## 🤖 自动登记\n\n- [auto:exec:fresh] exec·sleep 5（${fresh}派发）\n`,
    );
    expect(pruneFinished(file, new Set(), { now })).toBe(0);
    expect(readFileSync(file, "utf8")).toContain("[auto:exec:fresh]");
  });

  it("harness 条目行为不变：终态移除、pending/alive 保留", () => {
    const file = tmpTaskboard(
      "# t\n\n## 🤖 自动登记\n\n- [auto:hb_done1] 已完成\n- [auto:pending:xyz] 派发中\n- [auto:hb_alive1] 运行中\n",
    );
    expect(pruneFinished(file, new Set(["hb_alive1"]))).toBe(1);
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain("hb_done1");
    expect(text).toContain("[auto:pending:xyz]");
    expect(text).toContain("hb_alive1");
  });
});

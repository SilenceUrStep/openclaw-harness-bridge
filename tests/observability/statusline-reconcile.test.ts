import { afterAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildStatusLine,
  countOverdueWaiting,
  reconcileAutoSection,
} from "../../src/observability/statusline.js";
import { openLedgerAt } from "../../src/core/ledger.js";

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

function tmpDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "hb-sl-reconcile-"));
  dirs.push(dir);
  return dir;
}

function stamp(ms: number): string {
  const d = new Date(ms);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

function dateOnly(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

describe("reconcileAutoSection（v0.4.15 状态行双源自愈）", () => {
  it("清理台账非 running 的漂移条目，保留 running/pending/fresh exec", () => {
    const dir = tmpDir();
    const dbPath = path.join(dir, "ledger.db");
    const ledger = openLedgerAt(dbPath);
    ledger.append({
      id: "hb_run1",
      harness: "opencode",
      prompt: "运行中",
      status: "running",
      pid: process.pid,
      startedAt: new Date().toISOString(),
    });
    ledger.append({
      id: "hb_done1",
      harness: "opencode",
      prompt: "已完成",
      status: "success",
      startedAt: new Date().toISOString(),
    });
    const now = Date.now();
    const tb = path.join(dir, "taskboard.md");
    writeFileSync(
      tb,
      [
        "# t",
        "",
        "## 🤖 自动登记",
        "",
        "- [auto:hb_run1] opencode·运行中",
        "- [auto:hb_done1] opencode·已完成",
        "- [auto:pending:abc] opencode·派发中",
        `- [auto:exec:fresh] exec·sleep 5（${stamp(now - 60_000)}派发）`,
        `- [auto:exec:old] exec·sleep 999（${stamp(now - 30 * 3600_000)}派发）`,
        "",
        "## 🧑 等拍板 / 等外部条件",
        "",
        "- ⏳ [waiting:owner] 等老李（01-01）",
        "- [auto:hb_dead_in_waiting] 等拍板段里长得像自动条目的行",
        "",
      ].join("\n"),
    );

    // alive 集合故意留空：hb_run1 靠台账 running 状态保留
    const removed = reconcileAutoSection(tb, new Set(), dbPath, { now });
    expect(removed).toBe(2); // hb_done1 + old exec
    const text = readFileSync(tb, "utf8");
    expect(text).toContain("[auto:hb_run1]");
    expect(text).not.toContain("[auto:hb_done1]");
    expect(text).toContain("[auto:pending:abc]");
    expect(text).toContain("[auto:exec:fresh]");
    expect(text).not.toContain("[auto:exec:old]");
    // 等拍板段永不触碰
    expect(text).toContain("[waiting:owner]");
    expect(text).toContain("[auto:hb_dead_in_waiting]");
    rmSync(dir, { recursive: true, force: true });
  });

  it("台账不可读时 fail-safe 保留条目（不误删）", () => {
    const dir = tmpDir();
    const tb = path.join(dir, "taskboard.md");
    writeFileSync(tb, "## 🤖 自动登记\n\n- [auto:hb_x] opencode·任务\n");
    // 损坏的台账文件：读取抛错 → unknown → 不误删
    const badDb = path.join(dir, "ledger.db");
    writeFileSync(badDb, "this is not a sqlite database");
    expect(reconcileAutoSection(tb, new Set(), badDb)).toBe(0);
    expect(readFileSync(tb, "utf8")).toContain("[auto:hb_x]");
    rmSync(dir, { recursive: true, force: true });
  });

  it("无自动登记段时不动文件", () => {
    const dir = tmpDir();
    const tb = path.join(dir, "taskboard.md");
    const original = "# t\n\n## 🧑 等拍板\n\n- ⏳ 等飞鸽（01-01）\n";
    writeFileSync(tb, original);
    expect(reconcileAutoSection(tb, new Set(), undefined)).toBe(0);
    expect(readFileSync(tb, "utf8")).toBe(original);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("countOverdueWaiting（v0.4.15 等拍板段超期统计）", () => {
  it("统计超过 7 天的日期括注条目，无日期跳过", () => {
    const now = new Date(2026, 11, 11, 12, 0, 0).getTime();
    const dir = tmpDir();
    const tb = path.join(dir, "taskboard.md");
    writeFileSync(
      tb,
      [
        "## 🧑 等拍板 / 等外部条件",
        "",
        `- ⏳ [waiting:owner] 等老李（${dateOnly(now - 10 * 24 * 3600_000)}）`,
        `- ⏳ [waiting:pigeon] 等飞鸽（${dateOnly(now - 2 * 24 * 3600_000)}）`,
        "- 无日期条目跳过",
        "",
        "## 🤖 自动登记",
        "",
        `- [auto:exec:x] exec·cmd（${stamp(now - 30 * 24 * 3600_000)}派发）`,
        "",
      ].join("\n"),
    );
    // 只统计等拍板段，自动登记段即使有旧日期也不计
    expect(countOverdueWaiting(tb, { now })).toBe(1);
    rmSync(dir, { recursive: true, force: true });
  });

  it("buildStatusLine 尾部追加超期提醒（不改原格式）", () => {
    const now = new Date(2026, 11, 11, 12, 0, 0).getTime();
    const dir = tmpDir();
    const tb = path.join(dir, "taskboard.md");
    writeFileSync(
      tb,
      `## 🧑 等拍板 / 等外部条件\n\n- ⏳ 等 ODS（${dateOnly(now - 8 * 24 * 3600_000)}）\n`,
    );
    // buildStatusLine 内部用 Date.now()：需要真实时间，这里改成相对当前时间写入
    const realNow = Date.now();
    writeFileSync(
      tb,
      `## 🧑 等拍板 / 等外部条件\n\n- ⏳ 等 ODS（${dateOnly(realNow - 8 * 24 * 3600_000)}）\n`,
    );
    expect(buildStatusLine({ taskboardFile: tb })).toBe(
      "后台任务：无（1 条等待项超 7 天待复核）",
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it("无超期条目时不追加后缀", () => {
    const realNow = Date.now();
    const dir = tmpDir();
    const tb = path.join(dir, "taskboard.md");
    writeFileSync(
      tb,
      `## 🧑 等拍板\n\n- ⏳ 等飞鸽（${dateOnly(realNow - 24 * 3600_000)}）\n`,
    );
    expect(buildStatusLine({ taskboardFile: tb })).toBe("后台任务：无");
    rmSync(dir, { recursive: true, force: true });
  });
});

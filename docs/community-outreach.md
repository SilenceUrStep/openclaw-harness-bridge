# 社区推荐文案（三处投放，按帖子语境定制）

> 用法：每段是针对一个具体帖子的评论草稿。发之前确认已用 SilenceUrStep 账号登录 GitHub。
> 通用原则：先回应帖子本身的痛点（证明读过内容），再自然引出 harness-bridge，最后给可验证的入口。
> 不要复制粘贴同一段话到多个帖子——会被判定 spam（Octopus issue 里 ClawKingAI 就被 Hidden as spam 了）。

---

## ① Octopus Orchestrator issue（#64435，已关闭 as not-planned → 指向 ClawHub 插件路径）

**定位**：这不是推荐帖，是「同路线战友的信息补齐」。Octopus 走了 core 内嵌路线被官方关闭并明确指示插件路径——你的 harness-bridge 正是走了官方指示的路且已在 ClawHub 可装。这条评论的价值是给所有被 issue 关闭指引到 ClawHub 的用户一个「现成的任务级编排插件」答案。

```markdown
Chiming in as the author of a plugin that took the path this issue was closed with.

**TL;DR: the task-level orchestration layer the closing note points to already exists as a ClawHub plugin — I built one.**

[`openclaw-plugin-harness-bridge`](https://github.com/SilenceUrStep/openclaw-harness-bridge) (v0.4.13, running in production since October) covers the task-level orchestration layer Octopus proposed, with a deliberately smaller surface:

- **Declarative adapters** (JSON, not code) for OpenCode / Claude Code / Codex CLI / DSH — one file onboards a new harness, no plugin code changes
- **Event-level SQLite ledger** (`task` + `task_event`, WAL) with cost/token accounting — the durable tracking Octopus called "mission state", plus `lost-sweep` for crashed runners
- **taskType → harness routing** with retry + fallback chains, every decision recorded
- **Human-in-the-loop permission approvals** for OpenCode http tasks (`harness_permission` list/reply, pending-expiry auto-reject)
- **Terminal-state wake** for the orchestrating agent via `openclaw system event`

Where it deliberately differs from the Octopus proposal: no mission/grip DAG, no ELO games, no multi-strategy execution — those are powerful but heavy. harness-bridge optimizes for "my assistant delegates to 2–3 harnesses across days and I want the ledger, alerts, and approvals to just work" rather than parallel agent swarms.

Two things from this thread that influenced its design (credit to @CorellisOrg's production notes):
- governance ≠ orchestration — the permission ask channel exists precisely because "spawn the right agent" and "should it be allowed to" are different problems
- terminal-state detection is where time goes — the `qua.end`-style settlement metrics (tokens/bytes/interval buckets) exist because "unknown" state is the expensive one

Install: `openclaw plugins install clawhub:openclaw-plugin-harness-bridge`

Happy to cross-link from the Octopus README if useful — the two are complementary (Octopus = parallel swarm execution inside one mission; harness-bridge = long-running task ledger + routing across harnesses).
```

---

## ② cc-relay issue（#58463，open——正是"用户被迫造脆弱桥接"的痛点现场）

**定位**：这个 issue 是 harness-bridge 最精准的目标用户聚集地（想从 OpenClaw 委派给外部 coding agent 的人）。评论重点是"你手搓的东西我做成插件了"。

```markdown
This is exactly the gap [`openclaw-plugin-harness-bridge`](https://github.com/SilenceUrStep/openclaw-harness-bridge) fills — sharing here since the fragile custom bridges described in this issue (shell scripts, exec tools, SOUL.md hacks) are what it replaces.

What it gives you over a hand-rolled bridge:

- **Declarative adapters**: OpenCode / Claude Code / Codex CLI / DSH onboard via one JSON file each — binary path, version check, delegate/resume argv templates, session ID pattern. No plugin code.
- **Durable ledger**: every delegated task lands in a SQLite WAL ledger (`task` + `task_event`) with cost/token accounting — the "structured results back" this issue asks for, with a 30-day event timeline you can query per task.
- **taskType routing + fallback**: `coding → opencode`, `analysis → dsh` style rules with same-harness retry and degradation chains.
- **Human-in-the-loop approvals**: when an OpenCode task blocks on a permission ask, the plugin surfaces it (`harness_permission list/reply`) instead of silently hanging — the biggest "where did my task go" killer in practice.
- **Terminal-state wake**: on task completion, injects a wake line into your orchestrating agent (`openclaw system event`) so it picks up the result and continues — opt-in.

Running in production since October (v0.4.13). Install:

```
openclaw plugins install clawhub:openclaw-plugin-harness-bridge
```

Docs cover the adapter schema, config reference, and the ledger/permission model. Feedback welcome — especially from anyone bridging harnesses beyond the four built-ins.
```

---

## ③ Reddit r/ClaudeCode「Are you all still managing multiple agent sessions manually?」帖

**定位**：用户自发吐槽手动管理多会话——推荐语气要轻（Reddit 反感营销腔），以"我build了个东西解决了同款问题"的口吻。

```markdown
This thread describes exactly why I built [harness-bridge](https://github.com/SilenceUrStep/openclaw-harness-bridge) — an OpenClaw plugin for managing a fleet of coding agents (OpenCode, Claude Code, Codex CLI) without manually juggling terminals.

The part of your workflow it replaces: dispatch a task from your assistant (WeChat/Telegram/whatever channel), it lands in a SQLite ledger with status/cost/token tracking, you get alerted on failure (with the actual failure reason and log path, not just "exit code 1"), and the orchestrating agent gets woken up to pick up results. Long tasks get worktree isolation so nothing touches your main branch.

It's task-level (delegation + ledger + routing + alerts), not session-level — if you just want tmux panes, that's fine too. But if you're at the "4-5 parallel sessions and I've lost track of which one needs attention" stage, that's where it earns its keep.

MIT, running in production since October. Repo: https://github.com/SilenceUrStep/openclaw-harness-bridge
```

---

## 投放策略备注

| 帖子 | 时机 | 语气权重 |
|---|---|---|
| ① #64435 | 任何时间（已关闭但被搜索引擎索引，是"OpenClaw 多 agent 编排"的搜索入口页） | 技术+克制，重在信息补齐 |
| ② #58463 | 任何时间（open 状态，正是目标用户订阅的帖子） | 最直接（这个 issue 就是产品定位原文） |
| ③ Reddit | 帖子新回复活时或有新吐槽帖时 | 最轻，个人经验口吻 |
| ④ 每逢 OpenClaw release 性能相关文章（senx.ai 等） | 发布后一周内 | 可写"编排插件的性能实践"作为内容营销 |

**防 spam 要点**：三处文案完全不同；都在回应帖子内容而非空推；带具体技术细节和诚实的局限说明（Octopus 有而 harness-bridge 没有的功能也明说了）；不留联系邮箱。


---

## 投放执行记录（2026-12-03）

| Issue | 状态 | 评论链接 | 定位 |
|---|---|---|---|
| #203425 委派任务网关重启后 stall | open（2026-11 生产痛点：22 次 stall/20 次重启） | [评论](https://github.com/openclaw/openclaw/issues/203425#issuecomment-7370585144) | lost-sweep + ledger + 终态唤醒 = 该 stall 模式的生产缓解方案 |
| #198307 Delegated child completion 缺 delivery receipt/ACK | open（regression） | [评论](https://github.com/openclaw/openclaw/issues/198307#issuecomment-7370592620) | 网关外独立台账 = ACK 关联的解法 |
| #117575 Agent 报进度但不继续 multi-step | open | [评论](https://github.com/openclaw/openclaw/issues/117575#issuecomment-7370600068) | wakeAgent 终态唤醒注入 + 外部台账 |
| #160990 subagent 运行时丢失 live progress | open | [评论](https://github.com/openclaw/openclaw/issues/160990#issuecomment-7370607744) | message_sending 状态行 hook 的数据源模式 |

#58463 / #62581 / #10010 / #64435 均已关闭+锁定（官方统一指向 ClawHub 插件路径），不可评论——但它们仍是搜索引擎的入口页。
四个活 issue 的评论都以「生产缓解方案」姿态写（先回应 issue 的具体痛点，再给已验证的插件解法），并标注与上游修复可组合。

**累计投放：17 条评论，覆盖 16 个活跃 issue，全部以 SilenceUrStep 身份发布。**

**后续观察**：①评论的 reaction（👍）数量 = 痛点共鸣度 ②ClawHub 下载量变化（投放后 1-2 周）③这些 issue 被 OpenClaw 修复关闭时，可在关闭评论中确认 harness-bridge 兼容。

| #44925 Subagent completion silently lost（31c 重量级帖：no retry/no notification/no auto-restart） | open | [评论](https://github.com/openclaw/openclaw/issues/44925#issuecomment-7370806708) | 四层缓解栈：外部台账+lost-sweep+终态唤醒+权限审批（对应帖内 Pattern 1-3） |
| #204551 Subagent completion results expire instead of staying owed | open（owed 语义帖） | [评论](https://github.com/openclaw/openclaw/issues/204551#issuecomment-7370820181) | 外部台账实现 owed-until-delivered 语义 |
| #195436 Native completion retirement 11 undelivered notices after parent final | open（批量丢失） | [评论](https://github.com/openclaw/openclaw/issues/195436#issuecomment-7370848545) | 交付确认外置→批量通知收敛为单个 wake |
| #200336 Subagent completion held 30 min then discarded | open（held-then-discarded） | [评论](https://github.com/openclaw/openclaw/issues/200336#issuecomment-7370853338) | owed 语义+生命周期无关交付 |
| #170001 Graceful restart mid-turn wedges the session lane | open（WeChat 通道） | [评论](https://github.com/openclaw/openclaw/issues/170001#issuecomment-7370831063) | 外部台账+lost sweep+唤醒（WeChat 通道场景） |
| #194403 Helper-completion continuations block conversations（11c） | open | [评论](https://github.com/openclaw/openclaw/issues/194403#issuecomment-7370868257) | 外部台账解除 parent 对网关 completion bookkeeping 的依赖 |

| #155119 final answer lost（truncated-by-retention）+ duplicate settle + deliveryStatus stuck pending（14c） | open | [评论](https://github.com/openclaw/openclaw/issues/155119#issuecomment-7371507492) | 外部台账让结果独立于 deliveryStatus；lost sweep + 唤醒收集 |
| #209759 Gateway restart 后等待 subagent 的 chat 忽略所有新消息 | open | [评论](https://github.com/openclaw/openclaw/issues/209759#issuecomment-7371514241) | 等待状态外置（ledger 在网关失败域之外）+ lost sweep |
| #206136 sessions_yield 后 CLI 返回空 ok，subagent 完成后的回复永远到不了 caller（5c） | open | [评论](https://github.com/openclaw/openclaw/issues/206136#issuecomment-7371521180) | 不依赖 caller 收到 yield-resumed 回复：harness_status 可查 |
| #210948 ACP 300s 语义-stall watchdog 杀长静默 tool call | open | [评论](https://github.com/openclaw/openclaw/issues/210948#issuecomment-7371536950) | 两级超时模式（idle 核查 vs 总时长兜底，check-then-settle 不盲杀）+ 心跳事件 |
| #210324 Hardening Pack showcase（20 生产修复 + 7 skill） | open（showcase） | [评论](https://github.com/openclaw/openclaw/issues/210324#issuecomment-7371544642) | 互补工作交流（timeout cascade/SQLite cache/权限 ask 三点交集） |
| #197089 Wake policy FR（quorum/settle window/deadline 替代 per-completion/all-settled） | open（FR，AI agent 代投） | [评论](https://github.com/openclaw/openclaw/issues/197089#issuecomment-7371560398) | +1 并分享 wakeAgent 已实现部分 + 批量 wake 缺失（quorum/settle window）设计注记 |
| #164241 Yielded subagent completion handoff pending 且 aborted requester announce 后零 wake 尝试 | open | [评论](https://github.com/openclaw/openclaw/issues/164241#issuecomment-7371569629) | wake 从插件发（不经 announce 路径）所以 abort 不抑制 |

# openclaw-plugin-harness-bridge

[![version](https://img.shields.io/badge/version-0.4.15-blue)](https://github.com/SilenceUrStep/openclaw-harness-bridge) [![license](https://img.shields.io/badge/license-MIT-green)](https://github.com/SilenceUrStep/openclaw-harness-bridge) [![tests](https://img.shields.io/badge/tests-315%20passing-brightgreen)](https://github.com/SilenceUrStep/openclaw-harness-bridge) [![OpenClaw%20plugin](https://img.shields.io/badge/OpenClaw-plugin-orange)](https://docs.openclaw.ai/plugins)

[English](README.md) · 中文

从 OpenClaw 助手注册、配置、委派并监控多个编码 agent harness（OpenCode、Claude Code、Codex CLI 等）。

> **状态**：**v0.5 仅本地（local-only）**——不发 ClawHub、不发公开版，`v0.4.15` 为最后一个公开发布版本。v0.5 是一次性退役阶段：官方 OpenClaw 面已覆盖更好的能力全部直接删除（见 [docs/RFC-v0.5.md](docs/RFC-v0.5.md)）；v0.4 线生产运行中 · RFC 社区评审中 — [openclaw/openclaw#172583](https://github.com/openclaw/openclaw/issues/172583)
>
> 设计背景与社区讨论稿见 [docs/RFC.md](docs/RFC.md)（v0.1）· [docs/RFC-v0.3.md](docs/RFC-v0.3.md)（v0.3：SDK 级管理）· [docs/RFC-v0.5.md](docs/RFC-v0.5.md)（v0.5：退役）

## 定位

OpenClaw 官方已提供接入外部 agent 的插件面——**Agent Harness 插件**（为 agent turn 提供原生会话运行时，替换内嵌执行器）、**CLI backend 插件**、**Tool 插件**与 **Channel/Provider 插件**（见[官方插件文档](https://docs.openclaw.ai/plugins)）。这些官方面解决的是「OpenClaw 会话跑**在** harness 上」——对话级接入。

**harness-bridge 是官方定义之外的补强——任务级编排层，完全基于公开插件 API 构建。** 它把你的 OpenClaw 助手变成一支编码 agent harness 舰队的控制平面：探活健康、同步模型配置、委派任务、事件级台账跟踪进度、按能力路由、推送告警——助手始终是唯一的决策大脑。

| 官方插件面 | harness-bridge（本插件） |
|---|---|
| OpenClaw 会话跑**在** harness 上（对话级） | 助手指挥 harness 干活（任务级） |
| 内嵌执行器替换 / CLI 暴露 / 工具注入 | 声明式 adapter + 台账 + 路由 + 告警 |

边界是刻意设计的：某个 harness 需要原生会话运行时接入时，那属于官方 Agent Harness 面的职责——harness-bridge 不越界，继续留在任务级编排。

## 这是给谁的（Who is this for）

**本插件解决的是重度用户的多 harness 编排问题**——当你的 OpenClaw 助手背后同时跑着 2 个以上 coding agent（OpenCode + Claude Code + Codex CLI 混编），并且：

- **跨天/后台长任务**：派出去的任务要跑几十分钟到几小时，人不能一直盯着——需要台账跟踪、完成告警、失败归因
- **多 harness 混编**：不同任务路由给不同 agent（编码经官方 ACP 给 opencode、杂活给 dsh），需要统一的健康探活和模型配置同步
- **团队/生产环境**：需要成本与 token 核算、任务历史可审计、告警经你自配的 `notifyCommand` 推送

## 何时不需要本插件

出现以下任一情况，请直接跳过本插件——官方插件面已覆盖对应能力，装本插件纯属负担：

- **单 harness 串行使用** — OpenClaw 内置 subagents / Lobster 已覆盖「跑一个编码 agent、拿回结果」，给单一串行 harness 套台账+告警层是噪音。
- **只需要对话级接入** — 想要的只是 OpenClaw 会话跑**在** harness 上（Agent Harness 插件 / CLI backend），直接用官方面即可；harness-bridge 刻意不碰这一层。
- **编码任务只委派给 OpenCode 且走官方 ACP** — 这已是默认路径（`delegate.backend=official-acp`）：插件只做 `sessions_spawn` 调用计划整形，官方 hooks 把 run 投影进台账，插件剩余价值只有微信状态行/失败告警/成本日报。这些也不要的话，就不需要本插件。
- **想要执行层重试/降级链/权限门禁** — v0.5 已刻意移除（审批通道由官方 ACP permissions 替代；失败处理=告警+人工重试）。执行层确实需要这些能力，请停留在 [`v0.4-final`](https://github.com/SilenceUrStep/openclaw-harness-bridge/tree/v0.4-final) tag，不要在本版本里找。

> 社区背景：这个缺口是真实的——[openclaw#62581](https://github.com/openclaw/openclaw/issues/62581)（persistent agent 间委派缺失）、[#64435](https://github.com/openclaw/openclaw/issues/64435)（多 coding agent supervisor 缺失）、[#58463](https://github.com/openclaw/openclaw/issues/58463)（用户被迫用 shell 脚本 + SOUL.md hack 造脆弱桥接）。HN 上的行业共鸣："It overwhelms everyone's ability to keep track of what it's doing"——多 agent 状态跟踪是行业级裂缝，harness-bridge 的事件级台账 + 终态唤醒就是为填这个裂缝。

## 亮点

- **声明式 adapter** — 一个 JSON 文件接入新 harness，零插件代码改动（内置：`opencode` 生产验证 / `claude-code`、`codex` 社区 stub / `echo` 联调示例）
- **事件级台账** — SQLite（WAL）`task` + `task_event` 双表，成本/Token 核算，30 天自动保留；官方 ACP 子代理同样投影进台账（`source=official-subagent`）
- **薄壳直派** — `harness_run` 到 `opencode` 返回官方 `sessions_spawn`（ACP）调用计划，由模型执行，插件自身不跑任务
- **统一观测面** — 状态行/失败告警/成本日报双源合并（插件任务 + 官方子代理，去重）
- **人通知、人重试** — 告警经你自配的 `notifyCommand` 推送；无内置重试/降级机制（v0.5 刻意移除）
- **零配置** — 每个键都有可用默认值，完整清单见 [docs/config-reference.md](docs/config-reference.md)

## 安装

从 ClawHub 安装：

```bash
openclaw plugins install openclaw-plugin-harness-bridge
```

或从本地目录安装：

```bash
openclaw plugins install /path/to/openclaw-plugin-harness-bridge
```

重启网关并验证：

```bash
openclaw gateway restart
openclaw plugins inspect harness-bridge
```

最小 `openclaw.json` 配置——只有 `enabled` 也能完整工作（每个配置键都有默认值）：

```json
{
  "plugins": {
    "entries": {
      "harness-bridge": {
        "enabled": true
      }
    }
  }
}
```

可选但推荐：加一个 `config.notifyCommand` 接收推送通知（不配置则插件静默运行——一切照常进台账，只是不推送）：

```json
{
  "plugins": {
    "entries": {
      "harness-bridge": {
        "enabled": true,
        "config": {
          "notifyCommand": "bash <插件目录>/scripts/hb_notify.sh"
        }
      }
    }
  }
}
```

## 快速开始

**开箱即用（零配置）：** 每个配置键都有可用默认值（完整清单：[docs/config-reference.md](docs/config-reference.md)）；数据目录 `~/.openclaw/harness-bridge` 自动创建（SQLite 台账 + 任务日志 + agent-ops 日志 + 观测数据落盘）；v0.4 状态行默认开启（每条出站回复自动追加「后台任务：…」状态行，数据来自台账）；定时探活（5 分钟）、每小时 WAL checkpoint、台账日报定时器与事件保留（30 天）均默认开启。

三步派发第一个任务：

**第 1 步 — 确认 adapter 探活。** 对话中跑 `harness_list`：每个已注册 harness 报告健康状态（二进制/版本/配置文件存在性）；`harness_doctor` 输出一键体检报告。未安装的社区 stub（`claude-code` / `codex`）显示为 warn 级发现，不算 error。

**第 2 步 — （可选）配置 `notifyCommand`。** 不配置则插件静默运行——失败照样进台账，但不会推送。推荐：`"notifyCommand": "bash <插件目录>/scripts/hb_notify.sh"`（机器相关值经 `HB_NOTIFY_TARGET` / `HB_NOTIFY_CHANNEL` / `HB_NOTIFY_BIN` 注入；见「告警通道」）。任务超时按 `taskType` 解析（coding 45 分钟，其余 10 分钟）。可选加成：`taskboardFile` 把 markdown 任务台账「进行中」段并入状态行；adapter 凭证（如 OpenCode HTTP transport 从网关环境变量读 `OPENCODE_SERVER_USERNAME` / `OPENCODE_SERVER_PASSWORD`）留在网关环境即可。

**第 3 步 — 派发第一个任务。**

```
harness_run { "harness": "opencode", "prompt": "..." }   // 默认后台执行 + 台账
harness_status { }                                        // 查进度 / 结果
```

## 安全与权限

本插件会执行/读取什么的透明说明——写给 ClawHub 人工审查者（帮助理解静态扫描 suspicious 标记的成因），也供安装前审计：

- **spawn 子进程是插件的本体功能，不是异常行为。** 任务委派的实现方式就是启动你配置的 harness 二进制（`opencode`、`dsh`，或任意声明式 adapter 的 `delegate.run` 命令行）。此外还会 spawn：`git`（`git status` 工作区产出探测）以及你自己配置的 `notifyCommand` shell 命令。没有其他执行路径——被 spawn 的命令全部来自你本地可控的配置，绝无远端输入拼接。
- **凭证从环境变量读取**（如 OpenCode HTTP transport 从网关环境变量读 `OPENCODE_SERVER_USERNAME` / `OPENCODE_SERVER_PASSWORD`，对你自己的 `opencode serve` 做 basic auth）。插件不硬编码、不打印日志、不落盘任何密钥。
- **所有对外通知只经你自配的 `notifyCommand` 脚本发出。** 插件自身不调用任何第三方服务：告警载荷经 `HB_*` 环境变量交给你的脚本，发到哪完全由你的配置决定。对外网络访问仅限 adapter/配置文件中声明的 harness 端点（如本地 `opencode serve`）。
- **数据全部留在本地。** SQLite 台账、任务日志、观测归档与 ops 日志都在插件数据目录下（默认 `~/.openclaw/harness-bridge`）；事件 payload 按字段 2KB 截断，默认 30 天自动清理。

如果扫描器标记了 `spawn` / `exec`：对应的就是上述功能——编排插件不启动外部编码 agent 的进程就无法指挥它们干活。

## 工具

| 工具 | 作用 |
|------|------|
| `harness_list` | 列出已注册 harness 及健康状态（二进制/版本/配置文件存在性） |
| `harness_doctor` | v0.4.7 一键体检：adapter 探活 / 宿主与 binary 版本 / binary 诊断（PATH、悬空链接线索）/ 台账健康（SQLite 完整性、WAL、任务统计）/ 配置校验（当前值 vs 默认值），✅/⚠️/❌ 分级 + 修复建议 |
| `harness_sync_models` | 按统一参数字典校准各 harness 模型配置（报告 / 字段级 merge 写回 / 切默认模型） |
| `harness_run` | 委派任务（默认后台执行 + 台账；`wait=true` 同步等待）。默认 `delegate.backend=official-acp` 下路由到 `opencode` 返回薄壳化的官方 `sessions_spawn`（ACP）调用计划（原样执行即可）；`plugin-runner` 回退仅覆盖 cli/stdio-rpc harness（dsh / echo / claude-code / codex——http runner 已于 v0.5 退役） |
| `harness_status` | 查询任务台账（状态/退出码/会话 ID/耗时/输出尾部）；v0.4.7 默认摘要模式：一行一任务（taskId/harness/状态/耗时/成本），`summary=false` 返回原始 JSON；v0.4.11 `events` 查询默认只回最新 50 条事件（`limit` 上限 1000，附 `total`/`truncated`） |
| `harness_mount` | 把共享知识库目录挂载进 harness（external_directory 放行 + instructions 注入；dry-run/apply，幂等） |
| `mailbox_fetch` | v0.5-comm pull-only 消息信箱：拉取 task.result（官方子代理终态自动回传，corrId = spawn receipt 的 runId）与 task.progress 中途进度；markRead=true 认领（queued→delivered，不重复投递）、ack=[msgId] 显式确认、agentId/corrId/type/status 过滤、FIFO limit（默认 20，上限 200） |

> `harness_permission` 已于 v0.5-phase3 移除——权限审批请使用官方 OpenCode ACP permission 提示。

## v0.5 新特性（local-only）

> v0.5 **不发布**（不发 ClawHub、不发公开版）。本阶段为一次性退役：官方 OpenClaw 面已覆盖更好的能力直接删除（不留 deprecated）。回滚点：tag `v0.4-final`。

- **阶段 1——观测投影**：官方 ACP 子代理投影进插件台账/状态行/失败告警/成本日报（`source=official-subagent`，双源去重），per-run token 核算。
- **阶段 2——路由默认化 + 薄壳化**：`routing.mode=guided` 无任务回合注入简短委派路由提示（编码→官方 ACP、杂活→dsh、纯推理→native）；`harness_run` 到 `opencode` 改为薄壳翻译——返回官方 `sessions_spawn`（ACP）调用计划而非插件代跑；`delegate.backend` 双轨（official-acp 默认 / plugin-runner 配置回退）。
- **阶段 3——一次性退役**：http runner（~1.2k 行）、旧定时器（wake-agent / watchdog / metrics 采样 / 启动自检）、worktree 模块、`harness_permission` 工具、重试/降级编排及其配置键全部删除。失败处理改为告警+人工重试；权限门禁依赖官方 ACP permissions。

## v0.4.15 新特性

- **exec 后台任务自动登记（补盲区）** — `before_tool_call` 捕获后台 `exec`（`background=true` 或 `yieldMs>0`），往 taskboard「🤖 自动登记」段写 pending 条目（命令摘要 40 字，带 `MM-DD HH:MM` 时间戳）；`after_tool_call` 用 process 会话句柄替代 taskId 绑定（`[auto:exec:<sessionId>]`），同步 `exec` 不登记。exec 会话不在 harness 台账，终态清理改为时间兜底：超 24h 先追加「（超期自动核销）」留痕，下一轮再移除（不静默删除）。
- **状态行双源自愈** — 每 20 条出站消息（内存计数，重启重置无妨）触发一次自动段对账：`[auto:hb_*]` 台账状态非 running 即视为漂移移除；`[auto:exec:*]` 超 24h 移除。有修正时状态行尾追加「⚠ taskboard 漂移已自动修正 N 条」；🧑 等拍板段永不触碰。
- **等拍板段超期提醒** — `buildStatusLine` 读取含「等拍板」的标题段，解析行内 `（MM-DD ...）` 日期括注，早于 7 天的条目计入并追加「（N 条等待项超 7 天待复核）」；纯提醒不删除。
- 全程 fail-open：新逻辑全部 try/catch 兜底，taskboard/台账异常不阻断派发与消息发送；路径全部走配置（`taskboardFile` / `dataDir`），无写死。

## v0.4.13 新特性

- **静默死区修复（成功通知 + 派单预警）** — 成功通知门槛默认从 5 分钟降为 **1 分钟**（`successNotifyMinDurationMs` 默认 `60000`；`wakeAgent.enabled` 关闭时成功通知是编排方对短任务唯一的完成信号）。后台派发（`harness_run` 传 `wait=false`）在 `wakeAgent` 关闭且任务可能低于通知门槛完成时，派单时刻即在返回体 `notes` 内联静默风险警告——死区在派单时暴露，而不是完成后才静默发现。
- **首次加载有感引导（可选项）** — 新增 `firstRun.onboarding` 配置键（默认 `false`，交给用户显式开启）。开启后插件首次加载探测 harness 可用性，全部不可用且已配置 `notifyCommand` 时经 `HB_ALERT=onboarding`（内置 `hb_notify.sh`）推送一次 Quick Start 指引。探测完成后写 `<dataDir>/onboarding-done.json` 标记（fail-safe：探测失败也写，网络抖动不反复打扰），标记存在即不再引导。
- **dsh 任务日志落盘** — 台账 task 行登记 `<dataDir>/tasks/<taskId>.log` 但 dsh 执行器从未写入（真 bug 收口）。dsh 两条路径（stdio SDK 事件流 + headless 兜底）现在每事件追加 `[时间戳] 类型: 摘要` 单行日志；写失败 fail-open 仅 warn。
- **超时重试轻量防御** — 自动重试默认跳过 `timeout` 类失败（`allowTimeoutRetry` 显式开启才重试），且重试派发前经 `processAlive` 检查原任务 pid（`skipReason=original_still_alive` 跳过），杜绝超时后重叠工作。两项防御均记 `auto_retry_skipped` 台账事件。
- **task_success 通知异步化** — 成功通知不再阻塞 runner 循环最长 15 秒（`spawnSync` → fire-and-forget `spawn`）；失败告警保持同步重试语义不变。
- **代码库分域重构** — src/lib 拆为六域（`core` / `runner` / `lifecycle` / `observability` / `assistant` / `tools` + `config`），测试迁移至 `tests/` 按域镜像，入口瘦身 1379 → 543 行。纯移动 + import 修复，无行为变更。

## v0.4.12 新特性

- **OpenCode 权限 ask 人工批准通道** — http 任务被权限 ask 挂起时不再无声卡死：runner 在循环内探测挂起权限（`GET /permission`），推送 `HB_ALERT=permission_ask`（每 requestID 一次；`HB_PERMISSION_DETAIL` 携带工具名 + 参数摘要）。新增 `harness_permission` 工具：`action=list` 列出挂起请求（尽量映射所属任务 taskId），`action=reply` 审批（`once` 仅本次放行 / `always` 永久放行）或 `reject` 拒绝。挂起超 `permissionAsk.timeoutMs`（默认 30 分钟）由守护自动 reject 并推一次性 `permission_timeout` 告警。配置：`permissionAsk.enabled`（默认开）/ `permissionAsk.timeoutMs`。
- **任务终态唤醒 agent** — 任务到达终态后经 `openclaw system event --mode now` 向编排 agent 注入单行唤醒文本，agent 自动查收结果并收口，无需等下一轮用户输入。**默认关闭**（`wakeAgent.enabled`——同会话 writer 竞争等不稳定因素待消除；显式配置 `true` 启用）。`wakeAgent.sessionKey` 定向唤醒用户可见会话（如微信 direct 会话），收口报告真正可见；`direct:` 会话的唤醒文本「先发确认」指示自动携带从 sessionKey 提取的显式消息 target。成功唤醒需达 `successNotifyMinDurationMs` 门槛；失败/超时唤醒跟随 60s 通知节流；同任务同终态最多唤醒一次；`openclaw` CLI 异常只打一行 warning（fail-open）。

<details>
<summary><b>历史版本更新（v0.4.11 → v0.3）</b></summary>

### v0.4.11 新特性

- **定时器泄漏修复** — 插件（重）注册把 7 类定时器（探活 watchdog / doctor 定时体检 / 台账日报 / WAL checkpoint / lost 清扫 / 观测落盘 / 事件保留）收口到防重入 register，网关 reload 不再叠加重复定时器；watchdog 状态与日报 sent-dates 持久化（原子写盘 fail-open）并随启动恢复。
- **事件查询限流** — `harness_status events=<taskId>` 默认只回最新 50 条事件（`limit` 调整，上限 1000），附 `total`/`truncated`，长任务事件时间线不再撑爆模型上下文。
- **台账与告警降噪** — `health_change` 事件仅在真实状态翻转或每小时快照时写入（288 → 24 条/天）；未安装的社区 stub（`claude-code` / `codex`）降级为 warn 级发现，不再触发告警推送。

### v0.4.10 新特性

- **观测采样器改造** — 采样器仅在 `sampler.enabled=true` 时启动（默认关闭——不配置则完全不启动采样定时器）。开启后照旧采样（内存/事件循环 p99 进 24h 环形缓冲，每小时落盘 `metrics.json`），并顺带按天归档到 `<dataDir>/metrics-archive/metrics-YYYYMMDD.json`（原子写/幂等/时区正确/fail-open）；超过 `sampler.archiveDays`（默认 30 天）的归档自动清理。

### v0.4.9 新特性

- 版本对齐发布（manifest/package 版本同步），无用户可见变更。

### v0.4.8 新特性

- **worktree 隔离** — `harness_run` 新增 `worktree=true`：任务在专属 git worktree 中执行（`<dataDir>/worktrees/<taskId>`，从 HEAD 建分支 `hb-wt/<taskId>`）。非 git 目录或 `worktree.enabled` 未开启时优雅降级为普通执行，并写 ledger 事件说明原因。任务结束后 worktree 保留（产出在 `hb-wt/<taskId>` 分支上，供人工审查合并）；`harness_status` 输出 worktree 提示，`harness_doctor` 新增残留检查（列出现存 worktree 供 `git worktree remove` 手工清理）。
- **doctor 定时体检** — v0.4.7 的体检工具接上定时器（`doctorSchedule.enabled`，默认开；`doctorSchedule.hour`，默认 8 点 Asia/Shanghai）。存在 error 级检查项时经 `notifyCommand` 推送 `HB_ALERT=doctor_report`（脚本渲染为 `[harness体检]`）；全绿或仅 warn 时只写 ledger 事件。每天最多推送一次。
- **running 残留自动清理** — 网关重启后 `status=running` 的任务会永久滞留。插件启动时及每小时扫描 running 任务，用 `process.kill(pid, 0)` 探活，进程已消失的标记为 `lost` 并写 `lost_sweep` 事件（taskId/pid/最后活动时间）。与 `harness_status` 查询时的即时判断互补。
- **日报成本行** — 日报新增 `成本：$X` 行（昨日窗口内 cost_total/cost 求和），与 Token 用量并列。按日窗口统计（仅统计报告日期前一天创建的任务）已有测试覆盖；昨日无任务时输出「昨日无任务」。
- **`hostVersionOverride` 配置键** — 新增可选字符串：设置后 self-check 与 doctor 的宿主版本探测直接使用该值，跳过逐级探测回退。适用于无版本 API 的宿主（如 2026.7.1-2）。

### v0.4.7 新特性

- **harness_doctor 一键体检** — 五项检查收口成一个工具，人话报告（每项一行结论 + ✅/⚠️/❌ 分级 + 异常修复建议）：adapter 探活健康 / 宿主与 binary 版本探测 / binary 诊断（PATH、悬空符号链接线索，同 harness_list healthDetail）/ 台账健康（SQLite 完整性、WAL 大小、任务统计）/ 配置校验（全部配置键当前值 vs 默认值）。全程只读，单项失败不拖垮整个报告。
- **告警可行动性改造** — `scripts/hb_notify.sh`：每条告警标题带来源标记（`[harness告警·task-failed]` / `·stall` / `·watchdog` / `·selfcheck`、`[harness通知·task-success]`）；日报新增 `daily_report` 分支（`[harness日报]` 标题直接渲染报告原文），不再掉进 task_failed 分支；裸 `?` 兜底改为显性说明（`(no task id)`、`no exit code (startup failure)` 等）；task_failed 必带失败原因（HB_FAIL_REASON）+ 日志绝对路径 + 查询提示（`详情: harness_status taskId=xxx`）。日报发送方同时补传 `HB_ALERT=daily_report`（生产误报「任务失败 ?·?」双端修复）。
- **节流抑制信息保全** — 60s 节流窗口被抑制的告警除条数外还攒 taskId 列表（封顶 20 条）：下条同 harness 告警末尾列出 `(60s window: N more tasks suppressed: id1, id2, …)`，随后清空。
- **一键发版** — `npm run deploy`：build + 全量测试 + rsync 部署到 `~/.openclaw/extensions/harness-bridge`（排除 node_modules/.git/src/tests），完成后输出冒烟提示（需重启网关生效）。
- **配置零配置可用审计** — 全部配置键确认有合理默认值（不配置也能跑），键/默认值/说明清单见 [docs/config-reference.md](docs/config-reference.md)，`harness_doctor` 配置校验逐键对比当前值与默认值。
- **代码瘦身** — runner 层去重：base 任务记录构造（`buildBaseTaskRecord`）、时间戳 id 生成（`timestampId`）、prompt 截断、dsh headless 结算/通知收口。

### v0.4.6 新特性

- **台账日报** — 内置定时器聚合前一日台账（任务总数/成功/失败/成功率/Token 用量/平均与最长耗时/至多 5 条失败明细），在 `dailyReport.hour`（默认 21:00，Asia/Shanghai）经 `notifyCommand` 推送微信友好摘要。配置：`dailyReport.enabled`（默认开）/ `dailyReport.hour`。全链路 fail-open；「当日已发」内存记重。
- **agent-ops 日志轮转** — 每次写入前检查 ops 日志大小，超过 `agentOpsLogMaxBytes`（默认 10 MB）滚动 `.log → .1 → .2 …`，保留 `agentOpsLogKeep`（默认 7）份。轮转失败静默跳过（fail-open）。

### v0.4.5 新特性

- **agent-ops 日志 hook** — `before_tool_call` / `after_tool_call` 钩子把 agent 层工具调用（exec / edit / write / apply_patch / harness_run 等）自动打进统一 ops 日志（默认 `<dataDir>/agent-ops.log`，可经 `agentOpsLogFile` 配置），jlog 格式（`[agent-ops] [tool] 摘要 + 耗时`）。exec 记录截断的单行命令，文件工具记录路径，harness_run 记录 harness + taskId + 状态 + 耗时；只读工具（read / ls / grep / glob / memory_search）跳过以控噪。全链路 fail-open：日志失败绝不阻塞工具调用。配置：`agentOpsLogEnabled`（默认开）/ `agentOpsLogFile`。
- **dsh adapter sdk 配置修复** — 内置 dsh adapter 的 `sdk.provider` 原为 `deepseek-official`，而 modelSync 注入的是 `tokenhub` provider；该不一致此前被 `DSH_PROVIDER` / `DSH_MODEL` 环境变量掩盖，网关重启缺失这些变量时以 `initialize` 失败（`paths[0] undefined`）显形。sdk 配置已对齐 modelSync 的 provider（`tokenhub` / `glm-5.3-flash`）。

### v0.4.4 新特性

- **taskType 感知默认超时** — 未显式传 `timeoutMs` 时按任务类型取默认：coding → 45 分钟，general/analysis/search → 10 分钟，无 taskType → 10 分钟（保持现状）。可用 `defaultTimeoutByTaskType` 配置覆盖。实际生效值与来源（`explicit` / `taskType_default` / `global_default`）记入台账 task 行（`timeout_ms` / `timeout_source` 列）并记 `timeout_resolved` 事件；cli / dsh / http 三路统一解析。
- **长任务完成通知** — 成功不再静默：任务时长达到 `successNotifyMinDurationMs`（默认 60000=1 分钟，v0.4.13 静默死区修复；≤0 禁用）时推送一次性 `HB_ALERT=task_success` 通知（不参与失败节流，同一任务只发一次）。短任务成功维持静默。
- **globalWorkspace 全局兜底工作空间** — 工作区语义反转：编码任务默认在目标项目文件夹（推荐显式传 `cwd`）；不传时用配置的 `globalWorkspace` 兜底；仍未配置则用 serve 进程默认目录（不再兜底插件数据目录）。实际生效 cwd 与来源（`explicit` / `globalWorkspace` / `serve_default`）记入台账 task 行（`cwd` 列）并记 `workspace_resolved` 事件。
- **告警通道收口** — 告警分发脚本随包分发（`scripts/hb_notify.sh`），机器相关值经环境变量注入（`HB_NOTIFY_TARGET` / `HB_NOTIFY_CHANNEL` / `HB_NOTIFY_BIN`），不再散落外部。详见「告警通道」小节。
- **WAL 定期 checkpoint** — 台账每小时执行 `PRAGMA wal_checkpoint(TRUNCATE)`（失败 fail-open），防长驻进程 WAL 无限膨胀；`checkpoint` 事件记录 WAL 页数。
- **opencode 版本探测修复** — 新版 SDK 版本端点为 `GET /global/health`（旧 `/version` 已变成网页 SPA HTML）。探测顺序：显式 `versionPath` → `/global/health` → `/version`，纯文本仅在形似版本时采信；确实拿不到时显性输出「版本探测不可用」而非含糊的「未知」。
- **dsh 进程判定器** — dsh 超时不再直接判死：先查进程存活——已退 → 按退出码结算（0=success 非 0=failed）；存活但 RPC 连续 N 次探活无响应（默认 3，复用 `sessionCheckMaxRetries`）→ 标记 stalled 并告警（不自动杀进程，人工介入）；恢复响应 → 正常结算。opencode 会话核查判定器与 dsh 进程判定器并列，runner 层只按 transport 调度。

### v0.4.3 新特性

- **能力路由** — adapter 声明 `capabilities`（如 opencode=`["coding"]`，dsh=`["general","analysis","search"]`）；`harness_run` 支持可选 `taskType`；优先级：显式 harness > taskType 匹配 > 默认。声明式 `routing` 配置支持每规则回退链；每次路由决策写台账。
- **失败自动重试 + 回退路由** — 失败先在同 harness 重试（可配，默认 1 次），再沿配置的回退链降级。仅基础设施类失败（探活失败/进程启动失败）触发回退；业务失败只告警不降级。
- **定时健康探活** — 所有已注册 adapter 每 5 分钟探测一次（可配）；健康↔异常翻转经 `notifyCommand` 推告警（持续故障不重复告警，恢复时通知）。
- **宿主版本感知 + 升级自检** — 启动记录宿主版本；版本变化时跑冒烟自检（adapter 注册、echo 往返、hooks 确认）并推送报告。
- **binary 诊断增强** — `harness_list` healthDetail 新增当前 PATH、实际 binary 位置（可找到时）与可能原因（如悬空的 `~/.nvm/current` 符号链接）。
- **HTTP 任务两级超时** — 替代粗放的总时长杀进程：idle 超时（默认 5 分钟无事件）触发 `GET /session` 核查；running → 重挂 SSE 继续观察；idle → 结算成功；missing → 工作区产出探测（`git status`）标记 `hasOutput`，已完成的产出不会被当垃圾误重派。总时长兜底（默认 2 h）走同一核查流程，绝不盲杀。
- 新增配置键：`idleTimeoutMs`、`maxDurationMs`、`sessionCheckMaxRetries`、`routing`。

### v0.4.2 新特性

- **派发自动登记** — `before_tool_call`/`after_tool_call` 双钩子：`harness_run` 派发时自动往 taskboard「🤖 自动登记」段写条目（pending → 绑定 taskId → 终态惰性清理），治承诺悬空，全链路 fail-open。
- **告警送达兑底** — 失败通知重试穿透（最多 3 次尝试，间隔 3s），微信 20 分钟重连窗口内不再静默丢告警。
- **观测数据落盘** — 采样器环形缓冲每小时持久化 + 启动恢复 + 网关停止 flush，重启后观测数据不断档。

### v0.4.1 新特性

- **回合任务注入** — `agent_turn_prepare` hook 每回合注入后台任务清单（无任务零注入），治承诺悬空。
- **失败主动告警** — 任务失败/超时推微信（`notifyCommand`），per-harness 60s 节流防轰炸，抑制计数并入下一条。
- **性能优化** — taskboard mtime 缓存（30s TTL）+ 状态行软超时预算（50ms）。
- **观测采样器** — 内存/堆/事件循环延迟每分钟采样，环形缓冲 24h，`harness_status metrics=true` 查询，堆压力判断（85% 阈值）。
- **台账自动清理** — `task_event` 保留 30 天自动清理。
- 新增配置键：`turnPrepareEnabled`、`metricsEnabled`、`eventRetentionDays`、`notifyCommand`。

### v0.4 新特性

- **会话透明度状态行** — `message_sending` hook 在每条出站回复末尾强制追加「后台任务：…」状态行。数据源：SQLite 台账 running 任务（pid 存活校验，死进程剔除）+ 可选 markdown 任务台账「进行中」段。AI 手写状态行时尊重原文不重复；`MEDIA:` 指令保持独立末行；`NO_REPLY`/空消息跳过；hook 全链路 fail-open——状态行失败绝不阻断消息发送。
- 新增配置键：`statusLineEnabled`（默认开）、`taskboardFile`。

### v0.3 新特性

- **Transport 抽象** — adapter 可声明 `cli` / `http` / `stdio-rpc` 三种 transport（schema v2；无 transport 字段 = cli，完全向后兼容）。HTTP 探活失败自动回落 cli（台账记 `fallback_used=1`）。
- **OpenCode HTTP runner** — 直连长驻 `opencode serve`：`POST /session` → `prompt_async` → SSE 事件流 → idle 结算。Last-Event-ID 断点续传 + 指数退避，事件级台账，成本/token 核算，fork 端点支持幂等重试。
- **事件级 SQLite 台账** — `task` + `task_event` 双表（WAL、`busy_timeout`），旧库自动补列迁移；旧 JSONL 台账只读保留。`harness_status --events <taskId>` 输出完整事件时间线，含成本汇总。
- **dsh adapter** — DeepSeek Harness 走 stdio JSON-RPC：常驻进程多会话复用、隔离 `DSH_HOME`、对真实二进制做版本协商（`dsh --version`；握手返回的 wire 版本仅记录不参与门禁）、headless NDJSON 兑底。
- **fork-before-retry** — `harness_run retryOf=<taskId>` 先 fork 失败任务的会话再续跑，重试不污染原会话。

</details>

## 声明式 Adapter

内置：`opencode`（生产验证）/ `claude-code`、`codex`（社区 stub）/ `echo`（联调示例）。

接入新 harness 只需一个 JSON 文件——放到插件数据目录 `adapters/` 即可覆盖内置同名文件，**不改插件代码**：

```json
{
  "id": "opencode",
  "displayName": "OpenCode",
  "binary": "opencode",
  "versionCheck": ["opencode", "--version"],
  "delegate": {
    "run": ["opencode", "run", "{prompt}"],
    "resume": ["opencode", "run", "-s", "{sessionId}", "{prompt}"],
    "timeoutMs": 600000
  },
  "config": {
    "modelConfig": {
      "path": "~/.config/opencode/opencode.json",
      "format": "opencode-json",
      "modelsPointer": "$.provider.*.models",
      "fieldMap": { "contextWindow": "context", "maxTokens": "maxTokensOutput" },
      "defaultModelPointer": "$.model"
    },
    "mount": {
      "configPath": "~/.config/opencode/opencode.json",
      "format": "opencode-json",
      "externalDirectoryPointer": "$.permission.external_directory",
      "instructionsPointer": "$.instructions"
    }
  },
  "session": { "idPattern": "ses_[a-zA-Z0-9]+" }
}
```

`mount` 块声明知识目录挂载机制：`harness_mount` 按它把知识库目录写进 harness 配置
（`external_directory` 放行 + 可选 `instructions` 注入入口文件），dry-run 默认，`apply=true` 写回，
复用字段级 merge + 时间戳备份 + 写后验证，重复挂载自动跳过（幂等）。

## 配置（openclaw.json → plugins.entries["harness-bridge"].config）

每个键都可选，均有可用默认值（零配置可跑）。权威的键/默认值/说明清单见
[docs/config-reference.md](docs/config-reference.md)——即 `harness_doctor` 配置校验所用的同一张表。速查：

| 键 | 默认 | 说明 |
|----|------|------|
| `dataDir` | `~/.openclaw/harness-bridge` | 台账 / 任务日志 / 用户 adapter |
| `adaptersDir` | `<dataDir>/adapters` | 额外 adapter 目录（覆盖内置同名文件） |
| `paramsFile` | 内置字典 | 模型参数字典（exact/prefix/defaults 三级匹配 + skip_patterns） |
| `notifyCommand` | 无 | 后台任务完成或告警触发时执行的 shell 命令（env: `HB_ALERT` + 各类型 `HB_*` 变量，见「告警通道」） |
| `defaultTimeoutMs` | 600000 | `harness_run` 默认超时 |
| `defaultTimeoutByTaskType` | 无 | v0.4.4 — taskType → 默认超时毫秒映射（未显式传 `timeoutMs` 时覆盖内置默认） |
| `globalWorkspace` | 无 | v0.4.4 — `harness_run` 未传 `cwd` 时的兜底工作空间；未配置则用 serve 进程默认目录 |
| `successNotifyMinDurationMs` | 60000 | v0.4.4 — 任务时长达到阈值才推成功通知（≤0 禁用）；v0.4.13 默认降为 1 分钟 |
| `statusLineEnabled` | `true` | v0.4 — 每条出站回复追加后台任务状态行 |
| `taskboardFile` | 无 | v0.4 — markdown 任务台账「进行中」段并入状态行 |
| `turnPrepareEnabled` | `true` | v0.4.1 — 每回合注入后台任务清单 |
| `metricsEnabled` | `true` | v0.4.1 — 进程内观测采样器 |
| `eventRetentionDays` | 30 | v0.4.1 — `task_event` 保留天数（0 = 不清理） |
| `agentOpsLogEnabled` / `agentOpsLogFile` / `agentOpsLogMaxBytes` / `agentOpsLogKeep` | `true` / `<dataDir>/agent-ops.log` / 10485760 / 7 | v0.4.5/6 — agent-ops 日志 + 轮转 |
| `dailyReport.enabled` / `dailyReport.hour` | `true` / 21 | v0.4.6 — 台账日报推送 |
| `healthWatchdog.enabled` / `healthWatchdog.intervalMs` | `true` / 300000 | v0.4.3 — 定时健康探活 |
| `routing.*` | 重试 1 次（该配置段存在时） | v0.4.3 — 路由规则 / 回退链 / 重试 |
| `timeouts.idleTimeoutMs` / `maxDurationMs` / `sessionCheckMaxRetries` | 300000 / 7200000 / 3 | v0.4.3 — HTTP 两级超时 |
| `worktree.enabled` | *(v0.5-phase3 已移除)* | v0.4.8 曾允许 `harness_run` `worktree=true` 在隔离 git worktree 中执行；随 worktree 模块退役——隔离请用官方 `sessions_spawn` 的 `worktreeName` 参数（native 子代理） |
| `doctorSchedule.enabled` / `doctorSchedule.hour` | `true` / 8 | v0.4.8 — doctor 定时体检（error 级发现推送 `doctor_report`） |
| `hostVersionOverride` | 无 | v0.4.8 — 固定 self-check / doctor 上报的宿主版本（跳过自动探测） |
| `sampler.enabled` / `sampler.archiveDays` | `false`（默认关闭）/ 30 | v0.4.10 — 观测采样器总开关（关 = 完全不启动采样定时器）+ 按天归档保留天数 |
| `permissionAsk.enabled` / `permissionAsk.timeoutMs` | `true` / 1800000 | v0.4.12 — OpenCode 权限 ask 人工批准通道：runner 循环内探测挂起权限、推 `permission_ask`、超时自动 reject 并推 `permission_timeout` |
| `wakeAgent.enabled` / `wakeAgent.timeoutMs` | *(v0.5-phase3 已移除)* | v0.4.12 曾支持任务终态经 `openclaw system event` 注入唤醒编排 agent；随 wake-agent 模块退役（完成信号统一走 `notifyCommand` 通知） |

## 告警通道（Alert channels）

所有告警走唯一的 `notifyCommand` shell 命令，事件类型经 `HB_ALERT` 环境变量区分。插件自带参考实现 `scripts/hb_notify.sh`（随包分发），推荐配置：

```json
"notifyCommand": "bash <插件目录>/scripts/hb_notify.sh"
```

机器相关值经环境变量注入（不写死在脚本里）：`HB_NOTIFY_TARGET`（必填，`--target` 的值；未设置则跳过发送）、`HB_NOTIFY_CHANNEL`（默认 `openclaw-weixin`）、`HB_NOTIFY_BIN`（默认 PATH 中的 `openclaw`）。

| `HB_ALERT` | 触发场景 | 环境变量 |
|------------|----------|----------|
| `task_failed`（默认） | 任务终态失败 / 超时 | `HB_TASK_ID` `HB_HARNESS` `HB_STATUS` `HB_EXIT_CODE` `HB_SESSION_ID` `HB_LOG_FILE` `HB_FAIL_REASON` `HB_SUPPRESSED` `HB_SUPPRESSED_IDS`（v0.4.7） `HB_ADVICE` `HB_HAS_OUTPUT` |
| `task_stall` | 会话/进程停滞（连续核查无进展；不自动杀） | `HB_TASK_ID` `HB_SESSION_ID` `HB_DETAIL` `HB_TIME` |
| `task_success` | v0.4.4 — 长任务成功完成（时长 ≥ `successNotifyMinDurationMs`） | `HB_TASK_ID` `HB_HARNESS` `HB_DURATION` `HB_COST_TOKENS`（如有） `HB_TIME` |
| `health_change` | 探活状态翻转 | `HB_ADAPTER` `HB_STATE` `HB_PREV_STATE` `HB_DETAIL` `HB_TIME` |
| `selfcheck` | 升级后冒烟自检报告 | `HB_SELFCHECK` `HB_HOST_VERSION` `HB_DETAIL` `HB_TIME` |
| `daily_report` | v0.4.7 — 台账日报（内置定时器推送） | `HB_NOTIFY`（报告文本） `HB_REPORT_DATE` |
| `doctor_report` | v0.4.8 — 定时体检发现 error 级检查项（每天最多一次；全绿/仅 warn 只写台账） | `HB_DETAIL`（异常摘要） `HB_TIME` |
| `permission_ask` | v0.4.12 — OpenCode 任务被权限 ask 挂起（v0.5-phase3 起插件不再产生该告警，脚本标签保留兼容） | `HB_TASK_ID` `HB_SESSION_ID` `HB_REQUEST_ID` `HB_PERMISSION_DETAIL`（工具名 + 参数摘要，800 字符截断） `HB_TIME` |
| `permission_timeout` | v0.4.12 — 权限挂起超 `permissionAsk.timeoutMs`（默认 30 分钟）；经 reply 端点自动 reject（不节流，每 requestID 一次） | `HB_TASK_ID` `HB_SESSION_ID` `HB_REQUEST_ID` `HB_PERMISSION_DETAIL` `HB_TIME` |

v0.4.7 渲染契约（随包脚本）：每条告警标题带来源标记——`[harness告警·task-failed]` / `[harness告警·stall]` /
`[harness告警·watchdog]` / `[harness告警·selfcheck]` / `[harness通知·task-success]` / `[harness日报]` / `[harness体检]` /
`[harness告警·permission-ask]` / `[harness告警·permission-timeout]`（v0.4.12）；未设置变量渲染为显性占位
（`(no task id)`、`no exit code (startup failure)` 等）而非裸 `?`；task_failed 必带失败原因、日志绝对路径与
查询提示（`详情: harness_status taskId=xxx`）；被节流抑制的告警列出 taskId：
`(60s window: N more tasks suppressed: id1, id2, …)`。

v0.4.12 任务完成唤醒 agent：任务到达终态后，在终态通知同一处经 `openclaw system event --text <单行文本> --mode now`
向编排 agent 注入一条唤醒文本（fire-and-forget，`wakeAgent.timeoutMs` 约束）。成功态跟随
`successNotifyMinDurationMs` 门槛（短任务不唤醒）；失败/超时态跟随 `task_failed` 的 60s 节流窗口
（窗口内被抑制的不注入）；同任务同终态最多唤醒一次；`openclaw` CLI 异常只打一行 warning（fail-open）。
唤醒即编排 agent 自动查收任务结果并执行后续动作（收口/汇报）。

## 台账与日志

- 台账：`<dataDir>/ledger.db` — SQLite（WAL），`task` + `task_event` 双表；事件级明细（step / tool_use / text / error / status / retry / permission），payload 字段级 2KB 截断；旧 JSONL 台账自动迁移并只读保留（`harness_status legacy=true` 仍可读）
- 任务日志：`<dataDir>/tasks/<taskId>.log`（stdout+stderr 全量）
- `harness_status` 发现 running 任务进程已消失且无退出记录时，自动标记 `lost`

## 写回纪律（sync_models apply=true）

字段级 merge（只写字典提供的键，不碰用户手工调优的其他字段）+ 时间戳备份（`*.bak.hb-<ts>`）+ 写后验证（tmp 文件可完整解析才原子替换）。

## 开发

**仓库结构**（2026-12 模块分域）：`src/core/`（数据内核：台账/adapter/transport/参数字典）· `src/runner/`（执行域：cli/http/dsh 三路 runner + 弹性/路由/worktree/权限）· `src/observability/`（观测：采样器/状态行/ops 日志/日报/自检/binary 诊断）· `src/lifecycle/`（守护：探活 watchdog/doctor 体检/残留清扫）· `src/assistant/`（助手交互：回合注入/taskboard 自动登记/唤醒/知识挂载/模型同步）· `src/tools/` + `src/config/`（工具定义与配置 schema，从入口抽出）· `src/index.ts`（入口接线）。

```bash
npm install
npm run plugin:build     # tsc + 生成 manifest 元数据
npm run plugin:validate
npm test
npm run deploy           # v0.4.7 — build + 全量测试 + rsync 到 ~/.openclaw/extensions/harness-bridge（之后重启网关）
```

本地安装到网关：

```bash
openclaw plugins install /path/to/this/plugin
openclaw plugins inspect harness-bridge
```

## License

MIT

# RFC v0.5 — 收敛为官方子智能体体系之上的编排补充层

> 日期：2026-12-11（同日修订：双轨配置化 + 仅本地不发公开版）
> 状态：计划（待分阶段实施）
> 前置：2026-12-10 三路审计终版（reports/2026-12-10-harness-bridge-vs-official-audit.md）
> 背景：OpenClaw 2026.12.2 起 `sessions_spawn(runtime:"acp")` + acpx 后端将外部 harness 收编为一等公民。插件不再做第二套委派引擎，转向四根支柱：路由重试降级 / 事件台账+成本 / 微信状态行 / 版本门禁+dsh 桥。

---

## 0. 目标与非目标

**目标**
1. 官方子代理任务纳入插件观测面（台账/状态行/告警/成本日报）——消灭盲区；
2. 编码类委派迁移到官方 ACP 通道，插件委派面收敛为 dsh 直派 + 路由引导；
3. 退役重复建设（约 4k 行 / 43%），插件瘦身至四根支柱；
4. dsh 桥长期演进为 ACP 兼容壳（押后，等 dsh 版本稳定）。

**双轨配置化（老李拍板，长期设计约束）**

官方通道与插件通道**双轨并行，全部配置化切换，不硬编码**：

```jsonc
// 插件配置（openclaw.json plugins.entries.harness-bridge）
{
  "delegate": {
    "backend": "plugin-runner"   // plugin-runner（默认，现状）| official-acp（官方 sessions_spawn）
  },
  "routing": {
    "mode": "manual"            // manual（现状路由）| guided（回合注入路由规则，阶段2）
  },
  "observe": {
    "officialSubagents": true    // 官方任务投影进台账/状态行/告警（阶段1）
  }
}
```

- 切换/回退只改配置，不动代码；`official-acp` 实测有坑随时切回 `plugin-runner`；
- 双轨期两套通道并存，台账靠 source 字段区分，互不干扰；
- 配置键随阶段逐步生效：阶段 1 落 `observe`，阶段 2 落 `delegate.backend` + `routing.mode`。

**发布策略（老李拍板）**

v0.5 全程**仅本地运行与测试，不发布 ClawHub、不推公开版本**；镜像仓代码照常提交留痕，README 标注 v0.5 为 local-only 阶段。公开发布重新评估时机待后续拍板。

**非目标**
- 不做第二套委派引擎；不拦截/改写模型的 `sessions_spawn` 调用；
- 不在 dsh pre-stable 阶段做 ACP 壳（破坏性变更风险）。

---

## 阶段 0：acpx 启用与对位实测（约 0.5h，P0 前置）

| # | 任务 | 说明 |
|---|------|------|
| T0.1 | 启用 acpx 后端 | `openclaw config set plugins.entries.acpx.enabled true`（热生效，已装未启用） |
| T0.2 | ACP 派 opencode 实测 | `sessions_spawn(runtime:"acp", agentId:"opencode")`，验证三差异点：成本/token 提取口径、resume 语义、静默核查（退出码 vs 事件流） |
| T0.3 | 观测面侦察 | 实测 `agent_end` hook 是否覆盖官方子代理 turn；不覆盖则评估降级路径（sessions_list 快照 diff / gateway 事件订阅） |
| T0.4 | 对位实测报告 | 与插件 http runner 同任务对跑，产出数据决定阶段 3 退役节奏 |

**关键事实（2026-12-11 文档侦察）**：官方插件 hooks 清单为 agent_end / agent_turn_prepare / before_agent_run / before_channel_ingress / before_model_request / before_model_resolve / before_prompt_build / deliver / gateway_stop / llm_input / llm_output / message_sending / reply_payload_sending / restart——**无子代理生命周期专用 hook**。T0.3 是阶段 1 可行性的关键闸门。

## 阶段 1：观测投影层（P0，约 1–1.5 天）

| # | 任务 | 说明 |
|---|------|------|
| T1.1 | 台账并轨 | task 表加 `source` 字段（official-subagent / harness-bridge / exec），SQLite 迁移，历史数据回填 harness-bridge |
| T1.2 | 官方任务采集 | 按 T0.3 结论实现：首选 agent_end hook 识别子代理会话写台账；降级方案为低频快照 diff |
| T1.3 | 状态行扩展 | 微信状态行数据源纳入官方任务（进行中/失败均显示），双源去重 |
| T1.4 | 失败告警并轨 | 官方子代理失败同样触发 1 分钟内微信告警 |
| T1.5 | 成本日报并轨 | 官方 per-run stats 采集入台账，日报双源合并 |

**验收**：微信状态行同时显示官方与插件任务；成本日报覆盖两套体系；官方任务失败有微信告警。

## 阶段 2：路由引导 + harness_run 薄壳化（约 1 天）

| # | 任务 | 说明 |
|---|------|------|
| T2.1 | 路由规则注入 | agent_turn_prepare 注入路由策略：编码→`sessions_spawn(runtime:"acp")` opencode；检索/分析杂活→harness_run dsh；纯推理→官方 native |
| T2.2 | harness_run 薄壳化 | opencode 路径改为参数整形+指令翻译（内部转发官方 runtime 或引导模型直调）；dsh 维持 stdio-rpc 直派 |
| T2.3 | 修 pid 防御缺陷 | 已知 P1：pid 防御把 http/dsh 重试永久禁用；修后重试/降级路由恢复可用，修不好则删 |

## 阶段 3：减面退役（约 0.5 天，省约 4k 行 / 43%）

| # | 任务 | 前置 |
|---|------|------|
| T3.1 | http runner 退役（~1206 行） | T0.2 对位验证通过 |
| T3.2 | 旧定时器退役：wake-agent / watchdog / metrics 采样 / selfcheck / diagnose | T1.2 投影稳定运行一周 |
| T3.3 | worktree 模块 deprecated | 文档指路官方 worktreeName 参数（ACP 场景留开关） |
| T3.4 | harness_permission 评估退役 | ACP `/acp permissions` 实测替代后 |
| T3.5 | README 补「何时不需要本插件」 | 单 opencode 委派直接官方 spawn |

## 阶段 4：dsh ACP 壳（押后）

- ACP↔dsh JSON-RPC 翻译壳，dsh 进官方 harness 表后 `sessions_spawn` 直派 dsh；
- 插件 dsh adapter 退役，版本门禁逻辑保留在壳内；
- **触发条件**：dsh 发布稳定版（脱离 pre-stable 破坏性变更期）。

## 退出条件（逐支柱退役，写进后续 RFC）

官方同时具备：(a) 可查询任务事件 API；(b) 执行层重试/降级钩子；(c) adapter 级版本门禁；(d) dsh 官方 adapter——插件逐根支柱退役，只留微信告警脚本。

## 风险与对策

| 风险 | 对策 |
|------|------|
| acpx 官方后端新，可能有坑 | 阶段 0 先实测，不切默认路由；坑多则放缓阶段 2 |
| agent_end 不覆盖子代理 turn | 降级快照 diff；官方后续补事件 API 时迁移 |
| 官方接口面迭代快 | 每次网关版本升级后回审 hook 面与 spawn 参数（升级=接口契约断裂事件） |
| 双轨期任务重复登记 | source 字段 + 幂等键（sessionKey）去重 |

## 实施纪律

- 每阶段独立提交 + 测试回归 + 网关重启验证（微信断窗提前报备）；
- 阶段 1 上线后观察一周再进阶段 3 删代码；
- **v0.5 仅本地：不发 ClawHub、不推公开版本**；镜像仓提交留痕，README 标注 local-only；
- 双轨切换一律走配置键，禁止代码级硬切换；每次切换后跑冒烟（echo + 真实派单）再观察。

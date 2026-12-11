# RFC v0.5 — 收敛为官方子智能体体系之上的编排补充层（激进版）

> 日期：2026-12-11（同日两次修订：双轨配置化+仅本地 → 老李拍板目标与节奏激进化）
> 状态：计划（周末冲刺，2天内完成阶段 0–3）
> 前置：2026-12-10 三路审计终版（reports/2026-12-10-harness-bridge-vs-official-audit.md）
> 背景：OpenClaw 2026.12.2 起 `sessions_spawn(runtime:"acp")` + acpx 后端将外部 harness 收编为一等公民。插件不再做第二套委派引擎，转向四根支柱：路由重试降级 / 事件台账+成本 / 微信状态行 / 版本门禁+dsh 桥。

---

## 0. 目标与非目标

**激进目标（老李拍板 2026-12-11 晚）**
1. 官方通道**默认化**：编码委派默认走 `sessions_spawn(runtime:"acp")`，插件 runner 降为配置可切的回退（不再是默认）；
2. 一次性退役：不做 deprecated 过渡期，阶段 0–3 压缩为**周末冲刺**，验证通过当天删码，插件从 ~9.7k 行砍到 **≤3k 行**；
3. **dsh ACP 壳提前纳入 v0.5**：不等 dsh 脱离 pre-stable——仅本地测试不怕破坏性变更，dsh 升级跟着改壳；
4. 重试/降级路由让位官方：本地场景失败靠微信告警+人工重试可接受，该模块随阶段 3 退役（修 pid 缺陷的 P1 随之取消）；
5. 终态两根半支柱：**观测投影（台账+状态行+告警+成本）+ dsh 桥（含版本门禁）**，路由引导并入观测投影的回合注入。

**回滚保险**：阶段 3 删码前打 tag `v0.4-final`；双轨配置键保留（`delegate.backend` 可切回 plugin-runner），但 plugin-runner 代码本体退役后该键仅对 dsh 生效。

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

## 冲刺节奏（2 天完成阶段 0–3）

**今晚（阶段 0，约 0.5h）**

| # | 任务 | 说明 |
|---|------|------|
| T0.1 | 启用 acpx 后端 | `openclaw config set plugins.entries.acpx.enabled true`（热生效） |
| T0.2 | ACP 派 opencode 实测 | 三差异点：成本/token 提取口径、resume 语义、静默核查 |
| T0.3 | 观测面侦察 | 实测 `agent_end` hook 是否覆盖官方子代理 turn（官方无子代理专用 hook，此为阶段 1 实现路径闸门） |
| T0.4 | 对位实测报告 | 与插件 http runner 同任务对跑，数据留档 |

**明天上午（阶段 1，观测投影）**

| # | 任务 | 说明 |
|---|------|------|
| T1.1 | 台账并轨 | task 表加 `source` 字段（official-subagent / harness-bridge / exec），SQLite 迁移 |
| T1.2 | 官方任务采集 | 按 T0.3 结论实现（首选 agent_end 识别子代理会话；降级快照 diff） |
| T1.3 | 状态行扩展 | 微信状态行纳入官方任务，双源去重 |
| T1.4 | 失败告警并轨 | 官方子代理失败同样 1 分钟内微信告警 |
| T1.5 | 成本日报并轨 | 官方 per-run stats 采集，日报双源合并 |

**验收**：微信状态行同时显示官方与插件任务；成本日报覆盖两套体系；官方任务失败有微信告警。

**明天下午（阶段 2，路由默认化 + 薄壳化）**

| # | 任务 | 说明 |
|---|------|------|
| T2.1 | 路由 guided 默认化 | agent_turn_prepare 注入路由规则：编码→官方 ACP（**默认**）；杂活→dsh；纯推理→native；`routing.mode` 配置可切回 manual |
| T2.2 | harness_run 薄壳化 | opencode 路径改参数整形+指令翻译；dsh 维持 stdio-rpc 直派 |
| T2.3 | `delegate.backend` 落地 | official-acp 为编码默认值，plugin-runner 为配置回退 |

**明天晚（阶段 3，一次性退役）**

| # | 任务 | 说明 |
|---|------|------|
| T3.0 | 打 tag `v0.4-final` | 删码前回滚点 |
| T3.1 | http runner 退役（~1206 行） | T0.2 对位验证通过即删，不留 deprecated |
| T3.2 | 旧定时器全退役：wake-agent / watchdog / metrics 采样 / selfcheck / diagnose | 当天删 |
| T3.3 | worktree 模块删除 | 文档指路官方 worktreeName 参数 |
| T3.4 | harness_permission + 重试/降级路由模块删除 | 官方 ACP permissions 替代；失败靠微信告警人工重试 |
| T3.5 | README 更新 | 「何时不需要本插件」+ v0.5 local-only 标注 |

**阶段 4（dsh ACP 壳，纳入本冲刺，阶段 3 后开工）**

- ACP↔dsh JSON-RPC 翻译壳，dsh 进官方 harness 表后 `sessions_spawn` 直派 dsh；
- 仅本地测试，dsh 破坏性变更跟着改壳；完成后插件 dsh adapter 退役，版本门禁保留在壳内；
- 终态插件 ≤3k 行：观测投影 + dsh 桥（含版本门禁）+ 微信状态行。

## 退出条件（逐支柱退役，写进后续 RFC）

官方同时具备：(a) 可查询任务事件 API；(b) 执行层重试/降级钩子；(c) adapter 级版本门禁；(d) dsh 官方 adapter——插件逐根支柱退役，只留微信告警脚本。

## 风险与对策（激进节奏下的对冲）

| 风险 | 对策 |
|------|------|
| acpx 官方后端新，可能有坑 | 阶段 0 先实测；坑大则 `delegate.backend` 切回 plugin-runner（配置回退，代码已删则从 v0.4-final tag 恢复） |
| agent_end 不覆盖子代理 turn | 降级快照 diff 当天实现，不阻塞冲刺 |
| 删码过猛误伤 | v0.4-final tag 回滚点 + 每删一个模块跑全量测试 + echo/真实派单冒烟 |
| dsh 壳被 pre-stable 变更打破 | 仅本地使用可接受；壳内版本门禁拦截越界版本，升级跟改 |
| 双轨期任务重复登记 | source 字段 + sessionKey 幂等去重 |

## 实施纪律

- 每阶段独立提交 + 测试回归 + 网关重启验证（微信断窗提前报备）；
- 阶段 1 上线后观察一周再进阶段 3 删代码；
- **v0.5 仅本地：不发 ClawHub、不推公开版本**；镜像仓提交留痕，README 标注 local-only；
- 双轨切换一律走配置键，禁止代码级硬切换；每次切换后跑冒烟（echo + 真实派单）再观察。

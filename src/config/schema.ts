/**
 * config/schema.ts — 插件配置 JSON Schema（TypeBox）
 *
 * 从 index.ts 抽出（2026-12-03 批4 瘦身）：纯静态定义，无运行时依赖。
 * BridgeConfig 类型在 core/adapters.ts（从 adapter 配置结构定义）。
 * 全部键有默认值（零配置可跑），权威清单见 docs/config-reference.md。
 */
import { Type } from "typebox";

const configSchema = Type.Object({
  dataDir: Type.Optional(
    Type.String({ description: "数据目录（台账/任务日志/用户 adapter），默认 ~/.openclaw/harness-bridge" }),
  ),
  adaptersDir: Type.Optional(Type.String({ description: "额外 adapter 目录，同名文件覆盖内置" })),
  paramsFile: Type.Optional(Type.String({ description: "模型参数字典 JSON 路径，覆盖内置字典" })),
  notifyCommand: Type.Optional(
    Type.String({
      description:
        "后台任务完成时执行的 shell 命令（env: HB_TASK_ID/HB_HARNESS/HB_STATUS/HB_EXIT_CODE/HB_SESSION_ID/HB_LOG_FILE）",
    }),
  ),
  defaultTimeoutMs: Type.Optional(Type.Number({ description: "harness_run 默认超时毫秒" })),
  defaultTimeoutByTaskType: Type.Optional(
    Type.Record(Type.String(), Type.Number(), {
      description:
        "v0.4.4 taskType → 默认超时毫秒映射（未显式传 timeoutMs 时优先于内置默认：coding 45min，general/analysis/search 10min）",
    }),
  ),
  globalWorkspace: Type.Optional(
    Type.String({
      description:
        "v0.4.4 全局兜底工作空间：harness_run 未传 cwd 时用它（经 directory header 传给 serve）；再未配置则用 serve 进程默认目录",
    }),
  ),
  successNotifyMinDurationMs: Type.Optional(
    Type.Number({
      description:
        "v0.4.4 成功通知阈值毫秒：后台任务时长达到阈值才推 HB_ALERT=task_success 通知；≤0 禁用（默认 60000=1 分钟；v0.4.13 静默死区修复，原 300000=5 分钟）",
    }),
  ),
  statusLineEnabled: Type.Optional(
    Type.Boolean({ description: "出站消息强制追加「后台任务」状态行（默认开启）" }),
  ),
  taskboardFile: Type.Optional(
    Type.String({ description: "taskboard.md 路径，状态行合并其「进行中」段" }),
  ),
  turnPrepareEnabled: Type.Optional(
    Type.Boolean({
      description: "v0.4.1 每回合 agent_turn_prepare 注入后台任务清单（默认开启，无任务零注入）",
    }),
  ),
  metricsEnabled: Type.Optional(
    Type.Boolean({
      description: "v0.4.1 进程内观测采样器：内存/事件循环延迟每分钟采样，环形缓冲24h（默认开启）",
    }),
  ),
  sampler: Type.Optional(
    Type.Object({
      enabled: Type.Optional(
        Type.Boolean({
          description: "v0.4.10 观测采样器开关，默认关闭；开启后每分钟采样并按天归档",
        }),
      ),
      archiveDays: Type.Optional(
        Type.Number({ description: "v0.4.10 采样归档保留天数，超期归档文件自动清理" }),
      ),
    }),
  ),
  eventRetentionDays: Type.Optional(
    Type.Number({
      description: "v0.4.1 task_event 事件流水保留天数，默认 30，0 表示不清理",
    }),
  ),
  agentOpsLogEnabled: Type.Optional(
    Type.Boolean({
      description: "v0.4.5 agent 层操作日志：exec/edit/harness_run 等自动打进统一日志（默认开启）",
    }),
  ),
  agentOpsLogFile: Type.Optional(
    Type.String({
      description: "v0.4.5 agent 层操作日志文件路径，默认 <dataDir>/agent-ops.log",
    }),
  ),
  agentOpsLogMaxBytes: Type.Optional(
    Type.Number({
      description: "v0.4.6 agent-ops 日志轮转阈值字节，默认 10485760（10MB），0=禁用轮转",
    }),
  ),
  agentOpsLogKeep: Type.Optional(
    Type.Number({
      description: "v0.4.6 agent-ops 日志轮转保留份数（.1~.N），默认 7",
    }),
  ),
  dailyReport: Type.Optional(
    Type.Object({
      enabled: Type.Optional(
        Type.Boolean({ description: "v0.4.6 台账日报推送开关，默认开启" }),
      ),
      hour: Type.Optional(
        Type.Number({
          description: "v0.4.6 日报推送时刻（Asia/Shanghai 小时），默认 21 点，到达即发（当日仅一次）",
        }),
      ),
    }),
  ),
  worktree: Type.Optional(
    Type.Object({
      enabled: Type.Optional(
        Type.Boolean({
          description:
            "v0.4.8 worktree 隔离开关（默认 false）：开启后 harness_run 传 worktree=true 才会在 <dataDir>/worktrees/<taskId> 建独立 git worktree（分支 hb-wt/<taskId>）执行任务",
        }),
      ),
    }),
  ),
  doctorSchedule: Type.Optional(
    Type.Object({
      enabled: Type.Optional(
        Type.Boolean({ description: "v0.4.8 doctor 定时体检开关，默认开启" }),
      ),
      hour: Type.Optional(
        Type.Number({
          description: "v0.4.8 体检时刻（Asia/Shanghai 小时），默认 8 点，到达即检（当日仅一次）；error 级异常经 notifyCommand 推送",
        }),
      ),
    }),
  ),
  hostVersionOverride: Type.Optional(
    Type.String({
      description:
        "v0.4.8 宿主版本覆盖：设置后 selfcheck/doctor 直接采用该版本号，跳过特性检测（旧宿主无版本 API 时用，如 \"2026.7.1-2\"）",
    }),
  ),
  delegate: Type.Optional(
    Type.Object({
      backend: Type.Optional(
        Type.Union([Type.Literal("official-acp"), Type.Literal("plugin-runner")], {
          description:
            "v0.5-phase2 委派后端双轨，默认 official-acp：opencode 目标 harness_run 薄壳直派（返回 sessions_spawn 调用计划由调用方执行，台账 source=official-subagent）；plugin-runner 为配置回退走插件 http/cli runner（source=harness-bridge），切换/回退只改配置不动代码",
        }),
      ),
    }),
  ),
  routing: Type.Optional(
    Type.Object({
      mode: Type.Optional(
        Type.Union([Type.Literal("manual"), Type.Literal("guided")], {
          description:
            "v0.5-phase2 回合路由注入模式，默认 guided：guided 在无后台任务回合注入简短委派路由提示（编码→官方 ACP / 杂活→dsh / 纯推理→native），有任务回合注入任务清单（清单优先）；manual 维持现状（无任务零注入）",
        }),
      ),
      default: Type.Optional(
        Type.String({ description: "v0.4.3 默认 harness（未显式指定且 taskType 无匹配时使用）" }),
      ),
      rules: Type.Optional(
        Type.Array(
          Type.Object({
            taskType: Type.String({ description: "任务类型，如 coding/general/analysis/search" }),
            harness: Type.String({ description: "目标 adapter id" }),
            fallback: Type.Optional(
              Type.Array(Type.String(), { description: "规则级降级链（覆盖 routing.fallback 同名项）" }),
            ),
          }),
          { description: "v0.4.3 taskType → harness 路由规则覆盖（优先于 capabilities 匹配）" },
        ),
      ),
      fallback: Type.Optional(
        Type.Record(Type.String(), Type.Array(Type.String()), {
          description: "v0.4.3 harness → 降级链（重试耗尽且 harness 不可用时依次接管）",
        }),
      ),
      retryAttempts: Type.Optional(
        Type.Number({ description: "v0.4.3 失败后同 harness 自动重试次数，默认 1，0 关闭" }),
      ),
    }),
  ),
  healthWatchdog: Type.Optional(
    Type.Object({
      enabled: Type.Optional(Type.Boolean({ description: "v0.4.3 定时探活开关，默认开启" })),
      intervalMs: Type.Optional(
        Type.Number({ description: "v0.4.3 探活间隔毫秒，默认 300000（5 分钟）" }),
      ),
    }),
  ),
  timeouts: Type.Optional(
    Type.Object({
      idleTimeoutMs: Type.Optional(
        Type.Number({
          description: "http 任务 SSE 流静默核查阈值毫秒，默认 300000（5 分钟），0=禁用静默核查",
        }),
      ),
      maxDurationMs: Type.Optional(
        Type.Number({
          description:
            "http 任务总时长兜底毫秒，默认 7200000（2 小时）；触发后核查会话状态而非直接判失败；旧 timeoutMs 参数继续兼容",
        }),
      ),
      sessionCheckMaxRetries: Type.Optional(
        Type.Number({ description: "连续会话核查仍 running 的告警阈值次数，默认 3" }),
      ),
    }),
  ),
  permissionAsk: Type.Optional(
    Type.Object({
      enabled: Type.Optional(
        Type.Boolean({
          description:
            "v0.4.12 OpenCode 权限 ask 人工批准通道开关，默认 true；开启后 runner 轮询挂起权限并推 permission_ask 微信告警",
        }),
      ),
      timeoutMs: Type.Optional(
        Type.Number({
          description:
            "v0.4.12 权限挂起超时毫秒，默认 1800000（30 分钟）；超时自动 POST reject 并推 permission_timeout 告警",
        }),
      ),
    }),
  ),
  firstRun: Type.Optional(
    Type.Object({
      onboarding: Type.Optional(
        Type.Boolean({
          description:
            "v0.4.13 首次加载有感引导开关，默认 false；开启后插件首次加载探测 harness 可用性，全部不可用时经 notifyCommand 推送 Quick Start 指引（探测完成后写入 <dataDir>/onboarding-done.json 标记，仅引导一次）",
        }),
      ),
    }),
  ),
  observe: Type.Optional(
    Type.Object({
      officialSubagents: Type.Optional(
        Type.Boolean({
          description:
            "v0.5-phase1 官方子代理观测投影开关（默认 true）：经官方 typed hooks（subagent_spawned/progress/ended）把官方子代理与 ACP run 投影进台账/状态行/失败告警/成本日报；false 关闭采集",
        }),
      ),
    }),
  ),
  wakeAgent: Type.Optional(
    Type.Object({
      enabled: Type.Optional(
        Type.Boolean({
          description:
            "v0.4.12 任务终态唤醒编排 agent 开关，默认 false（默认关闭，存在同会话 writer 竞争等不稳定因素，显式配置 true 启用）；终态通知送达后经 openclaw system event 注入单行唤醒文本（成功需达 successNotifyMinDurationMs 门槛）",
        }),
      ),
      timeoutMs: Type.Optional(
        Type.Number({
          description: "v0.4.12 openclaw 注入超时毫秒，默认 15000；CLI 不可用时仅告警跳过（fail-open）",
        }),
      ),
      sessionKey: Type.Optional(
        Type.String({
          description:
            "v0.4.12 注入目标会话 key（如 agent:main:openclaw-weixin:direct:xxx），缺省=agent main session；定向唤醒用户可见会话时配置",
        }),
      ),
    }),
  ),
});


export { configSchema };

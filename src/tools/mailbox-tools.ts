/**
 * tools/mailbox-tools.ts — v0.5-comm（P0）消息信箱消费工具（mailbox_fetch）
 *
 * pull-only 消费面：CLI harness（opencode/dsh）任务启动时按 agentId 拉取发给自己的消息；
 * 官方子代理结果由 official-collector 自动写 task.result（corrId=runId），调用方拿到
 * spawn receipt 后按 corrId 聚合拉取（复用台账 retryOf 链语义做任务关联溯源）。
 *
 * 语义（与 Mailbox 对齐）：
 * - markRead=true 认领（queued→delivered，同 msgId 不重复投递）；默认 false 只读不认领；
 * - ack=[msgId] 显式确认消费完成（→acked，仍可按 status 过滤回看，到期统一物理清理）；
 * - 不做 push、不做长轮询、不做广播 —— 明确不做清单见 docs/RFC-v0.5.md 与 comm 设计终版。
 */
import { Type } from "typebox";
import type { BridgeConfig } from "../core/adapters.js";

export interface MailboxToolDeps {
  openLedger: any; // 类型随接线层对齐收紧（与 task-tools 同风格）
}

export function buildMailboxTools(deps: MailboxToolDeps, tool: any) {
  return [
    tool({
      name: "mailbox_fetch",
      label: "Mailbox Fetch",
      description:
        "v0.5-comm 消息信箱（pull-only）：拉取委派任务的结果回传（task.result）与中途进度（task.progress）。" +
        "官方子代理任务在终态结算时自动写 task.result（corrId=sessions_spawn receipt 的 runId）；" +
        "按 corrId 聚合同一次派发的结果与进度，按 agentId 过滤发给自己（to_agent）的消息，'*' 开放信封兜底命中。" +
        "markRead=true 认领消息（queued→delivered，不会重复投递），默认只读；ack=[msgId] 处理完显式确认。",
      parameters: Type.Object({
        agentId: Type.Optional(
          Type.String({
            description:
              "按收件人过滤（to_agent 精确匹配，'*' 开放信封也命中）；省略 = 不过滤（查看全部）",
          }),
        ),
        corrId: Type.Optional(
          Type.String({
            description:
              "按关联 ID 过滤：官方子代理 = spawn receipt 的 runId，同一派发的 task.result/task.progress 共享同一 corrId",
          }),
        ),
        type: Type.Optional(
          Type.String({ description: "按消息类型过滤：task.result（结果回传）/ task.progress（中途进度）" }),
        ),
        markRead: Type.Optional(
          Type.Boolean({
            description:
              "true = 认领消息（queued→delivered，幂等不重复投递），CLI 任务启动时拉取用；默认 false 只读不认领",
          }),
        ),
        status: Type.Optional(
          Type.String({
            description:
              "按状态过滤：queued（待投递）/ delivered（已认领）/ acked（已确认）/ expired（TTL 到期）；默认 markRead=true 时只投 queued，否则不过滤",
          }),
        ),
        limit: Type.Optional(
          Type.Number({ description: "返回条数上限（默认 20，上限 200），ts 正序 FIFO" }),
        ),
        ack: Type.Optional(
          Type.Array(Type.String(), {
            description: "显式确认消费：把指定 msgId 标记 acked（queued/delivered→acked），与拉取同调用或事后补偿均可",
          }),
        ),
      }),
      execute: async (params: any, config: any) => {
        const cfg = config as BridgeConfig;
        if (cfg.mailbox?.enabled === false) {
          return { error: "mailbox 已关闭（mailbox.enabled=false），消息写入与消费均停用" };
        }
        const mailbox = deps.openLedger(cfg).mailbox();
        const acked =
          Array.isArray(params.ack) && params.ack.length > 0
            ? mailbox.markAcked(params.ack.slice(0, 200))
            : undefined;
        const messages = mailbox.fetch({
          agentId: params.agentId,
          corrId: params.corrId,
          type: params.type,
          status: params.status,
          markRead: params.markRead === true,
          limit: params.limit,
        });
        return {
          total: messages.length,
          returned: messages.length,
          messages,
          ...(acked !== undefined ? { acked } : {}),
          hint:
            "pull-only 信箱：消费用 markRead=true（queued→delivered 幂等认领），处理完可 ack=[msgId]；" +
            "官方任务 corrId = spawn receipt 的 runId，按 corrId 聚合同一派发的结果与进度；" +
            "payload 只含引用与摘要，大对象走文件黑板（path+hash）",
        };
      },
    }),
  ];
}

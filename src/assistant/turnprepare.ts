import type { StatusLineSources, RunningItem } from "../observability/statusline.js";
import { ledgerRunningItems, taskboardRunningItems } from "../observability/statusline.js";
import type { RoutingMode } from "../core/adapters.js";

/**
 * v0.4.1 会话透明度补全：agent_turn_prepare 每回合注入后台任务清单。
 * - 无任务时不注入（零 token 开销）
 * - 有任务时注入简短清单（appendContext，追加到回合上下文尾部）
 * - 数据源与状态行同源：SQLite 台账（pid 存活校验）+ taskboard.md 进行中段
 *
 * v0.5-phase2（RFC T2.1）路由 guided 默认化：
 * - routing.mode=guided（默认）时，无任务回合注入简短委派路由提示
 *   （编码→官方 ACP / 杂活→dsh / 纯推理→native，固定文案控制在几百字符内避免上下文膨胀）
 * - 已有任务在跑的回合注入任务清单优先（清单取代路由提示，不双注入）
 * - routing.mode=manual 维持现状（无任务零注入）
 */

export interface TurnPrepareSources extends StatusLineSources {
  /** 注入清单最大条目数（默认 5） */
  maxItems?: number;
  /** v0.5-phase2 回合路由注入模式（routing.mode；未配置=guided 默认） */
  routingMode?: RoutingMode;
}

/** 注入清单最大条目数默认值 */
const DEFAULT_MAX_ITEMS = 5;

function formatTurnItems(items: RunningItem[], maxItems: number): string {
  const shown = items
    .slice(0, maxItems)
    .map((i) => (i.detail ? `- ${i.name}（${i.detail}）` : `- ${i.name}`));
  const more = items.length > maxItems ? `\n- …等共 ${items.length} 个` : "";
  return shown.join("\n") + more;
}

/**
 * v0.5-phase2（RFC T2.1）guided 委派路由提示（固定文案，~250 字符，勿膨胀）：
 * 三路引导——编码任务默认官方 ACP、杂活/检索走 dsh（显式 cwd）、纯推理走 native 子代理。
 */
export function buildRoutingPrompt(): string {
  return [
    "[harness-bridge] 委派路由指引：",
    "- 编码任务（写码/改码/构建/测试）→ 官方 ACP：sessions_spawn（runtime=\"acp\"，agentId=\"opencode\"，显式传 cwd）；走 harness_run 不带 harness 默认即此路",
    "- 杂活/检索/数据采集 → dsh：harness_run harness=\"dsh\"（显式传 cwd）",
    "- 纯推理/轻量子任务 → native 子代理：sessions_spawn（runtime 缺省）",
    "后台任务一律异步派发（wait=false），完成后用 harness_status 查收。",
  ].join("\n");
}

/**
 * 生成回合注入文本；无任务时 guided 模式注入路由提示、manual 模式返回 undefined（零注入）。
 */
export function buildTurnContext(sources: TurnPrepareSources): string | undefined {
  const items = [
    ...ledgerRunningItems(sources),
    ...taskboardRunningItems(sources.taskboardFile),
  ];
  if (items.length === 0) {
    // v0.5-phase2：guided（默认）无任务回合注入路由提示；manual 维持零注入
    return sources.routingMode === "manual" ? undefined : buildRoutingPrompt();
  }
  const maxItems = sources.maxItems ?? DEFAULT_MAX_ITEMS;
  const body = formatTurnItems(items, maxItems);
  return [
    `[harness-bridge] 当前后台任务 ${items.length} 个：`,
    body,
    "（完成情况用 harness_status 查询；本清单仅供你维护任务上下文，不要向用户重复或直接展示，用户问起时只回答其关心的任务）",
  ].join("\n");
}

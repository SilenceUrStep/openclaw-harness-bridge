/**
 * core/types.ts — 跨域共享的配置接口（单一事实源）
 *
 * 这些接口被 adapter 配置（core/adapters.ts）与实现模块（lib/permission.ts）共同引用，
 * 定义收敛在这里避免 core → lib 的反向依赖（依赖方向必须是 lib → core）。
 */

/** v0.4.12 OpenCode 权限 ask 人工批准通道配置（实现在 lib/permission.ts） */
export interface PermissionAskConfig {
  /** 默认 true，false 关闭探测/告警/守护全链路 */
  enabled?: boolean;
  /** 挂起超时毫秒，默认 1800000（30 分钟），超时自动 POST reject 并推 permission_timeout 告警 */
  timeoutMs?: number;
}

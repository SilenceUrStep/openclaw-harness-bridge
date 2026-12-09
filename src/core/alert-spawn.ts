/**
 * v0.4.14（audit P0-4/X-1+E-1）：统一 bash 告警执行器。
 *
 * 旧版 10 处 spawn("bash") 只有 2 处挂了 error 监听；bash 不存在（精简环境）时
 * 异步 'error' 事件冒泡为 uncaughtException 直接崩掉宿主网关，且四个 hook 的
 * catch 零日志 —— 告警链坏掉时无任何信号。
 *
 * 用法：所有 fire-and-forget 告警出口统一走 spawnAlert；内部：
 * ① child.on("error") 兜底（带 HB_ALERT 上下文的 console.error）
 * ② unref 防止通知进程拖住网关退出
 * ③ spawn 本身 throw 时 catch 并显性打日志（不再吞掉）
 */
import { spawn, type SpawnOptions } from "node:child_process";

export interface AlertSpawnOptions {
  /** 告警类型（HB_ALERT），用于日志定位 */
  alert?: string;
  /** 额外环境变量（与 process.env 合并） */
  env?: Record<string, string | undefined>;
  /** 传递给 spawn 的 stdio（默认 ignore） */
  stdio?: SpawnOptions["stdio"];
}

export function spawnAlert(command: string, opts?: AlertSpawnOptions): void {
  if (!command?.trim()) return;
  const label = opts?.alert ?? "unknown";
  const env = { ...process.env, ...(opts?.env ?? {}) };
  try {
    const child = spawn("bash", ["-c", command], {
      env,
      stdio: opts?.stdio ?? "ignore",
    });
    child.on("error", (err) => {
      try {
        console.error(`[harness-bridge] alert(${label}) spawn failed: ${err.message}`);
      } catch {
        // 日志自身失败静默（不放大故障）
      }
    });
    child.unref?.();
  } catch (err) {
    try {
      console.error(`[harness-bridge] alert(${label}) spawn threw: ${(err as Error).message}`);
    } catch {
      // 静默
    }
  }
}

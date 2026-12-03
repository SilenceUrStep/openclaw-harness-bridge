/**
 * tools/lifecycle-tools.ts — 只读诊断工具（harness_list / harness_doctor）
 *
 * 从 index.ts 抽出（2026-12-03 批4 瘦身）。工具对象原文搬运，deps 注入闭包引用。
 */
import { probeAllAdapters } from "../lifecycle/health.js";
import { runDoctor } from "../lifecycle/doctor.js";
import { Type } from "typebox";
import type { BridgeConfig } from "../core/adapters.js";
import { renderDoctorReport } from "../lifecycle/doctor.js";

/** 接线层注入的依赖（index.ts tools() 构造；对齐 index.ts 模块级引用） */
export interface ToolDeps {
}

export function buildLifecycleTools(deps: ToolDeps, tool: any) {
  return [
    tool({
          name: "harness_list",
          label: "Harness List",
          description:
            "列出已注册的编码 harness（声明式 adapter）及健康状态：二进制是否安装、版本、模型配置文件存在性；http 型 adapter 额外做 transport 探活（超时 3s）；binary 不可用时附诊断线索（PATH/悬空符号链接/候选路径，v0.4.3）。",
          parameters: Type.Object({}),
          execute: async (_params: any, config: any) => {
            const cfg = config as BridgeConfig;
            return probeAllAdapters(cfg);
          },
        }),
    tool({
          name: "harness_doctor",
          label: "Harness Doctor",
          description:
            "v0.4.7 一键体检，检查项收口：各 adapter 探活健康 / 宿主与 binary 版本探测 / binary 诊断（PATH、悬空符号链接线索）/ 台账健康（SQLite 完整性、WAL 大小、任务统计）/ worktree 残留（v0.4.8，已结束任务遗留的 worktree 清理提示）/ 配置校验（全部配置键当前值 vs 默认值）。输出人话体检报告：每项一行结论 + ✅/⚠️/❌ 分级 + 异常项修复建议。",
          parameters: Type.Object({}),
          execute: async (_params: any, config: any) => {
            const cfg = config as BridgeConfig;
            const report = await runDoctor(cfg);
            return {
              allOk: report.allOk,
              fullyHealthy: report.fullyHealthy,
              checks: report.checks,
              report: renderDoctorReport(report),
            };
          },
        }),
  ];
}
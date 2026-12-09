/**
 * tools/config-tools.ts — 配置写回工具（harness_sync_models / harness_mount）
 *
 * 从 index.ts 抽出（2026-12-03 批4 瘦身）。工具对象原文搬运，deps 注入闭包引用。
 */
import { getAdapter, listAdapters } from "../core/adapters.js";
import { loadParamDict } from "../core/params.js";
import { syncAdapterModels } from "../assistant/sync.js";
import { mountAdapterKnowledge } from "../assistant/mount.js";
import { Type } from "typebox";
import { resolveDataDir, type BridgeConfig } from "../core/adapters.js";
import { syncDshPatch, switchDshDefaultModel, switchDefaultModel } from "../assistant/sync.js";

/** 接线层注入的依赖（index.ts tools() 构造；对齐 index.ts 模块级引用） */
export interface ToolDeps {
  MAX_CHANGES: any; // 类型随接线层对齐收紧
  paramDictFile: any; // 类型随接线层对齐收紧
}

export function buildConfigTools(deps: ToolDeps, tool: any) {
  return [
    tool({
          name: "harness_sync_models",
          label: "Harness Sync Models",
          description:
            "按统一参数字典（exact/prefix/defaults 三级匹配）校准各 harness 的模型配置。默认只出报告；apply=true 时字段级 merge 写回（自动备份 + 写后验证）；setDefaultModel 切换默认模型。",
          parameters: Type.Object({
            harness: Type.Optional(
              Type.String({ description: "只处理指定 adapter id，默认全部支持模型配置的" }),
            ),
            apply: Type.Optional(Type.Boolean({ description: "写回配置，默认 false（只出报告）" })),
            setDefaultModel: Type.Optional(
              Type.String({ description: "切换默认模型，值如 provider/model" }),
            ),
          }),
          execute: async (params: any, config: any) => {
            const cfg = config as BridgeConfig;
            // v0.4.14（audit ④-2）：字典读失败转报告体，不抛异常 —— 本工具默认语义是「只出报告」
            let dict;
            try {
              dict = loadParamDict(deps.paramDictFile(cfg));
            } catch (err) {
              return { error: `模型参数字典读失败: ${(err as Error).message}` };
            }
            const apply = params.apply === true;
            let adapters = listAdapters(cfg).filter(
              (a) => a.config?.modelConfig || a.modelSync?.format === "dsh-patch",
            );
            if (params.harness) adapters = adapters.filter((a) => a.id === params.harness);
            if (adapters.length === 0) {
              return { error: "没有匹配的 adapter（或所选 adapter 未配置 modelConfig/modelSync）" };
            }
            const dataDir = resolveDataDir(cfg);
            const reports = adapters.map((a) => {
              const r =
                a.modelSync?.format === "dsh-patch"
                  ? syncDshPatch(a, dict, apply, dataDir)
                  : syncAdapterModels(a, dict, apply);
              if (r.changes.length > deps.MAX_CHANGES) {
                return {
                  ...r,
                  changes: r.changes.slice(0, deps.MAX_CHANGES),
                  changesTruncated: true,
                  totalChanges: r.changes.length,
                };
              }
              return r;
            });
            const defaultSwitches = params.setDefaultModel
              ? adapters.map((a) =>
                  a.modelSync?.format === "dsh-patch"
                    ? switchDshDefaultModel(a, params.setDefaultModel as string, apply, dataDir)
                    : switchDefaultModel(a, params.setDefaultModel as string, apply),
                )
              : [];
            return { apply, reports, defaultSwitches };
          },
        }),
    tool({
          name: "harness_mount",
          label: "Harness Mount",
          description:
            "把共享知识库目录挂载进指定 harness 的配置：external_directory 目录放行 + instructions 注入入口文件。默认只出报告；apply=true 字段级写回（自动备份 + 写后验证），已挂载内容自动跳过（幂等）。",
          parameters: Type.Object({
            harness: Type.String({ description: "adapter id，见 harness_list" }),
            path: Type.String({ description: "知识库目录绝对路径" }),
            inject: Type.Optional(
              Type.String({ description: "注入 instructions 的入口文件名，如 README.md" }),
            ),
            apply: Type.Optional(Type.Boolean({ description: "写回配置，默认 false（只出报告）" })),
          }),
          execute: async (params: any, config: any) => {
            const cfg = config as BridgeConfig;
            const adapter = getAdapter(cfg, params.harness);
            if (!adapter) {
              const known = listAdapters(cfg)
                .map((a) => a.id)
                .join(", ");
              return { error: `未知 harness: ${params.harness}（可用: ${known}）` };
            }
            return mountAdapterKnowledge(adapter, {
              path: params.path,
              inject: params.inject,
              apply: params.apply === true,
            });
          },
        }),
  ];
}
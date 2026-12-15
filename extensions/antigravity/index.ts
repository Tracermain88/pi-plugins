/**
 * Antigravity (agy CLI / ACP) 可插拔 Pi 扩展入口：
 * - 注册 antigravity Provider（离线秒开、占位 API Key、模型目录刷新）
 * - 注册 agy_tool 只读回放工具（零副作用、model-only、隐藏声明零 Token 污染）
 * - 生命周期：session_start / before_agent_start / model_select / session_shutdown
 * - 注册 /agy 命令族
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { JsonObject, JsonValue } from "@earendil-works/pi-ai";
import {
  loadConfig,
  mapPiSafetyModeToAgy,
  resolveAntigravityDataDir,
  sanitizeArg,
} from "./config";
import {
  createModelCatalog,
  FALLBACK_RAW_MODELS,
  foldRawModels,
  loadCachedCatalog,
  toPiModelDefinitions,
} from "./models";
import { getSessionBinding } from "./session-store";
import { AcpClientPool } from "./acp-transport";
import { ReplayStore } from "./replay-store";
import {
  createAntigravityRefreshModels,
  createAntigravityStreamSimple,
  refreshAntigravityCatalog,
  resolvePiSafetyModeFromContext,
  type AntigravityRuntime,
} from "./provider";
import { syncRuntimeFromDisk } from "./provider-runtime";
import { registerAgyCommands } from "./commands";

const AGY_TOOL_NAME = "agy_tool";
const AGY_PROVIDER_ID = "antigravity";
const AGY_PLACEHOLDER_API_KEY = "agy-cli-local";
const WATCH_DEBOUNCE_MS = 150;
const WATCHED_DATA_FILES = new Set(["config.json", "model-catalog.json", "accounts.json"]);

export interface RuntimeDataDirWatcher {
  close(): void;
}

/** 对 dataDir 挂载轻量 fs.watch：相关 JSON 写入后 150ms 防抖执行磁盘热同步 */
export function startRuntimeDataDirWatcher(
  runtime: AntigravityRuntime,
): RuntimeDataDirWatcher | null {
  let timer: NodeJS.Timeout | null = null;
  let closed = false;
  let watcher: fs.FSWatcher;
  const scheduleSync = (): void => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      if (!closed) syncRuntimeFromDisk(runtime);
    }, WATCH_DEBOUNCE_MS);
    timer.unref?.();
  };
  try {
    watcher = fs.watch(runtime.dataDir, { persistent: false }, (_eventType, filename) => {
      const name = filename ? path.basename(String(filename)) : "";
      if (name && !WATCHED_DATA_FILES.has(name)) return;
      scheduleSync();
    });
  } catch (err) {
    void err;
    return null;
  }
  const close = (): void => {
    if (closed) return;
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      watcher.close();
    } catch (err) {
      void err;
    }
  };
  watcher.on("error", () => {
    close();
  });
  return { close };
}

export function updateStatusBar(ctx: ExtensionContext, runtime: AntigravityRuntime): void {
  try {
    syncRuntimeFromDisk(runtime);
    if (ctx.model?.provider !== AGY_PROVIDER_ID) {
      ctx.ui.setStatus("antigravity", undefined);
      return;
    }
    const effectiveMode = mapPiSafetyModeToAgy(runtime.piSafetyMode, runtime.config.permissionMode);
    const piSessionId = runtime.piSessionId || ctx.sessionManager.getSessionId();
    const binding = piSessionId
      ? getSessionBinding(runtime.dataDir, piSessionId, runtime.persistSession !== false)
      : null;
    const account = binding?.accountId ?? "primary";
    const transport = runtime.config.transport.toUpperCase();
    ctx.ui.setStatus("antigravity", `AGY ${transport} · ${effectiveMode} · ${account}`);
  } catch (err) {
    // 状态栏属于非关键 UI，任何异常都不能影响对话
    void err;
  }
}

function syncContextState(ctx: ExtensionContext, runtime: AntigravityRuntime): void {
  runtime.cwd = ctx.cwd || runtime.cwd;
  try {
    const sessionId = ctx.sessionManager.getSessionId();
    if (sessionId) runtime.piSessionId = sessionId;
  } catch (err) {
    void err;
  }
  try {
    // --no-session / 无会话文件时仅存进程内内存，绝不写磁盘 sessions.json
    runtime.persistSession = Boolean(ctx.sessionManager.getSessionFile?.());
  } catch (err) {
    runtime.persistSession = false;
    void err;
  }
  runtime.piSafetyMode = resolvePiSafetyModeFromContext(ctx);
}

function buildSafeToolDetails(
  params: { run: string; step: number },
  extra: Record<string, JsonValue>,
): JsonObject {
  return {
    run: params.run,
    step: params.step,
    ...extra,
  };
}

export default async function (pi: ExtensionAPI): Promise<void> {
  const dataDir = resolveAntigravityDataDir();
  const config = loadConfig(dataDir);
  // 离线秒开：优先读取本地缓存（即便过期也先展示），无缓存则使用内置兜底目录
  const cachedCatalog = loadCachedCatalog(dataDir);
  const catalog = cachedCatalog ?? createModelCatalog(foldRawModels(FALLBACK_RAW_MODELS), "fallback");

  const runtime: AntigravityRuntime = {
    dataDir,
    config,
    catalog,
    acpPool: new AcpClientPool(),
    replayStore: new ReplayStore(),
    piSessionId: "",
    cwd: process.cwd(),
    piSafetyMode: "auto",
    persistSession: true,
  };

  const streamSimple = createAntigravityStreamSimple(runtime);
  const refreshModels = createAntigravityRefreshModels(runtime);

  const registerProvider = (): void => {
    pi.registerProvider(AGY_PROVIDER_ID, {
      name: "Antigravity (agy)",
      baseUrl: "local://agy",
      // 实际鉴权由本机官方 agy CLI 完成；非空占位 Key 让 Pi 模型选择器立即判定 provider 已就绪
      apiKey: AGY_PLACEHOLDER_API_KEY,
      api: "antigravity-agy-cli",
      models: toPiModelDefinitions(runtime.catalog.models),
      streamSimple,
      refreshModels,
    });
  };
  registerProvider();
  runtime.reregisterProvider = registerProvider;
  runtime.syncStatusUi = (ctx) => updateStatusBar(ctx, runtime);

  let dataDirWatcher: RuntimeDataDirWatcher | null = null;
  const ensureDataDirWatcher = (): void => {
    if (dataDirWatcher) return;
    dataDirWatcher = startRuntimeDataDirWatcher(runtime);
  };
  ensureDataDirWatcher();

  pi.registerTool({
    name: AGY_TOOL_NAME,
    label: "Antigravity 工具回放",
    description:
      "Antigravity 原生工具执行结果的只读镜像回放（零副作用，仅读取已录制的真实输出）",
    parameters: Type.Object({
      run: Type.String(),
      step: Type.Number(),
      tool: Type.Optional(Type.String()),
      input: Type.Optional(Type.Any()),
      kind: Type.Optional(Type.String()),
      title: Type.Optional(Type.String()),
      path: Type.Optional(Type.String()),
    }),
    exposure: "model-only",
    defaultActive: false,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    // 激活时从模型声明中隐藏，避免向 Antigravity/其他模型暴露冗余工具 Schema
    prepareLoadout: () => ({ hiddenDeclarations: [AGY_TOOL_NAME] }),
    execute: async (_toolCallId, params) => {
      try {
        const run = sanitizeArg(String(params.run ?? ""));
        const step = typeof params.step === "number" && Number.isFinite(params.step) ? Math.floor(params.step) : Number(params.step);
        const result = runtime.replayStore.getToolResult(run, step);
        if (!result) {
          return {
            content: [
              {
                type: "text",
                text: `未找到 Antigravity 工具回放结果（run=${run}, step=${String(params.step)}）。该回放会话可能已过期，请重新发起对话。`,
              },
            ],
            details: buildSafeToolDetails({ run, step }, {
              found: false,
              tool: typeof params.tool === "string" ? params.tool : null,
            }),
            isError: true,
          };
        }
        const text =
          result.output ??
          result.error ??
          (result.isError ? "Antigravity 工具执行失败（无详细输出）" : "（工具执行完成，无文本输出）");
        let safeInput: JsonValue = {};
        try {
          const parsed: unknown = JSON.parse(JSON.stringify(result.input ?? {}));
          safeInput = parsed as JsonValue;
        } catch {
          safeInput = {};
        }
        const extra: Record<string, JsonValue> = {
          found: true,
          tool: result.tool,
          input: safeInput,
          isError: result.isError,
        };
        if (result.kind) extra.kind = result.kind;
        if (result.title) extra.title = result.title;
        if (result.path) extra.path = result.path;
        if (result.durationMs !== undefined) extra.durationMs = result.durationMs;
        return {
          content: [{ type: "text", text }],
          details: buildSafeToolDetails({ run, step }, extra),
          isError: result.isError,
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [
            {
              type: "text",
              text: `读取 Antigravity 回放结果失败：${message}`,
            },
          ],
          details: buildSafeToolDetails(
            {
              run: sanitizeArg(String(params.run ?? "")),
              step: typeof params.step === "number" ? params.step : 0,
            },
            { found: false, error: true },
          ),
          isError: true,
        };
      }
    },
  });

  pi.on("session_start", (_event, ctx) => {
    ensureDataDirWatcher();
    syncContextState(ctx, runtime);
    updateStatusBar(ctx, runtime);
    // 后台静默刷新过期模型目录（绝不阻塞启动）
    const stale =
      runtime.catalog.source === "fallback" ||
      Date.now() - runtime.catalog.fetchedAt > runtime.config.modelsCacheTtlMs;
    if (stale) {
      void refreshAntigravityCatalog(runtime, { allowNetwork: true, force: true })
        .then(() => {
          // 静默同步刷新后的模型与真实思考档位映射，不打断当前会话
          runtime.reregisterProvider?.();
        })
        .catch(() => {
          // 网络不可用时保留缓存/兜底目录
        });
    }
  });

  pi.on("before_agent_start", (event, ctx) => {
    syncContextState(ctx, runtime);
    const providerId = ctx.model?.provider ?? event.systemPromptOptions.model?.provider;
    const options = event.systemPromptOptions;
    if (providerId === AGY_PROVIDER_ID) {
      if (!options.selectedTools.includes(AGY_TOOL_NAME)) {
        options.selectedTools.push(AGY_TOOL_NAME);
      }
      if (!options.hiddenTools.includes(AGY_TOOL_NAME)) {
        options.hiddenTools.push(AGY_TOOL_NAME);
      }
    } else {
      // 零污染关键门禁：其他任何厂商均彻底移除 agy_tool（含实时 active loadout）
      try {
        const active = pi.getActiveTools();
        if (active.includes(AGY_TOOL_NAME)) {
          pi.setActiveTools(active.filter((name) => name !== AGY_TOOL_NAME));
        }
      } catch (err) {
        void err;
      }
      for (let i = options.selectedTools.length - 1; i >= 0; i--) {
        if (options.selectedTools[i] === AGY_TOOL_NAME) options.selectedTools.splice(i, 1);
      }
      for (let i = options.hiddenTools.length - 1; i >= 0; i--) {
        if (options.hiddenTools[i] === AGY_TOOL_NAME) options.hiddenTools.splice(i, 1);
      }
    }
  });

  pi.on("model_select", (_event, ctx) => {
    updateStatusBar(ctx, runtime);
  });

  pi.on("session_shutdown", () => {
    if (dataDirWatcher) {
      dataDirWatcher.close();
      dataDirWatcher = null;
    }
    try {
      runtime.acpPool.closeAll();
    } catch (err) {
      void err;
    }
    try {
      runtime.replayStore.disposeAll();
    } catch (err) {
      void err;
    }
  });

  registerAgyCommands(pi, runtime);
}

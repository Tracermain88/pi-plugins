/**
 * Antigravity Pi Provider 入口（streamSimple / 模型目录刷新 / Pi 安全模式解析）：
 * - 识别 agy_tool 回放续接段 vs 新回合；
 * - 粘性选号 → ACP 优先（流前失败自动回退 CLI）→ effort 拒绝同号降级重试
 *   → 429 配额冷却换号 → TOS_VIOLATION 熔断停止换号；
 * - 严格遵循 Pi AssistantMessageEventStream 协议与精确 usage 上报。
 */

import {
  createAssistantMessageEventStream,
  type AssistantMessageEventStream,
  type Model,
  type RefreshModelsContext,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import type { ExtensionContext, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { buildAccountEnv } from "./account-env";
import { listAccounts } from "./account-store";
import { resolveAgyBin } from "./config";
import {
  createModelCatalog,
  FALLBACK_RAW_MODELS,
  foldRawModels,
  loadCachedCatalog,
  saveCachedCatalog,
  toPiModelDefinitions,
} from "./model-catalog";
import { fetchLiveModels } from "./models";
import {
  createAbortError,
  errorMessage,
  isAbortError,
  type AgyApi,
  type AntigravityRuntime,
} from "./provider-runtime";
import { detectContinuation } from "./provider-attempt";
import { handleContinuationSegment, handleNewTurn } from "./provider-turn";
import { SegmentWriter } from "./stream-writer";
import type { AgyModelCatalog } from "./types";

export type { AntigravityRuntime } from "./provider-runtime";

/** 构造 Pi streamSimple 实现（供 registerProvider 使用） */
export function createAntigravityStreamSimple(
  runtime: AntigravityRuntime,
): (
  model: Model<AgyApi>,
  context: TranscriptContext,
  options?: SimpleStreamOptions,
) => AssistantMessageEventStream {
  return (model, context, options) => {
    const stream = createAssistantMessageEventStream();
    const writer = new SegmentWriter(stream, model);

    void (async () => {
      try {
        if (options?.signal?.aborted) {
          writer.finishError("aborted", "请求已取消");
          return;
        }
        const continuation = detectContinuation(context.messages, runtime.replayStore);
        if (continuation) {
          if (continuation.kind === "missing" || !continuation.runId) {
            writer.finishError("error", "Antigravity 工具回放会话已过期，请重新发送消息。");
            return;
          }
          await handleContinuationSegment(
            continuation.runId,
            runtime,
            model,
            context,
            writer,
            options,
          );
          return;
        }
        await handleNewTurn(runtime, model, context, writer, options);
      } catch (err) {
        if (writer.ended) return;
        if (options?.signal?.aborted || isAbortError(err)) {
          writer.finishError("aborted", "请求已取消");
          return;
        }
        const message = errorMessage(err);
        writer.finishError("error", message || "Antigravity 调用失败");
      }
    })();

    return stream;
  };
}

export interface RefreshCatalogOptions {
  allowNetwork?: boolean;
  force?: boolean;
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** 刷新 Antigravity 模型目录（在线调用 agy models 并落盘缓存，离线读取缓存/兜底） */
export async function refreshAntigravityCatalog(
  runtime: AntigravityRuntime,
  options: RefreshCatalogOptions = {},
): Promise<AgyModelCatalog> {
  const cached = loadCachedCatalog(runtime.dataDir);
  if (options.allowNetwork === false) {
    if (runtime.catalog.models.length > 0 && runtime.catalog.source !== "fallback") {
      return runtime.catalog;
    }
    if (cached) {
      runtime.catalog = cached;
      return cached;
    }
    if (runtime.catalog.models.length > 0) return runtime.catalog;
    const fallback = createModelCatalog(foldRawModels(FALLBACK_RAW_MODELS), "fallback");
    runtime.catalog = fallback;
    return fallback;
  }
  const ttl = runtime.config.modelsCacheTtlMs;
  if (!options.force && cached && Date.now() - cached.fetchedAt <= ttl) {
    runtime.catalog = cached;
    return cached;
  }
  if (
    !options.force &&
    runtime.catalog.source === "live" &&
    Date.now() - runtime.catalog.fetchedAt <= ttl
  ) {
    return runtime.catalog;
  }
  const accounts = listAccounts(runtime.dataDir);
  const primary = accounts.find((account) => account.isPrimary) ?? accounts[0];
  let env: NodeJS.ProcessEnv = process.env;
  if (primary) {
    try {
      env = buildAccountEnv(primary, runtime.config, runtime.dataDir);
    } catch (err) {
      void err;
    }
  }
  const models = await fetchLiveModels(
    resolveAgyBin(runtime.config),
    env,
    options.signal,
    options.timeoutMs ?? 30_000,
  );
  const catalog = createModelCatalog(models, "live");
  saveCachedCatalog(runtime.dataDir, catalog);
  runtime.catalog = catalog;
  return catalog;
}

/** 构造 Pi registerProvider 的 refreshModels 回调 */
export function createAntigravityRefreshModels(
  runtime: AntigravityRuntime,
): (context: RefreshModelsContext) => Promise<ProviderModelConfig[]> {
  return async (context) => {
    try {
      const catalog = await refreshAntigravityCatalog(runtime, {
        allowNetwork: context.allowNetwork !== false,
        force: context.force,
        signal: context.signal,
      });
      return toPiModelDefinitions(catalog.models);
    } catch (err) {
      // 刷新失败时保留当前可用目录，避免模型选择器被清空
      void err;
      return toPiModelDefinitions(runtime.catalog.models);
    }
  };
}

/** 解析当前 Pi 安全模式（读取会话分支最新 pi-shell-mode 自定义条目） */
export function resolvePiSafetyModeFromContext(ctx: ExtensionContext): string {
  try {
    const branch = ctx.sessionManager.getBranch();
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i] as {
        type?: string;
        customType?: string;
        data?: { mode?: unknown };
      };
      if (entry?.type === "custom" && entry.customType === "pi-shell-mode") {
        const mode = entry.data?.mode;
        if (mode === "auto" || mode === "guard" || mode === "plan") return mode;
      }
    }
  } catch (err) {
    void err;
  }
  const envDefault = String(process.env.PI_SHELL_DEFAULT_MODE ?? "auto").trim().toLowerCase();
  if (envDefault === "auto" || envDefault === "guard" || envDefault === "plan") return envDefault;
  return "auto";
}

// 保留 createAbortError 引用，避免未使用导入告警并供潜在调试使用
export { createAbortError };

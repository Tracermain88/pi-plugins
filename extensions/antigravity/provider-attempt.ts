/**
 * Provider 单次尝试执行：ACP 优先、流前失败自动回退 CLI、工具回放续接元数据与早绑定。
 */

import type {
  Message,
  Model,
  SimpleStreamOptions,
  ToolCall,
  TranscriptContext,
} from "@earendil-works/pi-ai";
import type {
  AgyAccount,
  AgyEffort,
  AgyEffectivePermissionMode,
  AgyFoldedModel,
  AgyModelFamily,
} from "./types";
import { FALLBACK_RAW_MODELS, foldRawModels } from "./model-catalog";
import type { BuiltAgyPrompt } from "./prompt-builder";
import { AgyRunRecorder } from "./run-recorder";
import {
  AgyAttemptError,
  createAbortError,
  errorMessage,
  getRuntimeSessionBinding,
  isAbortError,
  isRecord,
  nonSystemMessages,
  persistSessionBinding,
  persistToolUseBinding,
  safeRecordSuccess,
  type AgyApi,
  type AntigravityRuntime,
} from "./provider-runtime";
import { consumeRecorderSegment, type SegmentWriter } from "./stream-writer";
import {
  AcpPreStreamError,
  isAcpPreStreamError,
  type AcpPromptOptions,
} from "./acp-transport";
import { startCliRun } from "./cli-transport";

export interface ContinuationLookup {
  kind: "continue" | "missing";
  runId?: string;
}

export function detectContinuation(
  messages: readonly Message[],
  store: AntigravityRuntime["replayStore"],
): ContinuationLookup | null {
  let tail: Message | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role === "system") continue;
    tail = message;
    break;
  }
  if (!tail || tail.role !== "toolResult" || tail.toolName !== "agy_tool") return null;
  const toolCallId = tail.toolCallId;
  let runId = store.getRunIdByToolCall(toolCallId);
  if (!runId) {
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i];
      if (message.role !== "assistant") continue;
      if (!Array.isArray(message.content)) continue;
      for (const block of message.content) {
        if (
          block &&
          typeof block === "object" &&
          (block as ToolCall).type === "toolCall" &&
          (block as ToolCall).id === toolCallId
        ) {
          const args = (block as ToolCall).arguments as unknown;
          if (isRecord(args) && typeof args.run === "string") {
            runId = args.run;
          }
        }
      }
      if (runId) break;
    }
  }
  if (!runId) return { kind: "missing" };
  const entry = store.get(runId);
  if (!entry) return { kind: "missing" };
  return { kind: "continue", runId };
}

export function resolveFoldedModel(
  runtime: AntigravityRuntime,
  model: Model<AgyApi>,
): AgyFoldedModel {
  const found = runtime.catalog.models.find((item) => item.id === model.id);
  if (found) return found;
  const fallback = foldRawModels(FALLBACK_RAW_MODELS).find((item) => item.id === model.id);
  if (fallback) {
    return {
      ...fallback,
      contextWindow: model.contextWindow || fallback.contextWindow,
      maxTokens: model.maxTokens || fallback.maxTokens,
    };
  }
  return {
    id: model.id,
    name: model.name || model.id,
    family: /claude/i.test(model.id) ? "claude" : "gemini",
    reasoning: true,
    contextWindow: model.contextWindow || 200000,
    maxTokens: model.maxTokens || 65536,
    supportedEfforts: [],
    defaultEffort: "high",
    effortToSlug: {},
    rawSlugs: [model.id],
  };
}

export interface AttemptOptions {
  runtime: AntigravityRuntime;
  model: Model<AgyApi>;
  context: TranscriptContext;
  options?: SimpleStreamOptions;
  writer: SegmentWriter;
  account: AgyAccount;
  family: AgyModelFamily;
  folded: AgyFoldedModel;
  transport: "acp" | "cli";
  modelSlug: string;
  effort: AgyEffort | null;
  builtPrompt: BuiltAgyPrompt;
  conversationId?: string;
  effectiveMode: AgyEffectivePermissionMode;
  piSessionId: string;
}

export function createStreamEventHook(
  model: Model<AgyApi>,
  options?: SimpleStreamOptions,
): ((data: unknown) => void | Promise<void>) | undefined {
  const callback = options?.onProviderStreamEvent;
  if (!callback) return undefined;
  return (data: unknown) => callback(data, model);
}

export async function resolvePayloadOverrides(
  attempt: AttemptOptions,
  defaultPrompt: string,
): Promise<{ prompt: string; modelSlug: string; conversationId?: string }> {
  const { runtime, model, options, account, transport, folded, effort, builtPrompt, effectiveMode } =
    attempt;
  const original: Record<string, unknown> = {
    provider: "antigravity",
    transport,
    protocol: transport === "acp" ? "acp-stdio-jsonrpc" : "cli-stream-json",
    model: model.id,
    modelId: folded.id,
    modelSlug: attempt.modelSlug,
    effort: effort ?? undefined,
    cwd: runtime.cwd,
    accountId: account.id,
    mode: effectiveMode,
    prompt: defaultPrompt,
    conversationId: attempt.conversationId,
    imageCount: builtPrompt.images.length,
  };
  let payload = original;
  if (options?.onPayload) {
    try {
      const replaced = await options.onPayload(original, model);
      if (isRecord(replaced)) {
        payload = { ...original, ...replaced };
      }
    } catch (err) {
      void err;
    }
  }
  const prompt =
    typeof payload.prompt === "string" && payload.prompt.length > 0 ? payload.prompt : defaultPrompt;
  const modelSlug =
    typeof payload.modelSlug === "string" && payload.modelSlug.trim().length > 0
      ? payload.modelSlug
      : attempt.modelSlug;
  const conversationId =
    typeof payload.conversationId === "string" && payload.conversationId.trim().length > 0
      ? payload.conversationId
      : attempt.conversationId;
  return { prompt, modelSlug, ...(conversationId ? { conversationId } : {}) };
}

export async function runAttempt(attempt: AttemptOptions): Promise<"done" | "toolUse"> {
  const { runtime, model, context, options, writer, account, family, folded, transport } = attempt;
  const recorder = new AgyRunRecorder();
  const runId = recorder.runId;
  runtime.replayStore.createRun(recorder, {
    accountId: account.id,
    modelId: folded.id,
    piSessionId: attempt.piSessionId,
    transport,
    createdAt: Date.now(),
  });

  const onAbort = () => {
    runtime.replayStore.abortRun(runId);
  };
  if (options?.signal) {
    if (options.signal.aborted) {
      runtime.replayStore.release(runId);
      throw createAbortError();
    }
    options.signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    const defaultPrompt = transport === "acp" ? attempt.builtPrompt.acpText : attempt.builtPrompt.cliText;
    const overrides = await resolvePayloadOverrides(attempt, defaultPrompt);
    const streamEventHook = createStreamEventHook(model, options);

    let handle;
    if (transport === "acp") {
      const acpOptions: AcpPromptOptions = {
        account,
        config: runtime.config,
        dataDir: runtime.dataDir,
        cwd: runtime.cwd,
        effectiveMode: attempt.effectiveMode,
        addDirs: runtime.config.addDirs,
        modelId: folded.id,
        modelSlug: overrides.modelSlug,
        effort: attempt.effort,
        prompt: overrides.prompt,
        fallbackHandoffPrompt: attempt.builtPrompt.fallbackHandoffPrompt,
        images: attempt.builtPrompt.images,
        conversationId: overrides.conversationId,
        runId,
        recorder,
        replayStore: runtime.replayStore,
        signal: options?.signal,
        onStreamEvent: streamEventHook,
      };
      handle = runtime.acpPool.startPrompt(acpOptions);
    } else {
      const addDirs = [...runtime.config.addDirs];
      if (attempt.builtPrompt.stagedImages.length > 0) addDirs.push(attempt.builtPrompt.mediaDir);
      handle = startCliRun({
        config: runtime.config,
        dataDir: runtime.dataDir,
        account,
        cwd: runtime.cwd,
        effectiveMode: attempt.effectiveMode,
        modelSlug: overrides.modelSlug,
        effort: attempt.effort,
        prompt: overrides.prompt,
        conversationId: overrides.conversationId,
        addDirs,
        runId,
        recorder,
        replayStore: runtime.replayStore,
        signal: options?.signal,
        onStreamEvent: streamEventHook,
      });
    }

    try {
      await handle.ready;
    } catch (err) {
      if (options?.signal?.aborted || isAbortError(err)) {
        throw createAbortError();
      }
      if (isAcpPreStreamError(err) || err instanceof AcpPreStreamError) {
        throw err;
      }
      throw new AgyAttemptError(errorMessage(err), "TRANSPORT_READY", false);
    }

    const outcome = await consumeRecorderSegment(recorder, writer, runtime, runId, options);
    safeRecordSuccess(runtime.dataDir, account.id, family);
    if (outcome.kind === "toolUse") {
      const meta = runtime.replayStore.get(runId)?.meta;
      const conversationId = outcome.conversationId ?? meta?.conversationId;
      persistToolUseBinding(
        runtime,
        runtime.piSessionId || attempt.piSessionId,
        account.id,
        folded.id,
        conversationId,
      );
      // 保留 store 中的运行句柄与工具回放结果，供 Pi 执行 agy_tool 后的下一分段续接
      return "toolUse";
    }
    const meta = runtime.replayStore.get(runId)?.meta;
    const conversationId = outcome.conversationId ?? meta?.conversationId;
    persistSessionBinding(
      runtime,
      runtime.piSessionId || attempt.piSessionId,
      account.id,
      folded.id,
      conversationId,
      nonSystemMessages(context.messages).length + 1,
    );
    runtime.replayStore.release(runId);
    return "done";
  } catch (err) {
    if (options?.signal?.aborted || isAbortError(err)) {
      runtime.replayStore.abortRun(runId);
      throw createAbortError();
    }
    runtime.replayStore.release(runId);
    throw err;
  } finally {
    if (options?.signal) {
      options.signal.removeEventListener("abort", onAbort);
    }
  }
}

// 类型占位导出，保持导入兼容
export type __ProviderAttemptBinding = ReturnType<typeof getRuntimeSessionBinding>;

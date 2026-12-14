/**
 * Provider 回合编排：
 * - 续接已录制回合（工具回放后继续排空事件队列）
 * - 新回合：粘性选号 / ACP 优先自动回退 CLI / effort 降级 / 配额换号 / TOS 熔断
 */

import type { Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { mapPiSafetyModeToAgy } from "./config";
import { listAccounts, selectAccount } from "./accounts";
import { classifyFailure } from "./failure-classifier";
import {
  FALLBACK_RAW_MODELS,
  foldRawModels,
  resolveCliModelSlug,
  resolveEffortSequence,
} from "./model-catalog";
import { buildAgyPrompt } from "./prompt-builder";
import type { AgyEffort } from "./types";
import {
  createAbortError,
  errorMessage,
  getRuntimeSessionBinding,
  isAbortError,
  nonSystemMessages,
  persistSessionBinding,
  persistToolUseBinding,
  safeRecordFailure,
  safeRecordSuccess,
  syncRuntimeFromDisk,
  type AgyApi,
  type AntigravityRuntime,
} from "./provider-runtime";
import { runAttempt, resolveFoldedModel, type AttemptOptions } from "./provider-attempt";
import { consumeRecorderSegment, type SegmentWriter } from "./stream-writer";
import {
  AcpPreStreamError,
  isAcpPreStreamError,
} from "./acp-protocol";

export async function handleContinuationSegment(
  runId: string,
  runtime: AntigravityRuntime,
  model: Model<AgyApi>,
  context: TranscriptContext,
  writer: SegmentWriter,
  options?: SimpleStreamOptions,
): Promise<void> {
  const entry = runtime.replayStore.get(runId);
  if (!entry) {
    writer.finishError("error", "Antigravity 工具回放会话已过期，请重新发送消息。");
    return;
  }
  const onAbort = () => runtime.replayStore.abortRun(runId);
  if (options?.signal) {
    if (options.signal.aborted) {
      runtime.replayStore.abortRun(runId);
      throw createAbortError();
    }
    options.signal.addEventListener("abort", onAbort, { once: true });
  }
  try {
    const outcome = await consumeRecorderSegment(entry.recorder, writer, runtime, runId, options);
    const folded = resolveFoldedModel(runtime, model);
    if (outcome.kind === "toolUse") {
      const meta = runtime.replayStore.get(runId)?.meta;
      if (meta?.accountId) safeRecordSuccess(runtime.dataDir, meta.accountId, folded.family);
      const conversationId = outcome.conversationId ?? meta?.conversationId;
      const piSessionId = runtime.piSessionId || meta?.piSessionId || "default";
      persistToolUseBinding(
        runtime,
        piSessionId,
        meta?.accountId ?? "primary",
        meta?.modelId ?? model.id,
        conversationId,
      );
      return;
    }
    const meta = runtime.replayStore.get(runId)?.meta;
    const conversationId = outcome.conversationId ?? meta?.conversationId;
    const piSessionId = runtime.piSessionId || meta?.piSessionId || "default";
    if (meta?.accountId) {
      safeRecordSuccess(runtime.dataDir, meta.accountId, folded.family);
    }
    persistSessionBinding(
      runtime,
      piSessionId,
      meta?.accountId ?? "primary",
      meta?.modelId ?? model.id,
      conversationId,
      nonSystemMessages(context.messages).length + 1,
    );
    runtime.replayStore.release(runId);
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

export async function handleNewTurn(
  runtime: AntigravityRuntime,
  model: Model<AgyApi>,
  context: TranscriptContext,
  writer: SegmentWriter,
  options?: SimpleStreamOptions,
): Promise<void> {
  syncRuntimeFromDisk(runtime);
  const piSessionId = runtime.piSessionId || options?.sessionId || "default";
  // 用户插话（steering）等场景下先中止同会话遗留旧 run，避免孤儿回合卡等待并误杀池化连接
  runtime.replayStore.abortRunsBySession(piSessionId);
  const binding = getRuntimeSessionBinding(runtime, piSessionId);
  const folded =
    runtime.catalog.models.find((item) => item.id === model.id) ??
    foldRawModels(FALLBACK_RAW_MODELS).find((item) => item.id === model.id) ??
    resolveFoldedModel(runtime, model);
  const family = folded.family;
  const efforts = resolveEffortSequence(folded, options?.reasoning);
  const effortSequence: (AgyEffort | null)[] = efforts.length > 0 ? efforts : [null];
  const effectiveMode = mapPiSafetyModeToAgy(runtime.piSafetyMode, runtime.config.permissionMode);
  const excludeIds = new Set<string>();
  const accounts = listAccounts(runtime.dataDir);
  const maxAccountAttempts = Math.max(4, accounts.length + 2);
  let lastError: Error | null = null;

  for (let accountAttempt = 0; accountAttempt < maxAccountAttempts; accountAttempt++) {
    const selection = selectAccount(runtime.dataDir, family, {
      pinnedAccountId: accountAttempt === 0 ? binding?.accountId : undefined,
      excludeIds,
    });
    if (!selection.account) {
      const cooling =
        selection.allCoolingDown && selection.earliestResetAt
          ? `，最早恢复时间：${new Date(selection.earliestResetAt).toISOString()}`
          : "";
      throw new Error(`${selection.reason}${cooling}`);
    }
    const account = selection.account;
    const effectiveBinding =
      binding && binding.accountId && binding.accountId !== account.id ? null : binding;
    const builtPrompt = buildAgyPrompt({
      messages: context.messages,
      binding: effectiveBinding,
      dataDir: runtime.dataDir,
      transport: runtime.config.transport,
      now: Date.now(),
    });
    const conversationId = effectiveBinding?.agyConversationId;
    let switchAccount = false;
    let excludeCurrentAccount = false;

    for (let ei = 0; ei < effortSequence.length; ei++) {
      const effort = effortSequence[ei];
      const hasNextEffort = ei < effortSequence.length - 1;
      const modelSlug = resolveCliModelSlug(folded, effort);
      const transports: ("acp" | "cli")[] =
        runtime.config.transport === "cli" ? ["cli"] : ["acp", "cli"];
      let tryNextEffort = false;

      for (const transport of transports) {
        if (options?.signal?.aborted) throw createAbortError();
        try {
          const attempt: AttemptOptions = {
            runtime,
            model,
            context,
            options,
            writer,
            account,
            family,
            folded,
            transport,
            modelSlug,
            effort,
            builtPrompt,
            conversationId,
            effectiveMode,
            piSessionId,
          };
          const result = await runAttempt(attempt);
          if (result === "done" || result === "toolUse") return;
        } catch (err) {
          if (options?.signal?.aborted || isAbortError(err)) {
            throw createAbortError();
          }
          const committed = err instanceof Error && "contentCommitted" in err
            ? Boolean((err as { contentCommitted?: boolean }).contentCommitted)
            : false;
          const message = errorMessage(err);
          const classification = classifyFailure(message);
          lastError = err instanceof Error ? err : new Error(message);

          if (committed) {
            if (
              classification.kind === "quota" ||
              classification.kind === "tos_violation" ||
              classification.kind === "auth"
            ) {
              safeRecordFailure(runtime.dataDir, account.id, family, classification);
            }
            if (classification.kind === "tos_violation") {
              throw new Error(
                `Antigravity 账号 ${account.alias}（${account.id}）触发 TOS_VIOLATION，已被隔离并熔断停止自动换号。${classification.summary} 请使用 /agy pool 检查或更换账号后重试。`,
              );
            }
            throw err;
          }

          if (classification.kind === "effort_unsupported") {
            if (hasNextEffort) {
              tryNextEffort = true;
              break;
            }
            throw err;
          }
          if (classification.kind === "tos_violation") {
            safeRecordFailure(runtime.dataDir, account.id, family, classification);
            throw new Error(
              `Antigravity 账号 ${account.alias}（${account.id}）触发 TOS_VIOLATION，已被隔离并熔断停止自动换号。${classification.summary} 请使用 /agy pool 检查或更换账号后重试。`,
            );
          }
          if (classification.kind === "quota" || classification.kind === "auth") {
            safeRecordFailure(runtime.dataDir, account.id, family, classification);
            switchAccount = true;
            // 配额冷却由 selectAccount 按模型族冷却桶自动跳过；登录失效需显式排除避免重复选中
            excludeCurrentAccount = classification.kind === "auth";
            break;
          }
          if (
            (isAcpPreStreamError(err) || err instanceof AcpPreStreamError) &&
            transport === "acp" &&
            transports.includes("cli")
          ) {
            // ACP 流前失败（非账号级问题）自动回退 CLI 同账号重试
            continue;
          }
          safeRecordFailure(runtime.dataDir, account.id, family, classification);
          throw err;
        }
      }

      if (switchAccount) break;
      if (tryNextEffort) continue;
    }

    if (switchAccount) {
      if (excludeCurrentAccount) excludeIds.add(account.id);
      continue;
    }
    break;
  }
  throw lastError ?? new Error("Antigravity 账号池无可用结果");
}

/**
 * ACP 单回合 prompt 执行器：
 * - 握手/建会话/设模型/设模式/prompt 全流程与流前错误契约；
 * - 同 sessionId 上一轮 abort 后保留 activeRun 槽位直到 promptRequest 真正 settle；
 * - 等待超时断开旧连接并由调用方重试新连接。
 */

import { sanitizeArg } from "./config";
import { classifyFailure } from "./failure-classifier";
import type { AgyTransportHandle } from "./replay-store";
import {
  AcpPreStreamError,
  AcpRpcError,
  AcpUpdateMapper,
  createAbortError,
  isAcpPreStreamError,
  isRecord,
  mapAcpStopReason,
  mapAcpUsage,
  scaleAcpUsageToContext,
} from "./acp-protocol";
import type { AcpActiveRunState } from "./acp-connection";
import type { AcpPromptOptions, PoolEntry } from "./acp-pool-types";

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface AcpPromptRunnerHost {
  getConnection(options: AcpPromptOptions): PoolEntry;
  evictConnection(key: string, connection: PoolEntry["connection"]): void;
  sessionIdleTimeoutMs: number;
}

export function startAcpPrompt(
  options: AcpPromptOptions,
  host: AcpPromptRunnerHost,
): AgyTransportHandle {
  const { recorder, runId } = options;
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  let finishReady = false;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => {});
  let resolveCompletion!: () => void;
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve;
  });

  const mapper = new AcpUpdateMapper();
  let abortWaiter: ((err: Error) => void) | null = null;
  const runState: AcpActiveRunState = {
    runId,
    sessionId: null,
    recorder,
    store: options.replayStore,
    mapper,
    onStreamEvent: options.onStreamEvent,
    aborted: false,
    terminated: false,
    readySettled: false,
    emittedContent: false,
    resolveReady: () => {
      if (finishReady) return;
      finishReady = true;
      resolveReady();
    },
    rejectReady: (error: Error) => {
      if (finishReady) return;
      finishReady = true;
      rejectReady(error);
    },
  };

  let connection: PoolEntry["connection"] | null = null;
  let activeSessionId: string | null = null;
  let slotRegistered = false;
  let slotReleased = false;
  let resolveSlot!: () => void;
  const slotPromise = new Promise<void>((resolve) => {
    resolveSlot = resolve;
  });
  let signalListener: (() => void) | null = null;

  const releaseSlot = () => {
    if (slotReleased) return;
    slotReleased = true;
    if (connection && activeSessionId) {
      connection.unregisterActiveRun(activeSessionId, runState);
      connection.clearInFlightPrompt(activeSessionId, slotPromise);
    }
    resolveSlot();
  };

  const abortInternal = () => {
    if (runState.aborted) return;
    runState.aborted = true;
    runState.terminated = true;
    if (activeSessionId && connection) {
      connection.notify("session/cancel", { sessionId: activeSessionId });
      // 不提前注销 activeRun：等待 promptRequest 真正 settle 后由 finally 释放槽位
    }
    if (!runState.readySettled) {
      runState.readySettled = true;
      runState.rejectReady(createAbortError());
    }
    abortWaiter?.(createAbortError());
  };

  const handle: AgyTransportHandle = {
    runId,
    recorder,
    ready,
    completion,
    abort: abortInternal,
  };

  recorder.onCancel(() => handle.abort());
  if (options.signal) {
    if (options.signal.aborted) {
      abortInternal();
    } else {
      signalListener = () => abortInternal();
      options.signal.addEventListener("abort", signalListener, { once: true });
    }
  }

  void (async () => {
    let promptRequest: Promise<unknown> | null = null;
    let promptSettled = false;
    try {
      if (runState.aborted) return;
      let finished = false;
      for (let attempt = 0; attempt < 2 && !finished; attempt++) {
        if (runState.aborted) return;
        const entry = host.getConnection(options);
        const conn = entry.connection;
        connection = conn;

        const failPre = (phase: string, err: unknown): never => {
          if (runState.aborted) throw createAbortError();
          const message = errorMessageOf(err);
          const rpcCode = err instanceof AcpRpcError ? err.rpcCode : undefined;
          throw new AcpPreStreamError(message, phase, rpcCode);
        };

        try {
          await conn.ensureInitialized();
        } catch (err) {
          failPre("initialize", err);
        }
        if (runState.aborted) return;

        // 1. session/resume 优先，失败自动回退 session/new
        let sessionId = sanitizeArg(options.conversationId ?? "").trim();
        let resumeFailed = false;
        let promptText = options.prompt;
        if (sessionId && conn.hasSession(sessionId)) {
          // 同一常驻连接上会话仍活跃，直接复用
        } else if (sessionId) {
          try {
            await conn.request(
              "session/resume",
              { sessionId, cwd: options.cwd, mcpServers: [] },
              { timeoutMs: 30_000 },
            );
            conn.addSession(sessionId);
          } catch (err) {
            if (runState.aborted) throw createAbortError();
            void err;
            sessionId = "";
            resumeFailed = true;
          }
        }
        if (!sessionId) {
          try {
            const created = await conn.request(
              "session/new",
              {
                cwd: options.cwd,
                mcpServers: [],
                ...(options.addDirs.length > 0
                  ? { additionalDirectories: options.addDirs }
                  : {}),
              },
              { timeoutMs: 30_000 },
            );
            const record = isRecord(created) ? created : {};
            const nested = isRecord(record.session) ? record.session : {};
            const createdId =
              typeof record.sessionId === "string"
                ? record.sessionId
                : typeof nested.id === "string"
                  ? nested.id
                  : typeof record.id === "string"
                    ? record.id
                    : "";
            if (!createdId) throw new Error("session/new 未返回 sessionId");
            sessionId = createdId;
            conn.addSession(sessionId);
          } catch (err) {
            failPre("session/new", err);
          }
        }
        if (runState.aborted) return;
        if (resumeFailed && options.fallbackHandoffPrompt?.trim()) {
          promptText = options.fallbackHandoffPrompt;
        }

        // 同 sessionId 必须等待上一轮 prompt 及其收尾彻底 settle，超时断开重开新连接
        const idle = await conn.waitForSessionIdle(sessionId, host.sessionIdleTimeoutMs);
        if (runState.aborted) return;
        if (!idle) {
          conn.close();
          host.evictConnection(entry.key, conn);
          connection = null;
          if (attempt === 1) {
            throw new AcpPreStreamError("等待同一会话上一轮请求结束超时", "session/wait");
          }
          continue;
        }

        activeSessionId = sessionId;
        runState.sessionId = sessionId;
        conn.registerActiveRun(sessionId, runState);
        conn.trackInFlightPrompt(sessionId, slotPromise);
        slotRegistered = true;
        recorder.pushEvent({ type: "conversation", conversationId: sessionId });

        // 2. 切模型（优先 effort slug），再尝试设置 thought_level 配置
        const modelIdToSet = sanitizeArg(options.modelSlug || options.modelId);
        try {
          await conn.request(
            "session/set_model",
            { sessionId, modelId: modelIdToSet },
            { timeoutMs: 30_000 },
          );
        } catch (err) {
          failPre("session/set_model", err);
        }
        if (options.effort) {
          try {
            await conn.request(
              "session/set_config_option",
              { sessionId, configId: "thought_level", value: options.effort },
              { timeoutMs: 30_000 },
            );
          } catch (err) {
            const message = errorMessageOf(err);
            // 仅当明确是 effort 档位被拒绝时才向上传播，以便同号降级重试
            if (classifyFailure(message).kind === "effort_unsupported") {
              failPre("session/set_config_option", err);
            }
            // 旧版本不支持 thought_level 配置项时忽略
          }
        }

        // 3. 切执行模式（skip 模式已在启动参数中放行，无需降权或设 auto）
        // auto / accept-edits 下发 default：让 agy 对每次编辑/命令都发起权限请求，
        // 由本地 selectAcpPermissionOutcome 按插件侧 effectiveMode 毫秒级确定性拦截。
        if (options.effectiveMode !== "skip") {
          const wireMode =
            options.effectiveMode === "auto" || options.effectiveMode === "accept-edits"
              ? "default"
              : "plan";
          try {
            await conn.request(
              "session/set_mode",
              { sessionId, modeId: wireMode },
              { timeoutMs: 30_000 },
            );
          } catch (err) {
            if (wireMode === "default" && !runState.aborted) {
              try {
                await conn.request(
                  "session/set_mode",
                  { sessionId, modeId: options.effectiveMode },
                  { timeoutMs: 30_000 },
                );
              } catch (fallbackErr) {
                failPre("session/set_mode", fallbackErr);
              }
            } else {
              failPre("session/set_mode", err);
            }
          }
        }
        if (runState.aborted) return;

        // 4. 发送 session/prompt
        const promptBlocks: Array<
          { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
        > = [];
        if (promptText.trim().length > 0) {
          promptBlocks.push({ type: "text", text: promptText });
        }
        for (const image of options.images) {
          promptBlocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
        }
        if (promptBlocks.length === 0) {
          promptBlocks.push({ type: "text", text: "" });
        }

        const abortPromise = new Promise<never>((_, reject) => {
          abortWaiter = reject;
        });
        const idleTimeoutMs = options.config.timeoutMs > 0 ? options.config.timeoutMs : 600_000;
        const onIdleTimeout = () => {
          if (runState.aborted) return;
          abortInternal();
          if (!recorder.isClosed) {
            recorder.pushEvent({ type: "error", message: `ACP 空闲超时：session/prompt（${idleTimeoutMs}ms 无活动）`, code: "ACP_IDLE_TIMEOUT", fatal: true });
          }
        };
        promptRequest = conn.request(
          "session/prompt",
          { sessionId, prompt: promptBlocks },
          { idleTimeoutMs, activityKey: sessionId, onIdleTimeout },
        );
        promptRequest.catch(() => {});
        const observedPrompt = promptRequest.then(
          (value) => {
            promptSettled = true;
            return value;
          },
          (err) => {
            promptSettled = true;
            throw err;
          },
        );
        observedPrompt.catch(() => {});

        try {
          const result = await Promise.race([observedPrompt, abortPromise]);
          if (!(runState.aborted || runState.terminated)) {
            runState.terminated = true;
            notifyRunStreamEvent(runState, result);
            for (const event of mapper.flushPending()) {
              runState.emittedContent = true;
              recorder.pushEvent(event);
            }
            const record = isRecord(result) ? result : {};
            const rawUsage = mapAcpUsage(record.usage);
            const lastContextUsed = mapper.contextUsed;
            const usage = rawUsage && lastContextUsed ? scaleAcpUsageToContext(rawUsage, lastContextUsed) : rawUsage;
            const stopReason = mapAcpStopReason(record.stopReason ?? record.stop_reason);
            if (!runState.readySettled) {
              runState.readySettled = true;
              runState.resolveReady();
            }
            if (usage) recorder.pushEvent({ type: "usage", usage });
            recorder.pushEvent({
              type: "done",
              stopReason,
              conversationId: sessionId,
              ...(usage ? { usage } : {}),
            });
          }
        } catch (err) {
          if (runState.aborted || isAbortError(err)) {
            // 交给 finally 等待 promptRequest 真正 settle
          } else if (!runState.terminated) {
            runState.terminated = true;
            const message = errorMessageOf(err);
            if (!runState.readySettled) {
              runState.readySettled = true;
              runState.rejectReady(
                new AcpPreStreamError(
                  message,
                  "prompt",
                  err instanceof AcpRpcError ? err.rpcCode : undefined,
                ),
              );
            } else {
              recorder.pushEvent({
                type: "error",
                message,
                code:
                  err instanceof AcpRpcError && err.rpcCode !== undefined
                    ? String(err.rpcCode)
                    : "ACP_ERROR",
                fatal: true,
              });
            }
          }
        }
        finished = true;
      }
    } catch (err) {
      if (runState.aborted || isAbortError(err)) return;
      if (!runState.terminated) {
        runState.terminated = true;
        const message = errorMessageOf(err);
        if (!runState.readySettled) {
          runState.readySettled = true;
          runState.rejectReady(
            isAcpPreStreamError(err) ? err : new AcpPreStreamError(message, "acp"),
          );
        } else {
          recorder.pushEvent({ type: "error", message, code: "ACP_ERROR", fatal: true });
        }
      }
    } finally {
      if (signalListener && options.signal) {
        options.signal.removeEventListener("abort", signalListener);
      }
      if (!slotRegistered) {
        releaseSlot();
        resolveCompletion();
      } else if (promptSettled || !promptRequest) {
        releaseSlot();
        resolveCompletion();
      } else {
        const pending = promptRequest;
        void pending
          .then(
            () => {},
            () => {},
          )
          .finally(() => {
            releaseSlot();
            resolveCompletion();
          });
      }
    }
  })();

  return handle;
}

function notifyRunStreamEvent(run: AcpActiveRunState, data: unknown): void {
  if (!run.onStreamEvent) return;
  try {
    const result = run.onStreamEvent(data) as unknown;
    if (result && typeof (result as PromiseLike<unknown>).then === "function") {
      void Promise.resolve(result).catch(() => {});
    }
  } catch (err) {
    void err;
  }
}

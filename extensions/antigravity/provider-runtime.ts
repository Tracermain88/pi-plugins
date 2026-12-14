/**
 * Provider 运行时公共类型与工具：
 * - AntigravityRuntime（含 --no-session 内存绑定标志 persistSession）
 * - usage 归一化（totalTokens 严格等于四项之和）、工具参数构造、会话绑定持久化辅助
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  calculateCost,
  type Model,
  type Usage,
} from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { listAccounts } from "./account-store";
import { recordAccountFailure, recordAccountSuccess } from "./account-selection";
import { loadConfig, sanitizeArg } from "./config";
import { loadCachedCatalog } from "./model-catalog";
import { getSessionBinding, saveSessionBinding } from "./session-store";
import type {
  AgyFailureClassification,
  AgyModelCatalog,
  AgyModelFamily,
  AgyRuntimeConfig,
  AgySessionBinding,
} from "./types";
import type { AgyRunUsage, AgyToolDoneEvent, ReplayStore } from "./replay-store";
import type { AcpClientPool } from "./acp-pool";

export type AgyApi = "antigravity-agy-cli" | (string & {});

/** 运行时共享上下文（由 index.ts 创建并注入 provider / commands） */
export interface AntigravityRuntime {
  dataDir: string;
  config: AgyRuntimeConfig;
  catalog: AgyModelCatalog;
  acpPool: AcpClientPool;
  replayStore: ReplayStore;
  piSessionId: string;
  cwd: string;
  piSafetyMode: string;
  /** 是否将会话绑定持久化到磁盘 sessions.json；--no-session 时为 false（仅内存 Map） */
  persistSession?: boolean;
  /** 可选：手动刷新后通知 index 重新注册模型目录 */
  reregisterProvider?: () => void;
  /** 可选：同步 UI 状态栏 */
  syncStatusUi?: (ctx: ExtensionContext) => void;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createAbortError(message = "请求已取消"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

/** 将整轮汇总用量写入 Pi Usage，totalTokens 始终等于 input + output + cacheRead + cacheWrite */
export function applyRunUsage(
  usage: Usage,
  runUsage: AgyRunUsage | undefined,
  model: Model<AgyApi>,
): void {
  if (runUsage) {
    usage.input = runUsage.inputTokens;
    usage.output = runUsage.outputTokens;
    usage.cacheRead = runUsage.cacheReadTokens;
    usage.cacheWrite = runUsage.cacheWriteTokens;
    if (runUsage.thoughtTokens !== undefined) usage.reasoning = runUsage.thoughtTokens;
  }
  usage.totalTokens =
    usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
  calculateCost(model, usage);
}

export function mapAgyStopReasonToPi(
  reason: string,
): Extract<"stop" | "length" | "toolUse" | "error", string> {
  switch (reason) {
    case "max_tokens":
      return "length";
    case "tool_use":
      return "toolUse";
    case "error":
    case "cancelled":
      return "error";
    case "refusal":
    case "end_turn":
    default:
      return "stop";
  }
}

export function nonSystemMessages<T extends { role?: string }>(messages: readonly T[]): T[] {
  return messages.filter((message) => message.role !== "system");
}

export function sanitizeJsonValue(value: unknown): unknown {
  try {
    const serialized = JSON.stringify(value ?? {});
    if (serialized === undefined) return {};
    return JSON.parse(serialized) as unknown;
  } catch {
    return {};
  }
}

export function buildToolArguments(
  runId: string,
  event: AgyToolDoneEvent,
): Record<string, unknown> {
  const cleanedInput = sanitizeJsonValue(event.input);
  const args: Record<string, unknown> = {
    run: runId,
    step: event.stepIndex,
    tool: event.tool,
    input: isRecord(cleanedInput) ? cleanedInput : {},
  };
  if (event.kind) args.kind = event.kind;
  if (event.title) args.title = event.title;
  if (event.path) args.path = event.path;
  const cleaned = sanitizeJsonValue(args);
  return isRecord(cleaned) ? cleaned : {};
}

export class AgyAttemptError extends Error {
  readonly code?: string;
  readonly contentCommitted: boolean;
  constructor(message: string, code: string | undefined, contentCommitted: boolean) {
    super(message);
    this.name = "AgyAttemptError";
    this.code = code;
    this.contentCommitted = contentCommitted;
  }
}

export function safeRecordSuccess(
  dataDir: string,
  accountId: string,
  family: AgyModelFamily,
): void {
  try {
    recordAccountSuccess(dataDir, accountId, family);
  } catch (err) {
    void err;
  }
}

export function safeRecordFailure(
  dataDir: string,
  accountId: string,
  family: AgyModelFamily,
  failure: AgyFailureClassification,
): void {
  try {
    recordAccountFailure(dataDir, accountId, family, failure);
  } catch (err) {
    void err;
  }
}

export function getRuntimeSessionBinding(
  runtime: AntigravityRuntime,
  piSessionId: string,
): AgySessionBinding | null {
  if (!piSessionId) return null;
  try {
    return getSessionBinding(
      runtime.dataDir,
      piSessionId,
      runtime.persistSession !== false,
    );
  } catch (err) {
    void err;
    return null;
  }
}

export function persistSessionBinding(
  runtime: AntigravityRuntime,
  piSessionId: string,
  accountId: string,
  modelId: string,
  conversationId: string | undefined,
  lastSyncedMsgCount: number,
): void {
  try {
    const binding: AgySessionBinding = {
      piSessionId,
      lastSyncedMsgCount,
      updatedAt: Date.now(),
      accountId,
      modelId,
    };
    const conv = sanitizeArg(conversationId ?? "").trim();
    if (conv) binding.agyConversationId = conv;
    saveSessionBinding(
      runtime.dataDir,
      binding,
      runtime.persistSession !== false,
    );
  } catch (err) {
    // 绑定持久化失败不应破坏已经完成的回答
    void err;
  }
}

/**
 * toolUse 分段返回前先行保存 conversationId 绑定，保留旧的 lastSyncedMsgCount 水位，
 * 待整轮 done 再推进水位；防止工具执行后中途取消丢失新建会话绑定。
 */
export function persistToolUseBinding(
  runtime: AntigravityRuntime,
  piSessionId: string,
  accountId: string,
  modelId: string,
  conversationId: string | undefined,
): void {
  const conv = sanitizeArg(conversationId ?? "").trim();
  if (!conv) return;
  const existing = getRuntimeSessionBinding(runtime, piSessionId);
  persistSessionBinding(
    runtime,
    piSessionId,
    accountId,
    modelId,
    conv,
    existing?.lastSyncedMsgCount ?? 0,
  );
}

/**
 * 磁盘配置、模型目录与账号池热同步：
 * 在回合开始 / /agy 命令 / 状态栏刷新 / fs.watch 防抖时轻量读取磁盘，
 * 让 GUI 修改无需重启即时生效。
 * config.json 不存在（ENOENT）时回退默认配置；文件损坏/占用时保持当前内存态。
 */
export function syncRuntimeFromDisk(runtime: AntigravityRuntime): void {
  try {
    const configPath = path.join(runtime.dataDir, "config.json");
    try {
      // 先确认可读且 JSON 合法，避免瞬时损坏把内存配置重置为默认值
      JSON.parse(fs.readFileSync(configPath, "utf8"));
      runtime.config = loadConfig(runtime.dataDir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        runtime.config = loadConfig(runtime.dataDir);
      }
    }
  } catch (err) {
    void err;
  }
  try {
    const diskCatalog = loadCachedCatalog(runtime.dataDir);
    if (diskCatalog) {
      const newer = diskCatalog.fetchedAt > runtime.catalog.fetchedAt;
      const upgradeFromFallback =
        runtime.catalog.source === "fallback" && diskCatalog.source !== "fallback";
      if (newer || upgradeFromFallback) {
        runtime.catalog = diskCatalog;
        runtime.reregisterProvider?.();
      }
    }
  } catch (err) {
    void err;
  }
  try {
    const accounts = listAccounts(runtime.dataDir);
    runtime.acpPool.reconcile(runtime.config, accounts);
  } catch (err) {
    void err;
  }
}

// 类型占位导出，保持模块导入兼容
export type __ProviderRuntimeReplayStore = ReplayStore;

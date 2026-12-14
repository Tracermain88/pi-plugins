/**
 * ACP 连接池类型与复用键构建。
 */

import type { spawn } from "node:child_process";
import { resolveAgyBin, sanitizeArg } from "./config";
import type {
  AgyAccount,
  AgyEffort,
  AgyEffectivePermissionMode,
  AgyRuntimeConfig,
} from "./types";
import type { AgyRunRecorder, ReplayStore } from "./replay-store";
import type { AcpConnection } from "./acp-connection";

export interface AcpPromptOptions {
  account: AgyAccount;
  config: AgyRuntimeConfig;
  dataDir: string;
  cwd: string;
  effectiveMode: AgyEffectivePermissionMode;
  addDirs: string[];
  modelId: string;
  modelSlug: string;
  effort?: AgyEffort | null;
  prompt: string;
  /** session/resume 失败回退 session/new 时改用的完整 handoff 提示词 */
  fallbackHandoffPrompt?: string;
  images: { data: string; mimeType: string }[];
  conversationId?: string;
  runId: string;
  recorder: AgyRunRecorder;
  replayStore: ReplayStore;
  signal?: AbortSignal;
  onStreamEvent?: (data: unknown) => void | Promise<void>;
}

export interface AcpClientPoolOptions {
  idleTtlMs?: number;
  now?: () => number;
  spawnImpl?: typeof spawn;
  defaultTimeoutMs?: number;
  sweepIntervalMs?: number;
  /** 同一 sessionId 等待旧 prompt settle 的超时（默认 5000ms） */
  sessionIdleTimeoutMs?: number;
}

export interface PoolEntry {
  key: string;
  connection: AcpConnection;
  lastUsedAt: number;
  effectiveMode: AgyEffectivePermissionMode;
  accountId: string;
  cwd: string;
}

export type AcpPoolKeyOptions = Pick<
  AcpPromptOptions,
  "account" | "config" | "cwd" | "effectiveMode" | "addDirs"
>;

/** 构建 ACP 连接复用键：纳入账号、工作区、模式、agyBin、生效代理与排序去重后的 addDirs */
export function buildAcpPoolKey(options: AcpPoolKeyOptions): string {
  const config = options.config as AgyRuntimeConfig | undefined;
  const agyBin = resolveAgyBin(config ? { agyBin: config.agyBin ?? "" } : null);
  const effectiveProxyUrl =
    sanitizeArg(options.account.proxyUrl ?? "").trim() ||
    sanitizeArg(config?.proxyUrl ?? "").trim();
  const dirs = Array.from(
    new Set(
      (options.addDirs ?? [])
        .map((dir) => sanitizeArg(dir).trim())
        .filter((dir) => dir.length > 0),
    ),
  ).sort();
  return [
    options.account.id,
    options.cwd,
    options.effectiveMode,
    agyBin,
    effectiveProxyUrl,
    dirs.join(","),
  ].join("::");
}

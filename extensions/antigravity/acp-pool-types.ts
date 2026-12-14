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
  /** 创建该连接时实际生效的代理地址（账号代理优先，其次全局配置） */
  effectiveProxyUrl: string;
  /** 创建该连接时的账号凭据指纹（登录态/邮箱/隔离目录变化即触发驱逐） */
  credentialFingerprint: string;
}

export type AcpPoolKeyOptions = Pick<
  AcpPromptOptions,
  "account" | "config" | "cwd" | "effectiveMode" | "addDirs"
>;

/** 解析连接实际生效代理：账号级代理优先于全局配置 */
export function resolveEffectiveProxyUrl(
  account: Pick<AgyAccount, "proxyUrl"> | undefined,
  config: Pick<AgyRuntimeConfig, "proxyUrl"> | null | undefined,
): string {
  return (
    sanitizeArg(account?.proxyUrl ?? "").trim() ||
    sanitizeArg(config?.proxyUrl ?? "").trim()
  );
}

/**
 * 构造账号凭据指纹：仅纳入登录态/邮箱/隔离目录/账号代理等凭据相关字段，
 * 不包含 updatedAt/lastUsedAt/配额与冷却，避免单次成功或配额刷新误驱逐常驻连接。
 */
export function buildAccountCredentialFingerprint(
  account: Pick<
    AgyAccount,
    "email" | "authRequired" | "tosIsolated" | "accountDir" | "proxyUrl" | "lastLoginAt"
  > | undefined,
): string {
  return [
    sanitizeArg(account?.email ?? "").trim().toLowerCase(),
    account?.authRequired ? "1" : "0",
    account?.tosIsolated ? "1" : "0",
    sanitizeArg(account?.accountDir ?? "").trim(),
    sanitizeArg(account?.proxyUrl ?? "").trim(),
    typeof account?.lastLoginAt === "number" ? String(account.lastLoginAt) : "",
  ].join("|");
}

/** 构建 ACP 连接复用键：纳入账号、工作区、模式、agyBin、生效代理与排序去重后的 addDirs */
export function buildAcpPoolKey(options: AcpPoolKeyOptions): string {
  const config = options.config as AgyRuntimeConfig | undefined;
  const agyBin = resolveAgyBin(config ? { agyBin: config.agyBin ?? "" } : null);
  const effectiveProxyUrl = resolveEffectiveProxyUrl(options.account, config);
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

/**
 * Pi 会话与 agy 会话绑定仓库：
 * - 持久化模式：跨进程安全读写 <dataDir>/sessions.json；
 * - 内存模式（--no-session）：仅保存进程内 Map，绝不向磁盘写入 sessions.json。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { sanitizeArg, withFileLockSync, writeJsonAtomic } from "./config";
import type { AgySessionBinding, AgySessionStore } from "./types";

const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 15_000;
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SESSIONS = 500;

/** --no-session 进程内绑定仓库：key = resolvedDataDir + NUL + piSessionId */
const memoryBindings = new Map<string, AgySessionBinding>();

function memoryKey(dataDir: string, piSessionId: string): string {
  return `${path.resolve(dataDir)}\0${piSessionId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sessionsFilePath(dataDir: string): string {
  return path.join(dataDir, "sessions.json");
}

function sessionsLockPath(dataDir: string): string {
  return path.join(dataDir, "sessions.lock");
}

function normalizeBinding(
  piSessionId: string,
  raw: unknown,
  now: number,
): AgySessionBinding | null {
  if (!isRecord(raw)) return null;
  const binding: AgySessionBinding = {
    piSessionId,
    lastSyncedMsgCount:
      typeof raw.lastSyncedMsgCount === "number" &&
      Number.isFinite(raw.lastSyncedMsgCount) &&
      raw.lastSyncedMsgCount >= 0
        ? Math.floor(raw.lastSyncedMsgCount)
        : 0,
    updatedAt:
      typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : now,
  };
  if (typeof raw.agyConversationId === "string" && raw.agyConversationId.length > 0) {
    binding.agyConversationId = raw.agyConversationId;
  }
  if (typeof raw.accountId === "string" && raw.accountId.length > 0) {
    binding.accountId = raw.accountId;
  }
  if (typeof raw.modelId === "string" && raw.modelId.length > 0) {
    binding.modelId = raw.modelId;
  }
  if (typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt)) {
    binding.createdAt = raw.createdAt;
  }
  return binding;
}

function normalizeStore(raw: unknown): AgySessionStore {
  const now = Date.now();
  const obj = isRecord(raw) ? raw : {};
  const sessions: Record<string, AgySessionBinding> = {};
  if (isRecord(obj.sessions)) {
    for (const [key, value] of Object.entries(obj.sessions)) {
      const id = sanitizeArg(key).trim();
      if (!id) continue;
      const binding = normalizeBinding(id, value, now);
      if (binding) sessions[id] = binding;
    }
  }
  return {
    version: 1,
    sessions,
    updatedAt:
      typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt)
        ? obj.updatedAt
        : now,
  };
}

function readStoreUnlocked(dataDir: string): AgySessionStore {
  try {
    const text = fs.readFileSync(sessionsFilePath(dataDir), "utf8");
    return normalizeStore(JSON.parse(text) as unknown);
  } catch (err) {
    // 文件不存在（ENOENT）或 JSON 损坏时回退为空仓库，避免阻塞对话启动
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      void err;
    }
    return normalizeStore(null);
  }
}

function withSessionsLock<T>(dataDir: string, fn: () => T): T {
  return withFileLockSync(sessionsLockPath(dataDir), fn, {
    staleMs: LOCK_STALE_MS,
    timeoutMs: LOCK_TIMEOUT_MS,
  });
}

/** 清理超过 30 天及超过 500 条的最旧记录 */
function pruneSessions(store: AgySessionStore, now: number): void {
  const cutoff = now - MAX_AGE_MS;
  for (const [id, binding] of Object.entries(store.sessions)) {
    if (binding.updatedAt < cutoff) {
      delete store.sessions[id];
    }
  }
  const entries = Object.entries(store.sessions);
  if (entries.length <= MAX_SESSIONS) return;
  entries.sort((a, b) => a[1].updatedAt - b[1].updatedAt);
  const removeCount = entries.length - MAX_SESSIONS;
  for (let i = 0; i < removeCount; i++) {
    delete store.sessions[entries[i][0]];
  }
}

function mergeBinding(
  existing: AgySessionBinding | undefined,
  binding: AgySessionBinding,
  id: string,
  now: number,
): AgySessionBinding {
  const merged: AgySessionBinding = {
    ...existing,
    piSessionId: id,
    lastSyncedMsgCount:
      typeof binding.lastSyncedMsgCount === "number" &&
      Number.isFinite(binding.lastSyncedMsgCount) &&
      binding.lastSyncedMsgCount >= 0
        ? Math.floor(binding.lastSyncedMsgCount)
        : existing?.lastSyncedMsgCount ?? 0,
    updatedAt:
      typeof binding.updatedAt === "number" && Number.isFinite(binding.updatedAt)
        ? binding.updatedAt
        : now,
    createdAt:
      existing?.createdAt ??
      (typeof binding.createdAt === "number" && Number.isFinite(binding.createdAt)
        ? binding.createdAt
        : now),
  };
  if (binding.agyConversationId !== undefined) {
    merged.agyConversationId = sanitizeArg(binding.agyConversationId);
  }
  if (binding.accountId !== undefined) {
    merged.accountId = sanitizeArg(binding.accountId);
  }
  if (binding.modelId !== undefined) {
    merged.modelId = sanitizeArg(binding.modelId);
  }
  return merged;
}

/**
 * 读取指定 Pi 会话的 agy 绑定；不存在返回 null。
 * persist=false 时仅读取进程内内存 Map，绝不触碰磁盘 sessions.json。
 */
export function getSessionBinding(
  dataDir: string,
  piSessionId: string,
  persist: boolean = true,
): AgySessionBinding | null {
  const id = sanitizeArg(piSessionId).trim();
  if (!id) return null;
  if (!persist) {
    const memory = memoryBindings.get(memoryKey(dataDir, id));
    return memory ? { ...memory } : null;
  }
  return withSessionsLock(dataDir, () => {
    const store = readStoreUnlocked(dataDir);
    const binding = store.sessions[id];
    return binding ? { ...binding } : null;
  });
}

/**
 * 保存会话绑定：
 * - persist=true：锁内 read-merge-write 到 sessions.json，自动清理 30 天/500 条；
 * - persist=false：仅合并到进程内内存 Map，绝不写盘。
 */
export function saveSessionBinding(
  dataDir: string,
  binding: AgySessionBinding,
  persist: boolean = true,
): AgySessionBinding {
  const id = sanitizeArg(binding.piSessionId).trim();
  if (!id) throw new Error("piSessionId 不能为空");
  if (!persist) {
    const now = Date.now();
    const key = memoryKey(dataDir, id);
    const existing = memoryBindings.get(key);
    const merged = mergeBinding(existing, binding, id, now);
    memoryBindings.set(key, merged);
    return { ...merged };
  }
  return withSessionsLock(dataDir, () => {
    const now = Date.now();
    const store = readStoreUnlocked(dataDir);
    const existing = store.sessions[id];
    const merged = mergeBinding(existing, binding, id, now);
    store.sessions[id] = merged;
    pruneSessions(store, now);
    store.updatedAt = now;
    writeJsonAtomic(sessionsFilePath(dataDir), store);
    return { ...merged };
  });
}

/** 清除指定 Pi 会话绑定；存在并删除返回 true */
export function clearSessionBinding(
  dataDir: string,
  piSessionId: string,
  persist: boolean = true,
): boolean {
  const id = sanitizeArg(piSessionId).trim();
  if (!id) return false;
  if (!persist) {
    const key = memoryKey(dataDir, id);
    if (!memoryBindings.has(key)) return false;
    memoryBindings.delete(key);
    return true;
  }
  return withSessionsLock(dataDir, () => {
    const store = readStoreUnlocked(dataDir);
    if (!(id in store.sessions)) return false;
    delete store.sessions[id];
    store.updatedAt = Date.now();
    writeJsonAtomic(sessionsFilePath(dataDir), store);
    return true;
  });
}

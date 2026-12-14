/**
 * 账号池数据结构规整：从 accounts.json 容错恢复账号、冷却与配额快照。
 */

import { sanitizeArg } from "./config";
import type {
  AgyAccount,
  AgyFailureKind,
  AgyFamilyCooldown,
  AgyModelFamily,
  AgyPoolState,
  AgyQuotaBucket,
  AgyQuotaSnapshot,
  AgyQuotaWindow,
} from "./types";

export const FAMILY_LIST: AgyModelFamily[] = ["gemini", "claude"];
export const FAILURE_KINDS: AgyFailureKind[] = [
  "tos_violation",
  "quota",
  "effort_unsupported",
  "network",
  "auth",
  "context_overflow",
  "other",
];

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeProxyUrl(value: string | null | undefined): string | undefined {
  const cleaned = sanitizeArg(value ?? "").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

export function createPrimaryAccount(now: number = Date.now()): AgyAccount {
  return {
    id: "primary",
    alias: "本机主账号",
    isPrimary: true,
    enabled: true,
    authRequired: false,
    tosIsolated: false,
    createdAt: now,
    updatedAt: now,
    cooldowns: {},
  };
}

function normalizeCooldown(raw: unknown): AgyFamilyCooldown | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.until !== "number" || !Number.isFinite(raw.until)) return undefined;
  return {
    until: raw.until,
    since: typeof raw.since === "number" ? raw.since : raw.until,
    reason: typeof raw.reason === "string" ? raw.reason : "配额冷却",
    consecutiveCount:
      typeof raw.consecutiveCount === "number" && raw.consecutiveCount > 0
        ? Math.floor(raw.consecutiveCount)
        : 1,
  };
}

function normalizeQuotaSnapshot(raw: unknown): AgyQuotaSnapshot | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.buckets)) return undefined;
  const buckets = raw.buckets
    .filter(isRecord)
    .map((item): AgyQuotaBucket => {
      const family: AgyModelFamily = item.family === "claude" ? "claude" : "gemini";
      const window: AgyQuotaWindow = item.window === "7d" ? "7d" : "5h";
      return {
        family,
        window,
        remainingPercent:
          typeof item.remainingPercent === "number" && Number.isFinite(item.remainingPercent)
            ? Math.max(0, Math.min(100, item.remainingPercent))
            : 0,
        resetsAt: typeof item.resetsAt === "string" ? item.resetsAt : null,
        ...(typeof item.label === "string" ? { label: item.label } : {}),
      };
    });
  return {
    fetchedAt:
      typeof raw.fetchedAt === "number" && Number.isFinite(raw.fetchedAt)
        ? raw.fetchedAt
        : 0,
    buckets,
    ok: raw.ok !== false,
    ...(typeof raw.error === "string" ? { error: raw.error } : {}),
  };
}

function normalizeAccount(raw: unknown, now: number): AgyAccount | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || raw.id.trim().length === 0) return null;
  const id = raw.id.trim();
  const isPrimary = id === "primary";
  const cooldowns: Partial<Record<AgyModelFamily, AgyFamilyCooldown>> = {};
  if (isRecord(raw.cooldowns)) {
    for (const family of FAMILY_LIST) {
      const cooldown = normalizeCooldown(raw.cooldowns[family]);
      if (cooldown) cooldowns[family] = cooldown;
    }
  }
  const lastQuota = normalizeQuotaSnapshot(raw.lastQuota);
  const lastFailureKind = FAILURE_KINDS.includes(raw.lastFailureKind as AgyFailureKind)
    ? (raw.lastFailureKind as AgyFailureKind)
    : undefined;
  const account: AgyAccount = {
    id,
    alias:
      typeof raw.alias === "string" && raw.alias.trim().length > 0
        ? raw.alias.trim()
        : isPrimary
          ? "本机主账号"
          : id,
    isPrimary,
    enabled: raw.enabled !== false,
    ...(isPrimary
      ? {}
      : {
          accountDir:
            typeof raw.accountDir === "string" && raw.accountDir.length > 0
              ? raw.accountDir
              : undefined,
        }),
    ...(normalizeProxyUrl(
      typeof raw.proxyUrl === "string" ? raw.proxyUrl : undefined,
    )
      ? { proxyUrl: normalizeProxyUrl(raw.proxyUrl as string) }
      : {}),
    ...(typeof raw.email === "string" && raw.email.length > 0 ? { email: raw.email } : {}),
    authRequired: raw.authRequired === true,
    tosIsolated: raw.tosIsolated === true,
    ...(typeof raw.tosIsolatedAt === "number" ? { tosIsolatedAt: raw.tosIsolatedAt } : {}),
    ...(typeof raw.tosIsolationReason === "string"
      ? { tosIsolationReason: raw.tosIsolationReason }
      : {}),
    createdAt: typeof raw.createdAt === "number" ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : now,
    ...(typeof raw.lastUsedAt === "number" ? { lastUsedAt: raw.lastUsedAt } : {}),
    ...(typeof raw.lastLoginAt === "number" && Number.isFinite(raw.lastLoginAt)
      ? { lastLoginAt: raw.lastLoginAt }
      : {}),
    ...(typeof raw.lastError === "string" ? { lastError: raw.lastError } : {}),
    ...(lastFailureKind ? { lastFailureKind } : {}),
    cooldowns,
    ...(lastQuota ? { lastQuota } : {}),
  };
  return account;
}

export function normalizePool(raw: unknown): AgyPoolState {
  const now = Date.now();
  const obj = isRecord(raw) ? raw : {};
  const rawAccounts = Array.isArray(obj.accounts) ? obj.accounts : [];
  const accounts: AgyAccount[] = [];
  const seen = new Set<string>();
  for (const item of rawAccounts) {
    const account = normalizeAccount(item, now);
    if (!account || seen.has(account.id)) continue;
    if (account.id === "primary") account.isPrimary = true;
    seen.add(account.id);
    accounts.push(account);
  }
  if (!seen.has("primary")) {
    accounts.unshift(createPrimaryAccount(now));
  }
  accounts.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.createdAt - b.createdAt);
  const preferredByFamily: Partial<Record<AgyModelFamily, string>> = {};
  if (isRecord(obj.preferredByFamily)) {
    for (const family of FAMILY_LIST) {
      const id = obj.preferredByFamily[family];
      if (typeof id === "string" && accounts.some((account) => account.id === id)) {
        preferredByFamily[family] = id;
      }
    }
  }
  return {
    version: 1,
    preferredByFamily,
    accounts,
    updatedAt: typeof obj.updatedAt === "number" ? obj.updatedAt : now,
  };
}

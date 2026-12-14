/**
 * 账号选择与故障状态记录：模型族独立冷却、粘性命中、TOS 熔断隔离。
 */

import { mutatePool, readPool } from "./account-store";
import { FAMILY_LIST } from "./account-normalize";
import type {
  AgyAccount,
  AgyAccountSelection,
  AgyFailureClassification,
  AgyModelFamily,
} from "./types";

const QUOTA_BACKOFF_MS = [5 * 60_000, 15 * 60_000, 30 * 60_000];

/** 记录成功：清除该模型族冷却与登录失效标记 */
export function recordAccountSuccess(
  dataDir: string,
  accountId: string,
  family: AgyModelFamily,
): AgyAccount | null {
  return mutatePool(dataDir, (pool) => {
    const account = pool.accounts.find((item) => item.id === accountId);
    if (!account) return null;
    delete account.cooldowns[family];
    account.authRequired = false;
    delete account.lastError;
    delete account.lastFailureKind;
    const now = Date.now();
    account.lastUsedAt = now;
    account.updatedAt = now;
    return account;
  });
}

/** 记录失败：在跨进程锁内更新冷却、登录失效或 TOS 隔离状态 */
export function recordAccountFailure(
  dataDir: string,
  accountId: string,
  family: AgyModelFamily,
  failure: AgyFailureClassification,
): AgyAccount | null {
  return mutatePool(dataDir, (pool) => {
    const account = pool.accounts.find((item) => item.id === accountId);
    if (!account) return null;
    const now = Date.now();
    account.updatedAt = now;
    account.lastFailureKind = failure.kind;
    account.lastError = failure.summary;
    switch (failure.kind) {
      case "tos_violation":
        account.tosIsolated = true;
        account.tosIsolatedAt = now;
        account.tosIsolationReason = failure.summary;
        break;
      case "auth":
        if (failure.markAuthRequired) account.authRequired = true;
        break;
      case "quota": {
        const prev = account.cooldowns[family];
        const consecutiveCount = (prev?.consecutiveCount ?? 0) + 1;
        const step = Math.min(consecutiveCount, QUOTA_BACKOFF_MS.length) - 1;
        const backoffMs = QUOTA_BACKOFF_MS[step];
        const explicitReset =
          typeof failure.resetAt === "number" &&
          Number.isFinite(failure.resetAt) &&
          failure.resetAt > now
            ? failure.resetAt
            : undefined;
        account.cooldowns[family] = {
          until: explicitReset ?? now + backoffMs,
          since: prev?.since ?? now,
          reason: failure.summary,
          consecutiveCount,
        };
        break;
      }
      default:
        // 网络抖动 / effort 不支持 / 上下文溢出等不产生冷却，且绝不误标 authRequired
        break;
    }
    return account;
  });
}

/**
 * 选择可用账号：
 * 1. pinned 账号满足 已启用 && 未被 TOS 隔离 && 未在冷却 && 未排除 时粘性命中；
 * 2. 否则按 preferredByFamily[family] → primary → 其余账号顺序选择；
 * 3. 所有启用账号都在冷却时返回最早恢复时间 earliestResetAt。
 */
export function selectAccount(
  dataDir: string,
  family: AgyModelFamily,
  opts: { pinnedAccountId?: string; excludeIds?: Set<string> } = {},
): AgyAccountSelection {
  const pool = readPool(dataDir);
  const now = Date.now();
  const excluded = opts.excludeIds;
  const isCooling = (account: AgyAccount): boolean => {
    const cooldown = account.cooldowns[family];
    return !!cooldown && cooldown.until > now;
  };
  const baseEligible = (account: AgyAccount): boolean =>
    account.enabled && !account.tosIsolated && !excluded?.has(account.id);
  const available = (account: AgyAccount): boolean =>
    baseEligible(account) && !isCooling(account);

  if (opts.pinnedAccountId) {
    const pinned = pool.accounts.find((item) => item.id === opts.pinnedAccountId);
    if (pinned && available(pinned)) {
      return {
        account: pinned,
        earliestResetAt: null,
        allCoolingDown: false,
        reason: `粘性命中账号 ${pinned.id}`,
      };
    }
  }

  const ordered: AgyAccount[] = [];
  const push = (account: AgyAccount | undefined) => {
    if (account && !ordered.includes(account)) ordered.push(account);
  };
  push(pool.accounts.find((item) => item.id === pool.preferredByFamily[family]));
  push(pool.accounts.find((item) => item.id === "primary"));
  for (const account of pool.accounts) push(account);

  const chosen = ordered.find(available);
  if (chosen) {
    return {
      account: chosen,
      earliestResetAt: null,
      allCoolingDown: false,
      reason: `按偏好顺序选择账号 ${chosen.id}`,
    };
  }

  const eligible = pool.accounts.filter(baseEligible);
  if (eligible.length > 0 && eligible.every(isCooling)) {
    let earliest: number | null = null;
    for (const account of eligible) {
      const until = account.cooldowns[family]?.until;
      if (typeof until === "number" && (earliest === null || until < earliest)) {
        earliest = until;
      }
    }
    return {
      account: null,
      earliestResetAt: earliest,
      allCoolingDown: true,
      reason: `所有可用账号在 ${family} 模型族均处于冷却中`,
    };
  }

  const tosIsolatedCount = pool.accounts.filter(
    (account) => account.enabled && account.tosIsolated,
  ).length;
  let reason: string;
  if (eligible.length === 0) {
    reason =
      tosIsolatedCount > 0
        ? "所有启用账号均因 TOS 违规被隔离，已熔断自动故障切换"
        : "没有已启用的 Antigravity 账号可用";
  } else {
    reason = `无可用 Antigravity 账号（TOS 隔离 ${tosIsolatedCount} 个）`;
  }
  return { account: null, earliestResetAt: null, allCoolingDown: false, reason };
}

export { FAMILY_LIST };

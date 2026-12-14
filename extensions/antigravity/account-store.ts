/**
 * 账号池持久化与 CRUD：跨进程锁读写 accounts.json，主账号保护与隔离目录管理。
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sanitizeArg, withFileLockSync, writeJsonAtomic } from "./config";
import type {
  AgyAccount,
  AgyModelFamily,
  AgyPoolState,
  AgyQuotaSnapshot,
} from "./types";
import {
  createPrimaryAccount,
  FAMILY_LIST,
  normalizePool,
  normalizeProxyUrl,
} from "./account-normalize";

const LOCK_STALE_MS = 10_000;
const LOCK_TIMEOUT_MS = 15_000;

function accountsFilePath(dataDir: string): string {
  return path.join(dataDir, "accounts.json");
}
function accountsLockPath(dataDir: string): string {
  return path.join(dataDir, "accounts.lock");
}
export function accountsRootDir(dataDir: string): string {
  return path.join(dataDir, "accounts");
}

function readPoolUnlocked(dataDir: string): AgyPoolState {
  try {
    const text = fs.readFileSync(accountsFilePath(dataDir), "utf8");
    return normalizePool(JSON.parse(text) as unknown);
  } catch (err) {
    // 文件不存在（ENOENT）或 JSON 损坏时回退到仅含 primary 的安全默认池，避免插件启动失败
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      void err;
    }
    return normalizePool(null);
  }
}

/** 只读读取账号池（不写盘） */
export function readPool(dataDir: string): AgyPoolState {
  return readPoolUnlocked(dataDir);
}

export function mutatePool<T>(dataDir: string, mutator: (pool: AgyPoolState) => T): T {
  return withFileLockSync(
    accountsLockPath(dataDir),
    () => {
      const pool = readPoolUnlocked(dataDir);
      const result = mutator(pool);
      pool.updatedAt = Date.now();
      writeJsonAtomic(accountsFilePath(dataDir), pool);
      return result;
    },
    { staleMs: LOCK_STALE_MS, timeoutMs: LOCK_TIMEOUT_MS },
  );
}

function mutateAccount(
  dataDir: string,
  accountId: string,
  mutator: (account: AgyAccount, pool: AgyPoolState) => void,
): AgyAccount {
  return mutatePool(dataDir, (pool) => {
    const account = pool.accounts.find((item) => item.id === accountId);
    if (!account) throw new Error(`未找到 Antigravity 账号：${accountId}`);
    mutator(account, pool);
    account.updatedAt = Date.now();
    return account;
  });
}

/** 读取账号池状态（优先保证 primary 始终存在） */
export function loadPoolState(dataDir: string): AgyPoolState {
  return readPoolUnlocked(dataDir);
}

/** 列出全部账号（primary 排首位） */
export function listAccounts(dataDir: string): AgyAccount[] {
  return readPoolUnlocked(dataDir).accounts;
}

/** 按 ID 查找账号 */
export function getAccount(dataDir: string, accountId: string): AgyAccount | undefined {
  return readPoolUnlocked(dataDir).accounts.find((item) => item.id === accountId);
}

/** 新增备用隔离账号，并在 <dataDir>/accounts/<id>/ 创建独立目录 */
export function addAccount(
  dataDir: string,
  alias?: string,
  proxyUrl?: string,
): AgyAccount {
  return mutatePool(dataDir, (pool) => {
    const now = Date.now();
    let id = "";
    do {
      id = `acc_${now}_${crypto.randomBytes(2).toString("hex")}`;
    } while (pool.accounts.some((item) => item.id === id));
    const accountDir = path.join(accountsRootDir(dataDir), id);
    fs.mkdirSync(accountDir, { recursive: true });
    const index = pool.accounts.filter((item) => !item.isPrimary).length + 1;
    const account: AgyAccount = {
      id,
      alias: sanitizeArg(alias ?? "").trim() || `备用账号 ${index}`,
      isPrimary: false,
      enabled: true,
      accountDir,
      ...(normalizeProxyUrl(proxyUrl) ? { proxyUrl: normalizeProxyUrl(proxyUrl) } : {}),
      authRequired: true,
      tosIsolated: false,
      createdAt: now,
      updatedAt: now,
      cooldowns: {},
    };
    pool.accounts.push(account);
    return account;
  });
}

/** 删除备用账号（禁止删除 primary），并清理其隔离目录 */
export function removeAccount(dataDir: string, accountId: string): boolean {
  if (accountId === "primary") {
    throw new Error("内置主账号 primary 禁止删除");
  }
  const removed = mutatePool(dataDir, (pool) => {
    const index = pool.accounts.findIndex((item) => item.id === accountId);
    if (index < 0) return null;
    const [account] = pool.accounts.splice(index, 1);
    for (const family of FAMILY_LIST) {
      if (pool.preferredByFamily[family] === accountId) {
        delete pool.preferredByFamily[family];
      }
    }
    return account;
  });
  if (!removed) return false;
  if (removed.accountDir) {
    const candidate = path.resolve(removed.accountDir);
    const root = path.resolve(accountsRootDir(dataDir));
    if (candidate.startsWith(root + path.sep)) {
      try {
        fs.rmSync(candidate, { recursive: true, force: true });
      } catch (err) {
        // 账号配置已移除；隔离目录清理失败（例如文件被 agy 占用）不影响号池主流程
        void err;
      }
    }
  }
  return true;
}

/** 启用/停用账号 */
export function setAccountEnabled(
  dataDir: string,
  accountId: string,
  enabled: boolean,
): AgyAccount {
  return mutateAccount(dataDir, accountId, (account) => {
    account.enabled = enabled === true;
  });
}

/** 设置/清除账号级代理 */
export function setAccountProxy(
  dataDir: string,
  accountId: string,
  proxyUrl: string | null | undefined,
): AgyAccount {
  return mutateAccount(dataDir, accountId, (account) => {
    const normalized = normalizeProxyUrl(proxyUrl);
    if (normalized) account.proxyUrl = normalized;
    else delete account.proxyUrl;
  });
}

/** 设置模型族首选账号；id 为空时恢复默认顺序（primary 优先） */
export function setPreferredAccount(
  dataDir: string,
  family: AgyModelFamily,
  accountId: string | null | undefined,
): void {
  mutatePool(dataDir, (pool) => {
    const id = sanitizeArg(accountId ?? "").trim();
    if (!id) {
      delete pool.preferredByFamily[family];
      return;
    }
    if (!pool.accounts.some((account) => account.id === id)) {
      throw new Error(`未找到 Antigravity 账号：${id}`);
    }
    pool.preferredByFamily[family] = id;
  });
}

/** 清除冷却与 TOS 熔断标记（不传 id 表示全部账号） */
export function clearCooldowns(dataDir: string, accountId?: string): AgyPoolState {
  return mutatePool(dataDir, (pool) => {
    const targets = accountId
      ? pool.accounts.filter((account) => account.id === accountId)
      : pool.accounts;
    if (accountId && targets.length === 0) {
      throw new Error(`未找到 Antigravity 账号：${accountId}`);
    }
    const now = Date.now();
    for (const account of targets) {
      account.cooldowns = {};
      // 显式清除冷却时一并解除 TOS 熔断，方便用户确认申诉/换号后手动恢复
      account.tosIsolated = false;
      delete account.tosIsolatedAt;
      delete account.tosIsolationReason;
      account.updatedAt = now;
    }
    return pool;
  });
}

/** 持久化保存账号最近配额快照 */
export function updateAccountQuota(
  dataDir: string,
  accountId: string,
  snapshot: AgyQuotaSnapshot,
): AgyAccount | undefined {
  return mutatePool(dataDir, (pool) => {
    const account = pool.accounts.find((item) => item.id === accountId);
    if (!account) return undefined;
    account.lastQuota = snapshot;
    account.updatedAt = Date.now();
    return account;
  });
}

/** 计算账号隔离目录（主账号沿用宿主 home） */
export function resolveAccountIsolationDirs(
  account: AgyAccount,
  dataDir: string,
): { homeDir: string; geminiDir: string; appDataDir: string } {
  const isPrimary = account.isPrimary || account.id === "primary";
  const homeDir = isPrimary
    ? os.homedir()
    : account.accountDir
      ? path.resolve(account.accountDir)
      : path.join(path.resolve(accountsRootDir(dataDir)), account.id);
  const geminiDir = path.join(homeDir, ".gemini");
  return {
    homeDir,
    geminiDir,
    appDataDir: path.join(geminiDir, "antigravity-cli"),
  };
}

// 保留导出以便主账号构造函数在测试/扩展中使用
export { createPrimaryAccount };

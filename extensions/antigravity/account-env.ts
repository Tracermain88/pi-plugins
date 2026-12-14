/**
 * 账号级子进程环境变量构建：主账号沿用宿主环境，备用账号使用独立隔离槽。
 */

import * as path from "node:path";
import { buildProxyEnv, sanitizeArg } from "./config";
import { normalizeProxyUrl } from "./account-normalize";
import { resolveAccountIsolationDirs } from "./account-store";
import type { AgyAccount, AgyRuntimeConfig } from "./types";

function cloneSanitizedEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const cleanKey = sanitizeArg(key);
    if (cleanKey) out[cleanKey] = sanitizeArg(String(value));
  }
  return out;
}

/**
 * 构建指定账号的子进程环境变量。
 * - primary：沿用宿主 process.env，经 buildProxyEnv 叠加/保留代理并补齐本地回环 NO_PROXY；
 * - 备用账号：基于独立目录隔离 HOME/USERPROFILE/HOMEDRIVE/HOMEPATH、
 *   GEMINI_CLI_HOME、ANTIGRAVITY_GEMINI_DIR、ANTIGRAVITY_APP_DATA_DIR、SSH_CONNECTION；
 *   未配置账号/插件代理时完整继承宿主代理变量。
 */
export function buildAccountEnv(
  account: AgyAccount,
  config: Pick<AgyRuntimeConfig, "proxyUrl">,
  dataDir: string,
): NodeJS.ProcessEnv {
  const effectiveProxy =
    normalizeProxyUrl(account.proxyUrl) ?? normalizeProxyUrl(config.proxyUrl) ?? "";
  if (account.isPrimary || account.id === "primary") {
    const base = cloneSanitizedEnv(process.env);
    return buildProxyEnv(base, effectiveProxy);
  }
  const dirs = resolveAccountIsolationDirs(account, dataDir);
  const base = cloneSanitizedEnv(process.env);
  // 仅清除宿主 HOME 与 Antigravity 相关变量，确保备用账号凭据槽完全隔离
  // 注意：不得清除宿主代理变量，未单独配置 proxyUrl 时应继承系统代理
  for (const key of Object.keys(base)) {
    const upper = key.toUpperCase();
    if (
      upper === "HOME" ||
      upper === "USERPROFILE" ||
      upper === "HOMEDRIVE" ||
      upper === "HOMEPATH" ||
      upper === "GEMINI_CLI_HOME" ||
      upper.startsWith("ANTIGRAVITY_")
    ) {
      delete base[key];
    }
  }
  const parsed = path.parse(dirs.homeDir);
  const homeDrive = parsed.root ? parsed.root.replace(/[\\/]+$/, "") : "";
  const homePath = parsed.root
    ? dirs.homeDir.slice(parsed.root.length - 1)
    : dirs.homeDir;
  base.HOME = dirs.homeDir;
  base.USERPROFILE = dirs.homeDir;
  if (homeDrive) base.HOMEDRIVE = homeDrive;
  base.HOMEPATH = homePath || "\\";
  base.GEMINI_CLI_HOME = dirs.geminiDir;
  base.ANTIGRAVITY_GEMINI_DIR = dirs.geminiDir;
  base.ANTIGRAVITY_APP_DATA_DIR = dirs.appDataDir;
  base.SSH_CONNECTION = "127.0.0.1 0 127.0.0.1 0";
  return buildProxyEnv(base, effectiveProxy);
}

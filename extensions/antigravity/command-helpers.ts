/**
 * /agy 命令辅助函数：参数切分、账号解析、状态/号池/模型摘要与模式解析。
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { listAccounts, loadPoolState } from "./accounts";
import { mapPiSafetyModeToAgy, redactSensitiveText, sanitizeArg } from "./config";
import { getSessionBinding } from "./session-store";
import type { AntigravityRuntime } from "./provider";
import type {
  AgyAccount,
  AgyFamilyCooldown,
  AgyModelFamily,
  AgyPermissionMode,
  AgyTransportMode,
} from "./types";

export const PERMISSION_MODES: AgyPermissionMode[] = [
  "follow",
  "skip",
  "auto",
  "accept-edits",
  "plan",
];
export const TRANSPORT_MODES: AgyTransportMode[] = ["acp", "cli"];

/** 支持单/双引号的轻量参数切分 */
export function splitCommandArgs(input: string): string[] {
  const result: string[] = [];
  const text = input ?? "";
  let current = "";
  let quote: '"' | "'" | null = null;
  let hasToken = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < text.length) {
        i++;
        current += text[i];
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        result.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) result.push(current);
  return result;
}

export function currentPiSessionId(ctx: ExtensionCommandContext): string {
  try {
    const id = ctx.sessionManager.getSessionId();
    if (id) return id;
  } catch {
    // 某些 RPC/无会话场景下可能取不到，退回 runtime 缓存值
  }
  return "";
}

export function resolveAccountRef(dataDir: string, ref: string): AgyAccount {
  const key = sanitizeArg(ref).trim();
  if (!key) throw new Error("请提供账号 ID 或别名");
  const accounts = listAccounts(dataDir);
  const byId = accounts.find((account) => account.id === key);
  if (byId) return byId;
  const lower = key.toLowerCase();
  const byAlias = accounts.find((account) => account.alias.toLowerCase() === lower);
  if (byAlias) return byAlias;
  throw new Error(`未找到 Antigravity 账号：${key}（可用 /agy pool list 查看）`);
}

export function formatTime(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return "未知";
  const d = new Date(epochMs);
  const pad = (n: number) => (n < 10 ? `0${n}` : String(n));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatProxy(url: string | undefined): string {
  const clean = sanitizeArg(url ?? "").trim();
  if (!clean) return "未配置";
  return redactSensitiveText(clean);
}

export function activeCooldownText(
  cooldowns: Partial<Record<AgyModelFamily, AgyFamilyCooldown>>,
  now: number,
): string {
  const parts: string[] = [];
  for (const family of ["gemini", "claude"] as AgyModelFamily[]) {
    const cd = cooldowns[family];
    if (cd && cd.until > now) {
      parts.push(`${family} 冷却至 ${formatTime(cd.until)}`);
    }
  }
  return parts.join("；");
}

export function isAccountHealthy(account: AgyAccount, now: number): boolean {
  if (!account.enabled || account.tosIsolated || account.authRequired) return false;
  for (const family of ["gemini", "claude"] as AgyModelFamily[]) {
    const cd = account.cooldowns[family];
    if (cd && cd.until > now) return false;
  }
  return true;
}

export function formatPoolList(runtime: AntigravityRuntime): string {
  const pool = loadPoolState(runtime.dataDir);
  const now = Date.now();
  const healthy = pool.accounts.filter((account) => isAccountHealthy(account, now)).length;
  const lines = [
    `Antigravity 账号池（健康 ${healthy}/${pool.accounts.length}）`,
    `Gemini 偏好账号：${pool.preferredByFamily.gemini ?? "默认（primary 优先）"}；Claude 偏好账号：${pool.preferredByFamily.claude ?? "默认（primary 优先）"}`,
  ];
  for (const account of pool.accounts) {
    const tags: string[] = [account.isPrimary ? "主账号" : "备用账号"];
    if (!account.enabled) tags.push("已停用");
    if (account.authRequired) tags.push("需登录");
    if (account.tosIsolated) tags.push("TOS 隔离");
    const cooldown = activeCooldownText(account.cooldowns, now);
    if (cooldown) tags.push(cooldown);
    const email = account.email ? ` · ${account.email}` : "";
    const proxy = account.proxyUrl ? ` · 代理 ${formatProxy(account.proxyUrl)}` : "";
    lines.push(`● ${account.alias}（${account.id}）[${tags.join(" / ")}]${email}${proxy}`);
    if (account.lastError) {
      const kind = account.lastFailureKind ? `/${account.lastFailureKind}` : "";
      lines.push(`  最近错误${kind}：${redactSensitiveText(account.lastError)}`);
    }
  }
  return lines.join("\n");
}

export function formatModelsSummary(runtime: AntigravityRuntime): string {
  const catalog = runtime.catalog;
  const lines = [
    `Antigravity 模型目录（${catalog.models.length} 个基础模型 · 来源 ${catalog.source} · 更新 ${formatTime(catalog.fetchedAt)}）`,
  ];
  for (const model of catalog.models) {
    const efforts = model.supportedEfforts.length > 0 ? model.supportedEfforts.join("/") : "无档位";
    lines.push(`● ${model.id} — ${model.name} [${model.family} · ${efforts}]`);
  }
  return lines.join("\n");
}

export function resolveCurrentFamily(
  ctx: ExtensionCommandContext,
  runtime: AntigravityRuntime,
): AgyModelFamily {
  const modelId = ctx.model?.id ?? "";
  const found = runtime.catalog.models.find((item) => item.id === modelId);
  if (found) return found.family;
  if (/claude/i.test(modelId)) return "claude";
  return "gemini";
}

export function parsePermissionMode(value: string): AgyPermissionMode {
  const normalized = value.trim().toLowerCase() as AgyPermissionMode;
  if (!PERMISSION_MODES.includes(normalized)) {
    throw new Error(`无效权限模式：${value}（可选：${PERMISSION_MODES.join(" | ")}）`);
  }
  return normalized;
}

export function parseTransportMode(value: string): AgyTransportMode {
  const normalized = value.trim().toLowerCase() as AgyTransportMode;
  if (!TRANSPORT_MODES.includes(normalized)) {
    throw new Error(`无效传输模式：${value}（可选：acp | cli）`);
  }
  return normalized;
}

export function parseFamily(value: string): AgyModelFamily {
  const normalized = value.trim().toLowerCase();
  if (normalized === "gemini" || normalized === "claude") return normalized;
  throw new Error(`无效模型族：${value}（可选：gemini | claude）`);
}

export function buildStatusReport(
  runtime: AntigravityRuntime,
  ctx: ExtensionCommandContext,
): string {
  const cfg = runtime.config;
  const now = Date.now();
  const accounts = listAccounts(runtime.dataDir);
  const healthy = accounts.filter((account) => isAccountHealthy(account, now)).length;
  const piSessionId = runtime.piSessionId || currentPiSessionId(ctx);
  const binding = piSessionId
    ? getSessionBinding(runtime.dataDir, piSessionId, runtime.persistSession !== false)
    : null;
  const activeAccount =
    (binding?.accountId ? accounts.find((account) => account.id === binding.accountId) : undefined) ??
    accounts.find((account) => account.isPrimary) ??
    accounts[0];
  const effectiveMode = mapPiSafetyModeToAgy(runtime.piSafetyMode, cfg.permissionMode);
  const lines = [
    "Antigravity 状态",
    `传输模式：${cfg.transport === "acp" ? "acp（常驻连接，流前失败自动回退 cli）" : "cli（短进程 stream-json）"}`,
    `安全模式：Pi=${runtime.piSafetyMode} → agy=${effectiveMode}（配置=${cfg.permissionMode}）`,
    `活跃账号：${activeAccount ? `${activeAccount.alias}（${activeAccount.id}）` : "无"}`,
    `号池健康：${healthy}/${accounts.length} 个账号可用`,
    `模型目录：${runtime.catalog.models.length} 个基础模型（来源 ${runtime.catalog.source}，更新 ${formatTime(runtime.catalog.fetchedAt)}）`,
    `会话绑定：${binding ? `agy=${binding.agyConversationId ?? "无"} · 水位=${binding.lastSyncedMsgCount} · 模型=${binding.modelId ?? "未知"}` : "尚未绑定 agy 会话"}`,
    `代理：全局 ${formatProxy(cfg.proxyUrl)}；账号 ${formatProxy(activeAccount?.proxyUrl)}`,
  ];
  return lines.join("\n");
}

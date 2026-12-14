/**
 * Antigravity 配额查询：
 * - 首选原生 `agy usage` 子命令（严禁传 --disable-slash-commands）；
 * - 仅当退出非 0 且输出包含未知子命令提示时，回退 `agy -p /usage`；
 * - 按账号隔离环境执行并持久化快照，生成清爽易读的中文状态汇总。
 */

import { spawn } from "node:child_process";
import { buildAccountEnv } from "./account-env";
import { updateAccountQuota } from "./account-store";
import {
  killProcessTree,
  redactSensitiveText,
  resolveAgyBin,
  sanitizeArg,
} from "./config";
import type {
  AgyAccount,
  AgyModelFamily,
  AgyQuotaBucket,
  AgyQuotaSnapshot,
  AgyQuotaWindow,
  AgyRuntimeConfig,
} from "./types";

/** 配额查询超时（30 秒） */
export const QUOTA_TIMEOUT_MS = 30_000;

export interface QuotaExecDeps {
  spawnImpl?: typeof spawn;
}

const ISO_TIME_RE =
  /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/;

function detectFamilyFromLine(line: string): AgyModelFamily | null {
  if (/claude/i.test(line)) return "claude";
  if (/gemini/i.test(line)) return "gemini";
  // "Claude and GPT models" 等分组若只出现 GPT 也归入 claude 组
  if (/\bgpt\b|\bcodex\b/i.test(line)) return "claude";
  return null;
}

function detectWindowFromLine(line: string): AgyQuotaWindow | null {
  const lower = line.toLowerCase();
  if (/five[\s-]*hour|5[\s-]*h(?:our|ours)?\b|5\s*小时|五小时/.test(lower)) {
    return "5h";
  }
  if (/weekly|7[\s-]*d(?:ay|ays)?\b|week|7\s*天|七天|周/.test(lower)) {
    return "7d";
  }
  return null;
}

function normalizeResetsAt(line: string): string | null {
  const match = line.match(ISO_TIME_RE);
  if (!match) return null;
  // 统一把日期与时间之间的空格替换为 T，保留原始时区标识
  return match[0].replace(" ", "T");
}

/**
 * 解析 `agy usage` / `agy -p /usage` 制表符/空格分隔输出，兼容中英文。
 * 典型行：
 *   Gemini Models\tWeekly Limit Remaining\t27%\t2026-12-18T01:13:57Z
 *   Claude and GPT models\tFive Hour Limit Remaining\t75%\t2026-12-14T17:39:32Z
 */
export function parseUsageOutput(text: string): AgyQuotaBucket[] {
  const buckets = new Map<string, AgyQuotaBucket>();
  let currentFamily: AgyModelFamily | null = null;
  const lines = sanitizeArg(text).split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^[-=_\s]+$/.test(line) || /^#/.test(line)) continue;

    const lineFamily = detectFamilyFromLine(line);
    const percentMatch = line.match(/(\d+(?:\.\d+)?)\s*%/);
    if (!percentMatch) {
      if (lineFamily && !/\d/.test(line.replace(/\s+/g, ""))) {
        currentFamily = lineFamily;
      }
      continue;
    }
    const family = lineFamily ?? currentFamily;
    if (!family) continue;
    const window = detectWindowFromLine(line);
    if (!window) continue;
    const parsedPercent = Number.parseFloat(percentMatch[1]);
    if (!Number.isFinite(parsedPercent)) continue;
    const remainingPercent = Math.max(0, Math.min(100, parsedPercent));
    const resetsAt = normalizeResetsAt(line);
    let label: string | undefined;
    if (line.includes("\t")) {
      const parts = line
        .split("\t")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      if (parts.length >= 2) label = parts[1];
    } else {
      const labelMatch = line.match(
        /((?:weekly|five[\s-]*hour)[A-Za-z\s-]*|(?:5\s*小时|7\s*天|每周)[\u4e00-\u9fff\s]*)/i,
      );
      if (labelMatch) label = labelMatch[1].trim();
    }
    const bucket: AgyQuotaBucket = {
      family,
      window,
      remainingPercent,
      resetsAt,
      ...(label ? { label } : {}),
    };
    // 同一 family+window 以最后一次解析结果为准，同时保持首次出现的顺序
    buckets.set(`${family}::${window}`, bucket);
  }
  return Array.from(buckets.values());
}

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

function formatLocalTime(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return "未知";
  const date = new Date(epochMs);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
}

function familyLabel(family: AgyModelFamily): string {
  return family === "claude" ? "Claude" : "Gemini";
}

function windowLabel(window: AgyQuotaWindow): string {
  return window === "5h" ? "5 小时滚动额度" : "7 天周额度";
}

function formatPercent(value: number): string {
  return Number.isInteger(value) ? `${value}%` : `${value.toFixed(1)}%`;
}

/** 输出清爽易读的中文配额状态汇总 */
export function formatQuotaSummary(accounts: readonly AgyAccount[]): string {
  if (accounts.length === 0) return "未找到任何 Antigravity 账号。";
  const now = Date.now();
  const sorted = [...accounts].sort(
    (a, b) => Number(b.isPrimary) - Number(a.isPrimary) || a.createdAt - b.createdAt,
  );
  const lines: string[] = ["Antigravity 配额状态"];
  for (const account of sorted) {
    const tags: string[] = [account.isPrimary ? "主账号" : "备用账号"];
    if (!account.enabled) tags.push("已停用");
    if (account.authRequired) tags.push("需重新登录");
    if (account.tosIsolated) tags.push("TOS 已隔离");
    const identity = account.email
      ? `${account.alias}（${account.id} · ${account.email}）`
      : `${account.alias}（${account.id}）`;
    lines.push("");
    lines.push(`● ${identity} [${tags.join(" / ")}]`);

    for (const family of ["gemini", "claude"] as AgyModelFamily[]) {
      const cooldown = account.cooldowns[family];
      if (cooldown && cooldown.until > now) {
        lines.push(
          `  冷却中：${familyLabel(family)} 至 ${formatLocalTime(cooldown.until)}（${cooldown.reason}）`,
        );
      }
    }

    const snapshot = account.lastQuota;
    if (!snapshot) {
      lines.push(`  暂无配额数据，可执行 /agy quota ${account.id} 获取`);
      continue;
    }
    if (!snapshot.ok) {
      lines.push(`  上次获取失败：${snapshot.error ?? "未知错误"}`);
    }
    if (snapshot.buckets.length === 0) {
      if (snapshot.ok) lines.push("  未解析到配额窗口数据");
      continue;
    }
    const orderedBuckets = [...snapshot.buckets].sort((a, b) => {
      const famOrder = (fam: AgyModelFamily) => (fam === "gemini" ? 0 : 1);
      const winOrder = (win: AgyQuotaWindow) => (win === "5h" ? 0 : 1);
      return famOrder(a.family) - famOrder(b.family) || winOrder(a.window) - winOrder(b.window);
    });
    for (const bucket of orderedBuckets) {
      const resetText = bucket.resetsAt ? `，重置 ${bucket.resetsAt}` : "";
      lines.push(
        `  ${familyLabel(bucket.family)} · ${windowLabel(bucket.window)}：剩余 ${formatPercent(bucket.remainingPercent)}${resetText}`,
      );
    }
    lines.push(`  最近更新：${formatLocalTime(snapshot.fetchedAt)}`);
  }
  return lines.join("\n");
}

function summarizeErrorOutput(stdout: string, stderr: string, code: number | null): string {
  const combined = redactSensitiveText(
    `${stderr}\n${stdout}`.replace(/\0/g, "").trim(),
  );
  const tail = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-2)
    .join(" | ")
    .slice(0, 300);
  return tail || `agy usage 退出码 ${code ?? "unknown"}`;
}

/** 判断输出是否提示当前 agy 版本不支持原生 `usage` 子命令 */
export function isUnknownUsageSubcommand(text: string): boolean {
  const normalized = sanitizeArg(text ?? "");
  return /unknown\s+(?:command|subcommand)|usage\s+of\s+agy|unrecognized\s+(?:command|subcommand)|invalid\s+(?:command|subcommand)/i.test(
    normalized,
  );
}

interface QuotaExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  error?: "abort" | "timeout" | "spawn";
  message?: string;
}

function runAgyQuotaCommand(
  agyBin: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  deps?: QuotaExecDeps,
): Promise<QuotaExecResult> {
  return new Promise<QuotaExecResult>((resolve) => {
    if (signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "", error: "abort" });
      return;
    }
    if (timeoutMs <= 0) {
      resolve({ code: null, stdout: "", stderr: "", error: "timeout" });
      return;
    }
    let child;
    try {
      const spawnFn = deps?.spawnImpl ?? spawn;
      child = spawnFn(agyBin, [...args], {
        env,
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      resolve({
        code: null,
        stdout: "",
        stderr: "",
        error: "spawn",
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (result: QuotaExecResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };
    const onAbort = () => {
      killProcessTree(child);
      finish({ code: null, stdout, stderr, error: "abort" });
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish({ code: null, stdout, stderr, error: "timeout" });
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      finish({
        code: null,
        stdout,
        stderr,
        error: "spawn",
        message: err.message,
      });
    });
    child.on("close", (code) => {
      finish({ code, stdout, stderr });
    });
  });
}

function safeUpdateQuota(
  dataDir: string,
  accountId: string,
  snapshot: AgyQuotaSnapshot,
): AgyAccount | undefined {
  try {
    return updateAccountQuota(dataDir, accountId, snapshot);
  } catch (err) {
    // 账号池写入失败不覆盖本次查询结果/错误
    void err;
    return undefined;
  }
}

/**
 * 查询单个账号配额并持久化快照：
 * 默认执行 `agy usage`；仅当退出非 0 且输出包含未知子命令提示时回退 `agy -p /usage`。
 * 两条路径均严禁传入 `--disable-slash-commands`。
 */
export async function fetchAccountQuota(
  account: AgyAccount,
  config: AgyRuntimeConfig,
  dataDir: string,
  signal?: AbortSignal,
  deps?: QuotaExecDeps,
): Promise<string> {
  if (signal?.aborted) {
    const abortErr = new Error("获取 Antigravity 配额已取消");
    abortErr.name = "AbortError";
    throw abortErr;
  }
  const agyBin = resolveAgyBin(config);
  const env = buildAccountEnv(account, config, dataDir);
  const deadline = Date.now() + QUOTA_TIMEOUT_MS;

  const handleExecFailure = (result: QuotaExecResult): never => {
    if (result.error === "abort") {
      const abortErr = new Error("获取 Antigravity 配额已取消");
      abortErr.name = "AbortError";
      throw abortErr;
    }
    if (result.error === "timeout") {
      safeUpdateQuota(dataDir, account.id, {
        fetchedAt: Date.now(),
        buckets: [],
        ok: false,
        error: `查询超时（${Math.round(QUOTA_TIMEOUT_MS / 1000)} 秒）`,
      });
      throw new Error(`获取账号 ${account.id} 配额超时`);
    }
    const message = redactSensitiveText(`无法启动 agy：${result.message ?? "未知错误"}`).slice(0, 300);
    safeUpdateQuota(dataDir, account.id, {
      fetchedAt: Date.now(),
      buckets: [],
      ok: false,
      error: message,
    });
    throw new Error(message);
  };

  const runWithDeadline = async (args: readonly string[]): Promise<QuotaExecResult> => {
    const remaining = deadline - Date.now();
    const result = await runAgyQuotaCommand(agyBin, args, env, signal, remaining, deps);
    if (result.error) return handleExecFailure(result);
    return result;
  };

  let result = await runWithDeadline(["usage"]);
  if (
    result.code !== 0 &&
    isUnknownUsageSubcommand(`${result.stdout}\n${result.stderr}`)
  ) {
    result = await runWithDeadline(["-p", sanitizeArg("/usage")]);
  }

  const buckets = parseUsageOutput(result.stdout);
  if (buckets.length === 0) {
    const reason = summarizeErrorOutput(result.stdout, result.stderr, result.code);
    safeUpdateQuota(dataDir, account.id, {
      fetchedAt: Date.now(),
      buckets: [],
      ok: false,
      error: reason,
    });
    throw new Error(`获取账号 ${account.id} 配额失败：${reason}`);
  }
  const snapshot: AgyQuotaSnapshot = {
    fetchedAt: Date.now(),
    buckets,
    ok: true,
  };
  const updated = safeUpdateQuota(dataDir, account.id, snapshot);
  const summaryAccount: AgyAccount = updated ?? {
    ...account,
    lastQuota: snapshot,
  };
  return formatQuotaSummary([summaryAccount]);
}

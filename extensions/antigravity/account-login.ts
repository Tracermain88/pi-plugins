/**
 * 引导式官方登录：调用 `agy acp --login`，捕获 OAuth 链接，
 * 在 Windows/SSH 手动授权码模式下通过 stdin 交互式写入授权码或回调 URL。
 */

import * as fs from "node:fs";
import { spawn } from "node:child_process";
import {
  redactSensitiveText,
  refreshAgyUpdateCheckTimestamp,
  resolveAgyBin,
  sanitizeArg,
  killProcessTree,
} from "./config";
import { buildAccountEnv } from "./account-env";
import { mutatePool, resolveAccountIsolationDirs } from "./account-store";
import type { AgyAccount, AgyLoginResult, AgyRuntimeConfig } from "./types";

export interface GuidedLoginPromptInfo {
  authUrl: string | null;
  promptLine: string;
}

export type GuidedLoginPromptHandler = (
  info: GuidedLoginPromptInfo,
) => Promise<string | null> | string | null;

export interface LaunchGuidedLoginDeps {
  spawnImpl?: typeof spawn;
}

const PROMPT_CODE_RE =
  /paste.*authorization\s*code|enter.*code|authorization\s*code|callback\s*url/i;

export function extractAuthUrl(text: string): string | null {
  const matches = text.match(/https?:\/\/[^\s"'<>]+/gi) ?? [];
  const cleaned = matches
    .map((url) => url.replace(/[).,;]+$/g, ""))
    .filter((url) => url.length > 8);
  if (cleaned.length === 0) return null;
  return (
    cleaned.find((url) =>
      /oauth|auth|accounts\.google|login|signin|consent|challenge/i.test(url),
    ) ?? cleaned[0]
  );
}

function extractEmail(text: string): string | null {
  const match = text.match(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/);
  return match ? match[1] : null;
}

function extractPromptLine(combined: string): string {
  const lines = combined.split(/\r?\n/).map((line) => line.trim());
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i] && PROMPT_CODE_RE.test(lines[i])) return lines[i].slice(0, 500);
  }
  const matched = combined.match(PROMPT_CODE_RE);
  if (matched) return matched[0].slice(0, 500);
  const last = lines.filter((line) => line.length > 0).slice(-1)[0] ?? "";
  return last.slice(0, 500);
}

/**
 * 启动官方 `agy acp --login`（带账号隔离环境与 --gemini-dir/--app-data-dir）。
 * 使用 piped stdin 支持手动授权码交互；登录成功后清除 authRequired 并提取邮箱。
 */
export function launchGuidedLogin(
  account: AgyAccount,
  config: AgyRuntimeConfig,
  dataDir: string,
  signal?: AbortSignal,
  onAuthUrl?: (url: string) => void,
  onPromptCode?: GuidedLoginPromptHandler,
  deps?: LaunchGuidedLoginDeps,
): Promise<AgyLoginResult> {
  return new Promise<AgyLoginResult>((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error("Antigravity 登录已取消");
      abortErr.name = "AbortError";
      reject(abortErr);
      return;
    }
    const dirs = resolveAccountIsolationDirs(account, dataDir);
    try {
      fs.mkdirSync(dirs.homeDir, { recursive: true });
      fs.mkdirSync(dirs.geminiDir, { recursive: true });
      fs.mkdirSync(dirs.appDataDir, { recursive: true });
    } catch (err) {
      // 目录创建失败时仍继续尝试启动，由 agy 给出更明确的错误信息
      void err;
    }
    refreshAgyUpdateCheckTimestamp(dirs.homeDir);
    const env = buildAccountEnv(account, config, dataDir);
    const agyBin = resolveAgyBin(config);
    const args = [
      "acp",
      "--login",
      "--gemini-dir",
      sanitizeArg(dirs.geminiDir),
      "--app-data-dir",
      sanitizeArg(dirs.appDataDir),
    ];
    let child;
    try {
      const spawnFn = deps?.spawnImpl ?? spawn;
      child = spawnFn(agyBin, args, {
        env,
        windowsHide: true,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    let settled = false;
    let combined = "";
    let authUrl: string | null = null;
    let promptTriggered = false;
    const timeoutMs = config.timeoutMs > 0 ? config.timeoutMs : 600_000;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const killChild = () => {
      killProcessTree(child);
    };
    const notifyAuthUrl = (url: string) => {
      try {
        onAuthUrl?.(url);
      } catch (err) {
        // 展示回调由调用方提供，异常不应中断登录进程
        void err;
      }
    };
    const cancelLogin = (message: string) => {
      killChild();
      finish(() =>
        resolve({
          accountId: account.id,
          success: false,
          authUrl,
          email: null,
          exitCode: null,
          message,
        }),
      );
    };
    const triggerPromptCode = () => {
      if (promptTriggered || settled) return;
      promptTriggered = true;
      const info: GuidedLoginPromptInfo = {
        authUrl,
        promptLine: extractPromptLine(combined),
      };
      if (!onPromptCode) {
        cancelLogin("登录需要粘贴授权码，但当前环境无交互输入入口，已安全取消");
        return;
      }
      void (async () => {
        let answer: string | null = null;
        try {
          answer = await onPromptCode(info);
        } catch (err) {
          void err;
          answer = null;
        }
        if (settled) return;
        // 去除首尾空白与所有 NUL 字节
        const cleaned = sanitizeArg(answer ?? "").trim();
        if (!cleaned) {
          cancelLogin("已取消登录（未粘贴授权码）");
          return;
        }
        try {
          child.stdin?.write(`${cleaned}\n`);
          child.stdin?.end();
        } catch (err) {
          void err;
          cancelLogin("写入授权码失败，已取消登录");
        }
      })();
    };
    const scanText = (chunk: string, flush: boolean) => {
      if (settled) return;
      combined += chunk;
      if (!authUrl) {
        const found = extractAuthUrl(flush ? combined : combined.slice(-4000));
        if (found) {
          authUrl = found;
          notifyAuthUrl(found);
        }
      }
      if (!promptTriggered && PROMPT_CODE_RE.test(combined)) {
        triggerPromptCode();
      }
      if (flush && !authUrl) {
        const found = extractAuthUrl(combined);
        if (found) {
          authUrl = found;
          notifyAuthUrl(found);
        }
      }
    };
    const onAbort = () => {
      killChild();
      finish(() => {
        const abortErr = new Error("Antigravity 登录已取消");
        abortErr.name = "AbortError";
        reject(abortErr);
      });
    };
    const timer = setTimeout(() => {
      killChild();
      finish(() =>
        resolve({
          accountId: account.id,
          success: false,
          authUrl,
          email: null,
          exitCode: null,
          message: `登录超时（${Math.round(timeoutMs / 1000)} 秒）`,
        }),
      );
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdin?.on("error", () => {
      // stdin 管道可能因进程提前退出而 EPIPE，由 close/error 事件统一收口
    });
    child.stdout?.on("data", (chunk: string) => scanText(chunk, false));
    child.stderr?.on("data", (chunk: string) => scanText(chunk, false));
    child.on("error", (err) => {
      finish(() => reject(new Error(`启动 agy acp --login 失败：${err.message}`)));
    });
    child.on("close", (code) => {
      if (!settled) scanText("", true);
      finish(() => {
        const email = extractEmail(combined);
        const success = code === 0;
        if (success) {
          try {
            mutatePool(dataDir, (pool) => {
              const stored = pool.accounts.find((item) => item.id === account.id);
              if (!stored) return;
              stored.authRequired = false;
              if (email) stored.email = email;
              delete stored.lastError;
              delete stored.lastFailureKind;
              const now = Date.now();
              stored.lastLoginAt = now;
              stored.updatedAt = now;
            });
            refreshAgyUpdateCheckTimestamp(dirs.homeDir);
          } catch (err) {
            // 登录已成功但账号池写入失败（例如账号刚被删除）时保留登录结果并继续返回
            void err;
          }
        }
        const cleanedTail = redactSensitiveText(
          combined.replace(/https?:\/\/[^\s"'<>]+/gi, "[URL]").trim(),
        );
        const lastLine =
          cleanedTail
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)
            .slice(-2)
            .join(" | ")
            .slice(0, 400) ||
          (success ? "登录成功" : `登录失败（退出码 ${code ?? "unknown"}）`);
        resolve({
          accountId: account.id,
          success,
          authUrl,
          email: success ? email : null,
          exitCode: code,
          message: lastLine,
        });
      });
    });
  });
}

/**
 * Antigravity 模型目录在线探测：调用 `agy models`，
 * 错误详情统一脱敏，完整导出模型目录解析/折叠/缓存能力。
 */

import { spawn } from "node:child_process";
import {
  killProcessTree,
  redactSensitiveText,
  sanitizeArg,
} from "./config";
import type { AgyFoldedModel, AgyRawModelEntry } from "./types";
import { foldRawModels, parseAgyModelsOutput } from "./model-catalog";

export * from "./model-catalog";

export interface LiveModelsDeps {
  spawnImpl?: typeof spawn;
}

/** 调用 agy models 获取原始 slug 行 */
export function fetchLiveRawModels(
  agyBin: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  timeoutMs: number = 30_000,
  deps?: LiveModelsDeps,
): Promise<AgyRawModelEntry[]> {
  return new Promise<AgyRawModelEntry[]>((resolve, reject) => {
    if (signal?.aborted) {
      const abortErr = new Error("获取 agy 模型列表已取消");
      abortErr.name = "AbortError";
      reject(abortErr);
      return;
    }
    const bin = sanitizeArg(agyBin);
    const args = [sanitizeArg("models")];
    let child;
    try {
      const spawnFn = deps?.spawnImpl ?? spawn;
      child = spawnFn(bin, args, {
        env,
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      const message = redactSensitiveText(err instanceof Error ? err.message : String(err));
      reject(new Error(`启动 agy models 失败：${message}`));
      return;
    }

    let settled = false;
    let stdout = "";
    let stderr = "";
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => {
      killProcessTree(child);
      finish(() => {
        const abortErr = new Error("获取 agy 模型列表已取消");
        abortErr.name = "AbortError";
        reject(abortErr);
      });
    };
    const timer = setTimeout(() => {
      killProcessTree(child);
      finish(() =>
        reject(new Error(`获取 agy 模型列表超时（${timeoutMs}ms）`)),
      );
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
      const message = redactSensitiveText(`启动 agy models 失败：${err.message}`);
      finish(() => reject(new Error(message)));
    });
    child.on("close", (code) => {
      finish(() => {
        const entries = parseAgyModelsOutput(stdout);
        if (entries.length === 0) {
          const rawDetail = (stderr || stdout).trim().slice(0, 400);
          const detail = redactSensitiveText(rawDetail);
          reject(
            new Error(
              `agy models 未返回可用模型（退出码 ${code ?? "unknown"}）${detail ? `：${detail}` : ""}`,
            ),
          );
          return;
        }
        resolve(entries);
      });
    });
  });
}

/** 实时执行 agy models 并返回折叠后的模型列表（错误详情经 redactSensitiveText 脱敏） */
export async function fetchLiveModels(
  agyBin: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  timeoutMs?: number,
  deps?: LiveModelsDeps,
): Promise<AgyFoldedModel[]> {
  let raw: AgyRawModelEntry[];
  try {
    raw = await fetchLiveRawModels(agyBin, env, signal, timeoutMs, deps);
  } catch (err) {
    const safeMessage = redactSensitiveText(
      err instanceof Error ? err.message : String(err),
    );
    const wrapped = new Error(safeMessage);
    if (err instanceof Error && err.name) wrapped.name = err.name;
    throw wrapped;
  }
  const folded = foldRawModels(raw);
  if (folded.length === 0) {
    throw new Error("agy models 输出无法折叠为可用模型");
  }
  return folded;
}

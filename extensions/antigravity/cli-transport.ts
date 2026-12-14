/**
 * Antigravity CLI 短进程传输器（agy --output-format stream-json）：
 * - 严格无 shell: true、windowsHide: true，子进程树统一由 killProcessTree 清理
 * - 所有开关置于 -p 之前（-p 会吞掉紧跟的参数）
 * - 长 Prompt（总参数 > 12,000 字符）自动改走 --input-format stream-json stdin
 * - 完整解析 init / step_update / result NDJSON 流并写入 AgyRunRecorder
 */

import { spawn, type ChildProcess } from "node:child_process";
import { buildAccountEnv } from "./account-env";
import {
  killProcessTree,
  redactSensitiveText,
  resolveAgyBin,
  sanitizeArg,
} from "./config";
import type {
  AgyAccount,
  AgyEffort,
  AgyEffectivePermissionMode,
  AgyRuntimeConfig,
} from "./types";
import type { AgyTransportHandle, ReplayStore } from "./replay-store";
import { AgyRunRecorder } from "./run-recorder";
import { CliNdjsonParser } from "./cli-parser";

export * from "./cli-parser";

export const LONG_PROMPT_ARG_THRESHOLD = 12_000;

function createAbortError(message = "Antigravity CLI 请求已取消"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export interface CliArgsOptions {
  modelSlug: string;
  printTimeout: string;
  effectiveMode: AgyEffectivePermissionMode;
  effort?: AgyEffort | null;
  conversationId?: string;
  addDirs?: readonly string[];
  prompt: string;
  longPromptThreshold?: number;
}

export interface CliArgsBuildResult {
  args: string[];
  viaStdin: boolean;
  stdinPayload?: string;
  totalArgChars: number;
}

/**
 * 构建 `agy --output-format stream-json` 参数：
 * 所有开关严格置于 -p 之前；超长 Prompt 改走 --input-format stream-json stdin。
 */
export function buildCliArgs(options: CliArgsOptions): CliArgsBuildResult {
  const threshold = options.longPromptThreshold ?? LONG_PROMPT_ARG_THRESHOLD;
  const prompt = sanitizeArg(options.prompt ?? "");
  const baseArgs: string[] = [
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    "--model",
    sanitizeArg(options.modelSlug),
    "--print-timeout",
    sanitizeArg(options.printTimeout || "0"),
  ];

  const modeArgs =
    options.effectiveMode === "skip"
      ? ["--dangerously-skip-permissions"]
      : ["--mode", options.effectiveMode];
  baseArgs.push(...modeArgs);

  if (options.effort) {
    baseArgs.push("--effort", options.effort);
  }
  const conversationId = sanitizeArg(options.conversationId ?? "").trim();
  if (conversationId) {
    baseArgs.push("-r", conversationId);
  }
  for (const dir of options.addDirs ?? []) {
    const clean = sanitizeArg(dir).trim();
    if (clean) baseArgs.push("--add-dir", clean);
  }

  const totalArgChars = baseArgs.reduce((sum, item) => sum + item.length, 0) + prompt.length;
  if (totalArgChars > threshold) {
    return {
      args: [...baseArgs, "--input-format", "stream-json"],
      viaStdin: true,
      stdinPayload: `${JSON.stringify({ event: "user", message: { role: "user", content: prompt } })}\n`,
      totalArgChars,
    };
  }
  return {
    args: [...baseArgs, "-p", prompt],
    viaStdin: false,
    totalArgChars,
  };
}

export interface CliRunOptions {
  config: AgyRuntimeConfig;
  dataDir: string;
  account: AgyAccount;
  cwd: string;
  effectiveMode: AgyEffectivePermissionMode;
  modelSlug: string;
  effort?: AgyEffort | null;
  prompt: string;
  conversationId?: string;
  addDirs?: string[];
  runId: string;
  recorder: AgyRunRecorder;
  replayStore: ReplayStore;
  signal?: AbortSignal;
  onStreamEvent?: (data: unknown) => void | Promise<void>;
  agyBin?: string;
}

/** 启动短进程 agy CLI 并流式写入 recorder */
export function startCliRun(options: CliRunOptions): AgyTransportHandle {
  const { recorder, runId } = options;
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  let readySettled = false;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  ready.catch(() => {});
  let resolveCompletion!: () => void;
  const completion = new Promise<void>((resolve) => {
    resolveCompletion = resolve;
  });

  const built = buildCliArgs({
    modelSlug: options.modelSlug,
    printTimeout: options.config.printTimeout,
    effectiveMode: options.effectiveMode,
    effort: options.effort,
    conversationId: options.conversationId,
    addDirs: options.addDirs,
    prompt: options.prompt,
  });

  const settleReady = (error?: Error) => {
    if (readySettled) return;
    readySettled = true;
    if (error) rejectReady(error);
    else resolveReady();
  };

  const emitRaw = (raw: unknown) => {
    if (!options.onStreamEvent) return;
    try {
      const result = options.onStreamEvent(raw) as unknown;
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(result).catch(() => {});
      }
    } catch (err) {
      void err;
    }
  };

  let child: ChildProcess | null = null;
  let completed = false;
  let aborted = false;
  let killTimer: NodeJS.Timeout | null = null;
  let stderrTail = "";
  let stdoutBuffer = "";
  let signalListener: (() => void) | null = null;

  const finishCompletion = () => {
    if (completed) return;
    completed = true;
    if (killTimer) {
      clearTimeout(killTimer);
      killTimer = null;
    }
    if (signalListener && options.signal) {
      options.signal.removeEventListener("abort", signalListener);
    }
    resolveCompletion();
  };

  const killChild = () => {
    const target = child;
    if (!target) return;
    try {
      if (target.exitCode === null) killProcessTree(target);
    } catch (err) {
      void err;
    }
    if (!killTimer) {
      killTimer = setTimeout(() => {
        try {
          if (target.exitCode === null) killProcessTree(target);
        } catch (err) {
          void err;
        }
      }, 1500);
      killTimer.unref?.();
    }
  };

  const abortInternal = () => {
    if (aborted) return;
    aborted = true;
    killChild();
    if (!readySettled) {
      settleReady(createAbortError());
    }
  };

  const parser = new CliNdjsonParser(
    (event) => {
      recorder.pushEvent(event);
    },
    { onRawEvent: emitRaw },
  );

  const handle: AgyTransportHandle = {
    runId,
    recorder,
    ready,
    completion,
    abort: abortInternal,
  };

  recorder.onCancel(() => handle.abort());
  if (options.signal) {
    if (options.signal.aborted) {
      abortInternal();
    } else {
      signalListener = () => abortInternal();
      options.signal.addEventListener("abort", signalListener, { once: true });
    }
  }

  if (aborted) {
    settleReady(createAbortError());
    finishCompletion();
    return handle;
  }

  const agyBin = options.agyBin ?? resolveAgyBin(options.config);
  const env = buildAccountEnv(options.account, options.config, options.dataDir);
  try {
    child = spawn(agyBin, built.args, {
      cwd: options.cwd,
      env,
      windowsHide: true,
      shell: false,
      stdio: built.viaStdin ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const message = redactSensitiveText(err instanceof Error ? err.message : String(err));
    const failure = new Error(`启动 agy CLI 失败：${message}`);
    settleReady(failure);
    recorder.pushEvent({ type: "error", message: failure.message, code: "CLI_SPAWN", fatal: true });
    finishCompletion();
    return handle;
  }

  const spawnedChild = child;
  spawnedChild.stdout?.setEncoding("utf8");
  spawnedChild.stderr?.setEncoding("utf8");
  spawnedChild.stdin?.on("error", (err) => {
    void err;
  });

  spawnedChild.on("spawn", () => {
    settleReady();
  });
  spawnedChild.on("error", (err) => {
    const message = redactSensitiveText(err.message);
    const failure = new Error(`启动 agy CLI 失败：${message}`);
    settleReady(failure);
    if (!recorder.isClosed) {
      recorder.pushEvent({ type: "error", message: failure.message, code: "CLI_ERROR", fatal: true });
    }
    finishCompletion();
  });
  spawnedChild.stdout?.on("data", (chunk: string) => {
    stdoutBuffer += chunk;
    for (;;) {
      const idx = stdoutBuffer.indexOf("\n");
      if (idx < 0) break;
      const line = stdoutBuffer.slice(0, idx).replace(/\r$/, "");
      stdoutBuffer = stdoutBuffer.slice(idx + 1);
      parser.feedLine(line);
    }
  });
  spawnedChild.stderr?.on("data", (chunk: string) => {
    stderrTail = `${stderrTail}${chunk}`.slice(-4000);
  });
  spawnedChild.on("close", (code, signal) => {
    if (stdoutBuffer.trim()) {
      parser.feedLine(stdoutBuffer);
      stdoutBuffer = "";
    }
    if (!parser.terminalEmitted && !aborted) {
      const tail = redactSensitiveText(stderrTail.trim())
        .split(/\r?\n/)
        .filter((line) => line.trim().length > 0)
        .slice(-2)
        .join(" | ");
      if (code === 0) {
        if (parser.hasAnyEvent) {
          const fallbackUsage = parser.usageValue;
          recorder.pushEvent({
            type: "done",
            stopReason: "end_turn",
            ...(parser.conversationIdValue ? { conversationId: parser.conversationIdValue } : {}),
            ...(fallbackUsage ? { usage: fallbackUsage } : {}),
          });
        } else {
          recorder.pushEvent({
            type: "error",
            message: "agy CLI 未返回任何输出",
            code: "CLI_EMPTY",
            fatal: true,
          });
        }
      } else {
        recorder.pushEvent({
          type: "error",
          message: `agy CLI 异常退出（退出码 ${code ?? "unknown"}${signal ? `，信号 ${signal}` : ""}）${tail ? `：${tail.slice(0, 300)}` : ""}`,
          code: `CLI_EXIT_${code ?? "UNKNOWN"}`,
          fatal: true,
        });
      }
    }
    if (!readySettled) {
      if (aborted) settleReady(createAbortError());
      else settleReady(new Error("agy CLI 在就绪前退出"));
    }
    finishCompletion();
  });

  if (built.viaStdin && built.stdinPayload) {
    try {
      spawnedChild.stdin?.write(built.stdinPayload);
      spawnedChild.stdin?.end();
    } catch (err) {
      const message = redactSensitiveText(err instanceof Error ? err.message : String(err));
      if (!recorder.isClosed) {
        recorder.pushEvent({
          type: "error",
          message: `写入 agy CLI stdin 失败：${message}`,
          code: "CLI_STDIN",
          fatal: true,
        });
      }
      killChild();
    }
  }

  return handle;
}

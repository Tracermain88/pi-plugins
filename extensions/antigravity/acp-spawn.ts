/**
 * ACP 子进程启动与初始化握手：封装 spawn 参数、stderr 尾缓存与 initialize JSON-RPC。
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { buildAccountEnv } from "./account-env";
import { redactSensitiveText, resolveAgyBin } from "./config";
import type {
  AgyAccount,
  AgyEffectivePermissionMode,
  AgyRuntimeConfig,
} from "./types";
import { buildAcpSpawnArgs } from "./acp-protocol";

function errorMessageOf(error: unknown): string {
  return redactSensitiveText(error instanceof Error ? error.message : String(error));
}

export interface AcpSpawnOptions {
  config: AgyRuntimeConfig;
  account: AgyAccount;
  dataDir: string;
  cwd: string;
  effectiveMode: AgyEffectivePermissionMode;
  addDirs: string[];
  spawnImpl?: typeof spawn;
}

export interface AcpSpawnHooks {
  request(method: string, params: unknown, opts?: { timeoutMs?: number }): Promise<unknown>;
  markDead(error: Error): void;
  setChild(child: ChildProcessWithoutNullStreams): void;
  handleStdout(chunk: string): void;
}

export function spawnAndInitializeAcp(
  options: AcpSpawnOptions,
  hooks: AcpSpawnHooks,
): Promise<void> {
  const { config, account, dataDir, cwd, effectiveMode, addDirs } = options;
  const agyBin = resolveAgyBin(config);
  const env = buildAccountEnv(account, config, dataDir);
  const args = buildAcpSpawnArgs(effectiveMode, addDirs);
  return new Promise<void>((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      const spawnFn = options.spawnImpl ?? spawn;
      child = spawnFn(agyBin, args, {
        cwd,
        env,
        windowsHide: true,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      }) as ChildProcessWithoutNullStreams;
    } catch (err) {
      const failure = new Error(`启动 agy acp 失败：${errorMessageOf(err)}`);
      hooks.markDead(failure);
      reject(failure);
      return;
    }
    hooks.setChild(child);
    let stderrTail = "";
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdin?.on("error", (err) => {
      const failure = new Error(`ACP stdin 写入失败：${errorMessageOf(err)}`);
      hooks.markDead(failure);
    });
    child.stdout?.on("data", (chunk: string) => hooks.handleStdout(chunk));
    child.stderr?.on("data", (chunk: string) => {
      stderrTail = `${stderrTail}${chunk}`.slice(-4000);
    });
    child.on("error", (err) => {
      hooks.markDead(new Error(`agy acp 进程错误：${errorMessageOf(err)}`));
    });
    child.on("close", (code, signal) => {
      const tail = redactSensitiveText(stderrTail.trim())
        .split(/\r?\n/)
        .filter(Boolean)
        .slice(-2)
        .join(" | ");
      const detail = tail ? `：${tail.slice(0, 300)}` : "";
      hooks.markDead(
        new Error(
          `agy acp 连接已断开（退出码 ${code ?? "unknown"}${signal ? `, 信号 ${signal}` : ""}）${detail}`,
        ),
      );
    });

    hooks
      .request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "pi-antigravity-plugin", version: "0.1.0" },
        },
        { timeoutMs: 30_000 },
      )
      .then(() => resolve())
      .catch((err) => {
        const failure = err instanceof Error ? err : new Error(String(err));
        hooks.markDead(failure);
        reject(failure);
      });
  });
}

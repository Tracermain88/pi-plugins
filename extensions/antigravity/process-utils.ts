/**
 * 进程与文本基础工具：同步睡眠、参数清理、敏感信息脱敏、子进程树清理。
 * 仅依赖 Node.js 内置模块。
 */

import { spawn, type ChildProcess } from "node:child_process";

/** 同步睡眠用的共享缓冲区（Node 主线程可用 Atomics.wait） */
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

/** 同步睡眠（仅用于文件锁退避与 Windows rename 重试） */
export function sleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
  } catch {
    // 极端环境中 Atomics.wait 不可用时退化为短暂忙等，仅用于毫秒级重试
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // 忙等
    }
  }
}

/** 清理字符串中的 NUL 字节 */
export function sanitizeArg(value: string): string {
  return String(value ?? "").replace(/\0/g, "");
}

/** 对敏感信息（代理密码、Bearer Token、常见密钥）做脱敏，避免日志泄漏 */
export function redactSensitiveText(input: string): string {
  return sanitizeArg(input ?? "")
    .replace(/\0/g, "")
    .replace(/(https?|socks5?):\/\/[^/\s:@]+:[^/\s@]+@/gi, "$1://***:***@")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***")
    .replace(/\b(?:sk|pk|AIza)[A-Za-z0-9._-]{10,}\b/g, "***")
    .replace(/(?:ya29\.|1\/\/)[A-Za-z0-9._-]+/g, "***");
}

export interface KillableChild {
  pid?: number;
  exitCode?: number | null;
  kill?: (signal?: NodeJS.Signals | number) => boolean;
}

function safeChildKill(child: KillableChild): void {
  try {
    child.kill?.();
  } catch {
    // 子进程可能已自然退出，忽略 kill 异常
  }
}

/**
 * 清理整棵子进程树：
 * - Windows：有 pid 时通过 taskkill.exe /T /F /PID 清理整棵树，并兜底 child.kill()；
 * - 非 Windows：优先向进程组发送 SIGTERM（process.kill(-pid)），失败时兜底 child.kill()。
 */
export function killProcessTree(child: ChildProcess | KillableChild | null | undefined): void {
  if (!child) return;
  const pid =
    typeof child.pid === "number" && Number.isFinite(child.pid) && child.pid > 0
      ? child.pid
      : undefined;

  if (process.platform === "win32") {
    if (pid !== undefined) {
      let launched = false;
      try {
        const killer = spawn(
          "taskkill.exe",
          ["/T", "/F", "/PID", String(pid)],
          {
            stdio: "ignore",
            windowsHide: true,
            shell: false,
          },
        );
        launched = true;
        killer.on("error", () => {
          safeChildKill(child);
        });
        killer.on("close", () => {
          if (child.exitCode === null || child.exitCode === undefined) {
            safeChildKill(child);
          }
        });
        killer.unref?.();
      } catch {
        launched = false;
      }
      if (!launched) safeChildKill(child);
      return;
    }
    safeChildKill(child);
    return;
  }

  if (pid !== undefined) {
    try {
      process.kill(-pid, "SIGTERM");
      return;
    } catch {
      // 进程组不存在或权限不足时退回到单进程 kill
    }
  }
  safeChildKill(child);
}

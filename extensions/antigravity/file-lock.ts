/**
 * 原子 JSON 写入与跨进程文件锁基础设施。
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { sleepSync } from "./process-utils";

/**
 * 原子写 JSON：先写同目录临时文件，再 rename 覆盖。
 * Windows 下 rename 可能因杀毒/占用出现 EPERM/EBUSY，带退避重试并在失败时清理临时文件。
 */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`,
  );
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    fs.writeFileSync(tmpPath, payload, "utf8");
    let lastErr: unknown;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        return;
      } catch (err) {
        lastErr = err;
        const code = (err as NodeJS.ErrnoException).code;
        if (
          process.platform === "win32" &&
          (code === "EPERM" || code === "EBUSY" || code === "EACCES")
        ) {
          sleepSync(20 * (attempt + 1) + Math.floor(Math.random() * 25));
          continue;
        }
        break;
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch (cleanupErr) {
      // rename 成功后不会进入此处；失败路径下 tmp 可能已被清理或不存在，忽略清理错误以保留原始异常
      void cleanupErr;
    }
    throw err;
  }
}

/** 跨进程文件锁选项 */
export interface FileLockOptions {
  /** 获取锁的最长等待时间（默认 15 秒） */
  timeoutMs?: number;
  /** 陈旧锁判定阈值（默认 10 秒） */
  staleMs?: number;
}

interface LockPayload {
  pid?: number;
  at?: number;
  token?: string;
}

function readLockPayload(lockPath: string): LockPayload | null {
  try {
    const text = fs.readFileSync(lockPath, "utf8");
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object"
      ? (parsed as LockPayload)
      : null;
  } catch {
    return null;
  }
}

/**
 * 同步跨进程文件锁：使用 openSync(lockPath, "wx") 抢锁 + 抖动退避。
 * 锁文件 mtime 超过 staleMs（默认 10 秒）时视为陈旧锁自动清理。
 * 锁内容写入唯一 token，释放前校验 token 归属，避免超时后误删他进程新锁。
 */
export function withFileLockSync<T>(
  lockPath: string,
  fn: () => T,
  options: FileLockOptions = {},
): T {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const staleMs = options.staleMs ?? 10_000;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}:${Date.now()}:${crypto.randomUUID()}`;

  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = fs.openSync(lockPath, "wx");
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > staleMs) {
          // 再次确认锁 mtime 未在本进程判断期间被刷新，避免误删刚抢到的新锁
          try {
            const statAfter = fs.statSync(lockPath);
            if (Date.now() - statAfter.mtimeMs > staleMs) {
              fs.unlinkSync(lockPath);
            }
          } catch (statAfterErr) {
            const afterCode = (statAfterErr as NodeJS.ErrnoException).code;
            if (afterCode === "ENOENT") continue;
          }
        }
      } catch (statErr) {
        // 锁文件在 stat 前恰好被释放会抛 ENOENT，直接进入下一轮抢锁
        const statCode = (statErr as NodeJS.ErrnoException).code;
        if (statCode === "ENOENT") continue;
        throw statErr;
      }
      if (Date.now() >= deadline) {
        throw new Error(`获取跨进程文件锁超时：${lockPath}`);
      }
      lockRetryBackoff();
      continue;
    }
    try {
      fs.writeFileSync(
        fd,
        JSON.stringify({ pid: process.pid, at: Date.now(), token }),
        "utf8",
      );
    } catch (writeErr) {
      try {
        fs.closeSync(fd);
      } catch (closeErr) {
        // 关闭刚打开的锁文件句柄失败时忽略，继续抛出原始写入错误
        void closeErr;
      }
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        // 清理未写入成功的锁文件失败不覆盖原始错误
        void unlinkErr;
      }
      throw writeErr;
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch (closeErr) {
      // 句柄关闭失败不影响释放锁文件与业务返回
      void closeErr;
    }
    // 仅当锁文件内容仍持有本进程唯一 token 时才删除，杜绝超时后误删他进程新锁
    const current = readLockPayload(lockPath);
    if (current && current.token === token) {
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        // 锁文件可能已被陈旧锁清理逻辑删除（ENOENT），忽略
        const unlinkCode = (unlinkErr as NodeJS.ErrnoException).code;
        if (unlinkCode !== "ENOENT") void unlinkErr;
      }
    }
  }
}

function lockRetryBackoff(): void {
  // 抖动退避 15-50ms，避免多 Worker 同时争抢同一把锁
  sleepSync(15 + Math.floor(Math.random() * 35));
}

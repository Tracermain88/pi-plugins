/**
 * ACP 常驻连接池：按复用键缓存/回收连接，支持按账号即时驱逐与同会话串行执行。
 */

import type { spawn } from "node:child_process";
import type { AgyTransportHandle } from "./replay-store";
import type { AgyAccount, AgyRuntimeConfig } from "./types";
import { AcpConnection } from "./acp-connection";
import {
  buildAccountCredentialFingerprint,
  buildAcpPoolKey,
  resolveEffectiveProxyUrl,
  type AcpClientPoolOptions,
  type AcpPoolKeyOptions,
  type AcpPromptOptions,
  type PoolEntry,
} from "./acp-pool-types";
import { startAcpPrompt } from "./acp-prompt-runner";

export {
  buildAccountCredentialFingerprint,
  buildAcpPoolKey,
  resolveEffectiveProxyUrl,
  type AcpClientPoolOptions,
  type AcpPoolKeyOptions,
  type AcpPromptOptions,
  type PoolEntry,
} from "./acp-pool-types";

/** ACP 常驻连接池：空闲 10 分钟自动回收，支持按账号驱逐旧连接 */
export class AcpClientPool {
  private readonly entries = new Map<string, PoolEntry>();
  private readonly idleTtlMs: number;
  private readonly now: () => number;
  private readonly spawnImpl?: typeof spawn;
  private readonly defaultTimeoutMs?: number;
  private readonly sweepIntervalMs: number;
  private readonly sessionIdleTimeoutMs: number;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(options: AcpClientPoolOptions = {}) {
    this.idleTtlMs = options.idleTtlMs ?? 10 * 60_000;
    this.now = options.now ?? (() => Date.now());
    this.spawnImpl = options.spawnImpl;
    this.defaultTimeoutMs = options.defaultTimeoutMs;
    this.sessionIdleTimeoutMs = options.sessionIdleTimeoutMs ?? 5000;
    this.sweepIntervalMs =
      options.sweepIntervalMs ?? Math.min(60_000, Math.max(1000, Math.floor(this.idleTtlMs / 2)));
    this.ensureSweepTimer();
  }

  get size(): number {
    return this.entries.size;
  }

  private ensureSweepTimer(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweepIdle(), this.sweepIntervalMs);
    this.sweepTimer.unref?.();
  }

  private buildKey(options: AcpPoolKeyOptions): string {
    return buildAcpPoolKey(options);
  }

  private evictConnection(key: string, connection: AcpConnection): void {
    const current = this.entries.get(key);
    if (current && current.connection === connection) {
      this.entries.delete(key);
    }
  }

  private getConnection(options: AcpPromptOptions): PoolEntry {
    this.sweepIdle();
    this.ensureSweepTimer();
    const key = this.buildKey(options);
    const existing = this.entries.get(key);
    if (existing && existing.connection.isAlive()) {
      existing.lastUsedAt = this.now();
      return existing;
    }
    if (existing) {
      existing.connection.close();
      this.entries.delete(key);
    }
    const connection = new AcpConnection({
      dataDir: options.dataDir,
      config: options.config,
      account: options.account,
      cwd: options.cwd,
      effectiveMode: options.effectiveMode,
      addDirs: options.addDirs,
      spawnImpl: this.spawnImpl,
      defaultTimeoutMs: this.defaultTimeoutMs,
      onDead: (deadConn) => {
        const current = this.entries.get(key);
        if (current && current.connection === deadConn) {
          this.entries.delete(key);
        }
      },
    });
    const entry: PoolEntry = {
      key,
      connection,
      lastUsedAt: this.now(),
      effectiveMode: options.effectiveMode,
      accountId: options.account.id,
      cwd: options.cwd,
      effectiveProxyUrl: resolveEffectiveProxyUrl(options.account, options.config),
      credentialFingerprint: buildAccountCredentialFingerprint(options.account),
    };
    this.entries.set(key, entry);
    return entry;
  }

  /** 回收空闲超时的常驻连接（默认 10 分钟） */
  sweepIdle(now: number = this.now()): string[] {
    const removed: string[] = [];
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (entry.connection.hasActiveRuns()) continue;
      if (now - entry.lastUsedAt > this.idleTtlMs) {
        removed.push(key);
        this.entries.delete(key);
        entry.connection.close();
      }
    }
    return removed;
  }

  /** 即时驱逐指定账号的全部常驻连接（账号代理/启用状态/配置变更后调用） */
  closeByAccount(accountId: string): number {
    let closed = 0;
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (entry.accountId !== accountId) continue;
      closed++;
      this.entries.delete(key);
      try {
        entry.connection.close();
      } catch (err) {
        void err;
      }
    }
    return closed;
  }

  /**
   * 热同步配置/账号后对账驱逐旧常驻连接：
   * - transport=cli 时关闭并移除全部空闲连接；
   * - 否则驱逐已删除/停用/TOS 隔离/需重登/代理变更/凭据指纹变化的连接；
   * - 当前存在活跃回合的连接跳过，避免硬打断正在回复的流。
   */
  reconcile(config: AgyRuntimeConfig, accounts: readonly AgyAccount[]): number {
    const accountById = new Map(accounts.map((account) => [account.id, account]));
    let closed = 0;
    for (const [key, entry] of Array.from(this.entries.entries())) {
      if (entry.connection.hasActiveRuns()) continue;
      let shouldEvict = false;
      if (config.transport === "cli") {
        shouldEvict = true;
      } else {
        const account = accountById.get(entry.accountId);
        if (
          !account ||
          !account.enabled ||
          account.tosIsolated ||
          account.authRequired ||
          resolveEffectiveProxyUrl(account, config) !== entry.effectiveProxyUrl ||
          buildAccountCredentialFingerprint(account) !== entry.credentialFingerprint
        ) {
          shouldEvict = true;
        }
      }
      if (!shouldEvict) continue;
      this.entries.delete(key);
      closed++;
      try {
        entry.connection.close();
      } catch (err) {
        void err;
      }
    }
    return closed;
  }

  /** session_shutdown 调用：彻底关闭所有子进程与会话，绝不残留孤儿进程 */
  closeAll(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const entry of Array.from(this.entries.values())) {
      try {
        entry.connection.close();
      } catch (err) {
        void err;
      }
    }
    this.entries.clear();
  }

  /** 启动一次 ACP 回合：返回运行句柄 */
  startPrompt(options: AcpPromptOptions): AgyTransportHandle {
    return startAcpPrompt(options, {
      getConnection: (opts) => this.getConnection(opts),
      evictConnection: (key, conn) => this.evictConnection(key, conn),
      sessionIdleTimeoutMs: this.sessionIdleTimeoutMs,
    });
  }
}

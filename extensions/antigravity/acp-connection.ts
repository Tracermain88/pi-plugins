/**
 * ACP 单连接层：常驻子进程、JSON-RPC 请求/响应、会话更新路由、权限应答与同一会话串行化。
 */

import type { spawn, ChildProcessWithoutNullStreams } from "node:child_process";
import { killProcessTree } from "./config";
import type {
  AgyAccount,
  AgyEffectivePermissionMode,
  AgyRuntimeConfig,
} from "./types";
import type { AgyRunRecorder, ReplayStore } from "./replay-store";
import {
  AcpPreStreamError,
  AcpRpcError,
  AcpUpdateMapper,
  extractRpcErrorMessage,
  isRecord,
  type AcpKnownTool,
} from "./acp-protocol";
import {
  findKnownToolForPermissionInRuns,
  selectAcpPermissionOutcome,
} from "./acp-permissions";
import { spawnAndInitializeAcp } from "./acp-spawn";

interface PendingRpc {
  key: string;
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | null;
  idleTimeoutMs?: number;
  activityKey?: string;
  idleFired?: boolean;
  onIdleTimeout?: () => void;
}

export interface AcpActiveRunState {
  runId: string;
  sessionId: string | null;
  recorder: AgyRunRecorder;
  store: ReplayStore;
  mapper: AcpUpdateMapper;
  onStreamEvent?: (data: unknown) => void | Promise<void>;
  aborted: boolean;
  terminated: boolean;
  readySettled: boolean;
  emittedContent: boolean;
  resolveReady: () => void;
  rejectReady: (error: Error) => void;
}

export interface AcpConnectionOptions {
  dataDir: string;
  config: AgyRuntimeConfig;
  account: AgyAccount;
  cwd: string;
  effectiveMode: AgyEffectivePermissionMode;
  addDirs: string[];
  spawnImpl?: typeof spawn;
  defaultTimeoutMs?: number;
  onDead?: (conn: AcpConnection) => void;
}

export class AcpConnection {
  private readonly options: AcpConnectionOptions;
  private child: ChildProcessWithoutNullStreams | null = null;
  private initPromise: Promise<void> | null = null;
  private deadError: Error | null = null;
  private closing = false;
  private nextId = 1;
  private readonly pending = new Map<string, PendingRpc>();
  private lineBuffer = "";
  private readonly knownSessions = new Set<string>();
  private readonly activeRuns = new Map<string, AcpActiveRunState>();
  /** 每个 sessionId 正在执行或等待取消收尾的旧 prompt Promise */
  private readonly inFlightPrompts = new Map<string, Promise<void>>();
  private readonly defaultTimeoutMs: number;

  constructor(options: AcpConnectionOptions) {
    this.options = options;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
  }

  isAlive(): boolean {
    return !this.deadError && !this.closing && this.child !== null && this.child.exitCode === null;
  }

  hasActiveRuns(): boolean { return this.activeRuns.size > 0; }
  hasSession(sessionId: string): boolean { return this.knownSessions.has(sessionId); }
  addSession(sessionId: string): void { this.knownSessions.add(sessionId); }
  removeSession(sessionId: string): void { this.knownSessions.delete(sessionId); }
  registerActiveRun(sessionId: string, run: AcpActiveRunState): void { this.activeRuns.set(sessionId, run); }

  unregisterActiveRun(sessionId: string | null, run: AcpActiveRunState): void {
    if (sessionId && this.activeRuns.get(sessionId) === run) this.activeRuns.delete(sessionId);
  }

  trackInFlightPrompt(sessionId: string, promise: Promise<void>): void {
    this.inFlightPrompts.set(sessionId, promise);
  }

  clearInFlightPrompt(sessionId: string, promise: Promise<void>): void {
    if (this.inFlightPrompts.get(sessionId) === promise) this.inFlightPrompts.delete(sessionId);
  }

  /** 等待同 sessionId 上一轮 prompt 彻底 settle；超时返回 false */
  async waitForSessionIdle(sessionId: string, timeoutMs: number = 5000): Promise<boolean> {
    const pending = this.inFlightPrompts.get(sessionId);
    if (!pending) return true;
    let timer: NodeJS.Timeout | null = null;
    try {
      return await Promise.race<boolean>([
        pending.then(() => true, () => true),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private notifyStreamEvent(run: AcpActiveRunState | undefined, data: unknown): void {
    const handler = run?.onStreamEvent;
    if (!handler) return;
    try {
      const result = handler(data) as unknown;
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        void Promise.resolve(result).catch(() => {});
      }
    } catch { /* 回调异常不影响连接层 */ }
  }

  async ensureInitialized(): Promise<void> {
    if (this.deadError) throw this.deadError;
    this.initPromise ??= this.spawnAndInitialize();
    return this.initPromise;
  }

  private spawnAndInitialize(): Promise<void> {
    const { config, account, dataDir, cwd, effectiveMode, addDirs, spawnImpl } = this.options;
    return spawnAndInitializeAcp(
      { config, account, dataDir, cwd, effectiveMode, addDirs, spawnImpl },
      {
        request: (method, params, opts) => this.request(method, params, opts),
        markDead: (error) => this.markDead(error),
        setChild: (child) => { this.child = child; this.lineBuffer = ""; },
        handleStdout: (chunk) => this.handleStdout(chunk),
      },
    );
  }

  private handleStdout(chunk: string): void {
    this.lineBuffer += chunk;
    for (;;) {
      const idx = this.lineBuffer.indexOf("\n");
      if (idx < 0) break;
      const line = this.lineBuffer.slice(0, idx).replace(/\r$/, "").trim();
      this.lineBuffer = this.lineBuffer.slice(idx + 1);
      if (!line) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      this.handleMessage(parsed);
    }
  }

  private writeMessage(message: Record<string, unknown>): void {
    const child = this.child;
    if (!child || this.deadError || this.closing) {
      throw this.deadError ?? new Error("ACP 连接未就绪");
    }
    if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error("ACP stdin 不可写");
    }
    child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private armPendingTimer(pending: PendingRpc, timeoutMs: number): NodeJS.Timeout {
    const key = pending.key;
    return setTimeout(() => {
      const current = this.pending.get(key);
      if (!current) return;
      if (current.idleTimeoutMs === undefined) {
        this.pending.delete(key);
        current.timer = null;
        current.reject(new AcpRpcError(`ACP 请求超时：${current.method}（${timeoutMs}ms）`));
        return;
      }
      current.timer = null;
      if (current.idleFired) return;
      current.idleFired = true;
      current.onIdleTimeout?.();
    }, timeoutMs);
  }

  /** 重置指定 sessionId 上所有活动看门狗请求的空闲计时器 */
  touchSessionActivity(sessionId: string): void {
    for (const pending of this.pending.values()) {
      if (
        pending.activityKey !== sessionId ||
        pending.idleTimeoutMs === undefined ||
        pending.idleFired
      ) continue;
      if (pending.timer) clearTimeout(pending.timer);
      pending.timer = this.armPendingTimer(pending, pending.idleTimeoutMs);
    }
  }

  request(
    method: string,
    params: unknown,
    opts: { timeoutMs?: number; idleTimeoutMs?: number; activityKey?: string; onIdleTimeout?: () => void } = {},
  ): Promise<unknown> {
    if (this.deadError) return Promise.reject(this.deadError);
    if (!this.child) return Promise.reject(new Error("ACP 连接未启动"));
    const id = this.nextId++;
    const key = String(id);
    const timeoutMs = opts.idleTimeoutMs ?? opts.timeoutMs ?? this.defaultTimeoutMs;
    return new Promise<unknown>((resolve, reject) => {
      const pending: PendingRpc = {
        key,
        method,
        resolve: (value) => {
          if (pending.timer) clearTimeout(pending.timer);
          resolve(value);
        },
        reject: (err) => {
          if (pending.timer) clearTimeout(pending.timer);
          reject(err);
        },
        timer: null,
        idleTimeoutMs: opts.idleTimeoutMs,
        activityKey: opts.activityKey,
        onIdleTimeout: opts.onIdleTimeout,
      };
      pending.timer = this.armPendingTimer(pending, timeoutMs);
      this.pending.set(key, pending);
      try {
        this.writeMessage({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        const current = this.pending.get(key);
        if (current) {
          this.pending.delete(key);
          if (current.timer) clearTimeout(current.timer);
        }
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  notify(method: string, params: unknown): boolean {
    try {
      this.writeMessage({ jsonrpc: "2.0", method, params });
      return true;
    } catch (err) {
      void err;
      return false;
    }
  }

  private handleMessage(raw: unknown): void {
    if (!isRecord(raw)) return;
    const method = typeof raw.method === "string" ? raw.method : undefined;
    if (method) {
      if (raw.id !== undefined && raw.id !== null) {
        if (method === "session/request_permission") {
          this.handlePermissionRequest(raw);
        } else {
          try {
            this.writeMessage({
              jsonrpc: "2.0",
              id: raw.id,
              error: { code: -32601, message: `Method not found: ${method}` },
            });
          } catch (err) {
            void err;
          }
        }
        return;
      }
      if (method === "session/update") {
        this.handleSessionUpdate(raw.params);
      }
      return;
    }
    if (raw.id === undefined || raw.id === null) return;
    const key = String(raw.id);
    const pending = this.pending.get(key);
    if (!pending) return;
    this.pending.delete(key);
    if (pending.timer) clearTimeout(pending.timer);
    if (raw.error !== undefined) {
      const rpcError = isRecord(raw.error) ? raw.error : {};
      const code = typeof rpcError.code === "number" ? rpcError.code : undefined;
      pending.reject(new AcpRpcError(extractRpcErrorMessage(raw.error, pending.method), code));
      return;
    }
    pending.resolve(raw.result);
  }

  private resolveRunReady(run: AcpActiveRunState): void {
    if (run.readySettled) return;
    run.readySettled = true;
    run.resolveReady();
  }

  private rejectRunReady(run: AcpActiveRunState, error: Error): void {
    if (run.readySettled) return;
    run.readySettled = true;
    run.rejectReady(error);
  }

  private handleSessionUpdate(rawParams: unknown): void {
    if (!isRecord(rawParams)) return;
    const sessionId = typeof rawParams.sessionId === "string" ? rawParams.sessionId : "";
    if (!sessionId) return;
    this.touchSessionActivity(sessionId);
    const run = this.activeRuns.get(sessionId);
    // 已标记 aborted 的旧轮仍占用 activeRun 槽位，但其迟到事件全部丢弃
    if (!run || run.aborted || run.terminated) return;
    const update = rawParams.update;
    if (!isRecord(update)) return;
    this.notifyStreamEvent(run, update);

    const events = run.mapper.handleUpdate(update);
    for (const event of events) {
      if (
        event.type === "thinking_delta" ||
        event.type === "text_delta" ||
        event.type === "tool_done"
      ) {
        run.emittedContent = true;
        run.recorder.pushEvent(event);
      }
    }
    if (run.emittedContent) {
      this.resolveRunReady(run);
    }
  }

  /** 优先按 params.sessionId 精准查找对应 activeRun 的工具记录，避免并发会话串工具信息 */
  findKnownToolForPermission(params: Record<string, unknown>): AcpKnownTool | undefined {
    return findKnownToolForPermissionInRuns(this.activeRuns, params);
  }

  private handlePermissionRequest(message: Record<string, unknown>): void {
    const params = isRecord(message.params) ? message.params : {};
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
    if (sessionId) this.touchSessionActivity(sessionId);
    const run = sessionId ? this.activeRuns.get(sessionId) : undefined;
    // 已中止/已结束回合的迟到权限请求一律静默忽略，绝不继续放行
    if (run && (run.aborted || run.terminated)) return;
    const knownTool = this.findKnownToolForPermission(params);
    const outcome = selectAcpPermissionOutcome(
      params,
      this.options.effectiveMode,
      knownTool,
      { cwd: this.options.cwd, addDirs: this.options.addDirs },
    );
    this.notifyStreamEvent(run, message);
    try {
      this.writeMessage({
        jsonrpc: "2.0",
        id: message.id,
        result: { outcome },
      });
    } catch (err) {
      void err;
    }
  }

  private markDead(error: Error): void {
    if (this.deadError) return;
    this.deadError = error;
    const pendingList = Array.from(this.pending.values());
    this.pending.clear();
    for (const pending of pendingList) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    for (const run of Array.from(this.activeRuns.values())) {
      if (run.aborted || run.terminated) continue;
      if (!run.readySettled) {
        run.terminated = true;
        this.rejectRunReady(run, new AcpPreStreamError(error.message, "connection"));
      } else {
        run.terminated = true;
        run.recorder.pushEvent({ type: "error", message: error.message, code: "ACP_DISCONNECTED", fatal: true });
      }
    }
    this.activeRuns.clear();
    this.knownSessions.clear();
    if (!this.closing) {
      try {
        this.options.onDead?.(this);
      } catch (err) {
        void err;
      }
    }
    this.killChild();
  }

  private killChild(): void {
    const child = this.child;
    if (!child || child.exitCode !== null) return;
    killProcessTree(child);
  }

  async closeSession(sessionId: string): Promise<void> {
    if (!sessionId) return;
    this.knownSessions.delete(sessionId);
    if (!this.isAlive()) return;
    try { await this.request("session/close", { sessionId }, { timeoutMs: 5000 }); } catch (err) { void err; }
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    const error = new Error("ACP 连接已关闭");
    const pendingList = Array.from(this.pending.values());
    this.pending.clear();
    for (const pending of pendingList) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.reject(error);
    }
    for (const run of Array.from(this.activeRuns.values())) {
      if (run.aborted || run.terminated) continue;
      run.terminated = true;
      if (!run.readySettled) {
        this.rejectRunReady(run, new AcpPreStreamError(error.message, "closed"));
      } else {
        run.recorder.pushEvent({ type: "error", message: error.message, code: "ACP_CLOSED" });
      }
    }
    this.activeRuns.clear();
    this.knownSessions.clear();
    this.deadError = this.deadError ?? error;
    this.killChild();
    this.child = null;
  }
}


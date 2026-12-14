/**
 * Antigravity 回合录制器：异步事件队列、取消级联与终端事件收敛。
 */

import * as crypto from "node:crypto";
import type { AgyStopReason } from "./types";

/** 扩展后的统一用量（保留 ACP thoughtTokens / totalTokens 明细） */
export interface AgyRunUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  thoughtTokens?: number;
  totalTokens?: number;
}

/** 录制下来的单个工具完成事件 */
export interface AgyToolDoneEvent {
  type: "tool_done";
  stepIndex: number;
  tool: string;
  input: Record<string, unknown>;
  output?: string;
  error?: string;
  isError: boolean;
  kind?: string;
  title?: string;
  path?: string;
  durationMs?: number;
  toolCallId?: string;
}

/** 传输层写入录制器、Pi 分段消费的统一流事件 */
export type AgyRunEvent =
  | { type: "thinking_delta"; text: string }
  | { type: "text_delta"; text: string }
  | AgyToolDoneEvent
  | { type: "usage"; usage: AgyRunUsage }
  | { type: "conversation"; conversationId: string }
  | {
      type: "done";
      stopReason: AgyStopReason;
      conversationId?: string;
      usage?: AgyRunUsage;
      text?: string;
    }
  | { type: "error"; message: string; code?: string; fatal?: boolean };

/** 传输层返回给 provider 的统一运行句柄 */
export interface AgyTransportHandle {
  runId: string;
  recorder: AgyRunRecorder;
  /** ACP 流前握手成功/首个有效更新到达时 resolve；流前失败 reject AcpPreStreamError */
  ready: Promise<void>;
  /** 传输任务彻底结束（含错误与中止）时 resolve，永不 reject */
  completion: Promise<void>;
  abort(): void;
}

export function isTerminalRunEvent(event: AgyRunEvent): boolean {
  return event.type === "done" || event.type === "error";
}

function createAbortError(message = "操作已取消"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export function generateRunId(): string {
  return `run_${Date.now().toString(36)}_${crypto.randomBytes(4).toString("hex")}`;
}

interface Waiter {
  resolve: (event: AgyRunEvent | null) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

/**
 * 基于异步通知队列的回合录制器：生产端可随时 pushEvent，消费端 nextEvent(signal) 实时唤醒。
 */
export class AgyRunRecorder {
  readonly runId: string;
  private readonly queue: AgyRunEvent[] = [];
  private readonly waiters: Waiter[] = [];
  private readonly cancelHandlers = new Set<() => void>();
  private readonly listeners = new Set<(event: AgyRunEvent) => void>();
  private closed = false;
  private cancelled = false;

  constructor(runId: string = generateRunId()) {
    this.runId = runId;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get isCancelled(): boolean {
    return this.cancelled;
  }

  /** 生产端推送事件（终端事件 done/error 之后自动拒绝后续推送） */
  pushEvent(event: AgyRunEvent): void {
    if (this.closed) return;
    if (isTerminalRunEvent(event)) {
      this.closed = true;
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch (err) {
        // 监听器异常不能影响事件队列本身
        void err;
      }
    }
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.cleanup();
      waiter.resolve(event);
      return;
    }
    this.queue.push(event);
  }

  /**
   * 消费端获取下一个事件；队列为空时挂起等待唤醒。
   * 已关闭且队列排空返回 null；传入的 AbortSignal 触发时以 AbortError 拒绝。
   */
  nextEvent(signal?: AbortSignal): Promise<AgyRunEvent | null> {
    const queued = this.queue.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed || this.cancelled) return Promise.resolve(null);
    if (signal?.aborted) return Promise.reject(createAbortError());

    return new Promise<AgyRunEvent | null>((resolve, reject) => {
      let settled = false;
      const waiter: Waiter = {
        resolve: (value) => {
          if (settled) return;
          settled = true;
          resolve(value);
        },
        reject: (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        },
        cleanup: () => {
          if (signal && onAbort) {
            signal.removeEventListener("abort", onAbort);
          }
        },
      };
      let onAbort: (() => void) | null = null;
      if (signal) {
        onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) this.waiters.splice(idx, 1);
          waiter.cleanup();
          waiter.reject(createAbortError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.push(waiter);
    });
  }

  /** 若队列头部恰为连续的 tool_done 事件则取出，用于合并同批就绪工具 */
  shiftIfToolDone(): AgyToolDoneEvent | null {
    const head = this.queue[0];
    if (head && head.type === "tool_done") {
      this.queue.shift();
      return head;
    }
    return null;
  }

  /** 只读查看队列中尚未消费的事件数量（诊断/测试用） */
  get pendingCount(): number {
    return this.queue.length;
  }

  /** 订阅所有推送事件（ReplayStore 用于同步索引工具结果） */
  addListener(listener: (event: AgyRunEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** 注册取消回调（用于级联终止 CLI 子进程或发送 ACP session/cancel） */
  onCancel(handler: () => void): () => void {
    if (this.cancelled) {
      try {
        handler();
      } catch (err) {
        void err;
      }
      return () => {};
    }
    this.cancelHandlers.add(handler);
    return () => {
      this.cancelHandlers.delete(handler);
    };
  }

  /** 取消录制：触发所有取消回调并唤醒等待中的消费者 */
  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.closed = true;
    for (const handler of Array.from(this.cancelHandlers)) {
      try {
        handler();
      } catch (err) {
        void err;
      }
    }
    this.cancelHandlers.clear();
    const waiters = this.waiters.splice(0, this.waiters.length);
    for (const waiter of waiters) {
      waiter.cleanup();
      waiter.resolve(null);
    }
    this.queue.length = 0;
  }

  /** 不触发取消回调地关闭队列（传输自然结束兜底） */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const waiters = this.waiters.splice(0, this.waiters.length);
    for (const waiter of waiters) {
      waiter.cleanup();
      waiter.resolve(null);
    }
  }
}

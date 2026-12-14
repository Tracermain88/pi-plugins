/**
 * Antigravity 无副作用回放仓库：按 runId 暂存录制器、元数据与工具结果，
 * 15 分钟无活动自动过期清理，disposeAll() 在 session_shutdown 彻底释放。
 */

import {
  AgyRunRecorder,
  type AgyRunEvent,
  type AgyRunUsage,
  type AgyToolDoneEvent,
  type AgyTransportHandle,
} from "./run-recorder";

export * from "./run-recorder";

/** 单步工具回放结果（agy_tool.execute 只读读取） */
export interface AgyToolReplayResult {
  step: number;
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

export interface AgyReplayRunMeta {
  accountId?: string;
  modelId?: string;
  piSessionId?: string;
  transport?: string;
  conversationId?: string;
  createdAt: number;
}

export interface AgyReplayRunEntry {
  runId: string;
  recorder: AgyRunRecorder;
  meta: AgyReplayRunMeta;
  toolResults: Map<number, AgyToolReplayResult>;
  toolCallBindings: Map<string, { runId: string; step: number }>;
  lastActivityAt: number;
}

export interface ReplayStoreOptions {
  ttlMs?: number;
  now?: () => number;
  autoSweep?: boolean;
}

export class ReplayStore {
  private readonly runs = new Map<string, AgyReplayRunEntry>();
  private readonly listeners = new Map<string, () => void>();
  private readonly toolCallIndex = new Map<string, string>();
  private readonly ttlMs: number;
  private readonly now: () => number;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(options: ReplayStoreOptions = {}) {
    this.ttlMs = options.ttlMs ?? 15 * 60_000;
    this.now = options.now ?? (() => Date.now());
    if (options.autoSweep !== false) {
      this.sweepTimer = setInterval(() => this.sweepExpired(), 60_000);
      this.sweepTimer.unref?.();
    }
  }

  /** 注册新回合（自动监听 tool_done 并索引可回放结果） */
  createRun(recorder: AgyRunRecorder, meta: Partial<AgyReplayRunMeta> = {}): AgyReplayRunEntry {
    this.sweepExpired();
    const entry: AgyReplayRunEntry = {
      runId: recorder.runId,
      recorder,
      meta: {
        ...meta,
        createdAt: meta.createdAt ?? this.now(),
      },
      toolResults: new Map(),
      toolCallBindings: new Map(),
      lastActivityAt: this.now(),
    };
    this.runs.set(entry.runId, entry);
    const off = recorder.addListener((event: AgyRunEvent) => {
      entry.lastActivityAt = this.now();
      if (event.type === "conversation") {
        entry.meta.conversationId = event.conversationId;
      } else if (event.type === "done" && event.conversationId) {
        entry.meta.conversationId = event.conversationId;
      } else if (event.type === "tool_done") {
        this.recordToolResult(entry.runId, {
          step: event.stepIndex,
          tool: event.tool,
          input: event.input,
          output: event.output,
          error: event.error,
          isError: event.isError,
          kind: event.kind,
          title: event.title,
          path: event.path,
          durationMs: event.durationMs,
          toolCallId: event.toolCallId,
        });
      }
    });
    this.listeners.set(entry.runId, off);
    return entry;
  }

  private touch(entry: AgyReplayRunEntry): void {
    entry.lastActivityAt = this.now();
  }

  get(runId: string): AgyReplayRunEntry | undefined {
    this.sweepExpired();
    const entry = this.runs.get(runId);
    if (entry) this.touch(entry);
    return entry;
  }

  getRecorder(runId: string): AgyRunRecorder | undefined {
    return this.get(runId)?.recorder;
  }

  /** 显式写入某步工具回放结果（工具完成事件监听器自动调用） */
  recordToolResult(runId: string, result: AgyToolReplayResult): boolean {
    const entry = this.runs.get(runId);
    if (!entry) return false;
    entry.toolResults.set(result.step, { ...result, input: result.input ?? {} });
    this.touch(entry);
    return true;
  }

  /** 只读查询某步工具真实输出与错误状态（不产生任何副作用） */
  getToolResult(runId: string, step: number): AgyToolReplayResult | null {
    const entry = this.get(runId);
    if (!entry) return null;
    const result = entry.toolResults.get(step);
    return result ? { ...result } : null;
  }

  /** 绑定 Pi toolCallId → runId（用于续接分段识别尾部 toolResult 来源） */
  bindToolCall(toolCallId: string, runId: string, step: number): void {
    const entry = this.runs.get(runId);
    if (!entry) return;
    entry.toolCallBindings.set(toolCallId, { runId, step });
    this.toolCallIndex.set(toolCallId, runId);
    this.touch(entry);
  }

  /** 通过 toolCallId 反查所属 runId */
  getRunIdByToolCall(toolCallId: string): string | undefined {
    const runId = this.toolCallIndex.get(toolCallId);
    if (!runId) return undefined;
    if (!this.runs.has(runId)) {
      this.toolCallIndex.delete(toolCallId);
      return undefined;
    }
    return runId;
  }

  /** 中止并清理同一 piSessionId 上所有未完结回合，返回被中止的 runId 列表 */
  abortRunsBySession(piSessionId: string): string[] {
    const aborted: string[] = [];
    for (const [runId, entry] of Array.from(this.runs.entries())) {
      if (entry.meta.piSessionId !== piSessionId) continue;
      aborted.push(runId);
      this.abortRun(runId);
    }
    return aborted;
  }

  /** 中止并清理某回合（触发 recorder 取消回调 → 终止底层 agy 进程/ACP 请求） */
  abortRun(runId: string): void {
    const entry = this.runs.get(runId);
    if (!entry) return;
    entry.recorder.cancel();
    this.release(runId);
  }

  /** 移除某回合并清理所有索引与监听 */
  release(runId: string): void {
    const entry = this.runs.get(runId);
    if (!entry) return;
    const off = this.listeners.get(runId);
    if (off) {
      off();
      this.listeners.delete(runId);
    }
    for (const toolCallId of entry.toolCallBindings.keys()) {
      this.toolCallIndex.delete(toolCallId);
    }
    this.runs.delete(runId);
  }

  /** 清理超过 15 分钟未活动的回合 */
  sweepExpired(now: number = this.now()): string[] {
    const expired: string[] = [];
    for (const [runId, entry] of Array.from(this.runs.entries())) {
      if (now - entry.lastActivityAt > this.ttlMs) {
        expired.push(runId);
        entry.recorder.cancel();
        this.release(runId);
      }
    }
    return expired;
  }

  /** 当前活跃回合数量（诊断/测试用） */
  get size(): number {
    return this.runs.size;
  }

  /** 彻底释放全部回合、取消所有底层运行并停止定时器 */
  disposeAll(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    for (const runId of Array.from(this.runs.keys())) {
      const entry = this.runs.get(runId);
      try {
        entry?.recorder.cancel();
      } catch (err) {
        void err;
      }
      this.release(runId);
    }
    this.toolCallIndex.clear();
  }
}

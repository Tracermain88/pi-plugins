/**
 * Antigravity ACP 协议层：流前错误、启动参数、usage/stopReason 映射与 session/update 事件翻译。
 */

import { sanitizeArg } from "./config";
import { normalizeToolPath, extractToolPathFromInput } from "./path-utils";
import type {
  AgyEffort,
  AgyEffectivePermissionMode,
  AgyStopReason,
} from "./types";
import type { AgyRunEvent, AgyRunUsage } from "./run-recorder";

/** 流前失败（尚未向 recorder 发射任何思考/文本/工具），允许上层无缝回退 CLI */
export class AcpPreStreamError extends Error {
  readonly isAcpPreStreamError = true;
  readonly phase: string;
  readonly rpcCode?: number;
  constructor(message: string, phase: string = "acp", rpcCode?: number) {
    super(message);
    this.name = "AcpPreStreamError";
    this.phase = phase;
    this.rpcCode = rpcCode;
  }
}

export function isAcpPreStreamError(error: unknown): error is AcpPreStreamError {
  return (
    error instanceof AcpPreStreamError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { isAcpPreStreamError?: boolean }).isAcpPreStreamError === true)
  );
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createAbortError(message = "Antigravity ACP 请求已取消"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

export class AcpRpcError extends Error {
  readonly rpcCode?: number;
  constructor(message: string, rpcCode?: number) {
    super(message);
    this.name = "AcpRpcError";
    this.rpcCode = rpcCode;
  }
}

export function extractRpcErrorMessage(error: unknown, method: string): string {
  if (isRecord(error)) {
    const parts: string[] = [];
    if (typeof error.message === "string" && error.message) parts.push(error.message);
    if (typeof error.data === "string" && error.data) parts.push(error.data);
    else if (isRecord(error.data)) {
      const dataMessage = error.data.message ?? error.data.error ?? error.data.detail;
      if (typeof dataMessage === "string" && dataMessage) parts.push(dataMessage);
    }
    const code = typeof error.code === "number" ? ` (code ${error.code})` : "";
    return `${parts.join(": ") || `${method} 失败`}${code}`;
  }
  return typeof error === "string" ? error : `${method} 失败`;
}

/** 构建 `agy acp --stdio` 启动参数（严格遵守实测协议） */
export function buildAcpSpawnArgs(
  effectiveMode: AgyEffectivePermissionMode,
  addDirs: readonly string[] = [],
): string[] {
  const args = ["acp", "--stdio"];
  if (effectiveMode === "skip") {
    args.push("--dangerously-skip-permissions");
  }
  for (const dir of addDirs) {
    const clean = sanitizeArg(dir).trim();
    if (clean) args.push("--add-dir", clean);
  }
  return args;
}

export function mapAcpStopReason(raw: unknown): AgyStopReason {
  const reason = String(raw ?? "").trim().toLowerCase();
  switch (reason) {
    case "max_tokens":
    case "max-tokens":
      return "max_tokens";
    case "cancelled":
    case "canceled":
    case "aborted":
      return "cancelled";
    case "tool_use":
    case "tool-use":
      return "tool_use";
    case "refusal":
      return "refusal";
    case "error":
      return "error";
    case "end_turn":
    case "end-turn":
    case "stop":
    default:
      return "end_turn";
  }
}

/** 解析 ACP session/prompt 的 usage 字段为统一用量结构（totalTokens 始终为四项之和） */
export function mapAcpUsage(raw: unknown): AgyRunUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined;
  const input = num(raw.inputTokens ?? raw.input_tokens);
  const output = num(raw.outputTokens ?? raw.output_tokens);
  const cacheRead = num(raw.cachedReadTokens ?? raw.cache_read_tokens ?? raw.cacheReadTokens);
  const cacheWrite = num(raw.cachedWriteTokens ?? raw.cache_write_tokens ?? raw.cacheWriteTokens);
  const thought = num(raw.thoughtTokens ?? raw.thought_tokens ?? raw.reasoning_tokens);
  const total = num(raw.totalTokens ?? raw.total_tokens);
  if (
    input === undefined &&
    output === undefined &&
    cacheRead === undefined &&
    cacheWrite === undefined &&
    thought === undefined &&
    total === undefined
  ) {
    return undefined;
  }
  const inputTokens = input ?? 0;
  const outputTokens = output ?? 0;
  const cacheReadTokens = cacheRead ?? 0;
  const cacheWriteTokens = cacheWrite ?? 0;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(thought !== undefined ? { thoughtTokens: thought } : {}),
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens,
  };
}

/** 将终态累加 usage 的 input+cacheRead 按比例缩放为单次真实上下文占用 */
export function scaleAcpUsageToContext(usage: AgyRunUsage, lastContextUsed: number): AgyRunUsage {
  const target = Math.max(0, Math.floor(lastContextUsed));
  const currentInput = usage.inputTokens + usage.cacheReadTokens;
  if (target <= 0 || currentInput <= target) return usage;
  const inputTokens = Math.min(target, Math.round((usage.inputTokens * target) / currentInput));
  const cacheReadTokens = Math.max(0, target - inputTokens);
  return { ...usage, inputTokens, cacheReadTokens,
    totalTokens: inputTokens + usage.outputTokens + cacheReadTokens + usage.cacheWriteTokens };
}

function extractContentText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (isRecord(content)) {
    if (typeof content.text === "string") return content.text;
    if (content.type === "content" || content.content !== undefined) {
      return extractContentText(content.content);
    }
    return undefined;
  }
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    let text: string | undefined;
    if (typeof item === "string") text = item;
    else if (isRecord(item)) {
      if (typeof item.text === "string") text = item.text;
      else if (item.type === "content") text = extractContentText(item.content);
    }
    if (text && text.length > 0) parts.push(text);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

function unpackToolOutput(update: Record<string, unknown>): string | undefined {
  const raw = update.rawOutput !== undefined ? update.rawOutput : update.output;
  if (typeof raw === "string") return raw;
  if (typeof raw === "number" || typeof raw === "boolean") return String(raw);
  if (isRecord(raw)) {
    if (typeof raw.output === "string") {
      const stderr = typeof raw.stderr === "string" ? raw.stderr : "";
      if (stderr.trim().length > 0 && !raw.output.includes(stderr)) {
        return raw.output.length > 0 ? `${raw.output}\n${stderr}` : stderr;
      }
      return raw.output;
    }
    if (typeof raw.text === "string") return raw.text;
    if (typeof raw.stdout === "string") return raw.stdout;
    if (typeof raw.content === "string") return raw.content;
    const embedded = extractContentText(raw.content);
    if (embedded !== undefined) return embedded;
    const contentText = extractContentText(update.content);
    if (contentText !== undefined) return contentText;
    if (Object.keys(raw).length === 0) return undefined;
    try {
      return JSON.stringify(raw);
    } catch {
      return String(raw);
    }
  }
  if (raw !== undefined && raw !== null) {
    const contentText = extractContentText(update.content);
    if (contentText !== undefined) return contentText;
    try {
      return JSON.stringify(raw);
    } catch {
      return String(raw);
    }
  }
  return extractContentText(update.content);
}

function extractToolPathFromLocations(rawLocations: unknown): string | undefined {
  if (!Array.isArray(rawLocations)) return undefined;
  for (const loc of rawLocations) {
    if (typeof loc === "string" && loc) {
      const normalized = normalizeToolPath(loc);
      if (normalized) return normalized;
    }
    if (isRecord(loc)) {
      const candidate = loc.path ?? loc.file ?? loc.filePath ?? loc.uri ?? loc.url;
      if (typeof candidate === "string" && candidate) {
        const normalized = normalizeToolPath(candidate);
        if (normalized) return normalized;
      }
    }
  }
  return undefined;
}

function deriveKindFromName(name: string): string | undefined {
  const lower = name.toLowerCase();
  if (/(read|view_file|outline|code_item)/.test(lower)) return "read";
  if (/(write_to_file|write_file)/.test(lower)) return "write";
  if (/(replace|edit_file|sed_file|notebook_edit)/.test(lower)) return "edit";
  if (/(run_command|command_status|send_command)/.test(lower)) return "execute";
  if (/(grep_search|find_by_name|list_dir)/.test(lower)) return "search";
  if (/(search_web|read_url|browser_)/.test(lower)) return "web";
  return undefined;
}

export interface AcpKnownTool {
  name?: string;
  kind?: string;
  title?: string;
  input?: Record<string, unknown>;
  path?: string;
}

interface MapperToolState {
  id: string;
  stepIndex: number;
  name: string;
  input: Record<string, unknown>;
  kind?: string;
  title?: string;
  path?: string;
  status?: string;
  output?: string;
  error?: string;
  durationMs?: number;
  startedAt: number;
  emitted: boolean;
}

/** 将 ACP session/update 序列翻译为统一的录制事件（可独立单测） */
export class AcpUpdateMapper {
  private readonly tools = new Map<string, MapperToolState>();
  private readonly toolsByStep = new Map<number, MapperToolState>();
  private nextStep = 0;
  private anonymousCounter = 0;
  private lastContextUsed?: number;

  /** 最近一次 usage_update 上报的当前上下文真实占用（单次模型调用） */
  get contextUsed(): number | undefined { return this.lastContextUsed; }

  getTool(toolCallId: string): AcpKnownTool | undefined {
    const state = this.tools.get(toolCallId);
    if (!state) return undefined;
    return {
      ...(state.name ? { name: state.name } : {}),
      ...(state.kind ? { kind: state.kind } : {}),
      ...(state.title ? { title: state.title } : {}),
      input: { ...state.input },
      ...(state.path ? { path: state.path } : {}),
    };
  }

  private getOrCreateTool(update: Record<string, unknown>): MapperToolState {
    const rawId = update.toolCallId ?? update.tool_call_id ?? update.callId ?? update.id;
    let id = typeof rawId === "string" && rawId ? rawId : "";
    let state = id ? this.tools.get(id) : undefined;
    if (!state) {
      if (!id) id = `tool_${this.anonymousCounter++}`;
      state = {
        id,
        stepIndex: this.nextStep++,
        name: "",
        input: {},
        startedAt: Date.now(),
        emitted: false,
      };
      this.tools.set(id, state);
      this.toolsByStep.set(state.stepIndex, state);
    }
    return state;
  }

  private applyFields(state: MapperToolState, update: Record<string, unknown>, isUpdate: boolean): void {
    const name = update.name ?? update.toolName ?? update.tool_name;
    if (typeof name === "string" && name) state.name = name;
    const rawInput = isRecord(update.rawInput)
      ? update.rawInput
      : isRecord(update.args)
        ? update.args
        : isRecord(update.input)
          ? update.input
          : undefined;
    if (rawInput) state.input = { ...rawInput };
    if (!state.name && typeof update.title === "string" && update.title && !isUpdate) {
      state.name = update.title;
    }
    const kind = update.kind;
    if (typeof kind === "string" && kind) state.kind = kind;
    const title = update.title;
    if (typeof title === "string" && title) state.title = title;
    const pathFromLocations = extractToolPathFromLocations(update.locations);
    if (pathFromLocations) {
      state.path = pathFromLocations;
    } else if (rawInput || !state.path) {
      const extracted = extractToolPathFromInput(
        state.input,
        state.name || state.kind || "",
      );
      if (extracted) state.path = normalizeToolPath(extracted);
    }
    if (typeof update.status === "string" && update.status) state.status = update.status.toLowerCase();
    const unpackedOutput = unpackToolOutput(update);
    if (unpackedOutput !== undefined) state.output = unpackedOutput;
    const errorValue = update.error ?? (isRecord(update.rawOutput) ? update.rawOutput.error : undefined);
    if (typeof errorValue === "string" && errorValue) state.error = errorValue;
    const duration =
      typeof update.durationMs === "number" && Number.isFinite(update.durationMs)
        ? update.durationMs
        : typeof update.duration_seconds === "number" && Number.isFinite(update.duration_seconds)
          ? update.duration_seconds * 1000
          : undefined;
    if (duration !== undefined) state.durationMs = duration;
    if (!state.kind) state.kind = deriveKindFromName(state.name);
  }

  private isTerminalStatus(status: string | undefined): boolean {
    return (
      status === "completed" ||
      status === "failed" ||
      status === "error" ||
      status === "cancelled" ||
      status === "canceled"
    );
  }

  private makeToolDone(state: MapperToolState): AgyRunEvent {
    state.emitted = true;
    const status = state.status ?? "completed";
    const isError =
      status === "failed" ||
      status === "error" ||
      status === "cancelled" ||
      status === "canceled" ||
      Boolean(state.error);
    const output = state.output;
    return {
      type: "tool_done",
      stepIndex: state.stepIndex,
      tool: state.name || "tool",
      input: { ...state.input },
      ...(output !== undefined ? { output } : {}),
      ...(state.error ? { error: state.error } : {}),
      isError,
      ...(state.kind ? { kind: state.kind } : {}),
      ...(state.title ? { title: state.title } : {}),
      ...(state.path ? { path: state.path } : {}),
      ...(state.durationMs !== undefined ? { durationMs: state.durationMs } : {}),
      toolCallId: state.id,
    };
  }

  /** 处理一条 session/update 并返回需要发射给录制器的事件 */
  handleUpdate(update: unknown): AgyRunEvent[] {
    if (!isRecord(update)) return [];
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    if (kind === "usage_update") {
      const used = update.used;
      if (typeof used === "number" && Number.isFinite(used) && used > 0) {
        this.lastContextUsed = Math.floor(used);
      }
      return [];
    }
    if (kind === "agent_thought_chunk") {
      const content = update.content;
      const text =
        typeof content === "string"
          ? content
          : isRecord(content) && typeof content.text === "string"
            ? content.text
            : "";
      return text ? [{ type: "thinking_delta", text }] : [];
    }
    if (kind === "agent_message_chunk") {
      const content = update.content;
      const text =
        typeof content === "string"
          ? content
          : isRecord(content) && typeof content.text === "string"
            ? content.text
            : "";
      return text ? [{ type: "text_delta", text }] : [];
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const state = this.getOrCreateTool(update);
      this.applyFields(state, update, kind === "tool_call_update");
      if (this.isTerminalStatus(state.status) && !state.emitted) {
        return [this.makeToolDone(state)];
      }
      return [];
    }
    return [];
  }

  /** prompt 结束时将尚未收到终态的已公告工具补齐为 tool_done，避免丢失工具卡片 */
  flushPending(): AgyRunEvent[] {
    const events: AgyRunEvent[] = [];
    for (const state of this.toolsByStep.values()) {
      if (state.emitted) continue;
      if (!state.status) state.status = "completed";
      events.push(this.makeToolDone(state));
    }
    return events;
  }
}

// 类型占位，避免未使用类型导入告警
export type __AcpProtocolEffort = AgyEffort;

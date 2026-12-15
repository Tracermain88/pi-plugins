/**
 * Antigravity CLI stream-json NDJSON 解析器：
 * - 解析 init / step_update / result 并输出统一录制事件；
 * - usage 按 step_index 去重记录单步用量作为兜底，result.usage 为权威整轮汇总；
 * - 统一 totalTokens = input + output + cacheRead + cacheWrite。
 */

import { normalizeToolPath, extractToolPathFromInput } from "./path-utils";
import type { AgyRunEvent, AgyRunUsage } from "./run-recorder";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringifyToolOutput(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (isRecord(value)) {
    if (typeof value.output === "string") {
      const stderr = typeof value.stderr === "string" ? value.stderr : "";
      if (stderr.trim().length > 0 && !value.output.includes(stderr)) {
        return value.output.length > 0 ? `${value.output}\n${stderr}` : stderr;
      }
      return value.output;
    }
    if (typeof value.text === "string") return value.text;
    if (typeof value.stdout === "string") return value.stdout;
    if (typeof value.content === "string") return value.content;
    if (Object.keys(value).length === 0) return undefined;
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function deriveKind(toolName: string): string | undefined {
  const lower = toolName.toLowerCase();
  if (/(read_file|view_file|view_file_outline|view_code_item)/.test(lower)) return "read";
  if (/(write_to_file|write_file)/.test(lower)) return "write";
  if (/(replace_file_content|multi_replace_file_content|edit_file|sed_file|notebook_edit)/.test(lower)) {
    return "edit";
  }
  if (/(run_command|send_command_input|command_status)/.test(lower)) return "execute";
  if (/(grep_search|find_by_name|list_dir)/.test(lower)) return "search";
  if (/(search_web|read_url_content|open_browser_url|browser_)/.test(lower)) return "web";
  return undefined;
}

function normalizeUsageTotal(usage: AgyRunUsage): AgyRunUsage {
  return {
    ...usage,
    totalTokens:
      usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
  };
}

export type CliNdjsonEvent = Record<string, unknown>;

export interface CliNdjsonParserOptions {
  onRawEvent?: (raw: unknown) => void;
}

/** 解析 CLI stream-json usage 字段（totalTokens 始终等于四项之和） */
export function parseCliUsage(raw: unknown): AgyRunUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const num = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : undefined;
  const input = num(raw.input_tokens ?? raw.inputTokens);
  const output = num(raw.output_tokens ?? raw.outputTokens);
  const cacheRead = num(raw.cache_read_tokens ?? raw.cachedReadTokens ?? raw.cacheReadTokens);
  const cacheWrite = num(raw.cache_write_tokens ?? raw.cachedWriteTokens ?? raw.cacheWriteTokens);
  const thought = num(raw.thinking_tokens ?? raw.thought_tokens ?? raw.thoughtTokens);
  const total = num(raw.total_tokens ?? raw.totalTokens);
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
  const usage: AgyRunUsage = {
    inputTokens: input ?? 0,
    outputTokens: output ?? 0,
    cacheReadTokens: cacheRead ?? 0,
    cacheWriteTokens: cacheWrite ?? 0,
    ...(thought !== undefined ? { thoughtTokens: thought } : {}),
  };
  return normalizeUsageTotal(usage);
}

/**
 * NDJSON 事件解析器：逐行消费 agy stream-json 并产出统一录制事件。
 * 可脱离子进程独立单测。
 */
export class CliNdjsonParser {
  private readonly emit: (event: AgyRunEvent) => void;
  private readonly onRawEvent?: (raw: unknown) => void;
  private readonly pendingTools = new Map<number, { name?: string; input: Record<string, unknown> }>();
  private readonly stepUsages = new Map<string, AgyRunUsage>();
  private lastStepUsage: AgyRunUsage | undefined;
  private anonymousStep = 0;
  private anonymousUsageStep = 0;
  private streamedText = "";
  private sawTerminal = false;
  private sawAny = false;
  private conversationId: string | undefined;
  private lastConversationEmitted: string | undefined;
  private resultUsage: AgyRunUsage | undefined;

  constructor(emit: (event: AgyRunEvent) => void, options: CliNdjsonParserOptions = {}) {
    this.emit = emit;
    this.onRawEvent = options.onRawEvent;
  }

  get terminalEmitted(): boolean {
    return this.sawTerminal;
  }

  get hasAnyEvent(): boolean {
    return this.sawAny;
  }

  get streamedTextValue(): string {
    return this.streamedText;
  }

  get conversationIdValue(): string | undefined {
    return this.conversationId;
  }

  /** 整轮汇总用量：result.usage 权威优先；缺失时回退累加去重后的各步单步 usage */
  get usageValue(): AgyRunUsage | undefined {
    return this.aggregateUsage();
  }

  private computeStepUsageSum(): AgyRunUsage | undefined {
    if (this.stepUsages.size === 0) return undefined;
    let input = 0;
    let output = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let thought = 0;
    let hasThought = false;
    for (const usage of this.stepUsages.values()) {
      input += usage.inputTokens;
      output += usage.outputTokens;
      cacheRead += usage.cacheReadTokens;
      cacheWrite += usage.cacheWriteTokens;
      if (usage.thoughtTokens !== undefined) {
        thought += usage.thoughtTokens;
        hasThought = true;
      }
    }
    return normalizeUsageTotal({
      inputTokens: input,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      ...(hasThought ? { thoughtTokens: thought } : {}),
    });
  }

  private aggregateUsage(): AgyRunUsage | undefined {
    const sum = this.computeStepUsageSum();
    if (!this.resultUsage) return sum;
    const base = this.resultUsage;
    if (this.stepUsages.size >= 2 && this.lastStepUsage) {
      const last = this.lastStepUsage;
      // input/cacheRead 取末步单次真实上下文占用，output 保留整轮累计值，避免多工具累加虚高
      return normalizeUsageTotal({
        inputTokens: last.inputTokens,
        outputTokens: base.outputTokens > 0 ? base.outputTokens : (sum?.outputTokens ?? 0),
        cacheReadTokens: last.cacheReadTokens,
        cacheWriteTokens: base.cacheWriteTokens,
        ...(base.thoughtTokens !== undefined ? { thoughtTokens: base.thoughtTokens } : {}),
      });
    }
    return base;
  }

  feedLine(line: string): void {
    if (this.sawTerminal) return;
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith("{")) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    try {
      this.onRawEvent?.(parsed);
    } catch (err) {
      void err;
    }
    this.feedObject(parsed);
  }

  feedObject(raw: unknown): void {
    if (this.sawTerminal || !isRecord(raw)) return;
    this.sawAny = true;
    const eventName = typeof raw.event === "string" ? raw.event : "";
    if (eventName === "init") {
      const init = isRecord(raw.init) ? raw.init : {};
      const conv =
        raw.conversation_id ?? raw.conversationId ?? init.conversation_id ?? init.conversationId;
      this.emitConversation(conv);
      return;
    }
    if (eventName === "step_update") {
      const step = isRecord(raw.step_update)
        ? raw.step_update
        : isRecord(raw.stepUpdate)
          ? raw.stepUpdate
          : raw;
      this.processStepUpdate(step);
      return;
    }
    if (eventName === "result") {
      const result = isRecord(raw.result) ? raw.result : raw;
      this.processResult(result);
    }
  }

  private emitConversation(value: unknown): void {
    if (typeof value !== "string" || !value) return;
    this.conversationId = value;
    if (this.lastConversationEmitted === value) return;
    this.lastConversationEmitted = value;
    this.emit({ type: "conversation", conversationId: value });
  }

  private recordStepUsage(key: string, raw: unknown): void {
    const usage = parseCliUsage(raw);
    if (!usage) return;
    // 同一 step_index 多次更新仅保留最后一次单步 usage，绝不重复叠加
    this.stepUsages.set(key, usage);
    this.lastStepUsage = usage;
    this.emit({ type: "usage", usage });
  }

  private processStepUpdate(step: Record<string, unknown>): void {
    this.emitConversation(step.conversation_id ?? step.conversationId);
    const rawStepIndex = step.step_index ?? step.stepIndex;
    const explicitStepIndex =
      typeof rawStepIndex === "number" && Number.isFinite(rawStepIndex)
        ? Math.max(0, Math.floor(rawStepIndex))
        : undefined;
    if (step.usage !== undefined) {
      const key =
        explicitStepIndex !== undefined
          ? `s:${explicitStepIndex}`
          : `a:${this.anonymousUsageStep++}`;
      this.recordStepUsage(key, step.usage);
    }

    const stepType = typeof step.step_type === "string" ? step.step_type.toLowerCase() : "";
    const thinkingDelta =
      typeof step.thinking_delta === "string"
        ? step.thinking_delta
        : typeof step.thought_delta === "string"
          ? step.thought_delta
          : "";
    if (thinkingDelta.length > 0) {
      this.emit({ type: "thinking_delta", text: thinkingDelta });
    }
    if (typeof step.text_delta === "string" && step.text_delta.length > 0) {
      this.streamedText += step.text_delta;
      this.emit({ type: "text_delta", text: step.text_delta });
    }

    const toolInfo = isRecord(step.tool_info)
      ? step.tool_info
      : isRecord(step.toolInfo)
        ? step.toolInfo
        : undefined;
    const rawToolName = toolInfo?.name ?? step.tool_name ?? step.toolName;
    const toolName = typeof rawToolName === "string" ? rawToolName : undefined;
    if (stepType !== "tool" && !toolInfo && !toolName) return;

    let stepIndex = explicitStepIndex;
    if (stepIndex === undefined) {
      // 缺少 step_index 时按同名未完成工具或匿名序号归并 ACTIVE/DONE
      const foundByName = Array.from(this.pendingTools.entries()).find(
        ([, pending]) => toolName && pending.name === toolName,
      );
      stepIndex = foundByName ? foundByName[0] : this.anonymousStep++;
    }

    const pending = this.pendingTools.get(stepIndex);
    const rawInput =
      toolInfo?.parameters ??
      toolInfo?.input ??
      step.parameters ??
      step.input ??
      pending?.input ??
      {};
    const input: Record<string, unknown> = isRecord(rawInput) ? { ...rawInput } : {};
    const resolvedName = toolName ?? pending?.name ?? "tool";
    this.pendingTools.set(stepIndex, { name: resolvedName, input });

    const state = typeof step.state === "string" ? step.state.toUpperCase() : "";
    const outputValue = toolInfo?.output ?? step.output;
    const errorValue = toolInfo?.error ?? step.error;
    const hasOutcome =
      state === "DONE" ||
      (state !== "ACTIVE" && (outputValue !== undefined || errorValue !== undefined));
    if (!hasOutcome) return;

    const output = stringifyToolOutput(outputValue);
    const error = stringifyToolOutput(errorValue);
    const isError = Boolean(error);
    const durationRaw = step.duration_seconds ?? step.durationSeconds ?? step.duration;
    const durationMs =
      typeof durationRaw === "number" && Number.isFinite(durationRaw)
        ? Math.max(0, Math.round(durationRaw * 1000))
        : undefined;
    const explicitKind = typeof toolInfo?.kind === "string" ? toolInfo.kind : undefined;
    const kind = explicitKind ?? deriveKind(resolvedName);
    const explicitPathRaw =
      typeof toolInfo?.path === "string" && toolInfo.path
        ? toolInfo.path
        : extractToolPathFromInput(input, resolvedName || kind || "");
    const path = explicitPathRaw ? normalizeToolPath(explicitPathRaw) : undefined;
    const explicitTitle =
      typeof toolInfo?.title === "string" && toolInfo.title ? toolInfo.title : undefined;

    this.pendingTools.delete(stepIndex);
    this.emit({
      type: "tool_done",
      stepIndex,
      tool: resolvedName,
      input,
      ...(output !== undefined ? { output } : {}),
      ...(error !== undefined ? { error } : {}),
      isError,
      ...(kind ? { kind } : {}),
      ...(explicitTitle ? { title: explicitTitle } : {}),
      ...(path ? { path } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
    });
  }

  private flushPendingTools(): void {
    const entries = Array.from(this.pendingTools.entries()).sort((a, b) => a[0] - b[0]);
    this.pendingTools.clear();
    for (const [stepIndex, pending] of entries) {
      const toolName = pending.name ?? "tool";
      const path = extractToolPathFromInput(pending.input, toolName);
      this.emit({
        type: "tool_done",
        stepIndex,
        tool: toolName,
        input: { ...pending.input },
        isError: false,
        kind: deriveKind(toolName) ?? undefined,
        ...(path ? { path } : {}),
      });
    }
  }

  private processResult(result: Record<string, unknown>): void {
    this.emitConversation(result.conversation_id ?? result.conversationId);
    if (result.usage !== undefined) {
      const parsed = parseCliUsage(result.usage);
      if (parsed) this.resultUsage = parsed;
    }
    const authoritativeUsage = this.aggregateUsage();
    if (authoritativeUsage) {
      this.emit({ type: "usage", usage: authoritativeUsage });
    }
    this.flushPendingTools();

    const status = typeof result.status === "string" ? result.status.toUpperCase() : "SUCCESS";
    const errorText = typeof result.error === "string" ? result.error : "";
    const responseText =
      typeof result.response === "string"
        ? result.response
        : typeof result.text === "string"
          ? result.text
          : "";

    if (status === "ERROR" || errorText) {
      this.sawTerminal = true;
      this.emit({
        type: "error",
        message: errorText || responseText || "Antigravity CLI 返回执行错误",
        code: "CLI_RESULT_ERROR",
        fatal: true,
      });
      return;
    }

    // result.response 兜底文本：仅在尚未流式输出或为流式文本的完整前缀扩展时补齐，避免重复输出
    if (responseText.length > 0) {
      if (this.streamedText.length === 0) {
        this.streamedText = responseText;
        this.emit({ type: "text_delta", text: responseText });
      } else if (
        responseText.startsWith(this.streamedText) &&
        responseText.length > this.streamedText.length
      ) {
        const remainder = responseText.slice(this.streamedText.length);
        this.streamedText = responseText;
        this.emit({ type: "text_delta", text: remainder });
      }
    }

    const stopReason = status.includes("MAX") && status.includes("TOKEN") ? "max_tokens" : "end_turn";
    this.sawTerminal = true;
    this.emit({
      type: "done",
      stopReason,
      ...(this.conversationId ? { conversationId: this.conversationId } : {}),
      ...(authoritativeUsage ? { usage: authoritativeUsage } : {}),
    });
  }
}

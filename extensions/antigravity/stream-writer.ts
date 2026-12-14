/**
 * Pi AssistantMessageEventStream 分段写入器与录制事件消费：
 * - toolUse 中间分段 usage 严格置零；
 * - 仅终态 done（stop/length）上报整轮汇总 usage，杜绝 Pi 求和双倍累计。
 */

import type {
  AssistantMessage,
  AssistantMessageEventStream,
  Model,
  SimpleStreamOptions,
  StopReason,
  ToolCall,
  Usage,
} from "@earendil-works/pi-ai";
import {
  AgyAttemptError,
  applyRunUsage,
  buildToolArguments,
  createAbortError,
  emptyUsage,
  isAbortError,
  mapAgyStopReasonToPi,
  type AgyApi,
  type AntigravityRuntime,
} from "./provider-runtime";
import type { AgyRunRecorder, AgyRunUsage, AgyToolDoneEvent } from "./run-recorder";

/** 负责把解码后的内容增量按 Pi 契约写入 AssistantMessageEventStream */
export class SegmentWriter {
  readonly output: AssistantMessage;
  private readonly stream: AssistantMessageEventStream;
  private readonly model: Model<AgyApi>;
  private started = false;
  ended = false;
  private openBlock: { type: "thinking" | "text"; index: number } | null = null;

  constructor(stream: AssistantMessageEventStream, model: Model<AgyApi>) {
    this.stream = stream;
    this.model = model;
    this.output = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: emptyUsage(),
      stopReason: "pending",
      timestamp: Date.now(),
    };
  }

  get hasStarted(): boolean {
    return this.started;
  }

  get hasContent(): boolean {
    return this.output.content.length > 0;
  }

  private ensureStarted(): void {
    if (this.started) return;
    this.started = true;
    this.stream.push({ type: "start", partial: this.output });
  }

  private closeOpenBlock(): void {
    if (!this.openBlock) return;
    const block = this.output.content[this.openBlock.index];
    if (block) {
      if (block.type === "text") {
        this.stream.push({
          type: "text_end",
          contentIndex: this.openBlock.index,
          content: block.text,
          partial: this.output,
        });
      } else if (block.type === "thinking") {
        this.stream.push({
          type: "thinking_end",
          contentIndex: this.openBlock.index,
          content: block.thinking,
          partial: this.output,
        });
      }
    }
    this.openBlock = null;
  }

  appendThinking(delta: string): void {
    if (!delta || this.ended) return;
    this.ensureStarted();
    if (!this.openBlock || this.openBlock.type !== "thinking") {
      this.closeOpenBlock();
      this.output.content.push({ type: "thinking", thinking: "" });
      const index = this.output.content.length - 1;
      this.openBlock = { type: "thinking", index };
      this.stream.push({ type: "thinking_start", contentIndex: index, partial: this.output });
    }
    const block = this.output.content[this.openBlock.index];
    if (block && block.type === "thinking") {
      block.thinking += delta;
      this.stream.push({
        type: "thinking_delta",
        contentIndex: this.openBlock.index,
        delta,
        partial: this.output,
      });
    }
  }

  appendText(delta: string): void {
    if (!delta || this.ended) return;
    this.ensureStarted();
    if (!this.openBlock || this.openBlock.type !== "text") {
      this.closeOpenBlock();
      this.output.content.push({ type: "text", text: "" });
      const index = this.output.content.length - 1;
      this.openBlock = { type: "text", index };
      this.stream.push({ type: "text_start", contentIndex: index, partial: this.output });
    }
    const block = this.output.content[this.openBlock.index];
    if (block && block.type === "text") {
      block.text += delta;
      this.stream.push({
        type: "text_delta",
        contentIndex: this.openBlock.index,
        delta,
        partial: this.output,
      });
    }
  }

  emitToolCall(runId: string, event: AgyToolDoneEvent): { toolCallId: string } {
    if (this.ended) return { toolCallId: `agy_${runId}_${event.stepIndex}` };
    this.closeOpenBlock();
    this.ensureStarted();
    const toolCallId = `agy_${runId}_${event.stepIndex}`;
    const args = buildToolArguments(runId, event);
    const block: ToolCall = {
      type: "toolCall",
      id: toolCallId,
      name: "agy_tool",
      arguments: {},
    };
    this.output.content.push(block);
    const index = this.output.content.length - 1;
    this.stream.push({ type: "toolcall_start", contentIndex: index, partial: this.output });
    const delta = JSON.stringify(args);
    block.arguments = args as ToolCall["arguments"];
    this.stream.push({ type: "toolcall_delta", contentIndex: index, delta, partial: this.output });
    this.stream.push({
      type: "toolcall_end",
      contentIndex: index,
      toolCall: block,
      partial: this.output,
    });
    return { toolCallId };
  }

  finishDone(
    reason: Extract<StopReason, "stop" | "length" | "toolUse">,
    usage: AgyRunUsage | undefined,
  ): void {
    if (this.ended) return;
    this.closeOpenBlock();
    if (reason === "toolUse") {
      // 中间工具回放分段用量统一置零，避免 Pi 按消息累加时双倍重复
      const zero = emptyUsage();
      this.output.usage = zero as Usage;
    } else {
      applyRunUsage(this.output.usage, usage, this.model);
    }
    this.output.stopReason = reason;
    this.ensureStarted();
    this.ended = true;
    this.stream.push({ type: "done", reason, message: this.output });
    this.stream.end(this.output);
  }

  finishError(
    reason: Extract<StopReason, "aborted" | "error">,
    message: string,
    usage?: AgyRunUsage,
  ): void {
    if (this.ended) return;
    this.closeOpenBlock();
    if (usage) applyRunUsage(this.output.usage, usage, this.model);
    this.output.stopReason = reason;
    this.output.errorMessage = message;
    this.ended = true;
    this.stream.push({ type: "error", reason, error: this.output });
    this.stream.end(this.output);
  }
}

export interface ConsumeOutcome {
  kind: "toolUse" | "done";
  usage?: AgyRunUsage;
  conversationId?: string;
  stopReason?: string;
}

export async function consumeRecorderSegment(
  recorder: AgyRunRecorder,
  writer: SegmentWriter,
  runtime: AntigravityRuntime,
  runId: string,
  options?: SimpleStreamOptions,
): Promise<ConsumeOutcome> {
  let latestUsage: AgyRunUsage | undefined;
  let conversationId: string | undefined;
  let sawContent = false;

  for (;;) {
    let event;
    try {
      event = await recorder.nextEvent(options?.signal);
    } catch (err) {
      if (options?.signal?.aborted || isAbortError(err)) {
        throw createAbortError();
      }
      throw err;
    }
    if (event === null) {
      if (options?.signal?.aborted) throw createAbortError();
      throw new AgyAttemptError(
        "Antigravity 事件流意外中断（未收到终态事件）",
        "STREAM_END",
        sawContent || writer.hasContent,
      );
    }
    switch (event.type) {
      case "conversation":
        conversationId = event.conversationId;
        break;
      case "usage":
        latestUsage = event.usage;
        break;
      case "thinking_delta":
        if (event.text) {
          writer.appendThinking(event.text);
          sawContent = true;
        }
        break;
      case "text_delta":
        if (event.text) {
          writer.appendText(event.text);
          sawContent = true;
        }
        break;
      case "tool_done": {
        const first = writer.emitToolCall(runId, event);
        runtime.replayStore.bindToolCall(first.toolCallId, runId, event.stepIndex);
        sawContent = true;
        let next = recorder.shiftIfToolDone();
        while (next) {
          const merged = writer.emitToolCall(runId, next);
          runtime.replayStore.bindToolCall(merged.toolCallId, runId, next.stepIndex);
          next = recorder.shiftIfToolDone();
        }
        writer.finishDone("toolUse", latestUsage);
        return { kind: "toolUse", conversationId };
      }
      case "done": {
        if (event.usage) latestUsage = event.usage;
        if (event.conversationId) conversationId = event.conversationId;
        if (event.text && !sawContent) {
          writer.appendText(event.text);
          sawContent = true;
        }
        const piReason = mapAgyStopReasonToPi(event.stopReason);
        if (piReason === "error" || piReason === "toolUse") {
          throw new AgyAttemptError(
            `Antigravity 以 ${event.stopReason} 结束`,
            event.stopReason,
            sawContent || writer.hasContent,
          );
        }
        writer.finishDone(piReason, latestUsage);
        return {
          kind: "done",
          usage: latestUsage,
          conversationId,
          stopReason: event.stopReason,
        };
      }
      case "error": {
        throw new AgyAttemptError(
          event.message || "Antigravity 调用失败",
          event.code,
          sawContent || writer.hasContent,
        );
      }
    }
  }
}

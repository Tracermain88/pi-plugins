/**
 * Antigravity 提示词构建器：
 * - 提取最新用户文本与多模态图片（暂存 <dataDir>/media，24h TTL 清理）
 * - 实现无感跨厂商上下文交接（首次交接摘要 / 中插增量 / 连续对话零冗余）
 * - 通过 8:2 掐头去尾截断严格控制在 140,000 UTF-8 字节预算内
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import type { AgySessionBinding, AgyTransportMode } from "./types";

export const MEDIA_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_HANDOFF_BYTES = 140_000;
export const TRUNCATE_MARKER = "\n...[truncated]...\n";

export interface ExtractedImage {
  data: string;
  mimeType: string;
}

export interface ExtractedUserInput {
  text: string;
  images: ExtractedImage[];
}

export interface StagedImage {
  path: string;
  mimeType: string;
}

export type PromptMode = "direct" | "handoff" | "incremental";

export interface BuiltAgyPrompt {
  mode: PromptMode;
  turnId: string;
  /** ACP 使用：交接/增量上下文 + 本轮用户输入（不附文件路径） */
  acpText: string;
  /** CLI 使用：在 acpText 基础上附注落盘图片路径 */
  cliText: string;
  /** 兼容别名，等同 acpText */
  text: string;
  userText: string;
  images: ExtractedImage[];
  stagedImages: StagedImage[];
  mediaDir: string;
  nonSystemCount: number;
  historyCount: number;
  bindingLastSynced: number | null;
  /** 非 handoff 模式下的完整交接兜底文本（用于 session/resume 失败回退 session/new） */
  fallbackHandoffPrompt?: string;
}

export interface BuildPromptOptions {
  messages: readonly Message[];
  binding?: AgySessionBinding | null;
  dataDir: string;
  transport: AgyTransportMode;
  now?: number;
  turnId?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 清理超过 TTL（默认 24 小时）的过期临时图片，返回删除数量 */
export function cleanupStaleMedia(
  mediaDir: string,
  maxAgeMs: number = MEDIA_TTL_MS,
  now: number = Date.now(),
): number {
  let removed = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(mediaDir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") void err;
    return 0;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fullPath = path.join(mediaDir, entry.name);
    try {
      const stat = fs.statSync(fullPath);
      if (now - stat.mtimeMs > maxAgeMs) {
        fs.unlinkSync(fullPath);
        removed++;
      }
    } catch (err) {
      // 文件可能被并发删除或占用，忽略单个文件清理失败
      void err;
    }
  }
  return removed;
}

/** 根据 MIME 推断临时图片扩展名 */
export function extensionForMimeType(mimeType: string): string {
  const normalized = (mimeType || "").toLowerCase().split(";")[0].trim();
  switch (normalized) {
    case "image/png":
      return "png";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/bmp":
    case "image/x-ms-bmp":
      return "bmp";
    case "image/svg+xml":
      return "svg";
    default:
      return normalized.startsWith("image/") ? normalized.slice(6).replace(/[^a-z0-9]/g, "") || "png" : "bin";
  }
}

/** 将 base64 图片落盘到 <dataDir>/media/<turnId>_<idx>.<ext>，并顺手清理过期图片 */
export function stageImages(
  dataDir: string,
  turnId: string,
  images: readonly ExtractedImage[],
  now: number = Date.now(),
): { mediaDir: string; staged: StagedImage[] } {
  const mediaDir = path.join(dataDir, "media");
  const staged: StagedImage[] = [];
  fs.mkdirSync(mediaDir, { recursive: true });
  cleanupStaleMedia(mediaDir, MEDIA_TTL_MS, now);
  const safeTurn = (turnId || "turn").replace(/[^A-Za-z0-9._-]/g, "_") || "turn";
  for (let i = 0; i < images.length; i++) {
    const image = images[i];
    const ext = extensionForMimeType(image.mimeType);
    const filePath = path.join(mediaDir, `${safeTurn}_${i}.${ext}`);
    try {
      fs.writeFileSync(filePath, Buffer.from(image.data ?? "", "base64"));
      staged.push({ path: filePath, mimeType: image.mimeType || "image/png" });
    } catch (err) {
      // 单张图片落盘失败不应阻断主流程（ACP 仍使用 inline base64）
      void err;
    }
  }
  return { mediaDir, staged };
}

/** 从最新一条用户消息中提取文本与图片（兼容字符串与内容块数组） */
export function extractLatestUserInput(messages: readonly Message[]): ExtractedUserInput {
  let latestUser: Message | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      latestUser = messages[i];
      break;
    }
  }
  if (!latestUser) return { text: "", images: [] };
  const content = (latestUser as { content?: unknown }).content;
  if (typeof content === "string") {
    return { text: content, images: [] };
  }
  const texts: string[] = [];
  const images: ExtractedImage[] = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === "text" && typeof block.text === "string") {
        texts.push(block.text);
      } else if (
        block.type === "image" &&
        typeof block.data === "string" &&
        block.data.length > 0
      ) {
        images.push({
          data: block.data,
          mimeType: typeof block.mimeType === "string" && block.mimeType ? block.mimeType : "image/png",
        });
      }
    }
  }
  return { text: texts.join("\n"), images };
}

function extractTextAndImageCount(content: unknown): { text: string; imageCount: number } {
  if (typeof content === "string") return { text: content, imageCount: 0 };
  if (!Array.isArray(content)) return { text: "", imageCount: 0 };
  const parts: string[] = [];
  let imageCount = 0;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "image") {
      imageCount++;
    }
  }
  return { text: parts.join("\n"), imageCount };
}

function compactJson(value: unknown): string {
  try {
    const text = JSON.stringify(value ?? {});
    return text === undefined ? "{}" : text;
  } catch {
    return "{}";
  }
}

/** 将一段历史消息格式化为紧凑摘要行（用户提问、助手回复、工具调用与结果） */
export function formatMessagesForSummary(messages: readonly Message[]): string[] {
  const lines: string[] = [];
  for (const raw of messages) {
    const message = raw as unknown as {
      role?: string;
      content?: unknown;
      toolName?: string;
      isError?: boolean;
    };
    const role = String(message.role ?? "");
    if (role === "system") continue;
    if (role === "user") {
      const { text, imageCount } = extractTextAndImageCount(message.content);
      const trimmed = text.trim();
      const suffix = imageCount > 0 ? `${trimmed ? "\n" : ""}[附带 ${imageCount} 张图片]` : "";
      if (trimmed || suffix) {
        lines.push(`用户: ${trimmed}${suffix}`);
      }
      continue;
    }
    if (role === "assistant") {
      if (typeof message.content === "string") {
        if (message.content.trim()) lines.push(`助手: ${message.content.trim()}`);
        continue;
      }
      if (!Array.isArray(message.content)) continue;
      const textParts: string[] = [];
      const toolLines: string[] = [];
      for (const block of message.content) {
        if (!isRecord(block)) continue;
        if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
          textParts.push(block.text.trim());
        } else if (block.type === "toolCall") {
          const name = typeof block.name === "string" ? block.name : "tool";
          toolLines.push(`工具调用: ${name}(${compactJson(block.arguments)})`);
        }
        // 思考块不进入交接摘要以节省预算
      }
      if (textParts.length > 0) lines.push(`助手: ${textParts.join("\n")}`);
      lines.push(...toolLines);
      continue;
    }
    if (role === "toolResult") {
      const { text, imageCount } = extractTextAndImageCount(message.content);
      const toolName = typeof message.toolName === "string" && message.toolName ? message.toolName : "tool";
      const status = message.isError ? "（失败）" : "";
      const imageNote = imageCount > 0 ? `[附带 ${imageCount} 张图片]` : "";
      const body = `${text.trim()}${imageNote ? `${text.trim() ? "\n" : ""}${imageNote}` : ""}`;
      lines.push(`工具结果(${toolName}${status}): ${body}`);
      continue;
    }
    // 其他自定义角色仅保留简短文本
    const { text } = extractTextAndImageCount(message.content);
    if (text.trim()) lines.push(`${role || "消息"}: ${text.trim()}`);
  }
  return lines;
}

/**
 * 8:2 掐头去尾 UTF-8 字节安全截断：
 * 保留前 80% 头部与后 20% 尾部，中间插入 ASCII 截断标记，最终字节数严格 ≤ maxBytes。
 */
export function truncateUtf8HeadTail(
  text: string,
  maxBytes: number = MAX_HANDOFF_BYTES,
  marker: string = TRUNCATE_MARKER,
): string {
  if (maxBytes <= 0) return "";
  const source = text ?? "";
  if (Buffer.byteLength(source, "utf8") <= maxBytes) return source;

  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (markerBytes >= maxBytes) {
    // 预算小于标记本身时仅保留头部可容纳的完整字符
    let prefix = "";
    let used = 0;
    for (const ch of source) {
      const size = Buffer.byteLength(ch, "utf8");
      if (used + size > maxBytes) break;
      prefix += ch;
      used += size;
    }
    return prefix;
  }

  const available = maxBytes - markerBytes;
  const headBudget = Math.floor(available * 0.8);
  const tailBudget = available - headBudget;

  let head = "";
  let headBytes = 0;
  for (const ch of source) {
    const size = Buffer.byteLength(ch, "utf8");
    if (headBytes + size > headBudget) break;
    head += ch;
    headBytes += size;
  }

  let tail = "";
  let tailBytes = 0;
  let i = source.length;
  while (i > 0) {
    const code = source.charCodeAt(i - 1);
    let start = i - 1;
    // 若末尾是低位代理项且前面存在高位代理项，整体作为一个字符处理
    if (code >= 0xdc00 && code <= 0xdfff && i >= 2) {
      const high = source.charCodeAt(i - 2);
      if (high >= 0xd800 && high <= 0xdbff) start = i - 2;
    }
    const ch = source.slice(start, i);
    const size = Buffer.byteLength(ch, "utf8");
    if (tailBytes + size > tailBudget) break;
    tail = ch + tail;
    tailBytes += size;
    i = start;
  }

  const result = `${head}${marker}${tail}`;
  // 极端情况下标记字符与预算边界误差兜底
  return Buffer.byteLength(result, "utf8") <= maxBytes ? result : head;
}

function buildContextBlock(kind: "handoff" | "incremental", messages: readonly Message[]): string {
  const lines = formatMessagesForSummary(messages);
  const header =
    kind === "handoff"
      ? [
          "[Context handoff from earlier turns]",
          "以下是本会话此前由其他模型处理的对话摘要，请在当前会话中无缝承接上下文：",
        ]
      : [
          "[Updates handled by another model since last turn]",
          "以下是自上次 Antigravity 回复后由其他模型处理的新增对话：",
        ];
  return [...header, ...lines].join("\n");
}

function buildCliImageNote(staged: readonly StagedImage[]): string {
  if (staged.length === 0) return "";
  const paths = staged.map((item, idx) => `- 图片 ${idx + 1}: ${item.path}（${item.mimeType}）`).join("\n");
  return `\n\n[用户附加图片已保存到以下路径，请使用文件读取工具查看：\n${paths}\n]`;
}

/**
 * 构建一次 agy 回合的完整提示词。
 *
 * 跨厂商上下文交接水位语义：
 * - 首次绑定且已有历史 → [Context handoff from earlier turns] 摘要
 * - 已绑定但中插其他模型产生新历史（historyCount > lastSyncedMsgCount）
 *   → 仅打包增量轮次 [Updates handled by another model since last turn]
 * - 连续 Antigravity 对话 → 仅传本轮最新用户输入（零冗余）
 */
export function buildAgyPrompt(options: BuildPromptOptions): BuiltAgyPrompt {
  const now = options.now ?? Date.now();
  const turnId = options.turnId ?? `t_${now.toString(36)}_${crypto.randomBytes(3).toString("hex")}`;
  const messages = options.messages ?? [];
  const nonSystem = messages.filter((message) => message.role !== "system");
  let latestUserIndex = -1;
  for (let i = nonSystem.length - 1; i >= 0; i--) {
    if (nonSystem[i]?.role === "user") {
      latestUserIndex = i;
      break;
    }
  }
  const historyMessages =
    latestUserIndex >= 0 ? nonSystem.slice(0, latestUserIndex) : nonSystem;
  const nonSystemCount = nonSystem.length;
  const historyCount = historyMessages.length;

  const input = extractLatestUserInput(messages);
  const userText = input.text;
  const userPromptText =
    userText.trim().length > 0 ? userText : input.images.length > 0 ? "（请查看附图）" : "";

  const { mediaDir, staged } = stageImages(options.dataDir, turnId, input.images, now);

  const binding = options.binding ?? null;
  const lastSynced =
    binding && typeof binding.lastSyncedMsgCount === "number" && Number.isFinite(binding.lastSyncedMsgCount)
      ? Math.max(0, Math.floor(binding.lastSyncedMsgCount))
      : null;

  let mode: PromptMode = "direct";
  let contextBlock = "";
  if (historyCount > 0) {
    let anchor = -1;
    for (let i = historyCount - 1; i >= 0; i--) {
      const raw = historyMessages[i] as unknown as { role?: string; provider?: unknown };
      if (raw.role === "assistant" && raw.provider === "antigravity") { anchor = i; break; }
    }
    const regressed = lastSynced !== null && historyCount < lastSynced;
    if (!binding || lastSynced === null || lastSynced === 0 || regressed || anchor < 0) {
      mode = "handoff";
      contextBlock = buildContextBlock("handoff", historyMessages);
    } else {
      const pending = historyMessages.slice(anchor + 1).filter((message) => {
        const raw = message as unknown as { role?: string; toolName?: unknown };
        return !(raw.role === "toolResult" && raw.toolName === "agy_tool");
      });
      if (pending.length > 0) {
        mode = "incremental";
        contextBlock = buildContextBlock("incremental", pending);
      }
    }
  }

  const cliImageNote = buildCliImageNote(staged);
  const tailBytes =
    Buffer.byteLength(userPromptText, "utf8") + Buffer.byteLength(cliImageNote, "utf8");
  const maxContextBytes = Math.max(0, MAX_HANDOFF_BYTES - tailBytes - (contextBlock ? 2 : 0));
  const limitedContext = contextBlock
    ? truncateUtf8HeadTail(contextBlock, maxContextBytes)
    : "";

  const parts = [limitedContext, userPromptText].filter((part) => part.length > 0);
  const acpText = parts.join("\n\n");
  const cliText = `${acpText}${cliImageNote}`;
  let fallbackHandoffPrompt: string | undefined;
  if (mode !== "handoff" && historyCount > 0) {
    const handoffBlock = truncateUtf8HeadTail(buildContextBlock("handoff", historyMessages), maxContextBytes);
    fallbackHandoffPrompt = [handoffBlock, userPromptText].filter((part) => part.length > 0).join("\n\n");
  }

  return {
    mode,
    turnId,
    acpText,
    cliText,
    text: acpText,
    userText,
    images: input.images,
    stagedImages: staged,
    mediaDir,
    nonSystemCount,
    historyCount,
    bindingLastSynced: lastSynced,
    ...(fallbackHandoffPrompt ? { fallbackHandoffPrompt } : {}),
  };
}

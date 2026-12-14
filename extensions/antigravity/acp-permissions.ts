/**
 * ACP session/request_permission 四档权限决策（skip / plan / accept-edits / auto）：
 * - skip 仅匹配 allow* 选项，绝不盲选首项；
 * - plan 仅只读工具放行；
 * - accept-edits 仅只读与工作区内文件编辑放行，拒绝一切命令执行与越界写入；
 * - auto 严格对齐 Pi guard 安全护栏：高危命令与越界写入拒绝，其余工作区内安全操作放行。
 */

import { isPathWithinWorkspace, normalizeToolPath, extractToolPathFromInput } from "./path-utils";
import type { AgyEffectivePermissionMode } from "./types";
import type { AcpKnownTool } from "./acp-protocol";

export type AcpPermissionOutcome =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

interface AcpPermissionOption {
  optionId: string;
  kind: string;
  name: string;
}

export interface AcpPermissionWorkspace {
  cwd?: string;
  addDirs?: string[];
}

/** 与 safety-and-plan.ts 对齐的高危终端命令正则 */
const DANGEROUS_COMMAND_PATTERNS: Array<{ re: RegExp; label: string }> = [
  {
    re: /\brm\b(?=[^;&|\n]*\s(?:-[a-zA-Z]*r[a-zA-Z]*|--recursive)(?=\s|$|[;&|]))(?=[^;&|\n]*\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)(?=\s|$|[;&|]))/i,
    label: "强制递归删除文件 (rm -rf)",
  },
  {
    re: /\b(?:remove-item|ri|rm|rmdir|rd|del|erase)\b(?=[^;&|\n]*\s-(?:recurse|r)\b)(?=[^;&|\n]*\s-(?:force|fo)\b)/i,
    label: "PowerShell 强制递归删除",
  },
  {
    re: /\b(?:del|erase)\b[^;&|\n]*\s\/[a-zA-Z]*[sfq][a-zA-Z]*(?=\s|$|[;&|])/i,
    label: "Windows 批量静默删除 (del)",
  },
  {
    re: /\b(?:rd|rmdir)\b[^;&|\n]*\s\/[a-zA-Z]*s[a-zA-Z]*(?=\s|$|[;&|])/i,
    label: "Windows 递归删除目录 (rmdir /s)",
  },
  { re: /\bgit\s+reset\s+--hard\b/i, label: "硬重置 Git 工作区 (git reset --hard)" },
  {
    re: /\bgit\s+clean\b[^;&|\n]*\s(?:-[a-zA-Z]*f[a-zA-Z]*|--force)(?=\s|$|[;&|])/i,
    label: "强制清空未跟踪文件 (git clean -f)",
  },
  {
    re: /\bgit\s+push\b[^;&|\n]*\s(?:--force(?:-with-lease)?|-f)\b/i,
    label: "强制覆盖远程分支 (git push --force)",
  },
  {
    re: /\b(?:drop\s+(?:table|database|schema)|truncate\s+table)\b/i,
    label: "破坏性数据库删除语句",
  },
  {
    // 注意盘符冒号结尾（format C:）后无单词边界，需独立分支匹配
    re: /\b(?:shutdown|reboot|reg\s+delete)\b|\bformat\s+[a-z]:/i,
    label: "高危系统级命令",
  },
];

/** 检测高危终端命令，命中返回中文标签，否则 null */
export function detectDangerousCommand(command: string): string | null {
  const cmd = String(command ?? "");
  for (const item of DANGEROUS_COMMAND_PATTERNS) {
    if (item.re.test(cmd)) return item.label;
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function extractPermissionOptions(params: unknown): AcpPermissionOption[] {
  if (!isRecord(params) || !Array.isArray(params.options)) return [];
  const out: AcpPermissionOption[] = [];
  for (const raw of params.options) {
    if (!isRecord(raw)) continue;
    const optionId =
      typeof raw.optionId === "string"
        ? raw.optionId
        : typeof raw.id === "string"
          ? raw.id
          : "";
    if (!optionId) continue;
    out.push({
      optionId,
      kind: typeof raw.kind === "string" ? raw.kind.toLowerCase() : "",
      name: typeof raw.name === "string" ? raw.name.toLowerCase() : "",
    });
  }
  return out;
}

function extractLocationPath(rawLocations: unknown): string | undefined {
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

function pickString(input: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

const COMMAND_KEYS = [
  "CommandLine",
  "commandLine",
  "command_line",
  "command",
  "cmd",
  "Command",
  "Input",
  "input",
  "script",
  "shellCommand",
] as const;

interface ResolvedToolInfo {
  name: string;
  kind: string;
  title: string;
  input: Record<string, unknown>;
  path: string | undefined;
  commandText: string | undefined;
}

function resolveToolInfo(
  params: unknown,
  knownTool?: AcpKnownTool,
): ResolvedToolInfo {
  const p = isRecord(params) ? params : {};
  const toolCall = isRecord(p.toolCall)
    ? p.toolCall
    : isRecord(p.tool_call)
      ? p.tool_call
      : undefined;
  const rawInput = isRecord(toolCall?.rawInput)
    ? toolCall.rawInput
    : isRecord(toolCall?.input)
      ? toolCall.input
      : isRecord(toolCall?.args)
        ? toolCall.args
        : isRecord(toolCall?.parameters)
          ? toolCall.parameters
          : isRecord(p.rawInput)
            ? p.rawInput
            : isRecord(p.input)
              ? p.input
              : isRecord(p.args)
                ? p.args
                : isRecord(knownTool?.input)
                  ? knownTool!.input!
                  : {};
  const input: Record<string, unknown> = { ...rawInput };
  const rawName =
    knownTool?.name ??
    p.toolName ??
    p.tool_name ??
    p.tool ??
    p.name ??
    toolCall?.name ??
    toolCall?.toolName ??
    toolCall?.tool_name ??
    toolCall?.title ??
    knownTool?.title ??
    p.title ??
    "";
  const name = typeof rawName === "string" ? rawName : "";
  const rawKind =
    knownTool?.kind ??
    p.kind ??
    toolCall?.kind ??
    "";
  const kind = typeof rawKind === "string" ? rawKind.trim().toLowerCase() : "";
  const rawTitle = knownTool?.title ?? p.title ?? toolCall?.title ?? "";
  const title = typeof rawTitle === "string" ? rawTitle : "";
  let path =
    typeof knownTool?.path === "string" && knownTool.path
      ? normalizeToolPath(knownTool.path)
      : undefined;
  if (!path) {
    path = extractLocationPath(toolCall?.locations) ?? extractLocationPath(p.locations);
  }
  if (!path) {
    const extracted = extractToolPathFromInput(input, name || kind);
    if (extracted) path = normalizeToolPath(extracted);
  }
  const commandText =
    pickString(input, COMMAND_KEYS) ??
    (typeof p.command === "string" && p.command.trim() ? p.command.trim() : undefined);
  return {
    name,
    kind,
    title,
    input,
    path: path && path.length > 0 ? path : undefined,
    commandText,
  };
}

function isReadOnlyName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  if (!lower) return false;
  return /^(?:read_file|view_file|list_dir|grep_search|find_by_name|view_file_outline|view_code_item|read_url_content|search_web|list_mcp_resources|list_mcp_resource_templates|read_mcp_resource|glob|grep|ls|read|fetch)$/.test(
    lower,
  );
}

function isReadOnlyToolInfo(info: ResolvedToolInfo): boolean {
  if (info.kind === "execute") return false;
  if (info.kind === "edit" || info.kind === "write" || info.kind === "delete") return false;
  if (info.kind === "read" || info.kind === "search") return true;
  return isReadOnlyName(info.name) || isReadOnlyName(info.title);
}

function isExecuteToolInfo(info: ResolvedToolInfo): boolean {
  if (info.kind === "execute") return true;
  const lower = info.name.trim().toLowerCase();
  if (!lower) return false;
  return /^(?:run_command|send_command_input|command_status|execute_command|run_shell|bash|powershell|shell|run_terminal_cmd)$/.test(
    lower,
  );
}

function isFileEditToolInfo(info: ResolvedToolInfo): boolean {
  if (info.kind === "edit" || info.kind === "write" || info.kind === "delete") return true;
  const lower = info.name.trim().toLowerCase();
  if (!lower) return false;
  if (
    /^(?:edit|write|edit_file|write_file|replace_file|create_file|delete_file|patch)$/.test(lower)
  ) {
    return true;
  }
  return /(replace_file_content|multi_replace_file_content|write_to_file|sed_file|notebook_edit|replace_file|write_file|edit_file)/.test(
    lower,
  );
}

/** 判断权限请求对应的工具是否属于只读类（read / search 或明确只读工具名） */
export function isReadOnlyAcpTool(
  params: unknown,
  knownTool?: AcpKnownTool,
): boolean {
  return isReadOnlyToolInfo(resolveToolInfo(params, knownTool));
}

function findAllowOption(options: AcpPermissionOption[]): AcpPermissionOption | undefined {
  return (
    options.find((opt) => opt.kind === "allow_once") ??
    options.find((opt) => opt.kind === "allow_always") ??
    options.find((opt) => opt.kind.startsWith("allow"))
  );
}

function findRejectOnceOption(options: AcpPermissionOption[]): AcpPermissionOption | undefined {
  return options.find((opt) => opt.kind === "reject_once");
}

function selectOption(option: AcpPermissionOption | undefined): AcpPermissionOutcome {
  return option
    ? { outcome: "selected", optionId: option.optionId }
    : { outcome: "cancelled" };
}

function isWithinWorkspace(path: string | undefined, workspace?: AcpPermissionWorkspace): boolean {
  if (!path) return false;
  const cwd = workspace?.cwd?.trim() || process.cwd();
  const roots = [cwd, ...(workspace?.addDirs ?? []).filter((dir) => dir && dir.trim())];
  return isPathWithinWorkspace(path, roots);
}

/** 根据有效权限模式选择 ACP session/request_permission 的应答 outcome */
export function selectAcpPermissionOutcome(
  params: unknown,
  mode: AgyEffectivePermissionMode,
  knownTool?: AcpKnownTool,
  workspace?: AcpPermissionWorkspace,
): AcpPermissionOutcome {
  const options = extractPermissionOptions(params);
  if (options.length === 0) return { outcome: "cancelled" };

  if (mode === "skip") {
    // 仅匹配 allow_once / allow_always / allow* 前缀，绝不盲选 options[0]
    return selectOption(findAllowOption(options));
  }

  const info = resolveToolInfo(params, knownTool);

  if (mode === "plan") {
    if (isReadOnlyToolInfo(info)) {
      return selectOption(findAllowOption(options));
    }
    return selectOption(findRejectOnceOption(options));
  }

  if (mode === "accept-edits") {
    if (isReadOnlyToolInfo(info)) {
      return selectOption(findAllowOption(options));
    }
    if (isFileEditToolInfo(info)) {
      if (isWithinWorkspace(info.path, workspace)) {
        return selectOption(findAllowOption(options));
      }
      return selectOption(findRejectOnceOption(options));
    }
    // 一切命令执行与未知可写工具一律拒绝
    return selectOption(findRejectOnceOption(options));
  }

  // mode === "auto"（Pi guard 安全护栏）
  const executeTool = isExecuteToolInfo(info);
  const guardCommand =
    info.commandText ??
    (executeTool && info.title.trim().length > 0 ? info.title.trim() : undefined);
  if (guardCommand && detectDangerousCommand(guardCommand)) {
    return selectOption(findRejectOnceOption(options));
  }
  if (isReadOnlyToolInfo(info)) {
    return selectOption(findAllowOption(options));
  }
  if (isFileEditToolInfo(info)) {
    if (isWithinWorkspace(info.path, workspace)) {
      return selectOption(findAllowOption(options));
    }
    return selectOption(findRejectOnceOption(options));
  }
  if (executeTool) {
    if (detectDangerousCommand(guardCommand ?? "")) {
      return selectOption(findRejectOnceOption(options));
    }
    return selectOption(findAllowOption(options));
  }
  // 无明确工具元数据的普通权限请求：保持历史兼容，优先放行 allow*
  return selectOption(findAllowOption(options));
}
export interface AcpRunToolLookup {
  mapper: { getTool(toolCallId: string): AcpKnownTool | undefined };
}

/** 优先按 params.sessionId 精准查找对应 activeRun 的工具记录，避免并发会话串工具信息 */
export function findKnownToolForPermissionInRuns(
  activeRuns: Map<string, AcpRunToolLookup>,
  params: Record<string, unknown>,
): AcpKnownTool | undefined {
  const toolCall = isRecord(params.toolCall)
    ? params.toolCall
    : isRecord(params.tool_call)
      ? params.tool_call
      : undefined;
  const toolCallId =
    params.toolCallId ?? params.tool_call_id ?? toolCall?.toolCallId ?? toolCall?.id;
  const key = typeof toolCallId === "string" ? toolCallId : "";
  const sessionId = typeof params.sessionId === "string" ? params.sessionId : "";
  if (key) {
    if (sessionId) {
      const run = activeRuns.get(sessionId);
      const found = run?.mapper.getTool(key);
      if (found) return found;
    } else {
      for (const run of activeRuns.values()) {
        const found = run.mapper.getTool(key);
        if (found) return found;
      }
    }
  }
  if (toolCall) {
    return {
      ...(typeof toolCall.name === "string" ? { name: toolCall.name } : {}),
      ...(typeof toolCall.kind === "string" ? { kind: toolCall.kind } : {}),
      ...(typeof toolCall.title === "string" ? { title: toolCall.title } : {}),
      ...(isRecord(toolCall.rawInput)
        ? { input: toolCall.rawInput }
        : isRecord(toolCall.input)
          ? { input: toolCall.input }
          : {}),
    };
  }
  return undefined;
}

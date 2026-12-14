/**
 * 路径归一化与工作区边界判定：
 * - 剥离 file:// URL 与 Windows `/D:/` 前导斜杠；
 * - 复用最近祖先 realpath 防软链/Junction 越界逃逸；
 * - 统一文件路径与目录路径候选键提取。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizeArg } from "./process-utils";

const FILE_PATH_KEYS = [
  "Path",
  "AbsolutePath",
  "path",
  "file_path",
  "FilePath",
  "TargetFile",
  "File",
  "target_file",
  "targetFile",
  "absolutePath",
] as const;

const DIRECTORY_PATH_KEYS = [
  "DirectoryPath",
  "directory_path",
  "SearchDirectory",
  "search_directory",
  "Directory",
  "directory",
  "Dir",
  "dir",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 归一化工具路径：剥离 file:// 与 Windows `/D:/` 前导斜杠 */
export function normalizeToolPath(raw: string): string {
  let normalized = sanitizeArg(raw ?? "").trim();
  if (!normalized) return "";
  if (normalized.startsWith("@")) {
    normalized = normalized.slice(1);
  }
  if (/^file:\/\//i.test(normalized)) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      // 容错 URL 编码或非严格 file URL：手工去前缀并安全 decode
      const withoutPrefix = normalized
        .replace(/^file:\/\//i, "")
        .replace(/^localhost(?=\/)/i, "");
      try {
        normalized = decodeURIComponent(withoutPrefix);
      } catch {
        normalized = withoutPrefix;
      }
    }
  }
  normalized = normalized.replace(/^\/([A-Za-z]:[\\/])/, "$1");
  return normalized;
}

/** 解析路径（或其最近已存在祖先目录）的真实物理路径，防止目录软链或 Windows Junction 越界逃逸 */
export function resolveRealPathWithMissingTail(absPath: string): string {
  const resolved = path.resolve(absPath);
  const tailSegments: string[] = [];
  let current = resolved;
  for (;;) {
    try {
      if (fs.existsSync(current)) {
        const realExisting = fs.realpathSync(current);
        return tailSegments.length > 0
          ? path.join(realExisting, ...tailSegments.reverse())
          : realExisting;
      }
    } catch {
      // 当前路径不可访问时继续向上回溯
    }
    const parent = path.dirname(current);
    if (parent === current) return resolved;
    tailSegments.push(path.basename(current));
    current = parent;
  }
}

function relativeIsInside(realRoot: string, realTarget: string): boolean {
  const root = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
  const target = process.platform === "win32" ? realTarget.toLowerCase() : realTarget;
  const rel = path.relative(root, target);
  if (!rel) return true;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** 判断目标路径（真实物理路径）是否位于 cwd 或 addDirs 任一工作区根目录内 */
export function isPathWithinWorkspace(
  rawTargetPath: string,
  roots: readonly string[],
): boolean {
  const normalizedTarget = normalizeToolPath(rawTargetPath);
  if (!normalizedTarget) return false;
  const normalizedRoots = roots
    .map((item) => normalizeToolPath(item))
    .filter((item) => item.length > 0);
  if (normalizedRoots.length === 0) return false;
  const baseRoot = normalizedRoots[0];
  const absTarget = path.isAbsolute(normalizedTarget)
    ? path.resolve(normalizedTarget)
    : path.resolve(path.resolve(baseRoot), normalizedTarget);
  const realTarget = resolveRealPathWithMissingTail(absTarget);
  for (const root of normalizedRoots) {
    const realRoot = resolveRealPathWithMissingTail(path.resolve(root));
    if (relativeIsInside(realRoot, realTarget)) return true;
  }
  return false;
}

/** 判断路径是否越出工作区（空路径返回 true 以表示无法确认安全） */
export function isPathOutsideWorkspace(
  rawTargetPath: string,
  roots: readonly string[],
): boolean {
  return !isPathWithinWorkspace(rawTargetPath, roots);
}

function pickPathByKeys(input: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) {
      const normalized = normalizeToolPath(value);
      if (normalized) return normalized;
    }
  }
  return undefined;
}

/** 提取文件路径候选键（Path / File / TargetFile 等） */
export function extractFileToolPath(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  return pickPathByKeys(input, FILE_PATH_KEYS);
}

/** 提取目录路径候选键（DirectoryPath / SearchDirectory 等） */
export function extractDirectoryToolPath(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  return pickPathByKeys(input, DIRECTORY_PATH_KEYS);
}

/**
 * 统一工具路径提取：按工具名/类别区分文件路径与目录路径优先级，并完成归一化。
 */
export function extractToolPathFromInput(
  input: unknown,
  toolNameOrKind: string = "",
): string | undefined {
  if (!isRecord(input)) return undefined;
  const lower = sanitizeArg(toolNameOrKind).toLowerCase();
  const preferDirectory =
    /(list_dir|list_files|find_by_name|directory|search_directory|^search$|^dir$)/.test(lower);
  if (preferDirectory) {
    return extractDirectoryToolPath(input) ?? extractFileToolPath(input);
  }
  return extractFileToolPath(input) ?? extractDirectoryToolPath(input);
}

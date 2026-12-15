/**
 * Antigravity 配置、路径、环境变量与安全模式映射。
 * 仅依赖 Node.js 内置模块，严禁读写 DSH 目录。
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  AgyEffectivePermissionMode,
  AgyPermissionMode,
  AgyRuntimeConfig,
} from "./types";
import {
  killProcessTree,
  redactSensitiveText,
  sanitizeArg,
  sleepSync,
} from "./process-utils";
import {
  isPathOutsideWorkspace,
  isPathWithinWorkspace,
  normalizeToolPath,
} from "./path-utils";
import { withFileLockSync, writeJsonAtomic, type FileLockOptions } from "./file-lock";

export {
  killProcessTree,
  redactSensitiveText,
  sanitizeArg,
  sleepSync,
  normalizeToolPath,
  isPathOutsideWorkspace,
  isPathWithinWorkspace,
  withFileLockSync,
  writeJsonAtomic,
};
export type { FileLockOptions };

/** 默认运行时配置 */
export const DEFAULT_AGY_CONFIG: Readonly<AgyRuntimeConfig> = Object.freeze({
  transport: "acp",
  permissionMode: "follow",
  agyBin: "",
  proxyUrl: "",
  timeoutMs: 600000,
  printTimeout: "2h",
  addDirs: [] as string[],
  modelsCacheTtlMs: 21_600_000,
});

/**
 * 解析 Antigravity 独立数据目录：<PI_CODING_AGENT_DIR>/antigravity
 * 绝不读写 C:\Users\suaij\.dsh。
 */
export function resolveAntigravityDataDir(): string {
  const envDir = process.env.PI_CODING_AGENT_DIR?.trim();
  const agentDir = envDir && envDir.length > 0
    ? envDir
    : path.join(os.homedir(), ".pi", "agent");
  return path.join(agentDir, "antigravity");
}

/** 配置文件路径 */
export function resolveConfigPath(dataDir: string = resolveAntigravityDataDir()): string {
  return path.join(dataDir, "config.json");
}

/** 校验并规整配置对象（容错缺失/损坏字段） */
export function normalizeConfig(raw: unknown): AgyRuntimeConfig {
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const transport = input.transport === "cli" ? "cli" : "acp";
  const permissionModeValues: AgyPermissionMode[] = [
    "follow",
    "skip",
    "auto",
    "accept-edits",
    "plan",
  ];
  const permissionMode = permissionModeValues.includes(input.permissionMode as AgyPermissionMode)
    ? (input.permissionMode as AgyPermissionMode)
    : DEFAULT_AGY_CONFIG.permissionMode;
  const agyBin =
    typeof input.agyBin === "string"
      ? sanitizeArg(input.agyBin).trim()
      : DEFAULT_AGY_CONFIG.agyBin;
  const proxyUrl =
    typeof input.proxyUrl === "string" ? sanitizeArg(input.proxyUrl).trim() : "";
  const timeoutMs =
    typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? Math.floor(input.timeoutMs)
      : DEFAULT_AGY_CONFIG.timeoutMs;
  const printTimeout =
    typeof input.printTimeout === "string" && input.printTimeout.trim().length > 0
      ? sanitizeArg(input.printTimeout).trim()
      : DEFAULT_AGY_CONFIG.printTimeout;
  const addDirs = Array.isArray(input.addDirs)
    ? input.addDirs
        .filter((item): item is string => typeof item === "string")
        .map((item) => sanitizeArg(item).trim())
        .filter((item) => item.length > 0)
    : [];
  const modelsCacheTtlMs =
    typeof input.modelsCacheTtlMs === "number" &&
    Number.isFinite(input.modelsCacheTtlMs) &&
    input.modelsCacheTtlMs >= 0
      ? Math.floor(input.modelsCacheTtlMs)
      : DEFAULT_AGY_CONFIG.modelsCacheTtlMs;
  return {
    transport,
    permissionMode,
    agyBin,
    proxyUrl,
    timeoutMs,
    printTimeout,
    addDirs,
    modelsCacheTtlMs,
  };
}

/** 读取 config.json；文件缺失或损坏时回退默认配置 */
export function loadConfig(dataDir: string = resolveAntigravityDataDir()): AgyRuntimeConfig {
  const file = resolveConfigPath(dataDir);
  try {
    const text = fs.readFileSync(file, "utf8");
    return normalizeConfig(JSON.parse(text) as unknown);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // ENOENT 属于首次零配置启动；JSON 损坏时也回退默认值，避免插件启动失败
    if (code !== "ENOENT") {
      void err;
    }
    return normalizeConfig(null);
  }
}

/** 保存 config.json（自动规整并原子写入） */
export function saveConfig(
  config: AgyRuntimeConfig,
  dataDir: string = resolveAntigravityDataDir(),
): AgyRuntimeConfig {
  const normalized = normalizeConfig(config);
  writeJsonAtomic(resolveConfigPath(dataDir), normalized);
  return normalized;
}

/** 去除配置路径两侧可能存在的引号 */
function stripWrappingQuotes(value: string): string {
  const trimmed = sanitizeArg(value).trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** 纯文件系统扫描 PATH 查找可执行文件，严禁拉起 where.exe 防止 Windows 闪黑窗 */
function findExecutableInPath(names: readonly string[]): string | null {
  const rawPath = process.env.PATH ?? process.env.Path ?? "";
  if (!rawPath) return null;
  for (const segment of rawPath.split(path.delimiter)) {
    const dir = stripWrappingQuotes(segment);
    if (!dir) continue;
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return full;
        }
      } catch {
        // 忽略单个不可访问目录
      }
    }
  }
  return null;
}

/**
 * 解析 agy 可执行文件路径（纯文件系统扫描，零子进程，杜绝 Windows 弹黑窗）。
 * 优先级：AGY_BIN 环境变量 → config.agyBin → PATH 扫描 →
 * D:\aiwork\antigravity\agy.exe → ~/.local/bin/agy(.exe) → "agy"。
 */
export function resolveAgyBin(
  config?: Pick<AgyRuntimeConfig, "agyBin"> | null,
): string {
  const envBin = stripWrappingQuotes(process.env.AGY_BIN ?? "");
  if (envBin.length > 0) return envBin;

  const configured = stripWrappingQuotes(config?.agyBin ?? "");
  if (configured.length > 0) return configured;

  const pathMatch = findExecutableInPath(
    process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy", "agy.exe"],
  );
  if (pathMatch) return pathMatch;

  const home = os.homedir();
  const candidates: string[] = [];
  if (process.platform === "win32") {
    candidates.push(
      "D:\\aiwork\\antigravity\\agy.exe",
      path.join(home, ".local", "bin", "agy.exe"),
      path.join(home, ".local", "bin", "agy"),
    );
  } else {
    candidates.push(
      path.join(home, ".local", "bin", "agy"),
      path.join(home, ".local", "bin", "agy.exe"),
    );
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // 某个候选路径不可访问（权限/断链）时忽略并继续探测下一个
    }
  }
  return "agy";
}

/** 将环境变量中的 NUL 字节清理掉，返回全新对象 */
function sanitizeEnvObject(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const cleanKey = sanitizeArg(key);
    if (!cleanKey) continue;
    out[cleanKey] = sanitizeArg(String(value));
  }
  return out;
}

const PROXY_UPPER_KEYS = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"] as const;
const PROXY_LOWER_KEYS = ["https_proxy", "http_proxy", "all_proxy"] as const;
const LOOPBACK_NO_PROXY = ["127.0.0.1", "localhost", "::1"];

/** 查找不区分大小写匹配的变量键 */
function keysMatchingUpper(env: NodeJS.ProcessEnv, upper: string): string[] {
  return Object.keys(env).filter((key) => key.toUpperCase() === upper);
}

/** 读取不区分大小写匹配的变量值（优先规范大写键） */
function readUpperKeyValue(env: NodeJS.ProcessEnv, upper: string): string | undefined {
  const keys = keysMatchingUpper(env, upper);
  const first = keys.find((key) => key === upper) ?? keys[0];
  return first !== undefined ? env[first] : undefined;
}

/** 合并 NO_PROXY（始终包含本地回环地址） */
function mergeNoProxy(existing: string | undefined): string {
  const items: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const trimmed = sanitizeArg(value).trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    items.push(trimmed);
  };
  for (const part of sanitizeArg(existing ?? "").split(",")) add(part);
  for (const host of LOOPBACK_NO_PROXY) add(host);
  return items.join(",");
}

/**
 * 干净合并代理环境变量。
 * - 清理所有键值中的 NUL 字节；
 * - NO_PROXY 始终包含 127.0.0.1,localhost,::1；
 * - 指定 proxyUrl 时覆盖 HTTPS_PROXY/HTTP_PROXY/ALL_PROXY；
 * - Windows 仅保留规范大写代理变量，非 Windows 同步镜像小写变量以兼容不同工具。
 */
export function buildProxyEnv(
  baseEnv: NodeJS.ProcessEnv,
  proxyUrl: string,
): NodeJS.ProcessEnv {
  const env = sanitizeEnvObject(baseEnv);
  const proxy = sanitizeArg(proxyUrl ?? "").trim();
  const existingNoProxy = readUpperKeyValue(env, "NO_PROXY");
  const hadLowerNoProxy = env.no_proxy !== undefined;

  if (proxy.length > 0) {
    // 覆盖前清除所有大小写变体，避免 Windows 下产生重复/冲突代理键
    for (const key of Object.keys(env)) {
      const upper = key.toUpperCase();
      if (upper === "HTTPS_PROXY" || upper === "HTTP_PROXY" || upper === "ALL_PROXY") {
        delete env[key];
      }
    }
    for (const key of PROXY_UPPER_KEYS) env[key] = proxy;
  } else if (process.platform === "win32") {
    // Windows 下先将小写/混合大小写宿主代理归一到大写键，避免被后续清理误删
    for (const upper of PROXY_UPPER_KEYS) {
      if (env[upper] !== undefined) continue;
      const value = readUpperKeyValue(env, upper);
      if (value !== undefined) env[upper] = value;
    }
  }

  const noProxy = mergeNoProxy(existingNoProxy);
  // 清除非规范大小写的 NO_PROXY 变体后统一写入规范键
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === "NO_PROXY") delete env[key];
  }
  env.NO_PROXY = noProxy;

  if (process.platform === "win32") {
    // Windows 环境变量大小写不敏感，删除小写/混合大小写副本避免重复/冲突
    for (const key of Object.keys(env)) {
      const upper = key.toUpperCase();
      const canonical =
        upper === "HTTPS_PROXY" ||
        upper === "HTTP_PROXY" ||
        upper === "ALL_PROXY" ||
        upper === "NO_PROXY";
      if (canonical && key !== upper) delete env[key];
    }
  } else if (proxy.length > 0) {
    for (let i = 0; i < PROXY_UPPER_KEYS.length; i++) {
      env[PROXY_LOWER_KEYS[i]] = proxy;
    }
    env.no_proxy = noProxy;
  } else if (hadLowerNoProxy) {
    env.no_proxy = noProxy;
  }
  return env;
}

/** agy 权限模式安全严格度：plan(3) > accept-edits(2) > auto(1=Pi guard) > skip(0=Pi auto) */
const AGY_MODE_STRICTNESS: Record<AgyEffectivePermissionMode, number> = {
  plan: 3,
  "accept-edits": 2,
  auto: 1,
  skip: 0,
};

function mapPiSafetyModeBaseline(piMode: string | undefined): AgyEffectivePermissionMode {
  const mode = sanitizeArg(piMode ?? "").trim().toLowerCase();
  switch (mode) {
    case "auto":
    case "yolo":
    case "skip":
      return "skip";
    case "guard":
    case "accept-edits":
      return mode === "guard" ? "auto" : "accept-edits";
    case "plan":
      return "plan";
    default:
      // 未知模式采用保守的 auto 权限，避免误自动放行工具
      return "auto";
  }
}

/** 将 Pi 安全模式作为权限上限，与 /agy mode 覆盖取更严格一档，严禁提权突破 Pi 安全边界 */
export function mapPiSafetyModeToAgy(
  piMode: string | undefined,
  overrideMode: AgyPermissionMode,
): AgyEffectivePermissionMode {
  const baseline = mapPiSafetyModeBaseline(piMode);
  if (overrideMode === "follow") return baseline;
  return AGY_MODE_STRICTNESS[overrideMode] >= AGY_MODE_STRICTNESS[baseline]
    ? overrideMode
    : baseline;
}

/**
 * 更新 agy 更新检查时间戳，防止 Windows 下 --bg-updater 弹出控制台窗口。
 * 仅当目标 .gemini/antigravity-cli 已存在时尝试，任何失败都不抛出。
 */
export function refreshAgyUpdateCheckTimestamp(agyHomeDir: string): void {
  if (!agyHomeDir) return;
  try {
    const resolved = path.resolve(agyHomeDir);
    const baseName = path.basename(resolved);
    const parentName = path.basename(path.dirname(resolved));
    let appDir: string;
    if (baseName === "antigravity-cli" && parentName === ".gemini") {
      appDir = resolved;
    } else if (baseName === ".gemini") {
      appDir = path.join(resolved, "antigravity-cli");
    } else {
      appDir = path.join(resolved, ".gemini", "antigravity-cli");
    }
    if (!fs.existsSync(appDir) || !fs.statSync(appDir).isDirectory()) return;

    const now = new Date();
    const targets = [
      path.join(appDir, "last_check.timestamp"),
      path.join(appDir, "updater", "last_check.timestamp"),
    ];
    for (const file of targets) {
      try {
        const parent = path.dirname(file);
        if (!fs.existsSync(parent) || !fs.statSync(parent).isDirectory()) continue;
        // 标记文件在本机实测为 0 字节，仅通过追加打开确保存在并刷新 mtime
        fs.writeFileSync(file, "", { flag: "a" });
        fs.utimesSync(file, now, now);
      } catch (err) {
        // 单个时间戳文件可能被 agy 占用；best-effort 忽略并继续其它标记
        void err;
      }
    }
  } catch (err) {
    // 该操作仅用于抑制后台更新器闪窗，任何异常都不能影响主流程
    void err;
  }
}

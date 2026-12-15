/**
 * Antigravity 模型目录核心：解析 agy models 输出、按基础模型折叠思考档位、
 * 生成 Pi thinkingLevel 降级序列、缓存持久化与离线兜底。
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import { sanitizeArg, writeJsonAtomic } from "./config";
import type {
  AgyEffort,
  AgyFoldedModel,
  AgyModelCatalog,
  AgyModelFamily,
  AgyRawModelEntry,
} from "./types";

/** 思考档位升序排列 */
export const AGY_EFFORT_ORDER: readonly AgyEffort[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** 实测 agy 1.5.20 的 20 个原始 slug（离线/首次启动兜底） */
export const FALLBACK_RAW_MODELS: readonly AgyRawModelEntry[] = Object.freeze([
  { slug: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
  { slug: "gemini-4-neon-xhigh", name: "Gemini 4 Neon (XHigh)" },
  { slug: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
  { slug: "gemini-4-neon-low", name: "Gemini 4 Neon (Low)" },
  { slug: "gemini-4-carbon-medium", name: "Gemini 4 Carbon (Medium)" },
  { slug: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)" },
  { slug: "gemini-4-carbon-low", name: "Gemini 4 Carbon (Low)" },
  { slug: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)" },
  { slug: "gemini-4-hydrogen-xhigh", name: "Gemini 4 Hydrogen (XHigh)" },
  { slug: "gemini-4-hydrogen-medium", name: "Gemini 4 Hydrogen (Medium)" },
  { slug: "gemini-4-hydrogen-low", name: "Gemini 4 Hydrogen (Low)" },
  { slug: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
  { slug: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)" },
  { slug: "gemini-pro-orchestrator-argon", name: "Orchestrator (Argon)" },
  { slug: "claude-opus-5-5-low", name: "Claude Opus 5.5 (Low)" },
  { slug: "claude-opus-5-5-medium", name: "Claude Opus 5.5 (Medium)" },
  { slug: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)" },
  { slug: "claude-sonnet-5-5-low", name: "Claude Sonnet 5.5 (Low)" },
  { slug: "claude-sonnet-5-5-medium", name: "Claude Sonnet 5.5 (Medium)" },
  { slug: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)" },
]);

const EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh|max)$/i;
const EFFORT_LABEL_RE = /\s*\((low|medium|high|xhigh|max)\)\s*$/i;
const MODEL_CATALOG_FILE = "model-catalog.json";

function effortIndex(effort: AgyEffort): number {
  return AGY_EFFORT_ORDER.indexOf(effort);
}

function sortEfforts(efforts: Iterable<AgyEffort>): AgyEffort[] {
  return Array.from(new Set(efforts)).sort(
    (a, b) => effortIndex(a) - effortIndex(b),
  );
}

function detectFamily(idOrSlug: string): AgyModelFamily {
  return /claude/i.test(idOrSlug) ? "claude" : "gemini";
}

/**
 * 解析 `agy models` 输出（slug\tDisplay Name），忽略 Fetching available models... 等提示行。
 */
export function parseAgyModelsOutput(stdout: string): AgyRawModelEntry[] {
  const entries: AgyRawModelEntry[] = [];
  const seen = new Set<string>();
  const lines = sanitizeArg(stdout).split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(fetching|loading|available models|models|error|warning|hint|usage)\b/i.test(line)) {
      continue;
    }
    if (line.startsWith("{") || line.startsWith("[") || line.startsWith("---")) {
      continue;
    }
    let slug = "";
    let name = "";
    if (line.includes("\t")) {
      const parts = line
        .split("\t")
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      if (parts.length < 2) continue;
      slug = parts[0];
      name = parts.slice(1).join(" ").trim();
    } else {
      // 兼容空格外分隔的无制表符输出：仅接受全小写的模型 slug 形式
      const match =
        line.match(/^([a-z0-9][a-z0-9._-]*)\s{2,}(.+)$/) ??
        line.match(/^([a-z0-9][a-z0-9._-]*)\s+(.+)$/);
      if (!match) continue;
      slug = match[1];
      name = match[2].trim();
    }
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(slug)) continue;
    if (!name || /\.\.\.$/.test(name)) continue;
    if (seen.has(slug)) continue;
    seen.add(slug);
    entries.push({ slug, name });
  }
  return entries;
}

/**
 * 将带 -low/-medium/-high/-xhigh/-max 后缀的原始 slug 折叠为基础模型 ID。
 * 不带 effort 后缀的独立模型（如 gemini-pro-orchestrator*）单独保留。
 */
export function foldRawModels(rawEntries: readonly AgyRawModelEntry[]): AgyFoldedModel[] {
  interface Accumulator {
    id: string;
    names: string[];
    effortToSlug: Partial<Record<AgyEffort, string>>;
    rawSlugs: string[];
  }
  const groups = new Map<string, Accumulator>();

  for (const raw of rawEntries) {
    const slug = sanitizeArg(raw.slug).trim();
    const displayName = sanitizeArg(raw.name).trim() || slug;
    if (!slug) continue;
    const suffixMatch = slug.match(EFFORT_SUFFIX_RE);
    const baseId = suffixMatch ? slug.slice(0, -suffixMatch[0].length) : slug;
    if (!baseId) continue;

    let group = groups.get(baseId);
    if (!group) {
      group = { id: baseId, names: [], effortToSlug: {}, rawSlugs: [] };
      groups.set(baseId, group);
    }
    if (!group.rawSlugs.includes(slug)) group.rawSlugs.push(slug);

    const cleanedName = suffixMatch
      ? displayName.replace(EFFORT_LABEL_RE, "").trim()
      : displayName;
    if (cleanedName && !group.names.includes(cleanedName)) {
      group.names.push(cleanedName);
    }
    if (suffixMatch) {
      const effort = suffixMatch[1].toLowerCase() as AgyEffort;
      group.effortToSlug[effort] = slug;
    }
  }

  const models: AgyFoldedModel[] = [];
  for (const group of groups.values()) {
    const supportedEfforts = sortEfforts(
      Object.keys(group.effortToSlug) as AgyEffort[],
    );
    const family = detectFamily(group.id);
    const defaultEffort: AgyEffort =
      supportedEfforts.includes("high")
        ? "high"
        : supportedEfforts.length > 0
          ? supportedEfforts[supportedEfforts.length - 1]
          : "high";
    models.push({
      id: group.id,
      name: group.names[0] ?? group.id,
      family,
      reasoning: true,
      contextWindow: family === "claude" ? 200000 : 1048576,
      maxTokens: 65536,
      supportedEfforts,
      defaultEffort,
      effortToSlug: group.effortToSlug,
      rawSlugs: group.rawSlugs,
    });
  }
  return models;
}

/** 将 Pi thinkingLevel 映射为理想的 agy effort */
function desiredEffortForPi(
  model: AgyFoldedModel,
  piReasoning: string | undefined,
): AgyEffort {
  const level = sanitizeArg(piReasoning ?? "").trim().toLowerCase();
  switch (level) {
    case "off":
    case "minimal":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
      return "high";
    case "xhigh":
      return "xhigh";
    case "max":
      return "max";
    default:
      return model.defaultEffort;
  }
}

/**
 * 根据 Pi thinkingLevel 生成首选 effort 与有序降级序列（用于 effort 被拒自愈重试）。
 * 模型无档位（如 orchestrator）时返回空数组。
 */
export function resolveEffortSequence(
  model: AgyFoldedModel,
  piReasoning: string | undefined,
): AgyEffort[] {
  const supported = sortEfforts(model.supportedEfforts);
  if (supported.length === 0) return [];

  const desired = desiredEffortForPi(model, piReasoning);
  const desiredIdx = effortIndex(desired);
  const supportedSet = new Set(supported);

  // 优先精确命中；否则选最近的低档位，再否则选最近的更高档位
  let primary: AgyEffort | null = null;
  for (let i = desiredIdx; i >= 0; i--) {
    const candidate = AGY_EFFORT_ORDER[i];
    if (supportedSet.has(candidate)) {
      primary = candidate;
      break;
    }
  }
  if (!primary) {
    for (let i = desiredIdx + 1; i < AGY_EFFORT_ORDER.length; i++) {
      const candidate = AGY_EFFORT_ORDER[i];
      if (supportedSet.has(candidate)) {
        primary = candidate;
        break;
      }
    }
  }
  if (!primary) return [];

  const primaryIdx = effortIndex(primary);
  const sequence: AgyEffort[] = [primary];
  // 先向更低档位降级
  for (let i = primaryIdx - 1; i >= 0; i--) {
    const candidate = AGY_EFFORT_ORDER[i];
    if (supportedSet.has(candidate)) sequence.push(candidate);
  }
  // 再尝试未覆盖的更高档位作为最后兜底
  for (let i = primaryIdx + 1; i < AGY_EFFORT_ORDER.length; i++) {
    const candidate = AGY_EFFORT_ORDER[i];
    if (supportedSet.has(candidate)) sequence.push(candidate);
  }
  return sequence;
}

/** 根据模型与目标 effort 解析实际传给 agy 的模型 slug */
export function resolveCliModelSlug(
  model: AgyFoldedModel,
  effort?: AgyEffort | null,
): string {
  if (effort) {
    const direct = model.effortToSlug[effort];
    if (direct) return direct;
  }
  const targetEffort = effort ?? model.defaultEffort;
  const sequence = resolveEffortSequence(model, targetEffort);
  for (const candidate of sequence) {
    const slug = model.effortToSlug[candidate];
    if (slug) return slug;
  }
  const fallback = model.effortToSlug[model.defaultEffort];
  if (fallback) return fallback;
  // 无 effort 后缀的独立模型（例如 gemini-pro-orchestrator）直接使用原始 slug
  return model.rawSlugs[0] ?? model.id;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeCachedModel(raw: unknown): AgyFoldedModel | null {
  if (!isRecord(raw)) return null;
  if (typeof raw.id !== "string" || raw.id.length === 0) return null;
  if (typeof raw.name !== "string" || raw.name.length === 0) return null;
  const family: AgyModelFamily = raw.family === "claude" ? "claude" : "gemini";
  if (!Array.isArray(raw.supportedEfforts)) return null;
  const supportedEfforts = sortEfforts(
    raw.supportedEfforts.filter(
      (item): item is AgyEffort =>
        typeof item === "string" &&
        (AGY_EFFORT_ORDER as readonly string[]).includes(item),
    ),
  );
  if (!isRecord(raw.effortToSlug)) return null;
  const effortToSlug: Partial<Record<AgyEffort, string>> = {};
  for (const effort of AGY_EFFORT_ORDER) {
    const slug = raw.effortToSlug[effort];
    if (typeof slug === "string" && slug.length > 0) effortToSlug[effort] = slug;
  }
  const rawSlugs = Array.isArray(raw.rawSlugs)
    ? raw.rawSlugs.filter((item): item is string => typeof item === "string")
    : [];
  const defaultEffort =
    typeof raw.defaultEffort === "string" &&
    (AGY_EFFORT_ORDER as readonly string[]).includes(raw.defaultEffort)
      ? (raw.defaultEffort as AgyEffort)
      : supportedEfforts.includes("high")
        ? "high"
        : supportedEfforts[supportedEfforts.length - 1] ?? "high";
  return {
    id: raw.id,
    name: raw.name,
    family,
    reasoning: raw.reasoning !== false,
    contextWindow:
      typeof raw.contextWindow === "number" && raw.contextWindow > 0
        ? raw.contextWindow
        : family === "claude"
          ? 200000
          : 1048576,
    maxTokens:
      typeof raw.maxTokens === "number" && raw.maxTokens > 0
        ? raw.maxTokens
        : 65536,
    supportedEfforts,
    defaultEffort,
    effortToSlug,
    rawSlugs: rawSlugs.length > 0 ? rawSlugs : Object.values(effortToSlug).filter(Boolean),
  };
}

/** 读取模型目录缓存；可选 ttlMs 过期判定，缺失/损坏/过期返回 null */
export function loadCachedCatalog(
  dataDir: string,
  ttlMs?: number,
): AgyModelCatalog | null {
  const file = path.join(dataDir, MODEL_CATALOG_FILE);
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isRecord(parsed) || !Array.isArray(parsed.models)) return null;
    const models = parsed.models
      .map(normalizeCachedModel)
      .filter((item): item is AgyFoldedModel => item !== null);
    if (models.length === 0) return null;
    const fetchedAt =
      typeof parsed.fetchedAt === "number" && Number.isFinite(parsed.fetchedAt)
        ? parsed.fetchedAt
        : 0;
    if (ttlMs !== undefined && ttlMs >= 0 && Date.now() - fetchedAt > ttlMs) {
      return null;
    }
    return {
      models,
      fetchedAt,
      source: "cache",
      agyVersion:
        typeof parsed.agyVersion === "string" ? parsed.agyVersion : undefined,
    };
  } catch (err) {
    // 缓存文件缺失（ENOENT）或 JSON 损坏时返回 null，由调用方回退实时探测/内置兜底
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      void err;
    }
    return null;
  }
}

/** 原子写入模型目录缓存 */
export function saveCachedCatalog(
  dataDir: string,
  catalog: AgyModelCatalog,
): void {
  const file = path.join(dataDir, MODEL_CATALOG_FILE);
  writeJsonAtomic(file, catalog);
}

/** 构造模型目录对象 */
export function createModelCatalog(
  models: AgyFoldedModel[],
  source: AgyModelCatalog["source"],
  agyVersion?: string,
): AgyModelCatalog {
  return {
    models,
    fetchedAt: Date.now(),
    source,
    ...(agyVersion ? { agyVersion } : {}),
  };
}

/**
 * 将折叠模型的真实 supportedEfforts 映射为 Pi ThinkingLevelMap：
 * - 有思考档位时：精确开放 supportedEfforts 中的档位（如 Neon/Hydrogen 含 xhigh），
 *   并将不支持的档位（off/minimal 及未开放的 xhigh/max）显式置为 null；
 * - 无思考档位时（如 Orchestrator 固定编排模型）：仅保留默认 high 单档，避免假档位或误导性 off。
 */
export function buildPiThinkingLevelMap(
  supportedEfforts: readonly AgyEffort[],
): ThinkingLevelMap {
  const supported = new Set(supportedEfforts);
  if (supported.size === 0) {
    return {
      off: null,
      minimal: null,
      low: null,
      medium: null,
      high: "high",
      xhigh: null,
      max: null,
    };
  }
  return {
    off: null,
    minimal: null,
    low: supported.has("low") ? "low" : null,
    medium: supported.has("medium") ? "medium" : null,
    high: supported.has("high") ? "high" : null,
    xhigh: supported.has("xhigh") ? "xhigh" : null,
    max: supported.has("max") ? "max" : null,
  };
}

/** 转换为 Pi registerProvider 所需的 models 数组（订阅额度，成本归零） */
export function toPiModelDefinitions(
  foldedModels: readonly AgyFoldedModel[],
): ProviderModelConfig[] {
  return foldedModels.map((model) => ({
    id: model.id,
    name: model.name,
    reasoning: true,
    thinkingLevelMap: buildPiThinkingLevelMap(model.supportedEfforts),
    input: ["text", "image"] as ("text" | "image")[],
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
    },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  }));
}

/**
 * Antigravity（agy CLI / ACP）可插拔 Pi 扩展 - 纯类型定义模块
 * 本文件仅包含类型与接口，不依赖任何第三方库或运行时模块。
 */

/** Antigravity 模型家族 */
export type AgyModelFamily = "gemini" | "claude";

/** Antigravity 思考档位（与 agy --effort / 模型 slug 后缀一致） */
export type AgyEffort = "low" | "medium" | "high" | "xhigh" | "max";

/** Pi 传入的 thinkingLevel 取值 */
export type AgyPiThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

/** 传输通道模式：ACP 持久连接优先，CLI 短进程兜底 */
export type AgyTransportMode = "acp" | "cli";

/** 用户配置的权限模式（follow 表示跟随 Pi 当前安全模式） */
export type AgyPermissionMode =
  | "follow"
  | "skip"
  | "auto"
  | "accept-edits"
  | "plan";

/** 实际传给 agy 的有效权限模式 */
export type AgyEffectivePermissionMode =
  | "skip"
  | "auto"
  | "accept-edits"
  | "plan";

/** agy 配额窗口：5 小时滚动 / 7 天周额度 */
export type AgyQuotaWindow = "5h" | "7d";

/** `agy models` 原始输出的一行 */
export interface AgyRawModelEntry {
  slug: string;
  name: string;
}

/**
 * 折叠后的 Antigravity 基础模型。
 * 例如 gemini-4-neon-{low,medium,high,xhigh} 折叠为 gemini-4-neon。
 */
export interface AgyFoldedModel {
  /** 折叠后的基础模型 ID（如 gemini-4-neon） */
  id: string;
  /** 展示名（去掉末尾 (Low)/(Medium)/... 后缀） */
  name: string;
  family: AgyModelFamily;
  /** Antigravity 模型均走推理通道，Pi 侧始终开启 reasoning */
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
  /** 该模型支持的档位，按 low < medium < high < xhigh < max 排序 */
  supportedEfforts: AgyEffort[];
  /** 默认档位；对于无档位后缀的独立模型仅作占位，不参与 slug 映射 */
  defaultEffort: AgyEffort;
  /** 档位到 agy 模型 slug 的映射 */
  effortToSlug: Partial<Record<AgyEffort, string>>;
  /** 折叠前对应的全部原始 slug */
  rawSlugs: string[];
}

/** 模型目录缓存（model-catalog.json） */
export interface AgyModelCatalog {
  models: AgyFoldedModel[];
  /** 上次成功获取的时间戳（epoch ms） */
  fetchedAt: number;
  source: "live" | "cache" | "fallback";
  /** 可选记录探测时的 agy 版本号 */
  agyVersion?: string;
}

/** 单个配额窗口桶 */
export interface AgyQuotaBucket {
  family: AgyModelFamily;
  window: AgyQuotaWindow;
  /** 剩余额度百分比（0-100） */
  remainingPercent: number;
  /** 重置时间（ISO 8601 字符串，缺失时为 null） */
  resetsAt: string | null;
  /** 原始窗口标签，例如 Weekly Limit Remaining */
  label?: string;
}

/** 某账号最近一次配额快照 */
export interface AgyQuotaSnapshot {
  fetchedAt: number;
  buckets: AgyQuotaBucket[];
  ok: boolean;
  /** 失败时的简要原因（不包含凭证） */
  error?: string;
}

/** 某账号在单个模型族上的冷却状态 */
export interface AgyFamilyCooldown {
  /** 冷却截止时间（epoch ms） */
  until: number;
  /** 首次触发时间（epoch ms） */
  since: number;
  /** 触发原因摘要 */
  reason: string;
  /** 连续失败次数，用于 5m → 15m → 30m 退避 */
  consecutiveCount: number;
}

/** Potentially 需要隔离环境的 Antigravity 账号 */
export interface AgyAccount {
  id: string;
  alias: string;
  /** 是否为零配置本机主账号 */
  isPrimary: boolean;
  enabled: boolean;
  /** 备用账号的独立隔离目录（primary 不使用） */
  accountDir?: string;
  /** 账号级代理地址（优先级高于全局配置） */
  proxyUrl?: string;
  /** 登录后尝试提取的邮箱/账号标识 */
  email?: string;
  /** 是否需要用户重新登录 */
  authRequired: boolean;
  /** 是否因 TOS 违规被熔断隔离 */
  tosIsolated: boolean;
  tosIsolatedAt?: number;
  tosIsolationReason?: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
  /** 最近一次成功登录时间（用于凭据变更后驱逐旧常驻连接） */
  lastLoginAt?: number;
  /** 最近一次失败摘要（已脱敏） */
  lastError?: string;
  lastFailureKind?: AgyFailureKind;
  /** 按模型族独立维护的冷却状态 */
  cooldowns: Partial<Record<AgyModelFamily, AgyFamilyCooldown>>;
  lastQuota?: AgyQuotaSnapshot;
}

/** 账号池持久化状态（accounts.json） */
export interface AgyPoolState {
  version: 1;
  preferredByFamily: Partial<Record<AgyModelFamily, string>>;
  accounts: AgyAccount[];
  updatedAt: number;
}

/** 账号选择结果，所有账号都在冷却时返回最早恢复时间 */
export interface AgyAccountSelection {
  account: AgyAccount | null;
  earliestResetAt: number | null;
  allCoolingDown: boolean;
  reason: string;
}

/** 运行时配置（config.json） */
export interface AgyRuntimeConfig {
  transport: AgyTransportMode;
  permissionMode: AgyPermissionMode;
  agyBin: string;
  proxyUrl: string;
  timeoutMs: number;
  printTimeout: string;
  addDirs: string[];
  modelsCacheTtlMs: number;
}

/** Pi 会话到 agy 会话的绑定 */
export interface AgySessionBinding {
  piSessionId: string;
  agyConversationId?: string;
  accountId?: string;
  modelId?: string;
  /** 已同步到 agy 上下文的 Pi 消息水位 */
  lastSyncedMsgCount: number;
  updatedAt: number;
  createdAt?: number;
}

/** 会话绑定仓库持久化状态（sessions.json） */
export interface AgySessionStore {
  version: 1;
  sessions: Record<string, AgySessionBinding>;
  updatedAt: number;
}

/** 从 agy 事件流录制下来的单个工具调用步骤 */
export interface AgyRecordedTool {
  id: string;
  /** 内部工具名，对应 agy_tool 的 args.tool */
  tool: string;
  /** 工具入参，对应 agy_tool 的 args.input */
  input: Record<string, unknown>;
  /** 工具类别，对应 agy_tool 的 args.kind */
  kind?: string;
  /** 人类可读标题，对应 agy_tool 的 args.title */
  title?: string;
  /** 只读回放输出 */
  output?: string;
  error?: string;
  status?: "pending" | "running" | "completed" | "error";
  startedAt?: number;
  finishedAt?: number;
}

/** 流式 token 用量 */
export interface AgyUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** 结束原因 */
export type AgyStopReason =
  | "end_turn"
  | "max_tokens"
  | "cancelled"
  | "error"
  | "tool_use"
  | "refusal";

/** 传输层解析后的统一流事件 */
export type AgyStreamEvent =
  | { type: "thinking"; text: string }
  | { type: "text"; text: string }
  | { type: "tool_call"; tool: AgyRecordedTool }
  | {
      type: "tool_result";
      toolId: string;
      output?: string;
      error?: string;
      isError?: boolean;
    }
  | { type: "usage"; usage: AgyUsage }
  | { type: "conversation"; conversationId: string }
  | {
      type: "done";
      stopReason: AgyStopReason;
      conversationId?: string;
      text?: string;
      usage?: AgyUsage;
    }
  | { type: "error"; message: string; code?: string; fatal?: boolean };

/** 错误分类枚举 */
export type AgyFailureKind =
  | "tos_violation"
  | "quota"
  | "effort_unsupported"
  | "network"
  | "auth"
  | "context_overflow"
  | "other";

/** 错误分类结果，驱动号池冷却、换号或熔断 */
export interface AgyFailureClassification {
  kind: AgyFailureKind;
  retryable: boolean;
  /** TOS 违规时为 true：隔离当前账号且禁止自动故障切换 */
  haltFailover: boolean;
  /** 是否需要标记账号重新登录 */
  markAuthRequired: boolean;
  /** 可解析出的配额重置时间（epoch ms） */
  resetAt?: number;
  /** 可解析出的 retry-after 毫秒数 */
  retryAfterMs?: number;
  /** 面向用户的中文摘要（不包含凭证） */
  summary: string;
  /** 命中的关键字片段 */
  matched?: string;
}

/** 引导式官方登录结果 */
export interface AgyLoginResult {
  accountId: string;
  success: boolean;
  authUrl: string | null;
  email: string | null;
  exitCode: number | null;
  message: string;
}

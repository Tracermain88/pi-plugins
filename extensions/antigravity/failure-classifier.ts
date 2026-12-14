/**
 * Antigravity 错误分类器：TOS 熔断、配额冷却、effort 降级、网络抖动、真实登出、上下文溢出。
 */

import { redactSensitiveText, sanitizeArg } from "./config";
import type { AgyFailureClassification } from "./types";

function parseRetryAfterMs(text: string): number | undefined {
  const match = text.match(
    /(?:retry[-_ ]?after|retry\s+in|retry\s+after|请?等待)\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:onds?)?|m|min(?:utes?)?|h|hours?|小时|分钟|秒)?/i,
  );
  if (!match) return undefined;
  const value = Number.parseFloat(match[1]);
  if (!Number.isFinite(value) || value < 0) return undefined;
  const unit = (match[2] ?? "s").toLowerCase();
  if (unit === "ms" || unit.startsWith("millisecond")) return Math.round(value);
  if (unit === "m" || unit.startsWith("min") || unit === "分钟") return Math.round(value * 60_000);
  if (unit === "h" || unit.startsWith("hour") || unit === "小时") return Math.round(value * 3_600_000);
  return Math.round(value * 1000);
}

function parseAbsoluteResetAt(text: string): number | undefined {
  const isoMatch = text.match(
    /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/,
  );
  if (isoMatch) {
    const raw = isoMatch[0].replace(" ", "T");
    let timestamp = Date.parse(raw);
    if (!Number.isFinite(timestamp) && !/(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
      timestamp = Date.parse(`${raw}Z`);
    }
    if (Number.isFinite(timestamp)) return timestamp;
  }
  // 兼容 HTTP Retry-After 的 RFC 1123 日期格式（如 Wed, 21 Oct 2026 07:28:00 GMT）
  const httpDateMatch = text.match(
    /(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT/i,
  );
  if (httpDateMatch) {
    const timestamp = Date.parse(httpDateMatch[0]);
    if (Number.isFinite(timestamp)) return timestamp;
  }
  return undefined;
}

/** 将原始错误文本分类为驱动号池策略的结构化结果 */
export function classifyFailure(
  rawMessage: string,
  exitCode?: number | null,
): AgyFailureClassification {
  const text = sanitizeArg(rawMessage ?? "").trim();
  const exitHint = typeof exitCode === "number" ? `（退出码 ${exitCode}）` : "";

  const tosMatch = text.match(
    /TOS_VIOLATION|terms of service|account (?:has been )?suspended|account disabled/i,
  );
  if (tosMatch) {
    return {
      kind: "tos_violation",
      retryable: false,
      haltFailover: true,
      markAuthRequired: false,
      summary: `Antigravity 账号因违反服务条款被停用，已熔断并禁止自动故障切换${exitHint}`,
      matched: tosMatch[0],
    };
  }

  const effortMention =
    /\b(?:effort|thinking[_\s-]?level|reasoning[_\s-]?effort|thought[_\s-]?level)\b/i.test(text);
  const unsupportedMention =
    /\b(?:unsupported|not supported|not valid|invalid|unknown|unrecognized|rejected|out of range|invalid_argument)\b/i.test(text);
  if (effortMention && unsupportedMention) {
    const effortMatch = text.match(
      /(?:effort|thinking[_\s-]?level|reasoning[_\s-]?effort|thought[_\s-]?level)/i,
    );
    return {
      kind: "effort_unsupported",
      retryable: true,
      haltFailover: false,
      markAuthRequired: false,
      summary: "当前模型不支持请求的思考档位，将自动降级档位重试",
      matched: effortMatch?.[0],
    };
  }

  const quotaMatch = text.match(
    /(?:^|[^\d])429(?:[^\d]|$)|RESOURCE_EXHAUSTED|rate[ _-]?limit|quota[ _-]?(?:exceeded|exhausted)|limit reached|too many requests/i,
  );
  if (quotaMatch) {
    const retryAfterMs = parseRetryAfterMs(text);
    const absoluteResetAt = parseAbsoluteResetAt(text);
    const resetAt =
      absoluteResetAt ??
      (retryAfterMs !== undefined ? Date.now() + retryAfterMs : undefined);
    return {
      kind: "quota",
      retryable: true,
      haltFailover: false,
      markAuthRequired: false,
      ...(resetAt !== undefined ? { resetAt } : {}),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      summary: "Antigravity 订阅配额或速率限制已耗尽，将在冷却后恢复或切换备用账号",
      matched: quotaMatch[0],
    };
  }

  const networkMatch = text.match(
    /\b(?:ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|ECONNABORTED|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH)\b|socket hang up|fetch failed|\bTLS\b|\bSSL\b|proxy|network error|connection reset|connection refused|timed? ?out/i,
  );
  if (networkMatch) {
    return {
      kind: "network",
      retryable: true,
      haltFailover: false,
      markAuthRequired: false,
      summary: "Antigravity 网络连接或代理抖动，未标记重新登录，可稍后重试",
      matched: networkMatch[0],
    };
  }

  const authMatch = text.match(
    /UNAUTHENTICATED|not logged in|login required|invalid_grant|re-?authenticate|authentication required|invalid credentials|token (?:has )?expired|please log ?in|未登录/i,
  );
  if (authMatch) {
    return {
      kind: "auth",
      retryable: false,
      haltFailover: false,
      markAuthRequired: true,
      summary: "Antigravity 登录状态已失效，需要重新登录该账号",
      matched: authMatch[0],
    };
  }

  const contextMatch = text.match(
    /context length|context window|token limit|exceeds maximum|prompt is too long|maximum context|too many tokens/i,
  );
  if (contextMatch) {
    return {
      kind: "context_overflow",
      retryable: false,
      haltFailover: false,
      markAuthRequired: false,
      summary: "请求超出 Antigravity 模型上下文窗口限制",
      matched: contextMatch[0],
    };
  }

  const brief = redactSensitiveText(text.replace(/\s+/g, " ").trim()).slice(0, 200);
  return {
    kind: "other",
    retryable: false,
    haltFailover: false,
    markAuthRequired: false,
    summary: brief ? `Antigravity 调用失败：${brief}` : `Antigravity 调用失败${exitHint}`,
  };
}

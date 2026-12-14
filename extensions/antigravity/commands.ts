/**
 * Antigravity /agy 命令族：status / models / quota / pool / mode / transport / session / help
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { listAccounts } from "./accounts";
import { mapPiSafetyModeToAgy, redactSensitiveText, saveConfig } from "./config";
import { fetchAccountQuota } from "./quota";
import { clearSessionBinding, getSessionBinding } from "./session-store";
import { refreshAntigravityCatalog, type AntigravityRuntime } from "./provider";
import {
  buildStatusReport,
  currentPiSessionId,
  formatModelsSummary,
  formatTime,
  parsePermissionMode,
  parseTransportMode,
  resolveAccountRef,
  splitCommandArgs,
} from "./command-helpers";
import { handlePoolCommand } from "./command-pool";
import { syncRuntimeFromDisk } from "./provider-runtime";
import type { AgyAccount } from "./types";

export { splitCommandArgs } from "./command-helpers";

/** 处理 /agy 子命令（导出便于测试/复用） */
export async function handleAgyCommand(
  args: string,
  ctx: ExtensionCommandContext,
  runtime: AntigravityRuntime,
): Promise<void> {
  syncRuntimeFromDisk(runtime);
  const tokens = splitCommandArgs(args ?? "");
  const sub = (tokens[0] ?? "status").toLowerCase();
  const notify = (message: string, type: "info" | "warning" | "error" = "info") => {
    ctx.ui.notify(message, type);
  };

  try {
    if (sub === "status") {
      notify(buildStatusReport(runtime, ctx), "info");
      return;
    }

    if (sub === "models") {
      const action = (tokens[1] ?? "").toLowerCase();
      if (action === "refresh") {
        notify("正在刷新 Antigravity 模型目录（agy models）...", "info");
        const catalog = await refreshAntigravityCatalog(runtime, {
          allowNetwork: true,
          force: true,
          signal: ctx.signal,
        });
        runtime.reregisterProvider?.();
        notify(formatModelsSummary(runtime), "info");
        void catalog;
        return;
      }
      if (action && action !== "list") {
        notify("用法：/agy models [refresh]", "warning");
        return;
      }
      notify(formatModelsSummary(runtime), "info");
      return;
    }

    if (sub === "quota") {
      const targetRef = tokens[1] ?? "";
      const accounts = listAccounts(runtime.dataDir);
      let targets: AgyAccount[];
      if (targetRef.toLowerCase() === "all") {
        targets = accounts;
      } else if (targetRef) {
        targets = [resolveAccountRef(runtime.dataDir, targetRef)];
      } else {
        const piSessionId = runtime.piSessionId || currentPiSessionId(ctx);
        const binding = piSessionId
          ? getSessionBinding(runtime.dataDir, piSessionId, runtime.persistSession !== false)
          : null;
        const target =
          (binding?.accountId
            ? accounts.find((account) => account.id === binding.accountId)
            : undefined) ??
          accounts.find((account) => account.isPrimary) ??
          accounts[0];
        targets = target ? [target] : [];
      }
      if (targets.length === 0) {
        notify("未找到任何 Antigravity 账号。", "warning");
        return;
      }
      notify(`正在查询 Antigravity 配额（${targets.map((a) => a.id).join(", ")}）...`, "info");
      const sections: string[] = [];
      const errors: string[] = [];
      for (const account of targets) {
        try {
          const summary = await fetchAccountQuota(
            account,
            runtime.config,
            runtime.dataDir,
            ctx.signal,
          );
          sections.push(summary);
        } catch (err) {
          errors.push(
            `${account.id}: ${redactSensitiveText(err instanceof Error ? err.message : String(err))}`,
          );
        }
      }
      if (sections.length > 0) notify(sections.join("\n\n"), "info");
      if (errors.length > 0) notify(`配额查询失败：\n${errors.join("\n")}`, "warning");
      return;
    }

    if (sub === "pool") {
      await handlePoolCommand(tokens, ctx, runtime, notify);
      return;
    }

    if (sub === "mode") {
      const value = tokens[1];
      if (!value) {
        const effective = mapPiSafetyModeToAgy(runtime.piSafetyMode, runtime.config.permissionMode);
        notify(
          `当前权限模式：${runtime.config.permissionMode}（Pi 安全模式=${runtime.piSafetyMode} → 有效 agy 模式=${effective}）`,
          "info",
        );
        return;
      }
      const mode = parsePermissionMode(value);
      const saved = saveConfig({ ...runtime.config, permissionMode: mode }, runtime.dataDir);
      runtime.config = saved;
      const effective = mapPiSafetyModeToAgy(runtime.piSafetyMode, saved.permissionMode);
      const constrained =
        saved.permissionMode !== "follow" && effective !== saved.permissionMode;
      const suffix = constrained
        ? `；受 Pi 当前安全模式 ${runtime.piSafetyMode} 上限约束，实际不会突破该安全边界`
        : "";
      notify(
        `Antigravity 权限模式已设为 ${saved.permissionMode}（当前有效模式：${effective}）${suffix}`,
        "info",
      );
      runtime.syncStatusUi?.(ctx);
      return;
    }

    if (sub === "transport") {
      const value = tokens[1];
      if (!value) {
        notify(
          `当前传输模式：${runtime.config.transport}（acp = 持久连接优先并自动回退 cli；cli = 短进程 stream-json）`,
          "info",
        );
        return;
      }
      const transport = parseTransportMode(value);
      const saved = saveConfig({ ...runtime.config, transport }, runtime.dataDir);
      runtime.config = saved;
      if (saved.transport === "cli" && runtime.acpPool.size > 0) {
        runtime.acpPool.closeAll();
      }
      notify(`Antigravity 传输模式已设为 ${saved.transport}`, "info");
      runtime.syncStatusUi?.(ctx);
      return;
    }

    if (sub === "session") {
      const action = (tokens[1] ?? "info").toLowerCase();
      const piSessionId = currentPiSessionId(ctx) || runtime.piSessionId;
      const persist = runtime.persistSession !== false;
      if (!piSessionId) {
        notify("当前无法获取 Pi 会话 ID。", "warning");
        return;
      }
      if (action === "clear") {
        const cleared = clearSessionBinding(runtime.dataDir, piSessionId, persist);
        notify(
          cleared
            ? `已清除当前会话的 agy 绑定（${piSessionId}）`
            : "当前会话尚无 agy 绑定。",
          "info",
        );
        return;
      }
      if (action !== "info") {
        notify("用法：/agy session [info|clear]", "warning");
        return;
      }
      const binding = getSessionBinding(runtime.dataDir, piSessionId, persist);
      if (!binding) {
        notify(`当前会话尚未绑定 agy 会话（Pi 会话 ${piSessionId}）。`, "info");
        return;
      }
      notify(
        [
          "Antigravity 会话绑定",
          `Pi 会话：${binding.piSessionId}`,
          `agy 会话：${binding.agyConversationId ?? "无"}`,
          `账号：${binding.accountId ?? "未记录"}`,
          `模型：${binding.modelId ?? "未记录"}`,
          `已同步水位：${binding.lastSyncedMsgCount}`,
          `更新时间：${formatTime(binding.updatedAt)}`,
        ].join("\n"),
        "info",
      );
      return;
    }

    if (sub === "help") {
      notify(
        [
          "Antigravity (/agy) 命令帮助",
          "/agy status — 查看传输/安全模式、账号、模型、会话与代理状态",
          "/agy models [refresh] — 查看或在线刷新 agy 模型目录",
          "/agy quota [accountId|all] — 查询 5h/7d 配额",
          "/agy pool [list] — 查看号池",
          "/agy pool add <别名> [代理URL] — 新增备用隔离账号",
          "/agy pool login <id|别名> — 引导官方 agy 登录（交互式粘贴授权码）",
          "/agy pool use <id|别名|default|clear> [gemini|claude] — 设置/恢复模型族偏好账号",
          "/agy pool enable|disable|remove <id|别名> — 管理账号（即时驱逐连接）",
          "/agy pool proxy <id|别名> <url|clear> — 设置/清除账号代理（即时驱逐连接）",
          "/agy pool clear-cooldown [id|别名] — 清除冷却与 TOS 隔离标记",
          "/agy mode [follow|skip|auto|accept-edits|plan] — 设置权限模式",
          "/agy transport [acp|cli] — 设置传输模式",
          "/agy session [info|clear] — 查看/清除当前会话 agy 绑定",
        ].join("\n"),
        "info",
      );
      return;
    }

    notify(`未知子命令：${sub}。输入 /agy help 查看全部命令。`, "warning");
  } catch (err) {
    const message = redactSensitiveText(err instanceof Error ? err.message : String(err));
    notify(`Antigravity 命令执行失败：${message}`, "error");
  }
}

/** 向 Pi ExtensionAPI 注册 /agy 命令 */
export function registerAgyCommands(pi: ExtensionAPI, runtime: AntigravityRuntime): void {
  pi.registerCommand("agy", {
    description: "Antigravity (agy) 状态、模型、配额、号池、权限模式与传输模式管理",
    handler: async (args, ctx) => {
      await handleAgyCommand(args, ctx, runtime);
    },
  });
}

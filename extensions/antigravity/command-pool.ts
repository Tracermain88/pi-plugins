/**
 * /agy pool 子命令处理器：号池增删改查、代理变更即时驱逐连接、
 * 支持 default/clear 恢复默认路由，以及交互式粘贴授权码登录闭环。
 */

import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
  addAccount,
  clearCooldowns,
  launchGuidedLogin,
  removeAccount,
  resolveAccountIsolationDirs,
  setAccountEnabled,
  setAccountProxy,
  setPreferredAccount,
} from "./accounts";
import {
  formatPoolList,
  formatProxy,
  parseFamily,
  resolveAccountRef,
  resolveCurrentFamily,
} from "./command-helpers";
import type { AntigravityRuntime } from "./provider";

type NotifyFn = (message: string, type?: "info" | "warning" | "error") => void;

export async function handlePoolCommand(
  tokens: string[],
  ctx: ExtensionCommandContext,
  runtime: AntigravityRuntime,
  notify: NotifyFn,
): Promise<void> {
  const action = (tokens[1] ?? "list").toLowerCase();
  if (action === "list") {
    notify(formatPoolList(runtime), "info");
    return;
  }
  if (action === "add") {
    const alias = tokens[2];
    if (!alias) {
      notify("用法：/agy pool add <别名> [代理URL]", "warning");
      return;
    }
    const account = addAccount(runtime.dataDir, alias, tokens[3]);
    notify(
      `已新增备用账号：${account.alias}（${account.id}）${account.proxyUrl ? `，代理 ${formatProxy(account.proxyUrl)}` : ""}\n下一步：/agy pool login ${account.id}`,
      "info",
    );
    runtime.syncStatusUi?.(ctx);
    return;
  }
  if (action === "login") {
    const ref = tokens[2];
    if (!ref) {
      notify("用法：/agy pool login <id|别名>", "warning");
      return;
    }
    const account = resolveAccountRef(runtime.dataDir, ref);
    if (!ctx.hasUI) {
      const dirs = resolveAccountIsolationDirs(account, runtime.dataDir);
      notify(
        [
          `当前环境无交互界面（hasUI=false），已安全中止账号 ${account.alias}（${account.id}）的交互登录。`,
          "手动登录指引：",
          `1. 在支持 TUI 或 Pi Shell RPC 弹窗的会话中重新执行 /agy pool login ${account.id}`,
          "2. 或在终端中使用该账号隔离环境手动运行官方登录：",
          `   agy acp --login --gemini-dir "${dirs.geminiDir}" --app-data-dir "${dirs.appDataDir}"`,
          `   账号隔离目录：${dirs.homeDir}`,
        ].join("\n"),
        "warning",
      );
      return;
    }
    notify(`正在启动官方 agy 登录流程：${account.alias}（${account.id}）...`, "info");
    const result = await launchGuidedLogin(
      account,
      runtime.config,
      runtime.dataDir,
      ctx.signal,
      (url) => {
        ctx.ui.notify(`请在浏览器打开登录链接：${url}`, "info");
      },
      async ({ authUrl }) => {
        const placeholder = authUrl
          ? `请在浏览器打开以下链接登录，然后粘贴授权码：\n${authUrl}`
          : "请粘贴浏览器登录后的授权码或回调 URL";
        const answer = await ctx.ui.input(
          "粘贴 Antigravity 授权码或回调 URL",
          placeholder,
          { signal: ctx.signal },
        );
        return answer ?? null;
      },
    );
    if (result.success) {
      runtime.acpPool?.closeByAccount?.(account.id);
      notify(
        `账号 ${account.alias}（${result.accountId}）登录成功${result.email ? ` · ${result.email}` : ""}`,
        "info",
      );
      runtime.syncStatusUi?.(ctx);
    } else {
      notify(`账号 ${account.alias}（${result.accountId}）登录失败：${result.message}`, "error");
    }
    return;
  }
  if (action === "use") {
    const ref = tokens[2];
    if (!ref) {
      notify("用法：/agy pool use <id|别名|default|clear> [gemini|claude]", "warning");
      return;
    }
    const family = tokens[3] ? parseFamily(tokens[3]) : resolveCurrentFamily(ctx, runtime);
    const normalizedRef = ref.trim().toLowerCase();
    if (normalizedRef === "default" || normalizedRef === "clear" || normalizedRef === "-") {
      setPreferredAccount(runtime.dataDir, family, null);
      notify(`已恢复 ${family} 模型族默认账号路由顺序（primary 优先）`, "info");
      runtime.syncStatusUi?.(ctx);
      return;
    }
    const account = resolveAccountRef(runtime.dataDir, ref);
    setPreferredAccount(runtime.dataDir, family, account.id);
    notify(`已将 ${family} 模型族偏好账号设为 ${account.alias}（${account.id}）`, "info");
    runtime.syncStatusUi?.(ctx);
    return;
  }
  if (action === "enable" || action === "disable") {
    const ref = tokens[2];
    if (!ref) {
      notify(`用法：/agy pool ${action} <id|别名>`, "warning");
      return;
    }
    const account = resolveAccountRef(runtime.dataDir, ref);
    setAccountEnabled(runtime.dataDir, account.id, action === "enable");
    if (action === "disable") {
      runtime.acpPool?.closeByAccount?.(account.id);
    }
    notify(`账号 ${account.alias}（${account.id}）已${action === "enable" ? "启用" : "停用"}`, "info");
    runtime.syncStatusUi?.(ctx);
    return;
  }
  if (action === "remove") {
    const ref = tokens[2];
    if (!ref) {
      notify("用法：/agy pool remove <id|别名>", "warning");
      return;
    }
    const account = resolveAccountRef(runtime.dataDir, ref);
    if (account.isPrimary) throw new Error("内置主账号 primary 禁止删除");
    const removed = removeAccount(runtime.dataDir, account.id);
    if (removed) {
      runtime.acpPool?.closeByAccount?.(account.id);
    }
    notify(
      removed
        ? `已移除账号 ${account.alias}（${account.id}）`
        : `未找到账号：${account.id}`,
      removed ? "info" : "warning",
    );
    runtime.syncStatusUi?.(ctx);
    return;
  }
  if (action === "proxy") {
    const ref = tokens[2];
    const url = tokens[3];
    if (!ref || !url) {
      notify("用法：/agy pool proxy <id|别名> <url|clear>", "warning");
      return;
    }
    const account = resolveAccountRef(runtime.dataDir, ref);
    const clearing = url.toLowerCase() === "clear" || url === "-";
    const updated = setAccountProxy(runtime.dataDir, account.id, clearing ? null : url);
    // 代理变更立即驱逐该账号旧常驻进程，确保新连接使用新代理环境
    runtime.acpPool?.closeByAccount?.(account.id);
    notify(
      clearing
        ? `已清除账号 ${updated.alias}（${updated.id}）的代理`
        : `已设置账号 ${updated.alias}（${updated.id}）代理：${formatProxy(updated.proxyUrl)}`,
      "info",
    );
    runtime.syncStatusUi?.(ctx);
    return;
  }
  if (action === "clear-cooldown") {
    const ref = tokens[2];
    const target = ref ? resolveAccountRef(runtime.dataDir, ref).id : undefined;
    clearCooldowns(runtime.dataDir, target);
    notify(
      target
        ? `已清除账号 ${target} 的冷却与 TOS 隔离标记`
        : "已清除全部账号的冷却与 TOS 隔离标记",
      "info",
    );
    runtime.syncStatusUi?.(ctx);
    return;
  }
  notify(
    "用法：/agy pool [list|add <别名> [代理URL]|login <id|别名>|use <id|别名|default|clear> [gemini|claude]|enable|disable|remove|proxy|clear-cooldown]",
    "warning",
  );
}

/**
 * Antigravity 可插拔 Pi 扩展自动化测试集（node:test + node:assert/strict）
 * 覆盖：模型折叠、配额解析、多账号池并发锁/冷却/熔断、跨厂商上下文交接、
 * 回放录制与 AbortSignal 级联中止、CLI/ACP 协议解析与安全模式映射。
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { registerHooks } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EXT_DIR = path.resolve(TEST_DIR, "../extensions/antigravity");
const PI_AI_COMPAT_CANDIDATES = [
  process.env.PI_AI_COMPAT_PATH || "",
  "D:/aiwork/dev-env/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/compat.js",
  path.resolve(EXT_DIR, "../../node_modules/@earendil-works/pi-ai/dist/compat.js"),
].filter((item) => item.length > 0);
const TYPEBOX_COMPAT_CANDIDATES = [
  process.env.TYPEBOX_COMPAT_PATH || "",
  "D:/aiwork/dev-env/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/typebox/build/index.mjs",
  path.resolve(EXT_DIR, "../../node_modules/typebox/build/index.mjs"),
].filter((item) => item.length > 0);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@earendil-works/pi-ai") {
      for (const candidate of PI_AI_COMPAT_CANDIDATES) {
        if (fs.existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    if (specifier === "typebox") {
      for (const candidate of TYPEBOX_COMPAT_CANDIDATES) {
        if (fs.existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true };
        }
      }
    }
    try {
      return nextResolve(specifier, context);
    } catch (err) {
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !path.extname(specifier)
      ) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw err;
    }
  },
});

const modelsMod = await import(pathToFileURL(path.join(EXT_DIR, "models.ts")).href);
const quotaMod = await import(pathToFileURL(path.join(EXT_DIR, "quota.ts")).href);
const accountsMod = await import(pathToFileURL(path.join(EXT_DIR, "accounts.ts")).href);
const configMod = await import(pathToFileURL(path.join(EXT_DIR, "config.ts")).href);
const promptMod = await import(pathToFileURL(path.join(EXT_DIR, "prompt-builder.ts")).href);
const replayMod = await import(pathToFileURL(path.join(EXT_DIR, "replay-store.ts")).href);
const cliMod = await import(pathToFileURL(path.join(EXT_DIR, "cli-transport.ts")).href);
const acpMod = await import(pathToFileURL(path.join(EXT_DIR, "acp-transport.ts")).href);
const providerMod = await import(pathToFileURL(path.join(EXT_DIR, "provider.ts")).href);
const sessionStoreMod = await import(pathToFileURL(path.join(EXT_DIR, "session-store.ts")).href);
const commandsMod = await import(pathToFileURL(path.join(EXT_DIR, "commands.ts")).href);
const indexMod = await import(pathToFileURL(path.join(EXT_DIR, "index.ts")).href);
const providerRuntimeMod = await import(pathToFileURL(path.join(EXT_DIR, "provider-runtime.ts")).href);

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (err) {
    void err;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// 1. 模型解析与思考档折叠
// ---------------------------------------------------------------------------
test("models: 21 raw slugs 折叠为 8 个基础模型并正确生成档位与降级序列", () => {
  const raw21 = [
    ...modelsMod.FALLBACK_RAW_MODELS,
    { slug: "gemini-4-neon-max", name: "Gemini 4 Neon (Max)" },
  ];
  assert.equal(raw21.length, 21);
  const folded = modelsMod.foldRawModels(raw21);
  assert.equal(folded.length, 8);

  const neon = folded.find((item: any) => item.id === "gemini-4-neon");
  assert.ok(neon);
  assert.deepEqual(neon.supportedEfforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(neon.effortToSlug.low, "gemini-4-neon-low");
  assert.equal(neon.effortToSlug.medium, "gemini-4-neon-medium");
  assert.equal(neon.effortToSlug.high, "gemini-4-neon-high");
  assert.equal(neon.effortToSlug.xhigh, "gemini-4-neon-xhigh");
  assert.equal(neon.effortToSlug.max, "gemini-4-neon-max");
  assert.equal(neon.family, "gemini");

  const opus = folded.find((item: any) => item.id === "claude-opus-5-5");
  assert.ok(opus);
  assert.equal(opus.family, "claude");
  assert.deepEqual(opus.supportedEfforts, ["low", "medium", "high"]);

  const orch = folded.find((item: any) => item.id === "gemini-pro-orchestrator");
  assert.ok(orch);
  assert.deepEqual(orch.supportedEfforts, []);
  assert.deepEqual(modelsMod.resolveEffortSequence(orch, "high"), []);
  assert.equal(modelsMod.resolveCliModelSlug(orch, null), "gemini-pro-orchestrator");

  assert.deepEqual(modelsMod.resolveEffortSequence(neon, "high"), [
    "high",
    "medium",
    "low",
    "xhigh",
    "max",
  ]);
  const carbon = folded.find((item: any) => item.id === "gemini-4-carbon");
  assert.deepEqual(modelsMod.resolveEffortSequence(carbon, "xhigh"), ["high", "medium", "low"]);
  assert.deepEqual(modelsMod.resolveEffortSequence(carbon, "low"), ["low", "medium", "high"]);
  assert.equal(modelsMod.resolveCliModelSlug(neon, "xhigh"), "gemini-4-neon-xhigh");

  const parsed = modelsMod.parseAgyModelsOutput(
    [
      "Fetching available models...",
      "gemini-4-neon-high\tGemini 4 Neon (High)",
      "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
      "warning something",
    ].join("\n"),
  );
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].slug, "gemini-4-neon-high");

  const piModels = modelsMod.toPiModelDefinitions(folded);
  assert.equal(piModels.length, 8);
  assert.equal(piModels.every((item: any) => item.reasoning === true), true);
});

// ---------------------------------------------------------------------------
// 2. /usage 5h/7d 配额解析
// ---------------------------------------------------------------------------
test("quota: 解析 Gemini/Claude 的 5h 与 7d 配额表格行", () => {
  const sample = [
    "Fetching usage...",
    "Gemini Models\tWeekly Limit Remaining\t27%\t2026-12-18T01:13:57Z",
    "Gemini Models\tFive Hour Limit Remaining\t81%\t2026-12-14T12:00:00Z",
    "Claude and GPT models\tFive Hour Limit Remaining\t75%\t2026-12-14T17:39:32Z",
    "Claude and GPT models\tWeekly Limit Remaining\t60%\t2026-12-20T00:00:00Z",
  ].join("\n");
  const buckets = quotaMod.parseUsageOutput(sample);
  assert.equal(buckets.length, 4);
  const geminiWeekly = buckets.find((b: any) => b.family === "gemini" && b.window === "7d");
  assert.ok(geminiWeekly);
  assert.equal(geminiWeekly.remainingPercent, 27);
  assert.equal(geminiWeekly.resetsAt, "2026-12-18T01:13:57Z");
  assert.match(geminiWeekly.label, /Weekly/);
  const claudeFive = buckets.find((b: any) => b.family === "claude" && b.window === "5h");
  assert.ok(claudeFive);
  assert.equal(claudeFive.remainingPercent, 75);
  assert.equal(claudeFive.resetsAt, "2026-12-14T17:39:32Z");

  const summary = quotaMod.formatQuotaSummary([
    {
      id: "primary",
      alias: "本机主账号",
      isPrimary: true,
      enabled: true,
      authRequired: false,
      tosIsolated: false,
      createdAt: 1,
      updatedAt: 2,
      cooldowns: {},
      lastQuota: { fetchedAt: Date.now(), buckets, ok: true },
    },
  ]);
  assert.match(summary, /5 小时滚动额度/);
  assert.match(summary, /7 天周额度/);
  assert.match(summary, /27%/);
});

// ---------------------------------------------------------------------------
// 3. 多账号池：锁并发、主账号保护、按模型族冷却、TOS 熔断、网络抖动
// ---------------------------------------------------------------------------
test("accounts: 主账号保护、按模型族独立冷却轮转、粘性命中、TOS 熔断与网络抖动分类", () => {
  const dir = makeTempDir("agy-accounts-");
  try {
    const initial = accountsMod.listAccounts(dir);
    assert.equal(initial.length, 1);
    assert.equal(initial[0].id, "primary");
    assert.equal(initial[0].isPrimary, true);
    assert.throws(() => accountsMod.removeAccount(dir, "primary"), /禁止删除/);

    const accA = accountsMod.addAccount(dir, "备用A");
    const accB = accountsMod.addAccount(dir, "备用B");
    assert.notEqual(accA.id, accB.id);
    assert.ok(fs.existsSync(accA.accountDir));
    assert.equal(accountsMod.listAccounts(dir).length, 3);
    assert.equal(accountsMod.removeAccount(dir, accB.id), true);
    assert.equal(accountsMod.listAccounts(dir).length, 2);

    // 粘性命中
    const sticky = accountsMod.selectAccount(dir, "gemini", { pinnedAccountId: accA.id });
    assert.equal(sticky.account?.id, accA.id);

    // 配额 429 冷却仅影响 gemini 族，不影响 claude 族（主账号验证 authRequired 保持 false）
    const quotaFailure = accountsMod.classifyFailure("HTTP 429 RESOURCE_EXHAUSTED retry-after: 120s");
    assert.equal(quotaFailure.kind, "quota");
    accountsMod.recordAccountFailure(dir, "primary", "gemini", quotaFailure);
    const primaryQuota = accountsMod.getAccount(dir, "primary");
    assert.ok(primaryQuota.cooldowns.gemini);
    assert.equal(primaryQuota.cooldowns.claude, undefined);
    assert.equal(primaryQuota.authRequired, false);

    const geminiSelection = accountsMod.selectAccount(dir, "gemini");
    assert.equal(geminiSelection.account?.id, accA.id);
    const pinnedPrimaryGemini = accountsMod.selectAccount(dir, "gemini", { pinnedAccountId: "primary" });
    assert.equal(pinnedPrimaryGemini.account?.id, accA.id);
    const claudeSelection = accountsMod.selectAccount(dir, "claude", { pinnedAccountId: "primary" });
    assert.equal(claudeSelection.account?.id, "primary");

    // 全部冷却时返回最早恢复时间
    accountsMod.recordAccountFailure(dir, accA.id, "gemini", quotaFailure);
    const allCooling = accountsMod.selectAccount(dir, "gemini");
    assert.equal(allCooling.account, null);
    assert.equal(allCooling.allCoolingDown, true);
    assert.ok(typeof allCooling.earliestResetAt === "number");
    accountsMod.clearCooldowns(dir);
    assert.deepEqual(accountsMod.getAccount(dir, "primary").cooldowns, {});
    assert.deepEqual(accountsMod.getAccount(dir, accA.id).cooldowns, {});

    // 网络抖动绝不误判登出、不产生冷却（使用主账号验证 authRequired 保持 false）
    const netFailure = accountsMod.classifyFailure("ECONNRESET socket hang up through proxy");
    assert.equal(netFailure.kind, "network");
    assert.equal(netFailure.markAuthRequired, false);
    accountsMod.recordAccountFailure(dir, "primary", "claude", netFailure);
    const primaryNet = accountsMod.getAccount(dir, "primary");
    assert.equal(primaryNet.authRequired, false);
    assert.equal(primaryNet.cooldowns.claude, undefined);

    // 真实登出才标记 authRequired（先清除主账号标记以免影响后续 TOS 断言）
    const authFailure = accountsMod.classifyFailure("UNAUTHENTICATED please login again");
    assert.equal(authFailure.kind, "auth");
    assert.equal(authFailure.markAuthRequired, true);
    accountsMod.recordAccountFailure(dir, accA.id, "claude", authFailure);
    assert.equal(accountsMod.getAccount(dir, accA.id).authRequired, true);

    // effort 不支持分类与 TOS 熔断
    const effortFailure = accountsMod.classifyFailure("unsupported effort level xhigh");
    assert.equal(effortFailure.kind, "effort_unsupported");
    const tosFailure = accountsMod.classifyFailure("TOS_VIOLATION account suspended");
    assert.equal(tosFailure.kind, "tos_violation");
    assert.equal(tosFailure.haltFailover, true);
    accountsMod.recordAccountFailure(dir, accA.id, "gemini", tosFailure);
    assert.equal(accountsMod.getAccount(dir, accA.id).tosIsolated, true);
    accountsMod.recordAccountFailure(dir, "primary", "gemini", tosFailure);
    const none = accountsMod.selectAccount(dir, "gemini");
    assert.equal(none.account, null);
    assert.match(none.reason, /TOS|账号/);
  } finally {
    cleanupDir(dir);
  }
});

test("accounts: 多进程并发读写号池不会损坏 accounts.json（跨进程文件锁）", async () => {
  const dir = makeTempDir("agy-accounts-concurrent-");
  try {
    const accountsModuleUrl = pathToFileURL(path.join(EXT_DIR, "accounts.ts")).href;
    const workerCode = `
      import { registerHooks } from "node:module";
      import * as path from "node:path";
      registerHooks({
        resolve(specifier, context, nextResolve) {
          try { return nextResolve(specifier, context); }
          catch (err) {
            if ((specifier.startsWith("./") || specifier.startsWith("../")) && !path.extname(specifier)) {
              return nextResolve(specifier + ".ts", context);
            }
            throw err;
          }
        }
      });
      const accounts = await import(${JSON.stringify(accountsModuleUrl)});
      const dir = process.env.AGY_TEST_DIR;
      const alias = process.env.AGY_TEST_ALIAS;
      for (let i = 0; i < 4; i++) {
        const account = accounts.addAccount(dir, alias + "-" + i);
        accounts.setAccountEnabled(dir, account.id, true);
      }
      process.stdout.write("ok");
    `;
    const runWorker = (index: number) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ["--experimental-strip-types", "--input-type=module", "-e", workerCode],
          {
            env: {
              ...process.env,
              AGY_TEST_DIR: dir,
              AGY_TEST_ALIAS: `w${index}`,
            },
            windowsHide: true,
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
          },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        child.on("error", reject);
        child.on("close", (code) => {
          if (code !== 0 || !stdout.includes("ok")) {
            reject(new Error(`worker ${index} failed (code=${code}): ${stderr}`));
          } else {
            resolve();
          }
        });
      });
    await Promise.all([runWorker(0), runWorker(1), runWorker(2)]);
    const accounts = accountsMod.listAccounts(dir);
    assert.equal(accounts.length, 13); // primary + 3 * 4
    const ids = new Set(accounts.map((a: any) => a.id));
    assert.equal(ids.size, 13);
    assert.equal(accountsMod.selectAccount(dir, "gemini").account?.id, "primary");
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 4. prompt-builder：无感跨厂商切换与 8:2 截断
// ---------------------------------------------------------------------------
function userMessage(text: string, timestamp = 1): any {
  return { role: "user", content: text, timestamp };
}
function assistantMessage(text: string, provider = "deepseek", timestamp = 2): any {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider,
    model: "deepseek-flash",
    usage: {},
    stopReason: "stop",
    timestamp,
  };
}

test("prompt-builder: 首次 DeepSeek→AGY 交接摘要、中插增量、连续 AGY 零冗余", () => {
  const dir = makeTempDir("agy-prompt-");
  try {
    // 首次切换：DeepSeek 历史 → AGY 第一轮
    const handoffMessages = [
      userMessage("请帮我分析架构", 1),
      assistantMessage("这是 DeepSeek 的分析结论", "deepseek", 2),
      userMessage("现在切到 Antigravity 继续", 3),
    ];
    const handoff = promptMod.buildAgyPrompt({
      messages: handoffMessages,
      binding: null,
      dataDir: dir,
      transport: "acp",
      turnId: "turn-h",
    });
    assert.equal(handoff.mode, "handoff");
    assert.match(handoff.text, /\[Context handoff from earlier turns\]/);
    assert.ok(handoff.text.includes("请帮我分析架构"));
    assert.ok(handoff.text.includes("这是 DeepSeek 的分析结论"));
    assert.ok(handoff.text.includes("现在切到 Antigravity 继续"));
    assert.equal(handoff.nonSystemCount, 3);
    assert.equal(handoff.historyCount, 2);

    // 中插其他模型：仅打包增量轮次
    const interleaved = [
      userMessage("u1", 1),
      assistantMessage("a1", "deepseek", 2),
      userMessage("u2", 3),
      assistantMessage("a2-agy", "antigravity", 4),
      userMessage("u3-deepseek", 5),
      assistantMessage("a3-deepseek", "deepseek", 6),
      userMessage("u4-now", 7),
    ];
    const bindingIncremental = {
      piSessionId: "s1",
      agyConversationId: "conv_1",
      accountId: "primary",
      modelId: "gemini-4-neon",
      lastSyncedMsgCount: 4,
      updatedAt: Date.now(),
    };
    const incremental = promptMod.buildAgyPrompt({
      messages: interleaved,
      binding: bindingIncremental,
      dataDir: dir,
      transport: "acp",
      turnId: "turn-i",
    });
    assert.equal(incremental.mode, "incremental");
    assert.match(incremental.text, /\[Updates handled by another model since last turn\]/);
    assert.ok(incremental.text.includes("u3-deepseek"));
    assert.ok(incremental.text.includes("a3-deepseek"));
    assert.ok(incremental.text.includes("u4-now"));
    assert.ok(!incremental.text.includes("u1"));

    // 连续 Antigravity：仅传最新用户输入，零冗余
    const continuousMessages = [
      userMessage("u1", 1),
      assistantMessage("a1-agy", "antigravity", 2),
      userMessage("u2", 3),
      assistantMessage("a2-agy", "antigravity", 4),
      userMessage("第三轮继续", 5),
    ];
    const continuous = promptMod.buildAgyPrompt({
      messages: continuousMessages,
      binding: bindingIncremental,
      dataDir: dir,
      transport: "acp",
      turnId: "turn-c",
    });
    assert.equal(continuous.mode, "direct");
    assert.equal(continuous.text, "第三轮继续");
    assert.ok(!continuous.text.includes("Context handoff"));
    assert.ok(!continuous.text.includes("Updates handled"));
  } finally {
    cleanupDir(dir);
  }
});

test("prompt-builder: 8:2 掐头去尾截断严格 ≤ 140,000 UTF-8 字节且兼容多字节字符", () => {
  const source = "HEAD" + "x".repeat(300_000) + "TAIL";
  const truncated = promptMod.truncateUtf8HeadTail(source, 140_000);
  assert.ok(Buffer.byteLength(truncated, "utf8") <= 140_000);
  assert.ok(truncated.startsWith("HEAD"));
  assert.ok(truncated.endsWith("TAIL"));
  assert.ok(truncated.includes("[truncated]"));
  const parts = truncated.split("\n...[truncated]...\n");
  assert.equal(parts.length, 2);
  assert.ok(parts[0].length > parts[1].length * 3);

  const multibyte = "你".repeat(100_000); // 300,000 bytes
  const cut = promptMod.truncateUtf8HeadTail(multibyte, 1000);
  assert.ok(Buffer.byteLength(cut, "utf8") <= 1000);
  assert.ok(!cut.includes("\uFFFD"));
  assert.equal(cut.includes("[truncated]"), true);

  const dir = makeTempDir("agy-prompt-trunc-");
  try {
    const hugeMessages = [
      userMessage("问".repeat(200_000), 1),
      assistantMessage("答".repeat(200_000), "deepseek", 2),
      userMessage("最后问题", 3),
    ];
    const built = promptMod.buildAgyPrompt({
      messages: hugeMessages,
      binding: null,
      dataDir: dir,
      transport: "acp",
      turnId: "turn-big",
    });
    assert.equal(built.mode, "handoff");
    assert.ok(Buffer.byteLength(built.text, "utf8") <= 140_000);
    assert.ok(built.text.includes("最后问题"));
    assert.ok(built.text.includes("[truncated]"));
  } finally {
    cleanupDir(dir);
  }
});

test("prompt-builder: 多模态图片落盘到 media 目录、CLI 附注路径、24h 过期清理", () => {
  const dir = makeTempDir("agy-media-");
  try {
    const imageBytes = Buffer.from("fake-png-binary");
    const base64 = imageBytes.toString("base64");
    const messages = [
      userMessage("旧消息", 1),
      assistantMessage("旧回复", "deepseek", 2),
      {
        role: "user",
        content: [
          { type: "text", text: "请查看这张图" },
          { type: "image", data: base64, mimeType: "image/png" },
        ],
        timestamp: 3,
      },
    ];
    const built = promptMod.buildAgyPrompt({
      messages,
      binding: null,
      dataDir: dir,
      transport: "cli",
      turnId: "turn-img",
    });
    assert.equal(built.images.length, 1);
    assert.equal(built.stagedImages.length, 1);
    const stagedPath = built.stagedImages[0].path;
    assert.equal(stagedPath, path.join(dir, "media", "turn-img_0.png"));
    assert.ok(fs.existsSync(stagedPath));
    assert.deepEqual(fs.readFileSync(stagedPath), imageBytes);
    assert.ok(built.cliText.includes(stagedPath));
    assert.ok(!built.acpText.includes(stagedPath));
    assert.ok(built.acpText.includes("请查看这张图"));

    // 过期清理
    const mediaDir = path.join(dir, "media");
    const oldFile = path.join(mediaDir, "old.png");
    const freshFile = path.join(mediaDir, "fresh.png");
    fs.writeFileSync(oldFile, "old");
    fs.writeFileSync(freshFile, "fresh");
    const oldTime = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    fs.utimesSync(oldFile, oldTime, oldTime);
    const removed = promptMod.cleanupStaleMedia(mediaDir, promptMod.MEDIA_TTL_MS, Date.now());
    assert.equal(removed, 1);
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(fs.existsSync(freshFile), true);
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 5. ReplayStore：多段工具镜像回放、TTL、AbortSignal 级联中止
// ---------------------------------------------------------------------------
test("replay-store: 录制器队列唤醒、工具回放结果只读查询、连续 tool_done 合并与 TTL/取消清理", async () => {
  let now = 10_000;
  const store = new replayMod.ReplayStore({ ttlMs: 1000, now: () => now, autoSweep: false });
  const recorder = new replayMod.AgyRunRecorder("run_test");
  const entry = store.createRun(recorder, { accountId: "primary", modelId: "gemini-4-neon" });
  assert.equal(entry.runId, "run_test");

  // 验证异步唤醒：先挂起 nextEvent，再延迟生产事件
  const wakeRecorder = new replayMod.AgyRunRecorder("run_wake");
  const wakePromise = wakeRecorder.nextEvent();
  wakeRecorder.pushEvent({ type: "thinking_delta", text: "想" });
  const wakeEvent = await wakePromise;
  assert.equal(wakeEvent.type, "thinking_delta");

  const events: any[] = [];
  const consumer = (async () => {
    for (;;) {
      const event = await recorder.nextEvent();
      if (!event) break;
      events.push(event);
      if (event.type === "tool_done") {
        const result = store.getToolResult(entry.runId, event.stepIndex);
        assert.ok(result);
        assert.equal(result.output, "file-content");
        assert.equal(result.isError, false);
        store.bindToolCall(`agy_${entry.runId}_${event.stepIndex}`, entry.runId, event.stepIndex);
      }
    }
  })();

  recorder.pushEvent({ type: "thinking_delta", text: "想" });
  recorder.pushEvent({
    type: "tool_done",
    stepIndex: 0,
    tool: "read_file",
    input: { Path: "a.ts" },
    output: "file-content",
    isError: false,
    kind: "read",
    title: "读取 a.ts",
    path: "a.ts",
    durationMs: 12,
  });
  recorder.pushEvent({ type: "text_delta", text: "答案" });
  recorder.pushEvent({
    type: "done",
    stopReason: "end_turn",
    conversationId: "conv_1",
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 1, cacheWriteTokens: 0 },
  });
  await consumer;
  assert.deepEqual(
    events.map((event: any) => event.type),
    ["thinking_delta", "tool_done", "text_delta", "done"],
  );
  const toolResult = store.getToolResult("run_test", 0);
  assert.equal(toolResult.path, "a.ts");
  assert.equal(toolResult.durationMs, 12);
  assert.equal(store.getRunIdByToolCall("agy_run_test_0"), "run_test");
  assert.equal(store.getToolResult("run_test", 99), null);
  assert.equal(entry.meta.conversationId, "conv_1");

  // 连续 tool_done 合并检测
  const rec2 = new replayMod.AgyRunRecorder("run_merge");
  rec2.pushEvent({ type: "tool_done", stepIndex: 0, tool: "a", input: {}, isError: false });
  rec2.pushEvent({ type: "tool_done", stepIndex: 1, tool: "b", input: {}, isError: false });
  rec2.pushEvent({ type: "text_delta", text: "after" });
  assert.equal(rec2.shiftIfToolDone()?.stepIndex, 0);
  assert.equal(rec2.shiftIfToolDone()?.stepIndex, 1);
  assert.equal(rec2.shiftIfToolDone(), null);
  assert.equal((await rec2.nextEvent())?.type, "text_delta");

  // TTL 过期清理并触发 cancel 回调
  let cancelled = false;
  recorder.onCancel(() => {
    cancelled = true;
  });
  now += 5000;
  const expired = store.sweepExpired();
  assert.deepEqual(expired, ["run_test"]);
  assert.equal(cancelled, true);
  assert.equal(store.size, 0);
  assert.equal(store.getRunIdByToolCall("agy_run_test_0"), undefined);

  // AbortSignal 级联：nextEvent 拒绝 AbortError + abortRun 触发取消回调并清理
  const rec3 = new replayMod.AgyRunRecorder("run_abort");
  const store3 = new replayMod.ReplayStore({ autoSweep: false });
  store3.createRun(rec3);
  let cancelCalled = false;
  rec3.onCancel(() => {
    cancelCalled = true;
  });
  const controller = new AbortController();
  const waiting = rec3.nextEvent(controller.signal);
  controller.abort();
  await assert.rejects(waiting, (err: any) => err.name === "AbortError");
  store3.abortRun("run_abort");
  assert.equal(cancelCalled, true);
  assert.equal(store3.size, 0);
  store.disposeAll();
  store3.disposeAll();
});

test("provider: 续接分段无副作用回放 thinking/tool→text、精确 usage 与 AbortSignal 级联中止", async () => {
  const dir = makeTempDir("agy-provider-");
  try {
    const store = new replayMod.ReplayStore({ autoSweep: false });
    const runtime = {
      dataDir: dir,
      config: {
        transport: "acp",
        permissionMode: "follow",
        agyBin: "",
        proxyUrl: "",
        timeoutMs: 600_000,
        printTimeout: "2h",
        addDirs: [],
        modelsCacheTtlMs: 300_000,
      },
      catalog: modelsMod.createModelCatalog(
        modelsMod.foldRawModels(modelsMod.FALLBACK_RAW_MODELS),
        "fallback",
      ),
      acpPool: {
        size: 0,
        startPrompt() {
          throw new Error("continuation should not start a new agy run");
        },
        closeAll() {},
      },
      replayStore: store,
      piSessionId: "pi_sess_test",
      cwd: dir,
      piSafetyMode: "auto",
    };
    const streamSimple = providerMod.createAntigravityStreamSimple(runtime);
    const model = {
      id: "gemini-4-neon",
      name: "Gemini 4 Neon",
      api: "antigravity-agy-cli",
      provider: "antigravity",
      baseUrl: "local://agy",
      reasoning: true,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 1048576,
      maxTokens: 65536,
    };

    // 预置一个已发出 toolUse 分段的录制器，模拟 Pi 执行 agy_tool 后的续接调用
    const recorder = new replayMod.AgyRunRecorder("run_cont");
    store.createRun(recorder, {
      accountId: "primary",
      modelId: "gemini-4-neon",
      piSessionId: "pi_sess_test",
      conversationId: "conv_cont",
    });
    store.bindToolCall("tc_cont", "run_cont", 0);
    const usage = {
      inputTokens: 10,
      outputTokens: 5,
      cacheReadTokens: 2,
      cacheWriteTokens: 0,
      thoughtTokens: 3,
      totalTokens: 17,
    };
    recorder.pushEvent({ type: "thinking_delta", text: "思考" });
    recorder.pushEvent({ type: "text_delta", text: "最终结果" });
    recorder.pushEvent({ type: "usage", usage });
    recorder.pushEvent({
      type: "done",
      stopReason: "end_turn",
      conversationId: "conv_cont",
      usage,
    });

    const context = {
      messages: [
        { role: "system", content: "sys", timestamp: 1 },
        { role: "user", content: "请读文件", timestamp: 2 },
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc_cont",
              name: "agy_tool",
              arguments: { run: "run_cont", step: 0, tool: "read_file" },
            },
          ],
          api: "antigravity-agy-cli",
          provider: "antigravity",
          model: "gemini-4-neon",
          usage: {},
          stopReason: "toolUse",
          timestamp: 3,
        },
        {
          role: "toolResult",
          toolCallId: "tc_cont",
          toolName: "agy_tool",
          content: [{ type: "text", text: "file-content" }],
          isError: false,
          timestamp: 4,
        },
      ],
    };

    const stream = streamSimple(model as any, context as any, {});
    const events: any[] = [];
    for await (const event of stream) events.push(event);
    assert.equal(events[0].type, "start");
    assert.ok(events.some((e: any) => e.type === "thinking_delta" && e.delta === "思考"));
    assert.ok(events.some((e: any) => e.type === "text_delta" && e.delta === "最终结果"));
    const done = events[events.length - 1];
    assert.equal(done.type, "done");
    assert.equal(done.reason, "stop");
    assert.equal(done.message.stopReason, "stop");
    assert.equal(done.message.usage.input, 10);
    assert.equal(done.message.usage.output, 5);
    assert.equal(done.message.usage.cacheRead, 2);
    assert.equal(done.message.usage.reasoning, 3);
    assert.equal(done.message.usage.totalTokens, 17);
    assert.equal(done.message.usage.cost.total, 0);
    assert.equal(store.get("run_cont"), undefined);
    const binding = sessionStoreMod.getSessionBinding(dir, "pi_sess_test");
    assert.ok(binding);
    assert.equal(binding.agyConversationId, "conv_cont");
    assert.equal(binding.accountId, "primary");
    assert.equal(binding.lastSyncedMsgCount, 4); // 3 non-system input + 1 final assistant

    // AbortSignal 级联中止：取消关联录制器、清理 runId
    const recorder2 = new replayMod.AgyRunRecorder("run_abort_provider");
    store.createRun(recorder2, {
      accountId: "primary",
      modelId: "gemini-4-neon",
      piSessionId: "pi_sess_test",
    });
    store.bindToolCall("tc_abort", "run_abort_provider", 0);
    let cancelled = false;
    recorder2.onCancel(() => {
      cancelled = true;
    });
    const context2 = {
      messages: [
        { role: "user", content: "hi", timestamp: 1 },
        {
          role: "assistant",
          content: [
            {
              type: "toolCall",
              id: "tc_abort",
              name: "agy_tool",
              arguments: { run: "run_abort_provider", step: 0 },
            },
          ],
          api: "antigravity-agy-cli",
          provider: "antigravity",
          model: "gemini-4-neon",
          usage: {},
          stopReason: "toolUse",
          timestamp: 2,
        },
        {
          role: "toolResult",
          toolCallId: "tc_abort",
          toolName: "agy_tool",
          content: [{ type: "text", text: "tool-output" }],
          isError: false,
          timestamp: 3,
        },
      ],
    };
    const ac = new AbortController();
    const stream2 = streamSimple(model as any, context2 as any, { signal: ac.signal });
    const events2: any[] = [];
    const consumePromise = (async () => {
      for await (const event of stream2) events2.push(event);
    })();
    await sleep(15);
    ac.abort();
    await consumePromise;
    assert.equal(cancelled, true);
    assert.equal(store.get("run_abort_provider"), undefined);
    assert.equal(events2[events2.length - 1].type, "error");
    assert.equal(events2[events2.length - 1].reason, "aborted");
    store.disposeAll();
  } finally {
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 5b. Provider 完整故障转移闭环：effort 降级、429 换号、TOS 熔断与 onPayload
// ---------------------------------------------------------------------------
function makeProviderModel(): any {
  return {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    api: "antigravity-agy-cli",
    provider: "antigravity",
    baseUrl: "local://agy",
    reasoning: true,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1048576,
    maxTokens: 65536,
  };
}

function makeProviderRuntime(dir: string, store: any, startPrompt: (options: any) => any): any {
  return {
    dataDir: dir,
    config: {
      transport: "acp",
      permissionMode: "follow",
      agyBin: "",
      proxyUrl: "",
      timeoutMs: 30_000,
      printTimeout: "2h",
      addDirs: [],
      modelsCacheTtlMs: 300_000,
    },
    catalog: modelsMod.createModelCatalog(
      modelsMod.foldRawModels(modelsMod.FALLBACK_RAW_MODELS),
      "fallback",
    ),
    acpPool: { size: 0, startPrompt, closeAll() {} },
    replayStore: store,
    piSessionId: "pi_failover_test",
    cwd: dir,
    piSafetyMode: "auto",
  };
}

function makeFailedHandle(options: any, error: Error): any {
  const ready = new Promise<void>((_, reject) => {
    setTimeout(() => reject(error), 1);
  });
  return {
    runId: options.runId,
    recorder: options.recorder,
    ready,
    completion: Promise.resolve(),
    abort() {},
  };
}

function makeSuccessHandle(options: any, events: any[]): any {
  for (const event of events) options.recorder.pushEvent(event);
  return {
    runId: options.runId,
    recorder: options.recorder,
    ready: Promise.resolve(),
    completion: Promise.resolve(),
    abort() {},
  };
}

async function collectStream(stream: any): Promise<any[]> {
  const events: any[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

test("provider: effort 拒绝同号降级、429 冷却换健康账号、TOS 熔断停止换号与 onPayload", async () => {
  const userContext = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };

  // A. effort 被拒 → 同账号降级重试（high → medium），并验证 onPayload 替换 payload
  {
    const dir = makeTempDir("agy-provider-effort-");
    const store = new replayMod.ReplayStore({ autoSweep: false });
    const efforts: any[] = [];
    const prompts: string[] = [];
    const runtime = makeProviderRuntime(dir, store, (options: any) => {
      efforts.push(options.effort);
      prompts.push(options.prompt);
      if (efforts.length === 1) {
        return makeFailedHandle(
          options,
          new acpMod.AcpPreStreamError("unsupported effort level high", "session/set_config_option"),
        );
      }
      return makeSuccessHandle(options, [
        { type: "text_delta", text: "降级成功" },
        {
          type: "done",
          stopReason: "end_turn",
          conversationId: "conv_effort",
          usage: { inputTokens: 2, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 },
        },
      ]);
    });
    const streamSimple = providerMod.createAntigravityStreamSimple(runtime);
    const payloads: any[] = [];
    const events = await collectStream(
      streamSimple(makeProviderModel(), userContext, {
        reasoning: "high",
        onPayload: (payload: any) => {
          payloads.push(payload);
          return { ...payload, prompt: "OVERRIDDEN_PROMPT" };
        },
      }),
    );
    assert.deepEqual(efforts, ["high", "medium"]);
    assert.equal(payloads.length, 2);
    assert.equal(prompts.every((item) => item === "OVERRIDDEN_PROMPT"), true);
    const last = events[events.length - 1];
    assert.equal(last.type, "done");
    const binding = sessionStoreMod.getSessionBinding(dir, "pi_failover_test");
    assert.equal(binding.accountId, "primary");
    assert.equal(binding.agyConversationId, "conv_effort");
    store.disposeAll();
    cleanupDir(dir);
  }

  // B. 429 配额 → 记录 gemini 族冷却并自动切换下一个健康账号
  {
    const dir = makeTempDir("agy-provider-quota-");
    const store = new replayMod.ReplayStore({ autoSweep: false });
    const spare = accountsMod.addAccount(dir, "备用账号");
    const calledAccounts: string[] = [];
    const runtime = makeProviderRuntime(dir, store, (options: any) => {
      calledAccounts.push(options.account.id);
      if (options.account.id === "primary") {
        return makeFailedHandle(
          options,
          new acpMod.AcpPreStreamError("HTTP 429 RESOURCE_EXHAUSTED", "prompt"),
        );
      }
      return makeSuccessHandle(options, [
        { type: "text_delta", text: "备用成功" },
        {
          type: "done",
          stopReason: "end_turn",
          conversationId: "conv_spare",
          usage: { inputTokens: 4, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
        },
      ]);
    });
    const streamSimple = providerMod.createAntigravityStreamSimple(runtime);
    const events = await collectStream(streamSimple(makeProviderModel(), userContext, { reasoning: "low" }));
    assert.deepEqual(calledAccounts, ["primary", spare.id]);
    const primaryAfter = accountsMod.getAccount(dir, "primary");
    assert.ok(primaryAfter.cooldowns.gemini && primaryAfter.cooldowns.gemini.until > Date.now());
    assert.equal(primaryAfter.authRequired, false);
    assert.equal(primaryAfter.cooldowns.claude, undefined);
    const binding = sessionStoreMod.getSessionBinding(dir, "pi_failover_test");
    assert.equal(binding.accountId, spare.id);
    const done = events[events.length - 1];
    assert.equal(done.type, "done");
    assert.ok(events.some((e: any) => e.type === "text_delta" && e.delta === "备用成功"));
    store.disposeAll();
    cleanupDir(dir);
  }

  // C. TOS_VIOLATION → 立即隔离当前账号并熔断停止换号（中文错误提示）
  {
    const dir = makeTempDir("agy-provider-tos-");
    const store = new replayMod.ReplayStore({ autoSweep: false });
    accountsMod.addAccount(dir, "不应被切换的备用账号");
    let calls = 0;
    const runtime = makeProviderRuntime(dir, store, (options: any) => {
      calls++;
      return makeFailedHandle(
        options,
        new acpMod.AcpPreStreamError("TOS_VIOLATION account has been suspended", "prompt"),
      );
    });
    const streamSimple = providerMod.createAntigravityStreamSimple(runtime);
    const events = await collectStream(streamSimple(makeProviderModel(), userContext, { reasoning: "low" }));
    const last = events[events.length - 1];
    assert.equal(last.type, "error");
    assert.equal(last.reason, "error");
    assert.match(last.error.errorMessage, /TOS_VIOLATION/);
    assert.match(last.error.errorMessage, /熔断|停止/);
    assert.equal(calls, 1);
    assert.equal(accountsMod.getAccount(dir, "primary").tosIsolated, true);
    store.disposeAll();
    cleanupDir(dir);
  }
});

// ---------------------------------------------------------------------------
// 6. CLI/ACP 协议解析器与安全模式映射
// ---------------------------------------------------------------------------
test("cli: NDJSON 解析 init/step_update/result、工具完成事件、result 兜底文本不重复", () => {
  const events: any[] = [];
  const parser = new cliMod.CliNdjsonParser((event: any) => events.push(event));
  parser.feedLine(
    JSON.stringify({ event: "init", conversation_id: "conv_cli", init: { models: [] } }),
  );
  parser.feedLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "conv_cli",
        step_index: 0,
        state: "ACTIVE",
        step_type: "thinking",
        thinking_delta: "先思考",
        usage: { input_tokens: 100, output_tokens: 0, thinking_tokens: 20, total_tokens: 100 },
      },
    }),
  );
  parser.feedLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "conv_cli",
        step_index: 1,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "你好",
      },
    }),
  );
  parser.feedLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "conv_cli",
        step_index: 2,
        state: "ACTIVE",
        step_type: "tool",
        tool_info: { name: "read_file", parameters: { Path: "src/a.ts" } },
      },
    }),
  );
  parser.feedLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        conversation_id: "conv_cli",
        step_index: 2,
        state: "DONE",
        step_type: "tool",
        tool_name: "read_file",
        duration_seconds: 0.5,
        tool_info: {
          name: "read_file",
          parameters: { Path: "src/a.ts" },
          output: "hello file",
        },
      },
    }),
  );
  parser.feedLine(
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv_cli",
        status: "SUCCESS",
        response: "你好",
        usage: {
          input_tokens: 100,
          output_tokens: 10,
          thinking_tokens: 20,
          cache_read_tokens: 5,
          total_tokens: 115,
        },
      },
    }),
  );
  assert.equal(parser.terminalEmitted, true);
  assert.equal(events.filter((e: any) => e.type === "conversation").length, 1);
  assert.equal(events.filter((e: any) => e.type === "text_delta").length, 1);
  const textEvents = events.filter((e: any) => e.type === "text_delta");
  assert.equal(textEvents[0].text, "你好");
  const thinking = events.find((e: any) => e.type === "thinking_delta");
  assert.equal(thinking.text, "先思考");
  const toolDone = events.find((e: any) => e.type === "tool_done");
  assert.ok(toolDone);
  assert.equal(toolDone.stepIndex, 2);
  assert.equal(toolDone.tool, "read_file");
  assert.equal(toolDone.output, "hello file");
  assert.equal(toolDone.isError, false);
  assert.equal(toolDone.kind, "read");
  assert.equal(toolDone.path, "src/a.ts");
  assert.equal(toolDone.durationMs, 500);
  const done = events[events.length - 1];
  assert.equal(done.type, "done");
  assert.equal(done.stopReason, "end_turn");
  assert.equal(done.usage.inputTokens, 100);
  assert.equal(done.usage.outputTokens, 10);
  assert.equal(done.usage.cacheReadTokens, 5);
  assert.equal(done.usage.thoughtTokens, 20);
  assert.equal(done.usage.totalTokens, 115);

  // result.response 兜底：此前没有任何 text_delta 时补发全文
  const fallbackEvents: any[] = [];
  const fallbackParser = new cliMod.CliNdjsonParser((event: any) => fallbackEvents.push(event));
  fallbackParser.feedLine(
    JSON.stringify({
      event: "result",
      result: { conversation_id: "conv_fb", status: "SUCCESS", response: "兜底全文" },
    }),
  );
  assert.equal(fallbackEvents.filter((e: any) => e.type === "text_delta")[0].text, "兜底全文");
  assert.equal(fallbackEvents[fallbackEvents.length - 1].type, "done");

  // ERROR 结果转为 error 事件
  const errEvents: any[] = [];
  const errParser = new cliMod.CliNdjsonParser((event: any) => errEvents.push(event));
  errParser.feedLine(
    JSON.stringify({
      event: "result",
      result: { conversation_id: "conv_err", status: "ERROR", error: "TOS_VIOLATION" },
    }),
  );
  assert.equal(errEvents[errEvents.length - 1].type, "error");
  assert.equal(errEvents[errEvents.length - 1].message, "TOS_VIOLATION");
  assert.equal(errEvents.some((e: any) => e.type === "done"), false);
});

test("cli: buildCliArgs 参数顺序、-p 前置、长 Prompt 走 --input-format stream-json stdin", () => {
  const short = cliMod.buildCliArgs({
    modelSlug: "gemini-4-neon-high",
    printTimeout: "2h",
    effectiveMode: "plan",
    effort: "high",
    conversationId: "conv-9",
    addDirs: ["D:/media"],
    prompt: "hello",
  });
  assert.equal(short.viaStdin, false);
  assert.deepEqual(short.args.slice(0, 13), [
    "--output-format",
    "stream-json",
    "--disable-slash-commands",
    "--model",
    "gemini-4-neon-high",
    "--print-timeout",
    "2h",
    "--mode",
    "plan",
    "--effort",
    "high",
    "-r",
    "conv-9",
  ]);
  assert.equal(short.args[13], "--add-dir");
  assert.equal(short.args[14], "D:/media");
  assert.equal(short.args[15], "-p");
  assert.equal(short.args[16], "hello");
  assert.equal(short.args[short.args.length - 1], "hello");

  const longPrompt = "x".repeat(13_000);
  const long = cliMod.buildCliArgs({
    modelSlug: "claude-opus-5-5-low",
    printTimeout: "2h",
    effectiveMode: "skip",
    prompt: longPrompt,
  });
  assert.equal(long.viaStdin, true);
  assert.equal(long.args.includes("-p"), false);
  assert.deepEqual(long.args.slice(-2), ["--input-format", "stream-json"]);
  assert.ok(long.args.includes("--dangerously-skip-permissions"));
  assert.equal(
    long.args[long.args.indexOf("--dangerously-skip-permissions") + 1],
    "--input-format",
  );
  const stdinPayload = JSON.parse(long.stdinPayload);
  assert.deepEqual(stdinPayload, {
    event: "user",
    message: { role: "user", content: longPrompt },
  });
});

test("acp: 启动参数、权限请求应答（含 plan 只读白名单）与 session/update 映射", () => {
  assert.deepEqual(acpMod.buildAcpSpawnArgs("skip", ["D:/ws"]), [
    "acp",
    "--stdio",
    "--dangerously-skip-permissions",
    "--add-dir",
    "D:/ws",
  ]);
  assert.deepEqual(acpMod.buildAcpSpawnArgs("plan", []), ["acp", "--stdio"]);
  assert.deepEqual(acpMod.buildAcpSpawnArgs("accept-edits", []), ["acp", "--stdio"]);

  const options = [
    { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
    { optionId: "allow-always", kind: "allow_always", name: "Allow always" },
    { optionId: "reject-once", kind: "reject_once", name: "Reject" },
  ];
  for (const mode of ["skip", "auto"]) {
    const outcome = acpMod.selectAcpPermissionOutcome({ options }, mode);
    assert.deepEqual(outcome, { outcome: "selected", optionId: "allow-once" });
  }
  assert.deepEqual(
    acpMod.selectAcpPermissionOutcome(
      { options, toolCall: { kind: "read", name: "read_file" } },
      "accept-edits",
    ),
    { outcome: "selected", optionId: "allow-once" },
  );
  assert.deepEqual(
    acpMod.selectAcpPermissionOutcome({ options: options.slice(1) }, "auto"),
    { outcome: "selected", optionId: "allow-always" },
  );
  assert.deepEqual(
    acpMod.selectAcpPermissionOutcome(
      { options, toolCall: { kind: "read" } },
      "plan",
    ),
    { outcome: "selected", optionId: "allow-once" },
  );
  assert.deepEqual(
    acpMod.selectAcpPermissionOutcome(
      { options, toolCall: { kind: "edit" } },
      "plan",
    ),
    { outcome: "selected", optionId: "reject-once" },
  );
  assert.deepEqual(
    acpMod.selectAcpPermissionOutcome(
      { options: [{ optionId: "custom", kind: "custom" }], toolCall: { kind: "edit" } },
      "plan",
    ),
    { outcome: "cancelled" },
  );
  assert.deepEqual(acpMod.selectAcpPermissionOutcome({ options: [] }, "auto"), {
    outcome: "cancelled",
  });
  assert.equal(acpMod.isReadOnlyAcpTool({ toolCall: { name: "grep_search" } }), true);
  assert.equal(acpMod.isReadOnlyAcpTool({ toolCall: { name: "run_command" } }), false);

  const mapper = new acpMod.AcpUpdateMapper();
  const thought = mapper.handleUpdate({
    sessionUpdate: "agent_thought_chunk",
    content: { text: "想一下" },
  });
  assert.deepEqual(thought, [{ type: "thinking_delta", text: "想一下" }]);
  const message = mapper.handleUpdate({
    sessionUpdate: "agent_message_chunk",
    content: { text: "回答" },
  });
  assert.deepEqual(message, [{ type: "text_delta", text: "回答" }]);
  const activeTool = mapper.handleUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "tc-1",
    name: "read_file",
    rawInput: { Path: "a.ts" },
    status: "in_progress",
    kind: "read",
    title: "读取 a.ts",
    locations: [{ path: "a.ts" }],
  });
  assert.deepEqual(activeTool, []);
  const completedEvents = mapper.handleUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "tc-1",
    status: "completed",
    rawOutput: "file-content",
    durationMs: 42,
  });
  assert.equal(completedEvents.length, 1);
  const toolEvent = completedEvents[0];
  assert.equal(toolEvent.type, "tool_done");
  assert.equal(toolEvent.stepIndex, 0);
  assert.equal(toolEvent.tool, "read_file");
  assert.deepEqual(toolEvent.input, { Path: "a.ts" });
  assert.equal(toolEvent.output, "file-content");
  assert.equal(toolEvent.isError, false);
  assert.equal(toolEvent.kind, "read");
  assert.equal(toolEvent.title, "读取 a.ts");
  assert.equal(toolEvent.path, "a.ts");
  assert.equal(toolEvent.durationMs, 42);
  assert.equal(toolEvent.toolCallId, "tc-1");

  const failedEvents = mapper.handleUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "tc-2",
    name: "run_command",
    rawInput: { CommandLine: "false" },
    status: "failed",
    error: "boom",
  });
  assert.equal(failedEvents.length, 1);
  assert.equal(failedEvents[0].isError, true);
  assert.equal(failedEvents[0].stepIndex, 1);
  assert.equal(failedEvents[0].error, "boom");

  assert.deepEqual(
    acpMod.mapAcpUsage({
      inputTokens: 11,
      outputTokens: 7,
      cachedReadTokens: 3,
      cachedWriteTokens: 1,
      thoughtTokens: 2,
      totalTokens: 22,
    }),
    {
      inputTokens: 11,
      outputTokens: 7,
      cacheReadTokens: 3,
      cacheWriteTokens: 1,
      thoughtTokens: 2,
      totalTokens: 22,
    },
  );
  assert.equal(acpMod.mapAcpStopReason("max_tokens"), "max_tokens");
  assert.equal(acpMod.mapAcpStopReason("tool_use"), "tool_use");
  assert.equal(acpMod.mapAcpStopReason("cancelled"), "cancelled");
});

test("safety: Pi 安全模式映射到 agy 有效权限模式，以及分支模式条目恢复", () => {
  assert.equal(configMod.mapPiSafetyModeToAgy("auto", "follow"), "skip");
  assert.equal(configMod.mapPiSafetyModeToAgy("yolo", "follow"), "skip");
  assert.equal(configMod.mapPiSafetyModeToAgy("guard", "follow"), "auto");
  assert.equal(configMod.mapPiSafetyModeToAgy("plan", "follow"), "plan");
  // Pi 安全模式作为上限：/agy mode 只能收紧，绝不可提权突破
  assert.equal(configMod.mapPiSafetyModeToAgy("plan", "skip"), "plan");
  assert.equal(configMod.mapPiSafetyModeToAgy("plan", "accept-edits"), "plan");
  assert.equal(configMod.mapPiSafetyModeToAgy("plan", "auto"), "plan");
  assert.equal(configMod.mapPiSafetyModeToAgy("guard", "skip"), "auto");
  assert.equal(configMod.mapPiSafetyModeToAgy("guard", "accept-edits"), "accept-edits");
  assert.equal(configMod.mapPiSafetyModeToAgy("guard", "plan"), "plan");
  assert.equal(configMod.mapPiSafetyModeToAgy("auto", "plan"), "plan");
  assert.equal(configMod.mapPiSafetyModeToAgy("auto", "accept-edits"), "accept-edits");
  assert.equal(configMod.mapPiSafetyModeToAgy("auto", "auto"), "auto");
  assert.equal(configMod.mapPiSafetyModeToAgy("auto", "skip"), "skip");
  assert.equal(configMod.mapPiSafetyModeToAgy(undefined, "follow"), "auto");
  assert.equal(configMod.mapPiSafetyModeToAgy("unknown-mode", "follow"), "auto");
  assert.equal(configMod.mapPiSafetyModeToAgy("accept-edits", "follow"), "accept-edits");
  assert.equal(configMod.mapPiSafetyModeToAgy("accept-edits", "skip"), "accept-edits");

  const branch = [
    { type: "custom", customType: "pi-shell-mode", data: { mode: "guard" } },
    { type: "custom", customType: "pi-shell-mode", data: { mode: "plan" } },
  ];
  const ctxStub = {
    sessionManager: { getBranch: () => branch },
  };
  assert.equal(providerMod.resolvePiSafetyModeFromContext(ctxStub), "plan");
  assert.equal(
    providerMod.resolvePiSafetyModeFromContext({
      sessionManager: { getBranch: () => [] },
    }),
    "auto",
  );
});

// ---------------------------------------------------------------------------
// 7. Carbon 第 1 轮验收缺陷回归测试
// ---------------------------------------------------------------------------
function makePassthroughChild(plan: (child: any) => void): any {
  const child: any = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new Writable({
    write(_chunk: any, _enc: any, cb: any) {
      cb();
    },
  });
  child.pid = undefined;
  child.exitCode = null;
  child.kill = () => {
    if (child.exitCode === null) {
      child.exitCode = 143;
      setImmediate(() => child.emit("close", 143, null));
    }
    return true;
  };
  plan(child);
  return child;
}

function makeSimpleFakeSpawn(handler: (index: number, child: any) => void): {
  calls: Array<{ bin: string; args: string[]; opts: any }>;
  spawnImpl: any;
} {
  const calls: Array<{ bin: string; args: string[]; opts: any }> = [];
  const spawnImpl = ((bin: string, args: string[], opts: any) => {
    const index = calls.length;
    calls.push({ bin, args: [...args], opts });
    return makePassthroughChild((child) => handler(index, child));
  }) as any;
  return { calls, spawnImpl };
}

const QUOTA_SAMPLE_TEXT = [
  "Gemini Models\tWeekly Limit Remaining\t24%\t2026-12-18T01:13:57Z",
  "Gemini Models\tFive Hour Limit Remaining\t95%\t2026-12-14T19:38:32Z",
  "Claude and GPT models\tWeekly Limit Remaining\t36%\t2026-12-17T08:21:41Z",
  "Claude and GPT models\tFive Hour Limit Remaining\t75%\t2026-12-14T17:39:32Z",
  "",
].join("\n");

test("P0-1 quota: 首选原生 agy usage 且回退 -p /usage 均严禁 --disable-slash-commands", async () => {
  const dir = makeTempDir("agy-quota-fake-");
  try {
    const config = configMod.normalizeConfig({ agyBin: "fake-agy" });
    const account = accountsMod.listAccounts(dir)[0];

    // 默认路径：仅 ["usage"]
    const okSpawn = makeSimpleFakeSpawn((_index, child) => {
      setImmediate(() => {
        child.stdout.write(QUOTA_SAMPLE_TEXT);
        child.exitCode = 0;
        child.emit("close", 0, null);
      });
    });
    const summary = await quotaMod.fetchAccountQuota(
      account,
      config,
      dir,
      undefined,
      { spawnImpl: okSpawn.spawnImpl },
    );
    assert.equal(okSpawn.calls.length, 1);
    assert.deepEqual(okSpawn.calls[0].args, ["usage"]);
    assert.equal(okSpawn.calls[0].args.includes("--disable-slash-commands"), false);
    assert.match(summary, /5 小时滚动额度：剩余 95%/);
    assert.match(summary, /7 天周额度：剩余 24%/);
    assert.equal(accountsMod.getAccount(dir, "primary").lastQuota.ok, true);

    // 未知子命令回退路径：["usage"] -> ["-p", "/usage"]，两条路径均不含禁用斜杠参数
    const fallbackSpawn = makeSimpleFakeSpawn((index, child) => {
      setImmediate(() => {
        if (index === 0) {
          child.stdout.write("unknown command \"usage\"\nUsage of agy: agy [flags]\n");
          child.stderr.write("Usage of agy\n");
          child.exitCode = 1;
          child.emit("close", 1, null);
        } else {
          child.stdout.write(QUOTA_SAMPLE_TEXT);
          child.exitCode = 0;
          child.emit("close", 0, null);
        }
      });
    });
    const fallbackSummary = await quotaMod.fetchAccountQuota(
      account,
      config,
      dir,
      undefined,
      { spawnImpl: fallbackSpawn.spawnImpl },
    );
    assert.equal(fallbackSpawn.calls.length, 2);
    assert.deepEqual(fallbackSpawn.calls[0].args, ["usage"]);
    assert.deepEqual(fallbackSpawn.calls[1].args, ["-p", "/usage"]);
    for (const call of fallbackSpawn.calls) {
      assert.equal(call.args.includes("--disable-slash-commands"), false);
    }
    assert.match(fallbackSummary, /Claude · 5 小时滚动额度：剩余 75%/);

    // 非“未知子命令”失败不应触发回退
    const hardFailSpawn = makeSimpleFakeSpawn((_index, child) => {
      setImmediate(() => {
        child.stderr.write("ERR_NETWORK boom");
        child.exitCode = 1;
        child.emit("close", 1, null);
      });
    });
    await assert.rejects(
      () =>
        quotaMod.fetchAccountQuota(account, config, dir, undefined, {
          spawnImpl: hardFailSpawn.spawnImpl,
        }),
      /配额失败/,
    );
    assert.equal(hardFailSpawn.calls.length, 1);
  } finally {
    cleanupDir(dir);
  }
});

test("P0-2 login: 交互式粘贴授权码成功闭环、NUL/空白清理与用户取消安全终止", async () => {
  const dir = makeTempDir("agy-login-fake-");
  try {
    const config = configMod.normalizeConfig({ agyBin: "fake-agy", timeoutMs: 5000 });
    const account = accountsMod.addAccount(dir, "登录测试账号");

    // 成功路径
    let stdinData = "";
    let capturedArgs: string[] = [];
    let capturedOpts: any = null;
    let childRef: any = null;
    const successSpawn = ((_bin: string, args: string[], opts: any) => {
      capturedArgs = [...args];
      capturedOpts = opts;
      const child: any = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new Writable({
        write(chunk: any, _enc: any, cb: any) {
          stdinData += chunk.toString();
          cb();
        },
        final(cb: any) {
          cb();
          setImmediate(() => {
            if (child.exitCode === null) {
              child.exitCode = 0;
              child.emit("close", 0, null);
            }
          });
        },
      });
      child.pid = undefined;
      child.exitCode = null;
      child.kill = () => {
        child.exitCode = 143;
        return true;
      };
      childRef = child;
      setImmediate(() => {
        child.stdout.write(
          "Open https://accounts.google.com/o/oauth2/auth?client_id=abc&x=1\n",
        );
        child.stdout.write("Paste authorization code: ");
        child.stdout.write("\nPaste authorization code: ");
      });
      return child;
    }) as any;

    const urls: string[] = [];
    const promptInfos: any[] = [];
    const result = await accountsMod.launchGuidedLogin(
      account,
      config,
      dir,
      undefined,
      (url: string) => urls.push(url),
      async (info: any) => {
        promptInfos.push(info);
        return " 4/abc-code\0 ";
      },
      { spawnImpl: successSpawn },
    );
    assert.equal(result.success, true);
    assert.equal(result.authUrl, "https://accounts.google.com/o/oauth2/auth?client_id=abc&x=1");
    assert.equal(urls.length, 1);
    assert.equal(promptInfos.length, 1);
    assert.match(promptInfos[0].promptLine, /Paste authorization code/i);
    assert.equal(stdinData, "4/abc-code\n");
    assert.deepEqual(capturedOpts.stdio, ["pipe", "pipe", "pipe"]);
    assert.equal(capturedOpts.shell, false);
    assert.deepEqual(capturedArgs.slice(0, 2), ["acp", "--login"]);
    const loggedInAccount = accountsMod.getAccount(dir, account.id);
    assert.equal(loggedInAccount.authRequired, false);
    assert.equal(typeof loggedInAccount.lastLoginAt, "number");
    assert.ok(loggedInAccount.lastLoginAt > 0);
    assert.ok(childRef);

    // 取消路径：onPromptCode 返回 null -> killProcessTree + 友好取消提示
    const cancelAccount = accountsMod.addAccount(dir, "取消登录账号");
    let killed = false;
    let cancelPromptCount = 0;
    const cancelSpawn = ((_bin: string, _args: string[], _opts: any) => {
      const child: any = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.stdin = new Writable({
        write(_chunk: any, _enc: any, cb: any) {
          cb();
        },
      });
      child.pid = undefined;
      child.exitCode = null;
      child.kill = () => {
        killed = true;
        if (child.exitCode === null) {
          child.exitCode = 143;
          setImmediate(() => child.emit("close", 143, null));
        }
        return true;
      };
      setImmediate(() => {
        child.stdout.write(
          "Visit https://accounts.google.com/o/oauth2/auth?cancel=1\nEnter authorization code: ",
        );
      });
      return child;
    }) as any;
    const cancelResult = await accountsMod.launchGuidedLogin(
      cancelAccount,
      config,
      dir,
      undefined,
      undefined,
      async () => {
        cancelPromptCount++;
        return null;
      },
      { spawnImpl: cancelSpawn },
    );
    assert.equal(cancelResult.success, false);
    assert.match(cancelResult.message, /取消|未粘贴/);
    assert.equal(cancelPromptCount, 1);
    assert.equal(killed, true);
    assert.equal(
      accountsMod.getAccount(dir, cancelAccount.id).authRequired,
      true,
    );
  } finally {
    cleanupDir(dir);
  }
});

function makePermissionOptions(): any[] {
  return [
    { optionId: "custom-first", kind: "custom", name: "Custom" },
    { optionId: "reject-once", kind: "reject_once", name: "Reject once" },
    { optionId: "allow-always", kind: "allow_always", name: "Allow always" },
    { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
  ];
}

test("P0-3 acp 权限: skip/plan/accept-edits/auto 四档安全边界完整矩阵", () => {
  const options = makePermissionOptions();
  const noAllowOptions = [
    { optionId: "custom-first", kind: "custom", name: "Custom" },
    { optionId: "reject-once", kind: "reject_once", name: "Reject once" },
  ];
  const allowOnlyOptions = [
    { optionId: "allow-once", kind: "allow_once", name: "Allow once" },
  ];

  // skip：仅 allow_once/allow_always/allow* 前缀，无 allow 时 cancelled 绝不选首项
  assert.deepEqual(
    acpMod.selectAcpPermissionOutcome({ options }, "skip"),
    { outcome: "selected", optionId: "allow-once" },
  );
  assert.deepEqual(
    acpMod.selectAcpPermissionOutcome(
      { options: [{ optionId: "allow-x", kind: "allow_session", name: "Allow session" }] },
      "skip",
    ),
    { outcome: "selected", optionId: "allow-x" },
  );
  assert.deepEqual(
    acpMod.selectAcpPermissionOutcome(
      { options: [{ optionId: "reject-first", kind: "reject_once", name: "Reject" }] },
      "skip",
    ),
    { outcome: "cancelled" },
  );
  assert.deepEqual(acpMod.selectAcpPermissionOutcome({ options: noAllowOptions }, "skip"), {
    outcome: "cancelled",
  });

  // plan：仅只读工具放行，其余 reject_once（无则 cancelled）
  const readonlyNames = [
    "read_file",
    "view_file",
    "list_dir",
    "grep_search",
    "find_by_name",
    "view_file_outline",
    "view_code_item",
  ];
  for (const name of readonlyNames) {
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        { options, toolCall: { name, rawInput: { Path: "src/a.ts" } } },
        "plan",
      ),
      { outcome: "selected", optionId: "allow-once" },
      `plan readonly ${name}`,
    );
  }
  for (const kind of ["read", "search"]) {
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome({ options, toolCall: { kind } }, "plan"),
      { outcome: "selected", optionId: "allow-once" },
    );
  }
  assert.deepEqual(
    acpMod.selectAcpPermissionOutcome(
      { options, toolCall: { kind: "edit", name: "edit", rawInput: { Path: "a.ts" } } },
      "plan",
    ),
    { outcome: "selected", optionId: "reject-once" },
  );
  assert.deepEqual(
    acpMod.selectAcpPermissionOutcome(
      { options, toolCall: { kind: "execute", name: "run_command" } },
      "plan",
    ),
    { outcome: "selected", optionId: "reject-once" },
  );
  assert.deepEqual(
    acpMod.selectAcpPermissionOutcome(
      { options: allowOnlyOptions, toolCall: { kind: "edit" } },
      "plan",
    ),
    { outcome: "cancelled" },
  );
  assert.deepEqual(
    acpMod.selectAcpPermissionOutcome(
      { options: noAllowOptions, toolCall: { kind: "read", name: "read_file" } },
      "plan",
    ),
    { outcome: "cancelled" },
  );

  // accept-edits：只读 + 工作区内编辑放行；命令与越界写入拒绝
  const ws = makeTempDir("agy-perm-ws-");
  const addDir = makeTempDir("agy-perm-add-");
  const outside = makeTempDir("agy-perm-out-");
  try {
    const workspace = { cwd: ws, addDirs: [addDir] };
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        { options, toolCall: { kind: "read", name: "read_file" } },
        "accept-edits",
        undefined,
        workspace,
      ),
      { outcome: "selected", optionId: "allow-once" },
    );
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        {
          options,
          toolCall: {
            kind: "edit",
            name: "replace_file_content",
            rawInput: { Path: path.join(ws, "src", "a.ts") },
          },
        },
        "accept-edits",
        undefined,
        workspace,
      ),
      { outcome: "selected", optionId: "allow-once" },
    );
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        {
          options,
          toolCall: {
            kind: "write",
            name: "write_to_file",
            rawInput: { File: "src/b.ts" },
          },
        },
        "accept-edits",
        undefined,
        workspace,
      ),
      { outcome: "selected", optionId: "allow-once" },
    );
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        {
          options,
          toolCall: {
            kind: "write",
            name: "write_to_file",
            rawInput: { Path: path.join(addDir, "extra.ts") },
          },
        },
        "accept-edits",
        undefined,
        workspace,
      ),
      { outcome: "selected", optionId: "allow-once" },
    );
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        {
          options,
          toolCall: {
            kind: "write",
            name: "write_to_file",
            rawInput: { Path: path.join(outside, "evil.ts") },
          },
        },
        "accept-edits",
        undefined,
        workspace,
      ),
      { outcome: "selected", optionId: "reject-once" },
    );
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        {
          options,
          toolCall: {
            kind: "edit",
            name: "sed_file",
            rawInput: { Path: path.join(outside, "evil.ts") },
          },
        },
        "accept-edits",
        undefined,
        { cwd: "D:/", addDirs: [] },
      ),
      { outcome: "selected", optionId: "reject-once" },
    );
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        {
          options: allowOnlyOptions,
          toolCall: {
            kind: "edit",
            name: "sed_file",
            rawInput: { Path: path.join(outside, "evil.ts") },
          },
        },
        "accept-edits",
        undefined,
        { cwd: "D:/", addDirs: [] },
      ),
      { outcome: "cancelled" },
    );
    for (const name of ["run_command", "send_command_input"]) {
      assert.deepEqual(
        acpMod.selectAcpPermissionOutcome(
          {
            options,
            toolCall: {
              kind: "execute",
              name,
              rawInput: { CommandLine: "echo safe" },
            },
          },
          "accept-edits",
          undefined,
          workspace,
        ),
        { outcome: "selected", optionId: "reject-once" },
        `accept-edits rejects ${name}`,
      );
    }
    // 无目标路径的编辑无法确认在工作区内 -> 拒绝
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        { options, toolCall: { kind: "edit", name: "edit_file" } },
        "accept-edits",
        undefined,
        workspace,
      ),
      { outcome: "selected", optionId: "reject-once" },
    );
    // 软链/Junction 越界逃逸
    const linkPath = path.join(ws, "escape-link");
    fs.symlinkSync(outside, linkPath, "junction");
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        {
          options,
          toolCall: {
            kind: "write",
            name: "write_file",
            rawInput: { Path: path.join(linkPath, "evil.ts") },
          },
        },
        "accept-edits",
        undefined,
        workspace,
      ),
      { outcome: "selected", optionId: "reject-once" },
    );

    // auto（Pi guard）：高危命令全命中拒绝
    const dangerousCommands = [
      "rm -rf ./tmp",
      "Remove-Item -Recurse -Force .",
      "del /s /f /q *",
      "rmdir /s /q dir",
      "git reset --hard HEAD~1",
      "git clean -fdx",
      "git push --force origin main",
      "git push -f",
      "DROP TABLE users",
      "DROP DATABASE prod",
      "DROP SCHEMA public",
      "TRUNCATE TABLE logs",
      "shutdown -h now",
      "reboot",
      "format C:",
      "reg delete HKLM\\Software\\Test",
    ];
    for (const command of dangerousCommands) {
      assert.deepEqual(
        acpMod.selectAcpPermissionOutcome(
          {
            options,
            toolCall: {
              kind: "execute",
              name: "run_command",
              rawInput: { CommandLine: command },
            },
          },
          "auto",
          undefined,
          workspace,
        ),
        { outcome: "selected", optionId: "reject-once" },
        `auto rejects dangerous command: ${command}`,
      );
    }
    // 普通安全命令、只读、工作区内读写放行；越界写入拒绝
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        {
          options,
          toolCall: {
            kind: "execute",
            name: "run_command",
            rawInput: { CommandLine: "git status && ls -la" },
          },
        },
        "auto",
        undefined,
        workspace,
      ),
      { outcome: "selected", optionId: "allow-once" },
    );
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        { options, toolCall: { kind: "read", name: "view_file" } },
        "auto",
        undefined,
        workspace,
      ),
      { outcome: "selected", optionId: "allow-once" },
    );
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        {
          options,
          toolCall: {
            kind: "write",
            name: "multi_replace_file_content",
            rawInput: { File: path.join(ws, "x.ts") },
          },
        },
        "auto",
        undefined,
        workspace,
      ),
      { outcome: "selected", optionId: "allow-once" },
    );
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        {
          options,
          toolCall: {
            kind: "write",
            name: "write_to_file",
            rawInput: { Path: path.join(outside, "evil.ts") },
          },
        },
        "auto",
        undefined,
        workspace,
      ),
      { outcome: "selected", optionId: "reject-once" },
    );
    // 无 allow 选项时安全操作也返回 cancelled
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        { options: noAllowOptions, toolCall: { kind: "read", name: "read_file" } },
        "auto",
        undefined,
        workspace,
      ),
      { outcome: "cancelled" },
    );
    // 未知工具元数据的普通请求保持兼容放行
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome({ options }, "auto"),
      { outcome: "selected", optionId: "allow-once" },
    );
    assert.deepEqual(acpMod.selectAcpPermissionOutcome({ options: [] }, "auto"), {
      outcome: "cancelled",
    });
    assert.equal(acpMod.isReadOnlyAcpTool({ toolCall: { kind: "read" } }), true);
    assert.equal(
      acpMod.isReadOnlyAcpTool(
        { toolCall: { kind: "execute", name: "run_command" } },
        { kind: "execute", name: "run_command" },
      ),
      false,
    );
  } finally {
    cleanupDir(ws);
    cleanupDir(addDir);
    cleanupDir(outside);
  }
});

test("P1-1 usage: CLI 多步去重与 result 权威汇总，Provider 工具分段 usage 置零绝不翻倍", async () => {
  // A. 无 result.usage 时回退累加去重后的单步 usage，totalTokens 严格等于四项之和
  const eventsA: any[] = [];
  const parserA = new cliMod.CliNdjsonParser((event: any) => eventsA.push(event));
  parserA.feedLine(
    JSON.stringify({ event: "init", conversation_id: "conv_usage_a" }),
  );
  parserA.feedLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 0,
        state: "ACTIVE",
        step_type: "thinking",
        thinking_delta: "思考",
        usage: { input_tokens: 100, output_tokens: 1, cache_read_tokens: 20, total_tokens: 9999 },
      },
    }),
  );
  parserA.feedLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 0,
        state: "DONE",
        step_type: "thinking",
        usage: {
          input_tokens: 100,
          output_tokens: 5,
          cache_read_tokens: 20,
          cache_write_tokens: 2,
          total_tokens: 9999,
        },
      },
    }),
  );
  parserA.feedLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "ACTIVE",
        step_type: "agent_response",
        text_delta: "hi",
        usage: { input_tokens: 10, output_tokens: 3, cache_read_tokens: 0, total_tokens: 123 },
      },
    }),
  );
  parserA.feedLine(
    JSON.stringify({
      event: "result",
      result: { conversation_id: "conv_usage_a", status: "SUCCESS", response: "hi" },
    }),
  );
  const doneA = eventsA[eventsA.length - 1];
  assert.equal(doneA.type, "done");
  assert.equal(doneA.usage.inputTokens, 110);
  assert.equal(doneA.usage.outputTokens, 8);
  assert.equal(doneA.usage.cacheReadTokens, 20);
  assert.equal(doneA.usage.cacheWriteTokens, 2);
  assert.equal(doneA.usage.totalTokens, 140);
  assert.notEqual(doneA.usage.totalTokens, 9999);
  assert.equal(parserA.usageValue.totalTokens, 140);

  // B. result.usage 存在时为权威整轮汇总，不再累加步骤用量
  const eventsB: any[] = [];
  const parserB = new cliMod.CliNdjsonParser((event: any) => eventsB.push(event));
  parserB.feedLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 0,
        state: "ACTIVE",
        step_type: "thinking",
        usage: { input_tokens: 100, output_tokens: 1, cache_read_tokens: 5 },
      },
    }),
  );
  parserB.feedLine(
    JSON.stringify({
      event: "result",
      result: {
        conversation_id: "conv_usage_b",
        status: "SUCCESS",
        response: "ok",
        usage: {
          input_tokens: 200,
          output_tokens: 20,
          cache_read_tokens: 30,
          cache_write_tokens: 5,
          total_tokens: 999999,
        },
      },
    }),
  );
  const doneB = eventsB[eventsB.length - 1];
  assert.equal(doneB.type, "done");
  assert.equal(doneB.usage.inputTokens, 200);
  assert.equal(doneB.usage.outputTokens, 20);
  assert.equal(doneB.usage.cacheReadTokens, 30);
  assert.equal(doneB.usage.cacheWriteTokens, 5);
  assert.equal(doneB.usage.totalTokens, 255);
  assert.equal(parserB.usageValue.totalTokens, 255);

  // C. Provider 两段回放：toolUse 段 usage 全零，终态段等于整轮汇总（不翻倍）
  const dir = makeTempDir("agy-provider-usage-");
  const store = new replayMod.ReplayStore({ autoSweep: false });
  try {
    let activeParser: any = null;
    const runtime = makeProviderRuntime(dir, store, (options: any) => {
      activeParser = new cliMod.CliNdjsonParser((event: any) => options.recorder.pushEvent(event));
      activeParser.feedLine(JSON.stringify({ event: "init", conversation_id: "conv_split" }));
      activeParser.feedLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_index: 0,
            state: "ACTIVE",
            step_type: "thinking",
            thinking_delta: "先想",
            usage: { input_tokens: 100, output_tokens: 0, cache_read_tokens: 20, total_tokens: 777 },
          },
        }),
      );
      activeParser.feedLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_index: 1,
            state: "ACTIVE",
            step_type: "tool",
            tool_info: { name: "read_file", parameters: { Path: "a.ts" } },
          },
        }),
      );
      activeParser.feedLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_index: 1,
            state: "DONE",
            step_type: "tool",
            tool_name: "read_file",
            tool_info: {
              name: "read_file",
              parameters: { Path: "a.ts" },
              output: "file-data",
            },
          },
        }),
      );
      return {
        runId: options.runId,
        recorder: options.recorder,
        ready: Promise.resolve(),
        completion: Promise.resolve(),
        abort() {},
      };
    });
    const streamSimple = providerMod.createAntigravityStreamSimple(runtime);
    const model = makeProviderModel();
    const events1 = await collectStream(
      streamSimple(
        model,
        { messages: [{ role: "user", content: "读一下", timestamp: 1 }] },
        { reasoning: "high" },
      ),
    );
    const done1 = events1[events1.length - 1];
    assert.equal(done1.type, "done");
    assert.equal(done1.reason, "toolUse");
    assert.equal(done1.message.usage.input, 0);
    assert.equal(done1.message.usage.output, 0);
    assert.equal(done1.message.usage.cacheRead, 0);
    assert.equal(done1.message.usage.cacheWrite, 0);
    assert.equal(done1.message.usage.totalTokens, 0);
    assert.equal(done1.message.usage.cost.total, 0);
    const toolCallBlock = done1.message.content.find((block: any) => block.type === "toolCall");
    assert.ok(toolCallBlock);
    assert.equal(toolCallBlock.arguments.run, store.getRunIdByToolCall(toolCallBlock.id));

    activeParser.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: 2,
          state: "ACTIVE",
          step_type: "agent_response",
          text_delta: "最终完成",
          usage: { input_tokens: 99, output_tokens: 9, cache_read_tokens: 9, total_tokens: 888 },
        },
      }),
    );
    activeParser.feedLine(
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv_split",
          status: "SUCCESS",
          response: "最终完成",
          usage: {
            input_tokens: 120,
            output_tokens: 30,
            cache_read_tokens: 20,
            cache_write_tokens: 5,
            total_tokens: 99999,
          },
        },
      }),
    );
    const context2 = {
      messages: [
        { role: "user", content: "读一下", timestamp: 1 },
        done1.message,
        {
          role: "toolResult",
          toolCallId: toolCallBlock.id,
          toolName: "agy_tool",
          content: [{ type: "text", text: "file-data" }],
          isError: false,
          timestamp: Date.now(),
        },
      ],
    };
    const events2 = await collectStream(streamSimple(model, context2, { reasoning: "high" }));
    const done2 = events2[events2.length - 1];
    assert.equal(done2.type, "done");
    assert.equal(done2.reason, "stop");
    // 多步 step_update（2 步）存在时：input/cacheRead 取末步真实上下文，output 保留 result 累计值
    assert.equal(done2.message.usage.input, 99);
    assert.equal(done2.message.usage.output, 30);
    assert.equal(done2.message.usage.cacheRead, 9);
    assert.equal(done2.message.usage.cacheWrite, 5);
    assert.equal(done2.message.usage.totalTokens, 143);
    assert.ok(events2.some((event: any) => event.type === "text_delta" && event.delta === "最终完成"));
  } finally {
    store.disposeAll();
    cleanupDir(dir);
  }
});

function makeAcpFakeChild(onMessage: (msg: any, send: (msg: any) => void) => void): any {
  const child: any = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let buffer = "";
  const send = (obj: any) => {
    child.stdout.write(`${JSON.stringify(obj)}\n`);
  };
  child.stdin = new Writable({
    write(chunk: any, _enc: any, cb: any) {
      buffer += chunk.toString();
      for (;;) {
        const idx = buffer.indexOf("\n");
        if (idx < 0) break;
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        setImmediate(() => onMessage(msg, send));
      }
      cb();
    },
  });
  child.pid = undefined;
  child.exitCode = null;
  child.kill = () => {
    if (child.exitCode === null) {
      child.exitCode = 143;
      setImmediate(() => child.emit("close", 143, null));
    }
    return true;
  };
  return child;
}

test("P1-2 acp: 取消竞态保留槽位丢弃迟到事件、同会话串行等待且精准归属工具记录", async () => {
  const dir = makeTempDir("agy-acp-race-");
  const store = new replayMod.ReplayStore({ autoSweep: false });
  const pool = new acpMod.AcpClientPool({
    idleTtlMs: 60_000,
    sweepIntervalMs: 60_000,
    sessionIdleTimeoutMs: 1000,
    spawnImpl: ((_bin: string, _args: string[], _opts: any) => {
      return makeAcpFakeChild((msg: any, send: (obj: any) => void) => {
        const reply = (result: any) =>
          send({ jsonrpc: "2.0", id: msg.id, result });
        if (msg.method === "initialize") {
          reply({});
          return;
        }
        if (msg.method === "session/new") {
          reply({ sessionId: "sess-race" });
          return;
        }
        if (msg.method === "session/resume") {
          reply({});
          return;
        }
        if (
          msg.method === "session/set_model" ||
          msg.method === "session/set_config_option" ||
          msg.method === "session/set_mode"
        ) {
          reply({});
          return;
        }
        if (msg.method === "session/prompt") {
          serverPromptCount++;
          if (serverPromptCount === 1) {
            oldPromptId = msg.id;
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "sess-race",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { text: "OLD_PART" },
                },
              },
            });
          } else {
            serverLog.push("new_prompt");
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "sess-race",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { text: "NEW_OK" },
                },
              },
            });
            send({
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                stopReason: "end_turn",
                usage: {
                  inputTokens: 1,
                  outputTokens: 2,
                  cachedReadTokens: 0,
                  cachedWriteTokens: 0,
                  totalTokens: 3,
                },
              },
            });
          }
          return;
        }
        if (msg.method === "session/cancel") {
          serverLog.push("cancel");
          // 取消后立即发迟到 session/update，再延迟返回旧 prompt 结果
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "sess-race",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { text: "OLD_LATE" },
              },
            },
          });
          setTimeout(() => {
            serverLog.push("old_response");
            if (oldPromptId !== null) {
              const id = oldPromptId;
              oldPromptId = null;
              send({
                jsonrpc: "2.0",
                id,
                result: {
                  stopReason: "end_turn",
                  usage: {
                    inputTokens: 10,
                    outputTokens: 1,
                    cachedReadTokens: 0,
                    cachedWriteTokens: 0,
                    totalTokens: 11,
                  },
                },
              });
            }
          }, 50);
          return;
        }
      });
    }) as any,
  });
  let serverPromptCount = 0;
  let oldPromptId: number | null = null;
  const serverLog: string[] = [];
  try {
    const account = accountsMod.listAccounts(dir)[0];
    const config = configMod.normalizeConfig({
      transport: "acp",
      agyBin: "fake-agy",
      timeoutMs: 10_000,
    });
    const makeOptions = (recorder: any, prompt: string, conversationId?: string) => ({
      account,
      config,
      dataDir: dir,
      cwd: dir,
      effectiveMode: "auto" as const,
      addDirs: [],
      modelId: "gemini-4-neon",
      modelSlug: "gemini-4-neon-high",
      prompt,
      images: [],
      ...(conversationId ? { conversationId } : {}),
      runId: recorder.runId,
      recorder,
      replayStore: store,
    });
    const rec1 = new replayMod.AgyRunRecorder("race-run-1");
    const events1: any[] = [];
    rec1.addListener((event: any) => events1.push(event));
    const handle1 = pool.startPrompt(makeOptions(rec1, "first"));
    await handle1.ready;
    handle1.abort();
    await sleep(5);
    assert.equal(serverLog.includes("cancel"), true);

    const rec2 = new replayMod.AgyRunRecorder("race-run-2");
    const events2: any[] = [];
    rec2.addListener((event: any) => events2.push(event));
    const handle2 = pool.startPrompt(makeOptions(rec2, "second", "sess-race"));
    await handle2.ready;
    await handle2.completion;
    await sleep(80);

    const texts1 = events1
      .filter((event: any) => event.type === "text_delta")
      .map((event: any) => event.text)
      .join("");
    const texts2 = events2
      .filter((event: any) => event.type === "text_delta")
      .map((event: any) => event.text)
      .join("");
    assert.equal(texts1.includes("OLD_PART"), true);
    assert.equal(texts1.includes("OLD_LATE"), false);
    assert.equal(texts2.includes("OLD_LATE"), false);
    assert.equal(texts2.includes("OLD_PART"), false);
    assert.equal(texts2, "NEW_OK");
    const oldResponseIndex = serverLog.indexOf("old_response");
    const newPromptIndex = serverLog.indexOf("new_prompt");
    assert.ok(oldResponseIndex >= 0);
    assert.ok(newPromptIndex > oldResponseIndex);
    const done2 = events2[events2.length - 1];
    assert.equal(done2.type, "done");
    assert.equal(done2.usage.totalTokens, 3);
  } finally {
    pool.closeAll();
    store.disposeAll();
    cleanupDir(dir);
  }

  // findKnownToolForPermission 必须按 sessionId 精准归属
  {
    const conn = new acpMod.AcpConnection({
      dataDir: dir,
      config: configMod.normalizeConfig({}),
      account: accountsMod.listAccounts(dir)[0],
      cwd: dir,
      effectiveMode: "auto",
      addDirs: [],
    });
    const mapperA = new acpMod.AcpUpdateMapper();
    mapperA.handleUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-shared",
      name: "read_file",
      rawInput: { Path: "a.ts" },
      kind: "read",
      status: "in_progress",
    });
    const mapperB = new acpMod.AcpUpdateMapper();
    mapperB.handleUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "tc-shared",
      name: "run_command",
      rawInput: { CommandLine: "rm -rf /" },
      kind: "execute",
      status: "in_progress",
    });
    const mkRun = (sessionId: string, mapper: any) =>
      ({
        runId: `run-${sessionId}`,
        sessionId,
        recorder: new replayMod.AgyRunRecorder(`run-${sessionId}`),
        store: new replayMod.ReplayStore({ autoSweep: false }),
        mapper,
        aborted: false,
        terminated: false,
        readySettled: false,
        emittedContent: false,
        resolveReady() {},
        rejectReady() {},
      }) as any;
    conn.registerActiveRun("sess-a", mkRun("sess-a", mapperA));
    conn.registerActiveRun("sess-b", mkRun("sess-b", mapperB));
    const foundA = conn.findKnownToolForPermission({
      sessionId: "sess-a",
      toolCallId: "tc-shared",
    });
    const foundB = conn.findKnownToolForPermission({
      sessionId: "sess-b",
      toolCallId: "tc-shared",
    });
    assert.equal(foundA?.name, "read_file");
    assert.equal(foundB?.name, "run_command");
    // 未知 sessionId 不回退扫描其它会话，避免并发串工具信息
    const foundUnknown = conn.findKnownToolForPermission({
      sessionId: "sess-unknown",
      toolCallId: "tc-shared",
    });
    assert.equal(foundUnknown, undefined);
  }
});

test("P1-3 acp pool: 复用键纳入 agyBin/代理/addDirs 且 closeByAccount 精准驱逐", () => {
  const oldAgyBin = process.env.AGY_BIN;
  delete process.env.AGY_BIN;
  const pool = new acpMod.AcpClientPool({
    idleTtlMs: 600_000,
    sweepIntervalMs: 600_000,
  });
  try {
    const account: any = {
      id: "acc-key",
      alias: "key",
      isPrimary: false,
      enabled: true,
      authRequired: false,
      tosIsolated: false,
      createdAt: 1,
      updatedAt: 1,
      cooldowns: {},
    };
    const config: any = configMod.normalizeConfig({ agyBin: "C:/bin/agy.exe" });
    const base = {
      account,
      config,
      cwd: "D:/ws",
      effectiveMode: "auto" as const,
      addDirs: ["D:/b", "D:/a", "D:/a"],
    };
    const key1 = (pool as any).buildKey(base);
    const key2 = (pool as any).buildKey({
      ...base,
      addDirs: ["D:/a", "D:/b"],
    });
    assert.equal(key1, key2);
    assert.equal(key1.includes("C:/bin/agy.exe"), true);

    const keyProxyAccount = (pool as any).buildKey({
      ...base,
      account: { ...account, proxyUrl: "http://127.0.0.1:7890" },
    });
    assert.notEqual(keyProxyAccount, key1);
    assert.equal(keyProxyAccount.includes("http://127.0.0.1:7890"), true);

    const keyConfigProxy = (pool as any).buildKey({
      ...base,
      config: { ...config, proxyUrl: "socks5://127.0.0.1:1080" },
    });
    assert.notEqual(keyConfigProxy, key1);
    assert.equal(keyConfigProxy.includes("socks5://127.0.0.1:1080"), true);

    const keyAgyBin = (pool as any).buildKey({
      ...base,
      config: { ...config, agyBin: "D:/other/agy.exe" },
    });
    assert.notEqual(keyAgyBin, key1);
    assert.equal(keyAgyBin.includes("D:/other/agy.exe"), true);

    // closeByAccount 精准驱逐对应账号连接
    const closed: string[] = [];
    const mkEntry = (key: string, accountId: string) => ({
      key,
      accountId,
      effectiveMode: "auto",
      cwd: "D:/ws",
      lastUsedAt: Date.now(),
      connection: {
        close() {
          closed.push(key);
        },
        isAlive: () => true,
        hasActiveRuns: () => false,
      },
    });
    (pool as any).entries.set("k-acc1", mkEntry("k-acc1", "acc1"));
    (pool as any).entries.set("k-acc1-b", mkEntry("k-acc1-b", "acc1"));
    (pool as any).entries.set("k-acc2", mkEntry("k-acc2", "acc2"));
    assert.equal(pool.closeByAccount("acc1"), 2);
    assert.deepEqual(closed.sort(), ["k-acc1", "k-acc1-b"]);
    assert.equal(pool.size, 1);
    assert.equal(pool.closeByAccount("acc2"), 1);
    assert.equal(pool.size, 0);
  } finally {
    pool.closeAll();
    if (oldAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = oldAgyBin;
  }
});

test("P1-4 process: killProcessTree 清理真实子进程并兜底 child.kill", async () => {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: ["ignore", "ignore", "ignore"],
    windowsHide: true,
    shell: false,
  });
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", () => resolve());
      child.once("error", reject);
    });
    const closed = new Promise<void>((resolve) => {
      child.once("close", () => resolve());
    });
    configMod.killProcessTree(child);
    await Promise.race([
      closed,
      sleep(5000).then(() => {
        throw new Error("killProcessTree 未在 5 秒内终止子进程");
      }),
    ]);
    assert.notEqual(child.exitCode, null);
  } finally {
    try {
      if (child.exitCode === null) child.kill();
    } catch (err) {
      void err;
    }
  }
  let fallbackKills = 0;
  configMod.killProcessTree({
    kill() {
      fallbackKills++;
      return true;
    },
  });
  assert.equal(fallbackKills, 1);
});

test("P1-5 session: --no-session 仅内存不写盘，toolUse 提前绑定并保留旧水位、done 推进水位", async () => {
  const dir = makeTempDir("agy-session-memory-");
  const store = new replayMod.ReplayStore({ autoSweep: false });
  try {
    // 纯 session-store 内存模式：绝不创建 sessions.json
    const saved = sessionStoreMod.saveSessionBinding(
      dir,
      {
        piSessionId: "mem-only",
        agyConversationId: "conv-mem",
        lastSyncedMsgCount: 2,
        accountId: "primary",
        modelId: "gemini-4-neon",
        updatedAt: Date.now(),
      },
      false,
    );
    assert.equal(saved.agyConversationId, "conv-mem");
    assert.equal(fs.existsSync(path.join(dir, "sessions.json")), false);
    assert.equal(
      sessionStoreMod.getSessionBinding(dir, "mem-only", false).agyConversationId,
      "conv-mem",
    );
    assert.equal(sessionStoreMod.clearSessionBinding(dir, "mem-only", false), true);
    assert.equal(sessionStoreMod.getSessionBinding(dir, "mem-only", false), null);
    assert.equal(fs.existsSync(path.join(dir, "sessions.json")), false);

    // Provider persistSession=false：完整回合后也不写 sessions.json
    const memRuntime = makeProviderRuntime(dir, store, (options: any) => {
      return makeSuccessHandle(options, [
        { type: "text_delta", text: "内存会话" },
        {
          type: "done",
          stopReason: "end_turn",
          conversationId: "conv_provider_mem",
          usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        },
      ]);
    });
    memRuntime.persistSession = false;
    memRuntime.piSessionId = "pi_provider_mem";
    const streamSimpleMem = providerMod.createAntigravityStreamSimple(memRuntime);
    await collectStream(
      streamSimpleMem(makeProviderModel(), {
        messages: [{ role: "user", content: "hi", timestamp: 1 }],
      }),
    );
    assert.equal(fs.existsSync(path.join(dir, "sessions.json")), false);
    const memBinding = sessionStoreMod.getSessionBinding(dir, "pi_provider_mem", false);
    assert.ok(memBinding);
    assert.equal(memBinding.agyConversationId, "conv_provider_mem");

    // toolUse 分段提前绑定 conversationId，保留旧 lastSyncedMsgCount 水位，done 才推进水位
    const dir2 = makeTempDir("agy-tooluse-binding-");
    const store2 = new replayMod.ReplayStore({ autoSweep: false });
    try {
      sessionStoreMod.saveSessionBinding(dir2, {
        piSessionId: "pi_early_bind",
        agyConversationId: "conv_old",
        lastSyncedMsgCount: 3,
        accountId: "primary",
        modelId: "gemini-4-neon",
        updatedAt: Date.now(),
      });
      let capturedRecorder: any = null;
      const runtime2 = makeProviderRuntime(dir2, store2, (options: any) => {
        capturedRecorder = options.recorder;
        options.recorder.pushEvent({ type: "conversation", conversationId: "conv_early" });
        options.recorder.pushEvent({
          type: "tool_done",
          stepIndex: 0,
          tool: "read_file",
          input: { Path: "a.ts" },
          output: "content",
          isError: false,
          kind: "read",
          path: "a.ts",
        });
        return {
          runId: options.runId,
          recorder: options.recorder,
          ready: Promise.resolve(),
          completion: Promise.resolve(),
          abort() {},
        };
      });
      runtime2.piSessionId = "pi_early_bind";
      const streamSimple2 = providerMod.createAntigravityStreamSimple(runtime2);
      const model = makeProviderModel();
      const firstEvents = await collectStream(
        streamSimple2(model, {
          messages: [{ role: "user", content: "读取文件", timestamp: 1 }],
        }),
      );
      const firstDone = firstEvents[firstEvents.length - 1];
      assert.equal(firstDone.type, "done");
      assert.equal(firstDone.reason, "toolUse");
      const bindingAfterToolUse = sessionStoreMod.getSessionBinding(dir2, "pi_early_bind");
      assert.ok(bindingAfterToolUse);
      assert.equal(bindingAfterToolUse.agyConversationId, "conv_early");
      assert.equal(bindingAfterToolUse.lastSyncedMsgCount, 3);
      const toolCallBlock = firstDone.message.content.find((b: any) => b.type === "toolCall");
      assert.ok(toolCallBlock);
      capturedRecorder.pushEvent({
        type: "done",
        stopReason: "end_turn",
        conversationId: "conv_early",
        usage: { inputTokens: 5, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
      });
      const context2 = {
        messages: [
          { role: "user", content: "读取文件", timestamp: 1 },
          firstDone.message,
          {
            role: "toolResult",
            toolCallId: toolCallBlock.id,
            toolName: "agy_tool",
            content: [{ type: "text", text: "content" }],
            isError: false,
            timestamp: Date.now(),
          },
        ],
      };
      const secondEvents = await collectStream(streamSimple2(model, context2));
      const secondDone = secondEvents[secondEvents.length - 1];
      assert.equal(secondDone.type, "done");
      assert.equal(secondDone.reason, "stop");
      const finalBinding = sessionStoreMod.getSessionBinding(dir2, "pi_early_bind");
      assert.equal(finalBinding.agyConversationId, "conv_early");
      assert.equal(finalBinding.lastSyncedMsgCount, 4);
    } finally {
      store2.disposeAll();
      cleanupDir(dir2);
    }
  } finally {
    store.disposeAll();
    cleanupDir(dir);
  }
});

test("P1-6 path: normalizeToolPath 剥离 file:// 与 Windows /D:/，CLI/ACP 补齐路径键", () => {
  assert.equal(
    configMod.normalizeToolPath("/D:/aiwork/piwork/pi-plugins/package.json"),
    "D:/aiwork/piwork/pi-plugins/package.json",
  );
  assert.equal(
    configMod.normalizeToolPath("/D:\\aiwork\\file.ts"),
    "D:\\aiwork\\file.ts",
  );
  const fromUrl = configMod.normalizeToolPath(
    "file:///D:/aiwork/piwork/pi-plugins/package.json",
  );
  assert.equal(fromUrl.startsWith("file:"), false);
  assert.equal(fromUrl.startsWith("/D:"), false);
  assert.equal(fromUrl.replace(/\\/g, "/"), "D:/aiwork/piwork/pi-plugins/package.json");
  const decoded = configMod.normalizeToolPath("file:///D:/a%20b/c.ts");
  assert.equal(decoded.replace(/\\/g, "/").includes("a b/c.ts"), true);
  assert.equal(configMod.normalizeToolPath("src/a.ts"), "src/a.ts");

  // CLI 路径候选键 File / DirectoryPath / SearchDirectory 与规范化
  const cliEvents: any[] = [];
  const parser = new cliMod.CliNdjsonParser((event: any) => cliEvents.push(event));
  const feedTool = (index: number, name: string, parameters: any) => {
    parser.feedLine(
      JSON.stringify({
        event: "step_update",
        step_update: {
          step_index: index,
          state: "DONE",
          step_type: "tool",
          tool_name: name,
          tool_info: { name, parameters, output: "ok" },
        },
      }),
    );
  };
  feedTool(0, "read_file", { File: "file:///D:/ws/a.ts" });
  feedTool(1, "read_file", { TargetFile: "/D:/ws/b.ts" });
  feedTool(2, "list_dir", { SearchDirectory: "file:///D:/ws/src" });
  feedTool(3, "grep_search", { DirectoryPath: "/D:/ws/lib" });
  const toolEvents = cliEvents.filter((event: any) => event.type === "tool_done");
  assert.equal(toolEvents[0].path.replace(/\\/g, "/"), "D:/ws/a.ts");
  assert.equal(toolEvents[1].path, "D:/ws/b.ts");
  assert.equal(toolEvents[2].path.replace(/\\/g, "/"), "D:/ws/src");
  assert.equal(toolEvents[3].path, "D:/ws/lib");

  // ACP mapper 路径候选键与规范化
  const mapper = new acpMod.AcpUpdateMapper();
  const acpEvents1 = mapper.handleUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "path-1",
    name: "read_file",
    rawInput: { File: "file:///D:/ws/a.ts" },
    status: "completed",
    rawOutput: "ok",
  });
  assert.equal(acpEvents1.length, 1);
  assert.equal((acpEvents1[0] as any).path.replace(/\\/g, "/"), "D:/ws/a.ts");
  const acpEvents2 = mapper.handleUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "path-2",
    name: "list_dir",
    rawInput: { SearchDirectory: "/D:/ws/src" },
    status: "completed",
    rawOutput: "listing",
  });
  assert.equal((acpEvents2[0] as any).path, "D:/ws/src");
  const acpEvents3 = mapper.handleUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "path-3",
    name: "grep_search",
    rawInput: { DirectoryPath: "file:///D:/ws/lib" },
    status: "completed",
    rawOutput: "matches",
  });
  assert.equal((acpEvents3[0] as any).path.replace(/\\/g, "/"), "D:/ws/lib");
});

test("P2-3: 文件锁 token 归属校验、models 错误脱敏、/agy pool use default/clear 与连接驱逐", async () => {
  const dir = makeTempDir("agy-p2-3-");
  try {
    // 1. 文件锁 token 归属校验
    const lockPath = path.join(dir, "token.lock");
    const token = configMod.withFileLockSync(lockPath, () => {
      const payload = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      assert.match(String(payload.token), /^\d+:\d+:/);
      return payload.token;
    });
    assert.ok(token);
    assert.equal(fs.existsSync(lockPath), false);
    // 模拟超时后锁已被其它进程替换：释放时不得误删他进程新锁
    configMod.withFileLockSync(lockPath, () => {
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: 999999, at: Date.now(), token: "foreign-owner-token" }),
        "utf8",
      );
    });
    assert.equal(fs.existsSync(lockPath), true);
    assert.equal(
      JSON.parse(fs.readFileSync(lockPath, "utf8")).token,
      "foreign-owner-token",
    );
    fs.unlinkSync(lockPath);

    // 2. models fetchLiveModels 错误脱敏
    const secretSpawn = makeSimpleFakeSpawn((_index, child) => {
      setImmediate(() => {
        child.stderr.write(
          "failed via https://alice:topsecret@proxy.local:8080 Bearer superSecretToken123",
        );
        child.exitCode = 1;
        child.emit("close", 1, null);
      });
    });
    await assert.rejects(
      () =>
        modelsMod.fetchLiveModels("fake-agy", {}, undefined, 5000, {
          spawnImpl: secretSpawn.spawnImpl,
        }),
      (err: any) => {
        assert.equal(String(err.message).includes("topsecret"), false);
        assert.equal(String(err.message).includes("superSecretToken123"), false);
        assert.match(String(err.message), /\*\*\*:\*\*\*/);
        assert.match(String(err.message), /Bearer \*\*\*/);
        return true;
      },
    );

    // 3. /agy pool use default / clear 恢复默认路由 + 代理/停用/移除即时驱逐连接
    const evicted: string[] = [];
    const store = new replayMod.ReplayStore({ autoSweep: false });
    const runtime = makeProviderRuntime(dir, store, () => {
      throw new Error("no prompt in command test");
    });
    runtime.acpPool = {
      size: 0,
      closeAll() {},
      closeByAccount(accountId: string) {
        evicted.push(accountId);
        return 1;
      },
      startPrompt() {
        throw new Error("no prompt in command test");
      },
    };
    const notices: Array<{ message: string; type: string }> = [];
    const ctx: any = {
      hasUI: true,
      cwd: dir,
      model: undefined,
      signal: undefined,
      sessionManager: {
        getSessionId: () => "pi_cmd_test",
        getSessionFile: () => undefined,
        getBranch: () => [],
      },
      ui: {
        notify(message: string, type: string = "info") {
          notices.push({ message, type });
        },
        async input() {
          return undefined;
        },
        async confirm() {
          return false;
        },
      },
    };
    const acc = accountsMod.addAccount(dir, "偏好账号");
    accountsMod.setPreferredAccount(dir, "gemini", acc.id);
    accountsMod.setPreferredAccount(dir, "claude", acc.id);
    await commandsMod.handleAgyCommand("pool use default gemini", ctx, runtime);
    assert.equal(accountsMod.loadPoolState(dir).preferredByFamily.gemini, undefined);
    assert.equal(accountsMod.loadPoolState(dir).preferredByFamily.claude, acc.id);
    await commandsMod.handleAgyCommand("pool use clear claude", ctx, runtime);
    assert.equal(accountsMod.loadPoolState(dir).preferredByFamily.claude, undefined);
    assert.ok(notices.some((item) => /默认账号路由顺序/.test(item.message)));

    await commandsMod.handleAgyCommand(
      `pool proxy ${acc.id} http://127.0.0.1:8888`,
      ctx,
      runtime,
    );
    assert.equal(accountsMod.getAccount(dir, acc.id).proxyUrl, "http://127.0.0.1:8888");
    assert.deepEqual(evicted, [acc.id]);
    await commandsMod.handleAgyCommand(`pool disable ${acc.id}`, ctx, runtime);
    assert.equal(accountsMod.getAccount(dir, acc.id).enabled, false);
    assert.deepEqual(evicted, [acc.id, acc.id]);
    await commandsMod.handleAgyCommand(`pool remove ${acc.id}`, ctx, runtime);
    assert.equal(accountsMod.getAccount(dir, acc.id), undefined);
    assert.deepEqual(evicted, [acc.id, acc.id, acc.id]);

    // hasUI=false 的 login 返回明确手动登录指引并安全中止
    const noUiAccount = accountsMod.addAccount(dir, "无界面账号");
    const noUiNotices: string[] = [];
    const ctxNoUi: any = {
      ...ctx,
      hasUI: false,
      ui: {
        notify(message: string) {
          noUiNotices.push(message);
        },
        async input() {
          throw new Error("hasUI=false 不应调用交互输入");
        },
      },
    };
    await commandsMod.handleAgyCommand(`pool login ${noUiAccount.id}`, ctxNoUi, runtime);
    assert.equal(noUiNotices.some((msg) => /手动登录指引/.test(msg)), true);
    assert.equal(accountsMod.getAccount(dir, noUiAccount.id).authRequired, true);
    store.disposeAll();
  } finally {
    cleanupDir(dir);
  }
});

test("P0-R2-1 acp: auto/accept-edits 下发 session/set_mode default，guard 拦截 send_command_input 的 Input/title 高危命令", async () => {
  const options = makePermissionOptions();
  const workspace = { cwd: process.cwd(), addDirs: [] };
  const dangerousCases = [
    {
      toolCall: {
        kind: "execute",
        name: "send_command_input",
        rawInput: { Input: "Remove-Item -Recurse -Force ./tmp" },
      },
    },
    {
      toolCall: {
        kind: "execute",
        name: "send_command_input",
        rawInput: { input: "rm -rf ./tmp" },
      },
    },
    {
      toolCall: {
        kind: "execute",
        name: "send_command_input",
        rawInput: { Input: "" },
        title: "Remove-Item -Recurse -Force .",
      },
    },
    {
      toolCall: {
        kind: "execute",
        name: "send_command_input",
        rawInput: {},
        title: "rm -rf /",
      },
    },
  ];
  for (const item of dangerousCases) {
    assert.deepEqual(
      acpMod.selectAcpPermissionOutcome(
        { options, toolCall: item.toolCall },
        "auto",
        undefined,
        workspace,
      ),
      { outcome: "selected", optionId: "reject-once" },
    );
  }
  assert.deepEqual(
    acpMod.selectAcpPermissionOutcome(
      {
        options,
        toolCall: {
          kind: "execute",
          name: "send_command_input",
          rawInput: { Input: "echo safe" },
        },
      },
      "auto",
      undefined,
      workspace,
    ),
    { outcome: "selected", optionId: "allow-once" },
  );

  const dir = makeTempDir("agy-acp-r2-mode-");
  const store = new replayMod.ReplayStore({ autoSweep: false });
  try {
    const account = accountsMod.listAccounts(dir)[0];
    const config = configMod.normalizeConfig({
      transport: "acp",
      agyBin: "fake-agy",
      timeoutMs: 5000,
    });
    const captureSetModes = async (
      effectiveMode: string,
      rejectDefault: boolean = false,
    ): Promise<string[]> => {
      const recorded: string[] = [];
      const pool = new acpMod.AcpClientPool({
        idleTtlMs: 60_000,
        sweepIntervalMs: 60_000,
        sessionIdleTimeoutMs: 1000,
        spawnImpl: ((_bin: string, _args: string[], _opts: any) =>
          makeAcpFakeChild((msg: any, send: (obj: any) => void) => {
            const reply = (result: any) => send({ jsonrpc: "2.0", id: msg.id, result });
            if (msg.method === "initialize") {
              reply({});
              return;
            }
            if (msg.method === "session/new") {
              reply({ sessionId: "sess-mode" });
              return;
            }
            if (
              msg.method === "session/set_model" ||
              msg.method === "session/set_config_option"
            ) {
              reply({});
              return;
            }
            if (msg.method === "session/set_mode") {
              const modeId = msg.params?.modeId;
              recorded.push(modeId);
              if (rejectDefault && modeId === "default") {
                send({
                  jsonrpc: "2.0",
                  id: msg.id,
                  error: { code: -32602, message: "unsupported modeId: default" },
                });
                return;
              }
              reply({});
              return;
            }
            if (msg.method === "session/prompt") {
              reply({ stopReason: "end_turn" });
              return;
            }
          })) as any,
      });
      try {
        const rec = new replayMod.AgyRunRecorder(`mode-${effectiveMode}-${rejectDefault}`);
        const handle = pool.startPrompt({
          account,
          config,
          dataDir: dir,
          cwd: dir,
          effectiveMode: effectiveMode as any,
          addDirs: [],
          modelId: "gemini-4-neon",
          modelSlug: "gemini-4-neon-high",
          prompt: "hi",
          images: [],
          runId: rec.runId,
          recorder: rec,
          replayStore: store,
        });
        await handle.ready;
        await handle.completion;
      } finally {
        pool.closeAll();
      }
      return recorded;
    };
    assert.deepEqual(await captureSetModes("auto"), ["default"]);
    assert.deepEqual(await captureSetModes("accept-edits"), ["default"]);
    assert.deepEqual(await captureSetModes("plan"), ["plan"]);
    assert.deepEqual(await captureSetModes("skip"), []);
    assert.deepEqual(await captureSetModes("auto", true), ["default", "auto"]);
  } finally {
    store.disposeAll();
    cleanupDir(dir);
  }
});

test("P1-R2-1 output: ACP/CLI 解包 rawOutput/output/content，write_file 不产出 {}，run_command 输出纯文本", () => {
  const mapper = new acpMod.AcpUpdateMapper();
  assert.deepEqual(
    mapper.handleUpdate({
      sessionUpdate: "tool_call",
      toolCallId: "wf-1",
      name: "write_file",
      rawInput: { Path: "src/a.ts" },
      kind: "write",
      status: "in_progress",
    }),
    [],
  );
  const writeDone = mapper.handleUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "wf-1",
    status: "completed",
    rawOutput: {},
    content: [{ type: "diff", path: "src/a.ts", newText: "hello" }],
  });
  assert.equal(writeDone.length, 1);
  assert.equal((writeDone[0] as any).output, undefined);
  assert.equal("output" in (writeDone[0] as any), false);

  mapper.handleUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "cmd-1",
    name: "run_command",
    rawInput: { CommandLine: "echo hello" },
    kind: "execute",
    status: "in_progress",
  });
  const cmdDone = mapper.handleUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "cmd-1",
    status: "completed",
    rawOutput: { output: "Command exited with code 0.\n\nhello", exit_code: 0 },
    content: [
      {
        type: "content",
        content: { type: "text", text: "Command exited with code 0.\n\nhello" },
      },
    ],
  });
  assert.equal(
    (cmdDone[0] as any).output,
    "Command exited with code 0.\n\nhello",
  );

  mapper.handleUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "c-2",
    name: "read_file",
    status: "in_progress",
  });
  const contentOnly = mapper.handleUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "c-2",
    status: "completed",
    content: [{ type: "content", content: { type: "text", text: "纯文本块" } }],
  });
  assert.equal((contentOnly[0] as any).output, "纯文本块");

  mapper.handleUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "c-3",
    name: "run_command",
    status: "in_progress",
  });
  const stderrDone = mapper.handleUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "c-3",
    status: "completed",
    rawOutput: { output: "out", stderr: "warn" },
  });
  assert.equal((stderrDone[0] as any).output, "out\nwarn");

  mapper.handleUpdate({
    sessionUpdate: "tool_call",
    toolCallId: "c-4",
    name: "custom",
    status: "in_progress",
  });
  const structuredDone = mapper.handleUpdate({
    sessionUpdate: "tool_call_update",
    toolCallId: "c-4",
    status: "completed",
    rawOutput: { foo: 1 },
  });
  assert.equal((structuredDone[0] as any).output, JSON.stringify({ foo: 1 }));

  const cliEvents: any[] = [];
  const parser = new cliMod.CliNdjsonParser((event: any) => cliEvents.push(event));
  parser.feedLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 0,
        state: "DONE",
        step_type: "tool",
        tool_name: "write_file",
        tool_info: { name: "write_file", parameters: { Path: "a.ts" }, output: {} },
      },
    }),
  );
  parser.feedLine(
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 1,
        state: "DONE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: {
          name: "run_command",
          parameters: { CommandLine: "x" },
          output: { output: "done ok", stderr: "warn-line" },
        },
      },
    }),
  );
  const cliDone = cliEvents.filter((event: any) => event.type === "tool_done");
  assert.equal(cliDone.length, 2);
  assert.equal(cliDone[0].output, undefined);
  assert.equal("output" in cliDone[0], false);
  assert.equal(cliDone[1].output, "done ok\nwarn-line");
});

test("P2-R2-1 index: persistSession=false 状态栏更新读取内存绑定且不创建磁盘 sessions 文件", () => {
  const base = makeTempDir("agy-status-mem-");
  const dir = path.join(base, "antigravity-not-created");
  try {
    sessionStoreMod.saveSessionBinding(
      dir,
      {
        piSessionId: "pi_status_mem",
        agyConversationId: "conv_status_mem",
        lastSyncedMsgCount: 0,
        accountId: "memory-account",
        updatedAt: Date.now(),
      },
      false,
    );
    assert.equal(fs.existsSync(dir), false);
    const statuses: Array<{ key: string; value: string | undefined }> = [];
    const ctx: any = {
      cwd: base,
      model: { provider: "antigravity" },
      sessionManager: { getSessionId: () => "pi_status_mem" },
      ui: {
        setStatus(key: string, value: string | undefined) {
          statuses.push({ key, value });
        },
      },
    };
    const runtime: any = {
      dataDir: dir,
      config: configMod.normalizeConfig({ transport: "acp", permissionMode: "follow" }),
      piSessionId: "pi_status_mem",
      piSafetyMode: "guard",
      persistSession: false,
    };
    indexMod.updateStatusBar(ctx, runtime);
    assert.equal(statuses.length, 1);
    assert.equal(statuses[0].key, "antigravity");
    assert.equal(statuses[0].value, "AGY ACP · auto · memory-account");
    assert.equal(fs.existsSync(dir), false);
    assert.equal(fs.existsSync(path.join(dir, "sessions.lock")), false);
    assert.equal(fs.existsSync(path.join(dir, "sessions.json")), false);
  } finally {
    cleanupDir(base);
  }
});

test("P2-R2-2 account env: 未配置 proxyUrl 时主/备用账号完整继承宿主 HTTPS_PROXY 并补齐 NO_PROXY 回环", () => {
  const dir = makeTempDir("agy-proxy-env-");
  const proxyNames = new Set(["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY"]);
  const snapshot = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (proxyNames.has(key.toUpperCase())) snapshot.set(key, process.env[key]);
  }
  try {
    for (const key of Object.keys(process.env)) {
      if (proxyNames.has(key.toUpperCase())) delete process.env[key];
    }
    process.env.HTTPS_PROXY = "http://127.0.0.1:7890";

    const config = configMod.normalizeConfig({});
    const primary = { id: "primary", alias: "本机主账号", isPrimary: true };
    const backup = accountsMod.addAccount(dir, "备用账号");
    const envs = [
      accountsMod.buildAccountEnv(primary as any, config, dir),
      accountsMod.buildAccountEnv(backup, config, dir),
    ];
    for (const env of envs) {
      assert.equal(env.HTTPS_PROXY, "http://127.0.0.1:7890");
      const noProxyItems = String(env.NO_PROXY ?? "").split(",");
      for (const host of ["127.0.0.1", "localhost", "::1"]) {
        assert.ok(noProxyItems.includes(host), `NO_PROXY 缺少本地回环 ${host}`);
      }
    }

    // 账号单独配置 proxyUrl 时覆盖宿主代理
    const overridden = accountsMod.buildAccountEnv(
      { ...backup, proxyUrl: "http://127.0.0.1:9999" },
      config,
      dir,
    );
    assert.equal(overridden.HTTPS_PROXY, "http://127.0.0.1:9999");
    assert.equal(overridden.HTTP_PROXY, "http://127.0.0.1:9999");
    assert.equal(overridden.ALL_PROXY, "http://127.0.0.1:9999");
  } finally {
    for (const key of Object.keys(process.env)) {
      if (proxyNames.has(key.toUpperCase())) delete process.env[key];
    }
    for (const [key, value] of snapshot) {
      if (value !== undefined) process.env[key] = value;
    }
    cleanupDir(dir);
  }
});

test("P2-R2-3 config buildProxyEnv: 兼容大小写混合宿主代理且配置代理覆盖并清理变体", () => {
  const mixed = configMod.buildProxyEnv(
    {
      Https_Proxy: "http://127.0.0.1:7891",
      Http_Proxy: "http://127.0.0.1:7892",
      All_Proxy: "http://127.0.0.1:7893",
      No_Proxy: "example.com",
    },
    "",
  );
  if (process.platform === "win32") {
    assert.equal(mixed.HTTPS_PROXY, "http://127.0.0.1:7891");
    assert.equal(mixed.HTTP_PROXY, "http://127.0.0.1:7892");
    assert.equal(mixed.ALL_PROXY, "http://127.0.0.1:7893");
    assert.equal(mixed.Https_Proxy, undefined);
    assert.equal(mixed.No_Proxy, undefined);
  } else {
    assert.equal(mixed.Https_Proxy, "http://127.0.0.1:7891");
  }
  assert.ok(String(mixed.NO_PROXY).split(",").includes("example.com"));
  assert.ok(String(mixed.NO_PROXY).split(",").includes("127.0.0.1"));

  const lower = configMod.buildProxyEnv(
    { https_proxy: "http://127.0.0.1:7890", no_proxy: "foo.local" },
    "",
  );
  if (process.platform === "win32") {
    assert.equal(lower.HTTPS_PROXY, "http://127.0.0.1:7890");
    assert.equal(lower.https_proxy, undefined);
    assert.equal(lower.no_proxy, undefined);
  } else {
    assert.equal(lower.https_proxy, "http://127.0.0.1:7890");
    assert.equal(lower.no_proxy, lower.NO_PROXY);
  }
  assert.equal(lower.NO_PROXY, "foo.local,127.0.0.1,localhost,::1");

  const overridden = configMod.buildProxyEnv(
    {
      HTTPS_PROXY: "http://old:1",
      Https_Proxy: "http://mixed:2",
      https_proxy: "http://lower:3",
      NO_PROXY: "example.com",
    },
    "http://new:8888",
  );
  assert.equal(overridden.HTTPS_PROXY, "http://new:8888");
  assert.equal(overridden.HTTP_PROXY, "http://new:8888");
  assert.equal(overridden.ALL_PROXY, "http://new:8888");
  assert.equal(overridden.Https_Proxy, undefined);
  assert.ok(String(overridden.NO_PROXY).split(",").includes("example.com"));
  if (process.platform === "win32") {
    assert.equal(overridden.https_proxy, undefined);
  } else {
    assert.equal(overridden.https_proxy, "http://new:8888");
  }
});

test("P1-1 acp idle watchdog: 持续活动不硬切，空闲超时发 session/cancel 并忽略迟到权限请求", async () => {
  const dir = makeTempDir("agy-acp-idle-");
  try {
    const account = accountsMod.listAccounts(dir)[0];
    const config = configMod.normalizeConfig({ transport: "acp", agyBin: "fake-agy", timeoutMs: 800 });
    const makeOptions = (store: any, recorder: any, prompt: string) => ({
      account,
      config,
      dataDir: dir,
      cwd: dir,
      effectiveMode: "skip" as const,
      addDirs: [],
      modelId: "gemini-4-neon",
      modelSlug: "gemini-4-neon-high",
      prompt,
      images: [],
      runId: recorder.runId,
      recorder,
      replayStore: store,
    });

    // ① 每 200ms 持续推送 agent_message_chunk 共 1.6s+（超过 2×800ms），不得被硬切
    {
      const store = new replayMod.ReplayStore({ autoSweep: false });
      let cancelCount = 0;
      const pool = new acpMod.AcpClientPool({
        idleTtlMs: 60_000,
        sweepIntervalMs: 60_000,
        sessionIdleTimeoutMs: 2000,
        spawnImpl: ((_bin: string, _args: string[], _opts: any) =>
          makeAcpFakeChild((msg: any, send: (obj: any) => void) => {
            const reply = (result: any) => send({ jsonrpc: "2.0", id: msg.id, result });
            if (msg.method === "initialize") return reply({});
            if (msg.method === "session/new") return reply({ sessionId: "sess-idle-active" });
            if (
              msg.method === "session/set_model" ||
              msg.method === "session/set_config_option" ||
              msg.method === "session/set_mode"
            ) return reply({});
            if (msg.method === "session/cancel") { cancelCount++; return; }
            if (msg.method !== "session/prompt") return;
            let tick = 0;
            const timer = setInterval(() => {
              tick++;
              if (tick <= 8) {
                send({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: {
                    sessionId: "sess-idle-active",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { text: `T${tick}` },
                    },
                  },
                });
              } else {
                clearInterval(timer);
                send({
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    stopReason: "end_turn",
                    usage: {
                      inputTokens: 10,
                      outputTokens: 5,
                      cachedReadTokens: 0,
                      cachedWriteTokens: 0,
                      totalTokens: 15,
                    },
                  },
                });
              }
            }, 200);
            timer.unref?.();
          })) as any,
      });
      try {
        const recorder = new replayMod.AgyRunRecorder("idle-active");
        const events: any[] = [];
        recorder.addListener((event: any) => events.push(event));
        const handle = pool.startPrompt(makeOptions(store, recorder, "keep streaming"));
        await handle.ready;
        await handle.completion;
        assert.equal(cancelCount, 0);
        const text = events
          .filter((e) => e.type === "text_delta")
          .map((e) => e.text)
          .join("");
        assert.equal(text, "T1T2T3T4T5T6T7T8");
        assert.equal(events.some((e) => e.type === "error"), false);
        assert.ok(events.some((e) => e.type === "done"));
      } finally {
        pool.closeAll();
        store.disposeAll();
      }
    }

    // ② 停止推送超过 800ms 触发空闲超时：发 session/cancel、上报超时错误、忽略迟到权限请求
    {
      const store = new replayMod.ReplayStore({ autoSweep: false });
      let cancelCount = 0;
      let latePermissionReplies = 0;
      let firstPromptId: number | null = null;
      const pool = new acpMod.AcpClientPool({
        idleTtlMs: 60_000,
        sweepIntervalMs: 60_000,
        sessionIdleTimeoutMs: 2000,
        spawnImpl: ((_bin: string, _args: string[], _opts: any) =>
          makeAcpFakeChild((msg: any, send: (obj: any) => void) => {
            if (msg.method === undefined) {
              if (msg.id === 4242) latePermissionReplies++;
              return;
            }
            const reply = (result: any) => send({ jsonrpc: "2.0", id: msg.id, result });
            if (msg.method === "initialize") return reply({});
            if (msg.method === "session/new") return reply({ sessionId: "sess-idle-timeout" });
            if (
              msg.method === "session/set_model" ||
              msg.method === "session/set_config_option" ||
              msg.method === "session/set_mode"
            ) return reply({});
            if (msg.method === "session/cancel") {
              cancelCount++;
              setTimeout(() => {
                send({
                  jsonrpc: "2.0",
                  id: 4242,
                  method: "session/request_permission",
                  params: {
                    sessionId: "sess-idle-timeout",
                    options: [{ optionId: "allow-once", kind: "allow_once", name: "Allow" }],
                  },
                });
              }, 20);
              setTimeout(() => {
                if (firstPromptId !== null) {
                  const id = firstPromptId;
                  firstPromptId = null;
                  send({
                    jsonrpc: "2.0",
                    id,
                    result: {
                      stopReason: "cancelled",
                      usage: {
                        inputTokens: 0,
                        outputTokens: 0,
                        cachedReadTokens: 0,
                        cachedWriteTokens: 0,
                        totalTokens: 0,
                      },
                    },
                  });
                }
              }, 150);
              return;
            }
            if (msg.method !== "session/prompt") return;
            firstPromptId = msg.id;
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "sess-idle-timeout",
                update: {
                  sessionUpdate: "agent_message_chunk",
                  content: { text: "before-idle" },
                },
              },
            });
          })) as any,
      });
      try {
        const recorder = new replayMod.AgyRunRecorder("idle-timeout");
        const events: any[] = [];
        recorder.addListener((event: any) => events.push(event));
        const handle = pool.startPrompt(makeOptions(store, recorder, "go idle"));
        await handle.ready;
        await handle.completion;
        assert.ok(cancelCount >= 1, "空闲超时必须发送 session/cancel");
        assert.equal(latePermissionReplies, 0, "已中止回合的迟到权限请求不得继续响应");
        const errorEvent = events.find((e) => e.type === "error");
        assert.ok(errorEvent);
        assert.match(errorEvent.message, /ACP 空闲超时：session\/prompt（800ms 无活动）/);
        assert.equal(errorEvent.code, "ACP_IDLE_TIMEOUT");
      } finally {
        pool.closeAll();
        store.disposeAll();
      }
    }
  } finally {
    cleanupDir(dir);
  }
});

test("P1-2 usage: ACP usage_update 缩放单次上下文、CLI 多步取末步真实上下文不虚高", async () => {
  const dir = makeTempDir("agy-usage-context-");
  const store = new replayMod.ReplayStore({ autoSweep: false });
  try {
    // ACP：3 次内部调用，最后一次 usage_update.used=12000，终态 result.usage 为累加值
    const pool = new acpMod.AcpClientPool({
      idleTtlMs: 60_000,
      sweepIntervalMs: 60_000,
      spawnImpl: ((_bin: string, _args: string[], _opts: any) =>
        makeAcpFakeChild((msg: any, send: (obj: any) => void) => {
          const reply = (result: any) => send({ jsonrpc: "2.0", id: msg.id, result });
          if (msg.method === "initialize") return reply({});
          if (msg.method === "session/new") return reply({ sessionId: "sess-usage" });
          if (
            msg.method === "session/set_model" ||
            msg.method === "session/set_config_option" ||
            msg.method === "session/set_mode"
          ) return reply({});
          if (msg.method !== "session/prompt") return;
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "sess-usage",
              update: { sessionUpdate: "agent_message_chunk", content: { text: "usage-ok" } },
            },
          });
          for (const used of [10000, 11500, 12000]) {
            send({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "sess-usage",
                update: { sessionUpdate: "usage_update", used, size: 1048576 },
              },
            });
          }
          reply({
            stopReason: "end_turn",
            usage: {
              inputTokens: 18000,
              cachedReadTokens: 28000,
              outputTokens: 250,
              cachedWriteTokens: 0,
              totalTokens: 999999,
            },
          });
        })) as any,
    });
    try {
      const account = accountsMod.listAccounts(dir)[0];
      const config = configMod.normalizeConfig({ transport: "acp", agyBin: "fake-agy", timeoutMs: 5000 });
      const recorder = new replayMod.AgyRunRecorder("usage-acp-scale");
      const events: any[] = [];
      recorder.addListener((event: any) => events.push(event));
      const handle = pool.startPrompt({
        account,
        config,
        dataDir: dir,
        cwd: dir,
        effectiveMode: "skip",
        addDirs: [],
        modelId: "gemini-4-neon",
        modelSlug: "gemini-4-neon-high",
        prompt: "scale usage",
        images: [],
        runId: recorder.runId,
        recorder,
        replayStore: store,
      });
      await handle.ready;
      await handle.completion;
      const done = events.find((e) => e.type === "done");
      assert.ok(done?.usage);
      assert.equal(done.usage.inputTokens + done.usage.cacheReadTokens, 12000);
      assert.equal(done.usage.outputTokens, 250);
      assert.ok(
        Math.abs(done.usage.cacheReadTokens / 12000 - 28000 / 46000) < 0.001,
        "按比例保留 cacheRead 命中率",
      );
      assert.equal(done.usage.totalTokens, 12250);
    } finally {
      pool.closeAll();
    }
    const mapper = new acpMod.AcpUpdateMapper();
    mapper.handleUpdate({ sessionUpdate: "usage_update", used: 12408, size: 1048576 });
    assert.equal(mapper.contextUsed, 12408);

    // CLI：3 步 step_update + result.usage 累计值，input/cacheRead 取末步
    const cliEvents: any[] = [];
    const parser = new cliMod.CliNdjsonParser((event: any) => cliEvents.push(event));
    const steps = [
      { input: 6000, cacheRead: 9000, output: 100 },
      { input: 5000, cacheRead: 9000, output: 100 },
      { input: 3000, cacheRead: 9000, output: 100 },
    ];
    steps.forEach((step, index) => {
      parser.feedLine(
        JSON.stringify({
          event: "step_update",
          step_update: {
            step_index: index,
            state: "ACTIVE",
            step_type: "agent_response",
            usage: {
              input_tokens: step.input,
              cache_read_tokens: step.cacheRead,
              output_tokens: step.output,
            },
          },
        }),
      );
    });
    parser.feedLine(
      JSON.stringify({
        event: "result",
        result: {
          conversation_id: "conv_usage_cli",
          status: "SUCCESS",
          response: "ok",
          usage: {
            input_tokens: 18000,
            cache_read_tokens: 27000,
            output_tokens: 300,
            total_tokens: 999999,
          },
        },
      }),
    );
    const cliDone = cliEvents[cliEvents.length - 1];
    assert.equal(cliDone.type, "done");
    assert.equal(cliDone.usage.inputTokens, 3000);
    assert.equal(cliDone.usage.cacheReadTokens, 9000);
    assert.equal(cliDone.usage.outputTokens, 300);
    assert.equal(cliDone.usage.totalTokens, 12300);
    assert.equal(parser.usageValue.totalTokens, 12300);
  } finally {
    store.disposeAll();
    cleanupDir(dir);
  }
});

test("P1-3 prompt-builder: 压缩回退与 antigravity 助手锚点交接", () => {
  const dir = makeTempDir("agy-prompt-anchor-");
  try {
    const binding = {
      piSessionId: "s-anchor",
      agyConversationId: "conv-anchor",
      accountId: "primary",
      modelId: "gemini-4-neon",
      lastSyncedMsgCount: 6,
      updatedAt: Date.now(),
    };

    // 压缩/分叉后 historyCount(3) < lastSynced(6)：必须回退 handoff，保留 DeepSeek 暗号
    const compressed = [
      userMessage("压缩摘要：历史决策", 1),
      assistantMessage("累计摘要内容", "deepseek", 2),
      userMessage("请记住暗号 ORCA-9911", 3),
      userMessage("继续", 4),
    ];
    const handoff = promptMod.buildAgyPrompt({
      messages: compressed,
      binding,
      dataDir: dir,
      transport: "acp",
      turnId: "t-compact",
    });
    assert.equal(handoff.mode, "handoff");
    assert.ok(handoff.acpText.includes("ORCA-9911"));

    // 连续 AGY 多轮（尾部含本回合 agy_tool toolResult）→ direct
    const agyRounds = [
      userMessage("u1", 1),
      assistantMessage("a1-agy", "antigravity", 2),
      {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "agy_tool",
        content: [{ type: "text", text: "tool-out" }],
        isError: false,
        timestamp: 3,
      },
      userMessage("u2", 4),
      assistantMessage("a2-agy", "antigravity", 5),
      {
        role: "toolResult",
        toolCallId: "tc-2",
        toolName: "agy_tool",
        content: [{ type: "text", text: "tool-out-2" }],
        isError: false,
        timestamp: 6,
      },
      userMessage("第三轮继续", 7),
    ];
    const direct = promptMod.buildAgyPrompt({
      messages: agyRounds,
      binding,
      dataDir: dir,
      transport: "acp",
      turnId: "t-direct",
    });
    assert.equal(direct.mode, "direct");
    assert.equal(direct.acpText, "第三轮继续");

    // AGY → DeepSeek 插入 1 轮 → 再切回 AGY：incremental 仅含 DeepSeek 轮次
    const interleaved = [
      userMessage("u1", 1),
      assistantMessage("a1-agy", "antigravity", 2),
      {
        role: "toolResult",
        toolCallId: "tc-1",
        toolName: "agy_tool",
        content: [{ type: "text", text: "tool-out" }],
        isError: false,
        timestamp: 3,
      },
      userMessage("请 DeepSeek 分析", 4),
      assistantMessage("DEEPSEEK_ANALYSIS", "deepseek", 5),
      userMessage("切回 AGY", 6),
    ];
    const incremental = promptMod.buildAgyPrompt({
      messages: interleaved,
      binding: { ...binding, lastSyncedMsgCount: 4 },
      dataDir: dir,
      transport: "acp",
      turnId: "t-inc",
    });
    assert.equal(incremental.mode, "incremental");
    assert.ok(incremental.acpText.includes("请 DeepSeek 分析"));
    assert.ok(incremental.acpText.includes("DEEPSEEK_ANALYSIS"));
    assert.ok(!incremental.acpText.includes("a1-agy"));
    assert.ok(!incremental.acpText.includes("tool-out"));
    assert.ok(incremental.fallbackHandoffPrompt);
    assert.ok(incremental.fallbackHandoffPrompt.includes("[Context handoff from earlier turns]"));
    assert.ok(incremental.fallbackHandoffPrompt.includes("a1-agy"));
    assert.ok(incremental.fallbackHandoffPrompt.includes("切回 AGY"));
    assert.ok(direct.fallbackHandoffPrompt?.includes("a1-agy"));
  } finally {
    cleanupDir(dir);
  }
});

test("P2-1 steering: 同会话新回合立即中止旧 run、复用同一 ACP 进程且不卡 5 秒", async () => {
  const dir = makeTempDir("agy-steering-");
  const store = new replayMod.ReplayStore({ autoSweep: false });
  let spawnCount = 0;
  let cancelCount = 0;
  let firstPromptId: number | null = null;
  let promptIndex = 0;
  const pool = new acpMod.AcpClientPool({
    idleTtlMs: 60_000,
    sweepIntervalMs: 60_000,
    sessionIdleTimeoutMs: 5000,
    spawnImpl: ((_bin: string, _args: string[], _opts: any) => {
      spawnCount++;
      return makeAcpFakeChild((msg: any, send: (obj: any) => void) => {
        const reply = (result: any) => send({ jsonrpc: "2.0", id: msg.id, result });
        if (msg.method === "initialize") return reply({});
        if (msg.method === "session/new") return reply({ sessionId: "sess-steer" });
        if (msg.method === "session/resume") return reply({});
        if (
          msg.method === "session/set_model" ||
          msg.method === "session/set_config_option" ||
          msg.method === "session/set_mode"
        ) return reply({});
        if (msg.method === "session/cancel") {
          cancelCount++;
          if (firstPromptId !== null) {
            const id = firstPromptId;
            firstPromptId = null;
            setTimeout(() => {
              send({ jsonrpc: "2.0", id, result: { stopReason: "cancelled" } });
            }, 10);
          }
          return;
        }
        if (msg.method !== "session/prompt") return;
        promptIndex++;
        if (promptIndex === 1) {
          firstPromptId = msg.id;
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "sess-steer",
              update: {
                sessionUpdate: "tool_call",
                toolCallId: "tc-steer",
                name: "read_file",
                rawInput: { Path: "a.ts" },
                kind: "read",
                status: "in_progress",
              },
            },
          });
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "sess-steer",
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: "tc-steer",
                status: "completed",
                rawOutput: "file-data",
              },
            },
          });
          return;
        }
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: "sess-steer",
            update: { sessionUpdate: "agent_message_chunk", content: { text: "STEER_OK" } },
          },
        });
        reply({
          stopReason: "end_turn",
          usage: {
            inputTokens: 5,
            outputTokens: 1,
            cachedReadTokens: 0,
            cachedWriteTokens: 0,
            totalTokens: 6,
          },
        });
      });
    }) as any,
  });
  try {
    const runtime = makeProviderRuntime(dir, store, () => {
      throw new Error("unexpected direct startPrompt");
    });
    runtime.acpPool = pool;
    runtime.config = configMod.normalizeConfig({
      transport: "acp",
      agyBin: "fake-agy",
      timeoutMs: 10_000,
    });
    const streamSimple = providerMod.createAntigravityStreamSimple(runtime);
    const model = makeProviderModel();
    const firstEvents = await collectStream(
      streamSimple(model, { messages: [{ role: "user", content: "first", timestamp: 1 }] }, {}),
    );
    const firstDone = firstEvents[firstEvents.length - 1];
    assert.equal(firstDone.type, "done");
    assert.equal(firstDone.reason, "toolUse");
    assert.equal(store.size, 1);

    const started = Date.now();
    const secondEvents = await collectStream(
      streamSimple(
        model,
        {
          messages: [
            { role: "user", content: "first", timestamp: 1 },
            firstDone.message,
            { role: "user", content: "steer now", timestamp: 2 },
          ],
        },
        {},
      ),
    );
    const elapsed = Date.now() - started;
    const secondDone = secondEvents[secondEvents.length - 1];
    assert.equal(secondDone.type, "done");
    assert.equal(secondDone.reason, "stop");
    assert.ok(
      secondEvents.some((e: any) => e.type === "text_delta" && e.delta === "STEER_OK"),
    );
    assert.ok(cancelCount >= 1, "新回合必须立即向旧 run 发送 session/cancel");
    assert.ok(elapsed < 2000, `steering 回合耗时 ${elapsed}ms，不应卡 5s`);
    assert.equal(spawnCount, 1, "必须复用同一 ACP 进程");
    assert.equal(store.size, 0, "旧 run 与新 run 均应清理完毕");
  } finally {
    pool.closeAll();
    store.disposeAll();
    cleanupDir(dir);
  }
});

test("P2-2 acp: session/resume 失败回退 session/new 时改用完整 handoff 提示词", async () => {
  const dir = makeTempDir("agy-resume-fallback-");
  const store = new replayMod.ReplayStore({ autoSweep: false });
  let resumeCalled = false;
  let promptText = "";
  const pool = new acpMod.AcpClientPool({
    idleTtlMs: 60_000,
    sweepIntervalMs: 60_000,
    spawnImpl: ((_bin: string, _args: string[], _opts: any) =>
      makeAcpFakeChild((msg: any, send: (obj: any) => void) => {
        const reply = (result: any) => send({ jsonrpc: "2.0", id: msg.id, result });
        if (msg.method === "initialize") return reply({});
        if (msg.method === "session/resume") {
          resumeCalled = true;
          return send({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32000, message: "session not found" },
          });
        }
        if (msg.method === "session/new") return reply({ sessionId: "sess-new-handoff" });
        if (
          msg.method === "session/set_model" ||
          msg.method === "session/set_config_option" ||
          msg.method === "session/set_mode"
        ) return reply({});
        if (msg.method === "session/prompt") {
          promptText = (msg.params.prompt as any[])
            .map((block) => (block.type === "text" ? block.text : ""))
            .join("");
          send({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: "sess-new-handoff",
              update: { sessionUpdate: "agent_message_chunk", content: { text: "resumed" } },
            },
          });
          reply({
            stopReason: "end_turn",
            usage: {
              inputTokens: 3,
              outputTokens: 2,
              cachedReadTokens: 0,
              cachedWriteTokens: 0,
              totalTokens: 5,
            },
          });
        }
      })) as any,
  });
  try {
    const account = accountsMod.listAccounts(dir)[0];
    const config = configMod.normalizeConfig({ transport: "acp", agyBin: "fake-agy", timeoutMs: 5000 });
    const recorder = new replayMod.AgyRunRecorder("resume-fallback");
    const fallbackHandoff =
      "[Context handoff from earlier turns]\n历史上下文 OLD_HISTORY\n\nCURRENT_ONLY";
    const handle = pool.startPrompt({
      account,
      config,
      dataDir: dir,
      cwd: dir,
      effectiveMode: "skip",
      addDirs: [],
      modelId: "gemini-4-neon",
      modelSlug: "gemini-4-neon-high",
      prompt: "CURRENT_ONLY",
      fallbackHandoffPrompt: fallbackHandoff,
      images: [],
      conversationId: "conv-old",
      runId: recorder.runId,
      recorder,
      replayStore: store,
    });
    await handle.ready;
    await handle.completion;
    assert.equal(resumeCalled, true);
    assert.ok(promptText.includes("[Context handoff from earlier turns]"));
    assert.ok(promptText.includes("OLD_HISTORY"));
    assert.ok(promptText.includes("CURRENT_ONLY"));
    assert.equal(promptText, fallbackHandoff);
  } finally {
    pool.closeAll();
    store.disposeAll();
    cleanupDir(dir);
  }
});

test("P2-3 mode: /agy mode 受 Pi 安全模式上限约束并在提示文案中明确说明", async () => {
  const dir = makeTempDir("agy-mode-cap-");
  const store = new replayMod.ReplayStore({ autoSweep: false });
  try {
    const runtime = makeProviderRuntime(dir, store, () => {
      throw new Error("no prompt in command test");
    });
    runtime.config = configMod.normalizeConfig({ transport: "acp", permissionMode: "follow" });
    runtime.piSafetyMode = "guard";
    const notices: string[] = [];
    const ctx: any = {
      hasUI: true,
      cwd: dir,
      model: undefined,
      signal: undefined,
      sessionManager: {
        getSessionId: () => "pi_mode_cap",
        getSessionFile: () => undefined,
        getBranch: () => [],
      },
      ui: {
        notify(message: string) {
          notices.push(message);
        },
        async input() {
          return undefined;
        },
        async confirm() {
          return false;
        },
      },
    };
    await commandsMod.handleAgyCommand("mode skip", ctx, runtime);
    assert.equal(runtime.config.permissionMode, "skip");
    let last = notices[notices.length - 1];
    assert.match(last, /当前有效模式：auto/);
    assert.match(last, /受 Pi 当前安全模式 guard 上限约束/);

    runtime.piSafetyMode = "plan";
    await commandsMod.handleAgyCommand("mode skip", ctx, runtime);
    last = notices[notices.length - 1];
    assert.match(last, /当前有效模式：plan/);
    assert.match(last, /受 Pi 当前安全模式 plan 上限约束/);
  } finally {
    store.disposeAll();
    cleanupDir(dir);
  }
});

test("P2-4 sync: syncRuntimeFromDisk 热同步 GUI 改写的 config.json 与 model-catalog.json", () => {
  const dir = makeTempDir("agy-disk-sync-");
  const store = new replayMod.ReplayStore({ autoSweep: false });
  try {
    const runtime = makeProviderRuntime(dir, store, () => {
      throw new Error("no prompt in disk sync test");
    });
    assert.equal(runtime.config.transport, "acp");
    assert.equal(runtime.config.permissionMode, "follow");
    assert.equal(runtime.config.proxyUrl, "");
    assert.equal(runtime.catalog.source, "fallback");

    // 模拟 Pi Shell GUI 外部改写磁盘配置与模型目录
    fs.writeFileSync(
      path.join(dir, "config.json"),
      JSON.stringify({
        transport: "cli",
        permissionMode: "plan",
        proxyUrl: "http://127.0.0.1:7890",
      }),
    );
    const diskModels = modelsMod.foldRawModels(modelsMod.FALLBACK_RAW_MODELS).slice(0, 2);
    const diskCatalog = {
      ...modelsMod.createModelCatalog(diskModels, "cache"),
      fetchedAt: runtime.catalog.fetchedAt + 10_000,
    };
    fs.writeFileSync(
      path.join(dir, "model-catalog.json"),
      JSON.stringify(diskCatalog),
    );
    let reregisterCount = 0;
    runtime.reregisterProvider = () => {
      reregisterCount += 1;
    };

    providerRuntimeMod.syncRuntimeFromDisk(runtime);

    assert.equal(runtime.config.transport, "cli");
    assert.equal(runtime.config.permissionMode, "plan");
    assert.equal(runtime.config.proxyUrl, "http://127.0.0.1:7890");
    assert.equal(runtime.catalog.fetchedAt, diskCatalog.fetchedAt);
    assert.equal(runtime.catalog.models.length, 2);
    assert.equal(runtime.catalog.source, "cache");
    assert.equal(reregisterCount, 1);

    // 磁盘文件缺失时：model-catalog 保持内存态；config.json ENOENT 回退默认配置
    fs.rmSync(path.join(dir, "model-catalog.json"));
    fs.rmSync(path.join(dir, "config.json"));
    providerRuntimeMod.syncRuntimeFromDisk(runtime);
    assert.equal(runtime.config.transport, "acp");
    assert.equal(runtime.config.permissionMode, "follow");
    assert.equal(runtime.config.proxyUrl, "");
    assert.equal(runtime.catalog.fetchedAt, diskCatalog.fetchedAt);
    assert.equal(reregisterCount, 1);
  } finally {
    store.disposeAll();
    cleanupDir(dir);
  }
});

test("P1-1 sync: config.json 删除 ENOENT 回退默认配置、损坏保留内存态并联动 acpPool.reconcile", () => {
  const dir = makeTempDir("agy-sync-enoent-");
  const store = new replayMod.ReplayStore({ autoSweep: false });
  try {
    const runtime = makeProviderRuntime(dir, store, () => {
      throw new Error("no prompt in sync enoent test");
    });
    const reconcileCalls: Array<{ transport: string; proxyUrl: string; accountCount: number }> = [];
    (runtime.acpPool as any).reconcile = (config: any, accounts: any[]) => {
      reconcileCalls.push({
        transport: config.transport,
        proxyUrl: config.proxyUrl,
        accountCount: accounts.length,
      });
      return 0;
    };
    const configPath = path.join(dir, "config.json");
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        transport: "cli",
        permissionMode: "plan",
        proxyUrl: "http://127.0.0.1:7890",
      }),
    );
    providerRuntimeMod.syncRuntimeFromDisk(runtime);
    assert.equal(runtime.config.transport, "cli");
    assert.equal(runtime.config.permissionMode, "plan");
    assert.equal(runtime.config.proxyUrl, "http://127.0.0.1:7890");
    assert.equal(reconcileCalls.length, 1);
    assert.equal(reconcileCalls[0].transport, "cli");
    assert.equal(reconcileCalls[0].proxyUrl, "http://127.0.0.1:7890");
    assert.ok(reconcileCalls[0].accountCount >= 1);

    // JSON 损坏/瞬时不可读时保留当前内存配置
    fs.writeFileSync(configPath, "{broken json");
    providerRuntimeMod.syncRuntimeFromDisk(runtime);
    assert.equal(runtime.config.transport, "cli");
    assert.equal(runtime.config.permissionMode, "plan");
    assert.equal(reconcileCalls.length, 2);
    assert.equal(reconcileCalls[1].transport, "cli");

    // 外部删除 config.json（ENOENT）回退默认配置并再次对账连接池
    fs.rmSync(configPath);
    providerRuntimeMod.syncRuntimeFromDisk(runtime);
    assert.equal(runtime.config.transport, "acp");
    assert.equal(runtime.config.permissionMode, "follow");
    assert.equal(runtime.config.proxyUrl, "");
    assert.equal(reconcileCalls.length, 3);
    assert.equal(reconcileCalls[2].transport, "acp");
    assert.equal(reconcileCalls[2].proxyUrl, "");
  } finally {
    store.disposeAll();
    cleanupDir(dir);
  }
});

test("P1-1 reconcile: 切 cli/改代理/停用删除账号/重登更新 lastLoginAt 精准驱逐空闲连接且保护活跃回合", () => {
  const oldAgyBin = process.env.AGY_BIN;
  delete process.env.AGY_BIN;
  const dir = makeTempDir("agy-pool-reconcile-");
  const pool = new acpMod.AcpClientPool({
    idleTtlMs: 600_000,
    sweepIntervalMs: 600_000,
  });
  try {
    const mkAccount = (overrides: any = {}) => ({
      id: "acc-1",
      alias: "账号1",
      isPrimary: false,
      enabled: true,
      accountDir: "D:/data/accounts/acc-1",
      email: "old@example.com",
      authRequired: false,
      tosIsolated: false,
      createdAt: 1,
      updatedAt: 1,
      lastLoginAt: 100,
      cooldowns: {},
      ...overrides,
    });
    const mkConfig = (overrides: any = {}) =>
      configMod.normalizeConfig({ agyBin: "C:/bin/agy.exe", ...overrides });
    const seed = (account: any, config: any, cwd = "D:/ws") =>
      (pool as any).getConnection({
        account,
        config,
        dataDir: dir,
        cwd,
        effectiveMode: "auto",
        addDirs: [],
        modelId: "gemini-4-neon",
        modelSlug: "gemini-4-neon-high",
        prompt: "hi",
        images: [],
        runId: "r",
        recorder: null,
        replayStore: null,
      });
    const cfg = mkConfig();
    const acc = mkAccount();
    const entry = seed(acc, cfg);
    assert.equal(entry.effectiveProxyUrl, "");
    assert.equal(typeof entry.credentialFingerprint, "string");
    assert.ok(entry.credentialFingerprint.length > 0);
    assert.equal(pool.reconcile(cfg, [acc]), 0);
    assert.equal(pool.size, 1);

    // 切换 transport=cli：关闭并移除所有空闲连接
    let closed = false;
    const origClose = entry.connection.close.bind(entry.connection);
    entry.connection.close = () => {
      closed = true;
      origClose();
    };
    assert.equal(pool.reconcile(mkConfig({ transport: "cli" }), [acc]), 1);
    assert.equal(closed, true);
    assert.equal(pool.size, 0);

    // 全局代理变化
    const cfgGlobalProxy = mkConfig({ proxyUrl: "http://127.0.0.1:7890" });
    const entryProxy = seed(acc, cfgGlobalProxy);
    assert.equal(entryProxy.effectiveProxyUrl, "http://127.0.0.1:7890");
    assert.equal(
      pool.reconcile(mkConfig({ proxyUrl: "http://127.0.0.1:7891" }), [acc]),
      1,
    );
    assert.equal(pool.size, 0);

    // 账号代理优先于全局代理：清除账号代理回落全局代理后驱逐
    const accProxy = { ...acc, proxyUrl: "http://127.0.0.1:9999" };
    const entryAccProxy = seed(accProxy, cfgGlobalProxy);
    assert.equal(entryAccProxy.effectiveProxyUrl, "http://127.0.0.1:9999");
    assert.equal(pool.reconcile(cfgGlobalProxy, [accProxy]), 0);
    assert.equal(
      pool.reconcile(cfgGlobalProxy, [{ ...acc, proxyUrl: undefined }]),
      1,
    );
    assert.equal(pool.size, 0);

    // 停用/删除/TOS 隔离/需重登账号驱逐，主账号保留
    const primary = mkAccount({
      id: "primary",
      isPrimary: true,
      accountDir: undefined,
      email: undefined,
      lastLoginAt: undefined,
    });
    const a1 = mkAccount({ id: "acc-1", accountDir: "D:/data/accounts/acc-1" });
    const a2 = mkAccount({ id: "acc-2", accountDir: "D:/data/accounts/acc-2" });
    const a3 = mkAccount({ id: "acc-3", accountDir: "D:/data/accounts/acc-3" });
    const a4 = mkAccount({ id: "acc-4", accountDir: "D:/data/accounts/acc-4" });
    seed(primary, cfg, "D:/ws-primary");
    seed(a1, cfg, "D:/ws-1");
    seed(a2, cfg, "D:/ws-2");
    seed(a3, cfg, "D:/ws-3");
    seed(a4, cfg, "D:/ws-4");
    assert.equal(pool.size, 5);
    const evicted = pool.reconcile(cfg, [
      primary,
      { ...a1, enabled: false },
      { ...a3, tosIsolated: true },
      { ...a4, authRequired: true },
    ]);
    assert.equal(evicted, 4);
    assert.equal(pool.size, 1);

    // 单次成功/配额刷新只改 updatedAt/lastUsedAt/lastQuota，不误驱逐常驻连接
    assert.equal(
      pool.reconcile(cfg, [
        {
          ...primary,
          updatedAt: 999,
          lastUsedAt: 888,
          lastQuota: { fetchedAt: 888, buckets: [], ok: true },
        },
      ]),
      0,
    );
    assert.equal(pool.size, 1);

    // 重登更新 lastLoginAt 或换绑 email 时驱逐对应旧连接
    pool.reconcile(cfg, []);
    seed(acc, cfg);
    assert.equal(pool.reconcile(cfg, [{ ...acc, lastLoginAt: 200 }]), 1);
    assert.equal(pool.size, 0);
    seed(acc, cfg);
    assert.equal(pool.reconcile(cfg, [{ ...acc, email: "new@example.com" }]), 1);
    assert.equal(pool.size, 0);

    // 存在活跃回合的连接暂不硬打断，空闲后再驱逐
    let activeClosed = false;
    let activeRuns = true;
    (pool as any).entries.set("active-key", {
      key: "active-key",
      accountId: acc.id,
      effectiveMode: "auto",
      cwd: "D:/ws",
      lastUsedAt: Date.now(),
      effectiveProxyUrl: "",
      credentialFingerprint: "stale",
      connection: {
        hasActiveRuns: () => activeRuns,
        close() {
          activeClosed = true;
        },
      },
    });
    assert.equal(pool.reconcile(mkConfig({ transport: "cli" }), [acc]), 0);
    assert.equal(activeClosed, false);
    assert.equal(pool.size, 1);
    activeRuns = false;
    assert.equal(pool.reconcile(mkConfig({ transport: "cli" }), [acc]), 1);
    assert.equal(activeClosed, true);
    assert.equal(pool.size, 0);
  } finally {
    pool.closeAll();
    cleanupDir(dir);
    if (oldAgyBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = oldAgyBin;
  }
});

test("P1-2 watch: fs.watch 防抖热同步 model-catalog.json 触发重新注册且 session_shutdown 彻底清理", async () => {
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  const base = makeTempDir("agy-watch-sync-");
  const dir = path.join(base, "antigravity");
  fs.mkdirSync(dir, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = base;
  const handlers = new Map<string, Array<(event: any, ctx: any) => void>>();
  const registeredProviders: any[] = [];
  let shutdownCalled = false;
  try {
    const initialModels = modelsMod.foldRawModels(modelsMod.FALLBACK_RAW_MODELS).slice(0, 1);
    const initialCatalog = {
      ...modelsMod.createModelCatalog(initialModels, "cache"),
      fetchedAt: 10_000,
    };
    fs.writeFileSync(path.join(dir, "model-catalog.json"), JSON.stringify(initialCatalog));
    const pi: any = {
      registerProvider(_id: string, config: any) {
        registeredProviders.push(config);
      },
      registerTool() {},
      registerCommand() {},
      on(event: string, handler: any) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
      getActiveTools: () => [],
      setActiveTools() {},
    };
    await indexMod.default(pi);
    assert.equal(registeredProviders.length, 1);
    assert.equal(registeredProviders[0].models.length, 1);

    const nextCatalog = {
      ...modelsMod.createModelCatalog(
        modelsMod.foldRawModels(modelsMod.FALLBACK_RAW_MODELS).slice(0, 2),
        "cache",
      ),
      fetchedAt: 20_000,
    };
    fs.writeFileSync(path.join(dir, "model-catalog.json"), JSON.stringify(nextCatalog));
    const firstDeadline = Date.now() + 3000;
    while (registeredProviders.length < 2 && Date.now() < firstDeadline) {
      await sleep(25);
    }
    assert.equal(registeredProviders.length, 2);
    assert.equal(registeredProviders[1].models.length, 2);

    // 防抖已挂起后立即 shutdown：清除 timer，不再触发重注册
    const thirdCatalog = {
      ...modelsMod.createModelCatalog(
        modelsMod.foldRawModels(modelsMod.FALLBACK_RAW_MODELS).slice(0, 3),
        "cache",
      ),
      fetchedAt: 30_000,
    };
    fs.writeFileSync(path.join(dir, "model-catalog.json"), JSON.stringify(thirdCatalog));
    await sleep(40);
    for (const handler of handlers.get("session_shutdown") ?? []) {
      handler({}, {});
      shutdownCalled = true;
    }
    await sleep(300);
    assert.equal(registeredProviders.length, 2);

    // shutdown 后继续写入也不再触发任何同步
    const fourthCatalog = {
      ...modelsMod.createModelCatalog(
        modelsMod.foldRawModels(modelsMod.FALLBACK_RAW_MODELS).slice(0, 4),
        "cache",
      ),
      fetchedAt: 40_000,
    };
    fs.writeFileSync(path.join(dir, "model-catalog.json"), JSON.stringify(fourthCatalog));
    await sleep(300);
    assert.equal(registeredProviders.length, 2);
    assert.equal(shutdownCalled, true);
  } finally {
    if (!shutdownCalled) {
      for (const handler of handlers.get("session_shutdown") ?? []) handler({}, {});
    }
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    cleanupDir(base);
  }
});

test("models: thinkingLevelMap 与 Pi getSupportedThinkingLevels / clampThinkingLevel 精确对齐", async () => {
  const piAi = await import("@earendil-works/pi-ai");
  const folded = modelsMod.foldRawModels(modelsMod.FALLBACK_RAW_MODELS);
  const piDefs = modelsMod.toPiModelDefinitions(folded);
  const byId = new Map<string, any>(piDefs.map((item: any) => [item.id, item]));

  const levelsOf = (id: string) => {
    const def = byId.get(id);
    assert.ok(def, `缺少模型定义: ${id}`);
    return piAi.getSupportedThinkingLevels(def as any);
  };

  // Neon / Hydrogen 开放 low / medium / high / xhigh，绝不含虚假 off / minimal / max
  assert.deepEqual(levelsOf("gemini-4-neon"), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(levelsOf("gemini-4-hydrogen"), ["low", "medium", "high", "xhigh"]);

  // Carbon / Claude 开放 low / medium / high，绝不开放不支持的 xhigh
  assert.deepEqual(levelsOf("gemini-4-carbon"), ["low", "medium", "high"]);
  assert.deepEqual(levelsOf("claude-opus-5-5"), ["low", "medium", "high"]);
  assert.deepEqual(levelsOf("claude-sonnet-5-5"), ["low", "medium", "high"]);

  // Orchestrator 固定编排模型仅开放 high 单档，避免假档位或误导性 off
  assert.deepEqual(levelsOf("gemini-pro-orchestrator-neon"), ["high"]);
  assert.deepEqual(levelsOf("gemini-pro-orchestrator"), ["high"]);
  assert.deepEqual(levelsOf("gemini-pro-orchestrator-argon"), ["high"]);

  // 跨模型切档对齐（clampThinkingLevel）
  assert.equal(piAi.clampThinkingLevel(byId.get("gemini-4-neon"), "max"), "xhigh");
  assert.equal(piAi.clampThinkingLevel(byId.get("gemini-4-neon"), "off"), "low");
  assert.equal(piAi.clampThinkingLevel(byId.get("gemini-4-carbon"), "xhigh"), "high");
  assert.equal(piAi.clampThinkingLevel(byId.get("gemini-pro-orchestrator-neon"), "low"), "high");

  // 未来若上游新增 -max slug，自动动态识别开放 max
  const withMax = modelsMod.toPiModelDefinitions(
    modelsMod.foldRawModels([
      ...modelsMod.FALLBACK_RAW_MODELS,
      { slug: "gemini-4-neon-max", name: "Gemini 4 Neon (Max)" },
    ]),
  );
  const neonMax = withMax.find((item: any) => item.id === "gemini-4-neon");
  assert.deepEqual(piAi.getSupportedThinkingLevels(neonMax), [
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]);
});

test("thought parsing: ACP agent_thought_chunk 数组/嵌套块与 CLI thought_delta 均可正确提取思考流", () => {
  const mapper = new acpMod.AcpUpdateMapper();
  assert.deepEqual(
    mapper.handleUpdate({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "第一段思考" },
    }),
    [{ type: "thinking_delta", text: "第一段思考" }],
  );
  assert.deepEqual(
    mapper.handleUpdate({
      sessionUpdate: "agent_thought_chunk",
      content: [
        { type: "text", text: "第二段" },
        { type: "content", content: { text: "第三段" } },
      ],
    }),
    [{ type: "thinking_delta", text: "第二段\n第三段" }],
  );
  assert.deepEqual(
    mapper.handleUpdate({
      sessionUpdate: "agent_message_chunk",
      content: [{ type: "text", text: "最终回答" }],
    }),
    [{ type: "text_delta", text: "最终回答" }],
  );

  const cliEvents: any[] = [];
  const parser = new cliMod.CliNdjsonParser((ev: any) => cliEvents.push(ev));
  parser.feedObject({
    event: "step_update",
    step_update: { step_index: 1, step_type: "agent_response", thinking_delta: "A" },
  });
  parser.feedObject({
    event: "step_update",
    step_update: { step_index: 1, step_type: "agent_response", thought_delta: "B" },
  });
  assert.deepEqual(
    cliEvents.filter((ev) => ev.type === "thinking_delta").map((ev) => ev.text),
    ["A", "B"],
  );
});

test("config: resolveAgyBin 纯 PATH 扫描解析 agy 可执行文件（零 where.exe 子进程）", () => {
  const dir = makeTempDir("agy-path-probe-");
  const oldPath = process.env.PATH;
  const oldBin = process.env.AGY_BIN;
  try {
    delete process.env.AGY_BIN;
    const fakeBinName = process.platform === "win32" ? "agy.exe" : "agy";
    const fakeBin = path.join(dir, fakeBinName);
    fs.writeFileSync(fakeBin, "", "utf8");
    process.env.PATH = `${dir}${path.delimiter}${oldPath ?? ""}`;
    assert.equal(configMod.resolveAgyBin({ agyBin: "" }), fakeBin);
    const configSource = fs.readFileSync(path.join(EXT_DIR, "config.ts"), "utf8");
    assert.equal(/\bspawnSync\s*\(/.test(configSource), false, "config.ts 不得再调用 spawnSync 拉起子进程");
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    if (oldBin === undefined) delete process.env.AGY_BIN;
    else process.env.AGY_BIN = oldBin;
    cleanupDir(dir);
  }
});

test("P2-1 architecture: antigravity 下每个 .ts 严格 ≤450 行、统一 LF 且无乱码注释", () => {
  const files = fs
    .readdirSync(EXT_DIR)
    .filter((name) => name.endsWith(".ts"))
    .sort();
  assert.ok(files.length >= 10);
  for (const name of files) {
    const raw = fs.readFileSync(path.join(EXT_DIR, name), "utf8");
    assert.equal(raw.includes("\r\n"), false, `${name} 含 CRLF 换行`);
    assert.equal(raw.includes("транспортер"), false, `${name} 含乱码注释`);
    const lines = raw.endsWith("\n")
      ? raw.split("\n").length - 1
      : raw.split("\n").length;
    assert.ok(lines <= 450, `${name} 行数 ${lines} 超过 450 行硬约束`);
  }
});

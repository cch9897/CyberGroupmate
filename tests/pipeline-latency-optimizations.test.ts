/**
 * pipeline-latency-optimizations.test.ts — 响应链路优化回归测试
 *
 * 覆盖：
 * 1. DirectAddressFastPath：防抖合并、直达 Subagent、跳过已活跃窗口/处理中执行器
 * 2. AttentionAccumulator.setOnWake / getNextFlushDelayMs + MainAgentLoop.nudge() 事件唤醒
 * 3. Grounding 超时 + 失败指数退避熔断 + resetGroundingBackoff()
 * 4. VisionProcessor：优先内联最新 maxImages 张图 + 贴纸与图片并行处理
 */

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DirectAddressFastPath } from "../src/subagent/direct-address-fast-path.js";
import { AttentionAccumulator } from "../src/accumulator/attention-accumulator.js";
import { GlobalState } from "../src/main-agent/global-state.js";
import { MainAgentLoop } from "../src/main-agent/main-agent-loop.js";
import { CallbackQueue } from "../src/subagent/callback-queue.js";
import { SubagentManager } from "../src/subagent/subagent-manager.js";
import { runParallelGrounding, resetGroundingBackoff } from "../src/main-agent/grounding-util.js";
import { processMediaBatch, type MediaAttachment } from "../src/core/vision-processor.js";
import { runCodeActSession, SentMessageCollector } from "../src/sandbox/session-runner.js";
import { NotificationCenter } from "../src/event/notification-center.js";
import { createDispatchApi } from "../src/meta-sandbox/meta-api/dispatch.js";
import type { LLMConfig } from "../src/core/config.js";
import type { CodeActReplyTask } from "../src/subagent/types.js";

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("DirectAddressFastPath", () => {
    it("coalesces rapid direct mentions into one task and enqueues directly to executor", async () => {
        const enqueued: CodeActReplyTask[] = [];
        const recorded: Array<{ taskId: string; chatId: string }> = [];
        const markedActioned: string[] = [];

        const fastPath = new DirectAddressFastPath({
            subagentManager: {
                get: () => undefined,
                getOrCreate: (chatId) => ({
                    chatId,
                    codeActExecutor: null,
                    observer: { getEngagementScore: () => 0.8 },
                    buildQueueEntry: (triggerSource: string) => ({
                        chatId,
                        triggerSource,
                        stickinessLevel: "CORE",
                        topicDigests: [],
                        recentMessages: [
                            {
                                messageId: "m1",
                                userId: "onebot:42",
                                displayName: "小明",
                                text: "@小青 在吗",
                                timestamp: new Date().toISOString(),
                            },
                        ],
                        enqueuedAt: new Date().toISOString(),
                    }),
                } as any),
            },
            ensureExecutor: () => ({
                enqueue: (task) => enqueued.push(task),
                isProcessing: () => false,
            }),
            memory: {
                getGroupModel: () => ({
                    chatId: "onebot:1001",
                    chatTitle: "测试群",
                    isDirectMessage: false,
                    stickinessLevel: "CORE",
                    activeTopics: [],
                    updatedAt: new Date().toISOString(),
                } as any),
                getProfilesForChat: () => [],
                getPersonIdentity: () => null,
                getRecentMessages: () => [],
            },
            globalState: {
                recordDispatchedSubagentTask: (rec) => recorded.push({ taskId: rec.taskId, chatId: rec.chatId }),
            },
            accumulator: {
                markActioned: (chatId) => markedActioned.push(chatId),
            },
            getDebounceMs: () => 40,
            taskIdFactory: () => "fast-test-1",
        });

        fastPath.schedule("onebot:1001", {
            id: "e1",
            source: "onebot",
            type: "mention",
            chatId: "onebot:1001",
            messageId: "m1",
            userId: "42",
            text: "@小青 在吗",
            timestamp: Date.now(),
        }, "@mention");

        fastPath.schedule("onebot:1001", {
            id: "e2",
            source: "onebot",
            type: "mention",
            chatId: "onebot:1001",
            messageId: "m2",
            userId: "42",
            text: "帮我看看",
            timestamp: Date.now(),
        }, "name-mention");

        assert.equal(fastPath.hasPending("onebot:1001"), true);
        await sleep(90);

        assert.equal(fastPath.hasPending("onebot:1001"), false);
        assert.equal(enqueued.length, 1);
        assert.equal(enqueued[0].taskId, "fast-test-1");
        assert.deepEqual(enqueued[0].targetMessageIds, ["m1", "m2"]);
        assert.equal(enqueued[0].contextSnapshot.chatTitle, "测试群");
        assert.equal(recorded.length, 1);
        assert.deepEqual(markedActioned, ["onebot:1001"]);
        fastPath.dispose();
    });

    it("skips dispatch when post-task window is active or executor is already processing", async () => {
        const enqueued: CodeActReplyTask[] = [];
        let postTaskActive = true;
        let processing = false;

        const fastPath = new DirectAddressFastPath({
            subagentManager: {
                get: () => undefined,
                getOrCreate: (chatId) => ({
                    chatId,
                    codeActExecutor: {
                        enqueue: (task: CodeActReplyTask) => enqueued.push(task),
                        isProcessing: () => processing,
                    },
                    observer: { getEngagementScore: () => 0.5 },
                    buildQueueEntry: (triggerSource: string) => ({
                        chatId,
                        triggerSource,
                        stickinessLevel: "FAMILIAR",
                        topicDigests: [],
                        recentMessages: [],
                        enqueuedAt: new Date().toISOString(),
                    }),
                } as any),
            },
            ensureExecutor: () => ({
                enqueue: (task) => enqueued.push(task),
                isProcessing: () => processing,
            }),
            memory: {
                getGroupModel: () => null,
                getProfilesForChat: () => [],
                getPersonIdentity: () => null,
                getRecentMessages: () => [],
            },
            hasActivePostTaskWindow: () => postTaskActive,
            getDebounceMs: () => 0,
        });

        fastPath.schedule("onebot:2", {
            id: "e1", source: "onebot", type: "mention", chatId: "onebot:2", messageId: "m1", timestamp: Date.now(),
        }, "@mention");
        assert.equal(enqueued.length, 0);

        postTaskActive = false;
        processing = true;
        fastPath.schedule("onebot:2", {
            id: "e2", source: "onebot", type: "mention", chatId: "onebot:2", messageId: "m2", timestamp: Date.now(),
        }, "@mention");
        assert.equal(enqueued.length, 0);
        fastPath.dispose();
    });
});

describe("Event-driven AttentionAccumulator wakeup & MainAgentLoop.nudge", () => {
    it("wakes MainAgentLoop quickly instead of waiting for the full 5s poll interval", async () => {
        const dir = mkdtempSync(join(tmpdir(), "cgm-wake-test-"));
        try {
            const globalState = new GlobalState({
                filePath: join(dir, "global-state.json"),
                autoSaveInterval: 0,
            });
            const accumulator = new AttentionAccumulator(globalState, { windowMs: 30 });
            const callbackQueue = new CallbackQueue();
            const subagentManager = new SubagentManager({ sessionsDir: join(dir, "sessions") });
            subagentManager.getOrCreate("onebot:999");
            const flushedSizes: number[] = [];

            const loop = new MainAgentLoop(
                accumulator,
                callbackQueue,
                subagentManager,
                { pollInterval: 5_000 },
                globalState,
            );
            loop.setMetaSessionHandler(async (entries) => {
                flushedSizes.push(entries.length);
                return null;
            });

            loop.start();
            // Let the initial tick finish and schedule the 5000ms poll timer
            await sleep(25);

            const t0 = Date.now();
            accumulator.ingest(0, {
                chatId: "onebot:999",
                source: "DIRECT_ADDRESS",
                payload: { directReason: "@mention" },
                enqueuedAt: Date.now(),
            });

            // Wait up to 600ms (far less than 5_000ms pollInterval)
            for (let i = 0; i < 30 && flushedSizes.length === 0; i++) {
                await sleep(20);
            }
            const elapsed = Date.now() - t0;
            loop.stop();

            assert.deepEqual(flushedSizes, [1]);
            assert.ok(elapsed < 1_000, `expected fast wakeup (<1000ms), got ${elapsed}ms`);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("Grounding timeout & failure backoff circuit breaker", () => {
    const originalFetch = globalThis.fetch;

    afterEach(() => {
        globalThis.fetch = originalFetch;
        resetGroundingBackoff();
    });

    it("aborts slow grounding requests on timeoutMs and trips backoff circuit breaker on subsequent calls", async () => {
        let fetchCalls = 0;
        globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
            fetchCalls++;
            return new Promise<Response>((_resolve, reject) => {
                // Keep event loop referenced while mock request is in-flight so AbortSignal.timeout can fire
                const keepAlive = setTimeout(() => reject(new Error("mock fallback timeout")), 2_000);
                init?.signal?.addEventListener("abort", () => {
                    clearTimeout(keepAlive);
                    reject(new Error("aborted"));
                }, { once: true });
            });
        }) as typeof fetch;

        const cfg = {
            provider: "custom" as const,
            apiKey: "test-key",
            baseUrl: "https://grounding-slow.invalid/v1",
            model: "test-search",
            enabled: true,
            timeoutMs: 60,
        };

        const t0 = Date.now();
        const r1 = await runParallelGrounding(cfg, "请问今天上海的实时天气温度是多少度呀？");
        const d1 = Date.now() - t0;

        assert.equal(r1, undefined);
        assert.equal(fetchCalls, 1);
        assert.ok(d1 < 500, `expected timeout ~60ms, got ${d1}ms`);

        // Second call immediately after failure must skip fetch via circuit breaker
        const t1 = Date.now();
        const r2 = await runParallelGrounding(cfg, "请问今天北京的实时天气温度是多少度呀？");
        const d2 = Date.now() - t1;

        assert.equal(r2, undefined);
        assert.equal(fetchCalls, 1, "backoff circuit breaker should prevent hitting unreachable endpoint again");
        assert.ok(d2 < 50, `expected immediate backoff skip, got ${d2}ms`);

        // Resetting backoff allows retrying
        resetGroundingBackoff();
        await runParallelGrounding(cfg, "重置退避后再试一次联网查询请求吧");
        assert.equal(fetchCalls, 2);
    });
});

describe("VisionProcessor newest-photo inlining & parallel sticker/photo download", () => {
    const originalFetch = globalThis.fetch;
    const visionLlm: LLMConfig = {
        provider: "openai",
        baseUrl: "https://example.invalid/v1",
        apiKey: "test",
        model: "vision-fast",
        temperature: 0,
        maxTokens: 100,
        vision: true,
    };

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it("inlines the newest maxImages photos instead of the oldest ones", async () => {
        globalThis.fetch = (async () => new Response(JSON.stringify({
            choices: [{ message: { content: "一张旧图的简短描述" } }],
        }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;

        const downloaded: string[] = [];
        const attachments: MediaAttachment[] = [
            { messageIndex: 0, type: "photo", fileId: "old-1", uniqueFileId: "u1", mimeType: "image/jpeg" },
            { messageIndex: 1, type: "photo", fileId: "old-2", uniqueFileId: "u2", mimeType: "image/jpeg" },
            { messageIndex: 2, type: "photo", fileId: "new-3", uniqueFileId: "u3", mimeType: "image/jpeg" },
        ];

        const results = await processMediaBatch(
            attachments,
            { maxImagesPerContext: 1 },
            visionLlm,
            [],
            async (fileId) => {
                downloaded.push(fileId);
                return Buffer.from(`img-${fileId}`);
            },
        );

        const inlined = results.filter((r) => Boolean(r.base64Data));
        assert.equal(inlined.length, 1);
        assert.equal(inlined[0].index, 2, "newest photo (messageIndex 2) should be inlined");
        assert.ok(downloaded.includes("new-3"));
    });

    it("processes stickers and photos concurrently", async () => {
        globalThis.fetch = (async () => new Response(JSON.stringify({
            choices: [{ message: { content: "搞笑表情包" } }],
        }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;

        const timestamps: Record<string, { start: number; end: number }> = {};
        const attachments: MediaAttachment[] = [
            {
                messageIndex: 0,
                type: "sticker",
                fileId: "st-1",
                uniqueFileId: "su-1",
                mimeType: "image/png",
                stickerEmoji: "😀",
            },
            {
                messageIndex: 1,
                type: "photo",
                fileId: "ph-1",
                uniqueFileId: "pu-1",
                mimeType: "image/jpeg",
            },
        ];

        const t0 = Date.now();
        await processMediaBatch(
            attachments,
            { maxImagesPerContext: 2, stickerMode: "describe" },
            visionLlm,
            [],
            async (fileId) => {
                const start = Date.now() - t0;
                await sleep(60);
                const end = Date.now() - t0;
                timestamps[fileId] = { start, end };
                return Buffer.from("fake");
            },
        );

        assert.ok(timestamps["st-1"] && timestamps["ph-1"]);
        assert.ok(
            timestamps["ph-1"].start < timestamps["st-1"].end,
            `expected parallel execution, got st-1=${JSON.stringify(timestamps["st-1"])}, ph-1=${JSON.stringify(timestamps["ph-1"])}`,
        );
    });
});

describe("Single-turn pure-send fast finish in runCodeActSession", () => {
    const originalFetch = globalThis.fetch;
    const llmCfg: LLMConfig = {
        provider: "openai",
        baseUrl: "https://example.invalid/v1",
        apiKey: "test-key",
        model: "test-fast",
        temperature: 0,
        maxTokens: 512,
    };

    afterEach(() => {
        globalThis.fetch = originalFetch;
    });

    it("finishes in 1 LLM turn when pure send succeeds with SESSION_DIGEST + <end_task>", async () => {
        let llmCalls = 0;
        globalThis.fetch = (async () => {
            llmCalls++;
            return new Response(JSON.stringify({
                choices: [{
                    message: {
                        role: "assistant",
                        content: [
                            "直接回复群友即可。",
                            "```javascript",
                            'await onebot.sendText("onebot:group:1", "好的，明天见");',
                            "```",
                            "[SESSION_DIGEST]已回复群友明天见。无遗留事项。[/SESSION_DIGEST]",
                            "<end_task>",
                        ].join("\n"),
                    },
                    finish_reason: "stop",
                }],
            }), { status: 200, headers: { "Content-Type": "application/json" } });
        }) as typeof fetch;

        const collector = new SentMessageCollector();
        const nc = new NotificationCenter();
        try {
            const sandbox = {
                isAlive: () => true,
                execute: async () => {
                    collector.collect({
                        type: "system.agent_message_sent",
                        chatId: "onebot:group:1",
                        text: "好的，明天见",
                        messageId: "m-101",
                    });
                    return { output: "undefined", error: false };
                },
                executeShell: async () => ({ output: "", error: false }),
                consumeExecutionControl: () => ({ extendSteps: 0, timeoutMs: null }),
                resetNotebookScope: async () => {},
            };

            const res = await runCodeActSession(
                [
                    { role: "system", content: "sys" },
                    { role: "user", content: "reply" },
                ],
                sandbox as any,
                nc,
                [llmCfg],
                5_000,
                collector,
                undefined,
                undefined,
                undefined,
                undefined,
                "onebot:group:1",
                10,
            );

            assert.equal(res.endReason, "end_turn");
            assert.equal(llmCalls, 1, "should finish in 1 LLM turn without an extra digest turn");
            assert.equal(res.turns.length, 1);
            assert.ok(res.turns[0].thinking.includes("[SESSION_DIGEST]"));
        } finally {
            nc.dispose();
        }
    });

    it("falls back to Turn 2 when code prints inspectable stdout even if <end_task> was included", async () => {
        let llmCalls = 0;
        const responses = [
            [
                "先查一下再发。",
                "```javascript",
                'console.log("data=42");',
                "```",
                "[SESSION_DIGEST]查完了。[/SESSION_DIGEST]",
                "<end_task>",
            ].join("\n"),
            "[SESSION_DIGEST]查到 data=42 后结束。[/SESSION_DIGEST]\n<end_task>",
        ];
        globalThis.fetch = (async () => {
            const content = responses[llmCalls++] ?? responses[responses.length - 1];
            return new Response(JSON.stringify({
                choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
            }), { status: 200, headers: { "Content-Type": "application/json" } });
        }) as typeof fetch;

        const collector = new SentMessageCollector();
        const nc = new NotificationCenter();
        try {
            const sandbox = {
                isAlive: () => true,
                execute: async () => {
                    collector.collect({
                        type: "system.agent_message_sent",
                        chatId: "onebot:group:1",
                        text: "查一下",
                        messageId: "m-102",
                    });
                    return { output: "data=42", error: false };
                },
                executeShell: async () => ({ output: "", error: false }),
                consumeExecutionControl: () => ({ extendSteps: 0, timeoutMs: null }),
                resetNotebookScope: async () => {},
            };

            const res = await runCodeActSession(
                [
                    { role: "system", content: "sys" },
                    { role: "user", content: "query" },
                ],
                sandbox as any,
                nc,
                [llmCfg],
                5_000,
                collector,
                undefined,
                undefined,
                undefined,
                undefined,
                "onebot:group:1",
                10,
            );

            assert.equal(res.endReason, "end_turn");
            assert.equal(llmCalls, 2, "inspectable stdout must still trigger Turn 2 observation");
        } finally {
            nc.dispose();
        }
    });
});

describe("Dispatch grounding hot-reload via getGroundingConfig", () => {
    it("respects dynamic grounding.enabled=false without recreating dispatch API", async () => {
        let groundingEnabled = true;
        let groundingCalls = 0;
        const enqueued: CodeActReplyTask[] = [];
        const dispatchApi = createDispatchApi({
            memory: {
                getGroupModel: () => null,
                getRecentMessages: () => [],
            } as any,
            subagentManager: {
                get: () => undefined,
                getOrCreate: (chatId: string) => ({
                    chatId,
                    codeActExecutor: { enqueue: (t: CodeActReplyTask) => enqueued.push(t) },
                    observer: { getEngagementScore: () => 0.5 },
                }),
                getSessionFilePath: () => "",
            } as any,
            accumulator: { markActioned: () => {} } as any,
            getGroundingConfig: () => ({
                provider: "google",
                apiKey: "test-key",
                enabled: groundingEnabled,
            }),
            groundingRunner: async () => {
                groundingCalls++;
                return "grounded";
            },
        });

        await dispatchApi.taskToGroup("onebot:group:100", { contentDirection: "第一次查证天气" });
        assert.equal(groundingCalls, 1);

        groundingEnabled = false;
        await dispatchApi.taskToGroup("onebot:group:100", { contentDirection: "关闭后不再查证" });
        assert.equal(groundingCalls, 1, "hot-reloaded enabled=false must skip grounding immediately");
        assert.equal(enqueued.length, 2);
    });
});

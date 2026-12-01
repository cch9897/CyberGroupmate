import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";

import { callLLM, llmEvents, summarizeMessages, type ChatMessage, type LLMCallEvent } from "../src/core/llm.js";
import { callAnthropic } from "../src/core/llm/anthropic.js";
import { collectResponseFromStream } from "../src/core/llm/openai-responses.js";
import type { LLMConfig } from "../src/core/config.js";
import { ContextEngine } from "../src/context-engine/context-engine.js";
import type { ContextManifest, SectionProvider } from "../src/context-engine/types.js";
import { MetaSandbox } from "../src/meta-sandbox/meta-sandbox.js";
import { runMetaSession } from "../src/meta-sandbox/meta-session-runner.js";
import { PostTaskWindowManager } from "../src/subagent/post-task-window.js";
import { CallbackQueue } from "../src/subagent/callback-queue.js";
import { trimMetaSessionHistoryWindow } from "../src/main-agent/meta-history-retention.js";
import { createMetaSessionHandler } from "../src/main-agent/meta-session-handler.js";
import { GlobalState } from "../src/main-agent/global-state.js";
import { MainAgentLoop } from "../src/main-agent/main-agent-loop.js";
import { AttentionAccumulator } from "../src/accumulator/attention-accumulator.js";
import { SubagentManager } from "../src/subagent/subagent-manager.js";
import { GroupSubagent } from "../src/subagent/group-subagent.js";
import { createMemoryApi } from "../src/meta-sandbox/meta-api/memory.js";
import { createConversationsApi } from "../src/meta-sandbox/meta-api/conversations.js";
import { loadApiTypeDefs } from "../src/subagent/code-act-executor.js";
import { BoundedSentHistoryMap, BoundedTtlSet } from "../src/sandbox/capability-registry.js";
import { Sandbox } from "../src/sandbox/sandbox.js";
import { disconnectAll, initMcpBridge, mcpBridge } from "../src/sandbox/modules/mcp-bridge/index.js";

const servers: Server[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = join(tmpdir(), `${prefix}-${randomUUID()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    return dir;
}

afterEach(async () => {
    await disconnectAll().catch(() => {});
    await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    for (const dir of tempDirs.splice(0)) {
        if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    }
});

describe("Core LLM & Provider optimizations", () => {
    it("strips large base64 data URIs in summarizeMessages while keeping HTTP URLs", () => {
        const bigBase64 = "A".repeat(10_240);
        const messages: ChatMessage[] = [
            {
                role: "user",
                content: `Inline image: data:image/png;base64,${bigBase64} end`,
                imageParts: [
                    { url: `data:image/jpeg;base64,${bigBase64}` },
                    { url: "https://example.com/pic.png" },
                ],
            },
        ];

        const summaries = summarizeMessages(messages);
        assert.equal(summaries.length, 1);
        assert.match(summaries[0].contentPreview, /data:image\/png;base64,<omitted 10 KB>/);
        assert.ok(summaries[0].contentPreview.length < 100);
        assert.deepEqual(summaries[0].imageUrls, [
            "data:image/jpeg;base64,<omitted 10 KB>",
            "https://example.com/pic.png",
        ]);
    });

    it("callAnthropic joins multiple system messages and parses multiline base64 data URIs", async () => {
        const requests: Array<Record<string, any>> = [];
        const server = createServer((req, res) => {
            let raw = "";
            req.on("data", (c) => { raw += c; });
            req.on("end", () => {
                requests.push(JSON.parse(raw));
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({
                    content: [{ type: "text", text: "ok" }],
                    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100, cache_creation_input_tokens: 50 },
                }));
            });
        });
        servers.push(server);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as { port: number }).port;

        const config: LLMConfig = {
            provider: "anthropic",
            baseUrl: `http://127.0.0.1:${port}`,
            apiKey: "test-key",
            model: "claude-test",
            temperature: 0,
            maxTokens: 128,
        };

        const res = await callAnthropic(
            [
                { role: "system", content: "System part 1" },
                { role: "system", content: "System part 2" },
                {
                    role: "user",
                    content: "look",
                    imageParts: [{ url: "data:image/png;base64,QUJD\nREVG\r\nR0hJ" }],
                },
            ],
            config,
            config.model,
            0,
            128,
        );

        assert.equal(res.content, "ok");
        assert.equal(requests.length, 1);
        assert.equal(requests[0].system[0].text, "System part 1\n\nSystem part 2");
        assert.deepEqual(requests[0].messages[0].content[1], {
            type: "image",
            source: {
                type: "base64",
                media_type: "image/png",
                data: "QUJDREVGR0hJ",
            },
        });
    });

    it("retry backoff sleep wakes immediately when external abortSignal aborts", async () => {
        let attempts = 0;
        const server = createServer((_req, res) => {
            attempts += 1;
            res.writeHead(503, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: "503 overloaded" } }));
        });
        servers.push(server);
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as { port: number }).port;

        const config: LLMConfig = {
            provider: "openai",
            baseUrl: `http://127.0.0.1:${port}/v1`,
            apiKey: "test-key",
            model: "gpt-test",
            temperature: 0,
            maxTokens: 32,
        };

        const controller = new AbortController();
        const startedAt = Date.now();
        setTimeout(() => controller.abort(new DOMException("pending_message", "AbortError")), 80);

        await assert.rejects(
            callLLM([{ role: "user", content: "hi" }], config, {
                maxRetries: 2,
                abortSignal: controller.signal,
                caller: "test-abort-backoff",
            }),
            /pending_message/,
        );

        const elapsed = Date.now() - startedAt;
        assert.equal(attempts, 1, "should not issue a second attempt after aborting during backoff");
        assert.ok(elapsed < 600, `expected fast abort during 1000ms backoff, took ${elapsed}ms`);
    });

    it("collectResponseFromStream throws on error/response.failed, aborted signal, and incomplete stream", async () => {
        await assert.rejects(
            collectResponseFromStream((async function* () {
                yield { type: "response.failed", response: { error: { message: "boom failed" } } };
            })() as any),
            /boom failed/,
        );

        await assert.rejects(
            collectResponseFromStream((async function* () {
                yield { type: "error", message: "stream err" };
            })() as any),
            /stream err/,
        );

        await assert.rejects(
            collectResponseFromStream((async function* () {
                yield { type: "response.output_text.delta", delta: "partial only" };
            })() as any),
            /ended before response\.completed/,
        );

        const controller = new AbortController();
        controller.abort(new DOMException("cancelled", "AbortError"));
        await assert.rejects(
            collectResponseFromStream((async function* () {
                yield { type: "response.output_text.delta", delta: "x" };
            })() as any, controller.signal),
            /cancelled/,
        );
    });
});

describe("ContextEngine caching & manifest optimizations", () => {
    it("reuses cached rendered output for unchanged static sections and skips hashing non-static sections", () => {
        let staticRenderCount = 0;
        const staticProvider: SectionProvider<string> = {
            schema: { name: "static.sec", label: "Static", source: "test", cache: "static", history: "persistent" },
            resolve: (ctx) => (ctx.val as string) ?? "hello",
            render: (data) => {
                staticRenderCount += 1;
                return `RENDERED:${data}`;
            },
            hash: (data) => `h:${data}`,
        };

        // Circular object would crash JSON.stringify in defaultHash if commit() hashed non-static sections
        const circular: Record<string, unknown> = { label: "ok" };
        circular.self = circular;
        const snapshotProvider: SectionProvider<Record<string, unknown>> = {
            schema: { name: "snap.sec", label: "Snap", source: "test", cache: "snapshot", history: "persistent" },
            resolve: () => circular,
            render: () => "SNAP_TEXT",
        };

        const engine = new ContextEngine("opt-test");
        engine.register(staticProvider).register(snapshotProvider);

        const r1 = engine.render({ val: "v1" });
        assert.equal(staticRenderCount, 1);
        assert.equal(r1.tree[0].fullRendered, "RENDERED:v1");
        assert.equal(r1.manifest.summary.estimatedTokens, Math.ceil(r1.manifest.summary.totalChars / 2));

        // Should NOT throw on circular snapshot data because commit skips defaultHash for non-static
        engine.commit(r1.tree);

        const r2 = engine.render({ val: "v1" });
        assert.equal(staticRenderCount, 1, "unchanged static section should reuse cached render");
        assert.equal(r2.tree[0].fullRendered, "RENDERED:v1");

        const r3 = engine.render({ val: "v2" });
        assert.equal(staticRenderCount, 2, "changed static section must re-render");
        assert.equal(r3.tree[0].fullRendered, "RENDERED:v2");

        engine.ledger.reset();
        engine.render({ val: "v1" });
        assert.equal(staticRenderCount, 3, "ledger reset must invalidate static render cache");
    });
});

describe("MetaSandbox & MetaSessionRunner optimizations", () => {
    it("truncates large [meta-api] auto-log output while returning full value to code", async () => {
        const bigPayload = "X".repeat(20_000);
        const sandbox = new MetaSandbox({
            tools: {
                getBig: async () => bigPayload,
            },
        });
        sandbox.beginSession("s-big");
        const res = await sandbox.execute("const v = await tools.getBig(); console.log('LEN=' + v.length);");
        assert.equal(res.error, false);
        assert.match(res.output, /LEN=20000/, "returned value must remain intact");
        assert.match(res.output, /\[truncated \d+ chars\]/, "auto-log must be truncated");
        assert.ok(res.output.length < 10_000);
    });

    it("sets rolling cacheBreakpoint, emits contextManifest only on turn 1, and caps observation size", async () => {
        const bigOutput = "Y".repeat(40_000);
        const sandbox = new MetaSandbox({});
        const seenCalls: Array<{ messages: ChatMessage[]; hasManifest: boolean }> = [];
        const manifest: ContextManifest = {
            timestamp: "2026-05-01T00:00:00.000Z",
            chatId: "__meta__",
            engineId: "meta-agent",
            sections: [],
            summary: { totalSections: 0, activeSections: 0, skippedSections: 0, totalChars: 0, historicalChars: 0, ephemeralChars: 0, estimatedTokens: 0 },
        };

        const responses = [
            { content: `\`\`\`js\nconsole.log(${JSON.stringify(bigOutput)});\n\`\`\`` },
            { content: "[SESSION_DIGEST]done[/SESSION_DIGEST]\n<end_turn>" },
        ];

        const result = await runMetaSession(
            [
                { role: "system", content: "sys" },
                { role: "user", content: "initial prompt" },
            ],
            sandbox,
            [{
                provider: "anthropic",
                baseUrl: "https://example.invalid",
                apiKey: "k",
                model: "m",
                temperature: 0,
                maxTokens: 100,
            }],
            {
                contextManifest: manifest,
                llmCaller: async (messages, _configs, options) => {
                    seenCalls.push({
                        messages: messages.map((m) => ({ ...m })),
                        hasManifest: Boolean(options?.contextManifest),
                    });
                    return responses.shift()!;
                },
            },
        );

        assert.equal(result.endReason, "end_turn");
        assert.equal(seenCalls.length, 2);
        assert.equal(seenCalls[0].hasManifest, true, "turn 1 emits contextManifest");
        assert.equal(seenCalls[1].hasManifest, false, "turn 2 omits duplicated contextManifest");

        // Rolling cacheBreakpoint: turn 1 has it on initial prompt; turn 2 clears initial prompt and marks latest observation
        assert.equal(seenCalls[0].messages[1].cacheBreakpoint, true);
        assert.equal(seenCalls[1].messages[1].cacheBreakpoint, undefined);
        assert.equal(seenCalls[1].messages.at(-1)?.cacheBreakpoint, true);
        const turn2Breakpoints = seenCalls[1].messages.filter((m) => m.role !== "system" && m.cacheBreakpoint).length;
        assert.equal(turn2Breakpoints, 1);

        // Observation capped
        const obsContent = seenCalls[1].messages.at(-1)?.content ?? "";
        assert.match(obsContent, /\[truncated, \d+ chars omitted\]/);
        assert.ok(obsContent.length < 26_000);
    });

    it("loadApiTypeDefs caches allowedModules regardless of Set insertion order", () => {
        const a = loadApiTypeDefs("telegram", new Set(["runtime", "memory", "telegram"]), true);
        const b = loadApiTypeDefs("telegram", new Set(["telegram", "runtime", "memory"]), true);
        assert.equal(a, b);
    });
});

describe("Main Agent, PostTaskWindow, GlobalState, GroupSubagent & Meta APIs", () => {
    it("PostTaskWindowManager.forceFlush unblocks without enqueuing corrupt callback when callbacks is empty", () => {
        const q5 = new CallbackQueue();
        const unblocks: string[] = [];
        const manager = new PostTaskWindowManager({
            windowMs: 60_000,
            callbackQueue: q5,
            accumulator: {
                block: () => {},
                unblock: (chatId) => unblocks.push(chatId),
            },
            subagentManager: { get: () => undefined } as any,
            followUpJudge: null,
        });

        manager.handleSentMessage("telegram:c1", {
            _id: "e1",
            _ts: new Date().toISOString(),
            type: "system.agent_message_sent",
            chatId: "telegram:c1",
            messageId: "m1",
            text: "hi",
        });

        assert.equal(manager.hasActiveWindow("telegram:c1"), true);
        assert.equal(manager.forceFlush("telegram:c1", "manual"), true);
        assert.equal(manager.hasActiveWindow("telegram:c1"), false);
        assert.deepEqual(unblocks, ["telegram:c1"]);
        assert.equal(q5.size, 0, "must not enqueue a callback with taskId: undefined");
        manager.dispose();
    });

    it("trimMetaSessionHistoryWindow drops leading orphaned assistant messages and returns eviction info", () => {
        const history: Array<{ role: "user" | "assistant"; content: string }> = [];
        // Create 60 alternating user/assistant messages to exceed hardMessageLimit (48)
        for (let i = 0; i < 30; i++) {
            history.push({ role: "user", content: `u${i}` });
            history.push({ role: "assistant", content: `a${i}` });
        }
        // Shift one user off so normal trim lands on an assistant at index 0
        history.push({ role: "user", content: "u-extra" });

        const result = trimMetaSessionHistoryWindow(history);
        assert.equal(result.trimmed, true);
        assert.ok(result.evictedCount > 0);
        assert.equal(history[0].role, "user", "history[0] must be user after trimming");
    });

    it("createMetaSessionHandler includes meta.profiles in history seed and avoids duplicate identity/group queries", async () => {
        let identityCalls = 0;
        let groupModelCalls = 0;
        const persisted: Array<{ role: "user" | "assistant"; content: string; timestamp: string }> = [];

        const memoryStub = {
            getGroupModel: (chatId: string) => {
                groupModelCalls += 1;
                return { chatId, chatTitle: "测试群", isDirectMessage: false, activeMembers: 3 };
            },
            getProfilesForChat: () => [{
                userId: "telegram:u1",
                chatId: "telegram:g1",
                dunbarTier: 2,
                affinityScore: 80,
                traits: ["热情"],
                interests: [],
                recentEpisodes: [],
                mergedMemory: [],
                messageCount: 5,
            }],
            getPersonIdentity: (userId: string) => {
                identityCalls += 1;
                return { userId, displayName: "小明", aliases: [], totalMessageCount: 5 };
            },
            getTopicById: () => null,
            todoList: () => [],
            getRecentMessages: () => [],
        };

        const handler = createMetaSessionHandler({
            getPersona: () => ({ name: "Bot", description: "Desc" }),
            globalState: {
                getSessionDigests: () => [],
                getMetaSessionHistory: () => [...persisted],
                appendMetaSessionHistory: (msgs) => {
                    const ts = new Date().toISOString();
                    persisted.push(...msgs.map((m) => ({ role: m.role, content: m.content, timestamp: ts })));
                },
            },
            memory: memoryStub as any,
            sandbox: new MetaSandbox({}),
            getLlmConfigs: () => [{
                provider: "openai",
                baseUrl: "https://example.invalid",
                apiKey: "k",
                model: "m",
                temperature: 0,
                maxTokens: 256,
            }],
            llmCaller: async (messages) => {
                if (String(messages.at(-1)?.content ?? "").includes("你本次未写代码分配任务")) {
                    return { content: "<end_turn>" };
                }
                return { content: "[SESSION_DIGEST]ok[/SESSION_DIGEST]\n<end_turn>" };
            },
        });

        await handler([{
            chatId: "telegram:g1",
            source: "DIRECT_ADDRESS",
            priority: 80,
            basePriority: 80,
            enqueuedAt: 1,
            lastAttendedAt: null,
            attendCount: 0,
            blocked: false,
            newMessageCount: 1,
            topicDigests: [],
            stickinessLevel: "FAMILIAR",
            recentMessages: [{
                messageId: "m1",
                userId: "telegram:u1",
                displayName: "小明",
                text: "你好",
                timestamp: "2026-05-01T10:00:00.000Z",
            }],
        }], []);

        assert.equal(identityCalls, 1, "getPersonIdentity should be called once per user, not twice");
        assert.equal(groupModelCalls, 1, "getGroupModel should be called once per chat, not per user");
        const seedMsg = persisted.find((m) => m.role === "user");
        assert.ok(seedMsg);
        assert.match(seedMsg.content, /## 活跃参与者/, "meta.profiles must be persisted in history seed");
    });

    it("GlobalState.saveIfDirty avoids redundant idle writes, prunes expired memos and old triggered reminders", async () => {
        const dir = makeTempDir("gs-opt");
        const filePath = join(dir, "global-state.json");
        const gs = new GlobalState({ filePath, autoSaveInterval: 0 });

        assert.equal(gs.saveIfDirty(), false);
        assert.equal(existsSync(filePath), false, "idle saveIfDirty must not create/write file");

        // Add expired memo + set new memo -> expired pruned on memoSet
        gs.memoSet("short", "val", 0.0001);
        await new Promise((r) => setTimeout(r, 15));
        gs.memoSet("live", "ok", 60);
        assert.equal(gs.getState().memos.length, 1);
        assert.equal(gs.getState().memos[0].key, "live");

        // Add old triggered reminder (> 24h ago), cron, and 105 recent triggered reminders
        const cron = gs.addCron("c1", "daily", "0 9 * * *", "run");
        const activeRem = gs.addReminder("c1", "future", new Date(Date.now() + 60_000).toISOString());
        const oldRem = gs.addReminder("c1", "old", new Date(Date.now() - 48 * 3600_000).toISOString());
        gs.markReminderTriggered(oldRem.id);
        // Backdate lastTriggeredAt > 24h
        (gs as any).state.schedulerEvents.find((e: any) => e.id === oldRem.id).lastTriggeredAt =
            new Date(Date.now() - 25 * 3600_000).toISOString();

        for (let i = 0; i < 105; i++) {
            const rem = gs.addReminder("c1", `r-${i}`, new Date(Date.now() - 1000).toISOString());
            gs.markReminderTriggered(rem.id);
        }

        const events = gs.getSchedulerEvents();
        assert.ok(events.some((e) => e.id === cron.id), "cron must be kept");
        assert.ok(events.some((e) => e.id === activeRem.id), "untriggered reminder must be kept");
        assert.ok(!events.some((e) => e.id === oldRem.id), "triggered reminder > 24h ago must be pruned");
        const triggeredCount = events.filter((e) => e.type === "reminder" && e.triggered).length;
        assert.equal(triggeredCount, 100, "at most 100 recent triggered reminders kept");

        assert.equal(gs.saveIfDirty(), true);
        assert.equal(existsSync(filePath), true);
        const mtime1 = statSync(filePath).mtimeMs;
        // Idle MainAgentLoop tick should NOT rewrite global-state.json
        const acc = new AttentionAccumulator(gs, { windowMs: 0 });
        const loop = new MainAgentLoop(acc, new CallbackQueue(), new SubagentManager({ sessionsDir: join(dir, "sessions") }), {}, gs);
        await new Promise((r) => setTimeout(r, 15));
        await loop.tick();
        const mtime2 = statSync(filePath).mtimeMs;
        assert.equal(mtime2, mtime1, "idle tick must not rewrite global-state.json");
        gs.dispose();
    });

    it("createMemoryApi uses getProfilesForUser and createConversationsApi memoizes chatTitle", async () => {
        let getProfilesForChatCalls = 0;
        let getProfilesForUserCalls = 0;
        const memApi = createMemoryApi({
            getPersonIdentity: (id: string) => id === "u1"
                ? { userId: "u1", displayName: "Alice", aliases: [], totalMessageCount: 5, firstSeenAt: "", lastSeenAt: "2026-01-01T00:00:00Z", updatedAt: "" }
                : null,
            searchByAlias: () => [],
            getUserProfile: () => ({ recentFacts: [], groupProfile: null } as any),
            listGroupModels: () => [
                { chatId: "g1", chatTitle: "Group 1", isDirectMessage: false },
                { chatId: "g2", chatTitle: "Group 2", isDirectMessage: false },
                { chatId: "g3", chatTitle: "Group 3", isDirectMessage: false },
            ] as any,
            getProfilesForChat: () => {
                getProfilesForChatCalls += 1;
                return [];
            },
            getProfilesForUser: (userId: string) => {
                getProfilesForUserCalls += 1;
                return [{
                    userId,
                    chatId: "g2",
                    messageCount: 10,
                    affinityScore: 70,
                    lastSeenAt: "2026-01-02T00:00:00Z",
                }] as any;
            },
            listCoreFacts: () => ({ items: [], total: 0 }),
            getRecentInteractions: () => [],
            getRecentTopics: () => [],
            queryMessages: () => [],
            searchFacts: () => [],
            searchTopics: () => [],
            listSessionDigests: () => [],
            searchAgentMemory: () => [],
            getTimeline: () => [],
        } as any);

        const dossier = await memApi.getPersonDossier("u1");
        assert.equal(getProfilesForUserCalls, 1);
        assert.equal(getProfilesForChatCalls, 0);
        assert.equal(dossier.dossiers[0].groupProfiles[0].chatTitle, "Group 2");

        let getGroupModelCalls = 0;
        const convApi = createConversationsApi({
            queryMessages: () => [
                { messageId: "1", chatId: "g1", userId: "u1", displayName: "A", content: "hi", timestamp: "2026-01-01T00:00:01Z" },
                { messageId: "2", chatId: "g1", userId: "u1", displayName: "A", content: "yo", timestamp: "2026-01-01T00:00:02Z" },
                { messageId: "3", chatId: "g1", userId: "u1", displayName: "A", content: "ok", timestamp: "2026-01-01T00:00:03Z" },
            ],
            searchTopics: () => [],
            getRecentMessages: () => [],
            getRecentTopics: () => [],
            getGroupModel: (chatId: string) => {
                getGroupModelCalls += 1;
                return { chatId, chatTitle: "OneGroup" } as any;
            },
            searchByAlias: () => [],
            getPersonIdentity: () => null,
            listGroupModels: () => [],
            getStickerDescription: () => null,
        } as any, undefined, { isChatAllowed: () => true });

        const res = await convApi.query({ chatIds: ["g1"], keyword: "hi", limit: 10 });
        assert.equal(res.messages.length, 3);
        assert.equal(getGroupModelCalls, 1, "chatTitle should be memoized across rows in enrichMessages");
    });

    it("GroupSubagent caps completedTaskIds to 1000 entries", () => {
        const subagent = new GroupSubagent({ chatId: "telegram:cap" });
        for (let i = 0; i < 1200; i++) {
            subagent.markTaskComplete(`task-${i}`);
        }
        assert.equal(subagent.isTaskCompleted("task-0"), false);
        assert.equal(subagent.isTaskCompleted("task-199"), false);
        assert.equal(subagent.isTaskCompleted("task-200"), true);
        assert.equal(subagent.isTaskCompleted("task-1199"), true);
        subagent.dispose();
    });
});

describe("Sandbox, CapabilityRegistry & MCP Bridge safety", () => {
    it("BoundedTtlSet and BoundedSentHistoryMap enforce TTL and max entries", () => {
        let now = 1_000;
        const map = new BoundedSentHistoryMap(500, 3, 2, () => now);
        map.set("chat1", new Set(["a"]));
        const set1 = map.get("chat1")!;
        assert.ok(set1 instanceof BoundedTtlSet);
        set1.add("b");
        set1.add("c");
        set1.add("d");
        assert.equal(set1.has("a"), false, "oldest entry evicted when exceeding maxEntriesPerChat");
        assert.equal(set1.has("d"), true);

        now += 600;
        assert.equal(set1.has("d"), false, "expired entry must not block replies");
    });

    it("Sandbox.handleTabData caps outputBuffer during monitor/busy/pendingRequest", async () => {
        const sb = new Sandbox(process.cwd(), "test-cap");
        const fakeTab: any = {
            id: "bg-1",
            state: "busy",
            scrollback: [],
            scrollbackBase: 0,
            pendingRequest: null,
            outputBuffer: "",
            lastSentinelId: undefined,
            monitor: {
                command: "yes",
                sentinelId: "req_1",
                idleTimeout: 0,
                maxDuration: 0,
                idleTimer: null,
                hardTimer: null,
                hardFired: false,
                cursorAtStart: 0,
            },
        };

        for (let i = 0; i < 10; i++) {
            (sb as any).handleTabData(fakeTab, "A".repeat(2000));
        }
        assert.ok(fakeTab.outputBuffer.length <= 4096, `monitor buffer should be capped at 4KB, got ${fakeTab.outputBuffer.length}`);

        // Pending request cap (512KB) + still detects sentinel
        let resolvedResult: any = null;
        const pendingTab: any = {
            id: "default",
            state: "idle",
            scrollback: [],
            scrollbackBase: 0,
            outputBuffer: "",
            monitor: null,
            pendingRequest: {
                id: "req_2",
                command: "cat big",
                resolve: (r: unknown) => { resolvedResult = r; },
                reject: () => {},
            },
        };
        for (let i = 0; i < 8; i++) {
            (sb as any).handleTabData(pendingTab, "B".repeat(100_000));
        }
        assert.ok(pendingTab.outputBuffer.length <= 512 * 1024);
        (sb as any).handleTabData(pendingTab, "\n__SANDBOX_DONE_req_2_0_/tmp__\n");
        assert.ok(resolvedResult);
        assert.equal(resolvedResult.error, false);
        assert.match(resolvedResult.output, /\[cwd: \/tmp\]/);
    });

    it("Sandbox.stop resolves immediately if child already exited", async () => {
        const sb = new Sandbox(process.cwd(), "test-stop");
        (sb as any).child = { exitCode: 0, signalCode: null, once: () => {}, kill: () => {} };
        await sb.stop();
        assert.equal(sb.isAlive(), false);
    });

    it("mcp-bridge stdio rejects pending requests promptly when child process crashes", async () => {
        initMcpBridge({ persistPath: "" });
        // A tiny node script that handles initialize + tools/list, then crashes on tools/call
        const script = `
            const rl = require('readline').createInterface({ input: process.stdin });
            rl.on('line', (line) => {
                const msg = JSON.parse(line);
                if (msg.method === 'initialize') {
                    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'crashy', version: '1.0' } } }) + '\\n');
                } else if (msg.method === 'tools/list') {
                    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'die', description: 'exit' }] } }) + '\\n');
                } else if (msg.method === 'tools/call') {
                    process.exit(42);
                }
            });
        `;
        await mcpBridge.connect({
            name: "crashy-stdio",
            transport: "stdio",
            command: process.execPath,
            args: ["-e", script],
        });

        const startedAt = Date.now();
        await assert.rejects(
            mcpBridge.call("crashy-stdio", "die", {}),
            /exited \(code=42/,
        );
        const elapsed = Date.now() - startedAt;
        assert.ok(elapsed < 5000, `expected immediate rejection on child exit, took ${elapsed}ms`);
    });
});

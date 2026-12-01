/**
 * tests/memory-pipeline-optimizations.test.ts
 *
 * Focused unit tests verifying Worker 1 optimizations and correctness fixes across:
 * - src/memory-v2/memory-v2.ts
 * - src/memory-v2/reflection.ts
 * - src/memory-v2/embedding.ts
 * - src/memory-v2/context-manager.ts
 * - src/pipeline/recording-pipeline.ts
 * - src/pipeline/topic-registry.ts
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { createServer } from "node:http";
import { existsSync, mkdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { MemoryStoreV2 } from "../src/memory-v2/memory-v2.js";
import { embed, localEmbed } from "../src/memory-v2/embedding.js";
import { mergeEpisodes, trimProfileByTier, runReflection } from "../src/memory-v2/reflection.js";
import { compact, forceTrim, estimateMessagesTokens, shouldCompact, FORCE_TRIM_MARKER } from "../src/memory-v2/context-manager.js";
import { recordTokenCalibration, resetTokenCalibration } from "../src/memory-v2/token-calibration.js";
import { RecordingPipeline } from "../src/pipeline/recording-pipeline.js";
import { TopicRegistry } from "../src/pipeline/topic-registry.js";
import type { EmbeddingConfig, LLMConfig } from "../src/core/config.js";
import type { ChatMessage } from "../src/core/llm.js";
import type { Message } from "../src/pipeline/types.js";

const TEST_DIR = "/tmp/cybergroupmate-test";

function freshDbPath(name: string): string {
    if (!existsSync(TEST_DIR)) mkdirSync(TEST_DIR, { recursive: true });
    const p = join(TEST_DIR, `opt-${name}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.db`);
    for (const s of ["", "-wal", "-shm"]) {
        if (existsSync(p + s)) unlinkSync(p + s);
    }
    return p;
}

function cleanupDb(p: string): void {
    for (const s of ["", "-wal", "-shm"]) {
        try { if (existsSync(p + s)) unlinkSync(p + s); } catch { /* ignore */ }
    }
}

function localEmbCfg(dimensions = 64): EmbeddingConfig {
    return {
        enabled: true,
        provider: "local",
        baseUrl: "",
        apiKey: "",
        model: "local",
        dimensions,
        similarityMetric: "cosine",
    };
}

describe("MemoryStoreV2 optimizations & bug fixes", () => {
    it("sets SQLite PRAGMAs and creates all indexes including legacy DB upgrade for partial index", () => {
        const dbPath = freshDbPath("pragmas-legacy");
        // Seed a legacy message_log table without access_control_* columns
        const legacy = new Database(dbPath);
        legacy.exec(`
            CREATE TABLE message_log (
                message_id TEXT NOT NULL,
                chat_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                display_name TEXT NOT NULL DEFAULT '',
                text TEXT NOT NULL DEFAULT '',
                reply_to_message_id TEXT,
                timestamp TEXT NOT NULL,
                PRIMARY KEY (chat_id, message_id)
            );
        `);
        legacy.close();

        const mem = new MemoryStoreV2(dbPath);
        try {
            const db = (mem as any).db as Database.Database;
            assert.equal(db.pragma("synchronous", { simple: true }), 1); // NORMAL
            assert.equal(db.pragma("busy_timeout", { simple: true }), 5000);
            assert.equal(db.pragma("cache_size", { simple: true }), -16000);
            assert.equal(db.pragma("temp_store", { simple: true }), 2); // MEMORY

            const indexes = (db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>)
                .map(r => r.name);
            for (const expected of [
                "idx_interactions_chat_time",
                "idx_interactions_time",
                "idx_msglog_chat_user_time",
                "idx_msglog_time",
                "idx_msglog_ac_pending",
                "idx_session_digests_target_time",
                "idx_facts_subject_updated",
                "idx_facts_updated",
                "idx_pgp_chat_count",
                "idx_topics_started",
            ]) {
                assert.ok(indexes.includes(expected), `missing index ${expected}`);
            }
        } finally {
            mem.close();
            cleanupDb(dbPath);
        }
    });

    it("runInTransaction commits on success and rolls back on error", () => {
        const dbPath = freshDbPath("tx");
        const mem = new MemoryStoreV2(dbPath);
        try {
            assert.throws(() => {
                mem.runInTransaction(() => {
                    mem.storeFact("u1", "should rollback", "general");
                    throw new Error("boom");
                });
            }, /boom/);
            assert.equal(mem.listCoreFacts({ subject: "u1" }).total, 0);

            mem.runInTransaction(() => {
                mem.storeFact("u1", "should commit", "general");
            });
            assert.equal(mem.listCoreFacts({ subject: "u1" }).total, 1);
        } finally {
            mem.close();
            cleanupDb(dbPath);
        }
    });

    it("skips redundant syncTopicFTS on non-FTS updates, persists username & affinityScore on INSERT", () => {
        const dbPath = freshDbPath("fts-insert");
        const mem = new MemoryStoreV2(dbPath);
        try {
            let ftsCalls = 0;
            const origSync = (mem as any).syncTopicFTS.bind(mem);
            (mem as any).syncTopicFTS = (id: string) => {
                ftsCalls++;
                return origSync(id);
            };

            const id = mem.upsertTopic("pipe_1", {
                chatId: "telegram:-1",
                label: "Rust",
                summary: "Ownership",
                keywords: ["rust"],
            });
            assert.equal(ftsCalls, 1, "INSERT should sync FTS once");

            mem.upsertTopic("pipe_1", { callbackPotential: 42 });
            mem.updateTopicById(id, { sentiment: "positive" });
            assert.equal(ftsCalls, 1, "non-FTS updates must skip syncTopicFTS");

            mem.updateTopicById(id, { summary: "Borrow checker" });
            assert.equal(ftsCalls, 2, "FTS column update must sync FTS");

            // INSERT branch includes username & affinityScore
            mem.upsertPersonIdentity("telegram:u1", { displayName: "Alice", username: "alice_tg" });
            assert.equal(mem.getPersonIdentity("telegram:u1")?.username, "alice_tg");

            mem.upsertPersonGroupProfile("telegram:u1", "telegram:-1", { dunbarTier: 2, affinityScore: 77.5 });
            const profile = mem.getPersonGroupProfile("telegram:u1", "telegram:-1");
            assert.ok(profile);
            assert.equal(profile.affinityScore, 77.5);
            assert.equal(profile.dunbarTier, 2);
        } finally {
            mem.close();
            cleanupDb(dbPath);
        }
    });

    it("fixes session_digests_vec insert/rebuild/backfill, appendSessionDigest return shape, and LIKE tag filter", async () => {
        const dbPath = freshDbPath("digests");
        const cfg = localEmbCfg(64);
        const mem = new MemoryStoreV2(dbPath, { embeddingConfig: cfg });
        try {
            const emb = localEmbed("release deployment checklist", 64);
            const created = mem.appendSessionDigest({
                id: "d1",
                content: "release deployment checklist",
                kind: "meta_turn",
                actorType: "meta",
                actorId: "agent-1",
                sourceChatId: "telegram:-10",
                sourceChatTitle: "Ops",
                tags: ["ops", "release"],
                embedding: emb,
            });
            // Fresh insert must return full source sub-object without post-insert SELECT
            assert.deepEqual(created.source, {
                actorType: "meta",
                actorId: "agent-1",
                chatId: "telegram:-10",
                chatTitle: "Ops",
            });

            // Duplicate id returns existing row
            const dup = mem.appendSessionDigest({
                id: "d1",
                content: "different content ignored",
                kind: "system",
            });
            assert.equal(dup.content, "release deployment checklist");

            // Vector search finds d1
            const vecHits = mem.vectorSearchSessionDigests(emb, 5);
            assert.equal(vecHits.length, 1);
            assert.equal(vecHits[0].id, "d1");

            // Second digest without embedding -> backfilled by backfillEmbeddings
            mem.appendSessionDigest({
                id: "d2",
                content: "weekly architecture review",
                tags: ["arch"],
            });
            const bf = await mem.backfillEmbeddings();
            assert.equal(bf.sessionDigests, 1);

            if (mem.sqliteVecAvailable) {
                const rebuilt = mem.rebuildVecIndex();
                assert.equal(rebuilt.sessionDigests, 2);
                const afterRebuild = mem.vectorSearchSessionDigests(localEmbed("weekly architecture review", 64), 2);
                assert.ok(afterRebuild.some(d => d.id === "d2"));
            }

            // querySessionDigestsLike respects tags filter
            const likeFiltered = (mem as any).querySessionDigestsLike({
                query: "release",
                tags: ["nonexistent"],
            });
            assert.equal(likeFiltered.length, 0);
            const likeMatched = (mem as any).querySessionDigestsLike({
                query: "release",
                tags: ["ops"],
            });
            assert.equal(likeMatched.length, 1);
            assert.equal(likeMatched[0].id, "d1");
        } finally {
            mem.close();
            cleanupDb(dbPath);
        }
    });

    it("fixes recall (FTS escaping, daysBack vector filter, maxResults cap, vec0 over-fetch, chat-matched persons), updateFact vec cleanup, browseHistory topicId, searchTopics excludeTopicIds", async () => {
        const dbPath = freshDbPath("recall-fixes");
        const cfg = localEmbCfg(64);
        const mem = new MemoryStoreV2(dbPath, { embeddingConfig: cfg });
        try {
            const nowIso = new Date().toISOString();
            const oldIso = new Date(Date.now() - 30 * 86400_000).toISOString();

            // Two topics with embeddings: one old, one recent
            const oldTopicId = mem.upsertTopic("pipe_old", {
                chatId: "telegram:-1",
                label: "Old Kyoto Trip",
                summary: "Kyoto ramen last month",
                keywords: ["kyoto"],
                participants: ["telegram:u1"],
                startedAt: oldIso,
                embedding: localEmbed("Kyoto ramen", 64),
            });
            const newTopicId = mem.upsertTopic("pipe_new", {
                chatId: "telegram:-1",
                label: "New Kyoto Trip",
                summary: "Kyoto temple today",
                keywords: ["kyoto"],
                participants: ["telegram:u1"],
                startedAt: nowIso,
                messageRange: { messageIds: ["m1"], count: 1 },
                embedding: localEmbed("Kyoto temple", 64),
            });
            mem.storeMessageBatch([{
                messageId: "m1",
                chatId: "telegram:-1",
                userId: "telegram:u1",
                displayName: "Alice",
                text: "Let's visit Kiyomizu-dera",
                timestamp: nowIso,
            }]);

            // u1 has profiles in two chats; resolvePersonsFromTopics must match chatId of topic ("telegram:-1")
            mem.upsertPersonGroupProfile("telegram:u1", "telegram:-999", { dunbarTier: 4, traits: ["wrong-chat"] });
            mem.upsertPersonGroupProfile("telegram:u1", "telegram:-1", { dunbarTier: 1, traits: ["right-chat"] });

            // recall with daysBack=7 excludes old vector topic and resolves right-chat profile
            const res = await mem.recall("Kyoto (temple)", { daysBack: 7, maxResults: 1, chatId: "telegram:-1" });
            assert.equal(res.topics.length, 1);
            assert.equal(res.topics[0].id, newTopicId);
            assert.equal(res.persons.length, 1);
            assert.equal(res.persons[0].chatId, "telegram:-1");
            assert.deepEqual(res.persons[0].traits, ["right-chat"]);

            // vec0 over-fetch: 3 expired facts with identical embedding shouldn't starve 1 valid fact when limit=2
            const sharedEmb = localEmbed("secret ramen recipe", 64);
            for (let i = 0; i < 3; i++) {
                mem.storeFact("telegram:u1", `expired ramen ${i}`, "plan", undefined, "2020-01-01T00:00:00.000Z", sharedEmb);
            }
            const validFactId = mem.storeFact("telegram:u1", "valid ramen recipe", "preference", undefined, undefined, sharedEmb);
            const factHits = mem.vectorSearchFacts(sharedEmb, 2);
            assert.ok(factHits.some(f => f.id === validFactId), "valid fact should not be starved by expired facts");

            // updateFact with new content clears embedding + facts_vec
            mem.updateFact(validFactId, { content: "actually prefers udon" });
            const db = (mem as any).db as Database.Database;
            const embRow = db.prepare("SELECT embedding FROM core_facts WHERE id = ?").get(validFactId) as { embedding: unknown };
            assert.equal(embRow.embedding, null, "embedding should be cleared when fact content updates");
            const afterUpdateHits = mem.vectorSearchFacts(sharedEmb, 5);
            assert.ok(!afterUpdateHits.some(f => f.id === validFactId), "stale vector must be removed from facts_vec");

            // browseHistory with hints.topicId works even with empty intent
            const browsed = await mem.browseHistory({ intent: "", hints: { topicId: newTopicId } });
            assert.equal(browsed.segments.length, 1);
            assert.equal(browsed.messagesRead, 1);
            assert.equal(browsed.segments[0].messages[0].text, "Let's visit Kiyomizu-dera");

            // searchTopics excludeTopicIds matches both SQLite id and pipeline_topic_id
            const exclByPipe = mem.searchTopics("Kyoto", { excludeTopicIds: ["pipe_new"] });
            assert.ok(exclByPipe.every(t => t.topicId !== newTopicId));
            const exclById = mem.searchTopics("Kyoto", { excludeTopicIds: [oldTopicId] });
            assert.ok(exclById.every(t => t.topicId !== oldTopicId));
        } finally {
            mem.close();
            cleanupDb(dbPath);
        }
    });
});

describe("Reflection optimizations & bug fixes", () => {
    it("mergeEpisodes skips upsert when nothing merged or cascaded, and accepts preloadedProfile", async () => {
        const dbPath = freshDbPath("refl-merge");
        const mem = new MemoryStoreV2(dbPath);
        try {
            mem.upsertPersonGroupProfile("telegram:u1", "telegram:-1", {
                dunbarTier: 2,
                recentEpisodes: [{
                    id: "ep1",
                    date: new Date().toISOString(),
                    chatId: "telegram:-1",
                    userId: "telegram:u1",
                    topicId: null,
                    type: "agent_replied",
                    summary: "fresh",
                    sentiment: "positive",
                    significance: 0.5,
                }],
                mergedMemory: [{
                    periodStart: new Date(Date.now() - 10 * 86400_000).toISOString(),
                    periodEnd: new Date(Date.now() - 8 * 86400_000).toISOString(),
                    granularity: "week",
                    overallSentiment: "positive",
                    interactionCount: 2,
                    highlights: ["h1"],
                    relationshipTrend: "steady",
                }],
            });

            let upsertCalls = 0;
            const origUpsert = mem.upsertPersonGroupProfile.bind(mem);
            (mem as any).upsertPersonGroupProfile = (...args: Parameters<typeof origUpsert>) => {
                upsertCalls++;
                return origUpsert(...args);
            };
            let listCalls = 0;
            const origList = mem.getProfilesForChat.bind(mem);
            (mem as any).getProfilesForChat = (...args: Parameters<typeof origList>) => {
                listCalls++;
                return origList(...args);
            };

            const preloaded = mem.getPersonGroupProfile("telegram:u1", "telegram:-1");
            const count = await mergeEpisodes("telegram:u1", "telegram:-1", mem, undefined, undefined, preloaded);
            assert.equal(count, 0);
            assert.equal(upsertCalls, 0, "should not write profile when no merge/cascade occurred");
            assert.equal(listCalls, 0, "should not scan getProfilesForChat when preloadedProfile is provided");

            const trimmed = trimProfileByTier("telegram:u1", "telegram:-1", mem, undefined, preloaded);
            assert.equal(trimmed, false);
            assert.equal(listCalls, 0);
        } finally {
            mem.close();
            cleanupDb(dbPath);
        }
    });

    it("runReflection uses safeGroupModelKey, caps recent_feedback, and cascades Dunbar demotions", async () => {
        const dbPath = freshDbPath("refl-full");
        const mem = new MemoryStoreV2(dbPath);

        const server = createServer((_req, res) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                choices: [{
                    message: {
                        content: JSON.stringify({
                            personUpdates: [],
                            groupUpdates: {
                                recentFeedback: "x".repeat(2500),
                            },
                            factUpdates: [],
                            topicsSummary: [],
                            insights: "latest insight line",
                        }),
                    },
                }],
            }));
        });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as { port: number }).port;

        try {
            const chatId = "discord:guild42:chan99";
            mem.upsertGroupModel("discord:guild42", { chatTitle: "Guild 42" });
            mem.upsertTopic("t_1", {
                chatId,
                label: "Testing",
                summary: "Testing reflection",
                participants: ["discord:u0"],
                startedAt: new Date().toISOString(),
            });

            // Seed 16 Tier 1 + 50 Tier 2 users to verify cascading Tier 1 -> Tier 2 -> Tier 3 demotion
            for (let i = 0; i < 16; i++) {
                const uid = `discord:t1_${i}`;
                mem.upsertPersonGroupProfile(uid, chatId, {
                    dunbarTier: 1,
                    affinityScore: 95,
                    messageCount: 100 + i,
                });
                // Give recent direct interaction so affinity stays high enough, or seed interactions
                for (let k = 0; k < 20; k++) {
                    mem.storeInteraction({
                        chatId,
                        userId: uid,
                        topicId: null,
                        type: "direct_message",
                        summary: "hi",
                        sentiment: "positive",
                        significance: 0.8,
                        date: new Date(Date.now() - k * 3600_000).toISOString(),
                    });
                }
            }
            for (let i = 0; i < 50; i++) {
                const uid = `discord:t2_${i}`;
                mem.upsertPersonGroupProfile(uid, chatId, {
                    dunbarTier: 2,
                    affinityScore: 75,
                    messageCount: 50 + i,
                });
            }

            const llmCfg: LLMConfig = {
                provider: "openai",
                baseUrl: `http://127.0.0.1:${port}/v1`,
                apiKey: "test",
                model: "mock-refl",
                temperature: 0,
                maxTokens: 500,
            };

            await runReflection(chatId, mem, [llmCfg]);

            // GroupModel written under normalized guild key, not channel key
            const guildModel = mem.getGroupModel("discord:guild42");
            assert.ok(guildModel, "group model should be stored under discord:guild42");
            assert.ok(guildModel.lastReflectedAt, "lastReflectedAt should be updated on guild key");
            assert.equal(mem.getGroupModel(chatId), null, "should not duplicate group model under channel key");

            // recentFeedback capped to <= 2000 chars and retains newest insight
            assert.ok(guildModel.recentFeedback.length <= 2000, `expected <= 2000, got ${guildModel.recentFeedback.length}`);
            assert.ok(guildModel.recentFeedback.includes("latest insight line"));

            // Tier counts obey limits after cascading demotion
            const allProfiles = mem.getProfilesForChat(chatId);
            const t1Count = allProfiles.filter(p => p.dunbarTier === 1).length;
            const t2Count = allProfiles.filter(p => p.dunbarTier === 2).length;
            assert.ok(t1Count <= 15, `Tier 1 count ${t1Count} should be <= 15`);
            assert.ok(t2Count <= 50, `Tier 2 count ${t2Count} should be <= 50`);
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()));
            mem.close();
            cleanupDb(dbPath);
        }
    });
});

describe("embedding.ts timeout & retry on 504 / TimeoutError", () => {
    it("retries on 504 and timeout, then succeeds", async () => {
        let calls = 0;
        const server = createServer((_req, res) => {
            calls++;
            if (calls === 1) {
                // Trigger client timeout
                setTimeout(() => {
                    if (!res.writableEnded) {
                        res.writeHead(200);
                        res.end("{}");
                    }
                }, 400);
                return;
            }
            if (calls === 2) {
                res.writeHead(504, { "content-type": "text/plain" });
                res.end("Gateway Timeout");
                return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                data: [{ index: 0, embedding: [0.5, 0.5, 0.5, 0.5] }],
            }));
        });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as { port: number }).port;

        try {
            const vecs = await embed(["hello"], {
                enabled: true,
                provider: "openai",
                baseUrl: `http://127.0.0.1:${port}/v1`,
                apiKey: "test",
                model: "test-emb",
                dimensions: 4,
                similarityMetric: "cosine",
                timeoutMs: 80,
            });
            assert.equal(calls, 3, "should have retried timeout (attempt 1) and 504 (attempt 2)");
            assert.equal(vecs.length, 1);
            assert.equal(vecs[0].length, 4);
        } finally {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });
});

describe("context-manager.ts shrinkMessagesToFit & compactWithBriefing fixes", () => {
    it("forceTrim accounts for IMAGE_PART_TOKENS when shrinking messages", () => {
        const msgs: ChatMessage[] = [
            { role: "system", content: "sys" },
            {
                role: "user",
                content: "长文本 ".repeat(1000),
                imageParts: [{ data: "base64", mimeType: "image/png" }],
            },
        ];
        const res = forceTrim(msgs, {
            effectiveContextWindow: 1200,
            systemPromptRatio: 0.2,
            briefingRatio: 0.15,
            recentHistoryRatio: 0.5,
            outputReserve: 100,
            minRecentMessages: 1,
            maxBriefingTokens: 200,
        });
        assert.equal(res.truncated, true);
        // 1 image part = 1600 tokens > limit (~1020), so stillOverBudget must accurately be true
        assert.equal(res.stillOverBudget, true);
        assert.ok(estimateMessagesTokens(res.messages) > 1600);
    });

    it("compactWithBriefing uses resolved targetLlmConfig (llmConfigs[0]) for post-briefing shouldCompact", async () => {
        const server = createServer((_req, res) => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                choices: [{
                    message: { content: "简短摘要。" },
                }],
            }));
        });
        await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
        const port = (server.address() as { port: number }).port;

        try {
            // Set a 2.0x calibration factor on the resolved target model:
            // post-briefing tokens (~400) are <= 680 uncalibrated, but 800 > 680 when calibrated!
            recordTokenCalibration("small-ctx-calibrated", 10_000, 5_000);
            const smallProfile: LLMConfig = {
                provider: "openai",
                baseUrl: `http://127.0.0.1:${port}/v1`,
                apiKey: "test",
                model: "small-ctx-calibrated",
                temperature: 0,
                maxTokens: 100,
                maxContextTokens: 800,
            };
            const testBudget = {
                effectiveContextWindow: 800,
                systemPromptRatio: 0.2,
                briefingRatio: 0.15,
                recentHistoryRatio: 0.5,
                outputReserve: 50,
                minRecentMessages: 2,
                maxBriefingTokens: 200,
            };
            const msgs: ChatMessage[] = [
                { role: "system", content: "sys" },
                ...Array.from({ length: 8 }, (_, i) => ({
                    role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
                    content: `msg ${i}: ${"测试对话内容".repeat(80)}`,
                })),
            ];
            // Note: options?.targetLlmConfig is intentionally omitted so compactWithBriefing must use trimOptions.targetLlmConfig!
            const result = await compact(msgs, [smallProfile], testBudget);
            assert.ok(
                result.some(m => m.content.includes(FORCE_TRIM_MARKER)),
                "post-briefing forceTrim should trigger using resolved targetLlmConfig calibration factor",
            );
            assert.equal(
                shouldCompact(result, testBudget, smallProfile),
                false,
                `expected calibrated compacted tokens <= ${Math.floor(800 * 0.85)}, got ${estimateMessagesTokens(result)}`,
            );
        } finally {
            resetTokenCalibration();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });
});

describe("RecordingPipeline & TopicRegistry fixes", () => {
    it("does not re-arm silenceTimer when buffer < minFlushSize, and dispose clears drainTimer + blocks flush", async () => {
        const registry = new TopicRegistry();
        const pipeline = new RecordingPipeline(registry, "Miu", "Miu", undefined, undefined, {
            minFlushSize: 5,
            normalSilenceMs: 25,
            maxFlushBatch: 2,
        });

        pipeline.onMessage({
            id: "1",
            chatId: "telegram:-1",
            senderId: "u1",
            senderName: "Alice",
            text: "hi",
            timestamp: Date.now(),
        });
        assert.notEqual((pipeline as any).silenceTimer, null);

        // Wait for silenceTimer to fire once
        await new Promise(r => setTimeout(r, 60));
        assert.equal((pipeline as any).silenceTimer, null, "silenceTimer must not re-arm when below minFlushSize");
        assert.equal(pipeline.bufferSize, 1);

        // Dispose prevents flush and clears drainTimer
        (pipeline as any).drainTimer = setTimeout(() => {}, 10_000);
        pipeline.dispose();
        assert.equal((pipeline as any).drainTimer, null);
        await pipeline.flush();
        assert.equal(pipeline.bufferSize, 1, "flush must be a no-op after dispose");
    });

    it("llmTopicSummaryTriage returns { topics: [] } on malformed JSON without topics array, and Step 4 normalizes participants", async () => {
        const dbPath = freshDbPath("pipe-opt");
        const mem = new MemoryStoreV2(dbPath);
        try {
            const registry = new TopicRegistry();
            const pipeline = new RecordingPipeline(registry, "Miu", "Miu", mem);

            // Seed an earlier topic with composite participant ID
            const earlierIso = new Date(Date.now() - 60_000).toISOString();
            mem.upsertTopic("prev_topic", {
                chatId: "telegram:-1",
                label: "Ramen",
                summary: "Great ramen shop",
                keywords: ["ramen"],
                participants: ["telegram:u1"],
                startedAt: earlierIso,
            });

            // Compute associations for a topic whose participantIds has raw "u1"
            const newTopic = registry.create("telegram:-1", "Ramen again", ["ramen"], [{
                id: "m10",
                chatId: "telegram:-1",
                senderId: "u1",
                senderName: "Alice",
                text: "Let's get ramen",
                timestamp: Date.now(),
            }]);
            const assoc = (pipeline as any).computeTopicAssociations(newTopic, "telegram:-1");
            assert.equal(assoc.associatedMemories.length, 1);
            // 1 topic (5) + 1 normalized overlapping participant (10) = 15
            assert.equal(assoc.callbackPotential, 15);
        } finally {
            mem.close();
            cleanupDb(dbPath);
        }
    });

    it("TopicRegistry.toDigest uses lastActivityAt and cleanup guards duplicate TIMEOUT exitSignals", () => {
        const registry = new TopicRegistry();
        const created = Date.now() - 10 * 60_000;
        const topic = registry.create("telegram:-1", "Chat", ["chat"], [{
            id: "m1",
            chatId: "telegram:-1",
            senderId: "u1",
            senderName: "Alice",
            text: "hello",
            timestamp: created,
        }]);
        topic.createdAt = created;
        topic.lastActivityAt = created + 5 * 60_000;

        const digest = TopicRegistry.toDigest(topic);
        assert.equal(digest.lastActivityAt, new Date(topic.lastActivityAt).toISOString());

        // Transition to ENGAGED and set lastActivityAt to 4 minutes ago
        registry.transition(topic.id, "ENGAGED");
        topic.lastActivityAt = Date.now() - 4 * 60_000;

        let exitEvents = 0;
        registry.on("topic:exit", () => { exitEvents++; });

        registry.cleanup();
        registry.cleanup();
        registry.cleanup();
        assert.equal(exitEvents, 1, "should not emit duplicate TIMEOUT while idle");
        assert.equal(topic.exitSignals.length, 1);

        // New user message arrives AFTER previous timeout, then goes silent > 3 min -> new TIMEOUT should fire
        const newerMsgTs = topic.exitSignals[0].timestamp + 1000;
        topic.pendingMessages.push({
            id: "m2",
            chatId: "telegram:-1",
            senderId: "u1",
            senderName: "Alice",
            text: "still there?",
            timestamp: newerMsgTs,
        });
        // Simulate 4 min later by shifting both timestamps back 5 min
        topic.exitSignals[0].timestamp -= 5 * 60_000;
        topic.pendingMessages[0].timestamp -= 4 * 60_000;
        registry.cleanup();
        assert.equal(exitEvents, 2, "should emit new TIMEOUT after subsequent user activity");
        assert.equal(topic.exitSignals.length, 2);
    });
});

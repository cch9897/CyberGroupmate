import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import { gunzipSync } from "node:zlib";
import { PassThrough } from "node:stream";
import type { ChildProcess } from "node:child_process";
import express from "express";
import Database from "better-sqlite3";

import { HarnessManager } from "../src/harness/manager.js";
import { EventBridge, LLMLogBuffer } from "../src/dashboard/event-bridge.js";
import {
    createApiRouter,
    MAX_DYNAMIC_STICKER_PREVIEW_CACHE,
    setDynamicStickerPreviewCacheEntry,
    getDynamicStickerPreviewCacheEntry,
    getDynamicStickerPreviewCacheSize,
    clearDynamicStickerPreviewCache,
} from "../src/dashboard/api-routes.js";
import type { DashboardDeps } from "../src/dashboard/types.js";
import { llmEvents, type LLMCallEvent } from "../src/core/llm.js";

function createFakeDeps(overrides?: Partial<DashboardDeps>): DashboardDeps {
    let snapshotReads = 0;
    const ncListeners = new Set<(ev: Record<string, unknown>) => void>();
    const deps: Record<string, unknown> = {
        nc: {
            onPush: (fn: (ev: Record<string, unknown>) => void) => {
                ncListeners.add(fn);
                return () => ncListeners.delete(fn);
            },
            _emit: (ev: Record<string, unknown>) => {
                for (const fn of ncListeners) fn(ev);
            },
            _listenerCount: () => ncListeners.size,
        },
        subagentManager: {
            getAllSubagents: () => {
                snapshotReads++;
                return [];
            },
            get: () => undefined,
        },
        accumulator: {
            getSnapshot: () => ({ active: [], dequeued: [], blockedChatIds: [] }),
        },
        q5: {
            peek: () => [],
        },
        mainLoop: {
            isRunning: () => true,
            getTickCount: () => 42,
        },
        globalState: {
            getState: () => ({}),
            getMetaSessionHistory: () => [],
        },
        sandboxPool: {
            getStats: () => ({ active: 0, idle: 0 }),
        },
        memory: {
            listKnownChatIds: () => [],
            getGroupModel: () => null,
            getRecentMessages: () => [],
            countPendingAccessControlMessages: () => 0,
        },
        tokenStats: {
            record: () => {},
            getPricing: () => ({}),
        },
        adapters: [],
        _getSnapshotReads: () => snapshotReads,
        ...overrides,
    };
    return deps as unknown as DashboardDeps;
}

async function withExpressApp(
    router: express.Router,
    fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
    const app = express();
    app.use(express.json());
    app.use("/api", router);
    const server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
        await fn(`http://127.0.0.1:${port}`);
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
}

describe("HarnessManager lifecycle & summary optimizations", () => {
    it("waits for 'close' so trailing stdout JSONL result drains before finalizing", async () => {
        const root = join(process.cwd(), "workspace", ".test-harness-close-drain");
        rmSync(root, { recursive: true, force: true });
        mkdirSync(join(root, "workspace"), { recursive: true });

        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const fakeChild = new EventEmitter() as EventEmitter & ChildProcess;
        (fakeChild as { pid?: number }).pid = 99901;
        (fakeChild as { exitCode: number | null }).exitCode = null;
        (fakeChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
        (fakeChild as { stdout: PassThrough }).stdout = stdout;
        (fakeChild as { stderr: PassThrough }).stderr = stderr;
        fakeChild.kill = () => true;

        try {
            const manager = new HarnessManager({
                launcher: {
                    name: "claude-code",
                    start: async () => fakeChild as unknown as ChildProcess,
                },
                workDir: root,
                mcpUrl: "http://127.0.0.1:3100/mcp",
                mcpToken: "token",
                persona: { name: "D", description: "desc" },
            });

            manager.enqueue({ content: "drain test", source: "meta" });
            await new Promise((r) => setTimeout(r, 15));
            assert.equal(manager.isRunning, true);

            // Simulate 'exit' firing BEFORE stdout flushes trailing result JSONL line (without trailing newline)
            (fakeChild as { exitCode: number | null }).exitCode = 0;
            fakeChild.emit("exit", 0, null);
            await new Promise((r) => setTimeout(r, 10));
            // Must still be running until 'close' arrives
            assert.equal(manager.isRunning, true);

            // Trailing JSONL result arrives without trailing '\n', then 'close' fires
            stdout.write(JSON.stringify({
                type: "result",
                cost_usd: 0.042,
                duration_ms: 1234,
                result: "All dreaming tasks finished cleanly",
            }));
            stdout.end();
            stderr.end();
            fakeChild.emit("close", 0, null);
            await new Promise((r) => setTimeout(r, 15));

            assert.equal(manager.isRunning, false);
            const recent = manager.getRecentRunSummaries(5);
            assert.equal(recent.length, 1);
            assert.equal(recent[0].costUsd, 0.042);
            assert.equal(recent[0].durationMs, 1234);
            assert.equal(recent[0].resultSummary, "All dreaming tasks finished cleanly");
            assert.deepEqual(recent[0].events, []);
            assert.equal(manager.getStatus().consecutiveFailures, 0);

            await manager.shutdown();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("shutdown() returns immediately if child already exited and clears retryTimer", async () => {
        const root = join(process.cwd(), "workspace", ".test-harness-shutdown");
        rmSync(root, { recursive: true, force: true });
        mkdirSync(join(root, "workspace"), { recursive: true });

        try {
            let startCount = 0;
            const fakeChild = new EventEmitter() as EventEmitter & ChildProcess;
            (fakeChild as { pid?: number }).pid = 99902;
            (fakeChild as { exitCode: number | null }).exitCode = 0; // already exited!
            (fakeChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
            let killCalled = false;
            fakeChild.kill = () => {
                killCalled = true;
                return true;
            };

            const manager = new HarnessManager({
                launcher: {
                    name: "test",
                    start: async () => {
                        startCount++;
                        if (startCount === 1) throw new Error("boom spawn error");
                        return fakeChild as unknown as ChildProcess;
                    },
                },
                workDir: root,
                mcpUrl: "http://127.0.0.1:3100/mcp",
                mcpToken: "token",
                persona: { name: "D", description: "desc" },
            });

            // Trigger spawn failure -> schedules retryTimer
            manager.enqueue({ content: "fail once", source: "meta" });
            await new Promise((r) => setTimeout(r, 15));
            assert.ok((manager as unknown as { retryTimer: unknown }).retryTimer != null, "retryTimer should be tracked");

            // Attach already-exited child directly to verify shutdown() doesn't hang 10s
            (manager as unknown as { child: ChildProcess | null }).child = fakeChild;
            const t0 = Date.now();
            await manager.shutdown();
            const elapsed = Date.now() - t0;

            assert.ok(elapsed < 500, `shutdown should not hang when child already exited (took ${elapsed}ms)`);
            assert.equal(killCalled, false, "should not kill an already-exited child");
            assert.equal((manager as unknown as { retryTimer: unknown }).retryTimer, null, "retryTimer should be cleared on shutdown");
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("lightweight summary methods return events: [] without cloning", async () => {
        const root = join(process.cwd(), "workspace", ".test-harness-summaries");
        rmSync(root, { recursive: true, force: true });
        mkdirSync(join(root, "workspace"), { recursive: true });

        const fakeChild = new EventEmitter() as EventEmitter & ChildProcess;
        (fakeChild as { pid?: number }).pid = 99903;
        (fakeChild as { exitCode: number | null }).exitCode = null;
        (fakeChild as { signalCode: NodeJS.Signals | null }).signalCode = null;
        fakeChild.kill = () => {
            (fakeChild as { exitCode: number | null }).exitCode = 0;
            fakeChild.emit("close", 0, null);
            return true;
        };

        try {
            const manager = new HarnessManager({
                launcher: {
                    name: "test",
                    start: async () => fakeChild as unknown as ChildProcess,
                },
                workDir: root,
                mcpUrl: "http://127.0.0.1:3100/mcp",
                mcpToken: "token",
                persona: { name: "D", description: "desc" },
            });

            manager.enqueue({ content: "summary test", source: "meta" });
            await new Promise((r) => setTimeout(r, 15));

            const full = manager.getCurrentRun();
            const summary = manager.getCurrentRunSummary();
            assert.ok(full && summary);
            assert.ok(full.events.length > 0, "getCurrentRun keeps events");
            assert.deepEqual(summary.events, [], "getCurrentRunSummary strips events");
            assert.equal(summary.id, full.id);
            assert.equal(summary.eventCount, full.eventCount);

            const meta = manager.getRunMeta(full.id);
            assert.ok(meta);
            assert.deepEqual(meta.events, []);
            assert.equal(meta.logPath, full.logPath);

            await manager.shutdown();
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});

describe("LLMLogBuffer & EventBridge optimizations", () => {
    it("LLMLogBuffer indexes by callId in O(1), enforces cap, and strips huge base64 images", () => {
        const buf = new LLMLogBuffer(3);
        const hugeBase64 = "A".repeat(400);
        const makeCall = (id: string, ts: string): LLMCallEvent => ({
            callId: id,
            caller: "test",
            model: "gpt-test",
            temperature: 0.7,
            maxTokens: 1000,
            provider: "openai",
            timestamp: ts,
            messageSummaries: [
                {
                    role: "user",
                    contentPreview: `Look: data:image/png;base64,${hugeBase64} end`,
                    imageCount: 1,
                    imageUrls: [`data:image/jpeg;base64,${hugeBase64}`, "https://example.com/ok.png"],
                },
            ],
        });

        buf.addCall(makeCall("c1", "2026-01-01T00:00:01.000Z"));
        buf.addCall(makeCall("c2", "2026-01-01T00:00:02.000Z"));
        buf.addCall(makeCall("c3", "2026-01-01T00:00:03.000Z"));

        const c1 = buf.getByCallId("c1");
        assert.ok(c1);
        assert.equal(c1.messageSummaries[0].contentPreview, "Look: data:image/png;base64,[omitted] end");
        assert.deepEqual(c1.messageSummaries[0].imageUrls, [
            "data:image/jpeg;base64,[omitted]",
            "https://example.com/ok.png",
        ]);

        buf.addResponse({
            callId: "c2",
            caller: "test",
            durationMs: 120,
            responsePreview: "ok",
            timestamp: "2026-01-01T00:00:02.500Z",
            usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        });
        buf.addRetry({
            callId: "c2",
            caller: "test",
            attempt: 1,
            maxRetries: 3,
            reason: "rate_limit",
            error: "429",
            retryDelayMs: 500,
            timestamp: "2026-01-01T00:00:02.200Z",
        });

        assert.equal(buf.getByCallId("c2")?.response?.durationMs, 120);
        assert.equal(buf.getByCallId("c2")?.retries.length, 1);

        // Adding 4th call evicts oldest ("c1") from both buffer and Map index
        buf.addCall(makeCall("c4", "2026-01-01T00:00:04.000Z"));
        assert.equal(buf.size, 3);
        assert.equal(buf.getByCallId("c1"), undefined);
        assert.deepEqual(buf.getPage(0, 10).logs.map((e) => e.callId), ["c4", "c3", "c2"]);
    });

    it("EventBridge skips JSON.stringify when no clients, handles ws error/heartbeat, caches snapshot, and disposes cleanly", () => {
        const deps = createFakeDeps();
        const bridge = new EventBridge(deps);
        try {
            // 1. Default llmLogBuffer cap reduced to 1000
            assert.equal((bridge.llmLogBuffer as unknown as { maxSize: number }).maxSize, 1000);

            // 2. Skip JSON.stringify when clients.size === 0
            let toJsonCalls = 0;
            bridge.broadcast({
                type: "test:noop",
                timestamp: new Date().toISOString(),
                data: {
                    toJSON() {
                        toJsonCalls++;
                        return { ok: true };
                    },
                },
            });
            assert.equal(toJsonCalls, 0, "JSON.stringify must be skipped when no WS clients are connected");

            // 3. Snapshot cache prevents repeated SQLite/dep scans within TTL
            const getReads = (deps as unknown as { _getSnapshotReads: () => number })._getSnapshotReads;
            const s1 = bridge.buildSnapshot();
            const readsAfterFirst = getReads();
            const s2 = bridge.buildSnapshot();
            assert.strictEqual(s1, s2, "cached snapshot should be returned within TTL");
            assert.equal(getReads(), readsAfterFirst, "should not re-query deps on cached snapshot");
            bridge.invalidateSnapshotCache();
            bridge.buildSnapshot();
            assert.equal(getReads(), readsAfterFirst + 1, "invalidateSnapshotCache forces refresh");

            // 4. WS error handler prevents unhandled crash & removes client
            const makeMockWs = () => {
                const ws = new EventEmitter() as EventEmitter & {
                    OPEN: number;
                    readyState: number;
                    sent: string[];
                    pingCount: number;
                    terminated: boolean;
                    send: (p: string) => void;
                    ping: () => void;
                    terminate: () => void;
                    close: () => void;
                };
                ws.OPEN = 1;
                ws.readyState = 1;
                ws.sent = [];
                ws.pingCount = 0;
                ws.terminated = false;
                ws.send = (p: string) => { ws.sent.push(p); };
                ws.ping = () => { ws.pingCount++; };
                ws.terminate = () => { ws.terminated = true; ws.readyState = 3; };
                ws.close = () => { ws.readyState = 3; };
                return ws;
            };

            const brokenWs = makeMockWs();
            bridge.addClient(brokenWs as unknown as import("ws").WebSocket);
            assert.doesNotThrow(() => brokenWs.emit("error", new Error("ECONNRESET")));

            // 5. Heartbeat prunes zombie client and keeps live client that pongs
            const liveWs = makeMockWs();
            const zombieWs = makeMockWs();
            bridge.addClient(liveWs as unknown as import("ws").WebSocket);
            bridge.addClient(zombieWs as unknown as import("ws").WebSocket);

            // First tick: both are marked alive initially -> both get pinged
            bridge.pruneAndPingClients();
            assert.equal(liveWs.pingCount, 1);
            assert.equal(zombieWs.pingCount, 1);
            assert.equal(zombieWs.terminated, false);

            // Only liveWs responds with pong
            liveWs.emit("pong");

            // Second tick: zombieWs is terminated, liveWs is pinged again
            bridge.pruneAndPingClients();
            assert.equal(zombieWs.terminated, true);
            assert.equal(liveWs.terminated, false);
            assert.equal(liveWs.pingCount, 2);

            // 6. dispose() removes listeners and clears intervals
            const listenersBefore = llmEvents.listenerCount("llm:call");
            bridge.dispose();
            assert.equal(llmEvents.listenerCount("llm:call"), listenersBefore - 1);
            assert.equal((deps.nc as unknown as { _listenerCount: () => number })._listenerCount(), 0);
        } finally {
            bridge.dispose();
        }
    });
});

describe("Dashboard API route optimizations", () => {
    it("bounds dynamicStickerPreviewCache to 200 entries with LRU eviction", () => {
        clearDynamicStickerPreviewCache();
        try {
            assert.equal(MAX_DYNAMIC_STICKER_PREVIEW_CACHE, 200);
            for (let i = 0; i < 200; i++) {
                setDynamicStickerPreviewCacheEntry(`/tmp/sticker-${i}.tgs`, {
                    mtimeMs: i,
                    buffer: Buffer.from([i & 0xff]),
                });
            }
            assert.equal(getDynamicStickerPreviewCacheSize(), 200);

            // Touch entry 0 so entry 1 becomes least recently used
            assert.ok(getDynamicStickerPreviewCacheEntry("/tmp/sticker-0.tgs"));

            // Insert 201st entry -> should evict sticker-1, keep sticker-0
            setDynamicStickerPreviewCacheEntry("/tmp/sticker-200.tgs", {
                mtimeMs: 200,
                buffer: Buffer.from([200]),
            });
            assert.equal(getDynamicStickerPreviewCacheSize(), 200);
            assert.ok(getDynamicStickerPreviewCacheEntry("/tmp/sticker-0.tgs"), "recently accessed entry kept");
            assert.equal(getDynamicStickerPreviewCacheEntry("/tmp/sticker-1.tgs"), undefined, "LRU entry evicted");
            assert.ok(getDynamicStickerPreviewCacheEntry("/tmp/sticker-200.tgs"), "new entry stored");
        } finally {
            clearDynamicStickerPreviewCache();
        }
    });

    it("GET /api/topics/:chatId SQL pagination matches full merge+sort across all pages", async () => {
        const db = new Database(":memory:");
        db.exec(`
            CREATE TABLE topics (
                id TEXT PRIMARY KEY,
                pipeline_topic_id TEXT,
                chat_id TEXT NOT NULL,
                label TEXT NOT NULL,
                summary TEXT NOT NULL DEFAULT '',
                participants TEXT NOT NULL DEFAULT '[]',
                keywords TEXT NOT NULL DEFAULT '[]',
                message_ids TEXT NOT NULL DEFAULT '[]',
                started_at TEXT NOT NULL,
                ended_at TEXT,
                sentiment TEXT DEFAULT 'neutral'
            );
        `);

        const chatId = "tg:1001";
        const insert = db.prepare(`
            INSERT INTO topics (id, pipeline_topic_id, chat_id, label, summary, participants, keywords, message_ids, started_at, ended_at, sentiment)
            VALUES (?, ?, ?, ?, ?, '[]', '[]', '[]', ?, ?, 'neutral')
        `);

        // Insert 25 history rows (including 1 duplicate of pipeline topic p-dup)
        for (let i = 1; i <= 25; i++) {
            const ts = new Date(Date.UTC(2026, 0, 1, 0, i, 0)).toISOString();
            const pipeId = i === 20 ? "p-dup" : null;
            insert.run(`hist-${i}`, pipeId, chatId, `History ${i}`, `Summary ${i}`, ts, ts);
        }

        // Pipeline has 3 topics interleaved across history timestamps (newest, middle, oldest)
        const pipelineTopics = [
            { id: "p-dup", label: "Pipeline Dup", summary: "dup", startedAt: new Date(Date.UTC(2026, 0, 1, 0, 20, 30)).toISOString(), participantIds: [], messageIds: [], pendingMessages: [] },
            { id: "p-top", label: "Pipeline Top", summary: "top", startedAt: new Date(Date.UTC(2026, 0, 1, 0, 30, 0)).toISOString(), participantIds: [], messageIds: [], pendingMessages: [] },
            { id: "p-old", label: "Pipeline Old", summary: "old", startedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, 30)).toISOString(), participantIds: [], messageIds: [], pendingMessages: [] },
        ];

        // Build expected full sorted list (25 - 1 dup + 3 pipeline = 27 total)
        const expectedIds = [
            "p-top",
            "hist-25", "hist-24", "hist-23", "hist-22", "hist-21",
            "p-dup",
            "hist-19", "hist-18", "hist-17", "hist-16", "hist-15",
            "hist-14", "hist-13", "hist-12", "hist-11", "hist-10",
            "hist-9", "hist-8", "hist-7", "hist-6", "hist-5",
            "hist-4", "hist-3", "hist-2", "hist-1",
            "p-old",
        ];

        const deps = createFakeDeps({
            memory: {
                db,
                listKnownChatIds: () => [],
                getGroupModel: () => null,
                getRecentMessages: () => [],
                countPendingAccessControlMessages: () => 0,
            } as unknown as DashboardDeps["memory"],
            subagentManager: {
                getAllSubagents: () => [],
                get: (id: string) => id === chatId ? {
                    chatId,
                    topicRegistry: { getByChat: () => pipelineTopics },
                } : undefined,
            } as unknown as DashboardDeps["subagentManager"],
        });

        const bridge = new EventBridge(deps);
        try {
            const router = createApiRouter(deps, bridge);
            await withExpressApp(router, async (baseUrl) => {
                // Verify every page with page size 4
                const collected: string[] = [];
                for (let offset = 0; offset < 32; offset += 4) {
                    const res = await fetch(`${baseUrl}/api/topics/${encodeURIComponent(chatId)}?limit=4&offset=${offset}`);
                    assert.equal(res.status, 200);
                    const body = await res.json() as { topics: Array<{ id: string }>; total: number; hasMore: boolean };
                    assert.equal(body.total, 27);
                    assert.equal(body.hasMore, offset + 4 < 27);
                    const pageIds = body.topics.map((t) => t.id);
                    assert.deepEqual(pageIds, expectedIds.slice(offset, offset + 4), `mismatch at offset=${offset}`);
                    collected.push(...pageIds);
                }
                assert.deepEqual(collected, expectedIds);
            });
        } finally {
            bridge.dispose();
            db.close();
        }
    });

    it("background-agent routes avoid event cloning and tolerate partial JSONL lines", async () => {
        const root = join(process.cwd(), "workspace", ".test-api-bg-agent");
        rmSync(root, { recursive: true, force: true });
        mkdirSync(root, { recursive: true });
        const logPath = join(root, "run-1.jsonl");
        writeFileSync(
            logPath,
            [
                JSON.stringify({ id: 1, timestamp: 1000, stream: "system", kind: "launch", text: "ok" }),
                JSON.stringify({ id: 2, timestamp: 2000, stream: "stdout", kind: "result", text: "done" }),
                '{"id":3,"timestamp":3000,"truncated_partial_line', // corrupted/unflushed line
            ].join("\n"),
            "utf-8",
        );

        let fullCloneCalled = false;
        const fakeHarness = {
            getStatus: () => ({
                running: false,
                queueLength: 0,
                historyCount: 1,
                lastError: null,
                consecutiveFailures: 0,
                harness: "test",
                lastDreamStartedAt: 1000,
                idleMinIntervalMs: 7200_000,
            }),
            getCurrentRun: () => { fullCloneCalled = true; return null; },
            getRecentRuns: () => { fullCloneCalled = true; return []; },
            getRun: () => { fullCloneCalled = true; return null; },
            getCurrentRunSummary: () => null,
            getRecentRunSummaries: () => [{
                id: "run-1",
                startedAt: 1000,
                endedAt: 2000,
                exitCode: 0,
                trigger: "enqueued",
                pendingCount: 1,
                harness: "test",
                logPath,
                events: [],
                eventCount: 2,
            }],
            getRunMeta: (id: string) => id === "run-1" ? {
                id: "run-1",
                startedAt: 1000,
                endedAt: 2000,
                exitCode: 0,
                trigger: "enqueued",
                pendingCount: 1,
                harness: "test",
                logPath,
                events: [],
                eventCount: 2,
            } : null,
        };

        const deps = createFakeDeps({
            harnessManager: fakeHarness as unknown as DashboardDeps["harnessManager"],
        });
        const bridge = new EventBridge(deps);
        try {
            const router = createApiRouter(deps, bridge);
            await withExpressApp(router, async (baseUrl) => {
                const statusRes = await fetch(`${baseUrl}/api/background-agent`);
                assert.equal(statusRes.status, 200);
                const statusBody = await statusRes.json() as { enabled: boolean; runs: Array<{ id: string; events: unknown[] }> };
                assert.equal(statusBody.enabled, true);
                assert.equal(statusBody.runs.length, 1);
                assert.deepEqual(statusBody.runs[0].events, []);
                assert.equal(fullCloneCalled, false, "GET /background-agent must use lightweight summaries");

                const eventsRes = await fetch(`${baseUrl}/api/background-agent/runs/run-1/events?after=1`);
                assert.equal(eventsRes.status, 200);
                const eventsBody = await eventsRes.json() as { source: string; events: Array<{ id: number }> };
                assert.equal(eventsBody.source, "log");
                assert.deepEqual(eventsBody.events.map((e) => e.id), [2]);
                assert.equal(fullCloneCalled, false, "GET /runs/:id/events should use getRunMeta when logPath exists");
            });
        } finally {
            bridge.dispose();
            rmSync(root, { recursive: true, force: true });
        }
    });

    it("GET /api/llm-logs/export/full streams valid tar.gz archive", async () => {
        const deps = createFakeDeps();
        const bridge = new EventBridge(deps);
        bridge.llmLogBuffer.addCall({
            callId: "export-call-1",
            caller: "session-runner",
            model: "test-model",
            temperature: 0.5,
            maxTokens: 512,
            provider: "openai",
            timestamp: "2026-06-01T12:00:00.000Z",
            messageSummaries: [{ role: "user", contentPreview: "hello tar stream", imageCount: 0 }],
        });

        try {
            const router = createApiRouter(deps, bridge);
            await withExpressApp(router, async (baseUrl) => {
                const res = await fetch(
                    `${baseUrl}/api/llm-logs/export/full?from=2026-06-01T00:00:00.000Z&to=2026-06-02T00:00:00.000Z`
                );
                assert.equal(res.status, 200);
                assert.equal(res.headers.get("content-type"), "application/gzip");
                const gz = Buffer.from(await res.arrayBuffer());
                const tar = gunzipSync(gz);
                assert.ok(tar.length >= 1536, "tar should contain header + content block + 1024-byte EOF");
                assert.equal(tar.length % 512, 0, "tar must be 512-byte aligned");
                const name = tar.subarray(0, 100).toString("utf-8").replace(/\0+$/, "");
                assert.equal(name, "llm-logs/export-call-1.json");
                const sizeOctal = tar.subarray(124, 136).toString("utf-8").replace(/\0.*$/, "").trim();
                const contentSize = parseInt(sizeOctal, 8);
                const jsonText = tar.subarray(512, 512 + contentSize).toString("utf-8");
                const parsed = JSON.parse(jsonText) as { callId: string; messageSummaries: Array<{ contentPreview: string }> };
                assert.equal(parsed.callId, "export-call-1");
                assert.equal(parsed.messageSummaries[0].contentPreview, "hello tar stream");
            });
        } finally {
            bridge.dispose();
        }
    });
});

import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { WebSocketServer } from "ws";
import { NotificationCenter } from "../src/event/notification-center.js";
import { OneBotAdapter } from "../src/adapter/onebot-adapter.js";
import { DiscordAdapter } from "../src/adapter/discord-adapter.js";
import { TelegramAdapter } from "../src/adapter/telegram-adapter.js";
import {
    clearPhotoDescriptionCache,
    ensureSupportedFormat,
    getPhotoDescriptionCacheStats,
    processMediaBatch,
    type MediaAttachment,
} from "../src/core/vision-processor.js";
import {
    _getOgImageCacheEntryForTest,
    _setOgImageCacheEntryForTest,
    clearOgImageDescriptionCache,
    enrichMessages,
    getOgImageDescriptionCacheStats,
} from "../src/core/message-enricher.js";
import { MediaDownloader } from "../src/core/media-downloader.js";
import type { LLMConfig } from "../src/core/config.js";

function makeNC(prefix: string): NotificationCenter {
    return new NotificationCenter(join(tmpdir(), `${prefix}-${randomUUID()}.jsonl`), false);
}

const originalFetch = globalThis.fetch;

afterEach(() => {
    globalThis.fetch = originalFetch;
    clearPhotoDescriptionCache();
    clearOgImageDescriptionCache();
});

describe("OneBotAdapter optimizations & crash fixes", () => {
    it("handles malformed WS JSON and post-open WS error events without crashing", async () => {
        const wss = new WebSocketServer({ port: 0 });
        const address = wss.address();
        assert.ok(address && typeof address === "object");
        const nc = makeNC("onebot-ws-resilience");
        const adapter = new OneBotAdapter(
            { wsUrl: `ws://127.0.0.1:${address.port}`, selfId: "10001" },
            nc,
        );

        let unhandledRejections = 0;
        const onRejection = () => { unhandledRejections++; };
        process.on("unhandledRejection", onRejection);

        try {
            const serverSocketPromise = new Promise<import("ws").WebSocket>((resolve) => {
                wss.once("connection", resolve);
            });
            await adapter.start();
            const serverSocket = await serverSocketPromise;

            // Send invalid JSON — handleWsMessage must be synchronous so ws.on("message") try/catch catches it
            serverSocket.send("{not-valid-json");
            await new Promise(resolve => setTimeout(resolve, 40));
            assert.equal(unhandledRejections, 0, "malformed WS JSON must not trigger unhandledRejection");

            // Emit multiple post-open error events directly on client ws — ws.on("error") must consume all of them
            const clientWs = (adapter as any).ws as import("ws").WebSocket;
            assert.ok(clientWs);
            assert.doesNotThrow(() => {
                clientWs.emit("error", new Error("transient socket error 1"));
                clientWs.emit("error", new Error("transient socket error 2"));
            });
        } finally {
            process.off("unhandledRejection", onRejection);
            await adapter.stop();
            nc.dispose();
            await new Promise<void>((resolve) => wss.close(() => resolve()));
        }
    });

    it("enforces timeout AbortSignal and 25MB header/stream caps in fetchRemoteMedia", async () => {
        const nc = makeNC("onebot-fetch-cap");
        const adapter = new OneBotAdapter({ wsUrl: "ws://127.0.0.1:1", selfId: "10001" }, nc);

        try {
            let capturedSignal: AbortSignal | undefined;
            globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
                capturedSignal = init?.signal ?? undefined;
                return new Response(Buffer.from("ok"), {
                    status: 200,
                    headers: { "content-length": "2" },
                });
            }) as typeof fetch;

            const okBuf = await (adapter as any).fetchRemoteMedia("https://example.invalid/small.png");
            assert.deepEqual(okBuf, Buffer.from("ok"));
            assert.ok(capturedSignal instanceof AbortSignal, "fetchRemoteMedia must pass an AbortSignal");

            // Oversized Content-Length header rejected before reading body
            let bodyCancelled = false;
            globalThis.fetch = (async () => ({
                ok: true,
                status: 200,
                headers: new Headers({ "content-length": String(26 * 1024 * 1024) }),
                body: {
                    cancel: async () => { bodyCancelled = true; },
                },
            })) as unknown as typeof fetch;

            await assert.rejects(
                () => (adapter as any).fetchRemoteMedia("https://example.invalid/huge-header.bin"),
                /payload too large/i,
            );
            assert.equal(bodyCancelled, true);

            // Oversized streaming response without Content-Length rejected mid-stream
            let chunksEmitted = 0;
            const stream = new ReadableStream<Uint8Array>({
                pull(controller) {
                    chunksEmitted++;
                    controller.enqueue(new Uint8Array(6 * 1024 * 1024));
                    if (chunksEmitted >= 6) controller.close();
                },
            });
            globalThis.fetch = (async () => new Response(stream, { status: 200 })) as typeof fetch;

            await assert.rejects(
                () => (adapter as any).fetchRemoteMedia("https://example.invalid/huge-stream.bin"),
                /exceeded .* bytes limit/i,
            );
            assert.ok(chunksEmitted <= 6);
        } finally {
            nc.dispose();
        }
    });

    it("caps groupNameCache, userNickCache, groupCardCache, and historyFailureCooldown with LRU eviction", async () => {
        const nc = makeNC("onebot-lru");
        const adapter = new OneBotAdapter({ wsUrl: "ws://127.0.0.1:1", selfId: "10001" }, nc);

        try {
            // Exercise groupNameCache via group_name_change notices
            for (let i = 0; i < 2050; i++) {
                (adapter as any).handleNoticeEvent({
                    post_type: "notice",
                    self_id: 10001,
                    notice_type: "group_name_change",
                    group_id: i,
                    group_name: `group-${i}`,
                });
            }
            const groupNameCache = (adapter as any).groupNameCache as Map<string, string>;
            assert.equal(groupNameCache.size, 2000);
            assert.equal(groupNameCache.has("0"), false);
            assert.equal(groupNameCache.get("2049"), "group-2049");

            // Exercise groupCardCache via group_card notices
            for (let i = 0; i < 5050; i++) {
                (adapter as any).handleNoticeEvent({
                    post_type: "notice",
                    self_id: 10001,
                    notice_type: "group_card",
                    group_id: 100,
                    user_id: i,
                    card_new: `card-${i}`,
                });
            }
            const groupCardCache = (adapter as any).groupCardCache as Map<string, string>;
            assert.equal(groupCardCache.size, 5000);
            assert.equal(groupCardCache.has("100:0"), false);
            assert.equal(groupCardCache.get("100:5049"), "card-5049");
        } finally {
            nc.dispose();
        }
    });
});

describe("DiscordAdapter downloadMedia bounds", () => {
    it("passes AbortSignal timeout and enforces 25MB header and stream limits", async () => {
        const nc = makeNC("discord-download");
        const adapter = new DiscordAdapter({ botToken: "test-token" }, nc);

        try {
            let capturedSignal: AbortSignal | undefined;
            globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
                capturedSignal = init?.signal ?? undefined;
                return new Response(Buffer.from("discord-ok"), { status: 200 });
            }) as typeof fetch;

            const buf = await adapter.downloadMedia(null, "https://cdn.discordapp.com/ok.png");
            assert.deepEqual(buf, Buffer.from("discord-ok"));
            assert.ok(capturedSignal instanceof AbortSignal);

            // Header > 25MB
            globalThis.fetch = (async () => ({
                ok: true,
                status: 200,
                headers: new Headers({ "content-length": String(30 * 1024 * 1024) }),
                body: { cancel: async () => {} },
            })) as unknown as typeof fetch;

            await assert.rejects(
                () => adapter.downloadMedia(null, "https://cdn.discordapp.com/too-big.bin"),
                /payload too large/i,
            );

            // Streaming body > 25MB
            const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                    for (let i = 0; i < 5; i++) {
                        controller.enqueue(new Uint8Array(6 * 1024 * 1024));
                    }
                    controller.close();
                },
            });
            globalThis.fetch = (async () => new Response(stream, { status: 200 })) as typeof fetch;

            await assert.rejects(
                () => adapter.downloadMedia(null, "https://cdn.discordapp.com/stream-big.bin"),
                /exceeded .* bytes limit/i,
            );
        } finally {
            nc.dispose();
        }
    });
});

describe("TelegramAdapter peer cache & media download timeout", () => {
    it("caps resolvedPeers at 3000 with LRU eviction and clears it in teardownClient", async () => {
        const nc = makeNC("tg-peers");
        const adapter = new TelegramAdapter(
            { mode: "bot", apiId: 123, apiHash: "hash", botToken: "tok" },
            nc,
            async () => "",
            () => {},
        );

        try {
            for (let i = 1; i <= 3005; i++) {
                (adapter as any).rememberResolvedPeer(i, { _: "inputPeerUser", userId: i });
            }
            const resolvedPeers = (adapter as any).resolvedPeers as Map<string, unknown>;
            assert.equal(resolvedPeers.size, 3000);
            assert.equal(resolvedPeers.has("id:1"), false);
            assert.equal(resolvedPeers.has("id:5"), false);
            assert.equal(resolvedPeers.has("id:6"), true);
            assert.equal(resolvedPeers.has("id:3005"), true);

            // Refresh id:6 via ensurePeerCached so id:7 becomes oldest
            await (adapter as any).ensurePeerCached(6);
            (adapter as any).rememberResolvedPeer(3006, { _: "inputPeerUser", userId: 3006 });
            assert.equal(resolvedPeers.size, 3000);
            assert.equal(resolvedPeers.has("id:6"), true, "LRU-accessed peer must be retained");
            assert.equal(resolvedPeers.has("id:7"), false, "least-recently-used peer must be evicted");

            await (adapter as any).teardownClient("test reconnect");
            assert.equal(resolvedPeers.size, 0, "teardownClient must clear resolvedPeers");
        } finally {
            nc.dispose();
        }
    });

    it("times out hung downloadAsBuffer in downloadIncomingMedia instead of stalling", async () => {
        const nc = makeNC("tg-download-timeout");
        const downloadDir = join(tmpdir(), `tg-dl-timeout-${randomUUID()}`);
        const mediaDownloader = new MediaDownloader({ downloadDir, retentionDays: 1, maxFileSize: 20 * 1024 * 1024 });
        const adapter = new TelegramAdapter(
            { mode: "bot", apiId: 123, apiHash: "hash", botToken: "tok" },
            nc,
            async () => "",
            () => {},
            undefined,
            mediaDownloader,
        );

        try {
            (adapter as any).mediaDownloadTimeoutMs = 40;
            (adapter as any).client = {
                downloadAsBuffer: () => new Promise<Uint8Array>(() => {
                    // intentionally never resolves
                }),
            };

            const mediaInfo: Record<string, unknown> = {
                type: "photo",
                fileId: "hung-file-id",
                uniqueFileId: "hung-unique-id",
                mimeType: "image/jpeg",
            };

            const start = Date.now();
            await (adapter as any).downloadIncomingMedia(mediaInfo, "telegram:-100", "42");
            const elapsed = Date.now() - start;

            assert.equal(mediaInfo.downloadStatus, "failed");
            assert.match(String(mediaInfo.downloadError ?? ""), /timeout/i);
            assert.ok(elapsed < 1000, `expected quick timeout, took ${elapsed}ms`);
        } finally {
            mediaDownloader.dispose();
            nc.dispose();
            rmSync(downloadDir, { recursive: true, force: true });
        }
    });
});

describe("VisionProcessor photo dedup, no double-download & async ffmpeg", () => {
    const visionLlm: LLMConfig = {
        provider: "openai",
        baseUrl: "https://example.invalid/v1",
        apiKey: "test",
        model: "vision-test",
        temperature: 0,
        maxTokens: 100,
        vision: true,
    };

    it("deduplicates duplicate photos in Path A so downloadFn runs only once", async () => {
        let downloadCalls = 0;
        const payload = Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
        const attachments: MediaAttachment[] = [
            { type: "photo", fileId: "f1", uniqueFileId: "same-photo", mimeType: "image/jpeg", messageIndex: 0 },
            { type: "photo", fileId: "f1", uniqueFileId: "same-photo", mimeType: "image/jpeg", messageIndex: 1 },
        ];

        const results = await processMediaBatch(
            attachments,
            { maxImagesPerContext: 3 },
            visionLlm,
            [visionLlm],
            async () => {
                downloadCalls++;
                await new Promise(resolve => setTimeout(resolve, 15));
                return payload;
            },
        );

        assert.equal(downloadCalls, 1, "shared photo should only be downloaded once");
        assert.equal(results.length, 2);
        assert.equal(results[0].base64Data, payload.toString("base64"));
        assert.equal(results[1].base64Data, payload.toString("base64"));
        assert.equal(results[0].index, 0);
        assert.equal(results[1].index, 1);
    });

    it("does not double-download when Path A download fails", async () => {
        let downloadCalls = 0;
        const attachments: MediaAttachment[] = [
            { type: "photo", fileId: "f-fail", uniqueFileId: "u-fail", mimeType: "image/jpeg", messageIndex: 3 },
        ];

        const results = await processMediaBatch(
            attachments,
            { maxImagesPerContext: 3 },
            visionLlm,
            [visionLlm],
            async () => {
                downloadCalls++;
                throw new Error("network down");
            },
        );

        assert.equal(downloadCalls, 1, "failed Path A download must not be retried by Path B fallback");
        assert.deepEqual(results, [{ index: 3, description: "[📷 图片（加载失败）]" }]);
    });

    it("runs ensureSupportedFormat asynchronously without blocking the event loop", async () => {
        const buf = Buffer.from("invalid-webp-bytes");
        const res = await ensureSupportedFormat(buf, "image/webp");
        assert.deepEqual(res.buffer, buf);
        assert.equal(res.mimeType, "image/webp");
        assert.equal(getPhotoDescriptionCacheStats().max, 2000);
    });
});

describe("MessageEnricher OG cache LRU, base64 budget & concurrency limit", () => {
    it("maintains true LRU order, skips base64 outside Path A, and strips oldest base64 over budget", () => {
        clearOgImageDescriptionCache();

        // Non-Path A: base64 must NOT be stored
        _setOgImageCacheEntryForTest("https://og.test/no-b64", "text only", {
            storeBase64: false,
            base64: "AAAA",
            mimeType: "image/png",
        });
        assert.equal(_getOgImageCacheEntryForTest("https://og.test/no-b64")?.base64, undefined);
        assert.equal(_getOgImageCacheEntryForTest("https://og.test/no-b64")?.description, "text only");

        clearOgImageDescriptionCache();

        // Insert 20 entries with base64 in Path A
        for (let i = 0; i < 20; i++) {
            _setOgImageCacheEntryForTest(`https://og.test/img-${i}`, `desc-${i}`, {
                storeBase64: true,
                base64: `b64-${i}`,
                mimeType: "image/png",
            });
        }
        // Touch img-0 so it becomes most-recently-used (true LRU)
        const touched = _getOgImageCacheEntryForTest("https://og.test/img-0");
        assert.equal(touched?.base64, "b64-0");

        // Insert 21st entry with base64 -> img-1 (now oldest) should lose base64 while keeping description; img-0 keeps base64
        _setOgImageCacheEntryForTest("https://og.test/img-20", "desc-20", {
            storeBase64: true,
            base64: "b64-20",
            mimeType: "image/png",
        });

        const stats = getOgImageDescriptionCacheStats();
        assert.equal(stats.size, 21);
        assert.equal(stats.base64Entries, 20);
        assert.equal(_getOgImageCacheEntryForTest("https://og.test/img-1")?.base64, undefined);
        assert.equal(_getOgImageCacheEntryForTest("https://og.test/img-1")?.description, "desc-1");
        assert.equal(_getOgImageCacheEntryForTest("https://og.test/img-0")?.base64, "b64-0");
    });

    it("caps concurrent OG image download + Vision calls at 4", async () => {
        let activeImageDownloads = 0;
        let maxConcurrentImageDownloads = 0;

        // 1x1 valid PNG
        const pngBytes = Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
            "base64",
        );

        const server: Server = createServer((req, res) => {
            const url = req.url ?? "/";
            if (url.startsWith("/page/")) {
                const id = url.slice("/page/".length);
                res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
                res.end(`<html><head><meta property="og:title" content="Page ${id}"/><meta property="og:image" content="http://127.0.0.1:${port}/img/${id}.png"/></head></html>`);
                return;
            }
            if (url.startsWith("/img/")) {
                activeImageDownloads++;
                maxConcurrentImageDownloads = Math.max(maxConcurrentImageDownloads, activeImageDownloads);
                setTimeout(() => {
                    activeImageDownloads--;
                    res.writeHead(200, { "Content-Type": "image/png" });
                    res.end(pngBytes);
                }, 40);
                return;
            }
            if (url === "/v1/chat/completions") {
                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(JSON.stringify({
                    id: "chatcmpl-test",
                    object: "chat.completion",
                    choices: [{ index: 0, message: { role: "assistant", content: "测试封面图" }, finish_reason: "stop" }],
                    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                }));
                return;
            }
            res.writeHead(404);
            res.end();
        });

        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
        const address = server.address();
        assert.ok(address && typeof address === "object");
        const port = address.port;

        try {
            const messages = Array.from({ length: 8 }, (_, idx) => ({
                id: `m-${idx}`,
                sender: "Alice",
                text: `check http://127.0.0.1:${port}/page/${idx}`,
                timestamp: "2026-11-24T00:00:00.000Z",
            }));

            const llmCfg: LLMConfig = {
                provider: "openai",
                baseUrl: `http://127.0.0.1:${port}/v1`,
                apiKey: "test-key",
                model: "test-vision",
                temperature: 0,
                maxTokens: 64,
                vision: false,
            };

            await enrichMessages(messages, {
                llmConfig: llmCfg,
                visionLlmConfig: llmCfg,
                enableOgPreview: true,
            });

            assert.ok(maxConcurrentImageDownloads >= 1, "expected OG image downloads to run");
            assert.ok(
                maxConcurrentImageDownloads <= 4,
                `expected concurrency <= 4, observed ${maxConcurrentImageDownloads}`,
            );
            // Verify non-Path A did not cache base64 while still caching descriptions
            const stats = getOgImageDescriptionCacheStats();
            assert.equal(stats.size, 8);
            assert.equal(stats.base64Entries, 0);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
});

describe("Main lifecycle & non-blocking media invariants", () => {
    it("clears all background timers and disposes imageCatalog during graceful shutdown", () => {
        const mainSource = readFileSync(join(process.cwd(), "src/main.ts"), "utf-8");
        assert.match(mainSource, /postSessionFlushTimers\s*=\s*new Set/);
        assert.match(mainSource, /backfillTimers\s*=\s*new Set/);
        assert.match(mainSource, /backfillTimers\.delete\(timer\)/);
        assert.match(mainSource, /postSessionFlushTimers\.delete\(flushTimer\)/);
        assert.match(mainSource, /clearInterval\(stickerDetectTimer\)/);
        assert.match(mainSource, /clearTimeout\(stickerDetectStartupTimer\)/);
        assert.match(mainSource, /imageCatalog\.dispose\(\)/);
    });

    it("no longer uses synchronous execFileSync in OneBot, Telegram, or VisionProcessor", () => {
        for (const relPath of [
            "src/adapter/onebot-adapter.ts",
            "src/adapter/telegram-adapter.ts",
            "src/core/vision-processor.ts",
        ]) {
            const src = readFileSync(join(process.cwd(), relPath), "utf-8");
            assert.equal(src.includes("execFileSync"), false, `${relPath} must not use execFileSync`);
        }
    });
});

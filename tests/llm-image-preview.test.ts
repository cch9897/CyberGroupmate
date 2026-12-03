import assert from "node:assert/strict";
import { describe, it, afterEach } from "node:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import express from "express";

import {
    LLMImageCache,
    cacheLLMPreviewDataUri,
    clearLLMPreviewImageCache,
    getCachedLLMPreviewImage,
    parseDataImageUri,
} from "../src/core/llm-image-cache.js";
import { summarizeMessages, type ChatMessage } from "../src/core/llm.js";
import { EventBridge, LLMLogBuffer } from "../src/dashboard/event-bridge.js";
import { createApiRouter } from "../src/dashboard/api-routes.js";
import type { DashboardDeps } from "../src/dashboard/types.js";

// 1x1 valid PNG
const TINY_PNG_BYTES = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=",
    "base64",
);
const TINY_PNG_DATA_URI = `data:image/png;base64,${TINY_PNG_BYTES.toString("base64")}`;

function createMinimalDeps(overrides?: Partial<DashboardDeps>): DashboardDeps {
    const deps: Record<string, unknown> = {
        nc: { onPush: () => () => {} },
        subagentManager: { getAllSubagents: () => [], get: () => undefined },
        accumulator: { getSnapshot: () => ({ active: [], dequeued: [], blockedChatIds: [] }) },
        q5: { peek: () => [] },
        mainLoop: { isRunning: () => true, getTickCount: () => 1 },
        globalState: { getState: () => ({}), getMetaSessionHistory: () => [] },
        sandboxPool: { getActiveCount: () => 0 },
        memory: {
            getAllStickerDescriptions: () => [],
            searchStickersByEmoji: () => [],
        },
        tokenStats: { record: () => {}, getPricing: () => ({}) },
        adapters: new Map(),
        ...overrides,
    };
    return deps as unknown as DashboardDeps;
}

async function withExpressApp(router: express.Router, fn: (baseUrl: string) => Promise<void>): Promise<void> {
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

describe("LLMImageCache & Dashboard image previews", () => {
    afterEach(() => {
        clearLLMPreviewImageCache();
    });

    it("parses valid base64 data URIs and rejects omitted placeholders", () => {
        const parsed = parseDataImageUri(TINY_PNG_DATA_URI);
        assert.ok(parsed);
        assert.equal(parsed.mimeType, "image/png");
        assert.deepEqual(parsed.buffer, TINY_PNG_BYTES);

        assert.equal(parseDataImageUri("data:image/jpeg;base64,<omitted 42 KB>"), null);
        assert.equal(parseDataImageUri("data:image/jpeg;base64,[omitted]"), null);
        assert.equal(parseDataImageUri("https://example.com/pic.png"), null);
        assert.equal(parseDataImageUri("data:text/plain;base64,aGVsbG8="), null);
    });

    it("deduplicates identical images and enforces LRU limits by count and byte size", () => {
        const cache = new LLMImageCache({ maxEntries: 2, maxTotalBytes: 2048, maxSingleImageBytes: 1024 });

        const imgA = Buffer.alloc(600, 1);
        const imgB = Buffer.alloc(600, 2);
        const imgC = Buffer.alloc(600, 3);
        const oversized = Buffer.alloc(1500, 4);

        const refA1 = cache.putBuffer("image/png", imgA);
        const refA2 = cache.putBuffer("image/png", imgA);
        assert.ok(refA1 && refA2);
        assert.equal(refA1.id, refA2.id);
        assert.equal(cache.getStats().count, 1);
        assert.equal(cache.getStats().totalBytes, 600);

        const refB = cache.putBuffer("image/jpeg", imgB);
        assert.ok(refB);
        // Touch A so B becomes least-recently-used
        assert.ok(cache.get(refA1.id));

        const refC = cache.putBuffer("image/webp", imgC);
        assert.ok(refC);
        assert.equal(cache.getStats().count, 2);
        assert.equal(cache.get(refB.id), undefined, "least recently used image should be evicted");
        assert.ok(cache.get(refA1.id));
        assert.ok(cache.get(refC.id));

        assert.equal(cache.putBuffer("image/png", oversized), null, "oversized single image should not be cached");
    });

    it("summarizeMessages caches base64 previews while keeping imageUrls stripped", () => {
        const messages: ChatMessage[] = [
            {
                role: "user",
                content: "Look at these images",
                imageParts: [
                    { url: TINY_PNG_DATA_URI },
                    { url: "https://example.com/remote.png" },
                ],
            },
        ];

        const summaries = summarizeMessages(messages);
        assert.equal(summaries.length, 1);
        assert.equal(summaries[0].imageCount, 2);
        assert.deepEqual(summaries[0].imageUrls, [
            "data:image/png;base64,<omitted 1 KB>",
            "https://example.com/remote.png",
        ]);
        assert.ok(Array.isArray(summaries[0].imagePreviews));
        assert.equal(summaries[0].imagePreviews.length, 2);
        const preview0 = summaries[0].imagePreviews[0];
        assert.ok(preview0);
        assert.equal(preview0.mimeType, "image/png");
        assert.equal(preview0.sizeBytes, TINY_PNG_BYTES.length);
        assert.equal(summaries[0].imagePreviews[1], null);

        const cached = getCachedLLMPreviewImage(preview0.id);
        assert.ok(cached);
        assert.deepEqual(cached.buffer, TINY_PNG_BYTES);
    });

    it("LLMLogBuffer caches raw base64 data URIs when sanitizing direct addCall payloads", () => {
        const buf = new LLMLogBuffer(10);
        const largePayload = Buffer.alloc(1024, 0xab).toString("base64");
        buf.addCall({
            callId: "direct-1",
            caller: "test",
            model: "test-model",
            temperature: 0.2,
            maxTokens: 256,
            provider: "openai",
            timestamp: "2026-06-01T00:00:00.000Z",
            messageSummaries: [
                {
                    role: "user",
                    contentPreview: "direct image",
                    imageCount: 1,
                    imageUrls: [`data:image/jpeg;base64,${largePayload}`],
                },
            ],
        });

        const entry = buf.getByCallId("direct-1");
        assert.ok(entry);
        assert.deepEqual(entry.messageSummaries[0].imageUrls, ["data:image/jpeg;base64,[omitted]"]);
        const preview = entry.messageSummaries[0].imagePreviews?.[0];
        assert.ok(preview);
        assert.equal(preview.mimeType, "image/jpeg");
        assert.equal(preview.sizeBytes, 1024);
        assert.equal(getCachedLLMPreviewImage(preview.id)?.buffer.length, 1024);
    });

    it("GET /api/llm-logs/images/:imageId serves cached images without colliding with /:callId", async () => {
        const ref = cacheLLMPreviewDataUri(TINY_PNG_DATA_URI);
        assert.ok(ref);

        const svgRef = cacheLLMPreviewDataUri(
            `data:image/svg+xml;base64,${Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>").toString("base64")}`,
        );
        assert.ok(svgRef);

        const deps = createMinimalDeps();
        const bridge = new EventBridge(deps);
        try {
            const router = createApiRouter(deps, bridge);
            await withExpressApp(router, async (baseUrl) => {
                const res = await fetch(`${baseUrl}/api/llm-logs/images/${ref.id}`);
                assert.equal(res.status, 200);
                assert.equal(res.headers.get("content-type"), "image/png");
                assert.equal(res.headers.get("x-content-type-options"), "nosniff");
                assert.match(res.headers.get("cache-control") ?? "", /immutable/);
                const body = Buffer.from(await res.arrayBuffer());
                assert.deepEqual(body, TINY_PNG_BYTES);

                const svgRes = await fetch(`${baseUrl}/api/llm-logs/images/${svgRef.id}`);
                assert.equal(svgRes.status, 200);
                assert.equal(svgRes.headers.get("content-type"), "image/svg+xml");
                assert.match(svgRes.headers.get("content-security-policy") ?? "", /sandbox/);

                const missingRes = await fetch(`${baseUrl}/api/llm-logs/images/deadbeefdeadbeef`);
                assert.equal(missingRes.status, 404);
                const missingJson = await missingRes.json() as { error: string };
                assert.match(missingJson.error, /image preview not found/);
            });
        } finally {
            bridge.dispose();
        }
    });

    it("GET /api/stickers reports hasImage=false for stale paths and sniffs .bin PNG magic bytes", async () => {
        const dir = join(tmpdir(), `cgm-sticker-preview-test-${Date.now()}`);
        mkdirSync(dir, { recursive: true });
        const binPngPath = join(dir, "sticker.bin");
        writeFileSync(binPngPath, TINY_PNG_BYTES);
        const missingPath = join(dir, "deleted.webp");

        const pathMap = new Map<string, string>([
            ["sticker-bin-png", binPngPath],
            ["sticker-missing", missingPath],
        ]);

        const deps = createMinimalDeps({
            memory: {
                getAllStickerDescriptions: () => [
                    { uniqueFileId: "sticker-bin-png", description: "bin png", emoji: "😀", enabled: true },
                    { uniqueFileId: "sticker-missing", description: "missing", emoji: "😢", enabled: true },
                ],
                searchStickersByEmoji: () => [],
            } as unknown as DashboardDeps["memory"],
            mediaDownloader: {
                getExistingPath: (id: string) => pathMap.get(id) ?? null,
            } as unknown as DashboardDeps["mediaDownloader"],
        });

        const bridge = new EventBridge(deps);
        try {
            const router = createApiRouter(deps, bridge);
            await withExpressApp(router, async (baseUrl) => {
                const listRes = await fetch(`${baseUrl}/api/stickers`);
                assert.equal(listRes.status, 200);
                const items = await listRes.json() as Array<{ uniqueFileId: string; hasImage: boolean }>;
                assert.equal(items.find((i) => i.uniqueFileId === "sticker-bin-png")?.hasImage, true);
                assert.equal(items.find((i) => i.uniqueFileId === "sticker-missing")?.hasImage, false);

                const imgRes = await fetch(`${baseUrl}/api/stickers/sticker-bin-png/image`);
                assert.equal(imgRes.status, 200);
                assert.equal(imgRes.headers.get("content-type"), "image/png");
                const bytes = Buffer.from(await imgRes.arrayBuffer());
                assert.deepEqual(bytes, TINY_PNG_BYTES);
            });
        } finally {
            bridge.dispose();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

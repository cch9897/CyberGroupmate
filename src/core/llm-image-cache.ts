/**
 * llm-image-cache.ts — 有界 LRU LLM 图片预览缓存
 *
 * 将 summarizeMessages() 剥离下来的 base64 data URI 解码后按内容哈希去重缓存，
 * 避免在 LLMLogBuffer / WebSocket / 导出 JSON 中重复持有兆字节级 base64，
 * 同时让 Dashboard 网页可以通过 /api/llm-logs/images/:id 按需预览原图。
 */

import { createHash } from "node:crypto";

export interface LLMPreviewImageEntry {
    id: string;
    mimeType: string;
    buffer: Buffer;
    sizeBytes: number;
}

export interface LLMPreviewImageRef {
    id: string;
    mimeType: string;
    sizeBytes: number;
}

export interface LLMImageCacheOptions {
    maxEntries?: number;
    maxTotalBytes?: number;
    maxSingleImageBytes?: number;
}

const DEFAULT_MAX_ENTRIES = 200;
const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024; // 32 MiB
const DEFAULT_MAX_SINGLE_IMAGE_BYTES = 10 * 1024 * 1024; // 10 MiB

const DATA_IMAGE_URI_RE = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s;
const VALID_BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const VALID_IMAGE_ID_RE = /^[a-f0-9]{16,64}$/;

export function parseDataImageUri(url: string): { mimeType: string; buffer: Buffer } | null {
    if (!url || !url.startsWith("data:image/")) return null;
    const match = url.match(DATA_IMAGE_URI_RE);
    if (!match) return null;

    const mimeType = match[1].toLowerCase();
    const cleaned = match[2].replace(/\s+/g, "");
    // 拒绝 <omitted N KB> / [omitted] 等占位符以及非法 base64 串
    if (cleaned.length < 4 || !VALID_BASE64_RE.test(cleaned)) {
        return null;
    }

    const buffer = Buffer.from(cleaned, "base64");
    if (buffer.length === 0) return null;
    return { mimeType, buffer };
}

export class LLMImageCache {
    private readonly entries = new Map<string, LLMPreviewImageEntry>();
    private totalBytes = 0;
    private readonly maxEntries: number;
    private readonly maxTotalBytes: number;
    private readonly maxSingleImageBytes: number;

    constructor(options: LLMImageCacheOptions = {}) {
        this.maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
        this.maxTotalBytes = Math.max(1024, options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES);
        this.maxSingleImageBytes = Math.max(
            1024,
            Math.min(options.maxSingleImageBytes ?? DEFAULT_MAX_SINGLE_IMAGE_BYTES, this.maxTotalBytes),
        );
    }

    putBuffer(mimeType: string, buffer: Buffer): LLMPreviewImageRef | null {
        if (!mimeType || buffer.length === 0 || buffer.length > this.maxSingleImageBytes) {
            return null;
        }
        const normalizedMime = mimeType.toLowerCase();
        const id = createHash("sha256")
            .update(normalizedMime)
            .update("\0")
            .update(buffer)
            .digest("hex")
            .slice(0, 32);

        const existing = this.entries.get(id);
        if (existing) {
            // Refresh LRU recency
            this.entries.delete(id);
            this.entries.set(id, existing);
            return { id: existing.id, mimeType: existing.mimeType, sizeBytes: existing.sizeBytes };
        }

        while (
            this.entries.size > 0
            && (this.entries.size >= this.maxEntries || this.totalBytes + buffer.length > this.maxTotalBytes)
        ) {
            const oldestKey = this.entries.keys().next().value;
            if (oldestKey === undefined) break;
            const oldest = this.entries.get(oldestKey);
            this.entries.delete(oldestKey);
            if (oldest) {
                this.totalBytes = Math.max(0, this.totalBytes - oldest.sizeBytes);
            }
        }

        const entry: LLMPreviewImageEntry = {
            id,
            mimeType: normalizedMime,
            buffer,
            sizeBytes: buffer.length,
        };
        this.entries.set(id, entry);
        this.totalBytes += entry.sizeBytes;
        return { id: entry.id, mimeType: entry.mimeType, sizeBytes: entry.sizeBytes };
    }

    putDataUri(url: string): LLMPreviewImageRef | null {
        const parsed = parseDataImageUri(url);
        if (!parsed) return null;
        return this.putBuffer(parsed.mimeType, parsed.buffer);
    }

    get(id: string): LLMPreviewImageEntry | undefined {
        if (!VALID_IMAGE_ID_RE.test(id)) return undefined;
        const entry = this.entries.get(id);
        if (!entry) return undefined;
        // Refresh LRU recency
        this.entries.delete(id);
        this.entries.set(id, entry);
        return entry;
    }

    clear(): void {
        this.entries.clear();
        this.totalBytes = 0;
    }

    getStats(): { count: number; totalBytes: number; maxEntries: number; maxTotalBytes: number } {
        return {
            count: this.entries.size,
            totalBytes: this.totalBytes,
            maxEntries: this.maxEntries,
            maxTotalBytes: this.maxTotalBytes,
        };
    }
}

export const llmImageCache = new LLMImageCache();

export function cacheLLMPreviewDataUri(url: string): LLMPreviewImageRef | null {
    return llmImageCache.putDataUri(url);
}

export function getCachedLLMPreviewImage(id: string): LLMPreviewImageEntry | undefined {
    return llmImageCache.get(id);
}

export function clearLLMPreviewImageCache(): void {
    llmImageCache.clear();
}

export function getLLMPreviewImageCacheStats(): ReturnType<LLMImageCache["getStats"]> {
    return llmImageCache.getStats();
}

/**
 * sticker-detector-routing.test.ts — sticker_detector 组件路由解析、回退与 YAML 往返测试
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    clearConfigCache,
    loadConfig,
    resolveComponentTimeout,
    serializeConfigToYAML,
    type AppConfig,
} from "../src/core/config.js";
import { resolveStickerDetectorProfiles } from "../src/core/sticker-detector.js";

function makeTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
    return {
        llmProfiles: {
            main: {
                provider: "openai",
                apiKey: "test-key",
                baseUrl: "http://127.0.0.1:1/v1",
                model: "main-model",
                maxTokens: 1024,
                temperature: 0.7,
                vision: true,
            },
            visionModel: {
                provider: "openai",
                apiKey: "test-key",
                baseUrl: "http://127.0.0.1:1/v1",
                model: "vision-model",
                maxTokens: 1024,
                temperature: 0.3,
                vision: true,
            },
            cheapSticker: {
                provider: "openai",
                apiKey: "test-key",
                baseUrl: "http://127.0.0.1:1/v1",
                model: "cheap-sticker-model",
                maxTokens: 512,
                temperature: 0.2,
                vision: true,
            },
        },
        llmRouting: {
            session: "main",
            vision: "visionModel",
            sticker_detector: "cheapSticker",
            timeouts: {
                vision: 30_000,
                sticker_detector: 15_000,
            },
        },
        persona: { name: "测试", description: "测试角色" },
        notification: { mentionKeywords: ["测试"] },
        reflection: {
            intervalMinutes: 60,
            silenceMinutes: 15,
            minNewMessages: 20,
            maxRecentMessages: 50,
            personCooldownMinutes: 120,
            maxPersonsPerRun: 5,
        },
        storage: {
            dbPath: "./data/test.db",
            dataDir: "./data",
        },
        embedding: {
            enabled: false,
            provider: "openai",
            baseUrl: "https://example.invalid/v1",
            apiKey: "test-key",
            model: "text-embedding-3-small",
            dimensions: 1536,
            similarityMetric: "cosine",
        },
        ...overrides,
    };
}

describe("sticker_detector routing", () => {
    it("resolves dedicated sticker_detector profile when configured", () => {
        const cfg = makeTestConfig();
        const profiles = resolveStickerDetectorProfiles(cfg);
        assert.deepEqual(profiles.map(p => p.model), ["cheap-sticker-model"]);
    });

    it("falls back to vision when sticker_detector is not configured", () => {
        const cfg = makeTestConfig({
            llmRouting: {
                session: "main",
                vision: "visionModel",
            },
        });
        const profiles = resolveStickerDetectorProfiles(cfg);
        assert.deepEqual(profiles.map(p => p.model), ["vision-model"]);
    });

    it("falls back to session when neither sticker_detector nor vision is configured", () => {
        const cfg = makeTestConfig({
            llmRouting: {
                session: "main",
            },
        });
        const profiles = resolveStickerDetectorProfiles(cfg);
        assert.deepEqual(profiles.map(p => p.model), ["main-model"]);
    });

    it("supports fallback chain array for sticker_detector", () => {
        const cfg = makeTestConfig({
            llmRouting: {
                session: "main",
                vision: "visionModel",
                sticker_detector: ["cheapSticker", "visionModel"],
            },
        });
        const profiles = resolveStickerDetectorProfiles(cfg);
        assert.deepEqual(profiles.map(p => p.model), ["cheap-sticker-model", "vision-model"]);
    });

    it("resolves sticker_detector timeout and falls back to vision timeout", () => {
        const withDirect = makeTestConfig();
        assert.equal(resolveComponentTimeout("sticker_detector", withDirect), 15_000);

        const fallbackToVision = makeTestConfig({
            llmRouting: {
                session: "main",
                vision: "visionModel",
                timeouts: { vision: 25_000 },
            },
        });
        assert.equal(resolveComponentTimeout("sticker_detector", fallbackToVision), 25_000);
    });

    it("serializes and re-parses sticker_detector routing and timeout via YAML", () => {
        const dir = mkdtempSync(join(tmpdir(), "cgm-sticker-routing-"));
        const cfgPath = join(dir, "config.yaml");
        try {
            const input = makeTestConfig({
                llmRouting: {
                    session: "main",
                    vision: "visionModel",
                    sticker_detector: ["cheapSticker", "visionModel"],
                    timeouts: {
                        vision: 30_000,
                        sticker_detector: 12_000,
                    },
                },
            });
            const yaml = serializeConfigToYAML(input);
            writeFileSync(cfgPath, yaml, "utf-8");
            clearConfigCache();
            const parsed = loadConfig(cfgPath, true);

            assert.deepEqual(parsed.llmRouting.sticker_detector, ["cheapSticker", "visionModel"]);
            assert.equal(parsed.llmRouting.timeouts?.sticker_detector, 12_000);
        } finally {
            clearConfigCache();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

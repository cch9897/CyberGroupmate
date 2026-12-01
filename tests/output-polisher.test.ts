/**
 * output-polisher.test.ts — 最终输出文字润色模型与配置往返测试
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    shouldSkipPolish,
    polishOutboundText,
    polishOutboundAdapterArgs,
} from "../src/core/output-polisher.js";
import {
    clearConfigCache,
    loadConfig,
    serializeConfigToYAML,
    type AppConfig,
} from "../src/core/config.js";
import type { CapabilityRegistryEnv } from "../src/sandbox/capability-registry.js";
import { createOneBotClientProxy } from "../src/sandbox/modules/onebot/index.js";
import { createTelegramClientProxy } from "../src/sandbox/modules/telegram/index.js";

function makeTestConfig(overrides: Partial<AppConfig> = {}): AppConfig {
    return {
        llmProfiles: {
            main: {
                provider: "openai",
                baseUrl: "https://example.invalid/v1",
                apiKey: "test-key",
                model: "heavy-model",
                temperature: 0.7,
                maxTokens: 4096,
            },
            fastPolish: {
                provider: "openai",
                baseUrl: "https://example.invalid/v1",
                apiKey: "test-key",
                model: "fast-polish-model",
                temperature: 0.6,
                maxTokens: 1024,
            },
        },
        llmRouting: {
            meta: "main",
            session: "main",
            polisher: "fastPolish",
            timeouts: { polisher: 4_000 },
        },
        persona: {
            name: "小青",
            description: "直爽爱吐槽的普通大学生群友",
        },
        notification: {
            mentionKeywords: ["小青"],
        },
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
        subagent: {
            bannedWords: ["确实", "笑死"],
        },
        outputPolisher: {
            enabled: true,
            minChars: 4,
            skipCodeBlocks: true,
            contextMessages: 6,
            disableThinking: true,
            customPrompt: "尽量像微信聊天一样短句回复",
        },
        ...overrides,
    };
}

describe("shouldSkipPolish", () => {
    it("skips when disabled, omitted, or empty (explicit opt-in toggle)", () => {
        assert.equal(shouldSkipPolish("这是一段正常回复", { enabled: false }), "disabled");
        assert.equal(shouldSkipPolish("这是一段正常回复", undefined), "disabled");
        assert.equal(shouldSkipPolish("   ", { enabled: true }), "empty");
    });

    it("skips short texts below minChars", () => {
        assert.equal(shouldSkipPolish("好的", { enabled: true, minChars: 4 }), "too_short");
        assert.equal(shouldSkipPolish("好滴呀呀", { enabled: true, minChars: 4 }), null);
    });

    it("skips emergency block messages, pure URLs, fenced code blocks, and JSON payloads", () => {
        assert.equal(
            shouldSkipPolish("系统已暂停", { enabled: true }, "系统已暂停"),
            "emergency_message",
        );
        assert.equal(
            shouldSkipPolish("https://example.com/a/b?c=1", { enabled: true }),
            "pure_url",
        );
        assert.equal(
            shouldSkipPolish("```ts\nconsole.log(1)\n```", { enabled: true, skipCodeBlocks: true }),
            "code_block",
        );
        assert.equal(
            shouldSkipPolish('{"ok":true,"count":3}', { enabled: true, skipCodeBlocks: true }),
            "json_payload",
        );
        assert.equal(
            shouldSkipPolish("这是一句需要去AI味的完整回复。", { enabled: true }),
            null,
        );
    });
});

describe("polishOutboundText", () => {
    it("skips without calling LLM when outputPolisher.enabled is false even if llm_routing.polisher is set", async () => {
        let called = false;
        const cfg = makeTestConfig({
            outputPolisher: { enabled: false },
        });
        const res = await polishOutboundText(
            { text: "综上所述，我认为这个方案非常好。", chatId: "onebot:1001", platform: "onebot" },
            {
                getConfig: () => cfg,
                llmCaller: async () => {
                    called = true;
                    return { content: "不应被调用" };
                },
            },
        );
        assert.equal(called, false);
        assert.equal(res.polished, false);
        assert.equal(res.skippedReason, "disabled");
        assert.equal(res.text, "综上所述，我认为这个方案非常好。");
    });

    it("skips when llm_routing.polisher is not explicitly configured", async () => {
        let called = false;
        const cfg = makeTestConfig({
            llmRouting: { meta: "main", session: "main" },
        });
        const res = await polishOutboundText(
            { text: "综上所述，我认为这个方案非常好。", chatId: "onebot:1001", platform: "onebot" },
            {
                getConfig: () => cfg,
                llmCaller: async () => {
                    called = true;
                    return { content: "不应被调用" };
                },
            },
        );
        assert.equal(called, false);
        assert.equal(res.polished, false);
        assert.equal(res.skippedReason, "no_profile");
        assert.equal(res.text, "综上所述，我认为这个方案非常好。");
    });

    it("calls configured polisher profile with thinkingLevel=none, context, persona, banned words and strips accidental quotes", async () => {
        const cfg = makeTestConfig();
        let capturedMessages: Array<{ role: string; content: unknown }> = [];
        let capturedModels: string[] = [];
        let capturedOptions: Record<string, unknown> | undefined;

        const res = await polishOutboundText(
            { text: "综上所述，确实很不错，希望这能帮到你！", chatId: "onebot:group1", platform: "onebot" },
            {
                getConfig: () => cfg,
                memory: {
                    getRecentMessages: () => [
                        { displayName: "阿明", userId: "u2", text: "这方案行不行" } as any,
                        { displayName: "小红", userId: "u1", text: "刚测完" } as any,
                    ],
                },
                llmCaller: async (messages, configs, options) => {
                    capturedMessages = messages as Array<{ role: string; content: unknown }>;
                    capturedModels = configs.map((c) => c.model);
                    capturedOptions = options as Record<string, unknown>;
                    return { content: "「还行，看着挺靠谱的」" };
                },
            },
        );

        assert.equal(res.polished, true);
        assert.equal(res.text, "还行，看着挺靠谱的");
        assert.deepEqual(capturedModels, ["fast-polish-model"]);
        assert.equal(capturedOptions?.thinkingLevel, "none");
        assert.equal(capturedOptions?.maxTokens, 1024);
        assert.equal(capturedOptions?.timeoutMs, 4_000);
        assert.equal(capturedOptions?.maxRetries, 1);

        const sys = String(capturedMessages[0]?.content ?? "");
        const usr = String(capturedMessages[1]?.content ?? "");
        assert.ok(sys.includes("小青"));
        assert.ok(sys.includes("确实"));
        assert.ok(sys.includes("微信聊天一样短句回复"));
        assert.ok(usr.includes("小红: 刚测完"));
        assert.ok(usr.includes("阿明: 这方案行不行"));
    });

    it("fails open to original text on error, empty response, or bloated output", async () => {
        const cfg = makeTestConfig();
        const draft = "我觉得明天下午三点开会比较合适。";

        const errRes = await polishOutboundText(
            { text: draft, chatId: "onebot:1" },
            {
                getConfig: () => cfg,
                llmCaller: async () => {
                    throw new Error("timeout");
                },
            },
        );
        assert.equal(errRes.polished, false);
        assert.equal(errRes.skippedReason, "error");
        assert.equal(errRes.text, draft);

        const emptyRes = await polishOutboundText(
            { text: draft, chatId: "onebot:1" },
            {
                getConfig: () => cfg,
                llmCaller: async () => ({ content: "   " }),
            },
        );
        assert.equal(emptyRes.polished, false);
        assert.equal(emptyRes.skippedReason, "invalid_output");
        assert.equal(emptyRes.text, draft);

        const bloatedRes = await polishOutboundText(
            { text: draft, chatId: "onebot:1" },
            {
                getConfig: () => cfg,
                llmCaller: async () => ({ content: "太长了".repeat(150) }),
            },
        );
        assert.equal(bloatedRes.polished, false);
        assert.equal(bloatedRes.skippedReason, "invalid_output");
        assert.equal(bloatedRes.text, draft);
    });
});

describe("polishOutboundAdapterArgs", () => {
    const cfg = makeTestConfig();
    const deps = {
        chatId: "onebot:12345",
        getConfig: () => cfg,
        llmCaller: async () => ({ content: "行啊，这就去弄" }),
    };

    it("rewrites OneBot sendText, sendAt, and single-text-segment sendMessage without mutating input args", async () => {
        const origArgs = ["12345", "好的，我明白了，我现在就去处理。"];
        const res1 = await polishOutboundAdapterArgs("onebot", "onebot.sendText", origArgs, deps);
        assert.equal(res1.changed, true);
        assert.equal(res1.polishedText, "行啊，这就去弄");
        assert.equal(res1.args[1], "行啊，这就去弄");
        assert.equal(origArgs[1], "好的，我明白了，我现在就去处理。");

        const resAt = await polishOutboundAdapterArgs("onebot", "onebot.sendAt", ["12345", "99", "好的，我这就处理。"], deps);
        assert.equal(resAt.changed, true);
        assert.equal(resAt.args[2], "行啊，这就去弄");

        const segArgs = [
            "12345",
            [
                { type: "reply", data: { id: "88" } },
                { type: "text", data: { text: "好的，我明白了，我马上去办。" } },
            ],
        ];
        const resSeg = await polishOutboundAdapterArgs("onebot", "onebot.sendMessage", segArgs, deps);
        assert.equal(resSeg.changed, true);
        assert.equal((resSeg.args[1] as Array<{ data: { text?: string } }>)[1].data.text, "行啊，这就去弄");
    });

    it("rewrites Telegram, Discord, and Feishu outbound text calls", async () => {
        const tgStr = await polishOutboundAdapterArgs("telegram", "telegram.sendText", ["100", "好的，没问题，我可以帮忙。"], deps);
        assert.equal(tgStr.changed, true);
        assert.equal(tgStr.args[1], "行啊，这就去弄");

        const tgObj = await polishOutboundAdapterArgs("telegram", "telegram.sendText", ["100", { text: "好的，没问题，我可以帮忙。", parse_mode: "HTML" }], deps);
        assert.equal(tgObj.changed, true);
        assert.deepEqual(tgObj.args[1], { text: "行啊，这就去弄", parse_mode: "HTML" });

        const dcObj = await polishOutboundAdapterArgs("discord", "discord.send", ["ch1", { content: "好的，没问题，我可以帮忙。" }], deps);
        assert.equal(dcObj.changed, true);
        assert.deepEqual(dcObj.args[1], { content: "行啊，这就去弄" });

        const fsRes = await polishOutboundAdapterArgs("feishu", "feishu.sendText", ["oc_1", "好的，没问题，我可以帮忙。"], deps);
        assert.equal(fsRes.changed, true);
        assert.equal(fsRes.args[1], "行啊，这就去弄");
    });
});

describe("Platform proxies record polishedText from host ACK", () => {
    it("records polishedText in emitted agent_message_sent for OneBot and Telegram", async () => {
        const emitted: Array<Record<string, unknown>> = [];
        const makeEnv = (): CapabilityRegistryEnv => ({
            ctx: {},
            callHost: async () => ({ messageId: "m-1", polishedText: "润色后的自然口语" }),
            notifyHost: (event) => emitted.push(event),
            emitOutput: () => {},
            requestInput: async () => "",
            printToHost: () => {},
            spawnTask: () => {},
            killTask: () => {},
            listTasks: () => [],
        });

        const onebot = createOneBotClientProxy(makeEnv(), new Map(), true, []);
        await onebot.sendText("1001", "非常感谢您的提问，很高兴为您解答");

        const tg = createTelegramClientProxy(makeEnv(), new Map(), true, []);
        await tg.sendText("2002", "非常感谢您的提问，很高兴为您解答");

        const sentEvents = emitted.filter((e) => e.type === "system.agent_message_sent");
        assert.equal(sentEvents.length, 2);
        assert.equal(sentEvents[0].text, "润色后的自然口语");
        assert.equal(sentEvents[1].text, "润色后的自然口语");
    });
});

describe("Config YAML round-trip for new fields", () => {
    it("serializes and re-parses polisher routing, output_polisher, direct_fast_path, and grounding.timeout_ms/enabled", () => {
        const dir = mkdtempSync(join(tmpdir(), "cgm-cfg-test-"));
        const cfgPath = join(dir, "config.yaml");
        try {
            const input = makeTestConfig({
                subagent: {
                    bannedWords: ["确实"],
                    directFastPath: false,
                    directFastPathDebounceMs: 650,
                },
                grounding: {
                    provider: "google",
                    apiKey: "k",
                    enabled: false,
                    timeoutMs: 6500,
                },
            });
            const yaml = serializeConfigToYAML(input);
            writeFileSync(cfgPath, yaml, "utf-8");
            clearConfigCache();
            const parsed = loadConfig(cfgPath, true);

            assert.equal(parsed.llmRouting.polisher, "fastPolish");
            assert.equal(parsed.llmRouting.timeouts?.polisher, 4_000);
            assert.equal(parsed.outputPolisher?.enabled, true);
            assert.equal(parsed.outputPolisher?.minChars, 4);
            assert.equal(parsed.outputPolisher?.skipCodeBlocks, true);
            assert.equal(parsed.outputPolisher?.contextMessages, 6);
            assert.equal(parsed.outputPolisher?.disableThinking, true);
            assert.equal(parsed.outputPolisher?.customPrompt, "尽量像微信聊天一样短句回复");
            assert.equal(parsed.subagent?.directFastPath, false);
            assert.equal(parsed.subagent?.directFastPathDebounceMs, 650);
            assert.equal(parsed.grounding?.enabled, false);
            assert.equal(parsed.grounding?.timeoutMs, 6500);
        } finally {
            clearConfigCache();
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

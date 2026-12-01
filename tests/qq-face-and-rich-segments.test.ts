import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { formatQqFace, formatQqReaction, qqFaceLabel, qqFaceName } from "../src/core/qq-face.js";
import {
    extractFirstReplyId,
    formatOneBotJsonCard,
    formatOneBotRichSegment,
    formatOneBotXmlCard,
    summarizeOneBotMessage,
} from "../src/adapter/onebot-message-utils.js";
import { enrichMessages, normalizeMessageMediaFields } from "../src/core/message-enricher.js";
import { createOneBotClientProxy } from "../src/sandbox/modules/onebot/index.js";
import type { CapabilityRegistryEnv } from "../src/sandbox/capability-registry.js";

describe("QQ face & reaction semantics", () => {
    it("maps QQ SysFace IDs and Unicode emoji decimal codepoints", () => {
        assert.equal(qqFaceLabel(14), "微笑");
        assert.equal(qqFaceLabel("277"), "汪汪");
        assert.equal(qqFaceLabel("128077"), "👍");
        assert.equal(qqFaceName("999999"), "999999");
        assert.equal(formatQqFace("277"), "[🎭 QQ表情:汪汪]");
        assert.equal(formatQqFace("999", "/斜眼笑"), "[🎭 QQ表情:斜眼笑]");
        assert.equal(formatQqReaction("added", "128077", 2), "[👍 表态] 给消息贴了「👍」 (×2)");
        assert.equal(formatQqReaction("removed", "76"), "[👍 表态] 取消了「赞」");
    });

    it("does not trigger vision download errors or duplicate sticker tags for inline face segments", async () => {
        const mediaFields = normalizeMessageMediaFields({
            type: "sticker",
            fileId: "face:14",
            uniqueFileId: "face:14",
            emoji: "微笑",
        });
        let downloadCalled = false;
        const enriched = await enrichMessages([{
            id: "1001",
            sender: "Alice",
            userId: "onebot:777",
            text: "收到啦[🎭 QQ表情:微笑]",
            timestamp: "2026-05-03T12:00:00.000Z",
            chatId: "onebot:group:42",
            ...mediaFields,
        }], {
            llmConfig: {
                provider: "openai",
                model: "test",
                vision: true,
                baseUrl: "https://llm.example.invalid/v1",
                apiKey: "test",
                temperature: 0,
                maxTokens: 100,
            },
            visionConfig: {
                stickerMode: "vision_cache",
            },
            enableOgPreview: false,
            downloadFn: async () => {
                downloadCalled = true;
                throw new Error("should not download built-in QQ face");
            },
        });

        assert.equal(downloadCalled, false);
        assert.match(enriched.formattedText, /收到啦\[🎭 QQ表情:微笑\]$/m);
        assert.doesNotMatch(enriched.formattedText, /贴纸/);
    });
});

describe("OneBot rich message segment formatting", () => {
    it("extracts reply IDs from id/message_id/seq and ignores blank strings", () => {
        assert.equal(extractFirstReplyId([{ type: "reply", data: { id: "  " } }], "888"), "888");
        assert.equal(extractFirstReplyId([{ type: "reply", data: { message_id: 12345 } }]), "12345");
        assert.equal(extractFirstReplyId([{ type: "reply", data: { seq: "67890" } }]), "67890");
    });

    it("formats com.tencent.multimsg, news cards, XML cards, markdown, share, and location", () => {
        const multimsg = formatOneBotJsonCard(JSON.stringify({
            app: "com.tencent.multimsg",
            prompt: "[聊天记录]",
            meta: {
                detail: {
                    news: [
                        { text: "张三: 今天发版吗" },
                        { text: "李四: 晚上八点" },
                    ],
                    summary: "查看2条转发消息",
                },
            },
        }));
        assert.match(multimsg, /\[聊天记录\]/);
        assert.match(multimsg, /- 张三: 今天发版吗/);
        assert.match(multimsg, /- 李四: 晚上八点/);

        const xml = formatOneBotXmlCard(
            `<msg serviceID="1" brief="[分享] 知乎回答" url="https://www.zhihu.com/question/1"><item><title>为什么猫咪喜欢纸箱？</title><summary>一篇正经科普</summary></item></msg>`,
        );
        assert.equal(xml, "[卡片分享: 为什么猫咪喜欢纸箱？ | 一篇正经科普 | https://www.zhihu.com/question/1]");

        assert.equal(
            formatOneBotRichSegment({ type: "markdown", data: { content: JSON.stringify({ content: "## 标题\n正文" }) } }),
            "## 标题\n正文",
        );
        assert.equal(
            formatOneBotRichSegment({ type: "share", data: { title: "GitHub", url: "https://github.com" } }),
            "[链接分享: GitHub | https://github.com]",
        );
        assert.equal(
            formatOneBotRichSegment({ type: "location", data: { title: "五道口", lat: 39.99, lon: 116.33 } }),
            "[位置: 五道口 (39.99,116.33)]",
        );
        assert.match(
            summarizeOneBotMessage([{ type: "dice", data: { result: 6 } }]),
            /\[🎲 骰子:6\]/,
        );
    });

    it("includes senderUserId, replyToMessageId, and mediaInfo on outgoing sandbox media events", async () => {
        const notifications: Array<Record<string, unknown>> = [];
        const env: CapabilityRegistryEnv = {
            ctx: {},
            emitOutput: () => {},
            notifyHost: (event) => notifications.push(event),
            requestInput: async () => "",
            printToHost: () => {},
            spawnTask: () => {},
            killTask: () => {},
            listTasks: () => [],
            callHost: async (method) => method === "onebot.sendSticker"
                ? {
                    message_id: 555,
                    senderUserId: "onebot:123456789",
                    replyToMessageId: "444",
                }
                : {
                    message_id: 556,
                    senderUserId: "onebot:123456789",
                },
        };

        const client = createOneBotClientProxy(env, new Map(), false) as {
            sendSticker(chatId: string, sticker: string, opts?: { replyTo?: number }): Promise<unknown>;
            send_group_msg(params: Record<string, unknown>): Promise<unknown>;
        };

        await client.sendSticker("onebot:group:42", "ABC12345", { replyTo: 444 });
        await client.send_group_msg({
            group_id: 42,
            message: [
                { type: "reply", data: { id: "777" } },
                { type: "text", data: { text: "原生回复" } },
            ],
        });

        assert.equal(notifications.length, 2);
        assert.equal(notifications[0].senderUserId, "onebot:123456789");
        assert.equal(notifications[0].replyToMessageId, "444");
        assert.deepEqual(notifications[0].mediaInfo, {
            type: "sticker",
            fileId: "ABC12345",
            uniqueFileId: "ABC12345",
        });

        assert.equal(notifications[1].senderUserId, "onebot:123456789");
        assert.equal(notifications[1].replyToMessageId, "777");
    });
});

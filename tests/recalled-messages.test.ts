import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, describe, it } from "node:test";

import { AttentionAccumulator } from "../src/accumulator/attention-accumulator.js";
import { DiscordAdapter } from "../src/adapter/discord-adapter.js";
import { FeishuAdapter, type FeishuApi, type FeishuConnection, type FeishuConnectionCallbacks, type FeishuEventHandlers } from "../src/adapter/feishu-adapter.js";
import { OneBotAdapter } from "../src/adapter/onebot-adapter.js";
import type { PlatformAdapter } from "../src/adapter/platform-adapter.js";
import { TelegramAdapter } from "../src/adapter/telegram-adapter.js";
import { clearConfigCache, loadConfig, type AppConfig } from "../src/core/config.js";
import { normalizeMessageRecalledEvent } from "../src/event/nc-event.js";
import { NotificationCenter, type NotificationEvent } from "../src/event/notification-center.js";
import { buildMessageSnapshot, getRecentMessagesUntil } from "../src/memory-v2/message-snapshot.js";
import { TopicRegistry } from "../src/pipeline/topic-registry.js";
import { RecordingPipeline } from "../src/pipeline/recording-pipeline.js";
import { createSandboxHostCallHandler, type CreateSandboxHostCallHandlerDeps } from "../src/sandbox/host-call-handler.js";
import { registerPendingMessageSignal, SendInterruptedError } from "../src/sandbox/send-interrupt.js";
import { CallbackQueue } from "../src/subagent/callback-queue.js";
import { CodeActExecutor } from "../src/subagent/code-act-executor.js";
import { DirectAddressFastPath } from "../src/subagent/direct-address-fast-path.js";
import { GroupSubagent } from "../src/subagent/group-subagent.js";
import { Observer } from "../src/subagent/observer.js";
import { PostTaskWindowManager } from "../src/subagent/post-task-window.js";
import type { CodeActReplyTask, SubagentCallback } from "../src/subagent/types.js";
import { cleanupTestMemory, createTestMemory } from "./helpers/test-db.js";

const missingConfigPath = () => new URL("./recalled-messages.missing.yaml", import.meta.url).pathname;

function makeTestAppConfig(): AppConfig {
    return loadConfig(missingConfigPath(), true);
}

afterEach(() => {
    clearConfigCache();
});

describe("normalizeMessageRecalledEvent", () => {
    it("normalizes nc.message_recalled and feishu.message_recalled_v1 events", () => {
        const ncEvt = normalizeMessageRecalledEvent({
            type: "nc.message_recalled",
            scene: "onebot",
            chatId: "onebot:group:42",
            messageIds: ["9001", "9001", " 9002 "],
            operatorId: "onebot:888",
            timestamp: "2026-06-01T00:00:00.000Z",
        });
        assert.deepEqual(ncEvt, {
            type: "message_recalled",
            scene: "onebot",
            chatId: "onebot:group:42",
            messageIds: ["9001", "9002"],
            operatorId: "onebot:888",
            timestamp: "2026-06-01T00:00:00.000Z",
        });

        const feishuEvt = normalizeMessageRecalledEvent({
            type: "feishu.message_recalled_v1",
            chatId: "oc_chat_abc",
            payload: {
                message_id: "feishu:om_recalled_1",
                operatorId: "feishu:ou_user",
                recall_time: "1767225600000",
            },
        });
        assert.deepEqual(feishuEvt, {
            type: "message_recalled",
            scene: "feishu",
            chatId: "feishu:oc_chat_abc",
            messageIds: ["om_recalled_1"],
            operatorId: "feishu:ou_user",
            timestamp: new Date(1767225600000).toISOString(),
        });

        assert.equal(
            normalizeMessageRecalledEvent({
                type: "nc.message",
                scene: "onebot",
                chatId: "onebot:group:42",
                messageId: "9001",
                text: "normal",
            }),
            null,
        );
    });
});

describe("Platform Adapter Recall Notifications", () => {
    it("OneBotAdapter emits nc.message_recalled (not nc.message) and evicts recalled message cache", async () => {
        const nc = new NotificationCenter();
        const events: NotificationEvent[] = [];
        nc.onPush((e) => events.push(e));
        const adapter = new OneBotAdapter({ wsUrl: "ws://127.0.0.1:6700/onebot", selfId: "123456789" }, nc);

        // @ts-expect-error - fake connected ws
        adapter.ws = { readyState: 1 };
        // @ts-expect-error - override private method
        adapter.callAction = async (action: string, params: Record<string, unknown>) => {
            if (action === "get_group_info") return { group_id: params.group_id, group_name: "TestGroup" };
            if (action === "get_group_member_info") return { user_id: params.user_id, card: "Alice", nickname: "Alice" };
            if (action === "get_msg") {
                return {
                    message_id: params.message_id,
                    group_id: 42,
                    sender: { user_id: 777, nickname: "Alice" },
                    message: "secret message that was recalled",
                };
            }
            if (action === "get_group_msg_history") {
                return {
                    messages: [
                        { message_id: 5001, group_id: 42, time: 100, sender: { user_id: 777 }, message: "recalled text" },
                        { message_id: 5002, group_id: 42, time: 101, sender: { user_id: 777 }, message: "live text" },
                    ],
                };
            }
            throw new Error(`unexpected action: ${action}`);
        };

        // 1) Incoming message populates cache
        // @ts-expect-error - invoke private ws handler
        adapter.handleWsMessage(JSON.stringify({
            post_type: "message",
            self_id: "123456789",
            message_type: "group",
            group_id: 42,
            user_id: 777,
            message_id: 5001,
            message: [{ type: "text", data: { text: "oops wrong group" } }],
            sender: { user_id: 777, nickname: "Alice" },
            time: 1770000100,
        }));
        await new Promise((r) => setTimeout(r, 10));
        assert.equal(events.length, 1);
        assert.equal(events[0].type, "nc.message");

        // 2) Recall notice must emit nc.message_recalled and NEVER nc.message
        // @ts-expect-error - invoke private ws handler
        adapter.handleWsMessage(JSON.stringify({
            post_type: "notice",
            notice_type: "group_recall",
            self_id: "123456789",
            group_id: 42,
            user_id: 777,
            operator_id: 777,
            message_id: 5001,
            time: 1770000105,
        }));
        // Friend recall as well
        // @ts-expect-error - invoke private ws handler
        adapter.handleWsMessage(JSON.stringify({
            post_type: "notice",
            notice_type: "friend_recall",
            self_id: "123456789",
            user_id: 888,
            message_id: 6001,
            time: 1770000106,
        }));
        await new Promise((r) => setTimeout(r, 10));

        assert.equal(events.filter((e) => e.type === "nc.message").length, 1, "must not synthesize nc.message on recall");
        const recallEvents = events.filter((e) => e.type === "nc.message_recalled");
        assert.equal(recallEvents.length, 2);
        const norm0 = normalizeMessageRecalledEvent(recallEvents[0]);
        assert.ok(norm0);
        assert.equal(norm0.scene, "onebot");
        assert.equal(norm0.chatId, "onebot:group:42");
        assert.deepEqual(norm0.messageIds, ["5001"]);
        assert.equal(norm0.operatorId, "onebot:777");

        const norm1 = normalizeMessageRecalledEvent(recallEvents[1]);
        assert.ok(norm1);
        assert.equal(norm1.scene, "onebot");
        assert.equal(norm1.chatId, "onebot:private:888");
        assert.deepEqual(norm1.messageIds, ["6001"]);
        assert.equal(norm1.operatorId, "onebot:888");

        // 3) getMessage rejects recalled message even if NapCat get_msg still has it cached
        await assert.rejects(
            adapter.handleCall("onebot.getMessage", ["5001"]),
            /已被发送者撤回/,
        );

        // 4) getHistory filters out recalled message
        const history = await adapter.handleCall("onebot.getHistory", ["onebot:group:42", 10]) as Array<Record<string, unknown>>;
        assert.deepEqual(history.map((m) => m.message_id), [5002]);

        // 5) Subsequent message replying to recalled 5001 must NOT re-populate replyToText via get_msg
        // @ts-expect-error - invoke private ws handler
        adapter.handleWsMessage(JSON.stringify({
            post_type: "message",
            self_id: "123456789",
            message_type: "group",
            group_id: 42,
            user_id: 777,
            message_id: 5003,
            message: [
                { type: "reply", data: { id: "5001" } },
                { type: "text", data: { text: "nevermind" } },
            ],
            sender: { user_id: 777, nickname: "Alice" },
            time: 1770000110,
        }));
        await new Promise((r) => setTimeout(r, 10));
        const replyEvt = events.find((e) => e.type === "nc.message" && e.messageId === "5003");
        assert.ok(replyEvt);
        assert.equal(replyEvt.replyToText, undefined);

        nc.dispose();
    });

    it("TelegramAdapter emits nc.message_recalled for both supergroup and private/basic-group delete events", async () => {
        const nc = new NotificationCenter();
        const events: NotificationEvent[] = [];
        nc.onPush((e) => events.push(e));

        let deleteHandler: ((upd: { channelId: number | null; messageIds: number[] }) => void) | null = null;
        const fakeClient = {
            async start() {
                return { id: 42, displayName: "BotUser", isBot: true };
            },
            onNewMessage: { add() {}, remove() {} },
            onDeleteMessage: {
                add(fn: (upd: { channelId: number | null; messageIds: number[] }) => void) {
                    deleteHandler = fn;
                },
                remove(fn: unknown) {
                    if (deleteHandler === fn) deleteHandler = null;
                },
            },
            async destroy() {},
        };

        const adapter = new TelegramAdapter(
            { mode: "bot", botToken: "tok", apiId: "1", apiHash: "h", phone: "" },
            nc,
            async () => "unused",
            () => {},
            async () => fakeClient as any,
        );

        await adapter.start();
        assert.ok(deleteHandler, "onDeleteMessage listener should be registered");

        deleteHandler!({ channelId: -100123456, messageIds: [101, 102] });
        deleteHandler!({ channelId: null, messageIds: [205] });

        assert.equal(events.length, 2);
        const tg0 = normalizeMessageRecalledEvent(events[0]);
        assert.ok(tg0);
        assert.equal(tg0.scene, "telegram");
        assert.equal(tg0.chatId, "telegram:-100123456");
        assert.deepEqual(tg0.messageIds, ["101", "102"]);

        const tg1 = normalizeMessageRecalledEvent(events[1]);
        assert.ok(tg1);
        assert.equal(tg1.scene, "telegram");
        assert.equal(tg1.chatId, undefined);
        assert.deepEqual(tg1.messageIds, ["205"]);

        await adapter.stop();
        assert.equal(deleteHandler, null, "onDeleteMessage listener should be removed on stop");
        nc.dispose();
    });

    it("DiscordAdapter emits nc.message_recalled on messageDelete and messageDeleteBulk", async () => {
        const nc = new NotificationCenter();
        const events: NotificationEvent[] = [];
        nc.onPush((e) => events.push(e));

        class FakeDiscordClient extends EventEmitter {
            readonly user = { id: "bot-999", username: "bot" };
            readonly guilds = { cache: { size: 1 } };
            async login() {
                queueMicrotask(() => this.emit("ready"));
                return "ok";
            }
            async destroy() {}
        }

        const client = new FakeDiscordClient();
        const adapter = new DiscordAdapter({ botToken: "token" }, nc, undefined, async () => client as any);
        await adapter.start();

        // Single delete from user
        client.emit("messageDelete", {
            id: "msg-del-1",
            channelId: "chan-100",
            author: { id: "user-1" },
            channel: { id: "chan-100", isDMBased: () => false },
        });
        // Bot's own message delete should be ignored
        client.emit("messageDelete", {
            id: "msg-bot-1",
            channelId: "chan-100",
            author: { id: "bot-999" },
            channel: { id: "chan-100", isDMBased: () => false },
        });
        // Bulk delete
        client.emit("messageDeleteBulk", new Map([
            ["msg-del-2", { id: "msg-del-2", channelId: "chan-100", author: { id: "user-2" } }],
            ["msg-del-3", { id: "msg-del-3", channelId: "chan-100", author: { id: "bot-999" } }],
            ["msg-del-4", { id: "msg-del-4", channelId: "chan-100" }],
        ]), { id: "chan-100", isDMBased: () => false });

        assert.equal(events.length, 2);
        const dc0 = normalizeMessageRecalledEvent(events[0]);
        assert.ok(dc0);
        assert.equal(dc0.scene, "discord");
        assert.equal(dc0.chatId, "discord:chan-100");
        assert.deepEqual(dc0.messageIds, ["msg-del-1"]);
        assert.equal(dc0.authorId, "discord:user-1");

        const dc1 = normalizeMessageRecalledEvent(events[1]);
        assert.ok(dc1);
        assert.equal(dc1.scene, "discord");
        assert.equal(dc1.chatId, "discord:chan-100");
        assert.deepEqual(dc1.messageIds, ["msg-del-2", "msg-del-4"]);

        await adapter.stop();
        nc.dispose();
    });

    it("FeishuAdapter emits normalized raw om_... messageId on im.message.recalled_v1", async () => {
        const nc = new NotificationCenter();
        const events: NotificationEvent[] = [];
        nc.onPush((e) => events.push(e));
        let handlers!: FeishuEventHandlers;
        let onReadyCb: (() => void) | null = null;
        const fakeConn: FeishuConnection = {
            async start() {
                onReadyCb?.();
            },
            close() {},
            getConnectionStatus: () => ({ state: "connected", reconnectAttempts: 0 }),
        };
        const fakeClient = {
            request: async <T>() => ({ code: 0, bot: { open_id: "ou_bot", app_name: "Bot" } }) as T,
            im: { v1: { message: {} as any, chat: {} as any, image: {} as any, file: {} as any, messageResource: {} as any } },
        } as FeishuApi;

        const adapter = new FeishuAdapter(
            { appId: "cli_0123456789abcdef", appSecret: "secret-test" },
            nc,
            process.cwd(),
            {
                readinessTimeoutMs: 100,
                requestTimeoutMs: 100,
                createClient: () => fakeClient,
                createConnection: (cb: FeishuConnectionCallbacks, _receive, h: FeishuEventHandlers) => {
                    onReadyCb = () => cb.onReady();
                    handlers = h;
                    return fakeConn;
                },
            },
        );

        await adapter.start();
        await handlers["im.message.recalled_v1"]({
            event_id: "evt_recall_1",
            event: {
                message_id: "om_target_99",
                chat_id: "oc_group_1",
                recall_time: "1767225600123",
                recall_type: "message_owner",
            },
        });

        assert.equal(events.length, 1);
        const fs0 = normalizeMessageRecalledEvent(events[0]);
        assert.ok(fs0);
        assert.equal(fs0.scene, "feishu");
        assert.equal(fs0.chatId, "feishu:oc_group_1");
        assert.deepEqual(fs0.messageIds, ["om_target_99"]);

        await adapter.stop();
        nc.dispose();
    });
});

describe("MemoryStoreV2 recalled message persistence and filtering", () => {
    it("hides recalled messages from agent queries while preserving backfill watermark and dedup lookup", () => {
        const dbName = `recalled-mem-${Date.now()}`;
        const memory = createTestMemory(dbName);
        try {
            const chatId = "onebot:group:10001";
            const baseMs = Date.now() - 180_000;
            const t1 = new Date(baseMs).toISOString();
            const t2 = new Date(baseMs + 60_000).toISOString();
            const t3 = new Date(baseMs + 120_000).toISOString();

            memory.storeMessageBatch([
                { messageId: "101", chatId, userId: "onebot:1", displayName: "Alice", text: "first message", timestamp: t1 },
                { messageId: "102", chatId, userId: "onebot:2", displayName: "Bob", text: "recalled secret keyword42", replyToMessageId: "101", timestamp: t2 },
                { messageId: "103", chatId, userId: "onebot:1", displayName: "Alice", text: "newest message", replyToMessageId: "102", timestamp: t3 },
            ]);

            // Recall #102 and #103 (including newest message)
            const affected = memory.markMessagesRecalled({ chatId, messageIds: ["102", "103"] });
            assert.deepEqual(affected, [
                { chatId, messageId: "102" },
                { chatId, messageId: "103" },
            ]);
            assert.equal(memory.isMessageRecalled(chatId, "101"), false);
            assert.equal(memory.isMessageRecalled(chatId, "102"), true);
            assert.equal(memory.isMessageRecalled(chatId, "103"), true);

            // Agent-facing queries exclude recalled messages
            assert.deepEqual(memory.getRecentMessages(chatId, 10).map((m) => m.messageId), ["101"]);
            assert.equal(memory.countRecentMessages(chatId, 1), 1);
            assert.equal(memory.getMessageById(chatId, "102"), null);
            assert.equal(memory.searchMessages("keyword42", chatId).length, 0);
            assert.deepEqual(memory.queryMessages({ chatId }).map((m) => m.messageId), ["101"]);
            assert.deepEqual(memory.getMessagesByIds(chatId, ["101", "102", "103"]).map((m) => m.messageId), ["101"]);
            assert.deepEqual(memory.getMessagesBetweenIds(chatId, "101", "103").map((m) => m.messageId), ["101"]);

            // Snapshot builders exclude recalled messages
            const snapshot = buildMessageSnapshot((memory as any).db, chatId, t3, null);
            assert.deepEqual(snapshot.messages.map((m) => m.messageId), ["101"]);
            assert.equal(snapshot.totalMessageCount, 1);
            const untilSnapshot = getRecentMessagesUntil((memory as any).db, chatId, t3, 10);
            assert.deepEqual(untilSnapshot.map((m) => m.messageId), ["101"]);

            // Dedup lookup (includeRecalled: true) still finds #102 with recalled=true
            const raw102 = memory.getMessageById(chatId, "102", { includeRecalled: true });
            assert.ok(raw102);
            assert.equal(raw102.recalled, true);

            // Backfill watermark must NOT regress when newest message #103 is recalled
            const watermark = memory.getBackfillWatermark(chatId);
            assert.ok(watermark);
            assert.equal(watermark.messageId, "103");
            assert.equal(watermark.timestamp, t3);
        } finally {
            cleanupTestMemory(memory, dbName);
        }
    });

    it("handles out-of-order recall arriving before storeMessageBatch and scopes Telegram null-channel deletes", () => {
        const dbName = `recalled-race-${Date.now()}`;
        const memory = createTestMemory(dbName);
        try {
            const chatId = "feishu:oc_race_chat";
            // Recall arrives BEFORE message finishes media download & storeMessageBatch
            memory.markMessagesRecalled({ chatId, messageIds: ["om_delayed_media"] });
            assert.equal(memory.isMessageRecalled(chatId, "om_delayed_media"), true);

            memory.storeMessageBatch([
                {
                    messageId: "om_delayed_media",
                    chatId,
                    userId: "feishu:ou_1",
                    displayName: "User",
                    text: "[图片]",
                    timestamp: new Date().toISOString(),
                },
            ]);

            assert.equal(memory.getRecentMessages(chatId, 10).length, 0);
            assert.equal(memory.getMessageById(chatId, "om_delayed_media"), null);
            assert.equal(memory.getMessageById(chatId, "om_delayed_media", { includeRecalled: true })?.recalled, true);

            // Telegram channelId=null delete must resolve basic group / DM without touching supergroup (-100...)
            const tgPrivate = "telegram:555666";
            const tgSupergroup = "telegram:-100999888";
            const nowIso = new Date().toISOString();
            memory.storeMessageBatch([
                { messageId: "77", chatId: tgPrivate, userId: "telegram:555666", displayName: "DMUser", text: "dm msg", timestamp: nowIso },
                { messageId: "77", chatId: tgSupergroup, userId: "telegram:111", displayName: "GroupUser", text: "supergroup msg", timestamp: nowIso },
            ]);

            const resolved = memory.markMessagesRecalled({ messageIds: ["77"], platform: "telegram" });
            assert.deepEqual(resolved, [{ chatId: tgPrivate, messageId: "77" }]);
            assert.equal(memory.isMessageRecalled(tgPrivate, "77"), true);
            assert.equal(memory.isMessageRecalled(tgSupergroup, "77"), false);
            assert.equal(memory.getMessageById(tgSupergroup, "77")?.text, "supergroup msg");
        } finally {
            cleanupTestMemory(memory, dbName);
        }
    });
});

describe("Pipeline, FastPath, Accumulator, PostTaskWindow, and Executor recall cancellation", () => {
    it("DirectAddressFastPath cancels debounce burst when target message is recalled", async () => {
        const dbName = `recalled-fastpath-${Date.now()}`;
        const memory = createTestMemory(dbName);
        try {
            const chatId = "onebot:group:7001";
            const nowIso = new Date().toISOString();
            memory.storeMessageBatch([
                { messageId: "m1", chatId, userId: "onebot:10", displayName: "Alice", text: "@bot 帮我看看", timestamp: nowIso },
            ]);

            const enqueuedTasks: CodeActReplyTask[] = [];
            const subagent = new GroupSubagent({ chatId });
            const fastPath = new DirectAddressFastPath({
                subagentManager: {
                    get: () => subagent,
                    getOrCreate: () => subagent,
                },
                ensureExecutor: () => ({
                    enqueue: (task) => enqueuedTasks.push(task),
                }),
                memory,
                getDebounceMs: () => 60,
            });

            fastPath.schedule(chatId, {
                type: "nc.message",
                chatId,
                messageId: "m1",
                userId: "onebot:10",
                displayName: "Alice",
                text: "@bot 帮我看看",
            }, "mention");

            // Recall arrives within debounce window
            memory.markMessagesRecalled({ chatId, messageIds: ["m1"] });
            const cancelled = fastPath.removeRecalledMessages(chatId, new Set(["m1"]));
            assert.equal(cancelled, true);

            await new Promise((r) => setTimeout(r, 90));
            assert.equal(enqueuedTasks.length, 0, "recalled burst must not dispatch a task");
            fastPath.dispose();
            subagent.dispose();
        } finally {
            cleanupTestMemory(memory, dbName);
        }
    });

    it("cleans recalled messages from Observer, TopicRegistry, RecordingPipeline, AttentionAccumulator, and PostTaskWindow", async () => {
        const chatId = "telegram:-100555";

        // 1) Observer
        const observer = new Observer(chatId);
        observer.onMessage({
            messageId: "10",
            chatId,
            userId: "telegram:1",
            displayName: "Alice",
            text: "@bot hello",
            timestamp: new Date().toISOString(),
            mentionsAgent: true,
        } as any);
        assert.equal(observer.getBufferSize(), 1);
        observer.removeMessages(new Set(["10"]));
        assert.equal(observer.getBufferSize(), 0);

        // 2) TopicRegistry
        const registry = new TopicRegistry();
        registry.create(chatId, "测试话题", ["kw"], [{
            id: "10",
            chatId,
            senderId: "telegram:1",
            senderName: "Alice",
            text: "hi",
            timestamp: Date.now(),
        } as any]);
        assert.equal(registry.getActive(chatId).length, 1);
        registry.removeMessages(chatId, new Set(["10"]));
        assert.equal(registry.getActive(chatId).length, 0, "empty topic should be removed");

        // 3) RecordingPipeline pending buffer
        const pipeline = new RecordingPipeline(registry, { normalSilenceMs: 60_000, normalThreshold: 100 } as any);
        pipeline.onMessage({
            id: "10",
            chatId,
            senderId: "telegram:1",
            senderName: "Alice",
            text: "to be recalled",
            timestamp: Date.now(),
        } as any);
        assert.equal((pipeline as any).buffer.length, 1);
        assert.equal(pipeline.removeMessages(new Set(["10"]), chatId), 1);
        assert.equal((pipeline as any).buffer.length, 0);
        pipeline.dispose();

        // 4) AttentionAccumulator
        const accumulator = new AttentionAccumulator({
            getSignalPool: () => [],
            setSignalPool: () => {},
        } as any);
        accumulator.ingest(0, {
            chatId,
            source: "DIRECT_ADDRESS",
            enqueuedAt: Date.now(),
            payload: {
                event: { messageId: "10" },
                queueEntry: {
                    chatId,
                    directAddressMessageIds: ["10"],
                    recentMessages: [{ messageId: "10", sender: "Alice", text: "hi", timestamp: new Date().toISOString() }],
                },
            },
        });
        assert.equal(accumulator.getActiveCount(), 1);
        assert.equal(accumulator.removeRecalledMessages(chatId, new Set(["10"])), 1);
        assert.equal(accumulator.getActiveCount(), 0);

        // 5) PostTaskWindowManager cancels follow-up if candidate message is recalled during async judge
        let resolveJudge!: (val: { hasFollowUp: boolean; triggerMessageId: string | null; reason: string }) => void;
        const enqueuedFollowUps: CodeActReplyTask[] = [];
        const windowSubagent = new GroupSubagent({ chatId });
        (windowSubagent as any).codeActExecutor = {
            enqueue: (task: CodeActReplyTask) => enqueuedFollowUps.push(task),
            isProcessing: () => false,
            getQueueSize: () => 0,
        };
        const ptw = new PostTaskWindowManager({
            windowMs: 5_000,
            followUpCheckIntervalMs: 20,
            callbackQueue: new CallbackQueue(),
            accumulator: { block() {}, unblock() {} },
            subagentManager: { get: () => windowSubagent },
            followUpJudge: async () => new Promise((res) => { resolveJudge = res; }),
        });

        ptw.handleSentMessage(chatId, {
            type: "nc.agent_sent",
            chatId,
            messageId: "bot-1",
            text: "bot reply",
            timestamp: new Date().toISOString(),
        });
        ptw.recordMessage(chatId, {
            type: "nc.message",
            chatId,
            messageId: "follow-1",
            userId: "telegram:2",
            displayName: "Bob",
            text: "wait what about X?",
            timestamp: new Date().toISOString(),
        });

        await new Promise((r) => setTimeout(r, 40));
        assert.ok(resolveJudge, "followUpJudge should have been invoked");
        // Recall arrives while LLM judge is still thinking!
        ptw.removeMessages(chatId, new Set(["follow-1"]));
        resolveJudge({ hasFollowUp: true, triggerMessageId: "follow-1", reason: "user asked follow-up" });
        await new Promise((r) => setTimeout(r, 20));

        assert.equal(enqueuedFollowUps.length, 0, "recalled follow-up message must not enqueue continuation task");
        ptw.dispose();
        windowSubagent.dispose();
    });

    it("CodeActExecutor skips queued tasks with recalled targets and injects recall interrupt for active tasks", async () => {
        const chatId = "onebot:group:8888";
        const executor = new CodeActExecutor(chatId);
        const callbacks: SubagentCallback[] = [];
        executor.setCallbackHandler((cb) => callbacks.push(cb));

        // 1) Simulate executor busy so queued tasks stay in taskQueue
        (executor as any).processing = true;
        const activeTask: CodeActReplyTask = {
            taskId: "task-active",
            chatId,
            replyMode: "CODEACT",
            targetMessageIds: ["active-msg-1"],
            decisions: [{ action: "REPLY", targetMessageIds: ["active-msg-1"], contentDirection: "reply" } as any],
            contextSnapshot: {
                recentMessages: [{ id: "active-msg-1", sender: "Alice", text: "active", timestamp: new Date().toISOString() }],
            } as any,
            createdAt: new Date().toISOString(),
        };
        (executor as any).activeTask = activeTask;
        (executor as any).activeExplicitTargetIds = new Set(["active-msg-1"]);
        (executor as any).activeSeenMessageIds = new Set(["active-msg-1"]);

        executor.pushPendingMessage({
            messageId: "pending-recalled",
            sender: "Bob",
            userId: "onebot:2",
            text: "oops",
            timestamp: new Date().toISOString(),
        });

        const queuedAllRecalled: CodeActReplyTask = {
            taskId: "task-queued-cancel",
            chatId,
            replyMode: "CODEACT",
            targetMessageIds: ["q-msg-1"],
            decisions: [{ action: "REPLY", targetMessageIds: ["q-msg-1"], contentDirection: "answer q1" } as any],
            contextSnapshot: {
                recentMessages: [{ id: "q-msg-1", sender: "Bob", text: "q1", timestamp: new Date().toISOString() }],
            } as any,
            createdAt: new Date().toISOString(),
        };
        const queuedPartial: CodeActReplyTask = {
            taskId: "task-queued-keep",
            chatId,
            replyMode: "CODEACT",
            targetMessageIds: ["q-msg-1", "q-msg-2"],
            decisions: [{ action: "REPLY", targetMessageIds: ["q-msg-1", "q-msg-2"], contentDirection: "answer both" } as any],
            contextSnapshot: {
                recentMessages: [
                    { id: "q-msg-1", sender: "Bob", text: "q1", timestamp: new Date().toISOString() },
                    { id: "q-msg-2", sender: "Carol", text: "q2", timestamp: new Date().toISOString() },
                ],
            } as any,
            createdAt: new Date().toISOString(),
        };
        (executor as any).taskQueue.push(queuedAllRecalled, queuedPartial);

        // Trigger recall for pending-recalled, q-msg-1, and active-msg-1
        executor.onMessagesRecalled(new Set(["pending-recalled", "q-msg-1", "active-msg-1"]));

        // Pending buffer pruned
        assert.equal((executor as any).pendingMessages.length, 0);

        // Queued task whose sole target was recalled is immediately SKIPPED; partial task remains with q-msg-2
        assert.equal(callbacks.length, 1);
        assert.equal(callbacks[0].taskId, "task-queued-cancel");
        assert.equal(callbacks[0].status, "SKIPPED");
        assert.equal(executor.getQueueSize(), 1);
        assert.deepEqual((executor as any).taskQueue[0].targetMessageIds, ["q-msg-2"]);

        // Active task receives high-priority recall notice via observation drain
        const obsDrain = await executor.drainPendingMessagesForObservation();
        assert.ok(obsDrain);
        assert.match(obsDrain.content, /\[⚠️ 消息撤回通知\]/);
        assert.match(obsDrain.content, /#active-msg-1/);
    });
});

describe("Sandbox host-call outbound reply/reaction guard & pending-recall interrupt", () => {
    it("blocks replies, reactions, forwards, and reads targeting recalled messages across all platforms", async () => {
        const dbName = `recalled-hostcall-${Date.now()}`;
        const memory = createTestMemory(dbName);
        try {
            const config = makeTestAppConfig();
            const nowIso = new Date().toISOString();
            const tgChat = "telegram:-100777";
            const obChat = "onebot:group:888";
            const fsChat = "feishu:oc_group_999";
            const dcChat = "discord:chan_111";

            memory.storeMessageBatch([
                { messageId: "501", chatId: tgChat, userId: "telegram:1", displayName: "A", text: "tg recalled", timestamp: nowIso },
                { messageId: "502", chatId: tgChat, userId: "telegram:1", displayName: "A", text: "tg live", timestamp: nowIso },
                { messageId: "601", chatId: obChat, userId: "onebot:1", displayName: "B", text: "ob recalled", timestamp: nowIso },
                { messageId: "om_701", chatId: fsChat, userId: "feishu:ou_1", displayName: "C", text: "fs recalled", timestamp: nowIso },
                { messageId: "801", chatId: dcChat, userId: "discord:1", displayName: "D", text: "dc recalled", timestamp: nowIso },
            ]);
            memory.markMessagesRecalled({ chatId: tgChat, messageIds: ["501"] });
            memory.markMessagesRecalled({ chatId: obChat, messageIds: ["601"] });
            memory.markMessagesRecalled({ chatId: fsChat, messageIds: ["om_701"] });
            memory.markMessagesRecalled({ chatId: dcChat, messageIds: ["801"] });

            const calls: Array<{ method: string; args: unknown[] }> = [];
            const makeMockAdapter = (
                platform: string,
                prefixes: string[],
                writeMethods: string[],
            ): PlatformAdapter => ({
                platform,
                canHandle: (m: string) => prefixes.some((p) => m.startsWith(p)),
                getWriteMethods: () => writeMethods,
                handleCall: async (method: string, args: unknown[]) => {
                    calls.push({ method, args });
                    if (method === "telegram.getMessages") {
                        return [{ id: 501, text: "stale" }, { id: 502, text: "tg live" }];
                    }
                    return { ok: true };
                },
            } as unknown as PlatformAdapter);

            const adapters = [
                makeMockAdapter("telegram", ["telegram."], ["telegram.sendText", "telegram.sendReaction", "telegram.forwardMessage"]),
                makeMockAdapter("onebot", ["onebot.", "qq."], ["onebot.sendText", "onebot.sendMessage", "onebot.sendAt", "onebot.sendReaction", "qq.sendText"]),
                makeMockAdapter("feishu", ["feishu."], ["feishu.sendText", "feishu.sendMessage"]),
                makeMockAdapter("discord", ["discord."], ["discord.send", "discord.sendText", "discord.sendReaction"]),
            ];

            const buildHandler = (boundChatId: string) => createSandboxHostCallHandler(boundChatId, {
                appConfig: config,
                globalState: {},
                accumulator: {},
                memory,
                adapters,
                sandbox: {},
                sandboxPool: {},
                mcpBridge: {},
                buildEnvPlan: () => ({ hostVisible: {}, sandboxVisible: {}, managedKeys: [] }),
                getCurrentEnvPlan: () => ({ hostVisible: {}, sandboxVisible: {}, managedKeys: [] }),
                setCurrentEnvPlan: () => undefined,
                applyHostManagedEnv: () => undefined,
            } as unknown as CreateSandboxHostCallHandlerDeps);

            // Telegram
            const tgHandler = buildHandler(tgChat);
            await assert.rejects(tgHandler("telegram.sendText", ["-100777", "hi", { replyTo: 501 }]), /已被发送者撤回/);
            await assert.rejects(tgHandler("telegram.sendReaction", ["-100777", 501, "👍"]), /已被发送者撤回/);
            await assert.rejects(tgHandler("telegram.forwardMessage", ["-100777", "-100777", [501, 502]]), /已被发送者撤回/);
            // Non-recalled reply & reaction removal allowed
            await tgHandler("telegram.sendText", ["-100777", "hi", { replyTo: 502 }]);
            await tgHandler("telegram.sendReaction", ["-100777", 501, null]);
            // telegram.getMessages masks recalled message as null
            const tgMsgs = await tgHandler("telegram.getMessages", ["-100777", [501, 502]]);
            assert.deepEqual(tgMsgs, [null, { id: 502, text: "tg live" }]);

            // OneBot / QQ
            const obHandler = buildHandler(obChat);
            await assert.rejects(obHandler("onebot.sendText", ["group:888", "hi", { replyTo: "601" }]), /已被发送者撤回/);
            await assert.rejects(obHandler("onebot.sendMessage", ["group:888", "[CQ:reply,id=601]hello"]), /已被发送者撤回/);
            await assert.rejects(obHandler("onebot.sendAt", ["group:888", "12345", "hello", { replyTo: 601 }]), /已被发送者撤回/);
            await assert.rejects(obHandler("onebot.sendReaction", ["group:888", 601, "76"]), /已被发送者撤回/);
            await assert.rejects(
                obHandler("onebot.callApi", ["send_group_msg", {
                    group_id: 888,
                    message: [{ type: "reply", data: { id: "601" } }, { type: "text", data: { text: "hi" } }],
                }]),
                /已被发送者撤回/,
            );
            await assert.rejects(obHandler("onebot.getMessage", ["601"]), /已被发送者撤回/);
            // Normal message without replyTo succeeds
            await obHandler("onebot.sendText", ["group:888", "independent message"]);

            // Feishu
            const fsHandler = buildHandler(fsChat);
            await assert.rejects(
                fsHandler("feishu.sendText", [fsChat, "hi", { replyToMessageId: "feishu:om_701" }]),
                /已被发送者撤回/,
            );
            await assert.rejects(
                fsHandler("feishu.callApi", [fsChat, "messageReaction.create", { path: { message_id: "om_701" } }]),
                /已被发送者撤回/,
            );
            await assert.rejects(fsHandler("feishu.getMessage", [fsChat, "om_701"]), /已被发送者撤回/);

            // Discord
            const dcHandler = buildHandler(dcChat);
            await assert.rejects(
                dcHandler("discord.send", ["chan_111", { content: "hi", reply: { messageReference: "801" } }]),
                /已被发送者撤回/,
            );
            await assert.rejects(dcHandler("discord.sendReaction", ["chan_111", "801", "😄"]), /已被发送者撤回/);

            // Pending recall notice interrupts plain sendText even WITHOUT replyTo and WITHOUT humanizedDelay
            const unregister = registerPendingMessageSignal(obChat, {
                getVersion: () => 1,
                getPendingCount: () => 1,
                getPendingRecallCount: () => 1,
                onChange: () => () => {},
                waitForChange: async () => true,
            });
            try {
                await assert.rejects(
                    obHandler("onebot.sendText", ["group:888", "replying without replyTo right as recall arrived"]),
                    (err: unknown) => err instanceof SendInterruptedError,
                );
            } finally {
                unregister();
            }
        } finally {
            cleanupTestMemory(memory, dbName);
        }
    });
});

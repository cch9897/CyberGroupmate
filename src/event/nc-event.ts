/**
 * nc-event.ts — NotificationCenter 标准化事件定义
 *
 * 为 Phase 6B 提供平台无关的消息 schema，并兼容旧的 telegram.message 事件。
 */

import type { NotificationEvent } from "./notification-center.js";

export interface NCEventEnvelope<TPayload = Record<string, unknown>> {
    eventId?: string;
    kind: string;
    source?: "platform_adapter" | "agent_runtime" | "system";
    observedAt?: string;
    scene: string;
    payload: TPayload;
    dedupeKey?: string;
    traceId?: string;
}

export interface NCEventSource {
    scene: string;
    platform: string;
    chatId: string;
    userId: string;
    chatType?: string;
    messageId?: string;
    replyToMessageId?: string;
    threadId?: string;
}

export interface NCMessageEventPayload {
    type: "message";
    scene: string;
    chatId: string;
    userId: string;
    displayName: string;
    text: string;
    timestamp: string;
    messageId?: string;
    replyToMessageId?: string;
    threadId?: string;
    chatTitle?: string;
    chatType?: string;
    isDirectMessage?: boolean;
    mentionsAgent?: boolean;
    source?: NCEventSource;
    platformData?: Record<string, unknown>;
}

export interface NCMessageRecalledEventPayload {
    type: "message_recalled";
    scene: string;
    chatId?: string;
    messageIds: string[];
    authorId?: string;
    operatorId?: string;
    timestamp: string;
}

export function normalizeMessageRecalledEvent(event: NotificationEvent): NCMessageRecalledEventPayload | null {
    if (event.type === "nc.message_recalled" || event.type === "im.message_recalled") {
        const payload = (event.payload ?? {}) as Record<string, unknown>;
        const scene = String(event.scene ?? payload.scene ?? event.platform ?? payload.platform ?? "").trim();
        if (!scene) return null;

        const rawChatId = event.chatId ?? payload.chatId;
        const chatId = rawChatId !== undefined && rawChatId !== null && String(rawChatId).trim()
            ? String(rawChatId).trim()
            : undefined;

        const collectedIds: string[] = [];
        const rawList = Array.isArray(event.messageIds)
            ? event.messageIds
            : Array.isArray(payload.messageIds)
                ? payload.messageIds
                : undefined;
        if (rawList) {
            for (const item of rawList) {
                const id = String(item ?? "").trim();
                if (id) collectedIds.push(id);
            }
        }
        const singleId = event.messageId ?? payload.messageId;
        if (singleId !== undefined && singleId !== null) {
            const id = String(singleId).trim();
            if (id) collectedIds.push(id);
        }

        const messageIds = [...new Set(collectedIds)];
        if (messageIds.length === 0) return null;

        const authorRaw = event.authorId ?? payload.authorId;
        const operatorRaw = event.operatorId ?? payload.operatorId ?? event.userId ?? payload.userId;

        return {
            type: "message_recalled",
            scene,
            ...(chatId ? { chatId } : {}),
            messageIds,
            ...(authorRaw !== undefined && String(authorRaw).trim() ? { authorId: String(authorRaw).trim() } : {}),
            ...(operatorRaw !== undefined && String(operatorRaw).trim() ? { operatorId: String(operatorRaw).trim() } : {}),
            timestamp: String(event.timestamp ?? payload.timestamp ?? event._ts ?? new Date().toISOString()),
        };
    }

    if (event.type === "feishu.message_recalled_v1") {
        const payload = (event.payload ?? {}) as Record<string, unknown>;
        const rawMessageId = String(event.messageId ?? payload.message_id ?? payload.messageId ?? "").trim();
        const normalizedMessageId = rawMessageId.startsWith("feishu:")
            ? rawMessageId.slice("feishu:".length)
            : rawMessageId;
        if (!normalizedMessageId) return null;

        const rawChatId = event.chatId ?? payload.chat_id ?? payload.chatId;
        let chatId: string | undefined;
        if (rawChatId !== undefined && rawChatId !== null) {
            const trimmedChat = String(rawChatId).trim();
            if (trimmedChat.startsWith("feishu:oc_")) {
                chatId = trimmedChat;
            } else if (trimmedChat.startsWith("oc_")) {
                chatId = `feishu:${trimmedChat}`;
            }
        }

        const operatorRaw = event.operatorId ?? payload.operatorId ?? payload.operator_id;
        const recallTimeMs = Number(payload.recall_time);
        const timestamp = Number.isFinite(recallTimeMs) && recallTimeMs > 0
            ? new Date(recallTimeMs).toISOString()
            : String(event._ts ?? new Date().toISOString());

        return {
            type: "message_recalled",
            scene: "feishu",
            ...(chatId ? { chatId } : {}),
            messageIds: [normalizedMessageId],
            ...(operatorRaw !== undefined && String(operatorRaw).trim() ? { operatorId: String(operatorRaw).trim() } : {}),
            timestamp,
        };
    }

    return null;
}

export function normalizeMessageEvent(event: NotificationEvent): NCMessageEventPayload | null {
    if (event.type === "nc.message" || event.type === "im.message") {
        const payload = (event.payload ?? {}) as Record<string, unknown>;
        const source = (event.source ?? payload.source ?? {}) as Record<string, unknown>;
        const scene = String(event.scene ?? payload.scene ?? "");
        const chatId = event.chatId ?? payload.chatId ?? source.chatId;
        const text = event.text ?? payload.text;
        if (!scene || chatId === undefined || typeof text !== "string") return null;

        return {
            type: "message",
            scene,
            chatId: String(chatId),
            userId: String(event.userId ?? payload.userId ?? source.userId ?? "0"),
            displayName: String(event.displayName ?? payload.displayName ?? event.userName ?? "Unknown"),
            text,
            timestamp: String(event.timestamp ?? payload.timestamp ?? event._ts),
            messageId: event.messageId !== undefined || payload.messageId !== undefined || source.messageId !== undefined
                ? String(event.messageId ?? payload.messageId ?? source.messageId)
                : undefined,
            replyToMessageId: event.replyToMessageId !== undefined || payload.replyToMessageId !== undefined || source.replyToMessageId !== undefined
                ? String(event.replyToMessageId ?? payload.replyToMessageId ?? source.replyToMessageId)
                : undefined,
            chatTitle: event.chatTitle ? String(event.chatTitle) : undefined,
            chatType: event.chatType !== undefined || payload.chatType !== undefined || source.chatType !== undefined
                ? String(event.chatType ?? payload.chatType ?? source.chatType)
                : undefined,
            isDirectMessage: typeof event.isDirectMessage === "boolean"
                ? event.isDirectMessage
                : typeof payload.isDirectMessage === "boolean"
                    ? payload.isDirectMessage
                    : undefined,
            mentionsAgent: typeof event.mentionsAgent === "boolean"
                ? event.mentionsAgent
                : typeof payload.mentionsAgent === "boolean"
                    ? payload.mentionsAgent
                    : undefined,
            source: scene && chatId !== undefined
                ? {
                    scene,
                    platform: String(source.platform ?? scene),
                    chatId: String(chatId),
                    userId: String(event.userId ?? payload.userId ?? source.userId ?? "0"),
                    chatType: event.chatType !== undefined || payload.chatType !== undefined || source.chatType !== undefined
                        ? String(event.chatType ?? payload.chatType ?? source.chatType)
                        : undefined,
                    messageId: event.messageId !== undefined || payload.messageId !== undefined || source.messageId !== undefined
                        ? String(event.messageId ?? payload.messageId ?? source.messageId)
                        : undefined,
                    replyToMessageId: event.replyToMessageId !== undefined || payload.replyToMessageId !== undefined || source.replyToMessageId !== undefined
                        ? String(event.replyToMessageId ?? payload.replyToMessageId ?? source.replyToMessageId)
                        : undefined,
                    threadId: source.threadId !== undefined ? String(source.threadId) : undefined,
                }
                : undefined,
            platformData: (payload.platformData as Record<string, unknown>) ?? undefined,
        };
    }

    if (event.type === "telegram.message" || event.type === "telegram.edited") {
        const chatId = event.chatId;
        const text = event.text;
        if (chatId === undefined || typeof text !== "string") return null;

        return {
            type: "message",
            scene: "telegram",
            chatId: String(chatId),
            userId: String(event.userId ?? 0),
            displayName: String(event.userName ?? "Unknown"),
            text,
            timestamp: String(event._ts),
            messageId: event.messageId !== undefined ? String(event.messageId) : undefined,
            replyToMessageId: event.replyToMessageId !== undefined ? String(event.replyToMessageId) : undefined,
            chatTitle: event.chatTitle ? String(event.chatTitle) : undefined,
            chatType: typeof event.chatType === "string" ? event.chatType : undefined,
            isDirectMessage: typeof chatId === "number"
                ? chatId > 0
                : typeof chatId === "string" && /^-?\d+$/.test(chatId)
                    ? Number(chatId) > 0
                    : undefined,
            mentionsAgent: typeof event.isMention === "boolean" ? event.isMention : undefined,
            source: {
                scene: "telegram",
                platform: "telegram",
                chatId: String(chatId),
                userId: String(event.userId ?? 0),
                chatType: typeof event.chatType === "string" ? event.chatType : undefined,
                messageId: event.messageId !== undefined ? String(event.messageId) : undefined,
                replyToMessageId: event.replyToMessageId !== undefined ? String(event.replyToMessageId) : undefined,
            },
            platformData: {
                originalType: event.type,
            },
        };
    }

    return null;
}

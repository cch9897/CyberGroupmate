/**
 * direct-address-fast-path.ts — Layer 0 直接提及直达 Subagent 快速通路
 *
 * 当用户在群聊或私聊中直接叫住 bot（DM / @mention / 名字提及 / 回复 bot）时，
 * 经过极短防抖窗口（默认 1000ms，用于合并同一用户的连续刷屏消息）后，
 * 直接将任务派发给该会话的 CodeActExecutor，跳过 Meta-CodeAct 的多轮编排等待。
 *
 * - 需要跨群协作或全局规划时，Subagent 仍可直接调用 memory / dispatch / runtime.elevate()。
 * - 任务完成后，callback 照常进入 PostTaskWindow → Q5 → Meta，保持全局状态同步。
 * - 可通过 config.yaml 的 subagent.direct_fast_path: false 关闭并回退到原 Meta 路由。
 */

import type { NotificationEvent } from "../event/notification-center.js";
import type { AttentionAccumulator } from "../accumulator/attention-accumulator.js";
import type { GlobalState } from "../main-agent/global-state.js";
import { buildActiveUserProfiles } from "../main-agent/meta-session-handler.js";
import type { IMemoryStoreV2 } from "../memory-v2/index.js";
import { ensureCompositeId, getGroupModelKey, getPlatform, parseChatId } from "../core/chat-id.js";
import { prefixedShortUuid } from "../core/ids.js";
import { createLogger } from "../core/logger.js";
import type { SubagentManager } from "./subagent-manager.js";
import type {
    ActiveUserProfile,
    AttentionQueueEntry,
    CodeActReplyTask,
    DispatchedSubagentTaskRecord,
    GroupContextPackage,
} from "./types.js";

const log = createLogger("direct-fast-path");

export const DEFAULT_DIRECT_FAST_PATH_DEBOUNCE_MS = 1000;

interface ExecutorLike {
    enqueue(task: CodeActReplyTask): void;
    isProcessing?(): boolean;
    getQueueSize?(): number;
}

interface PendingDirectBurst {
    chatId: string;
    reasons: Set<string>;
    messageIds: Set<string>;
    userIds: Set<string>;
    isDirectMessage: boolean;
    chatTitle?: string;
    timer: ReturnType<typeof setTimeout> | null;
}

export interface DirectAddressFastPathDeps {
    subagentManager: Pick<SubagentManager, "get" | "getOrCreate">;
    ensureExecutor: (chatId: string) => ExecutorLike;
    memory: Pick<IMemoryStoreV2, "getGroupModel" | "getProfilesForChat" | "getPersonIdentity" | "getRecentMessages">
        & Partial<Pick<IMemoryStoreV2, "getPersonProfile" | "isMessageRecalled">>;
    globalState?: Pick<GlobalState, "recordDispatchedSubagentTask">;
    accumulator?: Pick<AttentionAccumulator, "markActioned">;
    hasActivePostTaskWindow?: (chatId: string) => boolean;
    getDebounceMs?: () => number;
    onDirectTaskEnqueued?: (task: CodeActReplyTask) => void;
    taskIdFactory?: () => string;
}

export class DirectAddressFastPath {
    private readonly pendingByChat = new Map<string, PendingDirectBurst>();

    constructor(private readonly deps: DirectAddressFastPathDeps) {}

    /**
     * 登记一条 Layer 0 直接提及事件，在短防抖窗口后直达对应会话的 CodeActExecutor。
     * 返回 true 表示已接管。
     */
    schedule(chatId: string, event: NotificationEvent, directReason: string): boolean {
        const debounceMs = resolveDebounceMs(this.deps.getDebounceMs?.());
        const existing = this.pendingByChat.get(chatId);
        const msgId = event.messageId ?? event.id;
        const rawUserId = String(event.userId ?? event.user_id ?? event.senderId ?? "").trim();
        const compositeUserId = rawUserId
            ? ensureCompositeId(getPlatform(chatId), rawUserId)
            : "";
        const isDirectMessage = Boolean(event.isDirectMessage);
        const chatTitle = isDirectMessage
            ? String(event.displayName ?? event.chatTitle ?? "").trim() || undefined
            : String(event.chatTitle ?? "").trim() || undefined;

        if (existing) {
            existing.reasons.add(directReason);
            if (msgId != null && String(msgId).trim()) existing.messageIds.add(String(msgId).trim());
            if (compositeUserId) existing.userIds.add(compositeUserId);
            if (isDirectMessage) existing.isDirectMessage = true;
            if (chatTitle) existing.chatTitle = chatTitle;
            return true;
        }

        const burst: PendingDirectBurst = {
            chatId,
            reasons: new Set([directReason]),
            messageIds: new Set(msgId != null && String(msgId).trim() ? [String(msgId).trim()] : []),
            userIds: new Set(compositeUserId ? [compositeUserId] : []),
            isDirectMessage,
            chatTitle,
            timer: null,
        };
        this.pendingByChat.set(chatId, burst);

        if (debounceMs <= 0) {
            this.flushChat(chatId);
            return true;
        }

        burst.timer = setTimeout(() => {
            this.flushChat(chatId);
        }, debounceMs);
        if (burst.timer.unref) burst.timer.unref();

        log.debug("scheduled direct fast-path", { chatId, directReason, debounceMs });
        return true;
    }

    /** 取消指定会话尚未触发的防抖任务 */
    cancel(chatId: string): void {
        const burst = this.pendingByChat.get(chatId);
        if (!burst) return;
        if (burst.timer) clearTimeout(burst.timer);
        this.pendingByChat.delete(chatId);
    }

    /**
     * 从防抖窗口中剔除已撤回的消息；若本轮直达突发中的所有目标消息均已撤回，则取消派发。
     * @returns 是否取消了整个待触发直达任务
     */
    removeRecalledMessages(chatId: string, messageIds: ReadonlySet<string>): boolean {
        const burst = this.pendingByChat.get(chatId);
        if (!burst || messageIds.size === 0) return false;
        const hadIds = burst.messageIds.size > 0;
        for (const id of messageIds) {
            burst.messageIds.delete(id);
        }
        if (hadIds && burst.messageIds.size === 0) {
            this.cancel(chatId);
            log.info("direct fast-path cancelled: target message(s) recalled", { chatId });
            return true;
        }
        return false;
    }

    /** 释放所有定时器 */
    dispose(): void {
        for (const burst of this.pendingByChat.values()) {
            if (burst.timer) clearTimeout(burst.timer);
        }
        this.pendingByChat.clear();
    }

    /** 检查某会话是否有待触发的直达任务 */
    hasPending(chatId: string): boolean {
        return this.pendingByChat.has(chatId);
    }

    private flushChat(chatId: string): void {
        const burst = this.pendingByChat.get(chatId);
        if (!burst) return;
        if (burst.timer) clearTimeout(burst.timer);
        this.pendingByChat.delete(chatId);

        if (burst.messageIds.size > 0 && this.deps.memory.isMessageRecalled) {
            for (const id of [...burst.messageIds]) {
                if (this.deps.memory.isMessageRecalled(chatId, id)) {
                    burst.messageIds.delete(id);
                }
            }
            if (burst.messageIds.size === 0) {
                log.info("direct fast-path skipped on flush: all target messages recalled", { chatId });
                return;
            }
        }

        // 若防抖期间 post-task window 已打开，则避免重复派发
        if (this.deps.hasActivePostTaskWindow?.(chatId)) {
            log.debug("direct fast-path skipped: active post-task window", { chatId });
            return;
        }

        const subagent = this.deps.subagentManager.getOrCreate(chatId);
        const existingExecutor = subagent.codeActExecutor as ExecutorLike | null | undefined;
        // 若执行器正在处理，新消息已由 mid-turn pending forward 处理，避免重复入队
        if (existingExecutor?.isProcessing?.()) {
            log.debug("direct fast-path skipped: executor already processing", { chatId });
            return;
        }

        const executor = this.deps.ensureExecutor(chatId);
        const queueEntry = subagent.buildQueueEntry("DIRECT_ADDRESS");
        const reasonSummary = [...burst.reasons].join("/");
        queueEntry.directAddressReason = reasonSummary;
        if (burst.messageIds.size > 0) {
            queueEntry.directAddressMessageIds = [...burst.messageIds];
        }
        if (burst.userIds.size > 0) {
            queueEntry.directAddressUserIds = [...burst.userIds];
        }

        const groupModel = this.deps.memory.getGroupModel(getGroupModelKey(chatId));
        const isDirectMessage = groupModel?.isDirectMessage
            ?? burst.isDirectMessage
            ?? inferDirectMessageFromChatId(chatId)
            ?? reasonSummary.includes("DM");
        const chatTitle = groupModel?.chatTitle ?? burst.chatTitle ?? chatId;

        const recentMessages = buildRecentMessagesForProfiles(this.deps.memory, chatId, queueEntry);
        const activeUserProfiles: ActiveUserProfile[] = buildActiveUserProfiles(
            { ...queueEntry, recentMessages },
            this.deps.memory,
            groupModel,
        );

        const toneGuidance = toneGuidanceFor(queueEntry.stickinessLevel, isDirectMessage);
        const contentDirection = buildDirectFastPathDirection(reasonSummary, isDirectMessage);
        const taskId = this.deps.taskIdFactory?.() ?? prefixedShortUuid("fast-");
        const targetMessageIds = [...burst.messageIds];

        const contextSnapshot: GroupContextPackage = {
            depth: 2,
            chatId,
            snapshotTimestamp: new Date().toISOString(),
            topicDigests: queueEntry.topicDigests,
            engagementScore: subagent.observer.getEngagementScore(),
            groupModel: groupModel ?? undefined,
            chatTitle,
            isDirectMessage,
            activeUserProfiles: activeUserProfiles.length > 0 ? activeUserProfiles : undefined,
            toneGuidance,
            contentDirection,
        };

        const createdAt = new Date().toISOString();
        const task: CodeActReplyTask = {
            type: "CODEACT_REPLY",
            chatId,
            taskId,
            decisions: [{
                action: "REPLY",
                reason: `Direct fast-path (${reasonSummary})`,
                confidence: 1,
                contentDirection,
                toneGuidance,
                ...(targetMessageIds.length > 0 ? { targetMessageIds } : {}),
            }],
            contextSnapshot,
            replyMode: "SINGLE",
            createdAt,
            ...(targetMessageIds.length > 0 ? { targetMessageIds } : {}),
            replyStrategy: "DIRECT_REPLY",
        };

        this.deps.globalState?.recordDispatchedSubagentTask(buildDispatchedRecordForDirectFastPath(task));
        executor.enqueue(task);
        this.deps.accumulator?.markActioned(chatId);
        this.deps.onDirectTaskEnqueued?.(task);

        log.info("direct fast-path → subagent", {
            chatId,
            taskId,
            reason: reasonSummary,
            messageCount: targetMessageIds.length,
            isDirectMessage,
        });
    }
}

export function buildDispatchedRecordForDirectFastPath(
    task: CodeActReplyTask,
): Omit<DispatchedSubagentTaskRecord, "status" | "updatedAt"> {
    const decision = task.decisions[0];
    return {
        taskId: task.taskId,
        chatId: task.chatId,
        sourceType: "meta",
        contentDirection: task.contextSnapshot.contentDirection
            ?? decision?.contentDirection
            ?? "Direct address fast-path",
        toneGuidance: task.contextSnapshot.toneGuidance ?? decision?.toneGuidance,
        createdAt: task.createdAt,
    };
}

function resolveDebounceMs(configured?: number): number {
    if (typeof configured === "number" && Number.isFinite(configured) && configured >= 0) {
        return Math.floor(configured);
    }
    return DEFAULT_DIRECT_FAST_PATH_DEBOUNCE_MS;
}

function buildRecentMessagesForProfiles(
    memory: Pick<IMemoryStoreV2, "getRecentMessages">,
    chatId: string,
    queueEntry: AttentionQueueEntry,
) {
    if (queueEntry.recentMessages && queueEntry.recentMessages.length > 0) {
        return queueEntry.recentMessages;
    }
    try {
        return [...memory.getRecentMessages(chatId, 20)].reverse().map((msg) => ({
            messageId: msg.messageId,
            userId: msg.userId,
            displayName: msg.displayName,
            mentions: msg.mentions,
            text: msg.text,
            timestamp: msg.timestamp,
            replyToMessageId: msg.replyToMessageId,
            mediaType: msg.mediaType,
            mediaInfo: msg.mediaInfo,
        }));
    } catch {
        return [];
    }
}

function inferDirectMessageFromChatId(chatId: string): boolean | undefined {
    try {
        const parsed = parseChatId(chatId);
        if (parsed.platform === "onebot") return parsed.rawId.startsWith("private:");
        if (parsed.platform === "telegram") {
            const num = Number(parsed.rawId);
            return Number.isFinite(num) ? num > 0 : undefined;
        }
        return undefined;
    } catch {
        return undefined;
    }
}

function toneGuidanceFor(
    stickinessLevel: AttentionQueueEntry["stickinessLevel"],
    isDirectMessage: boolean,
): string {
    if (isDirectMessage) {
        return "自然口语、直接回应，像平时私聊那样简洁流畅。";
    }
    switch (stickinessLevel) {
        case "CORE":
            return "随意友好、简短口语，像熟络群友直接接话。";
        case "FAMILIAR":
            return "轻松自然、简洁口语。";
        case "ACQUAINTANCE":
            return "礼貌简洁、不端着。";
        default:
            return "自然克制、简短回应。";
    }
}

function buildDirectFastPathDirection(reason: string, isDirectMessage: boolean): string {
    const channelHint = isDirectMessage ? "对方正在私聊直接找你" : `群里有人直接叫住你（${reason}）`;
    return `${channelHint}。请结合最近消息和上下文自然判断是否回复、如何回复；若无需回复可直接写 SESSION_DIGEST 后结束，若需跨群核实或全局规划可调用 memory / dispatch / runtime.elevate()。`;
}

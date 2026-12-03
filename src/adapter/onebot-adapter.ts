/**
 * onebot-adapter.ts — OneBot v11 / NapCat 平台 adapter
 *
 * 通过 WebSocket 连接 NapCat / OneBot 服务，
 * 监听消息并标准化后推入 NotificationCenter。
 */

import type { NotificationCenter } from "../event/notification-center.js";
import type { OneBotConfig } from "../core/config.js";
import type { AdapterConnectionStatus, BackfillOptions, BackfillResult, PlatformAdapter } from "./platform-adapter.js";
import { ConnectionTracker } from "./connection-tracker.js";
import { isNewerThanWatermark, summarizeBackfillNotes } from "./backfill.js";
import type { MediaDownloader } from "../core/media-downloader.js";
import type { StickerSendPolicy } from "../core/sticker-send-policy.js";
import { ensureSupportedFormat } from "../core/vision-processor.js";
import { composeChatId, ensureCompositeId, getRawId, parseChatId } from "../core/chat-id.js";
import {
    extractFirstReplyId,
    extractReplySegmentId,
    formatOneBotRichSegment,
    normalizeMentionTarget as normalizeMentionTargetUtil,
    normalizeMentionTargets as normalizeMentionTargetsUtil,
    summarizeOneBotMessage,
} from "./onebot-message-utils.js";
import { assertNoAccidentalTextMention, outgoingOneBotMentions, validateOneBotMentionTarget } from "../core/onebot-mentions.js";
import { createLogger } from "../core/logger.js";
import { formatQqReaction, qqFaceLabel } from "../core/qq-face.js";
import {
    getOneBotNapCatGuideGroupForAction,
    getOneBotNapCatWriteTarget,
    isAllowedOneBotNapCatAction,
    isBlockedOneBotNapCatAction,
    normalizeOneBotNapCatAction,
} from "../core/onebot-napcat-passthrough.js";
import { WebSocket } from "ws";
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import path from "node:path";

const execFileAsync = promisify(execFile);

function lruGet<K, V>(map: Map<K, V>, key: K): V | undefined {
    if (!map.has(key)) return undefined;
    const value = map.get(key)!;
    map.delete(key);
    map.set(key, value);
    return value;
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
    if (map.has(key)) {
        map.delete(key);
    } else if (map.size >= maxSize) {
        const oldestKey = map.keys().next().value;
        if (oldestKey !== undefined) map.delete(oldestKey);
    }
    map.set(key, value);
}

const log = createLogger("onebot-adapter");

/**
 * 归一化 QQ 图片的 uniqueFileId。
 *
 * QQ 没有 file_unique 时会回退到 `file` 字段，其形如 `{内容MD5}.{扩展名}`。
 * 同一张图（同一 MD5）可能被上报为 `.jpg` / `.png` 等不同扩展名，导致同一贴纸
 * 被当成多个不同的 uniqueFileId 重复记录进贴纸库。这里当值形如「内容散列+扩展名」
 * 时去掉扩展名、统一大写，让同一内容收敛到唯一 key。其它形态（base64、face:/mface: 等）原样返回。
 */
function normalizeQqImageKey(value: string): string {
    const match = value.match(/^([A-Fa-f0-9]{16,})\.[A-Za-z0-9]+$/);
    return match ? match[1].toUpperCase() : value;
}

type ImageAnimationKind = "gif" | "animated-webp" | "apng" | "video";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** 动图标记通常靠近文件头；先只读 64KB，避免为几 MB 的贴纸整块分配 Buffer。 */
const IMAGE_SNIFF_PREFIX_BYTES = 64 * 1024;
/**
 * 块扫描在 64KB 内无法定论时（如 >64KB 的 tEXt / iCCP 把 acTL、ANMF 推到后面），
 * 回退读整个文件一次。设上限避免为超大文件无界分配，超过仍无法定论则按静态图处理。
 */
const IMAGE_SNIFF_FULL_FILE_BYTES = 16 * 1024 * 1024;

/** 块扫描三态：找到动图标记 / 确定没有 / 缓冲区在块中间结束、需要更长缓冲再判。 */
type ChunkScanResult = "found" | "absent" | "inconclusive";

/** 嗅探裁决：conclusive=false 表示 64KB 头部被块截断，需回退读整个文件。 */
type ImageSniffVerdict = {
    kind: Exclude<ImageAnimationKind, "video"> | null;
    conclusive: boolean;
};

type FilePrefix = {
    buffer: Buffer;
    /** 已读到文件末尾（缓冲覆盖整个文件）。 */
    complete: boolean;
};

/** 只读文件头；complete 表示缓冲区就是整个文件。 */
function readFilePrefix(filePath: string, maxBytes: number): FilePrefix | null {
    let fd: number | undefined;
    try {
        fd = openSync(filePath, "r");
        const size = fstatSync(fd).size;
        const bytesToRead = Math.min(size, maxBytes);
        const buffer = Buffer.allocUnsafe(bytesToRead);
        const bytesRead = readSync(fd, buffer, 0, bytesToRead, 0);
        return { buffer: buffer.subarray(0, bytesRead), complete: bytesRead >= size };
    } catch {
        return null;
    } finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            } catch {
                // 已读到的头部仍然有效
            }
        }
    }
}

/**
 * 按文件内容嗅探动图类型。
 *
 * QQ/NapCat 经常把多帧 GIF 落盘成 `.jpg` / `.png` 扩展名，只信扩展名会把动图
 * 当成静态图压成首帧。webm/tgs 是 ffmpeg 容器格式，按扩展名识别即可。
 *
 * 快路径只读 64KB；只有块扫描被截断、无法定论时才回退读整个文件一次。
 */
function sniffImageAnimation(filePath: string): ImageAnimationKind | null {
    const ext = path.extname(filePath).toLowerCase();
    if (ext === ".webm" || ext === ".tgs") return "video";

    const prefix = readFilePrefix(filePath, IMAGE_SNIFF_PREFIX_BYTES);
    if (!prefix) return null;
    const prefixVerdict = sniffImageAnimationBuffer(prefix);
    if (prefixVerdict.conclusive) return prefixVerdict.kind;

    const whole = readFilePrefix(filePath, IMAGE_SNIFF_FULL_FILE_BYTES);
    if (!whole) return null;
    return sniffImageAnimationBuffer(whole).kind;
}

function sniffImageAnimationBuffer({ buffer, complete }: FilePrefix): ImageSniffVerdict {
    if (buffer.length >= 6) {
        const signature = buffer.toString("latin1", 0, 6);
        if (signature === "GIF87a" || signature === "GIF89a") return { kind: "gif", conclusive: true };
    }
    if (buffer.length >= PNG_SIGNATURE.length && buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
        const scan = scanPngChunksBeforeIdat(buffer, "acTL", complete);
        return { kind: scan === "found" ? "apng" : null, conclusive: scan !== "inconclusive" };
    }
    if (buffer.length >= 12
        && buffer.toString("latin1", 0, 4) === "RIFF"
        && buffer.toString("latin1", 8, 12) === "WEBP") {
        const scan = scanWebpChunks(buffer, "ANMF", complete);
        return { kind: scan === "found" ? "animated-webp" : null, conclusive: scan !== "inconclusive" };
    }
    return { kind: null, conclusive: true };
}

/** PNG 的 acTL 必须在 IDAT 之前，逐块扫描避免把压缩数据里的字节误判为 APNG。 */
function scanPngChunksBeforeIdat(buffer: Buffer, chunkType: string, complete: boolean): ChunkScanResult {
    let offset = PNG_SIGNATURE.length;
    while (offset + 8 <= buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const type = buffer.toString("latin1", offset + 4, offset + 8);
        if (type === chunkType) return "found";
        if (type === "IDAT" || type === "IEND") return "absent";
        const next = offset + 12 + length;
        if (next > buffer.length) {
            // 缓冲区停在块中间：前缀不够长，完整文件则说明数据截断/损坏。
            return complete ? "absent" : "inconclusive";
        }
        offset = next;
    }
    // 停在块边界但没有 IDAT/IEND：完整文件是损坏的 PNG，前缀则可能还有下一个块。
    return complete ? "absent" : "inconclusive";
}

/** 逐块扫描 RIFF，确认 ANMF（动画帧）块存在；VP8/VP8L 是静态图的终止标记。 */
function scanWebpChunks(buffer: Buffer, chunkType: string, complete: boolean): ChunkScanResult {
    const containerEnd = 8 + buffer.readUInt32LE(4);
    let offset = 12;
    while (offset + 8 <= buffer.length && offset < containerEnd) {
        const type = buffer.toString("latin1", offset, offset + 4);
        if (type === chunkType) return "found";
        if (type === "VP8 " || type === "VP8L") return "absent";
        const size = buffer.readUInt32LE(offset + 4);
        const next = offset + 8 + size + (size & 1);
        if (next > buffer.length) {
            return complete ? "absent" : "inconclusive";
        }
        offset = next;
    }
    // 已走到 RIFF 声明末尾，或完整文件里块头都不够：确定没有动画帧。
    if (offset >= containerEnd) return "absent";
    return complete ? "absent" : "inconclusive";
}

type OneBotMessageSegment = {
    type: string;
    data?: Record<string, unknown>;
};

type OneBotOutgoingMessage = string | OneBotMessageSegment[];

type OneBotMentionInfo = {
    userId: string;
    rawUserId: string;
    displayName?: string;
    isAll?: boolean;
    isSelf?: boolean;
};

type OneBotIncomingEvent = {
    post_type?: string;
    message_type?: "private" | "group";
    sub_type?: string;
    self_id?: number | string;
    user_id?: number | string;
    group_id?: number | string;
    message_id?: number | string;
    raw_message?: string;
    message?: string | OneBotMessageSegment[];
    sender?: {
        user_id?: number | string;
        nickname?: string;
        card?: string;
    };
    time?: number;
    reply?: {
        message_id?: number | string;
    };
};

type OneBotActionResponse = {
    status?: string;
    retcode?: number;
    data?: unknown;
    message?: string;
    /** NapCat 扩展字段，错误时通常是中文人类可读描述（如"群成员不存在"） */
    wording?: string;
    echo?: string;
};

type OneBotMediaInfo = {
    type: "photo" | "sticker" | "video" | "document" | "audio" | "other";
    url?: string;
    fileId: string;
    uniqueFileId: string;
    fileName?: string;
    mimeType?: string;
    fileSize?: number;
    width?: number;
    height?: number;
    emoji?: string;
    attachments?: OneBotMediaInfo[];
};

export interface OneBotCachedMessageMeta {
    userId?: string;
    displayName?: string;
    text?: string;
    mediaType?: string;
    mediaInfo?: string;
}

export interface OneBotAdapterDependencies {
    hasMessage?: (chatId: string, messageId: string) => boolean;
    getMessageMeta?: (chatId: string, messageId: string) => OneBotCachedMessageMeta | null;
    onFetchedMessage?: (entry: {
        messageId: string;
        chatId: string;
        userId: string;
        displayName: string;
        text: string;
        timestamp: string;
        replyToMessageId?: string;
        mediaType?: string;
        mediaInfo?: string;
        mentions?: OneBotMentionInfo[];
    }) => void;
}

type NormalizedOneBotIncomingMessage = {
    chatId: string;
    userId: string;
    displayName: string;
    username?: string;
    text: string;
    timestamp: string;
    messageId?: string;
    replyToMessageId?: string;
    replyTo?: string;
    replyToUserId?: string;
    replyToText?: string;
    repliedToAgent?: boolean;
    chatTitle?: string;
    chatType?: string;
    isDirectMessage?: boolean;
    mentionsAgent?: boolean;
    mentions?: OneBotMentionInfo[];
    messageSegments?: OneBotMessageSegment[];
    mediaInfo?: OneBotMediaInfo;
    forwardedMessages?: Array<Record<string, unknown>>;
};

/** 构造与实时入站完全一致的 NC 消息载荷（补抓路径复用，避免两套字段漂移） */
function buildOneBotNcMessage(normalized: NormalizedOneBotIncomingMessage): Record<string, unknown> {
    const source = {
        scene: "onebot",
        platform: "onebot",
        chatId: normalized.chatId,
        userId: normalized.userId,
        chatType: normalized.chatType,
        messageId: normalized.messageId,
        replyToMessageId: normalized.replyToMessageId,
    };
    const core: Record<string, unknown> = {
        chatId: normalized.chatId,
        userId: normalized.userId,
        displayName: normalized.displayName,
        username: normalized.username,
        text: normalized.text,
        timestamp: normalized.timestamp,
        messageId: normalized.messageId,
        replyToMessageId: normalized.replyToMessageId,
        ...(normalized.replyTo !== undefined ? { replyTo: normalized.replyTo } : {}),
        ...(normalized.replyToUserId !== undefined ? { replyToUserId: normalized.replyToUserId } : {}),
        ...(normalized.replyToText !== undefined ? { replyToText: normalized.replyToText } : {}),
        ...(normalized.repliedToAgent !== undefined ? { repliedToAgent: normalized.repliedToAgent } : {}),
        ...(normalized.forwardedMessages !== undefined ? { forwardedMessages: normalized.forwardedMessages } : {}),
        chatTitle: normalized.chatTitle,
        chatType: normalized.chatType,
        isDirectMessage: normalized.isDirectMessage,
        mentionsAgent: normalized.mentionsAgent,
        mentions: normalized.mentions,
        messageSegments: normalized.messageSegments,
        mediaInfo: normalized.mediaInfo,
    };

    return {
        type: "nc.message",
        scene: "onebot",
        source,
        ...core,
        payload: {
            scene: "onebot",
            ...core,
            source,
            platformData: {
                originalType: "onebot.message",
                messageSegments: normalized.messageSegments,
                mentions: normalized.mentions,
                ...(normalized.forwardedMessages !== undefined ? { forwardedMessages: normalized.forwardedMessages } : {}),
            },
        },
        _urgent: normalized.isDirectMessage || normalized.mentionsAgent || normalized.repliedToAgent || normalized.replyToMessageId ? true : false,
    };
}

export class OneBotAdapter implements PlatformAdapter {
    readonly platform = "onebot";

    private ws: WebSocket | null = null;
    private started = false;
    private stopRequested = false;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private reconnectAttempts = 0;
    private heartbeatTimer: NodeJS.Timeout | null = null;
    private lastPongAt = 0;
    private readonly connection = new ConnectionTracker("onebot");
    private static readonly RECONNECT_BASE_MS = 1000;
    private static readonly RECONNECT_MAX_MS = 30_000;
    /** 重连次数上限：达到后停止重连，避免 NapCat 永久下线时无限刷日志 */
    private static readonly RECONNECT_MAX_ATTEMPTS = 50;
    /** ws ping 间隔；NapCat 侧不一定主动 ping，半开连接只能靠自己探活 */
    private static readonly HEARTBEAT_INTERVAL_MS = 30_000;
    /** 超过该时长没有任何回应（pong 或消息）即认为连接已死 */
    private static readonly HEARTBEAT_TIMEOUT_MS = 90_000;
    /** 某会话拉历史失败后的冷却时长（避免反复触发会弄崩连接的 action） */
    private static readonly HISTORY_FAILURE_COOLDOWN_MS = 60 * 60_000;
    private static readonly HISTORY_FAILURE_COOLDOWN_MAX = 2000;
    private static readonly GROUP_NAME_CACHE_MAX = 2000;
    private static readonly USER_NICK_CACHE_MAX = 5000;
    private static readonly GROUP_CARD_CACHE_MAX = 5000;
    private static readonly REMOTE_MEDIA_TIMEOUT_MS = 20_000;
    private static readonly REMOTE_MEDIA_MAX_BYTES = 25 * 1024 * 1024;
    /** chatId → 冷却截止时间 */
    private readonly historyFailureCooldown = new Map<string, number>();
    private readonly pending = new Map<string, { resolve: (v: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
    private readonly mutedChats = new Map<string, number>();
    /** 缓存群名：groupId → group_name
    * OneBot get_group_info 返回 group_name 字段
    * 群管理员改名后通过 notice 事件更新
    */
    private readonly groupNameCache = new Map<string, string>();
    /** 缓存用户昵称：userId → nickname
    * OneBot get_stranger_info / get_friend_list 返回 nickname 字段
    */
    private readonly userNickCache = new Map<string, string>();
    /** 群名片按群隔离缓存：`${groupId}:${userId}` → card，避免单群名片污染全局昵称 */
    private readonly groupCardCache = new Map<string, string>();
    /** 平台侧管理员禁言状态：chatId → 解封时间戳 (ms) */
    private readonly platformBannedChats = new Map<string, number>();
    /** 最近消息摘要缓存：`${chatId}:${messageId}` 或 `id:${messageId}` → 消息摘要（用于快速解析引用回复与表态归属） */
    private readonly recentMessageMetaCache = new Map<string, OneBotCachedMessageMeta>();
    private readonly recalledMessageKeys = new Set<string>();
    private static readonly RECENT_MESSAGE_CACHE_LIMIT = 2000;
    /** in-flight 去重：同 ID 并发 fetch 时复用 promise，完成后从 map 删除 */
    private readonly inflightGroupNameFetch = new Map<string, Promise<string | undefined>>();
    private readonly inflightUserNickFetch = new Map<string, Promise<string | undefined>>();

    constructor(
        private config: OneBotConfig,
        private nc: NotificationCenter,
        private mediaDownloader?: MediaDownloader,
        private personaName: string = "我",
        private stickerPolicy?: StickerSendPolicy,
        private dependencies?: OneBotAdapterDependencies,
    ) {}

    async start(): Promise<void> {
        if (this.started) return;
        if (!this.config.wsUrl) throw new Error("onebot.ws_url is required");
        if (!this.config.selfId) throw new Error("onebot.self_id is required");

        this.stopRequested = false;
        this.reconnectAttempts = 0;
        try {
            await this.connect();
        } catch (err) {
            // 首次连接失败也要进入自动重连，否则要人工重启进程才能恢复。
            // close 事件通常会安排重连；这里兜住 close 没触发的情况。
            if (!this.stopRequested && !this.reconnectTimer) {
                this.scheduleReconnect();
            }
            throw err;
        }

        // 连接成功后预加载 peer 名称（whitelist 开启时只拉名单内 peer）
        this.prefetchPeerNames();
    }

    getConnectionStatus(): AdapterConnectionStatus {
        return this.connection.snapshot();
    }

    /**
     * 补抓离线期间漏掉的消息。
     *
     * NapCat 在我们 WS 断开期间不会缓存消息，只能主动拉历史：
     * 群聊用 get_group_msg_history，私聊用 get_friend_msg_history（NapCat 扩展，
     * 非标准 OneBot v11，旧版本可能不支持 —— 失败时记进 notes 而不是抛错）。
     *
     * 精度限制：OneBot 的 message_id 不保证单调递增，分页游标是 message_seq，
     * 所以这里只做"拉最近 N 条 + 按时间和水位线过滤"的近似补齐，
     * 真正的去重依赖 message_log 的 (chat_id, message_id) 主键。
     */
    async fetchMissedMessages(options: BackfillOptions): Promise<BackfillResult> {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            return { chats: 0, messages: 0, notes: ["onebot adapter 未连接"] };
        }

        const notes: string[] = [];
        let chatsTouched = 0;
        let delivered = 0;
        const chatIds = options.knownChatIds.slice(0, options.maxChats);

        for (const chatId of chatIds) {
            // 曾经拉挂过的会话进入冷却：NapCat 对某些会话的 get_group_msg_history
            // 会超时并把 ws 带崩，反复重试等于反复自杀。
            const cooldownUntil = lruGet(this.historyFailureCooldown, chatId) ?? 0;
            if (cooldownUntil > Date.now()) {
                notes.push(`${chatId} 处于拉历史冷却中（上次失败），跳过`);
                continue;
            } else if (cooldownUntil > 0) {
                this.historyFailureCooldown.delete(chatId);
            }

            const watermark = options.getWatermark(chatId);
            const rawId = getRawId(chatId);
            const isGroup = rawId.startsWith("group:");
            const isPrivate = rawId.startsWith("private:");
            if (!isGroup && !isPrivate) continue;

            const peerId = rawId.slice(rawId.indexOf(":") + 1);
            if (!peerId) continue;

            let chatDelivered = 0;
            try {
                const action = isGroup ? "get_group_msg_history" : "get_friend_msg_history";
                const params: Record<string, unknown> = isGroup
                    ? { group_id: Number(peerId) || peerId, count: options.maxMessagesPerChat, reverse_order: false }
                    : { user_id: Number(peerId) || peerId, count: options.maxMessagesPerChat, reverse_order: false };

                const result = await this.callAction(action, params) as Record<string, unknown>;
                const data = (result?.data ?? result) as Record<string, unknown> | unknown[];
                const rawMessages = Array.isArray(data)
                    ? data
                    : Array.isArray((data as Record<string, unknown>)?.messages)
                        ? (data as Record<string, unknown>).messages as unknown[]
                        : [];
                if (rawMessages.length === 0) continue;

                // 历史接口返回旧→新或新→旧不统一，统一按 time 正序
                const sorted = [...rawMessages].sort((left, right) =>
                    Number((left as Record<string, unknown>)?.time ?? 0) - Number((right as Record<string, unknown>)?.time ?? 0)
                );

                for (const raw of sorted) {
                    const event = raw as OneBotIncomingEvent;
                    // 历史条目缺少 post_type / self_id，补齐后复用同一套标准化逻辑
                    const patched: OneBotIncomingEvent = {
                        ...event,
                        post_type: "message",
                        self_id: this.config.selfId,
                        message_type: event.message_type ?? (isGroup ? "group" : "private"),
                        group_id: isGroup ? (event.group_id ?? peerId) : event.group_id,
                    } as OneBotIncomingEvent;

                    // 自己发的消息不补抓
                    if (String(patched.user_id ?? patched.sender?.user_id ?? "") === String(this.config.selfId)) continue;

                    const normalized = await this.normalizeIncomingMessage(patched, { skipRemoteFetch: true });
                    if (!normalized || !normalized.messageId || !normalized.text) continue;
                    if (normalized.chatId !== chatId) continue;
                    if (!isNewerThanWatermark(
                        { messageId: normalized.messageId, timestamp: normalized.timestamp },
                        watermark,
                        "timestamp",
                        options.since,
                    )) continue;

                    options.deliver(buildOneBotNcMessage(normalized));
                    chatDelivered++;
                    if (chatDelivered >= options.maxMessagesPerChat) break;
                }
            } catch (err) {
                notes.push(`${chatId} 拉历史失败: ${String(err).slice(0, 120)}`);
                lruSet(
                    this.historyFailureCooldown,
                    chatId,
                    Date.now() + OneBotAdapter.HISTORY_FAILURE_COOLDOWN_MS,
                    OneBotAdapter.HISTORY_FAILURE_COOLDOWN_MAX,
                );
                // 连接已断开就别继续遍历剩下的会话了：每个都会立刻失败，
                // 只是把日志刷满并拖长整轮耗时。等重连后的触发再补。
                if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
                    notes.push("websocket 已断开，放弃本轮剩余会话（重连后会重新触发）");
                    break;
                }
                continue;
            }

            if (chatDelivered > 0) {
                chatsTouched++;
                delivered += chatDelivered;
                log.info("OneBot 补抓会话", { chatId, delivered: chatDelivered });
            }
        }

        return { chats: chatsTouched, messages: delivered, notes: summarizeBackfillNotes(notes) };
    }

    /** 手动重连：立即断开重连，重置退避计数 */
    async reconnect(): Promise<void> {
        log.info("OneBotAdapter 手动重连");
        this.stopRequested = false;
        this.clearReconnectTimer();
        this.stopHeartbeat();
        this.reconnectAttempts = 0;
        this.connection.resetAttempts();

        const ws = this.ws;
        this.ws = null;
        this.started = false;
        if (ws) {
            // 换掉 close 监听，避免旧连接的 close 又排一次自动重连
            ws.removeAllListeners();
            // ws 在 CONNECTING 状态 terminate() 时会异步发出 error；必须保留消费器，
            // 否则 Dashboard 手动重连会触发进程级 unhandled error。
            ws.on("error", (err) => {
                log.debug("OneBotAdapter 手动重连时旧连接关闭", { error: String(err) });
            });
            try {
                ws.terminate();
            } catch (err) {
                log.debug("OneBotAdapter 手动重连时关闭旧连接失败", { error: String(err) });
            }
            this.drainPending();
        }

        await this.connect();
        this.prefetchPeerNames();
    }

    private connect(): Promise<void> {
        return new Promise<void>((resolve, reject) => {
            const isReconnect = this.reconnectAttempts > 0;
            let settled = false;
            this.connection.markConnecting(this.config.wsUrl);
            const wsOpts = this.config.accessToken
                ? { headers: { Authorization: `Bearer ${this.config.accessToken}` } }
                : undefined;
            const ws = new WebSocket(this.config.wsUrl, wsOpts);
            this.ws = ws;

            const settle = (fn: () => void) => {
                if (settled) return;
                settled = true;
                fn();
            };

            ws.once("open", () => {
                this.started = true;
                this.reconnectAttempts = 0;
                this.connection.markConnected(`${this.config.wsUrl} (self ${this.config.selfId})`);
                this.startHeartbeat(ws);
                if (isReconnect) {
                    log.info("OneBotAdapter 重连成功", { wsUrl: this.config.wsUrl });
                } else {
                    log.info("OneBotAdapter 已连接", { wsUrl: this.config.wsUrl, selfId: this.config.selfId });
                }
                settle(resolve);
            });

            ws.on("error", (err) => {
                if (!this.stopRequested) {
                    this.connection.markDisconnected(String(err));
                }
                if (settled) {
                    log.warn("OneBot websocket 运行时错误", { error: String(err) });
                } else if (isReconnect) {
                    log.warn("OneBotAdapter 重连失败", { error: String(err) });
                }
                // 无论首连还是重连都要 settle：否则 scheduleReconnect 里 await 的
                // promise 永远悬挂。重连的实际重试由 close 处理器负责。
                settle(() => reject(err instanceof Error ? err : new Error(String(err))));
            });

            ws.on("pong", () => {
                this.lastPongAt = Date.now();
            });

            ws.on("message", (data) => {
                this.lastPongAt = Date.now();
                try {
                    this.handleWsMessage(String(data));
                } catch (err) {
                    log.warn("处理 OneBot 消息失败", { error: String(err) });
                }
            });

            ws.on("close", (code, reason) => {
                if (this.ws === ws) this.ws = null;
                this.started = false;
                this.stopHeartbeat();
                this.drainPending();
                settle(() => reject(new Error(`OneBot websocket closed before open (code ${code})`)));
                if (this.stopRequested) {
                    this.connection.markStopped();
                    log.info("OneBot websocket 已关闭");
                    return;
                }
                this.connection.markDisconnected(`closed code=${code} reason=${String(reason ?? "")}`.trim());
                log.warn("OneBot websocket 已断开，将自动重连", { code });
                this.scheduleReconnect();
            });
        });
    }

    /**
     * ws 探活：定期 ping，若长时间没有任何回应就主动 terminate 触发重连。
     *
     * 半开连接（TCP 还在但对端已死）不会触发 close，没有探活就会静默失联。
     */
    private startHeartbeat(ws: WebSocket): void {
        this.stopHeartbeat();
        this.lastPongAt = Date.now();
        this.heartbeatTimer = setInterval(() => {
            if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) return;

            if (Date.now() - this.lastPongAt > OneBotAdapter.HEARTBEAT_TIMEOUT_MS) {
                log.warn("OneBot websocket 心跳超时，主动断开重连", {
                    silentMs: Date.now() - this.lastPongAt,
                });
                this.connection.markDisconnected("心跳超时");
                try {
                    ws.terminate();
                } catch (err) {
                    log.debug("OneBot 心跳超时 terminate 失败", { error: String(err) });
                }
                return;
            }

            try {
                ws.ping();
            } catch (err) {
                log.debug("OneBot ping 失败", { error: String(err) });
            }
        }, OneBotAdapter.HEARTBEAT_INTERVAL_MS);
        if (this.heartbeatTimer.unref) this.heartbeatTimer.unref();
    }

    private stopHeartbeat(): void {
        if (!this.heartbeatTimer) return;
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
    }

    private clearReconnectTimer(): void {
        if (!this.reconnectTimer) return;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
    }

    private drainPending(): void {
        for (const [echo, pending] of this.pending.entries()) {
            clearTimeout(pending.timer);
            pending.reject(new Error(`OneBot websocket closed before response: ${echo}`));
            this.pending.delete(echo);
        }
    }

    private scheduleReconnect(): void {
        if (this.stopRequested || this.reconnectTimer) return;
        this.reconnectAttempts++;
        if (this.reconnectAttempts > OneBotAdapter.RECONNECT_MAX_ATTEMPTS) {
            log.error(
                `OneBotAdapter 重连次数超过上限 ${OneBotAdapter.RECONNECT_MAX_ATTEMPTS}，停止重连`,
            );
            return;
        }
        const base = Math.min(
            OneBotAdapter.RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts - 1),
            OneBotAdapter.RECONNECT_MAX_MS,
        );
        // ±20% jitter：避免多个 bot 同时断网后同步重连（thundering herd）
        const delay = Math.round(base * (0.8 + Math.random() * 0.4));
        this.connection.markRetryScheduled(this.reconnectAttempts, delay);
        log.info(
            `OneBotAdapter 将在 ${delay}ms 后重连 (第 ${this.reconnectAttempts}/${OneBotAdapter.RECONNECT_MAX_ATTEMPTS} 次)`,
        );
        this.reconnectTimer = setTimeout(async () => {
            this.reconnectTimer = null;
            if (this.stopRequested) return;
            try {
                await this.connect();
                this.prefetchPeerNames();
            } catch {
                // 连接失败由 close 处理器重新排程；这里只吞掉 rejection，
                // 避免变成 unhandled rejection。
                if (!this.stopRequested && !this.reconnectTimer) {
                    this.scheduleReconnect();
                }
            }
        }, delay);
        if (this.reconnectTimer.unref) this.reconnectTimer.unref();
    }

    async stop(): Promise<void> {
        this.stopRequested = true;
        this.clearReconnectTimer();
        this.stopHeartbeat();
        this.connection.markStopped();
        if (!this.ws) return;
        this.ws.close();
        this.ws = null;
        this.started = false;
    }

    /**
     * 连接成功后预加载群组名称和私聊用户昵称。
     * whitelist 开启时只缓存名单内的 peer，避免在大量群里启动时拉一堆冗余数据。
     * 异步执行，不阻塞 start()。
     */
    private prefetchPeerNames(): void {
        const wl = this.config.whitelist;
        const whitelistEnabled = wl?.enabled === true;
        const wlGroups = whitelistEnabled ? new Set((wl?.groups ?? []).map(String)) : null;
        const wlUsers = whitelistEnabled ? new Set((wl?.users ?? []).map(String)) : null;

        (async () => {
            try {
                const groupListData = await this.callAction("get_group_list", {});
                if (Array.isArray(groupListData)) {
                    let cached = 0;
                    for (const item of groupListData) {
                        const g = (item ?? {}) as Record<string, unknown>;
                        const gid = String(g.group_id ?? "");
                        const gname = String(g.group_name ?? "");
                        if (!gid || !gname) continue;
                        if (wlGroups && !wlGroups.has(gid)) continue;
                        lruSet(this.groupNameCache, gid, gname, OneBotAdapter.GROUP_NAME_CACHE_MAX);
                        cached++;
                    }
                    log.info("预加载群列表完成", { total: groupListData.length, cached, whitelistEnabled });
                }
            } catch (err) {
                log.warn("预加载群列表失败", { error: String(err) });
            }

            try {
                const friendListData = await this.callAction("get_friend_list", {});
                if (Array.isArray(friendListData)) {
                    let cached = 0;
                    for (const item of friendListData) {
                        const f = (item ?? {}) as Record<string, unknown>;
                        const uid = String(f.user_id ?? "");
                        const nick = String(f.nickname ?? "");
                        if (!uid || !nick) continue;
                        if (wlUsers && !wlUsers.has(uid)) continue;
                        lruSet(this.userNickCache, uid, nick, OneBotAdapter.USER_NICK_CACHE_MAX);
                        cached++;
                    }
                    log.info("预加载好友列表完成", { total: friendListData.length, cached, whitelistEnabled });
                }
            } catch (err) {
                log.warn("预加载好友列表失败", { error: String(err) });
            }
        })();
    }

    canHandle(method: string): boolean {
        return method.startsWith("onebot.") || method.startsWith("qq.");
    }

    getWriteMethods(): string[] {
        return [
            "onebot.sendMessage",
            "onebot.sendAt",
            "onebot.sendText",
            "onebot.sendMedia",
            "onebot.sendFile",
            "onebot.sendSticker",
            "onebot.sendFace",
            "onebot.sendTyping",
            "onebot.sendReaction",
            "onebot.pokeUser",
            "onebot.deleteMessages",
            "qq.sendMessage",
            "qq.sendAt",
            "qq.sendText",
            "qq.sendMedia",
            "qq.sendFile",
            "qq.sendSticker",
            "qq.sendFace",
            "qq.sendTyping",
            "qq.sendReaction",
            "qq.pokeUser",
            "qq.deleteMessages",
        ];
    }

    formatMention(rawUserId: string, _username?: string): string | undefined {
        const userId = normalizeMentionTargetUtil(rawUserId);
        return userId ? `[CQ:at,qq=${userId}]` : undefined;
    }

    async markAsRead(chatId: string): Promise<void> {
        // NapCat 支持按 chat 类型分发的已读接口；失败时静默吞掉避免污染上层逻辑。
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        try {
            const parsed = parseChatId(chatId);
            if (parsed.groupId != null) {
                await this.callAction("mark_group_msg_as_read", { group_id: Number(parsed.groupId) });
            } else if (parsed.rawId.startsWith("private:")) {
                const userId = parsed.rawId.slice("private:".length);
                await this.callAction("mark_private_msg_as_read", { user_id: Number(userId) });
            }
        } catch (err) {
            log.debug("markAsRead 失败（已忽略）", { chatId, error: String(err) });
        }
    }

    muteChat(chatId: string, hours: number): void {
        const h = Number.isFinite(hours) && hours > 0 ? hours : 1;
        const expiryMs = Date.now() + h * 3600_000;
        this.mutedChats.set(chatId, expiryMs);
        log.info("muteChat (onebot)", { chatId, hours: h, expiryMs });
    }

    unmuteChat(chatId: string): void {
        this.mutedChats.delete(chatId);
        log.info("unmuteChat (onebot)", { chatId });
    }

    getMutedChats(): Array<{ chatId: string; expiry: number; remaining: string }> {
        const now = Date.now();
        const result: Array<{ chatId: string; expiry: number; remaining: string }> = [];
        for (const [chatId, expiry] of this.mutedChats.entries()) {
            if (expiry <= now) {
                this.mutedChats.delete(chatId);
                continue;
            }
            const mins = Math.max(1, Math.ceil((expiry - now) / 60000));
            result.push({ chatId, expiry, remaining: `${mins}m` });
        }
        return result;
    }

    isChatMuted(chatId: string): boolean {
        const expiry = this.mutedChats.get(chatId);
        if (!expiry) return false;
        if (expiry <= Date.now()) {
            this.mutedChats.delete(chatId);
            return false;
        }
        return true;
    }

    private isPlatformBanned(chatId: string): boolean {
        const expiry = this.platformBannedChats.get(chatId);
        if (!expiry) return false;
        if (expiry <= Date.now()) {
            this.platformBannedChats.delete(chatId);
            return false;
        }
        return true;
    }

    /**
     * 解析 OneBot 会话目标：支持完整复合 ID、group:/private: 前缀，以及已缓存群/好友的裸数字兜底。
     */
    private resolveOneBotChatId(raw: unknown): string {
        const input = String(raw ?? "").trim();
        if (!input) return ensureCompositeId("onebot", "");
        if (input.startsWith("onebot:group:") || input.startsWith("onebot:private:")) {
            return input;
        }
        if (input.startsWith("group:") || input.startsWith("private:")) {
            return `onebot:${input}`;
        }
        const stripped = input.startsWith("onebot:") ? input.slice("onebot:".length).trim() : input;
        if (/^\d+$/.test(stripped)) {
            if (this.groupNameCache.has(stripped)) return `onebot:group:${stripped}`;
            if (this.userNickCache.has(stripped)) return `onebot:private:${stripped}`;
        }
        return ensureCompositeId("onebot", input);
    }

    private rememberMessageMeta(chatId: string | undefined, messageId: string | undefined, meta: OneBotCachedMessageMeta): void {
        const cleanId = String(messageId ?? "").trim();
        if (!cleanId) return;
        const setBounded = (key: string) => {
            if (this.recentMessageMetaCache.has(key)) this.recentMessageMetaCache.delete(key);
            this.recentMessageMetaCache.set(key, meta);
            while (this.recentMessageMetaCache.size > OneBotAdapter.RECENT_MESSAGE_CACHE_LIMIT) {
                const oldest = this.recentMessageMetaCache.keys().next().value;
                if (oldest === undefined) break;
                this.recentMessageMetaCache.delete(oldest);
            }
        };
        if (chatId) setBounded(`${chatId}:${cleanId}`);
        setBounded(`id:${cleanId}`);
    }

    private evictRecalledMessageMeta(chatId: string, messageId: string): void {
        const cleanId = messageId.trim();
        if (!cleanId) return;
        this.recentMessageMetaCache.delete(`${chatId}:${cleanId}`);
        this.recentMessageMetaCache.delete(`id:${cleanId}`);
        const addBounded = (key: string) => {
            if (this.recalledMessageKeys.has(key)) this.recalledMessageKeys.delete(key);
            this.recalledMessageKeys.add(key);
            while (this.recalledMessageKeys.size > OneBotAdapter.RECENT_MESSAGE_CACHE_LIMIT * 2) {
                const oldest = this.recalledMessageKeys.values().next().value;
                if (oldest === undefined) break;
                this.recalledMessageKeys.delete(oldest);
            }
        };
        addBounded(`${chatId}:${cleanId}`);
        addBounded(`id:${cleanId}`);
    }

    private isRecalledMessage(chatId: string | undefined, messageId: string): boolean {
        const cleanId = messageId.trim();
        if (!cleanId) return false;
        if (chatId) return this.recalledMessageKeys.has(`${chatId}:${cleanId}`);
        return this.recalledMessageKeys.has(`id:${cleanId}`);
    }

    private lookupCachedMessageMeta(chatId: string | undefined, messageId: string): OneBotCachedMessageMeta | undefined {
        const cleanId = messageId.trim();
        if (!cleanId) return undefined;
        if (this.isRecalledMessage(chatId, cleanId)) return undefined;
        if (chatId) {
            const byChat = this.recentMessageMetaCache.get(`${chatId}:${cleanId}`);
            if (byChat) return byChat;
            const fromDeps = this.dependencies?.getMessageMeta?.(chatId, cleanId);
            if (fromDeps) {
                this.rememberMessageMeta(chatId, cleanId, fromDeps);
                return fromDeps;
            }
        }
        return this.recentMessageMetaCache.get(`id:${cleanId}`);
    }

    async handleCall(method: string, args: unknown[]): Promise<unknown> {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            throw new Error("OneBotAdapter is not started");
        }

        const writeMethods = new Set(this.getWriteMethods());
        if (writeMethods.has(method)) {
            const chatId = this.resolveOneBotChatId(args[0]);
            if (this.isChatMuted(chatId)) {
                throw new Error(`[禁言中] 你在该聊天已被 /mute，所有发送操作已被抑制。`);
            }
            if (method !== "onebot.deleteMessages" && method !== "qq.deleteMessages"
                && method !== "onebot.sendTyping" && method !== "qq.sendTyping"
                && this.isPlatformBanned(chatId)) {
                throw new Error(`[群禁言中] 当前账号在该群正处于 QQ 群管理员禁言状态，无法发送消息。`);
            }
        }

        switch (method) {
            case "onebot.getMessage":
            case "qq.getMessage": {
                const messageId = String(args[0] ?? "").trim();
                if (!messageId) throw new Error("onebot.getMessage: messageId is required");
                return this.getMessage(messageId);
            }
            case "onebot.getHistory":
            case "qq.getHistory": {
                const chatId = this.resolveOneBotChatId(args[0]);
                const rawCount = typeof args[1] === "number" ? args[1] : Number(args[1] ?? 20);
                const count = Number.isFinite(rawCount) ? Math.min(Math.max(Math.trunc(rawCount), 1), 100) : 20;
                return this.getHistory(chatId, count);
            }
            case "onebot.getForwardMessage":
            case "qq.getForwardMessage": {
                const forwardId = String(args[0] ?? "").trim();
                if (!forwardId) throw new Error("onebot.getForwardMessage: forwardId is required");
                return this.getForwardMessage(forwardId);
            }
            case "onebot.callApi":
            case "qq.callApi": {
                const action = String(args[0] ?? "").trim();
                const rawParams = args[1];
                const params = rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
                    ? rawParams as Record<string, unknown>
                    : {};
                return this.callNapCatNativeAction(action, params);
            }
            case "onebot.sendMessage":
            case "qq.sendMessage": {
                const chatId = this.resolveOneBotChatId(args[0]);
                const message = this.normalizeOutgoingMessageArg(args[1]);
                const opts = (args[2] ?? {}) as Record<string, unknown>;
                await this.applyHumanizedDelay(chatId, summarizeOneBotMessage(message).length);
                return this.sendMessage(chatId, message, opts);
            }
            case "onebot.sendAt":
            case "qq.sendAt": {
                const chatId = this.resolveOneBotChatId(args[0]);
                const userIds = normalizeMentionTargetsUtil(args[1]);
                if (userIds.length === 0) throw new Error("onebot.sendAt: userId is required");
                const text = typeof args[2] === "string" ? args[2] : "";
                const opts = (args[3] ?? {}) as Record<string, unknown>;
                await this.applyHumanizedDelay(chatId, text.length);
                return this.sendAt(chatId, userIds, text, opts);
            }
            case "onebot.sendText":
            case "qq.sendText": {
                const chatId = this.resolveOneBotChatId(args[0]);
                const text = String(args[1] ?? "");
                const opts = (args[2] ?? {}) as Record<string, unknown>;
                await this.applyHumanizedDelay(chatId, text.length);
                return this.sendMessage(chatId, text, opts);
            }
            case "onebot.sendMedia":
            case "qq.sendMedia": {
                const chatId = this.resolveOneBotChatId(args[0]);
                const media = (args[1] ?? {}) as Record<string, unknown>;
                const opts = (args[2] ?? {}) as Record<string, unknown>;
                const caption = typeof media.caption === "string" ? media.caption : "";
                await this.applyHumanizedDelay(chatId, caption.length);
                return this.sendMedia(chatId, media, opts);
            }
            case "onebot.sendFile":
            case "qq.sendFile": {
                const chatId = this.resolveOneBotChatId(args[0]);
                const filePath = String(args[1] ?? "");
                const opts = (args[2] ?? {}) as Record<string, unknown>;
                const caption = typeof opts.caption === "string" ? opts.caption : "";
                await this.applyHumanizedDelay(chatId, caption.length);
                return this.sendFile(chatId, filePath, opts);
            }
            case "onebot.sendSticker":
            case "qq.sendSticker": {
                const chatId = this.resolveOneBotChatId(args[0]);
                const sticker = args[1];
                const opts = (args[2] ?? {}) as Record<string, unknown>;
                const caption = typeof opts.caption === "string" ? opts.caption : "";
                await this.applyHumanizedDelay(chatId, caption.length);
                return this.sendSticker(chatId, sticker, opts);
            }
            case "onebot.searchStickers":
            case "qq.searchStickers": {
                if (!this.stickerPolicy) throw new Error("onebot.searchStickers: stickerPolicy not injected into OneBotAdapter");
                const query = (args[0] ?? {}) as Record<string, unknown>;
                return this.stickerPolicy.searchStickers({
                    emoji: typeof query.emoji === "string" || Array.isArray(query.emoji) ? (query.emoji as string | string[]) : undefined,
                    keywords: typeof query.keywords === "string" || Array.isArray(query.keywords) ? (query.keywords as string | string[]) : undefined,
                    limit: typeof query.limit === "number" && Number.isFinite(query.limit) ? query.limit : undefined,
                });
            }
            case "onebot.sendFace":
            case "qq.sendFace": {
                const chatId = this.resolveOneBotChatId(args[0]);
                const faceId = String(args[1] ?? "").trim();
                const opts = (args[2] ?? {}) as Record<string, unknown>;
                await this.applyHumanizedDelay(chatId, 0);
                return this.sendFace(chatId, faceId, opts);
            }
            case "onebot.deleteMessages":
            case "qq.deleteMessages": {
                const chatId = this.resolveOneBotChatId(args[0]);
                const ids = Array.isArray(args[1]) ? args[1].map(id => String(id)).filter(Boolean) : [];
                return this.deleteMessages(chatId, ids);
            }
            case "onebot.sendReaction":
            case "qq.sendReaction": {
                // chatId 仅用于 handleCall 顶部的 mute 拦截；set_msg_emoji_like 本身不需要 chat 范围
                const messageId = String(args[1] ?? "").trim();
                const emoji = String(args[2] ?? "").trim();
                if (!messageId) throw new Error("onebot.sendReaction: messageId is required");
                if (!emoji) throw new Error("onebot.sendReaction: emoji is required");
                return this.callAction("set_msg_emoji_like", {
                    message_id: /^-?\d+$/.test(messageId) ? Number(messageId) : messageId,
                    emoji_id: emoji,
                });
            }
            case "onebot.pokeUser":
            case "qq.pokeUser": {
                const chatId = this.resolveOneBotChatId(args[0]);
                const parsed = parseChatId(chatId);
                if (parsed.groupId != null) {
                    const targetUserId = normalizeMentionTargetUtil(args[1]);
                    if (!targetUserId || targetUserId === "all") {
                        throw new Error("onebot.pokeUser: 群聊戳一戳需要指定有效的 userId");
                    }
                    return this.callAction("group_poke", {
                        group_id: Number(parsed.groupId),
                        user_id: /^-?\d+$/.test(targetUserId) ? Number(targetUserId) : targetUserId,
                    });
                }
                if (parsed.rawId.startsWith("private:")) {
                    const peerUserId = parsed.rawId.slice("private:".length);
                    const explicitUserId = args[1] != null ? normalizeMentionTargetUtil(args[1]) : "";
                    const targetUserId = explicitUserId || peerUserId;
                    if (!targetUserId || targetUserId === "all") {
                        throw new Error("onebot.pokeUser: 私聊戳一戳需要有效的 userId");
                    }
                    return this.callAction("friend_poke", {
                        user_id: /^-?\d+$/.test(targetUserId) ? Number(targetUserId) : targetUserId,
                    });
                }
                throw new Error(
                    `Unsupported onebot chatId "${chatId}": 群聊请使用 "onebot:group:<群号>"，私聊请使用 "onebot:private:<QQ号>"`,
                );
            }
            case "onebot.getChatMembers":
            case "qq.getChatMembers": {
                const chatId = this.resolveOneBotChatId(args[0]);
                const parsed = parseChatId(chatId);
                if (parsed.groupId == null) {
                    throw new Error("onebot.getChatMembers: 仅支持群聊");
                }
                return this.callAction("get_group_member_list", { group_id: Number(parsed.groupId) });
            }
            case "onebot.sendTyping":
            case "qq.sendTyping": {
                const rawChatId = String(args[0] ?? "").trim();
                if (!rawChatId) return null;
                try {
                    const chatId = this.resolveOneBotChatId(rawChatId);
                    const parsed = parseChatId(chatId);
                    if (parsed.rawId.startsWith("private:")) {
                        const userId = parsed.rawId.slice("private:".length);
                        await this.callAction("set_input_status", {
                            user_id: Number(userId) || userId,
                            event_type: 1,
                        });
                    }
                } catch {
                    // 群聊无 typing、部分后端不支持 set_input_status，静默忽略
                }
                return null;
            }
            case "onebot.downloadMedia":
            case "qq.downloadMedia": {
                const mediaRef = String(args[0] ?? "");
                if (!mediaRef) throw new Error("onebot.downloadMedia: mediaRef is required");
                const hintChatId = typeof args[1] === "string" && args[1].trim() ? this.resolveOneBotChatId(args[1]) : undefined;
                const hintMessageId = args[2] != null && String(args[2]).trim() ? String(args[2]).trim() : undefined;
                const buffer = await this.downloadMedia({ chatId: hintChatId, messageId: hintMessageId }, mediaRef);
                return {
                    buffer: buffer.toString("base64"),
                    size: buffer.length,
                };
            }
            default:
                {
                    const nativeAction = this.nativeActionFromMethod(method);
                    if (nativeAction) {
                        const rawParams = args[0];
                        const params = rawParams && typeof rawParams === "object" && !Array.isArray(rawParams)
                            ? rawParams as Record<string, unknown>
                            : {};
                        return this.callNapCatNativeAction(nativeAction, params);
                    }
                }
                throw new Error(`Unsupported OneBot method: ${method}`);
        }
    }

    private nativeActionFromMethod(method: string): string | undefined {
        if (method.startsWith("onebot.")) return normalizeOneBotNapCatAction(method.slice("onebot.".length));
        if (method.startsWith("qq.")) return normalizeOneBotNapCatAction(method.slice("qq.".length));
        return undefined;
    }

    private async getMessage(messageId: string): Promise<unknown> {
        if (this.isRecalledMessage(undefined, messageId)) {
            throw new Error(`消息 ${messageId} 已被发送者撤回`);
        }
        const id = /^-?\d+$/.test(messageId) ? Number(messageId) : messageId;
        const result = await this.callAction("get_msg", { message_id: id }) as Record<string, unknown>;
        const data = (result?.data ?? result) as Record<string, unknown>;
        return this.enrichOneBotMessageRecord(data);
    }

    private async getHistory(chatId: string, count: number): Promise<Record<string, unknown>[]> {
        const parsed = parseChatId(chatId);
        let action: string;
        let params: Record<string, unknown>;
        if (parsed.groupId != null) {
            action = "get_group_msg_history";
            params = { group_id: Number(parsed.groupId) || parsed.groupId, count, reverse_order: false };
        } else if (parsed.rawId.startsWith("private:")) {
            const userId = parsed.rawId.slice("private:".length);
            action = "get_friend_msg_history";
            params = { user_id: Number(userId) || userId, count, reverse_order: false };
        } else {
            throw new Error(
                `Unsupported onebot chatId "${chatId}": 群聊请使用 "onebot:group:<群号>"，私聊请使用 "onebot:private:<QQ号>"`,
            );
        }

        const result = await this.callAction(action, params) as Record<string, unknown> | unknown[];
        const unwrapped = Array.isArray(result)
            ? result
            : Array.isArray((result as Record<string, unknown>)?.messages)
                ? (result as Record<string, unknown>).messages as unknown[]
                : Array.isArray(((result as Record<string, unknown>)?.data as Record<string, unknown>)?.messages)
                    ? ((result as Record<string, unknown>).data as Record<string, unknown>).messages as unknown[]
                    : Array.isArray((result as Record<string, unknown>)?.data)
                        ? (result as Record<string, unknown>).data as unknown[]
                        : [];
        const visible = unwrapped.filter((item) => {
            if (!item || typeof item !== "object") return false;
            const rec = item as Record<string, unknown>;
            if (rec.recalled === true) return false;
            const msgId = String(rec.message_id ?? rec.real_id ?? "").trim();
            if (msgId && this.isRecalledMessage(chatId, msgId)) return false;
            return true;
        });
        const sorted = [...visible].sort((left, right) =>
            Number((left as Record<string, unknown>)?.time ?? 0) - Number((right as Record<string, unknown>)?.time ?? 0)
        );
        return Promise.all(sorted.map(item =>
            this.enrichOneBotMessageRecord((item ?? {}) as Record<string, unknown>, { skipRemoteFetch: true })
        ));
    }

    private async getForwardMessage(forwardId: string): Promise<{ id: string; text: string; messages: Array<Record<string, unknown>> }> {
        const expanded = await this.expandForwardById(forwardId, 0);
        return {
            id: forwardId,
            text: expanded.text,
            messages: expanded.messages,
        };
    }

    private extractForwardChildItems(raw: unknown): Array<Record<string, unknown>> {
        if (!raw) return [];
        if (Array.isArray(raw)) {
            return raw.filter((item): item is Record<string, unknown> => !!item && typeof item === "object");
        }
        if (typeof raw === "object") {
            const rec = raw as Record<string, unknown>;
            for (const key of ["messages", "message", "content", "data"]) {
                const candidate = rec[key];
                if (Array.isArray(candidate)) {
                    return candidate.filter((item): item is Record<string, unknown> => !!item && typeof item === "object");
                }
                if (candidate && typeof candidate === "object" && key === "data") {
                    const inner = this.extractForwardChildItems(candidate);
                    if (inner.length > 0) return inner;
                }
            }
        }
        return [];
    }

    private async expandForwardItems(items: Array<Record<string, unknown>>, depth: number): Promise<{ text: string; messages: Array<Record<string, unknown>> }> {
        const lines = ["[合并转发聊天记录]"];
        const normalizedChildren: Array<Record<string, unknown>> = [];
        const limit = Math.min(items.length, 50);

        for (let i = 0; i < limit; i++) {
            const item = items[i];
            // 兼容 node 段包装形态：{ type: "node", data: { name, uin, content } } 与消息对象形态：{ sender, message, ... }
            const nodeData = item.type === "node" && item.data && typeof item.data === "object"
                ? item.data as Record<string, unknown>
                : item;
            const senderObj = nodeData.sender && typeof nodeData.sender === "object"
                ? nodeData.sender as Record<string, unknown>
                : undefined;
            const rawUserId = String(
                nodeData.user_id ?? nodeData.uin ?? senderObj?.user_id ?? "",
            ).trim();
            const author = String(
                senderObj?.card || senderObj?.nickname || nodeData.nickname || nodeData.name || rawUserId || "群成员",
            ).trim();

            const rawChildMsg = nodeData.content ?? nodeData.message ?? nodeData.raw_message ?? "";
            const segments = this.normalizeMessageSegments(rawChildMsg);
            const mediaInfo = this.extractMediaInfo(segments);
            let childText = await this.renderSegmentsWithForwards(segments, undefined, {
                skipRemoteFetch: depth >= 2,
                depth: depth + 1,
            });
            if (!childText && mediaInfo) {
                childText = this.mediaPlaceholder(mediaInfo.type);
            }
            childText = childText || "[空消息]";

            lines.push(`- ${author}: ${childText.replace(/\n/g, "\n  ")}`);
            normalizedChildren.push({
                message_id: nodeData.message_id,
                userId: rawUserId ? composeChatId("onebot", rawUserId) : undefined,
                displayName: author,
                time: nodeData.time,
                text: childText,
                messageSegments: segments,
                ...(mediaInfo ? { mediaInfo } : {}),
            });
        }
        if (items.length > limit) {
            lines.push(`…（其余 ${items.length - limit} 条已省略）`);
        }
        const joined = lines.join("\n");
        const capped = joined.length > 8000 ? `${joined.slice(0, 8000)}\n…(合并转发已截断)` : joined;
        return { text: capped, messages: normalizedChildren };
    }

    private async expandForwardById(forwardId: string, depth: number): Promise<{ text: string; messages: Array<Record<string, unknown>> }> {
        const cleanId = forwardId.trim();
        if (!cleanId || depth > 2) {
            return { text: cleanId ? `[合并转发聊天记录 id=${cleanId}]` : "[合并转发聊天记录]", messages: [] };
        }
        const rawResult = await this.callAction("get_forward_msg", {
            id: cleanId,
            message_id: cleanId,
        });
        const items = this.extractForwardChildItems(rawResult);
        if (items.length === 0) {
            return { text: `[合并转发聊天记录 id=${cleanId}]`, messages: [] };
        }
        return this.expandForwardItems(items, depth);
    }

    private async renderSegmentsWithForwards(
        segments: OneBotMessageSegment[],
        mentionLabels?: Map<string, string>,
        options?: { skipRemoteFetch?: boolean; depth?: number; collectedForwards?: Array<Record<string, unknown>> },
    ): Promise<string> {
        const hasForward = segments.some(seg => seg.type === "forward");
        if (!hasForward) {
            return this.extractText(segments, mentionLabels);
        }

        const depth = options?.depth ?? 0;
        const parts: string[] = [];
        for (const seg of segments) {
            if (seg.type === "forward") {
                const inlineItems = this.extractForwardChildItems(seg.data?.content ?? seg.data?.messages);
                if (inlineItems.length > 0 && depth <= 2) {
                    const expanded = await this.expandForwardItems(inlineItems, depth);
                    options?.collectedForwards?.push(...expanded.messages);
                    parts.push(expanded.text);
                    continue;
                }
                const forwardId = String(seg.data?.id ?? "").trim();
                if (forwardId && !options?.skipRemoteFetch && depth <= 2) {
                    try {
                        const expanded = await this.expandForwardById(forwardId, depth);
                        options?.collectedForwards?.push(...expanded.messages);
                        parts.push(expanded.text);
                        continue;
                    } catch (err) {
                        log.debug("展开 OneBot 合并转发失败，使用占位文本", { forwardId, error: String(err) });
                    }
                }
                parts.push(forwardId ? `[合并转发聊天记录 id=${forwardId}]` : "[合并转发聊天记录]");
                continue;
            }
            const chunk = this.extractSingleSegmentText(seg, mentionLabels);
            if (chunk) parts.push(chunk);
        }
        return parts.join("").trim();
    }

    private async enrichOneBotMessageRecord(
        data: Record<string, unknown>,
        options?: { skipRemoteFetch?: boolean },
    ): Promise<Record<string, unknown>> {
        const message = data.message ?? data.raw_message ?? "";
        const messageSegments = this.normalizeMessageSegments(message);
        const groupId = data.group_id != null ? String(data.group_id) : undefined;
        const mentions = await this.extractMentions(messageSegments, groupId);
        const mentionLabels = new Map(mentions.map(mention => [mention.rawUserId, mention.displayName ?? mention.rawUserId]));
        const mediaInfo = this.extractMediaInfo(messageSegments);
        const forwardedMessages: Array<Record<string, unknown>> = [];
        const renderedText = await this.renderSegmentsWithForwards(messageSegments, mentionLabels, {
            skipRemoteFetch: options?.skipRemoteFetch,
            collectedForwards: forwardedMessages,
        });
        const text = renderedText || (mediaInfo ? this.mediaPlaceholder(mediaInfo.type) : "");
        const replyToMessageId = this.extractReplyTo(messageSegments);
        return {
            ...data,
            messageSegments,
            text,
            mentions,
            mentionsAgent: mentions.some(mention => mention.isSelf || mention.isAll),
            replyToMessageId,
            mediaInfo,
            ...(forwardedMessages.length > 0 ? { forwardedMessages } : {}),
        };
    }

    private async callNapCatNativeAction(action: string, params: Record<string, unknown>): Promise<unknown> {
        const normalizedAction = normalizeOneBotNapCatAction(action);
        if (!normalizedAction) throw new Error("onebot.callApi: action is required");
        if (isBlockedOneBotNapCatAction(normalizedAction)) {
            throw new Error(`onebot.callApi: NapCat action '${normalizedAction}' is blocked by sandbox policy`);
        }
        if (!isAllowedOneBotNapCatAction(normalizedAction)) {
            throw new Error(`onebot.callApi: NapCat action '${normalizedAction}' is not in the OneBot NapCat allowlist`);
        }

        const targetChatId = getOneBotNapCatWriteTarget(normalizedAction, params);
        if (targetChatId && this.isChatMuted(targetChatId)) {
            throw new Error(`[禁言中] 你在该聊天已被 /mute，OneBot/NapCat 写操作 ${normalizedAction} 已被抑制。`);
        }
        if (targetChatId && normalizedAction !== "delete_msg" && this.isPlatformBanned(targetChatId)) {
            throw new Error(`[群禁言中] 当前账号在该群正处于 QQ 群管理员禁言状态，操作 ${normalizedAction} 已被抑制。`);
        }

        const preparedParams = this.prepareNapCatGuideParams(normalizedAction, params);
        const group = getOneBotNapCatGuideGroupForAction(normalizedAction);
        log.debug("OneBot NapCat native call", { action: normalizedAction, guide: group });
        const isMessageSend = ["send_msg", "send_group_msg", "send_private_msg"].includes(normalizedAction.replace(/_async$/, ""));
        if (isMessageSend) {
            const mentions = outgoingOneBotMentions(preparedParams.message, preparedParams.auto_escape === true);
            if (targetChatId?.includes("group:")) assertNoAccidentalTextMention(preparedParams.message, mentions.length > 0);
            const ack = await this.callAction(normalizedAction, preparedParams);
            const ackMsgId = ack && typeof ack === "object" && "message_id" in ack ? String((ack as { message_id?: unknown }).message_id ?? "") : "";
            if (ackMsgId) {
                this.rememberMessageMeta(targetChatId, ackMsgId, {
                    userId: `onebot:${this.config.selfId}`,
                    displayName: this.personaName,
                    text: summarizeOneBotMessage(preparedParams.message),
                });
            }
            return { ...(ack as object), mentions, senderUserId: `onebot:${this.config.selfId}` };
        }
        return this.callAction(normalizedAction, preparedParams);
    }

    private prepareNapCatGuideParams(action: string, params: Record<string, unknown>): Record<string, unknown> {
        const prepared = { ...params };
        const localFileParamActions = new Set(["get_image", "get_record", "ocr_image", "set_qq_avatar"]);
        if (!localFileParamActions.has(action)) return prepared;

        for (const key of ["file", "image"]) {
            const value = prepared[key];
            if (typeof value !== "string") continue;
            const dataUrl = this.toDataUrlIfLocalFile(value);
            if (dataUrl) prepared[key] = dataUrl;
        }
        return prepared;
    }

    async downloadMedia(rawContext: unknown, mediaRef: string): Promise<Buffer> {
        const ref = mediaRef.trim();
        if (!ref) throw new Error("downloadMedia: mediaRef is required");
        const ctx = rawContext && typeof rawContext === "object"
            ? rawContext as { chatId?: string; messageId?: string }
            : {};

        let messageLookupError: unknown;
        if (this.looksLikeMessageId(ref)) {
            try {
                return await this.downloadMediaFromMessage(ref, ctx.chatId);
            } catch (err) {
                messageLookupError = err;
                log.debug("按消息 ID 下载媒体失败，继续按媒体引用解析", {
                    mediaRef: ref,
                    error: String(err),
                });
            }
        }

        try {
            return await this.downloadDirectMediaRef(ref, ctx);
        } catch (err) {
            // 若直链或文件引用失效但调用方提供了关联 messageId，回退重拉消息详情尝试刷新链接
            if (ctx.messageId && ctx.messageId !== ref && this.looksLikeMessageId(ctx.messageId)) {
                try {
                    return await this.downloadMediaFromMessage(ctx.messageId, ctx.chatId);
                } catch (msgErr) {
                    log.debug("按关联 messageId 回退下载媒体也失败", { messageId: ctx.messageId, error: String(msgErr) });
                }
            }
            if (messageLookupError) {
                throw new Error(`downloadMedia: cannot resolve mediaRef ${ref}; get_msg failed: ${String(messageLookupError)}; direct lookup failed: ${String(err)}`);
            }
            throw err;
        }
    }

    private looksLikeMessageId(mediaRef: string): boolean {
        return /^-?\d+$/.test(mediaRef.trim());
    }

    private async downloadMediaFromMessage(messageId: string, chatId?: string): Promise<Buffer> {
        const data = await this.getMessage(messageId) as Record<string, unknown> | undefined;
        const message = data?.message ?? data?.raw_message ?? "";
        const segments = this.normalizeMessageSegments(message);
        const mediaInfo = this.extractMediaInfo(segments);
        if (!mediaInfo) {
            throw new Error(`消息 ${messageId} 中没有可下载媒体`);
        }
        return this.downloadMediaInfo(mediaInfo, chatId);
    }

    private async downloadMediaInfo(mediaInfo: OneBotMediaInfo, chatId?: string): Promise<Buffer> {
        if (mediaInfo.url) {
            try {
                return await this.downloadDirectMediaRef(mediaInfo.url, { chatId, mediaType: mediaInfo.type });
            } catch {
                if (mediaInfo.fileId && mediaInfo.fileId !== mediaInfo.url) {
                    return this.downloadDirectMediaRef(mediaInfo.fileId, { chatId, mediaType: mediaInfo.type });
                }
                throw new Error(`downloadMedia: URL 下载失败 (${mediaInfo.url})`);
            }
        }
        return this.downloadDirectMediaRef(mediaInfo.fileId, { chatId, mediaType: mediaInfo.type });
    }

    private async downloadDirectMediaRef(
        mediaRef: string,
        context?: { chatId?: string; messageId?: string; mediaType?: OneBotMediaInfo["type"] },
    ): Promise<Buffer> {
        if (mediaRef.startsWith("face:")) {
            throw new Error(`downloadMedia: QQ内置表情无法下载 (${mediaRef})`);
        }
        if (mediaRef.startsWith("mface:")) {
            throw new Error(`downloadMedia: QQ商城表情需通过URL下载 (${mediaRef})`);
        }
        const inlineBuffer = this.decodeInlineMedia(mediaRef);
        if (inlineBuffer) return inlineBuffer;
        if (mediaRef.startsWith("http://") || mediaRef.startsWith("https://")) {
            return this.fetchRemoteMedia(mediaRef);
        }

        const isLikelyAudio = context?.mediaType === "audio" || /\.(?:amr|silk|slk|mp3|ogg|wav|m4a)$/i.test(mediaRef);
        const isLikelyFileOrVideo = context?.mediaType === "document" || context?.mediaType === "video";
        const actionCandidates: Array<{ action: string; params: Record<string, unknown> }> = [];

        if (!isLikelyAudio && !isLikelyFileOrVideo) {
            actionCandidates.push(
                { action: "get_image", params: { file: mediaRef } },
                { action: "get_image", params: { file_id: mediaRef } },
            );
        }

        if (isLikelyAudio || !context?.mediaType) {
            actionCandidates.push(
                { action: "get_record", params: { file: mediaRef, out_format: "mp3" } },
                { action: "get_record", params: { file_id: mediaRef, out_format: "mp3" } },
            );
        }

        actionCandidates.push(
            { action: "get_file", params: { file_id: mediaRef } },
            { action: "get_file", params: { file: mediaRef } },
        );

        if (context?.chatId) {
            try {
                const parsed = parseChatId(context.chatId);
                if (parsed.groupId != null) {
                    actionCandidates.push({
                        action: "get_group_file_url",
                        params: { group_id: Number(parsed.groupId) || parsed.groupId, file_id: mediaRef },
                    });
                } else if (parsed.rawId.startsWith("private:")) {
                    const uid = parsed.rawId.slice("private:".length);
                    actionCandidates.push({
                        action: "get_private_file_url",
                        params: { user_id: Number(uid) || uid, file_id: mediaRef },
                    });
                }
            } catch {
                // ignore malformed chatId hint
            }
        }

        if (isLikelyAudio || isLikelyFileOrVideo) {
            actionCandidates.push(
                { action: "get_image", params: { file: mediaRef } },
                { action: "get_image", params: { file_id: mediaRef } },
            );
        }

        let lastError: unknown;
        for (const { action, params } of actionCandidates) {
            try {
                const result = await this.callAction(action, params) as Record<string, unknown>;
                const fileData = (result?.data ?? result) as Record<string, unknown>;
                const buffer = await this.bufferFromOneBotFileData(fileData);
                if (buffer) return buffer;
                lastError = new Error(`${action} 未返回可下载 URL/base64，且本地路径不可读`);
            } catch (e) {
                lastError = e;
                log.debug(`${action} 回退失败`, { mediaRef, params, error: String(e) });
            }
        }
        throw new Error(`downloadMedia: cannot resolve mediaRef ${mediaRef}${lastError ? ` (${String(lastError)})` : ""}`);
    }

    private async fetchRemoteMedia(url: string): Promise<Buffer> {
        const maxBytes = OneBotAdapter.REMOTE_MEDIA_MAX_BYTES;
        const resp = await fetch(url, {
            signal: AbortSignal.timeout(OneBotAdapter.REMOTE_MEDIA_TIMEOUT_MS),
        });
        if (!resp.ok) throw new Error(`downloadMedia: HTTP ${resp.status} for ${url}`);
        const contentLengthHeader = resp.headers?.get?.("content-length");
        if (contentLengthHeader) {
            const declaredBytes = Number(contentLengthHeader);
            if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
                await resp.body?.cancel?.().catch(() => {});
                throw new Error(
                    `downloadMedia: payload too large (${declaredBytes} bytes > ${maxBytes} bytes) for ${url}`,
                );
            }
        }
        if (resp.body && typeof resp.body.getReader === "function") {
            const reader = resp.body.getReader();
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            try {
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (!value) continue;
                    totalBytes += value.byteLength;
                    if (totalBytes > maxBytes) {
                        await reader.cancel().catch(() => {});
                        throw new Error(`downloadMedia: payload exceeded ${maxBytes} bytes limit for ${url}`);
                    }
                    chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
                }
            } finally {
                reader.releaseLock();
            }
            return Buffer.concat(chunks, totalBytes);
        }
        const arrayBuffer = await resp.arrayBuffer();
        if (arrayBuffer.byteLength > maxBytes) {
            throw new Error(`downloadMedia: payload exceeded ${maxBytes} bytes limit for ${url}`);
        }
        return Buffer.from(arrayBuffer);
    }

    private decodeInlineMedia(value: string): Buffer | null {
        const trimmed = value.trim();
        const dataUrlMatch = /^data:[^;]+;base64,(.+)$/i.exec(trimmed);
        const base64Payload = dataUrlMatch?.[1]
            ?? (trimmed.startsWith("base64://") ? trimmed.slice("base64://".length) : undefined);
        if (!base64Payload) return null;
        try {
            return Buffer.from(base64Payload, "base64");
        } catch {
            return null;
        }
    }

    private async bufferFromOneBotFileData(data: Record<string, unknown>): Promise<Buffer | null> {
        const base64 = typeof data.base64 === "string" ? data.base64 : undefined;
        if (base64) {
            const buffer = this.decodeInlineMedia(base64) ?? Buffer.from(base64, "base64");
            if (buffer.length > 0) return buffer;
        }

        const candidates = [
            typeof data.url === "string" ? data.url : undefined,
            typeof data.file === "string" ? data.file : undefined,
            typeof data.path === "string" ? data.path : undefined,
        ].filter((item): item is string => !!item && item.trim().length > 0);

        for (const candidate of candidates) {
            const inline = this.decodeInlineMedia(candidate);
            if (inline) return inline;
            if (candidate.startsWith("http://") || candidate.startsWith("https://")) {
                return this.fetchRemoteMedia(candidate);
            }

            const localPath = candidate.startsWith("file://")
                ? path.resolve(candidate.slice("file://".length))
                : path.resolve(candidate);
            if (existsSync(localPath)) {
                return readFileSync(localPath);
            }
        }

        return null;
    }

    private async sendMessage(chatId: string, message: OneBotOutgoingMessage, opts: Record<string, unknown>): Promise<unknown> {
        const parsed = parseChatId(chatId);
        const preparedMessage = await this.prepareOutgoingMessage(message, opts);
        const mentions = outgoingOneBotMentions(preparedMessage);
        if (parsed.groupId != null) assertNoAccidentalTextMention(message, mentions.length > 0);
        const replyToMessageId = opts.replyTo != null && String(opts.replyTo).trim()
            ? String(opts.replyTo).trim()
            : (Array.isArray(preparedMessage) ? extractFirstReplyId(preparedMessage) : undefined);
        const withProvenance = async (result: Promise<unknown>) => {
            const ack = await result;
            const ackMsgId = ack && typeof ack === "object" && "message_id" in ack ? String((ack as { message_id?: unknown }).message_id ?? "") : "";
            if (ackMsgId) {
                this.rememberMessageMeta(chatId, ackMsgId, {
                    userId: `onebot:${this.config.selfId}`,
                    displayName: this.personaName,
                    text: summarizeOneBotMessage(preparedMessage),
                });
            }
            return {
                ...(ack as object),
                mentions,
                senderUserId: `onebot:${this.config.selfId}`,
                ...(replyToMessageId ? { replyToMessageId } : {}),
            };
        };
        if (parsed.groupId != null) {
            return withProvenance(this.callAction("send_group_msg", {
                group_id: Number(parsed.groupId),
                message: preparedMessage,
            }));
        }
        if (parsed.rawId.startsWith("private:")) {
            const userId = parsed.rawId.slice("private:".length);
            return withProvenance(this.callAction("send_private_msg", {
                user_id: Number(userId),
                message: preparedMessage,
            }));
        }
        throw new Error(
            `Unsupported onebot chatId "${chatId}": 群聊请使用 "onebot:group:<群号>"，私聊请使用 "onebot:private:<QQ号>"`,
        );
    }

    private async sendAt(chatId: string, rawUserIds: unknown, text: string, opts: Record<string, unknown>): Promise<unknown> {
        const userIds = this.outgoingMentionTargets(rawUserIds);
        if (userIds.length === 0) throw new Error("sendAt: userId 为空");
        const suffix = text
            ? (text.startsWith(" ") || text.startsWith("\n") || text.startsWith("\t") ? text : ` ${text}`)
            : "";
        const segments: OneBotMessageSegment[] = [];
        userIds.forEach((userId, index) => {
            segments.push({ type: "at", data: { qq: userId } });
            if (index < userIds.length - 1) {
                segments.push({ type: "text", data: { text: " " } });
            }
        });
        if (suffix) {
            segments.push({ type: "text", data: { text: suffix } });
        }
        return this.sendMessage(chatId, segments, opts);
    }

    private async sendMedia(chatId: string, media: Record<string, unknown>, opts: Record<string, unknown>): Promise<unknown> {
        const parsed = parseChatId(chatId);
        const sanitizedOpts = this.sanitizeOutgoingMediaOptions(chatId, media, opts);
        const segments = await this.buildOutgoingSegments(media, sanitizedOpts);
        const replyToMessageId = sanitizedOpts.replyTo != null && String(sanitizedOpts.replyTo).trim()
            ? String(sanitizedOpts.replyTo).trim()
            : undefined;
        const wrapAck = async (pendingAck: Promise<unknown>) => {
            const ack = await pendingAck;
            const ackMsgId = ack && typeof ack === "object" && "message_id" in ack ? String((ack as { message_id?: unknown }).message_id ?? "") : "";
            if (ackMsgId) {
                this.rememberMessageMeta(chatId, ackMsgId, {
                    userId: `onebot:${this.config.selfId}`,
                    displayName: this.personaName,
                    text: typeof media.caption === "string" && media.caption ? media.caption : "[media]",
                    mediaType: String(media.type ?? "photo"),
                });
            }
            return {
                ...(ack && typeof ack === "object" ? ack as object : {}),
                senderUserId: `onebot:${this.config.selfId}`,
                ...(replyToMessageId ? { replyToMessageId } : {}),
            };
        };
        if (parsed.groupId != null) {
            return wrapAck(this.callAction("send_group_msg", {
                group_id: Number(parsed.groupId),
                message: segments,
            }));
        }
        if (parsed.rawId.startsWith("private:")) {
            const userId = parsed.rawId.slice("private:".length);
            return wrapAck(this.callAction("send_private_msg", {
                user_id: Number(userId),
                message: segments,
            }));
        }
        throw new Error(
            `Unsupported onebot chatId "${chatId}": 群聊请使用 "onebot:group:<群号>"，私聊请使用 "onebot:private:<QQ号>"`,
        );
    }

    private async sendFile(chatId: string, filePath: string, opts: Record<string, unknown>): Promise<unknown> {
        const resolvedPath = this.resolveWorkspacePath(filePath);
        if (!existsSync(resolvedPath)) throw new Error(`sendFile: 文件不存在: ${resolvedPath}`);
        const fileUrl = `file://${resolvedPath}`;
        const payload: Record<string, unknown> = {
            type: "document",
            file: fileUrl,
            caption: typeof opts.caption === "string" ? opts.caption : undefined,
            fileName: typeof opts.fileName === "string" ? opts.fileName : path.basename(resolvedPath),
        };
        return this.sendMedia(chatId, payload, opts);
    }

    private async sendSticker(chatId: string, sticker: unknown, opts: Record<string, unknown>): Promise<unknown> {
        // 贴纸发送策略：引用贴纸库（uniqueFileId 或媒体缓存命中）时按 allowlist 校验；
        // 库外文件/URL 在 allow_listed / disallow_all 下同样拦截。
        if (this.stickerPolicy) {
            let libraryId: string | undefined;
            if (sticker && typeof sticker === "object" && !Array.isArray(sticker)) {
                const rec = sticker as Record<string, unknown>;
                if (typeof rec.uniqueFileId === "string" && rec.uniqueFileId) libraryId = rec.uniqueFileId;
            } else if (typeof sticker === "string" && this.mediaDownloader?.getExistingPath(sticker.trim())) {
                libraryId = sticker.trim();
            }
            this.stickerPolicy.assertSendAllowed(libraryId, {
                method: "onebot.sendSticker",
                searchApi: "onebot.searchStickers",
            });
        }

        let file: unknown = sticker;

        if (typeof sticker === "string") {
            const trimmed = sticker.trim();
            const looksLikeDirectFile = trimmed.startsWith("http://")
                || trimmed.startsWith("https://")
                || trimmed.startsWith("file://")
                || trimmed.startsWith("base64://")
                || trimmed.includes("/")
                || trimmed.includes("\\")
                || /\.[a-zA-Z0-9]{2,5}$/.test(trimmed);

            if (!looksLikeDirectFile && this.mediaDownloader) {
                const cachedPath = this.mediaDownloader.getExistingPath(trimmed);
                if (cachedPath) {
                    file = cachedPath;
                }
            }
            file = await this.normalizeOutgoingImageFile(file, {
                preserveAnimation: true,
                resizeForQqSticker: true,
            });
        } else if (sticker && typeof sticker === "object") {
            const rec = sticker as Record<string, unknown>;
            let resolvedFile = rec.file;
            // 兜底：如果没有 file，尝试通过 uniqueFileId 从媒体缓存查找本地文件（TG 贴纸转发 QQ 场景）
            if (!resolvedFile && typeof rec.uniqueFileId === "string" && this.mediaDownloader) {
                const cachedPath = this.mediaDownloader.getExistingPath(rec.uniqueFileId);
                if (cachedPath) resolvedFile = cachedPath;
            }
            if (typeof resolvedFile === "string") {
                resolvedFile = this.mediaDownloader?.getExistingPath(resolvedFile) ?? resolvedFile;
            }
            resolvedFile = await this.normalizeOutgoingImageFile(resolvedFile, {
                preserveAnimation: true,
                resizeForQqSticker: true,
            });
            file = { ...rec, file: resolvedFile };
        }

        const payload: Record<string, unknown> = typeof file === "string"
            ? {
                type: "photo",
                file,
                isSticker: true,
                caption: typeof opts.caption === "string" ? opts.caption : undefined,
            }
            : {
                ...(file as Record<string, unknown>),
                type: "photo",
                isSticker: true,
            };
        return this.sendMedia(chatId, payload, opts);
    }

    private async normalizeOutgoingImageFile(file: unknown, options?: { preserveAnimation?: boolean; resizeForQqSticker?: boolean }): Promise<unknown> {
        if (typeof file !== "string") return file;

        const resolvedPath = this.resolveFileReferenceToPath(file);
        if (!resolvedPath) return file;

        const lowerPath = resolvedPath.toLowerCase();
        const isAnimated = this.isAnimatedImagePath(resolvedPath);

        if (options?.preserveAnimation && isAnimated) {
            // 动图路径按内容判定：QQ/NapCat 经常把 GIF 落盘成 .jpg/.png。
            const animation = sniffImageAnimation(resolvedPath);
            let normalizedPath = resolvedPath;
            if (animation === "gif" && !lowerPath.endsWith(".gif")) {
                // 内容已是 GIF：只补正扩展名，避免重新编码损失画质或放大体积。
                normalizedPath = this.copyGifWithExtension(resolvedPath);
            } else if (animation === "video" || animation === "animated-webp") {
                normalizedPath = await this.convertToAnimatedGif(resolvedPath);
            }
            // APNG 保持原文件；sendSticker 的缩放阶段会输出动画 GIF。
            if (options?.resizeForQqSticker) {
                normalizedPath = await this.resizeStickerImageForQq(normalizedPath);
            }
            return normalizedPath;
        }

        // 非动图路径（或未请求保留动画）：原逻辑
        const mimeType = this.inferImageMimeType(resolvedPath);
        let normalizedPath = resolvedPath;
        if (mimeType && mimeType !== "image/jpeg" && mimeType !== "image/png") {
            const rawBuffer = readFileSync(resolvedPath);
            const { buffer: convertedBuffer, mimeType: convertedMimeType } = await ensureSupportedFormat(rawBuffer, mimeType);
            if (convertedMimeType !== mimeType) {
                normalizedPath = this.writeOutgoingConvertedImage(resolvedPath, convertedBuffer, convertedMimeType);
            }
        }
        if (options?.resizeForQqSticker) {
            normalizedPath = await this.resizeStickerImageForQq(normalizedPath);
        }
        return normalizedPath;
    }

    /** 判断文件是否为动图：GIF / APNG / animated WebP 按内容嗅探，webm/tgs 按扩展名。 */
    private isAnimatedImagePath(filePath: string): boolean {
        return sniffImageAnimation(filePath) !== null;
    }

    /** 将 webm/tgs/animated-webp 动图转为 GIF（带调色板优化） */
    private async convertToAnimatedGif(sourcePath: string): Promise<string> {
        const stat = statSync(sourcePath);
        const hash = createHash("sha1")
            .update(`${sourcePath}:${stat.size}:${stat.mtimeMs}:anim-gif`)
            .digest("hex")
            .slice(0, 16);
        const outDir = path.resolve(process.cwd(), "workspace", "Downloads", "other", "qq-converted");
        mkdirSync(outDir, { recursive: true });
        const outPath = path.join(outDir, `${path.basename(sourcePath, path.extname(sourcePath))}_${hash}.gif`);
        if (existsSync(outPath)) {
            return outPath;
        }
        try {
            await execFileAsync("ffmpeg", [
                "-hide_banner", "-loglevel", "error",
                "-i", sourcePath,
                "-vf", "scale=200:-2:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse",
                outPath,
            ], {
                timeout: 15000,
                maxBuffer: 30 * 1024 * 1024,
            });
            return outPath;
        } catch (err) {
            log.warn("动图转 GIF 失败，回退原图", {
                sourcePath,
                error: String(err).slice(0, 200),
            });
            return sourcePath;
        }
    }

    /**
     * 把内容已是 GIF、但扩展名不是 .gif 的文件复制一份 .gif 路径。
     * NapCat 依赖文件名后缀识别图片类型；复制字节可避免 ffmpeg 重编码损失。
     */
    private copyGifWithExtension(sourcePath: string): string {
        const stat = statSync(sourcePath);
        const hash = createHash("sha1")
            .update(`${sourcePath}:${stat.size}:${stat.mtimeMs}:rename-gif`)
            .digest("hex")
            .slice(0, 16);
        const outDir = path.resolve(process.cwd(), "workspace", "Downloads", "other", "qq-converted");
        mkdirSync(outDir, { recursive: true });
        const outPath = path.join(outDir, `${path.basename(sourcePath, path.extname(sourcePath))}_${hash}.gif`);
        if (!existsSync(outPath)) {
            writeFileSync(outPath, readFileSync(sourcePath));
        }
        return outPath;
    }

    private resolveFileReferenceToPath(file: string): string | null {
        if (file.startsWith("http://") || file.startsWith("https://") || file.startsWith("base64://")) {
            return null;
        }
        if (file.startsWith("file://")) {
            return path.resolve(file.slice("file://".length));
        }
        const normalized = path.isAbsolute(file) ? path.resolve(file) : this.resolveWorkspacePath(file);
        return existsSync(normalized) ? normalized : null;
    }

    private inferImageMimeType(filePath: string): string | null {
        const ext = path.extname(filePath).toLowerCase();
        switch (ext) {
            case ".jpg":
            case ".jpeg":
                return "image/jpeg";
            case ".png":
                return "image/png";
            case ".webp":
                return "image/webp";
            case ".bmp":
                return "image/bmp";
            case ".gif":
                return "image/gif";
            case ".tif":
            case ".tiff":
                return "image/tiff";
            case ".avif":
                return "image/avif";
            default:
                return null;
        }
    }

    private inferMimeTypeFromPath(filePath: string): string {
        const imageMime = this.inferImageMimeType(filePath);
        if (imageMime) return imageMime;
        const ext = path.extname(filePath).toLowerCase();
        switch (ext) {
            case ".mp4": return "video/mp4";
            case ".mp3": return "audio/mpeg";
            case ".wav": return "audio/wav";
            case ".ogg": return "audio/ogg";
            case ".pdf": return "application/pdf";
            case ".txt": return "text/plain";
            case ".json": return "application/json";
            default: return "application/octet-stream";
        }
    }

    private toDataUrlIfLocalFile(file: string): string | null {
        const localPath = this.resolveFileReferenceToPath(file);
        if (!localPath) return null;
        const mimeType = this.inferMimeTypeFromPath(localPath);
        const buf = readFileSync(localPath);
        return `data:${mimeType};base64,${buf.toString("base64")}`;
    }

    private writeOutgoingConvertedImage(sourcePath: string, buffer: Buffer, mimeType: string): string {
        const stat = statSync(sourcePath);
        const ext = mimeType === "image/jpeg" ? ".jpg" : ".png";
        const hash = createHash("sha1")
            .update(`${sourcePath}:${stat.size}:${stat.mtimeMs}:${mimeType}`)
            .digest("hex")
            .slice(0, 16);
        const outDir = path.resolve(process.cwd(), "workspace", "Downloads", "other", "qq-converted");
        mkdirSync(outDir, { recursive: true });
        const outPath = path.join(outDir, `${path.basename(sourcePath, path.extname(sourcePath))}_${hash}${ext}`);
        if (!existsSync(outPath)) {
            writeFileSync(outPath, buffer);
        }
        return outPath;
    }

    private async resizeStickerImageForQq(sourcePath: string): Promise<string> {
        const stat = statSync(sourcePath);
        // 以内容判定而不是扩展名：QQ/NapCat 常把 GIF 存成 .jpg/.png。
        const isAnimated = sniffImageAnimation(sourcePath) !== null;
        const suffix = isAnimated ? "sticker-anim-w200" : "sticker-w200";
        const hash = createHash("sha1")
            .update(`${sourcePath}:${stat.size}:${stat.mtimeMs}:${suffix}`)
            .digest("hex")
            .slice(0, 16);
        const outDir = path.resolve(process.cwd(), "workspace", "Downloads", "other", "qq-converted");
        mkdirSync(outDir, { recursive: true });
        const outExt = isAnimated ? ".gif" : ".png";
        const outPath = path.join(outDir, `${path.basename(sourcePath, path.extname(sourcePath))}_${hash}_w200${outExt}`);
        if (existsSync(outPath)) {
            return outPath;
        }
        try {
            if (isAnimated) {
                // 动画（GIF/APNG/animated WebP/webm）缩放：保持帧，使用调色板优化
                await execFileAsync("ffmpeg", [
                    "-hide_banner", "-loglevel", "error",
                    "-i", sourcePath,
                    "-vf", "scale=200:-2:flags=lanczos,split[s0][s1];[s0]palettegen[p];[s1][p]paletteuse",
                    outPath,
                ], {
                    timeout: 15000,
                    maxBuffer: 30 * 1024 * 1024,
                });
            } else {
                // 静态图片缩放
                await execFileAsync("ffmpeg", [
                    "-hide_banner", "-loglevel", "error",
                    "-i", sourcePath,
                    "-vf", "scale=200:-2",
                    "-frames:v", "1",
                    outPath,
                ], {
                    timeout: 10000,
                    maxBuffer: 20 * 1024 * 1024,
                });
            }
            return outPath;
        } catch (err) {
            log.warn("贴纸缩放失败，回退原图", {
                sourcePath,
                error: String(err).slice(0, 200),
            });
            return sourcePath;
        }
    }

    private async sendFace(chatId: string, faceId: string, opts: Record<string, unknown>): Promise<unknown> {
        if (!faceId) throw new Error("sendFace: faceId 为空");
        const parsed = parseChatId(chatId);
        const segments: OneBotMessageSegment[] = [];
        const replyToMessageId = opts.replyTo != null && String(opts.replyTo).trim()
            ? String(opts.replyTo).trim()
            : undefined;
        if (replyToMessageId) {
            segments.push({ type: "reply", data: { id: replyToMessageId } });
        }
        segments.push({ type: "face", data: { id: faceId } });
        if (typeof opts.text === "string" && opts.text.trim()) {
            segments.push({ type: "text", data: { text: opts.text } });
        }
        const wrapAck = async (pendingAck: Promise<unknown>) => {
            const ack = await pendingAck;
            const ackMsgId = ack && typeof ack === "object" && "message_id" in ack ? String((ack as { message_id?: unknown }).message_id ?? "") : "";
            if (ackMsgId) {
                this.rememberMessageMeta(chatId, ackMsgId, {
                    userId: `onebot:${this.config.selfId}`,
                    displayName: this.personaName,
                    text: this.extractText(segments),
                });
            }
            return {
                ...(ack && typeof ack === "object" ? ack as object : {}),
                senderUserId: `onebot:${this.config.selfId}`,
                ...(replyToMessageId ? { replyToMessageId } : {}),
            };
        };
        if (parsed.groupId != null) {
            return wrapAck(this.callAction("send_group_msg", {
                group_id: Number(parsed.groupId),
                message: segments,
            }));
        }
        if (parsed.rawId.startsWith("private:")) {
            const userId = parsed.rawId.slice("private:".length);
            return wrapAck(this.callAction("send_private_msg", {
                user_id: Number(userId),
                message: segments,
            }));
        }
        throw new Error(
            `Unsupported onebot chatId "${chatId}": 群聊请使用 "onebot:group:<群号>"，私聊请使用 "onebot:private:<QQ号>"`,
        );
    }

    private async deleteMessages(_chatId: string, messageIds: string[]): Promise<void> {
        // delete_msg 在群聊与私聊都可用（撤回自己的消息），无需按 chat 类型分流
        if (messageIds.length === 0) return;
        for (const id of messageIds) {
            await this.callAction("delete_msg", { message_id: Number(id) });
        }
    }

    private async buildOutgoingSegments(media: Record<string, unknown>, opts: Record<string, unknown>): Promise<OneBotMessageSegment[]> {
        const segments: OneBotMessageSegment[] = [];
        if (opts.replyTo != null) {
            segments.push({ type: "reply", data: { id: String(opts.replyTo) } });
        }

        const type = String(media.type ?? "");
        const file = await this.prepareOutgoingFileValue(media.file, {
            image: type === "photo" || type === "image",
            skipImageNormalize: Boolean(media.isSticker),
        });

        switch (type) {
            case "photo":
            case "image":
                segments.push({ type: "image", data: { file: String(file ?? "") } });
                break;
            case "video":
                segments.push({ type: "video", data: { file: String(file ?? "") } });
                break;
            case "audio":
            case "voice":
                segments.push({ type: "record", data: { file: String(file ?? "") } });
                break;
            case "document":
            default: {
                const data: Record<string, string> = { file: String(file ?? "") };
                const name = this.resolveOutgoingFileName(media);
                if (name) {
                    data.name = name;
                }
                segments.push({ type: "file", data });
                break;
            }
        }

        const caption = typeof media.caption === "string" ? media.caption : undefined;
        if (caption) {
            segments.push({ type: "text", data: { text: caption } });
        }
        return segments;
    }

    /**
     * 计算发出去的文件在 NapCat 侧显示的文件名。
     * 优先用调用方显式给的 media.fileName（sendFile 会自动填 basename）；
     * 若没有（比如 agent 直接 sendMedia 只给了 file 路径），则回退到原始
     * media.file 的 basename，避免 NapCat 生成 UUID 风格文件名、丢掉后缀。
     */
    private resolveOutgoingFileName(media: Record<string, unknown>): string | undefined {
        if (typeof media.fileName === "string" && media.fileName.trim()) {
            return media.fileName.trim();
        }
        const raw = media.file;
        if (typeof raw !== "string") return undefined;
        let value = raw.trim();
        if (!value || value.startsWith("base64://") || value.startsWith("data:")) return undefined;
        value = value.replace(/^file:\/\//i, "");
        value = value.split(/[?#]/, 1)[0];
        const base = path.basename(value);
        return base ? base : undefined;
    }

    private normalizeOutgoingMessageArg(value: unknown): OneBotOutgoingMessage {
        if (Array.isArray(value)) {
            return value
                .map(seg => this.normalizeMessageSegment(seg))
                .filter((seg): seg is OneBotMessageSegment => !!seg);
        }
        if (typeof value === "string") return value;
        if (value && typeof value === "object") {
            const segment = this.normalizeMessageSegment(value);
            if (segment) return [segment];
        }
        return String(value ?? "");
    }

    private async prepareOutgoingMessage(message: OneBotOutgoingMessage, opts: Record<string, unknown>): Promise<OneBotOutgoingMessage> {
        const mentionSegments = normalizeMentionTargetsUtil(opts.mentions)
            .map(qq => ({ type: "at", data: { qq } }));

        if (typeof message === "string") {
            if (opts.replyTo == null && mentionSegments.length === 0) return message;
            const segments: OneBotMessageSegment[] = [];
            if (opts.replyTo != null) {
                segments.push({ type: "reply", data: { id: String(opts.replyTo) } });
            }
            segments.push(...mentionSegments);
            if (message) {
                for (const segment of this.normalizeMessageSegments(message)) {
                    segments.push(await this.prepareOutgoingSegment(segment));
                }
            }
            return segments;
        }

        const segments: OneBotMessageSegment[] = [];
        if (opts.replyTo != null) {
            segments.push({ type: "reply", data: { id: String(opts.replyTo) } });
        }
        segments.push(...mentionSegments);
        for (const segment of message) {
            segments.push(await this.prepareOutgoingSegment(segment));
        }
        return segments;
    }

    private async prepareOutgoingSegment(segment: OneBotMessageSegment): Promise<OneBotMessageSegment> {
        const type = String(segment.type ?? "");
        const data = { ...(segment.data ?? {}) };

        if (type === "at") {
            const rawTarget = data.qq ?? data.user_id ?? data.id;
            if (String(rawTarget).startsWith("onebot:group:")) validateOneBotMentionTarget(String(rawTarget));
            const qq = normalizeMentionTargetUtil(rawTarget);
            validateOneBotMentionTarget(qq);
            return { type, data: { ...data, qq } };
        }

        if (type === "reply") {
            const id = extractReplySegmentId(data);
            return { type, data: { ...data, id: id ?? "" } };
        }

        if (type === "image" || type === "record" || type === "video" || type === "file") {
            const file = await this.prepareOutgoingFileValue(data.file, {
                image: type === "image",
                skipImageNormalize: Boolean(data.isSticker),
            });
            return { type, data: { ...data, file } };
        }

        return { type, data };
    }

    private async prepareOutgoingFileValue(file: unknown, options?: { image?: boolean; skipImageNormalize?: boolean }): Promise<unknown> {
        let prepared = file;

        if (options?.image && typeof prepared === "string" && !options.skipImageNormalize) {
            // OneBot 图片段发送也保留动图（QQ 原生支持 GIF）。
            prepared = await this.normalizeOutgoingImageFile(prepared, { preserveAnimation: true });
        }

        if (this.config.sendFileAsDataUrl === true && typeof prepared === "string") {
            // OneBot v11 / NapCat 使用 base64:// 前缀，不支持 HTML data: URL 格式。
            const localPath = this.resolveFileReferenceToPath(prepared);
            if (localPath) {
                prepared = `base64://${readFileSync(localPath).toString("base64")}`;
            }
        }

        if (typeof prepared === "string") {
            if (!this.isRemoteOrInlineFileRef(prepared)) {
                prepared = `file://${this.resolveWorkspacePath(prepared)}`;
            }
        } else if (Buffer.isBuffer(prepared)) {
            prepared = `base64://${prepared.toString("base64")}`;
        }

        return prepared;
    }

    private isRemoteOrInlineFileRef(value: string): boolean {
        return value.startsWith("http://")
            || value.startsWith("https://")
            || value.startsWith("base64://")
            || value.startsWith("file://")
            || value.startsWith("data:");
    }
    private outgoingMentionTargets(value: unknown): string[] {
        if (JSON.stringify(value)?.includes("onebot:group:")) throw new Error("QQ @ 需要用户 QQ 号，不能传入群 chatId");
        const targets = normalizeMentionTargetsUtil(value);
        targets.forEach(validateOneBotMentionTarget);
        return targets;
    }
    private sanitizeOutgoingMediaOptions(chatId: string, media: Record<string, unknown>, opts: Record<string, unknown>): Record<string, unknown> {
        const mediaType = String(media.type ?? "");
        if ((mediaType !== "audio" && mediaType !== "voice") || opts.replyTo == null) {
            return opts;
        }

        log.warn("OneBot 语音暂不支持 replyTo，已忽略该参数", {
            chatId,
            replyTo: String(opts.replyTo),
        });

        const nextOpts = { ...opts };
        delete nextOpts.replyTo;
        return nextOpts;
    }

    private handleWsMessage(raw: string): void {
        const payload = JSON.parse(raw) as OneBotIncomingEvent | OneBotActionResponse;

        if (typeof (payload as OneBotActionResponse).echo === "string") {
            const echo = (payload as OneBotActionResponse).echo as string;
            const pending = this.pending.get(echo);
            if (!pending) return;
            clearTimeout(pending.timer);
            this.pending.delete(echo);
            const resp = payload as OneBotActionResponse;
            if (resp.status === "failed" || (typeof resp.retcode === "number" && resp.retcode !== 0)) {
                const detail = resp.wording ?? resp.message ?? `OneBot action failed: retcode=${resp.retcode}`;
                pending.reject(new Error(detail));
            } else {
                pending.resolve(resp.data ?? resp);
            }
            return;
        }

        const event = payload as OneBotIncomingEvent;

        // 处理 notice 事件（群名变更等）
        if (event.post_type === "notice") {
            this.handleNoticeEvent(event);
            return;
        }

        if (event.post_type !== "message") return;
        if (String(event.self_id ?? "") !== String(this.config.selfId)) return;

        this.normalizeIncomingMessage(event).then(normalized => {
            if (!normalized) return;

            this.nc.push(buildOneBotNcMessage(normalized) as never);
        }).catch(err => {
            log.warn("异步处理 OneBot 消息失败", { error: String(err) });
        });
    }


    /**
     * 处理 OneBot notice 事件：戳一戳、表情回应、消息撤回、禁言、群文件上传、群成员变动、群名/群名片变更。
     */
    private handleNoticeEvent(event: OneBotIncomingEvent): void {
        const rec = event as Record<string, unknown>;
        const selfId = String(this.config.selfId);
        if (rec.self_id != null && String(rec.self_id) !== selfId) return;

        const noticeType = rec.notice_type;

        if (noticeType === "notify" && event.sub_type === "poke") {
            this.handlePokeNotice(event);
            return;
        }

        if (noticeType === "group_msg_emoji_like") {
            this.handleEmojiLikeNotice(event);
            return;
        }

        if (noticeType === "group_recall" || noticeType === "friend_recall") {
            this.handleRecallNotice(event, noticeType);
            return;
        }

        if (noticeType === "group_ban") {
            this.handleGroupBanNotice(event);
            return;
        }

        if (noticeType === "group_upload") {
            this.handleGroupUploadNotice(event);
            return;
        }

        if (noticeType === "group_increase" || noticeType === "group_decrease") {
            this.handleGroupMemberChangeNotice(event, noticeType);
            return;
        }

        if (noticeType === "group_name_change") {
            // 群名变更事件（NapCat 扩展）
            const groupId = String(event.group_id ?? "");
            const newName = String(rec.group_name ?? "");
            if (groupId && newName) {
                const oldName = lruGet(this.groupNameCache, groupId);
                lruSet(this.groupNameCache, groupId, newName, OneBotAdapter.GROUP_NAME_CACHE_MAX);
                log.info("群名变更", { groupId, oldName, newName });
            }
            return;
        }

        if (noticeType === "group_card" || noticeType === "group_card_change") {
            // 群成员名片变更按 groupId:userId 隔离存储，避免跨群污染私聊或其他群昵称
            const groupId = String(event.group_id ?? "");
            const userId = String(event.user_id ?? "");
            const card = String(event.sender?.card ?? rec.card_new ?? rec.card ?? "");
            if (groupId && userId) {
                if (card.trim()) {
                    lruSet(this.groupCardCache, `${groupId}:${userId}`, card.trim(), OneBotAdapter.GROUP_CARD_CACHE_MAX);
                } else {
                    this.groupCardCache.delete(`${groupId}:${userId}`);
                }
                log.debug("群名片变更", { groupId, userId, card });
            }
            return;
        }
    }

    private emitSyntheticGroupOrPrivateEvent(params: {
        chatId: string;
        isGroup: boolean;
        actorRawId: string;
        displayName: string;
        chatTitle: string;
        text: string;
        messageId: string;
        timestamp: string;
        replyToMessageId?: string;
        replyTo?: string;
        replyToUserId?: string;
        replyToText?: string;
        mentionsAgent: boolean;
        repliedToAgent?: boolean;
        mediaInfo?: OneBotMediaInfo;
        platformData: Record<string, unknown>;
    }): void {
        const isDirectMessage = !params.isGroup;
        const core: Record<string, unknown> = {
            chatId: params.chatId,
            userId: composeChatId("onebot", params.actorRawId),
            displayName: params.displayName,
            text: params.text,
            timestamp: params.timestamp,
            messageId: params.messageId,
            chatTitle: params.chatTitle,
            chatType: params.isGroup ? "group" : "private",
            isDirectMessage,
            mentionsAgent: params.mentionsAgent,
            mentions: [],
            messageSegments: [],
            ...(params.replyToMessageId ? { replyToMessageId: params.replyToMessageId } : {}),
            ...(params.replyTo ? { replyTo: params.replyTo } : {}),
            ...(params.replyToUserId ? { replyToUserId: params.replyToUserId } : {}),
            ...(params.replyToText ? { replyToText: params.replyToText } : {}),
            ...(params.repliedToAgent !== undefined ? { repliedToAgent: params.repliedToAgent } : {}),
            ...(params.mediaInfo ? { mediaInfo: params.mediaInfo } : {}),
        };
        const source = {
            scene: "onebot",
            platform: "onebot",
            chatId: params.chatId,
            userId: core.userId,
            chatType: core.chatType,
            messageId: params.messageId,
            ...(params.replyToMessageId ? { replyToMessageId: params.replyToMessageId } : {}),
        };
        this.nc.push({
            type: "nc.message",
            scene: "onebot",
            ...core,
            source,
            payload: { scene: "onebot", ...core, source, platformData: params.platformData },
            _urgent: isDirectMessage || params.mentionsAgent || Boolean(params.repliedToAgent),
        } as never);
    }

    /**
     * 处理 NapCat 群消息表情回应通知（notice_type=group_msg_emoji_like）。
     * 若回应的是 bot 发送的消息则作为直接关注唤醒，否则仅记录为群聊上下文。
     */
    private handleEmojiLikeNotice(event: OneBotIncomingEvent): void {
        const rec = event as Record<string, unknown>;
        const selfId = String(this.config.selfId);
        const groupId = String(rec.group_id ?? "");
        const actorId = String(rec.user_id ?? "");
        const targetMsgId = String(rec.message_id ?? "").trim();
        if (!groupId || !actorId || !targetMsgId || actorId === selfId) return;

        const isAdd = rec.is_add !== false;
        const likesRaw = Array.isArray(rec.likes) ? rec.likes : [];
        const firstLike = (likesRaw[0] && typeof likesRaw[0] === "object" ? likesRaw[0] : rec) as Record<string, unknown>;
        const emojiId = String(firstLike.emoji_id ?? rec.emoji_id ?? "").trim();
        const count = typeof firstLike.count === "number" ? firstLike.count : undefined;
        if (!emojiId) return;

        (async () => {
            const chatId = composeChatId("onebot", `group:${groupId}`);
            const actorName = await this.fetchMentionDisplayName(actorId, groupId) ?? actorId;
            const chatTitle = await this.fetchGroupName(groupId) ?? groupId;
            const replyCtx = await this.resolveIncomingReplyContext(chatId, targetMsgId, undefined, { skipRemoteFetch: false });
            const reactedToBot = Boolean(replyCtx.repliedToAgent);
            const reactionText = formatQqReaction(isAdd ? "added" : "removed", emojiId, count);
            const timestamp = new Date((event.time ?? Math.floor(Date.now() / 1000)) * 1000).toISOString();
            const messageId = `reaction_${event.time ?? Date.now()}_${targetMsgId}_${actorId}_${emojiId}_${isAdd ? "1" : "0"}_${Math.random().toString(36).slice(2, 6)}`;

            this.emitSyntheticGroupOrPrivateEvent({
                chatId,
                isGroup: true,
                actorRawId: actorId,
                displayName: actorName,
                chatTitle,
                text: reactionText,
                messageId,
                timestamp,
                replyToMessageId: targetMsgId,
                replyTo: replyCtx.replyTo,
                replyToUserId: replyCtx.replyToUserId,
                replyToText: replyCtx.replyToText,
                mentionsAgent: reactedToBot,
                repliedToAgent: reactedToBot,
                platformData: {
                    originalType: "notice.group_msg_emoji_like",
                    targetMessageId: targetMsgId,
                    emojiId,
                    count,
                    isAdd,
                    reactedToBot,
                },
            });
        })().catch(err => {
            log.warn("处理 QQ 消息表态事件失败", { error: String(err) });
        });
    }

    private handleRecallNotice(event: OneBotIncomingEvent, noticeType: "group_recall" | "friend_recall"): void {
        const rec = event as Record<string, unknown>;
        const selfId = String(this.config.selfId);
        const recalledMsgId = String(rec.message_id ?? "").trim();
        const authorId = String(rec.user_id ?? "");
        const operatorId = String(rec.operator_id ?? authorId);
        if (!recalledMsgId || !authorId) return;

        const isGroup = noticeType === "group_recall";
        const groupId = isGroup ? String(rec.group_id ?? "") : "";
        if (isGroup && !groupId) return;

        const chatId = isGroup
            ? composeChatId("onebot", `group:${groupId}`)
            : composeChatId("onebot", `private:${authorId}`);
        this.evictRecalledMessageMeta(chatId, recalledMsgId);
        if (operatorId === selfId) return;

        const timestamp = new Date((event.time ?? Math.floor(Date.now() / 1000)) * 1000).toISOString();
        this.nc.push({
            type: "nc.message_recalled",
            scene: "onebot",
            chatId,
            messageId: recalledMsgId,
            messageIds: [recalledMsgId],
            userId: composeChatId("onebot", operatorId || authorId),
            timestamp,
            payload: {
                scene: "onebot",
                chatId,
                messageIds: [recalledMsgId],
                authorId: composeChatId("onebot", authorId),
                operatorId: operatorId ? composeChatId("onebot", operatorId) : undefined,
                timestamp,
                platformData: {
                    originalType: `notice.${noticeType}`,
                    recalledMessageId: recalledMsgId,
                    authorUserId: authorId,
                    operatorUserId: operatorId || undefined,
                },
            },
        });
    }

    private handleGroupBanNotice(event: OneBotIncomingEvent): void {
        const rec = event as Record<string, unknown>;
        const selfId = String(this.config.selfId);
        const groupId = String(rec.group_id ?? "");
        if (!groupId) return;

        const subType = String(rec.sub_type ?? "ban");
        const targetId = String(rec.user_id ?? "0");
        const operatorId = String(rec.operator_id ?? "");
        const durationSec = Number(rec.duration ?? 0);
        const chatId = composeChatId("onebot", `group:${groupId}`);
        const isWholeGroup = targetId === "0";
        const affectsSelf = targetId === selfId || isWholeGroup;

        if (affectsSelf) {
            if (subType === "lift_ban" || durationSec <= 0) {
                this.platformBannedChats.delete(chatId);
                log.info("QQ 群平台禁言已解除", { chatId, subType });
            } else {
                // 全员禁言 duration 常为 -1 或极大值，默认记 30 天上限直到收到 lift_ban
                const durationMs = durationSec > 0 ? durationSec * 1000 : 30 * 24 * 3600_000;
                this.platformBannedChats.set(chatId, Date.now() + durationMs);
                log.warn("当前账号在 QQ 群处于禁言状态", { chatId, durationSec, isWholeGroup });
            }
        }

        if (!operatorId || operatorId === selfId) return;
        (async () => {
            const operatorName = await this.fetchMentionDisplayName(operatorId, groupId) ?? operatorId;
            const targetName = isWholeGroup
                ? "全体成员"
                : targetId === selfId
                    ? "你"
                    : (await this.fetchMentionDisplayName(targetId, groupId) ?? targetId);
            const chatTitle = await this.fetchGroupName(groupId) ?? groupId;
            const actionDesc = subType === "lift_ban" || durationSec <= 0
                ? `解除了 ${targetName} 的禁言`
                : isWholeGroup
                    ? "开启了全员禁言"
                    : `禁言了 ${targetName} (${Math.max(1, Math.round(durationSec / 60))} 分钟)`;
            const timestamp = new Date((event.time ?? Math.floor(Date.now() / 1000)) * 1000).toISOString();
            const messageId = `ban_${event.time ?? Date.now()}_${groupId}_${targetId}_${subType}`;

            this.emitSyntheticGroupOrPrivateEvent({
                chatId,
                isGroup: true,
                actorRawId: operatorId,
                displayName: operatorName,
                chatTitle,
                text: `[🔇 群禁言] ${operatorName} ${actionDesc}`,
                messageId,
                timestamp,
                mentionsAgent: false,
                platformData: {
                    originalType: "notice.group_ban",
                    subType,
                    targetUserId: targetId,
                    operatorUserId: operatorId,
                    durationSec,
                },
            });
        })().catch(err => {
            log.warn("处理群禁言事件失败", { error: String(err) });
        });
    }

    private handleGroupUploadNotice(event: OneBotIncomingEvent): void {
        const rec = event as Record<string, unknown>;
        const selfId = String(this.config.selfId);
        const groupId = String(rec.group_id ?? "");
        const senderId = String(rec.user_id ?? "");
        const fileObj = rec.file && typeof rec.file === "object" ? rec.file as Record<string, unknown> : undefined;
        if (!groupId || !senderId || senderId === selfId || !fileObj) return;

        const fileId = String(fileObj.id ?? "");
        const fileName = String(fileObj.name ?? "attachment");
        const fileUrl = typeof fileObj.url === "string" ? fileObj.url : undefined;
        const fileSize = typeof fileObj.size === "number" ? fileObj.size : undefined;
        if (!fileId && !fileUrl) return;

        (async () => {
            const chatId = composeChatId("onebot", `group:${groupId}`);
            const senderName = await this.fetchMentionDisplayName(senderId, groupId) ?? senderId;
            const chatTitle = await this.fetchGroupName(groupId) ?? groupId;
            const timestamp = new Date((event.time ?? Math.floor(Date.now() / 1000)) * 1000).toISOString();
            const messageId = `upload_${event.time ?? Date.now()}_${groupId}_${fileId || fileName}`;

            this.emitSyntheticGroupOrPrivateEvent({
                chatId,
                isGroup: true,
                actorRawId: senderId,
                displayName: senderName,
                chatTitle,
                text: `[📎 群文件上传] ${senderName} 上传了群文件「${fileName}」`,
                messageId,
                timestamp,
                mentionsAgent: false,
                mediaInfo: {
                    type: "document",
                    url: fileUrl,
                    fileId: fileUrl || fileId,
                    uniqueFileId: fileId || fileName,
                    fileName,
                    fileSize,
                },
                platformData: {
                    originalType: "notice.group_upload",
                    file: fileObj,
                },
            });
        })().catch(err => {
            log.warn("处理群文件上传事件失败", { error: String(err) });
        });
    }

    private handleGroupMemberChangeNotice(
        event: OneBotIncomingEvent,
        noticeType: "group_increase" | "group_decrease",
    ): void {
        const rec = event as Record<string, unknown>;
        const selfId = String(this.config.selfId);
        const groupId = String(rec.group_id ?? "");
        const memberId = String(rec.user_id ?? "");
        if (!groupId || !memberId) return;

        const chatId = composeChatId("onebot", `group:${groupId}`);
        if (noticeType === "group_decrease" && memberId === selfId) {
            this.groupNameCache.delete(groupId);
            this.platformBannedChats.delete(chatId);
            for (const key of this.groupCardCache.keys()) {
                if (key.startsWith(`${groupId}:`)) this.groupCardCache.delete(key);
            }
            log.info("当前账号已离开或被移出 QQ 群，已清理群缓存", { groupId });
            return;
        }
        if (memberId === selfId) return;

        (async () => {
            const memberName = await this.fetchMentionDisplayName(memberId, noticeType === "group_increase" ? groupId : undefined) ?? memberId;
            const chatTitle = await this.fetchGroupName(groupId) ?? groupId;
            const subType = String(rec.sub_type ?? "");
            const desc = noticeType === "group_increase"
                ? `${memberName} 加入了群聊`
                : subType === "kick"
                    ? `${memberName} 被移出了群聊`
                    : `${memberName} 退出了群聊`;
            const timestamp = new Date((event.time ?? Math.floor(Date.now() / 1000)) * 1000).toISOString();
            const messageId = `member_${noticeType}_${event.time ?? Date.now()}_${groupId}_${memberId}`;

            this.emitSyntheticGroupOrPrivateEvent({
                chatId,
                isGroup: true,
                actorRawId: memberId,
                displayName: memberName,
                chatTitle,
                text: `[👋 群成员变动] ${desc}`,
                messageId,
                timestamp,
                mentionsAgent: false,
                platformData: {
                    originalType: `notice.${noticeType}`,
                    subType: subType || undefined,
                    memberUserId: memberId,
                },
            });
        })().catch(err => {
            log.warn("处理群成员变动事件失败", { error: String(err) });
        });
    }

    /**
     * 处理戳一戳 notice（OneBot v11: notice_type=notify + sub_type=poke）。
     *
     * NapCat 群戳带 group_id/user_id（发起者）/target_id（被戳者），好友戳只有
     * user_id/target_id。合成为 nc.message（模式同飞书 Reaction 事件）：
     * - 戳 bot 本身或私聊戳 → mentionsAgent/_urgent，走直接唤醒路径；
     * - 戳其他群友 → 仅作为环境上下文落盘/聚类，不唤醒。
     * NapCat 会回显 bot 自己发起的 poke，这类不再作为入站事件上报，避免自我反馈。
     */
    private handlePokeNotice(event: OneBotIncomingEvent): void {
        const rec = event as Record<string, unknown>;
        const selfId = String(this.config.selfId);
        if (rec.self_id != null && String(rec.self_id) !== selfId) return;

        const pokerId = String(rec.user_id ?? "");
        if (!pokerId || pokerId === selfId) return;
        const targetId = rec.target_id != null ? String(rec.target_id) : "";
        const groupId = rec.group_id != null ? String(rec.group_id) : "";

        (async () => {
            const isGroup = !!groupId;
            const chatId = isGroup
                ? composeChatId("onebot", `group:${groupId}`)
                : composeChatId("onebot", `private:${pokerId}`);
            const pokerName = await this.fetchMentionDisplayName(pokerId, isGroup ? groupId : undefined) ?? pokerId;
            const pokedSelf = targetId === selfId;
            const targetName = pokedSelf
                ? "你"
                : targetId
                    ? await this.fetchMentionDisplayName(targetId, isGroup ? groupId : undefined) ?? targetId
                    : "";
            const text = targetName
                ? `[👉 戳一戳] ${pokerName} 戳了${targetName === "你" ? "你" : ` ${targetName}`}`
                : `[👉 戳一戳] ${pokerName} 发起戳一戳`;

            const displayName = pokerName;
            const chatTitle = isGroup
                ? await this.fetchGroupName(groupId) ?? groupId
                : await this.fetchUserNickname(pokerId) ?? displayName;
            const timestamp = new Date((event.time ?? Math.floor(Date.now() / 1000)) * 1000).toISOString();
            // 戳一戳没有 message_id；合成唯一 ID 避免 message_log (chat_id, message_id) 主键去重丢事件
            const messageId = `poke_${event.time ?? Date.now()}_${pokerId}_${targetId || "0"}_${Math.random().toString(36).slice(2, 8)}`;
            const isDirectMessage = !isGroup;
            const mentionsAgent = pokedSelf;

            const core = {
                chatId,
                userId: composeChatId("onebot", pokerId),
                displayName,
                text,
                timestamp,
                messageId,
                chatTitle,
                chatType: isGroup ? "group" : "private",
                isDirectMessage,
                mentionsAgent,
                mentions: [],
                messageSegments: [],
            };
            const source = {
                scene: "onebot",
                platform: "onebot",
                chatId,
                userId: core.userId,
                chatType: core.chatType,
                messageId,
            };
            const platformData = {
                originalType: "notice.notify.poke",
                pokerUserId: pokerId,
                targetUserId: targetId || undefined,
                groupId: groupId || undefined,
                pokedSelf,
            };

            this.nc.push({
                type: "nc.message",
                scene: "onebot",
                ...core,
                source,
                payload: { scene: "onebot", ...core, source, platformData },
                _urgent: isDirectMessage || mentionsAgent,
            } as never);
            log.info("戳一戳事件已合成 nc.message", { chatId, pokerId, targetId: targetId || undefined, pokedSelf });
        })().catch(err => {
            log.warn("处理戳一戳事件失败", { error: String(err) });
        });
    }

    /**
     * 异步获取群名称，带缓存与 in-flight 去重。
     * 并发同一 groupId 时复用单次 RPC；调用 OneBot get_group_info API，成功后缓存结果。
     */
    private async fetchGroupName(groupId: string): Promise<string | undefined> {
        const cached = lruGet(this.groupNameCache, groupId);
        if (cached !== undefined) {
            return cached;
        }
        const inflight = this.inflightGroupNameFetch.get(groupId);
        if (inflight) return inflight;

        const promise = (async () => {
            try {
                const data = await this.callAction("get_group_info", { group_id: Number(groupId) }) as Record<string, unknown> | undefined;
                const name = typeof data?.group_name === "string" ? data.group_name : undefined;
                if (name) {
                    lruSet(this.groupNameCache, groupId, name, OneBotAdapter.GROUP_NAME_CACHE_MAX);
                    log.debug("获取群名成功", { groupId, groupName: name });
                }
                return name;
            } catch (err) {
                log.warn("获取群名失败", { groupId, error: String(err) });
                return undefined;
            } finally {
                this.inflightGroupNameFetch.delete(groupId);
            }
        })();
        this.inflightGroupNameFetch.set(groupId, promise);
        return promise;
    }

    /**
     * 异步获取用户昵称，带缓存与 in-flight 去重。
     * 并发同一 userId 时复用单次 RPC。
     */
    private async fetchUserNickname(userId: string): Promise<string | undefined> {
        const cached = lruGet(this.userNickCache, userId);
        if (cached !== undefined) {
            return cached;
        }
        const inflight = this.inflightUserNickFetch.get(userId);
        if (inflight) return inflight;

        const promise = (async () => {
            try {
                const data = await this.callAction("get_stranger_info", { user_id: Number(userId) }) as Record<string, unknown> | undefined;
                const nickname = typeof data?.nickname === "string" ? data.nickname : undefined;
                if (nickname) {
                    lruSet(this.userNickCache, userId, nickname, OneBotAdapter.USER_NICK_CACHE_MAX);
                    log.debug("获取用户昵称成功", { userId, nickname });
                }
                return nickname;
            } catch (err) {
                log.warn("获取用户昵称失败", { userId, error: String(err) });
                return undefined;
            } finally {
                this.inflightUserNickFetch.delete(userId);
            }
        })();
        this.inflightUserNickFetch.set(userId, promise);
        return promise;
    }

    /**
     * 解析入站引用回复目标：
     * 1. 优先命中适配器最近消息缓存与宿主 message_log；
     * 2. 未命中时（如 bot 启动前的旧消息或漏抓消息），自动通过 NapCat `get_msg` 回源补齐，
     *    并回调宿主写回 message_log，使 Meta / Subagent / RecordingPipeline 全链路都能看见被回复原文与媒体。
     */
    private async resolveIncomingReplyContext(
        chatId: string,
        replyToMessageId: string | undefined,
        replySegmentData?: Record<string, unknown>,
        options?: { skipRemoteFetch?: boolean },
    ): Promise<{
        replyTo?: string;
        replyToUserId?: string;
        replyToText?: string;
        repliedToAgent?: boolean;
    }> {
        if (!replyToMessageId) return {};
        if (this.isRecalledMessage(chatId, replyToMessageId)) return {};
        const selfCompositeId = composeChatId("onebot", String(this.config.selfId));
        const inlineQq = replySegmentData?.qq != null ? String(replySegmentData.qq).trim() : "";
        const inlineText = typeof replySegmentData?.text === "string" ? replySegmentData.text.trim() : "";

        const cached = this.lookupCachedMessageMeta(chatId, replyToMessageId);
        if (cached) {
            const replyToUserId = cached.userId || (inlineQq ? composeChatId("onebot", inlineQq) : undefined);
            const repliedToAgent = replyToUserId === selfCompositeId || inlineQq === String(this.config.selfId);
            return {
                replyTo: cached.displayName || replyToUserId,
                replyToUserId,
                replyToText: cached.text || inlineText || undefined,
                repliedToAgent,
            };
        }

        if (!options?.skipRemoteFetch) {
            try {
                const idParam = /^-?\d+$/.test(replyToMessageId) ? Number(replyToMessageId) : replyToMessageId;
                const rawResult = await this.callAction("get_msg", { message_id: idParam }) as Record<string, unknown>;
                const data = (rawResult?.data ?? rawResult) as Record<string, unknown> | undefined;
                if (data && typeof data === "object") {
                    const enriched = await this.enrichOneBotMessageRecord(data, { skipRemoteFetch: true });
                    const senderObj = data.sender && typeof data.sender === "object"
                        ? data.sender as Record<string, unknown>
                        : undefined;
                    const rawSenderId = String(
                        data.user_id ?? senderObj?.user_id ?? inlineQq ?? "",
                    ).trim();
                    const senderUserId = rawSenderId ? composeChatId("onebot", rawSenderId) : undefined;
                    const senderName = String(
                        senderObj?.card || senderObj?.nickname || rawSenderId || "",
                    ).trim();
                    const fetchedText = typeof enriched.text === "string" ? enriched.text : "";
                    const fetchedMediaInfo = enriched.mediaInfo as OneBotMediaInfo | undefined;
                    const serializedMediaInfo = fetchedMediaInfo ? JSON.stringify(fetchedMediaInfo) : undefined;

                    const meta: OneBotCachedMessageMeta = {
                        userId: senderUserId,
                        displayName: senderName || senderUserId,
                        text: fetchedText || inlineText || undefined,
                        mediaType: fetchedMediaInfo?.type,
                        mediaInfo: serializedMediaInfo,
                    };
                    this.rememberMessageMeta(chatId, replyToMessageId, meta);

                    if (senderUserId && this.dependencies?.onFetchedMessage) {
                        const rawTime = typeof data.time === "number" ? data.time : Math.floor(Date.now() / 1000);
                        this.dependencies.onFetchedMessage({
                            messageId: replyToMessageId,
                            chatId,
                            userId: senderUserId,
                            displayName: senderName || rawSenderId,
                            text: fetchedText || inlineText || "",
                            timestamp: new Date(rawTime * 1000).toISOString(),
                            replyToMessageId: typeof enriched.replyToMessageId === "string" ? enriched.replyToMessageId : undefined,
                            mediaType: fetchedMediaInfo?.type,
                            mediaInfo: serializedMediaInfo,
                            mentions: Array.isArray(enriched.mentions) ? enriched.mentions as OneBotMentionInfo[] : undefined,
                        });
                    }

                    const repliedToAgent = senderUserId === selfCompositeId || rawSenderId === String(this.config.selfId);
                    return {
                        replyTo: meta.displayName || senderUserId,
                        replyToUserId: senderUserId,
                        replyToText: meta.text,
                        repliedToAgent,
                    };
                }
            } catch (err) {
                log.debug("回源拉取 OneBot 被回复消息失败，使用本地回退", {
                    chatId,
                    replyToMessageId,
                    error: String(err),
                });
            }
        }

        if (inlineQq || inlineText) {
            const replyToUserId = inlineQq ? composeChatId("onebot", inlineQq) : undefined;
            return {
                replyTo: inlineQq || undefined,
                replyToUserId,
                replyToText: inlineText || undefined,
                repliedToAgent: inlineQq === String(this.config.selfId),
            };
        }

        return {};
    }

    private async normalizeIncomingMessage(
        event: OneBotIncomingEvent,
        options?: { skipRemoteFetch?: boolean },
    ): Promise<NormalizedOneBotIncomingMessage | null> {
        const messageType = event.message_type;
        const userId = String(event.user_id ?? event.sender?.user_id ?? "");
        if (!userId) return null;

        const groupId = messageType === "group" ? String(event.group_id ?? "") : undefined;
        const chatId = messageType === "group"
            ? composeChatId("onebot", `group:${groupId ?? ""}`)
            : composeChatId("onebot", `private:${userId}`);

        // 先缓存发送者群名片与昵称，供后续提及解析或同批处理使用
        if (event.sender?.nickname && userId) {
            lruSet(this.userNickCache, userId, event.sender.nickname, OneBotAdapter.USER_NICK_CACHE_MAX);
        }
        if (groupId && userId && event.sender?.card && event.sender.card.trim()) {
            lruSet(this.groupCardCache, `${groupId}:${userId}`, event.sender.card.trim(), OneBotAdapter.GROUP_CARD_CACHE_MAX);
        }

        const normalizedMessage = this.normalizeMessageSegments(event.message ?? event.raw_message ?? "");
        const displayName = event.sender?.card || event.sender?.nickname || userId;
        const messageId = String(event.message_id ?? "");
        const mentions = await this.extractMentions(normalizedMessage, groupId);
        const mentionsAgent = mentions.some(mention => mention.isSelf || mention.isAll);
        const mediaInfo = this.extractMediaInfo(normalizedMessage);
        const mentionLabels = new Map(mentions.map(mention => [mention.rawUserId, mention.displayName ?? mention.rawUserId]));
        const forwardedMessages: Array<Record<string, unknown>> = [];
        const text = await this.renderSegmentsWithForwards(normalizedMessage, mentionLabels, {
            skipRemoteFetch: options?.skipRemoteFetch,
            collectedForwards: forwardedMessages,
        });
        const replySegment = normalizedMessage.find(seg => seg.type === "reply");
        const replyToMessageId = extractFirstReplyId(normalizedMessage, event.reply?.message_id);
        const replyContext = await this.resolveIncomingReplyContext(
            chatId,
            replyToMessageId,
            replySegment?.data,
            options,
        );
        const normalizedText = text || (mediaInfo ? this.mediaPlaceholder(mediaInfo.type) : "");

        // chatTitle：命中缓存同步返回；未命中先用 fallback (groupId / displayName)，
        // 后台 fire-and-forget 触发 fetch 写入缓存，下条消息能用上漂亮名字。
        // 下游 main.ts 每条消息都会 upsert GroupModel.chatTitle，不依赖首条就有最终值。
        let chatTitle: string;
        if (messageType === "group") {
            const gid = groupId ?? "";
            const cached = lruGet(this.groupNameCache, gid);
            chatTitle = cached ?? gid;
            if (!cached && gid) {
                this.fetchGroupName(gid).catch(() => undefined);
            }
        } else {
            const cached = lruGet(this.userNickCache, userId);
            chatTitle = cached ?? displayName;
            if (!cached) {
                this.fetchUserNickname(userId).catch(() => undefined);
            }
        }

        const compositeUserId = composeChatId("onebot", userId);
        if (messageId) {
            this.rememberMessageMeta(chatId, messageId, {
                userId: compositeUserId,
                displayName,
                text: normalizedText,
                mediaType: mediaInfo?.type,
                mediaInfo: mediaInfo ? JSON.stringify(mediaInfo) : undefined,
            });
        }

        return {
            chatId,
            userId: compositeUserId,
            displayName,
            username: undefined,
            text: normalizedText,
            timestamp: new Date((event.time ?? Math.floor(Date.now() / 1000)) * 1000).toISOString(),
            messageId,
            replyToMessageId,
            replyTo: replyContext.replyTo,
            replyToUserId: replyContext.replyToUserId,
            replyToText: replyContext.replyToText,
            repliedToAgent: replyContext.repliedToAgent,
            chatTitle,
            chatType: messageType === "group" ? "group" : "private",
            isDirectMessage: messageType === "private",
            mentionsAgent,
            mentions,
            messageSegments: normalizedMessage,
            mediaInfo,
            ...(forwardedMessages.length > 0 ? { forwardedMessages } : {}),
        };
    }

    private normalizeMessageSegments(message: unknown): OneBotMessageSegment[] {
        if (Array.isArray(message)) {
            return message
                .map(seg => this.normalizeMessageSegment(seg))
                .filter((seg): seg is OneBotMessageSegment => !!seg);
        }
        const single = this.normalizeMessageSegment(message);
        if (single) return [single];
        if (typeof message === "string") return this.parseCqString(message);
        return [];
    }

    private normalizeMessageSegment(seg: unknown): OneBotMessageSegment | null {
        if (!seg || typeof seg !== "object") return null;
        const rec = seg as Record<string, unknown>;
        if (typeof rec.type !== "string") return null;
        const data = rec.data && typeof rec.data === "object"
            ? rec.data as Record<string, unknown>
            : {};
        return { type: rec.type, data };
    }

    private parseCqString(input: string): OneBotMessageSegment[] {
        const segments: OneBotMessageSegment[] = [];
        const regex = /\[CQ:([^,\]]+)((?:,[^\]]*)?)\]/g;
        let lastIndex = 0;
        let match: RegExpExecArray | null;

        while ((match = regex.exec(input)) !== null) {
            const before = input.slice(lastIndex, match.index);
            if (before) segments.push({ type: "text", data: { text: this.decodeCqEscapes(before) } });

            const type = match[1];
            const rawAttrs = match[2] ?? "";
            const data: Record<string, unknown> = {};
            if (rawAttrs) {
                for (const pair of rawAttrs.slice(1).split(",")) {
                    const eqIdx = pair.indexOf("=");
                    if (eqIdx === -1) continue;
                    const key = pair.slice(0, eqIdx);
                    const value = pair.slice(eqIdx + 1)
                        .replaceAll("&#44;", ",")
                        .replaceAll("&#91;", "[")
                        .replaceAll("&#93;", "]")
                        .replaceAll("&amp;", "&");
                    data[key] = value;
                }
            }
            segments.push({ type, data });
            lastIndex = regex.lastIndex;
        }

        const rest = input.slice(lastIndex);
        if (rest) segments.push({ type: "text", data: { text: this.decodeCqEscapes(rest) } });
        return segments;
    }

    private decodeCqEscapes(value: string): string {
        return value
            .replaceAll("&#44;", ",")
            .replaceAll("&#91;", "[")
            .replaceAll("&#93;", "]")
            .replaceAll("&amp;", "&");
    }

    private async extractMentions(message: OneBotMessageSegment[], groupId?: string): Promise<OneBotMentionInfo[]> {
        const result: OneBotMentionInfo[] = [];
        const seen = new Set<string>();
        for (const seg of message) {
            if (seg.type !== "at") continue;
            const rawUserId = normalizeMentionTargetUtil(seg.data?.qq ?? seg.data?.user_id ?? seg.data?.id);
            if (!rawUserId) continue;
            const key = rawUserId.toLowerCase();
            if (seen.has(key)) continue;
            seen.add(key);

            const isAll = rawUserId.toLowerCase() === "all";
            const isSelf = !isAll && rawUserId === String(this.config.selfId);
            const displayName = isAll
                ? "全体成员"
                : await this.fetchMentionDisplayName(rawUserId, groupId);
            result.push({
                userId: isAll ? "onebot:all" : composeChatId("onebot", rawUserId),
                rawUserId,
                displayName,
                isAll,
                isSelf,
            });
        }
        return result;
    }

    private async fetchMentionDisplayName(userId: string, groupId?: string): Promise<string | undefined> {
        if (groupId) {
            const cachedCard = lruGet(this.groupCardCache, `${groupId}:${userId}`);
            if (cachedCard) return cachedCard;
        }
        const cachedNick = lruGet(this.userNickCache, userId);
        if (cachedNick !== undefined) {
            return cachedNick;
        }
        if (groupId) {
            try {
                const result = await this.callAction("get_group_member_info", {
                    group_id: Number(groupId),
                    user_id: Number(userId),
                    no_cache: false,
                }) as Record<string, unknown>;
                const data = (result?.data ?? result) as Record<string, unknown> | undefined;
                const card = typeof data?.card === "string" && data.card.trim() ? data.card.trim() : undefined;
                const nickname = typeof data?.nickname === "string" && data.nickname.trim() ? data.nickname.trim() : undefined;
                if (card) {
                    lruSet(this.groupCardCache, `${groupId}:${userId}`, card, OneBotAdapter.GROUP_CARD_CACHE_MAX);
                }
                if (nickname) {
                    lruSet(this.userNickCache, userId, nickname, OneBotAdapter.USER_NICK_CACHE_MAX);
                }
                const name = card ?? nickname;
                if (name) {
                    return name;
                }
            } catch (err) {
                log.debug("获取被 @ 群成员昵称失败", { groupId, userId, error: String(err) });
            }
        }
        return this.fetchUserNickname(userId);
    }

    private extractSingleSegmentText(seg: OneBotMessageSegment, mentionLabels?: Map<string, string>): string {
        if (seg.type === "text") return String(seg.data?.text ?? "");
        if (seg.type === "at") {
            const rawUserId = normalizeMentionTargetUtil(seg.data?.qq ?? seg.data?.user_id ?? seg.data?.id);
            if (!rawUserId) return "@";
            const label = rawUserId.toLowerCase() === "all"
                ? "全体成员"
                : mentionLabels?.get(rawUserId) ?? rawUserId;
            return `@${label}`;
        }
        return formatOneBotRichSegment(seg) ?? "";
    }

    private extractText(message: OneBotMessageSegment[], mentionLabels?: Map<string, string>): string {
        return message.map(seg => this.extractSingleSegmentText(seg, mentionLabels)).join("").trim();
    }

    private extractReplyTo(message: OneBotMessageSegment[]): string | undefined {
        return extractFirstReplyId(message);
    }

    private extractMediaInfo(message: OneBotMessageSegment[]): OneBotMediaInfo | undefined {
        const attachments: OneBotMediaInfo[] = [];
        for (const seg of message) {
            const data = seg.data ?? {};
            if (seg.type === "image") {
                const url = typeof data.url === "string" ? data.url : undefined;
                const file = String(data.file ?? data.path ?? "");
                const fileId = String(data.file_id ?? file);
                const subType = typeof data.sub_type === "number" ? data.sub_type
                    : typeof data.sub_type === "string" ? Number(data.sub_type) : undefined;
                const isSticker = subType === 1;
                attachments.push({
                    type: isSticker ? "sticker" : "photo",
                    url,
                    fileId: url || fileId,
                    uniqueFileId: normalizeQqImageKey(String(data.file_unique ?? data.file_id ?? (file || url || fileId))),
                    fileName: typeof data.name === "string" ? data.name : (file ? path.basename(file) : undefined),
                    width: typeof data.width === "number" ? data.width : (typeof data.width === "string" ? Number(data.width) || undefined : undefined),
                    height: typeof data.height === "number" ? data.height : (typeof data.height === "string" ? Number(data.height) || undefined : undefined),
                    mimeType: typeof data.mime_type === "string" ? data.mime_type : undefined,
                    fileSize: typeof data.file_size === "number" ? data.file_size : (typeof data.file_size === "string" ? Number(data.file_size) || undefined : undefined),
                });
            }
            if (seg.type === "face") {
                const faceId = String(data.id ?? "");
                const rawHint = typeof data.result === "string" ? data.result : undefined;
                attachments.push({
                    type: "sticker",
                    fileId: `face:${faceId}`,
                    uniqueFileId: `face:${faceId}`,
                    emoji: qqFaceLabel(faceId, rawHint) ?? rawHint,
                });
            }
            if (seg.type === "mface") {
                const url = typeof data.url === "string" ? data.url : undefined;
                const emojiPackageId = String(data.emoji_package_id ?? "");
                const emojiId = String(data.emoji_id ?? "");
                attachments.push({
                    type: "sticker",
                    url,
                    fileId: url ?? `mface:${emojiPackageId}_${emojiId}`,
                    uniqueFileId: `mface:${emojiPackageId}_${emojiId}`,
                    emoji: typeof data.summary === "string" ? data.summary : undefined,
                });
            }
            if (seg.type === "video") {
                const url = typeof data.url === "string" ? data.url : undefined;
                const file = String(data.file ?? data.path ?? "");
                const fileId = String(data.file_id ?? file);
                attachments.push({
                    type: "video",
                    url,
                    fileId: url || fileId,
                    uniqueFileId: String(data.file_unique ?? data.file_id ?? (file || url || fileId)),
                    fileName: typeof data.name === "string" ? data.name : (file ? path.basename(file) : undefined),
                });
            }
            if (seg.type === "record") {
                const url = typeof data.url === "string" ? data.url : undefined;
                const file = String(data.file ?? data.path ?? "");
                const fileId = String(data.file_id ?? file);
                attachments.push({
                    type: "audio",
                    url,
                    fileId: url || fileId,
                    uniqueFileId: String(data.file_unique ?? data.file_id ?? (file || url || fileId)),
                    fileName: typeof data.name === "string" ? data.name : (file ? path.basename(file) : undefined),
                });
            }
            if (seg.type === "file") {
                const url = typeof data.url === "string" ? data.url : undefined;
                const file = String(data.file ?? data.path ?? "");
                const fileId = String(data.file_id ?? file);
                attachments.push({
                    type: "document",
                    url,
                    fileId: url || fileId,
                    uniqueFileId: String(data.file_unique ?? data.file_id ?? (file || url || fileId)),
                    fileName: typeof data.name === "string" ? data.name : (file ? path.basename(file) : undefined),
                });
            }
        }
        const validAttachments = attachments.filter(item => item.fileId);
        const first = validAttachments[0];
        if (!first) return undefined;
        return validAttachments.length > 1 ? { ...first, attachments: validAttachments } : first;
    }

    private mediaPlaceholder(type: OneBotMediaInfo["type"]): string {
        switch (type) {
            case "photo":
                return "[📷 图片]";
            case "sticker":
                return "[🎭 表情包]";
            case "video":
                return "[🎬 视频]";
            case "audio":
                return "[🎤 语音]";
            case "document":
                return "[📎 文件]";
            default:
                return "[📎 媒体]";
        }
    }


    private async callAction(action: string, params: Record<string, unknown>): Promise<unknown> {
        if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
            throw new Error("OneBot websocket is not connected");
        }

        const echo = `cgm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const payload = JSON.stringify({ action, params, echo });

        return await new Promise<unknown>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(echo);
                reject(new Error(`OneBot action timeout: ${action}`));
            }, 15000);

            this.pending.set(echo, { resolve, reject, timer });
            this.ws!.send(payload, (err) => {
                if (err) {
                    clearTimeout(timer);
                    this.pending.delete(echo);
                    reject(err instanceof Error ? err : new Error(String(err)));
                }
            });
        });
    }

    private resolveWorkspacePath(filePath: string): string {
        if (filePath.startsWith("/")) return path.resolve(filePath);
        const workspaceDir = path.join(process.cwd(), "workspace");
        return path.resolve(workspaceDir, filePath);
    }

    private async applyHumanizedDelay(_chatId: string, textLen: number): Promise<void> {
        void textLen;
        // Humanized delay is applied in sandbox host-call handling so it can be interrupted by new messages.
    }
}

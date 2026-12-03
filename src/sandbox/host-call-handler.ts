import { existsSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { ensureCompositeId, getGroupModelKey, getPlatform, isValidCompositeChatId, type PlatformName } from "../core/chat-id.js";
import {
    assertEgressAllowed,
    isExplicitReadBlocked,
    makePolicyContext,
    scrubAssociatedMemoriesByVisibility,
    scrubFactsByVisibility,
    scrubRowsByVisibility,
    type PolicyContext,
} from "../core/visibility-policy.js";
import {
    loadConfig,
    resolveComponentProfiles,
    saveConfig,
    validateConfig,
    DEFAULT_EMERGENCY_BLOCK_MESSAGE,
    type AppConfig,
    type EnvironmentVariable,
} from "../core/config.js";
import { validateCronMinInterval } from "../core/cron-matcher.js";
import { isChatBlockedByFilter } from "../core/inbound-filter.js";
import { createLogger } from "../core/logger.js";
import { describeImage, ensureSupportedFormat } from "../core/vision-processor.js";
import { polishOutboundAdapterArgs } from "../core/output-polisher.js";
import {
    normalizeMentionTarget as normalizeOneBotMentionTarget,
    normalizeMentionTargets as normalizeOneBotMentionTargets,
    summarizeOneBotMessage,
} from "../adapter/onebot-message-utils.js";
import { MemoryStoreV2 } from "../memory-v2/index.js";
import { embed } from "../memory-v2/embedding.js";
import { GlobalState } from "../main-agent/global-state.js";
import { createMemoryApi, scrubDossiers, scrubIdentityMatches } from "../meta-sandbox/meta-api/memory.js";
import { createPrivacyApi } from "../meta-sandbox/meta-api/privacy.js";
import type { AttentionAccumulator } from "../accumulator/attention-accumulator.js";
import type { PlatformAdapter } from "../adapter/platform-adapter.js";
import { userGate } from "../adapter/user-gate.js";
import { getTelegramMtcuteWriteTarget, TELEGRAM_MTCUTE_WRITE_METHODS } from "../core/telegram-mtcute-passthrough.js";
import {
    getOneBotNapCatReadPolicy,
    getOneBotNapCatWriteTarget,
    isOneBotNapCatWriteAction,
    normalizeOneBotNapCatAction,
    type OneBotNapCatReadPolicy,
} from "../core/onebot-napcat-passthrough.js";
import { timestampInputToIso } from "../core/timezone.js";
import { resolveTodoDueAt } from "../core/todo-expiry.js";
import { prefixedShortUuid } from "../core/ids.js";
import { SandboxPool } from "./sandbox-pool.js";
import { type Sandbox } from "./sandbox.js";
import { getPendingMessageSignal, SendInterruptedError, type InterruptedSendPayload } from "./send-interrupt.js";

const log = createLogger("sandbox-host-calls");

const humanizedLastSendTimes = new Map<string, number>();
const FEISHU_WRITE_ACTIONS = new Set([
    "message.delete", "message.patch", "message.update", "message.forward", "message.mergeForward",
    "messageReaction.create", "messageReaction.delete", "pin.create", "pin.delete",
    "chat.update", "chat.delete", "chatMembers.create", "chatMembers.delete", "chatMembers.meJoin",
    "chatManagers.addManagers", "chatManagers.deleteManagers", "chatMenuTree.create", "chatMenuTree.delete",
    "chatMenuTree.sort", "chatMenuItem.patch",
    "chatModeration.update", "chatAnnouncement.patch",
    "chatAnnouncementBlock.batchUpdate", "chatAnnouncementBlockChildren.create",
    "chatAnnouncementBlockChildren.batchDelete",
    "chatTopNotice.putTopNotice", "chatTopNotice.deleteTopNotice",
]);

export interface ManagedEnvPlan {
    hostVisible: Record<string, string>;
    sandboxVisible: Record<string, string>;
    managedKeys: string[];
}

interface McpBridgeLike {
    list(): unknown;
    connect(config: unknown): Promise<{ name: string; tools: unknown }>;
    disconnect(name: string): Promise<void>;
    call(serverName: string, toolName: string, toolArgs: Record<string, unknown>): Promise<unknown>;
}

interface DispatchApiLike {
    taskToGroup(chatId: string, taskSpec: unknown, options?: unknown): Promise<unknown>;
    getTask(taskId: string): Promise<unknown>;
    listTasks(options?: unknown): Promise<unknown>;
}

export interface CreateSandboxHostCallHandlerDeps {
    appConfig: AppConfig;
    globalState: GlobalState;
    accumulator: AttentionAccumulator;
    memory: MemoryStoreV2;
    adapters: PlatformAdapter[];
    sandbox: Sandbox;
    sandboxPool: SandboxPool;
    mcpBridge: McpBridgeLike;
    dispatchApi?: DispatchApiLike;
    buildEnvPlan: (envVars?: EnvironmentVariable[]) => ManagedEnvPlan;
    getCurrentEnvPlan: () => ManagedEnvPlan;
    setCurrentEnvPlan: (plan: ManagedEnvPlan) => void;
    applyHostManagedEnv: (plan: ManagedEnvPlan) => void;
}

function normalizeEnvVars(envVars?: EnvironmentVariable[]): EnvironmentVariable[] {
    if (!envVars || envVars.length === 0) return [];
    const out: EnvironmentVariable[] = [];
    const seen = new Set<string>();
    for (let i = envVars.length - 1; i >= 0; i--) {
        const ev = envVars[i];
        const key = String(ev.key ?? "").trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push({ key, value: String(ev.value ?? ""), scope: ev.scope });
    }
    return out.reverse();
}

function isValidEnvKey(key: string): boolean {
    return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key);
}

function isBoundChatWriteRestrictionEnabled(): boolean {
    // 与 chat_filter 等同走缓存；saveConfig 会刷新缓存，避免每次写调用强制重读文件
    // 并把测试/热重载注入的配置覆盖掉。
    return loadConfig().subagent?.restrictAdapterWritesToBoundChat === true;
}

/**
 * 为当前 host 调用构建 visibility 兜底上下文（boundChatId = 当前 sandbox 绑定的 chatId）。
 * 用缓存的 loadConfig（隐私配置无需比应用其余部分更激进地绕过缓存）。
 */
function buildPolicyContext(chatId: string, memory: MemoryStoreV2): PolicyContext {
    return makePolicyContext({
        boundChatId: chatId,
        privacy: loadConfig().privacy,
        getGroupModel: (key: string) => memory.getGroupModel(key),
        onViolation: (v) => log.warn("[visibility] 隐私兜底命中", { ...v }),
    });
}

function normalizeFeishuReadChatId(value: unknown): string {
    if (typeof value !== "string" || !/^(?:feishu:)?oc_[A-Za-z0-9_-]{1,200}$/.test(value)) {
        throw new Error("Feishu read requires a valid chatId (feishu:oc_...)");
    }
    return ensureCompositeId("feishu", value);
}

function decodeFeishuMediaReadTarget(fileId: unknown): string {
    try {
        if (typeof fileId !== "string" || fileId.length > 4096 || !/^feishu-media:[A-Za-z0-9_-]+$/.test(fileId)) throw new Error();
        const ref = JSON.parse(Buffer.from(fileId.slice(13), "base64url").toString("utf8"));
        const target = normalizeFeishuReadChatId(ref?.chatId);
        if (typeof ref.messageId !== "string" || !/^(?:feishu:)?om_[A-Za-z0-9_-]{1,200}$/.test(ref.messageId)
            || typeof ref.key !== "string" || !/^[A-Za-z0-9_-]{1,512}$/.test(ref.key)
            || (ref.type !== "image" && ref.type !== "file")) throw new Error();
        return target;
    } catch {
        throw new Error("Feishu invalid media reference");
    }
}

/**
 * 消息搜索按应用可见范围检索，不像其它读取接口那样自带 chat_id 归属。
 * 这里把范围收窄到绑定会话：请求了别的会话直接拒绝，其余情况一律改写成绑定会话，
 * 避免空数组或非数组形式被飞书当作「不加会话过滤」。
 */
function scopeFeishuSearchToBoundChat(args: unknown[], boundChatId: string): void {
    const bound = normalizeFeishuReadChatId(boundChatId);
    const rawOptions = args[1];
    if (rawOptions !== undefined && (rawOptions === null || typeof rawOptions !== "object" || Array.isArray(rawOptions))) {
        throw new Error("Feishu searchMessages options must be an object");
    }
    const options = (rawOptions ?? {}) as Record<string, unknown>;
    const rawFilter = options.filter;
    if (rawFilter !== undefined && (rawFilter === null || typeof rawFilter !== "object" || Array.isArray(rawFilter))) {
        throw new Error("Feishu searchMessages filter must be an object");
    }
    const filter = (rawFilter ?? {}) as Record<string, unknown>;
    const requested = filter.chat_ids === undefined ? [] : (Array.isArray(filter.chat_ids) ? filter.chat_ids : [filter.chat_ids]);
    for (const id of requested) {
        if (normalizeFeishuReadChatId(id) !== bound) {
            throw new Error(
                `[Sandbox privacy] feishu.searchMessages only allows reads from the bound chat (${boundChatId}); ` +
                "use memory or dispatch for cross-chat access."
            );
        }
    }
    filter.chat_ids = [bound];
    if (rawFilter === undefined) options.filter = filter;
    if (rawOptions === undefined) args[1] = options;
}

function getFeishuReadTarget(method: string, args: unknown[]): string | undefined {
    if (method === "feishu.getMessage" || method === "feishu.getHistory" || method === "feishu.getThreadMessages" || method === "feishu.getChat"
        || method === "feishu.getChatMembers" || method === "feishu.getChatMenu"
        || method === "feishu.getChatAnnouncement") {
        return normalizeFeishuReadChatId(args[0]);
    }
    if (method === "feishu.searchMessages") return undefined;
    if (method === "feishu.getBotInfo") return undefined;
    if (method === "feishu.sendSticker") return decodeFeishuMediaReadTarget(args[1]);
    if (method === "feishu.callApi") {
        const action = String(args[1] ?? "");
        if (action === "chat.list" || action === "chat.search") {
            throw new Error("Feishu global chat discovery is unavailable through the bound-chat API");
        }
        if ([
            "message.readUsers", "messageReaction.list", "messageReaction.batchQuery", "pin.list",
            "chat.link", "chatMembers.get", "chatMembers.isInChat",
            "chatModeration.get", "chatAnnouncement.get", "chatAnnouncementBlock.list", "chatMenuTree.get",
        ].includes(action)) return normalizeFeishuReadChatId(args[0]);
        return undefined;
    }
    if (method !== "feishu.downloadMedia") return undefined;
    const target = decodeFeishuMediaReadTarget(args[0]);
    if (args[1] !== undefined && normalizeFeishuReadChatId(args[1]) !== target) {
        throw new Error("Feishu media ownership mismatch: chatId must match the encoded media reference");
    }
    return target;
}

function normalizeOneBotExplicitChatTarget(raw: unknown): string | undefined {
    const text = String(raw ?? "").trim();
    if (!text) return undefined;
    if (text.startsWith("onebot:group:") || text.startsWith("onebot:private:")) return text;
    if (text.startsWith("group:") || text.startsWith("private:")) return `onebot:${text}`;
    return isValidCompositeChatId(text) ? text : `onebot:${text}`;
}

function getOneBotReadPolicy(method: string, args: unknown[]): OneBotNapCatReadPolicy | undefined {
    if (method === "onebot.getHistory" || method === "qq.getHistory") {
        return {
            targetChatId: normalizeOneBotExplicitChatTarget(args[0]),
            requireBoundChat: true,
        };
    }
    if (method === "onebot.getChatMembers" || method === "qq.getChatMembers") {
        return {
            targetChatId: normalizeOneBotExplicitChatTarget(args[0]),
            requireBoundChat: false,
        };
    }
    const native = getOneBotNativeParams(method, args);
    if (native) {
        return getOneBotNapCatReadPolicy(native.action, native.params);
    }
    return undefined;
}

/**
 * 识别 adapter 写调用并提取显式目标。
 *
 * `write` 与 `target` 必须一起返回：有些写方法（如 mtcute 的
 * answerText / replyText / *Media）按消息上下文发送，目标无法从参数中提取；
 * 调用方需要把它们按「默认目标 = 绑定 chat」处理，而不是当成读操作放行。
 */
function getAdapterWriteIntent(
    method: string,
    args: unknown[],
    adapter: PlatformAdapter,
): { write: boolean; target?: unknown } {
    if (adapter.getWriteMethods().includes(method)) return { write: true, target: args[0] };
    if (method === "feishu.callApi" && FEISHU_WRITE_ACTIONS.has(String(args[1] ?? ""))) {
        return { write: true, target: args[0] };
    }
    if (adapter.platform === "telegram" && method.startsWith("telegram.")) {
        const mtcuteMethod = method.slice("telegram.".length);
        if (TELEGRAM_MTCUTE_WRITE_METHODS.has(mtcuteMethod)) {
            return { write: true, target: getTelegramMtcuteWriteTarget(mtcuteMethod, args) };
        }
    }
    if (method === "telegram.mtcute") {
        const mtcuteMethod = String(args[0] ?? "");
        if (TELEGRAM_MTCUTE_WRITE_METHODS.has(mtcuteMethod)) {
            return { write: true, target: getTelegramMtcuteWriteTarget(mtcuteMethod, args.slice(1)) };
        }
    }
    if (adapter.platform === "onebot") {
        const native = getOneBotNativeParams(method, args);
        if (native && isOneBotNapCatWriteAction(native.action)) {
            return { write: true, target: getOneBotNapCatWriteTarget(native.action, native.params) };
        }
    }
    return { write: false };
}

/**
 * 解析写调用的实际目标 chat。
 *
 * - 显式 target：composite 直接使用；裸 ID 按绑定平台（background 用 adapter 平台）补全。
 * - self target（me / self）：返回 null，显式放行（adapter 自身会限定范围）。
 * - 无显式 target：退回绑定 chat；`__background__` 且无法解析出实际目标时返回
 *   undefined，由调用方 fail-closed。
 */
function resolveWriteChatId(
    chatId: string,
    adapter: PlatformAdapter,
    writeTarget: unknown,
): string | null | undefined {
    const platform = (chatId !== "__background__" && isValidCompositeChatId(chatId)
        ? getPlatform(chatId)
        // PlatformAdapter.platform 是字符串；实现方保证是已知平台名。
        : adapter.platform) as PlatformName;

    if (writeTarget != null) {
        if (isSelfTarget(writeTarget)) return null;
        if (typeof writeTarget === "string") {
            const target = writeTarget.trim();
            if (target) {
                return isValidCompositeChatId(target) ? target : ensureCompositeId(platform, target);
            }
        } else if (typeof writeTarget === "number" || typeof writeTarget === "bigint") {
            return ensureCompositeId(platform, String(writeTarget));
        }
        // 非空但无法解析的显式目标：按「无显式目标」处理（绑定 chat / fail-closed）。
    }

    if (chatId !== "__background__" && isValidCompositeChatId(chatId)) return chatId;
    return undefined;
}

function isSelfTarget(target: unknown): boolean {
    return typeof target === "string" && /^(me|self)$/i.test(target.trim());
}

function enforceBackgroundWriteRestriction(method: string, args: unknown[], adapter: PlatformAdapter): void {
    if (adapter.getWriteMethods().includes(method)) {
        throw new Error(
            `[Background sandbox] ${method} 不允许：请使用 notify 工具发送消息。`,
        );
    }
    if (method === "feishu.callApi" && FEISHU_WRITE_ACTIONS.has(String(args[1] ?? ""))) {
        throw new Error(`[Background sandbox] ${method} 不允许：请在绑定会话中执行飞书写操作。`);
    }
    if (method === "telegram.mtcute") {
        const mtcuteMethod = String(args[0] ?? "");
        if (TELEGRAM_MTCUTE_WRITE_METHODS.has(mtcuteMethod)) {
            const target = getTelegramMtcuteWriteTarget(mtcuteMethod, args.slice(1));
            if (target != null && !isSelfTarget(target)) {
                throw new Error(
                    `[Background sandbox] telegram.mtcute('${mtcuteMethod}') 不允许操作其他 chat，只允许自操作。`,
                );
            }
        }
    }
    if (adapter.platform === "telegram" && method.startsWith("telegram.")) {
        const mtcuteMethod = method.slice("telegram.".length);
        if (TELEGRAM_MTCUTE_WRITE_METHODS.has(mtcuteMethod)) {
            const target = getTelegramMtcuteWriteTarget(mtcuteMethod, args);
            if (target != null && !isSelfTarget(target)) {
                throw new Error(
                    `[Background sandbox] ${method} 不允许操作其他 chat，只允许自操作。`,
                );
            }
        }
    }
    if (adapter.platform === "onebot") {
        const native = getOneBotNativeParams(method, args);
        if (native && isOneBotNapCatWriteAction(native.action)) {
            const target = getOneBotNapCatWriteTarget(native.action, native.params);
            if (target == null || !isSelfTarget(target)) {
                throw new Error(
                    `[Background sandbox] ${method} 不允许：请使用 notify 工具发送消息。`,
                );
            }
        }
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function getCaptionLength(value: unknown): number {
    return value && typeof value === "object" && "caption" in value && typeof (value as { caption?: unknown }).caption === "string"
        ? ((value as { caption: string }).caption.length)
        : 0;
}

function getTelegramInputText(value: unknown): string {
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && "text" in value && typeof (value as { text?: unknown }).text === "string") {
        return (value as { text: string }).text;
    }
    return String(value ?? "");
}

function getDiscordMessageContent(value: unknown): string {
    if (typeof value === "string") return value;
    if (value && typeof value === "object" && "content" in value && typeof (value as { content?: unknown }).content === "string") {
        return (value as { content: string }).content;
    }
    return "";
}

function getOneBotNativeParams(method: string, args: unknown[]): { action: string; params: unknown } | null {
    if (method === "onebot.callApi" || method === "qq.callApi") {
        return { action: normalizeOneBotNapCatAction(String(args[0] ?? "")), params: args[1] };
    }
    if (method.startsWith("onebot.")) {
        return { action: normalizeOneBotNapCatAction(method.slice("onebot.".length)), params: args[0] };
    }
    if (method.startsWith("qq.")) {
        return { action: normalizeOneBotNapCatAction(method.slice("qq.".length)), params: args[0] };
    }
    return null;
}

function getOneBotNativeMessageText(params: unknown): string {
    const rec = params && typeof params === "object" ? params as Record<string, unknown> : {};
    return summarizeOneBotMessage(rec.message);
}

function getSendIntent(platform: string, method: string, args: unknown[]): (InterruptedSendPayload & { textLength: number }) | null {
    const chatId = String(args[0] ?? "");
    if (!chatId) return null;

    if (platform === "telegram") {
        switch (method) {
            case "telegram.sendText": {
                const text = getTelegramInputText(args[1]);
                return { method, chatId, text, textLength: text.length };
            }
            case "telegram.sendMedia": {
                const text = getCaptionLength(args[1]) > 0 ? String((args[1] as { caption: string }).caption) : "[media]";
                return { method, chatId, text, textLength: getCaptionLength(args[1]) };
            }
            case "telegram.sendFile": {
                const opts = args[2] as Record<string, unknown> | undefined;
                const text = typeof opts?.caption === "string" ? opts.caption : `[file:${String(args[1] ?? "")}]`;
                return { method, chatId, text, textLength: typeof opts?.caption === "string" ? opts.caption.length : 0 };
            }
            case "telegram.sendSticker":
                return { method, chatId, text: `[sticker:${String(args[1] ?? "")}]`, textLength: 0 };
            case "telegram.sendInlineBotResult":
                return { method, chatId, text: `[inline-bot-result:${String(args[2] ?? "")}]`, textLength: 0 };
            case "telegram.forwardMessage":
                return { method, chatId, text: `[forward:${String(args[2] ?? "")}]`, textLength: 0 };
            case "telegram.sendPoll": {
                const text = String(args[1] ?? "");
                return { method, chatId, text: `[poll:${text}]`, textLength: text.length };
            }
            default:
                return null;
        }
    }

    if (platform === "discord") {
        switch (method) {
            case "discord.send":
            case "discord.createMessage": {
                const text = getDiscordMessageContent(args[1]);
                return { method, chatId, text: text || "[message]", textLength: text.length };
            }
            case "discord.sendText": {
                const text = String(args[1] ?? "");
                return { method, chatId, text, textLength: text.length };
            }
            case "discord.sendMedia": {
                const text = getCaptionLength(args[1]) > 0 ? String((args[1] as { caption: string }).caption) : "[media]";
                return { method, chatId, text, textLength: getCaptionLength(args[1]) };
            }
            default:
                return null;
        }
    }

    if (platform === "feishu") {
        switch (method) {
            case "feishu.sendText": {
                const text = String(args[1] ?? "");
                return { method, chatId, text, textLength: text.length };
            }
            case "feishu.sendMessage":
                return { method, chatId, text: `[${String(args[1] ?? "message")}]`, textLength: 0 };
            case "feishu.sendMedia": {
                const text = getCaptionLength(args[1]) > 0 ? String((args[1] as { caption: string }).caption) : "[media]";
                return { method, chatId, text, textLength: getCaptionLength(args[1]) };
            }
            case "feishu.sendSticker":
                return { method, chatId, text: `[sticker:${String(args[1] ?? "")}]`, textLength: 0 };
            case "feishu.sendTemplateCard":
                return { method, chatId, text: `[template-card:${String(args[1] ?? "")}]`, textLength: 0 };
            case "feishu.sendCard":
                return { method, chatId, text: "[card]", textLength: 0 };
            default:
                return null;
        }
    }

    if (platform === "onebot") {
        switch (method) {
            case "onebot.sendMessage":
            case "qq.sendMessage": {
                const text = summarizeOneBotMessage(args[1]);
                return { method, chatId, text, textLength: text.length };
            }
            case "onebot.sendAt":
            case "qq.sendAt": {
                const mentionText = normalizeOneBotMentionTargets(args[1])
                    .map(qq => `@${qq}`)
                    .join(" ");
                const text = String(args[2] ?? "");
                const rendered = `${mentionText}${text ? (text.startsWith(" ") ? text : ` ${text}`) : ""}`;
                return { method, chatId, text: rendered, textLength: text.length };
            }
            case "onebot.sendText":
            case "qq.sendText": {
                const text = String(args[1] ?? "");
                return { method, chatId, text, textLength: text.length };
            }
            case "onebot.sendMedia":
            case "qq.sendMedia": {
                const text = getCaptionLength(args[1]) > 0 ? String((args[1] as { caption: string }).caption) : "[media]";
                return { method, chatId, text, textLength: getCaptionLength(args[1]) };
            }
            case "onebot.sendFile":
            case "qq.sendFile": {
                const opts = args[2] as Record<string, unknown> | undefined;
                const text = typeof opts?.caption === "string" ? opts.caption : `[file:${String(args[1] ?? "")}]`;
                return { method, chatId, text, textLength: typeof opts?.caption === "string" ? opts.caption.length : 0 };
            }
            case "onebot.sendSticker":
            case "qq.sendSticker": {
                const opts = args[2] as Record<string, unknown> | undefined;
                const text = typeof opts?.caption === "string" ? opts.caption : `[sticker:${String(args[1] ?? "")}]`;
                return { method, chatId, text, textLength: typeof opts?.caption === "string" ? opts.caption.length : 0 };
            }
            case "onebot.sendFace":
            case "qq.sendFace":
                return { method, chatId, text: `[face:${String(args[1] ?? "")}]`, textLength: 0 };
            default: {
                const native = getOneBotNativeParams(method, args);
                if (!native) return null;
                const target = getOneBotNapCatWriteTarget(native.action, native.params);
                if (!target) return null;
                const text = getOneBotNativeMessageText(native.params);
                return { method, chatId: target, text: text || `[${native.action}]`, textLength: text.length };
            }
        }
    }

    return null;
}

function normalizeOutboundMessageId(value: unknown, stripPrefix?: string): string | undefined {
    if (value == null) return undefined;
    if (typeof value === "string" || typeof value === "number" || typeof value === "bigint") {
        let s = String(value).trim();
        if (!s) return undefined;
        if (stripPrefix && s.startsWith(stripPrefix)) {
            s = s.slice(stripPrefix.length).trim();
        }
        return s || undefined;
    }
    if (typeof value === "object") {
        const rec = value as Record<string, unknown>;
        if (rec.id != null) return normalizeOutboundMessageId(rec.id, stripPrefix);
        if (rec.messageId != null) return normalizeOutboundMessageId(rec.messageId, stripPrefix);
        if (rec.message_id != null) return normalizeOutboundMessageId(rec.message_id, stripPrefix);
    }
    return undefined;
}

function extractOneBotReplyIdsFromPayload(message: unknown): string[] {
    const ids: string[] = [];
    if (typeof message === "string") {
        const re = /\[CQ:reply,[^\]]*?\bid=([^,\]]+)/g;
        let match: RegExpExecArray | null;
        while ((match = re.exec(message)) !== null) {
            const id = match[1]?.trim();
            if (id) ids.push(id);
        }
        return ids;
    }
    if (Array.isArray(message)) {
        for (const seg of message) {
            if (!seg || typeof seg !== "object") continue;
            const rec = seg as Record<string, unknown>;
            if (rec.type !== "reply") continue;
            const data = rec.data && typeof rec.data === "object" ? rec.data as Record<string, unknown> : undefined;
            const id = normalizeOutboundMessageId(data?.id ?? data?.message_id);
            if (id) ids.push(id);
        }
    }
    return ids;
}

function extractOutboundReplyTargets(
    boundChatId: string,
    adapter: PlatformAdapter,
    method: string,
    args: unknown[],
    defaultWriteChatId: string | null | undefined,
): Array<{ chatId: string; messageId: string }> {
    const targets: Array<{ chatId: string; messageId: string }> = [];
    const pushDefault = (rawId: unknown, stripPrefix?: string) => {
        if (!defaultWriteChatId) return;
        const messageId = normalizeOutboundMessageId(rawId, stripPrefix);
        if (messageId) targets.push({ chatId: defaultWriteChatId, messageId });
    };

    if (adapter.platform === "telegram") {
        switch (method) {
            case "telegram.sendText":
            case "telegram.sendMedia":
            case "telegram.sendFile":
            case "telegram.sendSticker":
            case "telegram.sendMediaGroup": {
                const opts = args[2] && typeof args[2] === "object" ? args[2] as Record<string, unknown> : undefined;
                pushDefault(opts?.replyTo ?? opts?.reply_to_message_id);
                pushDefault(opts?.commentTo);
                break;
            }
            case "telegram.sendPoll":
            case "telegram.sendInlineBotResult": {
                const opts = args[3] && typeof args[3] === "object" ? args[3] as Record<string, unknown> : undefined;
                pushDefault(opts?.replyTo ?? opts?.reply_to_message_id);
                pushDefault(opts?.commentTo);
                break;
            }
            case "telegram.sendReaction": {
                if (args[2] !== null) {
                    pushDefault(args[1]);
                }
                break;
            }
            case "telegram.forwardMessage": {
                const sourceChatId = resolveWriteChatId(boundChatId, adapter, args[1]);
                if (sourceChatId) {
                    const rawIds = Array.isArray(args[2]) ? args[2] : [args[2]];
                    for (const rawId of rawIds) {
                        const messageId = normalizeOutboundMessageId(rawId);
                        if (messageId) targets.push({ chatId: sourceChatId, messageId });
                    }
                }
                break;
            }
            default: {
                const mtcuteMethod = method === "telegram.mtcute"
                    ? String(args[0] ?? "")
                    : method.startsWith("telegram.")
                        ? method.slice("telegram.".length)
                        : "";
                const mtcuteArgs = method === "telegram.mtcute" ? args.slice(1) : args;
                if ([
                    "replyText", "replyMedia", "replyMediaGroup",
                    "commentText", "commentMedia", "commentMediaGroup",
                ].includes(mtcuteMethod)) {
                    const msgArg = mtcuteArgs[0];
                    const msgChat = msgArg && typeof msgArg === "object" && (msgArg as Record<string, unknown>).chat && typeof (msgArg as Record<string, unknown>).chat === "object"
                        ? resolveWriteChatId(boundChatId, adapter, ((msgArg as Record<string, unknown>).chat as Record<string, unknown>).id)
                        : defaultWriteChatId;
                    const messageId = normalizeOutboundMessageId(msgArg);
                    if (msgChat && messageId) targets.push({ chatId: msgChat, messageId });
                } else if ([
                    "quoteWithText", "quoteWithMedia", "quoteWithMediaGroup", "sendCopy",
                ].includes(mtcuteMethod)) {
                    const first = mtcuteArgs[0] && typeof mtcuteArgs[0] === "object"
                        ? mtcuteArgs[0] as Record<string, unknown>
                        : undefined;
                    const msgObj = first?.message;
                    const msgChat = msgObj && typeof msgObj === "object" && (msgObj as Record<string, unknown>).chat && typeof (msgObj as Record<string, unknown>).chat === "object"
                        ? resolveWriteChatId(boundChatId, adapter, ((msgObj as Record<string, unknown>).chat as Record<string, unknown>).id)
                        : defaultWriteChatId;
                    const messageId = normalizeOutboundMessageId(msgObj);
                    if (msgChat && messageId) targets.push({ chatId: msgChat, messageId });
                }
                break;
            }
        }
        return targets;
    }

    if (adapter.platform === "onebot") {
        switch (method) {
            case "onebot.sendMessage":
            case "qq.sendMessage":
            case "onebot.sendText":
            case "qq.sendText": {
                for (const id of extractOneBotReplyIdsFromPayload(args[1])) {
                    pushDefault(id);
                }
                const opts = args[2] && typeof args[2] === "object" ? args[2] as Record<string, unknown> : undefined;
                pushDefault(opts?.replyTo);
                break;
            }
            case "onebot.sendAt":
            case "qq.sendAt": {
                for (const id of extractOneBotReplyIdsFromPayload(args[2])) {
                    pushDefault(id);
                }
                const opts = args[3] && typeof args[3] === "object" ? args[3] as Record<string, unknown> : undefined;
                pushDefault(opts?.replyTo);
                break;
            }
            case "onebot.sendMedia":
            case "qq.sendMedia":
            case "onebot.sendFile":
            case "qq.sendFile":
            case "onebot.sendSticker":
            case "qq.sendSticker":
            case "onebot.sendFace":
            case "qq.sendFace": {
                const opts = args[2] && typeof args[2] === "object" ? args[2] as Record<string, unknown> : undefined;
                pushDefault(opts?.replyTo);
                break;
            }
            case "onebot.sendReaction":
            case "qq.sendReaction": {
                pushDefault(args[1]);
                break;
            }
            default: {
                const native = getOneBotNativeParams(method, args);
                if (native && native.params && typeof native.params === "object") {
                    const params = native.params as Record<string, unknown>;
                    const baseAction = native.action.replace(/_async$/, "");
                    if (["send_group_msg", "send_private_msg", "send_msg"].includes(baseAction)) {
                        for (const id of extractOneBotReplyIdsFromPayload(params.message)) {
                            pushDefault(id);
                        }
                        pushDefault(params.reply_to ?? params.replyTo);
                    } else if (baseAction === "set_msg_emoji_like" && params.set !== false) {
                        pushDefault(params.message_id);
                    }
                }
                break;
            }
        }
        return targets;
    }

    if (adapter.platform === "feishu") {
        switch (method) {
            case "feishu.sendText":
            case "feishu.sendMedia":
            case "feishu.sendSticker":
            case "feishu.sendCard": {
                const opts = args[2] && typeof args[2] === "object" ? args[2] as Record<string, unknown> : undefined;
                pushDefault(opts?.replyToMessageId ?? opts?.replyTo, "feishu:");
                break;
            }
            case "feishu.sendMessage":
            case "feishu.sendTemplateCard": {
                const opts = args[3] && typeof args[3] === "object" ? args[3] as Record<string, unknown> : undefined;
                pushDefault(opts?.replyToMessageId ?? opts?.replyTo, "feishu:");
                break;
            }
            case "feishu.sendReaction": {
                pushDefault(args[1], "feishu:");
                break;
            }
            case "feishu.callApi": {
                const action = String(args[1] ?? "");
                const payload = args[2] && typeof args[2] === "object" ? args[2] as Record<string, unknown> : undefined;
                const pathObj = payload?.path && typeof payload.path === "object" ? payload.path as Record<string, unknown> : undefined;
                const dataObj = payload?.data && typeof payload.data === "object" ? payload.data as Record<string, unknown> : undefined;
                if (action === "message.reply" || action === "messageReaction.create" || action === "message.forward") {
                    pushDefault(pathObj?.message_id, "feishu:");
                } else if (action === "message.mergeForward" && Array.isArray(dataObj?.message_id_list)) {
                    for (const rawId of dataObj.message_id_list) {
                        pushDefault(rawId, "feishu:");
                    }
                }
                break;
            }
            default:
                break;
        }
        return targets;
    }

    if (adapter.platform === "discord") {
        switch (method) {
            case "discord.send":
            case "discord.createMessage": {
                const opts = args[1] && typeof args[1] === "object" ? args[1] as Record<string, unknown> : undefined;
                const replyObj = opts?.reply && typeof opts.reply === "object" ? opts.reply as Record<string, unknown> : undefined;
                const msgRefObj = opts?.message_reference && typeof opts.message_reference === "object"
                    ? opts.message_reference as Record<string, unknown>
                    : undefined;
                pushDefault(replyObj?.messageReference ?? msgRefObj?.message_id ?? opts?.replyTo);
                break;
            }
            case "discord.sendText":
            case "discord.sendMedia": {
                const opts = args[2] && typeof args[2] === "object" ? args[2] as Record<string, unknown> : undefined;
                const replyObj = opts?.reply && typeof opts.reply === "object" ? opts.reply as Record<string, unknown> : undefined;
                pushDefault(opts?.replyTo ?? replyObj?.messageReference);
                break;
            }
            case "discord.sendReaction":
            case "discord.addReaction": {
                pushDefault(args[1]);
                break;
            }
            default:
                break;
        }
        return targets;
    }

    return targets;
}

export function createSandboxHostCallHandler(chatId: string, deps: CreateSandboxHostCallHandlerDeps) {
    const {
        appConfig,
        globalState,
        accumulator,
        memory,
        adapters,
        sandbox,
        sandboxPool,
        mcpBridge,
        dispatchApi,
        buildEnvPlan,
        getCurrentEnvPlan,
        setCurrentEnvPlan,
        applyHostManagedEnv,
    } = deps;

    const listSchedulerItems = () => globalState.getSchedulerEvents()
        .filter((event) => (event.bindingId ?? event.chatId) === chatId)
        .map((event) => ({
        id: event.id,
        type: event.type,
        description: event.callback ?? event.taskTemplate ?? event.description,
        bindingId: event.bindingId ?? event.chatId,
        triggerAt: event.triggerAt,
        cronExpr: event.cronExpr,
        taskDescription: event.callback ?? event.taskTemplate,
        createdAt: event.createdAt,
        triggered: event.triggered,
    }));

    const listSchedulerItemsForRemind = () => {
        const items = listSchedulerItems();
        const untriggered = items.filter((event) => !event.triggered);
        const latestTriggered = items
            .filter((event) => !!event.triggered)
            .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
            .slice(0, 10);
        return [...untriggered, ...latestTriggered];
    };

    const isMessageRecalled = (targetChatId: string, msgId: string): boolean =>
        memory?.isMessageRecalled?.(targetChatId, msgId) ?? false;

    const assertOutboundTargetsNotRecalled = (
        adapter: PlatformAdapter,
        method: string,
        args: unknown[],
        defaultWriteChatId: string | null | undefined,
    ): void => {
        const targets = extractOutboundReplyTargets(chatId, adapter, method, args, defaultWriteChatId);
        for (const target of targets) {
            if (isMessageRecalled(target.chatId, target.messageId)) {
                throw new Error(
                    `目标消息 #${target.messageId} 已被发送者撤回，已取消回复/表态。请勿再回复、引用或调侃已撤回的消息。`,
                );
            }
        }
    };

    const assertNotInterruptedByPendingRecall = (
        adapter: PlatformAdapter,
        method: string,
        args: unknown[],
    ): void => {
        const signal = getPendingMessageSignal(chatId);
        if ((signal?.getPendingRecallCount?.() ?? 0) <= 0) return;
        const intent = getSendIntent(adapter.platform, method, args);
        if (intent) {
            throw new SendInterruptedError(intent);
        }
    };

    const applyInterruptibleHumanizedDelay = async (
        adapter: PlatformAdapter,
        method: string,
        args: unknown[],
    ): Promise<void> => {
        const intent = getSendIntent(adapter.platform, method, args);
        if (!intent) return;

        const signal = getPendingMessageSignal(chatId);
        if ((signal?.getPendingRecallCount?.() ?? 0) > 0) {
            throw new SendInterruptedError(intent);
        }

        const cfg = adapter.platform === "telegram"
            ? appConfig.telegram?.humanizedDelay
            : adapter.platform === "onebot"
                ? appConfig.onebot?.humanizedDelay
                : undefined;
        if (!cfg?.enabled) return;
        const targetPlatform = adapter.platform === "telegram" ? "telegram" : "onebot";
        if (adapter.isChatMuted?.(ensureCompositeId(targetPlatform, intent.chatId))) return;

        const targetDelay = Math.max(cfg.minDelay, Math.min(cfg.maxDelay, intent.textLength * cfg.msPerChar));
        const targetChatId = ensureCompositeId(targetPlatform, intent.chatId);
        const lastSend = humanizedLastSendTimes.get(targetChatId) ?? 0;
        const waitMs = Math.max(0, targetDelay - (Date.now() - lastSend));

        if (signal?.getPendingCount()) {
            throw new SendInterruptedError(intent);
        }
        if (waitMs <= 0) {
            humanizedLastSendTimes.set(targetChatId, Date.now());
            return;
        }

        const sinceVersion = signal?.getVersion() ?? 0;
        log.debug("interruptible humanized delay: waiting", {
            chatId,
            method,
            waitMs,
            textLength: intent.textLength,
        });
        const interrupted = signal
            ? await signal.waitForChange(sinceVersion, waitMs)
            : (await sleep(waitMs), false);
        if (interrupted) {
            throw new SendInterruptedError(intent);
        }
        humanizedLastSendTimes.set(targetChatId, Date.now());
    };

    return async (method: string, args: unknown[]) => {
        // 每次 host 调用最多构建一次 visibility 兜底上下文（懒加载，仅隐私相关分支会触发）。
        let _policy: PolicyContext | undefined;
        const policy = (): PolicyContext => (_policy ??= buildPolicyContext(chatId, memory));

        const replyRoute = method === "feishu.resolveReplyRoute";
        const authorizationMethod = replyRoute ? String(args[2] ?? "") : method;
        if (replyRoute) {
            if (!/^feishu\.send(?:Text|Message|Media|Sticker|TemplateCard|Card)$/.test(authorizationMethod)) {
                throw new Error("Feishu reply route requires a supported send method");
            }
            normalizeFeishuReadChatId(args[0]);
        }
        const adapter = adapters.find((item) => item.canHandle(authorizationMethod));
        if (replyRoute && (!adapter || adapter.platform !== "feishu" || !adapter.getWriteMethods().includes(authorizationMethod))) {
            throw new Error("Feishu reply route requires an available send method");
        }
        if (adapter) {
            if (adapter.platform === "feishu") {
                // 搜索按应用可见范围检索，不像其它读取接口自带 chat 归属，先收窄到绑定会话。
                if (method === "feishu.searchMessages") scopeFeishuSearchToBoundChat(args, chatId);
                const target = getFeishuReadTarget(method, args);
                if (target !== undefined) {
                    if (isExplicitReadBlocked(target, policy())) {
                        throw new Error(`[Sandbox privacy] ${method} blocked: target chat is private.`);
                    }
                    if (target !== chatId) {
                        throw new Error(
                            `[Sandbox privacy] ${method} only allows reads from the bound chat (${chatId}); ` +
                            "use memory or dispatch for cross-chat access."
                        );
                    }
                    if (method === "feishu.getMessage") {
                        const rawMsgId = normalizeOutboundMessageId(args[1], "feishu:");
                        if (rawMsgId && isMessageRecalled(target, rawMsgId)) {
                            throw new Error(`消息 #${rawMsgId} 已被发送者撤回`);
                        }
                    }
                }
            }
            if (adapter.platform === "onebot") {
                const readPolicy = getOneBotReadPolicy(method, args);
                if (readPolicy?.globalDiscovery) {
                    throw new Error(
                        `[Sandbox privacy] ${method} blocked: global recent-contact discovery may expose private chats.`
                    );
                }
                if (readPolicy?.targetChatId) {
                    if (isExplicitReadBlocked(readPolicy.targetChatId, policy())) {
                        throw new Error(`[Sandbox privacy] ${method} blocked: target chat is private.`);
                    }
                    if (readPolicy.requireBoundChat && readPolicy.targetChatId !== chatId) {
                        throw new Error(
                            `[Sandbox privacy] ${method} only allows reads from the bound chat (${chatId}); ` +
                            "use memory or dispatch for cross-chat access."
                        );
                    }
                }
                if (chatId !== "__background__" && isValidCompositeChatId(chatId)) {
                    if (method === "onebot.getMessage" || method === "qq.getMessage") {
                        const rawMsgId = normalizeOutboundMessageId(args[0]);
                        if (rawMsgId && isMessageRecalled(chatId, rawMsgId)) {
                            throw new Error(`消息 #${rawMsgId} 已被发送者撤回`);
                        }
                    } else {
                        const native = getOneBotNativeParams(method, args);
                        if (native?.action === "get_msg" && native.params && typeof native.params === "object") {
                            const rawMsgId = normalizeOutboundMessageId((native.params as Record<string, unknown>).message_id);
                            if (rawMsgId && isMessageRecalled(chatId, rawMsgId)) {
                                throw new Error(`消息 #${rawMsgId} 已被发送者撤回`);
                            }
                        }
                    }
                }
            }
            // 提取一次写意图，R2 隔离与全局严格开关共用。
            const writeIntent = getAdapterWriteIntent(authorizationMethod, args, adapter);
            const writeTarget = writeIntent.target;
            const externalTarget = writeTarget != null && !isSelfTarget(writeTarget)
                && chatId !== "__background__" && isValidCompositeChatId(chatId)
                ? ensureCompositeId(getPlatform(chatId), String(writeTarget))
                : null;

            // chat_filter 出站闸口（无条件、fail-closed）：必须先于 R2 与
            // restrictAdapterWritesToBoundChat 判定，且不依赖该开关（现网为 false）。
            // 读方法直接放行；self target 放行；显式目标无法解析时退回绑定 chat；
            // __background__ 且无法解析出实际目标时拒绝写调用。
            let resolvedWriteChatId: string | null | undefined;
            if (writeIntent.write) {
                resolvedWriteChatId = resolveWriteChatId(chatId, adapter, writeTarget);
                if (resolvedWriteChatId === undefined) {
                    throw new Error(
                        `[chat_filter] ${method} 被拦截：无法确定写入目标 chat，拒绝 __background__ 写操作。`
                    );
                }
                if (resolvedWriteChatId !== null && isChatBlockedByFilter(loadConfig().chatFilter, resolvedWriteChatId)) {
                    throw new Error(
                        `[chat_filter] ${method} 被拦截：目标 chat=${resolvedWriteChatId} 被 chat_filter 禁止。`
                    );
                }
            }

            // R2 写隔离：私密会话内容不得外发（始终生效，独立于 restrictAdapterWritesToBoundChat 全局开关）。
            if (externalTarget) {
                assertEgressAllowed("egress-write", authorizationMethod, externalTarget, policy());
            }
            // 全局严格开关：限制写操作只能发往绑定 chat。
            if (isBoundChatWriteRestrictionEnabled()) {
                if (chatId === "__background__") {
                    enforceBackgroundWriteRestriction(authorizationMethod, args, adapter);
                } else if (externalTarget && externalTarget !== chatId) {
                    throw new Error(
                        `[Sandbox 安全限制] ${method} 被拦截：当前 sandbox 绑定 chat=${chatId}，` +
                        `不允许向 chat=${externalTarget} 发送消息。`
                    );
                }
            }
            if (replyRoute) {
                // Only expose routing metadata after the corresponding send's authorization.
                const parent = await adapter.handleCall("feishu.getMessage", [args[0], args[1]]);
                if (!parent || typeof parent !== "object" || Array.isArray(parent)) {
                    throw new Error("Feishu reply route requires parent message metadata");
                }
                const threadId = (parent as Record<string, unknown>).threadId;
                return typeof threadId === "string" && threadId.length > 0;
            }

            const defaultReplyChatId = resolvedWriteChatId
                ?? externalTarget
                ?? (chatId !== "__background__" && isValidCompositeChatId(chatId) ? chatId : undefined);
            if (writeIntent.write) {
                assertOutboundTargetsNotRecalled(adapter, method, args, defaultReplyChatId);
                assertNotInterruptedByPendingRecall(adapter, method, args);
            }

            const polishResult = await polishOutboundAdapterArgs(adapter.platform, method, args, {
                chatId: externalTarget ?? chatId,
                memory,
            });
            const effectiveArgs = polishResult.args;
            await applyInterruptibleHumanizedDelay(adapter, method, effectiveArgs);
            if (writeIntent.write) {
                assertOutboundTargetsNotRecalled(adapter, method, effectiveArgs, defaultReplyChatId);
            }
            let adapterResult = await adapter.handleCall(method, effectiveArgs);
            if (method === "telegram.getMessages" && Array.isArray(adapterResult)) {
                const readChatId = resolveWriteChatId(chatId, adapter, effectiveArgs[0]);
                if (readChatId) {
                    adapterResult = adapterResult.map((item) => {
                        if (!item || typeof item !== "object") return item;
                        const msgId = normalizeOutboundMessageId((item as Record<string, unknown>).id);
                        return msgId && isMessageRecalled(readChatId, msgId) ? null : item;
                    });
                }
            } else if ((method === "onebot.getHistory" || method === "qq.getHistory") && Array.isArray(adapterResult)) {
                const readChatId = normalizeOneBotExplicitChatTarget(effectiveArgs[0])
                    ?? (chatId !== "__background__" && isValidCompositeChatId(chatId) ? chatId : undefined);
                if (readChatId) {
                    adapterResult = adapterResult.filter((item) => {
                        if (!item || typeof item !== "object") return true;
                        const rec = item as Record<string, unknown>;
                        const msgId = normalizeOutboundMessageId(rec.message_id ?? rec.real_id);
                        return !(msgId && isMessageRecalled(readChatId, msgId));
                    });
                }
            } else if (method === "feishu.getHistory" && adapterResult && typeof adapterResult === "object" && !Array.isArray(adapterResult)) {
                const readChatId = normalizeFeishuReadChatId(effectiveArgs[0]);
                const rec = adapterResult as Record<string, unknown>;
                if (Array.isArray(rec.items)) {
                    adapterResult = {
                        ...rec,
                        items: rec.items.filter((item) => {
                            if (!item || typeof item !== "object") return true;
                            const itemRec = item as Record<string, unknown>;
                            const msgId = normalizeOutboundMessageId(itemRec.messageId ?? itemRec.message_id, "feishu:");
                            return !(msgId && isMessageRecalled(readChatId, msgId));
                        }),
                    };
                }
            }
            if (
                polishResult.changed
                && polishResult.polishedText !== undefined
                && adapterResult
                && typeof adapterResult === "object"
                && !Array.isArray(adapterResult)
            ) {
                return {
                    ...(adapterResult as Record<string, unknown>),
                    polishedText: polishResult.polishedText,
                };
            }
            return adapterResult;
        }

        switch (method) {
            case "shell.listTabs":
                return sandbox.listShellTabs();
            case "shell.detach":
                return sandbox.detachDefaultTab(String(args[0]));
            case "shell.read":
                return sandbox.readShellTab(
                    args[0] != null ? String(args[0]) : undefined,
                    args[1] != null ? Number(args[1]) : undefined,
                );
            case "shell.runBackground":
                return sandbox.runShellBackground(
                    String(args[0]),
                    (args[1] as { tabId?: string; idleTimeout?: number; maxDuration?: number }) ?? undefined,
                );
            case "shell.sendInput":
                sandbox.sendShellInput(String(args[0]), args[1] != null ? String(args[1]) : undefined);
                return;
            case "shell.kill":
                return sandbox.killShellTab(args[0] != null ? String(args[0]) : undefined);
            case "shell.cwd":
                return sandbox.getShellCwd();
            default:
                break;
        }

        if (method === "cron.add") {
            const [name, cronExpr, taskDescription] = args as [string, string, string];
            if (!validateCronMinInterval(cronExpr, 60)) {
                throw new Error("cron 最短触发间隔为 1 小时");
            }
            const maxCrons = appConfig.subagent?.scheduler?.maxCrons ?? 10;
            const existing = globalState.getSchedulerEvents()
                .filter((event) => (event.bindingId ?? event.chatId) === chatId)
                .filter((event) => event.type === "cron");
            if (existing.length >= maxCrons) {
                throw new Error(`cron 数量上限 ${maxCrons}，请先删除不需要的任务`);
            }
            const duplicate = existing.find((event) => event.taskTemplate === taskDescription);
            if (duplicate) {
                throw new Error(`已存在完全相同的 cron 任务描述: ${duplicate.id}`);
            }
            const event = globalState.addCron("__meta__", name, cronExpr, taskDescription, {
                bindingId: chatId,
                name,
                callback: taskDescription,
            });
            return { id: event.id, items: listSchedulerItems() };
        }
        if (method === "cron.remove") {
            const id = String(args[0]);
            globalState.cancelSchedulerEvent(id);
            return;
        }
        if (method === "cron.list") {
            return globalState.getSchedulerEvents()
                .filter((event) => (event.bindingId ?? event.chatId) === chatId)
                .filter((event) => event.type === "cron")
                .map((event) => ({
                    id: event.id,
                    name: event.name ?? event.description,
                    cronExpr: event.cronExpr,
                }));
        }

        if (method === "runtime.remind") {
            const [description, delayMinutes] = args as [string, number];
            if (typeof delayMinutes !== "number" || delayMinutes < 1) {
                throw new Error("remind 最短 1 分钟");
            }
            if (delayMinutes > 525600) {
                throw new Error("remind 最长 365 天（525600 分钟）");
            }
            const maxReminders = appConfig.subagent?.scheduler?.maxReminders ?? 10;
            const existingReminders = globalState.getSchedulerEvents()
                .filter((event) => (event.bindingId ?? event.chatId) === chatId)
                .filter((event) => event.type === "reminder" && !event.triggered);
            if (existingReminders.length >= maxReminders) {
                throw new Error(`remind 数量上限 ${maxReminders}，请等待已有提醒触发或手动取消`);
            }
            const duplicate = existingReminders.find((event) => event.description === description);
            if (duplicate) {
                throw new Error(`已存在完全相同的提醒描述: ${duplicate.id}`);
            }
            const triggerAt = new Date(Date.now() + delayMinutes * 60000).toISOString();
            const event = globalState.addReminder("__meta__", description, triggerAt, undefined, {
                bindingId: chatId,
                name: description.slice(0, 60),
                callback: description,
            });
            log.info("runtime.remind 已设置", { id: event.id, chatId, triggerAt, description: description.slice(0, 80) });
            return { reminderId: event.id, triggerAt, items: listSchedulerItemsForRemind() };
        }

        if (method === "runtime.elevate") {
            const [request, options] = args as [string, { urgency?: string; data?: unknown } | undefined];
            const description = String(request ?? "").trim();
            if (!description) {
                throw new Error("runtime.elevate request 不能为空");
            }
            const urgency = options?.urgency === "high" ? "high" : "normal";
            const now = Date.now();
            const id = prefixedShortUuid("elevate:");
            accumulator.ingest(0, {
                chatId: "__meta__",
                source: "WAKE_CONDITION",
                enqueuedAt: now,
                pressure: urgency === "high" ? 100 : 80,
                payload: {
                    id,
                    type: "wake_condition",
                    description,
                    bindingId: chatId,
                    callback: description,
                    data: {
                        type: "subagent_elevation",
                        sourceChatId: chatId,
                        urgency,
                        data: options?.data ?? null,
                    },
                },
            });
            const enqueuedAt = new Date(now).toISOString();
            log.info("runtime.elevate 已入队 Meta attention", { id, chatId, urgency, description: description.slice(0, 120) });
            return { ok: true, id, enqueuedAt };
        }

        if (method === "runtime.env.list") {
            const cfg = loadConfig("config.yaml", true);
            return normalizeEnvVars(cfg.envVars);
        }
        if (method === "runtime.env.get") {
            const key = String(args[0] ?? "").trim();
            if (!key) return null;
            const cfg = loadConfig("config.yaml", true);
            const list = normalizeEnvVars(cfg.envVars);
            const found = list.find((ev) => ev.key === key);
            return found ?? null;
        }
        if (method === "runtime.env.set") {
            const key = String(args[0] ?? "").trim();
            const value = String(args[1] ?? "");
            const scopeRaw = String(args[2] ?? "both").trim().toLowerCase();
            const scope = (scopeRaw === "host" || scopeRaw === "sandbox" || scopeRaw === "both")
                ? scopeRaw as EnvironmentVariable["scope"]
                : "both";
            if (!isValidEnvKey(key)) {
                throw new Error(`非法 env key: ${key}`);
            }

            const cfg = loadConfig("config.yaml", true);
            const list = normalizeEnvVars(cfg.envVars);
            const nextList = list.filter((ev) => ev.key !== key);
            nextList.push({ key, value, scope });
            cfg.envVars = nextList.length > 0 ? nextList : undefined;

            const validation = validateConfig(cfg);
            if (!validation.valid) {
                throw new Error(validation.errors.join("; "));
            }
            const save = saveConfig(cfg);
            if (!save.ok) {
                throw new Error(save.error || "saveConfig failed");
            }

            const nextPlan = buildEnvPlan(nextList);
            setCurrentEnvPlan(nextPlan);
            applyHostManagedEnv(nextPlan);
            await sandboxPool.updateManagedEnv(nextPlan.sandboxVisible, nextPlan.managedKeys);
            log.info("runtime.env.set 已应用", { key, scope });
            return { ok: true, key, scope, value };
        }
        if (method === "runtime.env.delete") {
            const key = String(args[0] ?? "").trim();
            if (!key) return { ok: true, deleted: false };
            const cfg = loadConfig("config.yaml", true);
            const list = normalizeEnvVars(cfg.envVars);
            const had = list.some((ev) => ev.key === key);
            const nextList = list.filter((ev) => ev.key !== key);
            cfg.envVars = nextList.length > 0 ? nextList : undefined;

            const save = saveConfig(cfg);
            if (!save.ok) {
                throw new Error(save.error || "saveConfig failed");
            }

            const nextPlan = buildEnvPlan(nextList);
            setCurrentEnvPlan(nextPlan);
            applyHostManagedEnv(nextPlan);
            await sandboxPool.updateManagedEnv(nextPlan.sandboxVisible, nextPlan.managedKeys);
            log.info("runtime.env.delete 已应用", { key, deleted: had });
            return { ok: true, deleted: had };
        }

        if (method === "todo.list") {
            const options = (args[0] as { includeExpired?: boolean } | undefined) ?? undefined;
            return memory.todoList(chatId, options);
        }
        if (method === "todo.get") {
            return memory.todoGet(chatId, String(args[0]));
        }
        if (method === "todo.upsert") {
            const [key, content, options] = args as [string, string, { dueAt?: string | number | Date | null; forever?: boolean } | undefined];
            return memory.todoUpsert(chatId, key, content, resolveTodoDueAt(options));
        }
        if (method === "todo.remove") {
            memory.todoRemove(chatId, String(args[0]));
            return;
        }

        if (method === "vision.see") {
            const first = args[0];
            const hasOptions = first && typeof first === "object" && !Array.isArray(first);
            let customPrompt: string | undefined;
            let imagePaths: string[];
            if (hasOptions) {
                const opts = first as { prompt?: unknown };
                if (typeof opts.prompt === "string" && opts.prompt.trim()) {
                    customPrompt = opts.prompt.trim();
                }
                imagePaths = args.slice(1) as string[];
            } else {
                imagePaths = args as string[];
            }
            if (!imagePaths || imagePaths.length === 0) {
                throw new Error("vision.see() 至少需要传入一个图片路径");
            }
            const workspaceRoot = resolve("workspace");
            const visionConfigs = resolveComponentProfiles("vision");

            const results = await Promise.all(imagePaths.map(async (userPath) => {
                let resolvedPath: string;
                if (userPath.startsWith("/")) {
                    resolvedPath = resolve(userPath);
                } else {
                    resolvedPath = resolve(workspaceRoot, userPath);
                }
                const rel = relative(workspaceRoot, resolvedPath);
                if (rel.startsWith("..") || resolve(workspaceRoot, rel) !== resolvedPath) {
                    throw new Error(`[vision 安全限制] 路径 "${userPath}" 超出 workspace 范围。`);
                }
                if (!existsSync(resolvedPath)) {
                    throw new Error(`文件不存在: ${userPath}`);
                }

                const rawBuffer = readFileSync(resolvedPath);
                const ext = resolvedPath.split(".").pop()?.toLowerCase() ?? "";
                const mimeMap: Record<string, string> = {
                    jpg: "image/jpeg",
                    jpeg: "image/jpeg",
                    png: "image/png",
                    webp: "image/webp",
                    gif: "image/gif",
                    bmp: "image/bmp",
                    tiff: "image/tiff",
                    tif: "image/tiff",
                    avif: "image/avif",
                    svg: "image/svg+xml",
                };
                const mimeType = mimeMap[ext] ?? "image/png";
                const { buffer, mimeType: finalMime } = await ensureSupportedFormat(rawBuffer, mimeType);
                return describeImage(buffer, finalMime, visionConfigs, customPrompt);
            }));

            return results;
        }

        if (method === "memory.searchFacts") {
            const [query, options] = args as [string, { subject?: string; categories?: string[]; limit?: number } | undefined];
            // R1：丢弃 visibility=private 且来源 ≠ 当前会话的 fact（跨私聊/敏感群泄露兜底）。
            const facts = memory.searchFacts(query, {
                ...options,
                categories: options?.categories as any,
            });
            return scrubFactsByVisibility(facts, policy(), method).kept;
        }
        if (method === "memory.searchTopics") {
            const [query, options] = args as [string, { chatId?: string; after?: string | number | Date; before?: string | number | Date; limit?: number } | undefined];
            const ctx = policy();
            // R1（显式 target）：显式请求其它私密会话的话题 → 直接拦截返回空。
            if (options?.chatId && isExplicitReadBlocked(options.chatId, ctx)) return [];
            const rows = memory.searchTopics(query, {
                ...options,
                after: timestampInputToIso(options?.after) ?? undefined,
                before: timestampInputToIso(options?.before) ?? undefined,
                chatId: options?.chatId ?? chatId,
            });
            const visibleRows = scrubRowsByVisibility(rows, (r) => r.chatId, ctx, method).kept;
            return scrubAssociatedMemoriesByVisibility(visibleRows, ctx, method).kept;
        }
        if (method === "memory.searchMessages") {
            const [query, options] = args as [string, { chatId?: string; userId?: string; after?: string | number | Date; before?: string | number | Date; limit?: number } | undefined];
            const ctx = policy();
            // R1（显式 target）：显式请求其它私密会话的消息记录 → 直接拦截返回空。
            if (options?.chatId && isExplicitReadBlocked(options.chatId, ctx)) return [];
            const rows = memory.searchMessages(query, {
                ...options,
                after: timestampInputToIso(options?.after) ?? undefined,
                before: timestampInputToIso(options?.before) ?? undefined,
                chatId: options?.chatId ?? chatId,
            });
            return scrubRowsByVisibility(rows, (r) => r.chatId, ctx, method).kept;
        }
        if (method === "memory.getUserProfile") {
            const [userId, targetChatId] = args as [string, string | undefined];
            const ctx = policy();
            // R1（显式 target）：显式查别的私密会话的群内画像 → 收窄回当前会话视角。
            const effective = (targetChatId && isExplicitReadBlocked(targetChatId, ctx)) ? chatId : (targetChatId ?? chatId);
            // Alias fallback: agent 可能传 displayName/username 而非规范 userId
            let resolvedUserId = userId;
            if (!memory.getPersonIdentity(userId)) {
                const aliasHits = memory.searchByAlias(userId, 1);
                if (aliasHits.length > 0) {
                    resolvedUserId = aliasHits[0].userId;
                    log.info("getUserProfile alias resolved", { from: userId, to: resolvedUserId } as any);
                }
            }
            const profile = memory.getUserProfile(resolvedUserId, effective) as unknown as Record<string, unknown> | null;
            if (profile && Array.isArray((profile as { recentFacts?: unknown[] }).recentFacts)) {
                (profile as { recentFacts: unknown[] }).recentFacts =
                    scrubFactsByVisibility((profile as { recentFacts: any[] }).recentFacts, ctx, method).kept;
            }
            return profile;
        }
        if (method === "memory.getRecentInteractions") {
            const [targetChatId, userId, limit] = args as [string | null | undefined, string | undefined, number | undefined];
            const ctx = policy();
            const explicitChatId = typeof targetChatId === "string" && targetChatId.trim().length > 0 ? targetChatId : undefined;
            // R1（显式 target）：显式拉别的私密会话的交互记录 → 拦截返回空。
            if (explicitChatId && isExplicitReadBlocked(explicitChatId, ctx)) return [];
            const mapped = memory.getRecentInteractions(explicitChatId, userId, limit).map((interaction) => {
                const identity = memory.getPersonIdentity(interaction.userId);
                const displayName = identity?.displayName ?? interaction.userId;
                const groupModel = memory.getGroupModel(getGroupModelKey(interaction.chatId));
                const chatTitle = groupModel?.chatTitle?.trim() || interaction.chatId;
                return {
                    ...interaction,
                    displayName,
                    userLabel: `${displayName}(${interaction.userId})`,
                    chatLabel: `${chatTitle}(${interaction.chatId})`,
                };
            });
            // R1（聚合）：丢弃来源私密且 ≠ 当前会话的交互行。
            return scrubRowsByVisibility(mapped, (r) => r.chatId, ctx, method).kept;
        }
        if (method === "memory.resolvePerson") {
            const [query, options] = args as [string, { chatId?: string; limit?: number } | undefined];
            const api = createMemoryApi(memory);
            const result = await api.resolvePerson(query, { ...options, chatId: options?.chatId ?? chatId });
            scrubIdentityMatches(result.matches, policy()); // matches[].profile.recentFacts 泄露点
            return result;
        }
        if (method === "memory.getPersonDossier") {
            const [queryOrUserId, options] = args as [string, {
                chatId?: string;
                limit?: number;
                factsLimit?: number;
                interactionsLimit?: number;
                topicsLimit?: number;
                messagesLimit?: number;
                groupProfilesLimit?: number;
            } | undefined];
            const api = createMemoryApi(memory);
            const result = await api.getPersonDossier(queryOrUserId, { ...options, chatId: options?.chatId ?? chatId });
            // R1（聚合）：人物档案跨所有会话聚合，逐项丢弃来源私密且 ≠ 当前会话的数据。
            scrubDossiers(result.dossiers, policy());
            return result;
        }
        if (method === "memory.searchAgentMemory") {
            const [query, options] = args as [string, {
                chatId?: string;
                actorType?: "meta" | "subagent" | "harness" | "system";
                kind?: string;
                after?: string | number | Date;
                before?: string | number | Date;
                limit?: number;
            } | undefined];
            const ctx = policy();
            if (options?.chatId && isExplicitReadBlocked(options.chatId, ctx)) return { sessionDigests: [] };
            const api = createMemoryApi(memory);
            const result = await api.searchAgentMemory(query, {
                ...options,
                chatId: options?.chatId ?? chatId,
                after: timestampInputToIso(options?.after) ?? undefined,
                before: timestampInputToIso(options?.before) ?? undefined,
                kind: options?.kind as any,
            });
            result.sessionDigests = scrubRowsByVisibility(result.sessionDigests, (r) => r.sourceChatId ?? r.targetChatId, ctx, method).kept;
            return result;
        }
        if (method === "memory.getTimeline") {
            const [options] = args as [{
                chatId?: string;
                after?: string | number | Date;
                before?: string | number | Date;
                limit?: number;
                includeTopics?: boolean;
                includeDigests?: boolean;
            } | undefined];
            const ctx = policy();
            if (options?.chatId && isExplicitReadBlocked(options.chatId, ctx)) return { entries: [] };
            const api = createMemoryApi(memory);
            const result = await api.getTimeline({
                ...options,
                chatId: options?.chatId ?? chatId,
                after: timestampInputToIso(options?.after) ?? undefined,
                before: timestampInputToIso(options?.before) ?? undefined,
            });
            result.entries = scrubRowsByVisibility(result.entries, (r) => r.chatId, ctx, method).kept;
            return result;
        }
        if (method === "memory.semanticSearch") {
            const [rawQuery, options] = args as [string, { scope?: "facts" | "topics" | "all"; limit?: number } | undefined];
            const query = String(rawQuery ?? "").slice(0, 200);
            const limit = options?.limit ?? 5;
            const embeddingConfig = memory.getEmbeddingConfig();

            if (embeddingConfig) {
                try {
                    const [queryEmbedding] = await embed([query], embeddingConfig);
                    // 本地向量话题检索：按当前会话收窄。
                    const topicChatId = chatId;
                    // 向量快路径绕过了 recall 的可见性守卫，这里在源头补上兜底。
                    const ctx = policy();
                    const rawFacts = options?.scope === "topics"
                        ? []
                        : scrubFactsByVisibility(
                            memory.vectorSearchFactsAsync
                                ? await memory.vectorSearchFactsAsync(queryEmbedding, limit)
                                : memory.vectorSearchFacts(queryEmbedding, limit),
                            ctx,
                            method,
                        ).kept;
                    const rawTopics = options?.scope === "facts"
                        ? []
                        : scrubRowsByVisibility(
                            memory.vectorSearchTopicsAsync
                                ? await memory.vectorSearchTopicsAsync(queryEmbedding, limit, topicChatId)
                                : memory.vectorSearchTopics(queryEmbedding, limit, topicChatId),
                            (t) => t.chatId,
                            ctx,
                            method,
                        ).kept;
                    const factResults = rawFacts.map((fact) => ({
                        type: "fact" as const,
                        content: `[${fact.subject} · ${fact.category}] ${fact.content}`,
                        score: fact.similarity,
                    }));
                    const topicResults = rawTopics.map((topic) => ({
                        type: "topic" as const,
                        content: `${topic.label} — ${topic.summary}`,
                        score: topic.similarity,
                    }));

                    return [...factResults, ...topicResults]
                        .sort((a, b) => b.score - a.score)
                        .slice(0, limit);
                } catch (err) {
                    log.warn("memory.semanticSearch 向量检索失败，fallback recall", { error: String(err) });
                }
            }

            const recallResult = await memory.recall(query, { chatId, maxResults: limit });
            // recall() 不做可见性兜底（其结果现携带 sourceChatId/visibility）；与上面的向量快路径一致，
            // 在 chokepoint 这里统一 scrub 掉来源私密且 ≠ 当前会话的 fact / topic。
            const ctx = policy();
            const scrubbedFacts = scrubFactsByVisibility(recallResult.facts, ctx, method).kept;
            const scrubbedTopics = scrubRowsByVisibility(recallResult.topics, (t) => t.chatId, ctx, method).kept;
            const factResults = (options?.scope === "topics"
                ? []
                : scrubbedFacts.map((fact) => ({
                    type: "fact" as const,
                    content: `[${fact.subject} · ${fact.category}] ${fact.content}`,
                    score: fact.confidence,
                })));
            const topicResults = (options?.scope === "facts"
                ? []
                : scrubbedTopics.map((topic) => ({
                    type: "topic" as const,
                    content: `${topic.label} — ${topic.summary}`,
                    score: (topic.callbackPotential ?? 0) / 100,
                })));
            return [...factResults, ...topicResults].slice(0, limit);
        }

        if (method === "dispatch.taskToGroup") {
            if (!dispatchApi) {
                throw new Error("dispatch module is not available in this host context");
            }
            const targetChatId = String(args[0] ?? "").trim();
            if (!isValidCompositeChatId(targetChatId)) {
                throw new Error(`dispatch.taskToGroup 需要 composite chatId，收到: ${targetChatId || "(empty)"}`);
            }
            if (targetChatId === chatId) {
                throw new Error("当前 Subagent 不能 dispatch 给自己；当前群内行动请直接调用平台 API。");
            }
            // R2 dispatch 隔离：私密会话不得把任务派出去，也不得把任务派进别人的私密会话。
            assertEgressAllowed("egress-dispatch", method, targetChatId, policy());
            return dispatchApi.taskToGroup(targetChatId, args[1], {
                source: {
                    type: "subagent",
                    chatId,
                },
            });
        }
        if (method === "dispatch.getTask") {
            if (!dispatchApi) {
                throw new Error("dispatch module is not available in this host context");
            }
            return dispatchApi.getTask(String(args[0] ?? ""));
        }
        if (method === "dispatch.listTasks") {
            if (!dispatchApi) {
                throw new Error("dispatch module is not available in this host context");
            }
            return dispatchApi.listTasks(args[0]);
        }

        // privacy.* 复用 Meta 侧的 createPrivacyApi（同一套 source/visibility 计算）；
        // 唯一差异是当前会话默认 chatId（Meta 无"当前会话"，需显式传）。
        if (method === "privacy.markSensitive" || method === "privacy.status") {
            const privacyApi = createPrivacyApi(
                memory,
                () => policy().deps,
                // enforce=off 时整个隐私系统关闭：markSensitive 不应再落库（否则后续改回 block 会突然生效）。
                () => {
                    const p = loadConfig().privacy;
                    return p?.allowLlmMarkSensitive !== false && p?.enforce !== "off";
                },
            );
            const rawTarget = args[0] as string | undefined;
            const target = typeof rawTarget === "string" && rawTarget.trim().length > 0 ? rawTarget.trim() : chatId;
            if (method === "privacy.markSensitive") {
                const rawReason = args[1] as string | undefined;
                const reason = typeof rawReason === "string" && rawReason.trim().length > 0 ? rawReason.trim() : undefined;
                log.info("privacy.markSensitive", { boundChatId: chatId, target, reason: reason?.slice(0, 120) });
                return privacyApi.markSensitive(target, reason);
            }
            return privacyApi.status(target);
        }

        // emergency.block：紧急拉黑对方（跨平台）。新拉黑时发一次预设文案 + 拉黑（幂等，只能拉不能解）。
        if (method === "emergency.block") {
            const platform = getPlatform(chatId);
            const rawUserId = args[0] as string | undefined;
            if (platform === "feishu" && (typeof rawUserId !== "string" || !/^feishu:ou_[A-Za-z0-9_-]{1,200}$/.test(rawUserId.trim()))) {
                throw new Error("emergency.block requires an explicit Feishu userId (feishu:ou_...); use the sender's userId, not the chatId.");
            }
            // 省略 userId 时默认拉黑当前会话对方（私聊场景 chatId 即对端 composite id）。
            let target = typeof rawUserId === "string" && rawUserId.trim().length > 0 ? rawUserId.trim() : chatId;
            if (!target.includes(":")) target = ensureCompositeId(platform, target);
            const rawReason = args[1] as string | undefined;
            const reason = typeof rawReason === "string" && rawReason.trim().length > 0 ? rawReason.trim() : undefined;

            const { newlyBlocked } = userGate.block(target);
            let notified = false;
            if (newlyBlocked) {
                // 通过当前平台 adapter 的 sendText 发一次预设文案（send 失败不影响拉黑）。
                const adapter = adapters.find(a => a.platform === platform);
                const message = loadConfig().emergencyBlock?.message ?? DEFAULT_EMERGENCY_BLOCK_MESSAGE;
                if (adapter) {
                    try {
                        // 与 :490-529 的 adapter 写闸口保持一致：被 chat_filter 拦截的会话
                        // 不得发出预设文案（拉黑动作本身仍生效）。
                        if (isChatBlockedByFilter(loadConfig().chatFilter, chatId)) {
                            throw new Error(`[chat_filter] emergency.block 拒绝向 chat=${chatId} 发送预设文案。`);
                        }
                        await adapter.handleCall(`${platform}.sendText`, [chatId, message]);
                        notified = true;
                    } catch (err) {
                        log.warn("emergency.block: 预设文案发送失败", { chatId, error: String(err).slice(0, 120) });
                    }
                }
            }
            log.info("emergency.block", { boundChatId: chatId, target, reason: reason?.slice(0, 120), newlyBlocked, notified });
            return { userId: target, blocked: true, alreadyBlocked: !newlyBlocked, notified };
        }

        if (method === "mcp.list") {
            return mcpBridge.list();
        }
        if (method === "mcp.connect") {
            const [config] = args;
            const server = await mcpBridge.connect(config);
            return { name: server.name, tools: server.tools };
        }
        if (method === "mcp.disconnect") {
            await mcpBridge.disconnect(String(args[0] ?? ""));
            return;
        }
        if (method === "mcp.call") {
            const [serverName, toolName, toolArgs] = args as [string, string, Record<string, unknown> | undefined];
            return mcpBridge.call(serverName, toolName, toolArgs ?? {});
        }

        const currentEnvPlan = getCurrentEnvPlan();
        if (!currentEnvPlan) {
            throw new Error(`Unsupported host call: ${method}`);
        }
        throw new Error(`Unsupported host call: ${method}`);
    };
}

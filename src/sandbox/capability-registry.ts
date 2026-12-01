/**
 * capability-registry.ts — Sandbox 能力注册入口
 *
 * 从 modules/ 导入各模块的 install 函数，统一注册到 sandbox 环境。
 * 每个模块的实现细节在各自的文件中，这里只负责编排。
 */

import { installRuntime } from "./modules/runtime/index.js";
import { installSkills } from "./modules/skills/index.js";
import { createTelegramClientProxy } from "./modules/telegram/index.js";
import { createDiscordClientProxy } from "./modules/discord/index.js";
import { createFeishuClientProxy } from "./modules/feishu/index.js";
import { createOneBotClientProxy } from "./modules/onebot/index.js";
import { DEFAULT_BANNED_WORDS } from "../core/banned-words.js";

// ─── 环境接口 ───

export interface CapabilityRegistryEnv {
    ctx: Record<string, unknown>;
    workspace?: string;
    emitOutput: (line: string) => void;
    notifyHost: (event: Record<string, unknown>) => void;
    requestInput: (prompt: string) => Promise<string>;
    printToHost: (message: string) => void;
    spawnTask: (name: string, fn: (signal: AbortSignal) => Promise<void>) => void;
    killTask: (name: string) => void;
    listTasks: () => string[];
    callHost: (method: string, args?: unknown[]) => Promise<unknown>;
}

// ─── 内部状态（跨 executeCode 持久化，不暴露给 LLM） ───

/** 每群去重记录默认 TTL（30 分钟）与条数上限，避免无限增长或数小时后误拦短回复 */
const DEFAULT_SENT_HISTORY_TTL_MS = 30 * 60 * 1000;
const DEFAULT_SENT_HISTORY_MAX_PER_CHAT = 200;
const DEFAULT_SENT_HISTORY_MAX_CHATS = 500;

/** 带 TTL 与条数上限的 Set（与平台代理使用的 Set<string> 接口完全兼容） */
export class BoundedTtlSet extends Set<string> {
    private readonly timestamps = new Map<string, number>();

    constructor(
        private readonly ttlMs: number = DEFAULT_SENT_HISTORY_TTL_MS,
        private readonly maxEntries: number = DEFAULT_SENT_HISTORY_MAX_PER_CHAT,
        private readonly nowFn: () => number = Date.now,
        initial?: Iterable<string>,
    ) {
        super();
        if (initial) {
            for (const item of initial) {
                this.add(item);
            }
        }
    }

    private pruneExpired(now: number): void {
        for (const [entry, ts] of this.timestamps) {
            if (now - ts > this.ttlMs) {
                this.timestamps.delete(entry);
                super.delete(entry);
            }
        }
    }

    override has(value: string): boolean {
        const ts = this.timestamps.get(value);
        if (ts === undefined) return false;
        if (this.nowFn() - ts > this.ttlMs) {
            this.timestamps.delete(value);
            super.delete(value);
            return false;
        }
        return true;
    }

    override add(value: string): this {
        const now = this.nowFn();
        this.pruneExpired(now);
        if (this.timestamps.has(value)) {
            this.timestamps.delete(value);
            super.delete(value);
        }
        this.timestamps.set(value, now);
        super.add(value);
        while (this.timestamps.size > this.maxEntries) {
            const oldest = this.timestamps.keys().next().value;
            if (oldest === undefined) break;
            this.timestamps.delete(oldest);
            super.delete(oldest);
        }
        return this;
    }

    override delete(value: string): boolean {
        this.timestamps.delete(value);
        return super.delete(value);
    }

    override clear(): void {
        this.timestamps.clear();
        super.clear();
    }
}

/** 包装为每群有界 TTL 集合的 sentHistory Map */
export class BoundedSentHistoryMap extends Map<string, Set<string>> {
    constructor(
        private readonly ttlMs: number = DEFAULT_SENT_HISTORY_TTL_MS,
        private readonly maxEntriesPerChat: number = DEFAULT_SENT_HISTORY_MAX_PER_CHAT,
        private readonly maxChats: number = DEFAULT_SENT_HISTORY_MAX_CHATS,
        private readonly nowFn: () => number = Date.now,
    ) {
        super();
    }

    override set(key: string, value: Set<string>): this {
        const bounded = value instanceof BoundedTtlSet
            ? value
            : new BoundedTtlSet(this.ttlMs, this.maxEntriesPerChat, this.nowFn, value);
        if (super.has(key)) {
            super.delete(key);
        }
        super.set(key, bounded);
        while (this.size > this.maxChats) {
            const oldestKey = this.keys().next().value;
            if (oldestKey === undefined) break;
            super.delete(oldestKey);
        }
        return this;
    }
}

/** 全局重复消息去重 Map（per-worker 生命周期，带每群 TTL 与容量上限） */
let sentHistory: Map<string, Set<string>> | null = null;

/** 当前平台标识（由 host 在执行前设置） */
let currentPlatform: string = "telegram";

/** 当前 worker 是否启用重复发送拦截。默认开启。 */
let currentDeduplicateSentMessages = true;

/** 当前 worker 的禁用词列表。默认使用内置词表。 */
let currentBannedWords: string[] = DEFAULT_BANNED_WORDS;

/** 设置当前平台（由 sandbox-worker 调用） */
export function setPlatform(platform: string): void {
    currentPlatform = platform;
}

/** 设置重复发送拦截开关（由 sandbox-worker 调用）。 */
export function setDuplicateMessageBlocking(enabled: boolean): void {
    currentDeduplicateSentMessages = enabled !== false;
}

/** 设置禁用词列表（由 sandbox-worker 调用）。传入空数组则禁用检查。 */
export function setBannedWords(words: string[]): void {
    currentBannedWords = Array.isArray(words) ? words : DEFAULT_BANNED_WORDS;
}

/** 获取当前平台（供 scene.ts 等内部模块使用） */
export function getPlatformValue(): string {
    return currentPlatform;
}

// ─── 注册入口 ───

export function installCapabilityRegistry(env: CapabilityRegistryEnv): Record<string, unknown> {
    // sentHistory 在 worker 生命周期内持久化（跨 executeCode 调用保留）。
    // 原因：LLM 生成的 unawaited async 函数可能在 executeCode 返回后
    // 继续执行 sendText（"逃逸"），导致 tracker.flush() 之后的消息无法追踪。
    // 持久化 sentHistory 可以保证下一个 turn 的 isDuplicate() 检测到
    // 这些逃逸消息已发送过，从而拦截 LLM 的重复发送。
    if (!sentHistory) {
        sentHistory = new BoundedSentHistoryMap();
    }

    // 每次 executeCode 都重建平台 proxy，确保使用当前 turn 的 env 闭包
    // （emitOutput、notifyHost 等是 per-executeCode 的局部变量）
    const platform = currentPlatform;
    let telegram: unknown = undefined;
    let discord: unknown = undefined;
    let onebot: unknown = undefined;
    let feishu: unknown = undefined;

    if (platform === "feishu") {
        feishu = createFeishuClientProxy(env, sentHistory, currentDeduplicateSentMessages, currentBannedWords);
    } else if (platform === "discord") {
        discord = createDiscordClientProxy(env, sentHistory, currentDeduplicateSentMessages, currentBannedWords);
    } else if (platform === "onebot") {
        onebot = createOneBotClientProxy(env, sentHistory, currentDeduplicateSentMessages, currentBannedWords);
    } else {
        // 默认 telegram（向后兼容）
        telegram = createTelegramClientProxy(env, sentHistory, currentDeduplicateSentMessages, currentBannedWords);
    }

    return {
        runtime: installRuntime(env),
        skills: installSkills(env, sentHistory, currentDeduplicateSentMessages, currentBannedWords),
        telegram,
        discord,
        onebot,
        feishu,
    };
}

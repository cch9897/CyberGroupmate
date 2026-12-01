/**
 * output-polisher.ts — 最终输出文字润色模型
 *
 * 在消息发往聊天平台前，使用轻量、低延迟的独立 LLM 对草稿做去 AI 味润色，
 * 结合人设、近期群聊语境与禁用词表，把生硬的 AI 回复改写成自然的真人聊天口语。
 *
 * 安全设计：
 * - 显式开启（output_polisher.enabled: true）且配置了 llm_routing.polisher 时才生效
 * - 极短消息、代码块、纯 URL、紧急拉黑提示自动跳过，零额外延迟
 * - 严格超时 + 异常自动 fail-open 回退原文，绝不阻塞或丢失消息
 */

import {
    DEFAULT_EMERGENCY_BLOCK_MESSAGE,
    loadConfig,
    resolveComponentTimeout,
    resolveLLMProfile,
    type AppConfig,
    type LLMConfig,
    type OutputPolisherConfig,
} from "./config.js";
import { callLLMWithFallback, type ChatMessage, type LLMCallOptions, type LLMResponse } from "./llm.js";
import { createLogger } from "./logger.js";
import { loadPromptFile, registerCacheClear } from "./prompt-loader.js";
import { renderTemplate } from "../context-engine/template-engine.js";
import type { IMemoryStoreV2 } from "../memory-v2/index.js";

const log = createLogger("output-polisher");

const POLISHER_PROMPT_PATH = "polisher/output-polish.md";
const DEFAULT_MIN_CHARS = 4;
const DEFAULT_CONTEXT_MESSAGES = 6;
const DEFAULT_POLISHER_TIMEOUT_MS = 10_000;

const FALLBACK_POLISHER_PROMPT = [
    "你是「{{personaName}}」的最终发言润色器。把待发草稿改写得像真实中文群友的自然口语，去掉 AI 味。",
    "{{personaDescription}}",
    "原则：1) 100% 保留事实、数字、人名、链接、技术名词和原有立场；2) 不新增事实，不扩写；3) 去掉书面腔、总结腔、破折号、客服腔和尴尬动作描写；4) 只输出最终正文，不要引号或解释。",
    "{{#bannedWords}}严禁出现禁用词：{{bannedWords}}{{/bannedWords}}",
    "{{#customPrompt}}额外要求：{{customPrompt}}{{/customPrompt}}",
].join("\n\n");

let _cachedPromptTemplate: string | null = null;
registerCacheClear(() => {
    _cachedPromptTemplate = null;
});

function getPolisherPromptTemplate(): string {
    if (_cachedPromptTemplate === null) {
        _cachedPromptTemplate = loadPromptFile(POLISHER_PROMPT_PATH) ?? FALLBACK_POLISHER_PROMPT;
    }
    return _cachedPromptTemplate;
}

export type PolisherLLMCaller = (
    messages: ChatMessage[],
    configs: LLMConfig[],
    options?: LLMCallOptions,
) => Promise<LLMResponse>;

export interface PolishTextInput {
    text: string;
    chatId?: string;
    platform?: string;
}

export interface PolishTextDeps {
    getConfig?: () => AppConfig;
    memory?: Pick<IMemoryStoreV2, "getRecentMessages">;
    llmCaller?: PolisherLLMCaller;
}

export interface PolishTextResult {
    text: string;
    originalText: string;
    polished: boolean;
    durationMs: number;
    skippedReason?: string;
}

const PURE_URL_RE = /^(?:https?:\/\/\S+\s*)+$/i;

/**
 * 判断一段待发文本是否应跳过润色（零开销快速放行）。
 * 返回跳过原因字符串；返回 null 表示应该润色。
 */
export function shouldSkipPolish(
    text: string,
    config?: OutputPolisherConfig,
    emergencyMessage?: string,
): string | null {
    // 仅显式开启（enabled: true）时启用润色，方便用户通过开关随时启停
    if (config?.enabled !== true) return "disabled";
    const trimmed = text.trim();
    if (!trimmed) return "empty";

    const minChars = typeof config?.minChars === "number" && Number.isFinite(config.minChars) && config.minChars >= 0
        ? config.minChars
        : DEFAULT_MIN_CHARS;
    if (trimmed.length < minChars) return "too_short";

    if (trimmed === DEFAULT_EMERGENCY_BLOCK_MESSAGE || (emergencyMessage && trimmed === emergencyMessage.trim())) {
        return "emergency_message";
    }

    if (PURE_URL_RE.test(trimmed)) {
        return "pure_url";
    }

    if (config?.skipCodeBlocks !== false) {
        if (trimmed.includes("```")) {
            return "code_block";
        }
        // 纯 JSON 载荷不做口语改写
        if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
            try {
                JSON.parse(trimmed);
                return "json_payload";
            } catch {
                // 不是合法 JSON，照常润色
            }
        }
    }

    return null;
}

function resolveExplicitPolisherProfiles(cfg: AppConfig): LLMConfig[] {
    const routingValue = cfg.llmRouting.polisher;
    if (!routingValue) return [];
    const names = Array.isArray(routingValue) ? routingValue : [routingValue];
    return names.filter(Boolean).map((name) => resolveLLMProfile(name, cfg));
}

function stripAccidentalOuterQuotes(original: string, polished: string): string {
    const origTrimmed = original.trim();
    let out = polished.trim();
    const pairs: Array<[string, string]> = [
        ['"', '"'],
        ["“", "”"],
        ["「", "」"],
    ];
    for (const [open, close] of pairs) {
        if (
            out.length >= 2
            && out.startsWith(open)
            && out.endsWith(close)
            && !(origTrimmed.startsWith(open) && origTrimmed.endsWith(close))
        ) {
            out = out.slice(open.length, out.length - close.length).trim();
        }
    }
    return out;
}

function buildRecentContextBlock(
    memory: Pick<IMemoryStoreV2, "getRecentMessages"> | undefined,
    chatId: string | undefined,
    limit: number,
): string {
    if (!memory || !chatId || limit <= 0) return "";
    try {
        const recent = memory.getRecentMessages(chatId, limit);
        if (recent.length === 0) return "";
        const lines = [...recent].reverse().map((m) => {
            const sender = m.displayName?.trim() || m.userId || "?";
            const body = String(m.text ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
            return `${sender}: ${body || "[媒体消息]"}`;
        });
        return lines.join("\n");
    } catch {
        return "";
    }
}

/**
 * 使用独立润色模型对最终外发文本做去 AI 味润色。
 * 任何失败、超时或异常输出均自动 fail-open 返回原文。
 */
export async function polishOutboundText(
    input: PolishTextInput,
    deps: PolishTextDeps = {},
): Promise<PolishTextResult> {
    const startedAt = Date.now();
    const originalText = input.text;
    const cfg = deps.getConfig ? deps.getConfig() : loadConfig();
    const polisherCfg = cfg.outputPolisher;

    const skipReason = shouldSkipPolish(originalText, polisherCfg, cfg.emergencyBlock?.message);
    if (skipReason) {
        return {
            text: originalText,
            originalText,
            polished: false,
            durationMs: Date.now() - startedAt,
            skippedReason: skipReason,
        };
    }

    const profiles = resolveExplicitPolisherProfiles(cfg);
    if (profiles.length === 0) {
        log.debug("output_polisher 已开启但未配置 llm_routing.polisher，跳过润色");
        return {
            text: originalText,
            originalText,
            polished: false,
            durationMs: Date.now() - startedAt,
            skippedReason: "no_profile",
        };
    }

    const bannedWords = (cfg.subagent?.bannedWords ?? []).filter(Boolean);
    const systemPrompt = renderTemplate(getPolisherPromptTemplate(), {
        personaName: cfg.persona?.name ?? "赛博群友",
        personaDescription: (cfg.persona?.description ?? "").slice(0, 2400),
        bannedWords: bannedWords.length > 0 ? bannedWords.join("、") : "",
        customPrompt: polisherCfg?.customPrompt?.trim() ?? "",
    }).trim();

    const contextLimit = typeof polisherCfg?.contextMessages === "number" && Number.isFinite(polisherCfg.contextMessages)
        ? Math.max(0, Math.floor(polisherCfg.contextMessages))
        : DEFAULT_CONTEXT_MESSAGES;
    const recentContext = buildRecentContextBlock(deps.memory, input.chatId, contextLimit);

    const userSections: string[] = [];
    if (recentContext) {
        userSections.push(`## 最近聊天语境（仅用于匹配语气，不要复读）\n${recentContext}`);
    }
    userSections.push(`## 待润色草稿\n${originalText}`);

    const messages: ChatMessage[] = [
        { role: "system", content: systemPrompt },
        { role: "user", content: userSections.join("\n\n") },
    ];

    const caller = deps.llmCaller ?? callLLMWithFallback;
    const timeoutMs = resolveComponentTimeout("polisher", cfg) ?? DEFAULT_POLISHER_TIMEOUT_MS;
    const disableThinking = polisherCfg?.disableThinking !== false;
    // 预留足够输出预算：部分网关/推理模型（如 Gemini 4）即使请求关闭 thinking 仍会消耗数百至数千 reasoning tokens，
    // 预算过小会导致思考未完就触发 finishReason="length" 并返回空正文。
    const desiredMaxTokens = Math.min(8192, Math.max(4096, originalText.length * 4));
    const profileMaxTokens = profiles[0]?.maxTokens;
    const maxTokens = typeof profileMaxTokens === "number" && Number.isFinite(profileMaxTokens) && profileMaxTokens > 0
        ? Math.min(desiredMaxTokens, profileMaxTokens)
        : desiredMaxTokens;

    try {
        const response = await caller(messages, profiles, {
            caller: "output-polisher",
            timeoutMs,
            maxTokens,
            maxRetries: 1,
            ...(disableThinking ? { thinkingLevel: "none" } : {}),
        });

        const cleaned = stripAccidentalOuterQuotes(originalText, response.content ?? "");
        const durationMs = Date.now() - startedAt;

        // 护栏：空输出或严重发散（> 原文 3 倍 + 200 字）时回退原文
        if (!cleaned || cleaned.length > originalText.length * 3 + 200) {
            log.warn("润色结果异常，回退原文", {
                chatId: input.chatId,
                originalLen: originalText.length,
                polishedLen: cleaned.length,
                durationMs,
            });
            return {
                text: originalText,
                originalText,
                polished: false,
                durationMs,
                skippedReason: "invalid_output",
            };
        }

        const changed = cleaned !== originalText;
        log.info("最终输出文字润色完成", {
            chatId: input.chatId,
            platform: input.platform,
            changed,
            durationMs,
            beforePreview: originalText.slice(0, 60),
            afterPreview: cleaned.slice(0, 60),
        });

        return {
            text: cleaned,
            originalText,
            polished: changed,
            durationMs,
        };
    } catch (err) {
        const durationMs = Date.now() - startedAt;
        log.warn("最终输出文字润色失败，自动回退原文", {
            chatId: input.chatId,
            platform: input.platform,
            durationMs,
            error: err instanceof Error ? err.message : String(err),
        });
        return {
            text: originalText,
            originalText,
            polished: false,
            durationMs,
            skippedReason: "error",
        };
    }
}

export interface PolishAdapterArgsResult {
    args: unknown[];
    changed: boolean;
    originalText?: string;
    polishedText?: string;
}

/**
 * 按平台与方法提取并润色出站文本参数，返回新的 args 副本（不修改原数组）。
 * 非纯文本发送或跳过润色时原样返回。
 */
export async function polishOutboundAdapterArgs(
    platform: string,
    method: string,
    args: unknown[],
    context: { chatId?: string } & PolishTextDeps,
): Promise<PolishAdapterArgsResult> {
    const run = async (rawText: string) =>
        polishOutboundText({ text: rawText, chatId: context.chatId, platform }, context);

    if (platform === "onebot") {
        if (method === "onebot.sendText" || method === "qq.sendText") {
            if (typeof args[1] !== "string") return { args, changed: false };
            const res = await run(args[1]);
            if (!res.polished) return { args, changed: false };
            const next = [...args];
            next[1] = res.text;
            return { args: next, changed: true, originalText: res.originalText, polishedText: res.text };
        }
        if (method === "onebot.sendAt" || method === "qq.sendAt") {
            if (typeof args[2] !== "string" || !args[2].trim()) return { args, changed: false };
            const res = await run(args[2]);
            if (!res.polished) return { args, changed: false };
            const next = [...args];
            next[2] = res.text;
            return { args: next, changed: true, originalText: res.originalText, polishedText: res.text };
        }
        if (method === "onebot.sendMessage" || method === "qq.sendMessage") {
            if (typeof args[1] === "string") {
                const res = await run(args[1]);
                if (!res.polished) return { args, changed: false };
                const next = [...args];
                next[1] = res.text;
                return { args: next, changed: true, originalText: res.originalText, polishedText: res.text };
            }
            if (Array.isArray(args[1])) {
                const segments = args[1] as Array<Record<string, unknown>>;
                const textIndexes = segments
                    .map((seg, idx) => (seg && seg.type === "text" && typeof (seg.data as Record<string, unknown> | undefined)?.text === "string" ? idx : -1))
                    .filter((idx) => idx >= 0);
                // 仅当消息段里只有一个实质文本段时润色，避免打乱复杂混排段落
                if (textIndexes.length === 1) {
                    const idx = textIndexes[0];
                    const rawText = String((segments[idx].data as Record<string, unknown>).text ?? "");
                    const res = await run(rawText);
                    if (!res.polished) return { args, changed: false };
                    const nextSegments = segments.map((seg, i) =>
                        i === idx
                            ? { ...seg, data: { ...(seg.data as Record<string, unknown>), text: res.text } }
                            : seg
                    );
                    const next = [...args];
                    next[1] = nextSegments;
                    return { args: next, changed: true, originalText: res.originalText, polishedText: res.text };
                }
            }
        }
        return { args, changed: false };
    }

    if (platform === "telegram" && method === "telegram.sendText") {
        if (typeof args[1] === "string") {
            const res = await run(args[1]);
            if (!res.polished) return { args, changed: false };
            const next = [...args];
            next[1] = res.text;
            return { args: next, changed: true, originalText: res.originalText, polishedText: res.text };
        }
        if (args[1] && typeof args[1] === "object" && typeof (args[1] as { text?: unknown }).text === "string") {
            const inputObj = args[1] as Record<string, unknown>;
            const res = await run(String(inputObj.text));
            if (!res.polished) return { args, changed: false };
            const next = [...args];
            next[1] = { ...inputObj, text: res.text };
            return { args: next, changed: true, originalText: res.originalText, polishedText: res.text };
        }
        return { args, changed: false };
    }

    if (platform === "discord") {
        if (method === "discord.sendText") {
            if (typeof args[1] !== "string") return { args, changed: false };
            const res = await run(args[1]);
            if (!res.polished) return { args, changed: false };
            const next = [...args];
            next[1] = res.text;
            return { args: next, changed: true, originalText: res.originalText, polishedText: res.text };
        }
        if (method === "discord.send" || method === "discord.createMessage") {
            if (typeof args[1] === "string") {
                const res = await run(args[1]);
                if (!res.polished) return { args, changed: false };
                const next = [...args];
                next[1] = res.text;
                return { args: next, changed: true, originalText: res.originalText, polishedText: res.text };
            }
            if (args[1] && typeof args[1] === "object" && typeof (args[1] as { content?: unknown }).content === "string") {
                const inputObj = args[1] as Record<string, unknown>;
                const res = await run(String(inputObj.content));
                if (!res.polished) return { args, changed: false };
                const next = [...args];
                next[1] = { ...inputObj, content: res.text };
                return { args: next, changed: true, originalText: res.originalText, polishedText: res.text };
            }
        }
        return { args, changed: false };
    }

    if (platform === "feishu" && method === "feishu.sendText") {
        if (typeof args[1] !== "string") return { args, changed: false };
        const res = await run(args[1]);
        if (!res.polished) return { args, changed: false };
        const next = [...args];
        next[1] = res.text;
        return { args: next, changed: true, originalText: res.originalText, polishedText: res.text };
    }

    return { args, changed: false };
}

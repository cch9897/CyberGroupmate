/**
 * grounding-util.ts — 并行 Grounding（联网事实查证）工具
 *
 * 支持三个 Provider：
 * - Google Gemini (googleSearch tool)
 * - Grok xAI (web_search via Responses API)
 * - Custom (OpenAI 兼容端点，经 chat/completions + web_search_options 搜索；适用于 ZenMux / OpenRouter / cliproxy 等网关)
 *
 * 设计原则：
 * 1. 对话内容先经过隐私过滤（人名替换为 User N，去除 @mention，去除时间戳）
 * 2. 与 attend-handler 的 LLM 决策并行执行
 * 3. 严格 Guardrail：无联网搜索证据则丢弃结果
 */

import { GoogleGenAI } from "@google/genai";
import { z } from "zod";
import type { GroundingConfig } from "../core/config.js";
import { groundingProvider } from "../context-engine/providers/pipeline-providers.js";
import { createLogger } from "../core/logger.js";
import { llmEvents } from "../core/llm.js";
import type { LLMCallEvent, LLMResponseEvent } from "../core/llm.js";

const log = createLogger("grounding");

const DEFAULT_GROUNDING_TIMEOUT_MS = 8_000;
const GROUNDING_BACKOFF_INITIAL_MS = 60_000;
const GROUNDING_BACKOFF_MAX_MS = 5 * 60_000;

interface GroundingBackoffState {
    consecutiveFailures: number;
    openUntil: number;
}

const groundingBackoffByKey = new Map<string, GroundingBackoffState>();

function groundingEndpointKey(config: GroundingConfig): string {
    return `${config.provider}::${config.baseUrl ?? ""}::${config.model ?? ""}`;
}

export function resetGroundingBackoff(): void {
    groundingBackoffByKey.clear();
}

function recordGroundingSuccess(key: string): void {
    groundingBackoffByKey.delete(key);
}

function recordGroundingFailure(key: string): number {
    const prev = groundingBackoffByKey.get(key);
    const consecutiveFailures = (prev?.consecutiveFailures ?? 0) + 1;
    const backoffMs = Math.min(
        GROUNDING_BACKOFF_INITIAL_MS * Math.pow(2, consecutiveFailures - 1),
        GROUNDING_BACKOFF_MAX_MS,
    );
    groundingBackoffByKey.set(key, {
        consecutiveFailures,
        openUntil: Date.now() + backoffMs,
    });
    return backoffMs;
}

function getRemainingBackoffMs(key: string): number {
    const state = groundingBackoffByKey.get(key);
    if (!state) return 0;
    return Math.max(0, state.openUntil - Date.now());
}

function resolveGroundingTimeoutMs(config: GroundingConfig): number {
    return typeof config.timeoutMs === "number" && Number.isFinite(config.timeoutMs) && config.timeoutMs > 0
        ? Math.floor(config.timeoutMs)
        : DEFAULT_GROUNDING_TIMEOUT_MS;
}

function withGroundingTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timeout after ${timeoutMs}ms`)), timeoutMs);
        if (timer.unref) timer.unref();
    });
    return Promise.race([promise, timeout]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}

let _groundingCallId = 0;
function nextGroundingCallId(): string {
    return `grounding_${Date.now()}_${++_groundingCallId}`;
}

// ─── 隐私过滤 ───

/**
 * 对消息文本进行隐私脱敏：
 * - 收集所有 displayName，映射为 User 1, User 2 ...
 * - 去除所有 @mention
 * - 去除时间戳（常见格式，如 [2024-01-01 12:00] 或 HH:MM）
 */
export function sanitizeForGrounding(
    messagesText: string,
    activePersons?: Array<{ displayName: string; userId?: string; username?: string }>,
): string {
    let text = messagesText;

    // 1. 收集所有出现的人名并建立映射
    const nameMap = new Map<string, string>();
    let counter = 1;

    if (activePersons?.length) {
        for (const p of activePersons) {
            if (p.displayName && !nameMap.has(p.displayName)) {
                nameMap.set(p.displayName, `User ${counter++}`);
            }
            // 也替换 username
            if (p.username && !nameMap.has(p.username)) {
                nameMap.set(p.username, nameMap.get(p.displayName) ?? `User ${counter++}`);
            }
        }
    }

    // 从文本中自动提取 "[timestamp] DisplayName: ..." 形式的发言者名
    const senderPattern = /^(?:\[.*?\]\s*)?([^:：\n]{1,30})[：:]\s/gm;
    let match: RegExpExecArray | null;
    while ((match = senderPattern.exec(text)) !== null) {
        const name = match[1].trim();
        if (name && !nameMap.has(name) && name.length > 0 && name.length <= 30) {
            nameMap.set(name, `User ${counter++}`);
        }
    }

    // 2. 按名字长度降序替换（避免短名误匹配长名的子串）
    const sortedNames = Array.from(nameMap.entries())
        .sort((a, b) => b[0].length - a[0].length);

    for (const [realName, anonName] of sortedNames) {
        // 转义正则特殊字符
        const escaped = realName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        text = text.replace(new RegExp(escaped, "g"), anonName);
    }

    // 3. 去除 @mention（@user、@User_1 等形式）
    text = text.replace(/@[\w\u4e00-\u9fff]+/g, "");

    // 4. 去除时间戳
    // 匹配 [2024-01-01 12:00:00] 或 [12:00] 或 (2024/1/1 12:00) 之类的
    text = text.replace(/\[\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?\]/g, "");
    text = text.replace(/\[\d{1,2}:\d{2}(?::\d{2})?\]/g, "");
    // 行首 timestamp: "2024-01-01 12:00 " 或 "12:00 "
    text = text.replace(/^\d{4}[-/]\d{1,2}[-/]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?\s*/gm, "");

    // 5. 清理多余空行
    text = text.replace(/\n{3,}/g, "\n\n").trim();

    return text;
}

// ─── Provider: Google Gemini ───

async function callGoogleGrounding(
    config: GroundingConfig,
    promptText: string,
): Promise<string | undefined> {
    const model = config.model || "gemini-2.0-flash-lite";

    const ai = new GoogleGenAI({ apiKey: config.apiKey });

    // 发射 llm:call 事件
    const callId = nextGroundingCallId();
    const startTime = Date.now();
    if (llmEvents.listenerCount("llm:call") > 0) {
        const callEvent: LLMCallEvent = {
            callId,
            caller: "grounding-google",
            model,
            temperature: 0,
            maxTokens: 0,
            provider: "google",
            messageSummaries: [{ role: "user", contentPreview: promptText, imageCount: 0 }],
            timestamp: new Date().toISOString(),
        };
        llmEvents.emit("llm:call", callEvent);
    }

    const timeoutMs = resolveGroundingTimeoutMs(config);
    const abortSignal = AbortSignal.timeout(timeoutMs);
    const response = await withGroundingTimeout(
        ai.models.generateContent({
            model,
            contents: [{ role: "user", parts: [{ text: promptText }] }],
            config: {
                tools: [{ googleSearch: {} }],
                abortSignal,
            },
        }),
        timeoutMs,
        "Google Grounding",
    );
    const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);

    // Guardrail: 检查是否真的使用了 Google Search
    const metadata = response.candidates?.[0]?.groundingMetadata;
    const hasWebResults = metadata && (
        (metadata.webSearchQueries?.length ?? 0) > 0 ||
        ((metadata.groundingChunks ?? []) as any[]).filter((c: any) => c.web).length > 0
    );

    const text = response.text ?? "";
    const usage = response.usageMetadata;

    // 发射 llm:response 事件
    if (llmEvents.listenerCount("llm:response") > 0) {
        const responseEvent: LLMResponseEvent = {
            callId,
            caller: "grounding-google",
            contentPreview: hasWebResults ? text : "(guardrail: no search results)",
            contentLength: text.length,
            usage: usage ? {
                promptTokens: usage.promptTokenCount,
                completionTokens: usage.candidatesTokenCount,
                totalTokens: usage.totalTokenCount,
            } : undefined,
            durationMs: Date.now() - startTime,
            error: hasWebResults ? undefined : "guardrail: no search results, dropped",
            timestamp: new Date().toISOString(),
        };
        llmEvents.emit("llm:response", responseEvent);
    }

    if (!hasWebResults) {
        log.info("Google Grounding 未返回搜索结果，丢弃", { elapsed: `${elapsed}s` });
        return undefined;
    }

    if (!text) {
        log.info("Google Grounding 返回空文本，丢弃", { elapsed: `${elapsed}s` });
        return undefined;
    }

    // 构建引用列表
    const sources: string[] = [];
    const chunks = (metadata.groundingChunks ?? []) as any[];
    for (const chunk of chunks) {
        if (chunk.web?.uri) {
            sources.push(`- ${chunk.web.title ?? chunk.web.uri}: ${chunk.web.uri}`);
        }
    }

    log.info("Google Grounding 完成", {
        elapsed: `${elapsed}s`,
        model,
        sources: sources.length,
        tokens: usage ? `${usage.promptTokenCount}→${usage.candidatesTokenCount}` : "N/A",
    });

    // 返回结构化文本
    let result = text;
    return result;
}

// ─── Provider: Grok xAI ───

async function callGrokGrounding(
    config: GroundingConfig,
    promptText: string,
): Promise<string | undefined> {
    const baseUrl = (config.baseUrl || "https://api.x.ai/v1").replace(/\/$/, "");
    const model = config.model || "grok-3-mini-fast";

    // 发射 llm:call 事件
    const callId = nextGroundingCallId();
    const startTime = Date.now();
    if (llmEvents.listenerCount("llm:call") > 0) {
        const callEvent: LLMCallEvent = {
            callId,
            caller: "grounding-grok",
            model,
            temperature: 0,
            maxTokens: 0,
            provider: "openai",
            messageSummaries: [{ role: "user", contentPreview: promptText, imageCount: 0 }],
            timestamp: new Date().toISOString(),
        };
        llmEvents.emit("llm:call", callEvent);
    }

    const timeoutMs = resolveGroundingTimeoutMs(config);
    const response = await fetch(`${baseUrl}/responses`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
            model,
            input: [
                { role: "user", content: promptText },
            ],
            tools: [{ type: "web_search" }],
        }),
        signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
        const body = await response.text().catch(() => "");
        const errMsg = `Grok API ${response.status}: ${body.slice(0, 200)}`;
        // 发射错误的 llm:response
        if (llmEvents.listenerCount("llm:response") > 0) {
            llmEvents.emit("llm:response", {
                callId,
                caller: "grounding-grok",
                contentPreview: "",
                contentLength: 0,
                durationMs: Date.now() - startTime,
                error: errMsg,
                timestamp: new Date().toISOString(),
            } as LLMResponseEvent);
        }
        log.warn("Grok Grounding API 错误", {
            status: response.status,
            body: body.slice(0, 300),
            elapsed: `${((Date.now() - startTime) / 1000).toFixed(2)}s`,
        });
        return undefined;
    }

    const data = await response.json() as any;

    // 从 response.output 中提取 message 类型的 content
    const outputItems = Array.isArray(data.output) ? data.output : [];
    const messageItem = outputItems.find((item: any) => item.type === "message");
    const textContent = messageItem?.content
        ?.filter((c: any) => c.type === "output_text")
        ?.map((c: any) => c.text)
        ?.join("\n") ?? "";

    // Guardrail: 检查是否真的进行了网络搜索
    const hasWebSearch = outputItems.some((item: any) => item.type === "web_search_call");

    // 发射 llm:response 事件
    if (llmEvents.listenerCount("llm:response") > 0) {
        const responseEvent: LLMResponseEvent = {
            callId,
            caller: "grounding-grok",
            contentPreview: hasWebSearch ? textContent : "(guardrail: no web_search_call)",
            contentLength: textContent.length,
            usage: data.usage ? {
                promptTokens: data.usage.input_tokens,
                completionTokens: data.usage.output_tokens,
                totalTokens: (data.usage.input_tokens ?? 0) + (data.usage.output_tokens ?? 0),
            } : undefined,
            durationMs: Date.now() - startTime,
            error: hasWebSearch ? undefined : "guardrail: no web search, dropped",
            timestamp: new Date().toISOString(),
        };
        llmEvents.emit("llm:response", responseEvent);
    }

    if (!textContent) {
        log.info("Grok Grounding 返回空文本，丢弃", { elapsed: `${((Date.now() - startTime) / 1000).toFixed(2)}s` });
        return undefined;
    }

    if (!hasWebSearch) {
        log.info("Grok Grounding 未执行网络搜索，丢弃", { elapsed: `${((Date.now() - startTime) / 1000).toFixed(2)}s` });
        return undefined;
    }

    // 提取搜索引用
    const sources: string[] = [];
    const annotations = messageItem?.content
        ?.flatMap((c: any) => c.annotations ?? [])
        ?.filter((a: any) => a.type === "url_citation") ?? [];
    for (const ann of annotations) {
        if (ann.url) {
            sources.push(`- ${ann.title ?? ann.url}: ${ann.url}`);
        }
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
    log.info("Grok Grounding 完成", {
        elapsed: `${elapsed}s`,
        model,
        sources: sources.length,
        tokens: data.usage
            ? `${data.usage.input_tokens ?? "?"}→${data.usage.output_tokens ?? "?"}`
            : "N/A",
    });

    let result = textContent;
    return result;
}

// Custom (OpenAI 兼容) / chat/completions 响应的最小结构（外部网关数据，zod 校验）
const customCitationSchema = z.object({
    type: z.literal("url_citation").optional(),
    title: z.string().optional(),
    url: z.string().optional(),
    url_citation: z.object({
        title: z.string().optional(),
        url: z.string().optional(),
    }).optional(),
});

const customMessageSchema = z.object({
    content: z.string().optional(),
    annotations: z.array(customCitationSchema).optional(),
});

const customResponseSchema = z.object({
    choices: z.array(z.object({
        message: customMessageSchema.optional(),
    })).optional(),
    usage: z.object({
        prompt_tokens: z.number().optional(),
        completion_tokens: z.number().optional(),
        total_tokens: z.number().optional(),
    }).optional(),
});

// ─── Provider: Custom (OpenAI 兼容端点, 经 web_search_options 联网搜索) ───

async function callCustomGrounding(
    config: GroundingConfig,
    promptText: string,
): Promise<string | undefined> {
    const baseUrl = (config.baseUrl ?? "").replace(/\/$/, "");
    const model = config.model ?? "";
    if (!baseUrl || !model) {
        log.warn("Custom Grounding 缺少 baseUrl 或 model，跳过", { baseUrl: baseUrl || undefined, model: model || undefined });
        return undefined;
    }

    // 发射 llm:call 事件
    const callId = nextGroundingCallId();
    const startTime = Date.now();
    if (llmEvents.listenerCount("llm:call") > 0) {
        const callEvent: LLMCallEvent = {
            callId,
            caller: "grounding-custom",
            model,
            temperature: 0,
            maxTokens: 0,
            provider: "openai",
            messageSummaries: [{ role: "user", contentPreview: promptText, imageCount: 0 }],
            timestamp: new Date().toISOString(),
        };
        llmEvents.emit("llm:call", callEvent);
    }

    const timeoutMs = resolveGroundingTimeoutMs(config);
    const response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${config.apiKey}`,
        },
        body: JSON.stringify({
            model,
            messages: [{ role: "user", content: promptText }],
            web_search_options: { search_context_size: "medium" },
        }),
        signal: AbortSignal.timeout(timeoutMs),
    });

    if (!response.ok) {
        const body = await response.text().catch(() => "");
        const errMsg = `Custom Grounding API ${response.status}: ${body.slice(0, 200)}`;
        // 发射错误的 llm:response
        if (llmEvents.listenerCount("llm:response") > 0) {
            llmEvents.emit("llm:response", {
                callId,
                caller: "grounding-custom",
                contentPreview: "",
                contentLength: 0,
                durationMs: Date.now() - startTime,
                error: errMsg,
                timestamp: new Date().toISOString(),
            } as LLMResponseEvent);
        }
        log.warn("Custom Grounding API 错误", {
            status: response.status,
            body: body.slice(0, 300),
            elapsed: `${((Date.now() - startTime) / 1000).toFixed(2)}s`,
        });
        return undefined;
    }

    const parsed = customResponseSchema.safeParse(await response.json());
    if (!parsed.success) {
        log.warn("Custom Grounding 响应格式异常", { elapsed: `${((Date.now() - startTime) / 1000).toFixed(2)}s` });
        return undefined;
    }

    const { choices, usage } = parsed.data;
    const message = choices?.[0]?.message;
    const textContent = message?.content ?? "";
    const annotations = message?.annotations ?? [];

    // Guardrail: 检查是否真的执行了联网搜索（存在 url_citation 引用）
    const hasWebSearch = annotations.some(
        (a) => a.type === "url_citation" || a.url_citation != null,
    );

    // 发射 llm:response 事件
    if (llmEvents.listenerCount("llm:response") > 0) {
        const responseEvent: LLMResponseEvent = {
            callId,
            caller: "grounding-custom",
            contentPreview: hasWebSearch ? textContent : "(guardrail: no url_citation)",
            contentLength: textContent.length,
            usage: usage ? {
                promptTokens: usage.prompt_tokens,
                completionTokens: usage.completion_tokens,
                totalTokens: usage.total_tokens,
            } : undefined,
            durationMs: Date.now() - startTime,
            error: hasWebSearch ? undefined : "guardrail: no search results, dropped",
            timestamp: new Date().toISOString(),
        };
        llmEvents.emit("llm:response", responseEvent);
    }

    if (!textContent) {
        log.info("Custom Grounding 返回空文本，丢弃", { elapsed: `${((Date.now() - startTime) / 1000).toFixed(2)}s` });
        return undefined;
    }

    if (!hasWebSearch) {
        log.info("Custom Grounding 未返回搜索引用，丢弃", { elapsed: `${((Date.now() - startTime) / 1000).toFixed(2)}s` });
        return undefined;
    }

    // 提取搜索引用（用于日志统计；结构与 Grok 的 url_citation 一致）
    const sources: string[] = [];
    for (const ann of annotations) {
        const citation = ann.url_citation ?? ann;
        const url = citation.url;
        if (url) {
            sources.push(`- ${citation.title ?? url}: ${url}`);
        }
    }

    const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
    log.info("Custom Grounding 完成", {
        elapsed: `${elapsed}s`,
        model,
        sources: sources.length,
        tokens: usage
            ? `${usage.prompt_tokens ?? "?"}→${usage.completion_tokens ?? "?"}`
            : "N/A",
    });

    return textContent;
}

// ─── 对外接口 ───

/**
 * 执行并行 Grounding 联网搜索
 *
 * @param config Grounding 配置（provider + apiKey + baseUrl）
 * @param messagesText 经过 enrichMessages 富化后的消息文本
 * @param activePersons 活跃人物列表（用于隐私脱敏映射）
 * @returns 联网查证结果文本，如果没有有效结果则返回 undefined
 */
export async function runParallelGrounding(
    config: GroundingConfig,
    messagesText: string,
    activePersons?: Array<{ displayName: string; userId?: string; username?: string }>,
): Promise<string | undefined> {

    const endpointKey = groundingEndpointKey(config);
    const remainingBackoffMs = getRemainingBackoffMs(endpointKey);
    if (remainingBackoffMs > 0) {
        log.debug("Grounding 处于失败退避期，快速跳过", {
            provider: config.provider,
            remainingMs: remainingBackoffMs,
        });
        return undefined;
    }

    // 1. 隐私脱敏
    const sanitizedText = sanitizeForGrounding(messagesText, activePersons);
    if (!sanitizedText || sanitizedText.length < 10) {
        log.debug("Grounding 脱敏后文本过短，跳过");
        return undefined;
    }
    // 2. 渲染 prompt
    const promptText = groundingProvider.render({ sanitizedText });

    // 3. 根据 provider 分发
    try {
        let result: string | undefined;
        if (config.provider === "google") {
            result = await callGoogleGrounding(config, promptText);
        } else if (config.provider === "grok") {
            result = await callGrokGrounding(config, promptText);
        } else if (config.provider === "custom") {
            result = await callCustomGrounding(config, promptText);
        } else {
            log.warn("未知 Grounding provider", { provider: config.provider });
            return undefined;
        }
        recordGroundingSuccess(endpointKey);
        return result;
    } catch (err) {
        const backoffMs = recordGroundingFailure(endpointKey);
        log.warn("Grounding 执行失败，进入退避冷却", {
            provider: config.provider,
            backoffMs,
            error: String(err).slice(0, 300),
        });
        return undefined;
    }
}

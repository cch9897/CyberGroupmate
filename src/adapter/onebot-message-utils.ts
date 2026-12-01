/**
 * onebot-message-utils.ts — OneBot 消息段归一化与渲染的公共工具
 *
 * 此模块统一 adapter、sandbox module、host-call-handler 三处的消息段处理逻辑：
 *   - normalizeMentionTarget / normalizeMentionTargets — @ 目标归一
 *   - extractReplySegmentId / extractFirstReplyId — reply 段消息 ID 提取
 *   - formatOneBotJsonCard / formatOneBotXmlCard / formatOneBotRichSegment — 富消息段可读化
 *   - summarizeOneBotMessage — 消息段→纯文本渲染
 */

import { parseChatId } from "../core/chat-id.js";
import { formatQqFace } from "../core/qq-face.js";

export type OneBotMessageSegment = {
    type: string;
    data?: Record<string, unknown>;
};

export type OneBotOutgoingMessage = string | OneBotMessageSegment[];

/**
 * 把多种形态的 @ 目标归一化为裸 QQ 号或 "all"。
 *
 * 接受：裸 QQ 号、"all"、[CQ:at,qq=xxx]、@xxx、qq:xxx、
 *      onebot:private:xxx / onebot:group:xxx / onebot:xxx
 */
export function normalizeMentionTarget(value: unknown): string {
    const raw = String(value ?? "").trim();
    if (!raw) return "";
    if (raw.toLowerCase() === "all") return "all";

    let candidate = raw;
    const cqMatch = /^\[CQ:at,qq=([^,\]]+)/i.exec(candidate);
    if (cqMatch) candidate = cqMatch[1];
    if (candidate.startsWith("@")) candidate = candidate.slice(1);
    if (candidate.startsWith("qq:")) candidate = candidate.slice("qq:".length);

    if (candidate.startsWith("onebot:")) {
        const parsed = parseChatId(candidate);
        if (parsed.rawId.startsWith("private:")) {
            candidate = parsed.rawId.slice("private:".length);
        } else if (parsed.rawId.startsWith("group:")) {
            candidate = parsed.rawId.slice("group:".length);
        } else {
            candidate = parsed.rawId;
        }
    }

    return candidate.trim();
}

/**
 * 把多种形态的 @ 目标集合归一化为去重的裸 QQ 号/"all" 列表。
 *
 * 接受：单值、数组、逗号/顿号/分号/空格分隔字符串、含 [CQ:at,qq=xxx] 的串。
 */
export function normalizeMentionTargets(value: unknown): string[] {
    const result: string[] = [];
    const seen = new Set<string>();
    const add = (target: string) => {
        if (!target) return;
        const key = target.toLowerCase();
        if (seen.has(key)) return;
        seen.add(key);
        result.push(target);
    };
    const visit = (item: unknown): void => {
        if (item == null) return;
        if (Array.isArray(item)) {
            for (const child of item) visit(child);
            return;
        }
        const raw = String(item).trim();
        if (!raw) return;
        const cqMatches = [...raw.matchAll(/\[CQ:at,qq=([^,\]]+)/ig)];
        if (cqMatches.length > 0) {
            for (const match of cqMatches) add(normalizeMentionTarget(match[1]));
            return;
        }
        if (/[,，、;；\s]/.test(raw)) {
            for (const part of raw.split(/[,，、;；\s]+/)) {
                add(normalizeMentionTarget(part));
            }
            return;
        }
        add(normalizeMentionTarget(raw));
    };
    visit(value);
    return result;
}

/**
 * 从单个 reply 段的 data 中提取被回复消息 ID（兼容 id / message_id / seq，过滤空串）。
 */
export function extractReplySegmentId(data?: Record<string, unknown>): string | undefined {
    if (!data || typeof data !== "object") return undefined;
    for (const candidate of [data.id, data.message_id, data.seq]) {
        if (candidate == null) continue;
        const text = String(candidate).trim();
        if (text) return text;
    }
    return undefined;
}

/**
 * 从消息段列表（或事件顶层 reply.message_id）提取首个被回复消息 ID。
 */
export function extractFirstReplyId(
    segments: OneBotMessageSegment[],
    fallbackReplyId?: unknown,
): string | undefined {
    for (const seg of segments) {
        if (seg?.type === "reply") {
            const id = extractReplySegmentId(seg.data);
            if (id) return id;
        }
    }
    if (fallbackReplyId != null) {
        const fallback = String(fallbackReplyId).trim();
        if (fallback) return fallback;
    }
    return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}

function cleanText(value: unknown, maxLen = 300): string {
    if (typeof value !== "string") return "";
    const trimmed = value.replace(/\s+/g, " ").trim();
    return trimmed.length > maxLen ? `${trimmed.slice(0, maxLen)}…` : trimmed;
}

function unescapeXml(value: string): string {
    return value
        .replaceAll("&quot;", "\"")
        .replaceAll("&apos;", "'")
        .replaceAll("&lt;", "<")
        .replaceAll("&gt;", ">")
        .replaceAll("&#44;", ",")
        .replaceAll("&#91;", "[")
        .replaceAll("&#93;", "]")
        .replaceAll("&amp;", "&");
}

function pickValidHttpUrl(...candidates: unknown[]): string {
    for (const item of candidates) {
        if (typeof item !== "string") continue;
        const trimmed = item.trim();
        if (/^https?:\/\//i.test(trimmed)) return trimmed;
        if (/^(?:www\.|[a-z0-9-]+\.(?:com|cn|tv|net|org|io|me|cc|gg)\/)/i.test(trimmed)) {
            return `https://${trimmed}`;
        }
    }
    return "";
}

/**
 * 解析 QQ JSON 卡片段（小程序分享、B站/知乎/公众号/音乐卡片、合并转发卡片等）为可读文本。
 */
export function formatOneBotJsonCard(raw: unknown): string {
    const jsonStr = typeof raw === "string" ? raw.trim() : "";
    if (!jsonStr) return "[卡片消息]";

    let parsed: Record<string, unknown> | undefined;
    try {
        parsed = asRecord(JSON.parse(jsonStr));
    } catch {
        return "[卡片消息]";
    }
    if (!parsed) return "[卡片消息]";

    const app = cleanText(parsed.app, 80);
    const prompt = cleanText(parsed.prompt, 200);
    const meta = asRecord(parsed.meta);

    // 1. 合并转发 JSON 卡片 (com.tencent.multimsg)
    const detail = asRecord(meta?.detail);
    if (app === "com.tencent.multimsg" || Array.isArray(detail?.news)) {
        const previewLines = (Array.isArray(detail?.news) ? detail!.news : [])
            .map(item => cleanText(asRecord(item)?.text, 160))
            .filter(Boolean)
            .slice(0, 6);
        const summary = cleanText(detail?.summary, 80);
        const resid = cleanText(detail?.resid, 80);
        const header = prompt || "[合并转发聊天记录]";
        const parts = [
            header,
            ...previewLines.map(line => `- ${line}`),
            summary ? `(${summary})` : "",
            resid && previewLines.length === 0 ? `(resid=${resid})` : "",
        ].filter(Boolean);
        return parts.join("\n");
    }

    // 2. 小程序卡片 (meta.detail_1 / meta.miniapp)
    const detail1 = asRecord(meta?.detail_1) ?? asRecord(meta?.miniapp);
    if (detail1) {
        const source = cleanText(detail1.title, 80);
        const desc = cleanText(detail1.desc, 240);
        const url = pickValidHttpUrl(detail1.qqdocurl, detail1.url, detail1.jumpUrl);
        const bodyParts = [
            source && desc ? `${source} — ${desc}` : (desc || source || prompt),
            url,
        ].filter(Boolean);
        if (bodyParts.length > 0) {
            return `[卡片分享: ${bodyParts.join(" ")}]`;
        }
    }

    // 3. 图文/新闻/音乐/网页分享 (meta.news / meta.music / meta.video / meta.view)
    for (const key of ["news", "music", "video", "view", "contact", "ark"] as const) {
        const block = asRecord(meta?.[key]);
        if (!block) continue;
        const tag = cleanText(block.tag ?? block.sourceName, 60);
        const title = cleanText(block.title, 160);
        const desc = cleanText(block.desc ?? block.summary, 200);
        const url = pickValidHttpUrl(block.jumpUrl, block.musicUrl, block.url, block.qqdocurl);
        const headline = [tag, title].filter(Boolean).join(": ");
        const pieces = [headline, desc && desc !== title ? desc : "", url].filter(Boolean);
        if (pieces.length > 0) {
            return `[卡片分享: ${pieces.join(" | ")}]`;
        }
    }

    // 4. 通用兜底：扫描 meta 首层对象中的常见文案字段或退回 prompt
    if (meta) {
        for (const child of Object.values(meta)) {
            const block = asRecord(child);
            if (!block) continue;
            const title = cleanText(block.title ?? block.name, 160);
            const desc = cleanText(block.desc ?? block.summary ?? block.content, 200);
            const url = pickValidHttpUrl(block.jumpUrl, block.qqdocurl, block.url);
            const pieces = [title, desc && desc !== title ? desc : "", url].filter(Boolean);
            if (pieces.length > 0) {
                return `[卡片分享: ${pieces.join(" | ")}]`;
            }
        }
    }

    return prompt ? `[卡片消息: ${prompt}]` : "[卡片消息]";
}

/**
 * 解析 QQ XML 卡片段（旧版结构化分享、群投票、红包等）为可读文本。
 */
export function formatOneBotXmlCard(raw: unknown): string {
    const xml = typeof raw === "string" ? raw.trim() : "";
    if (!xml) return "[XML卡片]";

    const unescaped = unescapeXml(xml);
    const brief = cleanText(/\bbrief="([^"]+)"/i.exec(unescaped)?.[1], 160);
    const title = cleanText(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(unescaped)?.[1]?.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1"), 160);
    const summary = cleanText(/<summary[^>]*>([\s\S]*?)<\/summary>/i.exec(unescaped)?.[1]?.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1"), 200);
    const url = pickValidHttpUrl(/\burl="([^"]+)"/i.exec(unescaped)?.[1]);

    const main = title || brief;
    const parts = [
        main,
        summary && summary !== main ? summary : "",
        url,
    ].filter(Boolean);

    return parts.length > 0 ? `[卡片分享: ${parts.join(" | ")}]` : "[XML卡片]";
}

/**
 * 渲染非 text/at 的富消息段（供入站 extractText 与 summarizeOneBotMessage 共用）。
 * 返回 undefined 表示该段不是文本型富消息段（如普通图片/语音由 mediaInfo 处理）。
 */
export function formatOneBotRichSegment(seg: OneBotMessageSegment): string | undefined {
    const data = seg.data && typeof seg.data === "object" ? seg.data : {};
    switch (seg.type) {
        case "face": {
            const id = String(data.id ?? "");
            const hint = typeof data.result === "string"
                ? data.result
                : (asRecord(data.raw)?.faceText as string | undefined);
            return formatQqFace(id, hint);
        }
        case "mface": {
            const summary = cleanText(data.summary, 60).replace(/^\[|\]$/g, "");
            return summary ? `[🎭 商城表情:${summary}]` : "[🎭 商城表情]";
        }
        case "json":
            return formatOneBotJsonCard(data.data ?? data.content);
        case "xml":
            return formatOneBotXmlCard(data.data ?? data.content);
        case "markdown": {
            const rawContent = data.content ?? data.data;
            if (typeof rawContent === "string") {
                try {
                    const parsed = asRecord(JSON.parse(rawContent));
                    if (typeof parsed?.content === "string") return parsed.content.trim();
                } catch {
                    // raw markdown string
                }
                return rawContent.trim() || "[Markdown消息]";
            }
            if (typeof asRecord(rawContent)?.content === "string") {
                return String(asRecord(rawContent)!.content).trim() || "[Markdown消息]";
            }
            return "[Markdown消息]";
        }
        case "share": {
            const title = cleanText(data.title, 160);
            const content = cleanText(data.content, 160);
            const url = pickValidHttpUrl(data.url);
            const parts = [title, content && content !== title ? content : "", url].filter(Boolean);
            return parts.length > 0 ? `[链接分享: ${parts.join(" | ")}]` : "[链接分享]";
        }
        case "music": {
            const title = cleanText(data.title, 120);
            const content = cleanText(data.content ?? data.singer, 120);
            const url = pickValidHttpUrl(data.url, data.audio);
            const parts = [title, content, url].filter(Boolean);
            return parts.length > 0 ? `[音乐分享: ${parts.join(" - ")}]` : `[音乐分享:${String(data.type ?? data.id ?? "")}]`;
        }
        case "location": {
            const title = cleanText(data.title, 120);
            const content = cleanText(data.content, 160);
            const coords = data.lat != null && data.lon != null ? `(${data.lat},${data.lon})` : "";
            const parts = [title, content, coords].filter(Boolean);
            return parts.length > 0 ? `[位置: ${parts.join(" ")}]` : "[位置]";
        }
        case "contact": {
            const kind = data.type === "group" ? "群聊" : "联系人";
            const id = String(data.id ?? "").trim();
            return id ? `[推荐${kind}: ${id}]` : `[推荐${kind}]`;
        }
        case "forward": {
            const id = String(data.id ?? "").trim();
            return id ? `[合并转发聊天记录 id=${id}]` : "[合并转发聊天记录]";
        }
        case "node": {
            const name = cleanText(data.name ?? data.nickname ?? data.uin ?? data.user_id, 60);
            const inner = summarizeOneBotMessage(data.content ?? data.message ?? "");
            if (name && inner) return `${name}: ${inner}`;
            return inner || "[转发节点]";
        }
        case "dice": {
            const val = String(data.result ?? data.value ?? "").trim();
            return val ? `[🎲 骰子:${val}]` : "[🎲 骰子]";
        }
        case "rps": {
            const val = String(data.result ?? data.value ?? "").trim();
            return val ? `[✊ 猜拳:${val}]` : "[✊ 猜拳]";
        }
        case "poke": {
            const name = cleanText(data.name ?? data.type, 40);
            return name ? `[👉 戳一戳:${name}]` : "[👉 戳一戳]";
        }
        default:
            return undefined;
    }
}

/**
 * 把 OneBot 消息（字符串或段数组）渲染为纯文本。
 *
 * 用于：
 *   - 拟人延迟长度计算（adapter outgoingMessageText）
 *   - 发送意图提取（host-call-handler summarizeOneBotMessage）
 *   - 去重 key 构造（sandbox module oneBotMessageToText）
 */
export function summarizeOneBotMessage(value: unknown): string {
    if (typeof value === "string") return value;
    if (!Array.isArray(value)) return String(value ?? "");
    return value.map((segment) => {
        if (!segment || typeof segment !== "object") return "";
        const record = segment as OneBotMessageSegment;
        const type = String(record.type ?? "");
        const data = record.data && typeof record.data === "object"
            ? record.data
            : {};
        switch (type) {
            case "text":
                return String(data.text ?? "");
            case "at": {
                const qq = normalizeMentionTarget(data.qq ?? data.user_id ?? data.id);
                return qq ? `@${qq}` : "@";
            }
            case "reply": {
                const replyId = extractReplySegmentId(data);
                return `[reply:${replyId ?? ""}]`;
            }
            case "face":
                return `[face:${String(data.id ?? "")}]`;
            case "image":
            case "record":
            case "video":
            case "file":
                return `[${type}:${String(data.file ?? data.url ?? data.file_id ?? "")}]`;
            default: {
                const rich = formatOneBotRichSegment({ type, data });
                if (rich !== undefined) return rich;
                return type ? `[${type}]` : "";
            }
        }
    }).join("");
}

/**
 * outgoingMessageText 是 summarizeOneBotMessage 的语义别名，
 * 保留以匹配 adapter 原方法名，便于迁移调用方。
 */
export const outgoingMessageText = summarizeOneBotMessage;

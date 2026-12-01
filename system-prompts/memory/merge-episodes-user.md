## 任务

对用户 **{{userId}}** 在当前聊天中的 {{count}} 条交互事件进行综合分析，按系统 Schema 输出合并后的严格 JSON 记忆摘要。

## 输入数据格式

每行一条交互事件：
```
- [<ISO日期>] (情感:<positive|neutral|negative>, 重要度:<0-1>, 类型:<direct_message|agent_mentioned|agent_replied|reaction>, 话题:<topic>, 质量:<friendly|dependent|instrumental|hostile>, 置信度:<0-1>) <事件摘要>
  证据: <发言人: 原文片段> / <...>
  结果: <agent 后续反应，如有>
```

### 事件列表

{{eventLines}}

### 既有记忆基线（仅作参照）

- 用于判断本批事件是在延续、强化、修正旧模式，还是出现新变化。
- 输出必须主要由上方“事件列表”支持，不要无证据地照搬基线；若只是延续旧模式，可明确写出“延续/强化了既有模式”。

{{existingMemoryContext}}

## 本层级分析要求

- **overallSentiment**：按事件重要度加权综合判断；正负数量接近时用 `mixed`。
- **highlights**（1-3 条，平淡可 `[]`）：优先级为 关系转折点 > 有趣/独特互动 > 重要度 > 0.7 的事件。
- **relationshipTrend**：一句话写清变化方向（✅“从以前只看不说话，到开始主动分享技术问题”；❌“关系正常”）；若确实平淡，写“互动平淡，无明显变化”。
- **数组上限**：`stablePatterns / userPreferences / agentPolicyHints / followupCandidates` 各 0-5 条；若规律仅适用于本群/本私聊，显式注明“在本群/此私聊中”。

/**
 * LLM 辅助调用：意图分类 + 查询改写（M1 多轮 RAG）
 *
 * 两者都复用 llm.ts 的 callLLMComplete（非流式一次性调用，等齐完整响应）。
 * 任何失败 / 非法输出都降级到安全默认值，绝不让辅助调用打挂主流程。
 */

import type { Env, IntentType, ChatMessage } from "../types";
import { callLLMComplete } from "./llm";

/** 意图分类 system prompt：三选一输出，禁止解释 */
const INTENT_SYSTEM_PROMPT = `你是对话意图分类器。根据用户最近几轮消息和当前问题，判断用户意图，只输出一个词，不要解释、不要多余内容：
- chitchat：纯寒暄、问候、感谢、告别等社交客套，不包含任何知识或技术问题
- followup：对上一轮回答的追问或指代（"为什么推荐这个""这个怎么用""它和那个区别"），依赖上一轮推荐的资料
- retrieve：任何需要知识、技术、事实回答的问题（无论站内是否有资料），以及需要从站内/外站资料库检索的新问题

不确定时优先输出 retrieve。只输出 chitchat / followup / retrieve 三选一。`;

/**
 * 意图分类。
 * 用小 temperature（≤0.1）+ 限制 max_tokens ≤ 64；
 * LLM 输出不合法或调用失败时兜底返回 'retrieve'。
 */
export async function classifyIntent(
  env: Env,
  recentMessages: ChatMessage[],
  currentQuery: string,
  sessionId?: string
): Promise<IntentType> {
  try {
    const raw = await callLLMComplete(
      env,
      INTENT_SYSTEM_PROMPT,
      formatConversation(recentMessages, currentQuery),
      { temperature: 0.1, maxTokens: 64, sessionId }
    );
    return parseIntentLabel(raw);
  } catch (e) {
    console.warn(
      "[rewrite] classifyIntent failed, fallback to retrieve",
      e
    ); // ★
    return "retrieve";
  }
}

/**
 * 从 LLM 输出中解析意图标签：取最后一个合法标签（兼容模型带推理内容前缀的情况）。
 * 解析不到 → 'retrieve'（安全兜底）。
 */
function parseIntentLabel(raw: string): IntentType {
  const tokens = raw.trim().toLowerCase().split(/\s+/).filter(Boolean);
  for (let i = tokens.length - 1; i >= 0; i--) {
    const t = tokens[i].replace(/[^\w-]/g, "");
    if (t === "chitchat" || t === "followup" || t === "retrieve") {
      return t;
    }
  }
  if (raw.trim()) {
    console.warn(
      `[rewrite] classifyIntent unexpected output: "${raw.slice(0, 80)}", fallback to retrieve`
    ); // ★
  }
  return "retrieve";
}

/** 查询改写 system prompt：只输出改写后的一句话 */
const REWRITE_SYSTEM_PROMPT = `你是对话改写助手。把下面的对话历史 + 当前用户问题，改写成一句"脱离上下文也成立"的具体问题：把指代（"它""这个""那个"）替换成具体所指，必要时带上主题；不要展开成多句、不要加解释。

只输出改写后的一句话，不要其他任何内容。`;

/**
 * 查询改写：把最近 5 轮 + 当前问题变成一句自包含的具体问题。
 * max_tokens ≤ 256；调用失败或输出为空时兜底返回原始 currentQuery。
 */
export async function rewriteQuery(
  env: Env,
  recentMessages: ChatMessage[],
  currentQuery: string,
  sessionId?: string
): Promise<string> {
  try {
    const raw = await callLLMComplete(
      env,
      REWRITE_SYSTEM_PROMPT,
      formatConversation(recentMessages, currentQuery),
      { temperature: 0.1, maxTokens: 256, sessionId }
    );
    const rewritten = raw.trim();
    if (!rewritten) {
      console.warn(
        "[rewrite] rewriteQuery empty output, fallback to original query"
      ); // ★
      return currentQuery;
    }
    return rewritten;
  } catch (e) {
    console.warn(
      "[rewrite] rewriteQuery failed, fallback to original query",
      e
    ); // ★
    return currentQuery;
  }
}

/** 把最近几轮对话 + 当前问题拼成一条 user 消息（按时间顺序） */
function formatConversation(
  recentMessages: ChatMessage[],
  currentQuery: string
): string {
  const lines = recentMessages.map(
    (m, i) =>
      `${m.role === "user" ? "用户" : "助手"}${i + 1}：${String(m.content).slice(0, 1000)}`
  );
  lines.push(`当前问题：${currentQuery}`);
  return lines.join("\n");
}

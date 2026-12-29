/**
 * ★ Agentic RAG：把检索降格为工具，由 LLM 运行时决策调用（ReAct 循环）。
 *
 * 设计要点：
 * - 每个 agent 步骤用 callLLMWithTools（非流式）做决策：返回 tool_calls → 执行工具 → 回传；
 *   返回纯 content → 作为最终答案以 delta 事件下发。
 * - 禁止 tool_choice 强制（思考模式下不稳定，实测偶发 400）。
 * - 回传 assistant 消息时保留 reasoning_content（DeepSeek requiresReasoningContentOnAssistantMessages）。
 * - 每步 LLM 调用前走现有每日预算 consumeBudget。
 */
import type { Env, SourceItem, ChatRequest, StoredMessage } from "../types";
import {
  callLLMWithTools,
  buildAgentSystemPrompt,
  type AgentMessage,
} from "./llm";
import { retrieve, toSources, readArticleByUrl } from "./retrieval";
import { corsHeaders } from "./cors";
import { consumeBudget } from "./budget";
import { appendHistory, markReadUrls } from "./session";
import { getSiteConfig } from "./site";

export const TOOLS = [
  {
    type: "function",
    function: {
      name: "search_docs",
      description:
        "在站内检索与问题相关的文章/文档片段，用于回答站内主题问题。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "检索关键词或自包含问题" },
          top_k: { type: "number", description: "返回条数，默认 8" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_external",
      description:
        "检索作者精选的外部链接（官方文档、教程），仅作延伸阅读推荐，不用于正文回答。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "检索关键词或自包含问题" },
          top_k: { type: "number", description: "返回条数，默认 3" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_article",
      description:
        "根据 URL 读取某篇文章的较完整正文（聚合该 URL 下的多个文本块），用于需要细节或多段引用的场景。",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "文章 URL" },
        },
        required: ["url"],
      },
    },
  },
];

interface ToolExecResult {
  name: string;
  summary: string; // 给前端展示
  llmContent: string; // 回传给 LLM 的 tool 消息内容
  sources?: SourceItem[]; // 收集进最终 sources 事件
}

function safeParseArgs(args: string): Record<string, unknown> {
  try {
    return JSON.parse(args || "{}");
  } catch {
    return {};
  }
}

function dedupeSources(items: SourceItem[]): SourceItem[] {
  const seen = new Map<string, SourceItem>();
  for (const s of items) {
    const existing = seen.get(s.url);
    if (!existing || s.score > existing.score) seen.set(s.url, s);
  }
  return Array.from(seen.values()).sort((a, b) => b.score - a.score);
}

async function dispatchToolCall(
  name: string,
  args: Record<string, unknown>,
  env: Env,
  excludeUrls: { urls: Set<string>; factor: number } | undefined,
  sessionId?: string
): Promise<ToolExecResult> {
  if (name === "search_docs") {
    const rawTopK = typeof args.top_k === "number" && Number.isFinite(args.top_k) ? args.top_k : 8;
    const topK = Math.min(20, Math.max(1, Math.floor(rawTopK)));
    const matches = await retrieve(String(args.query ?? ""), env, {
      topK,
      excludeUrls,
      sourceType: "internal",
      sessionId,
    });
    const sources = toSources(matches);
    const text = sources
      .map((s, i) => `[${i + 1}] ${s.title}\nURL: ${s.url}\n${s.summary ?? ""}`)
      .join("\n\n");
    return {
      name,
      summary: `命中 ${sources.length} 篇`,
      llmContent: text || "未检索到相关站内文章。",
      sources,
    };
  }
  if (name === "search_external") {
    const defaultTopK = Math.min(10, Math.max(1, parseInt(env.EXTERNAL_TOP_K || "3", 10) || 3));
    const rawTopK = typeof args.top_k === "number" && Number.isFinite(args.top_k) ? args.top_k : defaultTopK;
    const topK = Math.min(10, Math.max(1, Math.floor(rawTopK)));
    const matches = await retrieve(String(args.query ?? ""), env, {
      topK,
      sourceType: "external",
      sessionId,
      skipRerank: true,
    });
    const sources = toSources(matches);
    return {
      name,
      summary: `推荐 ${sources.length} 条`,
      llmContent:
        sources.map((s, i) => `[${i + 1}] ${s.title}\nURL: ${s.url}`).join("\n\n") ||
        "无外部推荐。",
      sources,
    };
  }
  if (name === "read_article") {
    const url = String(args.url ?? "").trim();
    if (!url.startsWith("/") || url.length > 512) {
      return {
        name,
        summary: "无效文章 URL",
        llmContent: "仅支持读取站内文章 URL（以 / 开头，长度不超过 512）。",
      };
    }
    const text = await readArticleByUrl(url, env);
    return {
      name,
      summary: text ? `已读取 ${text.length} 字` : "未找到该文章",
      llmContent: text || "未能读取该文章内容。",
    };
  }
  return { name, summary: "未知工具", llmContent: "未知工具调用。" };
}

/**
 * agent 分支入口：构造 system prompt + 初始消息，启动 agent loop 流式响应。
 */
export async function runAgentBranch(
  req: Request,
  env: Env,
  body: ChatRequest,
  sessionId: string,
  history: StoredMessage[],
  excludeUrls: { urls: Set<string>; factor: number } | undefined,
  allowedOrigin: string
): Promise<Response> {
  const systemPrompt = buildAgentSystemPrompt(getSiteConfig(env));

  const initialMessages: AgentMessage[] = [
    ...history.map((m) => ({ role: m.role, content: m.content })),
    { role: "user", content: body.message },
  ];

  return runAgentLoop(
    req,
    env,
    body,
    sessionId,
    initialMessages,
    excludeUrls,
    allowedOrigin,
    systemPrompt
  );
}

async function runAgentLoop(
  req: Request,
  env: Env,
  body: ChatRequest,
  sessionId: string,
  initialMessages: AgentMessage[],
  excludeUrls: { urls: Set<string>; factor: number } | undefined,
  allowedOrigin: string,
  systemPrompt: string
): Promise<Response> {
  const parsedMaxSteps = Number.parseInt(env.MAX_AGENT_STEPS || "3", 10);
  const maxSteps = Number.isFinite(parsedMaxSteps)
    ? Math.min(10, Math.max(1, parsedMaxSteps))
    : 3;
  const encoder = new TextEncoder();
  const collectedSources: SourceItem[] = [];

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown) =>
        controller.enqueue(
          encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        );

      const messages = [...initialMessages];
      let finalContent = "";
      let consecutiveEmptySearches = 0; // 连续空检索计数（仅检索类工具）
      let forceFinal = false; // 连续空检索达阈值 → 停止搜索，进入最终综合
      const MAX_TOOL_CALLS_PER_STEP = 5;
      const MAX_TOTAL_TOOL_CALLS = 15;
      let totalToolCalls = 0;

      try {
        for (let step = 1; step <= maxSteps; step++) {
          // 预算检查（每步 LLM 调用前）
          const budget = await consumeBudget(env, 1);
          if (!budget.ok) {
            send(
              "error",
              `今日 AI 调用次数已达上限（${budget.limit} 次/天），请明天再试。`
            );
            send("end", {});
            return;
          }

          console.log(`[agent] step=${step}/${maxSteps}`);
          const res = await callLLMWithTools(env, systemPrompt, messages, TOOLS, { sessionId });

          // 构造回传的 assistant 消息（保留 tool_calls + reasoning_content，DeepSeek 要求）
          const assistantMsg: AgentMessage = {
            role: "assistant",
            content: res.content || "",
          };
          if (res.toolCalls?.length) assistantMsg.tool_calls = res.toolCalls;
          if (res.reasoningContent) assistantMsg.reasoning_content = res.reasoningContent;

          if (res.toolCalls?.length) {
            messages.push(assistantMsg);
            let stepToolCalls = 0;
            for (const tc of res.toolCalls) {
              if (
                forceFinal ||
                stepToolCalls >= MAX_TOOL_CALLS_PER_STEP ||
                totalToolCalls >= MAX_TOTAL_TOOL_CALLS
              ) {
                // 同一轮后续 tool_calls 也必须回传 tool 消息，保证消息序列合法
                messages.push({
                  role: "tool",
                  tool_call_id: tc.id,
                  content: forceFinal
                    ? "因连续空检索已停止继续调用工具。"
                    : "工具调用次数已达上限，已停止继续调用工具。",
                });
                continue;
              }
              stepToolCalls++;
              totalToolCalls++;
              const args = safeParseArgs(tc.function.arguments);
              send("tool_call", { name: tc.function.name, arguments: args });
              const exec = await dispatchToolCall(tc.function.name, args, env, excludeUrls, sessionId);
              send("tool_result", { name: tc.function.name, summary: exec.summary });
              if (exec.sources) collectedSources.push(...exec.sources);
              // 空检索计数（仅统计检索类工具）；连续 2 次空 → 停止搜索，避免打转
              if (tc.function.name === "search_docs" || tc.function.name === "search_external") {
                if (exec.sources && exec.sources.length > 0) consecutiveEmptySearches = 0;
                else consecutiveEmptySearches++;
              }
              messages.push({
                role: "tool",
                tool_call_id: tc.id,
                content: exec.llmContent,
              });
              if (consecutiveEmptySearches >= 2) {
                console.log(`[agent] 连续 ${consecutiveEmptySearches} 次空检索，停止搜索`);
                forceFinal = true;
              }
            }
            if (forceFinal) break;
            continue;
          }

          // 无 tool_calls → 最终回答
          finalContent = res.content || "抱歉，这次没有生成内容，请换个问法重试。";
          if (collectedSources.length) send("sources", dedupeSources(collectedSources));
          send("delta", finalContent);
          break;
        }

        // 步数耗尽（或连续空检索提前终止）仍未得出最终答案
        // → 用已收集资料做一次"强制综合"回答（tools 置空，模型基于上下文作答，不再调用工具）
        if (!finalContent) {
          const synthBudget = await consumeBudget(env, 1);
          if (!synthBudget.ok) {
            send(
              "error",
              `今日 AI 调用次数已达上限（${synthBudget.limit} 次/天），请明天再试。`
            );
            send("end", {});
            return;
          }
          try {
            console.log(`[agent] steps exhausted, final synthesis`);
            const synth = await callLLMWithTools(env, systemPrompt, messages, [], { sessionId });
            finalContent =
              synth.content ||
              "（已尝试多步检索，但仍未能得出完整答案，请换个问法或缩小范围。）";
          } catch (e) {
            console.warn("[agent] final synthesis failed", e);
            finalContent = "（已尝试多步检索，但仍未能得出完整答案，请换个问法或缩小范围。）";
          }
          if (collectedSources.length) send("sources", dedupeSources(collectedSources));
          send("delta", finalContent);
        }

        // 写回会话历史 + 已读降权
        try {
          if (collectedSources.length) {
            await markReadUrls(env, sessionId, collectedSources.map((s) => s.url));
          }
          await appendHistory(env, sessionId, [
            { role: "user", content: body.message },
            {
              role: "assistant",
              content: finalContent,
              sources: dedupeSources(collectedSources),
            },
          ]);
        } catch (e) {
          console.warn("[agent] persist history failed", e);
        }

        send("end", {});
      } catch (e) {
        console.error("[agent] loop error", e);
        try {
          send("error", "回答生成失败，请稍后重试");
        } catch {
          /* stream may already be closed */
        }
      } finally {
        try {
          controller.close();
        } catch {
          /* stream may already be closed */
        }
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      ...Object.fromEntries(
        corsHeaders(req.headers.get("origin") || "", allowedOrigin)
      ),
    },
  });
}

/**
 * LLM 调用：OpenAI 兼容 Chat Completions（默认示例使用 OpenCode Go）
 */
import type { ChatMessage, Env } from "../types";
import { formatSiteAnchor, type SiteConfig } from "./site";
import { consumeBudget } from "./budget";

export interface LLMChunk {
  delta: string;
  done: boolean;
}

export interface LLMResult {
  stream: ReadableStream<LLMChunk>;
}

export type LLMStream = ReadableStream<LLMChunk>;

/** LLM 请求超时（毫秒），可用 LLM_TIMEOUT_MS 覆盖 */
function getLLMTimeoutMs(env: Env): number {
  const n = Number.parseInt(env.LLM_TIMEOUT_MS || "60000", 10);
  if (!Number.isFinite(n) || n <= 0) return 60_000;
  return Math.min(300_000, Math.max(5_000, n));
}

/** 兼容传入带或不带 `/v1` 的 base URL */
function chatCompletionsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return base.endsWith("/v1")
    ? `${base}/chat/completions`
    : `${base}/v1/chat/completions`;
}

/** callLLM / callLLMComplete 的可选覆盖项（全部可选，缺省沿用现有默认值） */
export interface LLMCallOptions {
  /** 流式输出（默认 true）；辅助调用传 false 一次性拿完整响应 */
  stream?: boolean;
  /** 采样温度（默认 0.6） */
  temperature?: number;
  /** 最大输出 token（默认 2000） */
  maxTokens?: number;
  /** 会话 ID：作为 x-opencode-session 透传，OpenCode Go 要求用于路由与 prompt 缓存 */
  sessionId?: string;
}

/**
 * 构造 LLM 请求头。
 * OpenCode Go 要求客户端提供自定义 User-Agent 与稳定的 x-opencode-session；
 * 其他 OpenAI 兼容端点会忽略这两个额外请求头。
 */
function buildLLMHeaders(env: Env, sessionId?: string): Record<string, string> {
  const sid = (sessionId || env.OPENCODE_SESSION_ID || "ai-docs-assistant").slice(0, 128);
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${env.OPENAI_API_KEY ?? ""}`,
    "User-Agent": env.LLM_USER_AGENT || "ai-docs-assistant/0.1",
    "x-opencode-session": sid,
  };
}

/**
 * 构造系统提示词。把检索到的资料按来源标注注入。
 */
export function buildSystemPrompt(
  matches: Array<{ metadata: { source_type: string; url: string; title: string; text: string; summary?: string }; score: number }>,
  site: SiteConfig
): string {
  const context = matches
    .map((m, i) => {
      const tag = m.metadata.source_type === "internal" ? "[站内]" : "[参考外站]";
      const summaryLine = m.metadata.summary ? `摘要：${m.metadata.summary}` : "";
      return `${i + 1}. ${tag} ${m.metadata.title}\n   URL: ${m.metadata.url}\n   ${summaryLine}\n   ${m.metadata.text}`;
    })
    .join("\n\n");

  return `你是${formatSiteAnchor(site)}的 AI 助手。下方的资料是**参考资料**，不是必须引用的清单——只在它们真正帮得上回答时才引用。

资料来源分两类：
- [站内]：来自${site.name}的文章/文档
- [参考外站]：作者精选的外部链接（官方文档、教程等）

回答规则（严格遵守）：
0. 下方资料按相关度从高到低排列，优先参考靠前的资料。
1. 直接给最终答案——**不要**在回答里出现"用户现在明确要求..."、"这是一个关于..."、"让我分析一下..."、"我从资料里看到..."这类分析性、复述性、思考性文字。思考过程只在心里，不写出来。
2. 回答要简洁：能用 1 段说清就别分多段；能用 3 行列表讲完就别写 5 段正文。最多 3 段 / 200 字以内；除非用户明确要看完整教程。
3. 判断用户问题的性质决定是否引用资料：
   - 与本站主题相关，且资料里有直接相关内容 → 正文回答 + 末尾"参考资料"小节（只列实际用到的）
   - 闲聊、问候、通用知识，或资料完全不相关 → **直接回答**，不要列参考资料、不要推荐文章
   - 资料里只有边缘相关内容 → 用自己的知识回答，正文不要硬塞链接
4. 资料不足时，说明哪方面未覆盖，再给可参考的链接；不要跳过正文直接甩链接。
5. "参考资料"小节只列**本次回答正文里实际用到**的资料编号 + URL，正文没引用的不要列。
6. 输出结构：先正文（必要时可用 Markdown 小标题、列表、代码块），再空一行，最后是"参考资料"小节（如适用；不适用的场景直接结束，不要空小节）。
7. 不要主动推销文章、列文章目录、做"延伸阅读"——用户没问就不给。

---

${site.intro}

---

检索到的相关资料：

${context}`;
}

/**
 * 调用 OpenCode Go（OpenAI 兼容），流式输出
 */
async function callDeepSeek(
  systemPrompt: string,
  history: ChatMessage[],
  env: Env,
  opts: LLMCallOptions = {}
): Promise<LLMResult> {
  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY not configured");

  const { stream = true, temperature = 0.6, maxTokens = 2000, sessionId } = opts;
  const baseUrl = env.OPENAI_BASE_URL || "https://api.deepseek.com";
  const gatewayId = env.AI_GATEWAY_ID;

  // 如果配置了 AI Gateway，CF 会拦截并加日志/缓存
  const url = gatewayId
    ? `https://gateway.ai.cloudflare.com/v1/${env.AI_GATEWAY_ID}/openai/v1/chat/completions`
    : chatCompletionsUrl(baseUrl);

  const messages = [
    { role: "system" as const, content: systemPrompt },
    ...history.map(({ role, content }) => ({ role, content })),
  ];

  // 等响应头超时兜底，避免上游挂起时无限等待
  const timeoutMs = getLLMTimeoutMs(env);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);

  // ★ 诊断：记录请求体大小、history 条数，然后开始计时
  const body: Record<string, unknown> = {
    model: env.LLM_MODEL || "deepseek-chat",
    messages,
    stream,
    temperature,
    max_tokens: maxTokens,
  };
  // ★ M1.2：env.DISABLE_THINKING === "true" 时关闭 deepseek 思考模式
  //   网关识别则透传给 DeepSeek API；不识别则静默忽略（无副作用）
  if (env.DISABLE_THINKING === "true") {
    body.thinking = { type: "disabled" };
  }
  const requestBody = JSON.stringify(body);
  console.log(`[LLM] fetch start bodyChars=${requestBody.length} historyMsgs=${messages.length} stream=${stream}`);

  let resp: Response;
  const fetchStartTs = Date.now();
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: buildLLMHeaders(env, sessionId),
      body: requestBody,
      signal: abort.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    if (e instanceof Error && e.name === "AbortError") {
      throw new Error(`LLM request timeout after ${timeoutMs}ms: ${url}`);
    }
    throw e;
  }
  clearTimeout(timer);
  console.log(`[LLM] fetch returned status=${resp.status} in ${Date.now() - fetchStartTs}ms`);

  if (!resp.ok || !resp.body) {
    const text = await resp.text().catch(() => "");
    // 详细日志：URL、状态、响应体前 500 字符
    console.error(`[LLM] ${url} -> ${resp.status} ${resp.statusText}`);
    console.error(`[LLM] body: ${text.slice(0, 500)}`);
    throw new Error(`LLM ${resp.status} at ${url}: ${text.slice(0, 300)}`);
  }

  // ★ M1：非流式一次性响应 → 直接解析 JSON，取最终 content（无 SSE 可解析）
  if (!stream) {
    const data = (await resp.json().catch(() => null)) as {
      choices?: Array<{ message?: { content?: string } }>;
    } | null;
    const content = data?.choices?.[0]?.message?.content ?? "";
    // 复用 LLMResult 形状：返回只含单 chunk 的流，供 drainLLMStream 消费
    const oneShot = new ReadableStream<LLMChunk>({
      start(controller) {
        if (content) controller.enqueue({ delta: content, done: false });
        controller.enqueue({ delta: "", done: true });
        controller.close();
      },
    });
    return { stream: oneShot };
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  // 解析一行 SSE；返回 true 表示收到 [DONE]，流结束
  const processLine = (
    line: string,
    controller: ReadableStreamDefaultController<LLMChunk>
  ): boolean => {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) return false;
    const payload = trimmed.slice(5).trim();
    if (payload === "[DONE]") return true;
    try {
      const json = JSON.parse(payload);
      // ★ M1.3：只输出 content，不输出 reasoning_content
      //   之前 `delta = content || reasoning` 会把推理模型的思考过程一起推给前端，
      //   用户看到的是"用户现在明确要求..."这种分析文字而非最终答案。
      const content = json.choices?.[0]?.delta?.content ?? "";
      if (content) controller.enqueue({ delta: content, done: false });
    } catch {
      // 忽略解析失败的行
    }
    return false;
  };

  const sseStream = new ReadableStream<LLMChunk>({
    /**
     * ★ M1.1 修：改为 eager pull —— 在单次 pull 内 read→parse→enqueue 循环到 done。
     *
     * 旧 lazy pull 行为：每次 pull 只读一个 chunk 就返回，期望 runtime 在 consumer
     *   还需要数据时再次调用 pull。在 Workers runtime 下这不可靠——一次 fetch
     *   可能只派发 27 字节 SSE 后卡住，下游就在 pull 等不来了。
     *
     * 新 eager pull 行为：跟测试脚本等价，在 pull 内一次性 read-loop 完整个上游 body，
     *   把所有 chunk enqueue 到 controller 的内部 queue。consumer 继续按需读取。
     *   一次性读完也避免了 pull 触发时机的不确定性。
     */
    async pull(controller) {
      try {
        let readAny = false;
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            // flush 残余 buffer
            if (buffer) {
              const tailLines = buffer.split("\n");
              for (const line of tailLines) {
                if (processLine(line, controller)) break;
              }
              buffer = "";
            }
            console.log(`[LLM] pull done readAny=${readAny}`);  // ★ 诊断
            controller.enqueue({ delta: "", done: true });
            controller.close();
            return;
          }
          if (!readAny) {
            // ★ 诊断：首个上行 chunk
            const peek = value
              ? decoder.decode(value, { stream: true }).slice(0, 80).replace(/\n/g, "\\n")
              : "";
            console.log(`[LLM] pull first read: bytes=${value?.byteLength ?? 0} peek="${peek}"`);
            readAny = true;
          }
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (processLine(line, controller)) {
              // 撞见 [DONE]
              controller.enqueue({ delta: "", done: true });
              controller.close();
              return;
            }
          }
        }
      } catch (e) {
        console.error(`[LLM] pull error`, e);  // ★ 诊断
        try {
          controller.error(e);
        } catch {}
      }
    },
    cancel() {
      reader.cancel();
    },
  });

  return { stream: sseStream };
}

/**
 * 入口：调用 OpenCode Go 生成
 */
export async function callLLM(
  systemPrompt: string,
  history: ChatMessage[],
  env: Env,
  opts: LLMCallOptions = {}
): Promise<LLMResult> {
  return callDeepSeek(systemPrompt, history, env, opts);
}

/**
 * 从 LLM 流中累积完整输出文本（非流式辅助调用用）。
 */
export async function drainLLMStream(result: LLMResult): Promise<string> {
  const reader = result.stream.getReader();
  let full = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value.delta) full += value.delta;
    if (value.done) break;
  }
  return full;
}

/**
 * ★ M1：一次性非流式 LLM 调用（复用 callLLM 的 fetch 路径，stream:false）。
 * 等齐完整响应后返回累积文本；失败 throw（由调用方决定降级策略）。
 * 供意图分类 / 查询改写等辅助调用使用。
 */
export async function callLLMComplete(
  env: Env,
  systemMsg: string,
  userMsg: string,
  opts: LLMCallOptions = {}
): Promise<string> {
  // 辅助调用（意图分类 / 查询改写 / rerank）同样计入每日 LLM 预算
  const budget = await consumeBudget(env, 1);
  if (!budget.ok) {
    throw new Error(`daily AI budget exceeded (${budget.limit}/day)`);
  }
  const result = await callLLM(
    systemMsg,
    [{ role: "user" as const, content: userMsg }],
    env,
    { ...opts, stream: false }
  );
  return drainLLMStream(result);
}

/**
 * ★ Agentic：带 tools 的非流式 LLM 调用，返回结构化结果（content / tool_calls / reasoning_content）。
 * 用于 agent loop 的每一步决策。决策步骤无需逐字推给用户，最终答案由 agent loop 以 delta 事件下发。
 */
export interface ToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface AgentLLMResult {
  content: string;
  toolCalls?: ToolCall[];
  reasoningContent?: string;
  finishReason?: string;
}

/** agent loop 中累积的对话消息（含 tool / tool_calls / reasoning_content） */
export type AgentMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  tool_calls?: ToolCall[];
  reasoning_content?: string;
  tool_call_id?: string;
};

export async function callLLMWithTools(
  env: Env,
  systemPrompt: string,
  messages: AgentMessage[],
  tools: unknown[],
  opts: LLMCallOptions = {}
): Promise<AgentLLMResult> {
  const apiKey = env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY not configured");

  const { temperature = 0.6, maxTokens = 2000 } = opts;
  const baseUrl = env.OPENAI_BASE_URL || "https://api.deepseek.com";
  const gatewayId = env.AI_GATEWAY_ID;

  const url = gatewayId
    ? `https://gateway.ai.cloudflare.com/v1/${env.AI_GATEWAY_ID}/openai/v1/chat/completions`
    : chatCompletionsUrl(baseUrl);

  // ★ 直接发送完整 messages（含 tool_calls / reasoning_content / tool_call_id），不剥离字段
  const allMessages = [
    { role: "system" as const, content: systemPrompt },
    ...messages,
  ];

  const body: Record<string, unknown> = {
    model: env.LLM_MODEL || "deepseek-chat",
    messages: allMessages,
    tools,
    stream: false,
    temperature,
    max_tokens: maxTokens,
  };
  // ★ Agentic：沿用 DISABLE_THINKING 逻辑（思考模式关闭时透传）
  if (env.DISABLE_THINKING === "true") {
    body.thinking = { type: "disabled" };
  }

  const timeoutMs = getLLMTimeoutMs(env);
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: buildLLMHeaders(env, opts.sessionId),
      body: JSON.stringify(body),
      signal: abort.signal,
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`LLM ${resp.status} at ${url}: ${text.slice(0, 300)}`);
    }

    const data = (await resp.json()) as {
      choices?: Array<{
        message?: { content?: string; tool_calls?: ToolCall[]; reasoning_content?: string };
        finish_reason?: string;
      }>;
    };
    const choice = data.choices?.[0];
    return {
      content: choice?.message?.content ?? "",
      toolCalls: choice?.message?.tool_calls,
      reasoningContent: choice?.message?.reasoning_content,
      finishReason: choice?.finish_reason,
    };
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") {
      throw new Error(`LLM request timeout after ${timeoutMs}ms: ${url}`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * ★ Agentic：agent 模式下的系统提示词（不预注入检索资料，由模型自行决定调用工具）。
 */
export function buildAgentSystemPrompt(site: SiteConfig): string {
  return `你是${formatSiteAnchor(site)}的 AI 助手，具备使用工具的能力。

你可以使用以下工具获取资料：
- search_docs：在站内检索相关文章/文档片段（用于回答站内主题问题）
- search_external：检索作者精选的外部链接（仅作延伸阅读推荐，不用于正文回答）
- read_article：根据 URL 读取某篇文章较完整的正文（需要细节或多段引用时使用）

工作原则：
1. 先判断是否需要检索。闲聊、问候、通用知识能直接回答的，直接回答，不要调用工具。
2. 需要资料时优先用 search_docs；需要某篇文章的细节时用 read_article 读取全文。
3. 可以多次调用工具、跨多步收集信息，直到能完整回答。
4. 最终回答遵循以下规则：
   - 直接给最终答案，不要在回答里出现"让我分析一下""我从资料里看到"这类分析性、思考性文字。
   - 回答简洁：能用 1 段说清就别分多段；最多 3 段 / 200 字以内。
   - 判断问题性质决定是否引用资料：与本站相关且资料有直接内容 → 正文 + 末尾"参考资料"小节（只列实际用到的）；闲聊/通用知识 → 直接回答，不列参考资料。
   - "参考资料"小节只列本次回答正文里实际用到的资料编号 + URL。
   - 不要主动推销文章、列目录、做"延伸阅读"——用户没问就不给。

${site.intro}`;
}

/**
 * 生成 query embedding（用于检索）
 */
export async function embedQuery(text: string, env: Env): Promise<number[]> {
  const resp = (await env.AI.run(env.WORKERS_AI_EMBEDDING as never, {
    text: [text],
  } as never)) as unknown as { data: number[][] };
  return resp.data[0];
}

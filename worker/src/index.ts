/**
 * AI Docs Assistant Worker
 *
 * 路由：
 *   POST /api/chat       { message, history?, stream?, sessionId? }  聊天（SSE 或 JSON）
 *   GET  /api/health                                      健康检查
 *   GET  /                                                 简单说明
 *
 * 多轮 RAG：意图分类 + 查询改写 + 会话持久化（KV sess:*）。
 */

import type {
  Env,
  ChatRequest,
  ChatMessage,
  RetrievalMatch,
  StoredMessage,
  SourceItem,
  IntentType,
} from "./types";
import { callLLM, buildSystemPrompt, embedQuery, LLMChunk } from "./lib/llm";
import { retrieve, toSources } from "./lib/retrieval";
import { runAgentBranch } from "./lib/agent";
import { checkBudget, consumeBudget } from "./lib/budget";
import { classifyIntent, rewriteQuery } from "./lib/rewrite";
import { getSiteConfig, buildChitchatReply } from "./lib/site";
import {
  loadHistory,
  appendHistory,
  loadReadUrls,
  markReadUrls,
} from "./lib/session";
import {
  corsHeaders,
  preflight,
  rateLimit,
  clientIp,
  isAllowedOrigin,
  resolveAllowedOrigin,
} from "./lib/cors";

const MAX_MSG_LEN = 2000;

/**
 * Chitchat 快路径：直接返回预设寒暄回复，跳过 LLM 调用。
 *
 * 原因：部分推理模型在角色扮演类 prompt 上首 token 延迟很高，容易触发误超时；
 *       寒暄类问题直接走预设回复更快更稳。可用 CHITCHAT_REPLY 环境变量覆盖文案。
 *
 * SSE 响应特性：
 * - 不调 LLM、不扣预算
 * - 写回 KV 持久化（保持 classifyIntent 后续能拿到上下文）
 * - 前端看到的 SSE 事件流与 LLM 路径一致
 */
async function chitchatFastPath(
  req: Request,
  env: Env,
  body: ChatRequest,
  sessionId: string,
  allowedOrigin: string
): Promise<Response> {
  console.log(`[chat] chitchat fast-path (skip LLM)`);
  const reply = buildChitchatReply(env, getSiteConfig(env));

  // 写回历史（不阻塞响应）
  try {
    await persistRound(env, sessionId, body.message, reply, []);
  } catch (e) {
    console.warn("[chat] persistRound failed in chitchat fast-path:", e);
  }

  if (body.stream === false) {
    return Response.json(
      { answer: reply, sources: [], recommendedLinks: [] },
      { headers: corsHeaders(req.headers.get("origin") || "", allowedOrigin) }
    );
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(`event: sources\ndata: []\n\n`));
      controller.enqueue(encoder.encode(`event: delta\ndata: ${JSON.stringify(reply)}\n\n`));
      controller.enqueue(encoder.encode(`event: end\ndata: {}\n\n`));
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      ...Object.fromEntries(corsHeaders(req.headers.get("origin") || "", allowedOrigin)),
    },
  });
}

function jsonError(req: Request, message: string, status = 400, allowed: string) {
  const origin = req.headers.get("origin") || "";
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...Object.fromEntries(corsHeaders(origin, allowed)),
    },
  });
}

/**
 * 预算超限时的错误响应。
 * - 流式请求（SSE）：发送 `event: error` + `event: end`，前端 AiChat.vue 已有 error 处理路径
 * - 非流式请求：返回 JSON 429
 */
function budgetErrorResponse(
  req: Request,
  message: string,
  allowed: string,
  isStream: boolean
): Response {
  if (!isStream) {
    return jsonError(req, message, 429, allowed);
  }
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode(`event: error\ndata: ${JSON.stringify(message)}\n\n`)
      );
      controller.enqueue(encoder.encode(`event: end\ndata: {}\n\n`));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200, // SSE 走 200，前端按 event 解析
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      ...Object.fromEntries(
        corsHeaders(req.headers.get("origin") || "", allowed)
      ),
    },
  });
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // 未配置 ALLOWED_ORIGIN 时默认拒绝非本地 Origin（fail closed），需要开放全部时显式设为 "*"
    const allowed = resolveAllowedOrigin(req, env.ALLOWED_ORIGIN?.trim() || "");
    const url = new URL(req.url);

    // CORS 预检（preflight 内部会校验 origin）
    if (req.method === "OPTIONS") {
      return preflight(req, allowed);
    }

    // 来源校验
    if (!isAllowedOrigin(req.headers.get("origin") || "", allowed)) {
      return jsonError(req, "forbidden origin", 403, allowed);
    }

    // 限流
    const ip = clientIp(req);
    const rl = await rateLimit(ip, env);
    if (!rl.ok) {
      return new Response(JSON.stringify({ error: "rate limited" }), {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": String(rl.retryAfter),
          ...Object.fromEntries(
            corsHeaders(req.headers.get("origin") || "", allowed)
          ),
        },
      });
    }

    // ── 健康检查 ────────────────────────────────────
    if (url.pathname === "/api/health") {
      return Response.json({ ok: true, ts: Date.now() });
    }

    // ── 聊天接口 ────────────────────────────────────
    if (url.pathname === "/api/chat" && req.method === "POST") {
      return handleChat(req, env, ctx, allowed);
    }

    // ── 根路径说明 ──────────────────────────────────
    if (url.pathname === "/") {
      return new Response(
        "AI Docs Assistant Worker\n\nPOST /api/chat { message, history?, stream?, sessionId? }\nGET /api/health",
        {
          status: 200,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        }
      );
    }

    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

async function handleChat(
  req: Request,
  env: Env,
  ctx: ExecutionContext,
  allowedOrigin: string
): Promise<Response> {
  let rawBody: unknown;
  try {
    rawBody = await req.json();
  } catch {
    return jsonError(req, "invalid json", 400, allowedOrigin);
  }

  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return jsonError(req, "invalid body", 400, allowedOrigin);
  }
  const body = rawBody as ChatRequest;

  if (typeof body.message !== "string" || !body.message.trim()) {
    return jsonError(req, "message required", 400, allowedOrigin);
  }
  if (body.message.length > MAX_MSG_LEN) {
    return jsonError(req, `message too long (max ${MAX_MSG_LEN})`, 400, allowedOrigin);
  }

  // 会话 ID（可选字段，前端兼容）；trim + 限长 64 + ASCII 白名单过滤
  const sessionId = sanitizeSessionId(body.sessionId);

  // 进入检索/embedding 前先检查每日预算，避免预算耗尽后仍消耗 Workers AI 配额
  const preBudget = await checkBudget(env, 1);
  if (!preBudget.ok) {
    return budgetErrorResponse(
      req,
      `今日 AI 调用次数已达上限（${preBudget.limit} 次/天），请明天再试。`,
      allowedOrigin,
      body.stream !== false
    );
  }

  console.log(`[chat] start msg=${body.message.length}B session=${sessionId} history=${Array.isArray(body.history) ? body.history.length : 0} stream=${body.stream !== false}`);

  const maxHistory = parseIntEnv(env.MAX_HISTORY, 10, 1, 50);

  // 1. 历史加载：优先 KV 持久化历史（M1）；无则回退前端回传 history；再无则 []
  let history: StoredMessage[];
  try {
    const kvHistory = await loadHistory(env, sessionId);
    if (kvHistory.length > 0) {
      history = normalizeHistory(kvHistory, maxHistory);
      console.log(`[chat] history from KV: ${history.length} msgs`);  // ★
    } else {
      history = normalizeHistory(body.history, maxHistory);
    }
  } catch (e) {
    // ★ 降级：KV 历史读取失败不阻塞，回退前端回传
    console.warn("[chat] loadHistory failed, fallback to body.history", e);  // ★
    history = normalizeHistory(body.history, maxHistory);
  }

  // 2. 已推荐 URL 集合（追问时降权）；读取失败不阻塞
  let excludeUrls: { urls: Set<string>; factor: number } | undefined;
  try {
    const readUrls = await loadReadUrls(env, sessionId);
    if (readUrls.length > 0) {
      excludeUrls = { urls: new Set(readUrls), factor: 0.3 };  // ★ 降权系数 0.3
      console.log(`[chat] readUrls=${readUrls.length}, downweight enabled`);  // ★
    }
  } catch (e) {
    console.warn("[chat] loadReadUrls failed, continue without downweight", e);  // ★
  }

  // 3. 意图分类（LLM 辅助；失败内部兜底为 retrieve，这里再包一层防御）
  let intent: IntentType;
  try {
    intent = await classifyIntent(env, history.slice(-5), body.message, sessionId);
  } catch (e) {
    console.warn("[chat] classifyIntent threw, degrade to retrieve", e);  // ★
    intent = "retrieve";
  }
  console.log(`[chat] intent=${intent}`);  // ★

  // 4. 三路分支
  if (intent === "chitchat") {
    // ★ Chitchat 在当前 LLM 网关下经常 8s 不返回 token；M1 阶段走快路径稳定体验
    console.log(`[chat] branch=chitchat`);  // ★
    return chitchatFastPath(req, env, body, sessionId, allowedOrigin);
  }

  if (intent === "followup") {
    // 追问/指代：直接复用上一轮 assistant 消息的结构化 sources，不重新检索
    const lastMsg = history.length > 0 ? history[history.length - 1] : undefined;
    const lastSources =
      lastMsg && lastMsg.role === "assistant" ? lastMsg.sources : undefined;
    if (lastSources && lastSources.length > 0) {
      console.log(`[chat] branch=followup, reuse ${lastSources.length} sources`);  // ★
      const matches = sourceItemsToMatches(lastSources);
      return runAnswerFlow(req, env, body, sessionId, history, matches, lastSources, allowedOrigin);
    }
    // ★ 降级：历史里没有上一轮 sources → 走 retrieve 分支
    console.warn("[chat] followup but no previous sources, degrade to retrieve");  // ★
  }

  // retrieve（含 followup 降级）
  // ★ Agentic：AGENTIC_MODE==="true" 时走 agent loop（工具调用多步推理），否则原 RAG 分支
  if (env.AGENTIC_MODE === "true") {
    return runAgentBranch(req, env, body, sessionId, history, excludeUrls, allowedOrigin);
  }
  return runRetrieveBranch(req, env, body, sessionId, history, excludeUrls, allowedOrigin);
}

/** 解析正整型环境变量，非法时回退默认值并钳制范围 */
function parseIntEnv(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  const n = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * 会话 ID 清洗 —— trim、限制为安全的 ASCII 字符白名单、限长 64。
 * 非法 / 缺省时生成一次性匿名会话，避免所有匿名用户共享同一份 KV 历史。
 */
function sanitizeSessionId(raw: unknown): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  const cleaned = s.replace(/[^A-Za-z0-9_.:-]/g, "");
  if (cleaned) return cleaned.slice(0, 64);
  return `anon-${crypto.randomUUID()}`;
}

/** 校验并裁剪历史消息里的来源结构，避免前端回传恶意/畸形数据 */
function sanitizeSources(raw: unknown, max = 10): SourceItem[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: SourceItem[] = [];
  for (const item of raw.slice(0, max)) {
    if (!item || typeof item !== "object") continue;
    const s = item as Partial<SourceItem>;
    if (typeof s.url !== "string" || !s.url.trim()) continue;
    out.push({
      title: typeof s.title === "string" && s.title.trim() ? s.title : s.url,
      url: s.url,
      type: s.type === "external" ? "external" : "internal",
      summary: typeof s.summary === "string" ? s.summary : undefined,
      score:
        typeof s.score === "number" && Number.isFinite(s.score) ? s.score : 0,
    });
  }
  return out.length > 0 ? out : undefined;
}

/**
 * 把前端回传 / KV 加载的历史归一化成 StoredMessage[]：
 * - 只保留 user/assistant，忽略 system
 * - 按 maxHistory 轮裁剪（user/assistant 配对）
 * - content 限长；sources 只保留合法字段（供 followup 复用）
 */
function normalizeHistory(
  history: ChatMessage[] | StoredMessage[] | undefined,
  maxHistory: number
): StoredMessage[] {
  const list = Array.isArray(history) ? history : [];
  return list
    .slice(-maxHistory * 2)
    .filter((m): m is StoredMessage => {
      if (!m || typeof m !== "object") return false;
      if (m.role !== "user" && m.role !== "assistant") return false;
      return typeof m.content === "string";
    })
    .map((m) => ({
      role: m.role,
      content: String(m.content).slice(0, MAX_MSG_LEN),
      sources: sanitizeSources(m.sources),
    }));
}

/**
 * ★ 老路径 query 拼接（降级用）：拿最近一轮 user 消息补全，让追问带上主题上下文。
 */
function oldStyleConcatQuery(history: StoredMessage[], message: string): string {
  const prevUser = [...history].reverse().find((m) => m.role === "user");
  return prevUser
    ? `${String(prevUser.content).slice(0, 500)}\n\n当前问题：${message}`
    : message;
}

/**
 * ★ M1：SourceItem[]（结构化来源，来自 KV 历史）→ RetrievalMatch[]，
 * 供 followup 分支拼 system prompt 使用。
 */
function sourceItemsToMatches(items: SourceItem[]): RetrievalMatch[] {
  return items.map((s) => ({
    id: s.url,
    score: typeof s.score === "number" ? s.score : 1,
    metadata: {
      source_type: s.type === "external" ? "external" : "internal",
      url: s.url,
      title: s.title,
      text: `${s.title}\nURL: ${s.url}`,
      chunk_index: 0,
    },
  }));
}

/**
 * retrieve 分支：查询改写 → 向量检索（降权）→ 统一回答流程。
 * 改写失败时降级到老路径拼接；检索失败返回 500。
 */
async function runRetrieveBranch(
  req: Request,
  env: Env,
  body: ChatRequest,
  sessionId: string,
  history: StoredMessage[],
  excludeUrls: { urls: Set<string>; factor: number } | undefined,
  allowedOrigin: string
): Promise<Response> {
  // 1. 查询改写：最近 5 轮 + 当前问题 → 自包含问题
  // 首轮没有历史时无需改写，直接省掉一次 LLM 调用
  let searchQuery: string = body.message;
  if (history.length > 0) {
    try {
      searchQuery = await rewriteQuery(env, history.slice(-10), body.message, sessionId);
    } catch (e) {
      console.warn("[chat] rewriteQuery threw, fallback to concat query", e);
      searchQuery = oldStyleConcatQuery(history, body.message);
    }
    if (!searchQuery.trim()) {
      searchQuery = body.message; // 兜底：空改写结果退回原始问题
    }
  }
  console.log(`[chat] retrieve query=${searchQuery.slice(0, 120)}`);

  // 2. 向量检索——两次：内部内容用于回答，外部内容作为推荐链接（不送 LLM）
  const internalTopK = parseIntEnv(env.TOP_K, 8, 1, 20);
  const externalTopK = parseIntEnv(env.EXTERNAL_TOP_K, 3, 1, 10);
  let internalMatches: RetrievalMatch[];
  let externalMatches: RetrievalMatch[];
  try {
    // 同一次提问的内外部检索复用同一份 query embedding
    const queryVector = await embedQuery(searchQuery, env);
    // ① 内部检索：只取内部
    internalMatches = await retrieve(searchQuery, env, {
      topK: internalTopK,
      excludeUrls,
      sourceType: "internal",
      sessionId,
      queryVector,
    });
    // ② 外部检索：只取外部，作为推荐链接；跳过 rerank 节省一次 LLM 调用
    externalMatches = await retrieve(searchQuery, env, {
      topK: externalTopK,
      sourceType: "external",
      sessionId,
      queryVector,
      skipRerank: true,
    });
  } catch (e) {
    console.error("retrieve failed", e);
    return jsonError(req, "retrieve failed", 500, allowedOrigin);
  }
  console.log(`[chat] internal matches=${internalMatches.length} external matches=${externalMatches.length}`);  // ★

  const sources = toSources(internalMatches);
  const recommendedLinks = toSources(externalMatches);
  return runAnswerFlow(req, env, body, sessionId, history, internalMatches, sources, allowedOrigin, undefined, recommendedLinks);
}

/**
 * 统一"回答流程"尾部：拼 prompt → 调 LLM → 预算 → 流式/JSON 响应 → 写回会话历史。
 * @param matches 用于拼 system prompt 的检索匹配（可空）
 * @param sources 展示给前端的来源（可空）
 */
async function runAnswerFlow(
  req: Request,
  env: Env,
  body: ChatRequest,
  sessionId: string,
  history: StoredMessage[],
  matches: RetrievalMatch[],
  sources: SourceItem[],
  allowedOrigin: string,
  systemPromptOverride?: string, // ★ Chitchat 等场景可绕过默认 prompt
  recommendedLinks?: SourceItem[] // ★ 外部检索结果：直接作为推荐链接，不送 LLM
): Promise<Response> {
  // 不传 override 则走默认（带检索资料的助手 prompt）；传了则完全替换
  const systemPrompt =
    systemPromptOverride ?? buildSystemPrompt(matches, getSiteConfig(env));

  // 先检查每日预算，避免超限后仍然调用 LLM 产生费用
  const budget = await consumeBudget(env, 1);
  if (!budget.ok) {
    return budgetErrorResponse(
      req,
      `今日 AI 调用次数已达上限（${budget.limit} 次/天），请明天再试。`,
      allowedOrigin,
      body.stream !== false
    );
  }

  // 前端历史不含当前轮，需要把当前用户消息挂回 history 喂给 LLM
  const llmHistory = [
    ...history,
    { role: "user" as const, content: body.message },
  ];
  let llmResult;
  try {
    llmResult = await callLLM(systemPrompt, llmHistory, env, { sessionId });
  } catch (e) {
    console.error("LLM failed", e);
    return jsonError(req, "LLM call failed", 502, allowedOrigin);
  }

  // 把本次 sources 的 url 记为"已推荐"（幂等合并，最多保留 100 个）
  if (sources.length > 0) {
    try {
      await markReadUrls(env, sessionId, sources.map((s) => s.url));
    } catch (e) {
      console.warn("[chat] markReadUrls failed, ignore", e);  // ★
    }
  }

  console.log(`[chat] llm returned, streaming response`);  // ★

  // 流式 or 一次性返回
  if (body.stream !== false) {
    return streamResponse(req, sources, llmResult.stream, allowedOrigin, async (full) => {
      if (env.DEBUG_LOG === "true") console.log(`[chat] answer: ${full}`);
      // 流结束累积完整答案后写回会话历史（失败不破坏 SSE）
      try {
        await persistRound(env, sessionId, body.message, full, sources);
      } catch (e) {
        console.warn("[chat] persist history failed (stream)", e);
      }
    }, recommendedLinks);
  }

  // 非流式：读完整个流
  const reader = llmResult.stream.getReader();
  let full = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.delta) full += value.delta;
      if (value.done) break;
    }
  } catch (e) {
    console.error("LLM stream read failed", e);
    return jsonError(req, "LLM stream failed", 502, allowedOrigin);
  }
  // ★ 非流式空内容兜底
  if (full.trim() === "") {
    full = "抱歉，这次没有生成内容，请换个问法重试。";
  }
  if (env.DEBUG_LOG === "true") console.log(`[chat] answer: ${full}`);

  // 写回会话历史（user + assistant 两条）
  try {
    await persistRound(env, sessionId, body.message, full, sources);
  } catch (e) {
    console.warn("[chat] persist history failed (json)", e);
  }

  return Response.json(
    { answer: full, sources, recommendedLinks },
    { headers: corsHeaders(req.headers.get("origin") || "", allowedOrigin) }
  );
}

/**
 * ★ M1：把一轮对话（user + assistant，assistant 带 sources）写回 KV 会话历史。
 */
async function persistRound(
  env: Env,
  sessionId: string,
  userContent: string,
  assistantContent: string,
  sources: SourceItem[]
): Promise<void> {
  // ★ Oracle P1-3：一次 RMW 写入两条消息
  await appendHistory(env, sessionId, [
    { role: "user", content: userContent },
    { role: "assistant", content: assistantContent, sources },
  ]);
}

/**
 * 把 sources 和 LLM 流合并成 SSE 响应。
 * 事件格式：event: sources | delta | end | error
 * 前端按 SSE 解析，sources 先发，delta 持续发，end 收尾。
 * ★ M1：新增 onComplete 回调——流正常结束时拿到完整答案（写回会话历史用）。
 */
function streamResponse(
  req: Request,
  sources: SourceItem[],
  llmStream: ReadableStream<LLMChunk>,
  allowedOrigin: string,
  onComplete?: (fullText: string) => void | Promise<void>,
  recommendedLinks: SourceItem[] = []
): Response {
  const encoder = new TextEncoder();
  // 兜底：流正常结束但累计无内容时使用
  const FALLBACK_DELTA = "抱歉，这次没有生成内容，请换个问法重试。";
  const STREAM_IDLE_MS = 60_000;

  let upstreamReader: ReadableStreamDefaultReader<LLMChunk> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      console.log(`[chat] streamResponse start hasSources=${sources.length} recommendedLinks=${recommendedLinks.length}`);
      let closed = false;
      let timedOut = false;
      const send = (chunk: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closed = true;
        }
      };
      const close = () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          /* already closed */
        }
      };

      send(`event: sources\ndata: ${JSON.stringify(sources)}\n\n`);
      // 外部检索结果直接作为推荐链接推送，不走 LLM
      if (recommendedLinks.length > 0) {
        send(`event: recommendedLinks\ndata: ${JSON.stringify(recommendedLinks)}\n\n`);
      }

      const reader = llmStream.getReader();
      upstreamReader = reader;
      let hasDelta = false;
      let full = "";
      const startTs = Date.now();
      let watchdog: ReturnType<typeof setTimeout> | null = null;
      const armWatchdog = () => {
        if (watchdog) clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          timedOut = true;
          console.warn(`[chat] watchdog fired (idle ${STREAM_IDLE_MS}ms)`);
          send(`event: error\ndata: ${JSON.stringify("stream idle timeout")}\n\n`);
          reader.cancel().catch(() => {});
          close();
        }, STREAM_IDLE_MS);
      };

      try {
        armWatchdog();
        while (!timedOut) {
          const { value, done } = await reader.read();
          if (timedOut) break;
          armWatchdog();
          if (done) break;
          if (value.delta) {
            if (!hasDelta) {
              const ttftMs = Date.now() - startTs;
              console.log(`[chat] first delta: ${value.delta.length}B ttft=${ttftMs}ms`);
            }
            hasDelta = true;
            full += value.delta;
            send(`event: delta\ndata: ${JSON.stringify(value.delta)}\n\n`);
          }
          if (value.done) break;
        }
        if (timedOut) return;
        if (watchdog) {
          clearTimeout(watchdog);
          watchdog = null;
        }
        console.log(`[chat] streamResponse read loop end hasDelta=${hasDelta} fullLen=${full.length}`);
        // 流结束但全程空内容 → 补一条兜底 delta
        if (!hasDelta) {
          full = FALLBACK_DELTA;
          send(`event: delta\ndata: ${JSON.stringify(FALLBACK_DELTA)}\n\n`);
        }
        // 流正常结束 → 回调写回会话历史（失败不破坏 SSE）
        if (onComplete) {
          try {
            await onComplete(full);
          } catch (e) {
            console.warn("[chat] onComplete (persist session) failed", e);
          }
        }
        send(`event: end\ndata: {}\n\n`);
      } catch (e) {
        console.error(`[chat] streamResponse ERROR hasDelta=${hasDelta} fullLen=${full.length}`, e);
        if (!timedOut) {
          send(
            `event: error\ndata: ${JSON.stringify("回答生成中断，请稍后重试")}\n\n`
          );
        }
      } finally {
        if (watchdog) clearTimeout(watchdog);
        close();
      }
    },
    cancel() {
      // 客户端断开时取消上游 LLM 流，避免继续消耗资源
      upstreamReader?.cancel().catch(() => {});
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

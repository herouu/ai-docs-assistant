/**
 * Worker 共享类型定义
 */

// 检索结果（来自 Vectorize）
export interface RetrievalMatch {
  id: string;
  score: number;
  metadata: {
    source_type: "internal" | "external";
    url: string;
    title: string;
    summary?: string;
    text: string;
    chunk_index: number;
    file_path?: string;
    fetched_at?: number;
    /** BM25 词频（{ term: tf }），用于运行时 BM25 计算 */
    termFreq?: Record<string, number>;
  };
}

// ★ M1：前端展示的来源条目（SSE event: sources 载荷 / 会话历史中的结构化来源）
export interface SourceItem {
  title: string;
  url: string;
  type: "internal" | "external";
  summary?: string;
  score: number;
}

// 聊天请求体
export interface ChatRequest {
  message: string;
  history?: ChatMessage[];
  stream?: boolean;
  /** ★ M1：会话 ID（多轮会话持久化）；前端可选，缺省回退 "anonymous" */
  sessionId?: string;
}

export interface ChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
  /** 前端回传的结构化来源（AiChat.vue SSE event: sources 存入） */
  sources?: SourceItem[];
}

// 聊天响应体（非流式）
export interface ChatResponse {
  answer: string;
  sources: SourceItem[];
}

// ★ M1：意图分类结果
export type IntentType = "chitchat" | "followup" | "retrieve";

// ★ M1：会话持久化消息（KV sess:* 存储结构）
export interface StoredMessage {
  role: "user" | "assistant";
  content: string;
  sources?: SourceItem[];
}

// Worker 环境变量绑定
export interface Env {
  AI: Ai;
  VECTORIZE: VectorizeIndex;
  LLM_MODEL: string;
  WORKERS_AI_EMBEDDING: string;
  ALLOWED_ORIGIN: string;
  /** 站点名称（用于 prompt / 寒暄回复） */
  SITE_NAME?: string;
  /** 站点 URL（用于 prompt） */
  SITE_URL?: string;
  /** 站点简介（注入 system prompt） */
  SITE_INTRO?: string;
  /** 自定义寒暄快路径回复（可选） */
  CHITCHAT_REPLY?: string;
  TOP_K: string;
  /** 外部推荐链接检索条数，默认 3 */
  EXTERNAL_TOP_K?: string;
  MIN_SCORE?: string;
  MAX_HISTORY: string;
  /** 每日全局 LLM 调用预算上限，默认 500 */
  DAILY_BUDGET_LIMIT?: string;
  /** LLM 请求超时毫秒数，默认 60000 */
  LLM_TIMEOUT_MS?: string;
  /** 设为 "true" 时在日志中打印完整回答文本（默认不打印，避免泄露用户内容） */
  DEBUG_LOG?: string;
  /** 调用 LLM 时使用的 User-Agent（OpenCode Go 要求非通用 SDK UA） */
  LLM_USER_AGENT?: string;
  /** 未传会话 ID 时 x-opencode-session 的兜底值 */
  OPENCODE_SESSION_ID?: string;
  /** Agentic：传 "true" 时启用 agent loop（工具调用多步推理）；默认 off 走原 RAG 分支 */
  AGENTIC_MODE?: string;
  /** Agentic：agent loop 最大工具循环步数，默认 3 */
  MAX_AGENT_STEPS?: string;
  /** 传 "true" 时禁用模型推理思考；透传给 LLM 的 `thinking: { type: "disabled" }` */
  DISABLE_THINKING?: string;
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  AI_GATEWAY_ID?: string;
  /** Cloudflare Rate Limiting 绑定（多实例安全）；未配置时回退 in-memory */
  RATE_LIMITER?: RateLimit;
  /**
   * KV namespace：复用现有 DAILY_BUDGET（M1 不新增 binding），两套 key 前缀互不干扰：
   * - `budget:*`：每日预算计数器（lib/budget.ts）
   * - `sess:*`：多轮会话持久化（lib/session.ts：history / readUrls）
   */
  DAILY_BUDGET?: KVNamespace;
}

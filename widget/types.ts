/**
 * AI 助手前端组件类型定义
 */

export interface AiChatSource {
  title: string;
  url: string;
  type: "internal" | "external";
  summary?: string;
  score: number;
}

export interface AiChatToolCall {
  name: string;
  args: unknown;
  result?: string;
}

export interface AiChatMessage {
  role: "user" | "assistant" | "system";
  content: string;
  sources?: AiChatSource[];
  recommendedLinks?: AiChatSource[];
  toolCalls?: AiChatToolCall[];
  _copied?: boolean;
}

export interface AiAssistantConfig {
  /** Worker 地址，例如 https://ai-docs-assistant.example.workers.dev */
  endpoint: string;
  /** 是否显示入口（默认 true） */
  enabled?: boolean;
  /** 面板标题（默认 "AI 助手"） */
  title?: string;
  /** 空状态欢迎语 */
  welcome?: string;
  /** 推荐问题列表 */
  suggestions?: string[];
  /** 推荐问题引导文案（默认 "你可以问："） */
  suggestionsHint?: string;
  /** 站内来源区块标题（默认 "参考资料"） */
  sourcesTitle?: string;
  /** 外部推荐链接区块标题（默认 "深入阅读"） */
  recommendedTitle?: string;
  /** 输入框 placeholder */
  placeholder?: string;
  /** localStorage 历史记录 key（默认 "ai-docs-assistant-history"） */
  storageKey?: string;
  /** 首页是否隐藏（默认 true） */
  hideOnHome?: boolean;
  /** 前端保留的最大消息条数（默认 20） */
  maxHistory?: number;
  /** 请求超时毫秒数（默认 45000） */
  timeoutMs?: number;
  /** 工具调用显示名称映射，如 { search_docs: "站内检索" } */
  toolNames?: Record<string, string>;
}

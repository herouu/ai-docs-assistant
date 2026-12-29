<template>
  <Teleport to="body">
    <div v-if="visible" class="ai-chat" :class="{ 'ai-chat--open': isOpen }">
      <template v-if="!shouldHideOnHome">
        <!-- 浮动按钮 -->
        <button
          v-if="!isOpen"
          class="ai-chat__trigger"
          :aria-label="`打开${title}`"
          @click="open"
        >
          <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
            <path d="M11 2 L13 8.2 L19 10 L13 11.8 L11 18 L9 11.8 L3 10 L9 8.2 Z"/>
            <path d="M18 14 L18.7 16.2 L21 17 L18.7 17.8 L18 20 L17.3 17.8 L15 17 L17.3 16.2 Z" opacity="0.7"/>
          </svg>
        </button>

        <!-- 对话面板 -->
        <div v-else class="ai-chat__panel" role="dialog" :aria-label="title">
          <header class="ai-chat__header">
            <span class="ai-chat__title">{{ title }}</span>
            <div class="ai-chat__actions">
              <button
                class="ai-chat__icon-btn"
                aria-label="清空对话"
                title="清空对话"
                @click="clearHistory"
              >
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6h14Z"/>
                </svg>
              </button>
              <button
                class="ai-chat__icon-btn"
                aria-label="关闭"
                title="关闭"
                @click="close"
              >
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                  <path d="M18 6 6 18M6 6l12 12"/>
                </svg>
              </button>
            </div>
          </header>

          <div ref="messageList" class="ai-chat__messages">
            <div v-if="messages.length === 0" class="ai-chat__empty">
              <p>{{ welcome }}</p>
              <template v-if="suggestions.length">
                <p>{{ suggestionsHint }}</p>
                <ul>
                  <li v-for="q in suggestions" :key="q">
                    <button class="ai-chat__suggestion" @click="send(q)">{{ q }}</button>
                  </li>
                </ul>
              </template>
            </div>

            <div
              v-for="(msg, idx) in messages"
              :key="idx"
              class="ai-chat__msg"
              :class="`ai-chat__msg--${msg.role}`"
            >
              <div class="ai-chat__msg-bubble">
                <!-- 工具调用进度 -->
                <div v-if="msg.toolCalls?.length" class="ai-chat__tools">
                  <div v-for="(tool, tIdx) in msg.toolCalls" :key="tIdx" class="ai-chat__tool">
                    <span class="ai-chat__tool-icon">
                      <svg class="ai-chat__tool-svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                        <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>
                      </svg>
                    </span>
                    <span class="ai-chat__tool-name">{{ formatToolName(tool.name) }}</span>
                    <span v-if="tool.result" class="ai-chat__tool-result">{{ tool.result }}</span>
                    <span v-else class="ai-chat__tool-loading">调用中…</span>
                  </div>
                </div>

                <div v-if="msg.role === 'assistant'" class="ai-chat__msg-content" v-html="renderMarkdown(msg.content)"></div>
                <div v-else class="ai-chat__msg-content">{{ msg.content }}</div>

                <!-- 站内 / 外站来源 -->
                <div v-if="msg.sources?.length" class="ai-chat__sources">
                  <div class="ai-chat__sources-title">{{ sourcesTitle }}</div>
                  <ul>
                    <li v-for="src in msg.sources" :key="src.url">
                      <a :href="src.url" target="_blank" rel="noopener noreferrer">
                        <span
                          class="ai-chat__source-tag"
                          :class="`ai-chat__source-tag--${src.type}`"
                        >{{ src.type === "external" ? "参考外站" : "站内" }}</span>
                        <span class="ai-chat__source-main">
                          <span>{{ src.title }}</span>
                          <span v-if="src.summary" class="ai-chat__source-summary">{{ src.summary }}</span>
                        </span>
                      </a>
                    </li>
                  </ul>
                </div>

                <!-- 推荐链接区块：外部检索结果，不送 LLM，直接展示给用户 -->
                <div v-if="msg.recommendedLinks?.length" class="ai-chat__recommended">
                  <div class="ai-chat__recommended-title">🔗 {{ recommendedTitle }}</div>
                  <ul class="ai-chat__recommended-list">
                    <li v-for="link in msg.recommendedLinks" :key="link.url">
                      <a :href="link.url" target="_blank" rel="noopener noreferrer">{{ link.title }}</a>
                      <span class="ai-chat__recommended-score">{{ (link.score * 100).toFixed(0) }}%</span>
                    </li>
                  </ul>
                </div>

                <button
                  v-if="msg.role === 'assistant' && msg.content"
                  class="ai-chat__copy"
                  @click="copy(msg.content, idx)"
                >
                  {{ msg._copied ? '已复制' : '复制' }}
                </button>
              </div>
            </div>

            <div v-if="loading" class="ai-chat__msg ai-chat__msg--assistant">
              <div class="ai-chat__msg-bubble">
                <div class="ai-chat__typing">
                  <span></span><span></span><span></span>
                </div>
              </div>
            </div>

            <div v-if="error" class="ai-chat__error">{{ error }}</div>
          </div>

          <footer class="ai-chat__footer">
            <textarea
              v-model="input"
              class="ai-chat__input"
              :placeholder="placeholder"
              rows="2"
              @keydown.enter.exact.prevent="handleSend"
              @keydown.shift.enter.exact.stop
            ></textarea>
            <button
              class="ai-chat__send"
              :disabled="!canSend"
              @click="handleSend"
            >
              <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor">
                <path d="M3 11.5 21 3l-8.5 18-2.5-7.5L3 11.5Z"/>
              </svg>
            </button>
          </footer>
        </div>
      </template>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { ref, computed, nextTick, onMounted } from "vue";
import { useRoute } from "vitepress";
import MarkdownIt from "markdown-it";
import type {
  AiAssistantConfig,
  AiChatMessage,
  AiChatSource,
} from "./types";

const props = withDefaults(defineProps<AiAssistantConfig>(), {
  enabled: true,
  title: "AI 助手",
  welcome: "👋 你好！我是本站的 AI 助手。",
  suggestions: () => [],
  suggestionsHint: "你可以问：",
  sourcesTitle: "参考资料",
  recommendedTitle: "深入阅读",
  placeholder: "问我任何问题...（Shift+Enter 换行）",
  storageKey: "ai-docs-assistant-history",
  hideOnHome: true,
  maxHistory: 20,
  timeoutMs: 45000,
  toolNames: () => ({}),
});

const visible = ref(false);
const isOpen = ref(false);
const input = ref("");
const loading = ref(false);
const error = ref<string | null>(null);
const messageList = ref<HTMLDivElement | null>(null);
const messages = ref<AiChatMessage[]>([]);
const sessionId = ref("");

// 首页不显示 AI 浮动按钮（避免与首页 Hero/Banner 视觉冲突）
const route = useRoute();
const isHome = computed(() => {
  const p = route.path;
  return p === "/" || p === "" || p === "/index.html";
});
const shouldHideOnHome = computed(() => props.hideOnHome && isHome.value);

const canSend = computed(() => input.value.trim().length > 0 && !loading.value);
const md = new MarkdownIt({ html: false, breaks: true, linkify: true });
// 安全加固：禁用 Markdown 图片，避免回答中外部图片触发追踪/泄露访客 IP
md.disable("image");
// 外链统一新窗口打开并加 noopener
const defaultLinkOpen = md.renderer.rules.link_open;
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  const token = tokens[idx];
  token.attrSet("target", "_blank");
  token.attrSet("rel", "noopener noreferrer");
  return defaultLinkOpen
    ? defaultLinkOpen(tokens, idx, options, env, self)
    : self.renderToken(tokens, idx, options);
};

// ── 生命周期 ──────────────────────────────────────
onMounted(() => {
  if (!props.enabled) return;
  visible.value = true;
  try {
    const raw = localStorage.getItem(props.storageKey);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        messages.value = parsed
          .filter((m): m is AiChatMessage => {
            if (!m || typeof m !== "object") return false;
            const item = m as Partial<AiChatMessage>;
            return (
              (item.role === "user" || item.role === "assistant") &&
              typeof item.content === "string"
            );
          })
          .slice(-props.maxHistory);
      }
    }
  } catch {
    /* ignore */
  }
  sessionId.value = initSessionId();
});

// ── 会话 ID ───────────────────────────────────────
function makeSessionId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
  } catch {
    /* ignore */
  }
  return `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function initSessionId(reset = false): string {
  const key = `${props.storageKey}:session`;
  if (!reset) {
    try {
      const saved = sessionStorage.getItem(key);
      if (saved) return saved;
    } catch {
      /* ignore */
    }
  }
  const id = makeSessionId();
  try {
    sessionStorage.setItem(key, id);
  } catch {
    /* ignore */
  }
  return id;
}

// ── 工具方法 ──────────────────────────────────────
function renderMarkdown(text: string) {
  return md.render(text || "");
}

function formatToolName(name: string): string {
  const defaults: Record<string, string> = {
    search_docs: "站内检索",
    search_external: "外部推荐",
    read_article: "阅读全文",
  };
  return props.toolNames[name] || defaults[name] || name;
}

function persist() {
  try {
    localStorage.setItem(
      props.storageKey,
      JSON.stringify(messages.value.slice(-props.maxHistory))
    );
  } catch {
    /* ignore */
  }
}

function scrollToBottom() {
  nextTick(() => {
    if (messageList.value) {
      messageList.value.scrollTop = messageList.value.scrollHeight;
    }
  });
}

async function copy(text: string, index: number) {
  try {
    await navigator.clipboard.writeText(text);
    const msg = messages.value[index];
    if (msg) {
      msg._copied = true;
      setTimeout(() => {
        msg._copied = false;
      }, 1500);
    }
  } catch {
    /* ignore */
  }
}

// ── 打开/关闭 ────────────────────────────────────
function open() {
  isOpen.value = true;
}
function close() {
  isOpen.value = false;
}
function clearHistory() {
  messages.value = [];
  persist();
  sessionId.value = initSessionId(true);
}

// ── 发送 ──────────────────────────────────────────
async function send(text: string) {
  const message = (text ?? input.value).trim();
  if (!message || loading.value) return;

  input.value = "";
  error.value = null;

  const userMsg: AiChatMessage = { role: "user", content: message };
  messages.value.push(userMsg);
  scrollToBottom();
  persist();

  loading.value = true;

  // 准备 assistant 占位（从响应式数组中取回代理，SSE 增量更新才能触发渲染）
  messages.value.push({ role: "assistant", content: "" });
  const assistantMsg = messages.value[messages.value.length - 1];

  const ac = new AbortController();
  let timer = setTimeout(() => ac.abort(), props.timeoutMs);
  const resetTimer = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ac.abort(), props.timeoutMs);
  };

  try {
    const history = messages.value
      .slice(0, -2) // 排除刚加的 user 和 assistant
      .filter((m) => m.role === "user" || m.role === "assistant")
      .slice(-props.maxHistory);

    const resp = await fetch(`${props.endpoint.replace(/\/+$/, "")}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message,
        history,
        stream: true,
        sessionId: sessionId.value || initSessionId(),
      }),
      signal: ac.signal,
    });

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status}`);
    }

    const reader = resp.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      resetTimer(); // 流式期间空闲超时：每收到数据重置计时器
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // 解析 SSE
      const events = buffer.split("\n\n");
      buffer = events.pop() || "";

      for (const evt of events) {
        const lines = evt.split("\n");
        let eventName = "message";
        let dataStr = "";
        for (const line of lines) {
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataStr += line.slice(5).trim();
        }
        if (!dataStr) continue;

        try {
          const data = JSON.parse(dataStr);
          if (eventName === "sources") {
            assistantMsg.sources = data as AiChatSource[];
          } else if (eventName === "recommendedLinks") {
            assistantMsg.recommendedLinks = data as AiChatSource[];
          } else if (eventName === "delta") {
            assistantMsg.content += String(data);
            scrollToBottom();
          } else if (eventName === "end") {
            // 完成
          } else if (eventName === "error") {
            error.value = String(data);
          } else if (eventName === "tool_call") {
            assistantMsg.toolCalls = assistantMsg.toolCalls || [];
            assistantMsg.toolCalls.push({ name: data.name, args: data.arguments, result: "" });
          } else if (eventName === "tool_result") {
            const last = assistantMsg.toolCalls?.[assistantMsg.toolCalls.length - 1];
            if (last) last.result = String(data.summary ?? "");
          }
        } catch {
          /* ignore parse error */
        }
      }
    }
  } catch (e: any) {
    if (e?.name === "AbortError") {
      error.value = `响应超时（${Math.round(props.timeoutMs / 1000)} 秒无返回），请稍后重试`;
    } else {
      error.value = `请求失败：${e?.message || e}`;
      assistantMsg.content = "（回答失败，请稍后重试）";
    }
  } finally {
    clearTimeout(timer);
    loading.value = false;
    persist();
    scrollToBottom();
  }
}

function handleSend() {
  send(input.value);
}
</script>

<style lang="scss" scoped>
@use "./ai-chat.scss";
</style>

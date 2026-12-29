# AI Docs Assistant

面向文档站 / 博客的 RAG AI 助手：**Cloudflare Worker + Vectorize + VitePress/Vue 聊天组件**，纯原生 TypeScript 实现，无 LangChain / LlamaIndex 等重型框架依赖。

把 markdown 文档与精选外链 embedding 后存入 Cloudflare Vectorize，访客提问时通过 Hybrid 检索 + 重排 + 多轮会话生成回答，并附带站内/外站来源与推荐链接。

## 特性

- **离线索引管线**：扫描文档站 markdown（及带 `🤖` / `{.ai-ref}` 标记的外链）→ 可选 LLM 摘要（带缓存）→ 分块 → Workers AI embedding → Vectorize upsert；自动预计算 BM25 词频并做 metadata 字节预算收缩。
- **在线 RAG 服务**：意图分类（`chitchat` / `followup` / `retrieve`）→ 多轮查询改写 → 向量检索 + BM25 稀疏检索 RRF 融合 → 阈值过滤 + 已推荐 URL 降权 → LLM Rerank → 流式回答。
- **Agentic RAG（可选）**：`AGENTIC_MODE=true` 开启 ReAct 工具循环（`search_docs` / `search_external` / `read_article`）。
- **会话与成本控制**：KV 多轮历史、已推荐 URL 记录、每日全局预算、IP 限流、CORS Origin 白名单。
- **可嵌入聊天组件**：VitePress / Vue 3 浮动面板，SSE 流式输出、Markdown 渲染、来源与推荐链接、工具调用进度、多会话 ID、本地历史。
- **评估工具**：Recall@K / MRR / NDCG 检索指标 + LLM 生成质量评分（Grounding / Relevance / 关键词命中 / 幻觉率）。

## 架构

```
构建时：
  文档 markdown / 标记外链
    → LLM 摘要（带缓存）
    → chunk（约 500 token / overlap 100，预计算 BM25 termFreq）
    → Workers AI embedding（@cf/baai/bge-m3，1024 维）
    → Cloudflare Vectorize

运行时：
  浏览器 → POST /api/chat（Worker）
    → 意图分类 → 查询改写
    → 向量检索 + BM25 → RRF 融合 → 阈值过滤 / 已读降权
    → LLM Rerank（可选）→ 注入 system prompt
    → 流式回答（SSE：sources / recommendedLinks / delta / tool_call / tool_result / error / end）
```

## 目录结构

```
ai-docs-assistant/
├─ scripts/                 # 索引构建 + 评估脚本（Node / tsx）
│  ├─ build-embeddings.ts   # 主入口：--reset / --dry-run / --internal / --external
│  ├─ lib/                  # markdown 扫描、抓取、正文提取、chunk、LLM 摘要、Vectorize
│  └─ eval/                 # 检索/生成质量评估
├─ worker/                  # Cloudflare Worker 后端
│  ├─ src/
│  │  ├─ index.ts           # /api/chat、/api/health
│  │  ├─ types.ts
│  │  └─ lib/               # retrieval / llm / rewrite / agent / session / budget / cors / site
│  ├─ scripts/              # 诊断脚本（test-llm / test-toolcalls / test-agent）
│  ├─ wrangler.toml
│  └─ README.md             # Worker 部署、API、配置详解
├─ widget/                  # VitePress / Vue 3 前端组件
│  ├─ AiChat.vue
│  ├─ ai-chat.scss
│  ├─ types.ts
│  └─ README.md
├─ examples/vitepress/      # VitePress / Teek 接入示例
├─ docs/ARCHITECTURE.md     # 检索/生成管线与实现细节
├─ .env.example
└─ LICENSE (MIT)
```

## 快速开始

要求：Node ≥20.19（索引/评估脚本）、Node ≥22.19（Worker 部署使用 wrangler 4，支持 `[[ratelimits]]`）、pnpm 9+、Cloudflare 账号（Workers / Vectorize / Workers AI / KV）。

### 1. 安装依赖

```sh
pnpm install
pnpm --dir worker install
```

### 2. 创建 Cloudflare 资源

```sh
# 向量索引（维度需与 embedding 模型匹配；bge-m3 为 1024）
pnpm --dir worker exec wrangler vectorize create ai-docs-index --dimensions=1024 --metric=cosine

# KV：会话历史 + 每日预算计数
pnpm --dir worker exec wrangler kv namespace create DAILY_BUDGET
```

把 KV 返回的 `id` 填入 `worker/wrangler.toml`，并按需修改 `SITE_NAME` / `SITE_URL` / `SITE_INTRO` / `ALLOWED_ORIGIN` / `index_name` 等配置。

### 3. 配置并部署 Worker

```sh
cd worker
pnpm exec wrangler login
pnpm exec wrangler secret put OPENAI_API_KEY   # 任意 OpenAI 兼容端点的 API key
pnpm deploy
```

部署后得到 Worker URL（如 `https://ai-docs-assistant.<你的子域>.workers.dev`），详见 [`worker/README.md`](./worker/README.md)。

### 4. 构建向量索引

必需环境变量：`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN`（权限：`Vectorize:Edit` + `Workers AI:Read`）、`OPENAI_API_KEY`（生成摘要；不配则使用本地截断摘要）。

```sh
export CLOUDFLARE_ACCOUNT_ID=xxx
export CLOUDFLARE_API_TOKEN=xxx
export OPENAI_API_KEY=sk-xxx
# 可选：OPENAI_BASE_URL / LLM_MODEL / VECTORIZE_INDEX / EMBEDDING_MODEL

pnpm embeddings:dry      # 先看会扫描哪些文档/外链
pnpm embeddings:reset    # 清空并全量重建（首次接入）
pnpm embeddings:internal # 只入库文档
pnpm embeddings:external # 只重新抓取标记外链
```

默认扫描 `docs/**/*.md`，可用 `DOCS_DIR` / `DOCS_IGNORE` / `EXTERNAL_LINK_GLOBS` 调整，见 `.env.example`。

### 5. 接入前端组件

`widget/AiChat.vue` 依赖 `vue`（3.5+）、`vitepress`、`markdown-it`（宿主项目提供即可）。

最简接入（VitePress 自定义 Layout 中）：

```vue
<script setup lang="ts">
import AiChat from "./path/to/widget/AiChat.vue";
</script>

<template>
  <Layout>
    <template #layout-bottom>
      <AiChat
        endpoint="https://ai-docs-assistant.<你的子域>.workers.dev"
        title="文档 AI 助手"
        storage-key="my-docs-ai-history"
        :suggestions="['如何快速开始？', '有哪些部署方式？']"
      />
    </template>
  </Layout>
</template>
```

Teek 主题或其他 Slot 的完整示例见 [`examples/vitepress`](./examples/vitepress) 与 [`widget/README.md`](./widget/README.md)。

## 配置速查

### 构建时环境变量（`scripts/`）

| 变量 | 默认值 | 说明 |
|---|---|---|
| `CLOUDFLARE_ACCOUNT_ID` | — | 必需，Cloudflare 账号 ID |
| `CLOUDFLARE_API_TOKEN` | — | 必需，Vectorize:Edit + Workers AI:Read |
| `OPENAI_API_KEY` | — | 生成摘要 / 评估用；不配则摘要回退本地截断 |
| `OPENAI_BASE_URL` | `https://opencode.ai/inference/go/openai` | OpenAI 兼容 base，**不要带 `/v1`**（代码自动拼 `/v1/chat/completions`） |
| `LLM_MODEL` | `deepseek-v4.1-flash` | 摘要/评估模型（OpenCode Go 模型 ID 以其 `/v1/models` 为准） |
| `VECTORIZE_INDEX` | `ai-docs-index` | 与 `wrangler.toml` 的 `index_name` 一致 |
| `EMBEDDING_MODEL` | `@cf/baai/bge-m3` | 维度需与 Vectorize index 一致（1024） |
| `DOCS_DIR` | `docs` | 文档根目录 |
| `DOCS_IGNORE` | `.vitepress,@pages,node_modules` | 忽略的子目录（逗号分隔） |
| `EXTERNAL_LINK_GLOBS` | `docs/.vitepress/data/**/*.md` | 额外扫描标记外链的 glob |
| `SITE_NAME` / `SITE_URL` | `文档站` / 空 | 评估 prompt 与抓取 UA |
| `CRAWLER_USER_AGENT` | 自动生成 | 抓取外站时的 UA |

### Worker 环境变量（`worker/wrangler.toml` + secrets）

| 名称 | 类型 | 说明 |
|---|---|---|
| `VECTORIZE` | binding | Vectorize 索引，`index_name` 与构建脚本一致 |
| `AI` | binding | Workers AI（embedding） |
| `DAILY_BUDGET` | KV binding | 会话历史 `sess:*` + 每日预算 `budget:*` |
| `RATE_LIMITER` | 可选 binding | Cloudflare Rate Limiting，未配置时回退内存限流 |
| `OPENAI_API_KEY` | secret | LLM API key |
| `OPENAI_BASE_URL` | var | OpenAI 兼容端点，不要带 `/v1` |
| `LLM_MODEL` | var | 模型 ID |
| `WORKERS_AI_EMBEDDING` | var | 默认 `@cf/baai/bge-m3` |
| `SITE_NAME` / `SITE_URL` / `SITE_INTRO` | var | 站点信息，用于 prompt / 寒暄回复 |
| `CHITCHAT_REPLY` | var | 可选，自定义寒暄快路径回复 |
| `ALLOWED_ORIGIN` | var | 允许的前端 Origin，多个用逗号分隔；`*` 显式放行全部；未配置时默认拒绝；仅本地 `wrangler dev` 运行时额外放行 localhost / 局域网 Origin |
| `TOP_K` | var | 站内检索返回条数，默认 `8`（最大 20） |
| `EXTERNAL_TOP_K` | var | 外部推荐链接检索条数，默认 `3`（最大 10） |
| `MIN_SCORE` | var | 向量分数阈值，默认 `0.55` |
| `MAX_HISTORY` | var | 对话历史最大轮次，默认 `10` |
| `DAILY_BUDGET_LIMIT` | var | 每日全局 LLM 调用预算上限，默认 `500` |
| `LLM_TIMEOUT_MS` | var | 单次 LLM 请求超时（毫秒），默认 `60000` |
| `DISABLE_THINKING` | var | `true` 时透传 `thinking: { type: "disabled" }` |
| `AGENTIC_MODE` | var | `true` 开启 Agentic RAG 工具循环 |
| `MAX_AGENT_STEPS` | var | Agent 最大步数，默认 `3` |
| `DEBUG_LOG` | var | `true` 时在日志中输出完整回答文本（默认关闭） |
| `LLM_USER_AGENT` | var | 调用 LLM 的 User-Agent，默认 `ai-docs-assistant/0.1`（OpenCode Go 要求客户端标识） |
| `OPENCODE_SESSION_ID` | var | `x-opencode-session` 兜底值；正常聊天自动透传前端 `sessionId` |
| `AI_GATEWAY_ID` | secret/var | 可选，走 Cloudflare AI Gateway |

完整部署步骤与故障排查见 [`worker/README.md`](./worker/README.md)。

## API 与 SSE 事件

`POST /api/chat`

```json
{
  "message": "Docker 容器怎么调试？",
  "history": [{ "role": "user", "content": "..." }],
  "stream": true,
  "sessionId": "可选-会话ID"
}
```

流式响应（`text/event-stream`）：

| 事件 | data | 说明 |
|---|---|---|
| `sources` | `SourceItem[]` | 站内命中来源（`title/url/type/summary/score`） |
| `recommendedLinks` | `SourceItem[]` | 外部推荐链接（不送 LLM） |
| `tool_call` | `{ name, arguments }` | Agent 模式工具调用开始 |
| `tool_result` | `{ name, summary }` | Agent 模式工具调用结果 |
| `delta` | `string` | 回答文本增量 |
| `error` | `string` | 错误信息 |
| `end` | `{}` | 流结束 |

非流式（`stream: false`）返回 `{ answer, sources, recommendedLinks }`。健康检查：`GET /api/health` → `{ ok: true, ts }`。

## 标记外链作为知识源

在任意被扫描的 markdown 中给外链加 `🤖` 或 `{.ai-ref}`：

```markdown
[DeepSeek 官方文档](https://api-docs.deepseek.com/) 🤖
[Kubernetes 排错指南](https://kubernetes.io/docs/tasks/debug/){.ai-ref}
```

`pnpm embeddings:external` 会抓取正文（jsdom + Readability + turndown，带本地缓存与限速），生成向量并以 `source_type: "external"` 入库，运行时作为推荐链接展示，不进入 LLM 正文上下文。

## 评估

编辑 `scripts/eval/cases.ts` 填入你自己的问答对（`expectedUrls` / `keyTerms`）：

```sh
pnpm typecheck
pnpm eval:retrieval   # 仅检索指标：Recall@K / MRR / NDCG
pnpm eval             # 检索 + LLM 生成评分（Grounding / Relevance / 幻觉率）
```

报告保存到 `.cache/eval/eval-{timestamp}.json`。

## 部署到 Cloudflare Pages（宿主文档站）

宿主站点在 Cloudflare Pages 构建时，可把索引构建串进构建命令：

```sh
pnpm install --frozen-lockfile && pnpm build:full
```

其中 `build:full = 构建站点 && tsx scripts/build-embeddings.ts`（增量模式）。在 Pages 环境变量中配置 `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN`、`OPENAI_API_KEY`。如需全量重建，手动运行 `pnpm embeddings:reset`。

## 安全与成本

- API key 只放 Worker Secrets，浏览器拿不到。
- Origin 白名单默认 fail-closed（支持多个 Origin）；仅 `wrangler dev` 本地运行时额外放行 localhost/局域网 Origin。
- 内置内存/IP 限流（30 req/min）与每日预算（KV，默认 500 次/天，可用 `DAILY_BUDGET_LIMIT` 覆盖）；公网部署建议再配置 Cloudflare Rate Limiting binding 或 WAF。
- 用户输入限长 2000 字符；历史消息与 `sources` 结构校验；SSE/HTTP 错误不向客户端泄露堆栈。
- 索引抓取器限制 http/https、拦截内网/保留 IP 与私有 DNS 解析结果、重定向逐跳校验、5MB 响应上限与 15s 超时（`FETCH_TIMEOUT_MS`）。
- 前端 Markdown 渲染禁用原始 HTML 与图片，外链加 `target="_blank" rel="noopener noreferrer"`。
- Cloudflare Workers / Vectorize / Workers AI 有免费额度；LLM 调用按 token 计费，请按需调整模型与预算。

## 已知取舍

- Vectorize 只存储 chunk 文本与元数据；`read_article` 通过 query + URL 过滤聚合全文，语料很大时可改用 Vectorize metadata filter。
- KV 的预算计数与会话追加是非原子读改写（软上限），个人/小型文档站足够。
- 切换 embedding 模型必须重建 Vectorize index（维度变化时不兼容）并全量 `embeddings:reset`。
- 外部抓取缓存存在本地 `.cache/`，CI 跨机器构建会重新抓取；摘要缓存同理。

更多实现细节见 [`docs/ARCHITECTURE.md`](./docs/ARCHITECTURE.md) 与 [`worker/README.md`](./worker/README.md)。

## License

[MIT](./LICENSE)

# 架构与实现细节

## 总体流程

```
构建时：
markdown / 外链 → LLM 摘要（缓存）→ chunk（预计算 BM25 termFreq）→ Workers AI embedding → Vectorize

运行时：
用户提问 → 意图分类 → 查询改写 → 向量检索 + BM25 稀疏检索 → RRF 融合
→ 阈值过滤 + 已读降权 → LLM Rerank → 注入 prompt → 流式回答
```

## RAG 能力分层

当前实现覆盖 Advanced RAG 的主要能力，并具备 Modular RAG 的 Routing / Search / Fusion / Rerank 雏形，以及可选的 Agentic 工具循环：

- **意图分类路由**：`classifyIntent` 三分支（`chitchat` / `followup` / `retrieve`）；`chitchat` 走快路径不调 LLM。
- **多轮查询改写**：`rewriteQuery` 结合最近对话把指代问题改写为自包含问题。
- **混合检索**：向量 topK×4 初筛 + 基于 chunk metadata `termFreq` 的 BM25 打分，RRF 融合（`VEC_WEIGHT=0.6` / `BM25_WEIGHT=0.4` / `RRF_K=60`）。
- **阈值过滤**：向量分达 `MIN_SCORE` 或 BM25 命中（`BM25_MIN_SCORE`）的候选进入 RRF 融合与 rerank，再进入 prompt。
- **已推荐 URL 降权**：会话 KV 记录已推荐 URL，向量分与 RRF 前后各降权一次。
- **LLM Rerank**：对融合后 topK 候选调 LLM 二次排序，失败降级为 hybrid 顺序。
- **多轮会话持久化**：KV 保存最近 `SESSION_MAX_ROUNDS=10` 轮历史与已推荐 URL（最多 100 个）。
- **外部知识源**：外链以 `source_type: "external"` 单独入库；检索结果作为推荐链接返回，不送 LLM 正文。
- **Agentic RAG（可选）**：`AGENTIC_MODE=true` 时走 `agent.ts` 的 ReAct 循环，工具 `search_docs` / `search_external` / `read_article`，连续空检索早停，步数耗尽强制综合。

## 索引端（`scripts/`）

| 文件 | 职责 |
|---|---|
| `build-embeddings.ts` | 主入口；支持 `--reset / --dry-run / --internal / --external`；写摘要到 `.cache/embed-summary.json` |
| `lib/markdown.ts` | 按 `DOCS_DIR` 扫描 markdown，提取标题/frontmatter；正则提取 `🤖` / `{.ai-ref}` 外链 |
| `lib/fetch.ts` | 礼貌抓取：可配置 UA、500ms 间隔、指数退避、`If-Modified-Since` |
| `lib/extract.ts` | jsdom + `@mozilla/readability` + turndown 提取正文 |
| `lib/chunk.ts` | 段落切分 → 合并到约 500 token（4 字符/token）→ 100 overlap → 最小 50；超长按句切分；`computeTermFreq` |
| `lib/llm.ts` | 构建时 LLM 摘要（80~120 字中文摘要），缓存 `.cache/summaries.json`，失败回退本地截断 |
| `lib/vectorize.ts` | Workers AI embedding（每批 20 段）+ Vectorize REST upsert（每批 50）；`hashId` 为 sha256 截 32 位；metadata 超 9216 字节时自动收缩 |
| `lib/cache.ts` | 外站抓取缓存 `.cache/external-docs/{urlHash}.json` |
| `lib/types.ts` | `VectorRecord` / `VectorMetadata` / `ExternalDoc` / `EmbedSummary` 等共享类型 |

### Vector metadata

```ts
{
  source_type: "internal" | "external",
  url, title, summary?,
  text,                  // chunk 正文
  chunk_index,
  file_path?,            // internal 文档相对路径
  fetched_at?,           // external 抓取时间
  termFreq?,             // { term: tf }，运行时 BM25 使用
}
```

Vectorize 单条 metadata compact JSON 上限 10240 字节；`vectorize.ts` 按 9216 字节预算依次截断 `text`、`summary`、裁剪 `termFreq`（top-N 降级），确保单条超限不会导致整批 upsert 失败。

## 检索端（`worker/src/`）

| 文件 | 职责 |
|---|---|
| `index.ts` | 路由 `/api/chat`、`/api/health`；多轮 RAG 总编排；SSE 响应与 60s 流空闲 watchdog；预算与历史写回 |
| `types.ts` | `Env` / `RetrievalMatch` / `SourceItem` / `IntentType` / `StoredMessage` |
| `lib/retrieval.ts` | 混合检索（向量 + BM25 + RRF）→ 阈值过滤 → URL 降权 → LLM Rerank → `toSources`；`readArticleByUrl` 按 URL 聚合 chunk |
| `lib/rewrite.ts` | 意图分类 + 查询改写（OpenAI 兼容非流式调用，失败降级安全默认） |
| `lib/llm.ts` | `buildSystemPrompt` / `buildAgentSystemPrompt`、流式/非流式 LLM 调用、`callLLMWithTools`、`embedQuery` |
| `lib/agent.ts` | Agentic RAG：`TOOLS` 定义、ReAct 循环、`dispatchToolCall`，SSE `tool_call` / `tool_result` |
| `lib/session.ts` | KV 会话：`sess:<sid>:history`、`sess:<sid>:readUrls` |
| `lib/budget.ts` | KV 每日预算计数器 `budget:YYYY-MM-DD` |
| `lib/cors.ts` | CORS（支持逗号分隔多 Origin + dev localhost 白名单）+ IP 限流（binding 优先，内存兜底） |
| `lib/site.ts` | 站点信息 `SITE_NAME` / `SITE_URL` / `SITE_INTRO` / 寒暄回复 |

## SSE 事件契约

```
event: sources          -> SourceItem[]
event: recommendedLinks -> SourceItem[]
event: tool_call        -> { name, arguments }
event: tool_result      -> { name, summary }
event: delta            -> string
event: error            -> string
event: end              -> {}
```

前端 `AiChat.vue` 按上述事件增量渲染；非流式请求返回 `{ answer, sources, recommendedLinks }`。

## 配置项

索引端通过环境变量配置（见根目录 `.env.example`）：
`DOCS_DIR`、`DOCS_IGNORE`、`EXTERNAL_LINK_GLOBS`、`VECTORIZE_INDEX`、`EMBEDDING_MODEL`、`SITE_NAME`、`SITE_URL`、`CRAWLER_USER_AGENT` 等。

Worker 端通过 `wrangler.toml [vars]` 与 Secrets 配置（见 `worker/README.md`）：
`SITE_NAME`、`SITE_URL`、`SITE_INTRO`、`ALLOWED_ORIGIN`、`TOP_K`、`MIN_SCORE`、`MAX_HISTORY`、`DISABLE_THINKING`、`AGENTIC_MODE`、`MAX_AGENT_STEPS`、`OPENAI_BASE_URL`、`LLM_MODEL`、`WORKERS_AI_EMBEDDING` 等。

## 已知注意点

- **换 embedding 模型必须先删库重建**：`bge-m3` 为 1024 维，切到不同维度模型需要重建 Vectorize index 并全量 `embeddings:reset`。
- **`OPENAI_BASE_URL` 不能带 `/v1`**：代码会自动拼接 `/v1/chat/completions`。
- **本地缓存跨机器丢失**：摘要缓存（`.cache/summaries.json`）与外站抓取缓存（`.cache/external-docs/`）都在本地，CI 构建会重新生成/抓取。
- **增量索引不清理已删除文档**：默认 `build:embeddings` 是增量覆盖写入，删除/改名文档后旧向量仍会保留；需要彻底清理时运行 `pnpm embeddings:reset`。
- **Vectorize 查询限制**：`returnMetadata=all` 时 topK 最大 50（code 40025），`retrieve` 与 `readArticleByUrl` 已钳制。
- **Agentic 模式**：思考模式下 `tool_choice` 强制不稳定，代码让模型自然决策工具调用；回传 assistant 消息保留 `reasoning_content`（DeepSeek 要求）。
- **流式输出**：`worker/src/lib/llm.ts` 的 SSE 解析采用 eager pull（单次 pull 内消费完上游流），适配 Workers runtime 的调度行为；watchdog 超时与正常结束共用只关一次流的守卫。
- **`toSources` 排序**：保留传入 matches 的顺序（rerank / RRF 相关度顺序），不再按向量分重排，前端来源顺序与注入 prompt 一致。
- **预算检查**：所有 LLM 调用（主回答、意图分类、查询改写、rerank、Agent 每步与最终综合）均在调用前检查并消耗预算；辅助调用超限自动降级，主回答超限直接返回错误；`DAILY_BUDGET_LIMIT` 可配置。
- **调用优化**：首轮无历史时跳过多余的查询改写；同一次提问的内外检索复用一份 query embedding；外部推荐检索跳过 LLM rerank。
- **匿名会话**：未提供 `sessionId` 时生成一次性 `anon-<uuid>` 会话，避免多个匿名用户共享同一份 KV 历史。

## 变更后的验证

1. `pnpm typecheck` 与 `pnpm --dir worker typecheck` 必须通过。
2. 修改分块/向量相关逻辑后，用 `pnpm embeddings:dry` 确认扫描范围，再 `pnpm embeddings:reset` 全量重建。
3. 修改 Worker 后本地 `pnpm --dir worker dev`，用 `worker/scripts/test-agent.mjs` 或 curl 验证 SSE 流与健康检查。
4. 修改前端组件后，在浏览器验证首页隐藏、浮动入口、SSE 流式回答、来源/推荐链接与深色模式。

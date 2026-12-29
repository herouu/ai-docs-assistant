# AI Docs Assistant Worker

Cloudflare Worker 后端：结合 RAG（检索增强生成），把文档 markdown 与精选外站内容 embedding 存入 Vectorize，访客提问时检索相关片段并流式返回回答。

LLM 走 **OpenAI Chat Completions 兼容协议**，默认示例配置为 OpenCode Go（base `https://opencode.ai/inference/go/openai`，代码自动拼 `/v1/chat/completions`）；也可换成 OpenAI、DeepSeek 或其他兼容端点。OpenCode Go 要求请求携带自定义 `User-Agent` 与 `x-opencode-session` header，代码会使用前端 `sessionId` 自动附带。

## 架构

```
访客浏览器
  ↓ POST /api/chat
Cloudflare Worker
  ├─ Vectorize.query()       检索相关 chunks（向量 + BM25 RRF）
  ├─ buildSystemPrompt()     拼 prompt（区分站内 / 外站）
  └─ callLLM()               OpenAI 兼容流式接口
       ↓
   ${OPENAI_BASE_URL}/v1/chat/completions
```

构建时索引（项目根 `scripts/build-embeddings.ts`）：

```
markdown → LLM 摘要（带缓存）→ chunk → Workers AI embedding (bge-m3) → Vectorize upsert
外链（🤖 / {.ai-ref}）→ fetch → Readability → LLM 摘要（带缓存）→ chunk → embedding → Vectorize
```

## 文件结构

```
worker/
├─ src/
│  ├─ index.ts            主入口，fetch handler（/api/chat、/api/health）
│  ├─ types.ts            共享类型
│  └─ lib/
│     ├─ llm.ts           LLM 调用（流式/非流式/tools）+ query embedding + prompt
│     ├─ retrieval.ts     向量检索 + BM25 RRF 融合 + LLM Rerank + readArticleByUrl
│     ├─ rewrite.ts       意图分类 + 查询改写
│     ├─ agent.ts         Agentic RAG ReAct 工具循环
│     ├─ session.ts       KV 多轮会话（history / readUrls）
│     ├─ budget.ts        每日全局预算（KV 计数器）
│     ├─ site.ts          站点信息（SITE_NAME / SITE_URL / SITE_INTRO）
│     └─ cors.ts          CORS + 限流
├─ scripts/               test-llm / test-toolcalls / test-agent 诊断脚本
├─ wrangler.toml          部署配置（绑定 + vars）
├─ package.json
└─ tsconfig.json
```

## 部署步骤

### 1. 准备账号与 API Key

- Cloudflare 账号（Account ID 在控制台右下角或 URL `/account/:id/...`）
- LLM API Key（任意 OpenAI 兼容端点；默认示例为 OpenCode Go：https://opencode.ai/auth）

### 2. 安装依赖并登录 wrangler

```sh
cd worker
pnpm install
pnpm exec wrangler login
```

### 3. 创建 Vectorize index 与 KV

```sh
pnpm exec wrangler vectorize create ai-docs-index --dimensions=1024 --metric=cosine
pnpm exec wrangler kv namespace create DAILY_BUDGET
```

`dimensions=1024` 对应 Workers AI 的 `bge-m3` embedding 模型（多语言，含中文）。

把 KV 输出的 `id` 填入 `wrangler.toml` 的 `[[kv_namespaces]]`，并修改：

```toml
name = "ai-docs-assistant"
# ...
[[vectorize]]
binding = "VECTORIZE"
index_name = "ai-docs-index"

[vars]
SITE_NAME = "你的文档站"
SITE_URL = "https://your-docs.example.com"
SITE_INTRO = "这是你的文档站简介……"
ALLOWED_ORIGIN = "https://your-docs.example.com"
```

> ⚠️ `wrangler.toml` 中的 KV `id` 属于你的部署配置，开源仓库中保持占位符 `REPLACE_WITH_YOUR_KV_NAMESPACE_ID`，不要提交真实值到公开仓库（可改用私有配置或 `wrangler secret` / 环境变量）。

### 4. 注入 API Key 并部署

```sh
# 注入 LLM API key（不回显，输入后回车）
pnpm exec wrangler secret put OPENAI_API_KEY
# 可选：走 AI Gateway
# pnpm exec wrangler secret put AI_GATEWAY_ID

pnpm deploy
```

部署成功会输出：

```
Published ai-docs-assistant (xx sec)
  https://ai-docs-assistant.<你的子域>.workers.dev
```

### 5. 配置前端 endpoint

在前端配置中把 `endpoint` 改成上一步 URL（见根目录 README 与 `widget/README.md`）：

```ts
export const aiConfig = {
  endpoint: "https://ai-docs-assistant.<你的子域>.workers.dev",
  enabled: true,
};
```

### 6. 构建嵌入索引并验证

```sh
cd ..
export CLOUDFLARE_ACCOUNT_ID=你的account_id
export CLOUDFLARE_API_TOKEN=你的token
export OPENAI_API_KEY=你的key
pnpm embeddings:reset
```

打开前端站点 → 右下角 AI 按钮 → 提问 → 应看到流式输出与来源列表。

## 环境变量汇总

| 作用域 | 何时读 | 在哪设 | 变量 |
|---|---|---|---|
| **构建时** | 构建索引/评估脚本 | 本地 Shell / CI 环境变量 | `CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN`、`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`LLM_MODEL`、`VECTORIZE_INDEX`、`EMBEDDING_MODEL` 等 |
| **Worker 运行时** | 每次 `/api/chat` | `wrangler.toml [vars]` + `wrangler secret put` | 见下表 |

### Worker vars（`wrangler.toml`）

| 名称 | 默认值 | 说明 |
|---|---|---|
| `LLM_MODEL` | `deepseek-v4.1-flash` | OpenAI 兼容模型 ID（OpenCode Go 模型列表会更新，以 `/inference/go/v1/models` 为准） |
| `OPENAI_BASE_URL` | `https://opencode.ai/inference/go/openai` | 自动拼 `/v1/chat/completions`，**不要带 `/v1`** |
| `WORKERS_AI_EMBEDDING` | `@cf/baai/bge-m3` | embedding 模型（1024 维，与 index 一致） |
| `SITE_NAME` | `文档站` | 站点名称（prompt / 寒暄回复） |
| `SITE_URL` | — | 站点 URL（prompt） |
| `SITE_INTRO` | 通用技术文档站简介 | 注入 system prompt 的站点简介 |
| `CHITCHAT_REPLY` | 内置文案 | 可选，覆盖寒暄快路径回复 |
| `ALLOWED_ORIGIN` | — | 生产域名；多个用逗号分隔；`*` 显式放行全部；未配置时默认拒绝；仅当 Worker 自身运行在本地地址（wrangler dev）时才额外放行 localhost / 局域网 Origin，生产环境不再放行开发 Origin |
| `TOP_K` | `8` | 站内检索返回数量（最大 20） |
| `EXTERNAL_TOP_K` | `3` | 外部推荐链接检索数量（最大 10） |
| `MIN_SCORE` | `0.55` | 向量分数阈值（代码未配置时同样兜底 `0.55`） |
| `MAX_HISTORY` | `10` | 对话历史最大轮次 |
| `DAILY_BUDGET_LIMIT` | `500` | 每日全局 LLM 调用次数上限 |
| `LLM_TIMEOUT_MS` | `60000` | 单次 LLM 请求超时毫秒数（Agent 工具调用同样生效） |
| `DISABLE_THINKING` | `true` | 透传 `thinking: { type: "disabled" }`，非推理模型可忽略 |
| `AGENTIC_MODE` | `false` | `true` 开启 Agentic RAG 工具调用循环 |
| `MAX_AGENT_STEPS` | `3` | Agent 最大循环步数 |
| `DEBUG_LOG` | — | 设为 `true` 时日志输出完整回答（默认只记录长度，避免泄露用户内容） |
| `LLM_USER_AGENT` | `ai-docs-assistant/0.1` | 调用 LLM 的 User-Agent（OpenCode Go 要求客户端标识，不能是通用 SDK UA） |
| `OPENCODE_SESSION_ID` | `ai-docs-assistant` | 无会话 ID 时的 `x-opencode-session` 兜底值；正常聊天会用 `sessionId` |

### Worker secrets

| 名称 | 说明 |
|---|---|
| `OPENAI_API_KEY` | LLM 端点的 API key（不是 CF token） |
| `AI_GATEWAY_ID` | 可选，Cloudflare AI Gateway ID |

## API

### POST /api/chat

请求：

```json
{
  "message": "Docker 容器怎么调试？",
  "history": [
    { "role": "user", "content": "..." },
    { "role": "assistant", "content": "..." }
  ],
  "stream": true,
  "sessionId": "可选-前端生成的会话 ID"
}
```

响应（SSE）：

```
event: sources
data: [{"title":"...","url":"...","type":"internal","summary":"文章摘要...","score":0.82}]

event: recommendedLinks
data: [{"title":"...","url":"...","type":"external","summary":"...","score":0.71}]

event: delta
data: "Docker"

event: delta
data: " 容器"

event: end
data: {}
```

Agent 模式额外事件：`tool_call` / `tool_result`。

非流式（`stream: false`）：

```json
{ "answer": "...", "sources": [], "recommendedLinks": [] }
```

### GET /api/health

返回 `{ "ok": true, "ts": 1730000000000 }`。

### GET /

返回纯文本接口说明。

## 切换模型

修改 `wrangler.toml` 的 `LLM_MODEL`（及 `OPENAI_BASE_URL`）后 `pnpm deploy`。

Common 配置示例：

| 端点 | `OPENAI_BASE_URL` | 模型示例 |
|---|---|---|
| OpenCode Go | `https://opencode.ai/inference/go/openai` | `deepseek-v4.1-flash`、`minimax-m3`、`qwen3.8-plus`、`kimi-k3`、`deepseek-v4-pro`（以 `/inference/go/v1/models` 为准） |
| OpenAI | `https://api.openai.com` | `gpt-4o-mini` 等 |
| DeepSeek | `https://api.deepseek.com` | `deepseek-chat` 等 |

> 端点必须兼容 OpenAI `/v1/chat/completions` 协议；使用 tools 时需要支持 `tool_calls`。DeepSeek 在 Agent 模式多轮回传 assistant 消息时可能需要携带 `reasoning_content`（代码已保留并回传）。

## 限流与每日预算

### 1. Rate Limiting（Cloudflare 分布式 + 内存兜底）

`wrangler.toml` 默认已声明 Rate Limiting 绑定（每 IP 30 次/60 秒，需要 wrangler ≥4.36 / Node ≥22）：

```toml
[[ratelimits]]
name = "RATE_LIMITER"
namespace_id = "1001"   # 账号内唯一的正整数，不同 binding 可用不同值隔离计数
  [ratelimits.simple]
  limit = 30
  period = 60           # 仅支持 10 或 60
```

Cloudflare Rate Limiting API 为近似限流：按 Cloudflare 节点本地计数、后台异步同步，短时并发可能略超阈值，高并发下会返回 429。未配置 binding（本地 dev 或旧部署）时自动回退到内存限流（30 req/min/isolate）。

### 2. 每日全局预算（KV 计数器）

默认上限 `500` 次/天（可用 `DAILY_BUDGET_LIMIT` 覆盖）：每次 LLM 调用（含意图分类、查询改写、rerank、最终回答、Agent 每一步）前检查并计数；辅助调用超限会走各自降级，主回答超限直接返回 429 / SSE error，不会继续产生 LLM 费用。key 为 `budget:YYYY-MM-DD`（UTC），每天 0 点过期。未配置 `DAILY_BUDGET` binding 时 fail-open。

## 外部知识源标记

```markdown
[DeepSeek 官方文档](https://api-docs.deepseek.com/) 🤖
[Kubernetes 排错指南](https://kubernetes.io/docs/tasks/debug/){.ai-ref}
```

下次 `pnpm embeddings:external` / `pnpm embeddings:reset` 时会被抓取入库，运行时作为推荐链接展示。

## 故障排查

| 现象 | 原因 | 修复 |
|---|---|---|
| `wrangler deploy` 失败 | API token 无 Workers 写权限 / KV id 未填 / Node 版本过低 | 检查 token 权限与 `wrangler.toml` 的 KV id；wrangler 4 需要 Node ≥22.19 |
| `ratelimits` 配置被忽略 | wrangler 版本低于 4.36 | 升级到 wrangler 4 并使用 `[[ratelimits]]` 语法 |
| Worker 部署后 502 / LLM 401 | `OPENAI_API_KEY` 没设或类型错 | `wrangler secret list`；确认是 LLM 端点的 key |
| Worker 报 LLM 404 | endpoint 或模型名错 | 确认 `OPENAI_BASE_URL` 不带 `/v1`，模型名在套餐内 |
| `expected X dimensions, got Y` | index 维度与 embedding 不匹配 | 删除重建 index（1024 维）后 `pnpm embeddings:reset` |
| 流式不流 / 首 token 很慢 | 上游模型延迟 / 思考模式 | 确认 `DISABLE_THINKING=true` 或换非推理模型；查看 `wrangler tail` |
| LLM 400 `MissingSessionID` | OpenCode Go 要求 `x-opencode-session` + 自定义 User-Agent | 已由 `buildLLMHeaders()` 自动附带；确认 Worker 是最新版本（重新 `pnpm deploy`） |
| 提问报 CORS | Origin 不在白名单 | 把前端域名加入 `ALLOWED_ORIGIN`（逗号分隔） |
| 检索无结果 | 索引未入库 / `MIN_SCORE` 过高 | 查 `.cache/embed-summary.json`，调低 `MIN_SCORE` 或重建索引 |
| 预算耗尽 | 超过每日 500 次 | 修改 `DAILY_BUDGET_LIMIT` 或等 UTC 跨日 |

## 诊断脚本

在 `worker/` 目录下、准备好 `.dev.vars`（`OPENAI_API_KEY=...`）后运行：

```sh
node scripts/test-llm.mjs         # 直连 LLM：non-stream / stream / 大 system prompt / TTFT
node scripts/test-toolcalls.mjs   # 验证模型 function calling / tool_calls / thinking 兼容性
# 需先启动本地 worker（wrangler dev）且 AGENTIC_MODE=true
node scripts/test-agent.mjs       # Agentic 端到端多轮用例
```

## 成本估算

- Workers：10 万请求/天 免费额度
- Vectorize：30M 维向量/月 免费额度
- Workers AI embedding：按 Workers AI 免费额度
- LLM：按 token 计费（唯一主要成本），可调 `TOP_K`、`MAX_HISTORY`、`MAX_AGENT_STEPS` 与每日预算控制

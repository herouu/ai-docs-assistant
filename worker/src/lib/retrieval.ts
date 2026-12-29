/**
 * Vectorize 向量检索 + Hybrid BM25 融合 + LLM Rerank
 */
import type { Env, RetrievalMatch } from "../types";
import { embedQuery, callLLMComplete } from "./llm";

// ── BM25 参数 ──────────────────────────────────────
const BM25_K1 = 1.5;
const BM25_B = 0.75;
const RRF_K = 60;           // RRF 融合参数
const VEC_WEIGHT = 0.6;    // 向量权重
const BM25_WEIGHT = 0.4;   // BM25 权重
const AVG_DOC_LEN = 200;   // 平均文档长度（词数），运行时用估计值

// ── 分词（与 scripts/lib/chunk.ts 保持一致）───────
const STOP_WORDS = new Set([
  "the", "a", "an", "and", "or", "but", "is", "are", "was", "were",
  "be", "been", "being", "have", "has", "had", "do", "does", "did",
  "will", "would", "could", "should", "may", "might", "can", "to",
  "of", "in", "for", "on", "with", "at", "by", "from", "as",
  "into", "through", "during", "before", "after", "above", "below",
  "between", "under", "again", "further", "then", "once",
  "here", "there", "when", "where", "why", "how", "all", "each",
  "few", "more", "most", "other", "some", "such", "no", "nor",
  "not", "only", "own", "same", "so", "than", "too", "very",
  "just", "也", "的", "了", "在", "是", "我", "有", "和", "就",
  "不", "人", "都", "一", "一个", "上", "很", "到", "说",
  "要", "去", "你", "会", "着", "没有", "看", "好", "自己", "这",
]);

function tokenize(text: string): string[] {
  return text
    .split(/[^\w\u4e00-\u9fff]+/)
    .filter((w) => w.length > 1)
    .map((w) => w.toLowerCase())
    .filter((t) => !STOP_WORDS.has(t));
}

/**
 * 计算单个 chunk 的 BM25 分数
 */
function bm25Score(
  queryTokens: string[],
  termFreq: Record<string, number> | undefined,
  docLen: number
): number {
  if (!termFreq || docLen === 0) return 0;
  let score = 0;
  const docLenNorm = docLen / AVG_DOC_LEN;
  for (const term of queryTokens) {
    const tf = termFreq[term] ?? 0;
    if (tf === 0) continue;
    // 标准 BM25 公式（简化版：IDF 用固定值 1）
    const numerator = tf * (BM25_K1 + 1);
    const denominator = tf + BM25_K1 * (1 - BM25_B + BM25_B * docLenNorm);
    score += numerator / denominator;
  }
  return score;
}

/**
 * RRF 融合：结合向量排名和 BM25 排名
 */
function rrfFusion(
  vecMatches: RetrievalMatch[],
  bm25Scores: Map<string, number>,
  limit: number
): RetrievalMatch[] {
  // 预计算 BM25 排名，避免在候选循环中反复排序（O(n^2 log n) → O(n log n)）
  const bm25Rank = new Map<string, number>();
  Array.from(bm25Scores.entries())
    .sort((a, b) => b[1] - a[1])
    .forEach(([id], idx) => bm25Rank.set(id, idx));

  // vecMatches 已按向量分数降序
  const fused = new Map<string, { match: RetrievalMatch; rrfScore: number }>();

  for (let rank = 0; rank < vecMatches.length; rank++) {
    const m = vecMatches[rank];
    const bm25 = bm25Scores.get(m.id) ?? 0;
    const bRank = bm25 > 0 ? (bm25Rank.get(m.id) ?? bm25Rank.size) : bm25Rank.size;
    const rrfScore =
      VEC_WEIGHT / (RRF_K + rank + 1) +
      BM25_WEIGHT / (RRF_K + bRank + 1);
    fused.set(m.id, { match: m, rrfScore });
  }

  return Array.from(fused.values())
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .slice(0, limit)
    .map((v) => v.match);
}

/**
 * LLM Rerank：对 topK 结果做二次相关性排序
 * 轻量实现：单次 LLM 调用返回排序后的 ID 列表
 */
async function rerankWithLLM(
  query: string,
  candidates: RetrievalMatch[],
  env: Env,
  sessionId?: string
): Promise<RetrievalMatch[]> {
  if (candidates.length === 0) return [];
  if (candidates.length === 1) return candidates;

  const items = candidates
    .map((m, i) => `[${i}] ${m.metadata.title}\n${m.metadata.text.slice(0, 200)}`)
    .join("\n\n");

  const prompt = `你是一个相关性排序模型。给定用户查询和候选文档，请按与查询的相关性从高到低排序。

查询：${query}

候选文档：
${items}

请只返回一个 JSON 数组，包含按相关性排序后的文档编号（从高到低），格式如：[2, 0, 1, 3]。只返回 JSON 数组，不要解释。`;

  try {
    const result = await callLLMComplete(
      env,
      "你是一个严格的信息检索助手。",
      prompt,
      { temperature: 0, maxTokens: 200, sessionId }
    );
    const parsed = JSON.parse(result.replace(/```json|```/g, "").trim());
    if (Array.isArray(parsed)) {
      const idToMatch = new Map(candidates.map((m, i) => [i, m]));
      const ranked: RetrievalMatch[] = [];
      for (const idx of parsed) {
        const m = idToMatch.get(Number(idx));
        if (m) ranked.push(m);
      }
      // 补上没在列表里的（保留原相对顺序）
      const rankedIds = new Set(ranked.map((m) => m.id));
      for (const m of candidates) {
        if (!rankedIds.has(m.id)) ranked.push(m);
      }
      return ranked;
    }
  } catch (e) {
    console.warn("[rerank] LLM rerank failed, fallback to hybrid order:", e);
  }
  return candidates;
}

// ── 主检索函数 ─────────────────────────────────────

/** ★ M1：已推荐 URL 的降权配置 */
export interface ExcludeUrlsOption {
  urls: Set<string>;
  factor: number;
}

export interface RetrieveOptions {
  topK?: number;
  excludeUrls?: ExcludeUrlsOption;
  sourceType?: "internal" | "external";
  sessionId?: string;
  /** 跳过 LLM rerank（外部推荐链接等低价值场景，节省一次 LLM 调用） */
  skipRerank?: boolean;
  /** 复用已计算的 query embedding（同一 query 同时检索内部与外部时避免重复 embedding） */
  queryVector?: number[];
}

export async function retrieve(
  query: string,
  env: Env,
  options: RetrieveOptions = {}
): Promise<RetrievalMatch[]> {
  const {
    topK,
    excludeUrls,
    sourceType,
    sessionId,
    skipRerank = false,
    queryVector: precomputedVector,
  } = options;
  const requestedK = topK ?? parseInt(env.TOP_K || "8", 10);
  const k = Math.min(50, Math.max(1, Number.isFinite(requestedK) ? Math.floor(requestedK) : 8));
  const parsedMinScore = parseFloat(env.MIN_SCORE ?? "0.55");
  const MIN_SCORE = Number.isFinite(parsedMinScore) ? parsedMinScore : 0.55;

  // ① 向量检索初筛（多取一些，RRF 后再做限制）
  // ★ Vectorize 限制：returnMetadata=all 时 topK 最大 50（code 40025），钳制避免 agent 传大 top_k 时越界
  const queryVector = precomputedVector ?? (await embedQuery(query, env));
  const results = await env.VECTORIZE.query(queryVector, {
    topK: Math.min(k * 4, 50),
    returnMetadata: "all",
  });

  // 先不做向量阈值过滤：低向量分但 BM25 命中的候选也需要参与融合
  let candidates = (results.matches ?? [])
    .filter((m) => m.metadata)
    .filter((m) => !sourceType || m.metadata!.source_type === sourceType)
    .map((m) => ({
      id: m.id,
      score: m.score,
      metadata: {
        source_type: (m.metadata!.source_type as "internal" | "external") || "internal",
        url: String(m.metadata!.url ?? ""),
        title: String(m.metadata!.title ?? ""),
        summary: m.metadata!.summary as string | undefined,
        text: String(m.metadata!.text ?? ""),
        chunk_index: Number(m.metadata!.chunk_index ?? 0),
        file_path: m.metadata!.file_path as string | undefined,
        fetched_at: m.metadata!.fetched_at as number | undefined,
        termFreq: m.metadata!.termFreq as Record<string, number> | undefined,
      },
    }));

  // ② 向量分数降权（已推荐 URL）
  if (excludeUrls) {
    candidates = candidates.map((m) =>
      excludeUrls.urls.has(m.metadata.url)
        ? { ...m, score: m.score * excludeUrls.factor }
        : m
    );
  }

  // ③ 按向量分数排序
  candidates.sort((a, b) => b.score - a.score);

  // ④ BM25 计算 + 相关性过滤（向量分达标 或 BM25 命中）
  const queryTokens = tokenize(query);
  const bm25Scores = new Map<string, number>();
  for (const m of candidates) {
    const docLen = Object.values(m.metadata.termFreq ?? {}).reduce((s, v) => s + v, 0);
    bm25Scores.set(m.id, bm25Score(queryTokens, m.metadata.termFreq, docLen));
  }
  const BM25_MIN_SCORE = 0.1;
  candidates = candidates.filter((m) => {
    const bm25 = bm25Scores.get(m.id) ?? 0;
    return m.score >= MIN_SCORE || bm25 >= BM25_MIN_SCORE;
  });

  // ⑤ RRF 融合
  let fused = rrfFusion(candidates, bm25Scores, k * 2);

  // ⑥ 已推荐 URL 降权（RRF 后再做一次，确保降权生效）
  if (excludeUrls) {
    fused = fused.map((m) =>
      excludeUrls.urls.has(m.metadata.url)
        ? { ...m, score: m.score * excludeUrls.factor }
        : m
    );
  }

  // ⑦ Rerank（取融合后 topK 做 LLM 二次排序）
  const toRerank = fused.slice(0, k);
  const reranked = skipRerank
    ? toRerank
    : await rerankWithLLM(query, toRerank, env, sessionId);

  // ⑧ 合并 rerank 结果（保留未 rerank 的候选）
  const rerankedIds = new Set(reranked.map((m) => m.id));
  const rest = fused.filter((m) => !rerankedIds.has(m.id));
  return [...reranked, ...rest].slice(0, k);
}

/**
 * 把 sources 提取成轻量结构给前端展示。
 * 保留传入 matches 的顺序（即 rerank / RRF 后的相关度顺序），不按原始向量分重排。
 */
export function toSources(matches: RetrievalMatch[]) {
  const seen = new Map<string, RetrievalMatch>();
  for (const m of matches) {
    const existing = seen.get(m.metadata.url);
    if (!existing || m.score > existing.score) {
      seen.set(m.metadata.url, m);
    }
  }
  return Array.from(seen.values()).map((m) => ({
    title: m.metadata.title,
    url: m.metadata.url,
    type: m.metadata.source_type,
    summary: m.metadata.summary,
    score: Number(m.score.toFixed(3)),
  }));
}

/**
 * ★ Agentic：根据 URL 读取某篇文章较完整正文（聚合该 URL 下的所有文本块，按 chunk_index 排序）。
 * MVP 近似：取全量 chunk（topK 100 覆盖全部 81 块）后按 url 客户端过滤，避免依赖 metadata filter 语法。
 */
export async function readArticleByUrl(url: string, env: Env): Promise<string> {
  if (!url) return "";
  const vec = await embedQuery(url, env);
  // ★ Vectorize 限制：returnMetadata=all 时 topK 最大 50（code 40025）
  const r = await env.VECTORIZE.query(vec, { topK: 50, returnMetadata: "all" });
  const chunks = (r.matches ?? [])
    .filter(
      (m) =>
        m.metadata &&
        m.metadata.source_type === "internal" &&
        m.metadata.url === url
    )
    .sort(
      (a, b) =>
        Number(a.metadata!.chunk_index ?? 0) - Number(b.metadata!.chunk_index ?? 0)
    )
    .map((m) => m.metadata!.text ?? "");
  return chunks.join("\n\n").slice(0, 3000);
}

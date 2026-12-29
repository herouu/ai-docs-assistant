/**
 * RAG 评估工具 - 检索指标计算
 *
 * 支持：
 *   检索质量：Recall@K, MRR, NDCG
 *   生成质量：通过 LLM 判断相关性 + 幻觉率
 */

import type { TestCase } from "./cases";

/**
 * 单条检索结果
 */
export interface RetrievalResult {
  url: string;
  title: string;
  score: number;
  relevance: number; // 0-1 相关性分数（由 rerank 或人工标注）
  text?: string; // chunk 原文（生成评估用）
}

/**
 * 检索评估结果
 */
export interface RetrievalMetrics {
  caseId: number;
  query: string;
  recallAt1: number;
  recallAt3: number;
  recallAt5: number;
  mrr: number;
  ndcgAt5: number;
  retrievedUrls: string[];
  hitUrls: string[];
  missedUrls: string[];
}

/**
 * 生成评估结果
 */
export interface GenerationMetrics {
  caseId: number;
  query: string;
  groundingScore: number;    // 0-1，答案被 sources 支持的程度
  relevanceScore: number;  // 0-1，答案与问题的相关性
  keyTermHitRate: number;  // 关键词命中率
  keyTermsHit: string[];
  keyTermsMissed: string[];
  groundedRatio: number;    // 回答中被 sources 支持的句子比例
  hallucinationRatio: number; // 幻觉句子比例
}

/**
 * 综合评估报告
 */
export interface EvalReport {
  timestamp: string;
  totalCases: number;
  retrieval: {
    avgRecallAt1: number;
    avgRecallAt5: number;
    avgMrr: number;
    avgNdcgAt5: number;
    hitRate: number; // recall@5 = 1 的比例
  };
  generation: {
    avgGroundingScore: number;
    avgRelevanceScore: number;
    avgKeyTermHitRate: number;
    avgHallucinationRatio: number;
  };
  details: Array<RetrievalMetrics & Partial<GenerationMetrics>>;
}

// ── 检索指标计算 ──────────────────────────────────

/**
 * DCG@K：折损累计增益
 */
function dcgAtK(gains: number[], k: number): number {
  let dcg = 0;
  for (let i = 0; i < Math.min(gains.length, k); i++) {
    dcg += gains[i] / Math.log2(i + 2); // i+2 因为 i 从 0 开始
  }
  return dcg;
}

/**
 * NDCG@K：归一化折损累计增益
 */
function ndcgAtK(retrieved: RetrievalResult[], idealGains: number[], k: number): number {
  const dcg = dcgAtK(retrieved.map((r) => r.relevance), k);
  const idcg = dcgAtK(idealGains.slice(0, k), k);
  return idcg === 0 ? 0 : dcg / idcg;
}

/**
 * URL 命中判断：部分匹配
 */
function urlMatches(retrieved: string, expected: string): boolean {
  const r = retrieved.toLowerCase();
  const e = expected.toLowerCase();
  return r.includes(e) || e.includes(r) || r.split("/").pop() === e.split("/").pop();
}

/**
 * 计算单个用例的检索指标
 */
export function computeRetrievalMetrics(
  caseId: number,
  query: string,
  expectedUrls: string[],
  retrieved: RetrievalResult[]
): RetrievalMetrics {
  const retrievedUrls = retrieved.map((r) => r.url);
  const hitUrls: string[] = [];
  const missedUrls: string[] = [];

  for (const expected of expectedUrls) {
    const matched = retrievedUrls.some((r) => urlMatches(r, expected));
    if (matched) {
      hitUrls.push(expected);
    } else {
      missedUrls.push(expected);
    }
  }

  // Recall@K
  const recallAt1 = retrieved.length >= 1 && hitUrls.length > 0 ? 1 : 0;
  const recallAt3 = retrieved.length >= 3 && hitUrls.length > 0 ? 1 : 0;
  const recallAt5 = retrieved.length >= 5 && hitUrls.length > 0 ? 1 : 0;

  // MRR：第一个命中文档的排名的倒数
  let mrr = 0;
  for (let i = 0; i < retrieved.length; i++) {
    if (hitUrls.some((h) => urlMatches(retrieved[i].url, h))) {
      mrr = 1 / (i + 1);
      break;
    }
  }

  // NDCG@5：理想增益 = 每个期望 URL 相关性为 1
  const idealGains = expectedUrls.map(() => 1);
  const relevanceList = retrieved.map((r) =>
    hitUrls.some((h) => urlMatches(r.url, h)) ? 1 : 0
  );
  const ndcgAt5 = ndcgAtK(
    relevanceList.map((r, i) => ({ url: retrieved[i].url, title: "", score: 0, relevance: r })),
    idealGains,
    5
  );

  return {
    caseId,
    query,
    recallAt1,
    recallAt3,
    recallAt5,
    mrr,
    ndcgAt5,
    retrievedUrls,
    hitUrls,
    missedUrls,
  };
}

/**
 * 聚合多条检索指标
 */
export function aggregateRetrievalMetrics(details: RetrievalMetrics[]): EvalReport["retrieval"] {
  if (details.length === 0) {
    return { avgRecallAt1: 0, avgRecallAt5: 0, avgMrr: 0, avgNdcgAt5: 0, hitRate: 0 };
  }
  const n = details.length;
  return {
    avgRecallAt1: details.reduce((s, d) => s + d.recallAt1, 0) / n,
    avgRecallAt5: details.reduce((s, d) => s + d.recallAt5, 0) / n,
    avgMrr: details.reduce((s, d) => s + d.mrr, 0) / n,
    avgNdcgAt5: details.reduce((s, d) => s + d.ndcgAt5, 0) / n,
    hitRate: details.filter((d) => d.recallAt5 === 1).length / n,
  };
}

// ── 生成质量评估 ──────────────────────────────────

/**
 * LLM 评分 prompt
 */
export function buildGradingPrompt(
  query: string,
  sources: Array<{ title: string; url: string; text: string }>,
  answer: string,
  keyTerms: string[]
): string {
  const sourcesText = sources
    .map((s, i) => `[${i}] ${s.title}\nURL: ${s.url}\n${s.text.slice(0, 300)}`)
    .join("\n\n");

  return `你是一个 RAG 系统评估专家。请根据以下信息评估回答质量。

【用户问题】
${query}

【参考资料】
${sourcesText}

【回答文本】
${answer}

【期望包含的关键词】
${keyTerms.join(", ")}

请评估并返回一个 JSON 对象，包含以下字段（只返回 JSON，不要解释）：
{
  "groundingScore": 0-1 之间的数字，表示回答被参考资料支持的程度（1=完全支持，0=完全不支持）,
  "relevanceScore": 0-1 之间的数字，表示回答与用户问题的相关性（1=完全相关，0=完全不相关）,
  "groundedRatio": 0-1 之间的数字，表示回答中被sources支持的句子占总句子的比例,
  "hallucinationRatio": 0-1 之间的数字，表示回答中幻觉/编造内容占总句子的比例（hallucinationRatio = 1 - groundedRatio）,
  "keyTermHitRate": 0-1 之间的数字，表示回答中包含期望关键词的比例,
  "missingKeyTerms": ["遗漏的关键词列表"],
  "assessment": "一句话总结评估"
}`;
}

/**
 * 解析 LLM 返回的 grading 结果
 */
export function parseGradingResult(raw: string): Partial<GenerationMetrics> {
  try {
    // 去掉 markdown 代码块
    const cleaned = raw.replace(/```json|```/g, "").trim();
    const obj = JSON.parse(cleaned);
    const groundedRatio = Number(obj.groundedRatio);
    const hallucinationRatio = Number(obj.hallucinationRatio);
    const safeGrounded = Number.isFinite(groundedRatio) ? groundedRatio : 0;
    return {
      groundingScore: Number(obj.groundingScore) || 0,
      relevanceScore: Number(obj.relevanceScore) || 0,
      groundedRatio: safeGrounded,
      hallucinationRatio: Number.isFinite(hallucinationRatio)
        ? hallucinationRatio
        : Math.max(0, 1 - safeGrounded),
      keyTermHitRate: Number(obj.keyTermHitRate) || 0,
    };
  } catch {
    return {};
  }
}

/**
 * 计算关键词命中率（不需要 LLM）
 */
export function computeKeyTermHitRate(
  answer: string,
  keyTerms: string[]
): { rate: number; hit: string[]; missed: string[] } {
  const lowerAnswer = answer.toLowerCase();
  const hit: string[] = [];
  const missed: string[] = [];
  for (const term of keyTerms) {
    if (lowerAnswer.includes(term.toLowerCase())) {
      hit.push(term);
    } else {
      missed.push(term);
    }
  }
  return {
    rate: keyTerms.length > 0 ? hit.length / keyTerms.length : 0,
    hit,
    missed,
  };
}

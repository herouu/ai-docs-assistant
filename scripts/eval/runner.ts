/**
 * RAG 评估工具 - 主运行脚本
 *
 * 用法：
 *   tsx scripts/eval/runner.ts                    # 完整评估（检索 + 生成）
 *   tsx scripts/eval/runner.ts --retrieval-only # 仅检索评估（跳过 LLM 生成）
 *
 * 环境变量：
 *   CLOUDFLARE_ACCOUNT_ID
 *   CLOUDFLARE_API_TOKEN
 *   VECTORIZE_INDEX=ai-docs-index
 *   EMBEDDING_MODEL=@cf/baai/bge-m3
 *   OPENAI_API_KEY（LLM API key，用于生成和评分）
 *   OPENAI_BASE_URL（默认 https://opencode.ai/inference/go/openai）
 *   LLM_MODEL（默认 deepseek-v4.1-flash）
 */

import { writeFileSync, mkdirSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { cases, type TestCase } from "./cases";
import {
  computeRetrievalMetrics,
  aggregateRetrievalMetrics,
  type RetrievalResult,
  type RetrievalMetrics,
  type GenerationMetrics,
  type EvalReport,
} from "./metrics";
import { evaluateGeneration } from "./grader";

const __dirname = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = resolve(__dirname, "../../.cache/eval");
mkdirSync(OUT_DIR, { recursive: true });

// ── 环境变量 ──────────────────────────────────────
const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID!;
const API_TOKEN = process.env.CLOUDFLARE_API_TOKEN!;
const VECTORIZE_INDEX = process.env.VECTORIZE_INDEX || "ai-docs-index";
const EMBEDDING_MODEL = process.env.EMBEDDING_MODEL || "@cf/baai/bge-m3";
const LLM_API_KEY = process.env.OPENAI_API_KEY!;
const LLM_BASE_URL = process.env.OPENAI_BASE_URL || "https://opencode.ai/inference/go/openai";
const LLM_MODEL = process.env.LLM_MODEL || "deepseek-v4.1-flash";

// ── 参数解析 ──────────────────────────────────────
const RETRIEVAL_ONLY = process.argv.includes("--retrieval-only");

// ── Embedding ─────────────────────────────────────
async function embedText(text: string): Promise<number[]> {
  const resp = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/ai/run/${EMBEDDING_MODEL}`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ text: [text] }),
    }
  );
  if (!resp.ok) throw new Error(`Embedding failed: ${resp.status}`);
  const data = await resp.json() as { result?: { data: number[][] } };
  return data.result?.data?.[0] ?? [];
}

// ── Vectorize 查询 ─────────────────────────────────
async function queryVectorize(
  vector: number[],
  topK: number
): Promise<Array<{ id: string; score: number; metadata: Record<string, unknown> }>> {
  const resp = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT_ID}/vectorize/v2/indexes/${VECTORIZE_INDEX}/query`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${API_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        vector,
        topK,
        returnMetadata: "all",
      }),
    }
  );
  if (!resp.ok) throw new Error(`Vectorize query failed: ${resp.status}`);
  const data = await resp.json() as { result: { matches: Array<{ id: string; score: number; metadata: Record<string, unknown> }> } };
  return data.result.matches ?? [];
}

// ── 分词（与 retrieval.ts 一致）───────────────────────
function tokenize(text: string): string[] {
  const STOP_WORDS = new Set([
    "the", "a", "an", "and", "or", "but", "is", "are", "was", "were",
    "be", "been", "being", "have", "has", "had", "do", "does", "did",
    "will", "would", "could", "should", "may", "might", "can", "to",
    "of", "in", "for", "on", "with", "at", "by", "from", "as",
    "也", "的", "了", "在", "是", "我", "有", "和", "就",
    "不", "人", "都", "一", "上", "很", "到", "说",
    "要", "去", "你", "会", "着", "没有", "看", "好", "自己", "这",
  ]);
  return text
    .split(/[^\w\u4e00-\u9fff]+/)
    .filter((w) => w.length > 1)
    .map((w) => w.toLowerCase())
    .filter((t) => !STOP_WORDS.has(t));
}

// ── BM25 分数 ─────────────────────────────────────
function bm25Score(
  queryTokens: string[],
  termFreq: Record<string, number> | undefined,
  docLen: number
): number {
  if (!termFreq || docLen === 0) return 0;
  const AVG_DOC_LEN = 200;
  const k1 = 1.5;
  const b = 0.75;
  let score = 0;
  const docLenNorm = docLen / AVG_DOC_LEN;
  for (const term of queryTokens) {
    const tf = termFreq[term] ?? 0;
    if (tf === 0) continue;
    score += (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * docLenNorm));
  }
  return score;
}

// ── RRF 融合（简化为只用向量分数，BM25 权重折叠到候选过滤）──
function rankByScore(matches: RetrievalResult[]): RetrievalResult[] {
  return [...matches].sort((a, b) => b.score - a.score);
}

// ── 检索评估 ─────────────────────────────────────
async function evaluateRetrieval(
  tc: TestCase,
  caseId: number
): Promise<{ metrics: RetrievalMetrics; ranked: RetrievalResult[] }> {
  process.stdout.write(`  [${caseId + 1}/${cases.length}] 检索: ${tc.query.slice(0, 40)}...\r`);

  const queryVector = await embedText(tc.query);
  const rawMatches = await queryVectorize(queryVector, 10);

  // 转换为 RetrievalResult
  const retrieved: RetrievalResult[] = rawMatches.map((m) => ({
    url: String(m.metadata?.url ?? m.id),
    title: String(m.metadata?.title ?? ""),
    text: String(m.metadata?.text ?? ""),
    score: m.score,
    relevance: m.score, // 向量分数作为相关性代理
  }));

  // 按分数排序
  const ranked = rankByScore(retrieved);

  return {
    metrics: computeRetrievalMetrics(caseId, tc.query, tc.expectedUrls, ranked),
    ranked,
  };
}

// ── 生成评估 ─────────────────────────────────────
async function evaluateGenerationForCase(
  tc: TestCase,
  caseId: number,
  retrieved: RetrievalResult[]
): Promise<GenerationMetrics | null> {
  if (retrieved.length === 0) return null;

  process.stdout.write(`  [${caseId + 1}/${cases.length}] 生成+评分: ${tc.query.slice(0, 40)}...\r`);

  const sources = retrieved.slice(0, 5).map((r) => ({
    title: r.title,
    url: r.url,
    text: r.text || "",
  }));

  // 生成回答
  const { generateAnswer } = await import("./grader");
  const answer = await generateAnswer(tc.query, sources, LLM_API_KEY, LLM_BASE_URL, LLM_MODEL);

  // 评估回答
  return evaluateGeneration(tc, sources, answer, LLM_API_KEY, LLM_BASE_URL, LLM_MODEL);
}

// ── 主流程 ─────────────────────────────────────
async function main() {
  console.log(`\n🚀 RAG 评估工具`);
  console.log(`   VECTORIZE_INDEX: ${VECTORIZE_INDEX}`);
  console.log(`   EMBEDDING_MODEL: ${EMBEDDING_MODEL}`);
  console.log(`   LLM_MODEL: ${LLM_MODEL}`);
  console.log(`   模式: ${RETRIEVAL_ONLY ? "仅检索评估" : "完整评估（检索 + 生成）"}`);
  console.log(`   测试用例: ${cases.length} 条\n`);

  if (!ACCOUNT_ID || !API_TOKEN || (!RETRIEVAL_ONLY && !LLM_API_KEY)) {
    const required = ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"];
    if (!RETRIEVAL_ONLY) required.push("OPENAI_API_KEY");
    console.error(`❌ 缺少环境变量：${required.join(", ")}`);
    process.exit(1);
  }

  const retrievalDetails: RetrievalMetrics[] = [];
  const generationDetails: (GenerationMetrics | null)[] = [];

  for (let i = 0; i < cases.length; i++) {
    const tc = cases[i];
    try {
      // 检索评估
      const { metrics: rMetrics, ranked } = await evaluateRetrieval(tc, i);
      retrievalDetails.push(rMetrics);

      if (!RETRIEVAL_ONLY) {
        // 生成评估
        const gMetrics = await evaluateGenerationForCase(tc, i, ranked);
        generationDetails.push(gMetrics);
      } else {
        generationDetails.push(null);
      }
    } catch (e) {
      console.warn(`\n  ⚠ case ${i} failed: ${e}`);
      retrievalDetails.push({
        caseId: i,
        query: tc.query,
        recallAt1: 0, recallAt3: 0, recallAt5: 0,
        mrr: 0, ndcgAt5: 0,
        retrievedUrls: [],
        hitUrls: [],
        missedUrls: tc.expectedUrls,
      });
      generationDetails.push(null);
    }
  }

  // 聚合
  const retrievalAgg = aggregateRetrievalMetrics(retrievalDetails);
  const genDetails = generationDetails.filter((g): g is GenerationMetrics => g !== null);
  const genAgg = genDetails.length > 0
    ? {
        avgGroundingScore: genDetails.reduce((s, g) => s + g.groundingScore, 0) / genDetails.length,
        avgRelevanceScore: genDetails.reduce((s, g) => s + g.relevanceScore, 0) / genDetails.length,
        avgKeyTermHitRate: genDetails.reduce((s, g) => s + g.keyTermHitRate, 0) / genDetails.length,
        avgHallucinationRatio: genDetails.reduce((s, g) => s + g.hallucinationRatio, 0) / genDetails.length,
      }
    : { avgGroundingScore: 0, avgRelevanceScore: 0, avgKeyTermHitRate: 0, avgHallucinationRatio: 0 };

  const report: EvalReport = {
    timestamp: new Date().toISOString(),
    totalCases: cases.length,
    retrieval: retrievalAgg,
    generation: genAgg,
    details: retrievalDetails.map((r, i) => {
      const g = generationDetails[i];
      return {
        ...r,
        groundingScore: g?.groundingScore ?? 0,
        relevanceScore: g?.relevanceScore ?? 0,
        keyTermHitRate: g?.keyTermHitRate ?? 0,
        keyTermsHit: g?.keyTermsHit ?? [],
        keyTermsMissed: g?.keyTermsMissed ?? [],
        groundedRatio: g?.groundedRatio ?? 0,
        hallucinationRatio: g?.hallucinationRatio ?? 0,
      };
    }),
  };

  // 打印摘要
  console.log("\n" + "=".repeat(60));
  console.log("📊 检索质量");
  console.log("=".repeat(60));
  console.log(`  Recall@1:  ${(retrievalAgg.avgRecallAt1 * 100).toFixed(1)}%`);
  console.log(`  Recall@5:  ${(retrievalAgg.avgRecallAt5 * 100).toFixed(1)}%`);
  console.log(`  MRR:       ${(retrievalAgg.avgMrr * 100).toFixed(1)}%`);
  console.log(`  NDCG@5:   ${(retrievalAgg.avgNdcgAt5 * 100).toFixed(1)}%`);
  console.log(`  全命中率:  ${(retrievalAgg.hitRate * 100).toFixed(1)}%`);

  if (!RETRIEVAL_ONLY) {
    console.log("\n" + "=".repeat(60));
    console.log("📝 生成质量（基于 LLM 评估）");
    console.log("=".repeat(60));
    console.log(`  Grounding Score:  ${(genAgg.avgGroundingScore * 100).toFixed(1)}%`);
    console.log(`  Relevance Score: ${(genAgg.avgRelevanceScore * 100).toFixed(1)}%`);
    console.log(`  关键词命中率:    ${(genAgg.avgKeyTermHitRate * 100).toFixed(1)}%`);
    console.log(`  幻觉率:         ${(genAgg.avgHallucinationRatio * 100).toFixed(1)}%`);
  }

  // 详细结果
  console.log("\n" + "=".repeat(60));
  console.log("🔍 各用例详情");
  console.log("=".repeat(60));
  for (const d of report.details) {
    const recall5 = d.recallAt5 === 1 ? "✅" : d.recallAt5 >= 0.5 ? "⚠️" : "❌";
    console.log(`\n[${d.caseId + 1}] ${d.query.slice(0, 50)}`);
    console.log(`  检索: ${recall5} Recall@5=${(d.recallAt5 * 100).toFixed(0)}% MRR=${(d.mrr * 100).toFixed(0)}%`);
    if (d.missedUrls.length > 0) {
      console.log(`  遗漏: ${d.missedUrls.join(", ")}`);
    }
    if (!RETRIEVAL_ONLY && d.groundingScore !== undefined) {
      console.log(`  生成: Grounding=${((d.groundingScore ?? 0) * 100).toFixed(0)}% Relevance=${((d.relevanceScore ?? 0) * 100).toFixed(0)}% 幻觉=${((d.hallucinationRatio ?? 0) * 100).toFixed(0)}%`);
    }
  }

  // 保存 JSON 报告
  const reportPath = resolve(OUT_DIR, `eval-${Date.now()}.json`);
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`\n📄 完整报告已保存: ${reportPath}`);
}

main().catch((e) => {
  console.error("\n❌ 评估失败:", e);
  process.exit(1);
});

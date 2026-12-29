/**
 * RAG 评估工具 - LLM 评分器
 *
 * 直接调用 OpenCode Go LLM API（与 Worker 相同的 API），
 * 对生成的回答进行质量评分。
 */

import { buildGradingPrompt, parseGradingResult, type GenerationMetrics } from "./metrics";
import type { TestCase } from "./cases";

function chatCompletionsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return base.endsWith("/v1")
    ? `${base}/chat/completions`
    : `${base}/v1/chat/completions`;
}

interface Source {
  title: string;
  url: string;
  text: string;
}

interface GradingResult {
  groundingScore: number;
  relevanceScore: number;
  groundedRatio: number;
  hallucinationRatio: number;
  keyTermHitRate: number;
  keyTermHit: string[];
  keyTermMissed: string[];
  raw: string;
}

/**
 * 调用 LLM 进行答案质量评分
 */
export async function gradeAnswer(
  query: string,
  sources: Source[],
  answer: string,
  keyTerms: string[],
  llmApiKey: string,
  baseUrl: string,
  model: string = "deepseek-chat"
): Promise<GradingResult> {
  const prompt = buildGradingPrompt(query, sources, answer, keyTerms);

  const resp = await fetch(chatCompletionsUrl(baseUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${llmApiKey}`,
      "User-Agent": process.env.LLM_USER_AGENT || "ai-docs-assistant-eval/0.1",
      "x-opencode-session": process.env.OPENCODE_SESSION_ID || "ai-docs-assistant-eval",
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: "你是一个严格的信息检索评估助手。" },
        { role: "user", content: prompt },
      ],
      temperature: 0,
      max_tokens: 500,
    }),
  });

  if (!resp.ok) {
    throw new Error(`LLM grading failed: ${resp.status} ${resp.statusText}`);
  }

  const data = await resp.json() as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = data.choices?.[0]?.message?.content ?? "";
  const parsed = parseGradingResult(content);

  return {
    groundingScore: parsed.groundingScore ?? 0,
    relevanceScore: parsed.relevanceScore ?? 0,
    groundedRatio: parsed.groundedRatio ?? 0,
    hallucinationRatio: parsed.hallucinationRatio ?? 0,
    keyTermHitRate: parsed.keyTermHitRate ?? 0,
    keyTermHit: [],
    keyTermMissed: [],
    raw: content,
  };
}

/**
 * 生成回答（用于评测场景）
 * 注意：这里复用 Worker 的 retrieval 逻辑来获取 sources，
 * 但为了简单，直接用 LLM 生成答案，不做完整 RAG 流程。
 */
export async function generateAnswer(
  query: string,
  sources: Source[],
  llmApiKey: string,
  baseUrl: string,
  model: string = "deepseek-chat"
): Promise<string> {
  const siteName = process.env.SITE_NAME || "文档站";
  const systemPrompt = `你是${siteName}的 AI 助手。下方是参考资料，请基于这些资料回答用户问题。如果资料不足，直接说明。

参考资料：
${sources.map((s, i) => `[${i}] ${s.title}\n${s.text}`).join("\n\n")}`;

  const resp = await fetch(chatCompletionsUrl(baseUrl), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${llmApiKey}`,
      "User-Agent": process.env.LLM_USER_AGENT || "ai-docs-assistant-eval/0.1",
      "x-opencode-session": process.env.OPENCODE_SESSION_ID || "ai-docs-assistant-eval",
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: query },
      ],
      temperature: 0.6,
      max_tokens: 500,
    }),
  });

  if (!resp.ok) {
    throw new Error(`LLM generation failed: ${resp.status}`);
  }

  const data = await resp.json() as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  return data.choices?.[0]?.message?.content ?? "";
}

/**
 * 对单个用例进行完整的生成质量评估
 */
export async function evaluateGeneration(
  testCase: TestCase,
  sources: Source[],
  answer: string,
  llmApiKey: string,
  baseUrl: string,
  model: string
): Promise<GenerationMetrics> {
  // 关键词命中率（本地计算）
  const keyTermResult = sources.length > 0
    ? (() => {
        const lowerAnswer = answer.toLowerCase();
        const hit = testCase.keyTerms.filter((t) => lowerAnswer.includes(t.toLowerCase()));
        return {
          rate: testCase.keyTerms.length > 0 ? hit.length / testCase.keyTerms.length : 0,
          hit,
          missed: testCase.keyTerms.filter((t) => !hit.includes(t)),
        };
      })()
    : { rate: 0, hit: [], missed: testCase.keyTerms };

  // LLM 评分
  let llmScores = {
    groundingScore: 0,
    relevanceScore: 0,
    groundedRatio: 0,
    hallucinationRatio: 1,
  };
  if (sources.length > 0) {
    try {
      const result = await gradeAnswer(
        testCase.query,
        sources,
        answer,
        testCase.keyTerms,
        llmApiKey,
        baseUrl,
        model
      );
      llmScores = {
        groundingScore: result.groundingScore,
        relevanceScore: result.relevanceScore,
        groundedRatio: result.groundedRatio,
        hallucinationRatio: result.hallucinationRatio,
      };
    } catch (e) {
      console.warn(`[eval:grader] LLM grading failed for case ${testCase.query}: ${e}`);
    }
  }

  return {
    caseId: 0, // runner 填充
    query: testCase.query,
    groundingScore: llmScores.groundingScore,
    relevanceScore: llmScores.relevanceScore,
    keyTermHitRate: keyTermResult.rate,
    keyTermsHit: keyTermResult.hit,
    keyTermsMissed: keyTermResult.missed,
    groundedRatio: llmScores.groundedRatio,
    hallucinationRatio: llmScores.hallucinationRatio,
  };
}

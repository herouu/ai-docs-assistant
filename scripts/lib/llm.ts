/**
 * 构建时 LLM 调用（OpenAI 兼容端点）：生成文章摘要
 *
 * 摘要带本地缓存（.cache/summaries.json），内容未变化时跳过 LLM 调用，避免重复付费。
 * 环境变量（构建时）：
 *   OPENAI_API_KEY   必需
 *   OPENAI_BASE_URL  可选，默认 https://opencode.ai/inference/go/openai
 *   LLM_MODEL        可选，默认 deepseek-v4.1-flash
 */

import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname, resolve } from "path";

/** 读取 worker/.dev.vars（KEY=VALUE 格式，支持 # 注释），复用本地 Worker 凭证 */
function readDevVars(): Record<string, string> {
  try {
    const content = readFileSync(resolve(process.cwd(), "worker/.dev.vars"), "utf8");
    const vars: Record<string, string> = {};
    for (const line of content.split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!m) continue;
      vars[m[1]] = m[2].replace(/^["']|["']$/g, "");
    }
    return vars;
  } catch {
    return {};
  }
}

const devVars = readDevVars();
const BASE_URL =
  process.env.OPENAI_BASE_URL ||
  devVars.OPENAI_BASE_URL ||
  "https://opencode.ai/inference/go/openai";
const MODEL = process.env.LLM_MODEL || devVars.LLM_MODEL || "deepseek-v4.1-flash";
const API_KEY = process.env.OPENAI_API_KEY || devVars.OPENAI_API_KEY || "";

const SUMMARY_CACHE_PATH = resolve(process.cwd(), ".cache/summaries.json");

/** 摘要缓存：url → { hash, summary } */
export interface SummaryCache {
  [url: string]: { hash: string; summary: string };
}

export function loadSummaryCache(): SummaryCache {
  if (!existsSync(SUMMARY_CACHE_PATH)) return {};
  try {
    return JSON.parse(readFileSync(SUMMARY_CACHE_PATH, "utf8")) as SummaryCache;
  } catch {
    return {};
  }
}

export function saveSummaryCache(cache: SummaryCache): void {
  mkdirSync(dirname(SUMMARY_CACHE_PATH), { recursive: true });
  writeFileSync(SUMMARY_CACHE_PATH, JSON.stringify(cache, null, 2));
}

/** 内容 hash，用于判断文档是否变化 */
function contentHash(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 16);
}

/** 兼容传入带或不带 `/v1` 的 base URL */
function chatCompletionsUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  return base.endsWith("/v1")
    ? `${base}/chat/completions`
    : `${base}/v1/chat/completions`;
}

/** 调用 OpenAI 兼容端点（非流式），返回生成的文本 */
async function complete(prompt: string, maxTokens = 300): Promise<string> {
  if (!API_KEY) throw new Error("OPENAI_API_KEY not configured (build env)");

  const url = chatCompletionsUrl(BASE_URL);
  const timeoutMs = Number.parseInt(process.env.LLM_TIMEOUT_MS || "60000", 10) || 60_000;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${API_KEY}`,
        "User-Agent": process.env.LLM_USER_AGENT || "ai-docs-assistant-indexer/0.1",
        "x-opencode-session": process.env.OPENCODE_SESSION_ID || "ai-docs-assistant-indexer",
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [{ role: "user", content: prompt }],
        temperature: 0.4,
        max_tokens: maxTokens,
        stream: false,
      }),
      signal: abort.signal,
    });

    if (!resp.ok) {
      const text = await resp.text().catch(() => "");
      throw new Error(`LLM ${resp.status}: ${text.slice(0, 200)}`);
    }

    const json = (await resp.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return json.choices?.[0]?.message?.content?.trim() ?? "";
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") {
      throw new Error(`LLM request timeout after ${timeoutMs}ms`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/** 兜底摘要：压缩空白后取正文前 150 字符 */
function summarizeFallback(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length > 150 ? `${cleaned.slice(0, 150)}…` : cleaned;
}

/**
 * 生成文章摘要（带缓存）。
 * 缓存命中直接返回；否则调 LLM，失败时回退到 fallback 或正文截取。
 */
export async function generateSummary(
  url: string,
  title: string,
  content: string,
  cache: SummaryCache,
  fallback?: string
): Promise<string> {
  const hash = contentHash(content);
  const hit = cache[url];
  if (hit && hit.hash === hash && hit.summary) {
    return hit.summary;
  }

  // 未配置 LLM 时直接使用本地摘要，避免逐篇打印失败告警
  if (!API_KEY) {
    return (fallback || summarizeFallback(content)).trim();
  }

  const prompt = `你是一名中文技术文档编辑。为下面的文章写一段摘要（80~120 字），概括：文章主题、解决的问题、核心结论。只输出摘要正文，不要标题、列表或额外说明。

标题：${title}

正文（节选）：
${content.slice(0, 2500)}`;

  try {
    const summary = await complete(prompt, 300);
    if (summary) {
      cache[url] = { hash, summary };
      return summary;
    }
  } catch (e) {
    console.warn(`  ⚠ 摘要生成失败 ${url}: ${(e as Error).message}，回退本地摘要`);
  }

  return (fallback || summarizeFallback(content)).trim();
}

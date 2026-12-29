/**
 * Workers AI embedding + Vectorize upsert
 *
 * Workers AI 在构建时调用有两种方式：
 *   1. REST API：https://api.cloudflare.com/client/v4/accounts/{id}/ai/run/{model}
 *      需要 CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN
 *   2. wrangler 子进程：wrangler ai run ...（交互式，不适合脚本）
 *
 * Vectorize upsert 同样用 REST API：
 *   PUT https://api.cloudflare.com/client/v4/accounts/{id}/vectorize/v2/indexes/{name}/upsert
 */

import { createHash } from "crypto";
import type { VectorRecord, VectorMetadata } from "./types";

const CF_API = "https://api.cloudflare.com/client/v4";
const BATCH_SIZE = 50;   // upsert 每批向量数
const EMBED_BATCH = 20;  // embedding 每次最多 20 段（Workers AI 限制）

// Vectorize 硬限：单条向量 metadata 的 compact JSON ≤ 10240 字节。
// 预算取 9216，留 headroom。
const META_BUDGET_BYTES = 9216;
// termFreq 裁剪梯度：保留词频 top-N，逐步降级
const TERM_FREQ_TOP_N_STEPS = [200, 100, 50, 24, 12, 0];
// text 截断保底字符数，避免截成空导致检索不可用
const MIN_TEXT_CHARS = 100;

/** metadata 的 compact JSON UTF-8 字节数（与 Vectorize 校验口径一致） */
function metaByteSize(metadata: VectorMetadata): number {
  return Buffer.byteLength(JSON.stringify(metadata), "utf8");
}

/** 仅保留词频最高的 n 个 terms；n<=0 时丢弃 termFreq */
function topNTermFreq(
  termFreq: Record<string, number>,
  n: number
): Record<string, number> | undefined {
  if (n <= 0) return undefined;
  const entries = Object.entries(termFreq);
  if (entries.length <= n) return termFreq;
  entries.sort((a, b) => b[1] - a[1]);
  return Object.fromEntries(entries.slice(0, n));
}

/**
 * metadata 字节预算收缩（最后防线）。
 *
 * 优先级：保留 source_type/url/title/chunk_index/file_path/fetched_at（都小且必需）
 *   → 截断 text（保底 MIN_TEXT_CHARS，不截成空）
 *   → 截断 summary
 *   → termFreq 只保留词频 top-N
 *   → 仍超限则继续压 text、丢 summary/termFreq
 * 全程按真实 UTF-8 字节数计算，绝不因单条超限让整个 upsert 挂掉。
 */
function shrinkMetadata(
  metadata: VectorMetadata,
  id: string
): VectorMetadata {
  const before = metaByteSize(metadata);
  if (before <= META_BUDGET_BYTES) return metadata;

  const out: VectorMetadata = { ...metadata };

  // 二分找到预算内可保留的最长前缀，且不低于 minChars
  const fitString = (key: "text" | "summary", minChars: number) => {
    const value = out[key];
    if (typeof value !== "string") return;
    const floor = Math.min(minChars, value.length);
    let lo = floor;
    let hi = value.length;
    let best = value.slice(0, floor);
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidate = { ...out, [key]: value.slice(0, mid) } as VectorMetadata;
      if (metaByteSize(candidate) <= META_BUDGET_BYTES) {
        best = value.slice(0, mid);
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    out[key] = best;
  };

  // 1) 截 text（保底 MIN_TEXT_CHARS）
  fitString("text", MIN_TEXT_CHARS);
  // 2) 截 summary
  if (metaByteSize(out) > META_BUDGET_BYTES) fitString("summary", 0);
  // 3) 裁剪 termFreq（top-N 逐步降级）
  if (metaByteSize(out) > META_BUDGET_BYTES && out.termFreq) {
    const tf = metadata.termFreq as Record<string, number>;
    for (const n of TERM_FREQ_TOP_N_STEPS) {
      out.termFreq = topNTermFreq(tf, n);
      if (metaByteSize(out) <= META_BUDGET_BYTES) break;
    }
  }
  // 4) 仍超限：丢 summary，把 text 进一步压到极短
  if (metaByteSize(out) > META_BUDGET_BYTES) {
    out.summary = undefined;
    const value = out.text ?? "";
    let lo = 0;
    let hi = value.length;
    let best = value.slice(0, Math.min(32, value.length));
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const candidate = { ...out, text: value.slice(0, mid) } as VectorMetadata;
      if (metaByteSize(candidate) <= META_BUDGET_BYTES) {
        best = value.slice(0, mid);
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    out.text = best;
  }
  // 5) 极端兜底：只留必需字段，保证一定过
  if (metaByteSize(out) > META_BUDGET_BYTES) {
    out.summary = undefined;
    out.termFreq = undefined;
    out.text = (out.text ?? "").slice(0, 32);
  }

  const after = metaByteSize(out);
  console.warn(
    `[vectorize] metadata 收缩 id=${id}: ${before} -> ${after} bytes (budget ${META_BUDGET_BYTES})`
  );
  return out;
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

const RETRY_DELAYS_MS = [800, 2400];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 带指数退避的 Cloudflare REST 请求（429 / 5xx / 网络错误重试 2 次） */
async function cfFetch(url: string, init: RequestInit): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      const resp = await fetch(url, init);
      if (
        (resp.status === 429 || (resp.status >= 500 && resp.status < 600)) &&
        attempt < RETRY_DELAYS_MS.length
      ) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }
      return resp;
    } catch (e) {
      lastErr = e;
      if (attempt < RETRY_DELAYS_MS.length) {
        await sleep(RETRY_DELAYS_MS[attempt]);
        continue;
      }
      throw e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("request failed");
}

export function hashId(...parts: (string | number)[]): string {
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 32);
}

/**
 * Workers AI embedding 响应
 */
interface EmbeddingResponse {
  success: boolean;
  result: {
    shape: number[];
    data: number[][];
  };
}

/**
 * 调用 Workers AI embedding（REST）
 */
export async function embedTexts(
  texts: string[],
  model: string
): Promise<number[][]> {
  const accountId = requireEnv("CLOUDFLARE_ACCOUNT_ID");
  const token = requireEnv("CLOUDFLARE_API_TOKEN");

  const allVectors: number[][] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const batch = texts.slice(i, i + EMBED_BATCH);
    const resp = await cfFetch(
      `${CF_API}/accounts/${accountId}/ai/run/${model}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: batch }),
      }
    );
    if (!resp.ok) {
      const err = await resp.text();
      throw new Error(`embedding failed ${resp.status}: ${err.slice(0, 300)}`);
    }
    const json = (await resp.json()) as EmbeddingResponse;
    if (!json.success) {
      throw new Error(
        `embedding not success: ${JSON.stringify(json).slice(0, 300)}`
      );
    }
    allVectors.push(...json.result.data);
    if (texts.length > EMBED_BATCH) {
      process.stdout.write(
        `  embedded ${Math.min(i + EMBED_BATCH, texts.length)}/${texts.length}\r`
      );
    }
  }
  return allVectors;
}

/**
 * Upsert 一批向量到 Vectorize
 */
export async function upsertVectors(
  vectors: VectorRecord[],
  indexName?: string
): Promise<void> {
  const accountId = requireEnv("CLOUDFLARE_ACCOUNT_ID");
  const token = requireEnv("CLOUDFLARE_API_TOKEN");
  const idx = indexName || process.env.VECTORIZE_INDEX || "ai-docs-index";

  for (let i = 0; i < vectors.length; i += BATCH_SIZE) {
    const batch = vectors.slice(i, i + BATCH_SIZE);
    const resp = await cfFetch(
      `${CF_API}/accounts/${accountId}/vectorize/v2/indexes/${idx}/upsert`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          vectors: batch.map((v) => ({
            id: v.id,
            values: v.values,
            metadata: shrinkMetadata(v.metadata, v.id),
          })),
        }),
      }
    );
    if (!resp.ok) {
      const err = await resp.text();
      throw new Error(`upsert failed ${resp.status}: ${err.slice(0, 300)}`);
    }
    const json = (await resp.json()) as { success: boolean };
    if (!json.success) {
      throw new Error(
        `upsert not success: ${JSON.stringify(json).slice(0, 300)}`
      );
    }
    if (vectors.length > BATCH_SIZE) {
      process.stdout.write(
        `  upserted ${Math.min(i + BATCH_SIZE, vectors.length)}/${vectors.length}\r`
      );
    }
  }
}

/**
 * 删除指定 ids 的向量
 */
export async function deleteByIds(
  ids: string[],
  indexName?: string
): Promise<{ deleted: number }> {
  if (!ids.length) return { deleted: 0 };
  const accountId = requireEnv("CLOUDFLARE_ACCOUNT_ID");
  const token = requireEnv("CLOUDFLARE_API_TOKEN");
  const idx = indexName || process.env.VECTORIZE_INDEX || "ai-docs-index";

  let total = 0;
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    const resp = await cfFetch(
      `${CF_API}/accounts/${accountId}/vectorize/v2/indexes/${idx}/delete_by_ids`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ids: batch }),
      }
    );
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`delete_by_ids failed ${resp.status}: ${text.slice(0, 300)}`);
    }
    const json = (await resp.json()) as { success: boolean };
    if (!json.success) {
      throw new Error(`delete_by_ids not success: ${JSON.stringify(json).slice(0, 300)}`);
    }
    total += batch.length;
  }
  return { deleted: total };
}

/**
 * 清空整个 index：用 list-vectors 接口分页拉取所有 id，再 delete by ids
 *
 * Vectorize v2 没有原生的 delete-all 接口。list 每页最多 1000 个 id，用 cursor 翻页。
 */
export async function deleteAllVectors(
  indexName?: string
): Promise<{ deleted: number }> {
  const accountId = requireEnv("CLOUDFLARE_ACCOUNT_ID");
  const token = requireEnv("CLOUDFLARE_API_TOKEN");
  const idx = indexName || process.env.VECTORIZE_INDEX || "ai-docs-index";

  console.log("   扫描现有向量...");
  const allIds = new Set<string>();
  let cursor: string | undefined;
  let pass = 0;
  do {
    const url = new URL(
      `${CF_API}/accounts/${accountId}/vectorize/v2/indexes/${idx}/list`
    );
    url.searchParams.set("count", "1000");
    if (cursor) url.searchParams.set("cursor", cursor);

    const resp = await cfFetch(url.toString(), {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`list failed ${resp.status}: ${text.slice(0, 300)}`);
    }
    const json = (await resp.json()) as {
      success: boolean;
      result?: {
        vectors?: Array<string | { id?: string }>;
        nextCursor?: string;
      };
    };
    if (!json.success) {
      throw new Error(`list not success: ${JSON.stringify(json).slice(0, 300)}`);
    }

    const raw = json.result?.vectors || [];
    for (const v of raw) {
      if (typeof v === "string") allIds.add(v);
      else if (v && typeof v.id === "string") allIds.add(v.id);
    }
    cursor = json.result?.nextCursor || undefined;
    pass++;
    console.log(`   第 ${pass} 轮扫描，累计 ${allIds.size} 个向量`);
    // 防御：最多扫 50 轮
    if (pass >= 50) {
      console.warn(
        `   已扫 50 轮，剩余 ${allIds.size} 个，停止（如需全删请手动处理）`
      );
      break;
    }
  } while (cursor);

  if (allIds.size === 0) {
    console.log("   index 已为空");
    return { deleted: 0 };
  }

  console.log(`   删除 ${allIds.size} 个向量...`);
  return await deleteByIds(Array.from(allIds), idx);
}

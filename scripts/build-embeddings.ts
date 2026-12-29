/**
 * 构建后脚本：把文档内容 + 外站精选内容入库到 Vectorize
 *
 * 用法：
 *   tsx scripts/build-embeddings.ts               # 默认（不清空旧向量）
 *   tsx scripts/build-embeddings.ts --reset       # 先清空再写入（重建模式）
 *   tsx scripts/build-embeddings.ts --dry-run     # 只看不抓
 *   tsx scripts/build-embeddings.ts --internal    # 只跑内部
 *   tsx scripts/build-embeddings.ts --external    # 只跑外部
 *
 * 必需环境变量：
 *   CLOUDFLARE_ACCOUNT_ID
 *   CLOUDFLARE_API_TOKEN
 *
 * 可选：
 *   VECTORIZE_INDEX=ai-docs-index     默认值
 *   EMBEDDING_MODEL=@cf/baai/bge-m3    默认值
 */

import { writeFileSync, mkdirSync, existsSync } from "fs";
import { dirname } from "path";

import { collectExternalLinks, collectInternalDocs } from "./lib/markdown.js";
import { fetchWithRetry, parseLastModified, readResponseText } from "./lib/fetch.js";
import { extractMainContent } from "./lib/extract.js";
import { chunkText, computeTermFreq } from "./lib/chunk.js";
import { getExternalCache, putExternalCache } from "./lib/cache.js";
import {
  embedTexts,
  upsertVectors,
  deleteAllVectors,
  hashId,
} from "./lib/vectorize.js";
import {
  generateSummary,
  loadSummaryCache,
  saveSummaryCache,
} from "./lib/llm.js";
import type { EmbedSummary, ExternalDoc, VectorRecord } from "./lib/types.js";

// ── 解析参数 ──────────────────────────────────────
const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const INTERNAL_ONLY = args.includes("--internal");
const EXTERNAL_ONLY = args.includes("--external");
const RESET = args.includes("--reset");

const EMBEDDING_MODEL = process.env.EMBEDDING_MODEL || "@cf/baai/bge-m3";
const VECTORIZE_INDEX = process.env.VECTORIZE_INDEX || "ai-docs-index";

// 摘要缓存（LLM 生成，内容未变不重复调用）
const summaryCache = loadSummaryCache();

// ── 摘要收集（用于前端展示） ──────────────────────
const summary: EmbedSummary = {
  started_at: new Date().toISOString(),
  internal: { docs: 0, chunks: 0, errors: [] },
  external: { links: 0, fetched: 0, cached: 0, chunks: 0, errors: [] },
};

// ── 内部文档入库 ──────────────────────────────────
async function processInternalDocs(): Promise<void> {
  console.log("\n📚 收集内部文档...");
  const docs = await collectInternalDocs();
  summary.internal.docs = docs.length;
  console.log(`   发现 ${docs.length} 篇 markdown`);

  if (DRY_RUN) {
    docs.slice(0, 5).forEach((d) =>
      console.log(`   - ${d.url}  (${d.content.length} chars)`)
    );
    if (docs.length > 5) console.log(`   ... 还有 ${docs.length - 5} 篇`);
    return;
  }

  const allVectors: VectorRecord[] = [];
  for (const [i, doc] of docs.entries()) {
    try {
      const chunks = chunkText(doc.content, { chunkSize: 500, overlap: 100 });
      summary.internal.chunks += chunks.length;
      const texts = chunks.map((c) => c.text);
      const embeddings = await embedTexts(texts, EMBEDDING_MODEL);
      const docSummary = await generateSummary(
        doc.url,
        doc.title,
        doc.content,
        summaryCache,
        doc.summary
      );
      for (const [j, chunk] of chunks.entries()) {
        allVectors.push({
          id: hashId("internal", doc.url, j),
          values: embeddings[j],
          metadata: {
            source_type: "internal",
            url: doc.url,
            title: doc.title,
            summary: docSummary,
            text: chunk.text,
            chunk_index: j,
            file_path: doc.relPath,
            termFreq: computeTermFreq(chunk.text),
          },
        });
      }
      process.stdout.write(`  internal ${i + 1}/${docs.length}: ${doc.url}\r`);
    } catch (e) {
      summary.internal.errors.push({ url: doc.url, error: (e as Error).message });
      console.warn(`\n  ✗ internal ${doc.url}: ${(e as Error).message}`);
    }
  }
  console.log(`\n   内部共 ${allVectors.length} 个向量`);

  if (allVectors.length > 0) {
    await upsertVectors(allVectors, VECTORIZE_INDEX);
    console.log(`   ✓ 写入完成`);
  }
}

// ── 外站链接入库 ──────────────────────────────────
async function processExternalLinks(): Promise<void> {
  console.log("\n🌐 收集外链（带 🤖 标记）...");
  const links = await collectExternalLinks();
  summary.external.links = links.length;
  console.log(`   发现 ${links.length} 个不重复外链`);

  if (DRY_RUN) {
    links.forEach((l) => console.log(`   - ${l.label}: ${l.url}`));
    return;
  }

  const allVectors: VectorRecord[] = [];
  for (const [i, link] of links.entries()) {
    try {
      // 1. 查缓存
      const cached = (await getExternalCache(link.url)) as ExternalDoc | null;

      // 2. 缓存内容充足时直接使用（跳过 fetch，适用于 SPA 等 HTTP 无法获取真实内容的场景）
      let doc: ExternalDoc;
      if (cached && cached.content && cached.content.length >= 100) {
        doc = cached;
        summary.external.cached += 1;
      } else {
        // 抓取（带 If-Modified-Since）
        const headers: Record<string, string> = {};
        if (cached?.last_modified) {
          headers["If-Modified-Since"] = new Date(cached.last_modified).toUTCString();
        }

        let resp;
        try {
          resp = await fetchWithRetry(link.url, { headers });
        } catch (e) {
          summary.external.errors.push({
            url: link.url,
            error: `fetch: ${(e as Error).message}`,
          });
          console.warn(`\n  ✗ fetch ${link.url}: ${(e as Error).message}`);
          continue;
        }

        if (resp.status === 304 && cached) {
          doc = cached;
          summary.external.cached += 1;
        } else if (resp.ok) {
          const html = await readResponseText(resp);
          const { title, markdown } = await extractMainContent(html, link.url);
          doc = {
            url: link.url,
            title: title || link.label,
            content: markdown,
            last_modified: parseLastModified(resp),
            fetched_at: Date.now(),
          };
          await putExternalCache(link.url, doc);
          summary.external.fetched += 1;
        } else {
          summary.external.errors.push({ url: link.url, error: `HTTP ${resp.status}` });
          console.warn(`\n  ✗ http ${resp.status} ${link.url}`);
          continue;
        }
      }

      // 3. Chunk + embedding
      if (!doc.content || doc.content.length < 100) {
        console.warn(
          `\n  ⚠ skip ${link.url}: content too short (${doc.content?.length || 0})`
        );
        continue;
      }

      const chunks = chunkText(doc.content, { chunkSize: 500, overlap: 100 });
      summary.external.chunks += chunks.length;
      const texts = chunks.map((c) => c.text);
      const embeddings = await embedTexts(texts, EMBEDDING_MODEL);
      const docSummary = await generateSummary(
        link.url,
        doc.title,
        doc.content,
        summaryCache
      );

      for (const [j, chunk] of chunks.entries()) {
        allVectors.push({
          id: hashId("external", link.url, j),
          values: embeddings[j],
          metadata: {
            source_type: "external",
            url: link.url,
            title: doc.title,
            summary: docSummary,
            text: chunk.text,
            chunk_index: j,
            fetched_at: doc.fetched_at,
            termFreq: computeTermFreq(chunk.text),
          },
        });
      }

      process.stdout.write(`  external ${i + 1}/${links.length}: ${link.label}\r`);
    } catch (e) {
      summary.external.errors.push({
        url: link.url,
        error: (e as Error).message,
      });
      console.warn(`\n  ✗ external ${link.url}: ${(e as Error).message}`);
    }
  }
  console.log(`\n   外部共 ${allVectors.length} 个向量`);

  if (allVectors.length > 0) {
    await upsertVectors(allVectors, VECTORIZE_INDEX);
    console.log(`   ✓ 写入完成`);
  }
}

// ── 主流程 ────────────────────────────────────────
async function main(): Promise<void> {
  console.log("🚀 构建嵌入索引");
  console.log(`   embedding model: ${EMBEDDING_MODEL}`);
  console.log(`   vectorize index: ${VECTORIZE_INDEX}`);
  console.log(`   mode: ${DRY_RUN ? "DRY-RUN" : RESET ? "RESET + REBUILD" : "INCREMENTAL"}`);

  if (!DRY_RUN && RESET) {
    console.log("\n🗑️  清空旧向量（重建模式）...");
    try {
      const { deleted } = await deleteAllVectors(VECTORIZE_INDEX);
      console.log(`   ✓ 已清空 ${deleted} 个向量`);
    } catch (e) {
      console.warn(`   ⚠ 清空失败: ${(e as Error).message}（继续，可能 index 不存在）`);
    }
  } else if (!DRY_RUN) {
    console.log(
      "\n💡 提示：默认不清空旧向量；需要重建请加 --reset 或在 CF 控制台 Reset index"
    );
  }

  if (!EXTERNAL_ONLY) await processInternalDocs();
  if (!INTERNAL_ONLY) await processExternalLinks();

  summary.finished_at = new Date().toISOString();
  saveSummaryCache(summaryCache);
  const summaryPath = ".cache/embed-summary.json";
  const summaryDir = dirname(summaryPath);
  if (!existsSync(summaryDir)) mkdirSync(summaryDir, { recursive: true });
  writeFileSync(summaryPath, JSON.stringify(summary, null, 2));

  console.log("\n✅ 完成");
  console.log(
    `   内部: ${summary.internal.docs} 文档 / ${summary.internal.chunks} chunks / ${summary.internal.errors.length} 错误`
  );
  console.log(
    `   外部: ${summary.external.links} 链接 / ${summary.external.fetched} 抓取 + ${summary.external.cached} 缓存 / ${summary.external.chunks} chunks / ${summary.external.errors.length} 错误`
  );

  if (summary.internal.errors.length || summary.external.errors.length) {
    console.log("\n⚠️  详细错误见 .cache/embed-summary.json");
  }
}

main().catch((e) => {
  console.error("\n❌ 构建失败:", e);
  process.exit(1);
});

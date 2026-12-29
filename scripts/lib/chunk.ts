/**
 * 文本切分：按段落 → 合并到 ~500 token → overlap 保留
 *
 * 中文按字符估算（≈ 1.5 字符/token），英文按词估算
 * 这里用统一估算：4 字符 ≈ 1 token
 */

import type { Chunk, ChunkOptions } from "./types";

const CHAR_PER_TOKEN = 4;

/**
 * 简单分词：中文按字符，英文按空格/标点拆分，小写化
 * 过滤单字和停用词
 */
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
  "不", "人", "都", "一", "一个", "上", "也", "很", "到", "说",
  "要", "去", "你", "会", "着", "没有", "看", "好", "自己", "这",
]);

export function tokenize(text: string): string[] {
  // 中英文混合分词
  const tokens: string[] = [];
  // 按非字母/数字/汉字边界拆分
  const words = text.split(/[^\w\u4e00-\u9fff]+/).filter((w) => w.length > 1);
  for (const w of words) {
    const lower = w.toLowerCase();
    if (!STOP_WORDS.has(lower)) {
      tokens.push(lower);
    }
  }
  return tokens;
}

/**
 * 计算文本的词频 map（用于 BM25 运行时计算）
 */
export function computeTermFreq(text: string): Record<string, number> {
  const tokens = tokenize(text);
  const freq: Record<string, number> = {};
  for (const t of tokens) {
    freq[t] = (freq[t] ?? 0) + 1;
  }
  return freq;
}

export function chunkText(text: string, options: ChunkOptions = {}): Chunk[] {
  const { chunkSize = 500, overlap = 100, minChunkSize = 50 } = options;
  const maxChars = chunkSize * CHAR_PER_TOKEN;       // 2000 字符
  const overlapChars = overlap * CHAR_PER_TOKEN;     // 400 字符

  // 1. 按段落切（兼容 \n\n 与 \n）
  const paragraphs = text
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter((p) => p.length > 0);

  const chunks: Chunk[] = [];
  let current = "";

  function flush(): void {
    const trimmed = current.trim();
    if (trimmed.length >= minChunkSize) {
      chunks.push({ text: trimmed, chunk_index: chunks.length });
    }
    // overlap：从末尾保留 overlapChars
    if (trimmed.length > overlapChars) {
      current = trimmed.slice(-overlapChars);
    } else {
      current = "";
    }
  }

  for (const p of paragraphs) {
    // 单段超长 → 按句子切
    if (p.length > maxChars) {
      flush();
      const sentences = p.split(/(?<=[。！？.!?\n])\s*/);
      let buf = "";
      for (const s of sentences) {
        if ((buf + s).length > maxChars && buf) {
          chunks.push({ text: buf.trim(), chunk_index: chunks.length });
          buf = buf.slice(-overlapChars) + s;
        } else {
          buf += s;
        }
      }
      if (buf.trim()) current = current ? current + "\n\n" + buf : buf;
      continue;
    }

    if ((current + "\n\n" + p).length > maxChars && current) {
      flush();
    }
    current = current ? current + "\n\n" + p : p;
  }
  flush();

  // 修正 chunk_index（按出现顺序）
  return chunks.map((c, i) => ({ ...c, chunk_index: i }));
}

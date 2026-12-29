/**
 * scripts/ 共享类型定义
 */

/** 切分后的文本块 */
export interface Chunk {
  text: string;
  chunk_index: number;
}

/** 内部文档 */
export interface InternalDoc {
  absPath: string;
  relPath: string;
  url: string;
  title: string;
  summary?: string;
  content: string;
}

/** 外站链接（带 🤖 标记） */
export interface ExternalLink {
  url: string;
  original: string;
  label: string;
  fromFile: string;
  fromUrl: string;
}

/** 抓取并提取后的外站文档（本地缓存格式） */
export interface ExternalDoc {
  url: string;
  title: string;
  content: string;
  last_modified: number | null;
  fetched_at: number;
}

/** 提取函数返回值 */
export interface ExtractResult {
  title: string;
  markdown: string;
  contentLength: number;
}

/** 向量元数据（写入 Vectorize） */
export interface VectorMetadata {
  source_type: "internal" | "external";
  url: string;
  title: string;
  summary?: string;
  text: string;
  chunk_index: number;
  file_path?: string;
  fetched_at?: number;
  /** BM25 词频（{ term: tf }），用于运行时 BM25 计算 */
  termFreq?: Record<string, number>;
}

/** 单条向量 */
export interface VectorRecord {
  id: string;
  values: number[];
  metadata: VectorMetadata;
}

/** chunk 函数选项 */
export interface ChunkOptions {
  chunkSize?: number;
  overlap?: number;
  minChunkSize?: number;
}

/** 构建摘要（写 .cache/embed-summary.json） */
export interface EmbedSummary {
  started_at: string;
  finished_at?: string;
  internal: {
    docs: number;
    chunks: number;
    errors: Array<{ url: string; error: string }>;
  };
  external: {
    links: number;
    fetched: number;
    cached: number;
    chunks: number;
    errors: Array<{ url: string; error: string }>;
  };
}

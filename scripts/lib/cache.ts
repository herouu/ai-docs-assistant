/**
 * 外站抓取缓存（本地 JSON 文件）
 *
 * 用途：构建脚本抓取外站后存到这里，下次构建优先用缓存。
 * 存储路径：.cache/external-docs/{urlHash}.json（git ignore）
 *
 * 局限：
 * - 只在本地机器有效，换机器构建会重新抓
 * - 大规模外站缓存可自行替换为 Cloudflare KV / R2
 */

import { createHash } from "crypto";
import { existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync, rmSync } from "fs";
import { resolve, dirname } from "path";
import type { ExternalDoc } from "./types";

const CACHE_DIR = resolve(process.cwd(), ".cache/external-docs");

function urlHash(url: string): string {
  return createHash("sha256").update(url).digest("hex").slice(0, 16);
}

function cachePath(url: string): string {
  return resolve(CACHE_DIR, `${urlHash(url)}.json`);
}

function ensureDir(file: string): void {
  const dir = dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
}

/** 从本地缓存读取 */
export async function getExternalCache(url: string): Promise<ExternalDoc | null> {
  const local = cachePath(url);
  if (existsSync(local)) {
    try {
      return JSON.parse(readFileSync(local, "utf8")) as ExternalDoc;
    } catch {
      return null;
    }
  }
  return null;
}

/** 写入本地缓存 */
export async function putExternalCache(url: string, record: ExternalDoc): Promise<void> {
  const local = cachePath(url);
  ensureDir(local);
  writeFileSync(local, JSON.stringify(record, null, 2), "utf8");
}

/** 删除指定 URL 的缓存（强制重抓） */
export async function deleteExternalCache(url: string): Promise<void> {
  const local = cachePath(url);
  if (existsSync(local)) {
    unlinkSync(local);
  }
}

/** 清空整个缓存目录 */
export function clearAllCache(): void {
  if (existsSync(CACHE_DIR)) {
    rmSync(CACHE_DIR, { recursive: true, force: true });
  }
}

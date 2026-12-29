/**
 * 扫描文档目录下的 markdown 文件：
 * - collectInternalDocs：收集用于入库的内部文档
 * - collectExternalLinks：提取带 🤖 或 {.ai-ref} 标记的外链
 *
 * 目录配置（环境变量）：
 *   DOCS_DIR             文档根目录，默认 "docs"
 *   DOCS_IGNORE          忽略的子目录（逗号分隔），默认 ".vitepress,@pages,node_modules"
 *   EXTERNAL_LINK_GLOBS  额外扫描外链的 glob（逗号分隔）
 *                        默认 "<DOCS_DIR>/.vitepress/data/**\/*.md"
 */

import { readFile } from "fs/promises";
import { resolve, relative, sep, posix } from "path";
import { glob } from "glob";
import type { ExternalLink, InternalDoc } from "./types";

function normalizeDir(dir: string): string {
  return dir.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

export const DOCS_DIR = normalizeDir(process.env.DOCS_DIR || "docs");
const DOCS_ROOT = resolve(process.cwd(), DOCS_DIR);

const IGNORED_DIRS = (process.env.DOCS_IGNORE || ".vitepress,@pages,node_modules")
  .split(",")
  .map((s) => s.trim().replace(/^\/+|\/+$/g, ""))
  .filter(Boolean);

function docsIgnorePatterns(): string[] {
  return [
    ...IGNORED_DIRS.map((dir) => `${DOCS_DIR}/${dir}/**`),
    "**/node_modules/**",
  ];
}

function externalLinkGlobs(): string[] {
  const configured = process.env.EXTERNAL_LINK_GLOBS;
  if (configured !== undefined) {
    return configured
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [`${DOCS_DIR}/.vitepress/data/**/*.md`];
}

/** 把文件路径转成站内 URL（保留数字前缀如 "01.文档/"、去 .md、加 leading slash） */
export function fileToUrl(filePath: string): string {
  const rel = relative(DOCS_ROOT, filePath).split(sep).join(posix.sep);
  const url = "/" + rel.replace(/\.md$/, "");
  return url.replace(/\/index$/, "/");
}

/** 提取 markdown 正文（去 frontmatter） */
export function extractMarkdownBody(content: string): string {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
}

/**
 * 提取外链：匹配 [text](url) 🤖  或 [text](url){.ai-ref}
 */
export async function collectExternalLinks(): Promise<ExternalLink[]> {
  const baseFiles = await glob(`${DOCS_DIR}/**/*.md`, {
    cwd: process.cwd(),
    ignore: docsIgnorePatterns(),
    nodir: true,
  });

  const extraGlobs = externalLinkGlobs();
  const extraFiles = extraGlobs.length
    ? await glob(extraGlobs, {
        cwd: process.cwd(),
        ignore: ["**/node_modules/**"],
        nodir: true,
      })
    : [];

  const allFiles = Array.from(new Set([...baseFiles, ...extraFiles]));
  const linksMap = new Map<string, ExternalLink>();

  // 匹配格式：[label](url) 🤖  或 [label](url){.ai-ref}
  const regex = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)\s*(?:\{?\.ai-ref\}?|🤖)/g;

  for (const f of allFiles) {
    const abs = resolve(process.cwd(), f);
    const content = await readFile(abs, "utf8");
    const fileUrl = fileToUrl(abs);
    let m: RegExpExecArray | null;
    while ((m = regex.exec(content))) {
      const [, label, url] = m;
      const norm = normalizeUrl(url);
      if (!linksMap.has(norm)) {
        linksMap.set(norm, {
          url: norm,
          original: url,
          label,
          fromFile: f,
          fromUrl: fileUrl,
        });
      }
    }
  }

  return Array.from(linksMap.values());
}

/** URL 规范化：去 utm 参数、去 fragment、统一小写 host */
export function normalizeUrl(url: string): string {
  try {
    const u = new URL(url);
    const dropParams = [
      "utm_source",
      "utm_medium",
      "utm_campaign",
      "utm_term",
      "utm_content",
      "ref",
    ];
    dropParams.forEach((p) => u.searchParams.delete(p));
    u.hash = "";
    // 去尾部斜杠（保留根路径的 /，且不影响 query string）
    if (u.pathname.length > 1) {
      u.pathname = u.pathname.replace(/\/+$/, "") || "/";
    }
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * 收集所有需要入库的内部 markdown
 */
export async function collectInternalDocs(): Promise<InternalDoc[]> {
  const files = await glob(`${DOCS_DIR}/**/*.md`, {
    cwd: process.cwd(),
    ignore: docsIgnorePatterns(),
    nodir: true,
  });

  const docs: InternalDoc[] = [];
  for (const f of files) {
    const abs = resolve(process.cwd(), f);
    const content = await readFile(abs, "utf8");
    const url = fileToUrl(abs);

    // 提取 frontmatter 字段（title / description / desc）
    const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    const fmBlock = fmMatch?.[1] ?? "";
    const fmValue = (key: string): string | undefined =>
      fmBlock.match(new RegExp(`^${key}:\\s*["']?([^"'\\r\\n]+)["']?`, "m"))?.[1]?.trim();

    // 剥离代码块后再找 H1，避免代码块内 "# 注释" 被误当标题
    const withoutCode = content.replace(/```[\s\S]*?```/g, "");
    const title = fmValue("title") || withoutCode.match(/^#\s+(.+)$/m)?.[1] || url;
    const summary = fmValue("description") ?? fmValue("desc");

    // 跳过主页与 Teek 页面
    if (url === "/" || url.includes("@pages")) continue;

    docs.push({
      absPath: abs,
      relPath: f,
      url,
      title,
      summary,
      content: extractMarkdownBody(content),
    });
  }
  return docs;
}

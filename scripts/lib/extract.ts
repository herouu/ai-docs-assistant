/**
 * HTML → Markdown 提取
 * 使用 jsdom + @mozilla/readability + turndown
 */

import { Readability } from "@mozilla/readability";
import { JSDOM, VirtualConsole } from "jsdom";
import TurndownService from "turndown";
import type { ExtractResult } from "./types";

const turndown = new TurndownService({
  headingStyle: "atx",
  codeBlockStyle: "fenced",
  bulletListMarker: "-",
  emDelimiter: "_",
});

// 移除无用元素
turndown.remove([
  "script",
  "style",
  "noscript",
  "iframe",
  "nav",
  "footer",
  "header",
  "aside",
  "form",
  "button",
  "svg",
] as unknown as (keyof HTMLElementTagNameMap)[]);

/**
 * 从 HTML 提取正文
 * @param html  HTML 字符串
 * @param url  用于 jsdom/Readability 内部解析相对链接
 */
export async function extractMainContent(
  html: string,
  url: string
): Promise<ExtractResult> {
  const virtualConsole = new VirtualConsole();
  // 屏蔽 jsdom 的噪音日志
  for (const m of ["error", "warn", "log", "info", "debug"] as const) {
    virtualConsole.on(m, () => {});
  }

  let title = "";
  let markdown = "";

  try {
    const dom = new JSDOM(html, {
      url,
      virtualConsole,
      pretendToBeVisual: true,
    });

    // 移除无用元素（在 Readability 之前先减负）
    const removeSelectors = [
      "script", "style", "noscript", "iframe", "nav",
      "footer", "header", "aside", "form", "button", "svg",
      "[role=navigation]", "[role=banner]", "[role=contentinfo]",
      ".advertisement", ".ads", ".sidebar", ".menu", ".nav",
    ];
    dom.window.document
      .querySelectorAll(removeSelectors.join(","))
      .forEach((el) => el.remove());

    const reader = new Readability(dom.window.document, {
      charThreshold: 200,
      keepClasses: false,
      debug: false,
    });
    const article = reader.parse();
    if (article?.content) {
      title = article.title || "";
      markdown = turndown.turndown(article.content);
    }
  } catch (e) {
    console.warn(`[extract] Readability failed for ${url}: ${(e as Error).message}`);
  }

  // 降级：如果 Readability 没产出有效内容，直接取 body 文本
  if (!markdown || markdown.length < 200) {
    try {
      const dom = new JSDOM(html, { url, virtualConsole });
      title = title || dom.window.document.title || "";
      const removeSelectors = ["script", "style", "noscript", "iframe", "nav", "footer", "header", "aside"];
      dom.window.document
        .querySelectorAll(removeSelectors.join(","))
        .forEach((el) => el.remove());
      const main =
        dom.window.document.querySelector("main, article") ||
        dom.window.document.body;
      markdown =
        main?.textContent?.replace(/\s{3,}/g, "\n\n")?.trim() || "";
    } catch (e) {
      console.warn(`[extract] fallback failed for ${url}: ${(e as Error).message}`);
    }
  }

  return { title, markdown, contentLength: markdown.length };
}

import type { AiAssistantConfig } from "../../widget/types";

/**
 * 前端配置示例：与 widget/AiChat.vue 的 props 一一对应。
 * 复制到宿主项目的 theme 配置中，并改成你的 Worker 地址与站点文案。
 */
export const aiConfig: AiAssistantConfig = {
  // dev 指向本地 wrangler dev；生产构建用线上 Worker
  endpoint: import.meta.env.DEV
    ? "http://localhost:8787"
    : "https://ai-docs-assistant.<你的子域>.workers.dev",
  enabled: true,
  title: "文档 AI 助手",
  welcome: "👋 你好！我是基于本站内容的 AI 助手。",
  suggestions: [
    "站内有哪些入门文章？",
    "如何部署这个项目？",
  ],
  storageKey: "my-docs-ai-history",
  hideOnHome: true,
};

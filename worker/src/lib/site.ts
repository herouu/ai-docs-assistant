/**
 * 站点信息配置：从环境变量读取，供 prompt / 工具描述 / 寒暄回复使用。
 */
import type { Env } from "../types";

export interface SiteConfig {
  name: string;
  url: string;
  intro: string;
}

export function getSiteConfig(env: Env): SiteConfig {
  const name = env.SITE_NAME?.trim() || "文档站";
  const url = env.SITE_URL?.trim() || "";
  const intro =
    env.SITE_INTRO?.trim() ||
    `这是一个技术文档站，内容涵盖前端、后端、运维、AI、数据库等领域。`;
  return { name, url, intro };
}

/** 站点名称 + URL 的展示文本 */
export function formatSiteAnchor(site: SiteConfig): string {
  return site.url ? `${site.name}（${site.url}）` : site.name;
}

/** 寒暄快路径的默认回复（可用 CHITCHAT_REPLY 覆盖） */
export function buildChitchatReply(env: Env, site: SiteConfig): string {
  if (env.CHITCHAT_REPLY?.trim()) return env.CHITCHAT_REPLY.trim();
  return `你好呀！我是${site.name}的 AI 助手 😊。技术问题我可以帮你查资料、给方案；其他话题也可以随便聊～请问有什么想了解的？`;
}

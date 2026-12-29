/**
 * CORS 处理 + 限流
 */

import type { Env } from "../types";

const RATE_LIMIT_BUCKET = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_MAX = 30;        // 每窗口最多请求数
const RATE_LIMIT_WINDOW = 60_000; // 1 分钟窗口

/** dev 环境白名单：任意端口的 localhost / 127.0.0.1 / 局域网 IP */
const DEV_ORIGIN_REGEX =
  /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$|^http:\/\/192\.168\.\d+\.\d+(:\d+)?$/;

function isLocalRequestUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "[::1]" ||
      /^10\.\d+\.\d+\.\d+$/.test(host) ||
      /^192\.168\.\d+\.\d+$/.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)
    );
  } catch {
    return false;
  }
}

/**
 * 计算当前请求允许的 Origin 列表。
 * 仅当 Worker 自身运行在本地地址（wrangler dev）时，才额外放行 localhost / 局域网 Origin；
 * 生产环境（workers.dev 或自定义域名）不会放行开发 Origin。
 */
export function resolveAllowedOrigin(req: Request, allowed: string): string {
  const origin = req.headers.get("origin") || "";
  if (!isLocalRequestUrl(req.url) || !DEV_ORIGIN_REGEX.test(origin)) {
    return allowed;
  }
  const list = (allowed || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.includes("*") || list.includes(origin)) return allowed;
  return allowed ? `${allowed},${origin}` : origin;
}

/**
 * 判断请求 origin 是否被允许
 */
export function isAllowedOrigin(origin: string, allowed: string): boolean {
  const allowedList = (allowed || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (allowedList.includes("*") || allowedList.includes(origin)) return true;
  return false;
}

/**
 * 构造 CORS 响应头。
 * 只在 origin 通过校验时设置 Access-Control-Allow-Origin，否则不设（浏览器会拒）。
 */
export function corsHeaders(origin: string, allowedOrigin: string): Headers {
  const headers = new Headers();
  if (isAllowedOrigin(origin, allowedOrigin)) {
    // 回显请求的 origin（不能用 *，因为前端带 credentials / 不一定）
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Access-Control-Allow-Credentials", "true");
  }
  headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  headers.set("Access-Control-Max-Age", "86400");
  headers.set("Vary", "Origin");
  return headers;
}

/**
 * OPTIONS 预检响应
 * - origin 通过 → 204 + CORS 头
 * - origin 不通过 → 403（不带 CORS 头，浏览器会拒）
 */
export function preflight(req: Request, allowedOrigin: string): Response {
  const origin = req.headers.get("origin") || "";
  if (!isAllowedOrigin(origin, allowedOrigin)) {
    return new Response("forbidden origin", { status: 403 });
  }
  return new Response(null, {
    status: 204,
    headers: corsHeaders(origin, allowedOrigin),
  });
}

/**
 * 基于 IP 的限流。
 * - 优先使用 Cloudflare Rate Limiting 绑定（RATE_LIMITER）：多实例 / 分布式安全，
 *   返回的 `retryAfter` 为窗口秒数（period）。
 * - 未配置 binding（本地 dev / wrangler 未部署该绑定）时回退到 in-memory 实现
 *   （单实例有效，仅作兜底）。
 */
export async function rateLimit(
  ip: string,
  env?: Env
): Promise<{ ok: boolean; retryAfter: number }> {
  // 1) Cloudflare Rate Limiting（推荐，多实例安全）
  if (env?.RATE_LIMITER) {
    try {
      const outcome = await env.RATE_LIMITER.limit({ key: ip });
      return { ok: outcome.success, retryAfter: outcome.success ? 0 : 60 };
    } catch (e) {
      // binding 调用失败时回退 in-memory，避免请求被硬失败
      console.error("RATE_LIMITER.limit failed, fallback to in-memory", e);
    }
  }

  // 2) in-memory 兜底（dev 环境 / 未配置 binding）
  const now = Date.now();
  // 防止长期运行积累大量过期 IP 记录
  if (RATE_LIMIT_BUCKET.size > 1000) {
    for (const [key, value] of RATE_LIMIT_BUCKET) {
      if (value.resetAt < now) RATE_LIMIT_BUCKET.delete(key);
    }
  }
  const entry = RATE_LIMIT_BUCKET.get(ip);

  if (!entry || entry.resetAt < now) {
    RATE_LIMIT_BUCKET.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW });
    return { ok: true, retryAfter: 0 };
  }

  entry.count += 1;
  if (entry.count > RATE_LIMIT_MAX) {
    return { ok: false, retryAfter: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { ok: true, retryAfter: 0 };
}

/**
 * 解析客户端 IP。
 * - prod：优先 `cf-connecting-ip`，回退 `x-forwarded-for` 首段。
 * - dev / 本地（没有上述头）：回退到字面量 `"local"`，所有本地请求共享同一
 *   限流桶（dev 单机访问，行为宽松，可接受）；不要再 fallback 到 `"unknown"`，
 *   否则会与线上"无头请求"共桶、互相误伤。
 */
export function clientIp(req: Request): string {
  return (
    req.headers.get("cf-connecting-ip") ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "local"
  );
}
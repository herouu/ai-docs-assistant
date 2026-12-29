/**
 * 礼貌抓取：带 UA、重试、If-Modified-Since、Last-Modified 解析
 */

const SITE_URL = process.env.SITE_URL || "";
const CRAWLER_NAME = process.env.CRAWLER_NAME || "ai-docs-assistant";
const UA =
  process.env.CRAWLER_USER_AGENT ||
  `${CRAWLER_NAME}/1.0${SITE_URL ? ` (+${SITE_URL})` : ""} AI-content-indexer`;
const DEFAULT_MIN_INTERVAL_MS = 500;

let minIntervalMs = DEFAULT_MIN_INTERVAL_MS;
let lastFetchAt = 0;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function politeDelay(): Promise<void> {
  const now = Date.now();
  const diff = now - lastFetchAt;
  if (diff < minIntervalMs) {
    await sleep(minIntervalMs - diff);
  }
  lastFetchAt = Date.now();
}

export function setInterval(ms: number): number {
  const prev = minIntervalMs;
  minIntervalMs = ms;
  return prev;
}

/**
 * 带指数退避的重试 fetch
 */
export async function fetchWithRetry(
  url: string,
  options: RequestInit = {},
  maxRetries = 2
): Promise<Response> {
  let lastErr: Error | undefined;
  for (let i = 0; i <= maxRetries; i++) {
    await politeDelay();
    try {
      const resp = await fetch(url, {
        ...options,
        headers: {
          "User-Agent": UA,
          Accept: "text/html,application/xhtml+xml",
          ...(options.headers as Record<string, string> | undefined),
        },
      });
      // 429/5xx 重试
      if (resp.status === 429 || (resp.status >= 500 && resp.status < 600)) {
        lastErr = new Error(`HTTP ${resp.status}`);
        if (i < maxRetries) {
          await sleep(Math.min(2000 * 2 ** i, 8000));
          continue;
        }
      }
      return resp;
    } catch (e) {
      lastErr = e instanceof Error ? e : new Error(String(e));
      if (i < maxRetries) {
        await sleep(Math.min(2000 * 2 ** i, 8000));
        continue;
      }
    }
  }
  throw lastErr || new Error("fetch failed");
}

/** 从 Response 头解析 Last-Modified */
export function parseLastModified(resp: Response): number | null {
  const lm = resp.headers.get("last-modified");
  if (!lm) return null;
  const t = Date.parse(lm);
  return Number.isFinite(t) ? t : null;
}

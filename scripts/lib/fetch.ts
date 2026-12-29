/**
 * 礼貌抓取：带 UA、重试、超时、大小限制、If-Modified-Since、Last-Modified 解析。
 *
 * 安全限制：
 * - 仅允许 http/https
 * - 拒绝 localhost / 内网 / 保留地址（包括 DNS 解析结果，防 SSRF）
 * - 手动处理重定向并逐跳校验目标地址，最多 3 跳
 * - 响应体默认上限 5MB，读取超时默认 15s（可用 FETCH_TIMEOUT_MS 覆盖）
 */

import { lookup } from "dns/promises";
import { isIP } from "net";

const SITE_URL = process.env.SITE_URL || "";
const CRAWLER_NAME = process.env.CRAWLER_NAME || "ai-docs-assistant";
const UA =
  process.env.CRAWLER_USER_AGENT ||
  `${CRAWLER_NAME}/1.0${SITE_URL ? ` (+${SITE_URL})` : ""} AI-content-indexer`;
const DEFAULT_MIN_INTERVAL_MS = 500;
const FETCH_TIMEOUT_MS = Number.parseInt(process.env.FETCH_TIMEOUT_MS || "15000", 10) || 15000;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const MAX_REDIRECTS = 3;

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

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIP(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isPrivateIPv4(ip);
  if (family === 6) {
    const lower = ip.toLowerCase();
    if (lower === "::" || lower === "::1") return true;
    if (
      lower.startsWith("fe80:") ||
      lower.startsWith("fc") ||
      lower.startsWith("fd")
    ) {
      return true;
    }
    const mapped = lower.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateIPv4(mapped[1]);
    // 只允许 2000::/3 全球单播地址
    return !/^[23][0-9a-f]{3}:/.test(lower);
  }
  return true;
}

async function assertPublicHttpUrl(raw: string): Promise<URL> {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`invalid url: ${raw}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error(`unsupported scheme: ${u.protocol}`);
  }
  const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new Error(`blocked host: ${u.hostname}`);
  }
  if (isIP(host)) {
    if (isPrivateIP(host)) throw new Error(`blocked private ip: ${u.hostname}`);
    return u;
  }
  let addrs: Array<{ address: string }>;
  try {
    addrs = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new Error(`dns lookup failed: ${host}`);
  }
  if (!addrs.length) throw new Error(`dns empty: ${host}`);
  for (const a of addrs) {
    if (isPrivateIP(a.address)) {
      throw new Error(`blocked private dns answer: ${host} -> ${a.address}`);
    }
  }
  return u;
}

async function fetchWithRedirects(
  rawUrl: string,
  options: RequestInit
): Promise<Response> {
  let current = rawUrl;
  let lastResp: Response | null = null;
  for (let redirectCount = 0; redirectCount <= MAX_REDIRECTS; redirectCount++) {
    const safeUrl = await assertPublicHttpUrl(current);
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), FETCH_TIMEOUT_MS);
    let resp: Response;
    try {
      resp = await fetch(safeUrl, {
        ...options,
        redirect: "manual",
        headers: {
          "User-Agent": UA,
          Accept: "text/html,application/xhtml+xml",
          ...(options.headers as Record<string, string> | undefined),
        },
        signal: abort.signal,
      });
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") {
        throw new Error(`fetch timeout after ${FETCH_TIMEOUT_MS}ms: ${safeUrl.hostname}`);
      }
      throw e;
    } finally {
      clearTimeout(timer);
    }

    if (resp.status >= 300 && resp.status < 400) {
      lastResp = resp;
      const loc = resp.headers.get("location");
      if (!loc) return resp;
      current = new URL(loc, safeUrl).toString();
      continue;
    }
    return resp;
  }
  throw new Error(`too many redirects: ${lastResp?.status ?? ""}`);
}

/**
 * 带指数退避的重试 fetch（含 SSRF 校验、超时、重定向逐跳校验）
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
      const resp = await fetchWithRedirects(url, options);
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
      // URL 安全校验失败不重试
      if (/^(invalid url|unsupported scheme|blocked |dns )/.test(lastErr.message)) {
        throw lastErr;
      }
      if (i < maxRetries) {
        await sleep(Math.min(2000 * 2 ** i, 8000));
        continue;
      }
    }
  }
  throw lastErr || new Error("fetch failed");
}

/** 受限读取响应文本：限制最大字节数与读取超时，避免恶意页面耗尽构建内存 */
export async function readResponseText(
  resp: Response,
  maxBytes = MAX_RESPONSE_BYTES
): Promise<string> {
  const lenHeader = resp.headers.get("content-length");
  if (lenHeader && Number(lenHeader) > maxBytes) {
    await resp.body?.cancel().catch(() => {});
    throw new Error(`response too large: content-length ${lenHeader}`);
  }
  if (!resp.body) return "";

  const reader = resp.body.getReader();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    reader.cancel().catch(() => {});
  }, FETCH_TIMEOUT_MS);

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`response too large: >${maxBytes} bytes`);
      }
      chunks.push(value);
    }
  } catch (e) {
    if (timedOut) throw new Error(`response read timeout after ${FETCH_TIMEOUT_MS}ms`);
    throw e;
  } finally {
    clearTimeout(timer);
  }
  if (timedOut) throw new Error(`response read timeout after ${FETCH_TIMEOUT_MS}ms`);

  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(buf);
}

/** 从 Response 头解析 Last-Modified */
export function parseLastModified(resp: Response): number | null {
  const lm = resp.headers.get("last-modified");
  if (!lm) return null;
  const t = Date.parse(lm);
  return Number.isFinite(t) ? t : null;
}

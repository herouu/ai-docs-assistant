/**
 * 多轮会话持久化（KV）
 *
 * 复用现有 DAILY_BUDGET namespace，key 前缀 `sess:*` 与预算计数 `budget:*` 互不干扰：
 * - `sess:<sid>:history`  JSON 数组，最近 N 轮对话消息（user + assistant 成对）
 * - `sess:<sid>:readUrls` JSON 数组，已推荐过的 URL 列表（追问降权用）
 *
 * 约束：
 * - 所有 KV 读写最多重试 1 次；重试后仍失败则 throw（由调用方决定降级策略），不静默吞掉
 * - 未配置 DAILY_BUDGET binding（本地 dev）时 fail-open，不阻塞请求（与 budget.ts 一致）
 */

import type { Env, StoredMessage } from "../types";

/** 会话历史保留的最大轮数（每轮 = 1 条 user + 1 条 assistant） */
export const SESSION_MAX_ROUNDS = 10;
/** readUrls 保留的最大数量 */
export const READ_URLS_MAX = 100;

function historyKey(sessionId: string): string {
  return `sess:${sessionId}:history`;
}

function readUrlsKey(sessionId: string): string {
  return `sess:${sessionId}:readUrls`;
}

/**
 * ★ KV 操作统一包装：首次失败重试 1 次，再次失败 throw（不静默吞掉）。
 */
async function withRetry<T>(op: () => Promise<T>): Promise<T> {
  try {
    return await op();
  } catch (e) {
    console.warn(`[session] kv op failed, retry once: ${String(e)}`); // ★
    return await op();
  }
}

/**
 * 读取会话历史（最近 SESSION_MAX_ROUNDS 轮）。
 * @returns 无历史 / 无 binding / 解析失败时返回 []
 */
export async function loadHistory(
  env: Env,
  sessionId: string
): Promise<StoredMessage[]> {
  const kv = env.DAILY_BUDGET;
  if (!kv) return []; // fail-open：无 binding（dev）视为无历史

  const raw = await withRetry(() => kv.get(historyKey(sessionId)));
  if (!raw) return [];

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((m): m is StoredMessage => {
      const item = m as Partial<StoredMessage> | null;
      return (
        !!item &&
        (item.role === "user" || item.role === "assistant") &&
        typeof item.content === "string"
      );
    });
  } catch {
    console.warn(
      `[session] history parse failed, ignore: ${historyKey(sessionId)}`
    ); // ★
    return [];
  }
}

/**
 * 追加一批消息并裁剪到 SESSION_MAX_ROUNDS 轮，一次 RMW 完成。
 * ⚠️ 读-改-写非原子：极端并发下可能丢消息（与 budget.ts 的软上限取舍一致，个人站点可接受）。
 *
 * ★ Oracle P1-3：批量版本替代每条一次的 RMW，把 KV 操作从 2~4 次压到 1~2 次。
 */
export async function appendHistory(
  env: Env,
  sessionId: string,
  msgs: StoredMessage[]
): Promise<void> {
  if (msgs.length === 0) return;
  const kv = env.DAILY_BUDGET;
  if (!kv) return; // fail-open：无 binding（dev）不持久化
  const prev = await loadHistory(env, sessionId);
  const next = [...prev, ...msgs].slice(-SESSION_MAX_ROUNDS * 2);
  await withRetry(() => kv.put(historyKey(sessionId), JSON.stringify(next)));
}

/**
 * 读取已推荐 URL 列表。
 * @returns 无记录 / 无 binding / 解析失败时返回 []
 */
export async function loadReadUrls(
  env: Env,
  sessionId: string
): Promise<string[]> {
  const kv = env.DAILY_BUDGET;
  if (!kv) return [];

  const raw = await withRetry(() => kv.get(readUrlsKey(sessionId)));
  if (!raw) return [];

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((u): u is string => typeof u === "string");
  } catch {
    console.warn(
      `[session] readUrls parse failed, ignore: ${readUrlsKey(sessionId)}`
    ); // ★
    return [];
  }
}

/**
 * 合并去重后写回已推荐 URL 列表，最多保留最近 READ_URLS_MAX 个。
 */
export async function markReadUrls(
  env: Env,
  sessionId: string,
  urls: string[]
): Promise<void> {
  const kv = env.DAILY_BUDGET;
  if (!kv) return;

  const prev = await loadReadUrls(env, sessionId);
  const seen = new Set(prev);
  for (const u of urls) {
    const url = String(u ?? "").trim();
    if (url) seen.add(url);
  }
  // Set 保持插入顺序，slice 尾部即"最近"加入的
  const next = [...seen].slice(-READ_URLS_MAX);
  await withRetry(() => kv.put(readUrlsKey(sessionId), JSON.stringify(next)));
}

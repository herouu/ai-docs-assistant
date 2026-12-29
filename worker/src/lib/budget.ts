/**
 * 每日全局预算（KV 计数器）
 *
 * 目标：避免 LLM 调用烧光账户。按"调用次数"计数（每次调用前 +1），
 * 不读取真实 token 用量，避免依赖 model usage 字段。
 *
 * KV key：`budget:YYYY-MM-DD`（UTC 日期），每次 put 都带 expiration（明天 0 点 UTC）。
 * 未配置 DAILY_BUDGET binding（dev / 未部署）时 fail-open，不阻塞请求。
 */

import type { Env } from "../types";

/** 每日预算上限默认值：LLM 调用次数（可用 DAILY_BUDGET_LIMIT 环境变量覆盖） */
export const DAILY_BUDGET_LIMIT = 500;

export function getDailyBudgetLimit(env: Env): number {
  const raw = env.DAILY_BUDGET_LIMIT;
  if (!raw) return DAILY_BUDGET_LIMIT;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return DAILY_BUDGET_LIMIT;
  return n;
}

/** 今日 UTC 日期 key，如 budget:2026-08-14 */
function todayKey(date = new Date()): string {
  return `budget:${date.toISOString().slice(0, 10)}`;
}

/** 明天 0 点 UTC 的 unix 秒（作为 KV expiration） */
function tomorrowUtcEpoch(date = new Date()): number {
  const next = new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1)
  );
  return Math.floor(next.getTime() / 1000);
}

/**
 * 检查 + 增加今日预算用量。
 *
 * 流程：get 今日计数 → 不存在则视为 0（写入时带明天 0 点过期）→
 *       若 count + cost > LIMIT 返回 { ok: false } → 否则 put 累加。
 *
 * ⚠️ 软上限：get → 判断 → put 非原子，并发下可能存在少量"软突破"
 * （N 个并发请求同时读到相同 count，各 +1 后都 put 成功，实际多消耗 N-1 次）。
 * 这是有意为之的务实取舍：前置的 IP 限流（RATE_LIMITER，30 次/分钟）已经把并发
 * 收敛到单 IP ≤ 30 次/分钟，实际单日最多约 43200 次、且不可能触达预算上限，
 * 软突破对账单影响可忽略；不做 KV 乐观锁可避免引入复杂度。
 *
 * @returns `{ ok, remaining, limit }`
 *   - ok: 本次消耗是否被允许
 *   - remaining: 剩余可用次数（fail-open 时 Infinity）
 *   - limit: 每日上限
 */
/** 只检查预算是否充足，不写入计数（用于进入检索/embedding 前的快速拦截） */
export async function checkBudget(
  env: Env,
  cost = 1
): Promise<{ ok: boolean; remaining: number; limit: number }> {
  const limit = getDailyBudgetLimit(env);
  if (!env.DAILY_BUDGET) {
    return { ok: true, remaining: Infinity, limit };
  }
  try {
    const raw = await env.DAILY_BUDGET.get(todayKey());
    const count = raw ? parseInt(raw, 10) || 0 : 0;
    return {
      ok: count + cost <= limit,
      remaining: Math.max(0, limit - count),
      limit,
    };
  } catch (e) {
    console.error("checkBudget failed, fail-open", e);
    return { ok: true, remaining: Infinity, limit };
  }
}

export async function consumeBudget(
  env: Env,
  cost: number
): Promise<{ ok: boolean; remaining: number; limit: number }> {
  const limit = getDailyBudgetLimit(env);
  // fail-open：dev / 未配置 binding 不阻塞
  if (!env.DAILY_BUDGET) {
    return { ok: true, remaining: Infinity, limit };
  }

  const key = todayKey();
  const expiration = tomorrowUtcEpoch();

  try {
    const raw = await env.DAILY_BUDGET.get(key);
    const count = raw ? parseInt(raw, 10) || 0 : 0;

    if (count + cost > limit) {
      return {
        ok: false,
        remaining: Math.max(0, limit - count),
        limit,
      };
    }

    const next = count + cost;
    await env.DAILY_BUDGET.put(key, String(next), { expiration });
    return {
      ok: true,
      remaining: limit - next,
      limit,
    };
  } catch (e) {
    // KV 读写失败时 fail-open，避免把整条请求打挂
    console.error("consumeBudget failed, fail-open", e);
    return { ok: true, remaining: Infinity, limit };
  }
}

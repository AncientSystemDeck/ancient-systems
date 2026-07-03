/**
 * ratelimit.ts
 *
 * Atomic check-and-increment rate limiter backed by Upstash Redis.
 *
 * Uses a single EVAL call with a Lua script to guarantee atomicity:
 * no race condition between the GET and the INCR. The script:
 *   - Initialises the key to 1 if it doesn't exist (with EX set)
 *   - Increments if below the limit
 *   - Returns [allowed (0|1), remaining]
 *
 * Key schema:
 *   rl:cliniko:day   — 96 calls/day  (poll every 15 min)
 *   rl:gmail:day     — 144 calls/day (poll every 10 min)
 *   rl:gc:day        — 4 calls/day   (strict GoCardless limit)
 *   rl:ip:{hash}     — 60 calls/5min (per-IP burst protection)
 */

import type { RateLimitResult } from "../types";

/**
 * Minimal Redis interface needed by this module.
 * Accepts any client that supports eval() with Upstash-style args.
 */
export interface RateLimitRedis {
  eval(
    script: string,
    keys: string[],
    args: string[]
  ): Promise<unknown>;
}

/**
 * Lua script executed atomically on the Redis server.
 *
 * KEYS[1] = the rate-limit key (e.g. "rl:gc:day")
 * ARGV[1] = limit  (integer, max calls in window)
 * ARGV[2] = window (integer, TTL in seconds)
 *
 * Returns: [1, remaining] if allowed, [0, 0] if limit reached.
 */
const RATE_LIMIT_SCRIPT = `
local key    = KEYS[1]
local limit  = tonumber(ARGV[1])
local window = tonumber(ARGV[2])

local current = redis.call("GET", key)

if current == false then
  redis.call("SET", key, "1", "EX", window)
  return {1, limit - 1}
end

current = tonumber(current)

if current >= limit then
  return {0, 0}
end

local next = redis.call("INCR", key)
return {1, limit - next}
`.trim();

/**
 * Atomically checks the rate limit for `key` and increments the counter.
 *
 * @param redis   - Redis client with an `eval()` method
 * @param key     - Rate-limit key (e.g. "rl:gc:day")
 * @param limit   - Maximum allowed calls in the window
 * @param windowSec - Window duration in seconds (used as key TTL)
 * @returns       `{ allowed: boolean, remaining: number }`
 */
export async function checkAndIncrement(
  redis: RateLimitRedis,
  key: string,
  limit: number,
  windowSec: number
): Promise<RateLimitResult> {
  const result = (await redis.eval(
    RATE_LIMIT_SCRIPT,
    [key],
    [String(limit), String(windowSec)]
  )) as [number, number];

  const [allowed, remaining] = result;

  return {
    allowed:   allowed === 1,
    remaining: Math.max(0, remaining),
  };
}

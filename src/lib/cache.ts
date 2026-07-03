/**
 * cache.ts
 *
 * Thin read/write helpers for Upstash Redis cache.
 *
 * readCache()  — pipeline GET + TTL in one round-trip; returns parsed value + age
 * writeCache() — JSON-serialises the value and calls SET EX
 * createRedis() — factory that creates an Upstash Redis REST client
 *
 * Key TTL reference (used to compute age from remaining TTL):
 *   as:appointments  900  s
 *   as:replies       600  s
 *   as:income        3600 s
 *   gmail:*          3300 s
 *   gc:access_token  82800 s
 *   gc:refresh_token 2419200 s
 *   rl:*:day         86400 s
 *   rl:ip:*          300 s
 */

import type { CacheResult, RedisClient, RedisPipeline } from "../types";

// ── TTL map ────────────────────────────────────────────────────────────────

/** Maximum TTL (seconds) per key prefix, used to derive `age`. */
const MAX_TTLS: Array<[RegExp, number]> = [
  [/^as:appointments/,  900],
  [/^as:replies/,       600],
  [/^as:income/,        3600],
  [/^gmail:/,           3300],
  [/^gc:access_token/,  82800],
  [/^gc:refresh_token/, 2419200],
  [/^rl:.+:day$/,       86400],
  [/^rl:ip:/,           300],
];

const DEFAULT_MAX_TTL = 900;

function maxTtlForKey(key: string): number {
  for (const [pattern, ttl] of MAX_TTLS) {
    if (pattern.test(key)) return ttl;
  }
  return DEFAULT_MAX_TTL;
}

// ── Redis client factory ───────────────────────────────────────────────────

/**
 * Creates a minimal Upstash Redis REST client.
 * Uses the HTTP REST API so it works in Cloudflare Workers (no TCP sockets).
 */
export function createRedis(url: string, token: string): RedisClient {
  async function command(cmd: unknown[]): Promise<unknown> {
    const res = await fetch(`${url}`, {
      method:  "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(cmd),
    });
    if (!res.ok) throw new Error(`Redis error: ${res.status}`);
    const json = (await res.json()) as { result: unknown; error?: string };
    if (json.error) throw new Error(`Redis error: ${json.error}`);
    return json.result;
  }

  // Pipeline implementation — batches commands, sends in one POST to /pipeline
  function pipeline(): RedisPipeline {
    const cmds: unknown[][] = [];
    const pipe: RedisPipeline = {
      get(key: string) {
        cmds.push(["GET", key]);
        return pipe;
      },
      ttl(key: string) {
        cmds.push(["TTL", key]);
        return pipe;
      },
      async exec() {
        const res = await fetch(`${url}/pipeline`, {
          method:  "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(cmds),
        });
        if (!res.ok) throw new Error(`Redis pipeline error: ${res.status}`);
        const results = (await res.json()) as Array<{ result: unknown; error?: string }>;
        return results.map((r) => [
          r.error ? new Error(r.error) : null,
          r.result,
        ]) as Array<[Error | null, unknown]>;
      },
    };
    return pipe;
  }

  return {
    get: (key) => command(["GET", key]) as Promise<string | null>,
    set: (key, value, opts) =>
      command(opts?.ex != null
        ? ["SET", key, value, "EX", opts.ex]
        : ["SET", key, value]
      ) as Promise<string>,
    eval: (script, keys, args) =>
      command(["EVAL", script, keys.length, ...keys, ...args]) as Promise<unknown>,
    pipeline,
  };
}

// ── Read ───────────────────────────────────────────────────────────────────

/**
 * Reads a cached value from Redis.
 * Uses a pipeline to fetch the value and its remaining TTL in one round-trip.
 *
 * Returns `null` on a miss. On a hit, returns the parsed value and computed
 * age (seconds since it was written = maxTTL − remainingTTL).
 */
export async function readCache<T>(
  redis: RedisClient,
  key: string
): Promise<CacheResult<T> | null> {
  const pipe = redis.pipeline();
  pipe.get(key);
  pipe.ttl(key);
  const results = await pipe.exec();
  const [, rawValue] = results?.[0] ?? [null, null];
  const [, rawTtl] = results?.[1] ?? [null, null];

  if (rawValue == null) return null;

  let value: T;
  try {
    value = JSON.parse(rawValue as string) as T;
  } catch {
    // Stored as a bare primitive string (e.g. a plain access token)
    value = rawValue as unknown as T;
  }
  const ttlLeft = (rawTtl as number) ?? 0;
  const maxTtl  = maxTtlForKey(key);
  const age     = Math.max(0, maxTtl - ttlLeft);

  return { value, age };
}

// ── Write ──────────────────────────────────────────────────────────────────

/**
 * Writes a value to Redis with an explicit TTL.
 * The value is JSON-serialised before storage so any type round-trips cleanly.
 */
export async function writeCache<T>(
  redis: RedisClient,
  key: string,
  value: T,
  ttlSeconds: number
): Promise<void> {
  await redis.set(key, JSON.stringify(value), { ex: ttlSeconds });
}

/**
 * ratelimit.test.ts
 *
 * Verifies the atomic check-and-increment rate limiter in lib/ratelimit.ts.
 * Redis is mocked. No network calls. The Lua eval() path is simulated
 * via a stateful mock that mirrors the script's check-then-increment logic.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { checkAndIncrement } from "../src/lib/ratelimit";

// ── Stateful Redis mock simulating the Lua script's behaviour ──────────────
function makeLuaMockRedis(initial: Record<string, number> = {}) {
  const counters = new Map<string, { value: number; limit: number }>();

  return {
    /**
     * eval() simulates the Lua atomic check-and-increment:
     *   - If key doesn't exist: set to 1, return [1, limit - 1]
     *   - If key >= limit: return [0, 0]
     *   - Otherwise: increment, return [1, limit - next]
     */
    eval: vi.fn(
      async (
        _script: string,
        keys: string[],
        args: [string, string]
      ): Promise<[number, number]> => {
        const key   = keys[0];
        const limit = parseInt(args[0], 10);

        const existing = counters.get(key);

        if (!existing) {
          counters.set(key, { value: 1, limit });
          return [1, limit - 1];
        }
        if (existing.value >= limit) {
          return [0, 0];
        }
        existing.value += 1;
        return [1, limit - existing.value];
      }
    ),
    _counters: counters,
  };
}

describe("checkAndIncrement()", () => {
  it("allows the first request and returns correct remaining count", async () => {
    const redis = makeLuaMockRedis();

    const result = await checkAndIncrement(redis as any, "rl:test", 10, 86400);

    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(9);
  });

  it("increments on each call within the limit", async () => {
    const redis = makeLuaMockRedis();

    for (let i = 0; i < 5; i++) {
      await checkAndIncrement(redis as any, "rl:test", 10, 86400);
    }
    const result = await checkAndIncrement(redis as any, "rl:test", 10, 86400);

    expect(result.allowed).toBe(true);
    expect(result.remaining).toBe(4);
  });

  it("blocks requests once the limit is reached", async () => {
    const redis = makeLuaMockRedis();

    // Exhaust the limit
    for (let i = 0; i < 4; i++) {
      await checkAndIncrement(redis as any, "rl:cliniko:day", 4, 86400);
    }

    const result = await checkAndIncrement(
      redis as any, "rl:cliniko:day", 4, 86400
    );

    expect(result.allowed).toBe(false);
    expect(result.remaining).toBe(0);
  });

  it("enforces the GoCardless 4-call/day limit correctly", async () => {
    const redis = makeLuaMockRedis();
    const key   = "rl:gc:day";

    const results = [];
    for (let i = 0; i < 6; i++) {
      results.push(await checkAndIncrement(redis as any, key, 4, 86400));
    }

    expect(results[0].allowed).toBe(true);  // call 1
    expect(results[1].allowed).toBe(true);  // call 2
    expect(results[2].allowed).toBe(true);  // call 3
    expect(results[3].allowed).toBe(true);  // call 4 — at limit
    expect(results[4].allowed).toBe(false); // call 5 — blocked
    expect(results[5].allowed).toBe(false); // call 6 — still blocked
  });

  it("maintains independent counters for different upstream keys", async () => {
    const redis = makeLuaMockRedis();

    // Exhaust cliniko's limit
    for (let i = 0; i < 96; i++) {
      await checkAndIncrement(redis as any, "rl:cliniko:day", 96, 86400);
    }

    // Gmail counter should be untouched
    const gmailResult = await checkAndIncrement(
      redis as any, "rl:gmail:day", 144, 86400
    );

    expect(gmailResult.allowed).toBe(true);
    expect(gmailResult.remaining).toBe(143);
  });

  it("uses a single eval() call per invocation (atomic)", async () => {
    const redis = makeLuaMockRedis();

    await checkAndIncrement(redis as any, "rl:test", 10, 86400);

    expect(redis.eval).toHaveBeenCalledTimes(1);
  });

  it("passes the correct window TTL as the second Lua ARGV", async () => {
    const redis = makeLuaMockRedis();
    const WINDOW = 300; // 5 minutes

    await checkAndIncrement(redis as any, "rl:ip:abc", 60, WINDOW);

    const call = redis.eval.mock.calls[0];
    const args = call[2] as string[];
    expect(args[1]).toBe(String(WINDOW));
  });

  it("remaining is 0 not negative when exactly at limit", async () => {
    const redis = makeLuaMockRedis();

    for (let i = 0; i < 3; i++) {
      await checkAndIncrement(redis as any, "rl:test", 3, 60);
    }
    const last = await checkAndIncrement(redis as any, "rl:test", 3, 60);

    expect(last.allowed).toBe(false);
    expect(last.remaining).toBeGreaterThanOrEqual(0);
  });
});

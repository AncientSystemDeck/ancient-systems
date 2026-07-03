/**
 * cache.test.ts
 *
 * Verifies readCache() and writeCache() in lib/cache.ts.
 * Covers: cache hit, cache miss, TTL passthrough, pipeline behaviour.
 */

import { describe, it, expect, vi } from "vitest";
import { readCache, writeCache } from "../src/lib/cache";

// ── Pipeline mock ──────────────────────────────────────────────────────────
// Upstash Redis pipeline chains .get() and .ttl() then calls .exec().
// We mock the entire pipeline object.
function makePipelineMock(value: unknown, ttl: number) {
  const pipeline = {
    get: vi.fn().mockReturnThis(),
    ttl: vi.fn().mockReturnThis(),
    exec: vi.fn().mockResolvedValue([[null, value], [null, ttl]]),
  };
  return pipeline;
}

function makeRedisMock(value: unknown, ttl: number) {
  const pipeline = makePipelineMock(value, ttl);
  return {
    pipeline: vi.fn(() => pipeline),
    set: vi.fn().mockResolvedValue("OK"),
    _pipeline: pipeline,
  };
}

describe("readCache()", () => {
  it("returns null on a cache miss (value is null)", async () => {
    const redis = makeRedisMock(null, -2); // -2 = key does not exist
    const result = await readCache(redis as any, "as:appointments");
    expect(result).toBeNull();
  });

  it("returns the parsed value and computed age on a cache hit", async () => {
    const stored = JSON.stringify([{ time: "09:00", duration: 60 }]);
    // TTL remaining = 700s, max TTL for appointments = 900s → age = 200s
    const redis = makeRedisMock(stored, 700);

    const result = await readCache<unknown[]>(redis as any, "as:appointments");

    expect(result).not.toBeNull();
    expect(result!.value).toEqual([{ time: "09:00", duration: 60 }]);
    expect(result!.age).toBe(200); // 900 - 700
  });

  it("computes the correct age for the replies key (max TTL = 600s)", async () => {
    const redis = makeRedisMock("4", 540); // 60 seconds old

    const result = await readCache<number>(redis as any, "as:replies");

    expect(result!.age).toBe(60); // 600 - 540
  });

  it("computes the correct age for the income key (max TTL = 3600s)", async () => {
    const redis = makeRedisMock(JSON.stringify({ weeklyTotal: 48000 }), 1800);

    const result = await readCache<unknown>(redis as any, "as:income");

    expect(result!.age).toBe(1800); // 3600 - 1800
  });

  it("uses pipeline to read value and TTL in a single round-trip", async () => {
    const redis = makeRedisMock("42", 400);

    await readCache(redis as any, "as:replies");

    expect(redis.pipeline).toHaveBeenCalledTimes(1);
    expect(redis._pipeline.exec).toHaveBeenCalledTimes(1);
  });

  it("falls back to default TTL (900s) for unknown key prefixes", async () => {
    const redis = makeRedisMock("value", 800);

    const result = await readCache(redis as any, "as:unknown_key");

    expect(result!.age).toBe(100); // 900 - 800
  });
});

describe("writeCache()", () => {
  it("calls redis.set with the correct key, serialised value, and TTL", async () => {
    const redis = makeRedisMock(null, 0);
    const data  = [{ time: "10:00", duration: 90 }];

    await writeCache(redis as any, "as:appointments", data, 900);

    expect(redis.set).toHaveBeenCalledWith(
      "as:appointments",
      JSON.stringify(data),
      { ex: 900 }
    );
  });

  it("serialises primitive values correctly", async () => {
    const redis = makeRedisMock(null, 0);

    await writeCache(redis as any, "as:replies", 7, 600);

    expect(redis.set).toHaveBeenCalledWith("as:replies", "7", { ex: 600 });
  });

  it("passes TTL as { ex: N } to respect Redis SET EX semantics", async () => {
    const redis = makeRedisMock(null, 0);

    await writeCache(redis as any, "as:income", { weeklyTotal: 24000 }, 3600);

    const args = (redis.set as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(args[2]).toEqual({ ex: 3600 });
  });
});

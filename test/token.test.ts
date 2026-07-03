/**
 * token.test.ts
 *
 * Verifies the three token-exchange flows in lib/token.ts:
 *   1. Cliniko  — static Basic Auth (no exchange, no Redis)
 *   2. Gmail    — OAuth 2.0 refresh token → access token, with Redis cache
 *   3. GoCardless — two-tier token model (new / refresh), with Redis cache
 *
 * Redis is mocked entirely in-process. No network calls are made.
 */

import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";
import {
  buildClinikoBearerHeader,
  getGmailToken,
  getGCToken,
} from "../src/lib/token";

// ── Shared mock environment ────────────────────────────────────────────────
const env = {
  CLINIKO_API_KEY:       "test-cliniko-key-abc123",
  CLINIKO_SHARD:         "uk1",
  GMAIL_CLIENT_ID:       "test-client-id.apps.googleusercontent.com",
  GMAIL_CLIENT_SECRET:   "test-client-secret",
  GMAIL_REFRESH_TOKEN:   "test-refresh-token",
  GOCARDLESS_SECRET_ID:  "test-gc-secret-id",
  GOCARDLESS_SECRET_KEY: "test-gc-secret-key",
  UPSTASH_REDIS_URL:     "https://test-redis.upstash.io",
  UPSTASH_REDIS_TOKEN:   "test-redis-token",
  PROXY_HMAC_SECRET:     "0123456789abcdef".repeat(4),
  ALLOWED_ORIGIN:        "https://ancient-systems.pplx.app",
} as const;

// ── Redis mock factory ─────────────────────────────────────────────────────
/**
 * Creates a minimal Redis mock that tracks get/set calls.
 * The store map simulates TTL-based key expiry by simply holding values.
 */
function makeMockRedis(initial: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initial));
  const sets: Array<{ key: string; value: string; ttl?: number }> = [];

  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    set: vi.fn(
      async (key: string, value: string, opts?: { ex: number }) => {
        store.set(key, value);
        sets.push({ key, value, ttl: opts?.ex });
        return "OK";
      }
    ),
    _store: store,
    _sets: sets,
  };
}

// ── Global fetch mock ──────────────────────────────────────────────────────
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

beforeEach(() => {
  mockFetch.mockReset();
});

// ═══════════════════════════════════════════════════════════════════════════
// CLINIKO — static Basic Auth
// ═══════════════════════════════════════════════════════════════════════════
describe("Cliniko — buildClinikoBearerHeader()", () => {
  it("returns a valid Base64-encoded Basic Auth header", () => {
    const header = buildClinikoBearerHeader(env.CLINIKO_API_KEY);

    expect(header).toMatch(/^Basic /);
    const encoded = header.replace("Basic ", "");
    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    expect(decoded).toBe(`${env.CLINIKO_API_KEY}:x`);
  });

  it("never uses fetch — no network calls made", () => {
    buildClinikoBearerHeader(env.CLINIKO_API_KEY);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("produces a different header when the key changes", () => {
    const header1 = buildClinikoBearerHeader("key-one");
    const header2 = buildClinikoBearerHeader("key-two");
    expect(header1).not.toBe(header2);
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// GMAIL — OAuth 2.0 token exchange
// ═══════════════════════════════════════════════════════════════════════════
describe("Gmail — getGmailToken()", () => {
  it("returns a cached token without calling the Google token endpoint", async () => {
    const redis = makeMockRedis({ "gmail:access_token": "cached-access-token" });

    const token = await getGmailToken(env, redis as any);

    expect(token).toBe("cached-access-token");
    expect(mockFetch).not.toHaveBeenCalled();
    expect(redis.get).toHaveBeenCalledWith("gmail:access_token");
  });

  it("exchanges the refresh token when cache is empty", async () => {
    const redis = makeMockRedis(); // empty cache

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        access_token: "fresh-access-token",
        expires_in:   3600,
        token_type:   "Bearer",
      }),
    });

    const token = await getGmailToken(env, redis as any);

    expect(token).toBe("fresh-access-token");

    // Verify the correct token endpoint was called
    const [url, opts] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://oauth2.googleapis.com/token");
    expect(opts.method).toBe("POST");

    // Verify refresh_token and client credentials in body
    const body = new URLSearchParams(opts.body as string);
    expect(body.get("grant_type")).toBe("refresh_token");
    expect(body.get("client_id")).toBe(env.GMAIL_CLIENT_ID);
    expect(body.get("client_secret")).toBe(env.GMAIL_CLIENT_SECRET);
    expect(body.get("refresh_token")).toBe(env.GMAIL_REFRESH_TOKEN);
  });

  it("caches the new access token with a 55-minute TTL", async () => {
    const redis = makeMockRedis();

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access_token: "fresh-token", expires_in: 3600 }),
    });

    await getGmailToken(env, redis as any);

    const cached = redis._sets.find((s) => s.key === "gmail:access_token");
    expect(cached).toBeDefined();
    expect(cached!.value).toBe("fresh-token");
    expect(cached!.ttl).toBe(55 * 60); // 3300 seconds
  });

  it("throws when the Google token endpoint returns a non-OK response", async () => {
    const redis = makeMockRedis();

    mockFetch.mockResolvedValueOnce({ ok: false, status: 401 });

    await expect(getGmailToken(env, redis as any)).rejects.toThrow(/Gmail token/i);
  });

  it("does not write to Redis if the token exchange fails", async () => {
    const redis = makeMockRedis();

    mockFetch.mockResolvedValueOnce({ ok: false, status: 401 });

    await expect(getGmailToken(env, redis as any)).rejects.toThrow();
    expect(redis.set).not.toHaveBeenCalled();
  });
});

// ═══════════════════════════════════════════════════════════════════════════
// GOCARDLESS — two-tier token model
// ═══════════════════════════════════════════════════════════════════════════
describe("GoCardless — getGCToken()", () => {
  it("returns a cached access token without any fetch call", async () => {
    const redis = makeMockRedis({ "gc:access_token": "cached-gc-access" });

    const token = await getGCToken(env, redis as any);

    expect(token).toBe("cached-gc-access");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("uses the refresh token endpoint when access is expired but refresh exists", async () => {
    const redis = makeMockRedis({ "gc:refresh_token": "stored-refresh-token" });

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        access:  "new-access-via-refresh",
        refresh: "new-refresh-token",
      }),
    });

    const token = await getGCToken(env, redis as any);

    expect(token).toBe("new-access-via-refresh");

    const [url, opts] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "https://bankaccountdata.gocardless.com/api/v2/token/refresh/"
    );

    const body = JSON.parse(opts.body as string);
    expect(body.refresh).toBe("stored-refresh-token");
    // Should NOT include secret_key when using refresh path
    expect(body.secret_key).toBeUndefined();
  });

  it("falls back to the new-token endpoint when both cache entries are empty", async () => {
    const redis = makeMockRedis(); // both keys missing

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        access:  "brand-new-access",
        refresh: "brand-new-refresh",
      }),
    });

    const token = await getGCToken(env, redis as any);

    expect(token).toBe("brand-new-access");

    const [url, opts] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      "https://bankaccountdata.gocardless.com/api/v2/token/new/"
    );

    const body = JSON.parse(opts.body as string);
    expect(body.secret_id).toBe(env.GOCARDLESS_SECRET_ID);
    expect(body.secret_key).toBe(env.GOCARDLESS_SECRET_KEY);
  });

  it("caches the access token for 23 hours", async () => {
    const redis = makeMockRedis();

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access: "at", refresh: "rt" }),
    });

    await getGCToken(env, redis as any);

    const atCache = redis._sets.find((s) => s.key === "gc:access_token");
    expect(atCache!.ttl).toBe(23 * 3600); // 82800 seconds
  });

  it("caches the refresh token for 28 days", async () => {
    const redis = makeMockRedis();

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access: "at", refresh: "new-rt" }),
    });

    await getGCToken(env, redis as any);

    const rtCache = redis._sets.find((s) => s.key === "gc:refresh_token");
    expect(rtCache!.ttl).toBe(28 * 86_400); // 2419200 seconds
  });

  it("updates the refresh token in Redis when it changes", async () => {
    const redis = makeMockRedis({ "gc:refresh_token": "old-refresh" });

    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ access: "at", refresh: "rotated-refresh" }),
    });

    await getGCToken(env, redis as any);

    const rtCache = redis._sets.find((s) => s.key === "gc:refresh_token");
    expect(rtCache!.value).toBe("rotated-refresh");
  });

  it("throws when the GoCardless endpoint returns an error", async () => {
    const redis = makeMockRedis();

    mockFetch.mockResolvedValueOnce({ ok: false, status: 403 });

    await expect(getGCToken(env, redis as any)).rejects.toThrow(/GoCardless/i);
  });

  it("does not overwrite a valid cached refresh token on failure", async () => {
    const redis = makeMockRedis({ "gc:refresh_token": "good-refresh" });

    mockFetch.mockResolvedValueOnce({ ok: false, status: 500 });

    await expect(getGCToken(env, redis as any)).rejects.toThrow();
    // The original refresh token should still be in the store
    expect(await redis.get("gc:refresh_token")).toBe("good-refresh");
    // set() should not have been called at all
    expect(redis.set).not.toHaveBeenCalled();
  });
});

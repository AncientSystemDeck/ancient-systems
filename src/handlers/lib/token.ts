/**
 * token.ts
 *
 * Token acquisition and caching for all three upstream APIs:
 *   - Cliniko  : static Basic Auth (no exchange, no Redis)
 *   - Gmail    : OAuth 2.0 refresh_token → access_token (cached 55 min)
 *   - GoCardless: two-tier — access token (23 h) + refresh token (28 d)
 *
 * All functions accept a minimal Redis client interface so they are
 * easily testable with in-process mocks.
 */

import type { Env, RedisClient } from "../types";

// ── Cliniko — static Basic Auth ────────────────────────────────────────────

/**
 * Returns an HTTP Authorization header value for Cliniko's Basic Auth scheme.
 * Cliniko uses `apiKey:x` as the credential pair (the password is always "x").
 * No network call, no Redis — just a base64 encode.
 */
export function buildClinikoBearerHeader(apiKey: string): string {
  const credential = `${apiKey}:x`;
  const encoded = btoa(credential);
  return `Basic ${encoded}`;
}

// ── Gmail — OAuth 2.0 refresh token exchange ───────────────────────────────

const GMAIL_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GMAIL_CACHE_KEY = "gmail:access_token";
const GMAIL_CACHE_TTL = 55 * 60; // 3 300 s — 5 min before the 1 h expiry

/**
 * Returns a valid Gmail access token, serving from Redis cache when possible.
 * On a cache miss, exchanges the stored refresh token for a new access token
 * via Google's OAuth 2.0 token endpoint and writes the result to Redis.
 *
 * @throws {Error} when the token endpoint returns a non-OK response
 */
export async function getGmailToken(
  env: Pick<
    Env,
    | "GMAIL_CLIENT_ID"
    | "GMAIL_CLIENT_SECRET"
    | "GMAIL_REFRESH_TOKEN"
    | "UPSTASH_REDIS_URL"
    | "UPSTASH_REDIS_TOKEN"
  >,
  redis: RedisClient
): Promise<string> {
  // 1. Try cache first
  const cached = await redis.get(GMAIL_CACHE_KEY);
  if (cached) return cached;

  // 2. Exchange refresh token for a new access token
  const body = new URLSearchParams({
    grant_type:    "refresh_token",
    client_id:     env.GMAIL_CLIENT_ID,
    client_secret: env.GMAIL_CLIENT_SECRET,
    refresh_token: env.GMAIL_REFRESH_TOKEN,
  });

  const response = await fetch(GMAIL_TOKEN_URL, {
    method:  "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body:    body.toString(),
  });

  if (!response.ok) {
    throw new Error(`Gmail token exchange failed: HTTP ${response.status}`);
  }

  const data = (await response.json()) as {
    access_token: string;
    expires_in: number;
    token_type: string;
  };

  // 3. Cache with a 55-minute TTL (tokens expire in 60 min; 5-min buffer)
  await redis.set(GMAIL_CACHE_KEY, data.access_token, { ex: GMAIL_CACHE_TTL });

  return data.access_token;
}

// ── GoCardless — two-tier token model ─────────────────────────────────────

const GC_BASE       = "https://bankaccountdata.gocardless.com/api/v2";
const GC_NEW_URL    = `${GC_BASE}/token/new/`;
const GC_REFRESH_URL = `${GC_BASE}/token/refresh/`;

const GC_ACCESS_KEY  = "gc:access_token";
const GC_REFRESH_KEY = "gc:refresh_token";

const GC_ACCESS_TTL  = 23 * 3600;      // 82 800 s — 1 h before 24 h expiry
const GC_REFRESH_TTL = 28 * 86_400;    // 2 419 200 s — 2 d before 30 d expiry

/**
 * Returns a valid GoCardless access token using the two-tier cache strategy:
 *   1. Return cached access token if present
 *   2. Use stored refresh token to mint a new access (+ rotate refresh)
 *   3. Fall back to `token/new/` with secret_id + secret_key
 *
 * @throws {Error} when the GoCardless endpoint returns a non-OK response
 */
export async function getGCToken(
  env: Pick<
    Env,
    | "GOCARDLESS_SECRET_ID"
    | "GOCARDLESS_SECRET_KEY"
    | "UPSTASH_REDIS_URL"
    | "UPSTASH_REDIS_TOKEN"
  >,
  redis: RedisClient
): Promise<string> {
  // 1. Return cached access token immediately
  const cachedAccess = await redis.get(GC_ACCESS_KEY);
  if (cachedAccess) return cachedAccess;

  // 2. Check for a stored refresh token
  const storedRefresh = await redis.get(GC_REFRESH_KEY);

  let url: string;
  let payload: Record<string, string>;

  if (storedRefresh) {
    // Path A: refresh token exists — use the refresh endpoint
    url     = GC_REFRESH_URL;
    payload = { refresh: storedRefresh };
  } else {
    // Path B: no tokens at all — request brand-new credentials
    url     = GC_NEW_URL;
    payload = {
      secret_id:  env.GOCARDLESS_SECRET_ID,
      secret_key: env.GOCARDLESS_SECRET_KEY,
    };
  }

  const response = await fetch(url, {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(payload),
  });

  if (!response.ok) {
    throw new Error(`GoCardless token request failed: HTTP ${response.status}`);
  }

  const data = (await response.json()) as {
    access: string;
    refresh: string;
  };

  // 3. Cache both tokens
  await redis.set(GC_ACCESS_KEY,  data.access,  { ex: GC_ACCESS_TTL });
  await redis.set(GC_REFRESH_KEY, data.refresh, { ex: GC_REFRESH_TTL });

  return data.access;
}

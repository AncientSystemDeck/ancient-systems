/**
 * types.ts
 *
 * Shared TypeScript types for the Ancient Systems proxy worker.
 * Imported by all handler and lib modules.
 */

// ── Cloudflare Workers environment bindings ────────────────────────────────

export interface Env {
  // Cliniko
  CLINIKO_API_KEY: string;
  CLINIKO_SHARD: string; // e.g. "uk1"

  // Gmail OAuth 2.0
  GMAIL_CLIENT_ID: string;
  GMAIL_CLIENT_SECRET: string;
  GMAIL_REFRESH_TOKEN: string;

  // GoCardless (Mettle/Nordigen)
  GOCARDLESS_SECRET_ID: string;
  GOCARDLESS_SECRET_KEY: string;
  GOCARDLESS_INSTITUTION_ID: string; // "METTLE_NWBKGB2L"

  // Upstash Redis
  UPSTASH_REDIS_URL: string;
  UPSTASH_REDIS_TOKEN: string;

  // Auth
  PROXY_HMAC_SECRET: string; // 64-char hex string (32 bytes)

  // CORS
  ALLOWED_ORIGIN: string; // "https://ancient-systems.pplx.app"
}

// ── Cliniko raw API types ──────────────────────────────────────────────────

export interface RawAppt {
  starts_at: string;
  ends_at: string;
  cancellation_note: string | null;
  did_not_arrive: boolean;
  patient: { first_name: string } | null;
  appointment_type: { name: string } | null;
}

export interface ClinikoAppointmentsResponse {
  appointments: RawAppt[];
  total_entries: number;
}

// ── GoCardless (Nordigen) raw API types ────────────────────────────────────

export interface RawTxn {
  transactionAmount: {
    amount: string; // decimal string, e.g. "60.00" or "-20.00"
    currency: string;
  };
  status: "booked" | "pending" | string;
}

export interface GCTransactionsResponse {
  transactions: {
    booked: RawTxn[];
    pending: RawTxn[];
  };
}

export interface GCTokenResponse {
  access: string;
  refresh: string;
}

// ── Gmail raw API types ────────────────────────────────────────────────────

export interface GmailListResponse {
  resultSizeEstimate: number;
  messages?: Array<{ id: string; threadId: string }>;
}

// ── Normalised output types ────────────────────────────────────────────────

export interface NormalisedAppointment {
  time: string;          // "HH:MM" in UTC
  duration: number;      // minutes
  clientFirstName: string;
  type: string;
}

export interface NormalisedIncome {
  weeklyTotal: number;   // integer pence
  currency: string;      // "GBP"
  weekStart: string;     // "YYYY-MM-DD" (Monday of current week)
}

// ── Proxy response envelope ────────────────────────────────────────────────

export type ProxyStatus = "ok" | "stale" | "unavailable";

export interface ProxyResponse<T = unknown> {
  status: ProxyStatus;
  data: T | null;
  cachedAt: number | null; // epoch ms when data was written to cache
  age: number | null;      // seconds since cachedAt
}

// ── Cache result ───────────────────────────────────────────────────────────

export interface CacheResult<T> {
  value: T;
  age: number; // seconds
}

// ── Rate limit result ──────────────────────────────────────────────────────

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
}

// ── Minimal Redis interface (subset used by lib modules) ──────────────────

export interface RedisClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, opts?: { ex: number }): Promise<string>;
  eval(script: string, keys: string[], args: string[]): Promise<unknown>;
  pipeline(): RedisPipeline;
}

export interface RedisPipeline {
  get(key: string): this;
  ttl(key: string): this;
  exec(): Promise<Array<[Error | null, unknown]>>;
}

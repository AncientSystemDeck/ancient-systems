/**
 * handlers/income.ts
 *
 * GET /api/income
 *
 * Returns total booked credit transactions for the current week from
 * Mettle via the GoCardless (Nordigen) Open Banking API. Serves from
 * Upstash Redis cache (TTL 3600 s) and respects the strict 4-call/day
 * GoCardless rate limit.
 *
 * Response envelope:
 *   { status: "ok"|"stale"|"unavailable", data: NormalisedIncome, cachedAt, age }
 */

import { getGCToken }                        from "../lib/token";
import { checkAndIncrement }                 from "../lib/ratelimit";
import { createRedis, readCache, writeCache } from "../lib/cache";
import { normaliseIncome, getMondayISO }     from "../lib/normalise";
import type {
  Env,
  GCTransactionsResponse,
  NormalisedIncome,
  ProxyResponse,
} from "../types";

const CACHE_KEY = "as:income";
const CACHE_TTL = 3_600; // 1 hour
const RL_KEY    = "rl:gc:day";
const RL_LIMIT  = 4;        // GoCardless hard limit
const RL_WINDOW = 86_400;   // 24 hours

// GoCardless requisition / account ID — set once during onboarding.
// Stored as a Cloudflare secret: GOCARDLESS_ACCOUNT_ID
// (Not in Env interface yet — added here so the handler compiles standalone)
interface IncomeEnv extends Env {
  GOCARDLESS_ACCOUNT_ID: string;
}

export async function handleIncome(
  _req: Request,
  env: Env
): Promise<Response> {
  const iEnv = env as IncomeEnv;
  const redis = createRedis(env.UPSTASH_REDIS_URL, env.UPSTASH_REDIS_TOKEN);

  // 1. Try cache
  const cached = await readCache<NormalisedIncome>(redis, CACHE_KEY);
  if (cached) {
    return json<ProxyResponse<NormalisedIncome>>({
      status:   "ok",
      data:     cached.value,
      cachedAt: Date.now() - cached.age * 1000,
      age:      cached.age,
    });
  }

  // 2. Rate limit — GoCardless allows only 4 calls/day
  const rl = await checkAndIncrement(redis, RL_KEY, RL_LIMIT, RL_WINDOW);
  if (!rl.allowed) {
    console.warn("GoCardless rate limit reached for today");
    return json<ProxyResponse<null>>({
      status: "unavailable", data: null, cachedAt: null, age: null,
    }, 429);
  }

  // 3. Get a valid GoCardless access token
  let accessToken: string;
  try {
    accessToken = await getGCToken(env, redis);
  } catch (err) {
    console.error("GoCardless token acquisition failed:", err);
    return json<ProxyResponse<null>>({
      status: "unavailable", data: null, cachedAt: null, age: null,
    }, 502);
  }

  // 4. Fetch transactions from Monday of this week
  const weekStart = getMondayISO();
  const url = `https://bankaccountdata.gocardless.com/api/v2/accounts`
            + `/${iEnv.GOCARDLESS_ACCOUNT_ID}/transactions/`
            + `?date_from=${weekStart}`;

  let raw: GCTransactionsResponse;
  try {
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept:        "application/json",
      },
    });
    if (!res.ok) throw new Error(`GoCardless HTTP ${res.status}`);
    raw = await res.json() as GCTransactionsResponse;
  } catch (err) {
    console.error("GoCardless transactions fetch failed:", err);
    return json<ProxyResponse<null>>({
      status: "unavailable", data: null, cachedAt: null, age: null,
    }, 502);
  }

  // 5. Normalise (booked credits only, integer pence) and cache
  const allTxns = [
    ...(raw.transactions?.booked  ?? []),
    ...(raw.transactions?.pending ?? []),
  ];
  const income = normaliseIncome(allTxns);
  await writeCache(redis, CACHE_KEY, income, CACHE_TTL);

  return json<ProxyResponse<NormalisedIncome>>({
    status:   "ok",
    data:     income,
    cachedAt: Date.now(),
    age:      0,
  });
}

function json<T>(body: T, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

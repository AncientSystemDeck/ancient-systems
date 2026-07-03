/**
 * handlers/replies.ts
 *
 * GET /api/replies
 *
 * Returns the count of unread Gmail messages in the inbox from the last
 * 2 days. Serves from Upstash Redis cache (TTL 600 s) and only calls
 * the Gmail API when the cache is cold.
 *
 * Response envelope:
 *   { status: "ok"|"stale"|"unavailable", data: { unread: number }, cachedAt, age }
 */

import { getGmailToken }                     from "../lib/token";
import { checkAndIncrement }                 from "../lib/ratelimit";
import { createRedis, readCache, writeCache } from "../lib/cache";
import type { Env, GmailListResponse, ProxyResponse } from "../types";

const CACHE_KEY = "as:replies";
const CACHE_TTL = 600; // 10 minutes
const RL_KEY    = "rl:gmail:day";
const RL_LIMIT  = 144;     // poll every 10 min = 144 calls/day
const RL_WINDOW = 86_400;  // 24 hours

interface RepliesData {
  unread: number;
}

export async function handleReplies(
  _req: Request,
  env: Env
): Promise<Response> {
  const redis = createRedis(env.UPSTASH_REDIS_URL, env.UPSTASH_REDIS_TOKEN);

  // 1. Try cache
  const cached = await readCache<RepliesData>(redis, CACHE_KEY);
  if (cached) {
    return json<ProxyResponse<RepliesData>>({
      status:   "ok",
      data:     cached.value,
      cachedAt: Date.now() - cached.age * 1000,
      age:      cached.age,
    });
  }

  // 2. Rate limit
  const rl = await checkAndIncrement(redis, RL_KEY, RL_LIMIT, RL_WINDOW);
  if (!rl.allowed) {
    return json<ProxyResponse<null>>({
      status: "unavailable", data: null, cachedAt: null, age: null,
    }, 429);
  }

  // 3. Ensure we have a valid access token (cache-first, refresh if needed)
  let accessToken: string;
  try {
    accessToken = await getGmailToken(env, redis);
  } catch (err) {
    console.error("Gmail token exchange failed:", err);
    return json<ProxyResponse<null>>({
      status: "unavailable", data: null, cachedAt: null, age: null,
    }, 502);
  }

  // 4. Query Gmail — only fetch resultSizeEstimate for minimal data transfer
  const query = encodeURIComponent("is:unread in:inbox newer_than:2d");
  const url   = `https://gmail.googleapis.com/gmail/v1/users/me/messages`
              + `?q=${query}&fields=resultSizeEstimate&maxResults=1`;

  let unread: number;
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) throw new Error(`Gmail API HTTP ${res.status}`);
    const data = await res.json() as GmailListResponse;
    unread = data.resultSizeEstimate ?? 0;
  } catch (err) {
    console.error("Gmail fetch failed:", err);
    return json<ProxyResponse<null>>({
      status: "unavailable", data: null, cachedAt: null, age: null,
    }, 502);
  }

  // 5. Cache and respond
  const result: RepliesData = { unread };
  await writeCache(redis, CACHE_KEY, result, CACHE_TTL);

  return json<ProxyResponse<RepliesData>>({
    status:   "ok",
    data:     result,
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

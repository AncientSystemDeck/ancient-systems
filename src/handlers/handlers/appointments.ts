/**
 * handlers/appointments.ts
 *
 * GET /api/appointments
 *
 * Returns today's Cliniko appointments, normalised into the shape the
 * Today card expects. Serves from Upstash Redis cache (TTL 900 s) and
 * only calls Cliniko when the cache is cold or expired.
 *
 * Response envelope:
 *   { status: "ok"|"stale"|"unavailable", data: NormalisedAppointment[], cachedAt, age }
 */

import { buildClinikoBearerHeader } from "../lib/token";
import { checkAndIncrement }        from "../lib/ratelimit";
import { createRedis, readCache, writeCache } from "../lib/cache";
import { normaliseAppointments }    from "../lib/normalise";
import type {
  Env,
  ClinikoAppointmentsResponse,
  NormalisedAppointment,
  ProxyResponse,
} from "../types";

const CACHE_KEY = "as:appointments";
const CACHE_TTL = 900; // 15 minutes
const RL_KEY    = "rl:cliniko:day";
const RL_LIMIT  = 96;          // poll every 15 min = 96 calls/day max
const RL_WINDOW = 86_400;      // 24 hours

export async function handleAppointments(
  _req: Request,
  env: Env
): Promise<Response> {
  const redis = createRedis(env.UPSTASH_REDIS_URL, env.UPSTASH_REDIS_TOKEN);

  // 1. Try cache first
  const cached = await readCache<NormalisedAppointment[]>(redis, CACHE_KEY);
  if (cached) {
    const body: ProxyResponse<NormalisedAppointment[]> = {
      status:   "ok",
      data:     cached.value,
      cachedAt: Date.now() - cached.age * 1000,
      age:      cached.age,
    };
    return json(body);
  }

  // 2. Check rate limit before hitting Cliniko
  const rl = await checkAndIncrement(redis, RL_KEY, RL_LIMIT, RL_WINDOW);
  if (!rl.allowed) {
    return json<ProxyResponse<null>>({
      status:   "unavailable",
      data:     null,
      cachedAt: null,
      age:      null,
    }, 429);
  }

  // 3. Fetch from Cliniko
  const today    = new Date().toISOString().slice(0, 10); // "YYYY-MM-DD"
  const shard    = env.CLINIKO_SHARD;
  const url      = `https://${shard}.cliniko.com/v1/individual_appointments`
                 + `?q[]=starts_at:>=${today}T00:00:00Z`
                 + `&q[]=starts_at:<=${today}T23:59:59Z`
                 + `&per_page=50&sort=starts_at`;

  let raw: ClinikoAppointmentsResponse;
  try {
    const res = await fetch(url, {
      headers: {
        Authorization: buildClinikoBearerHeader(env.CLINIKO_API_KEY),
        Accept:        "application/json",
        "User-Agent":  "AncientSystems/1.0",
      },
    });

    if (!res.ok) throw new Error(`Cliniko HTTP ${res.status}`);
    raw = await res.json() as ClinikoAppointmentsResponse;
  } catch (err) {
    console.error("Cliniko fetch failed:", err);
    return json<ProxyResponse<null>>({
      status:   "unavailable",
      data:     null,
      cachedAt: null,
      age:      null,
    }, 502);
  }

  // 4. Normalise and cache
  const appointments = normaliseAppointments(raw.appointments ?? []);
  await writeCache(redis, CACHE_KEY, appointments, CACHE_TTL);

  return json<ProxyResponse<NormalisedAppointment[]>>({
    status:   "ok",
    data:     appointments,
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

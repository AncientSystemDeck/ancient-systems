/**
 * handlers/auth.ts
 *
 * POST /api/auth/token
 *   Issues a signed __Host-as-session cookie. The Today card calls this
 *   once on load; subsequent requests present the cookie for verification.
 *   No credentials are required — the token proves the request originated
 *   from the allowed origin (enforced by CORS + the __Host- cookie prefix).
 *
 * GET /api/health
 *   Unauthenticated liveness probe. Returns 200 + build metadata.
 *   Used by the GitHub Actions post-deploy health check.
 */

import { generateToken, verifyToken } from "../lib/sign";
import type { Env } from "../types";

const COOKIE_NAME   = "__Host-as-session";
const COOKIE_MAX_AGE = 30 * 60; // 30 minutes, matches verifyToken default window

// ── Token issuance ─────────────────────────────────────────────────────────

export async function handleAuthToken(
  req: Request,
  env: Env
): Promise<Response> {
  if (req.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405 });
  }

  const token = await generateToken(env.PROXY_HMAC_SECRET);

  // __Host- prefix enforces: Secure, no Domain attribute, Path=/
  const cookie = [
    `${COOKIE_NAME}=${token}`,
    `Max-Age=${COOKIE_MAX_AGE}`,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Strict",
  ].join("; ");

  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      "Set-Cookie":   cookie,
    },
  });
}

// ── Cookie verification helper (used by src/index.ts middleware) ───────────

export async function verifySessionCookie(
  req: Request,
  secret: string
): Promise<boolean> {
  const cookieHeader = req.headers.get("Cookie") ?? "";
  const match = cookieHeader
    .split(";")
    .map((c) => c.trim())
    .find((c) => c.startsWith(`${COOKIE_NAME}=`));

  if (!match) return false;

  const token = match.slice(COOKIE_NAME.length + 1);
  return verifyToken(token, secret);
}

// ── Health probe ───────────────────────────────────────────────────────────

export function handleHealth(_req: Request): Response {
  return new Response(
    JSON.stringify({
      ok:      true,
      service: "ancient-systems-proxy",
      version: "1.0.0",
      time:    new Date().toISOString(),
    }),
    {
      status:  200,
      headers: { "Content-Type": "application/json" },
    }
  );
}

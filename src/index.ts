/**
 * src/index.ts
 *
 * Cloudflare Workers entry point for the Ancient Systems proxy.
 *
 * Routes:
 *   GET  /api/health           — unauthenticated liveness probe
 *   POST /api/auth/token       — issue __Host-as-session cookie
 *   GET  /api/appointments     — today's Cliniko sessions (auth required)
 *   GET  /api/replies          — unread Gmail count (auth required)
 *   GET  /api/income           — Mettle weekly income (auth required)
 *
 * All other paths → 404.
 *
 * CORS: only the ALLOWED_ORIGIN env var is permitted. Preflight OPTIONS
 * requests are handled before auth so browsers can probe the API.
 */

import { handleAppointments } from "./handlers/appointments";
import { handleReplies }      from "./handlers/replies";
import { handleIncome }       from "./handlers/income";
import {
  handleAuthToken,
  handleHealth,
  verifySessionCookie,
} from "./handlers/auth";
import type { Env } from "./types";

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url    = new URL(req.url);
    const path   = url.pathname;
    const method = req.method;

    // ── CORS headers ───────────────────────────────────────────────────────
    // Applied to every response (including errors) so the browser never
    // receives a response without the correct CORS headers.
    const corsHeaders: Record<string, string> = {
      "Access-Control-Allow-Origin":      env.ALLOWED_ORIGIN,
      "Access-Control-Allow-Methods":     "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers":     "Content-Type",
      "Access-Control-Allow-Credentials": "true",
      "Vary":                             "Origin",
    };

    // ── Preflight ──────────────────────────────────────────────────────────
    if (method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    // ── Origin guard ───────────────────────────────────────────────────────
    // Reject requests from origins other than ALLOWED_ORIGIN.
    // (Health endpoint is exempt — it's used by GitHub Actions.)
    const origin = req.headers.get("Origin");
    if (path !== "/api/health" && origin && origin !== env.ALLOWED_ORIGIN) {
      return withCors(
        new Response("Forbidden", { status: 403 }),
        corsHeaders
      );
    }

    // ── Router ─────────────────────────────────────────────────────────────
    let response: Response;

    try {
      // Unauthenticated routes
      if (path === "/api/health") {
        response = handleHealth(req);

      } else if (path === "/api/auth/token" && method === "POST") {
        response = await handleAuthToken(req, env);

      // Authenticated routes — verify __Host-as-session cookie
      } else if (path === "/api/appointments" && method === "GET") {
        if (!await verifySessionCookie(req, env.PROXY_HMAC_SECRET)) {
          response = unauthorized();
        } else {
          response = await handleAppointments(req, env);
        }

      } else if (path === "/api/replies" && method === "GET") {
        if (!await verifySessionCookie(req, env.PROXY_HMAC_SECRET)) {
          response = unauthorized();
        } else {
          response = await handleReplies(req, env);
        }

      } else if (path === "/api/income" && method === "GET") {
        if (!await verifySessionCookie(req, env.PROXY_HMAC_SECRET)) {
          response = unauthorized();
        } else {
          response = await handleIncome(req, env);
        }

      } else {
        response = new Response(
          JSON.stringify({ error: "Not found" }),
          { status: 404, headers: { "Content-Type": "application/json" } }
        );
      }
    } catch (err) {
      // Catch-all — surface unexpected errors as 500 without leaking internals
      console.error("Unhandled error:", err);
      response = new Response(
        JSON.stringify({ error: "Internal server error" }),
        { status: 500, headers: { "Content-Type": "application/json" } }
      );
    }

    return withCors(response, corsHeaders);
  },
} satisfies ExportedHandler<Env>;

// ── Helpers ────────────────────────────────────────────────────────────────

function withCors(res: Response, headers: Record<string, string>): Response {
  const next = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) {
    next.headers.set(k, v);
  }
  return next;
}

function unauthorized(): Response {
  return new Response(
    JSON.stringify({ error: "Unauthorized" }),
    { status: 401, headers: { "Content-Type": "application/json" } }
  );
}

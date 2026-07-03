/**
 * sign.test.ts
 *
 * Verifies the HMAC-SHA256 session cookie generation and verification
 * in lib/sign.ts.
 *
 * Uses Node's native Web Crypto API (available in Node 20+) — the same
 * runtime that Cloudflare Workers expose via crypto.subtle.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { generateToken, verifyToken } from "../src/lib/sign";

const SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("generateToken()", () => {
  it("returns a string in ts.nonce.signature format", async () => {
    const token = await generateToken(SECRET);
    const parts = token.split(".");
    expect(parts).toHaveLength(3);
  });

  it("embeds a numeric timestamp as the first segment", async () => {
    const before = Date.now();
    const token  = await generateToken(SECRET);
    const after  = Date.now();
    const ts     = parseInt(token.split(".")[0], 10);

    expect(ts).toBeGreaterThanOrEqual(before);
    expect(ts).toBeLessThanOrEqual(after);
  });

  it("embeds a UUID-format nonce as the second segment", async () => {
    const token  = await generateToken(SECRET);
    const nonce  = token.split(".")[1];
    const uuidRx = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
    expect(nonce).toMatch(uuidRx);
  });

  it("produces a lowercase hex signature as the third segment", async () => {
    const token = await generateToken(SECRET);
    const sig   = token.split(".")[2];
    expect(sig).toMatch(/^[0-9a-f]+$/);
  });

  it("generates a unique token on each call (different nonce)", async () => {
    const t1 = await generateToken(SECRET);
    const t2 = await generateToken(SECRET);
    expect(t1).not.toBe(t2);
  });
});

describe("verifyToken()", () => {
  it("returns true for a freshly generated token", async () => {
    const token = await generateToken(SECRET);
    const valid = await verifyToken(token, SECRET);
    expect(valid).toBe(true);
  });

  it("returns false when the token is malformed (wrong number of segments)", async () => {
    expect(await verifyToken("not.a.valid.token.at.all", SECRET)).toBe(false);
    expect(await verifyToken("only-two.parts", SECRET)).toBe(false);
    expect(await verifyToken("", SECRET)).toBe(false);
  });

  it("returns false when the signature has been tampered with", async () => {
    const token = await generateToken(SECRET);
    const parts = token.split(".");
    parts[2]    = "0".repeat(parts[2].length); // replace with all zeros
    const tampered = parts.join(".");
    expect(await verifyToken(tampered, SECRET)).toBe(false);
  });

  it("returns false when the timestamp is beyond the window", async () => {
    // Generate a token with a timestamp 31 minutes in the past
    const pastTs = Date.now() - 31 * 60_000;
    const nonce  = crypto.randomUUID();
    const payload = `${pastTs}.${nonce}`;

    // Sign it properly so the signature is valid — only the timestamp is stale
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(SECRET),
      { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
    );
    const sig = await crypto.subtle.sign(
      "HMAC", key, new TextEncoder().encode(payload)
    );
    const sigHex = [...new Uint8Array(sig)]
      .map(b => b.toString(16).padStart(2, "0")).join("");
    const staleToken = `${payload}.${sigHex}`;

    expect(await verifyToken(staleToken, SECRET, 30 * 60_000)).toBe(false);
  });

  it("returns false when verified with the wrong secret", async () => {
    const token = await generateToken(SECRET);
    const valid = await verifyToken(token, "wrong-secret-" + SECRET);
    expect(valid).toBe(false);
  });

  it("uses constant-time comparison (no early exit on char mismatch)", async () => {
    // We can't directly test constant-time behaviour, but we can verify
    // that tokens with different-length signatures are rejected without throwing.
    const token = await generateToken(SECRET);
    const parts = token.split(".");
    parts[2]    = "ab"; // too short
    expect(await verifyToken(parts.join("."), SECRET)).toBe(false);
  });

  it("accepts a custom window size", async () => {
    const token = await generateToken(SECRET);
    // 1ms window — token is already expired by the time we verify
    await new Promise(r => setTimeout(r, 2));
    const valid = await verifyToken(token, SECRET, 1);
    expect(valid).toBe(false);
  });
});

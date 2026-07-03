/**
 * sign.ts
 *
 * HMAC-SHA256 session cookie generation and verification.
 *
 * Token format: `{timestamp}.{uuid}.{hmac-sha256-hex}`
 *
 *   timestamp — epoch ms as a decimal string (for expiry checking)
 *   uuid      — random UUID v4 (nonce; prevents replay if timestamp is guessed)
 *   signature — HMAC-SHA256 of "{timestamp}.{uuid}" with the PROXY_HMAC_SECRET
 *
 * Cookie name: __Host-as-session  (Host-prefix enforces Secure + Path=/)
 *
 * Uses the Web Crypto API (crypto.subtle) — available in both
 * Cloudflare Workers and Node 20+.
 */

const DEFAULT_WINDOW_MS = 30 * 60_000; // 30 minutes

// ── Internal helpers ───────────────────────────────────────────────────────

async function importKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

function toHex(buffer: ArrayBuffer): string {
  return [...new Uint8Array(buffer)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Generates a signed session token.
 *
 * @param secret - 64-char hex HMAC secret (PROXY_HMAC_SECRET env var)
 * @returns      token string in `timestamp.nonce.signature` format
 */
export async function generateToken(secret: string): Promise<string> {
  const timestamp = Date.now();
  const nonce     = crypto.randomUUID();
  const payload   = `${timestamp}.${nonce}`;

  const key = await importKey(secret);
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payload)
  );

  return `${payload}.${toHex(sig)}`;
}

/**
 * Verifies a session token.
 *
 * Returns `true` only when:
 *   1. The token has exactly 3 dot-separated segments
 *   2. The timestamp is within `windowMs` of now
 *   3. The HMAC signature is valid (constant-time comparison via crypto.subtle.verify)
 *
 * @param token    - Token string from the __Host-as-session cookie
 * @param secret   - HMAC secret (must match the one used to generate the token)
 * @param windowMs - Validity window in milliseconds (default 30 minutes)
 * @returns        `true` if valid, `false` for any failure
 */
export async function verifyToken(
  token: string,
  secret: string,
  windowMs: number = DEFAULT_WINDOW_MS
): Promise<boolean> {
  const parts = token.split(".");
  if (parts.length !== 3) return false;

  const [rawTs, nonce, sigHex] = parts;
  if (!rawTs || !nonce || !sigHex) return false;

  // 1. Check timestamp window
  const ts  = parseInt(rawTs, 10);
  const age = Date.now() - ts;
  if (isNaN(ts) || age < 0 || age > windowMs) return false;

  // 2. Re-derive the expected signature
  const payload = `${rawTs}.${nonce}`;

  let key: CryptoKey;
  try {
    key = await importKey(secret);
  } catch {
    return false;
  }

  // Convert the hex signature string back to bytes
  // If the hex string has an odd length or contains invalid chars, this will
  // produce an incorrect buffer — crypto.subtle.verify will then return false.
  let sigBytes: Uint8Array;
  try {
    const pairs = sigHex.match(/.{1,2}/g) ?? [];
    sigBytes = new Uint8Array(pairs.map((h) => parseInt(h, 16)));
    // Reject obviously wrong sizes (SHA-256 = 32 bytes = 64 hex chars)
    if (sigBytes.length !== 32) return false;
  } catch {
    return false;
  }

  // 3. Constant-time verification via crypto.subtle.verify
  try {
    return await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes,
      new TextEncoder().encode(payload)
    );
  } catch {
    return false;
  }
}

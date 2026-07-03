# Ancient Systems — Serverless Proxy

Cloudflare Workers backend proxy for the Ancient Systems app.  
Handles token exchange, Redis caching, and rate limiting for Cliniko, Gmail, and GoCardless (Mettle).

---

## Architecture overview

```
Today card frontend
       │
       ▼ HTTPS + __Host-as-session cookie
Cloudflare Worker  (this repo)
       │
       ├── Upstash Redis  (token cache + rate limiting)
       ├── Cliniko API    (appointments)
       ├── Google OAuth   (unread reply count)
       └── GoCardless API (Mettle transactions)
```

The worker **never exposes API keys** to the client. All credentials live in Cloudflare's secret vault.

---

## Prerequisites

| Tool        | Version |
|-------------|---------|
| Node.js     | ≥ 20    |
| npm         | ≥ 10    |
| Wrangler    | ≥ 3.60  |

```bash
npm install -g wrangler
wrangler login
```

---

## Repository structure

```
.
├── .github/
│   └── workflows/
│       └── deploy.yml          # CI/CD: test → deploy → Slack notify
├── scripts/
│   └── slack-notify.mjs        # Block Kit Slack notification script
├── src/
│   ├── index.ts                # Worker entry point + router (add your own)
│   ├── types.ts                # Shared TypeScript types
│   └── lib/
│       ├── token.ts            # Cliniko / Gmail / GoCardless token logic
│       ├── ratelimit.ts        # Atomic Lua check-and-increment limiter
│       ├── cache.ts            # Redis read/write helpers + createRedis()
│       ├── normalise.ts        # Data transformation (appointments, income)
│       └── sign.ts             # HMAC-SHA256 session cookie
├── test/
│   ├── token.test.ts           # 18 tests — token exchange flows
│   ├── ratelimit.test.ts       # 8 tests  — atomic rate limiter
│   ├── cache.test.ts           # 10 tests — pipeline read/write
│   ├── normalise.test.ts       # 17 tests — appointment & income transforms
│   └── sign.test.ts            # 12 tests — HMAC token generation/verification
├── package.json
├── tsconfig.json
├── vitest.config.ts
└── wrangler.toml
```

---

## One-time setup: GitHub Secrets

Add these four secrets in **GitHub → Settings → Secrets and variables → Actions**:

| Secret name              | What it is                                          |
|--------------------------|-----------------------------------------------------|
| `CLOUDFLARE_API_TOKEN`   | CF API token with **Workers: Edit** permission      |
| `CLOUDFLARE_ACCOUNT_ID`  | Your Cloudflare account ID (Dashboard → right rail) |
| `CF_ACCOUNT_SUBDOMAIN`   | Your `*.workers.dev` subdomain (e.g. `toby`)        |
| `SLACK_WEBHOOK_URL`      | Slack Incoming Webhook URL for deploy notifications |

> **How to create a Cloudflare API token:**  
> Cloudflare Dashboard → My Profile → API Tokens → Create Token  
> Use the **Edit Cloudflare Workers** template, then scope it to your account.

---

## One-time setup: Wrangler Secrets (API keys in CF vault)

Run each command and paste the value when prompted. These secrets are stored encrypted in Cloudflare's vault — they are **never** in your repo or in GitHub Actions.

```bash
# Cliniko
wrangler secret put CLINIKO_API_KEY

# Gmail OAuth
wrangler secret put GMAIL_CLIENT_ID
wrangler secret put GMAIL_CLIENT_SECRET
wrangler secret put GMAIL_REFRESH_TOKEN

# GoCardless (Nordigen / Mettle)
wrangler secret put GOCARDLESS_SECRET_ID
wrangler secret put GOCARDLESS_SECRET_KEY

# Upstash Redis
wrangler secret put UPSTASH_REDIS_URL
wrangler secret put UPSTASH_REDIS_TOKEN

# HMAC session signing
wrangler secret put PROXY_HMAC_SECRET
```

Or use the npm shortcuts:

```bash
npm run secret:cliniko
npm run secret:gmail-id
npm run secret:gmail-sec
npm run secret:gmail-ref
npm run secret:gc-id
npm run secret:gc-key
npm run secret:redis-url
npm run secret:redis-tok
npm run secret:hmac
```

> **Generating a PROXY_HMAC_SECRET:**  
> ```bash
> node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
> ```

---

## Non-secret variables (wrangler.toml)

These are committed to the repo — they are not sensitive:

| Variable                    | Value                              |
|-----------------------------|------------------------------------|
| `ALLOWED_ORIGIN`            | `https://ancient-systems.pplx.app` |
| `CLINIKO_SHARD`             | `uk1`                              |
| `GOCARDLESS_INSTITUTION_ID` | `METTLE_NWBKGB2L`                  |

Edit `wrangler.toml` to change these.

---

## Slack Incoming Webhook setup

1. Go to **api.slack.com/apps → Your App → Incoming Webhooks**
2. Enable Incoming Webhooks and click **Add New Webhook to Workspace**
3. Choose the channel (e.g. `#ancient-systems-deploys`)
4. Copy the webhook URL
5. Add it as the `SLACK_WEBHOOK_URL` GitHub secret

Notifications arrive as a rich Block Kit message including:  
- ✅ / ❌ deploy outcome  
- Commit SHA and message  
- Branch and author  
- Run link back to GitHub Actions  

---

## Running tests locally

```bash
npm install
npm test
```

Expected output:

```
✓ test/token.test.ts      (18 tests)
✓ test/ratelimit.test.ts   (8 tests)
✓ test/cache.test.ts      (10 tests)
✓ test/normalise.test.ts  (17 tests)
✓ test/sign.test.ts       (12 tests)

Tests  62 passed (62)
```

All tests are fully in-process — no Redis, no network, no real API credentials needed.

---

## Local development

```bash
npm run dev
```

Wrangler starts a local dev server at `http://localhost:8787`.  
You'll need to have already set your secrets via `wrangler secret put` (they are loaded automatically in dev mode).

---

## Deploying manually

```bash
npm run deploy
```

Or push to `main` — the GitHub Actions workflow will test and deploy automatically.

---

## CI/CD pipeline (GitHub Actions)

**File:** `.github/workflows/deploy.yml`

Three jobs run in sequence on every push to `main`:

```
push to main
     │
     ▼
  ┌──────┐
  │ test │  Vitest suite with mocked Redis
  └──┬───┘
     │ pass
     ▼
  ┌────────┐
  │ deploy │  wrangler deploy → health check → GitHub Step Summary
  └──┬─────┘
     │ always
     ▼
  ┌────────┐
  │ notify │  Slack Block Kit message (success or failure)
  └────────┘
```

On PRs (not `main`): only the `test` job runs.

**Concurrency:** `cancel-in-progress: true` — a new push cancels any in-flight deploy for the same branch.

---

## Rate limits (enforced by the proxy)

| Upstream    | Key              | Limit      | Window  |
|-------------|------------------|------------|---------|
| Cliniko     | `rl:cliniko:day` | 96/day     | 24 h    |
| Gmail       | `rl:gmail:day`   | 144/day    | 24 h    |
| GoCardless  | `rl:gc:day`      | 4/day      | 24 h    |
| Per-IP      | `rl:ip:{hash}`   | 60/5 min   | 5 min   |

---

## Redis key schema

| Key                 | TTL        | Contents                          |
|---------------------|------------|-----------------------------------|
| `as:appointments`   | 900 s      | Normalised appointment array      |
| `as:replies`        | 600 s      | Unread Gmail count (integer)      |
| `as:income`         | 3 600 s    | Normalised income object          |
| `gmail:access_token`| 3 300 s    | Gmail OAuth access token          |
| `gc:access_token`   | 82 800 s   | GoCardless access token           |
| `gc:refresh_token`  | 2 419 200 s| GoCardless refresh token          |
| `rl:*:day`          | 86 400 s   | Daily rate-limit counters         |
| `rl:ip:{hash}`      | 300 s      | Per-IP burst counters             |

---

## Proxy response envelope

Every data endpoint returns:

```json
{
  "status":   "ok" | "stale" | "unavailable",
  "data":     { ... } | null,
  "cachedAt": 1751200000000,
  "age":      47
}
```

- `ok` — fresh data from upstream
- `stale` — serving cached data (upstream call failed or rate-limited)
- `unavailable` — no cached data and upstream unreachable

---

## Session cookie

The worker issues an `__Host-as-session` cookie:

```
__Host-as-session=<timestamp>.<uuid>.<hmac-sha256>; Secure; HttpOnly; SameSite=Strict; Path=/
```

Valid for **30 minutes**. The HMAC is verified on every authenticated request using `PROXY_HMAC_SECRET`.

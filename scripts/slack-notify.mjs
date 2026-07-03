#!/usr/bin/env node
/**
 * slack-notify.mjs
 *
 * Posts a deployment summary to a Slack channel via an Incoming Webhook.
 * Designed to run as a GitHub Actions step — reads all data from env vars.
 *
 * Usage:
 *   node scripts/slack-notify.mjs
 *
 * Required env vars (set by the workflow):
 *   SLACK_WEBHOOK_URL   — Slack Incoming Webhook URL (from GitHub Secret)
 *   DEPLOY_STATUS       — "success" | "failed"
 *   DEPLOY_EMOJI        — e.g. "✅" or "🔴"
 *   DEPLOY_COLOR        — hex colour for the Slack attachment sidebar
 *   DEPLOY_HEADLINE     — short summary text
 *   WORKER_URL          — deployed Worker URL
 *   DEPLOYED_AT         — ISO 8601 timestamp
 *   COMMIT_SHA          — full commit SHA
 *   COMMIT_MSG          — commit message (first line used)
 *   COMMIT_URL          — link to commit on GitHub
 *   ACTOR               — GitHub username who triggered the push
 *   REPO                — org/repo string
 *   RUN_URL             — link to this Actions run
 */

const {
  SLACK_WEBHOOK_URL,
  DEPLOY_STATUS,
  DEPLOY_EMOJI,
  DEPLOY_COLOR,
  DEPLOY_HEADLINE,
  WORKER_URL,
  DEPLOYED_AT,
  COMMIT_SHA,
  COMMIT_MSG,
  COMMIT_URL,
  ACTOR,
  REPO,
  RUN_URL,
} = process.env;

// ── Guard ─────────────────────────────────────────────────────────────────
if (!SLACK_WEBHOOK_URL) {
  console.log("SLACK_WEBHOOK_URL is not set — skipping Slack notification.");
  process.exit(0);
}

// ── Format helpers ────────────────────────────────────────────────────────
const shortSha = (COMMIT_SHA ?? "unknown").slice(0, 7);

// Use only the first line of the commit message (strip body)
const commitSummary = (COMMIT_MSG ?? "").split("\n")[0].trim() || "(no message)";

// Format the ISO timestamp for London time
function formatLondonTime(isoString) {
  if (!isoString) return "—";
  try {
    return new Intl.DateTimeFormat("en-GB", {
      timeZone:  "Europe/London",
      dateStyle: "short",
      timeStyle: "short",
    }).format(new Date(isoString));
  } catch {
    return isoString;
  }
}

const deployedAtLocal = formatLondonTime(DEPLOYED_AT);
const isSuccess = DEPLOY_STATUS === "success";

// ── Slack Block Kit payload ───────────────────────────────────────────────
// Uses the Attachments API (with color sidebar) for visual status at a glance.
// The blocks array provides structured, readable layout.
const payload = {
  // Fallback text for notifications / unfurling
  text: `${DEPLOY_EMOJI} *Ancient Systems Proxy* — ${DEPLOY_HEADLINE}`,

  attachments: [
    {
      color:     DEPLOY_COLOR ?? (isSuccess ? "#437A22" : "#A12C7B"),
      fallback:  `Deployment ${DEPLOY_STATUS}: ${WORKER_URL ?? "—"}`,

      blocks: [
        // ── Header ──────────────────────────────────────────────────────
        {
          type: "header",
          text: {
            type:  "plain_text",
            text:  `${DEPLOY_EMOJI}  Ancient Systems Proxy`,
            emoji: true,
          },
        },

        // ── Status line ──────────────────────────────────────────────────
        {
          type:   "section",
          text: {
            type: "mrkdwn",
            text: `*${DEPLOY_HEADLINE}*`,
          },
        },

        { type: "divider" },

        // ── Deployment details ────────────────────────────────────────────
        {
          type: "section",
          fields: [
            {
              type: "mrkdwn",
              text: `*Worker URL*\n<${WORKER_URL ?? "#"}|${WORKER_URL ?? "—"}>`,
            },
            {
              type: "mrkdwn",
              text: `*Deployed at*\n${deployedAtLocal} (London)`,
            },
            {
              type: "mrkdwn",
              text: `*Commit*\n<${COMMIT_URL ?? "#"}|\`${shortSha}\`> — ${commitSummary}`,
            },
            {
              type: "mrkdwn",
              text: `*Author*\n${ACTOR ?? "—"}`,
            },
          ],
        },

        // ── Action buttons ────────────────────────────────────────────────
        {
          type: "actions",
          elements: [
            {
              type:      "button",
              text:      { type: "plain_text", text: "View run", emoji: true },
              url:       RUN_URL ?? "#",
              style:     isSuccess ? "primary" : "danger",
              action_id: "view_run",
            },
            ...(WORKER_URL ? [{
              type:      "button",
              text:      { type: "plain_text", text: "Open Worker", emoji: true },
              url:       WORKER_URL,
              action_id: "open_worker",
            }] : []),
          ],
        },

        // ── Footer ────────────────────────────────────────────────────────
        {
          type:     "context",
          elements: [
            {
              type: "mrkdwn",
              text: `Repository: <https://github.com/${REPO ?? ""}|${REPO ?? "—"}>  ·  Ancient Systems v1`,
            },
          ],
        },
      ],
    },
  ],
};

// ── Send ──────────────────────────────────────────────────────────────────
async function postToSlack() {
  const response = await fetch(SLACK_WEBHOOK_URL, {
    method:  "POST",
    headers: { "Content-Type": "application/json" },
    body:    JSON.stringify(payload),
  });

  const responseText = await response.text();

  if (!response.ok) {
    console.error(
      `Slack notification failed: HTTP ${response.status} — ${responseText}`
    );
    // Exit 0 — a Slack failure should never block the pipeline
    process.exit(0);
  }

  console.log(`Slack notification sent (HTTP ${response.status}): ${responseText}`);
}

postToSlack().catch((err) => {
  // Catch network errors gracefully — never fail the pipeline over a notification
  console.error("Slack notification error (non-fatal):", err.message);
  process.exit(0);
});

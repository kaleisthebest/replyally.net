// Email out of the engine. Every message is first written to the D1 outbox table, then:
//   DRY_RUN on (default): marked 'dry_run', nothing is sent.
//   MAIL_MODE=gmail and DRY_RUN=false: sent from hello@replyally.net through the Gmail API
//     (Google Workspace, covered by the Workspace BAA). NEEDS a Gmail OAuth refresh token for
//     hello@ with scope https://www.googleapis.com/auth/gmail.send (GMAIL_REFRESH_TOKEN, plus the
//     same GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET). Untested until those exist.
//   MAIL_ALLOWLIST (comma-separated addresses): when set, any other recipient is 'blocked'. Use it
//     for the first live tests so only our own inbox can receive mail.
// Healthcare emails never contain review text or reviewer names (see engine.js), so nothing
// patient-related passes through Cloudflare or the outbox.

import { isDryRun } from "./google.js";

const FROM = "Reply Ally <hello@replyally.net>";

export async function queueEmail(env, { leadId, kind, to, subject, text, html }) {
  const r = await env.DB.prepare(
    "INSERT INTO outbox (lead_id, kind, to_email, subject, body_text, body_html) VALUES (?, ?, ?, ?, ?, ?)"
  ).bind(leadId ?? null, kind, to, subject, text, html || null).run();
  const id = r.meta.last_row_id;
  const { status, error } = await deliver(env, { to, subject, text, html });
  await env.DB.prepare(
    "UPDATE outbox SET status = ?, error = ?, sent_at = CASE WHEN ? = 'sent' THEN datetime('now') END WHERE id = ?"
  ).bind(status, error || null, status, id).run();
  return { id, status };
}

async function deliver(env, msg) {
  if (isDryRun(env)) return { status: "dry_run" };
  const allow = (env.MAIL_ALLOWLIST || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (allow.length && !allow.includes(msg.to.toLowerCase())) return { status: "blocked", error: "not in MAIL_ALLOWLIST" };
  if ((env.MAIL_MODE || "").toLowerCase() !== "gmail") return { status: "blocked", error: "MAIL_MODE is not gmail" };
  try {
    await sendGmail(env, msg);
    return { status: "sent" };
  } catch (e) {
    return { status: "failed", error: String(e.message || e).slice(0, 300) };
  }
}

async function gmailToken(env) {
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: env.GOOGLE_CLIENT_ID || "", client_secret: env.GOOGLE_CLIENT_SECRET || "",
      refresh_token: env.GMAIL_REFRESH_TOKEN || "", grant_type: "refresh_token",
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) throw new Error(`Gmail token error ${res.status}`);
  return body.access_token;
}

async function sendGmail(env, { to, subject, text, html }) {
  const raw = buildMime({ from: FROM, to, subject, text, html });
  const res = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
    method: "POST",
    headers: { authorization: `Bearer ${await gmailToken(env)}`, "content-type": "application/json" },
    body: JSON.stringify({ raw }),
  });
  if (!res.ok) throw new Error(`Gmail send ${res.status}`);
}

function b64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function buildMime({ from, to, subject, text, html }) {
  const boundary = "ra_" + crypto.getRandomValues(new Uint32Array(2)).join("");
  const lines = [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: =?UTF-8?B?${b64(subject)}?=`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    b64(text),
  ];
  if (html) {
    lines.push(`--${boundary}`, "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(html));
  }
  lines.push(`--${boundary}--`, "");
  return b64(lines.join("\r\n")).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Reply Ally review reply engine (Cloudflare Worker). See engine/README.md.
//
// Cron: runs the engine (engine.js runOnce).
// HTTP:
//   GET  /             status: modes, counts, today's spend (no secrets, no review content)
//   GET  /r/<token>    owner's private approve / edit / skip page for one review
//   POST /r/<token>    the owner's decision (action=approve|skip, text or template)
//   POST /run          run the engine now           (Authorization: Bearer <token>, hashes in engine_tokens)
//   POST /mock-location {lead_id}  add a fake location for a signup, GOOGLE_MODE=mock only (same auth)
//   GET  /oauth/google/start      redirect to Google OAuth consent screen
//   GET  /oauth/google/callback   exchange code for tokens, display refresh token to user

import { runOnce, loadClient, postOne, sha256, settings } from "./engine.js";
import { googleClient, isDryRun } from "./google.js";
import { checkReply, healthcareReply, healthcareTemplateKeys } from "./policy.js";
import { page, renderApproval, renderDone } from "./pages.js";
import { model } from "./drafter.js";
import { oauthStart, oauthCallback } from "./oauth.js";

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(runOnce(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      const m = url.pathname.match(/^\/r\/([0-9a-f]{48})$/);
      if (m) return approval(request, env, m[1]);
      if (request.method === "GET" && url.pathname === "/") return json(200, await status(env));
      if (request.method === "GET" && url.pathname === "/oauth/google/start") return oauthStart(env, request.url);
      if (request.method === "GET" && url.pathname === "/oauth/google/callback") return oauthCallback(env, request.url);
      if (!(await authorized(request, env))) return json(401, { error: "unauthorized" });
      if (request.method === "POST" && url.pathname === "/run") return json(200, await runOnce(env));
      if (request.method === "POST" && url.pathname === "/mock-location") return addMockLocation(request, env);
      return json(404, { error: "not_found" });
    } catch (err) {
      console.log("engine http error", String(err && err.message || err).slice(0, 200));
      return json(500, { error: "server_error" });
    }
  },
};

function json(status, body) {
  return new Response(JSON.stringify(body, null, 2), {
    status, headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function authorized(request, env) {
  const m = (request.headers.get("authorization") || "").match(/^Bearer\s+(\S{24,})$/);
  if (!m) return false;
  return !!(await env.DB.prepare("SELECT 1 FROM engine_tokens WHERE hash = ?").bind(await sha256(m[1])).first());
}

async function status(env) {
  const counts = await env.DB.prepare("SELECT status, COUNT(*) AS n FROM reviews GROUP BY status").all();
  const locs = await env.DB.prepare("SELECT status, COUNT(*) AS n FROM gbp_locations GROUP BY status").all();
  const last = await env.DB.prepare("SELECT started_at, mode, stats_json, error FROM engine_runs ORDER BY id DESC LIMIT 1").first();
  return {
    service: "Reply Ally review reply engine",
    google_mode: (env.GOOGLE_MODE || "mock").toLowerCase(),
    dry_run: isDryRun(env),
    mail_mode: (env.MAIL_MODE || "none").toLowerCase(),
    claude_mode: (env.CLAUDE_MODE || "live").toLowerCase(),
    anthropic_key_set: !!env.ANTHROPIC_API_KEY,
    google_oauth_set: !!(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET && env.GOOGLE_REFRESH_TOKEN),
    model: model(env),
    reviews: Object.fromEntries(counts.results.map((r) => [r.status, r.n])),
    locations: Object.fromEntries(locs.results.map((r) => [r.status, r.n])),
    last_run: last || null,
  };
}

async function addMockLocation(request, env) {
  if ((env.GOOGLE_MODE || "mock").toLowerCase() !== "mock") return json(400, { error: "mock_mode_only" });
  const data = await request.json().catch(() => ({}));
  if (!Number.isInteger(data.lead_id)) return json(422, { error: "lead_id required" });
  const r = await env.DB.prepare(
    "INSERT OR IGNORE INTO gbp_locations (lead_id, google_account, google_location, title, status, is_mock) VALUES (?, 'accounts/mock', ?, ?, 'active', 1)"
  ).bind(data.lead_id, `locations/mock-${data.lead_id}`, `Mock location for lead ${data.lead_id}`).run();
  return json(200, { ok: true, added: r.meta.changes });
}

async function findByToken(env, token) {
  return env.DB.prepare(
    `SELECT r.*, l.title, l.maps_uri, rs.office_phone FROM reviews r
       JOIN gbp_locations l ON l.id = r.location_id
       LEFT JOIN reply_settings rs ON rs.lead_id = r.lead_id
      WHERE r.approval_token_hash = ?`
  ).bind(await sha256(token)).first();
}

async function approval(request, env, token) {
  const review = await findByToken(env, token);
  if (!review) return page("Not found", `<div class="card"><h1>This link isn't valid.</h1><p>It may have expired. Email hello@replyally.net if you need help.</p></div>`, 404);
  const healthcare = review.healthcare === 1;
  const client = await loadClient(env, review.lead_id);
  if (!client || client.canceled) {
    return page("Canceled", `<div class="card"><h1>Your Reply Ally account is canceled.</h1><p>Nothing will be posted. Email hello@replyally.net if this is a mistake.</p></div>`);
  }
  const open = review.status === "awaiting_approval" && review.approval_expires_at > sqlNow();
  // GET never changes anything (email link scanners open links).
  if (request.method === "GET") return open ? renderApproval(review, { token, healthcare }) : renderDone(review);
  if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
  if (!open) return renderDone(review);

  const form = await request.formData();
  const action = form.get("action");
  if (action === "skip") {
    await env.DB.prepare("UPDATE reviews SET status = 'skipped', decided_at = datetime('now'), decided_by = 'owner' WHERE id = ? AND status = 'awaiting_approval'")
      .bind(review.id).run();
    return renderDone({ ...review, status: "skipped" });
  }
  if (action !== "approve") return renderApproval(review, { token, healthcare });

  let text, templateKey = null;
  if (healthcare) {
    templateKey = String(form.get("template") || "");
    if (!healthcareTemplateKeys(review.star_rating).includes(templateKey)) return renderApproval(review, { token, healthcare });
    text = healthcareReply(templateKey, review.office_phone);
  } else {
    text = String(form.get("text") || "").trim();
  }
  const problems = checkReply(text, { healthcare });
  if (problems.length) return renderApproval(review, { token, healthcare, problems, text });

  // The owner approved it here, so this also counts as telling them about the reply (48h rule).
  const upd = await env.DB.prepare(
    `UPDATE reviews SET status = 'approved', final_text = ?, template_key = COALESCE(?, template_key),
       decided_at = datetime('now'), decided_by = 'owner', notified_at = datetime('now')
     WHERE id = ? AND status = 'awaiting_approval'`
  ).bind(text, templateKey, review.id).run();
  if (upd.meta.changes) await postOne(env, googleClient(env), review.id);
  const after = await findByToken(env, token);
  return renderDone({ ...(after || review), paused: client.paused });
}

function sqlNow() {
  return new Date().toISOString().slice(0, 19).replace("T", " ");
}

export { settings, loadClient };

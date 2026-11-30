// One scheduled run of the reply engine:
//   1. sync locations   (live mode only) new Google locations land as 'unmatched'; a person matches
//                       each one to a signup and sets status 'active' before anything happens there
//   2. poll reviews     new reviews without an owner reply, for active locations
//   3. handle new       route each review: auto-post, email the owner to approve, or no reply
//   4. post approved    replies the owner approved (also posted right away from the approve page)
//   5. notify           tell each client about auto-posted replies, well within 48 hours
//   6. expire + purge   old approval links expire; review content is cleared after 30 days
//
// Healthcare rule: their review text and reviewer names are dropped as soon as they arrive from
// Google, before anything is stored, logged, emailed or sent to Claude. Their replies are fixed text.
// Logging rule: never console.log review text, reviewer names or drafts. Counts only.

import { googleClient, isDryRun } from "./google.js";
import { queueEmail } from "./mailer.js";
import { draftReply, estCost } from "./drafter.js";
import {
  clientFrom, decideRoute, profileCovered, checkReply, healthcareReply, pickHealthcareTemplate,
} from "./policy.js";
import { approvalEmail, postedNoticeEmail } from "./pages.js";

const num = (v, d) => (Number.isFinite(Number(v)) && v !== "" && v != null ? Number(v) : d);

export function settings(env) {
  return {
    pollMinutes: num(env.POLL_MINUTES, 60),
    reviewsPerTick: num(env.REVIEWS_PER_TICK, 10),
    dailyCapUsd: num(env.DAILY_CAP_USD, 5),
    approvalDays: num(env.APPROVAL_DAYS, 14),
    notifyAfterHours: num(env.NOTIFY_AFTER_HOURS, 12),
    retentionDays: num(env.RETENTION_DAYS, 30),
    healthcareAutoAllowed: String(env.HEALTHCARE_AUTO_ALLOWED || "false").toLowerCase() === "true",
    appUrl: (env.APP_URL || "https://replyally-engine.kale-truong.workers.dev").replace(/\/$/, ""),
  };
}

export async function runOnce(env, { google } = {}) {
  const g = google || googleClient(env);
  const s = settings(env);
  const mode = `${g.mode}${isDryRun(env) ? "+dry_run" : ""}`;
  const run = await env.DB.prepare("INSERT INTO engine_runs (mode) VALUES (?)").bind(mode).run();
  const stats = { synced: 0, fetched: 0, inserted: 0, auto_posted: 0, sent_for_approval: 0, not_in_plan: 0,
    posted_approved: 0, notices: 0, expired: 0, purged: 0, failed: 0, waiting: 0 };
  let error = null;
  try {
    if (g.mode === "live") stats.synced = await syncLocations(env, g);
    await pollReviews(env, g, s, stats);
    await handleNew(env, g, s, stats);
    await postApproved(env, g, stats);
    stats.notices = await sendNotices(env, s);
    stats.expired = await expireApprovals(env);
    stats.purged = await purge(env, s);
  } catch (e) {
    error = String(e && e.message || e).slice(0, 300);
  }
  await env.DB.prepare("UPDATE engine_runs SET finished_at = datetime('now'), stats_json = ?, error = ? WHERE id = ?")
    .bind(JSON.stringify(stats), error, run.meta.last_row_id).run();
  console.log("reply engine run", mode, JSON.stringify(stats), error || "");
  return { mode, stats, error };
}

// ---------- clients ----------

export async function loadClient(env, leadId) {
  const lead = await env.DB.prepare("SELECT * FROM leads WHERE id = ?").bind(leadId).first();
  // Only real signups (not abandoned checkouts or report requests).
  if (!lead || lead.kind !== "signup") return null;
  const info = await env.DB.prepare("SELECT * FROM business_info WHERE lead_id = ?").bind(leadId).first();
  const rs = await env.DB.prepare("SELECT * FROM reply_settings WHERE lead_id = ?").bind(leadId).first();
  return clientFrom(lead, info, rs);
}

// ---------- 1. locations ----------

async function syncLocations(env, g) {
  let n = 0;
  for (const loc of await g.listLocations()) {
    const r = await env.DB.prepare(
      "INSERT OR IGNORE INTO gbp_locations (google_account, google_location, title, maps_uri) VALUES (?, ?, ?, ?)"
    ).bind(loc.account, loc.location, loc.title, loc.mapsUri).run();
    n += r.meta.changes || 0;
  }
  return n;
}

// ---------- 2. reviews ----------

async function pollReviews(env, g, s, stats) {
  const due = await env.DB.prepare(
    `SELECT * FROM gbp_locations WHERE status = 'active' AND lead_id IS NOT NULL
       AND (last_polled_at IS NULL OR last_polled_at <= datetime('now', ?)) ORDER BY id LIMIT 25`
  ).bind(`-${s.pollMinutes} minutes`).all();
  for (const loc of due.results) {
    const client = await loadClient(env, loc.lead_id);
    if (!client || client.paused) continue;
    const reviews = await g.listReviews(loc.google_account, loc.google_location, { isMock: loc.is_mock === 1 });
    stats.fetched += reviews.length;
    for (const r of reviews) {
      if (r.hasReply || !(r.starRating >= 1 && r.starRating <= 5)) continue;
      const hc = client.healthcare;
      const ins = await env.DB.prepare(
        `INSERT OR IGNORE INTO reviews (location_id, lead_id, google_review_id, star_rating, reviewer_name, comment,
           review_created_at, review_updated_at, healthcare) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(loc.id, loc.lead_id, r.reviewId, r.starRating,
        hc ? null : (r.reviewerName || null), hc ? null : (r.comment || ""),
        r.createTime || null, r.updateTime || null, hc ? 1 : 0).run();
      stats.inserted += ins.meta.changes || 0;
    }
    await env.DB.prepare("UPDATE gbp_locations SET last_polled_at = datetime('now') WHERE id = ?").bind(loc.id).run();
  }
}

// ---------- 3. new reviews ----------

async function spentToday(env) {
  const r = await env.DB.prepare(
    "SELECT COALESCE(SUM(est_cost_usd), 0) AS usd FROM reviews WHERE decided_at >= date('now') OR approval_sent_at >= date('now')"
  ).first();
  return r ? r.usd : 0;
}

async function handleNew(env, g, s, stats) {
  // Read more rows than we handle, so reviews of paused clients don't block everyone else.
  const rows = await env.DB.prepare(
    `SELECT r.*, l.title AS location_title, l.maps_uri AS location_maps_uri FROM reviews r
       JOIN gbp_locations l ON l.id = r.location_id WHERE r.status = 'new' ORDER BY r.id LIMIT ?`
  ).bind(s.reviewsPerTick * 10).all();
  let handled = 0;
  for (const review of rows.results) {
    if (handled >= s.reviewsPerTick) break;
    // Client settings (pause, cancel, reply mode, profiles) are read fresh for every review.
    const client = await loadClient(env, review.lead_id);
    if (client && client.canceled) {
      await env.DB.prepare("UPDATE reviews SET status = 'skipped', route_reason = 'canceled' WHERE id = ?").bind(review.id).run();
      continue;
    }
    if (!client || client.paused) { stats.waiting++; continue; }
    handled++;
    // A review row stored as healthcare stays healthcare, even if the client flag changed since.
    if (review.healthcare === 1) client.healthcare = true;
    let { route, reason, source } = decideRoute(client, review, { healthcareAutoAllowed: s.healthcareAutoAllowed });
    // Auto-reply consent covers only the profiles the owner listed (they can edit them on their link).
    if (route === "auto" && !profileCovered(client.profiles, { title: review.location_title, maps_uri: review.location_maps_uri })) {
      route = "approve"; reason = "profile_not_listed";
    }

    if (route === "none") {
      await env.DB.prepare("UPDATE reviews SET status = 'not_in_plan', route = ?, route_reason = ? WHERE id = ?")
        .bind(route, reason, review.id).run();
      stats.not_in_plan++;
      continue;
    }

    let text, templateKey = null, usage = {};
    if (source === "template") {
      templateKey = pickHealthcareTemplate(review.star_rating, review.google_review_id);
      text = healthcareReply(templateKey, client.officePhone);
    } else {
      if ((await spentToday(env)) >= s.dailyCapUsd) { stats.waiting++; continue; }
      try {
        let d = await draftReply(env, client, review);
        usage = { ...(d.usage || {}) };
        // Too short (under 2 sentences)? Ask once more; if it's still short the check below holds it for the owner.
        if (checkReply(d.reply).includes("too_short")) {
          const d2 = await draftReply(env, client, review, {
            hint: "Your last draft was too short. Write 2 to 4 full sentences.",
          });
          usage.input_tokens = (usage.input_tokens || 0) + (d2.usage?.input_tokens || 0);
          usage.output_tokens = (usage.output_tokens || 0) + (d2.usage?.output_tokens || 0);
          if (d2.reply) d = { ...d2, needsOwner: d.needsOwner || d2.needsOwner };
        }
        text = d.reply;
        if (d.needsOwner && route === "auto") { route = "approve"; reason = "claude_flag"; }
      } catch (e) {
        if (e.retryLater) { stats.waiting++; continue; }
        await env.DB.prepare("UPDATE reviews SET status = 'failed', post_error = ? WHERE id = ?")
          .bind(String(e.message).slice(0, 200), review.id).run();
        stats.failed++;
        continue;
      }
    }

    const problems = checkReply(text, { healthcare: client.healthcare });
    if (problems.length && route === "auto") { route = "approve"; reason = "check:" + problems.join(","); }

    await env.DB.prepare(
      `UPDATE reviews SET route = ?, route_reason = ?, draft_source = ?, draft_text = ?, template_key = ?,
         input_tokens = ?, output_tokens = ?, est_cost_usd = ? WHERE id = ?`
    ).bind(route, reason, source, text, templateKey, usage.input_tokens || 0, usage.output_tokens || 0,
      estCost(usage), review.id).run();

    if (route === "auto") {
      await env.DB.prepare("UPDATE reviews SET status = 'approved', decided_at = datetime('now'), decided_by = 'auto', final_text = ? WHERE id = ?")
        .bind(text, review.id).run();
      if (await postOne(env, g, review.id)) stats.auto_posted++; else stats.failed++;
    } else {
      await sendForApproval(env, s, client, { ...review, draft_text: text, route_reason: reason, template_key: templateKey });
      stats.sent_for_approval++;
    }
  }
}

function newToken() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

export async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sendForApproval(env, s, client, review) {
  const token = newToken();
  await env.DB.prepare(
    `UPDATE reviews SET status = 'awaiting_approval', approval_token_hash = ?, approval_sent_at = datetime('now'),
       approval_expires_at = datetime('now', ?) WHERE id = ?`
  ).bind(await sha256(token), `+${s.approvalDays} days`, review.id).run();
  const loc = await env.DB.prepare("SELECT title, maps_uri FROM gbp_locations WHERE id = ?").bind(review.location_id).first();
  const mail = approvalEmail({ client, review, location: loc || {}, link: `${s.appUrl}/r/${token}` });
  await queueEmail(env, { leadId: client.leadId, kind: "approval", to: client.email, ...mail });
}

// ---------- 4. posting ----------

// Posts one approved review. Returns true when posted.
export async function postOne(env, g, reviewId) {
  // Claim the row so two runs can't post the same reply.
  const claim = await env.DB.prepare("UPDATE reviews SET status = 'posting', attempts = attempts + 1 WHERE id = ? AND status = 'approved'")
    .bind(reviewId).run();
  if (!claim.meta.changes) return false;
  const r = await env.DB.prepare(
    `SELECT r.*, l.google_account, l.google_location FROM reviews r JOIN gbp_locations l ON l.id = r.location_id WHERE r.id = ?`
  ).bind(reviewId).first();
  // Canceled: never post. Paused: hold the approved reply until they resume.
  const client = await loadClient(env, r.lead_id);
  if (!client || client.canceled) {
    await env.DB.prepare("UPDATE reviews SET status = 'skipped', route_reason = 'canceled' WHERE id = ?").bind(reviewId).run();
    return false;
  }
  if (client.paused) {
    await env.DB.prepare("UPDATE reviews SET status = 'approved', attempts = attempts - 1 WHERE id = ?").bind(reviewId).run();
    return false;
  }
  const problems = checkReply(r.final_text, { healthcare: r.healthcare === 1 });
  if (problems.length) {
    await env.DB.prepare("UPDATE reviews SET status = 'failed', post_error = ? WHERE id = ?").bind("check:" + problems.join(","), reviewId).run();
    return false;
  }
  try {
    const res = await g.postReply(r.google_account, r.google_location, r.google_review_id, r.final_text);
    await env.DB.prepare("UPDATE reviews SET status = 'posted', posted_at = datetime('now'), post_error = ? WHERE id = ?")
      .bind(res.dryRun ? "dry_run: not sent to Google" : null, reviewId).run();
    return true;
  } catch (e) {
    const next = r.attempts >= 3 ? "failed" : "approved";
    await env.DB.prepare("UPDATE reviews SET status = ?, post_error = ? WHERE id = ?")
      .bind(next, String(e.message || e).slice(0, 200), reviewId).run();
    return false;
  }
}

async function postApproved(env, g, stats) {
  const rows = await env.DB.prepare("SELECT id FROM reviews WHERE status = 'approved' ORDER BY id LIMIT 20").all();
  for (const { id } of rows.results) {
    if (await postOne(env, g, id)) stats.posted_approved++;
  }
}

// ---------- 5. notices (48-hour rule) ----------

// Owner-approved replies count as told (the owner just approved them). Auto replies are batched
// into one email per client once the oldest is notifyAfterHours old (default 12h, so always < 48h).
async function sendNotices(env, s) {
  const due = await env.DB.prepare(
    `SELECT lead_id FROM reviews WHERE status = 'posted' AND decided_by = 'auto' AND notified_at IS NULL
       GROUP BY lead_id HAVING MIN(posted_at) <= datetime('now', ?)`
  ).bind(`-${s.notifyAfterHours} hours`).all();
  let n = 0;
  for (const { lead_id } of due.results) {
    const client = await loadClient(env, lead_id);
    if (!client) continue;
    const rows = await env.DB.prepare(
      `SELECT r.*, l.title FROM reviews r JOIN gbp_locations l ON l.id = r.location_id
        WHERE r.lead_id = ? AND r.status = 'posted' AND r.decided_by = 'auto' AND r.notified_at IS NULL ORDER BY r.id`
    ).bind(lead_id).all();
    if (!rows.results.length) continue;
    const mail = postedNoticeEmail({ client, reviews: rows.results });
    await queueEmail(env, { leadId: lead_id, kind: "posted_notice", to: client.email, ...mail });
    const ids = rows.results.map((r) => r.id);
    await env.DB.prepare(`UPDATE reviews SET notified_at = datetime('now') WHERE id IN (${ids.map(() => "?").join(",")})`)
      .bind(...ids).run();
    n++;
  }
  return n;
}

// ---------- 6. expiry and 30-day purge ----------

async function expireApprovals(env) {
  const r = await env.DB.prepare(
    "UPDATE reviews SET status = 'expired', approval_token_hash = NULL WHERE status = 'awaiting_approval' AND approval_expires_at <= datetime('now')"
  ).run();
  return r.meta.changes || 0;
}

async function purge(env, s) {
  const age = `-${s.retentionDays} days`;
  const r = await env.DB.prepare(
    `UPDATE reviews SET comment = NULL, reviewer_name = NULL, draft_text = NULL, purged_at = datetime('now')
      WHERE purged_at IS NULL AND fetched_at <= datetime('now', ?)`
  ).bind(age).run();
  await env.DB.prepare("UPDATE outbox SET body_text = NULL, body_html = NULL WHERE created_at <= datetime('now', ?) AND body_text IS NOT NULL")
    .bind(age).run();
  return r.meta.changes || 0;
}

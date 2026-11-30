// Cloudflare Pages advanced-mode worker: form and account endpoints, everything else is static.
const MAX = { business: 200, category: 60, area: 200, email: 254, plan: 20, profiles: 600 };

// Exact wording of the signup "Automatic replies" checkbox (site/index.html, #s-auto).
// If the wording changes, bump the version so each stored consent points at the text the person saw.
// v2 (2026-11-30): owners change or stop this from their private account link, not by email.
// The same wording appears on the signup form and on the account page (site/welcome.html, #m-auto).
const AUTO_REPLY_CONSENT_VERSION = "auto-reply-v2-2026-11-30";
const AUTO_REPLY_CONSENT_TEXT =
  "Yes, post replies automatically. I authorize Reply Ally to write and publish replies to 4 and 5 star Google reviews " +
  "on the Google Business Profile(s) I listed, in my business's name, without asking me to approve each one. Replies to " +
  "1 to 3 star reviews, and any review about a legal, health, safety or billing issue, are sent to me to approve first. " +
  "I'll be told about every reply within 48 hours. I can switch to approve-first, pause or stop at any time from my " +
  "private account link, or by removing Reply Ally as a Manager of my profile.";
// Business Associate Agreement accepted at signup by healthcare practices (site/baa.html; frozen copy
// at /baa-v2-2026-11-30). If the agreement changes, publish a new frozen copy and bump this version.
// v2 (2026-11-30) adds the practice's choice of automatic posting for 4 and 5 star reviews.
const BAA_VERSION = "baa-v2-2026-11-30";
// Practices that accepted an older version stay approve-first until they accept the current one.
const BAA_ALLOWS_AUTO = new Set(["baa-v2-2026-11-30"]);
// Optional signup box (site/index.html, #s-apiref): OK to name the customer's profile in our
// Google Business Profile API access application. Same rule: new wording, new version.
const API_REF_VERSION = "api-ref-v2-2026-11-30";
const API_REF_TEXT =
  "Optional: Reply Ally may name our Google Business Profile in its application to Google for Business Profile API " +
  "access, as a business that uses Reply Ally. Google uses this only to check that Reply Ally manages real, established " +
  "profiles. We can withdraw this at any time from our private account link.";
const STRIPE_PORTAL_URL = "https://billing.stripe.com/p/login/7sY6oJ0FpfYe3PudrQ7bW00";
const PLANS = new Set(["Starter", "Pro", "Premium"]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TOKEN_RE = /^[0-9a-f]{32}$/;
// Optional business info page (site/welcome.html). Field name -> max length.
const INFO_FIELDS = { owner_name: 120, description: 1500, tone: 600, mention: 1000, avoid: 1000, signoff: 200, facts: 1000, faqs: 1500 };

function newToken() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function clean(v, max) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

async function saveLead(request, env, kind) {
  let data;
  try {
    data = await request.json();
  } catch {
    return json(400, { error: "bad_json" });
  }
  // Bots fill the hidden "website" field; pretend success and store nothing.
  if (clean(data.website, 200)) return json(200, { ok: true });

  const lead = {
    business: clean(data.business, MAX.business),
    category: clean(data.category, MAX.category),
    area: clean(data.area, MAX.area),
    email: clean(data.email, MAX.email).toLowerCase(),
    plan: PLANS.has(data.plan) ? data.plan : null,
    newsletter: data.newsletter === "on" || data.newsletter === true ? 1 : 0,
    profiles: clean(data.profiles, MAX.profiles),
    autoReply: data.auto_reply_consent === "on" || data.auto_reply_consent === true,
    healthcare: data.healthcare === "on" || data.healthcare === true,
    legal: data.legal === "on" || data.legal === true,
    practiceMode: data.practice_mode === "auto" || data.practice_mode === "review" ? data.practice_mode : "",
    apiRef: data.api_reference_consent === "on" || data.api_reference_consent === true,
    baaAgree: data.baa_agree === "on" || data.baa_agree === true,
    signerName: clean(data.baa_signer_name, 120),
    signerTitle: clean(data.baa_signer_title, 120),
  };
  if (!lead.business || !lead.area || !EMAIL_RE.test(lead.email)) return json(422, { error: "missing_fields" });
  if (kind === "report" && !lead.category) return json(422, { error: "missing_fields" });
  if (kind === "signup" && (!lead.profiles || !lead.plan)) return json(422, { error: "missing_fields" });
  // Medical, dental and legal practices must pick review-first or automatic; there is no default.
  if (kind === "signup" && (lead.healthcare || lead.legal) && !lead.practiceMode) {
    return json(422, { error: "reply_mode_required" });
  }
  // Healthcare practices must accept the BAA (with signer name and title) before checkout.
  if (kind === "signup" && lead.healthcare && (!lead.baaAgree || !lead.signerName || !lead.signerTitle)) {
    return json(422, { error: "baa_required" });
  }

  // Consent record: only signups carry one. reply_mode is "auto" only when the person ticked the
  // separate opt-in box; otherwise every reply goes to them for approval first.
  const isSignup = kind === "signup";
  const healthcare = isSignup && lead.healthcare;
  const practiceType = !isSignup ? null : healthcare ? "healthcare" : lead.legal ? "legal" : null;
  // Practices choose with the review-first / automatic radio (same consent wording as the
  // auto-reply box); everyone else uses the separate opt-in box.
  const consented = isSignup && (practiceType ? lead.practiceMode === "auto" : lead.autoReply);
  const reviewAll = practiceType && lead.practiceMode === "review" ? 1 : 0;
  const ua = clean(request.headers.get("user-agent") || "", 300);
  const apiRef = isSignup && lead.apiRef;
  // Private link token for the optional business info page; signups only.
  const infoToken = isSignup ? newToken() : null;
  await env.DB.prepare(
    "INSERT INTO leads (kind, business, category, area, email, plan, newsletter, ip_country, " +
      "profiles, reply_mode, auto_reply_consent, consent_version, consent_text, consent_at, consent_user_agent, info_token, " +
      "is_healthcare, baa_version, baa_accepted_at, baa_signer_name, baa_signer_title, baa_user_agent, " +
      "api_ref_consent, api_ref_version, api_ref_text, api_ref_at, practice_type, review_all) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, " + (consented ? "datetime('now')" : "NULL") + ", ?, ?, ?, ?, " +
      (healthcare ? "datetime('now')" : "NULL") + ", ?, ?, ?, ?, ?, ?, " +
      (apiRef ? "datetime('now')" : "NULL") + ", ?, ?)"
  )
    .bind(kind, lead.business, lead.category || null, lead.area, lead.email, lead.plan, lead.newsletter,
          request.cf && request.cf.country ? String(request.cf.country) : null,
          isSignup ? lead.profiles : null,
          isSignup ? (consented ? "auto" : "approve") : null,
          consented ? 1 : 0,
          consented ? AUTO_REPLY_CONSENT_VERSION : null,
          consented ? AUTO_REPLY_CONSENT_TEXT : null,
          consented ? ua : null,
          infoToken,
          healthcare ? 1 : 0,
          healthcare ? BAA_VERSION : null,
          healthcare ? lead.signerName : null,
          healthcare ? lead.signerTitle : null,
          healthcare ? ua : null,
          apiRef ? 1 : 0,
          apiRef ? API_REF_VERSION : null,
          apiRef ? API_REF_TEXT : null,
          practiceType,
          reviewAll)
    .run();
  return json(200, infoToken ? { ok: true, info_token: infoToken } : { ok: true });
}

// GET /api/business-info?t=<token> returns saved answers; POST {t, ...fields} saves them.
// The token is the only key: it is random, private to the signup, and never returns an email address.
async function businessInfo(request, env) {
  let data = {};
  let token;
  if (request.method === "GET") {
    token = new URL(request.url).searchParams.get("t") || "";
  } else if (request.method === "POST") {
    try {
      data = await request.json();
    } catch {
      return json(400, { error: "bad_json" });
    }
    token = typeof data.t === "string" ? data.t : "";
  } else {
    return json(405, { error: "method_not_allowed" });
  }
  token = token.trim().toLowerCase();
  if (!TOKEN_RE.test(token)) return json(404, { error: "not_found" });

  const lead = await env.DB.prepare(
    "SELECT id, business, plan, reply_mode, practice_type, is_healthcare, baa_version, profiles, api_ref_consent, " +
      "status, canceled_at FROM leads " +
      "WHERE info_token = ? AND kind = 'signup'"
  ).bind(token).first();
  if (!lead) return json(404, { error: "not_found" });

  if (request.method === "GET") {
    const info = await env.DB.prepare(
      "SELECT " + Object.keys(INFO_FIELDS).join(", ") + ", is_healthcare, updated_at FROM business_info WHERE lead_id = ?"
    ).bind(lead.id).first();
    return json(200, {
      business: lead.business, plan: lead.plan, info: info || null, settings: replySettings(lead), account: accountView(lead, env),
    });
  }

  const cols = Object.keys(INFO_FIELDS);
  const vals = cols.map((k) => clean(data[k], INFO_FIELDS[k]) || null);
  const healthcare = data.is_healthcare === "on" || data.is_healthcare === true ? 1 : 0;
  await env.DB.prepare(
    "INSERT INTO business_info (lead_id, " + cols.join(", ") + ", is_healthcare) VALUES (?, " +
      cols.map(() => "?").join(", ") + ", ?) ON CONFLICT (lead_id) DO UPDATE SET " +
      cols.map((k) => k + " = excluded." + k).join(", ") +
      ", is_healthcare = excluded.is_healthcare, updated_at = datetime('now')"
  ).bind(lead.id, ...vals, healthcare).run();
  return json(200, { ok: true });
}

function accountView(lead, env) {
  return {
    profiles: lead.profiles || "",
    api_ref: !!lead.api_ref_consent,
    canceled: lead.status === "canceled",
    canceled_at: lead.canceled_at || null,
    // Stripe customer portal login link (public; activated 2026-11-30). A Pages env var STRIPE_PORTAL_URL overrides it.
    billing_url: (env && typeof env.STRIPE_PORTAL_URL === "string" && env.STRIPE_PORTAL_URL.startsWith("https://billing.stripe.com/"))
      ? env.STRIPE_PORTAL_URL : STRIPE_PORTAL_URL,
  };
}

function replySettings(lead) {
  return {
    reply_mode: lead.reply_mode === "auto" ? "auto" : lead.reply_mode === "paused" ? "paused" : "approve",
    practice_type: lead.practice_type || (lead.is_healthcare ? "healthcare" : null),
    is_healthcare: !!lead.is_healthcare,
    // A healthcare practice on an older BAA must accept the current one before it can switch to automatic.
    needs_baa_update: !!lead.is_healthcare && !BAA_ALLOWS_AUTO.has(lead.baa_version),
    baa_version: BAA_VERSION,
  };
}

// POST /api/reply-mode {t, mode: "auto" | "approve", baa_agree?, baa_signer_name?, baa_signer_title?}
// The private link lets the owner switch between review-first and automatic posting later.
// Switching to automatic stores a fresh consent record with the exact wording shown.
async function replyMode(request, env) {
  if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
  let data;
  try {
    data = await request.json();
  } catch {
    return json(400, { error: "bad_json" });
  }
  const token = (typeof data.t === "string" ? data.t : "").trim().toLowerCase();
  if (!TOKEN_RE.test(token)) return json(404, { error: "not_found" });
  const mode = ["auto", "approve", "paused"].includes(data.mode) ? data.mode : "";
  if (!mode) return json(422, { error: "missing_fields" });
  const lead = await env.DB.prepare(
    "SELECT id, reply_mode, practice_type, is_healthcare, baa_version, status FROM leads WHERE info_token = ? AND kind = 'signup'"
  ).bind(token).first();
  if (!lead) return json(404, { error: "not_found" });
  if (lead.status === "canceled") return json(409, { error: "canceled" });
  const ua = clean(request.headers.get("user-agent") || "", 300);

  if (mode === "paused") {
    // Pause: nothing is drafted or posted until the owner picks a mode again.
    await env.DB.prepare(
      "UPDATE leads SET reply_mode = 'paused', " +
        "consent_revoked_at = CASE WHEN reply_mode = 'auto' THEN datetime('now') ELSE consent_revoked_at END, " +
        "reply_mode_changed_at = datetime('now') WHERE id = ?"
    ).bind(lead.id).run();
    await env.DB.prepare("INSERT INTO reply_mode_events (lead_id, mode, user_agent) VALUES (?, 'paused', ?)")
      .bind(lead.id, ua).run();
    return json(200, { ok: true, settings: replySettings({ ...lead, reply_mode: "paused" }) });
  }

  if (mode === "approve") {
    await env.DB.prepare(
      "UPDATE leads SET reply_mode = 'approve', review_all = CASE WHEN practice_type IS NOT NULL OR is_healthcare = 1 THEN 1 ELSE review_all END, " +
        "consent_revoked_at = CASE WHEN reply_mode = 'auto' THEN datetime('now') ELSE consent_revoked_at END, " +
        "reply_mode_changed_at = datetime('now') WHERE id = ?"
    ).bind(lead.id).run();
    await env.DB.prepare("INSERT INTO reply_mode_events (lead_id, mode, user_agent) VALUES (?, 'approve', ?)")
      .bind(lead.id, ua).run();
    return json(200, { ok: true, settings: replySettings({ ...lead, reply_mode: "approve" }) });
  }

  // Switching to automatic. A healthcare practice on an older BAA accepts the current version here.
  let baaUpdate = false;
  if (lead.is_healthcare && !BAA_ALLOWS_AUTO.has(lead.baa_version)) {
    const agree = data.baa_agree === "on" || data.baa_agree === true;
    const name = clean(data.baa_signer_name, 120);
    const title = clean(data.baa_signer_title, 120);
    if (!agree || !name || !title) return json(422, { error: "baa_required" });
    baaUpdate = true;
    await env.DB.prepare(
      "UPDATE leads SET baa_version = ?, baa_accepted_at = datetime('now'), baa_signer_name = ?, baa_signer_title = ?, " +
        "baa_user_agent = ? WHERE id = ?"
    ).bind(BAA_VERSION, name, title, ua, lead.id).run();
  }
  await env.DB.prepare(
    "UPDATE leads SET reply_mode = 'auto', review_all = 0, auto_reply_consent = 1, consent_version = ?, consent_text = ?, " +
      "consent_at = datetime('now'), consent_user_agent = ?, consent_revoked_at = NULL, reply_mode_changed_at = datetime('now') " +
      "WHERE id = ?"
  ).bind(AUTO_REPLY_CONSENT_VERSION, AUTO_REPLY_CONSENT_TEXT, ua, lead.id).run();
  await env.DB.prepare(
    "INSERT INTO reply_mode_events (lead_id, mode, consent_version, consent_text, baa_version, user_agent) VALUES (?, 'auto', ?, ?, ?, ?)"
  ).bind(lead.id, AUTO_REPLY_CONSENT_VERSION, AUTO_REPLY_CONSENT_TEXT, baaUpdate ? BAA_VERSION : null, ua).run();
  return json(200, {
    ok: true,
    settings: replySettings({ ...lead, reply_mode: "auto", baa_version: baaUpdate ? BAA_VERSION : lead.baa_version }),
  });
}

// POST /api/account {t, action, ...}: everything else an owner manages from the private link.
//   profiles {profiles}   change which Google profiles we cover
//   api_ref {on}          give or withdraw the OK to name the profile in our Google API application
//   cancel                stop all replies and close the account (billing is handled in Stripe's portal)
//   reopen                undo a cancellation (replies restart as review-first)
async function account(request, env) {
  if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
  let data;
  try {
    data = await request.json();
  } catch {
    return json(400, { error: "bad_json" });
  }
  const token = (typeof data.t === "string" ? data.t : "").trim().toLowerCase();
  if (!TOKEN_RE.test(token)) return json(404, { error: "not_found" });
  const q = "SELECT id, business, plan, reply_mode, practice_type, is_healthcare, baa_version, profiles, api_ref_consent, " +
    "status, canceled_at FROM leads WHERE info_token = ? AND kind = 'signup'";
  const lead = await env.DB.prepare(q).bind(token).first();
  if (!lead) return json(404, { error: "not_found" });
  const ua = clean(request.headers.get("user-agent") || "", 300);
  const log = (action, detail) => env.DB.prepare(
    "INSERT INTO account_events (lead_id, action, detail, user_agent) VALUES (?, ?, ?, ?)"
  ).bind(lead.id, action, detail, ua).run();
  const action = data.action;
  const canceled = lead.status === "canceled";

  if (action === "profiles") {
    if (canceled) return json(409, { error: "canceled" });
    const profiles = clean(data.profiles, MAX.profiles);
    if (!profiles) return json(422, { error: "missing_fields" });
    await env.DB.prepare("UPDATE leads SET profiles = ? WHERE id = ?").bind(profiles, lead.id).run();
    await log("profiles", profiles);
  } else if (action === "api_ref") {
    const on = data.on === true || data.on === "on";
    await env.DB.prepare(
      "UPDATE leads SET api_ref_consent = ?, api_ref_version = ?, api_ref_text = ?, api_ref_at = " +
        (on ? "datetime('now')" : "api_ref_at") + ", api_ref_withdrawn_at = " + (on ? "NULL" : "datetime('now')") + " WHERE id = ?"
    ).bind(on ? 1 : 0, on ? API_REF_VERSION : null, on ? API_REF_TEXT : null, lead.id).run();
    await log(on ? "api_ref_on" : "api_ref_off", on ? API_REF_VERSION : null);
  } else if (action === "cancel") {
    if (canceled) return json(200, { ok: true, account: accountView(lead, env), settings: replySettings(lead) });
    await env.DB.prepare(
      "UPDATE leads SET status = 'canceled', canceled_at = datetime('now'), reply_mode = 'paused', " +
        "consent_revoked_at = CASE WHEN reply_mode = 'auto' THEN datetime('now') ELSE consent_revoked_at END, " +
        "reply_mode_changed_at = datetime('now') WHERE id = ?"
    ).bind(lead.id).run();
    await log("cancel", clean(data.reason, 500) || null);
  } else if (action === "reopen") {
    if (!canceled) return json(409, { error: "not_canceled" });
    await env.DB.prepare(
      "UPDATE leads SET status = 'active', canceled_at = NULL, reply_mode = 'approve', reply_mode_changed_at = datetime('now') WHERE id = ?"
    ).bind(lead.id).run();
    await log("reopen", null);
  } else {
    return json(422, { error: "unknown_action" });
  }
  const fresh = await env.DB.prepare(q).bind(token).first();
  return json(200, { ok: true, account: accountView(fresh, env), settings: replySettings(fresh) });
}

// POST /api/checkout-done {t, plan}: the /welcome page calls this when Stripe sends the owner back
// after finishing checkout. Until then a signup is only a started checkout, and the welcome email waits.
async function checkoutDone(request, env) {
  if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
  let data;
  try {
    data = await request.json();
  } catch {
    return json(400, { error: "bad_json" });
  }
  const token = (typeof data.t === "string" ? data.t : "").trim().toLowerCase();
  if (!TOKEN_RE.test(token)) return json(404, { error: "not_found" });
  const plan = PLANS.has(data.plan) ? data.plan : null;
  const res = await env.DB.prepare(
    "UPDATE leads SET checkout_confirmed_at = COALESCE(checkout_confirmed_at, datetime('now')), " +
      "checkout_plan = COALESCE(checkout_plan, ?) WHERE info_token = ? AND kind = 'signup'"
  ).bind(plan, token).run();
  if (!res.meta || !res.meta.changes) return json(404, { error: "not_found" });
  return json(200, { ok: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/report" || url.pathname === "/api/signup") {
      if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
      return saveLead(request, env, url.pathname === "/api/report" ? "report" : "signup");
    }
    if (url.pathname === "/api/business-info") return businessInfo(request, env);
    if (url.pathname === "/api/reply-mode") return replyMode(request, env);
    if (url.pathname === "/api/checkout-done") return checkoutDone(request, env);
    if (url.pathname === "/api/account") return account(request, env);
    return env.ASSETS.fetch(request);
  },
};

// Cloudflare Pages advanced-mode worker: two form endpoints, everything else is static.
const MAX = { business: 200, category: 60, area: 200, email: 254, plan: 20, profiles: 600 };

// Exact wording of the signup "Automatic replies" checkbox (site/index.html, #s-auto).
// If the wording changes, bump the version so each stored consent points at the text the person saw.
const AUTO_REPLY_CONSENT_VERSION = "auto-reply-v1-2026-11-30";
const AUTO_REPLY_CONSENT_TEXT =
  "Yes, post replies automatically. I authorize Reply Ally to write and publish replies to 4 and 5 star Google reviews " +
  "on the profile(s) listed above, in my business's name, without asking me to approve each one. Replies to 1 to 3 star " +
  "reviews, and any review about a legal, health, safety or billing issue, are sent to me to approve first. I'll be told " +
  "about every reply within 48 hours. I can switch to approve-first or stop at any time by emailing hello@replyally.net " +
  "or by removing Reply Ally as a Manager of my profile.";
const PLANS = new Set(["Starter", "Pro", "Premium"]);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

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
  };
  if (!lead.business || !lead.area || !EMAIL_RE.test(lead.email)) return json(422, { error: "missing_fields" });
  if (kind === "report" && !lead.category) return json(422, { error: "missing_fields" });
  if (kind === "signup" && !lead.profiles) return json(422, { error: "missing_fields" });

  // Consent record: only signups carry one. reply_mode is "auto" only when the person ticked the
  // separate opt-in box; otherwise every reply goes to them for approval first.
  const isSignup = kind === "signup";
  const consented = isSignup && lead.autoReply;
  await env.DB.prepare(
    "INSERT INTO leads (kind, business, category, area, email, plan, newsletter, ip_country, " +
      "profiles, reply_mode, auto_reply_consent, consent_version, consent_text, consent_at, consent_user_agent) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, " + (consented ? "datetime('now')" : "NULL") + ", ?)"
  )
    .bind(kind, lead.business, lead.category || null, lead.area, lead.email, lead.plan, lead.newsletter,
          request.cf && request.cf.country ? String(request.cf.country) : null,
          isSignup ? lead.profiles : null,
          isSignup ? (consented ? "auto" : "approve") : null,
          consented ? 1 : 0,
          consented ? AUTO_REPLY_CONSENT_VERSION : null,
          consented ? AUTO_REPLY_CONSENT_TEXT : null,
          consented ? clean(request.headers.get("user-agent") || "", 300) : null)
    .run();
  return json(200, { ok: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/report" || url.pathname === "/api/signup") {
      if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
      return saveLead(request, env, url.pathname === "/api/report" ? "report" : "signup");
    }
    return env.ASSETS.fetch(request);
  },
};

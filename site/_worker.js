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
// Business Associate Agreement accepted at signup by healthcare practices (site/baa.html; frozen copy
// at /baa-v1-2026-11-30). If the agreement changes, publish a new frozen copy and bump this version.
const BAA_VERSION = "baa-v1-2026-11-30";
// Optional signup box (site/index.html, #s-apiref): OK to name the customer's profile in our
// Google Business Profile API access application. Same rule: new wording, new version.
const API_REF_VERSION = "api-ref-v1-2026-11-30";
const API_REF_TEXT =
  "Optional: Reply Ally may name our Google Business Profile in its application to Google for Business Profile API " +
  "access, as a business that uses Reply Ally. Google uses this only to check that Reply Ally manages real, established " +
  "profiles. We can withdraw this at any time by emailing hello@replyally.net.";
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
    apiRef: data.api_reference_consent === "on" || data.api_reference_consent === true,
    baaAgree: data.baa_agree === "on" || data.baa_agree === true,
    signerName: clean(data.baa_signer_name, 120),
    signerTitle: clean(data.baa_signer_title, 120),
  };
  if (!lead.business || !lead.area || !EMAIL_RE.test(lead.email)) return json(422, { error: "missing_fields" });
  if (kind === "report" && !lead.category) return json(422, { error: "missing_fields" });
  if (kind === "signup" && !lead.profiles) return json(422, { error: "missing_fields" });
  // Healthcare practices must accept the BAA (with signer name and title) before checkout.
  if (kind === "signup" && lead.healthcare && (!lead.baaAgree || !lead.signerName || !lead.signerTitle)) {
    return json(422, { error: "baa_required" });
  }

  // Consent record: only signups carry one. reply_mode is "auto" only when the person ticked the
  // separate opt-in box; otherwise every reply goes to them for approval first.
  const isSignup = kind === "signup";
  const healthcare = isSignup && lead.healthcare;
  // Healthcare practices always approve every reply first, whatever the auto-reply box says.
  const consented = isSignup && lead.autoReply && !healthcare;
  const ua = clean(request.headers.get("user-agent") || "", 300);
  const apiRef = isSignup && lead.apiRef;
  // Private link token for the optional business info page; signups only.
  const infoToken = isSignup ? newToken() : null;
  await env.DB.prepare(
    "INSERT INTO leads (kind, business, category, area, email, plan, newsletter, ip_country, " +
      "profiles, reply_mode, auto_reply_consent, consent_version, consent_text, consent_at, consent_user_agent, info_token, " +
      "is_healthcare, baa_version, baa_accepted_at, baa_signer_name, baa_signer_title, baa_user_agent, " +
      "api_ref_consent, api_ref_version, api_ref_text, api_ref_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, " + (consented ? "datetime('now')" : "NULL") + ", ?, ?, ?, ?, " +
      (healthcare ? "datetime('now')" : "NULL") + ", ?, ?, ?, ?, ?, ?, " +
      (apiRef ? "datetime('now')" : "NULL") + ")"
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
          apiRef ? API_REF_TEXT : null)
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

  const lead = await env.DB.prepare("SELECT id, business, plan FROM leads WHERE info_token = ? AND kind = 'signup'")
    .bind(token).first();
  if (!lead) return json(404, { error: "not_found" });

  if (request.method === "GET") {
    const info = await env.DB.prepare(
      "SELECT " + Object.keys(INFO_FIELDS).join(", ") + ", is_healthcare, updated_at FROM business_info WHERE lead_id = ?"
    ).bind(lead.id).first();
    return json(200, { business: lead.business, plan: lead.plan, info: info || null });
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/report" || url.pathname === "/api/signup") {
      if (request.method !== "POST") return json(405, { error: "method_not_allowed" });
      return saveLead(request, env, url.pathname === "/api/report" ? "report" : "signup");
    }
    if (url.pathname === "/api/business-info") return businessInfo(request, env);
    return env.ASSETS.fetch(request);
  },
};

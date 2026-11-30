// Reply rules: who gets auto replies, what is held for the owner, healthcare templates, and the
// checks every reply must pass before it can be posted. Pure functions, no I/O, so they are unit tested.

export const HEALTHCARE_TYPES = new Set(["medical", "dental", "healthcare"]);
// Customers that are always treated as healthcare and approve-first, whatever their settings say
// (user rule 2026-11-30: every Vitastat Medical reply is approved by the owner before posting).
const ALWAYS_HEALTHCARE_NAMES = [/vitastat/i];
function isAlwaysApprove(lead) {
  const hay = [lead.business, lead.profiles, lead.email].filter(Boolean).join(" ");
  return ALWAYS_HEALTHCARE_NAMES.some((re) => re.test(hay));
}
// Consent versions that cover auto replies for healthcare practices (4-5 star, fixed text only).
const HEALTHCARE_AUTO_CONSENTS = new Set(["auto-reply-health-v1-2026-11-30", "auto-reply-link-health-v1-2026-11-30"]);

// Build the engine's view of a client from a leads row (SELECT l.*), its business_info row and
// its reply_settings row. Columns that don't exist yet (older schema) simply read as undefined.
export function clientFrom(lead, info, settings) {
  info = info || {};
  settings = settings || {};
  const name = lead.business || "";
  const practiceType = (lead.practice_type || "").toLowerCase() || null;
  const always = isAlwaysApprove(lead);
  const healthcare =
    lead.is_healthcare === 1 || info.is_healthcare === 1 || HEALTHCARE_TYPES.has(practiceType) || always;
  const locked = lead.reply_mode_locked === 1 || always;
  // Auto replies need all of: reply_mode 'auto', the stored express consent, not withdrawn, and the
  // owner has not asked to review everything (leads.review_all, PR #6).
  const autoConsent =
    lead.reply_mode === "auto" && lead.auto_reply_consent === 1 && !lead.consent_revoked_at &&
    lead.review_all !== 1 && !locked;
  return {
    leadId: lead.id,
    business: name,
    email: settings.notify_email || lead.email,
    plan: lead.plan || "Pro",
    practiceType,
    healthcare,
    locked,
    autoConsent,
    consentVersion: lead.consent_version || null,
    // Paused or canceled from the owner's private link (PR #8), or paused by us in reply_settings.
    canceled: lead.status === "canceled" || !!lead.canceled_at,
    paused: settings.paused === 1 || lead.reply_mode === "paused" || lead.status === "canceled" || !!lead.canceled_at,
    profiles: lead.profiles || "",
    officePhone: settings.office_phone || null,
    // Business info feeds the Claude prompt. Never used for healthcare (they get fixed text).
    info: healthcare ? {} : {
      owner_name: info.owner_name, description: info.description, tone: info.tone, mention: info.mention,
      avoid: info.avoid, signoff: info.signoff, facts: info.facts, faqs: info.faqs,
    },
  };
}

// ---------- profiles the owner listed (they can change them from their private link) ----------

const norm = (s) => String(s || "").toLowerCase().replace(/https?:\/\//g, "").replace(/[^a-z0-9/.]+/g, " ").trim();

// True when a Google location is one of the profiles the owner listed at signup or on their link.
// Auto replies are only allowed there; consent covers the listed profiles only.
export function profileCovered(profiles, location = {}) {
  const title = norm(location.title);
  const maps = norm(location.maps_uri);
  const entries = String(profiles || "").split(/[\n,;]+/).map(norm).filter((e) => e.length >= 3);
  return entries.some((e) => (title && (title.includes(e) || e.includes(title))) || (maps && (maps.includes(e) || e.includes(maps))));
}

// ---------- sensitive reviews: always held for the owner ----------

const SENSITIVE = [
  ["legal", /\b(lawyer|attorney|lawsuit|sue|suing|sued|court|legal action|small claims|bbb|better business bureau|attorney general|report(ed|ing)? (you|them|this)|cease and desist)\b/i],
  ["injury", /\b(injur\w*|hurt|hospital\w*|emergency room|\ber\b|burn(ed|t)?|fell|fall|accident|unsafe|danger\w*|carbon monoxide|gas leak|electrocut\w*|bleed\w*|stitches|broke my|broken (arm|leg|tooth|bone))\b/i],
  ["health", /\b(sick|ill(ness)?|food poisoning|poison\w*|allerg\w*|infect\w*|diagnos\w*|medication|prescri\w*|pregnan\w*|covid|vomit\w*|diarrh\w*|rash|mold|bed ?bugs?|roach\w*|rodent|mice|rats?)\b/i],
  ["billing", /\b(refund\w*|overcharg\w*|charged|chargeback|dispute\w*|billing|invoice|scam\w*|fraud\w*|rip(ped)? ?off|stole|theft|money back|deposit|hidden fees?|price gouging)\b/i],
  ["discrimination", /\b(racis\w*|discriminat\w*|harass\w*|sexis\w*|homophob\w*|slur)\b/i],
  ["threat", /\b(threat\w*|police|cops|arrest\w*|weapon|gun|kill)\b/i],
  ["privacy", /\b(social security|ssn|credit card number|password|home address)\b/i],
];

export function sensitiveReason(text) {
  if (!text) return null;
  for (const [name, re] of SENSITIVE) if (re.test(text)) return name;
  return null;
}

// ---------- routing ----------

// Decide what happens to a review. Returns {route, reason, source}:
//   route  'auto' (post without asking), 'approve' (email the owner), 'none' (no reply under this plan)
//   source 'claude' or 'template' (healthcare: fixed text, review never sent to Claude)
// opts.healthcareAutoAllowed: allow healthcare auto replies (4-5 star, fixed text, healthcare consent
// version, not locked). Off by default: every healthcare reply is approve-first.
export function decideRoute(client, review, opts = {}) {
  const stars = review.star_rating;
  if (client.healthcare) {
    const canAuto =
      opts.healthcareAutoAllowed && client.autoConsent && !client.locked && stars >= 4 &&
      HEALTHCARE_AUTO_CONSENTS.has(client.consentVersion);
    return { route: canAuto ? "auto" : "approve", reason: canAuto ? "healthcare_auto" : "healthcare", source: "template" };
  }
  if (client.plan === "Starter" && stars <= 3) return { route: "none", reason: "starter_plan_low_star", source: null };
  const sensitive = sensitiveReason(review.comment);
  if (sensitive) return { route: "approve", reason: "sensitive:" + sensitive, source: "claude" };
  if (stars <= 3) return { route: "approve", reason: "low_star", source: "claude" };
  if (client.practiceType === "legal" && !client.autoConsent) return { route: "approve", reason: "review_first", source: "claude" };
  if (!client.autoConsent) return { route: "approve", reason: "review_first", source: "claude" };
  return { route: "auto", reason: "auto_consent", source: "claude" };
}

// ---------- healthcare fixed replies (HIPAA: never confirm a patient, no details, no names) ----------

// Each is 2-3 warm sentences (user ask 2026-11-30), never just "Thank you". None mention a visit,
// treatment, condition, staff or names, and none suggest the reviewer is a patient.
export const HEALTHCARE_TEMPLATES = {
  positive_1: "Thank you so much for taking the time to share such kind words. Our whole team works hard to make everyone who walks through our doors feel welcome and respected, and feedback like this means so much to us.{phone}",
  positive_2: "We truly appreciate you leaving this review. It's wonderful to hear positive feedback, and we'll be sure to share it with our team. We look forward to continuing to serve our community.{phone}",
  positive_3: "Thank you for your thoughtful review. Creating a friendly, comfortable environment is something we care deeply about, and we're grateful you took a moment to let us know.{phone}",
  positive_4: "Thank you for the wonderful feedback. Hearing from our community encourages our team every day, and we're grateful for your support.{phone}",
  negative_1: "Thank you for taking the time to share your feedback. We take every comment seriously and are always looking for ways to improve. Because of privacy rules, we can't discuss any specifics here, but we'd welcome the chance to talk with you directly{phoneAt}.",
  negative_2: "We're sorry to hear you were disappointed, and we appreciate you letting us know. To protect everyone's privacy we don't discuss details online, but we would truly like to hear more and make things right. Please contact our office{phoneAt}.",
  negative_3: "Thank you for sharing your concerns with us. Your feedback helps us improve, and we take it seriously. Privacy rules keep us from responding to specifics in a public forum, so please reach out to our office{phoneAt} so we can talk directly.",
};

export function healthcareTemplateKeys(stars) {
  return Object.keys(HEALTHCARE_TEMPLATES).filter((k) => k.startsWith(stars >= 4 ? "positive" : "negative"));
}

export function healthcareReply(key, phone) {
  const t = HEALTHCARE_TEMPLATES[key];
  if (!t) throw new Error("unknown template " + key);
  const p = phone ? phone.trim() : "";
  return t
    .replace("{phone}", p ? ` If you'd like to reach us, please call our office at ${p}.` : "")
    .replace("{phoneAt}", p ? ` at ${p}` : "");
}

// Pick a template deterministically from the review id, so replies vary across reviews.
export function pickHealthcareTemplate(stars, reviewId) {
  const keys = healthcareTemplateKeys(stars);
  let h = 0;
  for (const c of String(reviewId)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return keys[h % keys.length];
}

// ---------- reply checks (every reply, Claude-written or owner-edited) ----------

const MAX_REPLY_CHARS = 4000; // Google allows 4096 bytes; leave room
const URL_RE = /(https?:\/\/|www\.|\b[a-z0-9-]+\.(com|net|org|co|io|us|biz|info|ly)\b)/i;
const EMAIL_RE = /[^\s@]+@[^\s@]+\.[a-z]{2,}/i;
const PRICE_RE = /(\$\s?\d|\d+\s?(dollars|bucks|usd)\b|\d+\s?%|\bpercent\b|\bhalf off\b)/i;
const DEAL_RE = /\b(discount\w*|coupon\w*|promo(tion)?s?|promo code|voucher\w*|gift cards?|% off|off your next|special offer|(?<!(a great|a good) )deals?|rebate|reward\w*|incentive\w*|free (gift|service|visit|item|meal|month))\b/i;
const HEALTH_WORDS_RE = /\b(your (visit|appointment|treatment|procedure|care|condition|diagnosis|doctor|provider|results|surgery|cleaning)|as your (doctor|dentist|provider)|feeling better|patient)\b/i;

// Every reply must be at least 2 full sentences (user rule 2026-11-30: "at least 2-3 sentences").
export const MIN_SENTENCES = 2;

// Counts sentences of at least 3 words, so "Thanks!" or a "- Joe" sign-off doesn't count.
export function countSentences(text) {
  return String(text || "")
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((s) => s.trim().split(/\s+/).filter((w) => /[a-z]/i.test(w)).length >= 3).length;
}

// Returns a list of problems; empty means the reply may be posted.
export function checkReply(text, { healthcare = false } = {}) {
  const problems = [];
  const t = (text || "").trim();
  if (!t) problems.push("empty");
  else if (countSentences(t) < MIN_SENTENCES) problems.push("too_short");
  if (t.length > MAX_REPLY_CHARS) problems.push("too_long");
  if (URL_RE.test(t)) problems.push("link");
  if (EMAIL_RE.test(t)) problems.push("email_address");
  if (PRICE_RE.test(t)) problems.push("price");
  if (DEAL_RE.test(t)) problems.push("discount_or_offer");
  if (healthcare && HEALTH_WORDS_RE.test(t)) problems.push("health_detail");
  return problems;
}

export const PROBLEM_TEXT = {
  empty: "The reply is empty.",
  too_short: "Please write at least 2 full sentences.",
  too_long: "The reply is too long for Google (keep it under 4,000 characters).",
  link: "Replies can't include links or web addresses.",
  email_address: "Replies can't include email addresses.",
  price: "Replies can't mention prices or percentages.",
  discount_or_offer: "Replies can't offer discounts, deals, coupons or rewards (Google and FTC rules).",
  health_detail: "Healthcare replies can't suggest the reviewer is a patient or mention their care.",
};

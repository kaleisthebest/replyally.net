// Google Business Profile access behind one small interface, so the engine never talks to Google
// directly:
//   listLocations()                       -> [{account, location, title, mapsUri}]
//   listReviews(account, location)        -> [{reviewId, starRating(1-5), reviewerName, comment,
//                                              createTime, updateTime, hasReply}]
//   postReply(account, location, reviewId, text) -> {ok, updateTime}
//
// GOOGLE_MODE=mock (default): fake data, no network. Only locations marked is_mock = 1 get reviews.
// GOOGLE_MODE=live: real API calls. NEEDS Google's approval of our Business Profile API access
//   request plus OAuth secrets for hello@replyally.net (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET,
//   GOOGLE_REFRESH_TOKEN, scope https://www.googleapis.com/auth/business.manage). Untested until then.
// DRY_RUN (default on) blocks postReply in every mode except mock, where nothing leaves anyway.

const STAR = { ONE: 1, TWO: 2, THREE: 3, FOUR: 4, FIVE: 5 };

export function googleClient(env) {
  const mode = (env.GOOGLE_MODE || "mock").toLowerCase();
  if (mode === "live") return new LiveGoogle(env);
  return new MockGoogle(env);
}

// ---------- mock ----------

// Fixed fake reviews for mock locations. Covers each route: auto, low star, sensitive, empty text.
export const MOCK_REVIEWS = [
  { reviewId: "mock-r1", starRating: 5, reviewerName: "Test Reviewer A", comment: "Great service, fast and friendly. Would recommend!", createTime: "2026-11-29T15:00:00Z" },
  { reviewId: "mock-r2", starRating: 4, reviewerName: "Test Reviewer B", comment: "", createTime: "2026-11-29T16:00:00Z" },
  { reviewId: "mock-r3", starRating: 2, reviewerName: "Test Reviewer C", comment: "Waited 40 minutes and nobody told us why.", createTime: "2026-11-29T17:00:00Z" },
  { reviewId: "mock-r4", starRating: 1, reviewerName: "Test Reviewer D", comment: "They overcharged me and I want a refund or I'm calling a lawyer.", createTime: "2026-11-29T18:00:00Z" },
  { reviewId: "mock-r5", starRating: 5, reviewerName: "Test Reviewer E", comment: "Already answered review", createTime: "2026-11-28T18:00:00Z", hasReply: true },
];

export class MockGoogle {
  constructor(env) {
    this.env = env;
    this.mode = "mock";
    this.posted = [];
  }
  async listLocations() {
    return []; // mock locations are inserted directly into gbp_locations with is_mock = 1
  }
  async listReviews(account, location, { isMock } = {}) {
    if (!isMock) return [];
    return MOCK_REVIEWS.map((r) => ({ ...r, updateTime: r.createTime, hasReply: !!r.hasReply }));
  }
  async postReply(account, location, reviewId, text) {
    this.posted.push({ account, location, reviewId, text });
    return { ok: true, updateTime: new Date().toISOString(), mock: true };
  }
}

// ---------- live (needs Google API approval) ----------

const ACCOUNTS_URL = "https://mybusinessaccountmanagement.googleapis.com/v1/accounts";
const INFO_URL = "https://mybusinessbusinessinformation.googleapis.com/v1";
const V4_URL = "https://mybusiness.googleapis.com/v4";

export class LiveGoogle {
  constructor(env) {
    this.env = env;
    this.mode = "live";
    this.token = null;
  }

  async accessToken() {
    if (this.token) return this.token;
    const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN } = this.env;
    if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET || !GOOGLE_REFRESH_TOKEN) {
      throw new Error("Google OAuth secrets are not set");
    }
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: GOOGLE_CLIENT_ID, client_secret: GOOGLE_CLIENT_SECRET,
        refresh_token: GOOGLE_REFRESH_TOKEN, grant_type: "refresh_token",
      }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.access_token) throw new Error(`Google token error ${res.status}`);
    this.token = body.access_token;
    return this.token;
  }

  async call(url, init = {}) {
    const res = await fetch(url, {
      ...init,
      headers: { authorization: `Bearer ${await this.accessToken()}`, "content-type": "application/json", ...(init.headers || {}) },
    });
    const body = await res.json().catch(() => ({}));
    // Never put the response body in the error: it can contain review text.
    if (!res.ok) throw new Error(`Google API ${res.status} on ${new URL(url).pathname.split("/").slice(0, 3).join("/")}`);
    return body;
  }

  async listLocations() {
    const out = [];
    let pageToken = "";
    do {
      const a = await this.call(`${ACCOUNTS_URL}?pageSize=20${pageToken ? "&pageToken=" + pageToken : ""}`);
      for (const acct of a.accounts || []) {
        let lt = "";
        do {
          const l = await this.call(
            `${INFO_URL}/${acct.name}/locations?readMask=name,title,metadata&pageSize=100${lt ? "&pageToken=" + lt : ""}`
          );
          for (const loc of l.locations || []) {
            out.push({ account: acct.name, location: loc.name, title: loc.title || null, mapsUri: loc.metadata && loc.metadata.mapsUri || null });
          }
          lt = l.nextPageToken || "";
        } while (lt);
      }
      pageToken = a.nextPageToken || "";
    } while (pageToken);
    return out;
  }

  // Newest first; one page of 50 is plenty when polling several times a day.
  async listReviews(account, location) {
    const body = await this.call(`${V4_URL}/${account}/${location}/reviews?pageSize=50&orderBy=updateTime%20desc`);
    return (body.reviews || []).map((r) => ({
      reviewId: r.reviewId,
      starRating: STAR[r.starRating] || 0,
      reviewerName: r.reviewer && !r.reviewer.isAnonymous ? r.reviewer.displayName || null : null,
      comment: r.comment || "",
      createTime: r.createTime,
      updateTime: r.updateTime,
      hasReply: !!(r.reviewReply && r.reviewReply.comment),
    }));
  }

  async postReply(account, location, reviewId, text) {
    if (isDryRun(this.env)) return { ok: true, dryRun: true, updateTime: null };
    const body = await this.call(`${V4_URL}/${account}/${location}/reviews/${encodeURIComponent(reviewId)}/reply`, {
      method: "PUT",
      body: JSON.stringify({ comment: text }),
    });
    return { ok: true, updateTime: body.updateTime || null };
  }
}

export function isDryRun(env) {
  return String(env.DRY_RUN ?? "true").toLowerCase() !== "false";
}

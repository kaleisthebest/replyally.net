import test from "node:test";
import assert from "node:assert/strict";
import {
  countSentences, clientFrom, decideRoute, sensitiveReason, checkReply, healthcareReply, HEALTHCARE_TEMPLATES, pickHealthcareTemplate,
} from "../src/policy.js";

const lead = (o) => ({ id: 1, business: "Joe's Plumbing", email: "o@example.com", plan: "Pro", reply_mode: "auto", auto_reply_consent: 1, ...o });

test("4-5 star with auto consent posts automatically", () => {
  const c = clientFrom(lead());
  assert.equal(decideRoute(c, { star_rating: 5, comment: "Great job" }).route, "auto");
  assert.equal(decideRoute(c, { star_rating: 4, comment: "" }).route, "auto");
});

test("low stars, sensitive topics and no consent go to the owner", () => {
  const c = clientFrom(lead());
  assert.deepEqual(decideRoute(c, { star_rating: 3, comment: "ok" }).reason, "low_star");
  assert.equal(decideRoute(c, { star_rating: 5, comment: "Great, but I'll sue if it leaks" }).reason, "sensitive:legal");
  assert.equal(decideRoute(c, { star_rating: 5, comment: "Got a refund quickly" }).reason, "sensitive:billing");
  const noConsent = clientFrom(lead({ reply_mode: "approve", auto_reply_consent: 0 }));
  assert.equal(decideRoute(noConsent, { star_rating: 5, comment: "Great" }).route, "approve");
  const reviewAll = clientFrom(lead({ review_all: 1 }));
  assert.equal(decideRoute(reviewAll, { star_rating: 5, comment: "Great" }).reason, "review_first");
  const revoked = clientFrom(lead({ consent_revoked_at: "2026-11-30" }));
  assert.equal(decideRoute(revoked, { star_rating: 5, comment: "Great" }).route, "approve");
});

test("Starter plan does not reply to 1-3 star reviews", () => {
  const c = clientFrom(lead({ plan: "Starter" }));
  assert.equal(decideRoute(c, { star_rating: 2, comment: "meh" }).route, "none");
  assert.equal(decideRoute(c, { star_rating: 5, comment: "yay" }).route, "auto");
});

test("healthcare is always approve-first with template text, even with auto consent", () => {
  for (const l of [lead({ is_healthcare: 1 }), lead({ practice_type: "dental" }), lead({ practice_type: "healthcare" }),
    lead({ business: "Vitastat Medical" }), lead({ business: "Ken Truong MD", email: "x@vitastatmedical.com" })]) {
    const c = clientFrom(l);
    assert.ok(c.healthcare);
    assert.deepEqual(decideRoute(c, { star_rating: 5, comment: null }), { route: "approve", reason: "healthcare", source: "template" });
  }
  // Even with the healthcare auto switch on, Vitastat stays locked to approve-first.
  const v = clientFrom(lead({ business: "Vitastat Medical", consent_version: "auto-reply-health-v1-2026-11-30" }));
  assert.equal(decideRoute(v, { star_rating: 5 }, { healthcareAutoAllowed: true }).route, "approve");
  // Healthcare auto (switch on, right consent, not locked): only 4-5 stars, still template text.
  const h = clientFrom(lead({ is_healthcare: 1, consent_version: "auto-reply-health-v1-2026-11-30" }));
  assert.deepEqual(decideRoute(h, { star_rating: 5 }, { healthcareAutoAllowed: true }), { route: "auto", reason: "healthcare_auto", source: "template" });
  assert.equal(decideRoute(h, { star_rating: 2 }, { healthcareAutoAllowed: true }).route, "approve");
  // Healthcare business info never reaches the prompt.
  assert.deepEqual(clientFrom(lead({ is_healthcare: 1 }), { description: "x" }).info, {});
});

test("healthcare templates pass the checks and never confirm a patient", () => {
  for (const k of Object.keys(HEALTHCARE_TEMPLATES)) {
    for (const phone of [null, "(516) 555-0100"]) {
      const t = healthcareReply(k, phone);
      assert.deepEqual(checkReply(t, { healthcare: true }), [], `${k}: ${t}`);
      assert.ok(!/\{phone/.test(t));
      const sentences = t.split(/[.!?](\s|$)/).filter((x) => x && x.trim().length > 3).length;
      assert.ok(sentences >= 2, `${k} should be at least 2 sentences: ${t}`);
    }
  }
  assert.match(pickHealthcareTemplate(5, "abc"), /^positive/);
  assert.match(pickHealthcareTemplate(1, "abc"), /^negative/);
});

test("reply checks block links, prices, discounts and health details", () => {
  assert.deepEqual(checkReply("Thanks so much for the kind words! We hope to see you again soon."), []);
  assert.ok(checkReply("See www.example.com").includes("link"));
  assert.ok(checkReply("Visit joesplumbing.com").includes("link"));
  assert.ok(checkReply("Only $49 next time").includes("price"));
  assert.ok(checkReply("Enjoy 10% off").includes("price"));
  assert.ok(checkReply("Here's a coupon for you").includes("discount_or_offer"));
  assert.ok(checkReply("Email us at a@b.com").includes("email_address"));
  assert.ok(checkReply("Glad your appointment went well", { healthcare: true }).includes("health_detail"));
  assert.ok(checkReply("").includes("empty"));
});

test("sensitive detection", () => {
  assert.equal(sensitiveReason("I got food poisoning"), "health");
  assert.equal(sensitiveReason("Friendly staff, quick service"), null);
  assert.equal(sensitiveReason(null), null);
});

test("'a great deal' is not an offer, but a deal is", () => {
  assert.deepEqual(checkReply("That means a great deal to us. Thank you for stopping by!"), []);
  assert.ok(checkReply("Ask about our holiday deal").includes("discount_or_offer"));
});

test("replies must be at least 2 full sentences", () => {
  assert.ok(checkReply("Thank you!").includes("too_short"));
  assert.ok(checkReply("Thanks so much for the kind review! - Joe").includes("too_short"));
  assert.deepEqual(checkReply("Thanks so much for the kind review! We hope to see you again soon. - Joe"), []);
  assert.equal(countSentences("One two three. Four five six! Seven eight nine?"), 3);
});

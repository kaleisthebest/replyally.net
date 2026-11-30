// End-to-end run in mock Google mode with DRY_RUN on: nothing leaves the test.
import test from "node:test";
import assert from "node:assert/strict";
import { makeDB } from "./d1shim.mjs";
import { runOnce } from "../src/engine.js";
import { MockGoogle } from "../src/google.js";
import worker from "../src/worker.js";

const HC_TEXT = /Great service|Waited 40|overcharged|Test Reviewer/;

function setup() {
  const DB = makeDB();
  const add = (sql, ...a) => DB.prepare(sql).bind(...a).run().meta.last_row_id;
  const auto = add(`INSERT INTO leads (kind, business, area, email, plan, profiles, reply_mode, auto_reply_consent, consent_version)
                    VALUES ('signup', 'Joe Plumbing', 'Queens', 'joe@example.com', 'Pro', 'Joe Plumbing', 'auto', 1, 'auto-reply-v1-2026-11-30')`);
  const vita = add(`INSERT INTO leads (kind, business, area, email, plan, profiles, reply_mode, auto_reply_consent, is_healthcare)
                    VALUES ('signup', 'Vitastat Medical', 'Queens', 'doc@example.com', 'Pro', 'Vitastat', 'approve', 0, 1)`);
  const starter = add(`INSERT INTO leads (kind, business, area, email, plan, profiles, reply_mode, auto_reply_consent)
                    VALUES ('signup', 'Sue Bakery', 'Mineola', 'sue@example.com', 'Starter', 'Sue Bakery', 'approve', 0)`);
  add("INSERT INTO business_info (lead_id, description, tone, signoff) VALUES (?, 'Plumbing repairs in Queens', 'friendly', '- Joe')", auto);
  add("INSERT INTO business_info (lead_id, description) VALUES (?, 'SECRET-HC-INFO')", vita);
  add("INSERT INTO reply_settings (lead_id, office_phone) VALUES (?, '(718) 555-0100')", vita);
  for (const id of [auto, vita, starter]) {
    add(`INSERT INTO gbp_locations (lead_id, google_account, google_location, title, status, is_mock)
         VALUES (?, 'accounts/mock', ?, ?, 'active', 1)`, id, "locations/mock-" + id,
        { [auto]: "Joe Plumbing", [vita]: "Vitastat Medical", [starter]: "Sue Bakery" }[id]);
  }
  return { DB, auto, vita, starter };
}

function stubClaude() {
  const calls = [];
  const orig = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith("https://api.anthropic.com/")) {
      calls.push(JSON.parse(init.body));
      return new Response(JSON.stringify({
        stop_reason: "end_turn", usage: { input_tokens: 500, output_tokens: 60 },
        content: [{ type: "text", text: JSON.stringify({ reply: "Thanks so much for the review! We're glad the repair went smoothly and hope to help again. - Joe", needs_owner: false, owner_reason: "" }) }],
      }), { status: 200 });
    }
    throw new Error("unexpected network call to " + url);
  };
  return { calls, restore: () => (globalThis.fetch = orig) };
}

test("full dry run: routing, healthcare privacy, approval, notices, purge", async () => {
  const { DB, auto, vita, starter } = setup();
  const env = { DB, GOOGLE_MODE: "mock", DRY_RUN: "true", REVIEWS_PER_TICK: "50", ANTHROPIC_API_KEY: "test", APP_URL: "https://engine.test" };
  const google = new MockGoogle(env);
  const claude = stubClaude();
  try {
    const res = await runOnce(env, { google });
    assert.equal(res.error, null);

    const rows = DB.prepare("SELECT * FROM reviews ORDER BY lead_id, google_review_id").all().results;
    const by = (lead, rid) => rows.find((r) => r.lead_id === lead && r.google_review_id === rid);
    // mock-r5 already has an owner reply: never stored.
    assert.equal(rows.filter((r) => r.google_review_id === "mock-r5").length, 0);

    // Auto client: 5 and 4 star posted automatically; 2 star and the lawyer/refund review held.
    assert.equal(by(auto, "mock-r1").status, "posted");
    assert.equal(by(auto, "mock-r2").status, "posted");
    assert.equal(by(auto, "mock-r3").status, "awaiting_approval");
    assert.equal(by(auto, "mock-r3").route_reason, "low_star");
    assert.equal(by(auto, "mock-r4").status, "awaiting_approval");
    assert.match(by(auto, "mock-r4").route_reason, /^sensitive:/);
    assert.equal(google.posted.length, 2);

    // Healthcare: everything approve-first, nothing stored, template text, never sent to Claude.
    for (const rid of ["mock-r1", "mock-r2", "mock-r3", "mock-r4"]) {
      const r = by(vita, rid);
      assert.equal(r.status, "awaiting_approval");
      assert.equal(r.healthcare, 1);
      assert.equal(r.comment, null);
      assert.equal(r.reviewer_name, null);
      assert.equal(r.draft_source, "template");
      assert.match(r.draft_text, /\(718\) 555-0100/);
    }
    const sent = JSON.stringify(claude.calls);
    assert.ok(!sent.includes("SECRET-HC-INFO") && !sent.includes("Vitastat"));

    // Starter: 4-5 star approve-first (no consent), 1-3 star not in plan.
    assert.equal(by(starter, "mock-r1").status, "awaiting_approval");
    assert.equal(by(starter, "mock-r3").status, "not_in_plan");
    assert.equal(by(starter, "mock-r4").status, "not_in_plan");

    // Claude drafted only non-healthcare reviews that need a reply: auto 4 + starter 2.
    assert.equal(claude.calls.length, 6);
    assert.ok(claude.calls.every((c) => c.model === "claude-opus-5-5" && c.fallbacks === "default"));

    // Emails: all dry_run; healthcare emails never contain review text or reviewer names.
    const mail = DB.prepare("SELECT * FROM outbox").all().results;
    assert.ok(mail.length >= 7 && mail.every((m) => m.status === "dry_run"));
    for (const m of mail.filter((m) => m.lead_id === vita)) {
      assert.ok(!HC_TEXT.test(m.body_text + m.body_html + m.subject), "healthcare email leaked review text");
    }

    // Owner approves a non-healthcare review with an edit; a link in the edit is refused first.
    const link = (leadId, ridIndex) => {
      const m = mail.filter((x) => x.lead_id === leadId && x.kind === "approval")[ridIndex];
      return m.body_text.match(/https:\/\/engine\.test(\/r\/[0-9a-f]{48})/)[1];
    };
    const p = link(auto, 0);
    const getRes = await worker.fetch(new Request("https://engine.test" + p), env);
    assert.equal(getRes.status, 200);
    assert.match(await getRes.text(), /Approve this reply/);
    const post = (path, fields) => worker.fetch(new Request("https://engine.test" + path, { method: "POST", body: new URLSearchParams(fields) }), env);
    let html = await (await post(p, { action: "approve", text: "Sorry! See www.joe.com" })).text();
    assert.match(html, /can&#39;t include links/);
    html = await (await post(p, { action: "approve", text: "We're sorry about the wait. Please call us so we can make it right." })).text();
    assert.match(html, /posted on Google/);
    const postedCount = () => DB.prepare("SELECT COUNT(*) n FROM reviews WHERE status = 'posted'").first().n;
    assert.equal(postedCount(), 3);
    // Second submit does nothing.
    await post(p, { action: "approve", text: "again" });
    assert.equal(postedCount(), 3);
    assert.ok(DB.prepare("SELECT final_text FROM reviews WHERE decided_by = 'owner'").first().final_text.startsWith("We're sorry"));

    // Healthcare approve page: no review text, radio choices, free text ignored.
    const hp = link(vita, 0);
    const hpage = await (await worker.fetch(new Request("https://engine.test" + hp), env)).text();
    assert.ok(!HC_TEXT.test(hpage) && !/<textarea/.test(hpage));
    const hrow = DB.prepare("SELECT * FROM reviews WHERE approval_token_hash IS NOT NULL AND lead_id = ? ORDER BY approval_sent_at, id").bind(vita).all().results;
    const key = hrow[0].star_rating >= 4 ? "positive_2" : "negative_2";
    html = await (await post(hp, { action: "approve", template: key, text: "patient details here" })).text();
    assert.match(html, /posted on Google/);
    const hc = DB.prepare("SELECT final_text, template_key FROM reviews WHERE lead_id = ? AND status = 'posted'").bind(vita).first();
    assert.equal(hc.template_key, key);
    assert.ok(!hc.final_text.includes("patient details"));

    // Skip works.
    await post(link(auto, 1), { action: "skip" });
    assert.equal(DB.prepare("SELECT COUNT(*) n FROM reviews WHERE status = 'skipped'").first().n, 1);

    // Notices: once the auto replies are 12h old, one summary email goes out and they're marked.
    DB.prepare("UPDATE reviews SET posted_at = datetime('now', '-13 hours') WHERE decided_by = 'auto'").run();
    await runOnce(env, { google });
    const notices = DB.prepare("SELECT * FROM outbox WHERE kind = 'posted_notice'").all().results;
    assert.equal(notices.length, 1);
    assert.equal(notices[0].lead_id, auto);
    assert.equal(DB.prepare("SELECT COUNT(*) n FROM reviews WHERE status = 'posted' AND notified_at IS NULL").first().n, 0);

    // 30-day purge clears review content and old email bodies.
    DB.prepare("UPDATE reviews SET fetched_at = datetime('now', '-31 days')").run();
    DB.prepare("UPDATE outbox SET created_at = datetime('now', '-31 days')").run();
    await runOnce(env, { google });
    assert.equal(DB.prepare("SELECT COUNT(*) n FROM reviews WHERE comment IS NOT NULL OR reviewer_name IS NOT NULL OR draft_text IS NOT NULL").first().n, 0);
    assert.equal(DB.prepare("SELECT COUNT(*) n FROM outbox WHERE body_text IS NOT NULL").first().n, 0);

    // No duplicates on later polls.
    DB.prepare("UPDATE gbp_locations SET last_polled_at = NULL").run();
    await runOnce(env, { google });
    assert.equal(DB.prepare("SELECT COUNT(*) n FROM reviews").first().n, 12);
  } finally {
    claude.restore();
  }
});

test("live Google mode with DRY_RUN never calls Google to post", async () => {
  const { LiveGoogle } = await import("../src/google.js");
  const g = new LiveGoogle({ DRY_RUN: "true" });
  const orig = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("network used"); };
  try {
    assert.deepEqual(await g.postReply("accounts/1", "locations/2", "r", "hi"), { ok: true, dryRun: true, updateTime: null });
  } finally {
    globalThis.fetch = orig;
  }
});

test("status endpoint shows safe modes and no secrets", async () => {
  const { DB } = setup();
  const res = await worker.fetch(new Request("https://engine.test/"), { DB, ANTHROPIC_API_KEY: "sk-secret" });
  const body = await res.text();
  assert.ok(!body.includes("sk-secret"));
  const s = JSON.parse(body);
  assert.equal(s.google_mode, "mock");
  assert.equal(s.dry_run, true);
  const denied = await worker.fetch(new Request("https://engine.test/run", { method: "POST" }), { DB });
  assert.equal(denied.status, 401);
});

test("a one-line Claude draft is retried, and held for the owner if still short", async () => {
  const { DB, auto } = setup();
  DB.prepare("UPDATE gbp_locations SET status = 'paused' WHERE lead_id != ?").bind(auto).run();
  const env = { DB, GOOGLE_MODE: "mock", DRY_RUN: "true", REVIEWS_PER_TICK: "50", ANTHROPIC_API_KEY: "test" };
  let calls = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ stop_reason: "end_turn", usage: {},
      content: [{ type: "text", text: JSON.stringify({ reply: "Thank you!", needs_owner: false, owner_reason: "" }) }] }));
  };
  try {
    await runOnce(env, { google: new MockGoogle(env) });
  } finally {
    globalThis.fetch = orig;
  }
  const r1 = DB.prepare("SELECT * FROM reviews WHERE lead_id = ? AND google_review_id = 'mock-r1'").bind(auto).first();
  assert.equal(r1.status, "awaiting_approval");
  assert.equal(r1.route_reason, "check:too_short");
  assert.equal(calls, 8); // 4 reviews, each drafted twice
  assert.equal(DB.prepare("SELECT COUNT(*) n FROM reviews WHERE status = 'posted'").first().n, 0);
});

test("paused and canceled clients are skipped; profiles are read fresh each run", async () => {
  const { DB, auto, vita, starter } = setup();
  // PR #8 columns (not on main yet): add them here the way its migration will.
  DB.raw.exec("ALTER TABLE leads ADD COLUMN canceled_at TEXT");
  DB.prepare("UPDATE gbp_locations SET status = 'paused' WHERE lead_id = ?").bind(starter).run();
  DB.prepare("UPDATE leads SET reply_mode = 'paused' WHERE id = ?").bind(auto).run();
  DB.prepare("UPDATE leads SET status = 'canceled', canceled_at = datetime('now') WHERE id = ?").bind(vita).run();
  const env = { DB, GOOGLE_MODE: "mock", DRY_RUN: "true", REVIEWS_PER_TICK: "50", CLAUDE_MODE: "mock" };
  const google = new MockGoogle(env);
  await runOnce(env, { google });
  // Nothing fetched for either: paused and canceled clients are not polled.
  assert.equal(DB.prepare("SELECT COUNT(*) n FROM reviews").first().n, 0);
  assert.equal(DB.prepare("SELECT COUNT(*) n FROM outbox").first().n, 0);

  // Resume auto, but the owner removed this profile from their list: no auto-posting there.
  DB.prepare("UPDATE leads SET reply_mode = 'auto', profiles = 'Some Other Shop' WHERE id = ?").bind(auto).run();
  await runOnce(env, { google });
  const r1 = DB.prepare("SELECT * FROM reviews WHERE lead_id = ? AND google_review_id = 'mock-r1'").bind(auto).first();
  assert.equal(r1.status, "awaiting_approval");
  assert.equal(r1.route_reason, "profile_not_listed");
  assert.equal(google.posted.length, 0);

  // Profile added back: the next new review auto-posts.
  DB.prepare("UPDATE leads SET profiles = 'Joe Plumbing, Queens' WHERE id = ?").bind(auto).run();
  DB.prepare("DELETE FROM reviews WHERE google_review_id = 'mock-r2'").run();
  DB.prepare("UPDATE gbp_locations SET last_polled_at = NULL").run();
  await runOnce(env, { google });
  assert.equal(DB.prepare("SELECT status FROM reviews WHERE lead_id = ? AND google_review_id = 'mock-r2'").bind(auto).first().status, "posted");

  // Owner cancels: a waiting approval can't be approved, and queued new reviews are skipped.
  const link = DB.prepare("SELECT body_text FROM outbox WHERE lead_id = ? AND kind = 'approval'").bind(auto).first()
    .body_text.match(/(\/r\/[0-9a-f]{48})/)[1];
  DB.prepare("UPDATE leads SET status = 'canceled', canceled_at = datetime('now') WHERE id = ?").bind(auto).run();
  const res = await worker.fetch(new Request("https://engine.test" + link, { method: "POST",
    body: new URLSearchParams({ action: "approve", text: "Thank you so much for the review. We hope to see you again soon." }) }), env);
  assert.match(await res.text(), /account is canceled/);
  assert.equal(google.posted.length, 1);
});

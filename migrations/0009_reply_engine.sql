-- Review reply engine (engine/ Worker, 2026-11-30).
-- Run against D1 database replyally-leads BEFORE deploying the engine Worker. Safe to run more than once.
--
-- Privacy rules built into this schema:
--  * Healthcare practices: review text and reviewer names are NEVER stored here (columns stay NULL),
--    and their replies are fixed generic text chosen from engine/src/policy.js.
--  * Everyone else: review text, reviewer name and drafts are cleared 30 days after we fetched the
--    review (Google cached-data rule); only ids, rating, status and our own posted reply remain.

-- Google Business Profile locations we can reach (through hello@replyally.net as Manager, or later
-- through a client's own "Connect with Google"). A location is only worked on when a person has
-- matched it to a signup (lead_id) and set status = 'active'.
CREATE TABLE IF NOT EXISTS gbp_locations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id INTEGER REFERENCES leads (id),       -- NULL until matched to a signup
  google_account TEXT NOT NULL,                -- accounts/123
  google_location TEXT NOT NULL,               -- locations/456
  title TEXT,                                  -- business name on Google
  maps_uri TEXT,                               -- link to the profile, for emails
  status TEXT NOT NULL DEFAULT 'unmatched',    -- unmatched | active | paused | removed
  is_mock INTEGER NOT NULL DEFAULT 0,          -- 1 = fake location used by GOOGLE_MODE=mock tests
  last_polled_at TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (google_account, google_location)
);

-- Per-client settings the engine needs that signup doesn't collect.
CREATE TABLE IF NOT EXISTS reply_settings (
  lead_id INTEGER PRIMARY KEY REFERENCES leads (id),
  office_phone TEXT,                           -- phone that healthcare template replies mention
  paused INTEGER NOT NULL DEFAULT 0,           -- 1 = do nothing for this client
  notify_email TEXT,                           -- override for approval/notice emails (default leads.email)
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per Google review we have seen without an owner reply.
CREATE TABLE IF NOT EXISTS reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  location_id INTEGER NOT NULL REFERENCES gbp_locations (id),
  lead_id INTEGER NOT NULL REFERENCES leads (id),
  google_review_id TEXT NOT NULL,              -- reviewId from Google
  star_rating INTEGER NOT NULL,                -- 1..5
  reviewer_name TEXT,                          -- NULL for healthcare; cleared after 30 days
  comment TEXT,                                -- NULL for healthcare; cleared after 30 days
  review_created_at TEXT,
  review_updated_at TEXT,
  fetched_at TEXT NOT NULL DEFAULT (datetime('now')),
  healthcare INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'new',
    -- new | awaiting_approval | approved | posted | skipped | not_in_plan | expired | failed
  route TEXT,                                  -- auto | approve | none
  route_reason TEXT,                           -- why (e.g. low_star, sensitive:legal, healthcare, review_first)
  draft_source TEXT,                           -- claude | template
  draft_text TEXT,                             -- cleared after 30 days
  final_text TEXT,                             -- the reply we posted (our own words)
  template_key TEXT,                           -- healthcare template used
  approval_token_hash TEXT,                    -- SHA-256 of the private approve link token
  approval_sent_at TEXT,
  approval_expires_at TEXT,
  decided_at TEXT,
  decided_by TEXT,                             -- auto | owner
  posted_at TEXT,
  post_error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  notified_at TEXT,                            -- client told about the posted reply (48h rule)
  input_tokens INTEGER,
  output_tokens INTEGER,
  est_cost_usd REAL,
  purged_at TEXT,                              -- review content cleared (30-day rule)
  UNIQUE (location_id, google_review_id)
);
CREATE INDEX IF NOT EXISTS reviews_status ON reviews (status, id);
CREATE UNIQUE INDEX IF NOT EXISTS reviews_token ON reviews (approval_token_hash);

-- Every email the engine wants to send. With DRY_RUN on (default) rows are written with
-- status 'dry_run' and nothing is sent. Bodies are cleared after 30 days.
CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id INTEGER,
  kind TEXT NOT NULL,                          -- approval | posted_notice
  to_email TEXT NOT NULL,
  subject TEXT NOT NULL,
  body_text TEXT,
  body_html TEXT,
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | sent | dry_run | blocked | failed
  error TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  sent_at TEXT
);

-- One row per scheduled run, counts only (no review content).
CREATE TABLE IF NOT EXISTS engine_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  mode TEXT,                                   -- e.g. mock+dry_run
  stats_json TEXT,
  error TEXT
);

-- Bearer tokens for the engine's admin HTTP endpoints (SHA-256 hashes only).
CREATE TABLE IF NOT EXISTS engine_tokens (
  hash TEXT PRIMARY KEY,
  label TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Plan chooser, practice reply choice, and switching reply mode from the private link (2026-11-30).
-- Run against D1 database replyally-leads BEFORE deploying the matching site/_worker.js.
ALTER TABLE leads ADD COLUMN practice_type TEXT;            -- 'healthcare' | 'legal' | NULL
ALTER TABLE leads ADD COLUMN review_all INTEGER NOT NULL DEFAULT 0;  -- 1 = owner reviews every reply, 4-5 star included
ALTER TABLE leads ADD COLUMN reply_mode_changed_at TEXT;    -- last switch made from the private link

-- Every switch made from the private link, so earlier consent records are never lost.
CREATE TABLE IF NOT EXISTS reply_mode_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id INTEGER NOT NULL REFERENCES leads (id),
  mode TEXT NOT NULL,              -- 'auto' | 'approve'
  consent_version TEXT,            -- wording version shown when switching to auto
  consent_text TEXT,
  baa_version TEXT,                -- set when a healthcare practice accepted a newer BAA while switching
  user_agent TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Existing healthcare signups (Vitastat Medical) stay review-first for everything.
UPDATE leads SET practice_type = 'healthcare', review_all = 1 WHERE is_healthcare = 1 AND practice_type IS NULL;

-- A signup only counts once Stripe checkout finishes (Stripe returns the owner to /welcome?plan=X,
-- which calls /api/checkout-done). The welcome email waits for checkout_confirmed_at.
ALTER TABLE leads ADD COLUMN checkout_confirmed_at TEXT;
ALTER TABLE leads ADD COLUMN checkout_plan TEXT;            -- plan named on the Stripe return
-- Signups that already got a welcome email count as confirmed.
UPDATE leads SET checkout_confirmed_at = welcome_sent_at WHERE kind = 'signup' AND welcome_sent_at GLOB '2[0-9][0-9][0-9]-*';

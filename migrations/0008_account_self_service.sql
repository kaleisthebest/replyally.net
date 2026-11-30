-- Self-service account link (2026-11-30): owners pause, change profiles, withdraw the Google
-- application OK and cancel from replyally.net/welcome?t=<token>, without emailing us.
-- Run against D1 database replyally-leads BEFORE deploying the matching site/_worker.js.
ALTER TABLE leads ADD COLUMN canceled_at TEXT;            -- status = 'canceled' while set
ALTER TABLE leads ADD COLUMN api_ref_withdrawn_at TEXT;
-- reply_mode can now also be 'paused' (nothing drafted or posted).

CREATE TABLE IF NOT EXISTS account_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  lead_id INTEGER NOT NULL REFERENCES leads (id),
  action TEXT NOT NULL,          -- profiles | api_ref_on | api_ref_off | cancel | reopen
  detail TEXT,
  user_agent TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

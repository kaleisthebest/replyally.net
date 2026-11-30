-- Optional "Tell us about your business" page (2026-11-30).
-- Run against D1 database replyally-leads BEFORE deploying the matching site/_worker.js.

-- Each signup gets a private, unguessable link token: replyally.net/welcome?t=<info_token>
ALTER TABLE leads ADD COLUMN info_token TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS leads_info_token ON leads (info_token);
-- Give existing signups a token too, so their link works if we resend it.
UPDATE leads SET info_token = lower(hex(randomblob(16))) WHERE kind = 'signup' AND info_token IS NULL;

-- One row per signup; saved again (upsert) each time the owner edits the page.
CREATE TABLE IF NOT EXISTS business_info (
  lead_id INTEGER PRIMARY KEY REFERENCES leads (id),
  owner_name TEXT,          -- owner or contact name
  description TEXT,         -- what the business does, main services
  tone TEXT,                -- tone preferences
  mention TEXT,             -- topics fine to mention
  avoid TEXT,               -- topics to avoid
  signoff TEXT,             -- signature / sign-off
  facts TEXT,               -- hours, location and other facts allowed in replies
  faqs TEXT,                -- common questions customers ask
  is_healthcare INTEGER NOT NULL DEFAULT 0,  -- 1 = healthcare: fixed generic replies, no details used
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

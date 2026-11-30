-- HIPAA Business Associate Agreement accepted at signup by healthcare practices (2026-11-30).
-- Run against D1 database replyally-leads BEFORE deploying the matching site/_worker.js.
ALTER TABLE leads ADD COLUMN is_healthcare INTEGER NOT NULL DEFAULT 0;
ALTER TABLE leads ADD COLUMN baa_version TEXT;        -- e.g. baa-v1-2026-11-30 (frozen copy at /baa-v1-2026-11-30)
ALTER TABLE leads ADD COLUMN baa_accepted_at TEXT;    -- UTC timestamp of acceptance
ALTER TABLE leads ADD COLUMN baa_signer_name TEXT;
ALTER TABLE leads ADD COLUMN baa_signer_title TEXT;
ALTER TABLE leads ADD COLUMN baa_user_agent TEXT;

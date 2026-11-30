-- Consent record for automatic Google review replies (signup opt-in, 2026-11-30).
-- Run against D1 database replyally-leads BEFORE deploying the matching site/_worker.js.
ALTER TABLE leads ADD COLUMN profiles TEXT;                -- profiles the signup covers, as typed
ALTER TABLE leads ADD COLUMN reply_mode TEXT;              -- 'auto' (opted in) or 'approve'; NULL for report requests
ALTER TABLE leads ADD COLUMN auto_reply_consent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE leads ADD COLUMN consent_version TEXT;         -- e.g. auto-reply-v1-2026-11-30
ALTER TABLE leads ADD COLUMN consent_text TEXT;            -- exact wording shown, stored server-side
ALTER TABLE leads ADD COLUMN consent_at TEXT;              -- UTC timestamp of opt-in
ALTER TABLE leads ADD COLUMN consent_user_agent TEXT;
ALTER TABLE leads ADD COLUMN consent_revoked_at TEXT;      -- set when the customer stops auto replies

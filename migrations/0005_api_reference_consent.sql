-- Optional signup OK to name the customer's Google Business Profile in our Google
-- Business Profile API access application (2026-11-30). Run BEFORE deploying the matching worker.
ALTER TABLE leads ADD COLUMN api_ref_consent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE leads ADD COLUMN api_ref_version TEXT;   -- e.g. api-ref-v1-2026-11-30
ALTER TABLE leads ADD COLUMN api_ref_text TEXT;      -- exact wording shown
ALTER TABLE leads ADD COLUMN api_ref_at TEXT;        -- UTC timestamp

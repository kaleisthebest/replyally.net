-- Tables for the visibility checker, in D1 replyally-leads. Safe to run more than once.
CREATE TABLE IF NOT EXISTS checker_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | running | done | failed
  attempts INTEGER NOT NULL DEFAULT 0,
  batch TEXT,
  business TEXT NOT NULL,
  category TEXT NOT NULL,
  area TEXT NOT NULL,
  website TEXT,
  lead_id INTEGER,
  sector TEXT,                                  -- e.g. dental, medical, legal, financial
  started_at TEXT,
  finished_at TEXT,
  model TEXT,
  score INTEGER,
  out_of INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  web_searches INTEGER,
  est_cost_usd REAL,
  result_json TEXT,
  error TEXT
);
CREATE INDEX IF NOT EXISTS checker_jobs_status ON checker_jobs (status, id);
CREATE TABLE IF NOT EXISTS checker_tokens (
  hash TEXT PRIMARY KEY,                        -- SHA-256 hex of the bearer token
  label TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

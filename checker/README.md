# Visibility checker (Cloudflare Worker)

Asks Claude, with web search, 5 questions a local customer would ask ("Who is the best dentist in Mineola, NY?"), records whether the business is named and who is named instead, and stores the result and its estimated cost in D1 (`replyally-leads`, table `checker_jobs`). It is the Worker port of the Python checker in the project files, and the same Worker is meant to host the reply engine later.

## How it runs
- Add rows to `checker_jobs` with `status = 'pending'` (through the D1 connector, or `POST /jobs`).
- A cron trigger every 2 minutes runs one pending job: 5 questions in parallel, then the row gets `score`, token usage, web searches and `est_cost_usd` (Opus 5.5 at $4/$20 per million tokens plus $0.01 per search; confirm on the Anthropic Console).
- It stops starting new jobs once today's estimated spend reaches `DAILY_CAP_USD` (default $20).
- Nobody is contacted. Results stay in D1; `GET /report/<id>` renders the one-page report.

## One-time setup
1. `schema.sql` creates the tables (already applied on 2026-11-28).
2. **Owner pastes the Claude key:** Cloudflare dashboard → Workers & Pages → `replyally-checker` → Settings → Variables and Secrets → Add → type Secret, name `ANTHROPIC_API_KEY`. It never goes in the repo or in chat. `GET /` shows `anthropic_key_set: true` once it is there.
3. HTTP calls other than `GET /` need `Authorization: Bearer <token>`. Only SHA-256 hashes of tokens are stored, in `checker_tokens`; add one with `INSERT INTO checker_tokens (hash, label) VALUES ('<sha256 hex>', '<who>')`, revoke by deleting the row.

## Deploy
`.github/workflows/deploy-checker.yml` runs the tests and `wrangler deploy` on pushes that touch `checker/`. Secrets set in the dashboard survive deploys (`keep_vars = true`).

## Test
`node --test checker/worker.test.mjs`

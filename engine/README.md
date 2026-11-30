# Review reply engine

Cloudflare Worker `replyally-engine`. A cron run every 10 minutes finds new Google reviews for connected clients, writes a reply, then either posts it or emails the owner to approve, edit or skip it. It uses the same D1 database as the site, `replyally-leads`.

**Safe by default.** It ships with `GOOGLE_MODE=mock`, `DRY_RUN=true` and `MAIL_MODE=none`. In that state it can't post to Google or send email. Every email lands in the `outbox` table with status `dry_run`.

## Flow (one run)

1. **Sync locations** (live mode only). Locations that `hello@replyally.net` manages are added to `gbp_locations` as `unmatched`. Nothing happens at a location until a person sets its `lead_id` and `status = 'active'`.
2. **Poll reviews.** For each active location (at most once per `POLL_MINUTES`), reviews that have no owner reply are added to `reviews`.
3. **Route each new review** (`src/policy.js` `decideRoute`):

   | Case | What happens |
   |---|---|
   | Healthcare (`is_healthcare`, `practice_type` healthcare/medical/dental, or **Vitastat by name/email/profile**) | Approve-first, always. Fixed privacy-safe reply of 2-3 warm sentences (4 positive and 3 negative variants). Review text and reviewer name are never stored, emailed or sent to Claude. |
   | Starter plan, 1-3 stars | No reply (`not_in_plan`) |
   | Sensitive (legal, injury, health, billing, discrimination, threats, private info) | Claude drafts, owner approves |
   | 1-3 stars | Claude drafts, owner approves |
   | 4-5 stars **with** `reply_mode='auto'`, `auto_reply_consent=1`, not revoked, `review_all=0` | Claude drafts, posted automatically |
   | 4-5 stars otherwise | Claude drafts, owner approves |
| Location isn't one of the profiles the owner listed (`leads.profiles`, read fresh each run) | Owner approves (never auto) |
| `reply_mode='paused'` or `reply_settings.paused` | Nothing happens; approved replies wait until resumed |
| `leads.status='canceled'` / `canceled_at` (PR #8) | Not polled; queued reviews skipped; approve links refuse |

   An auto reply goes to the owner instead when Claude flags it, or when it fails the reply checks: at least 2 full sentences (a short Claude draft is retried once), no links, emails, prices, percentages, discounts, coupons, offers or rewards, and for healthcare no wording that suggests a patient.
4. **Approval email.** The email holds a private link, `/r/<token>`, valid for 14 days (only a SHA-256 hash of the token is stored). Opening the page changes nothing. The owner clicks Approve (with optional edits) or Skip, and an approved reply is posted right away. Healthcare owners choose between fixed replies and can't type free text.
5. **48-hour notice.** Auto-posted replies are batched into one email per client after 12 hours. Approving a reply counts as telling the owner about it.
6. **Expire and purge.** Approval links expire after 14 days. After 30 days, review text, reviewer names, drafts and email bodies are cleared.

Business info from the private info page (`business_info`) feeds the Claude prompt: description, tone, topics to mention and avoid, allowed facts, FAQs and sign-off. Healthcare business info is never used.

Optional "suggestions" in replies are **not built yet**.

## Data model (`migrations/0009_reply_engine.sql`)

`gbp_locations` (Google location ↔ signup), `reply_settings` (office phone for healthcare templates, pause, notify email), `reviews` (one row per review: route, draft, final text, approval token hash, posted/notified/purged times, cost), `outbox` (every email), `engine_runs` (counts per run), `engine_tokens` (admin bearer token hashes).

Reads from `leads`: `kind`, `business`, `email`, `plan`, `reply_mode`, `auto_reply_consent`, `consent_version`, `consent_revoked_at`, `is_healthcare`, and from PR #6 `practice_type` and `review_all`. Columns that don't exist yet are treated as unset.

## Switches (`wrangler.toml` vars)

| Var | Default | Meaning |
|---|---|---|
| `GOOGLE_MODE` | `mock` | `live` calls the Business Profile API. **Needs Google's API approval and OAuth secrets.** |
| `DRY_RUN` | `true` | When true, nothing is posted to Google and no email is sent |
| `MAIL_MODE` | `none` | `gmail` sends from hello@ through the Gmail API (Workspace) |
| `MAIL_ALLOWLIST` | unset | If set, email goes only to these addresses (for first live tests) |
| `CLAUDE_MODE` | `live` | `mock` gives canned drafts with no API call |
| `HEALTHCARE_AUTO_ALLOWED` | `false` | Keep false: every healthcare reply is approve-first. If true, healthcare 4-5 star replies with the healthcare consent version are auto-posted, still as fixed text. Vitastat stays approve-first either way. |
| `DAILY_CAP_USD` | `5` | Stop drafting with Claude once the day's estimated spend reaches this |

Secrets (set them in the Cloudflare dashboard, never in chat or code): `ANTHROPIC_API_KEY`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN` (hello@, scope `business.manage`), `GMAIL_REFRESH_TOKEN` (hello@, scope `gmail.send`).

## HTTP

- `GET /` shows status (modes, counts, last run). It returns no secrets and no review content.
- `GET/POST /r/<token>` is the owner's approve page.
- `POST /run` runs once now. `POST /mock-location {"lead_id": n}` adds a fake location (mock mode only). Both need `Authorization: Bearer <token>`, with the token's SHA-256 hash stored in `engine_tokens`.

## Tests

`node --test engine/test/*.test.mjs` runs on Node 22, using `node:sqlite` as a stand-in for D1. A full mock run covers routing, healthcare privacy, approve and edit, link rejection, skip, the 48-hour notice, the 30-day purge and no duplicates.

## Going live, in order

1. Run `migrations/0009_reply_engine.sql` on D1 `replyally-leads`, after 0006-0008 (already live).
2. Deploy from Actions: "Deploy review reply engine Worker" > Run workflow. It's still mock and dry run at this point.
3. Paste `ANTHROPIC_API_KEY` as a Worker secret.
4. After Google approves API access: set up OAuth for hello@ (business.manage + gmail.send), save the secrets, set `GOOGLE_MODE=live` (still `DRY_RUN=true`), check the synced locations, and match each one to its signup.
5. Test with `MAIL_MODE=gmail`, `DRY_RUN=false` and `MAIL_ALLOWLIST=hello@replyally.net`, then remove the allowlist.
6. Optional: route `replyally.net/r/*` to this Worker so the approve links use our domain, and set `APP_URL`.

// Reply Ally review visibility checker (Cloudflare Worker).
//
// Asks Claude, with web search, 5 questions a local customer would ask ("Who is the best
// dentist in Mineola, NY?") and records whether the business is named, who is named instead,
// and what the check cost. Port of the Python checker in the project files.
//
// How work arrives: rows in the D1 table checker_jobs with status 'pending'. A cron trigger
// picks them up one at a time, so no request has to stay open while Claude searches.
// Rows can be added with the Cloudflare D1 connector, or with POST /jobs (token required).
//
// Bindings and settings (see wrangler.toml):
//   DB                 D1 replyally-leads
//   ANTHROPIC_API_KEY  Worker secret, pasted once by the owner in the Cloudflare dashboard
//   CLAUDE_MODEL       optional var, default claude-opus-5-5
//   DAILY_CAP_USD      optional var, default 20: stop starting new checks once today's
//                      estimated spend reaches this
//   JOBS_PER_TICK      optional var, default 1
//
// HTTP (everything but GET / needs "Authorization: Bearer <token>"; tokens are stored only as
// SHA-256 hashes in the D1 table checker_tokens, so they can be added or revoked through D1):
//   GET  /                 status: is the key set, job counts, today's spend (no secrets)
//   POST /jobs             {businesses:[{name,category,area,website?,lead_id?,sector?}], batch?}
//   POST /run              process up to JOBS_PER_TICK pending jobs now and return them
//   GET  /jobs?batch=x     list jobs with score and cost
//   GET  /report/<id>      one-page HTML report for a finished job

const API_URL = "https://api.anthropic.com/v1/messages";
const DEFAULT_MODEL = "claude-opus-5-5";
const MAX_CONTINUATIONS = 5;
const MAX_ATTEMPTS = 2;
// USD per million tokens and per web search, for the estimate only (Opus 5.5 list prices).
const PRICE_IN = 4.0, PRICE_OUT = 20.0, PRICE_SEARCH = 0.01;

const QUESTION_TEMPLATES = [
  "Who is the best {category} in {area}?",
  "Can you recommend a reliable {category} near {area}?",
  "I need a {category} in {area} with good reviews. Who should I call?",
  "Top 5 {category} options in {area}",
  "Affordable {category} in {area}",
];

const LIST_PROMPT =
  "\n\nAnswer as you normally would for a customer. Then, on the last line, output " +
  'JSON exactly like {"businesses": ["Name 1", "Name 2"]} listing every business you named, in order.';

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(processJobs(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (request.method === "GET" && url.pathname === "/") return json(200, await status(env));
      if (!(await authorized(request, env))) return json(401, { error: "unauthorized" });
      if (request.method === "POST" && url.pathname === "/jobs") return addJobs(request, env);
      if (request.method === "POST" && url.pathname === "/run") return json(200, { processed: await processJobs(env) });
      if (request.method === "GET" && url.pathname === "/jobs") return listJobs(url, env);
      const m = url.pathname.match(/^\/report\/(\d+)$/);
      if (request.method === "GET" && m) return report(Number(m[1]), env);
      return json(404, { error: "not_found" });
    } catch (err) {
      return json(500, { error: String(err && err.message || err) });
    }
  },
};

// ---------- HTTP helpers ----------

function json(status, body) {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function authorized(request, env) {
  const m = (request.headers.get("authorization") || "").match(/^Bearer\s+(\S{24,})$/);
  if (!m) return false;
  const row = await env.DB.prepare("SELECT 1 FROM checker_tokens WHERE hash = ?").bind(await sha256(m[1])).first();
  return !!row;
}

async function status(env) {
  const counts = await env.DB.prepare("SELECT status, COUNT(*) AS n FROM checker_jobs GROUP BY status").all();
  return {
    service: "Reply Ally visibility checker",
    anthropic_key_set: !!env.ANTHROPIC_API_KEY,
    model: model(env),
    spent_today_usd: await spentToday(env),
    daily_cap_usd: dailyCap(env),
    jobs: Object.fromEntries(counts.results.map((r) => [r.status, r.n])),
  };
}

function clean(v, max) {
  return typeof v === "string" ? v.trim().slice(0, max) : "";
}

async function addJobs(request, env) {
  let data;
  try { data = await request.json(); } catch { return json(400, { error: "bad_json" }); }
  const list = Array.isArray(data.businesses) ? data.businesses.slice(0, 100) : [];
  const batch = clean(data.batch, 60) || null;
  const ids = [];
  for (const b of list) {
    const name = clean(b.name, 200), category = clean(b.category, 60), area = clean(b.area, 200);
    if (!name || !category || !area) continue;
    const r = await env.DB.prepare(
      `INSERT INTO checker_jobs (business, category, area, website, lead_id, sector, batch)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(name, category, area, clean(b.website, 200) || null,
      Number.isInteger(b.lead_id) ? b.lead_id : null, clean(b.sector, 40) || null, batch).run();
    ids.push(r.meta.last_row_id);
  }
  return json(200, { queued: ids });
}

async function listJobs(url, env) {
  const batch = url.searchParams.get("batch");
  const sql = `SELECT id, batch, business, category, area, status, score, out_of, input_tokens, output_tokens,
      web_searches, est_cost_usd, error, created_at, finished_at
    FROM checker_jobs ${batch ? "WHERE batch = ?" : ""} ORDER BY id DESC LIMIT 200`;
  const stmt = env.DB.prepare(sql);
  const { results } = await (batch ? stmt.bind(batch) : stmt).all();
  const total = results.reduce((s, r) => s + (r.est_cost_usd || 0), 0);
  return json(200, { jobs: results, est_cost_usd_total: round4(total) });
}

async function report(id, env) {
  const row = await env.DB.prepare("SELECT result_json FROM checker_jobs WHERE id = ? AND status = 'done'").bind(id).first();
  if (!row) return json(404, { error: "no_finished_job" });
  return new Response(renderReport(JSON.parse(row.result_json)), {
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

// ---------- Job processing ----------

function model(env) { return env.CLAUDE_MODEL || DEFAULT_MODEL; }
function dailyCap(env) { return Number(env.DAILY_CAP_USD || 20); }
function round4(x) { return Math.round(x * 10000) / 10000; }

async function spentToday(env) {
  const r = await env.DB.prepare(
    "SELECT COALESCE(SUM(est_cost_usd), 0) AS s FROM checker_jobs WHERE finished_at >= date('now')"
  ).first();
  return round4(r.s);
}

async function processJobs(env) {
  if (!env.ANTHROPIC_API_KEY) return [];
  // A job left 'running' for 20 minutes means its run was cut off: retry it once, then give up.
  await env.DB.prepare(
    `UPDATE checker_jobs SET status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END,
       error = CASE WHEN attempts >= ? THEN 'run was cut off' ELSE error END
     WHERE status = 'running' AND started_at < datetime('now', '-20 minutes')`
  ).bind(MAX_ATTEMPTS, MAX_ATTEMPTS).run();

  const done = [];
  const perTick = Math.max(1, Math.min(3, Number(env.JOBS_PER_TICK || 1)));
  for (let i = 0; i < perTick; i++) {
    if ((await spentToday(env)) >= dailyCap(env)) break;
    const job = await env.DB.prepare("SELECT * FROM checker_jobs WHERE status = 'pending' ORDER BY id LIMIT 1").first();
    if (!job) break;
    const claim = await env.DB.prepare(
      `UPDATE checker_jobs SET status = 'running', started_at = datetime('now'), attempts = attempts + 1
       WHERE id = ? AND status = 'pending'`
    ).bind(job.id).run();
    if (!claim.meta.changes) continue;

    try {
      const result = await check(job, env);
      await env.DB.prepare(
        `UPDATE checker_jobs SET status = 'done', finished_at = datetime('now'), model = ?, score = ?, out_of = ?,
           input_tokens = ?, output_tokens = ?, web_searches = ?, est_cost_usd = ?, result_json = ?, error = NULL
         WHERE id = ?`
      ).bind(result.model, result.score, result.out_of, result.usage.input_tokens, result.usage.output_tokens,
        result.usage.web_searches, result.est_cost_usd, JSON.stringify(result), job.id).run();
      done.push({ id: job.id, business: job.business, score: result.score, out_of: result.out_of,
        usage: result.usage, est_cost_usd: result.est_cost_usd });
    } catch (err) {
      const msg = String(err && err.message || err).slice(0, 500);
      const u = err.usage || { input_tokens: 0, output_tokens: 0, web_searches: 0 };
      await env.DB.prepare(
        `UPDATE checker_jobs SET status = 'failed', finished_at = datetime('now'), error = ?,
           input_tokens = ?, output_tokens = ?, web_searches = ?, est_cost_usd = ? WHERE id = ?`
      ).bind(msg, u.input_tokens, u.output_tokens, u.web_searches, cost(u), job.id).run();
      done.push({ id: job.id, business: job.business, error: msg });
      if (err.fatal) break; // bad key or similar: don't burn through the queue
    }
  }
  return done;
}

function cost(u) {
  return round4(u.input_tokens / 1e6 * PRICE_IN + u.output_tokens / 1e6 * PRICE_OUT + u.web_searches * PRICE_SEARCH);
}

function addUsage(total, u) {
  if (!u) return;
  total.input_tokens += (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0);
  total.output_tokens += u.output_tokens || 0;
  total.web_searches += (u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
}

async function callClaude(env, messages) {
  const res = await fetch(API_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2026-10-21",
      "anthropic-beta": "server-side-fallback-2026-07-01",
    },
    body: JSON.stringify({
      model: model(env),
      max_tokens: 16000,
      output_config: { effort: "medium" },
      fallbacks: "default",
      tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 5 }],
      messages,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(`Claude API ${res.status}: ${body.error && body.error.message || "error"}`);
    err.fatal = res.status === 401 || res.status === 403 || res.status === 400;
    throw err;
  }
  return body;
}

async function ask(env, question, usage) {
  const first = { role: "user", content: question + LIST_PROMPT };
  let messages = [first];
  let response;
  for (let i = 0; i <= MAX_CONTINUATIONS; i++) {
    response = await callClaude(env, messages);
    addUsage(usage, response.usage);
    if (response.stop_reason !== "pause_turn") break;
    // Server-side search hit its step limit; resend so it resumes where it left off.
    messages = [first, { role: "assistant", content: response.content }];
  }
  if (response.stop_reason === "refusal") return { text: "", names: [] };
  const text = response.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  return { text, names: parseNames(text) };
}

export function parseNames(text) {
  const found = text.match(/\{\s*"businesses"\s*:\s*\[[\s\S]*?\]\s*\}/g);
  if (!found) return [];
  try {
    return JSON.parse(found[found.length - 1]).businesses.map((n) => String(n).trim()).filter(Boolean);
  } catch {
    return [];
  }
}

const STOP = new Set(["inc", "llc", "co", "corp", "the", "and", "company", "services", "service", "of", "ny", "nyc",
  "pc", "pllc", "dds", "dmd", "md", "esq", "cpa"]);

export function norm(s) {
  return new Set(s.toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/).filter((w) => w && !STOP.has(w)));
}

/** True when a mentioned name shares most of the business's distinctive words. */
export function matches(business, mentioned) {
  const target = norm(business);
  if (!target.size) return false;
  return mentioned.some((m) => {
    const words = norm(m);
    let shared = 0;
    for (const w of target) if (words.has(w)) shared++;
    return words.size > 0 && shared / target.size >= 0.6;
  });
}

async function check(job, env) {
  const usage = { input_tokens: 0, output_tokens: 0, web_searches: 0 };
  const questions = QUESTION_TEMPLATES.map((t) => t.replace("{category}", job.category).replace("{area}", job.area));
  let answers;
  try {
    answers = await Promise.all(questions.map((q) => ask(env, q, usage)));
  } catch (err) {
    err.usage = usage;
    throw err;
  }
  const rows = questions.map((q, i) => {
    const names = answers[i].names;
    const pos = names.findIndex((n) => matches(job.business, [n]));
    return { question: q, mentioned: pos >= 0, position: pos >= 0 ? pos + 1 : null, businesses: names };
  });
  const competitors = {};
  for (const r of rows) for (const n of r.businesses) {
    if (!matches(job.business, [n])) competitors[n] = (competitors[n] || 0) + 1;
  }
  return {
    business: { name: job.business, category: job.category, area: job.area, website: job.website },
    model: model(env),
    checked_at: new Date().toISOString().slice(0, 10),
    questions: rows,
    score: rows.filter((r) => r.mentioned).length,
    out_of: rows.length,
    top_competitors: Object.entries(competitors).sort((a, b) => b[1] - a[1]).slice(0, 5),
    usage,
    est_cost_usd: cost(usage),
  };
}

// ---------- Report (email-safe HTML, inline styles only) ----------

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export function renderReport(r) {
  const b = r.business, score = r.score, total = r.out_of;
  const headline = score === 0
    ? `Claude did not recommend ${esc(b.name)} in any of ${total} customer questions.`
    : score < total
      ? `Claude recommended ${esc(b.name)} in ${score} of ${total} customer questions.`
      : `Claude recommended ${esc(b.name)} in all ${total} customer questions.`;
  const td = "padding:8px;border-bottom:1px solid #e5e5e5";
  const qRows = r.questions.map((q) =>
    `<tr><td style='${td}'>${esc(q.question)}</td><td style='${td};text-align:center'>${q.mentioned ? "Yes, #" + q.position : "No"}</td></tr>`
  ).join("");
  const compRows = r.top_competitors.map(([name, n]) => `<li>${esc(name)} (named in ${n} of ${total})</li>`).join("")
    || "<li>No competitors were named.</li>";
  return `<!doctype html><html><head><meta charset="utf-8"><title>AI visibility report: ${esc(b.name)}</title></head>
<body style="margin:0;background:#f6f6f4;font-family:Arial,Helvetica,sans-serif;color:#1a1a1a">
<div style="max-width:600px;margin:0 auto;background:#fff;padding:28px">
<p style="font-size:13px;color:#666;margin:0">AI visibility report · ${esc(b.category)} · ${esc(b.area)} · ${esc(r.checked_at)}</p>
<h1 style="font-size:22px;line-height:1.3;margin:12px 0 20px">${headline}</h1>
<p style="font-size:15px;line-height:1.5">More customers now ask AI assistants like Claude who to hire. We asked Claude ${total} questions a customer in ${esc(b.area)} would ask.</p>
<table style="width:100%;border-collapse:collapse;font-size:14px;margin:16px 0">
<tr><th style="text-align:left;padding:8px;border-bottom:2px solid #1a1a1a">Question</th><th style="padding:8px;border-bottom:2px solid #1a1a1a">You were named?</th></tr>
${qRows}</table>
<h2 style="font-size:17px;margin:24px 0 8px">Who Claude recommended instead</h2>
<ul style="font-size:14px;line-height:1.6;padding-left:20px">${compRows}</ul>
<h2 style="font-size:17px;margin:24px 0 8px">What helps</h2>
<p style="font-size:14px;line-height:1.5">AI assistants lean on what they can read about you online, including your Google reviews and how you respond to them. Businesses that answer every review give these tools more recent, specific information to work with.</p>
<p style="font-size:12px;color:#888;line-height:1.5;margin-top:28px">AI answers change from one run to the next, so this is a snapshot, not a ranking guarantee. Checked with ${esc(r.model)} using web search.</p>
</div></body></html>`;
}

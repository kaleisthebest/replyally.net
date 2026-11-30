// Minimal stand-in for Cloudflare D1 over node:sqlite, for tests only.
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";

const BASE_LEADS = `CREATE TABLE leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
  kind TEXT NOT NULL, business TEXT, category TEXT, area TEXT, email TEXT, plan TEXT,
  newsletter INTEGER DEFAULT 0, ip_country TEXT, status TEXT DEFAULT 'new', welcome_sent_at TEXT);`;

export function makeDB() {
  const db = new DatabaseSync(":memory:");
  db.exec(BASE_LEADS);
  for (const f of ["0002_auto_reply_consent", "0003_business_info", "0004_baa_acceptance", "0005_api_reference_consent", "0006_practice_reply_mode", "0008_account_self_service", "0009_reply_engine"]) {
    db.exec(readFileSync(new URL(`../../migrations/${f}.sql`, import.meta.url), "utf8"));
  }
  const prepare = (sql) => {
    let args = [];
    const api = {
      bind(...a) { args = a.map((v) => (v === undefined ? null : v)); return api; },
      first() { return db.prepare(sql).get(...args) ?? null; },
      all() { return { results: db.prepare(sql).all(...args) }; },
      run() {
        const r = db.prepare(sql).run(...args);
        return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
      },
    };
    return api;
  };
  return { prepare, raw: db };
}

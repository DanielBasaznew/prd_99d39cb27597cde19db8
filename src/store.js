// Durable SQLite store (WAL). All business state lives here (NFR-3).
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS answers (request_id TEXT PRIMARY KEY, kind TEXT, virtual_now TEXT, answer TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tickets (ticket_id TEXT PRIMARY KEY, stage TEXT NOT NULL DEFAULT 'none', outcome TEXT,
  order_id TEXT, handled INTEGER NOT NULL DEFAULT 0, handled_at_ms INTEGER, rules_version INTEGER, refund_minor INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS refunds (refund_id TEXT PRIMARY KEY, ticket_id TEXT, order_id TEXT, amount_minor INTEGER,
  settled INTEGER NOT NULL DEFAULT 0, settled_at_ms INTEGER, created_ms INTEGER);
CREATE TABLE IF NOT EXISTS settlements (refund_id TEXT PRIMARY KEY, order_id TEXT, amount INTEGER, virtual_now TEXT);
CREATE TABLE IF NOT EXISTS approvals (approval_id TEXT PRIMARY KEY, subject TEXT, amount INTEGER, decision TEXT, decided_by TEXT, virtual_now TEXT);
CREATE TABLE IF NOT EXISTS job_runs (job_key TEXT PRIMARY KEY, job TEXT, period TEXT, answer TEXT NOT NULL, virtual_now TEXT);
CREATE TABLE IF NOT EXISTS rules_config (version INTEGER PRIMARY KEY, effective_from_ms INTEGER NOT NULL, config TEXT NOT NULL);
`;

export class Store {
  constructor(stateDir) {
    fs.mkdirSync(stateDir, { recursive: true });
    this.db = new DatabaseSync(path.join(stateDir, "product.db"));
    this.db.exec("PRAGMA busy_timeout = 5000");
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec(SCHEMA);
    this.db.prepare("INSERT OR IGNORE INTO rules_config (version, effective_from_ms, config) VALUES (1, 0, ?)")
      .run(JSON.stringify({ cap: "remaining", statuses: { done: "solved", unclear: "pending" } }));
  }

  close() { this.db.close(); }

  /** Runs fn inside one transaction; rolls back on throw. */
  transaction(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try { const r = fn(); this.db.exec("COMMIT"); return r; }
    catch (e) { this.db.exec("ROLLBACK"); throw e; }
  }

  getAnswer(requestId) {
    const row = this.db.prepare("SELECT answer FROM answers WHERE request_id = ?").get(requestId);
    return row ? row.answer : null;
  }
  saveAnswer(requestId, kind, virtualNow, answerJson) {
    this.db.prepare("INSERT OR IGNORE INTO answers (request_id, kind, virtual_now, answer) VALUES (?,?,?,?)")
      .run(requestId, kind, String(virtualNow), answerJson);
  }

  // rules_config: version in force at virtualMs (latest effective_from <= virtualMs)
  rulesAt(virtualMs) {
    const row = this.db.prepare("SELECT version, effective_from_ms, config FROM rules_config WHERE effective_from_ms <= ? ORDER BY effective_from_ms DESC, version DESC LIMIT 1").get(virtualMs);
    return row ? { version: row.version, effective_from_ms: row.effective_from_ms, config: JSON.parse(row.config) } : null;
  }
  rulesVersion(version) {
    const row = this.db.prepare("SELECT version, effective_from_ms, config FROM rules_config WHERE version = ?").get(version);
    return row ? { version: row.version, effective_from_ms: row.effective_from_ms, config: JSON.parse(row.config) } : null;
  }
  addRules(version, effectiveFromMs, config) {
    this.db.prepare("INSERT OR IGNORE INTO rules_config (version, effective_from_ms, config) VALUES (?,?,?)")
      .run(version, effectiveFromMs, JSON.stringify(config));
  }

  // tickets
  getTicket(id) {
    const r = this.db.prepare("SELECT * FROM tickets WHERE ticket_id = ?").get(id);
    return r ? { ...r, handled: !!r.handled, data: JSON.parse(r.data) } : null;
  }
  putTicket(t) {
    this.db.prepare(`INSERT INTO tickets (ticket_id, stage, outcome, order_id, handled, handled_at_ms, rules_version, refund_minor, data)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(ticket_id) DO UPDATE SET stage=excluded.stage, outcome=excluded.outcome,
      order_id=excluded.order_id, handled=excluded.handled, handled_at_ms=excluded.handled_at_ms,
      rules_version=excluded.rules_version, refund_minor=excluded.refund_minor, data=excluded.data`)
      .run(t.ticket_id, t.stage ?? "none", t.outcome ?? null, t.order_id ?? null, t.handled ? 1 : 0,
        t.handled_at_ms ?? null, t.rules_version ?? null, t.refund_minor ?? 0, JSON.stringify(t.data ?? {}));
  }
  putRefund(r) {
    this.db.prepare("INSERT OR IGNORE INTO refunds (refund_id, ticket_id, order_id, amount_minor, created_ms) VALUES (?,?,?,?,?)")
      .run(r.refund_id, r.ticket_id ?? null, r.order_id ?? null, r.amount_minor, r.created_ms ?? null);
  }

  // settlements: returns true if newly recorded
  recordSettlement(s, ms) {
    const res = this.db.prepare("INSERT OR IGNORE INTO settlements (refund_id, order_id, amount, virtual_now) VALUES (?,?,?,?)")
      .run(s.refund_id, s.order_id, s.amount, s.virtual_now);
    if (res.changes === 0) return false;
    this.db.prepare("UPDATE refunds SET settled = 1, settled_at_ms = ? WHERE refund_id = ?").run(ms, s.refund_id);
    return true;
  }
  recordApproval(a) {
    const res = this.db.prepare("INSERT OR IGNORE INTO approvals (approval_id, subject, amount, decision, decided_by, virtual_now) VALUES (?,?,?,?,?,?)")
      .run(a.approval_id, a.subject, a.amount, a.decision, a.by, a.virtual_now);
    return res.changes > 0;
  }

  getJobRun(key) {
    const r = this.db.prepare("SELECT answer FROM job_runs WHERE job_key = ?").get(key);
    return r ? r.answer : null;
  }
  putJobRun(key, job, period, answerJson, virtualNow) {
    this.db.prepare("INSERT OR IGNORE INTO job_runs (job_key, job, period, answer, virtual_now) VALUES (?,?,?,?,?)")
      .run(key, job, period, answerJson, virtualNow);
  }

  /** Summary of handled tickets and refunds up to virtualMs (integer minor units). */
  summarize(virtualMs) {
    const rows = this.db.prepare(`SELECT COALESCE(outcome,'unknown') AS outcome, COUNT(*) AS n, COALESCE(SUM(refund_minor),0) AS minor
      FROM tickets WHERE handled = 1 AND handled_at_ms <= ? GROUP BY outcome ORDER BY outcome`).all(virtualMs);
    const by_outcome = {};
    let tickets = 0, refunded = 0;
    for (const r of rows) {
      by_outcome[r.outcome] = { tickets: Number(r.n), refunded_minor: Number(r.minor) };
      tickets += Number(r.n); refunded += Number(r.minor);
    }
    return { tickets_handled: tickets, refunded_minor: refunded, by_outcome };
  }
}

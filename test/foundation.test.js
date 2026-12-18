import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/app.js";
import { createWorldClient, withRetry, ALLOWED_TOOLS } from "../src/world-client.js";

const calls = [];
const fakeCall = async (tool, args, facts) => { calls.push({ tool, args, facts }); return {}; };
const dirs = [];
const apps = [];

async function start(dir) {
  const stateDir = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "prod-"));
  if (!dir) dirs.push(stateDir);
  const app = createApp({ stateDir, world: createWorldClient(fakeCall), version: "9.9" });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  apps.push(app);
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const post = async (body) => {
    const r = await fetch(base + "/deliver", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return { code: r.status, text: await r.text() };
  };
  const stop = () => new Promise((r) => app.server.close(r));
  return { app, base, post, stop, stateDir };
}
const d = (request_id, kind, payload, virtual_now = "2026-03-04T10:00:00Z") => ({ request_id, kind, virtual_now, payload });
const count = (app, t) => Number(app.store.db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c);

after(() => { for (const a of apps) { try { a.server.close(); } catch {} } for (const x of dirs) fs.rmSync(x, { recursive: true, force: true }); });
before(() => { calls.length = 0; });

test("health reports version, no auth needed", async () => {
  const s = await start();
  const r = await fetch(s.base + "/health");
  assert.deepEqual(await r.json(), { status: "ok", version: "9.9" });
  await s.stop();
});

test("unknown kind rejected, nothing stored, no tools", async () => {
  const s = await start();
  const r = await s.post(d("r1", "foo.bar", {}));
  assert.equal(JSON.parse(r.text).status, "rejected");
  assert.equal(count(s.app, "answers"), 0);
  assert.equal(calls.length, 0);
  // malformed payloads for known kinds
  for (const [k, p] of [["refund.settled", {}], ["approval.decided", { approval_id: "a", decision: "maybe" }], ["ticket.created", {}], ["schedule.", {}]]) {
    assert.equal(JSON.parse((await s.post(d("m-" + k, k, p))).text).status, "rejected");
  }
  assert.equal(count(s.app, "answers"), 0);
  await s.stop();
});

test("replayed request_id returns identical answer with zero tool calls, across restart", async () => {
  const s = await start();
  const first = await s.post(d("same", "refund.settled", { refund_id: "rf1", order_id: "o1", amount: 3000, status: "settled" }));
  const again = await s.post(d("same", "refund.settled", { refund_id: "other", order_id: "o9", amount: 1 }));
  assert.equal(again.text, first.text);
  await s.stop();
  const s2 = await start(s.stateDir);
  const third = await s2.post(d("same", "refund.settled", {}));
  assert.equal(third.text, first.text);
  assert.equal(calls.length, 0);
  await s2.stop();
});

test("refund.settled recorded once per refund_id, new request_id is a no-op", async () => {
  const s = await start();
  const p = { refund_id: "rf1", order_id: "o1", amount: 3000, status: "settled" };
  const a = JSON.parse((await s.post(d("a", "refund.settled", p))).text);
  const b = JSON.parse((await s.post(d("b", "refund.settled", p))).text);
  assert.equal(a.status, "handled"); assert.equal(b.status, "handled");
  assert.equal(count(s.app, "settlements"), 1);
  assert.match(a.summary, /FR-7/);
  assert.equal(calls.length, 0);
  await s.stop();
});

test("approval.decided recorded once, no money action", async () => {
  const s = await start();
  const p = { approval_id: "ap1", subject: "t1", amount: 500, decision: "approved", by: "sam" };
  await s.post(d("a", "approval.decided", p));
  const b = JSON.parse((await s.post(d("b", "approval.decided", p))).text);
  assert.equal(b.status, "handled");
  assert.equal(count(s.app, "approvals"), 1);
  assert.equal(calls.length, 0);
  await s.stop();
});

test("schedule job once per job+period, summary from stored state, nothing posted", async () => {
  const s = await start();
  s.app.store.putTicket({ ticket_id: "t1", stage: "done", outcome: "refunded", handled: true, handled_at_ms: Date.parse("2026-03-04T09:00:00Z"), refund_minor: 3000 });
  s.app.store.putTicket({ ticket_id: "t2", stage: "done", outcome: "refunded", handled: true, handled_at_ms: Date.parse("2026-03-04T09:30:00Z"), refund_minor: 1250 });
  s.app.store.putTicket({ ticket_id: "t3", stage: "done", outcome: "need_details", handled: true, handled_at_ms: Date.parse("2026-03-04T09:40:00Z") });
  s.app.store.putTicket({ ticket_id: "t4", stage: "done", outcome: "refunded", handled: true, handled_at_ms: Date.parse("2026-03-05T09:00:00Z"), refund_minor: 999 });
  const a = JSON.parse((await s.post(d("j1", "schedule.daily_summary", { job: "daily_summary" }))).text);
  assert.equal(a.period, "2026-03-04");
  assert.equal(a.tickets_handled, 3);
  assert.equal(a.refunded_minor, 4250);
  assert.deepEqual(a.by_outcome.refunded, { tickets: 2, refunded_minor: 4250 });
  const b = await s.post(d("j2", "schedule.daily_summary", {}, "2026-03-04T23:00:00Z"));
  assert.deepEqual(JSON.parse(b.text), a);
  assert.equal(count(s.app, "job_runs"), 1);
  const w = JSON.parse((await s.post(d("j3", "schedule.weekly_report", {}, "2026-03-04T10:00:00Z"))).text);
  assert.equal(w.period, "2026-W10");
  const p = JSON.parse((await s.post(d("j4", "schedule.packing_report", { job: "packing_report", week: "2026-W11" }))).text);
  assert.equal(p.period, "2026-W11");
  assert.equal(count(s.app, "job_runs"), 3);
  assert.equal(calls.length, 0);
  await s.stop();
});

test("ticket.created with the helpdesk down answers 503 and stores nothing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prod-"));
  dirs.push(dir);
  const down = async () => { throw new Error("down"); };
  const app = createApp({ stateDir: dir, world: createWorldClient(down, { delaysMs: [1] }) });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  apps.push(app);
  const s = { app, stop: () => new Promise((r) => app.server.close(r)),
    post: async (body) => { const r = await fetch(`http://127.0.0.1:${app.server.address().port}/deliver`, { method: "POST", body: JSON.stringify(body) }); return { code: r.status, text: await r.text() }; } };
  const r = await s.post(d("t", "ticket.created", { ticket_id: "t9", order_id: "o1" }));
  assert.equal(r.code, 503);
  assert.equal(count(s.app, "answers"), 0);
  await s.stop();
});

test("answers hold no credentials; world client only allows the five tools", async () => {
  process.env.WORLD_GATEWAY_TOKEN = "secret-token-xyz";
  const s = await start();
  const r = await s.post(d("c", "schedule.daily_summary", {}));
  assert.ok(!r.text.includes("secret-token-xyz"));
  await s.stop();
  const w = createWorldClient(fakeCall);
  assert.deepEqual([...ALLOWED_TOOLS].sort(), ["helpdesk_get_ticket", "helpdesk_reply", "helpdesk_set_status", "payments_get", "payments_refund"]);
  calls.length = 0;
  await w.getTicket("t"); await w.getPayment("o"); await w.reply("t", "x", ["a"]);
  await w.setStatus("t", "solved", ["b"]); await w.refund("o", 1, "r", ["c"]);
  assert.deepEqual(calls.map((c) => c.tool), ALLOWED_TOOLS.slice().sort((a, b) => 0) && ["helpdesk_get_ticket", "payments_get", "helpdesk_reply", "helpdesk_set_status", "payments_refund"]);
  assert.ok(!calls.some((c) => c.args.idempotency_key));
  calls.length = 0;
});

test("withRetry retries up to 3 attempts with the same call", async () => {
  let n = 0;
  const ok = await withRetry(async () => { if (++n < 3) throw new Error("x"); return "ok"; }, { delaysMs: [1] });
  assert.equal(ok, "ok"); assert.equal(n, 3);
  let m = 0;
  await assert.rejects(withRetry(async () => { m++; throw new Error("down"); }, { delaysMs: [1] }));
  assert.equal(m, 3);
});

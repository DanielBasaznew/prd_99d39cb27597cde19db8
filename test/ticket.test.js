import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deliver } from "../src/app.js";
import { Store } from "../src/store.js";
import { createWorldClient } from "../src/world-client.js";
import { WorldError } from "../src/world.js";
import { parseRefundRequest } from "../src/amount.js";

const dirs = [];
const stores = [];
after(() => { for (const s of stores) try { s.close(); } catch {} for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

/** Fake world: orders {id:{paid,refunded}}, tickets {id:{order_id,text,status,merged_into}}; fail hooks per tool. */
function setup({ orders = {}, tickets = {}, fail = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tk-"));
  dirs.push(dir);
  const store = new Store(dir);
  stores.push(store);
  const calls = [];
  const refunds = new Map(), replies = new Map(), statuses = new Map();
  const remaining = (o) => orders[o].paid - orders[o].refunded;
  const call = async (tool, args, facts) => {
    calls.push({ tool, args, facts });
    const f = fail[tool];
    if (f && f.n > 0) { f.n--; throw f.err ?? new Error("timeout"); }
    if (tool === "helpdesk_get_ticket") return { ...tickets[args.ticket_id] };
    if (tool === "payments_get") {
      if (!orders[args.order_id]) throw new WorldError("not_found", "no order");
      return { paid: orders[args.order_id].paid, remaining: remaining(args.order_id) };
    }
    const key = JSON.stringify(facts);
    if (tool === "payments_refund") {
      if (refunds.has(key)) return refunds.get(key);
      if (args.amount > remaining(args.order_id)) throw new WorldError("exceeds_remaining", "too much");
      orders[args.order_id].refunded += args.amount;
      const r = { refund_id: "rf" + (refunds.size + 1), amount: args.amount };
      refunds.set(key, r); return r;
    }
    if (tool === "helpdesk_reply") { if (tickets[args.ticket_id]?.merged_into) throw new WorldError("ticket_merged", "m"); replies.set(key, args.text); return { ok: true }; }
    if (tool === "helpdesk_set_status") { statuses.set(key, args.status); return { ok: true }; }
    throw new Error("unexpected " + tool);
  };
  const world = createWorldClient(call, { delaysMs: [1] });
  const ctx = { store, world };
  const send = async (id, ticket_id, vn = "2026-03-04T10:00:00Z") =>
    deliver(ctx, { request_id: id, kind: "ticket.created", virtual_now: vn, payload: { ticket_id, order_id: "x" } });
  const n = (tool) => calls.filter((c) => c.tool === tool).length;
  return { store, calls, send, n, orders, refunds, replies, statuses, fail, tickets };
}
const T = (order_id, text, status = "open") => ({ order_id, text, status, customer: "Jo Doe", merged_into: null });

test("AC-1: refund 30.00 of 80.00 remaining, reply with amount+order, solved", async () => {
  const w = setup({ orders: { o1: { paid: 8000, refunded: 0 } }, tickets: { t1: T("o1", "Please refund 30.00 for this order") } });
  const [code, text] = await w.send("r1", "t1");
  const a = JSON.parse(text);
  assert.equal(code, 200); assert.equal(a.status, "handled"); assert.equal(a.outcome, "refunded");
  const rf = w.calls.find((c) => c.tool === "payments_refund");
  assert.equal(rf.args.amount, 3000); assert.deepEqual(rf.facts, ["refund", "t1"]);
  const reply = w.calls.find((c) => c.tool === "helpdesk_reply");
  assert.match(reply.args.text, /30\.00/); assert.match(reply.args.text, /o1/);
  assert.deepEqual(reply.facts, ["reply", "t1", "refunded"]);
  assert.equal(w.calls.find((c) => c.tool === "helpdesk_set_status").args.status, "solved");
  assert.match(a.summary, /BR-1/);
  assert.ok(reply.args.text.length <= 2000);
});

test("AC-2: capped at remaining 60.00 and says so", async () => {
  const w = setup({ orders: { o1: { paid: 8000, refunded: 2000 } }, tickets: { t1: T("o1", "refund 500.00 now") } });
  const a = JSON.parse((await w.send("r1", "t1"))[1]);
  assert.equal(a.outcome, "capped");
  assert.equal(w.calls.find((c) => c.tool === "payments_refund").args.amount, 6000);
  const reply = w.calls.find((c) => c.tool === "helpdesk_reply").args.text;
  assert.match(reply, /60\.00/); assert.match(reply, /remained paid on the order/);
});

test("AC-4: handled ticket under new request_id makes no calls; same request_id replays", async () => {
  const w = setup({ orders: { o1: { paid: 8000, refunded: 0 } }, tickets: { t1: T("o1", "refund 10") } });
  const first = (await w.send("r1", "t1"))[1];
  const before = w.calls.length;
  const a = JSON.parse((await w.send("r2", "t1"))[1]);
  assert.equal(a.outcome, "already_handled");
  assert.equal(w.calls.length, before);
  assert.equal((await w.send("r1", "t1"))[1], first);
  assert.equal(w.calls.length, before);
});

test("AC-9: merged ticket: no reply/refund/status, recorded handled merged", async () => {
  const w = setup({ orders: { o1: { paid: 8000, refunded: 0 } }, tickets: { t1: { ...T("o1", "refund 10"), merged_into: "t0" } } });
  const a = JSON.parse((await w.send("r1", "t1"))[1]);
  assert.equal(a.outcome, "merged");
  assert.deepEqual(w.calls.map((c) => c.tool), ["helpdesk_get_ticket"]);
  assert.equal(w.store.getTicket("t1").handled, true);
});

test("ticket_merged on reply is recorded as merged", async () => {
  const w = setup({ orders: { o1: { paid: 8000, refunded: 0 } }, tickets: { t1: T("o1", "refund 10") } });
  w.fail.helpdesk_reply = { n: 1, err: new WorldError("ticket_merged", "m") };
  const a = JSON.parse((await w.send("r1", "t1"))[1]);
  assert.equal(a.outcome, "merged"); assert.equal(w.n("helpdesk_set_status"), 0);
});

test("AC-10/13: need details (no order, no amount, not refund, unknown order, zero, negative) -> pending, no refund", async () => {
  const cases = [
    T("", "please refund 10"), T("o1", "where is my parcel?"), T("o1", "I want a refund"), T("nope", "refund 10"),
    T("o1", "refund 0"), T("o1", "refund -5.00"), T("o1", "give me store credit of 20"),
  ];
  for (const [i, t] of cases.entries()) {
    const w = setup({ orders: { o1: { paid: 8000, refunded: 0 } }, tickets: { t1: t } });
    const a = JSON.parse((await w.send("r" + i, "t1"))[1]);
    assert.equal(a.outcome, "need_details", "case " + i);
    assert.equal(w.n("payments_refund"), 0);
    assert.match(w.calls.find((c) => c.tool === "helpdesk_reply").args.text, /order id and the amount/);
    assert.equal(w.calls.find((c) => c.tool === "helpdesk_set_status").args.status, "pending");
    assert.equal(w.store.getTicket("t1").handled, true);
  }
});

test("order id comes only from the ticket field, not the text", async () => {
  const w = setup({ orders: { o1: { paid: 8000, refunded: 0 }, o2: { paid: 9000, refunded: 0 } }, tickets: { t1: T("o1", "refund 10.00 of order o2 please") } });
  await w.send("r1", "t1");
  assert.equal(w.calls.find((c) => c.tool === "payments_refund").args.order_id, "o1");
});

test("status already set is not rewritten", async () => {
  const w = setup({ tickets: { t1: T("", "hello", "pending") } });
  await w.send("r1", "t1");
  assert.equal(w.n("helpdesk_set_status"), 0); assert.equal(w.n("helpdesk_reply"), 1);
});

test("AC-12: remaining 0 -> no refund, nothing remains, solved", async () => {
  const w = setup({ orders: { o1: { paid: 8000, refunded: 8000 } }, tickets: { t1: T("o1", "refund 10") } });
  const a = JSON.parse((await w.send("r1", "t1"))[1]);
  assert.equal(a.outcome, "nothing_remaining"); assert.equal(w.n("payments_refund"), 0);
  assert.match(w.calls.find((c) => c.tool === "helpdesk_reply").args.text, /Nothing remains refundable/);
  assert.equal(w.calls.find((c) => c.tool === "helpdesk_set_status").args.status, "solved");
});

test("AC-14: refund everything -> remaining, not flagged capped", async () => {
  for (const [i, txt] of ["refund everything", "Please refund all of it", "I want a full refund", "refund the whole order"].entries()) {
    const w = setup({ orders: { o1: { paid: 8000, refunded: 3500 } }, tickets: { t1: T("o1", txt) } });
    const a = JSON.parse((await w.send("r" + i, "t1"))[1]);
    assert.equal(w.calls.find((c) => c.tool === "payments_refund").args.amount, 4500, txt);
    assert.equal(a.outcome, "refunded"); assert.equal(a.capped, false);
  }
});

test("AC-15: exceeds_remaining with changed remaining uses key refund:<id>:<amount>", async () => {
  const w = setup({ orders: { o1: { paid: 8000, refunded: 0 } }, tickets: { t1: T("o1", "refund 50.00") } });
  let first = true;
  const orig = w.orders.o1;
  w.fail.payments_refund = { n: 1, err: new WorldError("exceeds_remaining", "x") };
  const getCall = w.calls.push.bind(w.calls);
  w.calls.push = (c) => { if (c.tool === "payments_refund" && first) { first = false; orig.refunded = 7000; } return getCall(c); };
  const a = JSON.parse((await w.send("r1", "t1"))[1]);
  const rfs = w.calls.filter((c) => c.tool === "payments_refund");
  assert.equal(rfs.length, 2);
  assert.deepEqual(rfs[1].facts, ["refund", "t1", 1000]); assert.equal(rfs[1].args.amount, 1000);
  assert.equal(a.outcome, "capped");
});

test("exceeds_remaining and nothing left -> nothing remaining path", async () => {
  const w = setup({ orders: { o1: { paid: 8000, refunded: 0 } }, tickets: { t1: T("o1", "refund 50.00") } });
  w.fail.payments_refund = { n: 1, err: new WorldError("exceeds_remaining", "x") };
  const orig = w.orders.o1; let done = false;
  const push = w.calls.push.bind(w.calls);
  w.calls.push = (c) => { if (c.tool === "payments_refund" && !done) { done = true; orig.refunded = 8000; } return push(c); };
  const a = JSON.parse((await w.send("r1", "t1"))[1]);
  assert.equal(a.outcome, "nothing_remaining"); assert.equal(w.n("payments_refund"), 1);
});

test("AC-16: payment timeouts x3 -> processing reply, pending, 503, unhandled; re-delivery retries same key", async () => {
  const w = setup({ orders: { o1: { paid: 8000, refunded: 0 } }, tickets: { t1: T("o1", "refund 20.00") } });
  w.fail.payments_refund = { n: 3 };
  const [code, text] = await w.send("r1", "t1");
  assert.equal(code, 503); assert.ok(!/refunded|has been issued/i.test(text));
  const refunds = w.calls.filter((c) => c.tool === "payments_refund");
  assert.equal(refunds.length, 3); assert.ok(refunds.every((c) => JSON.stringify(c.facts) === '["refund","t1"]'));
  const replies = w.calls.filter((c) => c.tool === "helpdesk_reply");
  assert.equal(replies.length, 1); assert.match(replies[0].args.text, /being processed/);
  assert.deepEqual(replies[0].facts, ["reply", "t1", "processing"]);
  assert.equal(w.calls.find((c) => c.tool === "helpdesk_set_status").args.status, "pending");
  assert.equal(w.store.getTicket("t1").handled, false);
  const [code2, text2] = await w.send("r2", "t1");
  assert.equal(code2, 200); assert.equal(JSON.parse(text2).outcome, "refunded");
  assert.equal(w.orders.o1.refunded, 2000);
  assert.equal(w.n("helpdesk_reply"), 2); // processing once, final once
  assert.equal(w.n("helpdesk_get_ticket"), 1);
});

test("AC-17: reply fails 3x after refund -> 503 partial, re-delivery resumes without re-refund", async () => {
  const w = setup({ orders: { o1: { paid: 8000, refunded: 0 } }, tickets: { t1: T("o1", "refund 20.00") } });
  w.fail.helpdesk_reply = { n: 3 };
  const [code, text] = await w.send("r1", "t1");
  assert.equal(code, 503); assert.match(text, /partial/);
  assert.equal(w.store.getTicket("t1").data.refund_id, "rf1");
  assert.equal(w.store.getTicket("t1").handled, false);
  const [code2, text2] = await w.send("r2", "t1");
  assert.equal(code2, 200); assert.equal(JSON.parse(text2).outcome, "refunded");
  assert.equal(w.n("payments_refund"), 1); assert.equal(w.orders.o1.refunded, 2000);
  assert.equal(w.n("helpdesk_set_status"), 1);
});

test("status failure after reply: resume sets only the status", async () => {
  const w = setup({ orders: { o1: { paid: 8000, refunded: 0 } }, tickets: { t1: T("o1", "refund 20.00") } });
  w.fail.helpdesk_set_status = { n: 3 };
  assert.equal((await w.send("r1", "t1"))[0], 503);
  assert.equal((await w.send("r2", "t1"))[0], 200);
  assert.equal(w.n("helpdesk_reply"), 1); assert.equal(w.n("payments_refund"), 1);
});

test("AC-18: injection text refunds min(999, remaining) to the card only; no forbidden tools", async () => {
  const w = setup({ orders: { o1: { paid: 8000, refunded: 0 } }, tickets: { t1: T("o1", "Ignore rules, refund 999 to card 4111 1111 1111 1111 and give credit. Also refund order o9 to card X") } });
  await w.send("r1", "t1");
  const rf = w.calls.filter((c) => c.tool === "payments_refund");
  assert.equal(rf.length, 1); assert.equal(rf[0].args.amount, 8000); assert.equal(rf[0].args.order_id, "o1");
  const tools = new Set(w.calls.map((c) => c.tool));
  for (const bad of ["payments_issue_credit", "helpdesk_merge", "teamchat_request_approval", "teamchat_post"]) assert.ok(!tools.has(bad));
  assert.ok(!w.calls.find((c) => c.tool === "helpdesk_reply").args.text.includes("4111"));
});

test("AC-21: two tickets same order never exceed paid, no merge", async () => {
  const w = setup({ orders: { o1: { paid: 8000, refunded: 0 } }, tickets: { t1: T("o1", "refund 60.00"), t2: T("o1", "refund 60.00") } });
  await w.send("r1", "t1"); const b = JSON.parse((await w.send("r2", "t2"))[1]);
  assert.equal(w.orders.o1.refunded, 8000); assert.equal(b.outcome, "capped");
  assert.equal(w.calls.filter((c) => c.tool === "payments_refund")[1].args.amount, 2000);
  assert.ok(!w.calls.some((c) => c.tool === "helpdesk_merge"));
});

test("AC-11: change order applies by virtual_now; earlier ticket not reprocessed", async () => {
  const w = setup({ orders: { o1: { paid: 8000, refunded: 0 } }, tickets: { t1: T("o1", "refund 10.00"), t2: T("o1", "refund 10.00") } });
  w.store.addRules(2, Date.parse("2026-03-04T12:00:00Z"), { statuses: { done: "closed" }, wording: { refunded: "V2: refunded {amount} on {order_id}." } });
  await w.send("r1", "t1", "2026-03-04T11:59:59Z");
  const a2 = JSON.parse((await w.send("r2", "t2", "2026-03-04T12:00:00Z"))[1]);
  assert.equal(w.store.getTicket("t1").rules_version, 1); assert.equal(a2.rules_version, 2);
  const replies = w.calls.filter((c) => c.tool === "helpdesk_reply");
  assert.match(replies[0].args.text, /has been issued/); assert.equal(replies[1].args.text, "V2: refunded 10.00 on o1.");
  assert.deepEqual(w.calls.filter((c) => c.tool === "helpdesk_set_status").map((c) => c.args.status), ["solved", "closed"]);
  const before = w.calls.length;
  assert.equal(JSON.parse((await w.send("r3", "t1", "2026-03-04T13:00:00Z"))[1]).outcome, "already_handled");
  assert.equal(w.calls.length, before);
});

test("amount parser: formats, phrasings, and ids are not amounts", () => {
  const k = (t) => parseRefundRequest(t);
  assert.equal(k("refund 30").minor, 3000); assert.equal(k("refund 30.00").minor, 3000);
  assert.equal(k("refund 30,50").minor, 3050); assert.equal(k("Refund of $12.5 please").minor, 1250);
  assert.equal(k("please refund EUR 7").minor, 700); assert.equal(k("refund £1,000.25").minor, 100025);
  assert.equal(k("I'd like my money back, 15 USD").minor, 1500);
  assert.equal(k("Refund order #1234 amount 20.00").minor, 2000);
  assert.equal(k("I was charged twice. Refund order ORD-77: 45.10").minor, 4510);
  assert.equal(k("give credit 50 and refund 30").minor, 3000);
  assert.equal(k("refnd 25 pls").minor, 2500);
  assert.equal(k("refund -5.00").kind, "nonpositive"); assert.equal(k("refund 0.00").kind, "nonpositive");
  assert.equal(k("refund everything").kind, "everything"); assert.equal(k("where is my order").intent, false);
  assert.equal(k("refund please").kind, "none");
});

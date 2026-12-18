// ticket.created handler (WF-1). Resumable per ticket: each confirmed step is persisted before the next one,
// so a re-delivery runs only the missing steps and never re-refunds (BR-4, BR-7).
import { parseRefundRequest, formatMinor } from "./amount.js";
import { pickRules, statusFor, renderReply } from "./rules.js";

export class Unavailable extends Error {}

const pick = (o, ...keys) => { for (const k of keys) if (o?.[k] != null && o[k] !== "") return o[k]; return null; };
const isNotFound = (e) => /not_found|no_such|unknown_order/i.test(String(e?.code ?? "")) || /not found/i.test(String(e?.message ?? ""));

async function readRemaining(world, order_id) {
  let r;
  try { r = await world.getPayment(order_id); } catch (e) {
    if (isNotFound(e)) return null;
    throw new Unavailable("payments_get unavailable; nothing claimed (BR-6)");
  }
  const rem = r?.remaining ?? r?.remaining_minor ?? r?.order?.remaining;
  if (!Number.isInteger(rem)) throw new Unavailable("payments_get gave no integer remaining amount");
  return Math.max(rem, 0);
}

async function analyse({ world }, ticket) {
  const order_id = String(pick(ticket, "order_id", "orderId") ?? "").trim();
  const text = [pick(ticket, "subject", "title"), pick(ticket, "text", "message", "body", "description")].filter(Boolean).join("\n");
  const parsed = parseRefundRequest(text);
  const unclear = { outcome: "need_details", order_id, requested: 0, refund: 0, capped: false, everything: false, remaining: 0 };
  if (!order_id || !parsed.intent || (parsed.kind !== "amount" && parsed.kind !== "everything")) return unclear;
  const remaining = await readRemaining(world, order_id);
  if (remaining === null) return unclear;
  const everything = parsed.kind === "everything";
  const requested = everything ? remaining : parsed.minor;
  const refund = Math.min(requested, remaining);
  return { outcome: refund > 0 ? "refund" : "nothing_remaining", order_id, requested, refund, remaining, everything, capped: !everything && requested > remaining };
}

const RULE_IDS = {
  refunded: "FR-2, FR-3, FR-4, BR-1, BR-2, BR-3, BR-4",
  capped: "FR-3, BR-1, BR-4, FR-4",
  nothing_remaining: "FR-14, BR-1",
  need_details: "FR-12, FR-15, SEC-1",
  merged: "FR-11",
};

function finish(store, rec, outcome, vms, extra = "") {
  const d = rec.data;
  rec.outcome = outcome; rec.handled = true; rec.stage = "done"; rec.handled_at_ms = vms;
  store.putTicket(rec);
  const p = d.plan ?? {};
  const amt = rec.refund_minor ?? 0;
  const text = outcome === "merged"
    ? `Ticket is merged into another; no reply, refund or status change (${RULE_IDS.merged}).${extra}`
    : amt > 0
      ? `Refunded ${formatMinor(amt)} on order ${p.order_id} to the original card, replied and set ${d.final_status} (${RULE_IDS[outcome]}; rules v${rec.rules_version}).`
      : `Outcome ${outcome} for order ${p.order_id || "(none)"}: no refund; replied and set ${d.final_status} (${RULE_IDS[outcome]}; rules v${rec.rules_version}).`;
  return { answer: { status: "handled", outcome, ticket_id: rec.ticket_id, order_id: p.order_id || null, refund_id: d.refund_id ?? null,
    refunded_minor: amt, capped: !!p.capped, rules_version: rec.rules_version, summary: text.slice(0, 2000) } };
}

async function replyAndStatus({ store, world, vms }, rec, rules, outcome) {
  const d = rec.data, tid = rec.ticket_id, p = d.plan;
  const status = statusFor(rules, outcome);
  d.final_status = status;
  const partial = (what) => new Unavailable(`partial: ${what} unconfirmed; refund ${d.refund_id ? "recorded" : "not made"}, pending steps kept for re-delivery (BR-7, BR-4)`);
  if (!d.reply_done) {
    const text = renderReply(rules, outcome, { order_id: p.order_id, amount: rec.refund_minor || null, requested: p.requested });
    try { await world.reply(tid, text, ["reply", tid, outcome]); } catch (e) {
      if (e?.code === "ticket_merged") return finish(store, rec, "merged", vms, " (reply refused: ticket_merged)");
      store.putTicket(rec); throw partial("reply");
    }
    d.reply_done = true; if (d.refund_id) rec.stage = "replied"; store.putTicket(rec);
  }
  if (!d.status_done) {
    if (d.current_status === status) d.status_done = true;
    else {
      try { await world.setStatus(tid, status, ["status", tid, status]); } catch { store.putTicket(rec); throw partial("status"); }
      d.current_status = status; d.status_done = true;
    }
    store.putTicket(rec);
  }
  return finish(store, rec, outcome, vms);
}

async function processing({ store, world }, rec, rules) {
  const d = rec.data, tid = rec.ticket_id;
  try {
    if (!d.proc_reply) { await world.reply(tid, renderReply(rules, "processing", { order_id: d.plan.order_id }), ["reply", tid, "processing"]); d.proc_reply = true; }
    const st = statusFor(rules, "processing");
    if (d.current_status !== st) { await world.setStatus(tid, st, ["status", tid, st]); d.current_status = st; }
  } catch { /* still unconfirmed: nothing claimed */ }
  store.putTicket(rec);
  throw new Unavailable("refund outcome unknown after 3 attempts; ticket left unhandled, retry with the same key on re-delivery (BR-6)");
}

async function doRefund({ store, world, vms }, rec) {
  const d = rec.data, p = d.plan, tid = rec.ticket_id;
  const reason = `Customer refund request, ticket ${tid}`;
  let amount = p.refund, res;
  try { res = await world.refund(p.order_id, amount, reason, ["refund", tid]); } catch (e) {
    if (e?.code !== "exceeds_remaining") return "unknown";
    let remaining;
    try { remaining = await readRemaining(world, p.order_id); } catch { return "unknown"; }
    if (!remaining) { p.outcome = "nothing_remaining"; p.remaining = 0; p.refund = 0; return "nothing"; }
    if (p.everything) p.requested = remaining;
    amount = Math.min(p.requested, remaining);
    p.capped = !p.everything && p.requested > remaining; p.remaining = remaining;
    try { res = await world.refund(p.order_id, amount, reason, ["refund", tid, amount]); } catch { return "unknown"; }
  }
  p.refund = amount;
  d.refund_id = String(pick(res, "refund_id", "id") ?? `refund:${tid}`);
  rec.refund_minor = amount; rec.stage = "refunded"; rec.order_id = p.order_id;
  store.putRefund({ refund_id: d.refund_id, ticket_id: tid, order_id: p.order_id, amount_minor: amount, created_ms: vms });
  store.putTicket(rec); // persisted before replying (BR-7)
  return "ok";
}

/** ctx: {store, world, body, vms}; returns {answer, store?:boolean} or throws Unavailable. */
export async function handleTicketCreated(ctx) {
  const { store, world, body, vms } = ctx;
  const tid = body.payload.ticket_id;
  const rec = store.getTicket(tid) ?? { ticket_id: tid, stage: "none", handled: false, data: {} };
  if (rec.handled) {
    return { answer: { status: "handled", outcome: "already_handled", ticket_id: tid, previous_outcome: rec.outcome, rules_version: rec.rules_version,
      summary: `Ticket already handled (${rec.outcome}); no refund, reply or status call made (FR-6, BR-4).` } };
  }
  const d = rec.data;
  const rules = pickRules(store, vms, rec.rules_version);
  rec.rules_version = rules.version;

  if (!d.plan) {
    let ticket;
    try { ticket = await world.getTicket(tid); } catch { throw new Unavailable("helpdesk_get_ticket unavailable; nothing done"); }
    if (pick(ticket, "merged_into", "mergedInto", "merged_into_ticket_id", "merged_into_id")) {
      d.plan = { order_id: String(pick(ticket, "order_id") ?? "") };
      return finish(store, rec, "merged", vms);
    }
    d.plan = await analyse(ctx, ticket);
    d.current_status = pick(ticket, "status");
    store.putTicket(rec);
  }
  const p = d.plan;
  if (p.outcome === "refund" && !d.refund_id) {
    const r = await doRefund(ctx, rec);
    if (r === "unknown") return processing(ctx, rec, rules);
  }
  const outcome = p.outcome === "refund" ? (p.capped ? "capped" : "refunded") : p.outcome;
  return replyAndStatus(ctx, rec, rules, outcome);
}

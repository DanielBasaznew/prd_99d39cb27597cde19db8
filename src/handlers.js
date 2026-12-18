// Non-ticket delivery kinds. Pure state recording: no tool calls, no chat, no customer message.
// Each handler returns {answer} or {rejected: reason}; the caller stores the answer in the same transaction.

const str = (v) => typeof v === "string" && v.trim() !== "";
const isoWeek = (ms) => {
  const d = new Date(ms);
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = Date.UTC(t.getUTCFullYear(), 0, 1);
  const week = Math.ceil(((t - yearStart) / 86400000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
};
const isoDate = (ms) => new Date(ms).toISOString().slice(0, 10);

export function parseVirtualNow(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") { const ms = Date.parse(v); if (!Number.isNaN(ms)) return ms; }
  return null;
}

const amountOf = (v) => (v === undefined || v === null ? null : Number.isInteger(v) && v >= 0 ? v : NaN);

export function handleSettled(store, { payload, virtualNow, vms }) {
  const { refund_id, order_id } = payload;
  const amount = amountOf(payload.amount);
  if (!str(refund_id) || !str(order_id) || Number.isNaN(amount)) return { rejected: "malformed refund.settled payload" };
  const fresh = store.recordSettlement({ refund_id, order_id, amount, virtual_now: String(virtualNow) }, vms);
  return { answer: {
    status: "handled", refund_id, order_id,
    summary: fresh
      ? `Settlement of refund ${refund_id} (order ${order_id}) recorded; no customer message or status change (FR-7, WF-2).`
      : `Settlement of refund ${refund_id} was already recorded; no-op (FR-7, WF-2).`,
  } };
}

export function handleApproval(store, { payload, virtualNow }) {
  const { approval_id, subject, decision, by } = payload;
  const amount = amountOf(payload.amount);
  if (!str(approval_id) || !["approved", "rejected"].includes(decision) || Number.isNaN(amount)) {
    return { rejected: "malformed approval.decided payload" };
  }
  const fresh = store.recordApproval({
    approval_id, subject: typeof subject === "string" ? subject : null, amount, decision,
    by: typeof by === "string" ? by : null, virtual_now: String(virtualNow),
  });
  return { answer: {
    status: "handled", approval_id,
    summary: fresh
      ? `Decision ${decision} for approval ${approval_id} recorded; no money action because no approvals are requested (FR-8, BR-2, WF-3).`
      : `Decision for approval ${approval_id} was already recorded; no-op (FR-8, WF-3).`,
  } };
}

export function derivePeriod(job, payload, vms) {
  for (const k of ["period", "week", "date"]) if (str(payload[k])) return payload[k].trim();
  return /week|packing/i.test(job) ? isoWeek(vms) : isoDate(vms);
}

export function handleSchedule(store, { kind, payload, virtualNow, vms }) {
  const job = kind.slice("schedule.".length);
  if (!/^[A-Za-z0-9_.-]+$/.test(job)) return { rejected: "malformed schedule job name" };
  if (payload.job !== undefined && payload.job !== job && str(payload.job)) { /* payload job is data; kind decides */ }
  const period = derivePeriod(job, payload, vms);
  const key = `${job}|${period}`;
  const stored = store.getJobRun(key);
  if (stored) return { answerJson: stored };
  const s = store.summarize(vms);
  const answer = {
    status: "handled", job, period, ...s,
    summary: `Job ${job} for ${period}: ${s.tickets_handled} tickets handled, ${s.refunded_minor} minor units refunded, ` +
      `by outcome ${JSON.stringify(s.by_outcome)}. Recorded once; nothing posted (FR-9, WF-4, C-3).`.slice(0, 2000),
  };
  const json = JSON.stringify(answer);
  store.putJobRun(key, job, period, json, String(virtualNow));
  return { answerJson: json };
}

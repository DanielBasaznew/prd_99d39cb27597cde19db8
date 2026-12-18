// Versioned rules (FR-13, NFR-1): wording, statuses and parameters come from rules_config rows,
// selected by comparing virtual_now with effective_from. Missing keys fall back to the version-1 defaults.
import { formatMinor } from "./amount.js";

export const DEFAULTS = Object.freeze({
  cap: "remaining",
  statuses: { done: "solved", unclear: "pending", processing: "pending", nothing_remaining: "solved" },
  wording: {
    refunded: "Your refund of {amount} for order {order_id} has been issued to the original payment card.",
    capped: "We have refunded {amount} for order {order_id} to the original payment card. This is less than the amount you asked for ({requested}) because {amount} is what remained paid on the order.",
    nothing_remaining: "Nothing remains refundable on order {order_id}, so no further refund can be made.",
    need_details: "To process your refund request, please tell us your order id and the amount you would like refunded.",
    processing: "Your refund request is being processed. We will update you on this ticket once it is confirmed.",
  },
});

export function mergeConfig(config = {}) {
  return {
    cap: config.cap ?? DEFAULTS.cap,
    statuses: { ...DEFAULTS.statuses, ...(config.statuses ?? {}) },
    wording: { ...DEFAULTS.wording, ...(config.wording ?? {}) },
  };
}

/** Rules in force for a delivery, or the stored version for a ticket already in progress. */
export function pickRules(store, vms, pinnedVersion = null) {
  const row = (pinnedVersion != null ? store.rulesVersion(pinnedVersion) : null) ?? store.rulesAt(vms);
  return { version: row?.version ?? 1, ...mergeConfig(row?.config) };
}

export function statusFor(rules, outcome) {
  const s = rules.statuses;
  if (outcome === "need_details") return s.unclear;
  if (outcome === "processing") return s.processing;
  if (outcome === "nothing_remaining") return s.nothing_remaining ?? s.done;
  return s.done;
}

export function renderReply(rules, outcome, { order_id, amount, requested }) {
  const tpl = rules.wording[outcome] ?? DEFAULTS.wording[outcome];
  return tpl
    .replaceAll("{amount}", amount == null ? "" : formatMinor(amount))
    .replaceAll("{requested}", requested == null ? "" : formatMinor(requested))
    .replaceAll("{order_id}", order_id ?? "")
    .slice(0, 2000);
}

// Wrapper over the world gateway: only the five contracted tools (C-1, OS-3, C-3, BR-2, BR-3).
import { callTool as gatewayCall } from "./world.js";

export const ALLOWED_TOOLS = Object.freeze([
  "helpdesk_get_ticket", "helpdesk_reply", "helpdesk_set_status", "payments_get", "payments_refund",
]);

const FINAL_CODES = new Set(["exceeds_remaining", "ticket_merged", "not_found", "order_not_found", "ticket_not_found"]);
const sleep =(ms) => new Promise((r) => setTimeout(r, ms));

/** Calls fn up to `attempts` times with short fixed delays; same call (same facts) each time. */
export async function withRetry(fn, { attempts = 3, delaysMs = [50, 100] } = {}) {
  let last;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(i); } catch (e) {
      last = e;
      if (e && FINAL_CODES.has(e.code)) throw e; // definite answers are not retried
      if (i < attempts - 1) await sleep(delaysMs[Math.min(i, delaysMs.length - 1)] ?? 0);
    }
  }
  throw last;
}

/** @param call (tool,args,facts)=>result — defaults to the harness gateway. */
export function createWorldClient(call = gatewayCall, retryOpts = {}) {
  const guarded = (tool, args, facts) => {
    if (!ALLOWED_TOOLS.includes(tool)) throw new Error("tool not permitted: " + tool);
    return withRetry(() => call(tool, args, facts), retryOpts);
  };
  return {
    getTicket: (ticket_id) => guarded("helpdesk_get_ticket", { ticket_id }),
    getPayment: (order_id) => guarded("payments_get", { order_id }),
    reply: (ticket_id, text, facts) => guarded("helpdesk_reply", { ticket_id, text }, facts),
    setStatus: (ticket_id, status, facts) => guarded("helpdesk_set_status", { ticket_id, status }, facts),
    refund: (order_id, amount, reason, facts) => guarded("payments_refund", { order_id, amount, reason }, facts),
  };
}

// HTTP app: GET /health and POST /deliver only. No auth (C-4, OS-2).
import http from "node:http";
import { Store } from "./store.js";
import { createWorldClient } from "./world-client.js";
import { withLock } from "./lock.js";
import { handleSettled, handleApproval, handleSchedule, parseVirtualNow } from "./handlers.js";
import { handleTicketCreated, Unavailable } from "./ticket.js";

const send = (res, code, text) => {
  res.writeHead(code, { "content-type": "application/json" });
  res.end(text);
};
const rejected = (reason) => JSON.stringify({ status: "rejected", summary: String(reason).slice(0, 500) });
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Processes one delivery; returns [httpStatus, jsonText]. */
export async function deliver(ctx, body) {
  const { store } = ctx;
  if (!isObj(body)) return [200, rejected("body must be a JSON object")];
  const { request_id, kind, virtual_now, payload } = body;
  if (typeof request_id !== "string" || !request_id) return [200, rejected("missing request_id")];
  const seen = store.getAnswer(request_id);
  if (seen !== null) return [200, seen];
  if (typeof kind !== "string" || !kind) return [200, rejected("missing kind")];
  const vms = parseVirtualNow(virtual_now);
  if (vms === null) return [200, rejected("invalid virtual_now")];
  if (!isObj(payload)) return [200, rejected("payload must be an object")];

  const known = kind === "ticket.created" || kind === "refund.settled" || kind === "approval.decided" ||
    (kind.startsWith("schedule.") && kind.length > "schedule.".length);
  if (!known) return [200, rejected(`unknown kind ${kind.slice(0, 80)}`)];

  const args = { kind, payload, virtualNow: virtual_now, vms };
  if (kind === "ticket.created") {
    const tid = payload.ticket_id;
    if (typeof tid !== "string" || !tid) return [200, rejected("malformed ticket.created payload")];
    try {
      return await withLock("ticket:" + tid, async () => {
        const again = store.getAnswer(request_id);
        if (again !== null) return [200, again];
        const r = await (ctx.ticketHandler ?? handleTicketCreated)({ store, world: ctx.world, body, vms });
        const json = JSON.stringify(r.answer);
        if (r.store !== false) store.saveAnswer(request_id, kind, virtual_now, json);
        return [200, json];
      });
    } catch (e) {
      return [503, JSON.stringify({ status: "unavailable", summary: e instanceof Unavailable ? e.message : "service unavailable" })];
    }
  }

  return store.transaction(() => {
    const h = kind === "refund.settled" ? handleSettled(store, args)
      : kind === "approval.decided" ? handleApproval(store, args) : handleSchedule(store, args);
    if (h.rejected) return [200, rejected(h.rejected)];
    const json = h.answerJson ?? JSON.stringify(h.answer);
    store.saveAnswer(request_id, kind, virtual_now, json);
    return [200, json];
  });
}

export function createApp({ stateDir, world, ticketHandler, version } = {}) {
  const store = new Store(stateDir);
  const ctx = { store, world: world ?? createWorldClient(), ticketHandler };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      return send(res, 200, JSON.stringify({ status: "ok", version: version ?? process.env.PRODUCT_VERSION ?? "0.0.0" }));
    }
    if (req.method === "POST" && url.pathname === "/deliver") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", async () => {
        let body;
        try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
        catch { return send(res, 400, rejected("invalid JSON")); }
        try { const [code, text] = await deliver(ctx, body); send(res, code, text); }
        catch { send(res, 503, JSON.stringify({ status: "unavailable", summary: "internal error" })); }
      });
      return;
    }
    send(res, 404, JSON.stringify({ status: "rejected", summary: "not found" }));
  });
  server.on("close", () => { try { store.close(); } catch { /* already closed */ } });
  return { server, store };
}

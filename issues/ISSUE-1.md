# #1 Service foundation: /deliver contract, durable store, idempotency, non-ticket kinds, world client and tests

- State: closed (by the commit with the trailer "Issue: #1" that changes this line)
- Order: check-order-1
- Run: 01a288a6-2b8e-72f7-bb1d-a9b6468873bf
- Remote: https://github.com/DanielBasaznew/prd_99d39cb27597cde19db8/issues/1
- Requirements: FR-1, FR-5, FR-7, FR-8, FR-9, FR-10, NFR-1, NFR-2, NFR-3, NFR-4, NFR-5, C-1, C-3, C-4, SEC-2, SEC-4, SEC-5, IS-2, IS-3, OS-2, OS-3, O-2
- Acceptance criteria: AC-3, AC-5, AC-6, AC-7, AC-8, AC-19, AC-22
- Opened: 2026-12-18T10:21:21.382Z

Build the HTTP server (bind 127.0.0.1, no auth/signature code) exposing POST /deliver accepting {request_id, kind, virtual_now, payload} and returning a JSON answer. Implement dispatch on kind: ticket.created (delegated to the ticket handler in the next issue), refund.settled, approval.decided, schedule.<job>; any other kind (or malformed payload for a known kind) returns {status: rejected} and changes nothing, including the request_id store.

Durable store (SQLite WAL or atomic JSON file) that survives restarts: answers (request_id -> first answer, returned byte-identical on replay with no tool calls, written in the same transaction as the state change), tickets, refunds, settlements, approvals, job_runs, rules_config (versioned with effective_from). Per-ticket lock.

Implement a world/tool client wrapper for helpdesk_get_ticket, helpdesk_reply, helpdesk_set_status, payments_get, payments_refund only, with a retry helper (same idempotency key, up to 3 attempts, short fixed delays). Never call credit, approval, chat, merge, search or factory tools; never post to chat.

refund.settled: record once per refund_id (with order_id, amount, virtual_now); repeats are no-ops; no customer message or status change; unknown refund_id still recorded and acked.
approval.decided: record once per approval_id; no money action.
schedule.<job>: derive period from payload (week/date/period) or from virtual_now (UTC date for daily, ISO week for weekly); key job+period; if seen return stored answer, else compute summary from stored state (tickets handled, refunded total in integer minor units, grouped by outcome, up to virtual_now), record, return it; post nothing, call no tool.
Use virtual_now as the only clock. Integer minor units only.

Tests with a fake world client: replayed request_id returns identical answer with zero tool calls, unknown kind rejected with no state change, settled/approval/schedule idempotency, no auth required, no credentials in answers, no factory-tool or chat calls.

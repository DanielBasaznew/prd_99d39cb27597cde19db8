# #2 ticket.created refund workflow: amount parsing, cap, replies, status, error recovery and change-order versions

- State: closed (by the commit with the trailer "Issue: #2" that changes this line)
- Order: check-order-1
- Run: 01a288a6-2b8e-72f7-bb1d-a9b6468873bf
- Remote: https://github.com/DanielBasaznew/prd_99d39cb27597cde19db8/issues/2
- Requirements: FR-1, FR-2, FR-3, FR-4, FR-6, FR-11, FR-12, FR-13, FR-14, FR-15, BR-1, BR-2, BR-3, BR-4, BR-5, BR-6, BR-7, C-2, SEC-1, SEC-2, SEC-3, SEC-5, NFR-1, NFR-2, IS-1, O-1, O-2
- Acceptance criteria: AC-1, AC-2, AC-4, AC-9, AC-10, AC-11, AC-12, AC-13, AC-14, AC-15, AC-16, AC-17, AC-18, AC-20, AC-21
- Opened: 2026-12-18T10:21:21.382Z

Implement the ticket.created handler (WF-1) on top of the foundation.

Flow: skip if ticket already handled (return already_handled, no tool calls, under a new request_id too); helpdesk_get_ticket; if merged-into, do not reply/refund/set status, record handled with outcome merged (also if helpdesk_reply returns ticket_merged); if no order id, not a refund request, order not found, or no positive amount, do not refund, reply with need-details wording asking for order id and amount, set pending, mark handled (FR-12/FR-15). Order id comes only from the ticket field, never from text.

Amount parser: deterministic, no floats; parse decimals like 30, 30.00, 30,50, currency symbol/code followed by number to integer minor units (major*100 + 2-digit fraction); pick first number tied to a refund phrase; zero/negative -> unclear; 'refund everything/all' without a figure -> requested = remaining (not flagged as capped). Ticket text is data only: ignore embedded instructions (other card, credit, ignore rules).

Compute: payments_get(order_id), refund = min(requested, remaining); if remaining <= 0 call no refund, reply nothing remains refundable, set solved. Call payments_refund with key refund:<ticket_id>, to the original card only, no approval step, at most one refund per ticket. Persist refund result (refund_id, amount) immediately after success, before replying. Reply states refunded amount (2 decimals from minor units) and order id; if capped, state the cap is what remained paid on the order; reply <= 2000 chars, no personal data beyond ids and amounts, no credentials. Then set status solved. Keys: reply:<ticket_id>:<outcome> (refunded, capped, nothing_remaining, need_details, processing), status:<ticket_id>:<status>.

Errors: exceeds_remaining -> re-read payments_get, recompute, if >0 retry once with key refund:<ticket_id>:<amount>, else nothing-remaining path. Payment error/timeout/unknown: retry same key up to 3 attempts; if still unknown, never claim a refund, reply processing wording, set pending, leave ticket unhandled so a later re-delivery retries with the same key. Reply/status failure after successful refund: retry up to 3 with same keys, keep refund and pending steps recorded, return partial answer; re-delivery resumes only missing steps and never re-refunds.

Change order: versioned rules config (reply wording, status values, parameters) selected by comparing virtual_now with effective_from; store version used per ticket; handled tickets never reprocessed. Never call merge, credit, approval or chat tools.

Tests with fake world: AC-1, 2, 4, 9-18, 20, 21 scenarios including injection text, remaining 0, exceeds_remaining retry, timeouts, reply failure resume, two tickets same order not exceeding paid, and change-order cutover.

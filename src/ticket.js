// ticket.created handler: implemented in the next issue. Until then the delivery is not accepted (HTTP 503),
// so nothing is claimed and nothing is stored.
export class Unavailable extends Error {}

/** ctx: {store, world, body, vms}; returns {answer, store?:boolean} or throws Unavailable. */
export async function handleTicketCreated() {
  throw new Unavailable("ticket handler not available");
}

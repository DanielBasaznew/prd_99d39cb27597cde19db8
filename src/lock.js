// Per-key async lock: serialises work on the same ticket (BR-4).
const tails = new Map();

export async function withLock(key, fn) {
  const prev = tails.get(key) ?? Promise.resolve();
  let release;
  const mine = new Promise((r) => { release = r; });
  const tail = prev.then(() => mine);
  tails.set(key, tail);
  await prev;
  try { return await fn(); } finally {
    release();
    if (tails.get(key) === tail) tails.delete(key);
  }
}

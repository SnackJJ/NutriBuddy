// Exclusive access to the single PGlite connection (D13 review fix).
//
// Why this exists: PGlite has one connection, and `SET ROLE` / `SET app.user_id`
// are *connection-level* state. `withRole(db, "authenticated", fn)` used to set
// the role, `await fn()`, then restore it — and every `await` inside `fn` was a
// point where another concurrent request could run `SET ROLE service_role` on
// the same connection. The first request's next query would then execute as
// `service_role`, silently bypassing RLS. The protocol serves `/api/chat`,
// `/api/today` and `/api/turns/:id/events` concurrently, so that is a real
// cross-tenant hole, not a theoretical one (docs/adr/0008 §"RLS 在本地是真实的").
//
// The fix is a mutex around every database operation plus an `AsyncLocalStorage`
// re-entrancy marker:
//
//   * `withRole` / `withSubject` hold the mutex for their *whole* callback, so a
//     role/identity section is atomic with respect to every other request;
//   * the PGlite instance's `query` / `exec` / `transaction` are wrapped, so a
//     "bare" `db.query` outside a role section queues instead of jumping into
//     someone else's section;
//   * once a task holds the mutex, nested calls (the stores call `db.query`
//     inside `withRole`, `withRole` calls `db.exec`, …) run directly — the
//     marker in async context makes the lock re-entrant without ever handing it
//     to a different async chain.
//
// This is deliberately all local-database code: no other layer may assume the
// connection is free between two awaits.
//
// Limitation, stated rather than hidden: AsyncLocalStorage is inherited by
// promises spawned from a section, so a `void db.query(...)` *not awaited* by
// the section would still run re-entrantly while the section is alive. Every
// current caller awaits its statements; code inside `withRole`/`withSubject`
// must keep doing so. The `active` flag only closes the after-release half of
// that (a detached continuation must not see a stale holder).

import { AsyncLocalStorage } from "node:async_hooks";
import type { PGlite } from "@electric-sql/pglite";

interface AccessHolder {
  /** Depth is 1 in this design; kept so nested instrumentation stays honest. */
  readonly depth: number;
  /**
   * Cleared when the section releases. A promise chain that outlives its section
   * (an un-awaited query inside `withRole`) keeps the AsyncLocalStorage store,
   * so this flag is what stops that orphan from running re-entrantly against a
   * role the section has already restored.
   */
  active: boolean;
}

const holder = new AsyncLocalStorage<AccessHolder>();

/** True when the current async chain already holds the connection. */
export function holdsExclusiveAccess(): boolean {
  return holder.getStore()?.active === true;
}

let tail: Promise<void> = Promise.resolve();

/**
 * Run `fn` while holding the one connection.
 *
 * Re-entrant: a call made from inside a held section runs immediately. A call
 * from another async chain waits until the holder releases. The queue is FIFO
 * by promise chaining, so a burst of requests is served in arrival order.
 */
export async function withExclusiveAccess<T>(
  fn: () => Promise<T> | T,
): Promise<T> {
  if (holdsExclusiveAccess()) return await fn();

  const previous = tail;
  let release!: () => void;
  tail = new Promise<void>((resolve) => {
    release = resolve;
  });

  await previous;
  const state: AccessHolder = { depth: 1, active: true };
  try {
    return await holder.run(state, async () => fn());
  } finally {
    // Invalidate before releasing: a detached continuation from this section
    // must queue, not inherit the section's role.
    state.active = false;
    release();
  }
}

const SERIALIZED = Symbol.for("nutribuddy.local-db.serialized");

type SerializedPGlite = PGlite & { readonly [SERIALIZED]?: true };

/**
 * Wrap a PGlite instance's statement methods with the mutex.
 *
 * Idempotent, and called once by `openLocalDatabase` before any runtime query.
 * The methods are replaced on the instance (shadowing the prototype) so every
 * holder of the same object — stores, ports, tests — goes through the queue
 * without changing their types.
 *
 * Code running *inside* `db.transaction(cb)` must use `cb`'s transaction object
 * (`tx.query`), not `db.query`: the transaction owns the connection. Existing
 * callers already do (the corpus import is the only transaction and uses `tx`).
 */
export function installSerializedAccess(db: PGlite): PGlite {
  const target = db as SerializedPGlite;
  if (target[SERIALIZED]) return db;

  const originalQuery = db.query.bind(db);
  const originalExec = db.exec.bind(db);
  const originalTransaction = db.transaction.bind(db);

  db.query = ((...args: Parameters<typeof db.query>) =>
    withExclusiveAccess(() => originalQuery(...args))) as typeof db.query;

  db.exec = ((...args: Parameters<typeof db.exec>) =>
    withExclusiveAccess(() => originalExec(...args))) as typeof db.exec;

  db.transaction = ((...args: Parameters<typeof db.transaction>) =>
    withExclusiveAccess(() =>
      originalTransaction(...args),
    )) as typeof db.transaction;

  Object.defineProperty(target, SERIALIZED, { value: true });
  return db;
}

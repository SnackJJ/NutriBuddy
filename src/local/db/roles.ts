// Role / identity switches for the local PGlite connection.
//
// PGlite has a single superuser connection. RLS only applies to a non-superuser,
// so every runtime query must run inside `SET ROLE authenticated`; a forgotten
// `withRole` is the "security theatre" failure mode docs/adr/0008 §"后果与已知
// 风险" calls out. `service_role` is the deliberate bypass (BYPASSRLS), used for
// the same writes Supabase's service client performs.
//
// Identity is a session GUC (`app.user_id`) that `auth.uid()` reads. The desktop
// build has one fixed user, so switching is only needed by tests and by any
// future "show me the other subject" diagnostic.
//
// Both `SET ROLE` and `app.user_id` are *connection-level* state on PGlite's
// single connection, so every section here holds the exclusive-access mutex for
// its whole callback (src/local/db/access.ts). Without that, an `await` inside a
// role section would let another request change the role under it — the D13
// review's RLS-bypass finding. Nested `withRole`/`withSubject` still work: the
// mutex is re-entrant through AsyncLocalStorage, and each section restores the
// exact previous role/identity.

import type { PGlite } from "@electric-sql/pglite";
import { withExclusiveAccess } from "./access";
import { assertUuid } from "./prelude";

/** Runtime roles the migrations and RLS policies expect. */
export type LocalRole = "authenticated" | "anon" | "service_role";

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

interface RoleState {
  readonly currentUser: string;
  readonly sessionUser: string;
}

async function readRoleState(db: PGlite): Promise<RoleState> {
  const result = await db.query<{
    current_user: string;
    session_user: string;
  }>("select current_user, session_user");
  const row = result.rows[0];
  if (!row) throw new Error("Could not read current_user / session_user");
  return { currentUser: row.current_user, sessionUser: row.session_user };
}

async function restoreRole(db: PGlite, state: RoleState): Promise<void> {
  if (state.currentUser === state.sessionUser) {
    await db.exec("reset role");
  } else {
    await db.exec(`set role ${quoteIdentifier(state.currentUser)}`);
  }
}

/**
 * Run `fn` while `current_user` is `role`, then restore the previous role.
 *
 * Restores the *previous* role rather than issuing `reset role`, so nesting
 * works: an outer `service_role` section is not silently promoted back to the
 * session superuser by an inner `authenticated` section.
 */
export async function withRole<T>(
  db: PGlite,
  role: LocalRole,
  fn: () => Promise<T> | T,
): Promise<T> {
  return withExclusiveAccess(async () => {
    const previous = await readRoleState(db);
    await db.exec(`set role ${quoteIdentifier(role)}`);
    try {
      return await fn();
    } finally {
      await restoreRole(db, previous);
    }
  });
}

/** Current `current_user` (e.g. `"authenticated"`, `"postgres"`). */
export async function currentRole(db: PGlite): Promise<string> {
  return withExclusiveAccess(async () => (await readRoleState(db)).currentUser);
}

/**
 * Run `fn` with `app.user_id` (what `auth.uid()` returns) set to `userId`,
 * restoring the previous subject afterwards.
 */
export async function withSubject<T>(
  db: PGlite,
  userId: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const subject = assertUuid(userId);
  return withExclusiveAccess(async () => {
    const previous = await readSubject(db);
    await db.query("select set_config('app.user_id', $1, false)", [subject]);
    try {
      return await fn();
    } finally {
      await db.query("select set_config('app.user_id', $1, false)", [
        previous ?? "",
      ]);
    }
  });
}

/** Current `app.user_id` as `auth.uid()` would resolve it (null if unset). */
export async function currentSubject(db: PGlite): Promise<string | null> {
  return withExclusiveAccess(() => readSubject(db));
}

async function readSubject(db: PGlite): Promise<string | null> {
  const result = await db.query<{ value: string | null }>(
    "select current_setting('app.user_id', true) as value",
  );
  return result.rows[0]?.value ?? null;
}

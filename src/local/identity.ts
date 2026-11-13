// Local identity for the desktop surface (RFC 0019 D9).
//
// The desktop is single-user and local-first (ADR 0008 §5): there is no Supabase
// Auth, no JWT and no session refresh. The whole product still runs through the
// same `turn()` seam and the same host routes as the cloud PWA, and those take a
// `VerifiedSession` (src/lib/auth.ts). This module supplies a session that is
// *deliberately* shaped like the cloud one, backed by the fixed local subject the
// PGlite prelude seeds (src/local/db/prelude.ts).
//
// The access token is not JWT-shaped on purpose: `assertSessionSubject` only
// checks `sub` for three-part JWT tokens and treats opaque tokens as already
// verified, which is exactly right here — there is no remote verifier to call and
// no other subject to confuse it with.
//
// No Electron import: the local data layer must also be usable from tests and
// (later) from a non-Electron host.
import type { VerifiedSession } from "../lib/auth";
import { assertSessionSubject } from "../lib/auth";
import { LOCAL_SUBJECT_ID } from "./db/prelude";

export { LOCAL_SUBJECT_ID };

/** Opaque, non-JWT session token for the single local subject. */
export const LOCAL_SESSION_TOKEN = "local-session";

/**
 * The one session every desktop request runs under.
 *
 * `assertSessionSubject` is called here so the non-JWT invariant is checked at
 * construction: if the token ever becomes JWT-shaped without the prelude's subject
 * matching it, this throws at startup instead of failing opaquely mid-turn.
 */
export function createLocalSession(): VerifiedSession {
  const session: VerifiedSession = Object.freeze({
    userId: LOCAL_SUBJECT_ID,
    accessToken: LOCAL_SESSION_TOKEN,
  });
  assertSessionSubject(session);
  return session;
}

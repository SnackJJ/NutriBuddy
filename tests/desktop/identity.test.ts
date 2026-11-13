// Local identity tests (RFC 0019 D9).
//
// The local session must be shape-compatible with the cloud `VerifiedSession`
// while its token stays opaque, so `assertSessionSubject` does not try to read a
// JWT `sub` that does not exist. It also has to reuse the prelude's fixed subject
// rather than defining a second copy.
import { describe, expect, it } from "vitest";

import { assertSessionSubject, isJwtShaped } from "../../src/lib/auth";
import { LOCAL_SUBJECT_ID as PRELUDE_SUBJECT_ID } from "../../src/local/db/prelude";
import {
  createLocalSession,
  LOCAL_SESSION_TOKEN,
  LOCAL_SUBJECT_ID,
} from "../../src/local/identity";

describe("local identity", () => {
  it("reuses the prelude's fixed subject instead of duplicating it", () => {
    expect(LOCAL_SUBJECT_ID).toBe(PRELUDE_SUBJECT_ID);
    expect(LOCAL_SUBJECT_ID).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  it("returns a VerifiedSession-shaped, frozen session", () => {
    const session = createLocalSession();
    expect(session.userId).toBe(LOCAL_SUBJECT_ID);
    expect(session.accessToken).toBe(LOCAL_SESSION_TOKEN);
    expect(Object.isFrozen(session)).toBe(true);
  });

  it("uses an opaque, non-JWT token so assertSessionSubject is a no-op", () => {
    const session = createLocalSession();
    expect(isJwtShaped(session.accessToken)).toBe(false);
    expect(() => assertSessionSubject(session)).not.toThrow();
  });

  it("is a stable value across calls (no rotation in a single-user local host)", () => {
    expect(createLocalSession()).toEqual(createLocalSession());
    expect(createLocalSession().userId).toBe(createLocalSession().userId);
  });
});

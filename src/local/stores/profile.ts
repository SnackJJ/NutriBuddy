// Local MemoryStore (ticket D6): versioned user profile on PGlite.
//
// The append-only merge logic is not reimplemented: `createMemoryStore` from
// `src/lib/memoryStore.ts` already owns "close the old row, append the new one",
// and the store contract (and its tests) live there. What this file supplies is
// the `ProfileGateway` — the three IO steps — with the local database's two
// different doors:
//
//   * reads run as `authenticated` with the bound subject, because RLS is what
//     decides whose current row is visible (and another subject reads as absent);
//   * writes run as `service_role`, because migration 0007 deliberately removed
//     the authenticated write policies: the validated profile API is the sole
//     write door (ADD §Memory). The gateway is bound to one subject and refuses a
//     different `userId`, so the service-role bypass cannot be pointed elsewhere.
//
// Constraint validation stays where the cloud path has it: `handleUpdateProfile`
// in `src/lib/profileApi.ts` runs `profileFormSchema` before calling the store,
// and this store implements the same `MemoryStore` port, so the route keeps it.

import type { PGlite } from "@electric-sql/pglite";
import {
  createMemoryStore,
  rowToProfile,
  type MemoryStore,
  type ProfileDbRow,
  type ProfileGateway,
  type ProfileRow,
} from "../../lib/memoryStore";
import { withRole, withSubject } from "../db/roles";
import { errorMessage } from "./errors";

export interface LocalProfileStoreOptions {
  readonly db: PGlite;
  /** Bound subject — the local equivalent of the verified session user. */
  readonly userId: string;
  /** Injectable clock (tests); defaults to ISO now, as in the cloud store. */
  readonly now?: () => string;
}

const SELECT_CURRENT = `
  select * from public.user_profile
   where user_id = $1 and valid_to is null
`;

const CLOSE_CURRENT = `
  update public.user_profile
     set valid_to = $2
   where user_id = $1 and valid_to is null
`;

const APPEND_VERSION = `
  insert into public.user_profile (
    user_id, allergies, medications, goal_type,
    protein_target_g, kcal_target, fat_target_g, carbs_target_g,
    height_cm, weight_kg, created_at, updated_at, valid_from, valid_to
  ) values (
    $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14
  )
  returning *
`;

/**
 * The three-step `ProfileGateway` over PGlite, bound to one subject.
 *
 * Exported for tests that want to assert the versioning rows directly; most
 * callers should use `createLocalMemoryStore` instead.
 */
export function createLocalProfileGateway(
  db: PGlite,
  boundUserId: string,
): ProfileGateway {
  function assertBound(userId: string): void {
    if (userId !== boundUserId) {
      throw new Error(
        `profile gateway is bound to ${boundUserId}; refusing write for ${userId}`,
      );
    }
  }

  return {
    async current(userId) {
      try {
        const result = await withSubject(db, boundUserId, () =>
          withRole(db, "authenticated", () =>
            db.query<ProfileDbRow>(SELECT_CURRENT, [userId]),
          ),
        );
        const row = result.rows[0];
        return row ? rowToProfile(row) : null;
      } catch (error) {
        throw new Error(`Failed to read profile: ${errorMessage(error)}`);
      }
    },

    async close(userId, validTo) {
      assertBound(userId);
      try {
        await withRole(db, "service_role", () =>
          db.query(CLOSE_CURRENT, [userId, validTo]),
        );
      } catch (error) {
        throw new Error(
          `Failed to close profile version: ${errorMessage(error)}`,
        );
      }
    },

    async append(row: ProfileRow) {
      assertBound(row.userId);
      try {
        const result = await withRole(db, "service_role", () =>
          db.query<ProfileDbRow>(APPEND_VERSION, [
            row.userId,
            [...row.allergies],
            [...row.medications],
            row.goalType,
            row.proteinTargetG,
            row.kcalTarget,
            row.fatTargetG,
            row.carbsTargetG,
            row.heightCm,
            row.weightKg,
            row.createdAt,
            row.updatedAt,
            row.validFrom,
            row.validTo,
          ]),
        );
        return rowToProfile(result.rows[0]);
      } catch (error) {
        throw new Error(
          `Failed to append profile version: ${errorMessage(error)}`,
        );
      }
    },
  };
}

/**
 * The `MemoryStore` port over the local database.
 *
 * Implements the same interface `handleGetProfile` / `handleUpdateProfile`
 * consume, so the desktop host can reuse the cloud route logic unchanged.
 */
export function createLocalMemoryStore(
  options: LocalProfileStoreOptions,
): MemoryStore {
  return createMemoryStore({
    gateway: createLocalProfileGateway(options.db, options.userId),
    now: options.now,
  });
}

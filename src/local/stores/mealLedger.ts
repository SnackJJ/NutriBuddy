// Local MealLogStore (ticket D6): the append-only meal ledger on PGlite.
//
// Mirrors `src/lib/mealLogStore.ts` — one insert per committed proposal, row
// mapped to the `MealLogEntry` port shape — and the `listUserMealRecords`
// convenience read, which feeds the per-request query runner before the SQL
// executor takes over.

import type { PGlite } from "@electric-sql/pglite";
import type {
  MealLogEntry,
  MealLogInsert,
  MealLogStore,
} from "../../harness/logMeal";
import type { MealRecord } from "../../catalog/queryCatalog";
import { withRole, withSubject } from "../db/roles";
import { errorMessage, numeric } from "./errors";

interface MealLogDbRow {
  readonly id: unknown;
  readonly user_id: string;
  readonly food_name: string;
  readonly portion_g: unknown;
  readonly meal_type: string;
  readonly logged_at: string;
  readonly kcal: unknown;
  readonly protein_g: unknown;
  readonly fat_g: unknown;
  readonly carbs_g: unknown;
  readonly proposal_id: string;
  readonly food_id: string | null;
  readonly match_type: string | null;
  readonly allergen_tags: readonly string[] | null;
}

export interface LocalMealStoreOptions {
  readonly db: PGlite;
  /** Bound subject — the local equivalent of the session-scoped client. */
  readonly userId: string;
}

function rowToEntry(row: MealLogDbRow): MealLogEntry {
  return {
    id: Number(row.id),
    userId: row.user_id,
    foodName: row.food_name,
    portionG: numeric(row.portion_g) ?? 0,
    mealType: row.meal_type,
    loggedAt: row.logged_at,
    kcal: numeric(row.kcal) ?? 0,
    proteinG: numeric(row.protein_g) ?? 0,
    fatG: numeric(row.fat_g) ?? 0,
    carbsG: numeric(row.carbs_g) ?? 0,
    proposalId: row.proposal_id,
    foodId: row.food_id ?? undefined,
    matchType: row.match_type ?? undefined,
    allergenTags: row.allergen_tags ?? undefined,
  };
}

const INSERT_SQL = `
  insert into public.meal_logs (
    user_id, food_name, portion_g, meal_type,
    kcal, protein_g, fat_g, carbs_g,
    proposal_id, food_id, match_type, allergen_tags
  ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
  returning *
`;

export function createLocalMealLogStore(
  options: LocalMealStoreOptions,
): MealLogStore {
  const { db } = options;
  const boundUserId = options.userId;

  return {
    async insert(params: MealLogInsert): Promise<MealLogEntry> {
      try {
        const result = await withSubject(db, boundUserId, () =>
          withRole(db, "authenticated", () =>
            db.query<MealLogDbRow>(INSERT_SQL, [
              params.userId,
              params.foodName,
              params.portionG,
              params.mealType,
              params.kcal,
              params.proteinG,
              params.fatG,
              params.carbsG,
              params.proposalId,
              params.foodId,
              params.matchType,
              [...params.allergenTags],
            ]),
          ),
        );
        return rowToEntry(result.rows[0]);
      } catch (error) {
        throw new Error(`Failed to insert meal log: ${errorMessage(error)}`);
      }
    },
  };
}

/**
 * A user's meal ledger rows as query-runner MealRecords (the local counterpart
 * of `listUserMealRecords` in src/lib/mealLogStore.ts).
 */
export async function listLocalMealRecords(
  db: PGlite,
  userId: string,
): Promise<MealRecord[]> {
  try {
    const result = await withSubject(db, userId, () =>
      withRole(db, "authenticated", () =>
        db.query<MealLogDbRow>(
          "select * from public.meal_logs where user_id = $1 order by logged_at asc, id asc",
          [userId],
        ),
      ),
    );
    return result.rows.map((row) => ({
      userId: row.user_id,
      foodName: row.food_name,
      portionG: numeric(row.portion_g) ?? 0,
      mealType: row.meal_type,
      loggedAt: row.logged_at,
      kcal: numeric(row.kcal) ?? 0,
      proteinG: numeric(row.protein_g) ?? 0,
      fatG: numeric(row.fat_g) ?? 0,
      carbsG: numeric(row.carbs_g) ?? 0,
    }));
  } catch (error) {
    throw new Error(`Failed to list meal logs: ${errorMessage(error)}`);
  }
}

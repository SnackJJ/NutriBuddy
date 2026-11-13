import type { PGlite } from "@electric-sql/pglite";
import { normalizeAlias, type PortionLookup } from "@/agent/orchestration/portionLookup";
import { withRole, withSubject } from "../db/roles";

export function createLocalPortionLookup(db: PGlite, userId: string): PortionLookup {
  return {
    async lookup(alias, foodRef) {
      const key = normalizeAlias(alias);
      if (key.length === 0) return null;
      const result = await withSubject(db, userId, () =>
        withRole(db, "authenticated", () =>
          db.query<{ alias: string; food_ref: string; grams: number }>(
            `select alias, food_ref, grams::float8 as grams
               from public.portion_aliases
              where alias = $1
                and ($2::text is null or food_ref = $2)
              order by confirmations desc
              limit 1`,
            [key, foodRef ?? null],
          ),
        ),
      );
      const row = result.rows[0];
      if (!row) return null;
      return { alias: row.alias, foodRef: row.food_ref, grams: Number(row.grams) };
    },
  };
}

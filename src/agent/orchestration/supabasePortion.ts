import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeAlias, type PortionLookup } from "./portionLookup";

export function createSupabasePortionLookup(client: SupabaseClient): PortionLookup {
  return {
    async lookup(alias, foodRef) {
      const key = normalizeAlias(alias);
      if (key.length === 0) return null;
      let query = client
        .from("portion_aliases")
        .select("alias, food_ref, grams, confirmations")
        .eq("alias", key);
      if (foodRef) query = query.eq("food_ref", foodRef);
      const { data, error } = await query.order("confirmations", { ascending: false }).limit(1);
      if (error) throw new Error(`portion lookup failed: ${error.message}`);
      const row = data?.[0] as { alias: string; food_ref: string; grams: number } | undefined;
      if (!row) return null;
      return { alias: row.alias, foodRef: row.food_ref, grams: Number(row.grams) };
    },
  };
}

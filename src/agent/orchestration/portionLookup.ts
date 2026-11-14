// Portion dictionary read by meal_logger (RFC 0020 M4). Writes stay in the
// meal-commit function. This port only looks a word up.

export interface PortionHit {
  readonly alias: string;
  readonly foodRef: string;
  readonly grams: number;
}

export interface PortionLookup {
  lookup(alias: string, foodRef?: string): Promise<PortionHit | null>;
}

export function normalizeAlias(alias: string): string {
  return alias.trim().toLowerCase();
}

export interface CatalogPortionFood {
  readonly id: string;
  readonly canonicalName: string;
  readonly aliases: readonly string[];
  readonly portionAliases: Readonly<Record<string, number>>;
}

/** Gram weight of one catalog portion. Null when the food or the alias is missing, or the name matches more than one food. */
export function catalogPortionGrams(
  foods: readonly CatalogPortionFood[],
  foodRef: string,
  alias: string,
): number | null {
  const foodKey = normalizeAlias(foodRef);
  const aliasKey = normalizeAlias(alias);
  if (foodKey.length === 0 || aliasKey.length === 0) return null;
  const matches = foods.filter(
    (food) =>
      food.id === foodRef ||
      normalizeAlias(food.canonicalName) === foodKey ||
      food.aliases.some((name) => normalizeAlias(name) === foodKey),
  );
  if (matches.length !== 1) return null;
  const grams = matches[0]?.portionAliases[aliasKey];
  return typeof grams === "number" && grams > 0 ? grams : null;
}

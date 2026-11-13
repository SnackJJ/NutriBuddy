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

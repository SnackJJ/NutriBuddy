// Register numbers that a tool actually returned. The source string is the tool
// name plus a short argument summary, so a later audit can see where the figure
// came from without replaying the call.

import type { Observation } from "@/catalog/queryCatalog";
import type { HandlerOutcome } from "@/harness/toolOutcome";
import { formatFactLine } from "./factText";
import type { Fact, FactLedger } from "./ledger";

export interface FactScope {
  readonly agent: string;
  readonly spanId: string;
}

const KEY_UNITS: Readonly<Record<string, { readonly unit: string; readonly column?: string }>> = {
  kcal: { unit: "kcal", column: "kcal" },
  total_kcal: { unit: "kcal", column: "kcal" },
  target_kcal: { unit: "kcal", column: "kcal" },
  consumed_kcal: { unit: "kcal", column: "kcal" },
  pending_kcal: { unit: "kcal", column: "kcal" },
  remaining_kcal: { unit: "kcal", column: "kcal" },
  grams: { unit: "g", column: "portion_g" },
  portion_g: { unit: "g", column: "portion_g" },
  portiong: { unit: "g", column: "portion_g" },
  protein_g: { unit: "g", column: "protein_g" },
  proteing: { unit: "g", column: "protein_g" },
  fat_g: { unit: "g", column: "fat_g" },
  fatg: { unit: "g", column: "fat_g" },
  carbs_g: { unit: "g", column: "carbs_g" },
  carbg: { unit: "g", column: "carbs_g" },
  carb_g: { unit: "g", column: "carbs_g" },
};

export function summarizeArgs(args: Readonly<Record<string, unknown>>): string {
  const parts = Object.entries(args)
    .filter(([, value]) => ["string", "number", "boolean"].includes(typeof value))
    .slice(0, 6)
    .map(([key, value]) => `${key}=${String(value)}`);
  return parts.join(",");
}

export function registerObservationFacts(
  ledger: FactLedger,
  observation: Observation,
  scope: FactScope & { readonly source: string },
): readonly Fact[] {
  const registered: Fact[] = [];
  const numeric = observation.columns.filter((column) => column.type === "number");
  for (const row of observation.rows) {
    for (const column of numeric) {
      const value = row[column.name];
      if (typeof value !== "number" || !Number.isFinite(value)) continue;
      registered.push(
        ledger.register({
          value,
          unit: column.unit ?? "",
          column: column.name,
          source: `${scope.source} ${observation.templateId}.${column.name}`,
          agent: scope.agent,
          spanId: scope.spanId,
        }),
      );
    }
  }
  return registered;
}

function registerValue(
  ledger: FactLedger,
  value: number,
  unit: string,
  column: string | undefined,
  source: string,
  scope: FactScope,
  registered: Fact[],
): void {
  if (!Number.isFinite(value) || unit.length === 0) return;
  registered.push(ledger.register({ value, unit, column, source, agent: scope.agent, spanId: scope.spanId }));
}

function walk(
  ledger: FactLedger,
  value: unknown,
  source: string,
  scope: FactScope,
  registered: Fact[],
): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(ledger, item, source, scope, registered);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  const record = value as Record<string, unknown>;
  if (typeof record.value === "number" && typeof record.unit === "string") {
    registerValue(ledger, record.value, record.unit, undefined, source, scope, registered);
  }
  for (const [key, child] of Object.entries(record)) {
    const mapped = KEY_UNITS[key.toLowerCase()];
    if (mapped && typeof child === "number") {
      registerValue(ledger, child, mapped.unit, mapped.column, `${source} ${key}`, scope, registered);
      continue;
    }
    if (child && typeof child === "object") walk(ledger, child, source, scope, registered);
  }
}

export function registerToolFacts(
  ledger: FactLedger,
  tool: string,
  args: Readonly<Record<string, unknown>>,
  payload: unknown,
  scope: FactScope,
): readonly Fact[] {
  const registered: Fact[] = [];
  const source = `${tool}(${summarizeArgs(args)})`;
  if (
    typeof payload === "object" &&
    payload !== null &&
    "observation" in payload &&
    payload.observation &&
    typeof payload.observation === "object" &&
    "columns" in payload.observation
  ) {
    registered.push(
      ...registerObservationFacts(ledger, payload.observation as Observation, { ...scope, source }),
    );
  }
  walk(ledger, payload, source, scope, registered);
  return registered;
}

/** Attach fact ids to a handler payload so the model can cite them. */
export function withFactIds(outcome: string | HandlerOutcome, facts: readonly Fact[]): string | HandlerOutcome {
  if (facts.length === 0) return outcome;
  const listed = facts.map((fact) => ({
    factId: fact.factId,
    value: fact.value,
    unit: fact.unit,
  }));
  const factLines = facts.map(formatFactLine);
  if (typeof outcome === "string") {
    return `${outcome}\nfacts:${JSON.stringify(listed)}\n${factLines.join("\n")}`;
  }
  if (outcome.kind === "ok" && outcome.data && typeof outcome.data === "object" && !Array.isArray(outcome.data)) {
    return { ...outcome, data: { ...outcome.data, facts: listed, factLines } };
  }
  if (outcome.kind === "ok") {
    return { ...outcome, data: { value: outcome.data, facts: listed, factLines } };
  }
  return outcome;
}

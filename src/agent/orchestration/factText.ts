// The model cites a fact id. The turn renders the digits from the ledger.
// {{fact:f12}} prints the value and unit. {{fact:f12|0}} sets fraction digits.

import type { Fact } from "./ledger";

const PLACEHOLDER_RE = /\{\{fact:(f\d+)(?:\|(\d+))?\}\}/g;

export interface FactRenderMapping {
  readonly placeholder: string;
  readonly factId: string;
  readonly text: string;
}

export interface FactRenderSpan {
  readonly start: number;
  readonly end: number;
}

export interface FactRenderResult {
  readonly prose: string;
  readonly mappings: readonly FactRenderMapping[];
  readonly unknown: readonly string[];
  readonly spans: readonly FactRenderSpan[];
}

export function formatFactNumber(value: number, digits?: number): string {
  if (!Number.isFinite(value)) return "";
  if (digits !== undefined) return value.toFixed(Math.min(8, digits));
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(6)));
}

function factLabel(fact: Fact): string {
  const food = /food_name=([^,)]+)/.exec(fact.source)?.[1];
  if (food && food.trim().length > 0) return food.trim();
  if (fact.source.startsWith("citation:")) return fact.source.slice("citation:".length);
  const tool = fact.source.split("(")[0]?.trim() ?? "";
  const label = tool.length > 0 ? tool : fact.source;
  return label.slice(0, 80);
}

/** One ledger row, as the model is shown it. */
export function formatFactLine(fact: Fact): string {
  const unit = fact.unit.length > 0 ? ` ${fact.unit}` : "";
  return `[${fact.factId}] ${formatFactNumber(fact.value)}${unit} (${fact.agent}: ${factLabel(fact)})`;
}

function factMeaning(fact: Fact): string {
  const food = /food_name=([^,)]+)/.exec(fact.source)?.[1]?.trim();
  if (food && food.length > 0) {
    return fact.column && fact.column.length > 0 ? `${food} ${fact.column}` : food;
  }
  if (fact.source.startsWith("citation:")) return fact.source.slice("citation:".length);
  const tail = fact.source.trim().split(/\s+/).pop() ?? "";
  if (tail.length > 0 && !tail.includes("(") && tail !== fact.source.trim()) return tail;
  if (fact.column && fact.column.length > 0) return fact.column;
  return factLabel(fact);
}

/** Compose and rewrite lists: `[f7] 500 kcal — remaining_kcal`. */
export function formatFactChoice(fact: Fact): string {
  const unit = fact.unit.length > 0 ? ` ${fact.unit}` : "";
  return `[${fact.factId}] ${formatFactNumber(fact.value)}${unit} — ${factMeaning(fact)}`;
}

/** The submit instruction and the fact list, with nothing between them. */
export function composeFactInstructions(facts: readonly Fact[]): string {
  const lines = facts.map(formatFactChoice).join("\n") || "(none)";
  return `Call submit_answer. Write every quantity as {{fact:id}} from this list. Do not type the digits.\nAvailable facts:\n${lines}`;
}

const BLOCKED_VALUE = /\(value (-?\d+(?:\.\d+)?)(?: ([^)]+))?\)/;

function sameValue(left: number, right: number): boolean {
  const scale = Math.max(1, Math.abs(left), Math.abs(right));
  return Math.abs(left - right) <= 1e-6 * scale;
}

function blockedLabel(value: number, unit: string): string {
  const number = formatFactNumber(value);
  return unit.length > 0 ? `${number} ${unit}` : number;
}

/**
 * One line per blocked number. An exact value and unit names the placeholder.
 * A same-unit neighbor is named, and the digits still have to go. No neighbor
 * means the number has to be deleted or declined.
 */
export function numericRewriteHints(reasons: readonly string[], facts: readonly Fact[]): string {
  const lines: string[] = [];
  for (const reason of reasons) {
    const match = BLOCKED_VALUE.exec(reason);
    if (!match) continue;
    const value = Number(match[1]);
    const unit = match[2] ?? "";
    if (!Number.isFinite(value)) continue;
    const label = blockedLabel(value, unit);
    const sameUnit = facts.filter((fact) => fact.unit.toLowerCase() === unit.toLowerCase());
    if (sameUnit.length === 0) {
      lines.push(`${label}: 删掉这个数字或说明无法给出。`);
      continue;
    }
    const exact = sameUnit.filter((fact) => sameValue(fact.value, value));
    if (exact.length > 0) {
      lines.push(`${label}: 用 ${exact.map((fact) => `{{fact:${fact.factId}}}`).join(" 或 ")}`);
      continue;
    }
    const closest = sameUnit.reduce((best, fact) =>
      Math.abs(fact.value - value) < Math.abs(best.value - value) ? fact : best,
    );
    lines.push(`${label}: 最接近 ${formatFactChoice(closest)}。删掉这个数字或说明无法给出。`);
  }
  return lines.join("\n");
}

export function renderFactPlaceholders(prose: string, facts: readonly Fact[]): FactRenderResult {
  const byId = new Map(facts.map((fact) => [fact.factId, fact]));
  const mappings: FactRenderMapping[] = [];
  const unknown: string[] = [];
  const spans: FactRenderSpan[] = [];
  let out = "";
  let cursor = 0;
  const re = new RegExp(PLACEHOLDER_RE.source, "g");
  let match: RegExpExecArray | null;
  while ((match = re.exec(prose)) !== null) {
    const placeholder = match[0];
    const factId = match[1] ?? "";
    out += prose.slice(cursor, match.index);
    const fact = byId.get(factId);
    if (!fact) {
      if (!unknown.includes(factId)) unknown.push(factId);
      out += placeholder;
    } else {
      const digits = match[2] === undefined ? undefined : Number(match[2]);
      const text = `${formatFactNumber(fact.value, digits)}${fact.unit.length > 0 ? ` ${fact.unit}` : ""}`;
      const start = out.length;
      out += text;
      spans.push({ start, end: out.length });
      mappings.push({ placeholder, factId, text });
    }
    cursor = match.index + placeholder.length;
  }
  out += prose.slice(cursor);
  return { prose: out, mappings, unknown, spans };
}

/** Hide rendered fact text so the numeric gate only sees digits the model typed. */
export function blankRenderedSpans(prose: string, spans: readonly FactRenderSpan[]): string {
  if (spans.length === 0) return prose;
  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += prose.slice(cursor, span.start);
    out += " ".repeat(Math.max(0, span.end - span.start));
    cursor = span.end;
  }
  return out + prose.slice(cursor);
}

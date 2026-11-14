// Numbers in an evidence claim are legal only when the cited section text
// states the same value and unit. The match is exact after the numeric gate's
// unit folding (IU and iu, micrograms and mcg). A miss rejects the artifact
// before any of those figures are written to the ledger.

import { extractNumbersFromProse } from "@/harness/numericProvenanceGate";
import type { FactLedger } from "./ledger";
import type { FactScope } from "./facts";

export interface CitationClaim {
  text: string;
  factIds: string[];
}

export interface CitationPointer {
  readonly sectionId: string;
}

export function groundClaimNumbers(
  claims: readonly CitationClaim[],
  citations: readonly CitationPointer[],
  sectionText: ReadonlyMap<string, string>,
  ledger: FactLedger,
  scope: FactScope,
): string | null {
  const cited = citations.map((citation) => ({
    sectionId: citation.sectionId,
    numbers: extractNumbersFromProse(sectionText.get(citation.sectionId) ?? ""),
  }));
  const pending: { claim: CitationClaim; value: number; unit: string; sectionId: string; raw: string }[] = [];

  for (const claim of claims) {
    for (const found of extractNumbersFromProse(claim.text)) {
      if (!found.unit) continue;
      const hit = cited.find((section) =>
        section.numbers.some((number) => number.unit === found.unit && number.value === found.value),
      );
      if (!hit) {
        const stated = [...new Set(cited.flatMap((section) => section.numbers.map((number) => number.raw)))].slice(0, 8);
        const hint = stated.length > 0 ? `cited sections state ${stated.join(", ")}` : "cited sections state no number with a unit";
        return `claim number ${found.raw} is not in a cited section; ${hint}`;
      }
      pending.push({
        claim,
        value: found.value,
        unit: found.unit,
        sectionId: hit.sectionId,
        raw: found.raw,
      });
    }
  }

  for (const item of pending) {
    const fact = ledger.register({
      value: item.value,
      unit: item.unit,
      source: `citation:${item.sectionId}`,
      agent: scope.agent,
      spanId: scope.spanId,
    });
    item.claim.factIds.push(fact.factId);
  }
  return null;
}

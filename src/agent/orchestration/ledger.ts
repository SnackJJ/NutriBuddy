// Fact ledger (RFC 0020 M4). One turn, shared by the orchestrator and every
// subagent. A number in an answer is grounded only when it matches a row here.

export interface Fact {
  readonly factId: string;
  readonly value: number;
  readonly unit: string;
  /** Observation column, when the fact came from one. Portion columns stay marked. */
  readonly column?: string;
  readonly source: string;
  readonly agent: string;
  readonly spanId: string;
}

export interface FactDraft {
  readonly value: number;
  readonly unit: string;
  readonly column?: string;
  readonly source: string;
  readonly agent: string;
  readonly spanId: string;
}

export interface FactLedger {
  register(draft: FactDraft): Fact;
  get(factId: string): Fact | undefined;
  all(): readonly Fact[];
  /** Remove facts a blocked attempt must not leave behind for the next one. */
  drop(factIds: readonly string[]): void;
}

export function createFactLedger(): FactLedger {
  const facts: Fact[] = [];
  let nextId = 1;
  return {
    register(draft) {
      const fact: Fact = { ...draft, factId: `f${nextId}` };
      nextId += 1;
      facts.push(fact);
      return fact;
    },
    get(factId) {
      return facts.find((fact) => fact.factId === factId);
    },
    all() {
      return facts;
    },
    drop(factIds) {
      const gone = new Set(factIds);
      for (let index = facts.length - 1; index >= 0; index -= 1) {
        if (gone.has(facts[index]!.factId)) facts.splice(index, 1);
      }
    },
  };
}

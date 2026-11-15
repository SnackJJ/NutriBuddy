// Verdict for scripts/smoke-orchestration.mts. A compound turn that looks
// finished can still have every delegate failed; the script has to say so.

import type { AnyTurnEvent } from "@/harness/turn";

export interface DelegateStatus {
  readonly name: string;
  readonly status: string;
  readonly reason: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function delegateStatuses(events: readonly AnyTurnEvent[]): DelegateStatus[] {
  const found: DelegateStatus[] = [];
  for (const event of events) {
    if (event.type !== "step" || event.agentEvent.type !== "observe") continue;
    if (event.agent && event.agent !== "orchestrator") continue;
    const outcome = event.agentEvent.toolOutcome;
    const name = event.agentEvent.toolResult?.name ?? (outcome && "name" in outcome ? outcome.name : undefined);
    if (!name || !name.startsWith("delegate_")) continue;
    const data = outcome && outcome.kind === "ok" ? outcome.data : undefined;
    const record = isRecord(data) ? data : {};
    found.push({
      name,
      status: typeof record.status === "string" ? record.status : "unknown",
      reason: typeof record.reason === "string" ? record.reason : "",
    });
  }
  return found;
}

/** Output-gate misses, tagged with the compose attempt that produced them. */
export function composeGateNotes(events: readonly AnyTurnEvent[]): string[] {
  const notes: string[] = [];
  let attempt = -1;
  for (const event of events) {
    if (event.type === "context_assembled" && (!event.agent || event.agent === "orchestrator")) {
      attempt += 1;
      continue;
    }
    if (event.type !== "gate_verdict" || event.checkpoint !== "output" || event.verdict === "pass") continue;
    notes.push(`compose attempt ${Math.max(0, attempt)} ${event.checkName}: ${event.evidence}`);
  }
  return notes;
}

function rejectionText(outcome: { readonly kind: string; readonly message?: string; readonly cause?: string }): string | null {
  if (outcome.kind === "ok") return null;
  if (outcome.kind === "infra_error") return outcome.cause ?? "infra_error";
  return outcome.message ?? outcome.kind;
}

/**
 * One line per evidence_researcher model step. `next` is why another call
 * followed: the rejection text, or the tool the next call chose.
 */
export function evidenceResearcherNotes(events: readonly AnyTurnEvent[]): string[] {
  const byStep = new Map<number, { tool: string; rejection: string | null }>();
  for (const event of events) {
    if (event.type !== "step" || event.agent !== "evidence_researcher") continue;
    const inner = event.agentEvent;
    const row = byStep.get(inner.step) ?? { tool: "", rejection: null };
    if (inner.type === "act" && inner.toolCall) row.tool = inner.toolCall.name;
    if (inner.type === "observe" && inner.toolOutcome) {
      const rejected = rejectionText(inner.toolOutcome);
      if (rejected) row.rejection = rejected;
    }
    byStep.set(inner.step, row);
  }
  const calls = [...byStep.entries()].sort((left, right) => left[0] - right[0]).map(([, row]) => row);
  return calls.map((call, index) => {
    const next = calls[index + 1];
    const why = !next ? "(none)" : call.rejection ? call.rejection : next.tool;
    return `evidence call ${index + 1} tool=${call.tool || "(none)"} next=${why}`;
  });
}

/** Empty when the smoke may exit 0. Each string is one reason to exit 1. */
export function orchestrationSmokeProblems(events: readonly AnyTurnEvent[]): string[] {
  const problems: string[] = [];
  const terminals = events.filter((event) => event.type === "turn_end");
  if (terminals.length !== 1) problems.push(`expected exactly one terminal, found ${terminals.length}`);
  for (const delegate of delegateStatuses(events)) {
    if (delegate.status !== "ok") {
      problems.push(`${delegate.name} ${delegate.status}: ${delegate.reason}`);
    }
  }
  const terminal = terminals.length === 1 ? terminals[0] : undefined;
  const proposal = terminal && terminal.type === "turn_end" ? terminal.result.proposal : undefined;
  if (!proposal) problems.push("no meal was logged");
  return problems;
}

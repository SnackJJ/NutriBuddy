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

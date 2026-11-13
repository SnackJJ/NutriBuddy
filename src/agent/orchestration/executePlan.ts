// Runs a validated plan. No orchestrator model call. One layer is every
// delegate whose dependsOn agents have already finished, and that layer runs
// together.

import type { AgentEvent, ToolCall } from "@/harness/types";
import { deriveToolResult, type HandlerOutcome, type ToolOutcome } from "@/harness/toolOutcome";
import type { DelegateDeps } from "./delegates";
import { runAgent } from "./delegates";
import type { PlanAgent, PlannedDelegate } from "./planTurn";

export const DELEGATE_ACT_NAME: Record<PlanAgent, string> = {
  meal_logger: "delegate_meal_logging",
  evidence_researcher: "delegate_evidence_research",
  planner: "delegate_planning",
};

export function delegationLayers<T extends { readonly agent: string; readonly dependsOn: readonly string[] }>(
  items: readonly T[],
): T[][] {
  const pending = new Map(items.map((item) => [item.agent, item]));
  const done = new Set<string>();
  const layers: T[][] = [];
  while (pending.size > 0) {
    const layer = [...pending.values()].filter((item) =>
      item.dependsOn.every((dep) => done.has(dep) || !pending.has(dep)),
    );
    if (layer.length === 0) {
      layers.push([...pending.values()]);
      break;
    }
    for (const item of layer) {
      pending.delete(item.agent);
      done.add(item.agent);
    }
    layers.push(layer);
  }
  return layers;
}

function stamp(name: string, outcome: HandlerOutcome): ToolOutcome {
  return { ...outcome, name };
}

export async function* executePlan(
  delegates: readonly PlannedDelegate[],
  deps: DelegateDeps,
): AsyncGenerator<AgentEvent> {
  let step = 0;
  for (const layer of delegationLayers(delegates)) {
    const acts: { readonly step: number; readonly toolCall: ToolCall }[] = [];
    for (const item of layer) {
      step += 1;
      const toolCall: ToolCall = {
        id: `plan-${item.agent}`,
        name: DELEGATE_ACT_NAME[item.agent],
        args: {
          task: item.brief,
          ...(item.dependsOn.length > 0 ? { dependsOn: [...item.dependsOn] } : {}),
        },
      };
      acts.push({ step, toolCall });
      yield { type: "act", step, toolCall };
    }
    const outcomes = await Promise.all(layer.map((item) => runAgent(item.agent, item.brief, deps)));
    for (let index = 0; index < acts.length; index += 1) {
      const act = acts[index];
      const outcome = outcomes[index];
      if (!act || !outcome) continue;
      const toolOutcome = stamp(act.toolCall.name, outcome);
      yield {
        type: "observe",
        step: act.step,
        toolCall: act.toolCall,
        toolOutcome,
        toolResult: deriveToolResult(toolOutcome),
      };
    }
  }
}

import { describe, expect, it } from "vitest";
import { composeGateNotes, evidenceResearcherNotes, orchestrationSmokeProblems } from "@/eval/orchestrationSmoke";
import type { AnyTurnEvent } from "@/harness/turn";

function delegateObserve(name: string, status: string, reason = ""): AnyTurnEvent {
  return {
    type: "step",
    schema: "1.17.0",
    seq: 1,
    timestamp: "t",
    agent: "orchestrator",
    agentEvent: {
      type: "observe",
      step: 1,
      toolResult: { name, result: "" },
      toolOutcome: {
        kind: "ok",
        name,
        data: { status, ...(reason ? { reason } : {}) },
      },
    },
  } as AnyTurnEvent;
}

function terminal(withProposal: boolean): AnyTurnEvent {
  return {
    type: "turn_end",
    schema: "1.17.0",
    seq: 2,
    timestamp: "t",
    agent: "orchestrator",
    result: {
      reply: "ok",
      steps: 1,
      stopReason: withProposal ? "write_proposal" : "end_turn",
      ...(withProposal
        ? {
            proposal: {
              proposalId: "p",
              foodName: "燕麦",
              portionG: 180,
              mealType: "breakfast",
              nutritionSource: "catalog",
              createdAt: "t",
            },
          }
        : {}),
    },
  } as AnyTurnEvent;
}

describe("orchestration smoke verdict", () => {
  it("accepts one terminal, successful delegates, and a logged meal", () => {
    const problems = orchestrationSmokeProblems([
      delegateObserve("delegate_meal_logging", "ok"),
      delegateObserve("delegate_evidence_research", "ok"),
      delegateObserve("delegate_planning", "ok"),
      terminal(true),
    ]);
    expect(problems).toEqual([]);
  });

  it("fails when a delegate failed, when no meal was logged, or when the terminal count is not one", () => {
    expect(
      orchestrationSmokeProblems([
        delegateObserve("delegate_meal_logging", "failed", "meal_logger failed: token budget exceeded"),
        terminal(true),
      ]).join("\n"),
    ).toMatch(/delegate_meal_logging[\s\S]*token budget exceeded/);

    expect(orchestrationSmokeProblems([delegateObserve("delegate_meal_logging", "ok"), terminal(false)]).join("\n")).toMatch(
      /no meal was logged/,
    );

    expect(orchestrationSmokeProblems([terminal(true), terminal(true)]).join("\n")).toMatch(/terminal/);
    expect(orchestrationSmokeProblems([]).join("\n")).toMatch(/terminal/);
  });

  it("tags a failed compose gate with the attempt and skips passes", () => {
    const notes = composeGateNotes([
      { type: "context_assembled", schema: "1.17.0", seq: 1, timestamp: "t", agent: "orchestrator", step: 1, sections: [] },
      {
        type: "gate_verdict",
        schema: "1.17.0",
        seq: 2,
        timestamp: "t",
        checkpoint: "output",
        verdict: "block",
        checkName: "output_entity_check",
        evidence: 'Unknown foodId "egg"',
      },
      {
        type: "gate_verdict",
        schema: "1.17.0",
        seq: 3,
        timestamp: "t",
        checkpoint: "output",
        verdict: "pass",
        checkName: "output_numeric_provenance",
        evidence: "All numeric facts trace to the fact ledger",
      },
      { type: "context_assembled", schema: "1.17.0", seq: 4, timestamp: "t", agent: "orchestrator", step: 1, sections: [] },
      {
        type: "gate_verdict",
        schema: "1.17.0",
        seq: 5,
        timestamp: "t",
        checkpoint: "tool",
        verdict: "error",
        checkName: "tool_gate_check",
        evidence: "not compose",
      },
    ] as AnyTurnEvent[]);
    expect(notes).toEqual(['compose attempt 0 output_entity_check: Unknown foodId "egg"']);
  });

  it("says whether the next evidence call followed a rejection or a new tool", () => {
    const step = (
      stepNumber: number,
      agentEvent: AnyTurnEvent extends infer _ ? Record<string, unknown> : never,
    ): AnyTurnEvent =>
      ({
        type: "step",
        schema: "1.17.0",
        seq: stepNumber,
        timestamp: "t",
        agent: "evidence_researcher",
        agentEvent: { step: stepNumber, ...agentEvent },
      }) as AnyTurnEvent;
    const notes = evidenceResearcherNotes([
      step(1, { type: "act", toolCall: { id: "s", name: "search_evidence", args: {} } }),
      step(1, { type: "observe", toolOutcome: { kind: "ok", name: "search_evidence", data: {} } }),
      step(2, { type: "act", toolCall: { id: "r", name: "return_artifact", args: {} } }),
      step(2, {
        type: "observe",
        toolOutcome: { kind: "typed_error", name: "return_artifact", message: "claim number 1 nmol is not in a cited section", data: null },
      }),
      step(3, { type: "act", toolCall: { id: "r2", name: "return_artifact", args: {} } }),
      step(3, { type: "observe", toolOutcome: { kind: "ok", name: "return_artifact", data: {} } }),
    ]);
    expect(notes).toEqual([
      "evidence call 1 tool=search_evidence next=return_artifact",
      "evidence call 2 tool=return_artifact next=claim number 1 nmol is not in a cited section",
      "evidence call 3 tool=return_artifact next=(none)",
    ]);
  });
});

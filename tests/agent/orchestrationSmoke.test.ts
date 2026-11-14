import { describe, expect, it } from "vitest";
import { orchestrationSmokeProblems } from "@/eval/orchestrationSmoke";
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
});

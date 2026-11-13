import { describe, expect, it } from "vitest";
import type { ModelAdapter, ModelRequest, ModelResponse } from "@/harness/types";
import { parseTurnPlan, PLAN_TURN_TOOL_CHOICE, routeTurn } from "@/agent/orchestration/planTurn";

const compound = {
  mode: "delegate" as const,
  delegates: [
    { agent: "meal_logger" as const, brief: "记下燕麦" },
    { agent: "evidence_researcher" as const, brief: "维生素 D 为什么重要" },
    { agent: "planner" as const, brief: "规划晚饭", dependsOn: ["meal_logger" as const] },
  ],
};

function adapter(responses: readonly ModelResponse[]): { readonly model: ModelAdapter; readonly requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  let index = 0;
  return {
    requests,
    model: {
      async generate(request) {
        requests.push(request);
        return responses[index++] ?? { content: "", stop: true };
      },
    },
  };
}

function tool(args: Record<string, unknown>): ModelResponse {
  return { content: "", stop: false, toolCalls: [{ id: "c1", name: "plan_turn", args }] };
}

describe("parseTurnPlan", () => {
  it("accepts direct and a dependency list", () => {
    expect(parseTurnPlan({ mode: "direct" })).toEqual({ ok: true, plan: { mode: "direct" } });
    expect(parseTurnPlan(compound).ok).toBe(true);
  });

  it("rejects an empty list, a long brief, an unknown agent, a missing dependency, a self dependency, and a cycle", () => {
    expect(parseTurnPlan({ mode: "delegate", delegates: [] }).ok).toBe(false);
    expect(parseTurnPlan({ mode: "delegate", delegates: [{ agent: "meal_logger", brief: "x".repeat(201) }] }).ok).toBe(false);
    expect(parseTurnPlan({ mode: "delegate", delegates: [{ agent: "chef", brief: "cook" }] }).ok).toBe(false);
    const missing = parseTurnPlan({
      mode: "delegate",
      delegates: [{ agent: "planner", brief: "晚饭", dependsOn: ["meal_logger"] }],
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.reasons.join(" ")).toContain("not in the plan");
    const self = parseTurnPlan({
      mode: "delegate",
      delegates: [{ agent: "planner", brief: "晚饭", dependsOn: ["planner"] }],
    });
    expect(self.ok).toBe(false);
    if (!self.ok) expect(self.reasons.join(" ")).toContain("itself");
    const cycle = parseTurnPlan({
      mode: "delegate",
      delegates: [
        { agent: "meal_logger", brief: "记下", dependsOn: ["planner"] },
        { agent: "planner", brief: "晚饭", dependsOn: ["meal_logger"] },
      ],
    });
    expect(cycle.ok).toBe(false);
    if (!cycle.ok) expect(cycle.reasons.join(" ")).toContain("cycle");
  });
});

describe("routeTurn", () => {
  it("forces plan_turn and keeps the first valid plan", async () => {
    const fake = adapter([tool(compound)]);
    const routed = await routeTurn({
      adapter: fake.model,
      question: "规划晚饭",
      tier: "flash",
      thinking: false,
      now: () => 10,
    });
    expect(routed.plan.mode).toBe("delegate");
    expect(routed.calls).toHaveLength(1);
    expect(fake.requests[0]?.tools?.map((item) => item.function.name)).toEqual(["plan_turn"]);
    expect(fake.requests[0]?.toolChoice).toEqual(PLAN_TURN_TOOL_CHOICE);
    expect(fake.requests[0]?.thinking).toBe(false);
    expect(fake.requests[0]?.model).toBe("flash");
  });

  it("retries once with the validator's reasons", async () => {
    const fake = adapter([tool({ mode: "delegate", delegates: [] }), tool({ mode: "direct" })]);
    const routed = await routeTurn({
      adapter: fake.model,
      question: "蛋白质是什么？",
      tier: "flash",
      thinking: false,
    });
    expect(routed.plan).toEqual({ mode: "direct" });
    expect(routed.calls).toHaveLength(2);
    expect(fake.requests[1]?.messages.at(-1)?.content).toContain("invalid");
  });

  it("degrades to direct when the second plan is still invalid", async () => {
    const fake = adapter([tool({ mode: "nope" }), { content: "prose", stop: true }]);
    const routed = await routeTurn({
      adapter: fake.model,
      question: "蛋白质是什么？",
      tier: "pro",
      thinking: false,
    });
    expect(routed.plan).toEqual({ mode: "direct", degraded: true });
    expect(routed.calls).toHaveLength(2);
    expect(routed.calls[0]?.model).toBe("pro");
  });
});

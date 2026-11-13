import { describe, expect, it, vi } from "vitest";
import { createArtifactStore } from "@/agent/orchestration/artifacts";
import type { DelegateDeps } from "@/agent/orchestration/delegates";
import { delegationLayers, executePlan } from "@/agent/orchestration/executePlan";
import { createFactLedger } from "@/agent/orchestration/ledger";
import type { AgentEvent, ModelAdapter, ModelResponse } from "@/harness/types";

describe("delegationLayers", () => {
  it("puts independent agents in one layer and a dependent agent in the next", () => {
    const layers = delegationLayers([
      { agent: "meal_logger", brief: "记下", dependsOn: [] },
      { agent: "evidence_researcher", brief: "为什么", dependsOn: [] },
      { agent: "planner", brief: "晚饭", dependsOn: ["meal_logger"] },
    ]);
    expect(layers.map((layer) => layer.map((item) => item.agent))).toEqual([
      ["meal_logger", "evidence_researcher"],
      ["planner"],
    ]);
  });

  it("treats a dependency that is not in the plan as already satisfied", () => {
    const layers = delegationLayers([{ agent: "planner", brief: "晚饭", dependsOn: ["meal_logger"] }]);
    expect(layers).toHaveLength(1);
  });
});

function call(name: string, args: Record<string, unknown> = {}): ModelResponse {
  return { content: "", stop: false, toolCalls: [{ id: name, name, args }] };
}

describe("executePlan", () => {
  it("starts meal and evidence together and starts planning only after the meal", async () => {
    let releaseMeal: () => void = () => {};
    const mealHeld = new Promise<void>((resolve) => {
      releaseMeal = resolve;
    });
    const started: string[] = [];
    const adapter: ModelAdapter = {
      async generate(request) {
        const system = request.messages
          .filter((message) => message.role === "system")
          .map((message) => message.content)
          .join("\n");
        const tools = request.messages
          .filter((message) => message.role === "tool")
          .map((message) => message.content)
          .join("\n");
        if (system.includes("You are the meal_logger")) {
          if (!tools.includes("grams")) return call("lookup_portion", { alias: "一碗" });
          return call("return_artifact", {
            summary: "燕麦 180 g",
            uncertainties: [],
            proposals: [],
          });
        }
        if (system.includes("You are the evidence_researcher")) {
          if (!tools.includes("ods-vitamind")) return call("search_evidence", { query: "vitamin D" });
          return call("return_artifact", {
            summary: "维生素 D 对骨骼有用",
            claims: [{ text: "维生素 D 对骨骼有用", factIds: [] }],
            citations: [{ sectionId: "ods-vitamind", sourceId: "ods-vitamind", docVersion: "2024" }],
          });
        }
        if (!tools.includes("remaining_kcal")) return call("compute_day_budget");
        return call("return_artifact", {
          summary: "晚饭",
          items: [{ label: "晚饭", detail: "无数字", factIds: [] }],
        });
      },
    };
    const deps: DelegateDeps = {
      ctx: { adapter, ledger: createFactLedger(), artifacts: createArtifactStore(), parentSpanId: "parent" },
      portionLookup: {
        async lookup() {
          started.push("meal_logger");
          await mealHeld;
          return { alias: "一碗", foodRef: "oats", grams: 180 };
        },
      },
      logMeal: async () => ({ kind: "ok", data: { proposal_id: "p" } }),
      searchEvidence: async () => {
        started.push("evidence_researcher");
        return [{ sectionId: "ods-vitamind", sourceId: "ods-vitamind", docVersion: "2024", text: "Vitamin D supports bone health." }];
      },
      citationRegistry: {
        async entries(sectionIds) {
          return sectionIds.map((sectionId) => ({
            sectionId,
            sourceId: sectionId,
            docVersion: "2024",
            status: "active" as const,
          }));
        },
      },
      evidenceSet: { sourceVersion: "test", sectionIds: ["ods-vitamind"] },
      readToday: async () => {
        started.push("planner");
        return { kcal: 0, proteinG: 0, fatG: 0, carbsG: 0 };
      },
      readTarget: async () => ({ kcalTarget: 1900 }),
    };
    const events: AgentEvent[] = [];
    const done = (async () => {
      for await (const event of executePlan(
        [
          { agent: "meal_logger", brief: "记下燕麦", dependsOn: [] },
          { agent: "evidence_researcher", brief: "维生素 D", dependsOn: [] },
          { agent: "planner", brief: "规划晚饭", dependsOn: ["meal_logger"] },
        ],
        deps,
      )) {
        events.push(event);
      }
    })();

    await vi.waitFor(() => {
      expect(started).toEqual(expect.arrayContaining(["meal_logger", "evidence_researcher"]));
    });
    expect(started).not.toContain("planner");
    expect(events.filter((event) => event.type === "observe")).toHaveLength(0);
    expect(events.flatMap((event) => (event.type === "act" && event.toolCall ? [event.toolCall.name] : []))).toEqual([
      "delegate_meal_logging",
      "delegate_evidence_research",
    ]);

    releaseMeal();
    await done;
    expect(started).toContain("planner");
    expect(events.flatMap((event) => (event.type === "act" && event.toolCall ? [event.toolCall.name] : []))).toEqual([
      "delegate_meal_logging",
      "delegate_evidence_research",
      "delegate_planning",
    ]);
    const meal = events.find((event) => event.type === "observe" && event.toolResult?.name === "delegate_meal_logging");
    expect(meal?.toolOutcome?.kind).toBe("ok");
    expect(JSON.stringify(meal?.toolOutcome && "data" in meal.toolOutcome ? meal.toolOutcome.data : null)).toContain(
      "childModelCalls",
    );
  });
});

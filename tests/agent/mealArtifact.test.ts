import { describe, expect, it } from "vitest";
import { createArtifactStore } from "@/agent/orchestration/artifacts";
import { runAgent } from "@/agent/orchestration/delegates";
import { createFactLedger } from "@/agent/orchestration/ledger";
import type { ModelAdapter, ModelResponse } from "@/harness/types";

describe("meal artifact", () => {
  it("rejects an empty proposals array", async () => {
    const adapter: ModelAdapter = {
      async generate(): Promise<ModelResponse> {
        return {
          content: "",
          stop: false,
          usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25 },
          toolCalls: [
            {
              id: "a",
              name: "return_artifact",
              args: { summary: "noted", uncertainties: [], proposals: [] },
            },
          ],
        };
      },
    };
    const outcome = await runAgent("meal_logger", "记下早饭", {
      ctx: { adapter, ledger: createFactLedger(), artifacts: createArtifactStore(), parentSpanId: "parent" },
    });
    if (typeof outcome === "string" || outcome.kind !== "ok" || !outcome.data || typeof outcome.data !== "object") {
      throw new Error("expected a data object");
    }
    const data = outcome.data as { status?: string; reason?: string };
    expect(data.status).toBe("failed");
    expect(data.reason ?? "").toMatch(/proposals/);
  });

  it("uses a catalog portion when the user dictionary misses", async () => {
    let seen = "";
    const adapter: ModelAdapter = {
      async generate(request): Promise<ModelResponse> {
        seen = request.messages
          .filter((message) => message.role === "tool")
          .map((message) => message.content)
          .join("\n");
        if (!seen.includes("grams")) {
          return {
            content: "",
            stop: false,
            usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25 },
            toolCalls: [
              {
                id: "look",
                name: "lookup_portion",
                args: { alias: "large", foodRef: "egg", count: 2 },
              },
            ],
          };
        }
        return { content: "", stop: true, usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25 } };
      },
    };
    await runAgent("meal_logger", "记下两个鸡蛋", {
      ctx: { adapter, ledger: createFactLedger(), artifacts: createArtifactStore(), parentSpanId: "parent" },
      portionLookup: { async lookup() { return null; } },
      catalogPortion: (foodRef, alias) => (foodRef === "egg" && alias === "large" ? 50 : null),
    });
    expect(seen).toContain('"grams":100');
  });

  it("keeps the catalog food id log_meal returned", async () => {
    const adapter: ModelAdapter = {
      async generate(request): Promise<ModelResponse> {
        const seen = request.messages
          .filter((message) => message.role === "tool")
          .map((message) => message.content)
          .join("\n");
        if (!seen.includes("food-egg-001")) {
          return {
            content: "",
            stop: false,
            usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25 },
            toolCalls: [
              {
                id: "log",
                name: "log_meal",
                args: { food_name: "egg", portion_g: 100, meal_type: "breakfast" },
              },
            ],
          };
        }
        const grams = /"factId":"(f\d+)","value":100,"unit":"g"/.exec(seen)?.[1] ?? "";
        return {
          content: "",
          stop: false,
          usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25 },
          toolCalls: [
            {
              id: "done",
              name: "return_artifact",
              args: {
                summary: "logged",
                uncertainties: [],
                proposals: [
                  {
                    proposalId: "p-egg",
                    foodId: "egg",
                    foodName: "egg",
                    portionG: 100,
                    factIds: grams ? [grams] : [],
                    mealType: "breakfast",
                  },
                ],
              },
            },
          ],
        };
      },
    };
    const artifacts = createArtifactStore();
    const outcome = await runAgent("meal_logger", "记下鸡蛋", {
      ctx: { adapter, ledger: createFactLedger(), artifacts, parentSpanId: "parent" },
      logMeal: async () => ({
        kind: "ok",
        data: {
          proposal_id: "p-egg",
          proposal: { id: "p-egg", food_id: "food-egg-001", food_name: "egg", portion_g: 100 },
        },
      }),
    });
    expect(outcome).toMatchObject({ kind: "ok" });
    expect(artifacts.list()[0]?.payload).toMatchObject({
      proposals: [{ foodId: "food-egg-001" }],
    });
  });
});
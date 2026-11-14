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
});
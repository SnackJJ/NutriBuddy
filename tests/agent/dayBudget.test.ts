import { describe, expect, it } from "vitest";
import { createArtifactStore } from "@/agent/orchestration/artifacts";
import { createDelegateHandlers } from "@/agent/orchestration/delegates";
import { createFactLedger } from "@/agent/orchestration/ledger";
import type { ModelAdapter, ModelResponse, ToolCall } from "@/harness/types";

const USAGE = { promptTokens: 20, completionTokens: 5, totalTokens: 25 };

function adapter(summary: string): ModelAdapter {
  let seq = 0;
  const call = (name: string, args: Record<string, unknown>): ToolCall => {
    seq += 1;
    return { id: `budget-${seq}`, name, args };
  };
  const reply = (partial: Partial<ModelResponse>): ModelResponse => ({
    usage: USAGE,
    content: "",
    stop: false,
    ...partial,
  });
  return {
    generate: async (request) => {
      const tools = request.messages
        .filter((message) => message.role === "tool")
        .map((message) => message.content)
        .join("\n");
      if (!tools.includes("remaining_kcal")) {
        return reply({ toolCalls: [call("compute_day_budget", {})] });
      }
      const factId = /"factId":"(f\d+)","value":1372,"unit":"kcal"/.exec(tools)?.[1] ?? "";
      return reply({
        toolCalls: [
          call("return_artifact", {
            summary,
            items: [{ label: "晚饭", detail: summary, factIds: factId ? [factId] : [] }],
          }),
        ],
      });
    },
  };
}

function recordOf(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)) return {};
  return data as Record<string, unknown>;
}

async function plan(summary: string) {
  const model = adapter(summary);
  const ledger = createFactLedger();
  ledger.register({
    value: 128,
    unit: "kcal",
    column: "kcal",
    source: "log_meal(food_name=燕麦) kcal",
    agent: "meal_logger",
    spanId: "meal",
  });
  const built = createDelegateHandlers({
    ctx: { adapter: model, ledger, artifacts: createArtifactStore(), parentSpanId: "parent" },
    readToday: async () => ({ kcal: 400, proteinG: 0, fatG: 0, carbsG: 0 }),
    readTarget: async () => ({ kcalTarget: 1900 }),
  });
  const handler = built.tools.get("delegate_planning");
  if (!handler) throw new Error("missing planner");
  const outcome = await handler({ task: "规划晚饭", dependsOn: ["meal_logger"] });
  if (typeof outcome === "string") throw new Error(outcome);
  return { outcome, ledger };
}

describe("day budget", () => {
  it("registers the remaining kcal from the target, today's log, and the pending meal", async () => {
    const { outcome, ledger } = await plan("晚饭还剩 {{fact:f2}}");
    expect(outcome.kind).toBe("ok");
    const data = outcome.kind === "ok" ? outcome.data : null;
    expect(data && typeof data === "object" && !Array.isArray(data) ? data : {}).toMatchObject({
      status: "ok",
    });
    expect(ledger.all().some((fact) => fact.value === 1372 && fact.unit === "kcal" && fact.source.includes("remaining_kcal"))).toBe(
      true,
    );
  });

  it("rejects a plan that types a number instead of a fact id", async () => {
    const { outcome, ledger } = await plan("晚饭还剩 1900 kcal");
    const record = recordOf(outcome.kind === "ok" ? outcome.data : null);
    expect(record).toMatchObject({ status: "failed" });
    expect(String(record.reason ?? "")).toContain("1900");
    expect(ledger.all().some((fact) => fact.source.startsWith("citation:"))).toBe(false);
  });
});

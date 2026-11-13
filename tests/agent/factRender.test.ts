import { describe, expect, it } from "vitest";
import { delegateContextDigest } from "@/agent/context/toolDigest";
import {
  composeFactInstructions,
  formatFactChoice,
  formatFactLine,
  numericRewriteHints,
  renderFactPlaceholders,
} from "@/agent/orchestration/factText";
import { createFactLedger } from "@/agent/orchestration/ledger";
import { consumeTurn, turn, type AnyTurnEvent } from "@/harness/turn";
import { Tracer } from "@/harness/tracer";
import type { ModelAdapter, ModelResponse, ToolCall } from "@/harness/types";

const USAGE = { promptTokens: 20, completionTokens: 5, totalTokens: 25 };

describe("fact placeholders", () => {
  it("formats a ledger row as an id, a value, and where it came from", () => {
    const ledger = createFactLedger();
    const fact = ledger.register({
      value: 332.5,
      unit: "kcal",
      source: "log_meal(food_name=2 eggs)",
      agent: "meal_logger",
      spanId: "s",
    });
    expect(formatFactLine(fact)).toBe("[f1] 332.5 kcal (meal_logger: 2 eggs)");
    expect(formatFactChoice(fact)).toBe("[f1] 332.5 kcal — 2 eggs");
  });

  it("names an exact fact, the nearest same-unit fact, or tells the model to drop the number", () => {
    const ledger = createFactLedger();
    ledger.register({
      value: 500,
      unit: "kcal",
      column: "kcal",
      source: "compute_day_budget() remaining_kcal",
      agent: "planner",
      spanId: "s",
    });
    ledger.register({
      value: 1372,
      unit: "kcal",
      column: "kcal",
      source: "compute_day_budget() target_kcal",
      agent: "planner",
      spanId: "s",
    });
    const exact = `Ungrounded numeric fact: "500 kcal" (value 500 kcal) does not trace to any fact ledger entry.`;
    const near = `Ungrounded numeric fact: "600 kcal" (value 600 kcal) does not trace to any fact ledger entry.`;
    const grams = `Ungrounded numeric fact: "12 g" (value 12 g) does not trace to any fact ledger entry.`;
    const hints = numericRewriteHints([exact, near, grams], ledger.all());
    expect(hints).toContain("500 kcal: 用 {{fact:f1}}");
    expect(hints).toContain("600 kcal: 最接近 [f1] 500 kcal — remaining_kcal。删掉这个数字或说明无法给出。");
    expect(hints).toContain("12 g: 删掉这个数字或说明无法给出。");
    expect(hints).not.toContain("600 kcal: 用");
    const block = composeFactInstructions(ledger.all());
    expect(block.startsWith("Call submit_answer.")).toBe(true);
    expect(block.indexOf("Available facts:")).toBeLessThan(block.indexOf("[f1]"));
    expect(block.slice(0, block.indexOf("Available facts:"))).not.toContain("\n\n");
  });

  it("renders a placeholder from the ledger and leaves an unknown id in place", () => {
    const ledger = createFactLedger();
    ledger.register({
      value: 332.5,
      unit: "kcal",
      source: "log_meal(food_name=2 eggs)",
      agent: "meal_logger",
      spanId: "s",
    });
    const rendered = renderFactPlaceholders("约 {{fact:f1|0}}，另见 {{fact:f9}}", ledger.all());
    expect(rendered.prose).toBe("约 333 kcal，另见 {{fact:f9}}");
    expect(rendered.mappings).toEqual([{ placeholder: "{{fact:f1|0}}", factId: "f1", text: "333 kcal" }]);
    expect(rendered.unknown).toEqual(["f9"]);
  });

  it("keeps fact lines in the orchestrator digest and drops child telemetry", () => {
    const rendered = JSON.stringify({
      summary: "燕麦",
      factIds: ["f1"],
      facts: ["[f1] 180 g (meal_logger: 燕麦)"],
      childModelCalls: [{ promptTokens: 50000 }],
    });
    expect(delegateContextDigest("delegate_meal_logging", rendered)).toBe(
      JSON.stringify({
        summary: "燕麦",
        factIds: ["f1"],
        facts: ["[f1] 180 g (meal_logger: 燕麦)"],
      }),
    );
  });

  it("renders a cited fact into the reply and records the mapping", async () => {
    const ledger = createFactLedger();
    ledger.register({
      value: 1.6,
      unit: "kcal",
      source: "log_meal(food_name=2 eggs)",
      agent: "meal_logger",
      spanId: "s",
    });
    let seq = 0;
    const adapter: ModelAdapter = {
      generate: async () => {
        seq += 1;
        const response: ModelResponse = {
          usage: USAGE,
          content: "",
          stop: true,
          toolCalls: [
            {
              id: `render-${seq}`,
              name: "submit_answer",
              args: { prose: "这餐 {{fact:f1|0}}。", foodRefs: [], ruleRefs: [] },
            } satisfies ToolCall,
          ],
        };
        return response;
      },
    };
    const events: AnyTurnEvent[] = [];
    const result = await consumeTurn(
      turn(
        { tag: "utterance", content: "这餐多少能量" },
        { adapter, tracer: new Tracer(), ledger, tier: "flash", thinking: false },
      ),
      (event) => events.push(event),
    );
    expect(result.reply).toBe("这餐 2 kcal。");
    expect(result.stopReason).not.toBe("gate_blocked");
    const rendered = events.find((event) => event.type === "fact_render");
    expect(rendered?.type === "fact_render" && rendered.mappings).toEqual([
      { placeholder: "{{fact:f1|0}}", factId: "f1", text: "2 kcal" },
    ]);
  });

  it("blocks an unknown fact id and a literal number the ledger does not hold", async () => {
    const ledger = createFactLedger();
    ledger.register({
      value: 332.5,
      unit: "kcal",
      source: "log_meal(food_name=2 eggs)",
      agent: "meal_logger",
      spanId: "s",
    });
    let seq = 0;
    const prompts: string[] = [];
    const adapter: ModelAdapter = {
      generate: async (request) => {
        seq += 1;
        const blob = request.messages.map((message) => message.content).join("\n");
        prompts.push(blob);
        const prose = blob.includes("Unknown fact id")
          ? "约 9999 kcal。"
          : blob.includes("Ungrounded numeric")
            ? "见 {{fact:f1}}。"
            : "见 {{fact:f9}}，约 9999 kcal。";
        return {
          usage: USAGE,
          content: "",
          stop: true,
          toolCalls: [{ id: `bad-${seq}`, name: "submit_answer", args: { prose, foodRefs: [], ruleRefs: [] } }],
        };
      },
    };
    const events: AnyTurnEvent[] = [];
    const result = await consumeTurn(
      turn(
        { tag: "utterance", content: "这餐多少能量" },
        { adapter, tracer: new Tracer(), ledger, tier: "flash", thinking: false },
      ),
      (event) => events.push(event),
    );
    expect(result.reply).toContain("332.5 kcal");
    expect(result.reply).not.toContain("9999");
    expect(result.reply).not.toContain("{{fact:");
    const unknown = events.find(
      (event) => event.type === "fact_render" && event.unknown.includes("f9"),
    );
    expect(unknown).toBeDefined();
    const rewrite = prompts.find((prompt) => prompt.includes("9999 kcal:"));
    expect(rewrite).toContain("9999 kcal: 最接近 [f1] 332.5 kcal — 2 eggs。删掉这个数字或说明无法给出。");
    expect(rewrite?.indexOf("Call submit_answer.")).toBeLessThan(rewrite?.indexOf("Available facts:") ?? -1);
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(1);
  });
});

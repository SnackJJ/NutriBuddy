import { describe, expect, it } from "vitest";
import { createArtifactStore } from "@/agent/orchestration/artifacts";
import { createDelegateHandlers, DELEGATE_TASK_MAX_CHARS } from "@/agent/orchestration/delegates";
import { createFactLedger } from "@/agent/orchestration/ledger";
import { consumeTurn, turn, type AnyTurnEvent } from "@/harness/turn";
import { Tracer } from "@/harness/tracer";
import type { ModelAdapter, ModelResponse, ToolCall } from "@/harness/types";

const USAGE = { promptTokens: 20, completionTokens: 5, totalTokens: 25 };

describe("delegate cache", () => {
  it("does not delegate again when the output gate asks for a rewrite", async () => {
    let seq = 0;
    let mealCalls = 0;
    let sawRewrite = false;
    let rewriteListedDelegate = false;
    const call = (name: string, args: Record<string, unknown>): ToolCall => {
      seq += 1;
      return { id: `cache-${seq}`, name, args };
    };
    const reply = (partial: Partial<ModelResponse>): ModelResponse => ({
      usage: USAGE,
      content: "",
      stop: false,
      ...partial,
    });
    const adapter: ModelAdapter = {
      generate: async (request) => {
        const system = request.messages
          .filter((message) => message.role === "system")
          .map((message) => message.content)
          .join("\n");
        const blob = request.messages.map((message) => message.content).join("\n");
        const tools = request.messages
          .filter((message) => message.role === "tool")
          .map((message) => message.content)
          .join("\n");
        if (system.includes("You are the meal_logger")) {
          mealCalls += 1;
          if (!tools.includes("proposal_id")) {
            return reply({
              toolCalls: [call("log_meal", { food_name: "燕麦", portion_g: 180, meal_type: "breakfast" })],
            });
          }
          const factId = /"factId":"(f\d+)"/.exec(tools)?.[1] ?? "";
          return reply({
            toolCalls: [
              call("return_artifact", {
                summary: "燕麦 180 g",
                uncertainties: [],
                proposals: [
                  {
                    proposalId: "p-oats",
                    foodName: "燕麦",
                    portionG: 180,
                    mealType: "breakfast",
                    factIds: factId ? [factId] : [],
                  },
                ],
              }),
            ],
          });
        }
        if (blob.includes("submit_answer only")) {
          sawRewrite = true;
          rewriteListedDelegate = system.includes("Callable tool: delegate_meal_logging");
          return reply({
            stop: true,
            toolCalls: [call("submit_answer", { prose: "已记下燕麦。", foodRefs: [], ruleRefs: [] })],
          });
        }
        if (tools.length === 0) {
          return reply({ toolCalls: [call("delegate_meal_logging", { task: "记下燕麦" })] });
        }
        return reply({
          stop: true,
          toolCalls: [call("submit_answer", { prose: "这餐大约 9999 kcal。", foodRefs: [], ruleRefs: [] })],
        });
      },
    };

    const ledger = createFactLedger();
    const artifacts = createArtifactStore();
    const built = createDelegateHandlers({
      ctx: { adapter, ledger, artifacts, parentSpanId: "parent" },
      logMeal: async (args) => ({
        kind: "ok",
        data: {
          proposal_id: "p-oats",
          proposal: {
            id: "p-oats",
            food_name: "燕麦",
            portion_g: Number(args.portion_g),
            meal_type: "breakfast",
          },
        },
      }),
    });
    const events: AnyTurnEvent[] = [];
    const result = await consumeTurn(
      turn(
        { tag: "utterance", content: "记下燕麦" },
        {
          adapter,
          tracer: new Tracer(),
          tools: built.tools,
          toolSchemas: built.schemas,
          tier: "pro",
          agent: "orchestrator",
          spanId: "parent",
          ledger,
          artifacts,
        },
      ),
      (event) => events.push(event),
    );

    const delegates = events.filter(
      (event) =>
        event.type === "step" &&
        event.agentEvent.type === "act" &&
        event.agentEvent.toolCall?.name === "delegate_meal_logging",
    );

    expect(sawRewrite).toBe(true);
    expect(rewriteListedDelegate).toBe(false);
    expect(mealCalls).toBe(2);
    expect(delegates).toHaveLength(1);
    expect(result.reply).toContain("已记下燕麦");
    expect(result.reply).not.toContain("9999");
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(1);
    expect(result.artifacts).toHaveLength(1);
  });

  it("reuses one artifact when the same brief is delegated twice in the attempt", async () => {
    let seq = 0;
    let mealCalls = 0;
    const call = (name: string, args: Record<string, unknown>): ToolCall => {
      seq += 1;
      return { id: `twice-${seq}`, name, args };
    };
    const reply = (partial: Partial<ModelResponse>): ModelResponse => ({
      usage: USAGE,
      content: "",
      stop: false,
      ...partial,
    });
    const adapter: ModelAdapter = {
      generate: async (request) => {
        const system = request.messages
          .filter((message) => message.role === "system")
          .map((message) => message.content)
          .join("\n");
        const tools = request.messages
          .filter((message) => message.role === "tool")
          .map((message) => message.content)
          .join("\n");
        if (system.includes("You are the meal_logger")) {
          mealCalls += 1;
          if (!tools.includes("proposal_id")) {
            return reply({
              toolCalls: [call("log_meal", { food_name: "燕麦", portion_g: 180, meal_type: "breakfast" })],
            });
          }
          const factId = /"factId":"(f\d+)"/.exec(tools)?.[1] ?? "";
          return reply({
            toolCalls: [
              call("return_artifact", {
                summary: "燕麦 180 g",
                uncertainties: [],
                proposals: [
                  {
                    proposalId: "p-oats",
                    foodName: "燕麦",
                    portionG: 180,
                    mealType: "breakfast",
                    factIds: factId ? [factId] : [],
                  },
                ],
              }),
            ],
          });
        }
        const toolCount = request.messages.filter((message) => message.role === "tool").length;
        if (toolCount < 2) {
          return reply({ toolCalls: [call("delegate_meal_logging", { task: "记下燕麦" })] });
        }
        return reply({
          stop: true,
          toolCalls: [call("submit_answer", { prose: "已记下燕麦。", foodRefs: [], ruleRefs: [] })],
        });
      },
    };
    const ledger = createFactLedger();
    const artifacts = createArtifactStore();
    const built = createDelegateHandlers({
      ctx: { adapter, ledger, artifacts, parentSpanId: "parent" },
      logMeal: async (args) => ({
        kind: "ok",
        data: {
          proposal_id: "p-oats",
          proposal: {
            id: "p-oats",
            food_name: "燕麦",
            portion_g: Number(args.portion_g),
            meal_type: "breakfast",
          },
        },
      }),
    });
    const events: AnyTurnEvent[] = [];
    await consumeTurn(
      turn(
        { tag: "utterance", content: "记下燕麦" },
        {
          adapter,
          tracer: new Tracer(),
          tools: built.tools,
          toolSchemas: built.schemas,
          tier: "pro",
          agent: "orchestrator",
          spanId: "parent",
          ledger,
          artifacts,
        },
      ),
      (event) => events.push(event),
    );
    const cached = events.filter((event) => {
      if (event.type !== "step" || event.agentEvent.type !== "observe") return false;
      const outcome = event.agentEvent.toolOutcome;
      return (
        outcome?.kind === "ok" &&
        outcome.name === "delegate_meal_logging" &&
        typeof outcome.data === "object" &&
        outcome.data !== null &&
        !Array.isArray(outcome.data) &&
        (outcome.data as { cached?: unknown }).cached === true
      );
    });
    expect(mealCalls).toBe(2);
    expect(cached).toHaveLength(1);
  });

  it("rejects a brief longer than the task limit before calling the model", async () => {
    const built = createDelegateHandlers({
      ctx: {
        adapter: {
          generate: async () => {
            throw new Error("model should not be called");
          },
        },
        ledger: createFactLedger(),
        artifacts: createArtifactStore(),
        parentSpanId: "parent",
      },
    });
    const handler = built.tools.get("delegate_meal_logging");
    if (!handler) throw new Error("missing meal logger");
    const outcome = await handler({ task: "x".repeat(DELEGATE_TASK_MAX_CHARS + 1) });
    if (typeof outcome === "string" || outcome.kind !== "ok") throw new Error("expected an ok outcome");
    const data = outcome.data;
    const record: Record<string, unknown> =
      data && typeof data === "object" && !Array.isArray(data) ? { ...data } : {};
    expect(record.status).toBe("failed");
    expect(String(record.reason ?? "")).toContain("brief rejected");
  });
});

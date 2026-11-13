import { describe, expect, it } from "vitest";
import { assembleContextV2 } from "@/agent/context/assemble";
import { delegateContextDigest } from "@/agent/context/toolDigest";
import { createArtifactStore } from "@/agent/orchestration/artifacts";
import { createDelegateHandlers, DELEGATE_TOOL_SCHEMAS } from "@/agent/orchestration/delegates";
import { createFactLedger } from "@/agent/orchestration/ledger";
import {
  orchestratorDimensionNote,
  readOrchestratorConfig,
} from "@/agent/runtime/orchestratorConfig";
import { consumeTurn, turn, type AnyTurnEvent } from "@/harness/turn";
import { Tracer } from "@/harness/tracer";
import type { ModelAdapter, ModelResponse, ToolCall } from "@/harness/types";

const USAGE = { promptTokens: 10, completionTokens: 2, totalTokens: 12 };

describe("orchestrator cost", () => {
  it("tells the planner to share the meal's response and let the runtime order it", () => {
    const planning = DELEGATE_TOOL_SCHEMAS.find((schema) => schema.function.name === "delegate_planning");
    expect(planning?.function.description).toContain("same response");
    expect(planning?.function.description).toContain("meal_logger");
  });

  it("shows a delegate result to the orchestrator as summary and fact ids", () => {
    const rendered = JSON.stringify({
      status: "ok",
      artifactId: "a1",
      summary: "燕麦 180 g",
      factIds: ["f1"],
      childModelCalls: [{ promptTokens: 50000 }],
      cached: true,
    });
    expect(delegateContextDigest("delegate_meal_logging", rendered)).toBe(
      JSON.stringify({ summary: "燕麦 180 g", factIds: ["f1"] }),
    );
    expect(delegateContextDigest("log_meal", rendered)).toBe(rendered);
  });

  it("counts this turn's transcript on context_assembled", async () => {
    const assembled = await assembleContextV2({
      pinned: { systemPrompt: "sys" },
      history: [],
      userInput: "问",
      transcript: [{ role: "tool", content: "x".repeat(40), tool_call_id: "t1" }],
    });
    const section = assembled.sections.find((item) => item.name === "transcript");
    expect(section?.tokens).toBeGreaterThan(0);
    expect(section?.overBudget).toBeUndefined();
  });

  it("reads the orchestrator tier and thinking from the environment", () => {
    expect(readOrchestratorConfig({})).toEqual({ tier: "flash", thinking: false });
    expect(readOrchestratorConfig({ NUTRIBUDDY_ORCHESTRATOR_TIER: "flash" })).toEqual({
      tier: "flash",
      thinking: false,
    });
    expect(readOrchestratorConfig({ NUTRIBUDDY_ORCHESTRATOR_THINKING: "on" })).toEqual({
      tier: "flash",
      thinking: true,
    });
    expect(
      readOrchestratorConfig({
        NUTRIBUDDY_ORCHESTRATOR_TIER: "pro",
        NUTRIBUDDY_ORCHESTRATOR_THINKING: "off",
      }),
    ).toEqual({ tier: "pro", thinking: false });
    expect(
      orchestratorDimensionNote(
        { tier: "flash", thinking: false },
        { tier: "pro", thinking: true },
      ),
    ).toContain("pro, thinking on → flash, thinking off");
  });

  it("runs an independent delegate beside a meal and holds planning until the meal finishes", async () => {
    const marks: { name: string; at: number }[] = [];
    let seq = 0;
    const call = (name: string, args: Record<string, unknown>): ToolCall => {
      seq += 1;
      return { id: `par-${seq}`, name, args };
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
                    proposalId: "p1",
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
        if (system.includes("You are the evidence_researcher")) {
          if (!tools.includes("sec-d")) {
            return reply({ toolCalls: [call("search_evidence", { query: "vitamin D" })] });
          }
          return reply({
            toolCalls: [
              call("return_artifact", {
                summary: "维生素 D 对骨骼有用",
                claims: [{ text: "维生素 D 对骨骼有用", factIds: [] }],
                citations: [{ sectionId: "sec-d", sourceId: "ods", docVersion: "2024" }],
              }),
            ],
          });
        }
        if (system.includes("You are the planner")) {
          marks.push({ name: "plan", at: Date.now() });
          return reply({
            toolCalls: [
              call("return_artifact", {
                summary: "晚饭照常",
                items: [{ label: "晚饭", detail: "照常", factIds: [] }],
              }),
            ],
          });
        }
        if (tools.length === 0) {
          return reply({
            toolCalls: [
              call("delegate_meal_logging", { task: "记下燕麦" }),
              call("delegate_evidence_research", { task: "维生素 D" }),
              call("delegate_planning", { task: "规划晚饭", dependsOn: ["meal_logger"] }),
            ],
          });
        }
        return reply({
          stop: true,
          toolCalls: [call("submit_answer", { prose: "已记下燕麦。维生素 D 对骨骼有用。", foodRefs: [], ruleRefs: [] })],
        });
      },
    };

    const ledger = createFactLedger();
    const artifacts = createArtifactStore();
    const built = createDelegateHandlers({
      ctx: { adapter, ledger, artifacts, parentSpanId: "parent" },
      logMeal: async (args) => {
        marks.push({ name: "meal-start", at: Date.now() });
        await new Promise((resolve) => setTimeout(resolve, 60));
        marks.push({ name: "meal-end", at: Date.now() });
        return {
          kind: "ok",
          data: {
            proposal_id: "p1",
            proposal: { id: "p1", food_name: "燕麦", portion_g: Number(args.portion_g), meal_type: "breakfast" },
          },
        };
      },
      searchEvidence: async () => {
        marks.push({ name: "evidence-start", at: Date.now() });
        await new Promise((resolve) => setTimeout(resolve, 60));
        marks.push({ name: "evidence-end", at: Date.now() });
        return [{ sectionId: "sec-d", sourceId: "ods", docVersion: "2024", text: "Vitamin D supports bone health." }];
      },
      citationRegistry: {
        async entries(sectionIds) {
          return sectionIds.map((sectionId) => ({
            sectionId,
            sourceId: "ods",
            docVersion: "2024",
            status: "active" as const,
          }));
        },
      },
      evidenceSet: { sourceVersion: "test", sectionIds: ["sec-d"] },
    });
    const events: AnyTurnEvent[] = [];
    const result = await consumeTurn(
      turn(
        { tag: "utterance", content: "记下燕麦并说明维生素 D，再规划晚饭" },
        {
          adapter,
          tracer: new Tracer(),
          tools: built.tools,
          toolSchemas: built.schemas,
          tier: "pro",
          thinking: false,
          agent: "orchestrator",
          spanId: "parent",
          ledger,
          artifacts,
        },
      ),
      (event) => events.push(event),
    );

    const at = (name: string) => marks.find((mark) => mark.name === name)?.at ?? 0;
    expect(result.stopReason === "end_turn" || result.stopReason === "write_proposal").toBe(true);
    expect(at("evidence-start")).toBeLessThan(at("meal-end"));
    expect(at("meal-start")).toBeLessThan(at("evidence-end"));
    expect(at("plan")).toBeGreaterThanOrEqual(at("meal-end"));
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(1);
  });
});

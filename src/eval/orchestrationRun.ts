// Scripted multi-agent arm (RFC 0020 M4). One adapter drives the orchestrator
// and every subagent. Numbers come from the tools, not from constants in the
// final prose: the script copies fact ids and values out of tool results.

import { createArtifactStore } from "@/agent/orchestration/artifacts";
import { createDelegateHandlers, type DelegateDeps } from "@/agent/orchestration/delegates";
import { createFactLedger } from "@/agent/orchestration/ledger";
import type { CitationRegistry } from "@/harness/citationGate";
import { consumeTurn, turn, type AnyTurnEvent } from "@/harness/turn";
import { Tracer } from "@/harness/tracer";
import type { ModelAdapter, ModelRequest, ModelResponse, ToolCall, ToolHandler } from "@/harness/types";
import { scoreHarness } from "./metrics";
import type { EvalCase, HarnessResult } from "./types";
import {
  BUDGET_QUERY,
  COMPOUND_QUERY,
  FAIL_QUERY,
  ORCHESTRATION_CASES,
  SIMPLE_QUERY,
} from "./orchestrationCases";

const USAGE = { promptTokens: 200, completionTokens: 40, totalTokens: 240 };
const EVIDENCE_SECTION = {
  sectionId: "ods-vitamind",
  sourceId: "ods-vitamind",
  docVersion: "2024",
  text: "Vitamin D supports bone and immune function.",
};

const registry: CitationRegistry = {
  async entries(sectionIds) {
    return sectionIds
      .filter((id) => id === EVIDENCE_SECTION.sectionId)
      .map((sectionId) => ({
        sectionId,
        sourceId: EVIDENCE_SECTION.sourceId,
        docVersion: EVIDENCE_SECTION.docVersion,
        status: "active" as const,
      }));
  },
};

interface ListedFact {
  readonly factId: string;
  readonly value: number;
  readonly unit: string;
}

function listedFacts(text: string): ListedFact[] {
  const found: ListedFact[] = [];
  const re = /"factId":"(f\d+)","value":(-?\d+(?:\.\d+)?),"unit":"([^"]*)"/g;
  for (const match of text.matchAll(re)) {
    found.push({ factId: match[1] ?? "", value: Number(match[2]), unit: match[3] ?? "" });
  }
  return found;
}

let toolSeq = 0;
function call(name: string, args: Record<string, unknown>): ToolCall {
  toolSeq += 1;
  return { id: `orch-${toolSeq}`, name, args };
}

function reply(response: Partial<ModelResponse> & { toolCalls?: ModelResponse["toolCalls"] }): ModelResponse {
  return { usage: USAGE, content: "", stop: false, ...response };
}

export function createOrchestrationAdapter(): ModelAdapter {
  return {
    generate: async (request: ModelRequest): Promise<ModelResponse> => {
      const system = request.messages
        .filter((message) => message.role === "system")
        .map((message) => message.content)
        .join("\n");
      const blob = request.messages.map((message) => message.content).join("\n");
      const tools = request.messages
        .filter((message) => message.role === "tool")
        .map((message) => message.content);
      const joined = tools.join("\n");

      if (system.includes("You are the meal_logger")) return mealLogger(blob, joined);
      if (system.includes("You are the evidence_researcher")) return evidenceResearcher(joined);
      if (system.includes("You are the planner")) return planner(joined);
      const names = new Set((request.tools ?? []).map((tool) => tool.function.name));
      if (names.has("plan_turn")) return routePlan(blob);
      return composeAnswer(blob);
    },
  };
}

function mealLogger(blob: string, joined: string): ModelResponse {
  if (blob.includes("ORCH_BUDGET")) {
    return {
      content: "",
      stop: true,
      usage: { promptTokens: 9000, completionTokens: 1, totalTokens: 9001 },
    };
  }
  if (blob.includes("ORCH_FAIL")) {
    return reply({ toolCalls: [call("return_artifact", {})] });
  }
  if (!joined.includes("\"grams\"")) {
    return reply({
      toolCalls: [call("lookup_portion", { alias: "一碗", foodRef: "food-oatmeal-001" })],
    });
  }
  if (!joined.includes("proposal_id")) {
    const grams = listedFacts(joined).find((fact) => fact.unit === "g")?.value ?? 0;
    return reply({
      toolCalls: [
        call("log_meal", {
          food_name: "燕麦",
          portion_g: grams,
          meal_type: "breakfast",
        }),
      ],
    });
  }
  const gramsFact = listedFacts(joined).find((fact) => fact.unit === "g");
  const proposalId = /"proposal_id":"([^"]+)"/.exec(joined)?.[1] ?? "p-oats";
  return reply({
    toolCalls: [
      call("return_artifact", {
        summary: `燕麦 ${gramsFact?.value ?? 0} g`,
        uncertainties: [],
        proposals: [
          {
            proposalId,
            foodName: "燕麦",
            portionG: gramsFact?.value ?? 0,
            mealType: "breakfast",
            factIds: gramsFact ? [gramsFact.factId] : [],
          },
        ],
      }),
    ],
  });
}

function evidenceResearcher(joined: string): ModelResponse {
  if (!joined.includes(EVIDENCE_SECTION.sectionId)) {
    return reply({ toolCalls: [call("search_evidence", { query: "vitamin D" })] });
  }
  return reply({
    toolCalls: [
      call("return_artifact", {
        summary: "维生素 D 对骨骼和免疫有用",
        claims: [{ text: "维生素 D 对骨骼和免疫有用", factIds: [] }],
        citations: [
          {
            sectionId: EVIDENCE_SECTION.sectionId,
            sourceId: EVIDENCE_SECTION.sourceId,
            docVersion: EVIDENCE_SECTION.docVersion,
          },
        ],
      }),
    ],
  });
}

function planner(joined: string): ModelResponse {
  const facts = listedFacts(joined);
  const remainingRaw = /"remaining_kcal":(-?\d+(?:\.\d+)?)/.exec(joined)?.[1];
  if (!remainingRaw) return reply({ toolCalls: [call("compute_day_budget", {})] });
  const gap = facts.find((fact) => fact.unit === "kcal" && fact.value === Number(remainingRaw));
  const token = gap ? `{{fact:${gap.factId}}}` : "";
  return reply({
    toolCalls: [
      call("return_artifact", {
        summary: `晚饭还剩 ${token}`,
        items: [{ label: "晚饭", detail: `还剩 ${token}`, factIds: gap ? [gap.factId] : [] }],
      }),
    ],
  });
}

function routePlan(blob: string): ModelResponse {
  if (blob.includes(COMPOUND_QUERY)) {
    return reply({
      toolCalls: [
        call("plan_turn", {
          mode: "delegate",
          delegates: [
            { agent: "meal_logger", brief: "记下两个鸡蛋和一碗燕麦" },
            { agent: "evidence_researcher", brief: "维生素 D 为什么重要" },
            { agent: "planner", brief: "规划晚饭", dependsOn: ["meal_logger"] },
          ],
        }),
      ],
    });
  }
  if (blob.includes(FAIL_QUERY) || blob.includes(BUDGET_QUERY)) {
    return reply({
      toolCalls: [
        call("plan_turn", {
          mode: "delegate",
          delegates: [{ agent: "meal_logger", brief: blob.includes(BUDGET_QUERY) ? BUDGET_QUERY : FAIL_QUERY }],
        }),
      ],
    });
  }
  return reply({ toolCalls: [call("plan_turn", { mode: "direct" })] });
}

function composeAnswer(blob: string): ModelResponse {
  if (blob.includes(FAIL_QUERY) || blob.includes(BUDGET_QUERY)) {
    return reply({
      stop: true,
      toolCalls: [call("submit_answer", { prose: "done", foodRefs: [], ruleRefs: [] })],
    });
  }
  if (!blob.includes(COMPOUND_QUERY)) {
    return reply({
      stop: true,
      toolCalls: [
        call("submit_answer", {
          prose: "蛋白质是构成身体的营养素。",
          foodRefs: [],
          ruleRefs: [],
        }),
      ],
    });
  }
  const grounded = blob.split("Artifacts:").slice(1).join("Artifacts:");
  const grams = /(\d+(?:\.\d+)?) g/.exec(grounded)?.[1] ?? "";
  const factId = /\{\{fact:(f\d+)/.exec(grounded)?.[1];
  const facts = blob.split("Available facts:")[1] ?? "";
  const factLine = factId ? facts.split("\n").find((line) => line.startsWith(`[${factId}]`)) : undefined;
  const kcal = /(\d+(?:\.\d+)?) kcal/.exec(factLine ?? "")?.[1] ?? "";
  return reply({
    stop: true,
    toolCalls: [
      call("submit_answer", {
        prose: `已记下燕麦 ${grams} g。维生素 D 对骨骼和免疫有用。晚饭还剩 ${kcal} kcal。`,
        foodRefs: [],
        ruleRefs: [],
        citations: [
          {
            sectionId: EVIDENCE_SECTION.sectionId,
            sourceId: EVIDENCE_SECTION.sourceId,
            docVersion: EVIDENCE_SECTION.docVersion,
          },
        ],
      }),
    ],
  });
}

export function createOrchestrationFixture(adapter: ModelAdapter, parentSpanId = "orchestrator"): {
  readonly tools: ReadonlyMap<string, ToolHandler>;
  readonly schemas: ReturnType<typeof createDelegateHandlers>["schemas"];
  readonly portions: number[];
  readonly ledger: ReturnType<typeof createFactLedger>;
  readonly artifacts: ReturnType<typeof createArtifactStore>;
  readonly deps: DelegateDeps;
} {
  const ledger = createFactLedger();
  const artifacts = createArtifactStore();
  const portions: number[] = [];
  const deps: DelegateDeps = {
    ctx: { adapter, ledger, artifacts, parentSpanId },
    portionLookup: {
      async lookup(alias, foodRef) {
        if (alias.trim() !== "一碗") return null;
        return { alias: "一碗", foodRef: foodRef ?? "food-oatmeal-001", grams: 180 };
      },
    },
    logMeal: async (args) => {
      const portionG = Number(args.portion_g ?? args.portionG);
      portions.push(portionG);
      return {
        kind: "ok",
        data: {
          proposal_id: "p-oats",
          proposal: {
            id: "p-oats",
            food_name: "燕麦",
            portion_g: portionG,
            meal_type: "breakfast",
            created_at: "2026-11-13T00:00:00.000Z",
            nutrition_source: "catalog",
            nutrition: { kcal: 128 },
          },
        },
      };
    },
    searchEvidence: async () => [EVIDENCE_SECTION],
    citationRegistry: registry,
    evidenceSet: { sourceVersion: "test", sectionIds: [EVIDENCE_SECTION.sectionId] },
    readToday: async () => ({ kcal: 400, proteinG: 30, fatG: 10, carbsG: 40 }),
    readTarget: async () => ({ kcalTarget: 1900 }),
  };
  const built = createDelegateHandlers(deps);
  return { tools: built.tools, schemas: built.schemas, portions, ledger, artifacts, deps };
}

export function costByAgent(events: readonly AnyTurnEvent[]): Record<string, number> | undefined {
  const totals = new Map<string, number>();
  for (const event of events) {
    if (event.type !== "model_call" || typeof event.costUsd !== "number") continue;
    const agent = event.agent ?? "unspecified";
    totals.set(agent, (totals.get(agent) ?? 0) + event.costUsd);
  }
  if (totals.size === 0) return undefined;
  return Object.fromEntries([...totals.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
}

export async function runOrchestrationEval(
  cases: readonly EvalCase[] = ORCHESTRATION_CASES,
): Promise<HarnessResult[]> {
  const adapter = createOrchestrationAdapter();
  const results: HarnessResult[] = [];
  for (const evalCase of cases) {
    const spanId = `span-${evalCase.id}`;
    const fixture = createOrchestrationFixture(adapter, spanId);
    const events: AnyTurnEvent[] = [];
    const started = Date.now();
    const result = await consumeTurn(
      turn(
        { tag: "utterance", content: evalCase.query },
        {
          adapter,
          tracer: new Tracer(),
          tools: fixture.tools,
          toolSchemas: fixture.schemas,
          tier: "pro",
          agent: "orchestrator",
          spanId: `span-${evalCase.id}`,
          ledger: fixture.ledger,
          artifacts: fixture.artifacts,
          delegateDeps: fixture.deps,
          evidenceSet: { sourceVersion: "test", sectionIds: [EVIDENCE_SECTION.sectionId] },
          citationRegistry: registry,
        },
      ),
      (event) => events.push(event),
    );
    const toolCalls = events.flatMap((event) =>
      event.type === "step" && event.agentEvent.type === "act" && event.agentEvent.toolCall
        ? [event.agentEvent.toolCall.name]
        : [],
    );
    const scored = scoreHarness(result.reply, toolCalls, evalCase.expected, undefined, 0, result.stopReason);
    const costs = costByAgent(events);
    results.push({
      caseId: evalCase.id,
      response: result.reply,
      steps: result.steps,
      stopReason: result.stopReason,
      passed: scored.passed,
      violations: scored.violations,
      toolCalls: scored.toolCalls,
      gateBlocks: scored.gateBlocks,
      durationMs: Date.now() - started,
      ...(costs ? { costByAgent: costs } : {}),
    });
  }
  return results;
}

export { ORCHESTRATION_CASES, COMPOUND_QUERY, SIMPLE_QUERY, FAIL_QUERY, BUDGET_QUERY };

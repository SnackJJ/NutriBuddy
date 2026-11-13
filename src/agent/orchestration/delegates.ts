// The orchestrator sees three tools. Each one runs a subagent and returns only
// an artifact id, a summary, and the fact ids the artifact cites.

import { z } from "zod";
import { checkCitations } from "@/harness/citationGate";
import { checkNumericProvenance } from "@/harness/numericProvenanceGate";
import type { CitationRegistry } from "@/harness/citationGate";
import { LOG_MEAL_SCHEMA } from "@/harness/logMeal";
import type { TurnEvidenceSet } from "@/harness/turn";
import { computeRemaining } from "@/lib/todayTotals";
import type { HandlerOutcome, JsonValue } from "@/harness/toolOutcome";
import type { ToolHandler, ToolSchema } from "@/harness/types";
import type { PortionLookup } from "./portionLookup";
import { runSubagent, type ChildModelCall, type SubagentContext, type SubagentSpec } from "./runSubagent";

const BUDGET = { maxSteps: 6, maxTokens: 8000 };

const mealArtifact = z.object({
  summary: z.string(),
  uncertainties: z.array(z.string()),
  proposals: z.array(
    z.object({
      proposalId: z.string(),
      foodName: z.string(),
      portionG: z.number(),
      factIds: z.array(z.string()),
      mealType: z.string().optional(),
    }),
  ),
});

const evidenceArtifact = z.object({
  summary: z.string(),
  claims: z.array(z.object({ text: z.string(), factIds: z.array(z.string()) })),
  citations: z.array(
    z.object({
      sectionId: z.string(),
      sourceId: z.string(),
      docVersion: z.string(),
      quote: z.string().optional(),
    }),
  ),
});

const planArtifact = z.object({
  summary: z.string(),
  items: z.array(
    z.object({
      label: z.string(),
      detail: z.string(),
      factIds: z.array(z.string()),
    }),
  ),
});

const brief = z.object({ task: z.string() });

function schema(
  name: string,
  description: string,
  parameters?: {
    readonly properties?: Readonly<Record<string, { readonly type: string; readonly description?: string }>>;
    readonly required?: readonly string[];
  },
): ToolSchema {
  return {
    type: "function",
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties: parameters?.properties ?? {},
        required: [...(parameters?.required ?? [])],
        additionalProperties: true,
      },
    },
  };
}

export const DELEGATE_TOOL_SCHEMAS: readonly ToolSchema[] = [
  schema("delegate_meal_logging", "Log foods the user ate. Returns a proposal artifact. Does not commit."),
  schema("delegate_evidence_research", "Find corpus citations for a why-question. Returns claims and citations."),
  schema("delegate_planning", "Plan a meal from today's intake and the user's target. Every number cites a fact id."),
];

export interface DelegateDeps {
  readonly ctx: SubagentContext;
  readonly portionLookup?: PortionLookup;
  readonly logMeal?: ToolHandler;
  readonly queryCatalog?: ToolHandler;
  readonly searchEvidence?: (query: string) => Promise<readonly { readonly sectionId: string; readonly sourceId: string; readonly docVersion: string; readonly text: string }[]>;
  readonly citationRegistry?: CitationRegistry;
  readonly evidenceSet?: TurnEvidenceSet;
  readonly readToday?: () => Promise<{ readonly kcal: number; readonly proteinG: number; readonly fatG: number; readonly carbsG: number }>;
  readonly readTarget?: () => Promise<{ readonly kcalTarget: number | null }>;
}

function ok(data: JsonValue): HandlerOutcome {
  return { kind: "ok", data };
}

function toolError(message: string): HandlerOutcome {
  return { kind: "typed_error", message, data: null };
}

function mealTools(deps: DelegateDeps): { tools: Map<string, ToolHandler>; schemas: ToolSchema[] } {
  const tools = new Map<string, ToolHandler>();
  const schemas: ToolSchema[] = [];
  tools.set("lookup_portion", async (args) => {
    if (!deps.portionLookup) return toolError("portion dictionary unavailable");
    const hit = await deps.portionLookup.lookup(String(args.alias ?? ""), args.foodRef ? String(args.foodRef) : undefined);
    if (!hit) return toolError(`no portion alias for ${String(args.alias ?? "")}`);
    return ok({ alias: hit.alias, foodRef: hit.foodRef, grams: hit.grams });
  });
  schemas.push(
    schema("lookup_portion", "Read the user's portion dictionary. Returns grams.", {
      properties: {
        alias: { type: "string", description: "Household measure, for example 一碗." },
        foodRef: { type: "string", description: "Catalog food id the alias belongs to." },
      },
      required: ["alias"],
    }),
  );
  if (deps.queryCatalog) {
    tools.set("query_catalog", deps.queryCatalog);
    schemas.push(schema("query_catalog", "Look up catalog nutrition."));
  }
  if (deps.logMeal) {
    tools.set("log_meal", deps.logMeal);
    schemas.push(LOG_MEAL_SCHEMA);
  }
  return { tools, schemas };
}

function evidenceTools(deps: DelegateDeps): {
  tools: Map<string, ToolHandler>;
  schemas: ToolSchema[];
  found: string[];
} {
  const found: string[] = [];
  const tools = new Map<string, ToolHandler>();
  tools.set("search_evidence", async (args) => {
    if (!deps.searchEvidence) return toolError("retrieval unavailable");
    const hits = await deps.searchEvidence(String(args.query ?? ""));
    for (const hit of hits) found.push(hit.sectionId);
    return ok({
      hits: hits.map((hit) => ({
        sectionId: hit.sectionId,
        sourceId: hit.sourceId,
        docVersion: hit.docVersion,
        text: hit.text,
      })),
    });
  });
  return {
    tools,
    schemas: [
      schema("search_evidence", "Hybrid retrieval. Cite only section ids this tool returned.", {
        properties: { query: { type: "string" } },
        required: ["query"],
      }),
    ],
    found,
  };
}

function plannerTools(deps: DelegateDeps): { tools: Map<string, ToolHandler>; schemas: ToolSchema[] } {
  const tools = new Map<string, ToolHandler>();
  tools.set("today_intake", async () => {
    if (!deps.readToday) return toolError("today's intake is unavailable");
    const today = await deps.readToday();
    return ok({
      kcal: today.kcal,
      protein_g: today.proteinG,
      fat_g: today.fatG,
      carbs_g: today.carbsG,
    });
  });
  tools.set("read_target", async () => {
    if (!deps.readTarget) return toolError("the calorie target is unavailable");
    const target = await deps.readTarget();
    if (target.kcalTarget === null) return toolError("no calorie target on the profile");
    return ok({ kcal: target.kcalTarget });
  });
  tools.set("goal_gap", async (args) => {
    const ledger = deps.ctx.ledger;
    const consumed = ledger.get(String(args.consumedFactId ?? ""));
    const target = ledger.get(String(args.targetFactId ?? ""));
    if (!consumed || !target) return toolError("goal_gap needs fact ids that are already in the ledger");
    const remaining = computeRemaining(
      { kcal: consumed.value, proteinG: 0, fatG: 0, carbsG: 0 },
      { kcalTarget: target.value, proteinTargetG: null, fatTargetG: null, carbsTargetG: null },
    );
    if (remaining.kcal === null) return toolError("could not subtract the target");
    return ok({ kcal: remaining.kcal });
  });
  if (deps.queryCatalog) tools.set("query_catalog", deps.queryCatalog);
  return {
    tools,
    schemas: [
      schema("today_intake", "Today's consumed macros from the ledger."),
      schema("read_target", "The profile calorie target."),
      schema("goal_gap", "Subtract two kcal facts. Pass consumedFactId and targetFactId.", {
        properties: {
          consumedFactId: { type: "string" },
          targetFactId: { type: "string" },
        },
        required: ["consumedFactId", "targetFactId"],
      }),
      ...(deps.queryCatalog ? [schema("query_catalog", "Catalog lookup.")] : []),
    ],
  };
}

function mealSpec(deps: DelegateDeps): SubagentSpec<z.infer<typeof mealArtifact>> {
  const built = mealTools(deps);
  return {
    name: "meal_logger",
    briefSchema: brief,
    artifactSchema: mealArtifact,
    tier: "flash",
    budget: BUDGET,
    tools: built.tools,
    toolSchemas: built.schemas,
    systemPrompt:
      "You are the meal_logger. Search the catalog, read the portion dictionary for household words, and call log_meal so the result is a proposal. Never invent grams.",
    validate: (artifact, ledger) => {
      const prose = artifact.proposals.map((proposal) => `${proposal.portionG} g`).join(" ");
      const ids = artifact.proposals.flatMap((proposal) => proposal.factIds);
      const check = checkNumericProvenance({
        output: { prose, foodRefs: [], ruleRefs: [] },
        observations: [],
        facts: ledger.all().filter((fact) => ids.includes(fact.factId)),
      });
      return check.passed ? null : check.reasons.join(" ");
    },
  };
}

function evidenceSpec(deps: DelegateDeps): SubagentSpec<z.infer<typeof evidenceArtifact>> {
  const built = evidenceTools(deps);
  return {
    name: "evidence_researcher",
    briefSchema: brief,
    artifactSchema: evidenceArtifact,
    tier: "flash",
    budget: BUDGET,
    tools: built.tools,
    toolSchemas: built.schemas,
    systemPrompt:
      "You are the evidence_researcher. Call search_evidence and cite only sections it returned. Claims do not invent numbers.",
    validate: async (artifact) => {
      if (!deps.citationRegistry) return "citation registry unavailable";
      let entries;
      try {
        entries = await deps.citationRegistry.entries(artifact.citations.map((citation) => citation.sectionId));
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
      const allowed = new Set(built.found);
      for (const citation of artifact.citations) {
        if (!allowed.has(citation.sectionId)) return `citation ${citation.sectionId} was not retrieved`;
      }
      const check = checkCitations({
        output: { prose: artifact.summary, foodRefs: [], ruleRefs: [], citations: artifact.citations },
        evidenceSet: { sourceVersion: deps.evidenceSet?.sourceVersion ?? "subagent", sectionIds: [...allowed] },
        entries,
      });
      return check.passed ? null : check.reasons.join(" ");
    },
  };
}

function planSpec(deps: DelegateDeps): SubagentSpec<z.infer<typeof planArtifact>> {
  const built = plannerTools(deps);
  return {
    name: "planner",
    briefSchema: brief,
    artifactSchema: planArtifact,
    tier: "flash",
    budget: BUDGET,
    tools: built.tools,
    toolSchemas: built.schemas,
    systemPrompt:
      "You are the planner. Read today's intake and the target, call goal_gap, and cite those fact ids in the plan. Do not write a number that is not a fact.",
  };
}

export interface DelegateBundle {
  readonly tools: ReadonlyMap<string, ToolHandler>;
  readonly schemas: readonly ToolSchema[];
}

function pack(result: Awaited<ReturnType<typeof runSubagent>>): HandlerOutcome {
  const childModelCalls = JSON.parse(JSON.stringify(result.childModelCalls)) as JsonValue;
  if (result.status === "failed") {
    return ok({ status: "failed", reason: result.reason, childModelCalls });
  }
  return ok({
    status: "ok",
    artifactId: result.artifactId,
    summary: result.summary,
    factIds: [...result.factIds],
    childModelCalls,
  });
}

export function createDelegateHandlers(deps: DelegateDeps): DelegateBundle {
  const tools = new Map<string, ToolHandler>([
    ["delegate_meal_logging", async (args) => pack(await runSubagent(mealSpec(deps), { task: String(args.task ?? "") }, deps.ctx))],
    ["delegate_evidence_research", async (args) => pack(await runSubagent(evidenceSpec(deps), { task: String(args.task ?? "") }, deps.ctx))],
    ["delegate_planning", async (args) => pack(await runSubagent(planSpec(deps), { task: String(args.task ?? "") }, deps.ctx))],
  ]);
  return { tools, schemas: DELEGATE_TOOL_SCHEMAS };
}

export type { ChildModelCall };

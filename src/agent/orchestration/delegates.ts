// The orchestrator sees three tools. Each one runs a subagent and returns only
// an artifact id, a summary, and the fact ids the artifact cites.

import { z } from "zod";
import { checkCitations } from "@/harness/citationGate";
import { checkNumericProvenance, extractNumbersFromProse } from "@/harness/numericProvenanceGate";
import type { CitationRegistry } from "@/harness/citationGate";
import { LOG_MEAL_SCHEMA } from "@/harness/logMeal";
import type { TurnEvidenceSet } from "@/harness/turn";
import { computeRemaining } from "@/lib/todayTotals";
import type { HandlerOutcome, JsonValue } from "@/harness/toolOutcome";
import type { ToolHandler, ToolSchema } from "@/harness/types";
import type { PortionLookup } from "./portionLookup";
import { createDelegateCache, normalizeBrief, type DelegateCache } from "./delegateCache";
import { groundClaimNumbers } from "./citationFacts";
import { formatFactLine } from "./factText";
import type { FactLedger } from "./ledger";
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

/** A brief names the task. It is not a place to copy the conversation. */
export const DELEGATE_TASK_MAX_CHARS = 400;

const brief = z.object({
  task: z.string().min(1).max(DELEGATE_TASK_MAX_CHARS),
  dependsOn: z.array(z.string()).optional(),
});

const DELEGATE_PARAMETERS = {
  properties: {
    task: {
      type: "string",
      maxLength: DELEGATE_TASK_MAX_CHARS,
      description:
        "One sentence naming the task. Do not restate the conversation, the user's numbers, or earlier tool results.",
    },
    dependsOn: {
      type: "array",
      description:
        'Agent names this call must wait for. delegate_planning sets ["meal_logger"] when the plan uses the meal logged in this turn. Omit it when the call is independent.',
    },
  },
  required: ["task"],
};

function schema(
  name: string,
  description: string,
  parameters?: {
    readonly properties?: Readonly<
      Record<string, { readonly type: string; readonly description?: string; readonly maxLength?: number }>
    >;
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
  schema(
    "delegate_meal_logging",
    "Log foods the user ate. Returns a proposal artifact. Does not commit. Independent of the other delegates. Emit it in the same response as any other independent delegate.",
    DELEGATE_PARAMETERS,
  ),
  schema(
    "delegate_evidence_research",
    "Find corpus citations for a why-question. Returns claims and citations. Independent of the other delegates. Emit it in the same response as any other independent delegate.",
    DELEGATE_PARAMETERS,
  ),
  schema(
    "delegate_planning",
    'Plan a meal from today\'s intake and the user\'s target. Every number cites a fact id. When the plan uses the meal logged in this turn, emit this in the same response as delegate_meal_logging and set dependsOn to ["meal_logger"]. The runtime runs it after that meal. Do not wait for a later round.',
    DELEGATE_PARAMETERS,
  ),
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
  texts: Map<string, string>;
} {
  const found: string[] = [];
  const texts = new Map<string, string>();
  const tools = new Map<string, ToolHandler>();
  tools.set("search_evidence", async (args) => {
    if (!deps.searchEvidence) return toolError("retrieval unavailable");
    const hits = await deps.searchEvidence(String(args.query ?? ""));
    for (const hit of hits) {
      found.push(hit.sectionId);
      texts.set(hit.sectionId, hit.text);
    }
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
    texts,
  };
}

function pendingProposalKcal(ledger: FactLedger): number {
  let sum = 0;
  for (const fact of ledger.all()) {
    if (fact.column === "kcal" && fact.source.startsWith("log_meal")) sum += fact.value;
  }
  return sum;
}

function plannerTools(deps: DelegateDeps): { tools: Map<string, ToolHandler>; schemas: ToolSchema[] } {
  const tools = new Map<string, ToolHandler>();
  tools.set("compute_day_budget", async () => {
    if (!deps.readToday) return toolError("today's intake is unavailable");
    if (!deps.readTarget) return toolError("the calorie target is unavailable");
    const today = await deps.readToday();
    const target = await deps.readTarget();
    if (target.kcalTarget === null) return toolError("no calorie target on the profile");
    const pending = pendingProposalKcal(deps.ctx.ledger);
    const consumed = today.kcal + pending;
    const remaining = computeRemaining(
      { kcal: consumed, proteinG: 0, fatG: 0, carbsG: 0 },
      { kcalTarget: target.kcalTarget, proteinTargetG: null, fatTargetG: null, carbsTargetG: null },
    );
    if (remaining.kcal === null) return toolError("could not subtract the target");
    return ok({
      target_kcal: target.kcalTarget,
      consumed_kcal: consumed,
      pending_kcal: pending,
      remaining_kcal: remaining.kcal,
    });
  });
  if (deps.queryCatalog) tools.set("query_catalog", deps.queryCatalog);
  return {
    tools,
    schemas: [
      schema(
        "compute_day_budget",
        "Profile target, today's log, this turn's unconfirmed meal, and the kcal still left. Each figure is registered as a fact.",
      ),
      ...(deps.queryCatalog ? [schema("query_catalog", "Catalog lookup.")] : []),
    ],
  };
}

const FACT_PLACEHOLDER = /\{\{fact:(f\d+)(?:\|\d+)?\}\}/g;

function planNumbersAreFactIds(
  artifact: z.infer<typeof planArtifact>,
  ledger: FactLedger,
): string | null {
  const texts = [artifact.summary, ...artifact.items.flatMap((item) => [item.label, item.detail])];
  for (const id of artifact.items.flatMap((item) => item.factIds)) {
    if (!ledger.get(id)) return `plan fact ${id} is not in the ledger`;
  }
  for (const text of texts) {
    for (const match of text.matchAll(FACT_PLACEHOLDER)) {
      const id = match[1] ?? "";
      if (!ledger.get(id)) return `plan fact ${id} is not in the ledger`;
    }
    const bare = text.replace(FACT_PLACEHOLDER, " ");
    const literals = extractNumbersFromProse(bare);
    const first = literals[0];
    if (first) return `plan number ${first.raw} must be a fact id`;
  }
  return null;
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
      "You are the evidence_researcher. Call search_evidence and cite only sections it returned. A number in a claim must appear with the same unit in a cited section.",
    ground: (artifact, ledger, scope) =>
      groundClaimNumbers(artifact.claims, artifact.citations, built.texts, ledger, scope),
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
      "You are the planner. Call compute_day_budget. Cite its fact ids. Write a quantity as {{fact:id}} or list the id in factIds. Do not type a number.",
    validate: planNumbersAreFactIds,
  };
}

export interface DelegateBundle {
  readonly tools: ReadonlyMap<string, ToolHandler>;
  readonly schemas: readonly ToolSchema[];
}

function pack(
  result: Awaited<ReturnType<typeof runSubagent>>,
  cached: boolean,
  ledger: DelegateDeps["ctx"]["ledger"],
): HandlerOutcome {
  const childModelCalls = JSON.parse(JSON.stringify(result.childModelCalls)) as JsonValue;
  if (result.status === "failed") {
    return ok({ status: "failed", reason: result.reason, childModelCalls });
  }
  const facts = result.factIds.flatMap((id) => {
    const fact = ledger.get(id);
    return fact ? [formatFactLine(fact)] : [];
  });
  return ok({
    status: "ok",
    artifactId: result.artifactId,
    summary: result.summary,
    factIds: [...result.factIds],
    ...(facts.length > 0 ? { facts } : {}),
    childModelCalls,
    ...(cached ? { cached: true } : {}),
  });
}

async function dispatch<Artifact>(
  agent: string,
  spec: SubagentSpec<Artifact>,
  args: Readonly<Record<string, unknown>>,
  deps: DelegateDeps,
  cache: DelegateCache,
): Promise<HandlerOutcome> {
  const normalized = normalizeBrief(args);
  const ran = await cache.run(agent, normalized, async () => {
    const result = await runSubagent(spec, { task: normalized.task, dependsOn: [...normalized.dependsOn] }, deps.ctx);
    const stored =
      result.status === "ok"
        ? deps.ctx.artifacts.list().find((item) => item.artifactId === result.artifactId)
        : undefined;
    return { result, stored };
  });
  if (ran.cached && ran.result.status === "ok") {
    const stored = cache.recall(ran.result.artifactId);
    if (stored) deps.ctx.artifacts.put(stored);
  }
  return pack(ran.result, ran.cached && ran.result.status === "ok", deps.ctx.ledger);
}

export function createDelegateHandlers(deps: DelegateDeps): DelegateBundle {
  const cache = createDelegateCache();
  const tools = new Map<string, ToolHandler>([
    ["delegate_meal_logging", (args) => dispatch("meal_logger", mealSpec(deps), args, deps, cache)],
    ["delegate_evidence_research", (args) => dispatch("evidence_researcher", evidenceSpec(deps), args, deps, cache)],
    ["delegate_planning", (args) => dispatch("planner", planSpec(deps), args, deps, cache)],
  ]);
  return { tools, schemas: DELEGATE_TOOL_SCHEMAS };
}

async function runSpec<Artifact>(
  spec: SubagentSpec<Artifact>,
  brief: string,
  deps: DelegateDeps,
): Promise<HandlerOutcome> {
  const result = await runSubagent(spec, { task: brief }, deps.ctx);
  return pack(result, false, deps.ctx.ledger);
}

export async function runAgent(
  agent: "meal_logger" | "evidence_researcher" | "planner",
  brief: string,
  deps: DelegateDeps,
): Promise<HandlerOutcome> {
  try {
    if (agent === "meal_logger") return await runSpec(mealSpec(deps), brief, deps);
    if (agent === "evidence_researcher") return await runSpec(evidenceSpec(deps), brief, deps);
    return await runSpec(planSpec(deps), brief, deps);
  } catch (error) {
    return ok({
      status: "failed",
      reason: error instanceof Error ? error.message : String(error),
      childModelCalls: [],
    });
  }
}

export type { ChildModelCall };

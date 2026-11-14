// Subagent specs. A validated plan runs them. The model does not see delegate tools.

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
import { groundClaimNumbers } from "./citationFacts";
import { formatFactLine, numericRewriteHints } from "./factText";
import type { FactLedger } from "./ledger";
import { runSubagent, type ChildModelCall, type SubagentContext, type SubagentSpec } from "./runSubagent";

/**
 * Prompt cap is 24_000 tokens. A 2026-11-15 deepseek smoke reached an evidence
 * prompt of 11,567 tokens after one search result (~6.6k); 24_000 fits that
 * prompt and one more tool result.
 *
 * Completion cap is 8_000 tokens, summed across the subagent's calls. That
 * smoke spent 1,144 (meal_logger), 2,454 (evidence_researcher; one completion
 * was 2,239) and 1,531 (planner). Each step resends the prompt, so a cap on
 * totalTokens counted the same prompt again on every call.
 */
export const SUBAGENT_BUDGET = { maxSteps: 6, maxPromptTokens: 24_000, maxCompletionTokens: 8_000 };

const mealArtifact = z.object({
  summary: z.string(),
  uncertainties: z.array(z.string()),
  proposals: z
    .array(
      z.object({
        proposalId: z.string(),
        foodName: z.string(),
        portionG: z.number(),
        factIds: z.array(z.string()),
        mealType: z.string().optional(),
      }),
    )
    .min(1),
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
const BRIEF_MAX_CHARS = 400;

const brief = z.object({
  task: z.string().min(1).max(BRIEF_MAX_CHARS),
});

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
    if (first) {
      const unit = first.unit ? ` ${first.unit}` : "";
      const reasons = [
        `Ungrounded numeric fact: "${first.raw}" (value ${first.value}${unit}) does not trace to any fact ledger entry.`,
      ];
      const hints = numericRewriteHints(reasons, ledger.all());
      return hints.length > 0 ? hints : `plan number ${first.raw} must be a fact id`;
    }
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
    budget: SUBAGENT_BUDGET,
    tools: built.tools,
    toolSchemas: built.schemas,
    systemPrompt:
      "You are the meal_logger. Look up each household portion, call log_meal with those grams, and copy every result into proposals (proposal_id, food_name, portion_g, and the portion fact id). proposals must not be empty. In the summary, write a quantity as {{fact:id}}. Do not type the digits.",
    validate: (artifact, ledger) => {
      const prose = artifact.proposals.map((proposal) => `${proposal.portionG} g`).join(" ");
      const ids = artifact.proposals.flatMap((proposal) => proposal.factIds);
      const check = checkNumericProvenance({
        output: { prose, foodRefs: [], ruleRefs: [] },
        observations: [],
        facts: ledger.all().filter((fact) => ids.includes(fact.factId)),
      });
      if (check.passed) return null;
      const hints = numericRewriteHints(check.reasons, ledger.all());
      return hints.length > 0 ? `${check.reasons.join(" ")}\n${hints}` : check.reasons.join(" ");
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
    budget: SUBAGENT_BUDGET,
    tools: built.tools,
    toolSchemas: built.schemas,
    systemPrompt:
      "You are the evidence_researcher. Call search_evidence and cite only sections it returned. A number in a claim must appear with the same unit in a cited section. If it does not, use a number the error lists, or remove the number.",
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
    budget: SUBAGENT_BUDGET,
    tools: built.tools,
    toolSchemas: built.schemas,
    systemPrompt:
      "You are the planner. Call compute_day_budget once, then return_artifact. Cite a kcal figure only as {{fact:id}} from that result. Do not type a digit or a gram weight; this tool has no portion facts. Name foods without amounts. If a number is rejected, delete it.",
    validate: planNumbersAreFactIds,
  };
}

function pack(
  result: Awaited<ReturnType<typeof runSubagent>>,
  ledger: DelegateDeps["ctx"]["ledger"],
): HandlerOutcome {
  const childModelCalls = JSON.parse(JSON.stringify(result.childModelCalls)) as JsonValue;
  const childSteps = JSON.parse(JSON.stringify(result.childSteps)) as JsonValue;
  if (result.status === "failed") {
    return ok({ status: "failed", reason: result.reason, childModelCalls, childSteps });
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
    childSteps,
  });
}

async function runSpec<Artifact>(
  spec: SubagentSpec<Artifact>,
  task: string,
  deps: DelegateDeps,
): Promise<HandlerOutcome> {
  const result = await runSubagent(spec, { task }, deps.ctx);
  return pack(result, deps.ctx.ledger);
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
      childSteps: [],
    });
  }
}

export type { ChildModelCall };

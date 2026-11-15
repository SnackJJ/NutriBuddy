// One subagent is a fresh pi agent: its own system prompt, its own tools, none
// of the orchestrator's history. It stops by calling return_artifact. A schema
// miss is fed back as a tool error. Running out of steps or tokens, or never
// producing an artifact that validates, is fail-closed.

import { randomUUID } from "node:crypto";
import { z, type ZodType } from "zod";
import { runWithPi } from "@/agent/runtime/piLoop";
import { checkNumericProvenance } from "@/harness/numericProvenanceGate";
import { Tracer } from "@/harness/tracer";
import type { AgentEvent, ModelAdapter, ModelTier, ModelUsage, ToolHandler, ToolSchema } from "@/harness/types";
import type { HandlerOutcome } from "@/harness/toolOutcome";
import { createArtifactStore, type ArtifactStore, type StoredArtifact } from "./artifacts";
import { numericRewriteHints } from "./factText";
import { registerToolFacts, withFactIds } from "./facts";
import type { FactLedger } from "./ledger";

export interface SubagentBudget {
  readonly maxSteps: number;
  /** Largest prompt, in provider tokens, accepted for one model call. */
  readonly maxPromptTokens: number;
  /** Completion tokens summed across this subagent's model calls. */
  readonly maxCompletionTokens: number;
}

export interface SubagentSpec<Artifact> {
  readonly name: string;
  readonly briefSchema: ZodType<unknown>;
  readonly artifactSchema: ZodType<Artifact>;
  readonly systemPrompt: string;
  readonly tools: ReadonlyMap<string, ToolHandler>;
  readonly toolSchemas: readonly ToolSchema[];
  readonly tier: ModelTier;
  readonly budget: SubagentBudget;
  /** Extra check after zod. Return a reason to reject the artifact. */
  readonly validate?: (artifact: Artifact, ledger: FactLedger) => Promise<string | null> | string | null;
  /**
   * Register facts the artifact is allowed to cite, before the numeric check.
   * Return a reason to reject the artifact without writing those facts.
   */
  readonly ground?: (
    artifact: Artifact,
    ledger: FactLedger,
    scope: { readonly agent: string; readonly spanId: string },
  ) => Promise<string | null> | string | null;
}

/** One tool call or tool result from the subagent, stamped with its span. */
export interface ChildStep {
  readonly agent: string;
  readonly spanId: string;
  readonly parentSpanId: string;
  readonly agentEvent: AgentEvent;
}

export interface ChildModelCall {
  readonly agent: string;
  readonly spanId: string;
  readonly parentSpanId: string;
  readonly model: ModelTier;
  readonly thinking: boolean;
  readonly latencyMs: number;
  readonly costUsd: number | null;
  readonly usage: ModelUsage | null;
}

export type SubagentResult =
  | {
      readonly status: "ok";
      readonly artifactId: string;
      readonly summary: string;
      readonly factIds: readonly string[];
      readonly childModelCalls: readonly ChildModelCall[];
      readonly childSteps: readonly ChildStep[];
    }
  | {
      readonly status: "failed";
      readonly reason: string;
      readonly childModelCalls: readonly ChildModelCall[];
      readonly childSteps: readonly ChildStep[];
    };

export interface SubagentContext {
  readonly adapter: ModelAdapter;
  readonly ledger: FactLedger;
  readonly parentSpanId: string;
  readonly artifacts: ArtifactStore;
  readonly userId?: string;
}

const RETURN_ARTIFACT = "return_artifact";

function artifactParameters(schema: ZodType<unknown>): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

function estimateTokens(messages: readonly { content?: string }[]): number {
  const chars = messages.reduce((sum, message) => sum + (message.content?.length ?? 0), 0);
  return Math.max(1, Math.ceil(chars / 4));
}

interface BudgetState {
  completion: number;
  promptTokens: number;
  steps: number;
  promptHit: boolean;
  completionHit: boolean;
}

function budgetAdapter(inner: ModelAdapter, budget: SubagentBudget, used: BudgetState): ModelAdapter {
  return {
    generate: async (request) => {
      const estimated = estimateTokens(request.messages);
      if (estimated > budget.maxPromptTokens || used.completion >= budget.maxCompletionTokens) {
        used.promptTokens = estimated;
        if (estimated > budget.maxPromptTokens) used.promptHit = true;
        if (used.completion >= budget.maxCompletionTokens) used.completionHit = true;
        return { content: "", stop: true, finishReason: "length" };
      }
      const response = await inner.generate(request);
      const prompt = response.usage?.promptTokens ?? estimated;
      const completion = response.usage?.completionTokens ?? 0;
      used.steps += 1;
      used.promptTokens = prompt;
      used.completion += completion;
      if (prompt > budget.maxPromptTokens) used.promptHit = true;
      if (used.completion > budget.maxCompletionTokens) used.completionHit = true;
      return response;
    },
  };
}

function budgetFailureReason(name: string, budget: SubagentBudget, used: BudgetState, lastReject: string): string {
  const steps = `steps ${used.steps}`;
  const reject = lastReject ? `: ${lastReject}` : "";
  if (used.promptHit || used.completionHit) {
    const bits: string[] = [];
    if (used.promptHit) bits.push(`prompt ${used.promptTokens} exceeds ${budget.maxPromptTokens}`);
    if (used.completionHit) bits.push(`completion ${used.completion} exceeds ${budget.maxCompletionTokens}`);
    return `${name} failed: token budget exceeded (${bits.join("; ")}; ${steps})${reject}`;
  }
  return `${name} failed: no valid artifact within ${budget.maxSteps} steps (${steps})${reject}`;
}

function recordingTool(
  name: string,
  handler: ToolHandler,
  ledger: FactLedger,
  agent: string,
  spanId: string,
): ToolHandler {
  return async (args) => {
    const outcome = await handler(args);
    const facts = registerToolFacts(ledger, name, args, outcome, { agent, spanId });
    return withFactIds(outcome, facts);
  };
}

function formatIssues(issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[]): string {
  return issues
    .map((issue) => {
      const path = issue.path.map(String).join(".");
      return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
    })
    .join("; ");
}

function rejectionOf(event: AgentEvent): string | null {
  if (event.type !== "observe" || !event.toolOutcome || event.toolOutcome.name !== RETURN_ARTIFACT) return null;
  const outcome = event.toolOutcome;
  if (outcome.kind === "ok") return null;
  return outcome.kind === "infra_error" ? outcome.cause : outcome.message;
}

function toChildStep(event: AgentEvent, agent: string, spanId: string, parentSpanId: string): ChildStep | null {
  if (event.type === "act" && event.toolCall) {
    return { agent, spanId, parentSpanId, agentEvent: { type: "act", step: event.step, toolCall: event.toolCall } };
  }
  if (event.type === "observe" && (event.toolResult || event.toolOutcome)) {
    return {
      agent,
      spanId,
      parentSpanId,
      agentEvent: {
        type: "observe",
        step: event.step,
        ...(event.toolCall ? { toolCall: event.toolCall } : {}),
        ...(event.toolOutcome ? { toolOutcome: event.toolOutcome } : {}),
        ...(event.toolResult ? { toolResult: event.toolResult } : {}),
      },
    };
  }
  return null;
}

function readChildCalls(tracer: Tracer, agent: string, spanId: string, parentSpanId: string): ChildModelCall[] {
  const calls: ChildModelCall[] = [];
  for (const event of tracer.events()) {
    if (event.type !== "model_call_usage") continue;
    try {
      const parsed = JSON.parse(event.payload) as ChildModelCall;
      if (typeof parsed.latencyMs !== "number" || (parsed.model !== "flash" && parsed.model !== "pro")) {
        continue;
      }
      calls.push({
        agent,
        spanId,
        parentSpanId,
        model: parsed.model,
        thinking: parsed.thinking === true,
        latencyMs: parsed.latencyMs,
        costUsd: typeof parsed.costUsd === "number" ? parsed.costUsd : null,
        usage: parsed.usage ?? null,
      });
    } catch {
      // A trace line that is not the usage payload is not a cost row.
    }
  }
  return calls;
}

function factIdsIn(value: unknown, into: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) factIdsIn(item, into);
    return;
  }
  if (typeof value !== "object" || value === null) return;
  const record = value as Record<string, unknown>;
  if (Array.isArray(record.factIds)) {
    for (const id of record.factIds) {
      if (typeof id === "string") into.push(id);
    }
  }
  for (const child of Object.values(record)) factIdsIn(child, into);
}

function proseOf(artifact: unknown): string {
  if (typeof artifact !== "object" || artifact === null) return "";
  const record = artifact as Record<string, unknown>;
  const chunks: string[] = [];
  if (typeof record.summary === "string") chunks.push(record.summary);
  if (typeof record.detail === "string") chunks.push(record.detail);
  const items = record.items;
  if (Array.isArray(items)) {
    for (const item of items) {
      if (typeof item === "object" && item !== null && typeof (item as { detail?: unknown }).detail === "string") {
        chunks.push((item as { detail: string }).detail);
      }
    }
  }
  const claims = record.claims;
  if (Array.isArray(claims)) {
    for (const claim of claims) {
      if (typeof claim === "object" && claim !== null && typeof (claim as { text?: unknown }).text === "string") {
        chunks.push((claim as { text: string }).text);
      }
    }
  }
  return chunks.join("\n");
}

export async function runSubagent<Artifact>(
  spec: SubagentSpec<Artifact>,
  brief: unknown,
  ctx: SubagentContext,
): Promise<SubagentResult> {
  const spanId = randomUUID();
  const parsedBrief = spec.briefSchema.safeParse(brief);
  if (!parsedBrief.success) {
    return {
      status: "failed",
      reason: `brief rejected: ${parsedBrief.error.message}`,
      childModelCalls: [],
      childSteps: [],
    };
  }

  const used: BudgetState = {
    completion: 0,
    promptTokens: 0,
    steps: 0,
    promptHit: false,
    completionHit: false,
  };
  const tracer = new Tracer();
  const childSteps: ChildStep[] = [];
  let accepted: Artifact | undefined;
  let lastReject = "";
  const tools = new Map<string, ToolHandler>();
  for (const [name, handler] of spec.tools) {
    tools.set(name, recordingTool(name, handler, ctx.ledger, spec.name, spanId));
  }
  const returnArtifact: ToolHandler = async (args): Promise<HandlerOutcome> => {
    const parsed = spec.artifactSchema.safeParse(args);
    if (!parsed.success) {
      lastReject = formatIssues(parsed.error.issues);
      return { kind: "typed_error", message: lastReject, data: { error: lastReject } } satisfies HandlerOutcome;
    }
    if (spec.ground) {
      const grounded = await spec.ground(parsed.data, ctx.ledger, { agent: spec.name, spanId });
      if (grounded) {
        lastReject = grounded;
        return { kind: "typed_error", message: grounded, data: { error: grounded } } satisfies HandlerOutcome;
      }
    }
    const prose = proseOf(parsed.data);
    const ids: string[] = [];
    factIdsIn(parsed.data, ids);
    const numeric = checkNumericProvenance({
      output: { prose, foodRefs: [], ruleRefs: [] },
      observations: [],
      facts: ctx.ledger.all().filter((fact) => ids.includes(fact.factId)),
    });
    if (!numeric.passed) {
      const hints = numericRewriteHints(numeric.reasons, ctx.ledger.all());
      lastReject = hints.length > 0 ? `${numeric.reasons.join(" ")}\n${hints}` : numeric.reasons.join(" ");
      return { kind: "typed_error", message: lastReject, data: { error: lastReject } } satisfies HandlerOutcome;
    }
    const extra = spec.validate ? await spec.validate(parsed.data, ctx.ledger) : null;
    if (extra) {
      lastReject = extra;
      return { kind: "typed_error", message: extra, data: { error: extra } } satisfies HandlerOutcome;
    }
    accepted = parsed.data;
    return { kind: "ok", data: { accepted: true } } satisfies HandlerOutcome;
  };
  tools.set(RETURN_ARTIFACT, returnArtifact);

  const toolList = [...spec.toolSchemas.map((schema) => schema.function.name), RETURN_ARTIFACT].join(", ");
  const systemPrompt = `${spec.systemPrompt}\nTools: ${toolList}\nFinish by calling return_artifact. Do not call submit_answer.`;

  try {
    const gen = runWithPi({
      userInput: JSON.stringify(parsedBrief.data),
      adapter: budgetAdapter(ctx.adapter, spec.budget, used),
      tracer,
      systemPrompt,
      tier: spec.tier,
      thinking: false,
      maxSteps: spec.budget.maxSteps,
      tools,
      toolSchemas: [
        ...spec.toolSchemas,
        {
          type: "function",
          function: {
            name: RETURN_ARTIFACT,
            description: "Return the validated artifact and stop.",
            parameters: artifactParameters(spec.artifactSchema),
          },
        },
      ],
      terminateTool: RETURN_ARTIFACT,
      agent: spec.name,
      spanId,
      parentSpanId: ctx.parentSpanId,
      userId: ctx.userId,
    });
    let next = await gen.next();
    while (!next.done) {
      const rejected = rejectionOf(next.value);
      if (rejected) lastReject = rejected;
      const step = toChildStep(next.value, spec.name, spanId, ctx.parentSpanId);
      if (step) childSteps.push(step);
      next = await gen.next();
    }
  } catch (error) {
    return {
      status: "failed",
      reason: error instanceof Error ? error.message : String(error),
      childModelCalls: readChildCalls(tracer, spec.name, spanId, ctx.parentSpanId),
      childSteps,
    };
  }

  const childModelCalls = readChildCalls(tracer, spec.name, spanId, ctx.parentSpanId);
  if (accepted === undefined) {
    const reason = budgetFailureReason(spec.name, spec.budget, used, lastReject);
    return { status: "failed", reason, childModelCalls, childSteps };
  }

  const ids: string[] = [];
  factIdsIn(accepted, ids);
  const summaryRecord = accepted as unknown;
  const summary =
    typeof summaryRecord === "object" &&
    summaryRecord !== null &&
    typeof (summaryRecord as { summary?: unknown }).summary === "string"
      ? (summaryRecord as { summary: string }).summary
      : spec.name;
  const artifactId = randomUUID();
  const stored: StoredArtifact = {
    artifactId,
    agent: spec.name,
    summary,
    payload: JSON.parse(
      JSON.stringify({ ...(accepted as object), kind: kindOf(spec.name), artifactId }),
    ) as StoredArtifact["payload"],
  };
  ctx.artifacts.put(stored);
  return { status: "ok", artifactId, summary, factIds: ids, childModelCalls, childSteps };
}

function kindOf(name: string): string {
  if (name === "meal_logger") return "meal_proposal";
  if (name === "evidence_researcher") return "evidence";
  if (name === "planner") return "plan";
  return name;
}

export function emptyArtifactStore(): ArtifactStore {
  return createArtifactStore();
}

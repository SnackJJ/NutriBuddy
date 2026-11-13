// The orchestrator's first call. It may only call plan_turn. The runtime
// executes a valid plan; it does not ask the model to schedule the work.

import { z } from "zod";
import { computeCostUsd } from "@/harness/modelAdapter";
import type { ModelAdapter, ModelTier, ModelUsage, ToolChoice, ToolSchema } from "@/harness/types";

export const PLAN_AGENTS = ["meal_logger", "evidence_researcher", "planner"] as const;
export type PlanAgent = (typeof PLAN_AGENTS)[number];

export const PLAN_BRIEF_MAX_CHARS = 200;

const agentSchema = z.enum(PLAN_AGENTS);

const delegateItemSchema = z.object({
  agent: agentSchema,
  brief: z.string().trim().min(1).max(PLAN_BRIEF_MAX_CHARS),
  dependsOn: z.array(agentSchema).optional(),
});

const planSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("direct") }),
  z.object({
    mode: z.literal("delegate"),
    delegates: z.array(delegateItemSchema).min(1),
  }),
]);

export interface PlannedDelegate {
  readonly agent: PlanAgent;
  readonly brief: string;
  readonly dependsOn: readonly PlanAgent[];
}

export type TurnPlan =
  | { readonly mode: "direct"; readonly degraded?: boolean }
  | { readonly mode: "delegate"; readonly delegates: readonly PlannedDelegate[] };

export type PlanParse = { readonly ok: true; readonly plan: TurnPlan } | { readonly ok: false; readonly reasons: readonly string[] };

export const PLAN_TURN_SCHEMA: ToolSchema = {
  type: "function",
  function: {
    name: "plan_turn",
    description:
      'Route this turn. {"mode":"direct"} or {"mode":"delegate","delegates":[{"agent":"meal_logger"|"evidence_researcher"|"planner","brief":"<=200 chars","dependsOn":["agent"]}]}',
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["direct", "delegate"] },
        delegates: {
          type: "array",
          items: {
            type: "object",
            properties: {
              agent: { type: "string", enum: [...PLAN_AGENTS] },
              brief: { type: "string", maxLength: PLAN_BRIEF_MAX_CHARS },
              dependsOn: { type: "array", items: { type: "string", enum: [...PLAN_AGENTS] } },
            },
            required: ["agent", "brief"],
          },
        },
      },
      required: ["mode"],
    },
  },
};

export const PLAN_TURN_TOOL_CHOICE: ToolChoice = {
  type: "function",
  function: { name: "plan_turn" },
};

const ROUTER_SYSTEM = [
  "You route one nutrition turn. Call plan_turn once and do not write the answer.",
  'Use mode "direct" for a question that needs no meal log, no citation lookup, and no meal plan.',
  'Use mode "delegate" otherwise. Agents: meal_logger logs food the user ate; evidence_researcher answers why a nutrient matters; planner plans a meal.',
  "brief is one sentence of at most 200 characters. Do not copy the conversation.",
  'dependsOn names agents in this same plan that must finish first. When the plan uses food logged in this turn, planner depends on meal_logger.',
].join("\n");

function graphReasons(
  delegates: readonly { readonly agent: PlanAgent; readonly dependsOn?: readonly PlanAgent[] }[],
): string[] {
  const reasons: string[] = [];
  const names = new Set(delegates.map((item) => item.agent));
  const seen = new Set<string>();
  for (const item of delegates) {
    if (seen.has(item.agent)) reasons.push(`duplicate agent ${item.agent}`);
    seen.add(item.agent);
    for (const dep of item.dependsOn ?? []) {
      if (dep === item.agent) reasons.push(`${item.agent} depends on itself`);
      else if (!names.has(dep)) reasons.push(`${item.agent} depends on ${dep}, which is not in the plan`);
    }
  }
  if (reasons.length > 0) return reasons;
  const state = new Map<string, 0 | 1 | 2>();
  const visit = (name: string): boolean => {
    const mark = state.get(name) ?? 0;
    if (mark === 1) return true;
    if (mark === 2) return false;
    state.set(name, 1);
    const item = delegates.find((candidate) => candidate.agent === name);
    for (const dep of item?.dependsOn ?? []) {
      if (dep !== name && visit(dep)) return true;
    }
    state.set(name, 2);
    return false;
  };
  if ([...names].some((name) => visit(name))) reasons.push("cycle in dependsOn");
  return reasons;
}

export function parseTurnPlan(value: unknown): PlanParse {
  const parsed = planSchema.safeParse(value);
  if (!parsed.success) {
    return {
      ok: false,
      reasons: parsed.error.issues.map((issue) => {
        const path = issue.path.join(".");
        return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
      }),
    };
  }
  if (parsed.data.mode === "direct") return { ok: true, plan: { mode: "direct" } };
  const reasons = graphReasons(parsed.data.delegates);
  if (reasons.length > 0) return { ok: false, reasons };
  return {
    ok: true,
    plan: {
      mode: "delegate",
      delegates: parsed.data.delegates.map((item) => ({
        agent: item.agent,
        brief: item.brief,
        dependsOn: item.dependsOn ?? [],
      })),
    },
  };
}

export interface RouteCall {
  readonly model: ModelTier;
  readonly thinking: boolean;
  readonly latencyMs: number;
  readonly usage: ModelUsage | null;
  readonly costUsd: number | null;
}

export interface RouteResult {
  readonly plan: TurnPlan;
  readonly calls: readonly RouteCall[];
}

export async function routeTurn(input: {
  readonly adapter: ModelAdapter;
  readonly question: string;
  readonly tier: ModelTier;
  readonly thinking: boolean;
  readonly now?: () => number;
}): Promise<RouteResult> {
  const now = input.now ?? Date.now;
  const calls: RouteCall[] = [];
  let feedback = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const start = now();
    const response = await input.adapter.generate({
      model: input.tier,
      thinking: input.thinking,
      tools: [PLAN_TURN_SCHEMA],
      toolChoice: PLAN_TURN_TOOL_CHOICE,
      messages: [
        { role: "system", content: ROUTER_SYSTEM },
        {
          role: "user",
          content:
            feedback.length > 0 ? `${input.question}\n\nThe previous plan_turn was invalid: ${feedback}` : input.question,
        },
      ],
    });
    calls.push({
      model: input.tier,
      thinking: input.thinking,
      latencyMs: Math.max(0, now() - start),
      usage: response.usage ?? null,
      costUsd: response.usage ? computeCostUsd(input.tier, response.usage) : null,
    });
    const tool = response.toolCalls?.find((call) => call.name === "plan_turn");
    const parsed = tool ? parseTurnPlan(tool.args) : { ok: false as const, reasons: ["plan_turn was not called"] };
    if (parsed.ok) return { plan: parsed.plan, calls };
    if (attempt === 1) return { plan: { mode: "direct", degraded: true }, calls };
    feedback = parsed.reasons.join("; ");
  }
  return { plan: { mode: "direct", degraded: true }, calls };
}

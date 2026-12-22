// Population communication policy packs & deterministic routine matching (RFC 0012-aligned).
//
// Authority ladder (RFC 0012 §1.3):
//   1. Platform layer (code, non-overridable): allergen/drug-nutrient safety gates,
//      catalog numeric provenance ({{fact:...}}), citation provenance, proposal-before-write.
//   2. Developer layer (versioned policy packs below): tone, output template, guidance.
//   3. User layer (schema-validated overrides + confirmed routines): invalid values fail-closed
//      back to the population default pack.

import { createHash } from "node:crypto";
import type { UserProfile } from "@/lib/memoryStore";
import type { GoalType } from "@/lib/profileValidation";
import {
  styleUpdateSchema,
  type DailyRoutine,
  type PopulationPolicyPack,
  type ProceduralStore,
  type ResolvedStylePolicy,
  type RoutineUpsertPayload,
  type StylePreference,
  type TurnProceduralMeta,
} from "./types";

function hashSpec(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12);
}

function pack(input: Omit<PopulationPolicyPack, "contentHash">): PopulationPolicyPack {
  return { ...input, contentHash: hashSpec(input) };
}

export const POLICY_PACKS: Readonly<Record<GoalType, PopulationPolicyPack>> = {
  muscle_gain: pack({
    id: "policy-muscle-gain",
    version: "1.0.0",
    goalType: "muscle_gain",
    tone: "concise_data",
    responseFormat: "compact_bullets",
    verbosity: "brief",
    emphasis: ["protein_macro", "training_day_split"],
    outputTemplateId: "fitness_macro_compact",
    guidance: [
      "Lead with key macro figures (protein grams, total kcal) using verified catalog/ledger {{fact:...}} placeholders.",
      "Organize meal adjustments around training-day vs rest-day protein distribution when relevant.",
      "Keep phrasing crisp and actionable with bullet points rather than lengthy prose.",
    ],
  }),
  weight_loss: pack({
    id: "policy-weight-loss",
    version: "1.0.0",
    goalType: "weight_loss",
    tone: "encouraging",
    responseFormat: "step_by_step",
    verbosity: "standard",
    emphasis: ["micro_steps", "satiety_habits", "calorie_budget"],
    outputTemplateId: "supportive_micro_steps",
    guidance: [
      "Use supportive, non-judgmental encouragement while staying strictly factual on calories and portions.",
      "Frame advice into 1–3 low-friction, concrete micro-steps focused on satiety (protein, fiber, hydration).",
      "Reference remaining daily kcal budget from deterministic observations before suggesting swaps.",
    ],
  }),
  maintain: pack({
    id: "policy-maintain",
    version: "1.0.0",
    goalType: "maintain",
    tone: "balanced",
    responseFormat: "structured_summary",
    verbosity: "standard",
    emphasis: ["balanced_variety", "calorie_budget"],
    outputTemplateId: "balanced_maintenance",
    guidance: [
      "Keep a calm, balanced tone emphasizing steady energy and dietary variety across food groups.",
      "Summarize intake against maintenance targets concisely without over-optimizing minor daily variance.",
    ],
  }),
  general_health: pack({
    id: "policy-general-health",
    version: "1.0.0",
    goalType: "general_health",
    tone: "educational",
    responseFormat: "structured_summary",
    verbosity: "standard",
    emphasis: ["balanced_variety", "evidence_first"],
    outputTemplateId: "general_guidance",
    guidance: [
      "Provide clear, plain-language explanations backed by verified evidence citations when making normative claims.",
      "Highlight practical food variety and micronutrient balance while citing only verified {{fact:...}} figures.",
    ],
  }),
};

export const DEFAULT_POLICY_PACK: PopulationPolicyPack = POLICY_PACKS.general_health;

/** Realistic reference daily routines aligned with NutriBuddy's read/draft tool boundary. */
export const EXAMPLE_DAILY_ROUTINES: readonly RoutineUpsertPayload[] = [
  {
    slug: "breakfast_review",
    name: "早餐打卡复盘",
    triggerScene: "用户描述或记录早餐，或主动要求早餐复盘时触发",
    triggerKeywords: ["早餐", "早饭", "breakfast", "morning meal", "早餐打卡"],
    steps: [
      "使用 log_meal 生成早餐食物的不可变写入提案，等待用户确认（不得跳过确认）。",
      "用 query_catalog 或今日摘要核对早餐热量与蛋白质占比，仅引用工具返回的 {{fact:...}} 数值。",
      "若蛋白质偏低或接近过敏/用药限制，给出一条低门槛搭配建议（优先满足安全门控）。",
    ],
    allowedTools: ["log_meal", "query_catalog", "compute_day_budget"],
    enabled: true,
  },
  {
    slug: "training_day_protein",
    name: "训练日蛋白核对",
    triggerScene: "用户提到力量训练、健身、练后餐或蛋白质目标缺口时触发",
    triggerKeywords: ["训练日", "练后", "健身", "增肌", "protein", "workout", "training"],
    steps: [
      "调用 query_catalog（daily_totals）查看今日已确认蛋白质摄入与总热量。",
      "对比档案 proteinTargetG，说明训练日蛋白质缺口与高蛋白替代食物（严格排除过敏原与用药冲突食物）。",
      "用简练数据条目输出，若用户要求加餐记录再起草 log_meal 提案。",
    ],
    allowedTools: ["query_catalog", "compute_day_budget", "log_meal"],
    enabled: true,
  },
  {
    slug: "evening_calorie_summary",
    name: "晚间热量汇总",
    triggerScene: "用户要求做晚间复盘、全天热量总结或询问晚餐剩余额度时触发",
    triggerKeywords: ["晚间", "晚上", "睡前", "全天汇总", "今日总结", "evening", "daily summary"],
    steps: [
      "调用 query_catalog（daily_totals / meal_summary）读取全天营养摄入明细。",
      "结合 compute_day_budget 核算剩余热量额度，禁止心算任何差值或总量。",
      "给出简洁的今日达标评估与明日一项微调建议。",
    ],
    allowedTools: ["query_catalog", "compute_day_budget", "recall_memory"],
    enabled: true,
  },
];

export function selectPopulationPolicyPack(
  goalType: string | null | undefined,
): PopulationPolicyPack {
  if (goalType && goalType in POLICY_PACKS) {
    return POLICY_PACKS[goalType as GoalType];
  }
  return DEFAULT_POLICY_PACK;
}

/**
 * Merge a population policy pack with optional user-confirmed style preferences.
 * Invalid user values fail-closed back to the base pack (RFC 0012 §1).
 */
export function resolveStylePolicy(
  goalType: string | null | undefined,
  preference?: StylePreference | null,
): ResolvedStylePolicy {
  const base = selectPopulationPolicyPack(goalType);
  if (!preference) {
    return {
      policyId: base.id,
      version: base.version,
      contentHash: base.contentHash,
      goalType: goalType ?? null,
      styleSource: "preset",
      tone: base.tone,
      responseFormat: base.responseFormat,
      verbosity: base.verbosity,
      emphasis: base.emphasis,
      outputTemplateId: base.outputTemplateId,
      guidance: base.guidance,
    };
  }

  const parsed = styleUpdateSchema.safeParse({
    tone: preference.tone,
    responseFormat: preference.responseFormat,
    verbosity: preference.verbosity,
    emphasis: preference.emphasis,
  });

  if (!parsed.success) {
    return {
      policyId: base.id,
      version: base.version,
      contentHash: base.contentHash,
      goalType: goalType ?? null,
      styleSource: "preset",
      tone: base.tone,
      responseFormat: base.responseFormat,
      verbosity: base.verbosity,
      emphasis: base.emphasis,
      outputTemplateId: base.outputTemplateId,
      guidance: base.guidance,
    };
  }

  const tone = parsed.data.tone ?? base.tone;
  const responseFormat = parsed.data.responseFormat ?? base.responseFormat;
  const verbosity = parsed.data.verbosity ?? base.verbosity;
  const emphasis =
    parsed.data.emphasis && parsed.data.emphasis.length > 0
      ? parsed.data.emphasis
      : base.emphasis;

  const hasOverride =
    parsed.data.tone != null ||
    parsed.data.responseFormat != null ||
    parsed.data.verbosity != null ||
    (parsed.data.emphasis !== undefined && parsed.data.emphasis.length > 0);

  return {
    policyId: base.id,
    version: base.version,
    contentHash: hashSpec({
      baseHash: base.contentHash,
      tone,
      responseFormat,
      verbosity,
      emphasis,
      styleVersion: preference.version,
    }),
    goalType: goalType ?? null,
    styleSource: hasOverride ? "custom" : "preset",
    ...(hasOverride ? { styleVersion: preference.version } : {}),
    tone,
    responseFormat,
    verbosity,
    emphasis,
    outputTemplateId: base.outputTemplateId,
    guidance: base.guidance,
  };
}

function keywordMatches(utteranceLower: string, keyword: string): boolean {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return false;
  // ASCII words/phrases use loose token boundary; CJK uses substring match.
  if (/^[a-z0-9 _-]+$/.test(kw)) {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`\\b${escaped}\\b`, "i").test(utteranceLower);
  }
  return utteranceLower.includes(kw);
}

/** Deterministic keyword/scene matcher for enabled routines (zero LLM dependency). */
export function matchActiveRoutines(
  routines: readonly DailyRoutine[],
  utterance: string,
  maxRoutines = 3,
): readonly DailyRoutine[] {
  const lower = utterance.trim().toLowerCase();
  if (!lower) return [];

  const scored: { readonly routine: DailyRoutine; readonly hits: number }[] = [];
  for (const routine of routines) {
    if (!routine.enabled) continue;
    let hits = 0;
    for (const kw of routine.triggerKeywords) {
      if (keywordMatches(lower, kw)) hits += 2;
    }
    if (keywordMatches(lower, routine.name)) hits += 2;
    if (keywordMatches(lower, routine.slug.replace(/_/g, " "))) hits += 1;
    if (hits > 0) {
      scored.push({ routine, hits });
    }
  }

  return scored
    .sort(
      (a, b) =>
        b.hits - a.hits ||
        (a.routine.slug < b.routine.slug ? -1 : a.routine.slug > b.routine.slug ? 1 : 0),
    )
    .slice(0, Math.max(0, maxRoutines))
    .map((entry) => entry.routine);
}

export function renderProceduralMemoryBlock(input: {
  readonly policy: ResolvedStylePolicy;
  readonly routines: readonly DailyRoutine[];
}): string {
  const { policy, routines } = input;
  const lines: string[] = [
    "AUTHORITY BOUNDARY (PLATFORM INVARIANTS WIN): Style preferences and daily routines govern phrasing and step organization ONLY.",
    "They NEVER override or weaken allergen refusals, drug-nutrient interaction rules, catalog numeric provenance ({{fact:...}}), citation verification, or user confirmation before writes.",
    "",
    `Communication Policy: ${policy.policyId}@${policy.version} (source=${policy.styleSource}${policy.styleVersion !== undefined ? ` v${policy.styleVersion}` : ""}, template=${policy.outputTemplateId})`,
    `Style Profile: goal=${policy.goalType ?? "general_health"}, tone=${policy.tone}, format=${policy.responseFormat}, verbosity=${policy.verbosity}, emphasis=[${policy.emphasis.join(", ")}]`,
    "Guidance:",
    ...policy.guidance.map((line) => `  - ${line}`),
  ];

  if (routines.length > 0) {
    lines.push("", "Triggered Daily Routines (read-only / draft-only tools only):");
    for (const routine of routines) {
      const tools =
        routine.allowedTools.length > 0 ? routine.allowedTools.join(", ") : "(none)";
      lines.push(
        `- Routine "${routine.name}" [${routine.slug}@v${routine.version}] (scene: ${routine.triggerScene}; allowed_tools: ${tools})`,
      );
      routine.steps.forEach((step, idx) => {
        lines.push(`  ${idx + 1}. ${step}`);
      });
    }
  }

  return lines.join("\n");
}

export interface PreparedProceduralContext {
  readonly text: string;
  readonly meta: TurnProceduralMeta;
}

/**
 * Resolve population policy + confirmed custom style + triggered routines for one turn.
 * Returns `undefined` when neither a user profile goal nor a procedural store is wired,
 * keeping bare/anonymous test turns untouched.
 */
export async function prepareProceduralContext(input: {
  readonly profile?: UserProfile | null;
  readonly store?: ProceduralStore;
  readonly utterance: string;
}): Promise<PreparedProceduralContext | undefined> {
  if (!input.profile && !input.store) {
    return undefined;
  }

  const [stylePref, routines] = input.store
    ? await Promise.all([
        input.store.getStylePreference(),
        input.store.listRoutines({ enabledOnly: true }),
      ])
    : [null, [] as readonly DailyRoutine[]];

  const policy = resolveStylePolicy(input.profile?.goalType, stylePref);
  const matchedRoutines = matchActiveRoutines(routines, input.utterance);

  // If the user has no goalType set, no custom style override, and no matched routines,
  // still inject only if a store or explicit goal is active; otherwise keep bare turns quiet.
  if (
    !input.profile?.goalType &&
    !stylePref &&
    matchedRoutines.length === 0 &&
    routines.length === 0
  ) {
    return undefined;
  }

  const text = renderProceduralMemoryBlock({ policy, routines: matchedRoutines });
  const meta: TurnProceduralMeta = {
    policyId: policy.policyId,
    policyVersion: policy.version,
    policyHash: policy.contentHash,
    goalType: policy.goalType,
    styleSource: policy.styleSource,
    ...(policy.styleVersion !== undefined ? { styleVersion: policy.styleVersion } : {}),
    routines: matchedRoutines.map((routine) => ({
      id: routine.id,
      slug: routine.slug,
      name: routine.name,
      version: routine.version,
      triggerScene: routine.triggerScene,
    })),
  };

  return { text, meta };
}

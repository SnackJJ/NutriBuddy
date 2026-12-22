// Procedural memory types and Zod schemas (RFC 0012-aligned).
//
// Controls communication style packs (per goal population + user overrides) and
// user-defined daily nutrition routines. Never touches deterministic safety
// gates, catalog numeric provenance, or citation verification.

import { z } from "zod";
import type { GoalType } from "@/lib/profileValidation";

/** Read-only / draft-only tool whitelist for routines (RFC 0012 §1.1 narrowing). */
export const ROUTINE_ALLOWED_TOOLS = [
  "query_catalog",
  "log_meal",
  "recall_memory",
  "search_evidence",
  "compute_day_budget",
] as const;

export type RoutineAllowedTool = (typeof ROUTINE_ALLOWED_TOOLS)[number];

export const STYLE_TONES = [
  "concise_data",
  "encouraging",
  "balanced",
  "educational",
] as const;

export type StyleTone = (typeof STYLE_TONES)[number];

export const RESPONSE_FORMATS = [
  "compact_bullets",
  "step_by_step",
  "structured_summary",
] as const;

export type ResponseFormat = (typeof RESPONSE_FORMATS)[number];

export const STYLE_VERBOSITIES = ["brief", "standard", "detailed"] as const;

export type StyleVerbosity = (typeof STYLE_VERBOSITIES)[number];

export const STYLE_EMPHASIS_KEYS = [
  "protein_macro",
  "training_day_split",
  "micro_steps",
  "satiety_habits",
  "balanced_variety",
  "calorie_budget",
  "evidence_first",
] as const;

export type StyleEmphasisKey = (typeof STYLE_EMPHASIS_KEYS)[number];

export const PROCEDURAL_PROPOSAL_KINDS = [
  "routine_upsert",
  "routine_toggle",
  "style_update",
] as const;

export type ProceduralProposalKind = (typeof PROCEDURAL_PROPOSAL_KINDS)[number];
export type ProceduralProposalStatus = "proposed" | "committed" | "voided";

// ── Zod schemas (fail-closed validation) ────────────────────────────────────

const slugSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9][a-z0-9_-]*$/, "slug must be lowercase alphanumeric, dash, or underscore");

export const routineUpsertSchema = z.object({
  slug: slugSchema,
  name: z.string().trim().min(1).max(80),
  triggerScene: z.string().trim().min(1).max(160),
  triggerKeywords: z.array(z.string().trim().min(1).max(48)).max(16).default([]),
  steps: z.array(z.string().trim().min(1).max(200)).min(1).max(10),
  allowedTools: z.array(z.enum(ROUTINE_ALLOWED_TOOLS)).max(ROUTINE_ALLOWED_TOOLS.length).default([]),
  enabled: z.boolean().default(true),
});

export type RoutineUpsertPayload = z.infer<typeof routineUpsertSchema>;

export const routineToggleSchema = z
  .object({
    routineId: z.string().uuid().optional(),
    slug: slugSchema.optional(),
    enabled: z.boolean(),
  })
  .refine((val) => val.routineId !== undefined || val.slug !== undefined, {
    message: "routineId or slug is required",
  });

export type RoutineTogglePayload = z.infer<typeof routineToggleSchema>;

export const styleUpdateSchema = z.object({
  tone: z.enum(STYLE_TONES).nullable().optional(),
  responseFormat: z.enum(RESPONSE_FORMATS).nullable().optional(),
  verbosity: z.enum(STYLE_VERBOSITIES).nullable().optional(),
  emphasis: z.array(z.enum(STYLE_EMPHASIS_KEYS)).max(STYLE_EMPHASIS_KEYS.length).optional(),
});

export type StyleUpdatePayload = z.infer<typeof styleUpdateSchema>;

export type ProceduralProposalPayload =
  | RoutineUpsertPayload
  | RoutineTogglePayload
  | StyleUpdatePayload;

// ── Domain models ───────────────────────────────────────────────────────────

/** Versioned population style policy pack (RFC 0012 §1.4). */
export interface PopulationPolicyPack {
  readonly id: string;
  readonly version: string;
  readonly contentHash: string;
  readonly goalType: GoalType | null;
  readonly tone: StyleTone;
  readonly responseFormat: ResponseFormat;
  readonly verbosity: StyleVerbosity;
  readonly emphasis: readonly StyleEmphasisKey[];
  readonly outputTemplateId: string;
  readonly guidance: readonly string[];
}

export interface StylePreference {
  readonly userId: string;
  readonly tone: StyleTone | null;
  readonly responseFormat: ResponseFormat | null;
  readonly verbosity: StyleVerbosity | null;
  readonly emphasis: readonly StyleEmphasisKey[];
  readonly version: number;
  readonly sourceProposalId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ResolvedStylePolicy {
  readonly policyId: string;
  readonly version: string;
  readonly contentHash: string;
  readonly goalType: string | null;
  readonly styleSource: "preset" | "custom";
  readonly styleVersion?: number;
  readonly tone: StyleTone;
  readonly responseFormat: ResponseFormat;
  readonly verbosity: StyleVerbosity;
  readonly emphasis: readonly StyleEmphasisKey[];
  readonly outputTemplateId: string;
  readonly guidance: readonly string[];
}

export interface DailyRoutine {
  readonly id: string;
  readonly userId: string;
  readonly slug: string;
  readonly name: string;
  readonly triggerScene: string;
  readonly triggerKeywords: readonly string[];
  readonly steps: readonly string[];
  readonly allowedTools: readonly RoutineAllowedTool[];
  readonly enabled: boolean;
  readonly version: number;
  readonly sourceProposalId: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ProceduralProposal {
  readonly id: string;
  readonly userId: string;
  readonly proposalKind: ProceduralProposalKind;
  readonly payload: ProceduralProposalPayload;
  readonly summary: string;
  readonly status: ProceduralProposalStatus;
  readonly createdAt: string;
  readonly decidedAt: string | null;
}

/** Terminal event payload emitted when a turn proposes a routine or style change. */
export interface ProceduralProposalData {
  readonly proposalId: string;
  readonly proposalKind: ProceduralProposalKind;
  readonly summary: string;
  readonly payload: ProceduralProposalPayload;
  readonly createdAt: string;
}

/** Compact trace metadata attached to `turn_start` & `context_assembled`. */
export interface TurnProceduralMeta {
  readonly policyId: string;
  readonly policyVersion: string;
  readonly policyHash: string;
  readonly goalType: string | null;
  readonly styleSource: "preset" | "custom";
  readonly styleVersion?: number;
  readonly routines: readonly {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly version: number;
    readonly triggerScene: string;
  }[];
}

// ── Store & confirm ports ───────────────────────────────────────────────────

export type ProceduralCommitResult =
  | {
      readonly kind: "committed";
      readonly proposalId: string;
      readonly targetKind: "routine" | "style_preference";
      readonly targetId: string;
      readonly version: number;
    }
  | { readonly kind: "not_committable" }
  | { readonly kind: "error"; readonly cause: string };

export type ProceduralVoidResult =
  | { readonly kind: "voided"; readonly proposalId: string }
  | { readonly kind: "not_committable" }
  | { readonly kind: "error"; readonly cause: string };

export interface ProceduralConfirmPort {
  commitProposal(proposalId: string): Promise<ProceduralCommitResult>;
  voidProposal(proposalId: string): Promise<ProceduralVoidResult>;
}

export interface ProceduralStore extends ProceduralConfirmPort {
  listRoutines(options?: { readonly enabledOnly?: boolean }): Promise<readonly DailyRoutine[]>;
  getStylePreference(): Promise<StylePreference | null>;
  listPendingProposals(): Promise<readonly ProceduralProposal[]>;
  getProposal(id: string): Promise<ProceduralProposal | undefined>;
  proposeRoutineUpsert(
    input: RoutineUpsertPayload,
    summary?: string,
  ): Promise<ProceduralProposal>;
  proposeRoutineToggle(
    input: RoutineTogglePayload,
    summary?: string,
  ): Promise<ProceduralProposal>;
  proposeStyleUpdate(
    input: StyleUpdatePayload,
    summary?: string,
  ): Promise<ProceduralProposal>;
}

export interface ProceduralStoreOptions {
  readonly userId: string;
  readonly now?: () => string;
}

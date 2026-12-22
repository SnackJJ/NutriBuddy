// Shared row & proposal-payload mappers for Postgres / PGlite / in-memory procedural stores.

import type {
  DailyRoutine,
  ProceduralCommitResult,
  ProceduralProposal,
  ProceduralProposalKind,
  ProceduralProposalPayload,
  ProceduralProposalStatus,
  ProceduralVoidResult,
  ResponseFormat,
  RoutineAllowedTool,
  RoutineTogglePayload,
  RoutineUpsertPayload,
  StyleEmphasisKey,
  StylePreference,
  StyleTone,
  StyleUpdatePayload,
  StyleVerbosity,
} from "./types";

export interface ProceduralProposalDbRow {
  readonly id: string;
  readonly user_id: string;
  readonly proposal_kind: string;
  readonly payload: unknown;
  readonly summary: string;
  readonly status: string;
  readonly created_at: string | Date;
  readonly decided_at: string | Date | null;
}

export interface ProceduralRoutineDbRow {
  readonly id: string;
  readonly user_id: string;
  readonly slug: string;
  readonly name: string;
  readonly trigger_scene: string;
  readonly trigger_keywords: readonly string[] | null;
  readonly steps: readonly string[] | null;
  readonly allowed_tools: readonly string[] | null;
  readonly enabled: boolean;
  readonly version: number;
  readonly source_proposal_id: string;
  readonly created_at: string | Date;
  readonly updated_at: string | Date;
}

export interface ProceduralStyleDbRow {
  readonly user_id: string;
  readonly tone: string | null;
  readonly response_format: string | null;
  readonly verbosity: string | null;
  readonly emphasis: readonly string[] | null;
  readonly version: number;
  readonly source_proposal_id: string;
  readonly created_at: string | Date;
  readonly updated_at: string | Date;
}

function stamp(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : String(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

/** Serialize typed domain payload into the snake_case JSONB expected by SQL RPC 0022. */
export function toDbProposalPayload(
  kind: ProceduralProposalKind,
  payload: ProceduralProposalPayload,
): Record<string, unknown> {
  if (kind === "routine_upsert") {
    const routine = payload as RoutineUpsertPayload;
    return {
      slug: routine.slug,
      name: routine.name,
      trigger_scene: routine.triggerScene,
      trigger_keywords: [...routine.triggerKeywords],
      steps: [...routine.steps],
      allowed_tools: [...routine.allowedTools],
      enabled: routine.enabled,
    };
  }
  if (kind === "routine_toggle") {
    const toggle = payload as RoutineTogglePayload;
    return {
      ...(toggle.routineId ? { routine_id: toggle.routineId } : {}),
      ...(toggle.slug ? { slug: toggle.slug } : {}),
      enabled: toggle.enabled,
    };
  }
  const style = payload as StyleUpdatePayload;
  return {
    ...(style.tone !== undefined ? { tone: style.tone } : {}),
    ...(style.responseFormat !== undefined ? { response_format: style.responseFormat } : {}),
    ...(style.verbosity !== undefined ? { verbosity: style.verbosity } : {}),
    ...(style.emphasis !== undefined ? { emphasis: [...style.emphasis] } : {}),
  };
}

export function fromDbProposalPayload(
  kind: ProceduralProposalKind,
  raw: unknown,
): ProceduralProposalPayload {
  const rec = asRecord(raw);
  if (kind === "routine_upsert") {
    return {
      slug: String(rec.slug ?? ""),
      name: String(rec.name ?? ""),
      triggerScene: String(rec.trigger_scene ?? rec.triggerScene ?? ""),
      triggerKeywords: asStringArray(rec.trigger_keywords ?? rec.triggerKeywords),
      steps: asStringArray(rec.steps),
      allowedTools: asStringArray(rec.allowed_tools ?? rec.allowedTools) as RoutineAllowedTool[],
      enabled: typeof rec.enabled === "boolean" ? rec.enabled : true,
    };
  }
  if (kind === "routine_toggle") {
    const routineId = typeof rec.routine_id === "string"
      ? rec.routine_id
      : typeof rec.routineId === "string"
        ? rec.routineId
        : undefined;
    const slug = typeof rec.slug === "string" ? rec.slug : undefined;
    return {
      ...(routineId ? { routineId } : {}),
      ...(slug ? { slug } : {}),
      enabled: rec.enabled === true,
    };
  }
  const responseFormat = rec.response_format ?? rec.responseFormat;
  return {
    ...(rec.tone !== undefined ? { tone: rec.tone as StyleTone | null } : {}),
    ...(responseFormat !== undefined
      ? { responseFormat: responseFormat as ResponseFormat | null }
      : {}),
    ...(rec.verbosity !== undefined ? { verbosity: rec.verbosity as StyleVerbosity | null } : {}),
    ...(rec.emphasis !== undefined
      ? { emphasis: asStringArray(rec.emphasis) as StyleEmphasisKey[] }
      : {}),
  };
}

export function rowToProceduralProposal(row: ProceduralProposalDbRow): ProceduralProposal {
  const kind = row.proposal_kind as ProceduralProposalKind;
  return {
    id: row.id,
    userId: row.user_id,
    proposalKind: kind,
    payload: fromDbProposalPayload(kind, row.payload),
    summary: row.summary,
    status: row.status as ProceduralProposalStatus,
    createdAt: stamp(row.created_at),
    decidedAt: row.decided_at ? stamp(row.decided_at) : null,
  };
}

export function rowToDailyRoutine(row: ProceduralRoutineDbRow): DailyRoutine {
  return {
    id: row.id,
    userId: row.user_id,
    slug: row.slug,
    name: row.name,
    triggerScene: row.trigger_scene,
    triggerKeywords: row.trigger_keywords ?? [],
    steps: row.steps ?? [],
    allowedTools: (row.allowed_tools ?? []) as RoutineAllowedTool[],
    enabled: Boolean(row.enabled),
    version: Number(row.version),
    sourceProposalId: row.source_proposal_id,
    createdAt: stamp(row.created_at),
    updatedAt: stamp(row.updated_at),
  };
}

export function rowToStylePreference(row: ProceduralStyleDbRow): StylePreference {
  return {
    userId: row.user_id,
    tone: (row.tone ?? null) as StyleTone | null,
    responseFormat: (row.response_format ?? null) as ResponseFormat | null,
    verbosity: (row.verbosity ?? null) as StyleVerbosity | null,
    emphasis: (row.emphasis ?? []) as StyleEmphasisKey[],
    version: Number(row.version),
    sourceProposalId: row.source_proposal_id,
    createdAt: stamp(row.created_at),
    updatedAt: stamp(row.updated_at),
  };
}

export function mapProceduralCommitRpc(data: unknown): ProceduralCommitResult {
  const rec = asRecord(data);
  if (rec.status === "not_committable") {
    return { kind: "not_committable" };
  }
  if (
    rec.status === "committed" &&
    typeof rec.proposal_id === "string" &&
    (rec.target_kind === "routine" || rec.target_kind === "style_preference") &&
    typeof rec.target_id === "string" &&
    typeof rec.version === "number"
  ) {
    return {
      kind: "committed",
      proposalId: rec.proposal_id,
      targetKind: rec.target_kind,
      targetId: rec.target_id,
      version: rec.version,
    };
  }
  return {
    kind: "error",
    cause: `unexpected procedural commit RPC payload: ${JSON.stringify(data)}`,
  };
}

export function mapProceduralVoidRpc(data: unknown): ProceduralVoidResult {
  const rec = asRecord(data);
  if (rec.status === "not_committable") {
    return { kind: "not_committable" };
  }
  if (rec.status === "voided" && typeof rec.proposal_id === "string") {
    return { kind: "voided", proposalId: rec.proposal_id };
  }
  return {
    kind: "error",
    cause: `unexpected procedural void RPC payload: ${JSON.stringify(data)}`,
  };
}

export function defaultProposalSummary(
  kind: ProceduralProposalKind,
  payload: ProceduralProposalPayload,
): string {
  if (kind === "routine_upsert") {
    const r = payload as RoutineUpsertPayload;
    return `Save daily routine "${r.name}" (${r.slug}) for scene: ${r.triggerScene}`;
  }
  if (kind === "routine_toggle") {
    const t = payload as RoutineTogglePayload;
    const action = t.enabled ? "Enable" : "Disable";
    return `${action} daily routine ${t.slug ?? t.routineId ?? ""}`.trim();
  }
  const s = payload as StyleUpdatePayload;
  const parts: string[] = [];
  if (s.tone !== undefined) parts.push(`tone=${s.tone ?? "default"}`);
  if (s.responseFormat !== undefined) parts.push(`format=${s.responseFormat ?? "default"}`);
  if (s.verbosity !== undefined) parts.push(`verbosity=${s.verbosity ?? "default"}`);
  if (s.emphasis !== undefined) parts.push(`emphasis=[${s.emphasis.join(",")}]`);
  return `Update communication style preference (${parts.join(", ") || "reset"})`;
}

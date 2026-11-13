import { isMemoryKind, parseVector } from "./rank";
import type { MemoryRecord, MemoryStatus, MemoryStructured } from "./types";

export interface MemoryDbRow {
  readonly id: string;
  readonly user_id: string;
  readonly kind: string;
  readonly content: string;
  readonly structured: unknown;
  readonly confidence: number | string;
  readonly status: string;
  readonly source_turn_ids: readonly string[] | null;
  readonly embedding: unknown;
  readonly created_at: string | Date;
  readonly updated_at: string | Date;
  readonly last_used_at: string | Date | null;
}

function asStructured(value: unknown): MemoryStructured {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
  return value as MemoryStructured;
}

function stamp(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : value;
}

export function rowToMemory(row: MemoryDbRow): MemoryRecord | undefined {
  if (!isMemoryKind(row.kind)) return undefined;
  if (row.status !== "pending" && row.status !== "active" && row.status !== "archived") {
    return undefined;
  }
  const confidence = Number(row.confidence);
  return {
    id: row.id,
    userId: row.user_id,
    kind: row.kind,
    content: row.content,
    structured: asStructured(row.structured),
    confidence: Number.isFinite(confidence) ? confidence : 0.6,
    status: row.status as MemoryStatus,
    sourceTurnIds: row.source_turn_ids ?? [],
    embedding: parseVector(row.embedding),
    createdAt: stamp(row.created_at),
    updatedAt: stamp(row.updated_at),
    lastUsedAt: row.last_used_at ? stamp(row.last_used_at) : null,
  };
}

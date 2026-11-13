// Layered memory (RFC 0020 M3).
//
// Distinct from the profile MemoryStore in src/lib/memoryStore.ts. These rows
// are sentences the user confirms. Recall never supplies a nutrition number;
// a portion alias is a gram mapping the commit function writes, and M4's
// meal_logger is what will read it.

import type { EmbeddingPort } from "@/evidence/embedding";

export const MEMORY_KINDS = [
  "preference",
  "aversion",
  "routine",
  "goal_context",
  "portion_alias",
  "other",
] as const;

export type MemoryKind = (typeof MEMORY_KINDS)[number];

export const MEMORY_STATUSES = ["pending", "active", "archived"] as const;

export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

export type MemoryOp = "add" | "merge" | "archive";

/** Above this cosine (or a lexical-only stand-in) a hit may enter the prompt. */
export const MEMORY_RECALL_MIN_SIMILARITY = 0.72;

/** Hard cap on memories injected into one turn. */
export const MEMORY_RECALL_LIMIT = 5;

/** How many neighbours SQL may return before the threshold and the cap. */
export const MEMORY_RECALL_CANDIDATES = 20;

/**
 * Similarity assigned when a row matches the query text and has no usable
 * vector. It sits just above MEMORY_RECALL_MIN_SIMILARITY. The SQL function
 * returns the same number only as a flag via `lexical`; the filter applies it.
 */
export const LEXICAL_ONLY_SIMILARITY = 0.75;

/** At or above this cosine, a new candidate is the same memory as an existing one. */
export const MEMORY_DEDUP_SIMILARITY = 0.92;

export const CORE_MEMORY_LIMIT = 8;

export const CURATOR_TURN_WINDOW = 6;

export interface MemoryStructured {
  readonly op?: MemoryOp;
  readonly targetId?: string;
  readonly [key: string]: unknown;
}

export interface MemoryRecord {
  readonly id: string;
  readonly userId: string;
  readonly kind: MemoryKind;
  readonly content: string;
  readonly structured: MemoryStructured;
  readonly confidence: number;
  readonly status: MemoryStatus;
  readonly sourceTurnIds: readonly string[];
  readonly embedding: readonly number[] | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastUsedAt: string | null;
}

export interface MemoryHit extends MemoryRecord {
  readonly similarity: number;
  readonly lexical: boolean;
}

export interface MemoryCandidate {
  readonly kind: MemoryKind;
  readonly content: string;
  readonly structured?: MemoryStructured;
  readonly confidence?: number;
  readonly sourceTurnIds?: readonly string[];
}

/**
 * Port both hosts implement (RFC 0020 M3).
 *
 * `recall` applies the similarity threshold and the cap of five. `propose`
 * inserts pending rows only. Confirm is what makes one active.
 */
export interface AgentMemoryStore {
  recall(query: string): Promise<readonly MemoryHit[]>;
  listPending(): Promise<readonly MemoryRecord[]>;
  listActive(limit: number): Promise<readonly MemoryRecord[]>;
  propose(candidates: readonly MemoryCandidate[]): Promise<readonly MemoryRecord[]>;
  confirm(id: string): Promise<MemoryRecord | undefined>;
  reject(id: string): Promise<MemoryRecord | undefined>;
  archive(id: string): Promise<MemoryRecord | undefined>;
  touch(ids: readonly string[]): Promise<void>;
  readWatermark(): Promise<string | null>;
  markCurated(turnId: string): Promise<void>;
}

export interface AgentMemoryStoreOptions {
  readonly userId: string;
  readonly embed?: EmbeddingPort;
  readonly now?: () => string;
}

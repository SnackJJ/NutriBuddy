import type { MemoryRecord, MemoryStructured } from "./types";

export interface MemoryDraft {
  readonly content: string;
  readonly structured: MemoryStructured;
  readonly embedding: readonly number[] | null;
  readonly confidence: number;
}

/**
 * What confirm does to a pending row.
 *
 * add → the row becomes active.
 * merge → the target takes this content; this row is archived.
 * archive → the target is archived; this row is archived.
 * A merge or archive without a target id leaves the row pending.
 */
export type ConfirmEffect =
  | { readonly type: "activate" }
  | { readonly type: "merge"; readonly targetId: string; readonly draft: MemoryDraft }
  | { readonly type: "archive"; readonly targetId: string }
  | { readonly type: "noop" };

export function confirmEffect(row: MemoryRecord): ConfirmEffect {
  const op = row.structured.op ?? "add";
  const targetId = row.structured.targetId;
  if (op === "add" || op === undefined) return { type: "activate" };
  if (typeof targetId !== "string" || targetId.length === 0) return { type: "noop" };
  if (op === "archive") return { type: "archive", targetId };
  return {
    type: "merge",
    targetId,
    draft: {
      content: row.content,
      structured: row.structured,
      embedding: row.embedding,
      confidence: row.confidence,
    },
  };
}

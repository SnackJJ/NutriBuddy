import { randomUUID } from "node:crypto";
import { confirmEffect } from "./apply";
import { selectRecalled, cosineSimilarity } from "./rank";
import {
  type AgentMemoryStore,
  type AgentMemoryStoreOptions,
  type MemoryCandidate,
  type MemoryHit,
  type MemoryRecord,
  type MemoryStatus,
} from "./types";

export interface MemoryTable {
  rows: MemoryRecord[];
  watermarks: Map<string, string>;
}

export function createMemoryTable(): MemoryTable {
  return { rows: [], watermarks: new Map() };
}

function clone(row: MemoryRecord): MemoryRecord {
  return { ...row, sourceTurnIds: [...row.sourceTurnIds], structured: { ...row.structured } };
}

export function createInMemoryAgentMemoryStore(
  options: AgentMemoryStoreOptions & {
    readonly table?: MemoryTable;
    readonly idFactory?: () => string;
  },
): AgentMemoryStore {
  const table = options.table ?? createMemoryTable();
  const now = options.now ?? (() => new Date().toISOString());
  const nextId = options.idFactory ?? randomUUID;
  const { userId, embed } = options;

  function owned(id: string): MemoryRecord | undefined {
    return table.rows.find((row) => row.id === id && row.userId === userId);
  }

  function replace(id: string, patch: Partial<MemoryRecord>): MemoryRecord | undefined {
    const index = table.rows.findIndex((row) => row.id === id && row.userId === userId);
    const current = table.rows[index];
    if (!current) return undefined;
    const next = { ...current, ...patch, updatedAt: now() };
    table.rows[index] = next;
    return clone(next);
  }

  return {
    async recall(query) {
      const [vector] = embed ? await embed.embed([query]) : [undefined];
      const queryKey = query.toLowerCase();
      const hits: MemoryHit[] = table.rows
        .filter((row) => row.userId === userId && row.status === "active")
        .map((row) => {
          const similarity =
            vector && row.embedding ? cosineSimilarity(vector, row.embedding) : 0;
          const lexical = queryKey.length > 0 && row.content.toLowerCase().includes(queryKey);
          return { ...clone(row), similarity, lexical };
        });
      return selectRecalled(hits);
    },

    async listPending() {
      return table.rows
        .filter((row) => row.userId === userId && row.status === "pending")
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
        .map(clone);
    },

    async listActive(limit) {
      return table.rows
        .filter((row) => row.userId === userId && row.status === "active")
        .sort((a, b) => b.confidence - a.confidence || b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit)
        .map(clone);
    },

    async propose(candidates) {
      const created: MemoryRecord[] = [];
      for (const candidate of candidates) {
        const content = candidate.content.trim();
        if (!content) continue;
        const [vector] = embed ? await embed.embed([content]) : [null];
        const row: MemoryRecord = {
          id: nextId(),
          userId,
          kind: candidate.kind,
          content,
          structured: { op: "add", ...candidate.structured },
          confidence: clampConfidence(candidate.confidence),
          status: "pending",
          sourceTurnIds: [...(candidate.sourceTurnIds ?? [])],
          embedding: vector ?? null,
          createdAt: now(),
          updatedAt: now(),
          lastUsedAt: null,
        };
        table.rows.push(row);
        created.push(clone(row));
      }
      return created;
    },

    async confirm(id) {
      const row = owned(id);
      if (!row || row.status !== "pending") return undefined;
      const effect = confirmEffect(row);
      if (effect.type === "noop") return undefined;
      if (effect.type === "activate") {
        return replace(id, { status: "active" });
      }
      if (effect.type === "archive") {
        const target = owned(effect.targetId);
        if (!target) return undefined;
        replace(effect.targetId, { status: "archived" });
        return replace(id, { status: "archived" });
      }
      const target = owned(effect.targetId);
      if (!target || target.status === "archived") return undefined;
      replace(effect.targetId, {
        content: effect.draft.content,
        structured: effect.draft.structured,
        embedding: effect.draft.embedding,
        confidence: effect.draft.confidence,
        status: "active",
      });
      return replace(id, { status: "archived" });
    },

    async reject(id) {
      return setStatus(owned(id), "pending", "archived", replace);
    },

    async archive(id) {
      const row = owned(id);
      if (!row || row.status === "archived") return undefined;
      return replace(id, { status: "archived" });
    },

    async touch(ids) {
      const stamp = now();
      for (const id of ids) {
        const row = owned(id);
        if (row && row.status === "active") replace(id, { lastUsedAt: stamp });
      }
    },

    async readWatermark() {
      return table.watermarks.get(userId) ?? null;
    },

    async markCurated(turnId) {
      table.watermarks.set(userId, turnId);
    },
  };
}

function clampConfidence(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0.6;
  return Math.min(1, Math.max(0, value));
}

function setStatus(
  row: MemoryRecord | undefined,
  from: MemoryStatus,
  to: MemoryStatus,
  replace: (id: string, patch: Partial<MemoryRecord>) => MemoryRecord | undefined,
): MemoryRecord | undefined {
  if (!row || row.status !== from) return undefined;
  return replace(row.id, { status: to });
}

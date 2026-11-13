import { randomUUID } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { confirmEffect } from "./apply";
import { selectRecalled, toVectorLiteral } from "./rank";
import { rowToMemory, type MemoryDbRow } from "./row";
import {
  MEMORY_RECALL_CANDIDATES,
  type AgentMemoryStore,
  type AgentMemoryStoreOptions,
  type MemoryCandidate,
  type MemoryHit,
  type MemoryRecord,
} from "./types";

export interface SupabaseAgentMemoryStoreOptions extends AgentMemoryStoreOptions {
  readonly client: SupabaseClient;
}

interface RecallRpcRow {
  readonly id: string;
  readonly similarity: number;
  readonly lexical: boolean;
}

export function createSupabaseAgentMemoryStore(
  options: SupabaseAgentMemoryStoreOptions,
): AgentMemoryStore {
  const { client, userId, embed } = options;
  const now = options.now ?? (() => new Date().toISOString());

  async function embedText(text: string): Promise<readonly number[] | null> {
    if (!embed) return null;
    try {
      const [vector] = await embed.embed([text]);
      return vector ?? null;
    } catch (error) {
      console.error("[memory] embedding failed", error);
      return null;
    }
  }

  async function byId(id: string): Promise<MemoryRecord | undefined> {
    const { data, error } = await client
      .from("memories")
      .select("*")
      .eq("id", id)
      .maybeSingle();
    if (error) throw new Error(`Failed to read memory: ${error.message}`);
    return data ? rowToMemory(data as MemoryDbRow) : undefined;
  }

  async function updateStatus(
    id: string,
    from: string,
    to: string,
  ): Promise<MemoryRecord | undefined> {
    const { data, error } = await client
      .from("memories")
      .update({ status: to, updated_at: now() })
      .eq("id", id)
      .eq("status", from)
      .select("*")
      .maybeSingle();
    if (error) throw new Error(`Failed to update memory: ${error.message}`);
    return data ? rowToMemory(data as MemoryDbRow) : undefined;
  }

  return {
    async recall(query) {
      const vector = await embedText(query);
      const { data, error } = await client.rpc("recall_memories", {
        query_embedding: vector ? toVectorLiteral(vector) : null,
        query_text: query,
        k: MEMORY_RECALL_CANDIDATES,
      });
      if (error) throw new Error(`Failed to recall memories: ${error.message}`);
      const ranked = (data ?? []) as RecallRpcRow[];
      if (ranked.length === 0) return [];
      const { data: rows, error: readError } = await client
        .from("memories")
        .select("*")
        .in(
          "id",
          ranked.map((row) => row.id),
        );
      if (readError) throw new Error(`Failed to read memories: ${readError.message}`);
      const byId = new Map(
        ((rows ?? []) as MemoryDbRow[]).flatMap((row) => {
          const memory = rowToMemory(row);
          return memory ? [[memory.id, memory] as const] : [];
        }),
      );
      const hits: MemoryHit[] = [];
      for (const rankedRow of ranked) {
        const memory = byId.get(rankedRow.id);
        if (!memory) continue;
        hits.push({
          ...memory,
          similarity: Number(rankedRow.similarity) || 0,
          lexical: rankedRow.lexical === true,
        });
      }
      return selectRecalled(hits);
    },

    async listPending() {
      const { data, error } = await client
        .from("memories")
        .select("*")
        .eq("status", "pending")
        .order("created_at", { ascending: false });
      if (error) throw new Error(`Failed to list memories: ${error.message}`);
      return ((data ?? []) as MemoryDbRow[]).flatMap((row) => {
        const memory = rowToMemory(row);
        return memory ? [memory] : [];
      });
    },

    async listActive(limit) {
      const { data, error } = await client
        .from("memories")
        .select("*")
        .eq("status", "active")
        .order("confidence", { ascending: false })
        .limit(limit);
      if (error) throw new Error(`Failed to list memories: ${error.message}`);
      return ((data ?? []) as MemoryDbRow[]).flatMap((row) => {
        const memory = rowToMemory(row);
        return memory ? [memory] : [];
      });
    },

    async propose(candidates) {
      const created: MemoryRecord[] = [];
      for (const candidate of candidates) {
        const content = candidate.content.trim();
        if (!content) continue;
        const vector = await embedText(content);
        const structured = { op: "add", ...candidate.structured };
        const { data, error } = await client
          .from("memories")
          .insert({
            id: randomUUID(),
            user_id: userId,
            kind: candidate.kind,
            content,
            structured,
            confidence: clampConfidence(candidate.confidence),
            status: "pending",
            source_turn_ids: [...(candidate.sourceTurnIds ?? [])],
            embedding: vector ? toVectorLiteral(vector) : null,
            created_at: now(),
            updated_at: now(),
          })
          .select("*")
          .single();
        if (error) throw new Error(`Failed to propose memory: ${error.message}`);
        const memory = rowToMemory(data as MemoryDbRow);
        if (memory) created.push(memory);
      }
      return created;
    },

    async confirm(id) {
      const row = await byId(id);
      if (!row || row.status !== "pending") return undefined;
      const effect = confirmEffect(row);
      if (effect.type === "noop") return undefined;
      if (effect.type === "activate") return updateStatus(id, "pending", "active");
      if (effect.type === "archive") {
        const target = await byId(effect.targetId);
        if (!target) return undefined;
        await updateStatus(effect.targetId, target.status, "archived");
        return updateStatus(id, "pending", "archived");
      }
      const target = await byId(effect.targetId);
      if (!target || target.status === "archived") return undefined;
      const { error } = await client
        .from("memories")
        .update({
          content: effect.draft.content,
          structured: effect.draft.structured,
          embedding: effect.draft.embedding ? toVectorLiteral(effect.draft.embedding) : null,
          confidence: effect.draft.confidence,
          status: "active",
          updated_at: now(),
        })
        .eq("id", effect.targetId)
        .neq("status", "archived");
      if (error) throw new Error(`Failed to merge memory: ${error.message}`);
      return updateStatus(id, "pending", "archived");
    },

    async reject(id) {
      return updateStatus(id, "pending", "archived");
    },

    async archive(id) {
      const row = await byId(id);
      if (!row || row.status === "archived") return undefined;
      return updateStatus(id, row.status, "archived");
    },

    async touch(ids) {
      if (ids.length === 0) return;
      const { error } = await client
        .from("memories")
        .update({ last_used_at: now() })
        .in("id", [...ids])
        .eq("status", "active");
      if (error) throw new Error(`Failed to touch memories: ${error.message}`);
    },

    async readWatermark() {
      const { data, error } = await client
        .from("memory_curator_watermarks")
        .select("through_turn_id")
        .maybeSingle();
      if (error) throw new Error(`Failed to read curator watermark: ${error.message}`);
      const turnId = (data as { through_turn_id?: string } | null)?.through_turn_id;
      return typeof turnId === "string" ? turnId : null;
    },

    async markCurated(turnId) {
      const { error } = await client.from("memory_curator_watermarks").upsert(
        {
          user_id: userId,
          through_turn_id: turnId,
          updated_at: now(),
        },
        { onConflict: "user_id" },
      );
      if (error) throw new Error(`Failed to mark curator watermark: ${error.message}`);
    },
  };
}

function clampConfidence(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0.6;
  return Math.min(1, Math.max(0, value));
}

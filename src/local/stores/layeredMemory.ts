import { randomUUID } from "node:crypto";
import { confirmEffect } from "@/agent/memory/apply";
import { selectRecalled, toVectorLiteral } from "@/agent/memory/rank";
import { rowToMemory, type MemoryDbRow } from "@/agent/memory/row";
import {
  MEMORY_RECALL_CANDIDATES,
  type AgentMemoryStore,
  type AgentMemoryStoreOptions,
  type MemoryCandidate,
  type MemoryHit,
  type MemoryRecord,
} from "@/agent/memory/types";
import type { PGlite } from "@electric-sql/pglite";
import { withRole, withSubject } from "../db/roles";

const COLUMNS = `
  id, user_id, kind, content, structured, confidence, status,
  source_turn_ids, embedding::text as embedding, created_at, updated_at, last_used_at
`;

export interface LocalAgentMemoryStoreOptions extends AgentMemoryStoreOptions {
  readonly db: PGlite;
}

export function createLocalAgentMemoryStore(
  options: LocalAgentMemoryStoreOptions,
): AgentMemoryStore {
  const { db, userId, embed } = options;
  const now = options.now ?? (() => new Date().toISOString());

  function asSession<T>(fn: () => Promise<T>): Promise<T> {
    return withSubject(db, userId, () => withRole(db, "authenticated", fn));
  }

  async function byId(id: string): Promise<MemoryRecord | undefined> {
    const result = await asSession(() =>
      db.query<MemoryDbRow>(
        `select ${COLUMNS} from public.memories where id = $1::uuid`,
        [id],
      ),
    );
    const row = result.rows[0];
    return row ? rowToMemory(row) : undefined;
  }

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

  return {
    async recall(query) {
      const vector = await embedText(query);
      const result = await asSession(() =>
        db.query<MemoryDbRow & { similarity: number; lexical: boolean }>(
          `select m.id, m.user_id, m.kind, m.content, m.structured, m.confidence,
                  m.status, m.source_turn_ids, m.embedding::text as embedding,
                  m.created_at, m.updated_at, m.last_used_at,
                  r.similarity, r.lexical
             from public.recall_memories($1::extensions.vector, $2::text, $3::int) r
             join public.memories m on m.id = r.id`,
          [vector ? toVectorLiteral(vector) : null, query, MEMORY_RECALL_CANDIDATES],
        ),
      );
      const hits: MemoryHit[] = [];
      for (const row of result.rows) {
        const memory = rowToMemory(row);
        if (!memory) continue;
        hits.push({
          ...memory,
          similarity: Number(row.similarity) || 0,
          lexical: row.lexical === true,
        });
      }
      return selectRecalled(hits);
    },

    async listPending() {
      const result = await asSession(() =>
        db.query<MemoryDbRow>(
          `select ${COLUMNS} from public.memories
            where status = 'pending'
            order by created_at desc`,
        ),
      );
      return result.rows.flatMap((row) => {
        const memory = rowToMemory(row);
        return memory ? [memory] : [];
      });
    },

    async listActive(limit) {
      const result = await asSession(() =>
        db.query<MemoryDbRow>(
          `select ${COLUMNS} from public.memories
            where status = 'active'
            order by confidence desc, updated_at desc
            limit $1`,
          [limit],
        ),
      );
      return result.rows.flatMap((row) => {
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
        const id = randomUUID();
        const stamp = now();
        const structured = { op: "add", ...candidate.structured };
        const result = await asSession(() =>
          db.query<MemoryDbRow>(
            `insert into public.memories (
               id, user_id, kind, content, structured, confidence, status,
               source_turn_ids, embedding, created_at, updated_at
             ) values (
               $1::uuid, $2::uuid, $3::public.memory_kind, $4, $5::jsonb, $6,
               'pending', $7::uuid[], $8::extensions.vector, $9::timestamptz, $9::timestamptz
             )
             returning ${COLUMNS}`,
            [
              id,
              userId,
              candidate.kind,
              content,
              JSON.stringify(structured),
              clampConfidence(candidate.confidence),
              [...(candidate.sourceTurnIds ?? [])],
              vector ? toVectorLiteral(vector) : null,
              stamp,
            ],
          ),
        );
        const row = result.rows[0];
        const memory = row ? rowToMemory(row) : undefined;
        if (memory) created.push(memory);
      }
      return created;
    },

    async confirm(id) {
      const row = await byId(id);
      if (!row || row.status !== "pending") return undefined;
      const effect = confirmEffect(row);
      if (effect.type === "noop") return undefined;
      if (effect.type === "activate") return updateStatus(db, userId, id, "pending", "active", now);
      if (effect.type === "archive") {
        const target = await byId(effect.targetId);
        if (!target) return undefined;
        await updateStatus(db, userId, effect.targetId, target.status, "archived", now);
        return updateStatus(db, userId, id, "pending", "archived", now);
      }
      const target = await byId(effect.targetId);
      if (!target || target.status === "archived") return undefined;
      await asSession(() =>
        db.query(
          `update public.memories
              set content = $2,
                  structured = $3::jsonb,
                  embedding = $4::extensions.vector,
                  confidence = $5,
                  status = 'active',
                  updated_at = $6::timestamptz
            where id = $1::uuid and status <> 'archived'`,
          [
            effect.targetId,
            effect.draft.content,
            JSON.stringify(effect.draft.structured),
            effect.draft.embedding ? toVectorLiteral(effect.draft.embedding) : null,
            effect.draft.confidence,
            now(),
          ],
        ),
      );
      return updateStatus(db, userId, id, "pending", "archived", now);
    },

    async reject(id) {
      return updateStatus(db, userId, id, "pending", "archived", now);
    },

    async archive(id) {
      const row = await byId(id);
      if (!row || row.status === "archived") return undefined;
      return updateStatus(db, userId, id, row.status, "archived", now);
    },

    async touch(ids) {
      if (ids.length === 0) return;
      await asSession(() =>
        db.query(
          `update public.memories
              set last_used_at = $2::timestamptz
            where id = any($1::uuid[]) and status = 'active'`,
          [[...ids], now()],
        ),
      );
    },

    async readWatermark() {
      const result = await asSession(() =>
        db.query<{ through_turn_id: string }>(
          "select through_turn_id from public.memory_curator_watermarks",
        ),
      );
      return result.rows[0]?.through_turn_id ?? null;
    },

    async markCurated(turnId) {
      const stamp = now();
      await asSession(() =>
        db.query(
          `insert into public.memory_curator_watermarks (user_id, through_turn_id, updated_at)
           values ($1::uuid, $2::uuid, $3::timestamptz)
           on conflict (user_id) do update
             set through_turn_id = excluded.through_turn_id,
                 updated_at = excluded.updated_at`,
          [userId, turnId, stamp],
        ),
      );
    },
  };
}

function clampConfidence(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0.6;
  return Math.min(1, Math.max(0, value));
}

async function updateStatus(
  db: PGlite,
  userId: string,
  id: string,
  from: string,
  to: string,
  now: () => string,
): Promise<MemoryRecord | undefined> {
  const result = await withSubject(db, userId, () =>
    withRole(db, "authenticated", () =>
      db.query<MemoryDbRow>(
        `update public.memories
            set status = $3::public.memory_status, updated_at = $4::timestamptz
          where id = $1::uuid and status = $2::public.memory_status
          returning ${COLUMNS}`,
        [id, from, to, now()],
      ),
    ),
  );
  const row = result.rows[0];
  return row ? rowToMemory(row) : undefined;
}

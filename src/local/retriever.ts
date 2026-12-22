// Local RetrieverPort (ticket D7): the two Postgres rankings, one TypeScript fusion.
//
// This is a port-level mirror of `createSupabaseRetriever` in
// `src/evidence/retrieval.ts`, and it imports that module's fusion rule rather
// than reimplementing it: migration 0018's header is explicit that SQL only
// *ranks* (`ts_rank`, `<=>` — the two orderings TypeScript cannot express) and
// "nothing here fuses them". Keeping `fuseRankedChunks` as the single fusion
// implementation is what makes the in-memory retriever CI runs, the cloud
// retriever production runs and this local one agree on an order.
//
// Degradation is the cloud semantics, unchanged:
//   * a failed lexical query or vector query, or a failed embedding call, sets
//     `degraded: "unavailable"` — never a throw, never a silent empty block;
//   * both sides ran and found nothing → `degraded: "no_hits"`;
//   * any hit at all → no `degraded` field (even if the other side failed),
//     because the answer still has citable evidence.
//
// Every query runs as `authenticated` with the runtime `search_path` from
// `openLocalDatabase` (`public, extensions`): RLS decides that only chunks of
// active documents are retrievable, and the `<=>` operator resolves through the
// `extensions` schema — the same two facts as the cloud path.

import type { PGlite } from "@electric-sql/pglite";
import type { EmbeddingPort } from "../evidence/embedding";
import {
  RETRIEVAL_CANDIDATES,
  RETRIEVAL_TOP_SECTIONS,
  applyOptionalRerank,
  type RankedChunk,
  type RetrievalSide,
  type RetrieverPort,
  type TwoStageRerankOptions,
} from "../evidence/retrieval";
import { withRole } from "./db/roles";

/** One row of either 0018 function's `returns table (chunk_id, section_id, rank)`. */
interface RankedRow {
  readonly chunk_id: string;
  readonly section_id: string;
  readonly rank: number;
}

interface ChunkTextRow {
  readonly id: string;
  readonly heading_text: string;
  readonly text: string;
}

const LEXICAL_SQL =
  "select * from public.match_source_chunks_by_text($1::text, $2::int)";

const VECTOR_SQL =
  "select * from public.match_source_chunks_by_embedding($1::extensions.vector, $2::int)";

const CHUNK_TEXTS_SQL =
  "select id, heading_text, text from public.source_chunks where id = any($1::text[])";

export interface LocalRetrieverOptions extends TwoStageRerankOptions {
  readonly db: PGlite;
  /**
   * Query-side embedder. D8 supplies the WASM gte-small implementation; tests
   * supply a deterministic stub. Its failure is a labelled degradation here, not
   * an exception.
   */
  readonly embed: EmbeddingPort;
  /** Candidates fetched per side before fusion (default 20). */
  readonly candidates?: number;
  /** Called instead of throwing when a side fails; the caller decides the log. */
  readonly onFailure?: (
    side: RetrievalSide | "embedding",
    error: unknown,
  ) => void;
}

function asRankedChunks(rows: readonly RankedRow[]): RankedChunk[] {
  return rows.map((row) => ({
    chunkId: String(row.chunk_id),
    sectionId: String(row.section_id),
    rank: Number(row.rank),
  }));
}

function describeError(error: unknown): unknown {
  return error instanceof Error ? error.message : error;
}

export function createLocalRetriever(
  options: LocalRetrieverOptions,
): RetrieverPort {
  const { db, embed } = options;
  const candidates = options.candidates ?? RETRIEVAL_CANDIDATES;

  async function rank(
    sql: string,
    params: readonly unknown[],
  ): Promise<RankedChunk[]> {
    const result = await withRole(db, "authenticated", () =>
      db.query<RankedRow>(sql, [...params]),
    );
    return asRankedChunks(result.rows);
  }

  return {
    async retrieve(query, retrieveOptions = {}) {
      const limit = retrieveOptions.limit ?? RETRIEVAL_TOP_SECTIONS;
      let unavailable = false;

      // ── lexical side: 0018's ts_rank ordering ──────────────────────────
      let lexical: RankedChunk[] = [];
      try {
        lexical = await rank(LEXICAL_SQL, [query, candidates]);
      } catch (error) {
        unavailable = true;
        options.onFailure?.("lexical", describeError(error));
      }

      // ── vector side: embed, then 0018's cosine ordering ────────────────
      let vector: RankedChunk[] = [];
      let queryVector: readonly number[] | undefined;
      try {
        const vectors = await embed.embed([query]);
        queryVector = vectors[0];
      } catch (error) {
        unavailable = true;
        options.onFailure?.("embedding", describeError(error));
      }

      if (queryVector) {
        try {
          vector = await rank(VECTOR_SQL, [
            // A pgvector literal; the cast on the placeholder names the type.
            JSON.stringify(queryVector),
            candidates,
          ]);
        } catch (error) {
          unavailable = true;
          options.onFailure?.("vector", describeError(error));
        }
      }

      const stage = await applyOptionalRerank({
        query,
        lexical,
        vector,
        limit,
        rerank: options,
        loadChunkTexts: async (chunkIds) => {
          if (chunkIds.length === 0) return new Map();
          const result = await withRole(db, "authenticated", () =>
            db.query<ChunkTextRow>(CHUNK_TEXTS_SQL, [[...chunkIds]]),
          );
          const out = new Map<string, string>();
          for (const row of result.rows) {
            const heading = row.heading_text.trim();
            const full = heading.length > 0 ? `${heading}\n\n${row.text}` : row.text;
            if (full.trim().length > 0) out.set(String(row.id), full);
          }
          return out;
        },
      });
      if (stage.hits.length > 0) return stage;
      return { ...stage, degraded: unavailable ? "unavailable" : "no_hits" };
    },
  };
}

// Retrieval: the port, two-stage Recall -> Rerank pipeline, and the cloud/in-memory
// implementations (V1.1 / RFC 0013 §4-§5, plus two-stage Cross-Encoder reranking).
//
// Stage 1 (Coarse Recall): dual-path lexical (ts_rank) + vector (gte-small pgvector)
// chunk retrieval, merged deterministically with RRF.
// Stage 2 (Optional Rerank): pluggable Cross-Encoder (`RerankerPort`) over the
// top-N coarse chunk candidates under a strict timeout, then section-level
// aggregation (best chunk per section) preserving ADR 0005 section citations.
// Any reranker timeout or error falls back seamlessly to Stage-1 `fuseRankedChunks`.

import type { SupabaseClient } from "@supabase/supabase-js";
import type { EmbeddingPort } from "./embedding";
import {
  DEFAULT_RERANK_CANDIDATES,
  DEFAULT_RERANK_TIMEOUT_MS,
  rerankWithTimeout,
  type RerankDocument,
  type RerankScore,
  type RerankerPort,
} from "./reranker";

/** Reciprocal-rank constant. 60 is the value RRF is normally quoted with. */
export const RRF_K = 60;

/** Chunks fetched per side before fusion. Wider than the result on purpose. */
export const RETRIEVAL_CANDIDATES = 20;

/** Sections returned by default: RFC 0013 §5 budgets the context for five. */
export const RETRIEVAL_TOP_SECTIONS = 5;

export type RetrievalSide = "lexical" | "vector";

/** A chunk as one side ranked it. `rank` is 1-based; 0 means "unranked". */
export interface RankedChunk {
  readonly chunkId: string;
  readonly sectionId: string;
  readonly rank: number;
}

export interface RetrievalHit {
  readonly sectionId: string;
  /** The chunk that scored best for this section — the window worth injecting. */
  readonly chunkId: string;
  readonly score: number;
  /** Which sides surfaced this section. Both is the strongest signal available. */
  readonly via: readonly RetrievalSide[];
}

export interface CoarseChunkCandidate {
  readonly chunkId: string;
  readonly sectionId: string;
  readonly coarseScore: number;
  readonly via: readonly RetrievalSide[];
}

/**
 * Why retrieval returned nothing.
 *
 * - `unavailable`: the vector side or the database could not be reached. The
 *   answer must still not invent a source, and the turn is a candidate for the
 *   infrastructure bucket rather than the capability one.
 * - `no_hits`: retrieval ran and the corpus has nothing for this query.
 */
export type RetrievalDegradation = "unavailable" | "no_hits";

export interface RetrievalResult {
  readonly hits: readonly RetrievalHit[];
  readonly degraded?: RetrievalDegradation;
  /** Two-stage rerank observability. */
  readonly rerankEnabled?: boolean;
  readonly rerankFallback?: boolean;
  readonly candidateCount?: number;
  readonly latencyMs?: number;
  readonly rerankModel?: string;
  readonly rerankFallbackReason?: string;
}

export interface RetrieverPort {
  retrieve(query: string, options?: { readonly limit?: number }): Promise<RetrievalResult>;
}

/**
 * Reciprocal rank fusion, one section at a time.
 *
 * Per-section score is the *best* chunk's RRF score rather than the sum over its
 * chunks: summing would let a section with many chunks outrank a section that
 * answers the question, which is how a 43k-character reference list would have
 * won the ranking had it been indexed at all (§3 excluded it for the same reason
 * from the other direction).
 *
 * Ties break on section id so the order is a function of the inputs, not of the
 * order Postgres happened to return rows in.
 */
export function fuseRankedChunks(
  lexical: readonly RankedChunk[],
  vector: readonly RankedChunk[],
  limit: number = RETRIEVAL_TOP_SECTIONS,
  k: number = RRF_K,
): readonly RetrievalHit[] {
  const best = new Map<string, { chunkId: string; score: number; via: Set<RetrievalSide> }>();

  const absorb = (chunks: readonly RankedChunk[], side: RetrievalSide): void => {
    for (const chunk of chunks) {
      if (chunk.rank < 1) continue;
      const contribution = 1 / (k + chunk.rank);
      const current = best.get(chunk.sectionId);
      if (!current) {
        best.set(chunk.sectionId, {
          chunkId: chunk.chunkId,
          score: contribution,
          via: new Set([side]),
        });
        continue;
      }
      const better = contribution > current.score;
      best.set(chunk.sectionId, {
        chunkId: better ? chunk.chunkId : current.chunkId,
        score: Math.max(current.score, contribution),
        via: current.via.add(side),
      });
    }
  };

  absorb(lexical, "lexical");
  absorb(vector, "vector");

  return [...best.entries()]
    .map(([sectionId, entry]) => ({
      sectionId,
      chunkId: entry.chunkId,
      score: entry.score,
      via: [...entry.via].sort(),
    }))
    .sort((a, b) => (b.score - a.score) || (a.sectionId < b.sectionId ? -1 : a.sectionId > b.sectionId ? 1 : 0))
    .slice(0, Math.max(0, limit));
}

/**
 * Deduplicate dual-path recalled chunks and order by combined chunk-level RRF
 * score (`1/(k + lexRank) + 1/(k + vecRank)`) so chunks surfaced by both sides
 * rise to the top of the Stage-2 rerank candidate pool.
 */
export function collectCoarseChunkCandidates(
  lexical: readonly RankedChunk[],
  vector: readonly RankedChunk[],
  candidateLimit: number = DEFAULT_RERANK_CANDIDATES,
  k: number = RRF_K,
): readonly CoarseChunkCandidate[] {
  const byChunk = new Map<
    string,
    { sectionId: string; coarseScore: number; via: Set<RetrievalSide> }
  >();

  const absorb = (chunks: readonly RankedChunk[], side: RetrievalSide): void => {
    for (const chunk of chunks) {
      if (chunk.rank < 1) continue;
      const contribution = 1 / (k + chunk.rank);
      const current = byChunk.get(chunk.chunkId);
      if (!current) {
        byChunk.set(chunk.chunkId, {
          sectionId: chunk.sectionId,
          coarseScore: contribution,
          via: new Set([side]),
        });
        continue;
      }
      current.coarseScore += contribution;
      current.via.add(side);
    }
  };

  absorb(lexical, "lexical");
  absorb(vector, "vector");

  return [...byChunk.entries()]
    .map(([chunkId, entry]) => ({
      chunkId,
      sectionId: entry.sectionId,
      coarseScore: entry.coarseScore,
      via: [...entry.via].sort(),
    }))
    .sort(
      (a, b) =>
        b.coarseScore - a.coarseScore ||
        (a.chunkId < b.chunkId ? -1 : a.chunkId > b.chunkId ? 1 : 0),
    )
    .slice(0, Math.max(0, candidateLimit));
}

/**
 * Aggregate Stage-2 reranked chunk scores back to section-level hits (ADR 0005),
 * picking the highest-scoring chunk per section and preserving provenance `via`.
 */
export function aggregateRerankedChunksToSections(
  candidates: readonly CoarseChunkCandidate[],
  scores: readonly RerankScore[],
  limit: number = RETRIEVAL_TOP_SECTIONS,
): readonly RetrievalHit[] {
  const candidateById = new Map(candidates.map((c) => [c.chunkId, c]));
  const viaBySection = new Map<string, Set<RetrievalSide>>();
  for (const c of candidates) {
    let set = viaBySection.get(c.sectionId);
    if (!set) {
      set = new Set();
      viaBySection.set(c.sectionId, set);
    }
    for (const side of c.via) set.add(side);
  }

  const bestBySection = new Map<string, { chunkId: string; score: number }>();
  for (const scored of scores) {
    const candidate = candidateById.get(scored.id);
    if (!candidate || !Number.isFinite(scored.score)) continue;
    const current = bestBySection.get(candidate.sectionId);
    if (
      !current ||
      scored.score > current.score ||
      (scored.score === current.score && candidate.chunkId < current.chunkId)
    ) {
      bestBySection.set(candidate.sectionId, {
        chunkId: candidate.chunkId,
        score: scored.score,
      });
    }
  }

  return [...bestBySection.entries()]
    .map(([sectionId, best]) => ({
      sectionId,
      chunkId: best.chunkId,
      score: best.score,
      via: [...(viaBySection.get(sectionId) ?? [])].sort(),
    }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        (a.sectionId < b.sectionId ? -1 : a.sectionId > b.sectionId ? 1 : 0),
    )
    .slice(0, Math.max(0, limit));
}

export interface TwoStageRerankOptions {
  readonly reranker?: RerankerPort;
  readonly rerankTimeoutMs?: number;
  readonly rerankCandidates?: number;
  readonly nowMs?: () => number;
  readonly onRerankFallback?: (reason: string) => void;
}

/**
 * Shared Stage-1 coarse fusion + Stage-2 optional Cross-Encoder reranking helper
 * used by the in-memory, cloud Supabase, and local PGlite retrievers.
 */
export async function applyOptionalRerank(input: {
  readonly query: string;
  readonly lexical: readonly RankedChunk[];
  readonly vector: readonly RankedChunk[];
  readonly limit: number;
  readonly rerank?: TwoStageRerankOptions;
  readonly loadChunkTexts: (
    chunkIds: readonly string[],
  ) => Promise<ReadonlyMap<string, string>>;
}): Promise<Omit<RetrievalResult, "degraded">> {
  const fallbackHits = fuseRankedChunks(input.lexical, input.vector, input.limit);
  const candidatePool = collectCoarseChunkCandidates(
    input.lexical,
    input.vector,
    input.rerank?.rerankCandidates ?? DEFAULT_RERANK_CANDIDATES,
  );
  const reranker = input.rerank?.reranker;

  if (!reranker) {
    return {
      hits: fallbackHits,
      rerankEnabled: false,
      rerankFallback: false,
      candidateCount: candidatePool.length,
      latencyMs: 0,
    };
  }

  if (candidatePool.length === 0) {
    return {
      hits: fallbackHits,
      rerankEnabled: true,
      rerankFallback: false,
      candidateCount: 0,
      latencyMs: 0,
      rerankModel: reranker.model,
    };
  }

  let chunkTexts: ReadonlyMap<string, string>;
  try {
    chunkTexts = await input.loadChunkTexts(candidatePool.map((c) => c.chunkId));
  } catch (error) {
    const reason = `chunk text load failed: ${error instanceof Error ? error.message : String(error)}`;
    input.rerank?.onRerankFallback?.(reason);
    return {
      hits: fallbackHits,
      rerankEnabled: true,
      rerankFallback: true,
      candidateCount: candidatePool.length,
      latencyMs: 0,
      rerankModel: reranker.model,
      rerankFallbackReason: reason,
    };
  }

  const docs: RerankDocument[] = [];
  for (const candidate of candidatePool) {
    const text = chunkTexts.get(candidate.chunkId);
    if (text && text.trim().length > 0) {
      docs.push({ id: candidate.chunkId, text });
    }
  }

  if (docs.length === 0) {
    const reason = "no candidate chunk text available for reranking";
    input.rerank?.onRerankFallback?.(reason);
    return {
      hits: fallbackHits,
      rerankEnabled: true,
      rerankFallback: true,
      candidateCount: candidatePool.length,
      latencyMs: 0,
      rerankModel: reranker.model,
      rerankFallbackReason: reason,
    };
  }

  const exec = await rerankWithTimeout(reranker, input.query, docs, {
    timeoutMs: input.rerank?.rerankTimeoutMs ?? DEFAULT_RERANK_TIMEOUT_MS,
    nowMs: input.rerank?.nowMs,
  });

  if (!exec.ok) {
    input.rerank?.onRerankFallback?.(exec.error);
    return {
      hits: fallbackHits,
      rerankEnabled: true,
      rerankFallback: true,
      candidateCount: docs.length,
      latencyMs: exec.latencyMs,
      rerankModel: reranker.model,
      rerankFallbackReason: exec.error,
    };
  }

  const rerankedHits = aggregateRerankedChunksToSections(
    candidatePool,
    exec.scores,
    input.limit,
  );
  if (rerankedHits.length === 0) {
    const reason = "reranker returned no mappable section hits";
    input.rerank?.onRerankFallback?.(reason);
    return {
      hits: fallbackHits,
      rerankEnabled: true,
      rerankFallback: true,
      candidateCount: docs.length,
      latencyMs: exec.latencyMs,
      rerankModel: reranker.model,
      rerankFallbackReason: reason,
    };
  }

  return {
    hits: rerankedHits,
    rerankEnabled: true,
    rerankFallback: false,
    candidateCount: docs.length,
    latencyMs: exec.latencyMs,
    rerankModel: reranker.model,
  };
}

// ── in-memory retriever: the CI default ────────────────────────────────────

export interface InMemoryChunk {
  readonly chunkId: string;
  readonly sectionId: string;
  readonly text: string;
}

function tokens(text: string): readonly string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 2);
}

/**
 * A retriever over an in-memory corpus, with no database and no network.
 *
 * It exists for the same reason `NUTRIBUDDY_QUERY_RUNNER=memory` does: the
 * ordering rules are worth asserting in CI, and a test that needs a corpus in
 * Postgres is a test that mostly runs nowhere. The scoring is deliberately naive
 * — term overlap, not BM25 — because it is not the thing under test; the fusion
 * and the degradation signals are.
 */
export function createInMemoryRetriever(
  chunks: readonly InMemoryChunk[],
  options: TwoStageRerankOptions & {
    readonly embed?: EmbeddingPort;
    readonly vectors?: readonly (readonly number[])[];
  } = {},
): RetrieverPort {
  const ids = new Set(chunks.map((chunk) => chunk.chunkId));
  if (ids.size !== chunks.length) {
    // Rejected at construction: a duplicate id means the fusion would silently
    // collapse two different chunks, and the resulting ranking would be wrong in
    // a way no downstream assertion could attribute.
    throw new Error("in-memory retriever: duplicate chunk id in the corpus");
  }
  const chunkTextMap = new Map(chunks.map((chunk) => [chunk.chunkId, chunk.text]));

  return {
    async retrieve(query, retrieveOptions = {}) {
      const limit = retrieveOptions.limit ?? RETRIEVAL_TOP_SECTIONS;
      const queryTokens = new Set(tokens(query));

      const scored = chunks
        .map((chunk) => {
          const chunkTokens = tokens(chunk.text);
          const overlap = chunkTokens.filter((token) => queryTokens.has(token)).length;
          return { chunk, overlap };
        })
        .filter((entry) => entry.overlap > 0)
        .sort((a, b) =>
          b.overlap - a.overlap || (a.chunk.chunkId < b.chunk.chunkId ? -1 : a.chunk.chunkId > b.chunk.chunkId ? 1 : 0),
        );

      const lexical: RankedChunk[] = scored.map((entry, position) => ({
        chunkId: entry.chunk.chunkId,
        sectionId: entry.chunk.sectionId,
        rank: position + 1,
      }));

      let vector: RankedChunk[] = [];
      if (options.vectors && options.vectors.length === chunks.length) {
        const queryVector = options.embed ? await options.embed.embed([query]).then((rows) => rows[0]) : undefined;
        if (queryVector) {
          vector = chunks
            .map((chunk, position) => ({
              chunk,
              distance: cosineDistance(queryVector, options.vectors?.[position] ?? []),
            }))
            .filter((entry) => Number.isFinite(entry.distance))
            .sort((a, b) =>
              a.distance - b.distance || (a.chunk.chunkId < b.chunk.chunkId ? -1 : a.chunk.chunkId > b.chunk.chunkId ? 1 : 0),
            )
            .map((entry, position) => ({
              chunkId: entry.chunk.chunkId,
              sectionId: entry.chunk.sectionId,
              rank: position + 1,
            }));
        }
      }

      const stage = await applyOptionalRerank({
        query,
        lexical,
        vector,
        limit,
        rerank: options,
        loadChunkTexts: async (chunkIds) => {
          const out = new Map<string, string>();
          for (const id of chunkIds) {
            const text = chunkTextMap.get(id);
            if (text !== undefined) out.set(id, text);
          }
          return out;
        },
      });
      return stage.hits.length > 0 ? stage : { ...stage, degraded: "no_hits" };
    },
  };
}

function cosineDistance(a: readonly number[], b: readonly number[]): number {
  if (a.length === 0 || a.length !== b.length) return Number.NaN;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let index = 0; index < a.length; index += 1) {
    dot += a[index] * b[index];
    normA += a[index] * a[index];
    normB += b[index] * b[index];
  }
  if (normA === 0 || normB === 0) return Number.NaN;
  return 1 - dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// ── Postgres retriever: production ─────────────────────────────────────────

interface RankedRow {
  readonly chunk_id: string;
  readonly section_id: string;
  readonly rank: number;
}

function asRankedChunks(rows: readonly RankedRow[] | null): readonly RankedChunk[] {
  return (rows ?? []).map((row) => ({
    chunkId: String(row.chunk_id),
    sectionId: String(row.section_id),
    rank: Number(row.rank),
  }));
}

/**
 * The production retriever: two ranking functions, one fusion.
 *
 * A failed embedding call or a failed query returns `unavailable` rather than
 * throwing: the turn has an answer to give, and ADR 0004 §4 requires it to give
 * one without a citation instead of falling back to the model's memory or
 * failing the request outright.
 */
export function createSupabaseRetriever(
  client: SupabaseClient,
  options: TwoStageRerankOptions & {
    readonly embed: EmbeddingPort;
    readonly candidates?: number;
    /** Called instead of throwing when a side fails; the caller decides the log. */
    readonly onFailure?: (side: RetrievalSide | "embedding", error: unknown) => void;
  },
): RetrieverPort {
  const candidates = options.candidates ?? RETRIEVAL_CANDIDATES;

  return {
    async retrieve(query, retrieveOptions = {}) {
      const limit = retrieveOptions.limit ?? RETRIEVAL_TOP_SECTIONS;
      let unavailable = false;

      const lexicalResult = await client
        .rpc("match_source_chunks_by_text", { query_text: query, match_count: candidates })
        .then((result) => result, (error: unknown) => ({ data: null, error }));
      if (lexicalResult.error) {
        unavailable = true;
        options.onFailure?.("lexical", lexicalResult.error);
      }

      let vectorRows: readonly RankedChunk[] = [];
      const embedding = await options.embed.embed([query]).then(
        (rows) => rows[0],
        (error: unknown) => {
          unavailable = true;
          options.onFailure?.("embedding", error);
          return undefined;
        },
      );

      if (embedding) {
        const vectorResult = await client
          .rpc("match_source_chunks_by_embedding", {
            // A pgvector literal: PostgREST carries the custom type as text.
            query_embedding: JSON.stringify(embedding),
            match_count: candidates,
          })
          .then((result) => result, (error: unknown) => ({ data: null, error }));
        if (vectorResult.error) {
          unavailable = true;
          options.onFailure?.("vector", vectorResult.error);
        } else {
          vectorRows = asRankedChunks(vectorResult.data as RankedRow[] | null);
        }
      }

      const lexicalRows = asRankedChunks(lexicalResult.data as RankedRow[] | null);
      const stage = await applyOptionalRerank({
        query,
        lexical: lexicalRows,
        vector: vectorRows,
        limit,
        rerank: options,
        loadChunkTexts: async (chunkIds) => {
          if (chunkIds.length === 0) return new Map();
          const { data, error } = await client
            .from("source_chunks")
            .select("id, heading_text, text")
            .in("id", [...chunkIds]);
          if (error) throw new Error(error.message);
          const out = new Map<string, string>();
          for (const row of (data ?? []) as { id?: unknown; heading_text?: unknown; text?: unknown }[]) {
            const id = String(row.id ?? "");
            const heading = typeof row.heading_text === "string" ? row.heading_text.trim() : "";
            const body = typeof row.text === "string" ? row.text : "";
            const full = heading.length > 0 ? `${heading}\n\n${body}` : body;
            if (id && full.trim().length > 0) out.set(id, full);
          }
          return out;
        },
      });
      if (stage.hits.length > 0) return stage;
      return { ...stage, degraded: unavailable ? "unavailable" : "no_hits" };
    },
  };
}

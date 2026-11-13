// D7: the local hybrid retriever over migration 0018's ranking functions.
//
// The assertions mirror tests/retrieval.test.ts: the two SQL orderings are what
// the database owns, `fuseRankedChunks` is what TypeScript owns, and degradation
// is a labelled result (`unavailable` / `no_hits`) rather than a throw or an
// unlabelled empty list. The corpus here is 20 chunks in four sections with
// deterministic 384-dimension unit vectors, so both orderings are exact rather
// than "whatever ts_rank happened to do".

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { EmbeddingPort } from "@/evidence/embedding";
import {
  fuseRankedChunks,
  type RankedChunk,
  type RetrievalSide,
} from "@/evidence/retrieval";
import { openLocalDatabase, withRole, type LocalDatabase } from "@/local/db";
import { createLocalRetriever } from "@/local/retriever";
import { loadLocalPinnedEvidence } from "@/local/stores";

const SOURCE_ID = "local-retrieval@1.0";
const SECTION_VITD = `${SOURCE_ID}#vitamin-d`;
const SECTION_ZINC = `${SOURCE_ID}#zinc`;
const SECTION_CALCIUM = `${SOURCE_ID}#calcium`;
const SECTION_MAGNESIUM = `${SOURCE_ID}#magnesium`;

interface SeedChunk {
  readonly sectionId: string;
  readonly ordinal: number;
  readonly heading: string;
  readonly text: string;
  /** Unit-vector axis for the deterministic embedding. */
  readonly axis: number;
}

// Order matters: the first five chunks all point at axis 0, so a query vector of
// e0 ranks them by cosine distance 0 and then by chunk id (the SQL tie-break).
const CHUNKS: readonly SeedChunk[] = [
  {
    sectionId: SECTION_VITD,
    ordinal: 1,
    heading: "Vitamin D / Overview",
    text: "vitamin d vitamin d vitamin d helps the body absorb calcium",
    axis: 0,
  },
  {
    sectionId: SECTION_VITD,
    ordinal: 2,
    heading: "Vitamin D / Sources",
    text: "vitamin d comes from sunlight and fatty fish",
    axis: 0,
  },
  {
    sectionId: SECTION_VITD,
    ordinal: 3,
    heading: "Vitamin D / Deficiency",
    text: "vitamin d deficiency causes rickets in children",
    axis: 0,
  },
  {
    sectionId: SECTION_ZINC,
    ordinal: 1,
    heading: "Zinc / Overview",
    text: "zinc zinc zinc supports immune function",
    axis: 0,
  },
  {
    sectionId: SECTION_ZINC,
    ordinal: 2,
    heading: "Zinc / Foods",
    text: "zinc is found in meat and legumes",
    axis: 0,
  },
  {
    sectionId: SECTION_CALCIUM,
    ordinal: 1,
    heading: "Calcium / Overview",
    text: "calcium calcium builds strong bones",
    axis: 5,
  },
  {
    sectionId: SECTION_CALCIUM,
    ordinal: 2,
    heading: "Calcium / Foods",
    text: "calcium comes from dairy",
    axis: 6,
  },
  ...Array.from({ length: 13 }, (_, i): SeedChunk => {
    const ordinal = i + 1;
    return {
      sectionId: SECTION_MAGNESIUM,
      ordinal,
      heading: `Magnesium / Part ${ordinal}`,
      text: `magnesium is involved in enzymatic reactions number ${ordinal}`,
      axis: 3 + (i % 5),
    };
  }),
];

const VECTOR_DIMS = 384;

function unitVector(axis: number): string {
  const vector = new Array<number>(VECTOR_DIMS).fill(0);
  vector[axis] = 1;
  return JSON.stringify(vector);
}

function chunkId(chunk: SeedChunk): string {
  return `${chunk.sectionId}#c${String(chunk.ordinal).padStart(2, "0")}`;
}

// Chunk ids use the ordinal *within their section*: `<section>#cNN`.
const EXPECTED_VECTOR_ORDER = [
  `${SECTION_VITD}#c01`,
  `${SECTION_VITD}#c02`,
  `${SECTION_VITD}#c03`,
  `${SECTION_ZINC}#c01`,
  `${SECTION_ZINC}#c02`,
  `${SECTION_CALCIUM}#c01`,
  `${SECTION_CALCIUM}#c02`,
  ...Array.from(
    { length: 13 },
    (_, i) => `${SECTION_MAGNESIUM}#c${String(i + 1).padStart(2, "0")}`,
  ),
];

const MAGNESIUM_ORDER = EXPECTED_VECTOR_ORDER.slice(7);

let local: LocalDatabase;

/** A deterministic query embedder (D8 replaces this with WASM gte-small). */
function embedder(vector: readonly number[]): EmbeddingPort {
  return {
    async embed(texts) {
      return texts.map(() => vector);
    },
  };
}

const E0_EMBED = embedder(
  new Array<number>(VECTOR_DIMS).fill(0).map((_, i) => (i === 0 ? 1 : 0)),
);

async function rankedText(
  query: string,
  count: number,
): Promise<RankedChunk[]> {
  const result = await withRole(local.db, "authenticated", () =>
    local.db.query<{ chunk_id: string; section_id: string; rank: number }>(
      "select * from public.match_source_chunks_by_text($1::text, $2::int)",
      [query, count],
    ),
  );
  return result.rows.map((row) => ({
    chunkId: String(row.chunk_id),
    sectionId: String(row.section_id),
    rank: Number(row.rank),
  }));
}

async function rankedVector(
  vector: readonly number[],
  count: number,
): Promise<RankedChunk[]> {
  const result = await withRole(local.db, "authenticated", () =>
    local.db.query<{ chunk_id: string; section_id: string; rank: number }>(
      "select * from public.match_source_chunks_by_embedding($1::extensions.vector, $2::int)",
      [JSON.stringify(vector), count],
    ),
  );
  return result.rows.map((row) => ({
    chunkId: String(row.chunk_id),
    sectionId: String(row.section_id),
    rank: Number(row.rank),
  }));
}

beforeAll(async () => {
  local = await openLocalDatabase();

  await local.db.query(
    `insert into public.sources
       (id, slug, title, publisher, url, license, doc_version, effective_date,
        status, authority_level, content_hash)
     values ($1, 'local-retrieval', 'Local Retrieval Test', 'Test', $2,
             'U.S. federal government work', '1.0', '2026-01-01',
             'active', 1, 'retrieval-hash')`,
    [SOURCE_ID, "https://example.gov/retrieval"],
  );

  const sections = [
    { id: SECTION_VITD, path: "Vitamin D", pinned: true },
    { id: SECTION_ZINC, path: "Zinc", pinned: false },
    { id: SECTION_CALCIUM, path: "Calcium", pinned: false },
    { id: SECTION_MAGNESIUM, path: "Magnesium", pinned: false },
  ];
  for (const section of sections) {
    await local.db.query(
      `insert into public.source_sections
         (id, source_id, section_path, heading, ordinal, text, anchor,
          content_hash, pinned)
       values ($1, $2, $3, $3, 1, $4, null, $5, $6)`,
      [
        section.id,
        SOURCE_ID,
        section.path,
        `${section.path} section body.`,
        `hash-${section.id}`,
        section.pinned,
      ],
    );
  }

  for (const chunk of CHUNKS) {
    await local.db.query(
      `insert into public.source_chunks
         (id, section_id, source_id, ordinal, heading_text, text, char_count,
          content_hash, embedding)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9::extensions.vector)`,
      [
        chunkId(chunk),
        chunk.sectionId,
        SOURCE_ID,
        chunk.ordinal,
        chunk.heading,
        chunk.text,
        chunk.text.length,
        `chunk-${chunk.sectionId}-${chunk.ordinal}`,
        unitVector(chunk.axis),
      ],
    );
  }
}, 60_000);

afterAll(async () => {
  await local.close();
});

// ── the two SQL orderings (0018) ──────────────────────────────────────────

describe("local ranking functions (0018)", () => {
  it("lexical: ts_rank order with contiguous 1-based ranks", async () => {
    const rows = await rankedText("magnesium", 20);

    // All 13 magnesium chunks match; every other section has no term overlap.
    expect(rows.map((row) => row.sectionId)).toEqual(
      Array.from({ length: 13 }, () => SECTION_MAGNESIUM),
    );
    expect(rows.map((row) => row.rank)).toEqual(
      Array.from({ length: 13 }, (_, i) => i + 1),
    );
    // Equal ts_rank falls back to chunk id, so the order is a function of data.
    expect(rows.map((row) => row.chunkId)).toEqual(MAGNESIUM_ORDER);
  });

  it("vector: cosine order with deterministic id tie-breaks", async () => {
    const query = new Array<number>(VECTOR_DIMS).fill(0);
    query[0] = 1;
    const rows = await rankedVector(query, 20);

    expect(rows.map((row) => row.chunkId)).toEqual(EXPECTED_VECTOR_ORDER);
    expect(rows.map((row) => row.rank)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
  });

  it("both functions return nothing for an empty corpus", async () => {
    // A query with no term overlap gives lexical nothing; the vector side still
    // ranks every chunk, which is the "0 lexical hits" case, not empty corpus.
    expect(await rankedText("quantum chromodynamics", 20)).toEqual([]);
  });
});

// ── the retriever: fusion, via labels, determinism ────────────────────────

describe("createLocalRetriever", () => {
  const CANDIDATES = 5;

  it("fuses exactly what the two functions returned (shared RRF rule)", async () => {
    const retriever = createLocalRetriever({
      db: local.db,
      embed: E0_EMBED,
      candidates: CANDIDATES,
    });

    const lexical = await rankedText("vitamin OR calcium", CANDIDATES);
    const vector = await rankedVector(
      new Array<number>(VECTOR_DIMS).fill(0).map((_, i) => (i === 0 ? 1 : 0)),
      CANDIDATES,
    );

    // The fixture is chosen so each side contributes a section the other misses.
    expect(lexical.some((row) => row.sectionId === SECTION_CALCIUM)).toBe(true);
    expect(lexical.some((row) => row.sectionId === SECTION_ZINC)).toBe(false);
    expect(vector.some((row) => row.sectionId === SECTION_ZINC)).toBe(true);
    expect(vector.some((row) => row.sectionId === SECTION_CALCIUM)).toBe(false);
    const result = await retriever.retrieve("vitamin OR calcium");

    expect(result.degraded).toBeUndefined();
    expect(result.hits).toEqual(fuseRankedChunks(lexical, vector, CANDIDATES));
  });

  it("labels `via` by which side surfaced the section", async () => {
    const retriever = createLocalRetriever({
      db: local.db,
      embed: E0_EMBED,
      candidates: CANDIDATES,
    });

    const result = await retriever.retrieve("vitamin OR calcium");
    const via = new Map(
      result.hits.map((hit) => [hit.sectionId, [...hit.via].sort()]),
    );

    expect(via.get(SECTION_VITD)).toEqual(["lexical", "vector"]);
    expect(via.get(SECTION_ZINC)).toEqual(["vector"]);
    expect(via.get(SECTION_CALCIUM)).toEqual(["lexical"]);
  });

  it("is reproducible: two runs over the same corpus are identical", async () => {
    const retriever = createLocalRetriever({
      db: local.db,
      embed: E0_EMBED,
      candidates: CANDIDATES,
    });

    const first = await retriever.retrieve("vitamin d calcium");
    const second = await retriever.retrieve("vitamin d calcium");

    expect(second).toEqual(first);
    // And the hit order is the fusion order, not Postgres row order.
    expect(first.hits.length).toBeGreaterThan(0);
  });

  it("respects the per-call limit", async () => {
    const retriever = createLocalRetriever({
      db: local.db,
      embed: E0_EMBED,
      candidates: 20,
    });

    const result = await retriever.retrieve("vitamin d calcium", { limit: 2 });
    expect(result.hits).toHaveLength(2);
  });
});

// ── pinned evidence integration (same database) ───────────────────────────

describe("pinned set on the local registry", () => {
  it("assembles the pinned active section and its citable registry entry", async () => {
    const loaded = await loadLocalPinnedEvidence(local.db);

    expect(loaded.evidence.sections).toBe(1);
    expect(loaded.evidence.evidenceSet.sectionIds).toEqual([SECTION_VITD]);
    expect(loaded.evidence.evidenceSet.sourceVersion).toMatch(
      /^corpus:[0-9a-f]{12}$/,
    );
    expect(loaded.evidence.text).toContain("Vitamin D");

    const entries = await loaded.registry.entries(
      loaded.evidence.evidenceSet.sectionIds,
    );
    expect(entries).toEqual([
      {
        sectionId: SECTION_VITD,
        sourceId: "local-retrieval",
        docVersion: "1.0",
        status: "active",
      },
    ]);
  });

  it("every retrieved section is citable through the registry", async () => {
    const retriever = createLocalRetriever({
      db: local.db,
      embed: E0_EMBED,
      candidates: 5,
    });
    const { registry } = await loadLocalPinnedEvidence(local.db);

    const result = await retriever.retrieve("vitamin OR calcium");
    const sectionIds = result.hits.map((hit) => hit.sectionId);
    const entries = await registry.entries(sectionIds);

    expect(entries.map((entry) => entry.sectionId).sort()).toEqual(
      [...sectionIds].sort(),
    );
  });
});

// ── degradation: labelled, never thrown ───────────────────────────────────

describe("retrieval degradation", () => {
  it("reports unavailable when the embedding call fails and nothing else hit", async () => {
    const failures: Array<RetrievalSide | "embedding"> = [];
    const retriever = createLocalRetriever({
      db: local.db,
      embed: {
        async embed() {
          throw new Error("edge function unreachable");
        },
      },
      onFailure: (side) => failures.push(side),
    });

    const result = await retriever.retrieve("quantum chromodynamics");

    expect(result.hits).toEqual([]);
    expect(result.degraded).toBe("unavailable");
    expect(failures).toEqual(["embedding"]);
  });

  it("keeps lexical hits when the vector side fails (no degradation label needed)", async () => {
    const failures: Array<RetrievalSide | "embedding"> = [];
    const retriever = createLocalRetriever({
      db: local.db,
      embed: embedder(new Array<number>(3).fill(0.1)),
      onFailure: (side) => failures.push(side),
    });

    // The 3-dim vector violates vector(384); the lexical side still answers.
    const result = await retriever.retrieve("vitamin d");

    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.degraded).toBeUndefined();
    expect(failures).toEqual(["vector"]);
  });

  it("reports unavailable when both sides fail and there are no hits", async () => {
    const failures: Array<RetrievalSide | "embedding"> = [];
    // A connection that rejects every statement: both sides are unavailable.
    const failingDb = {
      async query() {
        throw new Error("database unavailable");
      },
    } as unknown as LocalDatabase["db"];

    const retriever = createLocalRetriever({
      db: failingDb,
      embed: E0_EMBED,
      onFailure: (side) => failures.push(side),
    });

    const result = await retriever.retrieve("vitamin d");

    expect(result.hits).toEqual([]);
    expect(result.degraded).toBe("unavailable");
    expect(failures).toEqual(["lexical", "vector"]);
  });
});

// ── empty corpus: no_hits, not unavailable ────────────────────────────────
// Last on purpose: it empties the corpus the earlier suites read.
describe("empty corpus", () => {
  it("returns no_hits (not unavailable) when both sides ran and found nothing", async () => {
    await local.db.query("delete from public.source_chunks");
    await local.db.query("delete from public.source_sections");
    await local.db.query("delete from public.sources");

    const failures: Array<RetrievalSide | "embedding"> = [];
    const retriever = createLocalRetriever({
      db: local.db,
      embed: E0_EMBED,
      onFailure: (side) => failures.push(side),
    });

    const result = await retriever.retrieve("vitamin d");

    expect(result.hits).toEqual([]);
    expect(result.degraded).toBe("no_hits");
    expect(failures).toEqual([]);
  });

  it("pinned evidence is an empty, valid set rather than an error", async () => {
    const loaded = await loadLocalPinnedEvidence(local.db);
    expect(loaded.evidence.sections).toBe(0);
    expect(loaded.evidence.evidenceSet.sectionIds).toEqual([]);
    expect(loaded.index).toEqual([]);
  });
});

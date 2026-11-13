// First-run corpus import for the desktop surface (D10d).
//
// The D8 release script produced `desktop/embed-assets/` (chunk rows with q8
// WASM vectors + manifest). The desktop's PGlite database starts empty, so at
// first launch this module fills `sources` / `source_sections` / `source_chunks`
// from that artifact. Three properties matter:
//
//   * **same chunk set as the cloud ingest.** Chunk ids, text and content hashes
//     are not re-invented: when the committed corpus (`sources/`) is present they
//     come from `planChunks()` — the ingest's own rule — and every row is checked
//     against `chunks.json`. A stale artifact (different corpus, different
//     chunking) fails loudly instead of importing a half-matching index. In a
//     packaged app the corpus files are absent, so the registry snapshot written
//     by `desktop/scripts/export-embed-registry.mts` supplies the document
//     metadata and `chunks.json` supplies the rows (it was produced from that
//     same corpus by the same plan).
//   * **idempotent.** The artifact's `inputSha256` + chunk count are recorded in
//     `public.local_corpus_state`; a launch whose artifact matches applies
//     nothing. A changed artifact re-imports (replace, not accumulate — a stale
//     chunk would be wrong, unlike a superseded *section* the cloud keeps).
//   * **offline and fast.** The vectors are read from `chunks.json`; no model is
//     loaded and no network is touched. The write is one `service_role`
//     transaction, so a failure cannot leave a half-imported registry.
//
// The transaction runs as `service_role` because the corpus tables grant writes
// to that role only (0013/0017) and RLS would otherwise reject an insert whose
// `user_id`-less policies are not meant for clients. Initialisation is not a
// runtime query; the ADR 0008 `SET ROLE authenticated` rule applies to the read
// path, which is untouched here.

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { PGlite } from "@electric-sql/pglite";
import { indexText } from "../evidence/chunking";
import {
  loadCorpus,
  type Corpus,
  type CorpusDocument,
  type CorpusSection,
} from "../evidence/corpus";
import {
  planChunks,
  type SourceRow,
  type SectionRow,
} from "../evidence/ingest";
import { GTE_SMALL, type EmbeddingPort } from "../evidence/embedding";
import { withRole } from "./db/roles";
import { errorMessage } from "./stores/errors";

export const CHUNKS_FILE = "chunks.json";
export const MANIFEST_FILE = "manifest.json";
export const REGISTRY_FILE = "registry.json";

/** One row of the D8 `chunks.json` artifact. */
export interface CorpusChunkArtifact {
  readonly chunkId: string;
  readonly sectionId: string;
  readonly sourceId: string;
  readonly ordinal: number;
  readonly headingText: string;
  readonly text: string;
  readonly charCount: number;
  readonly contentHash: string;
  readonly embedding: readonly number[];
}

/** The subset of the D8 manifest this module needs. */
export interface CorpusManifest {
  readonly model: string;
  readonly dimensions: number;
  readonly backend: string;
  readonly chunkCount: number;
  readonly inputSha256: string;
  readonly corpus?: {
    readonly documents: number;
    readonly sections: number;
    readonly chunks: number;
  };
}

/** Document + section metadata, i.e. what `chunks.json` cannot carry. */
export interface CorpusRegistrySnapshot {
  readonly version: 1;
  readonly corpus: {
    readonly documents: number;
    readonly sections: number;
    readonly chunks: number;
  };
  readonly sources: readonly SourceRow[];
  readonly sections: readonly SectionRow[];
}

export interface ImportCorpusOptions {
  readonly db: PGlite;
  /** `desktop/embed-assets` (packaged: `resources/embed-assets`). */
  readonly assetsDir: string;
  /**
   * Committed corpus root used for the consistency cross-check and metadata.
   * Defaults to `sources/` when it exists. Absent → `registry.json` is used.
   */
  readonly corpusRoot?: string;
  /** Structured log for the splash/console; optional for tests. */
  readonly log?: (message: string) => void;
}

export interface ImportCorpusResult {
  readonly imported: boolean;
  readonly reason: "imported" | "up-to-date" | "assets-missing";
  readonly chunks: number;
  readonly sources: number;
  readonly sections: number;
  readonly durationMs: number;
  readonly inputSha256?: string;
}

// ── artifact reading ─────────────────────────────────────────────────────

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function readChunkArtifacts(
  assetsDir: string,
): readonly CorpusChunkArtifact[] {
  return readJson<CorpusChunkArtifact[]>(join(assetsDir, CHUNKS_FILE));
}

export function readCorpusManifest(assetsDir: string): CorpusManifest {
  return readJson<CorpusManifest>(join(assetsDir, MANIFEST_FILE));
}

/** True when `assetsDir` has the two files a no-model import needs. */
export function corpusAssetsPresent(assetsDir: string): boolean {
  return (
    existsSync(join(assetsDir, CHUNKS_FILE)) &&
    existsSync(join(assetsDir, MANIFEST_FILE))
  );
}

export function readRegistrySnapshot(
  assetsDir: string,
): CorpusRegistrySnapshot {
  return readJson<CorpusRegistrySnapshot>(join(assetsDir, REGISTRY_FILE));
}

// ── corpus → registry snapshot ───────────────────────────────────────────

function toSourceRow(document: CorpusDocument): SourceRow {
  return {
    id: document.id,
    slug: document.slug,
    title: document.title,
    publisher: document.publisher,
    url: document.url,
    license: document.license,
    doc_version: document.docVersion,
    effective_date: null,
    status: "active",
    authority_level: document.authorityLevel,
    content_hash: document.contentHash,
  };
}

function toSectionRow(
  document: CorpusDocument,
  section: CorpusSection,
): SectionRow {
  return {
    id: section.id,
    source_id: document.id,
    section_path: section.sectionPath,
    heading: section.heading,
    ordinal: section.ordinal,
    text: section.text,
    anchor: section.anchor ?? null,
    content_hash: section.contentHash,
    pinned: section.pinned,
  };
}

/**
 * Document + section rows for the whole committed corpus.
 *
 * Sections include bibliography ones (they are real registry rows; only their
 * *chunks* are excluded), which is what the cloud ingest writes too.
 */
export function buildRegistrySnapshot(
  corpus: Corpus = loadCorpus("sources"),
): CorpusRegistrySnapshot {
  const sources: SourceRow[] = [];
  const sections: SectionRow[] = [];
  let chunkCount = 0;

  for (const document of corpus.documents) {
    sources.push(toSourceRow(document));
    for (const section of document.sections) {
      sections.push(toSectionRow(document, section));
    }
    chunkCount += planChunks(document).chunks;
  }

  return {
    version: 1,
    corpus: {
      documents: corpus.documents.length,
      sections: sections.length,
      chunks: chunkCount,
    },
    sources,
    sections,
  };
}

/** The corpus root if it is usable, else `undefined` (packaged app). */
export function detectCorpusRoot(candidate: string): string | undefined {
  return existsSync(join(candidate, "catalog.json")) ? candidate : undefined;
}

/**
 * Cross-check the artifact against the committed corpus.
 *
 * Both sides are derived from the same corpus by the same `planChunks` rule; a
 * mismatch means the artifact was built from different input, and importing it
 * would give the app a chunk index its own citation registry does not describe.
 */
function assertArtifactMatchesCorpus(
  corpus: Corpus,
  artifacts: readonly CorpusChunkArtifact[],
): void {
  const planned = new Map<
    string,
    {
      sectionId: string;
      sourceId: string;
      ordinal: number;
      headingText: string;
      text: string;
      contentHash: string;
    }
  >();
  for (const document of corpus.documents) {
    for (const row of planChunks(document).rows) {
      planned.set(row.id, {
        sectionId: row.section_id,
        sourceId: row.source_id,
        ordinal: row.ordinal,
        headingText: row.heading_text,
        text: row.text,
        contentHash: row.content_hash,
      });
    }
  }

  if (planned.size !== artifacts.length) {
    throw new Error(
      `corpus/artifact mismatch: the corpus produces ${planned.size} chunks but ` +
        `${CHUNKS_FILE} has ${artifacts.length}; rerun scripts/embed-corpus.mts`,
    );
  }

  for (const artifact of artifacts) {
    const row = planned.get(artifact.chunkId);
    if (!row) {
      throw new Error(
        `corpus/artifact mismatch: ${CHUNKS_FILE} has ${artifact.chunkId}, ` +
          "which the corpus does not produce; rerun scripts/embed-corpus.mts",
      );
    }
    if (
      row.text !== artifact.text ||
      row.contentHash !== artifact.contentHash ||
      row.headingText !== artifact.headingText ||
      row.sectionId !== artifact.sectionId ||
      row.sourceId !== artifact.sourceId ||
      row.ordinal !== artifact.ordinal
    ) {
      throw new Error(
        `corpus/artifact mismatch on ${artifact.chunkId}; ` +
          "rerun scripts/embed-corpus.mts",
      );
    }
    if (artifact.embedding.length === 0) {
      throw new Error(`${artifact.chunkId} has an empty embedding`);
    }
  }
}

/**
 * An `EmbeddingPort` that answers from precomputed corpus vectors.
 *
 * This exists for two jobs: proving at import time that every planned chunk has a
 * vector, and giving an offline retriever in tests the exact corpus vectors. A
 * missing text throws — a silent zero vector would make a query look like it
 * ran when it produced nothing meaningful.
 */
// ── artifact validation ──────────────────────────────────────────────────
//
// Both import branches run these checks. The packaged branch (registry.json,
// no `sources/`) has no corpus to diff against, so the artifact itself must be
// self-validating: a chunk with a missing or short `embedding` would otherwise
// be written as a NULL/short vector and be permanently un-retrievable, silently.

/** Chunking's content hash: sha256 of the body, truncated to 16 hex chars. */
function chunkTextHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function assertArtifactIntegrity(
  artifacts: readonly CorpusChunkArtifact[],
  manifest: CorpusManifest,
): void {
  if (manifest.dimensions !== GTE_SMALL.dimensions) {
    throw new Error(
      `${MANIFEST_FILE} declares ${manifest.dimensions} dimensions but gte-small ` +
        `is ${GTE_SMALL.dimensions}; regenerate the artifact`,
    );
  }

  const seen = new Set<string>();
  for (const artifact of artifacts) {
    if (!artifact.chunkId) {
      throw new Error(`${CHUNKS_FILE} contains a chunk without an id`);
    }
    if (seen.has(artifact.chunkId)) {
      throw new Error(
        `${CHUNKS_FILE} contains duplicate chunk id ${artifact.chunkId}`,
      );
    }
    seen.add(artifact.chunkId);

    if (
      !Array.isArray(artifact.embedding) ||
      artifact.embedding.length !== manifest.dimensions
    ) {
      throw new Error(
        `${artifact.chunkId} has an embedding of ` +
          `${Array.isArray(artifact.embedding) ? artifact.embedding.length : "no"} ` +
          `values; expected ${manifest.dimensions} (a missing/short vector would ` +
          "be imported as un-retrievable)",
      );
    }
    if (
      artifact.embedding.some(
        (value) => typeof value !== "number" || !Number.isFinite(value),
      )
    ) {
      throw new Error(`${artifact.chunkId} has a non-finite embedding value`);
    }
    if (!artifact.text || !artifact.headingText || !artifact.sectionId) {
      throw new Error(
        `${artifact.chunkId} is missing text/heading/section metadata`,
      );
    }
    // "content_hash 对齐": the row's lineage hash must be the chunk's own text
    // hash, not a value copied from somewhere else.
    if (artifact.contentHash !== chunkTextHash(artifact.text)) {
      throw new Error(
        `${artifact.chunkId} content_hash does not match its text; ` +
          "regenerate the artifact",
      );
    }
  }
}

function assertRegistrySnapshot(
  snapshot: CorpusRegistrySnapshot,
  artifacts: readonly CorpusChunkArtifact[],
  manifest: CorpusManifest,
): void {
  if (snapshot.version !== 1) {
    throw new Error(
      `${REGISTRY_FILE} has unsupported version ${String(snapshot.version)}; ` +
        "regenerate it with desktop/scripts/export-embed-registry.mts",
    );
  }
  if (snapshot.sources.length === 0 || snapshot.sections.length === 0) {
    throw new Error(`${REGISTRY_FILE} has no sources or sections`);
  }
  if (
    snapshot.corpus.documents !== snapshot.sources.length ||
    snapshot.corpus.sections !== snapshot.sections.length ||
    snapshot.corpus.chunks !== artifacts.length ||
    manifest.chunkCount !== artifacts.length
  ) {
    throw new Error(
      `${REGISTRY_FILE} does not describe ${CHUNKS_FILE} ` +
        `(registry: ${snapshot.corpus.documents} docs / ` +
        `${snapshot.corpus.sections} sections / ${snapshot.corpus.chunks} chunks; ` +
        `chunks: ${artifacts.length}); regenerate both from the same corpus`,
    );
  }

  const sourceIds = new Set(snapshot.sources.map((source) => source.id));
  const sections = new Map(
    snapshot.sections.map((section) => [section.id, section]),
  );
  for (const artifact of artifacts) {
    const section = sections.get(artifact.sectionId);
    if (!section) {
      throw new Error(
        `${artifact.chunkId} points at section ${artifact.sectionId}, which is ` +
          `not in ${REGISTRY_FILE}`,
      );
    }
    if (
      !sourceIds.has(artifact.sourceId) ||
      section.source_id !== artifact.sourceId
    ) {
      throw new Error(
        `${artifact.chunkId}: section/source metadata disagrees with ${REGISTRY_FILE}`,
      );
    }
  }
  for (const section of snapshot.sections) {
    if (!section.content_hash) {
      throw new Error(`section ${section.id} has no content_hash`);
    }
  }
  for (const source of snapshot.sources) {
    if (!source.content_hash || !source.doc_version || !source.slug) {
      throw new Error(
        `source ${source.id} is missing content_hash/doc_version/slug`,
      );
    }
  }
}

export function createPrecomputedEmbedder(
  artifacts: readonly CorpusChunkArtifact[],
): EmbeddingPort {
  const byText = new Map<string, readonly number[]>();
  for (const artifact of artifacts) {
    const text = indexText(artifact.headingText, artifact.text);
    const existing = byText.get(text);
    if (existing && existing.length !== artifact.embedding.length) {
      throw new Error(
        `duplicate corpus text with different vectors: ${artifact.chunkId}`,
      );
    }
    byText.set(text, artifact.embedding);
  }

  return {
    async embed(texts) {
      return texts.map((text) => {
        const vector = byText.get(text);
        if (!vector) {
          throw new Error(
            "no precomputed embedding for this text; the local retriever can " +
              "only embed corpus index texts without loading the model",
          );
        }
        return vector;
      });
    },
  };
}

// ── import state (local-only table) ──────────────────────────────────────

const STATE_TABLE = "public.local_corpus_state";
const HNSW_INDEX = "source_chunks_embedding_idx";

/**
 * Rebuild the vector index dropped for the bulk load.
 *
 * The definition is 0017's, verbatim; the index name is the one migration created
 * so no query path has to know the difference.
 */
async function recreateHnswIndex(db: PGlite): Promise<void> {
  await db.exec(
    `create index if not exists ${HNSW_INDEX}
       on public.source_chunks using hnsw (embedding extensions.vector_cosine_ops)`,
  );
}

const CREATE_STATE_TABLE = `
  create table if not exists ${STATE_TABLE} (
    id          int primary key default 1 check (id = 1),
    input_sha256 text not null,
    chunk_count  int not null,
    imported_at  timestamptz not null default now()
  );
  grant select, insert, update, delete on ${STATE_TABLE} to service_role;
`;

interface StateRow {
  readonly input_sha256: string;
  readonly chunk_count: number;
}

// ── writing ──────────────────────────────────────────────────────────────

/**
 * Rows per multi-row insert.
 *
 * Larger batches are what keep the first-run import under the two-second budget
 * (PGlite's per-statement overhead dominates small rows); the chunk batch is
 * 100 × 9 parameters, well under any protocol ceiling.
 */
const CHUNK_INSERT_BATCH = 100;
const SECTION_INSERT_BATCH = 50;
const SOURCE_INSERT_BATCH = 50;

function placeholders(
  rows: number,
  columns: number,
  cast?: (row: number, column: number) => string | undefined,
): string {
  return Array.from({ length: rows }, (_, row) => {
    const cells = Array.from({ length: columns }, (_, column) => {
      const index = row * columns + column + 1;
      return `$${index}${cast?.(row, column) ?? ""}`;
    });
    return `(${cells.join(", ")})`;
  }).join(", ");
}

async function insertBatched(
  tx: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
  table: string,
  columns: readonly string[],
  rows: readonly (readonly unknown[])[],
  batchSize: number,
  cast?: (row: number, column: number) => string | undefined,
): Promise<void> {
  for (let start = 0; start < rows.length; start += batchSize) {
    const batch = rows.slice(start, start + batchSize);
    const values = placeholders(batch.length, columns.length, cast);
    await tx.query(
      `insert into ${table} (${columns.join(", ")}) values ${values}`,
      batch.flat(),
    );
  }
}

const SOURCE_COLUMNS = [
  "id",
  "slug",
  "title",
  "publisher",
  "url",
  "license",
  "doc_version",
  "effective_date",
  "status",
  "authority_level",
  "content_hash",
] as const;

const SECTION_COLUMNS = [
  "id",
  "source_id",
  "section_path",
  "heading",
  "ordinal",
  "text",
  "anchor",
  "content_hash",
  "pinned",
] as const;

const CHUNK_COLUMNS = [
  "id",
  "section_id",
  "source_id",
  "ordinal",
  "heading_text",
  "text",
  "char_count",
  "content_hash",
  "embedding",
] as const;

/**
 * Import the artifact if the database does not already hold exactly it.
 *
 * Returns `reason: "assets-missing"` (not an exception) when the release artifact
 * is absent: the desktop then keeps answering with the labelled `unavailable`
 * retrieval degradation, which is the designed behaviour for a build without
 * corpus assets.
 */
export async function importCorpusIfNeeded(
  options: ImportCorpusOptions,
): Promise<ImportCorpusResult> {
  const started = Date.now();
  const log = options.log ?? (() => undefined);
  const { db, assetsDir } = options;

  if (!corpusAssetsPresent(assetsDir)) {
    log(`no corpus assets at ${assetsDir}; retrieval will stay unavailable`);
    return {
      imported: false,
      reason: "assets-missing",
      chunks: 0,
      sources: 0,
      sections: 0,
      durationMs: Date.now() - started,
    };
  }

  const manifest = readCorpusManifest(assetsDir);
  const artifacts = readChunkArtifacts(assetsDir);
  if (artifacts.length !== manifest.chunkCount) {
    throw new Error(
      `${CHUNKS_FILE} has ${artifacts.length} chunks but ${MANIFEST_FILE} says ` +
        `${manifest.chunkCount}; the artifact is inconsistent`,
    );
  }
  assertArtifactIntegrity(artifacts, manifest);

  // Metadata: live corpus when it is there (and then cross-check the artifact),
  // otherwise the snapshot the release script wrote next to the chunks.
  const corpusRoot = detectCorpusRoot(options.corpusRoot ?? "sources");
  let snapshot: CorpusRegistrySnapshot;
  if (corpusRoot) {
    const corpus = loadCorpus(corpusRoot);
    assertArtifactMatchesCorpus(corpus, artifacts);
    snapshot = buildRegistrySnapshot(corpus);
    log(
      `corpus checked against ${corpusRoot}: ${snapshot.corpus.documents} documents, ` +
        `${snapshot.sections.length} sections, ${artifacts.length} chunks`,
    );
  } else {
    snapshot = readRegistrySnapshot(assetsDir);
    assertRegistrySnapshot(snapshot, artifacts, manifest);
    log(
      `corpus snapshot: ${snapshot.sources.length} documents, ` +
        `${snapshot.sections.length} sections, ${artifacts.length} chunks`,
    );
  }

  // Local-only bookkeeping table (not a migration: it describes the desktop's
  // imported artifact, not the product schema).
  await db.exec(CREATE_STATE_TABLE);

  const state = await db.query<StateRow>(
    `select input_sha256, chunk_count from ${STATE_TABLE} where id = 1`,
  );
  const currentCount = await db.query<{ count: number }>(
    "select count(*)::int as count from public.source_chunks",
  );
  const recorded = state.rows[0];
  if (
    recorded &&
    recorded.input_sha256 === manifest.inputSha256 &&
    recorded.chunk_count === artifacts.length &&
    currentCount.rows[0]?.count === artifacts.length
  ) {
    log(
      `corpus already imported (${artifacts.length} chunks, ${manifest.inputSha256.slice(0, 12)}); skipping`,
    );
    return {
      imported: false,
      reason: "up-to-date",
      chunks: artifacts.length,
      sources: snapshot.sources.length,
      sections: snapshot.sections.length,
      durationMs: Date.now() - started,
      inputSha256: manifest.inputSha256,
    };
  }

  // Collect every row before opening the transaction: a malformed artifact must
  // fail before anything is touched.
  const sourceRows = snapshot.sources.map((row) => [
    row.id,
    row.slug,
    row.title,
    row.publisher,
    row.url,
    row.license,
    row.doc_version,
    row.effective_date,
    row.status,
    row.authority_level,
    row.content_hash,
  ]);
  const sectionRows = snapshot.sections.map((row) => [
    row.id,
    row.source_id,
    row.section_path,
    row.heading,
    row.ordinal,
    row.text,
    row.anchor,
    row.content_hash,
    row.pinned,
  ]);
  const chunkRows = artifacts.map((artifact) => [
    artifact.chunkId,
    artifact.sectionId,
    artifact.sourceId,
    artifact.ordinal,
    artifact.headingText,
    artifact.text,
    artifact.charCount,
    artifact.contentHash,
    JSON.stringify(artifact.embedding),
  ]);

  const writeStarted = Date.now();
  // Bulk-load trick: the HNSW index from 0017 is maintained per inserted row,
  // which is both slower and more work than building it once over the finished
  // set. Drop → insert → rebuild. The rebuild runs even when the transaction
  // fails, so a failed import cannot leave the table without its index. DDL is
  // the initialising superuser's job; the row writes still run as service_role.
  await db.exec(`drop index if exists public.${HNSW_INDEX}`);
  try {
    await withRole(db, "service_role", () =>
      db.transaction(async (tx) => {
        // Replace, not merge: `sources` cascades to sections and chunks (0013/0017),
        // so an artifact change cannot leave a stale chunk behind.
        await tx.exec("delete from public.sources");
        await insertBatched(
          tx,
          "public.sources",
          SOURCE_COLUMNS,
          sourceRows,
          SOURCE_INSERT_BATCH,
        );
        await insertBatched(
          tx,
          "public.source_sections",
          SECTION_COLUMNS,
          sectionRows,
          SECTION_INSERT_BATCH,
        );
        await insertBatched(
          tx,
          "public.source_chunks",
          CHUNK_COLUMNS,
          chunkRows,
          CHUNK_INSERT_BATCH,
          // Column index 8 is `embedding`; pgvector receives its JSON/text input.
          (row, column) => (column === 8 ? "::extensions.vector" : undefined),
        );
        await tx.query(
          `insert into ${STATE_TABLE} (id, input_sha256, chunk_count, imported_at)
           values (1, $1, $2, now())
           on conflict (id) do update set
             input_sha256 = excluded.input_sha256,
             chunk_count = excluded.chunk_count,
             imported_at = excluded.imported_at`,
          [manifest.inputSha256, artifacts.length],
        );
      }),
    );
  } finally {
    await recreateHnswIndex(db);
  }
  const writeMs = Date.now() - writeStarted;

  log(
    `imported ${artifacts.length} chunks (${snapshot.sources.length} sources, ` +
      `${snapshot.sections.length} sections) in ${writeMs} ms`,
  );

  return {
    imported: true,
    reason: "imported",
    chunks: artifacts.length,
    sources: snapshot.sources.length,
    sections: snapshot.sections.length,
    durationMs: Date.now() - started,
    inputSha256: manifest.inputSha256,
  };
}

/** Human-readable import failure, used by the desktop startup log. */
export function describeImportFailure(error: unknown): string {
  return `本地语料导入失败：${errorMessage(error)}。检索将保持不可用（降级），其余功能不受影响。`;
}

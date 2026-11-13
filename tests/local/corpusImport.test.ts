// D10d: first-run corpus import + precomputed-vector retrieval.
//
// The artifacts under `desktop/embed-assets/` are release output, not source, so
// this suite skips (loudly in the test name) when they are absent — a checkout
// that has not run `scripts/embed-corpus.mts` still has a green `npm test` and a
// desktop that degrades retrieval as designed.
//
// What is asserted is the contract the desktop relies on: the same chunk set as
// the cloud ingest, the artifact's exact vectors (tolerance 0), idempotency on a
// second launch, real lexical + vector retrieval through the D7 retriever, and a
// non-empty pinned evidence set.

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { indexText } from "@/evidence/chunking";
import { openLocalDatabase, type LocalDatabase } from "@/local/db";
import {
  buildRegistrySnapshot,
  createPrecomputedEmbedder,
  importCorpusIfNeeded,
  readChunkArtifacts,
  readCorpusManifest,
  type ImportCorpusResult,
} from "@/local/corpusImport";
import { createLocalRetriever } from "@/local/retriever";
import { loadLocalPinnedEvidence } from "@/local/stores/evidence";

const ASSETS_DIR = join(process.cwd(), "desktop", "embed-assets");
const ASSETS_PRESENT = existsSync(join(ASSETS_DIR, "chunks.json"));

let local: LocalDatabase;
let firstImport: ImportCorpusResult;

async function counts(db: LocalDatabase["db"]): Promise<{
  sources: number;
  sections: number;
  chunks: number;
  pinned: number;
}> {
  const result = await db.query<{
    sources: number;
    sections: number;
    chunks: number;
    pinned: number;
  }>(
    `select
       (select count(*)::int from public.sources) as sources,
       (select count(*)::int from public.source_sections) as sections,
       (select count(*)::int from public.source_chunks) as chunks,
       (select count(*)::int from public.source_sections where pinned) as pinned`,
  );
  return result.rows[0]!;
}

async function importedAt(
  db: LocalDatabase["db"],
): Promise<string | undefined> {
  const result = await db.query<{ imported_at: string }>(
    "select imported_at from public.local_corpus_state where id = 1",
  );
  return result.rows[0]?.imported_at;
}

describe.skipIf(!ASSETS_PRESENT)("first-run corpus import", () => {
  beforeAll(async () => {
    local = await openLocalDatabase();
    firstImport = await importCorpusIfNeeded({
      db: local.db,
      assetsDir: ASSETS_DIR,
      corpusRoot: "sources",
    });
  }, 60_000);

  afterAll(async () => {
    await local.close();
  });

  it("imports the artifact's chunk set into the three registry tables", async () => {
    const manifest = readCorpusManifest(ASSETS_DIR);
    expect(firstImport.imported).toBe(true);
    expect(firstImport.reason).toBe("imported");
    expect(firstImport.chunks).toBe(manifest.chunkCount);
    expect(firstImport.sources).toBeGreaterThanOrEqual(13);
    expect(firstImport.sections).toBeGreaterThanOrEqual(360);

    const rowCounts = await counts(local.db);
    expect(rowCounts.chunks).toBe(manifest.chunkCount);
    expect(rowCounts.sources).toBe(firstImport.sources);
    expect(rowCounts.sections).toBe(firstImport.sections);
    // The pinned set is what the turn may cite without retrieval.
    expect(rowCounts.pinned).toBeGreaterThan(0);

    // The import is a bulk write; the ticket's budget is under two seconds. The
    // assertion is deliberately looser than the measured number so a slow CI
    // worker does not fail on ~1.5 s of WASM variance.
    expect(firstImport.durationMs).toBeLessThan(6_000);
  });

  it("stores the artifact's vectors unchanged (tolerance 0)", async () => {
    const artifacts = readChunkArtifacts(ASSETS_DIR);
    const samples = [
      artifacts[0]!,
      artifacts[Math.floor(artifacts.length / 2)]!,
      artifacts[artifacts.length - 1]!,
    ];

    for (const artifact of samples) {
      const result = await local.db.query<{ embedding: string }>(
        "select embedding::text as embedding from public.source_chunks where id = $1",
        [artifact.chunkId],
      );
      expect(result.rows).toHaveLength(1);
      // pgvector's text form is JSON-shaped; the numbers must be the artifact's
      // exact values (the column is float4 and the artifact was written from it).
      const stored = JSON.parse(result.rows[0]!.embedding) as number[];
      expect(stored).toEqual(artifact.embedding);
      expect(stored).toHaveLength(384);
    }
  });

  it("skips a second import and leaves the tables untouched", async () => {
    const before = await counts(local.db);
    const importedAtBefore = await importedAt(local.db);

    const second = await importCorpusIfNeeded({
      db: local.db,
      assetsDir: ASSETS_DIR,
      corpusRoot: "sources",
    });

    expect(second.imported).toBe(false);
    expect(second.reason).toBe("up-to-date");
    expect(second.chunks).toBe(firstImport.chunks);
    expect(await counts(local.db)).toEqual(before);
    // `imported_at` is stamped by the write; unchanged means nothing was written.
    expect(await importedAt(local.db)).toBe(importedAtBefore);
  });

  it("the local registry snapshot agrees with the committed corpus", () => {
    const snapshot = buildRegistrySnapshot();
    expect(snapshot.corpus.documents).toBe(firstImport.sources);
    expect(snapshot.sections.length).toBe(firstImport.sections);
    expect(snapshot.corpus.chunks).toBe(firstImport.chunks);
  });

  // ── retrieval over the imported corpus ─────────────────────────────────

  it("returns lexical + vector hits for a corpus index text", async () => {
    const artifacts = readChunkArtifacts(ASSETS_DIR);
    const sample = artifacts[0]!;
    const retriever = createLocalRetriever({
      db: local.db,
      embed: createPrecomputedEmbedder(artifacts),
    });

    // The precomputed embedder only knows corpus index texts; querying with one
    // exercises both sides for the same text.
    const result = await retriever.retrieve(
      indexText(sample.headingText, sample.text),
    );

    expect(result.degraded).toBeUndefined();
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0]!.via).toContain("vector");
    expect(result.hits[0]!.via).toContain("lexical");
    expect(result.hits.map((hit) => hit.sectionId)).toContain(sample.sectionId);
  });

  it("answers a natural-language question with lexical evidence", async () => {
    const retriever = createLocalRetriever({
      db: local.db,
      embed: createPrecomputedEmbedder(readChunkArtifacts(ASSETS_DIR)),
    });

    const result = await retriever.retrieve("vitamin D");

    expect(result.degraded).toBeUndefined();
    expect(result.hits.length).toBeGreaterThan(0);
    // The query text is not a corpus index text, so the vector side fails and is
    // reported to `onFailure`; lexical evidence survives, which is the designed
    // no-throw behaviour.
    expect(result.hits.some((hit) => hit.via.includes("lexical"))).toBe(true);
  });

  it("pinned evidence is non-empty and citable through the local registry", async () => {
    const loaded = await loadLocalPinnedEvidence(local.db);

    expect(loaded.evidence.sections).toBeGreaterThan(0);
    expect(loaded.evidence.evidenceSet.sectionIds.length).toBeGreaterThan(0);
    expect(loaded.evidence.evidenceSet.sourceVersion).toMatch(
      /^corpus:[0-9a-f]{12}$/,
    );

    const sectionIds = loaded.evidence.evidenceSet.sectionIds;
    const entries = await loaded.registry.entries(sectionIds);
    expect(entries.map((entry) => entry.sectionId).sort()).toEqual(
      [...sectionIds].sort(),
    );
    expect(entries.every((entry) => entry.status === "active")).toBe(true);
  });

  it("the precomputed embedder refuses unknown text instead of returning zeros", async () => {
    const embedder = createPrecomputedEmbedder(readChunkArtifacts(ASSETS_DIR));
    await expect(embedder.embed(["not a corpus chunk"])).rejects.toThrow(
      /no precomputed embedding/,
    );
  });
});

describe("missing assets", () => {
  it("reports assets-missing instead of throwing", async () => {
    const emptyDir = await mkdtemp(join(tmpdir(), "nutribuddy-no-assets-"));
    const local = await openLocalDatabase();
    try {
      const result = await importCorpusIfNeeded({
        db: local.db,
        assetsDir: emptyDir,
      });
      expect(result.imported).toBe(false);
      expect(result.reason).toBe("assets-missing");
      expect(await counts(local.db)).toMatchObject({
        sources: 0,
        sections: 0,
        chunks: 0,
      });
    } finally {
      await local.close();
      await rm(emptyDir, { recursive: true, force: true });
    }
  }, 60_000);
});

// ── packaged branch: registry.json + chunks.json, no sources/ (D13 review) ─
//
// The shipped desktop has no `sources/` tree; the import then takes its document
// and section metadata from `registry.json` and its rows from `chunks.json`.
// This branch had no coverage before D13, which is how a missing embedding could
// be imported as a NULL vector without anything noticing.

describe.skipIf(!ASSETS_PRESENT)("packaged artifacts without sources/", () => {
  let packagedAssets: string;
  let packagedDb: LocalDatabase;
  let packagedImport: ImportCorpusResult;

  beforeAll(async () => {
    packagedAssets = await mkdtemp(
      join(tmpdir(), "nutribuddy-packaged-assets-"),
    );
    for (const file of ["chunks.json", "manifest.json", "registry.json"]) {
      await copyFile(join(ASSETS_DIR, file), join(packagedAssets, file));
    }
    packagedDb = await openLocalDatabase();
    packagedImport = await importCorpusIfNeeded({
      db: packagedDb.db,
      assetsDir: packagedAssets,
      // A path with no catalog.json: forces the registry.json branch exactly as
      // a packaged build does.
      corpusRoot: join(packagedAssets, "no-sources-here"),
    });
  }, 120_000);

  afterAll(async () => {
    await packagedDb.close();
    await rm(packagedAssets, { recursive: true, force: true });
  });

  it("imports the full artifact from registry.json without a corpus tree", async () => {
    const manifest = readCorpusManifest(packagedAssets);
    expect(packagedImport.imported).toBe(true);
    expect(packagedImport.reason).toBe("imported");
    expect(packagedImport.chunks).toBe(manifest.chunkCount);

    const rowCounts = await counts(packagedDb.db);
    expect(rowCounts.chunks).toBe(manifest.chunkCount);
    expect(rowCounts.sources).toBeGreaterThanOrEqual(13);
    expect(rowCounts.sections).toBeGreaterThanOrEqual(360);
    expect(rowCounts.pinned).toBeGreaterThan(0);
  });

  it("keeps the vectors retrievable through the D7 retriever", async () => {
    const artifacts = readChunkArtifacts(packagedAssets);
    const sample = artifacts[0]!;
    const retriever = createLocalRetriever({
      db: packagedDb.db,
      embed: createPrecomputedEmbedder(artifacts),
    });

    const result = await retriever.retrieve(
      indexText(sample.headingText, sample.text),
    );

    expect(result.degraded).toBeUndefined();
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0]!.via).toContain("vector");
  });

  it("is idempotent on a second packaged launch", async () => {
    const before = await counts(packagedDb.db);
    const again = await importCorpusIfNeeded({
      db: packagedDb.db,
      assetsDir: packagedAssets,
      corpusRoot: join(packagedAssets, "no-sources-here"),
    });
    expect(again.imported).toBe(false);
    expect(again.reason).toBe("up-to-date");
    expect(await counts(packagedDb.db)).toEqual(before);
  });
});

// ── artifact validation (D13 review) ─────────────────────────────────────
//
// Each case corrupts one part of a minimal artifact and asserts the import
// refuses it *before* touching the database. A silent NULL vector is the failure
// mode this exists to prevent.

describe("artifact validation", () => {
  const text = "vitamin d body text";
  const hashText = (value: string): string =>
    createHash("sha256").update(value).digest("hex").slice(0, 16);
  const unitVector = (): number[] => {
    const vector = new Array<number>(384).fill(0);
    vector[0] = 1;
    return vector;
  };

  function fixture(
    overrides: {
      totalChunks?: number;
      vector?: unknown;
      contentHash?: string;
      content?: string;
      registryVersion?: number;
    } = {},
  ): { manifest: unknown; chunks: unknown[]; registry: unknown } {
    const chunkText = overrides.content ?? text;
    return {
      manifest: {
        model: "Supabase/gte-small",
        dimensions: 384,
        backend: "stub",
        chunkCount: 1,
        inputSha256: "a".repeat(64),
      },
      chunks: [
        {
          chunkId: "packaged-test#c1",
          sectionId: "packaged-test#s1",
          sourceId: "packaged-test",
          ordinal: 1,
          headingText: "Packaged / Test",
          text: chunkText,
          charCount: chunkText.length,
          contentHash: overrides.contentHash ?? hashText(chunkText),
          embedding:
            overrides.vector === undefined ? unitVector() : overrides.vector,
        },
      ],
      registry: {
        version: overrides.registryVersion ?? 1,
        corpus: {
          documents: 1,
          sections: 1,
          chunks: overrides.totalChunks ?? 1,
        },
        sources: [
          {
            id: "packaged-test",
            slug: "packaged-test",
            title: "Packaged Test",
            publisher: "Test",
            url: "https://example.gov/test",
            license: "U.S. federal government work",
            doc_version: "1.0",
            effective_date: null,
            status: "active",
            authority_level: 1,
            content_hash: "source-hash",
          },
        ],
        sections: [
          {
            id: "packaged-test#s1",
            source_id: "packaged-test",
            section_path: "Packaged / Test",
            heading: "Test",
            ordinal: 1,
            text: chunkText,
            anchor: null,
            content_hash: "section-hash",
            pinned: false,
          },
        ],
      },
    };
  }

  async function importFixture(
    fixtureValue: ReturnType<typeof fixture>,
  ): Promise<ImportCorpusResult> {
    const dir = await mkdtemp(join(tmpdir(), "nutribuddy-bad-assets-"));
    try {
      await writeFile(
        join(dir, "manifest.json"),
        JSON.stringify(fixtureValue.manifest),
      );
      await writeFile(
        join(dir, "chunks.json"),
        JSON.stringify(fixtureValue.chunks),
      );
      await writeFile(
        join(dir, "registry.json"),
        JSON.stringify(fixtureValue.registry),
      );
      return await importCorpusIfNeeded({
        db: {} as LocalDatabase["db"],
        assetsDir: dir,
        corpusRoot: join(dir, "no-sources-here"),
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("rejects a short embedding before writing a NULL/unretrievable vector", async () => {
    await expect(importFixture(fixture({ vector: [1, 0] }))).rejects.toThrow(
      /expected 384/,
    );
  });

  it("rejects a missing embedding", async () => {
    await expect(importFixture(fixture({ vector: null }))).rejects.toThrow(
      /expected 384/,
    );
  });

  it("rejects a content_hash that does not match the chunk text", async () => {
    await expect(
      importFixture(fixture({ contentHash: "deadbeefdeadbeef" })),
    ).rejects.toThrow(/content_hash does not match/);
  });

  it("rejects an unsupported registry version", async () => {
    await expect(
      importFixture(fixture({ registryVersion: 2 })),
    ).rejects.toThrow(/unsupported version 2/);
  });

  it("rejects a registry.json that does not describe chunks.json", async () => {
    await expect(importFixture(fixture({ totalChunks: 5 }))).rejects.toThrow(
      /does not describe/,
    );
  });
});

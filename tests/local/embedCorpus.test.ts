// D8: the release-time corpus embedding script, exercised with `--limit 20` and
// stub vectors (zero network, zero model).
//
// What matters here is the artifact contract, not the model quality: the chunk
// set is exactly the ingest's chunk set, every vector is 384-dimensional and
// unit-length, the manifest carries the fields D11/`runtime` check (model id,
// dimensions, counts, input/chunks hashes), and a second run over the same input
// writes nothing. The real model path is verified separately by running the CLI
// against the bundled assets (numbers in the D8 report).

import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GTE_SMALL } from "@/evidence/embedding";
// TS's Bundler resolution does not allow a `.mts` extension on an import while
// Vite resolves the exact path at runtime. The directive on the specifier line
// keeps the repo's tsconfig untouched; the types the test relies on are
// declared below so a shape change in the script still fails here.
import {
  buildCorpusAssets,
  CHUNKS_FILE,
  MANIFEST_FILE,
  parseEmbedCorpusArgs,
  // @ts-expect-error -- resolved by Vite, not by tsc (see comment above)
} from "../../scripts/embed-corpus.mts";

interface ChunkArtifact {
  readonly chunkId: string;
  readonly sectionId: string;
  readonly headingText: string;
  readonly text: string;
  readonly embedding: readonly number[];
}

interface Manifest {
  readonly version: number;
  readonly model: string;
  readonly dimensions: number;
  readonly dtype: string;
  readonly pooling: string;
  readonly normalize: boolean;
  readonly backend: string;
  readonly limit: number | null;
  readonly chunkCount: number;
  readonly corpus: {
    readonly documents: number;
    readonly sections: number;
    readonly chunks: number;
  };
  readonly inputSha256: string;
  readonly chunksSha256: string;
  readonly generatedAt: string;
  readonly assets: unknown;
}

const sha256 = (value: string | Buffer): string =>
  createHash("sha256").update(value).digest("hex");

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "nutribuddy-embed-corpus-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function norm(vector: readonly number[]): number {
  return Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
}

describe("parseEmbedCorpusArgs", () => {
  it("parses the smoke-test invocation from the ticket", () => {
    const options = parseEmbedCorpusArgs([
      "--stub",
      "--limit",
      "20",
      "--out",
      "/tmp/out",
    ]);
    expect(options).toMatchObject({
      stub: true,
      limit: 20,
      outDir: "/tmp/out",
    });
  });

  it("rejects a non-integer limit and unknown flags", () => {
    expect(() => parseEmbedCorpusArgs(["--limit", "twenty"])).toThrow(
      /non-negative integer/,
    );
    expect(() => parseEmbedCorpusArgs(["--bogus"])).toThrow(/unknown option/);
  });
});

describe("buildCorpusAssets (--limit 20, stub)", () => {
  it("writes 20 chunks with 384-dim unit vectors and a complete manifest", async () => {
    await withTempDir(async (outDir) => {
      const result = await buildCorpusAssets({ outDir, limit: 20, stub: true });

      expect(result.skipped).toBe(false);
      expect(result.backend).toBe("stub");
      expect(result.chunkCount).toBe(20);

      const chunks = await readJson<ChunkArtifact[]>(join(outDir, CHUNKS_FILE));
      expect(chunks).toHaveLength(20);
      for (const chunk of chunks) {
        expect(chunk.chunkId).toMatch(/#c\d+$/);
        expect(chunk.sectionId.length).toBeGreaterThan(0);
        expect(chunk.headingText.length).toBeGreaterThan(0);
        expect(chunk.text.length).toBeGreaterThan(0);
        expect(chunk.embedding).toHaveLength(GTE_SMALL.dimensions);
        expect(
          chunk.embedding.every((value: number) => Number.isFinite(value)),
        ).toBe(true);
        expect(norm(chunk.embedding)).toBeCloseTo(1, 4);
      }

      const raw = await readFile(join(outDir, CHUNKS_FILE), "utf8");
      const manifest = await readJson<Manifest>(join(outDir, MANIFEST_FILE));

      expect(manifest).toMatchObject({
        version: 1,
        model: GTE_SMALL.model,
        dimensions: 384,
        dtype: "q8",
        pooling: "mean",
        normalize: true,
        backend: "stub",
        limit: 20,
        chunkCount: 20,
        assets: null,
      });
      expect(manifest.corpus.documents).toBeGreaterThanOrEqual(13);
      expect(manifest.corpus.chunks).toBeGreaterThanOrEqual(
        manifest.chunkCount,
      );
      expect(manifest.inputSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(manifest.chunksSha256).toBe(sha256(raw));
      expect(Number.isNaN(Date.parse(manifest.generatedAt))).toBe(false);
    });
  });

  it("is idempotent: a second run over the same input writes nothing", async () => {
    await withTempDir(async (outDir) => {
      const first = await buildCorpusAssets({ outDir, limit: 20, stub: true });
      const chunksBefore = await readFile(join(outDir, CHUNKS_FILE), "utf8");
      const manifestBefore = await readFile(
        join(outDir, MANIFEST_FILE),
        "utf8",
      );

      const second = await buildCorpusAssets({ outDir, limit: 20, stub: true });

      expect(second.skipped).toBe(true);
      expect(second.manifest.inputSha256).toBe(first.manifest.inputSha256);
      // Byte-identical, including `generatedAt`: nothing was rewritten.
      expect(await readFile(join(outDir, CHUNKS_FILE), "utf8")).toBe(
        chunksBefore,
      );
      expect(await readFile(join(outDir, MANIFEST_FILE), "utf8")).toBe(
        manifestBefore,
      );
    });
  });

  it("re-embeds when the input changes (limit is part of the input hash)", async () => {
    await withTempDir(async (outDir) => {
      const first = await buildCorpusAssets({ outDir, limit: 20, stub: true });
      const second = await buildCorpusAssets({ outDir, limit: 5, stub: true });

      expect(second.skipped).toBe(false);
      expect(second.chunkCount).toBe(5);
      expect(second.manifest.inputSha256).not.toBe(first.manifest.inputSha256);
      const chunks = await readJson<ChunkArtifact[]>(join(outDir, CHUNKS_FILE));
      expect(chunks).toHaveLength(5);
    });
  });
});

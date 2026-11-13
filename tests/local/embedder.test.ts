// D8: the local embedder contract, against a stub pipeline.
//
// The real WASM pipeline is deliberately not loaded here: it needs ~49 MB of
// bundled assets and a WASM runtime, and what this test is for is the port
// contract — dimensions, mean-pooling/normalisation, batching, order, progress,
// and failure propagation. The real model is verified at release time by
// `scripts/embed-corpus.mts` (see the D8 report for measured load times).

import { describe, expect, it } from "vitest";
import { GTE_SMALL } from "@/evidence/embedding";
import { createLocalEmbedder, type EmbeddingPipeline } from "@/local/embedder";

const DIMENSIONS = GTE_SMALL.dimensions;

/** Vector with `head` in the first slots and zeros after; deliberately unnormalised. */
function rawVector(head: readonly number[]): number[] {
  return [...head, ...new Array<number>(DIMENSIONS - head.length).fill(0)];
}

function norm(vector: readonly number[]): number {
  return Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
}

function stubPipeline(
  vectorFor: (text: string) => number[],
  batches: string[][],
): EmbeddingPipeline {
  return async (texts) => {
    batches.push([...texts]);
    return { tolist: () => texts.map((text) => vectorFor(text)) };
  };
}

describe("createLocalEmbedder", () => {
  it("declares the pinned gte-small model and dimensions", () => {
    const embedder = createLocalEmbedder({
      loadPipeline: async () => stubPipeline(() => rawVector([1]), []),
    });
    expect(embedder.model).toBe(GTE_SMALL.model);
    expect(embedder.dimensions).toBe(GTE_SMALL.dimensions);
    expect(embedder.dimensions).toBe(384);
  });

  it("batches, preserves input order, and reports progress once per batch", async () => {
    const batches: string[][] = [];
    const progress: Array<readonly [number, number]> = [];
    const embedder = createLocalEmbedder({
      batchSize: 2,
      loadPipeline: async () =>
        stubPipeline((text) => rawVector([text.length, 1]), batches),
    });

    const texts = ["a", "bb", "ccc", "dddd", "eeeee"];
    const vectors = await embedder.embed(texts, (done, total) =>
      progress.push([done, total]),
    );

    expect(batches).toEqual([["a", "bb"], ["ccc", "dddd"], ["eeeee"]]);
    expect(progress).toEqual([
      [2, 5],
      [4, 5],
      [5, 5],
    ]);
    expect(vectors).toHaveLength(5);
    // Batch order is preserved: each vector's first slot is its text length,
    // so the ratio of the first two slots recovers it after normalisation.
    expect(vectors[0][0]).toBeCloseTo(1 / Math.SQRT2, 6);
    expect(vectors[1][0] / vectors[1][1]).toBeCloseTo(2, 6);
    expect(vectors[4][0] / vectors[4][1]).toBeCloseTo(5, 6);
  });

  it("requeries unit-length vectors even when the pipeline returns raw ones", async () => {
    const embedder = createLocalEmbedder({
      loadPipeline: async () => stubPipeline(() => rawVector([3, 4]), []),
    });

    const [vector] = await embedder.embed(["anything"]);

    expect(vector[0]).toBeCloseTo(0.6, 9);
    expect(vector[1]).toBeCloseTo(0.8, 9);
    expect(norm(vector)).toBeCloseTo(1, 9);
  });

  it("leaves a zero vector alone instead of producing NaN", async () => {
    const embedder = createLocalEmbedder({
      loadPipeline: async () => stubPipeline(() => rawVector([]), []),
    });

    const [vector] = await embedder.embed(["zero"]);
    expect(vector.every((value) => value === 0)).toBe(true);
  });

  it("loads the pipeline once and reuses it across calls", async () => {
    let loads = 0;
    const embedder = createLocalEmbedder({
      loadPipeline: async () => {
        loads += 1;
        return stubPipeline(() => rawVector([1]), []);
      },
    });

    await embedder.embed(["one"]);
    await embedder.embed(["two", "three"]);
    expect(loads).toBe(1);
  });

  it("does not load the pipeline for an empty request", async () => {
    let loads = 0;
    const embedder = createLocalEmbedder({
      loadPipeline: async () => {
        loads += 1;
        return stubPipeline(() => rawVector([1]), []);
      },
    });

    expect(await embedder.embed([])).toEqual([]);
    expect(loads).toBe(0);
  });

  it("fails on a dimension mismatch instead of storing a bad vector", async () => {
    const embedder = createLocalEmbedder({
      loadPipeline: async () =>
        stubPipeline(() => new Array<number>(383).fill(0.1), []),
    });

    await expect(embedder.embed(["x"])).rejects.toThrow(
      /383 dimensions, expected 384/,
    );
  });

  it("fails when a batch returns the wrong number of rows", async () => {
    const shortPipeline: EmbeddingPipeline = async () => ({
      tolist: () => [rawVector([1])],
    });
    const embedder = createLocalEmbedder({
      batchSize: 2,
      loadPipeline: async () => shortPipeline,
    });

    // A pipeline whose rows are not per-text must not silently shift vectors
    // onto the wrong texts.
    await expect(embedder.embed(["a", "b"])).rejects.toThrow(
      /embedded 1 of 2 texts/,
    );
  });

  it("propagates a loader failure (the retriever maps it to unavailable)", async () => {
    const embedder = createLocalEmbedder({
      loadPipeline: async () => {
        throw new Error("model assets missing");
      },
    });

    await expect(embedder.embed(["x"])).rejects.toThrow(/model assets missing/);
  });
});

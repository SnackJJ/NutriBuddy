import { expect, it } from "vitest";
import { deterministicEmbedding } from "@/agent/memory/rank";
import {
  MEMORY_RECALL_LIMIT,
  type AgentMemoryStore,
  type AgentMemoryStoreOptions,
} from "@/agent/memory/types";
import type { EmbeddingPort } from "@/evidence/embedding";

export interface MemoryContract {
  readonly store: AgentMemoryStore;
  readonly other: AgentMemoryStore;
  readonly embed: EmbeddingPort;
}

const SAME: EmbeddingPort = {
  async embed(texts) {
    const vector = deterministicEmbedding("same");
    return texts.map(() => vector);
  },
};

const SPLIT: EmbeddingPort = {
  async embed(texts) {
    return texts.map((text) => {
      const vector = new Array<number>(384).fill(0);
      vector[text.includes("other") ? 1 : 0] = 1;
      return vector;
    });
  },
};

export function runAgentMemoryContract(
  name: string,
  open: (embed: EmbeddingPort) => Promise<MemoryContract> | MemoryContract,
): void {
  it(`${name}: propose stays pending until confirm, and another user sees nothing`, async () => {
    const { store, other } = await open({
      async embed(texts) {
        return texts.map((text) => deterministicEmbedding(text));
      },
    });
    const [row] = await store.propose([
      { kind: "preference", content: "likes oats", confidence: 0.9 },
    ]);
    expect(row?.status).toBe("pending");
    expect(await store.recall("likes oats")).toEqual([]);
    expect(await other.listPending()).toEqual([]);

    const active = await store.confirm(row!.id);
    expect(active?.status).toBe("active");
    const hits = await store.recall("likes oats");
    expect(hits.map((hit) => hit.id)).toEqual([row!.id]);
    expect(await other.recall("likes oats")).toEqual([]);
    expect((await store.listPending()).some((item) => item.id === row!.id)).toBe(false);
  });

  it(`${name}: reject archives a pending memory`, async () => {
    const { store } = await open(SAME);
    const [row] = await store.propose([{ kind: "aversion", content: "no cilantro" }]);
    const rejected = await store.reject(row!.id);
    expect(rejected?.status).toBe("archived");
    expect(await store.listPending()).toEqual([]);
    expect(await store.recall("cilantro")).toEqual([]);
  });

  it(`${name}: recall keeps at most five memories above the threshold`, async () => {
    const { store } = await open(SAME);
    const rows = await store.propose(
      Array.from({ length: MEMORY_RECALL_LIMIT + 1 }, (_, index) => ({
        kind: "routine" as const,
        content: `breakfast ${index}`,
      })),
    );
    for (const row of rows) await store.confirm(row.id);
    const hits = await store.recall("breakfast");
    expect(hits).toHaveLength(MEMORY_RECALL_LIMIT);
    expect(hits.every((hit) => hit.similarity >= 0.72)).toBe(true);
  });

  it(`${name}: a dissimilar memory stays out of the prompt`, async () => {
    const { store } = await open(SPLIT);
    const [row] = await store.propose([{ kind: "other", content: "other topic entirely" }]);
    await store.confirm(row!.id);
    expect(await store.recall("oats")).toEqual([]);
  });

  it(`${name}: touch stamps lastUsedAt and the watermark blocks a repeat`, async () => {
    const { store } = await open(SAME);
    const [row] = await store.propose([{ kind: "goal_context", content: "cut sugar" }]);
    await store.confirm(row!.id);
    expect((await store.listActive(5))[0]?.lastUsedAt).toBeNull();
    await store.touch([row!.id]);
    expect((await store.listActive(5))[0]?.lastUsedAt).toEqual(expect.any(String));
    expect(await store.readWatermark()).toBeNull();
    const turnId = "00000000-0000-4000-8000-000000000099";
    await store.markCurated(turnId);
    expect(await store.readWatermark()).toBe(turnId);
  });
}

export function memoryOptions(
  userId: string,
  embed: EmbeddingPort,
): AgentMemoryStoreOptions {
  return { userId, embed, now: () => "2026-11-13T00:00:00.000Z" };
}

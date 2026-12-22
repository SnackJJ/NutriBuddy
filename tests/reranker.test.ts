import { describe, expect, it, vi } from "vitest";
import { loadCorpus } from "../src/evidence/corpus";
import {
  DEFAULT_API_RERANK_MODEL,
  DEFAULT_ONNX_RERANK_MODEL,
  DEFAULT_RERANK_CANDIDATES,
  DEFAULT_RERANK_TIMEOUT_MS,
  createConfiguredReranker,
  createHttpReranker,
  createLocalOnnxReranker,
  rerankWithTimeout,
  type RerankerPort,
} from "../src/evidence/reranker";
import {
  createInMemoryRetriever,
  type InMemoryChunk,
} from "../src/evidence/retrieval";
import {
  loadRetrievalEvidence,
  type EvidenceTextSource,
} from "../src/evidence/retrievalContext";
import {
  RETRIEVAL_EVAL_CASES,
  buildRetrievalEvalReport,
  evaluateCaseRanking,
  hitRateAtK,
  mrrAtK,
  recallAtK,
  renderRetrievalEvalMarkdown,
  summarizeRetrievalEval,
} from "../src/evidence/retrievalEval";
import type { CitationRegistry } from "../src/harness/citationGate";
import { Tracer } from "../src/harness/tracer";
import {
  SCHEMA_VERSION,
  consumeTurn,
  turn,
  type AnyTurnEvent,
  type TurnStartEvent,
} from "../src/harness/turn";
import type { ModelAdapter } from "../src/harness/types";
import { importCorpusIfNeeded } from "../src/local/corpusImport";
import { openLocalDatabase } from "../src/local/db";
import { defaultEmbedAssetsDir } from "../src/local/embedder";
import { createLocalRetriever } from "../src/local/retriever";

const SAMPLE_CHUNKS: readonly InMemoryChunk[] = [
  {
    chunkId: "c-mg-ref",
    sectionId: "ods-magnesium#magnesium-references",
    text: "Magnesium magnesium references Institute of Medicine magnesium food magnesium nutrition table magnesium magnesium.",
  },
  {
    chunkId: "c-mg-food",
    sectionId: "ods-magnesium#magnesium-sources-of-magnesium-food",
    text: "Green leafy vegetables, spinach, legumes, nuts, seeds, and whole grains are rich food sources of magnesium alongside dietary fiber.",
  },
  {
    chunkId: "c-mg-ppi",
    sectionId: "ods-magnesium#magnesium-interactions-with-medications-proton-pump-inhibito",
    text: "Long-term proton pump inhibitors such as omeprazole taken for over a year can cause hypomagnesemia.",
  },
  {
    chunkId: "c-fe-thyroid",
    sectionId: "ods-iron#iron-interactions-with-medications-levothyroxine",
    text: "Simultaneous iron supplements can reduce levothyroxine absorption; separate doses by at least 4 hours.",
  },
];

describe("Stage-2 Reranker adapters & configuration", () => {
  it("sends compliant /rerank POST payload and normalizes Jina/SiliconFlow results", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchMock: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return new Response(
        JSON.stringify({
          results: [
            { index: 1, relevance_score: 0.94 },
            { index: 0, relevance_score: 0.21 },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const reranker = createHttpReranker({
      apiUrl: "https://api.example.test/v1/rerank",
      apiKey: "secret-key",
      model: "BAAI/bge-reranker-v2-m3",
      fetchImpl: fetchMock,
    });

    const scores = await reranker.rerank(
      "best plant foods for magnesium",
      [
        { id: "doc-a", text: "irrelevant intro" },
        { id: "doc-b", text: "spinach seeds almonds whole grains magnesium" },
      ],
      { topN: 2 },
    );

    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.example.test/v1/rerank");
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe(
      "Bearer secret-key",
    );
    const body = JSON.parse(String(calls[0].init?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      model: "BAAI/bge-reranker-v2-m3",
      query: "best plant foods for magnesium",
      documents: [
        "irrelevant intro",
        "spinach seeds almonds whole grains magnesium",
      ],
      top_n: 2,
    });
    expect(scores.map((s) => s.id)).toEqual(["doc-b", "doc-a"]);
    expect(scores[0].score).toBeGreaterThan(scores[1].score);
  });

  it("throws on non-2xx HTTP responses cleanly so caller can fall back", async () => {
    const reranker = createHttpReranker({
      apiUrl: "https://api.example.test/v1/rerank",
      fetchImpl: async () => new Response("rate limited", { status: 429 }),
    });

    await expect(
      reranker.rerank("vitamin d", [{ id: "d1", text: "fatty fish" }]),
    ).rejects.toThrow(/429/);
  });

  it("supports injectable ONNX cross-encoder scorer without network access", async () => {
    const loadScorer = vi.fn(async () => async (_q: string, texts: readonly string[]) =>
      texts.map((t) => (t.includes("levothyroxine") ? 0.91 : 0.12)),
    );

    const reranker = createLocalOnnxReranker({
      model: "Xenova/ms-marco-MiniLM-L-6-v2",
      loadScorer,
    });

    const scores = await reranker.rerank("thyroid pill interaction with iron", [
      { id: "c1", text: "general iron facts" },
      { id: "c2", text: "iron supplements reduce levothyroxine absorption" },
    ]);

    expect(loadScorer).toHaveBeenCalledTimes(1);
    expect(scores.map((s) => s.id)).toEqual(["c2", "c1"]);
    expect(scores[0].score).toBe(0.91);
  });

  it("resolves env-driven provider modes (off / api / onnx) safely", () => {
    const off = createConfiguredReranker({});
    expect(off.provider).toBe("off");
    expect(off.reranker).toBeUndefined();
    expect(off.timeoutMs).toBe(DEFAULT_RERANK_TIMEOUT_MS);
    expect(off.candidateLimit).toBe(DEFAULT_RERANK_CANDIDATES);

    // api without URL fails safe -> off with warning
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const badApi = createConfiguredReranker({
      NUTRIBUDDY_RERANK_PROVIDER: "api",
    });
    expect(badApi.provider).toBe("off");
    expect(badApi.reranker).toBeUndefined();
    warnSpy.mockRestore();

    const apiCfg = createConfiguredReranker({
      NUTRIBUDDY_RERANK_PROVIDER: "api",
      NUTRIBUDDY_RERANK_API_URL: "https://rerank.example.test/rerank",
      NUTRIBUDDY_RERANK_TIMEOUT_MS: "1200",
      NUTRIBUDDY_RERANK_CANDIDATES: "30",
    });
    expect(apiCfg.provider).toBe("api");
    expect(apiCfg.reranker?.model).toBe(DEFAULT_API_RERANK_MODEL);
    expect(apiCfg.timeoutMs).toBe(1200);
    expect(apiCfg.candidateLimit).toBe(30);

    const onnxCfg = createConfiguredReranker({
      NUTRIBUDDY_RERANK_PROVIDER: "onnx",
    });
    expect(onnxCfg.provider).toBe("onnx");
    expect(onnxCfg.reranker?.model).toBe(DEFAULT_ONNX_RERANK_MODEL);
  });
});

describe("Two-stage retrieval (Coarse Recall -> Rerank) & timeout/error fallback", () => {
  it("promotes relevant sections via Stage-2 reranking and emits observability fields", async () => {
    const query = "plant sources magnesium";
    // Coarse lexical favors c-mg-ref due to term frequency of "magnesium".
    const coarse = createInMemoryRetriever(SAMPLE_CHUNKS);
    const baseline = await coarse.retrieve(query, { limit: 3 });
    expect(baseline.rerankEnabled).toBe(false);
    expect(baseline.rerankFallback).toBe(false);
    expect(baseline.hits[0].sectionId).toBe("ods-magnesium#magnesium-references");

    // Stage-2 reranker understands semantics and promotes c-mg-food to rank 1.
    const reranker: RerankerPort = {
      provider: "onnx",
      model: "test-cross-encoder",
      async rerank(_q, docs) {
        return docs.map((d) => ({
          id: d.id,
          score: d.id === "c-mg-food" ? 0.99 : d.id === "c-mg-ref" ? 0.05 : 0.4,
        }));
      },
    };

    const twoStage = createInMemoryRetriever(SAMPLE_CHUNKS, { reranker });
    const reranked = await twoStage.retrieve(query, { limit: 3 });

    expect(reranked.rerankEnabled).toBe(true);
    expect(reranked.rerankFallback).toBe(false);
    expect(reranked.rerankModel).toBe("test-cross-encoder");
    expect(reranked.candidateCount).toBeGreaterThanOrEqual(2);
    expect(reranked.latencyMs).toBeTypeOf("number");
    expect(reranked.hits[0].sectionId).toBe(
      "ods-magnesium#magnesium-sources-of-magnesium-food",
    );
    expect(reranked.hits[0].via).toEqual(["lexical"]);
  });

  it("falls back seamlessly to Stage-1 coarse order on timeout and on exception", async () => {
    const query = "magnesium omeprazole";
    const baseline = await createInMemoryRetriever(SAMPLE_CHUNKS).retrieve(query, {
      limit: 3,
    });

    // 1. Timeout path
    const fallbackReasons: string[] = [];
    const slowReranker: RerankerPort = {
      provider: "api",
      model: "slow-reranker",
      async rerank(_q, _docs, opts) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 250);
          opts?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(opts.signal?.reason ?? new Error("aborted"));
          });
        });
        return [];
      },
    };

    const timeoutRetriever = createInMemoryRetriever(SAMPLE_CHUNKS, {
      reranker: slowReranker,
      rerankTimeoutMs: 15,
      onRerankFallback: (reason) => fallbackReasons.push(reason),
    });
    const timeoutRes = await timeoutRetriever.retrieve(query, { limit: 3 });

    expect(timeoutRes.rerankEnabled).toBe(true);
    expect(timeoutRes.rerankFallback).toBe(true);
    expect(timeoutRes.rerankFallbackReason).toMatch(/timed out/i);
    expect(timeoutRes.hits.map((h) => h.sectionId)).toEqual(
      baseline.hits.map((h) => h.sectionId),
    );
    expect(fallbackReasons.length).toBe(1);

    // 2. Exception path
    const crashReranker: RerankerPort = {
      provider: "api",
      model: "broken-reranker",
      async rerank() {
        throw new Error("upstream 503 service unavailable");
      },
    };
    const errorRetriever = createInMemoryRetriever(SAMPLE_CHUNKS, {
      reranker: crashReranker,
    });
    const errorRes = await errorRetriever.retrieve(query, { limit: 3 });

    expect(errorRes.rerankEnabled).toBe(true);
    expect(errorRes.rerankFallback).toBe(true);
    expect(errorRes.rerankFallbackReason).toContain("503 service unavailable");
    expect(errorRes.hits.map((h) => h.sectionId)).toEqual(
      baseline.hits.map((h) => h.sectionId),
    );
  });

  it("runs two-stage reranking and timeout fallback on the real PGlite local retriever", async () => {
    const { db, close } = await openLocalDatabase();
    try {
      const imported = await importCorpusIfNeeded({
        db,
        assetsDir: defaultEmbedAssetsDir(),
      });
      expect(imported.chunks).toBeGreaterThan(0);

      const unitStubEmbed = {
        async embed(texts: readonly string[]) {
          return texts.map(() =>
            Array.from({ length: 384 }, (_, idx) => (idx === 0 ? 1 : 0)),
          );
        },
      };

      const coarseLocal = createLocalRetriever({ db, embed: unitStubEmbed });
      const coarseOut = await coarseLocal.retrieve("warfarin vitamin K", { limit: 5 });
      expect(coarseOut.hits.length).toBeGreaterThan(0);
      expect(coarseOut.rerankEnabled).toBe(false);

      const warfarinTargetId =
        "ods-vitamin-k#vitamin-k-interactions-with-medications-warfarin-coumadin-an";
      const rerankOut = await createLocalRetriever({
        db,
        embed: unitStubEmbed,
        reranker: {
          provider: "onnx",
          model: "local-mock-reranker",
          async rerank(_q, docs) {
            return docs.map((d, idx) => ({
              id: d.id,
              score: d.text.toLowerCase().includes("warfarin")
                ? 0.98 - idx * 0.001
                : 0.1,
            }));
          },
        },
      }).retrieve("warfarin vitamin K", { limit: 5 });

      expect(rerankOut.rerankEnabled).toBe(true);
      expect(rerankOut.rerankFallback).toBe(false);
      expect(rerankOut.hits.some((h) => h.sectionId === warfarinTargetId)).toBe(true);

      // Direct timeout check via rerankWithTimeout helper as well.
      const timedOut = await rerankWithTimeout(
        {
          provider: "onnx",
          model: "slow",
          async rerank() {
            await new Promise((r) => setTimeout(r, 150));
            return [{ id: "x", score: 1 }];
          },
        },
        "q",
        [{ id: "x", text: "hello" }],
        { timeoutMs: 15 },
      );
      expect(timedOut.ok).toBe(false);
      if (!timedOut.ok) {
        expect(timedOut.timedOut).toBe(true);
      }
    } finally {
      await close();
    }
  }, 30_000);

  it("flows rerank telemetry through loadRetrievalEvidence -> turn_start.retrieval & citationGate", async () => {
    const query = "plant sources magnesium";
    const reranker: RerankerPort = {
      provider: "onnx",
      model: "bge-reranker-test",
      async rerank(_q, docs) {
        return docs.map((d) => ({
          id: d.id,
          score: d.id === "c-mg-food" ? 0.97 : 0.1,
        }));
      },
    };
    const retriever = createInMemoryRetriever(SAMPLE_CHUNKS, { reranker });

    const texts: EvidenceTextSource = {
      async loadSections(sectionIds) {
        return sectionIds.map((id) => ({
          id,
          sourceId: id.split("#")[0]!,
          docVersion: "2024-01",
          sectionPath: id,
          text:
            id === "ods-magnesium#magnesium-sources-of-magnesium-food"
              ? "Spinach, legumes, nuts, seeds, and whole grains are rich food sources of magnesium."
              : "Reference content.",
        }));
      },
      async loadChunks(chunkIds) {
        return SAMPLE_CHUNKS.filter((c) => chunkIds.includes(c.chunkId)).map((c) => ({
          id: c.chunkId,
          sectionId: c.sectionId,
          headingText: c.sectionId,
          text: c.text,
        }));
      },
    };

    const evidence = await loadRetrievalEvidence({
      retriever,
      texts,
      query,
      sourceVersion: "v-test-2026",
      limit: 3,
    });

    expect(evidence.provenance.rerankEnabled).toBe(true);
    expect(evidence.provenance.rerankFallback).toBe(false);
    expect(evidence.provenance.rerankModel).toBe("bge-reranker-test");
    expect(evidence.provenance.candidateCount).toBeGreaterThanOrEqual(2);
    expect(evidence.sectionIds[0]).toBe(
      "ods-magnesium#magnesium-sources-of-magnesium-food",
    );

    const registry: CitationRegistry = {
      async entries(sectionIds) {
        return sectionIds.map((sectionId) => ({
          sectionId,
          sourceId: sectionId.split("#")[0]!,
          docVersion: "2024-01",
          status: "active",
        }));
      },
    };

    const adapter: ModelAdapter = {
      generate: async () => ({
        content: "",
        toolCalls: [
          {
            id: "submit-1",
            name: "submit_answer",
            args: {
              prose:
                "Plant foods rich in magnesium include spinach, legumes, nuts, seeds, and whole grains.",
              foodRefs: [],
              ruleRefs: [],
              citations: [
                {
                  sectionId: "ods-magnesium#magnesium-sources-of-magnesium-food",
                  sourceId: "ods-magnesium",
                  docVersion: "2024-01",
                },
              ],
            },
          },
        ],
        stop: false,
      }),
    };

    const events: AnyTurnEvent[] = [];
    const result = await consumeTurn(
      turn(
        { tag: "utterance", content: query },
        {
          adapter,
          tracer: new Tracer(),
          evidenceSet: {
            sourceVersion: "v-test-2026",
            sectionIds: evidence.sectionIds,
          },
          evidenceText: evidence.text,
          retrievalProvenance: evidence.provenance,
          citationRegistry: registry,
        },
      ),
      (ev) => events.push(ev),
    );

    expect(result.stopReason).toBe("end_turn");
    expect(result.output?.citations).toHaveLength(1);
    expect(result.output?.citations?.[0].sectionId).toBe(
      "ods-magnesium#magnesium-sources-of-magnesium-food",
    );

    const turnStart = events.find(
      (ev): ev is TurnStartEvent => ev.type === "turn_start",
    );
    expect(turnStart?.schema).toBe(SCHEMA_VERSION);
    expect(turnStart?.retrieval?.rerankEnabled).toBe(true);
    expect(turnStart?.retrieval?.rerankFallback).toBe(false);
    expect(turnStart?.retrieval?.rerankModel).toBe("bge-reranker-test");
  });
});

describe("Offline retrieval evaluation suite & corpus integrity", () => {
  it("contains 30 curated cases (10 per category) referencing real committed sections", () => {
    expect(RETRIEVAL_EVAL_CASES).toHaveLength(30);
    const byCat = new Map<string, number>();
    for (const c of RETRIEVAL_EVAL_CASES) {
      byCat.set(c.category, (byCat.get(c.category) ?? 0) + 1);
    }
    expect(byCat.get("nutrient_lookup")).toBe(10);
    expect(byCat.get("restriction_interaction")).toBe(10);
    expect(byCat.get("dietary_guideline")).toBe(10);

    const corpus = loadCorpus("sources");
    const knownSectionIds = new Set(
      corpus.documents.flatMap((doc) => doc.sections.map((sec) => sec.id)),
    );

    for (const testCase of RETRIEVAL_EVAL_CASES) {
      expect(testCase.expectedSectionIds.length).toBeGreaterThan(0);
      for (const expectedId of testCase.expectedSectionIds) {
        expect(knownSectionIds.has(expectedId)).toBe(true);
      }
    }
  });

  it("computes Recall@K, HitRate@K, MRR@K, and renders comparison markdown", () => {
    const run1 = evaluateCaseRanking(
      RETRIEVAL_EVAL_CASES[0],
      ["other#1", RETRIEVAL_EVAL_CASES[0].expectedSectionIds[0]],
      5,
      12,
      false,
    );
    expect(run1.hitAtK).toBe(true);
    expect(run1.caseRecallAtK).toBe(1);
    expect(run1.firstRelevantRank).toBe(2);
    expect(run1.reciprocalRank).toBe(0.5);

    const run2 = evaluateCaseRanking(
      RETRIEVAL_EVAL_CASES[0],
      [RETRIEVAL_EVAL_CASES[0].expectedSectionIds[0], "other#1"],
      5,
      45,
      false,
    );
    expect(recallAtK([run1])).toBe(1);
    expect(hitRateAtK([run1])).toBe(1);
    expect(mrrAtK([run1])).toBe(0.5);

    const baseSummary = summarizeRetrievalEval({
      armName: "Coarse",
      rerankEnabled: false,
      k: 5,
      runs: [run1],
    });
    const rerankSummary = summarizeRetrievalEval({
      armName: "Rerank",
      rerankEnabled: true,
      rerankModel: "bge-reranker",
      k: 5,
      runs: [run2],
    });

    const report = buildRetrievalEvalReport({
      corpusChunkCount: 700,
      candidates: 20,
      k: 5,
      baselineSummary: baseSummary,
      baselineCases: [run1],
      rerankedSummary: rerankSummary,
      rerankedCases: [run2],
    });
    expect(report.delta?.mrrAtKDelta).toBe(0.5);

    const md = renderRetrievalEvalMarkdown(report);
    expect(md).toContain("Two-Stage RAG Retrieval Evaluation Report");
    expect(md).toContain("bge-reranker");
    expect(md).toContain("1 improved");
  });
});

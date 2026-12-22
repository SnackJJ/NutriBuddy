import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";

import type { EmbeddingPort } from "@/evidence/embedding";
import {
  DEFAULT_RERANK_CANDIDATES,
  createConfiguredReranker,
  createLocalOnnxReranker,
  type RerankerPort,
} from "@/evidence/reranker";
import type { RetrievalResult } from "@/evidence/retrieval";
import {
  RETRIEVAL_EVAL_CASES,
  buildRetrievalEvalReport,
  evaluateCaseRanking,
  renderRetrievalEvalMarkdown,
  summarizeRetrievalEval,
  type RetrievalEvalCaseRun,
} from "@/evidence/retrievalEval";
import { importCorpusIfNeeded } from "@/local/corpusImport";
import { openLocalDatabase } from "@/local/db";
import { createLocalEmbedder, defaultEmbedAssetsDir } from "@/local/embedder";
import { createLocalRetriever } from "@/local/retriever";

const TOP_K = 5;
const COARSE_CANDIDATES = parsePositiveInt(
  process.env.NUTRIBUDDY_RERANK_CANDIDATES,
  DEFAULT_RERANK_CANDIDATES,
);
const RERANK_TIMEOUT_MS = parsePositiveInt(
  process.env.EVAL_RERANK_TIMEOUT_MS ?? process.env.NUTRIBUDDY_RERANK_TIMEOUT_MS,
  20_000,
);

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function createCachedEmbedder(
  cache: ReadonlyMap<string, readonly number[]>,
  fallback: EmbeddingPort,
): EmbeddingPort {
  return {
    async embed(texts, onProgress): Promise<readonly (readonly number[])[]> {
      const missing: string[] = [];
      for (const t of texts) {
        if (!cache.has(t)) missing.push(t);
      }
      const fetchedMap = new Map<string, readonly number[]>();
      if (missing.length > 0) {
        const fetched = await fallback.embed(missing, onProgress);
        for (let i = 0; i < missing.length; i += 1) {
          fetchedMap.set(missing[i]!, fetched[i]!);
        }
      }
      return texts.map((t) => cache.get(t) ?? fetchedMap.get(t)!);
    },
  };
}

async function runEvaluationArm(options: {
  readonly armName: string;
  readonly retrieve: (
    query: string,
  ) => Promise<RetrievalResult>;
}): Promise<RetrievalEvalCaseRun[]> {
  const runs: RetrievalEvalCaseRun[] = [];
  for (const testCase of RETRIEVAL_EVAL_CASES) {
    const start = performance.now();
    try {
      const result = await options.retrieve(testCase.query);
      const elapsedMs = performance.now() - start;
      const returnedSectionIds = result.hits.map((h) => h.sectionId);
      runs.push(
        evaluateCaseRanking(
          testCase,
          returnedSectionIds,
          TOP_K,
          elapsedMs,
          result.rerankFallback ?? false,
        ),
      );
    } catch (err) {
      const elapsedMs = performance.now() - start;
      runs.push(
        evaluateCaseRanking(
          testCase,
          [],
          TOP_K,
          elapsedMs,
          true,
          err instanceof Error ? err.message : String(err),
        ),
      );
    }
  }
  return runs;
}

function resolveEvalReranker():
  | {
      readonly reranker: RerankerPort;
      readonly modeLabel: string;
    }
  | {
      readonly reranker: undefined;
      readonly skipReason: string;
    } {
  const rawProvider = process.env.NUTRIBUDDY_RERANK_PROVIDER?.trim().toLowerCase();
  if (rawProvider === "off" || process.argv.includes("--coarse-only")) {
    return {
      reranker: undefined,
      skipReason:
        "Stage-2 reranking explicitly disabled via NUTRIBUDDY_RERANK_PROVIDER=off or --coarse-only.",
    };
  }

  if (rawProvider === "api") {
    const configured = createConfiguredReranker(process.env);
    if (configured.reranker) {
      return {
        reranker: configured.reranker,
        modeLabel: `${configured.reranker.provider}:${configured.reranker.model}`,
      };
    }
    return {
      reranker: undefined,
      skipReason:
        "NUTRIBUDDY_RERANK_PROVIDER=api is set without NUTRIBUDDY_RERANK_API_URL.",
    };
  }

  // No external API key configured? Default to local ONNX Cross-Encoder evaluation.
  const model =
    process.env.NUTRIBUDDY_RERANK_MODEL?.trim() || "Xenova/ms-marco-MiniLM-L-6-v2";
  const localModelDir =
    process.env.NUTRIBUDDY_RERANK_LOCAL_MODEL_DIR?.trim() || undefined;
  const reranker = createLocalOnnxReranker({
    model,
    localModelDir,
  });
  return {
    reranker,
    modeLabel: `onnx:${model}`,
  };
}

async function main(): Promise<void> {
  const reportsDir = path.resolve(process.cwd(), "reports");
  mkdirSync(reportsDir, { recursive: true });

  console.log("[eval:retrieval] Opening PGlite and importing local evidence corpus...");
  const { db, close } = await openLocalDatabase({ fresh: true });
  try {
    const imported = await importCorpusIfNeeded({
      db,
      assetsDir: defaultEmbedAssetsDir(),
    });
    if (imported.chunks === 0 || imported.reason === "assets-missing") {
      throw new Error(
        `Local corpus import unavailable (${imported.reason}); expected chunks under ${defaultEmbedAssetsDir()}`,
      );
    }
    console.log(
      `[eval:retrieval] Imported ${imported.sections} sections / ${imported.chunks} chunks.`,
    );

    console.log(
      `[eval:retrieval] Pre-computing local gte-small embeddings for ${RETRIEVAL_EVAL_CASES.length} queries...`,
    );
    const localEmbedder = createLocalEmbedder();
    const queries = RETRIEVAL_EVAL_CASES.map((c) => c.query);
    const queryVectors = await localEmbedder.embed(queries);
    const queryVectorCache = new Map<string, readonly number[]>(
      queries.map((q, idx) => [q, queryVectors[idx]!]),
    );
    const cachedEmbedder = createCachedEmbedder(queryVectorCache, localEmbedder);

    const coarseRetriever = createLocalRetriever({
      db,
      embed: cachedEmbedder,
      candidates: COARSE_CANDIDATES,
    });

    console.log(
      `[eval:retrieval] Running Arm A: Coarse Dual-Path RRF (candidates=${COARSE_CANDIDATES}, k=${TOP_K})...`,
    );
    const baselineCases = await runEvaluationArm({
      armName: "Coarse Dual-Path (Vector + FTS RRF)",
      retrieve: (q) => coarseRetriever.retrieve(q, { limit: TOP_K }),
    });
    const baselineSummary = summarizeRetrievalEval({
      armName: "Coarse Dual-Path (Vector + FTS RRF)",
      rerankEnabled: false,
      k: TOP_K,
      runs: baselineCases,
    });

    console.log(
      `[eval:retrieval] Arm A -> Recall@${TOP_K}=${(baselineSummary.recallAtK * 100).toFixed(2)}% | HitRate@${TOP_K}=${(baselineSummary.hitRateAtK * 100).toFixed(2)}% | MRR@${TOP_K}=${baselineSummary.mrrAtK.toFixed(4)} | avg=${baselineSummary.avgLatencyMs.toFixed(2)}ms`,
    );

    const resolved = resolveEvalReranker();
    let rerankedCases: RetrievalEvalCaseRun[] | undefined;
    let rerankedSummary: ReturnType<typeof summarizeRetrievalEval> | undefined;
    let statusNote: string | undefined;

    if (!resolved.reranker) {
      statusNote = `${resolved.skipReason} Re-run with NUTRIBUDDY_RERANK_PROVIDER=api + NUTRIBUDDY_RERANK_API_URL + NUTRIBUDDY_RERANK_API_KEY, or default ONNX mode to compare Stage-2 reranking.`;
      console.log(`[eval:retrieval] Skipping Arm B: ${statusNote}`);
    } else {
      console.log(
        `[eval:retrieval] Warming up Arm B reranker (${resolved.modeLabel}, timeout=${RERANK_TIMEOUT_MS}ms)...`,
      );
      try {
        await resolved.reranker.rerank(
          "vitamin d food sources",
          [
            {
              id: "warmup-1",
              text: "Fatty fish and fortified milk contain vitamin D.",
            },
            {
              id: "warmup-2",
              text: "Orlistat reduces absorption of fat-soluble vitamins.",
            },
          ],
          { topN: 2 },
        );

        const rerankedRetriever = createLocalRetriever({
          db,
          embed: cachedEmbedder,
          candidates: COARSE_CANDIDATES,
          reranker: resolved.reranker,
          rerankCandidates: COARSE_CANDIDATES,
          rerankTimeoutMs: RERANK_TIMEOUT_MS,
        });

        console.log(
          `[eval:retrieval] Running Arm B: Coarse Top-${COARSE_CANDIDATES} -> Cross-Encoder Rerank (${resolved.modeLabel})...`,
        );
        rerankedCases = await runEvaluationArm({
          armName: `Coarse + Rerank (${resolved.reranker.provider})`,
          retrieve: (q) =>
            rerankedRetriever.retrieve(q, {
              limit: TOP_K,
            }),
        });
        rerankedSummary = summarizeRetrievalEval({
          armName: `Coarse + Rerank (${resolved.reranker.provider})`,
          rerankEnabled: true,
          rerankModel: resolved.reranker.model,
          k: TOP_K,
          runs: rerankedCases,
        });

        console.log(
          `[eval:retrieval] Arm B -> Recall@${TOP_K}=${(rerankedSummary.recallAtK * 100).toFixed(2)}% | HitRate@${TOP_K}=${(rerankedSummary.hitRateAtK * 100).toFixed(2)}% | MRR@${TOP_K}=${rerankedSummary.mrrAtK.toFixed(4)} | avg=${rerankedSummary.avgLatencyMs.toFixed(2)}ms | fallbacks=${rerankedSummary.fallbackCount}`,
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        statusNote = `Stage-2 reranker (${resolved.modeLabel}) failed during warmup and was NOT included in Arm B metrics: ${message}. Configure NUTRIBUDDY_RERANK_PROVIDER=api (with API URL/key) or NUTRIBUDDY_RERANK_LOCAL_MODEL_DIR to run Stage-2 comparison.`;
        console.warn(`[eval:retrieval] Arm B unavailable: ${message}`);
      }
    }

    const report = buildRetrievalEvalReport({
      corpusChunkCount: imported.chunks,
      candidates: COARSE_CANDIDATES,
      k: TOP_K,
      baselineSummary,
      baselineCases,
      rerankedSummary,
      rerankedCases,
      statusNote,
    });

    const jsonPath = path.join(reportsDir, "retrieval-rerank-eval.json");
    const mdPath = path.join(reportsDir, "retrieval-rerank-eval.md");
    writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    writeFileSync(mdPath, `${renderRetrievalEvalMarkdown(report)}\n`, "utf8");

    console.log(`[eval:retrieval] Wrote ${jsonPath}`);
    console.log(`[eval:retrieval] Wrote ${mdPath}`);
  } finally {
    await close();
  }
}

void main().catch((err) => {
  console.error("[eval:retrieval] Fatal error:", err);
  process.exitCode = 1;
});

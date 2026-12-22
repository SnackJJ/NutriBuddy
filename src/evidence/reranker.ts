// Pluggable two-stage RAG reranker (Recall -> Rerank) with strict timeout
// and seamless fallback to Stage-1 coarse fusion.
//
// Providers:
//   - "off"  (default): skip Stage-2 reranking and use coarse RRF order.
//   - "api"  Standard `/rerank` HTTP endpoint (BGE-Reranker / Jina / SiliconFlow / TEI).
//   - "onnx" Local Cross-Encoder via `@huggingface/transformers` (lazy-loaded).

export interface RerankDocument {
  readonly id: string;
  readonly text: string;
}

export interface RerankScore {
  readonly id: string;
  readonly score: number;
}

export interface RerankOptions {
  readonly topN?: number;
  readonly signal?: AbortSignal;
}

export interface RerankerPort {
  readonly provider: string;
  readonly model: string;
  rerank(
    query: string,
    documents: readonly RerankDocument[],
    options?: RerankOptions,
  ): Promise<readonly RerankScore[]>;
}

export type RerankProviderKind = "off" | "api" | "onnx";

export const DEFAULT_RERANK_TIMEOUT_MS = 2_500;
export const DEFAULT_RERANK_CANDIDATES = 20;
export const DEFAULT_API_RERANK_MODEL = "BAAI/bge-reranker-v2-m3";
export const DEFAULT_ONNX_RERANK_MODEL = "Xenova/ms-marco-MiniLM-L-6-v2";

export type RerankExecutionResult =
  | {
      readonly ok: true;
      readonly scores: readonly RerankScore[];
      readonly latencyMs: number;
    }
  | {
      readonly ok: false;
      readonly error: string;
      readonly timedOut: boolean;
      readonly latencyMs: number;
    };

function sigmoid(x: number): number {
  if (x >= 0) {
    const z = Math.exp(-x);
    return 1 / (1 + z);
  }
  const z = Math.exp(x);
  return z / (1 + z);
}

function normalizeAndSortScores(
  scores: readonly RerankScore[],
  topN?: number,
): readonly RerankScore[] {
  const bestById = new Map<string, number>();
  for (const item of scores) {
    if (!Number.isFinite(item.score)) continue;
    const prev = bestById.get(item.id);
    if (prev === undefined || item.score > prev) {
      bestById.set(item.id, item.score);
    }
  }
  const sorted = [...bestById.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return topN !== undefined ? sorted.slice(0, Math.max(0, topN)) : sorted;
}

function linkAbortSignal(
  controller: AbortController,
  external?: AbortSignal,
): () => void {
  if (!external) return () => {};
  if (external.aborted) {
    controller.abort(external.reason);
    return () => {};
  }
  const onAbort = () => controller.abort(external.reason);
  external.addEventListener("abort", onAbort, { once: true });
  return () => external.removeEventListener("abort", onAbort);
}

/**
 * Execute a reranker call under a strict deadline. Never throws — returns a
 * discriminated result so callers can seamlessly fall back to coarse ranking.
 */
export async function rerankWithTimeout(
  reranker: RerankerPort,
  query: string,
  documents: readonly RerankDocument[],
  options: {
    readonly timeoutMs?: number;
    readonly topN?: number;
    readonly nowMs?: () => number;
  } = {},
): Promise<RerankExecutionResult> {
  if (documents.length === 0) {
    return { ok: true, scores: [], latencyMs: 0 };
  }

  const now = options.nowMs ?? (() => performance.now());
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_RERANK_TIMEOUT_MS);
  const startedAt = now();
  const controller = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`rerank timed out after ${timeoutMs}ms`));
      reject(new Error(`rerank timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    const rawScores = await Promise.race([
      reranker.rerank(query, documents, {
        topN: options.topN,
        signal: controller.signal,
      }),
      timeoutPromise,
    ]);
    const latencyMs = Math.max(0, Math.round(now() - startedAt));
    const scores = normalizeAndSortScores(rawScores, options.topN);
    if (scores.length === 0) {
      return {
        ok: false,
        error: "reranker returned no valid scores",
        timedOut: false,
        latencyMs,
      };
    }
    return { ok: true, scores, latencyMs };
  } catch (error) {
    const latencyMs = Math.max(0, Math.round(now() - startedAt));
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      timedOut,
      latencyMs,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ── HTTP `/rerank` adapter (Jina / SiliconFlow / BGE / TEI / Cohere-style) ───

export interface HttpRerankerOptions {
  readonly apiUrl: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

interface RawRerankItem {
  readonly index?: unknown;
  readonly score?: unknown;
  readonly relevance_score?: unknown;
}

function extractRerankItems(payload: unknown): readonly RawRerankItem[] | undefined {
  if (Array.isArray(payload)) return payload as RawRerankItem[];
  if (typeof payload !== "object" || payload === null) return undefined;
  const obj = payload as { results?: unknown; data?: unknown };
  if (Array.isArray(obj.results)) return obj.results as RawRerankItem[];
  if (Array.isArray(obj.data)) return obj.data as RawRerankItem[];
  return undefined;
}

export function createHttpReranker(options: HttpRerankerOptions): RerankerPort {
  const doFetch = options.fetchImpl ?? fetch;
  const model = options.model ?? DEFAULT_API_RERANK_MODEL;
  const defaultTimeout = options.timeoutMs ?? DEFAULT_RERANK_TIMEOUT_MS;

  return {
    provider: "api",
    model,

    async rerank(query, documents, rankOptions = {}) {
      if (documents.length === 0) return [];
      const controller = new AbortController();
      const unlink = linkAbortSignal(controller, rankOptions.signal);
      const timer = setTimeout(
        () => controller.abort(new Error(`rerank HTTP request timed out after ${defaultTimeout}ms`)),
        defaultTimeout,
      );

      try {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
        };
        if (options.apiKey) {
          headers.Authorization = `Bearer ${options.apiKey}`;
        }

        const response = await doFetch(options.apiUrl, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model,
            query,
            documents: documents.map((doc) => doc.text),
            top_n: rankOptions.topN ?? documents.length,
          }),
          signal: controller.signal,
        });

        if (!response.ok) {
          const detail = await response.text().catch(() => "");
          throw new Error(
            `rerank API returned ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`,
          );
        }

        const payload: unknown = await response.json();
        const items = extractRerankItems(payload);
        if (!items) {
          throw new Error("rerank API returned unexpected payload shape");
        }

        const scores: RerankScore[] = [];
        for (const item of items) {
          const idx = typeof item.index === "number" ? item.index : Number.NaN;
          const rawScore =
            typeof item.relevance_score === "number"
              ? item.relevance_score
              : typeof item.score === "number"
                ? item.score
                : Number.NaN;
          if (!Number.isInteger(idx) || idx < 0 || idx >= documents.length || !Number.isFinite(rawScore)) {
            continue;
          }
          scores.push({ id: documents[idx].id, score: rawScore });
        }

        if (scores.length === 0) {
          throw new Error("rerank API returned no usable document scores");
        }
        return normalizeAndSortScores(scores, rankOptions.topN);
      } finally {
        clearTimeout(timer);
        unlink();
      }
    },
  };
}

// ── Local ONNX Cross-Encoder adapter (@huggingface/transformers) ────────────

export type OnnxCrossEncoderScorer = (
  query: string,
  texts: readonly string[],
) => Promise<readonly number[]>;

export interface LocalOnnxRerankerOptions {
  readonly model?: string;
  readonly localModelDir?: string;
  readonly batchSize?: number;
  readonly dtype?: "q8" | "fp32";
  /** Injectable scorer loader for deterministic unit tests (no model download). */
  readonly loadScorer?: () => Promise<OnnxCrossEncoderScorer>;
}

interface SequenceClassificationModelLike {
  (inputs: Record<string, unknown>): Promise<{
    logits?: {
      data?: ArrayLike<number>;
      dims?: readonly number[];
    };
  }>;
}

type TokenizerLike = (
  text: string[],
  options: {
    text_pair: string[];
    padding: boolean;
    truncation: boolean;
  },
) => Promise<Record<string, unknown>>;

function logitsToProbabilities(
  data: ArrayLike<number>,
  dims: readonly number[],
  batchLength: number,
): number[] {
  const numLabels = dims.length >= 2 ? dims[dims.length - 1] : 1;
  const scores: number[] = [];
  for (let i = 0; i < batchLength; i += 1) {
    if (numLabels <= 1) {
      scores.push(sigmoid(Number(data[i] ?? 0)));
    } else {
      const neg = Number(data[i * numLabels] ?? 0);
      const pos = Number(data[i * numLabels + 1] ?? 0);
      scores.push(sigmoid(pos - neg));
    }
  }
  return scores;
}

export async function loadOnnxCrossEncoderScorer(options: {
  readonly model: string;
  readonly localModelDir?: string;
  readonly batchSize?: number;
  readonly dtype?: "q8" | "fp32";
}): Promise<OnnxCrossEncoderScorer> {
  const batchSize = Math.max(1, options.batchSize ?? 16);
  const transformers = await import("@huggingface/transformers");
  const { AutoTokenizer, AutoModelForSequenceClassification, env } = transformers;

  const prevAllowLocal = env.allowLocalModels;
  const prevAllowRemote = env.allowRemoteModels;
  const prevUseFsCache = env.useFSCache;
  const prevLocalModelPath = env.localModelPath;

  let tokenizer: TokenizerLike;
  let model: SequenceClassificationModelLike;
  try {
    if (options.localModelDir) {
      env.allowLocalModels = true;
      env.allowRemoteModels = false;
      env.localModelPath = options.localModelDir;
    } else {
      env.allowLocalModels = true;
      env.allowRemoteModels = true;
      env.useFSCache = true;
    }

    const modelTarget = options.localModelDir ?? options.model;
    const dtype = options.dtype ?? "q8";
    const localOnly = Boolean(options.localModelDir);

    tokenizer = (await AutoTokenizer.from_pretrained(modelTarget, {
      local_files_only: localOnly,
    })) as unknown as TokenizerLike;

    try {
      model = (await AutoModelForSequenceClassification.from_pretrained(modelTarget, {
        device: "auto",
        dtype,
        local_files_only: localOnly,
      })) as unknown as SequenceClassificationModelLike;
    } catch {
      model = (await AutoModelForSequenceClassification.from_pretrained(modelTarget, {
        device: "auto",
        local_files_only: localOnly,
      })) as unknown as SequenceClassificationModelLike;
    }
  } finally {
    env.allowLocalModels = prevAllowLocal;
    env.allowRemoteModels = prevAllowRemote;
    env.useFSCache = prevUseFsCache;
    env.localModelPath = prevLocalModelPath;
  }

  return async (query, texts) => {
    const scores: number[] = [];
    for (let offset = 0; offset < texts.length; offset += batchSize) {
      const batch = texts.slice(offset, offset + batchSize);
      const queries = batch.map(() => query);
      const inputs = await tokenizer(queries, {
        text_pair: [...batch],
        padding: true,
        truncation: true,
      });
      const output = await model(inputs);
      const data = output.logits?.data;
      const dims = output.logits?.dims ?? [batch.length, 1];
      if (!data) {
        throw new Error("cross-encoder model produced no logits");
      }
      scores.push(...logitsToProbabilities(data, dims, batch.length));
    }
    return scores;
  };
}

export function createLocalOnnxReranker(
  options: LocalOnnxRerankerOptions = {},
): RerankerPort {
  const model = options.model ?? DEFAULT_ONNX_RERANK_MODEL;
  const loadScorer =
    options.loadScorer ??
    (() =>
      loadOnnxCrossEncoderScorer({
        model,
        localModelDir: options.localModelDir,
        batchSize: options.batchSize,
        dtype: options.dtype,
      }));

  let scorerPromise: Promise<OnnxCrossEncoderScorer> | undefined;
  function getScorer(): Promise<OnnxCrossEncoderScorer> {
    if (!scorerPromise) {
      scorerPromise = loadScorer().catch((err) => {
        scorerPromise = undefined;
        throw err;
      });
    }
    return scorerPromise;
  }

  return {
    provider: "onnx",
    model,

    async rerank(query, documents, rankOptions = {}) {
      if (documents.length === 0) return [];
      const scorer = await getScorer();
      const rawScores = await scorer(
        query,
        documents.map((doc) => doc.text),
      );
      if (rawScores.length !== documents.length) {
        throw new Error(
          `onnx reranker returned ${rawScores.length} scores for ${documents.length} documents`,
        );
      }
      const mapped = documents.map((doc, idx) => ({
        id: doc.id,
        score: Number(rawScores[idx]),
      }));
      return normalizeAndSortScores(mapped, rankOptions.topN);
    },
  };
}

// ── Env-driven configuration ────────────────────────────────────────────────

export interface ConfiguredReranker {
  readonly provider: RerankProviderKind;
  readonly reranker?: RerankerPort;
  readonly timeoutMs: number;
  readonly candidateLimit: number;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

export function createConfiguredReranker(
  envVars: Readonly<Record<string, string | undefined>> = process.env,
): ConfiguredReranker {
  const rawProvider = (envVars.NUTRIBUDDY_RERANK_PROVIDER ?? "off").trim().toLowerCase();
  const timeoutMs = parsePositiveInt(
    envVars.NUTRIBUDDY_RERANK_TIMEOUT_MS,
    DEFAULT_RERANK_TIMEOUT_MS,
  );
  const candidateLimit = parsePositiveInt(
    envVars.NUTRIBUDDY_RERANK_CANDIDATES,
    DEFAULT_RERANK_CANDIDATES,
  );

  if (rawProvider === "api") {
    const apiUrl = envVars.NUTRIBUDDY_RERANK_API_URL?.trim();
    if (!apiUrl) {
      console.warn(
        "[rerank] NUTRIBUDDY_RERANK_PROVIDER=api but NUTRIBUDDY_RERANK_API_URL is unset; disabling reranker",
      );
      return { provider: "off", timeoutMs, candidateLimit };
    }
    return {
      provider: "api",
      timeoutMs,
      candidateLimit,
      reranker: createHttpReranker({
        apiUrl,
        apiKey: envVars.NUTRIBUDDY_RERANK_API_KEY?.trim() || undefined,
        model: envVars.NUTRIBUDDY_RERANK_MODEL?.trim() || DEFAULT_API_RERANK_MODEL,
        timeoutMs,
      }),
    };
  }

  if (rawProvider === "onnx") {
    return {
      provider: "onnx",
      timeoutMs,
      candidateLimit,
      reranker: createLocalOnnxReranker({
        model: envVars.NUTRIBUDDY_RERANK_MODEL?.trim() || DEFAULT_ONNX_RERANK_MODEL,
        localModelDir: envVars.NUTRIBUDDY_RERANK_LOCAL_MODEL_DIR?.trim() || undefined,
      }),
    };
  }

  return { provider: "off", timeoutMs, candidateLimit };
}

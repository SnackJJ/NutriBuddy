// Local EmbeddingPort (ticket D8): gte-small on WebAssembly, no native module.
//
// The desktop target is Windows x64 built from Linux. `onnxruntime-node` ships a
// native `.node` binding and is both a packaging hazard and ~550 MB of installed
// binaries, so the runtime must not depend on it. This module therefore forces
// transformers.js onto `onnxruntime-web` (WASM), which was verified on this
// machine: see the "实测" numbers in the D8 report — q8 model 34.0 MB, pipeline
// load ~0.6–1.1 s, 384-dim vectors with unit norm, and a max cosine difference of
// 0.001–0.002 against the native CPU backend on the same inputs.
//
// How the WASM backend is forced (there is no public option for it):
//   * transformers.js selects its ONNX runtime once, at module evaluation, and
//     honours a pre-installed global: `globalThis[Symbol.for("onnxruntime")]`.
//     Setting that to `onnxruntime-web` before importing the package is the
//     documented escape hatch used by its own README for browser bundling.
//   * That branch leaves transformers' internal device list empty, so the
//     pipeline must be asked for `device: "auto"` (which then yields an empty
//     execution-provider list and lets ORT-web fall back to WASM). Asking for
//     `"wasm"` throws "Unsupported device" on the node build — verified.
//   * ORT-web defaults its wasm artefacts to a CDN URL, which Node's ESM loader
//     rejects (`ERR_UNSUPPORTED_ESM_URL_SCHEME`), so `wasmPaths` is pointed at
//     local `file://` URLs under the bundled assets directory.
//   * `useWasmCache` is disabled: its cache path fetches the same local `file://`
//     URL with `fetch`, which Node cannot do, and it is pointless when the
//     artefacts are already on disk.
//
// The result is a lazy, injectable port: tests pass `loadPipeline` (a stub), and
// only `loadGteSmallWasmPipeline` knows about transformers/ORT at all. The
// release script (`scripts/embed-corpus.mts`) uses that same loader, so the
// corpus vectors and the query vectors are produced by the same backend — using
// a different backend for each side would shift cosines by ~0.1% and is exactly
// the sort of drift ADR 0006 pins the model config against.
//
// Packaging (D11): ship `desktop/embed-assets/{model,ort}/` beside the app
// (asar-unpacked — ORT imports the `.mjs` loader and reads the `.wasm` binary),
// and replace/stub `onnxruntime-node` in the packaged `node_modules` so
// transformers' top-level `require("onnxruntime-node")` resolves to an empty
// object. The global above is what actually selects the backend; the require is
// dead weight that only exists because the node build runs it unconditionally.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  GTE_SMALL,
  type EmbeddingPort,
  type ProgressReporter,
} from "../evidence/embedding";

/** What the lazily-loaded pipeline does (the shape transformers returns). */
export interface EmbeddingPipeline {
  (
    texts: readonly string[],
    options: { readonly pooling: "mean"; readonly normalize: boolean },
  ): Promise<{ tolist(): number[][] }>;
}

/** Loads the real pipeline; injectable so tests never touch transformers. */
export type EmbeddingPipelineLoader = () => Promise<EmbeddingPipeline>;

export interface LocalEmbedderOptions {
  /** Stub for tests; defaults to the WASM gte-small loader. */
  readonly loadPipeline?: EmbeddingPipelineLoader;
  /** Texts per pipeline call. 16 keeps WASM memory flat (matches the ingest). */
  readonly batchSize?: number;
  /** Directory holding `model/` and `ort/`; defaults to discovery below. */
  readonly assetsDir?: string;
  readonly modelId?: string;
  readonly dimensions?: number;
}

/** Model directory layout, relative to the assets directory. */
export const EMBED_MODEL_RELATIVE_DIR = join("model", "Supabase", "gte-small");
export const EMBED_ORT_RELATIVE_DIR = "ort";
export const EMBED_ORT_MJS = "ort-wasm-simd-threaded.mjs";
export const EMBED_ORT_WASM = "ort-wasm-simd-threaded.wasm";

/** Files the loader needs — checked so a missing asset fails with a fix-me. */
export const REQUIRED_MODEL_FILES = [
  "config.json",
  "tokenizer.json",
  "tokenizer_config.json",
  "onnx/model_quantized.onnx",
] as const;

/** Environment override for the assets directory (desktop passes it explicitly). */
export const EMBED_ASSETS_ENV = "NUTRIBUDDY_EMBED_ASSETS";

/**
 * Find `desktop/embed-assets`, the way migration discovery finds
 * `supabase/migrations`: explicit environment first, then cwd, then walk up from
 * this module (packaged builds do not have the repository cwd).
 */
export function defaultEmbedAssetsDir(): string {
  const override = process.env[EMBED_ASSETS_ENV];
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`${EMBED_ASSETS_ENV} does not exist: ${override}`);
    }
    return override;
  }

  const candidates: string[] = [join(process.cwd(), "desktop", "embed-assets")];
  let dir = import.meta.dirname;
  for (let depth = 0; depth < 8; depth += 1) {
    candidates.push(join(dir, "desktop", "embed-assets"));
    dir = join(dir, "..");
  }

  for (const candidate of candidates) {
    if (existsSync(join(candidate, EMBED_MODEL_RELATIVE_DIR))) return candidate;
  }

  throw new Error(
    "Could not find desktop/embed-assets; set " +
      `${EMBED_ASSETS_ENV} or run scripts/embed-corpus.mts --bundle-model`,
  );
}

/** Relative paths of required files that are missing under `assetsDir`. */
export function missingEmbedAssets(assetsDir: string): string[] {
  const missing: string[] = [];
  for (const file of REQUIRED_MODEL_FILES) {
    if (!existsSync(join(assetsDir, EMBED_MODEL_RELATIVE_DIR, file))) {
      missing.push(join(EMBED_MODEL_RELATIVE_DIR, file));
    }
  }
  for (const file of [EMBED_ORT_MJS, EMBED_ORT_WASM]) {
    if (!existsSync(join(assetsDir, EMBED_ORT_RELATIVE_DIR, file))) {
      missing.push(join(EMBED_ORT_RELATIVE_DIR, file));
    }
  }
  return missing;
}

/** Unit-length vector; a zero vector is returned unchanged (no NaN poisoning). */
function normalizeVector(vector: readonly number[]): number[] {
  let sum = 0;
  for (const value of vector) sum += value * value;
  if (!Number.isFinite(sum) || sum === 0) return [...vector];
  const inverse = 1 / Math.sqrt(sum);
  return vector.map((value) => value * inverse);
}

function asVector(row: unknown, dimensions: number, index: number): number[] {
  const candidate =
    row !== null && typeof row === "object" && "length" in row
      ? (row as ArrayLike<number>)
      : undefined;
  if (!candidate) {
    throw new Error(`embedding row ${index} is not an array`);
  }
  const vector = Array.from(candidate);
  if (vector.length !== dimensions) {
    throw new Error(
      `embedding came back with ${vector.length} dimensions, expected ${dimensions} ` +
        `(${GTE_SMALL.model}); the vector column is vector(${dimensions})`,
    );
  }
  return vector;
}

/**
 * The runtime `EmbeddingPort`: gte-small, 384 dimensions, mean-pooled and
 * normalised, batched, with an optional progress callback.
 *
 * The pipeline is loaded on first use and reused; a failed load rejects every
 * later call with the same error rather than retrying one text at a time. The
 * retriever turns that into `degraded: "unavailable"`.
 */
export function createLocalEmbedder(
  options: LocalEmbedderOptions = {},
): EmbeddingPort & { readonly model: string; readonly dimensions: number } {
  const model = options.modelId ?? GTE_SMALL.model;
  const dimensions = options.dimensions ?? GTE_SMALL.dimensions;
  const batchSize = options.batchSize ?? 16;
  const loadPipeline =
    options.loadPipeline ??
    (() =>
      loadGteSmallWasmPipeline({
        assetsDir: options.assetsDir,
        modelId: model,
        dimensions,
      }));

  let pipelinePromise: Promise<EmbeddingPipeline> | undefined;
  function getPipeline(): Promise<EmbeddingPipeline> {
    pipelinePromise ??= loadPipeline();
    return pipelinePromise;
  }

  return {
    model,
    dimensions,

    async embed(
      texts: readonly string[],
      onProgress?: ProgressReporter,
    ): Promise<readonly (readonly number[])[]> {
      if (texts.length === 0) return [];
      const pipeline = await getPipeline();
      const vectors: number[][] = [];

      for (let index = 0; index < texts.length; index += batchSize) {
        const batch = texts.slice(index, index + batchSize);
        const output = await pipeline(batch, {
          pooling: GTE_SMALL.pooling,
          normalize: GTE_SMALL.normalize,
        });
        const rows = output.tolist();
        if (rows.length !== batch.length) {
          throw new Error(
            `embedded ${rows.length} of ${batch.length} texts in batch`,
          );
        }
        rows.forEach((row, rowIndex) => {
          // Normalise here as well as asking the pipeline to: the port's contract
          // is unit vectors, and this keeps it true for any pipeline (including a
          // stub) rather than only for the one that honours the option.
          vectors.push(normalizeVector(asVector(row, dimensions, rowIndex)));
        });
        onProgress?.(Math.min(index + batchSize, texts.length), texts.length);
      }

      if (vectors.length !== texts.length) {
        throw new Error(`embedded ${vectors.length} of ${texts.length} texts`);
      }
      return vectors;
    },
  };
}

interface TransformersEnvironmentLike {
  allowLocalModels: boolean;
  allowRemoteModels: boolean;
  useBrowserCache: boolean;
  useFSCache: boolean;
  useWasmCache: boolean;
  localModelPath: string;
  backends: {
    onnx?: {
      wasm?: {
        numThreads?: number;
        proxy?: boolean;
        wasmPaths?: string | { readonly mjs?: string; readonly wasm?: string };
      };
    };
  };
}

interface TransformersModuleLike {
  readonly env: TransformersEnvironmentLike;
  readonly pipeline: (
    task: string,
    model: string,
    options?: Record<string, unknown>,
  ) => Promise<EmbeddingPipeline>;
}

/**
 * Load transformers.js with `onnxruntime-web` (WASM) and the bundled gte-small q8
 * model, offline.
 *
 * Exported for the release script, which must embed corpus chunks with the same
 * backend the app will use at query time. Throws a descriptive error rather than
 * downloading when the assets are absent — the desktop app must never fetch a
 * model at first run.
 */
export async function loadGteSmallWasmPipeline(
  options: {
    readonly assetsDir?: string;
    readonly modelId?: string;
    readonly dimensions?: number;
  } = {},
): Promise<EmbeddingPipeline> {
  const assetsDir = options.assetsDir ?? defaultEmbedAssetsDir();
  const modelDir = join(assetsDir, EMBED_MODEL_RELATIVE_DIR);
  const ortDir = join(assetsDir, EMBED_ORT_RELATIVE_DIR);

  const missing = missingEmbedAssets(assetsDir);
  if (missing.length > 0) {
    throw new Error(
      `local embedder assets are incomplete under ${assetsDir}: ${missing.join(", ")}. ` +
        "Run `npx tsx scripts/embed-corpus.mts --bundle-model` at release time.",
    );
  }

  // Must happen before transformers is imported: it reads this symbol once.
  const ortSymbol = Symbol.for("onnxruntime");
  const globals = globalThis as unknown as Record<symbol, unknown>;
  if (!(ortSymbol in globals)) {
    globals[ortSymbol] = await import("onnxruntime-web");
  }

  const transformers =
    (await import("@huggingface/transformers")) as unknown as TransformersModuleLike;
  const { env } = transformers;

  env.allowLocalModels = true;
  env.allowRemoteModels = false;
  env.useBrowserCache = false;
  env.useFSCache = false;
  env.useWasmCache = false;
  env.localModelPath = join(assetsDir, "model");

  const wasm = env.backends.onnx?.wasm;
  if (wasm) {
    wasm.numThreads = 1;
    wasm.proxy = false;
    // Local file URLs: ORT-web's default is a CDN URL, which Node's ESM loader
    // cannot import, and the artifacts ship with the app.
    wasm.wasmPaths = {
      mjs: pathToFileURL(join(ortDir, EMBED_ORT_MJS)).href,
      wasm: pathToFileURL(join(ortDir, EMBED_ORT_WASM)).href,
    };
  }

  const dimensions = options.dimensions ?? GTE_SMALL.dimensions;
  const extractor = await transformers.pipeline(
    "feature-extraction",
    options.modelId ?? GTE_SMALL.model,
    // `device: "auto"`, not `"wasm"`: see the header — the symbol override
    // leaves transformers' node device list empty and `"wasm"` throws.
    { dtype: "q8", device: "auto" },
  );

  if (dimensions !== GTE_SMALL.dimensions) {
    throw new Error(
      `gte-small is ${GTE_SMALL.dimensions}-dimensional; asked for ${dimensions}`,
    );
  }

  return extractor;
}

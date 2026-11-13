// Release-time corpus embeddings (ticket D8).
//
// The desktop app ships its evidence index: 703 chunk vectors and the q8
// gte-small model live under `desktop/embed-assets/`, and the runtime never
// downloads a model (ADR 0008 §4, docs/rfc/0019 §3.1). This script produces that
// directory from the committed corpus:
//
//   chunks.json                     chunk rows + 384-dim vectors
//   manifest.json                   model identity, counts, hashes, timestamp
//   model/Supabase/gte-small/       config + tokenizer + onnx/model_quantized.onnx
//   ort/ort-wasm-simd-threaded.*    the WASM artefacts the runtime needs
//
// Two properties are deliberate:
//
//   * **same backend as the runtime.** Vectors are produced by
//     `loadGteSmallWasmPipeline` — the very loader the app uses at query time.
//     Computing the corpus on onnxruntime-node and querying on WASM shifts
//     cosines by ~0.1–0.2% (measured), which is enough to reorder close hits.
//   * **idempotent.** The expensive step is embedding. The input is hashed
//     (chunk ids + index texts + settings) before embedding, and an existing
//     manifest with the same input hash and model file short-circuits the whole
//     run: same input, same bytes, no rewrite.
//
// Usage:
//   npx tsx scripts/embed-corpus.mts                       # full corpus
//   npx tsx scripts/embed-corpus.mts --limit 20            # smoke test
//   npx tsx scripts/embed-corpus.mts --stub --limit 20     # no model, tests/CI
//   npx tsx scripts/embed-corpus.mts --offline             # fail instead of fetch
//
// `--stub` is test-only: deterministic SHA-256-derived unit vectors, no model and
// no ORT. The manifest records `backend: "stub"` so a stub artifact can never be
// mistaken for a real one.

import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  readFile,
  rename,
  stat,
  writeFile,
} from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { indexText } from "../src/evidence/chunking";
import { loadCorpus } from "../src/evidence/corpus";
import { planChunks } from "../src/evidence/ingest";
import { GTE_SMALL, type EmbeddingPort } from "../src/evidence/embedding";
import {
  createLocalEmbedder,
  EMBED_MODEL_RELATIVE_DIR,
  EMBED_ORT_MJS,
  EMBED_ORT_RELATIVE_DIR,
  EMBED_ORT_WASM,
  loadGteSmallWasmPipeline,
  REQUIRED_MODEL_FILES,
} from "../src/local/embedder";

const GENERATOR = "nutribuddy/scripts/embed-corpus@1";
const DEFAULT_OUT_DIR = join("desktop", "embed-assets");
const HF_BASE = "https://huggingface.co/Supabase/gte-small/resolve/main";
/** Where npm placed the ORT web WASM build. */
const ORT_DIST = join(process.cwd(), "node_modules", "onnxruntime-web", "dist");

export const CHUNKS_FILE = "chunks.json";
export const MANIFEST_FILE = "manifest.json";

export interface EmbedCorpusOptions {
  /** Output directory; defaults to `desktop/embed-assets`. */
  readonly outDir?: string;
  /** Embed only the first N chunks (smoke test). */
  readonly limit?: number;
  /** Deterministic stub vectors instead of the model (tests/CI). */
  readonly stub?: boolean;
  /** Where the model files live or should be downloaded to. */
  readonly modelDir?: string;
  /** Fail instead of downloading missing model files. */
  readonly offline?: boolean;
  /** Batch size for the embedder. */
  readonly batchSize?: number;
  /** Progress reporter (defaults to a console line per batch). */
  readonly onProgress?: (done: number, total: number) => void;
}

export interface Manifest {
  readonly version: number;
  readonly generator: string;
  readonly model: string;
  readonly dimensions: number;
  readonly dtype: "q8";
  readonly pooling: "mean";
  readonly normalize: true;
  readonly backend: "onnxruntime-web-wasm" | "stub";
  readonly limit: number | null;
  readonly chunkCount: number;
  readonly corpus: {
    readonly documents: number;
    readonly sections: number;
    readonly chunks: number;
  };
  /** Hash of what went in (chunk ids + index texts + settings + model file). */
  readonly inputSha256: string;
  /** Hash of `chunks.json` as written. */
  readonly chunksSha256: string;
  readonly generatedAt: string;
  readonly assets: {
    readonly modelFile: {
      readonly path: string;
      readonly bytes: number;
      readonly sha256: string;
    } | null;
    readonly ortFiles: readonly {
      readonly name: string;
      readonly bytes: number;
      readonly sha256: string;
    }[];
  } | null;
}

export interface ChunkArtifact {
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

export interface BuildResult {
  readonly outDir: string;
  readonly chunkCount: number;
  readonly backend: "onnxruntime-web-wasm" | "stub";
  readonly skipped: boolean;
  readonly manifest: Manifest;
}

// ── corpus → chunk rows (the ingest rule, reused) ─────────────────────────

export interface CorpusChunk {
  readonly chunkId: string;
  readonly sectionId: string;
  readonly sourceId: string;
  readonly ordinal: number;
  readonly headingText: string;
  readonly text: string;
  readonly charCount: number;
  readonly contentHash: string;
  /** What the vector side embeds: section path + body (`indexText`). */
  readonly indexText: string;
}

/**
 * Chunk the committed corpus exactly as the cloud ingest does.
 *
 * `planChunks` is imported rather than re-derived so a chunk produced here and a
 * chunk produced by `scripts/ingest-sources.mts` cannot disagree, and the
 * bibliography exclusion is applied in the one place that owns it.
 */
export function collectCorpusChunks(limit?: number): {
  readonly chunks: readonly CorpusChunk[];
  readonly documents: number;
  readonly sections: number;
  readonly totalChunks: number;
} {
  const corpus = loadCorpus();
  const chunks: CorpusChunk[] = [];
  let sections = 0;

  for (const document of corpus.documents) {
    const plan = planChunks(document);
    sections += plan.sections;
    for (const row of plan.rows) {
      chunks.push({
        chunkId: row.id,
        sectionId: row.section_id,
        sourceId: row.source_id,
        ordinal: row.ordinal,
        headingText: row.heading_text,
        text: row.text,
        charCount: row.char_count,
        contentHash: row.content_hash,
        indexText: indexText(row.heading_text, row.text),
      });
    }
  }

  const totalChunks = chunks.length;
  return {
    chunks: limit === undefined ? chunks : chunks.slice(0, Math.max(0, limit)),
    documents: corpus.documents.length,
    sections,
    totalChunks,
  };
}

// ── deterministic stub embedder (tests/CI: no model, no network) ──────────

export function createStubEmbedder(
  dimensions: number = GTE_SMALL.dimensions,
): EmbeddingPort {
  return {
    async embed(texts) {
      return texts.map((text) => {
        const digest = createHash("sha256").update(text).digest();
        const raw = Array.from({ length: dimensions }, (_, index) => {
          const byte = digest[index % digest.length] as number;
          return (byte / 255) * 2 - 1 + (index % 7) * 0.001;
        });
        const norm = Math.sqrt(
          raw.reduce((sum, value) => sum + value * value, 0),
        );
        return raw.map((value) => value / norm);
      });
    },
  };
}

// ── model + ORT assets ───────────────────────────────────────────────────

function sha256(buffer: Buffer | string): string {
  return createHash("sha256").update(buffer).digest("hex");
}

async function fileBytes(path: string): Promise<number> {
  return (await stat(path)).size;
}

async function downloadTo(url: string, destination: string): Promise<void> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`download failed ${response.status} for ${url}`);
  }
  const body = Buffer.from(await response.arrayBuffer());
  if (body.length === 0)
    throw new Error(`download produced an empty file: ${url}`);
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(`${destination}.tmp`, body);
  await rename(`${destination}.tmp`, destination);
}

/** Make sure `modelDir` has config + tokenizer + q8 model; download when allowed. */
export async function ensureModelFiles(
  modelDir: string,
  options: { readonly offline?: boolean } = {},
): Promise<void> {
  for (const relative of REQUIRED_MODEL_FILES) {
    const destination = join(modelDir, relative);
    if (existsSync(destination) && (await fileBytes(destination)) > 0) continue;
    if (options.offline) {
      throw new Error(
        `missing model file ${relative} under ${modelDir}; rerun without --offline`,
      );
    }
    await downloadTo(`${HF_BASE}/${relative}`, destination);
  }
}

/** Copy the ORT WASM artefacts the runtime loader imports out of node_modules. */
export async function ensureOrtFiles(outDir: string): Promise<void> {
  const targetDir = join(outDir, EMBED_ORT_RELATIVE_DIR);
  for (const name of [EMBED_ORT_MJS, EMBED_ORT_WASM]) {
    const destination = join(targetDir, name);
    if (existsSync(destination) && (await fileBytes(destination)) > 0) continue;
    const source = join(ORT_DIST, name);
    if (!existsSync(source)) {
      throw new Error(
        `cannot find ${name} at ${source}; is onnxruntime-web installed?`,
      );
    }
    await mkdir(targetDir, { recursive: true });
    await copyFile(source, destination);
  }
}

async function bundleModel(modelDir: string, outDir: string): Promise<void> {
  const target = join(outDir, EMBED_MODEL_RELATIVE_DIR);
  if (resolve(modelDir) === resolve(target)) return;
  // Copy only the files the loader needs: the development cache may also hold
  // fp32/fp16 variants (233 MB) that the shipped app must not carry.
  for (const relative of REQUIRED_MODEL_FILES) {
    const destination = join(target, relative);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(modelDir, relative), destination);
  }
}

// ── the build ────────────────────────────────────────────────────────────

const round = (value: number): number => Number(value.toFixed(6));

function inputHash(input: {
  readonly chunks: readonly CorpusChunk[];
  readonly backend: "onnxruntime-web-wasm" | "stub";
  readonly modelSha256: string | null;
  readonly limit: number | undefined;
  readonly dimensions: number;
}): string {
  return sha256(
    JSON.stringify({
      backend: input.backend,
      model: GTE_SMALL.model,
      dimensions: input.dimensions,
      dtype: "q8",
      pooling: GTE_SMALL.pooling,
      normalize: GTE_SMALL.normalize,
      modelSha256: input.modelSha256,
      limit: input.limit ?? null,
      chunks: input.chunks.map((chunk) => [chunk.chunkId, chunk.indexText]),
    }),
  );
}

function readManifest(path: string): Manifest | null {
  try {
    if (!existsSync(path)) return null;
    return JSON.parse(readFileSync(path, "utf8")) as Manifest;
  } catch {
    return null;
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, serialized, "utf8");
  await rename(`${path}.tmp`, path);
}

export async function buildCorpusAssets(
  options: EmbedCorpusOptions = {},
): Promise<BuildResult> {
  const started = Date.now();
  const outDir = resolve(options.outDir ?? DEFAULT_OUT_DIR);
  const chunksPath = join(outDir, CHUNKS_FILE);
  const manifestPath = join(outDir, MANIFEST_FILE);

  const { chunks, documents, sections, totalChunks } = collectCorpusChunks(
    options.limit,
  );
  const backend: "onnxruntime-web-wasm" | "stub" = options.stub
    ? "stub"
    : "onnxruntime-web-wasm";
  const modelDir = resolve(
    options.modelDir ?? join(outDir, EMBED_MODEL_RELATIVE_DIR),
  );

  let modelSha256: string | null = null;
  if (!options.stub) {
    await ensureModelFiles(modelDir, { offline: options.offline });
    await ensureOrtFiles(outDir);
    await bundleModel(modelDir, outDir);
    const modelPath = join(modelDir, "onnx", "model_quantized.onnx");
    modelSha256 = sha256(await readFile(modelPath));
  }

  const desiredInputHash = inputHash({
    chunks,
    backend,
    modelSha256,
    limit: options.limit,
    dimensions: GTE_SMALL.dimensions,
  });

  // Idempotency: the expensive step has not happened yet, so a matching manifest
  // means there is nothing to do — not even a re-embed. Bytes are left untouched.
  const existing = readManifest(manifestPath);
  if (
    existing &&
    existing.inputSha256 === desiredInputHash &&
    existing.chunkCount === chunks.length &&
    existing.backend === backend &&
    existsSync(chunksPath)
  ) {
    return {
      outDir,
      chunkCount: chunks.length,
      backend,
      skipped: true,
      manifest: existing,
    };
  }

  const embedder: EmbeddingPort = options.stub
    ? createStubEmbedder()
    : createLocalEmbedder({
        assetsDir: outDir,
        batchSize: options.batchSize,
        loadPipeline: () => loadGteSmallWasmPipeline({ assetsDir: outDir }),
      });

  const vectors = await embedder.embed(
    chunks.map((chunk) => chunk.indexText),
    options.onProgress,
  );

  const artifacts: ChunkArtifact[] = chunks.map((chunk, index) => ({
    chunkId: chunk.chunkId,
    sectionId: chunk.sectionId,
    sourceId: chunk.sourceId,
    ordinal: chunk.ordinal,
    headingText: chunk.headingText,
    text: chunk.text,
    charCount: chunk.charCount,
    contentHash: chunk.contentHash,
    embedding: vectors[index].map(round),
  }));

  const chunksJson = `${JSON.stringify(artifacts, null, 2)}\n`;
  const ortFiles = options.stub
    ? []
    : await Promise.all(
        [EMBED_ORT_MJS, EMBED_ORT_WASM].map(async (name) => {
          const path = join(outDir, EMBED_ORT_RELATIVE_DIR, name);
          return {
            name,
            bytes: await fileBytes(path),
            sha256: sha256(await readFile(path)),
          };
        }),
      );

  const manifest: Manifest = {
    version: 1,
    generator: GENERATOR,
    model: GTE_SMALL.model,
    dimensions: GTE_SMALL.dimensions,
    dtype: "q8",
    pooling: GTE_SMALL.pooling,
    normalize: GTE_SMALL.normalize,
    backend,
    limit: options.limit ?? null,
    chunkCount: artifacts.length,
    corpus: { documents, sections, chunks: totalChunks },
    inputSha256: desiredInputHash,
    chunksSha256: sha256(chunksJson),
    generatedAt: new Date().toISOString(),
    assets:
      options.stub || modelSha256 === null
        ? null
        : {
            modelFile: {
              path: join(
                EMBED_MODEL_RELATIVE_DIR,
                "onnx",
                "model_quantized.onnx",
              ),
              bytes: await fileBytes(
                join(modelDir, "onnx", "model_quantized.onnx"),
              ),
              sha256: modelSha256,
            },
            ortFiles,
          },
  };

  await writeJsonAtomic(chunksPath, artifacts);
  await writeJsonAtomic(manifestPath, manifest);

  console.log(
    `[embed-corpus] ${artifacts.length}/${totalChunks} chunks, backend=${backend}, ` +
      `out=${outDir}, ${Date.now() - started}ms`,
  );

  return {
    outDir,
    chunkCount: artifacts.length,
    backend,
    skipped: false,
    manifest,
  };
}

// ── CLI ──────────────────────────────────────────────────────────────────

export interface CliOptions extends EmbedCorpusOptions {
  readonly help?: boolean;
}

const USAGE = `Usage: npx tsx scripts/embed-corpus.mts [options]

  --out <dir>          output directory (default ${DEFAULT_OUT_DIR})
  --limit <n>          embed only the first n chunks (smoke test)
  --stub               deterministic stub vectors; no model, no network (tests)
  --model-dir <dir>    where model files live / are downloaded to
  --offline            do not download missing model files
  --batch-size <n>     embedder batch size (default 16)
  --help               print this message
`;

export function parseEmbedCorpusArgs(argv: readonly string[]): CliOptions {
  const options: {
    outDir?: string;
    limit?: number;
    stub?: boolean;
    modelDir?: string;
    offline?: boolean;
    batchSize?: number;
    help?: boolean;
  } = {};

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const takeValue = (name: string): string => {
      const value = argv[index + 1];
      if (value === undefined) throw new Error(`${name} requires a value`);
      index += 1;
      return value;
    };

    switch (arg) {
      case "--out":
        options.outDir = takeValue("--out");
        break;
      case "--limit": {
        const raw = takeValue("--limit");
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 0) {
          throw new Error(`--limit must be a non-negative integer, got ${raw}`);
        }
        options.limit = parsed;
        break;
      }
      case "--stub":
        options.stub = true;
        break;
      case "--model-dir":
        options.modelDir = takeValue("--model-dir");
        break;
      case "--offline":
        options.offline = true;
        break;
      case "--batch-size": {
        const raw = takeValue("--batch-size");
        const parsed = Number(raw);
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error(
            `--batch-size must be a positive integer, got ${raw}`,
          );
        }
        options.batchSize = parsed;
        break;
      }
      case "--help":
      case "-h":
        options.help = true;
        break;
      default:
        throw new Error(`unknown option: ${arg}\n\n${USAGE}`);
    }
  }

  return options;
}

export async function main(
  argv: readonly string[] = process.argv.slice(2),
): Promise<void> {
  const options = parseEmbedCorpusArgs(argv);
  if (options.help) {
    console.log(USAGE);
    return;
  }

  let lastLine = "";
  const result = await buildCorpusAssets({
    ...options,
    onProgress: (done, total) => {
      const progress = `embedded ${done}/${total}`;
      if (progress !== lastLine) {
        lastLine = progress;
        console.log(`[embed-corpus] ${progress}`);
      }
    },
  });

  if (result.skipped) {
    console.log(
      `[embed-corpus] up to date (${result.chunkCount} chunks); nothing written`,
    );
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  await main();
}

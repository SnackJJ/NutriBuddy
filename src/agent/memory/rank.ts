import { GTE_SMALL, type EmbeddingPort } from "@/evidence/embedding";
import {
  LEXICAL_ONLY_SIMILARITY,
  MEMORY_DEDUP_SIMILARITY,
  MEMORY_KINDS,
  MEMORY_RECALL_LIMIT,
  MEMORY_RECALL_MIN_SIMILARITY,
  type MemoryCandidate,
  type MemoryHit,
  type MemoryKind,
  type MemoryRecord,
} from "./types";

export function normalizeMemoryText(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let left = 0;
  let right = 0;
  for (let i = 0; i < n; i += 1) {
    const av = a[i] ?? 0;
    const bv = b[i] ?? 0;
    dot += av * bv;
    left += av * av;
    right += bv * bv;
  }
  if (left === 0 || right === 0) return 0;
  return dot / Math.sqrt(left * right);
}

/** Stable 384-d unit vector. Tests use this; production uses gte-small. */
export function deterministicEmbedding(text: string): number[] {
  const dims = GTE_SMALL.dimensions;
  const vec = new Array<number>(dims).fill(0);
  const norm = normalizeMemoryText(text);
  for (let i = 0; i < norm.length; i += 1) {
    vec[(norm.charCodeAt(i) + i) % dims] += 1;
  }
  let hash = 2166136261;
  for (let i = 0; i < norm.length; i += 1) {
    hash ^= norm.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  vec[Math.abs(hash) % dims] += 3;
  const mag = Math.sqrt(vec.reduce((sum, value) => sum + value * value, 0)) || 1;
  return vec.map((value) => value / mag);
}

export function createDeterministicEmbedder(): EmbeddingPort {
  return {
    async embed(texts) {
      return texts.map((text) => deterministicEmbedding(text));
    },
  };
}

export function isMemoryKind(value: unknown): value is MemoryKind {
  return typeof value === "string" && (MEMORY_KINDS as readonly string[]).includes(value);
}

export function effectiveSimilarity(hit: {
  readonly similarity: number;
  readonly lexical: boolean;
}): number {
  if (hit.similarity >= MEMORY_RECALL_MIN_SIMILARITY) return hit.similarity;
  if (hit.lexical) return LEXICAL_ONLY_SIMILARITY;
  return hit.similarity;
}

/** Threshold, then at most MEMORY_RECALL_LIMIT, highest similarity first. */
export function selectRecalled(hits: readonly MemoryHit[]): MemoryHit[] {
  return hits
    .map((hit) => ({ ...hit, similarity: effectiveSimilarity(hit) }))
    .filter((hit) => hit.similarity >= MEMORY_RECALL_MIN_SIMILARITY)
    .sort((a, b) => b.similarity - a.similarity || a.id.localeCompare(b.id))
    .slice(0, MEMORY_RECALL_LIMIT);
}

export async function dedupeCandidates(
  candidates: readonly MemoryCandidate[],
  existing: readonly MemoryRecord[],
  embed: EmbeddingPort | undefined,
): Promise<MemoryCandidate[]> {
  const kept: MemoryCandidate[] = [];
  const seen = new Set(existing.map((row) => normalizeMemoryText(row.content)));
  for (const candidate of candidates) {
    const op = candidate.structured?.op ?? "add";
    if (op !== "add") {
      kept.push(candidate);
      continue;
    }
    const key = normalizeMemoryText(candidate.content);
    if (!key || seen.has(key)) continue;
    if (embed && existing.some((row) => row.embedding && row.embedding.length > 0)) {
      const [vector] = await embed.embed([candidate.content]);
      const close = existing.some(
        (row) =>
          row.embedding &&
          row.embedding.length > 0 &&
          cosineSimilarity(vector ?? [], row.embedding) >= MEMORY_DEDUP_SIMILARITY,
      );
      if (close) continue;
    }
    seen.add(key);
    kept.push(candidate);
  }
  return kept;
}

export function toVectorLiteral(values: readonly number[]): string {
  return `[${values.join(",")}]`;
}

export function parseVector(value: unknown): number[] | null {
  if (Array.isArray(value)) {
    return value.every((item) => typeof item === "number") ? (value as number[]) : null;
  }
  if (typeof value !== "string" || value.length < 2) return null;
  const inner = value.trim().replace(/^\[/, "").replace(/\]$/, "");
  if (!inner) return [];
  const parts = inner.split(",").map((part) => Number(part.trim()));
  return parts.every((part) => Number.isFinite(part)) ? parts : null;
}

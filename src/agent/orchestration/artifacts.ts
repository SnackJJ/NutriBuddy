import type { JsonValue } from "@/harness/toolOutcome";

export interface StoredArtifact {
  readonly artifactId: string;
  readonly agent: string;
  readonly summary: string;
  readonly payload: JsonValue;
}

export interface ArtifactStore {
  put(artifact: StoredArtifact): void;
  list(): readonly StoredArtifact[];
  clear(): void;
}

export function createArtifactStore(): ArtifactStore {
  const artifacts: StoredArtifact[] = [];
  return {
    put(artifact) {
      if (artifacts.some((item) => item.artifactId === artifact.artifactId)) return;
      artifacts.push(artifact);
    },
    list() {
      return artifacts;
    },
    clear() {
      artifacts.length = 0;
    },
  };
}

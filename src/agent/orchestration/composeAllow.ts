// Ids compose may cite. They come from subagent artifacts, not from the model.

import type { StoredArtifact } from "./artifacts";

export interface ComposeCitation {
  readonly sectionId: string;
  readonly sourceId: string;
  readonly docVersion: string;
}

export interface ComposeAllow {
  readonly foodIds: readonly string[];
  readonly citations: readonly ComposeCitation[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Food ids a meal artifact logged, and citation triples an evidence artifact returned. */
export function composeAllowList(artifacts: readonly StoredArtifact[]): ComposeAllow {
  const foodIds: string[] = [];
  const citations: ComposeCitation[] = [];
  const seenFood = new Set<string>();
  const seenSection = new Set<string>();
  for (const artifact of artifacts) {
    if (!isRecord(artifact.payload)) continue;
    const payload = artifact.payload;
    if (payload.kind === "meal_proposal" && Array.isArray(payload.proposals)) {
      for (const item of payload.proposals) {
        if (!isRecord(item) || typeof item.foodId !== "string" || item.foodId.length === 0) continue;
        if (seenFood.has(item.foodId)) continue;
        seenFood.add(item.foodId);
        foodIds.push(item.foodId);
      }
    }
    if (payload.kind === "evidence" && Array.isArray(payload.citations)) {
      for (const item of payload.citations) {
        if (!isRecord(item)) continue;
        if (typeof item.sectionId !== "string" || typeof item.sourceId !== "string") continue;
        if (typeof item.docVersion !== "string" || seenSection.has(item.sectionId)) continue;
        seenSection.add(item.sectionId);
        citations.push({
          sectionId: item.sectionId,
          sourceId: item.sourceId,
          docVersion: item.docVersion,
        });
      }
    }
  }
  return { foodIds, citations };
}

/** The allow-list compose and a rewrite both read. */
export function formatComposeAllow(allow: ComposeAllow): string {
  const foods = allow.foodIds.map((id) => `- ${id}`).join("\n") || "(none)";
  const citations =
    allow.citations
      .map((citation) => `- ${citation.sectionId} | ${citation.sourceId} | ${citation.docVersion}`)
      .join("\n") || "(none)";
  return (
    "Food ids logged this turn. A foodRef may use only one of these ids. Do not invent an id. Name any other food in prose and leave it out of foodRefs.\n" +
    `${foods}\n` +
    "Citations retrieved this turn. Copy one of these triples exactly, or omit citations.\n" +
    citations
  );
}

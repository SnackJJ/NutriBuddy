// Fields the chat page renders from a turn's artifacts and from pending memories.
// The page does not invent a second shape.

import type { WriteProposalData } from "@/harness/types";
import type { WireCitation } from "@/lib/citationUi";

export interface PlanCard {
  readonly label: string;
  readonly detail: string;
}

export interface PendingMemoryCard {
  readonly id: string;
  readonly kind: string;
  readonly content: string;
}

export interface ArtifactCards {
  readonly proposals: readonly WriteProposalData[];
  readonly citations: readonly WireCitation[];
  readonly plans: readonly PlanCard[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function projectArtifactCards(
  artifacts: readonly { readonly payload: unknown }[] | undefined,
  createdAt: string,
): ArtifactCards {
  const proposals: WriteProposalData[] = [];
  const citations: WireCitation[] = [];
  const plans: PlanCard[] = [];
  const seen = new Set<string>();
  for (const artifact of artifacts ?? []) {
    if (!isRecord(artifact.payload)) continue;
    const payload = artifact.payload;
    if (payload.kind === "meal_proposal" && Array.isArray(payload.proposals)) {
      for (const item of payload.proposals) {
        if (!isRecord(item)) continue;
        if (typeof item.proposalId !== "string" || typeof item.foodName !== "string") continue;
        if (typeof item.portionG !== "number") continue;
        proposals.push({
          proposalId: item.proposalId,
          foodName: item.foodName,
          portionG: item.portionG,
          mealType: typeof item.mealType === "string" ? item.mealType : "breakfast",
          nutritionSource: "catalog",
          createdAt,
        });
      }
    }
    if (payload.kind === "evidence" && Array.isArray(payload.citations)) {
      for (const citation of payload.citations) {
        if (!isRecord(citation)) continue;
        if (typeof citation.sectionId !== "string" || seen.has(citation.sectionId)) continue;
        if (typeof citation.sourceId !== "string" || typeof citation.docVersion !== "string") continue;
        seen.add(citation.sectionId);
        citations.push({
          sectionId: citation.sectionId,
          sourceId: citation.sourceId,
          docVersion: citation.docVersion,
          ...(typeof citation.quote === "string" ? { quote: citation.quote } : {}),
        });
      }
    }
    if (payload.kind === "plan" && Array.isArray(payload.items)) {
      for (const item of payload.items) {
        if (!isRecord(item)) continue;
        if (typeof item.label !== "string" || typeof item.detail !== "string") continue;
        plans.push({ label: item.label, detail: item.detail });
      }
    }
  }
  return { proposals, citations, plans };
}

/** The pending-memory row the chat list renders. Other statuses are not that list. */
export function pendingMemoryCard(value: unknown): PendingMemoryCard | null {
  if (!isRecord(value) || value.status !== "pending") return null;
  if (typeof value.id !== "string" || value.id.length === 0) return null;
  if (typeof value.kind !== "string" || value.kind.length === 0) return null;
  if (typeof value.content !== "string" || value.content.length === 0) return null;
  return { id: value.id, kind: value.kind, content: value.content };
}

import { describe, expect, it } from "vitest";
import { createInMemoryAgentMemoryStore } from "@/agent/memory/inMemoryStore";
import { pendingMemoryCard, projectArtifactCards } from "@/lib/artifactCards";
import { COMPOUND_QUERY } from "@/eval/orchestrationCases";
import { createOrchestrationAdapter, createOrchestrationFixture } from "@/eval/orchestrationRun";
import { consumeTurn, turn } from "@/harness/turn";
import { Tracer } from "@/harness/tracer";

describe("artifact cards", () => {
  it("projects a compound fake-model turn into proposal, citation, and plan cards", async () => {
    const adapter = createOrchestrationAdapter();
    const fixture = createOrchestrationFixture(adapter);
    const result = await consumeTurn(
      turn(
        { tag: "utterance", content: COMPOUND_QUERY },
        {
          adapter,
          tracer: new Tracer(),
          tools: fixture.tools,
          toolSchemas: fixture.schemas,
          tier: "pro",
          thinking: false,
          agent: "orchestrator",
          spanId: "ui-artifacts",
          ledger: fixture.ledger,
          artifacts: fixture.artifacts,
          delegateDeps: fixture.deps,
        },
      ),
    );
    const cards = projectArtifactCards(result.artifacts, "2026-11-13T00:00:00.000Z");
    expect(cards.proposals.length).toBeGreaterThan(0);
    for (const proposal of cards.proposals) {
      expect(proposal.proposalId.length).toBeGreaterThan(0);
      expect(proposal.foodName.length).toBeGreaterThan(0);
      expect(proposal.portionG).toBeGreaterThan(0);
      expect(proposal.mealType.length).toBeGreaterThan(0);
      expect(proposal.nutritionSource.length).toBeGreaterThan(0);
      expect(proposal.createdAt).toBe("2026-11-13T00:00:00.000Z");
    }
    expect(cards.citations.length).toBeGreaterThan(0);
    for (const citation of cards.citations) {
      expect(citation.sectionId.length).toBeGreaterThan(0);
      expect(citation.sourceId.length).toBeGreaterThan(0);
      expect(citation.docVersion.length).toBeGreaterThan(0);
    }
    expect(cards.plans.length).toBeGreaterThan(0);
    for (const plan of cards.plans) {
      expect(plan.label.length).toBeGreaterThan(0);
      expect(plan.detail.length).toBeGreaterThan(0);
    }

    const store = createInMemoryAgentMemoryStore({ userId: "user-1" });
    const [row] = await store.propose([{ kind: "preference", content: "早餐常吃燕麦" }]);
    expect(pendingMemoryCard(row)).toEqual({
      id: row?.id,
      kind: "preference",
      content: "早餐常吃燕麦",
    });
    expect(pendingMemoryCard({ ...row, status: "active" })).toBeNull();
  });
});

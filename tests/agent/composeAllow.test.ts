import { describe, expect, it } from "vitest";
import type { StoredArtifact } from "@/agent/orchestration/artifacts";
import { composeAllowList, formatComposeAllow } from "@/agent/orchestration/composeAllow";

function artifact(agent: string, payload: StoredArtifact["payload"]): StoredArtifact {
  return { artifactId: agent, agent, summary: agent, payload };
}

describe("compose allow list", () => {
  it("lists logged food ids and evidence citation triples", () => {
    const allow = composeAllowList([
      artifact("meal_logger", {
        kind: "meal_proposal",
        proposals: [
          { foodId: "food-egg-001", foodName: "egg" },
          { foodId: "food-egg-001" },
          { foodId: "food-oatmeal-001" },
          { foodName: "salmon" },
        ],
      }),
      artifact("evidence_researcher", {
        kind: "evidence",
        citations: [
          { sectionId: "ods-vitamin-d#intro", sourceId: "ods-vitamin-d", docVersion: "2024" },
          { sectionId: "ods-vitamin-d#intro", sourceId: "other", docVersion: "1" },
        ],
      }),
      artifact("planner", { kind: "plan", items: [{ label: "salmon" }] }),
    ]);
    expect(allow.foodIds).toEqual(["food-egg-001", "food-oatmeal-001"]);
    expect(allow.citations).toEqual([
      { sectionId: "ods-vitamin-d#intro", sourceId: "ods-vitamin-d", docVersion: "2024" },
    ]);
    const text = formatComposeAllow(allow);
    expect(text).toContain("food-egg-001");
    expect(text).toContain("ods-vitamin-d#intro | ods-vitamin-d | 2024");
    expect(text).toContain("Do not invent an id");
    expect(text).toContain("omit citations");
  });
});

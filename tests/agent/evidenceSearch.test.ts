import { describe, expect, it } from "vitest";
import { createArtifactStore } from "@/agent/orchestration/artifacts";
import { runAgent } from "@/agent/orchestration/delegates";
import { createFactLedger } from "@/agent/orchestration/ledger";
import type { ModelAdapter, ModelResponse } from "@/harness/types";

describe("evidence search", () => {
  it("rejects a second search after the first returned sections", async () => {
    let seen = "";
    const adapter: ModelAdapter = {
      async generate(request): Promise<ModelResponse> {
        seen = request.messages
          .filter((message) => message.role === "tool")
          .map((message) => message.content)
          .join("\n");
        const searches = request.messages.filter((message) => message.role === "tool").length;
        if (searches < 2) {
          return {
            content: "",
            stop: false,
            usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25 },
            toolCalls: [{ id: `s${searches}`, name: "search_evidence", args: { query: "vitamin D" } }],
          };
        }
        return { content: "", stop: true, usage: { promptTokens: 20, completionTokens: 5, totalTokens: 25 } };
      },
    };
    await runAgent("evidence_researcher", "维生素 D", {
      ctx: { adapter, ledger: createFactLedger(), artifacts: createArtifactStore(), parentSpanId: "parent" },
      searchEvidence: async () => [
        { sectionId: "ods-vitamin-d#intro", sourceId: "ods-vitamin-d", docVersion: "2024", text: "Vitamin D." },
      ],
    });
    expect(seen).toContain("Do not search again");
  });
});
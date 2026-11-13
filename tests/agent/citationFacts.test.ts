import { describe, expect, it } from "vitest";
import { createArtifactStore } from "@/agent/orchestration/artifacts";
import { groundClaimNumbers } from "@/agent/orchestration/citationFacts";
import { createDelegateHandlers } from "@/agent/orchestration/delegates";
import { createFactLedger } from "@/agent/orchestration/ledger";
import { checkNumericProvenance } from "@/harness/numericProvenanceGate";
import type { ModelAdapter, ModelResponse, ToolCall } from "@/harness/types";

const USAGE = { promptTokens: 20, completionTokens: 5, totalTokens: 25 };
const SECTION = {
  sectionId: "ods-vitamind",
  sourceId: "ods",
  docVersion: "2024",
  text: "Adults need 800 IU of vitamin D.",
};

function adapter(claim: string): ModelAdapter {
  let seq = 0;
  const call = (name: string, args: Record<string, unknown>): ToolCall => {
    seq += 1;
    return { id: `cite-${seq}`, name, args };
  };
  const reply = (partial: Partial<ModelResponse>): ModelResponse => ({
    usage: USAGE,
    content: "",
    stop: false,
    ...partial,
  });
  return {
    generate: async (request) => {
      const tools = request.messages
        .filter((message) => message.role === "tool")
        .map((message) => message.content)
        .join("\n");
      if (!tools.includes(SECTION.sectionId)) {
        return reply({ toolCalls: [call("search_evidence", { query: "vitamin D" })] });
      }
      return reply({
        toolCalls: [
          call("return_artifact", {
            summary: "维生素 D 见引用",
            claims: [{ text: claim, factIds: [] }],
            citations: [
              {
                sectionId: SECTION.sectionId,
                sourceId: SECTION.sourceId,
                docVersion: SECTION.docVersion,
              },
            ],
          }),
        ],
      });
    },
  };
}

async function research(claim: string) {
  const model = adapter(claim);
  const ledger = createFactLedger();
  const artifacts = createArtifactStore();
  const built = createDelegateHandlers({
    ctx: { adapter: model, ledger, artifacts, parentSpanId: "parent" },
    searchEvidence: async () => [SECTION],
    citationRegistry: {
      async entries(sectionIds) {
        return sectionIds.map((sectionId) => ({
          sectionId,
          sourceId: SECTION.sourceId,
          docVersion: SECTION.docVersion,
          status: "active" as const,
        }));
      },
    },
    evidenceSet: { sourceVersion: "test", sectionIds: [SECTION.sectionId] },
  });
  const handler = built.tools.get("delegate_evidence_research");
  if (!handler) throw new Error("missing evidence delegate");
  const outcome = await handler({ task: "为什么维生素 D 重要" });
  if (typeof outcome === "string") throw new Error(outcome);
  return { outcome, ledger };
}

describe("citation facts", () => {
  it("registers a number that the cited section states", async () => {
    const { outcome, ledger } = await research("补充 800 IU");
    expect(outcome.kind).toBe("ok");
    const fact = ledger.all().find((item) => item.source === "citation:ods-vitamind");
    expect(fact).toMatchObject({ value: 800, unit: "iu" });
    const check = checkNumericProvenance({
      output: { prose: "补充 800 IU", foodRefs: [], ruleRefs: [] },
      observations: [],
      facts: ledger.all(),
    });
    expect(check.passed).toBe(true);
  });

  it("ledgers a parenthetical unit and both ends of a range", () => {
    const ledger = createFactLedger();
    const claims = [
      { text: "补充 800 IU", factIds: [] as string[] },
      { text: "下限 600 IU", factIds: [] as string[] },
      { text: "高剂量 2400 IU", factIds: [] as string[] },
    ];
    const reason = groundClaimNumbers(
      claims,
      [{ sectionId: "ods" }, { sectionId: "range" }, { sectionId: "high" }],
      new Map([
        ["ods", "Adults are given 20 mcg (800 IU)."],
        ["range", "The intake is 600–800 IU."],
        ["high", "A trial used 2,400 to 4,800 IU."],
      ]),
      ledger,
      { agent: "evidence_researcher", spanId: "s" },
    );
    expect(reason).toBeNull();
    expect(ledger.all().map((fact) => [fact.value, fact.unit, fact.source])).toEqual([
      [800, "iu", "citation:ods"],
      [600, "iu", "citation:range"],
      [2400, "iu", "citation:high"],
    ]);
  });

  it("rejects a claim number the cited section does not state", async () => {
    const { outcome, ledger } = await research("补充 900 IU");
    expect(outcome.kind).toBe("ok");
    if (outcome.kind !== "ok" || typeof outcome.data !== "object" || outcome.data === null || Array.isArray(outcome.data)) {
      throw new Error("expected a data object");
    }
    expect(outcome.data).toMatchObject({ status: "failed" });
    expect(String((outcome.data as { reason?: unknown }).reason)).toContain("900");
    expect(ledger.all().some((fact) => fact.source.startsWith("citation:"))).toBe(false);
  });
});

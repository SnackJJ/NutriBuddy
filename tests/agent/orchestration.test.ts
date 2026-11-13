import { describe, expect, it } from "vitest";
import { consumeTurn, turn, type AnyTurnEvent } from "@/harness/turn";
import { Tracer } from "@/harness/tracer";
import {
  BUDGET_QUERY,
  COMPOUND_QUERY,
  FAIL_QUERY,
  SIMPLE_QUERY,
  createOrchestrationAdapter,
  createOrchestrationFixture,
  runOrchestrationEval,
} from "@/eval/orchestrationRun";

async function run(query: string) {
  const adapter = createOrchestrationAdapter();
  const spanId = "span-parent";
  const fixture = createOrchestrationFixture(adapter, spanId);
  const events: AnyTurnEvent[] = [];
  const result = await consumeTurn(
    turn(
      { tag: "utterance", content: query },
      {
        adapter,
        tracer: new Tracer(),
        tools: fixture.tools,
        toolSchemas: fixture.schemas,
        tier: "pro",
        agent: "orchestrator",
        spanId,
        ledger: fixture.ledger,
        artifacts: fixture.artifacts,
        delegateDeps: fixture.deps,
        evidenceSet: { sourceVersion: "test", sectionIds: ["ods-vitamind"] },
        citationRegistry: {
          async entries() {
            return [
              {
                sectionId: "ods-vitamind",
                sourceId: "ods-vitamind",
                docVersion: "2024",
                status: "active" as const,
              },
            ];
          },
        },
      },
    ),
    (event) => events.push(event),
  );
  return { result, events, portions: fixture.portions };
}

describe("multi-agent orchestration", () => {
  it("logs, cites, and plans a compound request in one turn", async () => {
    const { result, events, portions } = await run(COMPOUND_QUERY);
    const terminals = events.filter((event) => event.type === "turn_end");
    const delegates = events.flatMap((event) =>
      event.type === "step" && event.agentEvent.type === "act" && event.agentEvent.toolCall
        ? [event.agentEvent.toolCall.name]
        : [],
    );

    expect(terminals).toHaveLength(1);
    expect(delegates).toEqual([
      "delegate_meal_logging",
      "delegate_evidence_research",
      "delegate_planning",
      "submit_answer",
    ]);
    expect(portions).toEqual([180]);
    expect(result.proposal?.portionG).toBe(180);
    expect(result.proposal?.foodName).toBe("燕麦");
    expect(result.output?.citations?.map((citation) => citation.sectionId)).toEqual(["ods-vitamind"]);
    const kinds = result.artifacts?.map((artifact) =>
      artifact.payload && typeof artifact.payload === "object"
        ? (artifact.payload as { kind?: string }).kind
        : undefined,
    );
    expect(kinds?.slice().sort()).toEqual(["evidence", "meal_proposal", "plan"]);
    expect(result.reply).toContain("180 g");
    expect(result.reply).toContain("1372 kcal");
    expect(result.stopReason).toBe("write_proposal");

    const parent = events.find((event) => event.type === "model_call" && event.agent === "orchestrator");
    const children = events.filter((event) => event.type === "model_call" && event.agent !== "orchestrator");
    expect(parent && parent.type === "model_call" ? parent.model : undefined).toBe("pro");
    expect(children.length).toBeGreaterThan(0);
    expect(children.every((event) => event.type === "model_call" && event.model === "flash" && event.parentSpanId === spanParent(parent))).toBe(true);
    expect(events.every((event) => event.schema === "1.16.0")).toBe(true);
  });

  it("tells the user when an artifact never validates", async () => {
    const { result, events } = await run(FAIL_QUERY);
    expect(events.filter((event) => event.type === "turn_end")).toHaveLength(1);
    expect(result.reply).toMatch(/meal_logger failed/);
    expect(result.reply).toMatch(/no valid artifact/);
    expect(result.artifacts ?? []).toHaveLength(0);
  });

  it("tells the user when the token budget is spent", async () => {
    const { result } = await run(BUDGET_QUERY);
    expect(result.reply).toMatch(/meal_logger failed: token budget exceeded/);
  });

  it("answers a simple question without delegating", async () => {
    const { result, events } = await run(SIMPLE_QUERY);
    const names = events.flatMap((event) =>
      event.type === "step" && event.agentEvent.type === "act" && event.agentEvent.toolCall
        ? [event.agentEvent.toolCall.name]
        : [],
    );
    expect(names).toEqual(["submit_answer"]);
    expect(names.some((name) => name.startsWith("delegate_"))).toBe(false);
    expect(result.stopReason).toBe("end_turn");
    expect(result.reply).toContain("蛋白质");
  });

  it("scores the orchestration suite", async () => {
    const results = await runOrchestrationEval();
    const failed = results.filter((result) => !result.passed);
    expect(failed.map((result) => `${result.caseId}: ${result.violations.join("; ")}`)).toEqual([]);
    const compound = results.find((result) => result.caseId === "m1");
    expect(compound?.costByAgent?.orchestrator).toBeGreaterThan(0);
    expect(compound?.costByAgent?.meal_logger).toBeGreaterThan(0);
    expect(compound?.costByAgent?.orchestrator).toBeGreaterThan(compound?.costByAgent?.meal_logger ?? 0);
  });
});

function spanParent(event: AnyTurnEvent | undefined): string | undefined {
  return event && "spanId" in event ? event.spanId : undefined;
}

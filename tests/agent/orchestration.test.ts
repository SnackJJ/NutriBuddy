import { describe, expect, it } from "vitest";
import { consumeTurn, SCHEMA_VERSION, turn, type AnyTurnEvent } from "@/harness/turn";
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
  const inner = createOrchestrationAdapter();
  const prompts: string[] = [];
  const adapter = {
    generate: async (request: Parameters<typeof inner.generate>[0]) => {
      prompts.push(request.messages.map((message) => message.content).join("\n"));
      return inner.generate(request);
    },
  };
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
  return { result, events, portions: fixture.portions, prompts };
}

describe("multi-agent orchestration", () => {
  it("logs, cites, and plans a compound request in one turn", async () => {
    const { result, events, portions, prompts } = await run(COMPOUND_QUERY);
    const terminals = events.filter((event) => event.type === "turn_end");
    const delegates = events.flatMap((event) =>
      event.type === "step" &&
      event.agent === "orchestrator" &&
      event.agentEvent.type === "act" &&
      event.agentEvent.toolCall
        ? [event.agentEvent.toolCall.name]
        : [],
    );

    expect(terminals).toHaveLength(1);
    expect(events.filter((event) => event.type === "model_call" && event.agent === "orchestrator")).toHaveLength(2);
    expect(delegates).toEqual([
      "delegate_meal_logging",
      "delegate_evidence_research",
      "delegate_planning",
      "submit_answer",
    ]);
    const progress: { kind: "act" | "observe"; name: string }[] = [];
    for (const event of events) {
      if (event.type !== "step") continue;
      const agentEvent = event.agentEvent;
      if (agentEvent.type === "act" && agentEvent.toolCall?.name.startsWith("delegate_")) {
        progress.push({ kind: "act", name: agentEvent.toolCall.name });
      }
      if (agentEvent.type === "observe" && agentEvent.toolResult?.name.startsWith("delegate_")) {
        progress.push({ kind: "observe", name: agentEvent.toolResult.name });
      }
    }
    const mealAct = progress.findIndex((item) => item.kind === "act" && item.name === "delegate_meal_logging");
    const evidenceAct = progress.findIndex((item) => item.kind === "act" && item.name === "delegate_evidence_research");
    const firstObserve = progress.findIndex((item) => item.kind === "observe");
    const mealObserve = progress.findIndex((item) => item.kind === "observe" && item.name === "delegate_meal_logging");
    const planAct = progress.findIndex((item) => item.kind === "act" && item.name === "delegate_planning");
    expect(mealAct).toBeGreaterThanOrEqual(0);
    expect(evidenceAct).toBeGreaterThanOrEqual(0);
    expect(Math.max(mealAct, evidenceAct)).toBeLessThan(firstObserve);
    expect(planAct).toBeGreaterThan(mealObserve);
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
    const compose = prompts.find((prompt) => prompt.includes("Available facts:"));
    const submitAt = compose?.indexOf("Call submit_answer.") ?? -1;
    const factsAt = compose?.indexOf("Available facts:") ?? -1;
    expect(submitAt).toBeGreaterThanOrEqual(0);
    expect(factsAt).toBe(submitAt + "Call submit_answer. Write every quantity as {{fact:id}} from this list. Do not type the digits.\n".length);
    expect(compose).toMatch(/\[f\d+\] [\d.]+ kcal — /);
    expect(result.reply).toContain("180 g");
    expect(result.reply).toContain("1372 kcal");
    expect(result.stopReason).toBe("write_proposal");
    const mealActs = events.filter(
      (event) => event.type === "step" && event.agent === "meal_logger" && event.agentEvent.type === "act",
    );
    expect(mealActs.map((event) => (event.type === "step" ? event.agentEvent.toolCall?.name : ""))).toContain(
      "lookup_portion",
    );
    expect(
      mealActs.every(
        (event) => event.type === "step" && typeof event.spanId === "string" && event.parentSpanId === "span-parent",
      ),
    ).toBe(true);
    const mealObserves = events.filter(
      (event) =>
        event.type === "step" &&
        event.agent === "meal_logger" &&
        event.agentEvent.type === "observe" &&
        event.agentEvent.toolResult?.name === "lookup_portion",
    );
    expect(mealObserves.length).toBeGreaterThan(0);

    const parent = events.find((event) => event.type === "model_call" && event.agent === "orchestrator");
    const children = events.filter((event) => event.type === "model_call" && event.agent !== "orchestrator");
    expect(parent && parent.type === "model_call" ? parent.model : undefined).toBe("pro");
    expect(children.length).toBeGreaterThan(0);
    expect(children.every((event) => event.type === "model_call" && event.model === "flash" && event.parentSpanId === spanParent(parent))).toBe(true);
    expect(events.every((event) => event.schema === SCHEMA_VERSION)).toBe(true);
    const terminal = events.find((event) => event.type === "turn_end");
    const timings = terminal && terminal.type === "turn_end" ? terminal.timings : undefined;
    expect(timings).toBeDefined();
    expect(timings?.routeMs).toBeGreaterThanOrEqual(0);
    expect(timings?.executeMs).toBeGreaterThanOrEqual(0);
    expect(timings?.composeMs).toBeGreaterThanOrEqual(0);
    expect((timings?.wallClockMs ?? 0) >= (timings?.routeMs ?? 0) + (timings?.executeMs ?? 0) + (timings?.composeMs ?? 0)).toBe(true);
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
    expect(events.some((event) => event.type === "model_call" && event.agent !== "orchestrator")).toBe(false);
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

import { describe, expect, it } from "vitest";
import { BasicTracerProvider, InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-base";
import { exportGenAiTrace, recordGenAiSpans, type GenAiTraceEvent } from "@/agent/telemetry/otel";

const EVENTS: readonly GenAiTraceEvent[] = [
  {
    type: "model_call",
    agent: "orchestrator",
    spanId: "turn-1",
    model: "pro",
    usage: { promptTokens: 20, completionTokens: 5 },
    latencyMs: 40,
  },
  {
    type: "model_call",
    agent: "meal_logger",
    spanId: "meal-1",
    parentSpanId: "turn-1",
    model: "flash",
    usage: { promptTokens: 8, completionTokens: 3 },
    latencyMs: 15,
  },
];

describe("GenAI spans", () => {
  it("nests turn, subagent, and model call with gen_ai attributes", async () => {
    const exporter = new InMemorySpanExporter();
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    recordGenAiSpans(provider.getTracer("test"), EVENTS);
    await provider.forceFlush();

    const spans = exporter.getFinishedSpans();
    const turn = spans.find((span) => span.attributes["gen_ai.agent.name"] === "orchestrator");
    const meal = spans.find((span) => span.attributes["gen_ai.agent.name"] === "meal_logger");
    const models = spans.filter((span) => span.name === "chat");
    const mealModel = models.find((span) => span.attributes["gen_ai.request.model"] === "flash");
    const turnModel = models.find((span) => span.attributes["gen_ai.request.model"] === "pro");

    expect(turn?.name).toBe("invoke_agent");
    expect(turn?.attributes["gen_ai.operation.name"]).toBe("invoke_agent");
    expect(meal?.parentSpanContext?.spanId).toBe(turn?.spanContext().spanId);
    expect(mealModel?.parentSpanContext?.spanId).toBe(meal?.spanContext().spanId);
    expect(turnModel?.parentSpanContext?.spanId).toBe(turn?.spanContext().spanId);
    expect(mealModel?.attributes["gen_ai.operation.name"]).toBe("chat");
    expect(mealModel?.attributes["gen_ai.usage.input_tokens"]).toBe(8);
    expect(mealModel?.attributes["gen_ai.usage.output_tokens"]).toBe(3);
    expect(turnModel?.attributes["gen_ai.usage.input_tokens"]).toBe(20);
  });

  it("returns before loading the SDK when no endpoint is set", async () => {
    await expect(exportGenAiTrace(EVENTS, { env: {} })).resolves.toBeUndefined();
  });
});

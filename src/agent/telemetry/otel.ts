// GenAI spans for one turn (RFC 0020 M5).
//
// The hierarchy is turn → subagent → model call. Attributes follow the GenAI
// semantic conventions. Nothing in this module opens a socket unless
// `OTEL_EXPORTER_OTLP_ENDPOINT` is set: the SDK and the OTLP exporter are
// imported only on that path.

import { context, trace, type Span, type Tracer } from "@opentelemetry/api";

export interface GenAiTraceEvent {
  readonly type: string;
  readonly agent?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  readonly model?: string;
  readonly usage?: {
    readonly promptTokens?: number;
    readonly completionTokens?: number;
  };
  readonly latencyMs?: number;
}

export function genAiExportEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  return typeof endpoint === "string" && endpoint.trim().length > 0;
}

function childSpan(
  tracer: Tracer,
  parent: Span,
  name: string,
  attributes: Record<string, string | number>,
): Span {
  return tracer.startSpan(name, { attributes }, trace.setSpan(context.active(), parent));
}

/** Map a turn's events onto spans. The caller ends the provider. */
export function recordGenAiSpans(tracer: Tracer, events: readonly GenAiTraceEvent[]): void {
  const orchestrator = events.find((event) => event.agent === "orchestrator" && event.spanId);
  const turnId = orchestrator?.spanId ?? "turn";
  const turnSpan = tracer.startSpan("invoke_agent", {
    attributes: {
      "gen_ai.operation.name": "invoke_agent",
      "gen_ai.agent.name": "orchestrator",
    },
  });
  const agents = new Map<string, Span>([[turnId, turnSpan]]);

  for (const event of events) {
    if (!event.spanId || event.spanId === turnId || agents.has(event.spanId)) continue;
    const parent = agents.get(event.parentSpanId ?? turnId) ?? turnSpan;
    agents.set(
      event.spanId,
      childSpan(tracer, parent, "invoke_agent", {
        "gen_ai.operation.name": "invoke_agent",
        "gen_ai.agent.name": event.agent ?? "subagent",
      }),
    );
  }

  for (const event of events) {
    if (event.type !== "model_call") continue;
    const parent = agents.get(event.spanId ?? turnId) ?? turnSpan;
    const span = childSpan(tracer, parent, "chat", {
      "gen_ai.operation.name": "chat",
      "gen_ai.request.model": event.model ?? "",
      "gen_ai.usage.input_tokens": event.usage?.promptTokens ?? 0,
      "gen_ai.usage.output_tokens": event.usage?.completionTokens ?? 0,
    });
    span.end();
  }

  for (const span of agents.values()) span.end();
}

/**
 * Export when an endpoint is configured. Returns immediately otherwise, without
 * loading the SDK.
 */
export async function exportGenAiTrace(
  events: readonly GenAiTraceEvent[],
  options?: { readonly env?: Record<string, string | undefined>; readonly tracer?: Tracer },
): Promise<void> {
  if (options?.tracer) {
    recordGenAiSpans(options.tracer, events);
    return;
  }
  const env = options?.env ?? process.env;
  if (!genAiExportEnabled(env)) return;
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT!.trim().replace(/\/$/, "");
  const url = endpoint.endsWith("/v1/traces") ? endpoint : `${endpoint}/v1/traces`;
  const [{ BasicTracerProvider, SimpleSpanProcessor }, { OTLPTraceExporter }] = await Promise.all([
    import("@opentelemetry/sdk-trace-base"),
    import("@opentelemetry/exporter-trace-otlp-http"),
  ]);
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(new OTLPTraceExporter({ url }))],
  });
  recordGenAiSpans(provider.getTracer("nutribuddy"), events);
  await provider.shutdown();
}

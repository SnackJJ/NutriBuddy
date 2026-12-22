// pi-agent-core loop (ADR 0009 / RFC 0020 M1).
//
// Same RunTurnInput, same AgentEvent sequence, same TerminalResult as the retired run().
// The model call stays on ModelAdapter. streamFn is the only place a request is
// built, and it builds it by calling assembleContextV2. pi's transformContext
// rewrites pi's own transcript, which this loop does not send to the adapter.

import type { AgentTool, AgentEvent as PiEvent } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  AssistantMessageEventStream,
  JsonObject,
  Model,
  StopReason as PiStopReason,
  Usage,
} from "@earendil-works/pi-ai";

// Value imports stay dynamic. These packages export only an `import` condition,
// and the tsx CJS resolver used by eval scripts cannot load that map.
import { assembleContextV2 } from "../context/assemble";
import { delegateContextDigest } from "../context/toolDigest";
import { createSummaryCache } from "../context/summarizer";
import {
  assemblePinnedRegion,
  buildTemplatePromptSection,
  DEFAULT_SYSTEM_PROMPT,
  type PinnedRegion,
} from "../../harness/contextAssembler";
import { buildPreGateContext } from "../../harness/gate";
import {
  MAX_STEPS,
  MAX_TOOL_CALLS,
  STALE_STEPS_BEFORE_NUDGE,
  type RunTurnInput,
  type TurnResult,
} from "../../harness/loop";
import { dispatchTool } from "./toolDispatch";
import { computeCostUsd } from "../../harness/modelAdapter";
import { parseSubmitAnswerArgs, SUBMIT_ANSWER_TOOL } from "../../harness/submitAnswer";
import {
  deriveToolResult,
  INFRA_ERROR_PUBLIC_CAUSE,
  isToolOutcomePayloadSerializable,
  projectTypedOutput,
  type ToolOutcome,
} from "../../harness/toolOutcome";
import type {
  AgentEvent,
  ChatMessage,
  ModelCallUsageTracePayload,
  ToolCall,
  ToolCallDelta,
  ToolSchema,
  TypedOutput,
} from "../../harness/types";

type CreateAssistantStream = typeof import("@earendil-works/pi-ai").createAssistantMessageEventStream;

const QUERY_CATALOG_TOOL = "query_catalog";
const CODE_ACT_TOOL = "code_act";
const WRITE_TOOLS = new Set(["log_meal", "propose_routine", "propose_style_preference"]);
const WRITE_ONLY_KEYS = ["commit", "confirmed", "write_ledger", "meal_log_id", "status"] as const;
/** pi validates before execute. Legacy dispatch owns the error text, so the
 *  executable schema accepts any object and dispatchTool checks the real one. */
const PERMISSIVE_PARAMETERS = { type: "object", additionalProperties: true };
const CRASH_REPLY = "Something went wrong while running a tool. Please try again.";

const ZERO_USAGE: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** Placeholder catalog entry. streamFn never calls the provider this names. */
const HARNESS_MODEL: Model<"openai-completions"> = {
  id: "nutribuddy-harness",
  name: "NutriBuddy harness adapter",
  api: "openai-completions",
  provider: "deepseek",
  baseUrl: "http://harness.invalid",
  input: ["text"],
  reasoning: true,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 128_000,
  maxTokens: 8_192,
};

type BridgeItem =
  | { readonly kind: "thought"; readonly event: AgentEvent }
  | { readonly kind: "event"; readonly event: AgentEvent }
  | { readonly kind: "result"; readonly result: TurnResult }
  | { readonly kind: "error"; readonly error: Error };

class StepBridge {
  private queue: BridgeItem[] = [];
  private waiter: ((item: BridgeItem) => void) | null = null;
  private releaseThought: (() => void) | null = null;
  private settled = false;

  pushThought(event: AgentEvent): Promise<void> {
    this.enqueue({ kind: "thought", event });
    return new Promise((resolve) => {
      this.releaseThought = resolve;
    });
  }

  push(event: AgentEvent): void {
    this.enqueue({ kind: "event", event });
  }

  finish(result: TurnResult): void {
    if (this.settled) return;
    this.settled = true;
    this.release();
    this.enqueue({ kind: "result", result });
  }

  fail(error: Error): void {
    if (this.settled) return;
    this.settled = true;
    this.release();
    this.enqueue({ kind: "error", error });
  }

  release(): void {
    const release = this.releaseThought;
    this.releaseThought = null;
    release?.();
  }

  next(): Promise<BridgeItem> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }

  private enqueue(item: BridgeItem): void {
    if (this.waiter) {
      const waiter = this.waiter;
      this.waiter = null;
      waiter(item);
      return;
    }
    this.queue.push(item);
  }
}

function renderPrompt(messages: readonly ChatMessage[]): string {
  return messages.map((message) => `${message.role}: ${message.content}`).join("\n");
}

function toToolCallDelta(toolCall: ToolCall): ToolCallDelta {
  return {
    id: toolCall.id,
    type: "function",
    function: {
      name: toolCall.name,
      arguments: JSON.stringify(toolCall.args),
    },
  };
}

function asJsonObject(value: Readonly<Record<string, unknown>>): JsonObject {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}

function assistantToolMessage(content: string, toolCalls: readonly ToolCall[]): ChatMessage {
  return {
    role: "assistant",
    content: content || "",
    tool_calls: toolCalls.map((toolCall) => toToolCallDelta(toolCall)),
  };
}

function toolMessage(toolCall: ToolCall, result: string): ChatMessage {
  return { role: "tool", content: result, tool_call_id: toolCall.id };
}

function callSignature(toolCall: ToolCall): string {
  return `${toolCall.name}${JSON.stringify(toolCall.args)}`;
}

function describeFailure(outcome: ToolOutcome): string {
  switch (outcome.kind) {
    case "ok":
      return "";
    case "infra_error":
      return outcome.cause;
    default:
      return outcome.message;
  }
}

function repeatGuidance(name: string, previous: string, count: number): string {
  return (
    `Repeated call: "${name}" was already called with these exact arguments and failed ` +
    `(${previous}). This is repeat #${count}. Do not send it again: change the ` +
    "arguments so the call can succeed, or answer without it."
  );
}

function isNovelOutcome(outcome: ToolOutcome, seen: Set<string>): boolean {
  if (outcome.kind !== "ok") return false;
  const serialized = JSON.stringify(outcome.data);
  if (seen.has(serialized)) return false;
  seen.add(serialized);
  return true;
}

function observeFromOutcome(step: number, outcome: ToolOutcome): AgentEvent {
  return {
    type: "observe",
    step,
    toolOutcome: outcome,
    toolResult: deriveToolResult(outcome),
  };
}

function submitAnswerOutcome(output: TypedOutput | null): ToolOutcome {
  if (!output) return { kind: "ok", name: SUBMIT_ANSWER_TOOL, data: null };
  const data = projectTypedOutput(output);
  if (!isToolOutcomePayloadSerializable(data)) {
    return { kind: "infra_error", name: SUBMIT_ANSWER_TOOL, cause: INFRA_ERROR_PUBLIC_CAUSE };
  }
  return { kind: "ok", name: SUBMIT_ANSWER_TOOL, data };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? { ...value } : {};
}

function textOf(message: AssistantMessage): string {
  return message.content
    .filter((block): block is { type: "text"; text: string } => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function toolCallsOf(message: AssistantMessage): ToolCall[] {
  return message.content
    .filter((block) => block.type === "toolCall")
    .map((block) => ({
      id: block.id,
      name: block.name,
      args: asRecord(block.arguments),
    }));
}

function isToolOutcome(value: unknown): value is ToolOutcome {
  if (!isRecord(value) || typeof value.kind !== "string" || typeof value.name !== "string") {
    return false;
  }
  return (
    value.kind === "ok" ||
    value.kind === "typed_miss" ||
    value.kind === "typed_error" ||
    value.kind === "dispatch_error" ||
    value.kind === "infra_error"
  );
}

function harnessMessage(
  content: AssistantMessage["content"],
  stopReason: PiStopReason,
  errorMessage?: string,
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: HARNESS_MODEL.api,
    provider: HARNESS_MODEL.provider,
    model: HARNESS_MODEL.id,
    usage: ZERO_USAGE,
    stopReason,
    timestamp: Date.now(),
    ...(errorMessage ? { errorMessage } : {}),
  };
}

function doneStream(
  createStream: CreateAssistantStream,
  message: AssistantMessage,
  reason: "stop" | "length" | "toolUse",
): AssistantMessageEventStream {
  const stream = createStream();
  stream.push({
    type: "start",
    partial: { ...message, content: [], stopReason: "pending" },
  });
  stream.push({ type: "done", reason, message });
  return stream;
}

function errorStream(
  createStream: CreateAssistantStream,
  message: string,
  reason: "error" | "aborted",
): AssistantMessageEventStream {
  const stream = createStream();
  stream.push({
    type: "error",
    reason,
    error: harnessMessage([], reason, message),
  });
  return stream;
}

function prepareSubmitArgs(raw: unknown): Record<string, unknown> {
  const args = asRecord(raw);
  if (typeof args.prose !== "string") args.prose = "";
  if (!Array.isArray(args.foodRefs)) args.foodRefs = [];
  if (!Array.isArray(args.ruleRefs)) args.ruleRefs = [];
  return args;
}

/**
 * ReAct loop driven by a pi Agent. Events match run(): thought is yielded
 * before the adapter is called, then act/observe for each tool.
 */
export async function* runWithPi(
  input: RunTurnInput,
): AsyncGenerator<AgentEvent, TurnResult, undefined> {
  const {
    userInput,
    userId,
    adapter,
    tracer,
    eventLog,
    history = [],
    summarizer,
    summaryCache = createSummaryCache(),
    contextBudget,
    coreMemory,
    proceduralMemory,
    recalledMemory,
    todayState,
    memoryIds,
    proceduralMeta,
    systemPrompt = DEFAULT_SYSTEM_PROMPT,
    tier = "flash",
    thinking = true,
    maxSteps = MAX_STEPS,
    signal,
    terminateTool = SUBMIT_ANSWER_TOOL,
    agent: agentName,
    spanId,
    parentSpanId,
    toolExecution = "sequential",
    tools,
    toolSchemas,
    userContext,
    interactionStore,
    queryCatalog,
    clock,
    inputDirective,
    evidenceText,
    retrievedEvidence,
  } = input;

  const [{ Agent }, { createAssistantMessageEventStream }] = await Promise.all([
    import("@earendil-works/pi-agent-core"),
    import("@earendil-works/pi-ai"),
  ]);

  const nowMs = clock ? () => clock().getTime() : () => Date.now();
  const questionWithDirective = inputDirective ? `${userInput}\n\n${inputDirective}` : userInput;
  const modelUserInput = retrievedEvidence
    ? `${retrievedEvidence}\n\n${questionWithDirective}`
    : questionWithDirective;

  tracer.record({ step: 0, type: "user_input", payload: userInput });
  eventLog?.record({ type: "user_message", data: { content: userInput } });

  const hasTemplateAwareTool = tools?.has(QUERY_CATALOG_TOOL) || tools?.has(CODE_ACT_TOOL);
  const templateSection = hasTemplateAwareTool ? buildTemplatePromptSection(queryCatalog) : undefined;
  const gateCtx =
    userContext && interactionStore ? await buildPreGateContext(userContext, interactionStore) : null;
  const interactions = gateCtx?.interactions ?? [];

  const toolDefs =
    tools && tools.size > 0
      ? [...tools.keys()].map((name) => ({ name, description: `Callable tool: ${name}` }))
      : undefined;

  const pinned: PinnedRegion = {
    systemPrompt,
    userProfile: gateCtx?.pinnedRegion || undefined,
    sqlTemplates: templateSection,
    toolDefs,
    evidence: evidenceText,
  };
  const pinnedText = assemblePinnedRegion(pinned);

  // Raw transcript of this turn. The model never sees it directly.
  const transcript: ChatMessage[] = [];
  let notice: string | undefined;
  const failedCalls = new Map<string, string>();
  const repeats = new Map<string, number>();
  const seenObservations = new Set<string>();
  const preparedArgs = new Map<string, Record<string, unknown>>();
  const suppressedObserves = new Set<string>();

  let toolCallsMade = 0;
  let staleSteps = 0;
  let dispatchStopped: string | null = null;
  let step = 0;
  let reply = "";
  let lastContent = "";
  let stopForStep = true;
  let hadTools = false;
  let newFactsThisStep = false;
  let crashed = false;
  let submitted = false;
  let output: TypedOutput | undefined;
  let directOutput: TypedOutput | undefined;
  let stopReason: TurnResult["stopReason"] = "end_turn";

  if (signal?.aborted) {
    eventLog?.record({ type: "error", data: { reason: "aborted", step: 1 } });
    throw new Error("turn aborted before step 1");
  }

  const bridge = new StepBridge();

  const recordRealOutcome = (toolCall: ToolCall, outcome: ToolOutcome): void => {
    toolCallsMade += 1;
    if (outcome.kind !== "ok") {
      failedCalls.set(callSignature(toolCall), describeFailure(outcome));
    } else if (isNovelOutcome(outcome, seenObservations)) {
      newFactsThisStep = true;
    }
    if (outcome.kind === "infra_error") crashed = true;
    const rendered = deriveToolResult(outcome).result;
    transcript.push(toolMessage(toolCall, delegateContextDigest(toolCall.name, rendered)));
  };

  const agentTools: AgentTool[] = [];
  const names = new Set<string>(tools ? [...tools.keys()] : []);
  for (const schema of toolSchemas ?? []) names.add(schema.function.name);
  names.add(terminateTool);

  for (const name of names) {
    const schema = toolSchemas?.find((item) => item.function.name === name);
    const tool: AgentTool = {
      name,
      label: name,
      description: schema?.function.description ?? `Callable tool: ${name}`,
      parameters: PERMISSIVE_PARAMETERS,
      executionMode: "sequential",
      ...(name === SUBMIT_ANSWER_TOOL ? { prepareArguments: prepareSubmitArgs } : {}),
      execute: async (toolCallId, params) => {
        const args = preparedArgs.get(toolCallId) ?? asRecord(params);
        if (name === SUBMIT_ANSWER_TOOL && terminateTool === SUBMIT_ANSWER_TOOL) {
          return { content: [{ type: "text", text: "" }], details: { submitArgs: args } };
        }
        const outcome = await dispatchTool({ id: toolCallId, name, args }, tools, toolSchemas);
        return {
          content: [{ type: "text", text: deriveToolResult(outcome).result }],
          details: outcome,
        };
      },
    };
    agentTools.push(tool);
  }

  const agent = new Agent({
    initialState: {
      systemPrompt: pinnedText,
      model: HARNESS_MODEL,
      thinkingLevel: thinking ? "medium" : "off",
      tools: agentTools,
    },
    toolExecution,
    streamFn: async (_model, _context, options) => {
      step += 1;
      newFactsThisStep = false;
      hadTools = false;
      if (signal?.aborted || options?.signal?.aborted) {
        eventLog?.record({ type: "error", data: { reason: "aborted", step } });
        const error = new Error(`turn aborted before step ${step}`);
        bridge.fail(error);
        return errorStream(createAssistantMessageEventStream, error.message, "aborted");
      }

      let assembled;
      try {
        assembled = await assembleContextV2({
          pinned,
          history,
          transcript,
          userInput: modelUserInput,
          notice,
          coreMemory,
          proceduralMemory,
          recalledMemory,
          todayState,
          budget: contextBudget,
          summarizer,
          summaryCache,
          userId,
        });
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        bridge.fail(error);
        return errorStream(createAssistantMessageEventStream, error.message, "error");
      }
      const messages = assembled.messages;
      tracer.record({
        step,
        type: "context_assembled",
        payload: JSON.stringify({
          sections: assembled.sections,
          ...(memoryIds && memoryIds.length > 0 ? { memoryIds } : {}),
          ...(proceduralMeta ? { procedural: proceduralMeta } : {}),
        }),
      });
      tracer.record({ step, type: "model_prompt", payload: renderPrompt(messages) });
      eventLog?.record({
        type: "model_call",
        data: { step, model: tier, thinking, systemPrompt: pinnedText },
      });
      await bridge.pushThought({ type: "thought", step });

      if (signal?.aborted || options?.signal?.aborted) {
        eventLog?.record({ type: "error", data: { reason: "aborted", step } });
        const error = new Error(`turn aborted before step ${step}`);
        bridge.fail(error);
        return errorStream(createAssistantMessageEventStream, error.message, "aborted");
      }

      const callStart = nowMs();
      let response;
      try {
        response = await adapter.generate({
          model: tier,
          thinking,
          messages,
          tools: toolSchemas,
          ...(input.toolChoice ? { toolChoice: input.toolChoice } : {}),
        });
      } catch (err) {
        const error = err instanceof Error ? err : new Error(String(err));
        bridge.fail(error);
        return errorStream(createAssistantMessageEventStream, error.message, "error");
      }
      const latencyMs = nowMs() - callStart;
      tracer.record({ step, type: "model_return", payload: response.content });
      const usagePayload: ModelCallUsageTracePayload & {
        agent?: string;
        spanId?: string;
        parentSpanId?: string;
      } = {
        model: tier,
        thinking,
        latencyMs,
        usage: response.usage ?? null,
        costUsd: response.usage ? computeCostUsd(tier, response.usage) : null,
        ...(agentName ? { agent: agentName, spanId, parentSpanId } : {}),
      };
      tracer.record({ step, type: "model_call_usage", payload: JSON.stringify(usagePayload) });

      lastContent = response.content ?? "";
      directOutput = response.output;
      const requested = response.toolCalls ?? [];
      const submit = requested.find((toolCall) => toolCall.name === SUBMIT_ANSWER_TOOL);
      const toolCalls = submit ? [submit] : requested;
      stopForStep = response.stop === true && toolCalls.length === 0;
      hadTools = toolCalls.length > 0;
      if (!hadTools) reply = lastContent;

      if (hadTools && !submit) {
        transcript.push(assistantToolMessage(response.content, toolCalls));
      }

      const blocks: AssistantMessage["content"] = [];
      if (response.content) blocks.push({ type: "text", text: response.content });
      for (const toolCall of toolCalls) {
        blocks.push({
          type: "toolCall",
          id: toolCall.id,
          name: toolCall.name,
          arguments: asJsonObject(toolCall.args),
        });
      }
      const stop: PiStopReason = toolCalls.length > 0 ? "toolUse" : "stop";
      const reason = stop === "toolUse" ? "toolUse" : "stop";
      return doneStream(createAssistantMessageEventStream, harnessMessage(blocks, stop), reason);
    },
    beforeToolCall: async ({ toolCall, args }) => {
      const call: ToolCall = {
        id: toolCall.id,
        name: toolCall.name,
        args: asRecord(toolCall.arguments),
      };
      if (crashed) {
        suppressedObserves.add(toolCall.id);
        return { block: true, reason: CRASH_REPLY, terminate: true };
      }
      if (call.name !== SUBMIT_ANSWER_TOOL && !tools?.has(call.name)) {
        suppressedObserves.add(toolCall.id);
        const outcome: ToolOutcome = {
          kind: "dispatch_error",
          name: call.name,
          message: `tool "${call.name}" not found — no handler registered`,
        };
        transcript.push(toolMessage(call, deriveToolResult(outcome).result));
        failedCalls.set(callSignature(call), outcome.message);
        bridge.push(observeFromOutcome(step, outcome));
        return { block: true, reason: outcome.message };
      }
      if (dispatchStopped !== null && call.name !== terminateTool) {
        suppressedObserves.add(toolCall.id);
        transcript.push(toolMessage(call, `${dispatchStopped} Answer with ${terminateTool}.`));
        return { block: true, reason: `${dispatchStopped} Answer with ${terminateTool}.` };
      }
      const signature = callSignature(call);
      const previous = failedCalls.get(signature);
      if (previous !== undefined && call.name !== SUBMIT_ANSWER_TOOL) {
        suppressedObserves.add(toolCall.id);
        repeats.set(signature, (repeats.get(signature) ?? 0) + 1);
        const guidance = repeatGuidance(call.name, previous, repeats.get(signature) ?? 1);
        transcript.push(toolMessage(call, guidance));
        return { block: true, reason: guidance };
      }

      // Identity stays on the handler closure (issue #36). Rewriting model args
      // would hide a forged user_id instead of leaving the handler to ignore it.
      const nextArgs = asRecord(args);
      if (WRITE_TOOLS.has(call.name)) {
        for (const key of WRITE_ONLY_KEYS) delete nextArgs[key];
      }
      preparedArgs.set(toolCall.id, nextArgs);
      return undefined;
    },
    afterToolCall: async ({ toolCall, result }) => {
      const call: ToolCall = {
        id: toolCall.id,
        name: toolCall.name,
        args: preparedArgs.get(toolCall.id) ?? asRecord(toolCall.arguments),
      };
      const details = result.details;
      if (isRecord(details) && "submitArgs" in details) {
        const parsed = parseSubmitAnswerArgs(asRecord(details.submitArgs));
        const outcome = submitAnswerOutcome(parsed);
        submitted = true;
        output = parsed ?? undefined;
        reply = parsed?.prose && parsed.prose.length > 0 ? parsed.prose : lastContent;
        if (outcome.kind === "infra_error") crashed = true;
        return {
          content: [{ type: "text", text: deriveToolResult(outcome).result }],
          details: outcome,
          isError: outcome.kind !== "ok",
          terminate: true,
        };
      }
      if (!isToolOutcome(details)) {
        const outcome: ToolOutcome = {
          kind: "dispatch_error",
          name: call.name,
          message: `tool "${call.name}" not found — no handler registered`,
        };
        recordRealOutcome(call, outcome);
        return {
          content: [{ type: "text", text: deriveToolResult(outcome).result }],
          details: outcome,
          isError: true,
        };
      }
      recordRealOutcome(call, details);
      const artifactDone = call.name === "return_artifact" && details.kind === "ok";
      if (artifactDone) submitted = true;
      return {
        content: [{ type: "text", text: deriveToolResult(details).result }],
        details,
        isError: details.kind !== "ok",
        terminate: details.kind === "infra_error" || artifactDone,
      };
    },
    finishTurn: async ({ message }) => {
      if (message.stopReason === "aborted") {
        bridge.fail(new Error(`turn aborted before step ${step}`));
        return { action: "end" };
      }
      if (crashed) {
        stopReason = "crash";
        reply = CRASH_REPLY;
        return { action: "end" };
      }
      if (submitted) {
        stopReason = "end_turn";
        eventLog?.record({ type: "agent_response", data: { content: reply, step } });
        return { action: "end" };
      }
      if (hadTools && dispatchStopped === null) {
        staleSteps = newFactsThisStep ? 0 : staleSteps + 1;
        if (staleSteps >= STALE_STEPS_BEFORE_NUDGE) {
          dispatchStopped =
            "No new information came back from the last tool calls, so more calls cannot change the answer.";
        } else if (toolCallsMade >= MAX_TOOL_CALLS) {
          dispatchStopped = `This turn has already made ${toolCallsMade} tool calls without finishing.`;
        }
        if (dispatchStopped !== null) {
          notice = `${dispatchStopped} Use the observations you already have and call ${terminateTool} with your final answer now.`;
        }
      }
      if (hadTools) {
        if (step >= maxSteps) {
          stopReason = "max_steps";
          noteMaxSteps();
          return { action: "end" };
        }
        return undefined;
      }
      if (!stopForStep) {
        transcript.push({ role: "assistant", content: lastContent });
        if (step >= maxSteps) {
          stopReason = "max_steps";
          noteMaxSteps();
          return { action: "end" };
        }
        return { action: "continue" };
      }
      stopReason = "end_turn";
      reply = textOf(message) || lastContent;
      output = directOutput;
      eventLog?.record({ type: "agent_response", data: { content: reply, step } });
      return { action: "end" };
    },
  });

  function noteMaxSteps(): void {
    tracer.record({
      step: maxSteps,
      type: "max_steps_reached",
      payload: `已达 MAX_STEPS=${maxSteps}，强制停止。`,
    });
    eventLog?.record({
      type: "error",
      data: { reason: "max_steps_reached", maxSteps, step: maxSteps },
    });
  }

  const onAbort = () => agent.abort();
  signal?.addEventListener("abort", onAbort);

  agent.subscribe((event: PiEvent) => {
    if (event.type === "tool_execution_start") {
      if (crashed || suppressedObserves.has(event.toolCallId)) return;
      bridge.push({
        type: "act",
        step,
        toolCall: {
          id: event.toolCallId,
          name: event.toolName,
          args: asRecord(event.args),
        },
      });
      return;
    }
    if (event.type === "tool_execution_end") {
      if (suppressedObserves.has(event.toolCallId)) return;
      const outcome = isToolOutcome(event.result?.details)
        ? event.result.details
        : ({
            kind: "dispatch_error",
            name: event.toolName,
            message: `tool "${event.toolName}" not found — no handler registered`,
          } as const);
      bridge.push(observeFromOutcome(step, outcome));
      return;
    }
    if (event.type === "message_end" && event.message.role === "assistant") {
      const assistant = event.message;
      if (assistant.stopReason === "error" || assistant.stopReason === "aborted") return;
      if (toolCallsOf(assistant).length > 0) return;
      bridge.push({ type: "observe", step, content: textOf(assistant) });
      return;
    }
    if (event.type === "agent_end") {
      bridge.finish({
        reply,
        steps: step,
        stopReason,
        ...(output ? { output } : {}),
        interactions,
      });
    }
  });

  const pending = agent.prompt(modelUserInput).catch((err: unknown) => {
    const error = err instanceof Error ? err : new Error(String(err));
    bridge.fail(error);
  });

  try {
    while (true) {
      const item = await bridge.next();
      if (item.kind === "thought") {
        yield item.event;
        bridge.release();
        continue;
      }
      if (item.kind === "event") {
        yield item.event;
        continue;
      }
      if (item.kind === "error") throw item.error;
      return item.result;
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await pending;
  }
}

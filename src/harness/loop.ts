// Loop bounds and the turn input the pi runtime executes.
// The ReAct body that used to live here is in archive/legacy-loop/.

import type { ContextBudget } from "../agent/context/budget";
import type { Summarizer, SummaryCache } from "../agent/context/summarizer";
import type { TurnRetrieval } from "./turn";
import type {
  ChatMessage,
  ModelAdapter,
  ModelTier,
  TerminalResult,
  ToolHandler,
  ToolSchema,
} from "./types";
import type { Tracer } from "./tracer";
import type { EventLog } from "./eventLog";
import type { UserContext } from "./gate";
import type { InteractionStore } from "../lib/drugInteractions";
import type { QueryCatalog } from "../catalog/queryCatalog";

/** 默认最大步数（issue #10 上调以留出 gate 重试余量）。 */
export const MAX_STEPS = 8;

/**
 * Ceilings that stop a turn which is not making progress (issue #126).
 *
 * The live baselines produced the case for these: a model that already had the
 * observation it needed kept calling `query_catalog` with slightly different
 * arguments until MAX_STEPS was spent — 20 to 24 calls, tens of seconds, and an
 * empty reply. An identical-call guard cannot see it, because the
 * arguments differ; the signal that is missing is *novelty*.
 *
 * So two counters, both about information rather than repetition:
 *   * a step whose calls return nothing the turn has not already seen is a
 *     stale step; `STALE_STEPS_BEFORE_NUDGE` consecutive ones mean the model is
 *     not learning anything more;
 *   * `MAX_TOOL_CALLS` bounds the pathological case where every step does return
 *     something new but the turn still never converges.
 *
 * When either trips, tool dispatch stops for the rest of the turn and the model
 * is told why and what to do instead. A refusal to execute is the honest form:
 * continuing to spend money on calls that cannot change the answer is not a
 * service to the caller.
 */
export const STALE_STEPS_BEFORE_NUDGE = 2;
export const MAX_TOOL_CALLS = 16;

export interface RunTurnInput {
  readonly userInput: string;
  /**
   * Authenticated user identity bound by the caller.
   * It is kept outside model-visible input; scoped tools must use this
   * caller-bound value instead of accepting identity from model args.
   */
  readonly userId?: string;
  readonly adapter: ModelAdapter;
  readonly tracer: Tracer;
  readonly eventLog?: EventLog;
  readonly history?: readonly ChatMessage[];
  readonly systemPrompt?: string;
  readonly tier?: ModelTier;
  readonly thinking?: boolean;
  readonly maxSteps?: number;
  readonly signal?: AbortSignal;
  /** 工具调度表：工具名 → 处理器。未注册的工具调用记录 act 事件后静默跳过。 */
  readonly tools?: ReadonlyMap<string, ToolHandler>;
  /** Native function-calling tool schemas sent to the model API (issue #41). */
  readonly toolSchemas?: readonly ToolSchema[];
  /** Forces a tool when the provider honors `tool_choice`. */
  readonly toolChoice?: import("./types").ToolChoice;
  /** Pre/post-gate：用户安全上下文（过敏 + 用药）。缺省时不启用 gate。 */
  readonly userContext?: UserContext;
  /** Pre/post-gate：药物-营养素相互作用数据源。userContext 存在时需传入。 */
  readonly interactionStore?: InteractionStore;
  /** Typed query catalog：reviewed template signatures for prompt injection. */
  readonly queryCatalog?: QueryCatalog;
  /** Injected clock port（ADD §Testing Seam）；latency 从这里读，缺省为系统时钟。 */
  readonly clock?: () => Date;
  /**
   * Input-gate directive injected on utterance conflict hits (issue #53 /
   * ADD §Gates)：refuse-and-cite for prescriptive asks, advise for
   * descriptive mentions. Rides the dynamic region alongside the user
   * input — the pinned region stays byte-stable.
   */
  readonly inputDirective?: string;
  /** Pinned evidence text for this turn (RFC 0011 §3.7); see `evidenceSet`. */
  readonly evidenceText?: string;
  /**
   * Retrieved evidence for this turn (RFC 0013 §5), already rendered.
   *
   * The pinned region carries what is always true; this carries what this
   * question made relevant, so it cannot live there — the pinned region is
   * byte-stable by design and a per-question block would invalidate the cached
   * prefix on every turn. It rides the current user message, ahead of the
   * question, which is the same dynamic-region route `inputDirective` takes and
   * needs no mid-conversation `system` message that a provider might reject.
   */
  readonly retrievedEvidence?: string;
  /** Retrieval provenance for this turn (RFC 0013 §5); see {@link TurnRetrieval}. */
  readonly retrievalProvenance?: TurnRetrieval;
  /**
   * Conversation summary port (RFC 0020 M2). Absent means history is not
   * compressed, so a turn that does not wire one behaves as it did before.
   */
  readonly summarizer?: Summarizer;
  /** Cache of summaries keyed by the covered turn-id range. */
  readonly summaryCache?: SummaryCache;
  readonly contextBudget?: ContextBudget;
  /** M3 fills these. Empty sections add no messages and do not touch the prefix. */
  readonly coreMemory?: string;
  readonly proceduralMemory?: string;
  readonly recalledMemory?: string;
  readonly todayState?: string;
  /**
   * Ids of memories placed in the recalled section (RFC 0020 M3).
   * Stamped on `context_assembled` so a report can attribute them.
   */
  readonly memoryIds?: readonly string[];
  /**
   * Matched population style policy + triggered routines for this turn.
   * Recorded in `turn_start` and `context_assembled` trace events.
   */
  readonly proceduralMeta?: import("../agent/procedural/types").TurnProceduralMeta;
  /** Tool that ends this agent. The orchestrator uses submit_answer. */
  readonly terminateTool?: string;
  /** Hierarchical trace (RFC 0020 M4). Absent on turns that do not delegate. */
  readonly agent?: string;
  readonly spanId?: string;
  readonly parentSpanId?: string;
  /** pi tool batching. Sequential keeps one batch ordered. */
  readonly toolExecution?: "parallel" | "sequential";
}

export type TurnResult = TerminalResult;

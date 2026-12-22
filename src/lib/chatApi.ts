// Chat API helpers (issue #39 / PRD v2 §5.1).
//
// Pure functions shared between the chat API route and tests:
// request parsing, port construction, and event serialisation.
// The route handler is thin — just wires parsed inputs into the Turn Seam.

import type { ChatMessage } from "../harness/types";
import type { ContextBudget } from "../agent/context/budget";
import type { Summarizer, SummaryCache } from "../agent/context/summarizer";
import type { TurnEvidenceSet, TurnInput, TurnPorts, TurnRetrieval } from "../harness/turn";
import type { CitationRegistry } from "../harness/citationGate";
import type { Tracer } from "../harness/tracer";
import type { ModelAdapter } from "../harness/types";
import type { EventLog } from "../harness/eventLog";
import type { Catalog } from "../catalog/catalog";
import type { QueryCatalog } from "../catalog/queryCatalog";
import {
  createTurnAssembly,
  type CreateTurnAssemblyInput,
  type TurnAssemblyResult,
} from "../harness/turnAssembly";

// ─── Request body types ───────────────────────────────────────────────

export interface UtteranceChatBody {
  readonly tag?: "utterance";
  readonly message: string;
  readonly history?: readonly ChatMessage[];
}

export interface ProposalConfirmChatBody {
  readonly tag: "proposal_confirm";
  readonly proposalId: string;
  readonly confirmed: boolean;
  readonly feedback?: string;
  readonly kind?: "meal" | "memory" | "procedural";
  readonly portionG?: number;
  readonly portionAlias?: string;
}

export interface CandidateLogChatBody {
  readonly tag: "candidate_log";
  readonly foodId: string;
  readonly foodName: string;
  readonly portionG: number;
  readonly mealType: string;
}

export type ChatRequestBody =
  | UtteranceChatBody
  | ProposalConfirmChatBody
  | CandidateLogChatBody;

// ─── Body parsing ─────────────────────────────────────────────────────

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseProposalConfirmBody(body: Record<string, unknown>): TurnInput {
  const proposalId = body.proposalId;
  const confirmed = body.confirmed;
  const feedback = body.feedback;

  if (typeof proposalId !== "string" || proposalId.length === 0) {
    throw new Error(
      "proposalId is required and must be a string for proposal_confirm turns",
    );
  }

  if (typeof confirmed !== "boolean") {
    throw new Error(
      "confirmed is required and must be a boolean for proposal_confirm turns",
    );
  }

  if (feedback !== undefined && typeof feedback !== "string") {
    throw new Error(
      "feedback must be a string when provided for proposal_confirm turns",
    );
  }

  const kind = body.kind;
  if (kind !== undefined && kind !== "meal" && kind !== "memory" && kind !== "procedural") {
    throw new Error("kind must be meal, memory, or procedural for proposal_confirm turns");
  }

  const portionG = body.portionG;
  if (
    portionG !== undefined &&
    (typeof portionG !== "number" || !Number.isFinite(portionG) || portionG <= 0)
  ) {
    throw new Error("portionG must be a positive number when provided");
  }

  const portionAlias = body.portionAlias;
  if (portionAlias !== undefined && typeof portionAlias !== "string") {
    throw new Error("portionAlias must be a string when provided");
  }

  return {
    tag: "proposal_confirm",
    proposalId,
    confirmed,
    feedback,
    ...(kind ? { kind } : {}),
    ...(typeof portionG === "number" ? { portionG } : {}),
    ...(typeof portionAlias === "string" ? { portionAlias } : {}),
  };
}

function parseUtteranceBody(body: Record<string, unknown>): TurnInput {
  const message = body.message;

  if (typeof message !== "string" || message.trim().length === 0) {
    throw new Error(
      "message is required and must be non-empty for utterance turns",
    );
  }

  return { tag: "utterance", content: message.trim() };
}

const VALID_MEAL_TYPES = new Set(["breakfast", "lunch", "dinner", "snack"]);

function parseCandidateLogBody(body: Record<string, unknown>): TurnInput {
  const foodId = body.foodId;
  const foodName = body.foodName;
  const portionG = body.portionG;
  const mealType = body.mealType;

  if (typeof foodId !== "string" || foodId.length === 0) {
    throw new Error("foodId is required for candidate_log turns");
  }
  if (typeof foodName !== "string" || foodName.trim().length === 0) {
    throw new Error("foodName is required for candidate_log turns");
  }
  if (typeof portionG !== "number" || !Number.isFinite(portionG) || portionG <= 0) {
    throw new Error("portionG must be a positive number for candidate_log turns");
  }
  if (typeof mealType !== "string" || !VALID_MEAL_TYPES.has(mealType)) {
    throw new Error(
      `mealType must be one of ${[...VALID_MEAL_TYPES].join(", ")}`,
    );
  }

  return {
    tag: "candidate_log",
    foodId,
    foodName: foodName.trim(),
    portionG,
    mealType,
  };
}

export function parseChatBody(body: unknown): TurnInput {
  if (!isRecord(body)) {
    throw new Error("request body must be a JSON object");
  }

  const tag = body.tag;

  if (tag === "proposal_confirm") {
    return parseProposalConfirmBody(body);
  }

  if (tag === "candidate_log") {
    return parseCandidateLogBody(body);
  }

  if (tag !== undefined && tag !== "utterance") {
    throw new Error(
      `Unknown turn tag: "${String(tag)}". Expected "utterance", "proposal_confirm", or "candidate_log".`,
    );
  }

  return parseUtteranceBody(body);
}

// ─── Port construction ───────────────────────────────────────────────

export interface BuildChatTurnPortsInput {
  readonly adapter: ModelAdapter;
  readonly tracer: Tracer;
  readonly sessionUserId?: string;
  readonly history?: readonly ChatMessage[];
  readonly eventLog?: EventLog;
  /** Food catalog for the input-gate conflict scan (issue #53). */
  readonly catalog?: Catalog;
  /** Query template catalog for pinned-region template signatures (issue #55). */
  readonly queryCatalog?: QueryCatalog;
  /** Catalog snapshot version stamped on turn_start events (issue #55). */
  readonly catalogVersion?: string;
  /** Pinned evidence text for the model (RFC 0011 §3.7). */
  readonly evidenceText?: string;
  /** Sections this turn may cite (RFC 0011 §3.4). */
  readonly evidenceSet?: TurnEvidenceSet;
  /** Registry the citation gate checks against (RFC 0011 §3.5). */
  readonly citationRegistry?: CitationRegistry;
  /** Retrieved evidence block for the model (RFC 0013 §5). */
  readonly retrievedEvidence?: string;
  /** What retrieval contributed, for the trace (RFC 0013 §5). */
  readonly retrievalProvenance?: TurnRetrieval;
  /** Default flash summarizer. Absent: history is not compressed. */
  readonly summarizer?: Summarizer;
  readonly summaryCache?: SummaryCache;
  readonly contextBudget?: ContextBudget;
  readonly coreMemory?: string;
  readonly proceduralMemory?: string;
  readonly recalledMemory?: string;
  readonly memoryIds?: readonly string[];
  readonly proceduralMeta?: import("../agent/procedural/types").TurnProceduralMeta;
}

/**
 * Build TurnPorts from chat API parameters via createTurnAssembly (Phase 6).
 * Throws on incomplete assembly so the route can map to HTTP errors.
 *
 * The sessionUserId comes from the request header (not the body)
 * and is bound as both userId and sessionUserId on the ports.
 */
export function buildChatTurnPorts(input: BuildChatTurnPortsInput): TurnPorts {
  const result = assembleChatTurnPorts(input);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.ports;
}

/** Fail-closed assembly without throw — preferred for new call sites. */
export function assembleChatTurnPorts(
  input: BuildChatTurnPortsInput &
    Partial<
      Pick<
        CreateTurnAssemblyInput,
        | "kind"
        | "proposalStore"
        | "mealLogStore"
        | "tools"
        | "toolSchemas"
        | "userContext"
        | "interactionStore"
        | "trace"
        | "crashReply"
        | "requireTools"
        | "layeredMemory"
        | "proceduralStore"
        | "tier"
        | "agent"
        | "spanId"
        | "parentSpanId"
        | "ledger"
        | "artifacts"
        | "delegateDeps"
        | "thinking"
      >
    >,
): TurnAssemblyResult {
  return createTurnAssembly({
    kind: input.kind ?? "utterance",
    adapter: input.adapter,
    tracer: input.tracer,
    eventLog: input.eventLog,
    sessionUserId: input.sessionUserId,
    userId: input.sessionUserId,
    history: input.history,
    catalog: input.catalog,
    queryCatalog: input.queryCatalog,
    catalogVersion: input.catalogVersion,
    proposalStore: input.proposalStore,
    mealLogStore: input.mealLogStore,
    tools: input.tools,
    toolSchemas: input.toolSchemas,
    userContext: input.userContext,
    interactionStore: input.interactionStore,
    trace: input.trace,
    // The evidence ports. This list is the seam between the chat route and
    // `turn()`: a field that is accepted in the input type but not forwarded here
    // is a port nothing observes, and the failure is silent in the worst way —
    // the answer still streams, with no evidence and every citation stripped by
    // the fail-closed gate, so it looks like a product that simply cites nothing.
    // The V1.0 evidence trio was dropped here from the day it landed; V1.1's pair
    // joined it, and `tests/chat.seam.test.ts` now asserts all five survive.
    evidenceText: input.evidenceText,
    evidenceSet: input.evidenceSet,
    citationRegistry: input.citationRegistry,
    retrievedEvidence: input.retrievedEvidence,
    retrievalProvenance: input.retrievalProvenance,
    summarizer: input.summarizer,
    summaryCache: input.summaryCache,
    contextBudget: input.contextBudget,
    coreMemory: input.coreMemory,
    proceduralMemory: input.proceduralMemory,
    recalledMemory: input.recalledMemory,
    memoryIds: input.memoryIds,
    proceduralMeta: input.proceduralMeta,
    layeredMemory: input.layeredMemory,
    proceduralStore: input.proceduralStore,
    tier: input.tier,
    thinking: input.thinking,
    agent: input.agent,
    spanId: input.spanId,
    parentSpanId: input.parentSpanId,
    ledger: input.ledger,
    artifacts: input.artifacts,
    delegateDeps: input.delegateDeps,
    crashReply: input.crashReply,
    requireTools: input.requireTools,
  });
}

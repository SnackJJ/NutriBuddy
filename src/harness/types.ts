import type { ProceduralProposalData } from "../agent/procedural/types";
export type { ProceduralProposalData };

// 八模块共享的窄类型。本切片只用到 Loop / ContextAssembler / ModelAdapter / Tracer
// 所需的最小子集；工具 / 检索 / 记忆 / Verifier 的类型留到各自切片再加。

export type ChatRole = "system" | "user" | "assistant" | "tool";

/** OpenAI-compatible tool_call delta embedded in an assistant message. */
export interface ToolCallDelta {
  readonly id: string;
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly arguments: string; // JSON string
  };
}

export interface ChatMessage {
  readonly role: ChatRole;
  readonly content: string;
  /** Tool calls emitted by the assistant (OpenAI native format). */
  readonly tool_calls?: readonly ToolCallDelta[];
  /** Tool call ID for role: "tool" messages — matches the id in the assistant's tool_calls. */
  readonly tool_call_id?: string;
  /**
   * Id of the turn this message belongs to. The context engine groups history
   * by it when it compresses old turns. Absent messages are grouped by position.
   */
  readonly turnId?: string;
}

/** OpenAI function-calling tool schema sent to the model API. */
export interface ToolSchema {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: Record<string, unknown>;
  };
}

/** 模型档位旋钮：能力/成本（见 CONTEXT.md「Model tier」）。 */
export type ModelTier = "flash" | "pro";

/**
 * ModelAdapter 对外暴露的两个旋钮（CONTEXT.md）：
 * - `model`：档位 flash/pro
 * - `thinking`：思考模式开关，与档位正交
 * 本切片固定单模型、不路由，调用方一般只传 flash。
 */
export interface ModelKnobs {
  readonly model: ModelTier;
  readonly thinking: boolean;
}

/** OpenAI `tool_choice`. A named function forces that tool. */
export type ToolChoice =
  | "none"
  | "auto"
  | "required"
  | { readonly type: "function"; readonly function: { readonly name: string } };

export interface ModelRequest extends ModelKnobs {
  readonly messages: readonly ChatMessage[];
  /** Native function-calling tool schemas (OpenAI format). */
  readonly tools?: readonly ToolSchema[];
  /** Sent only when set. Providers that ignore it still see `tools`. */
  readonly toolChoice?: ToolChoice;
}

export interface ToolCall {
  /** Unique tool call id for matching role:"tool" responses. */
  readonly id: string;
  readonly name: string;
  readonly args: Readonly<Record<string, unknown>>;
}

export interface ToolResult {
  readonly name: string;
  readonly result: string;
  /** true when the tool dispatch was invalid (unknown tool or schema mismatch). */
  readonly dispatchError?: boolean;
}

/** Token usage reported by the model provider (issue #51). */
export interface ModelUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  /** Cache hit tokens — prompt content that hit the provider's KV-cache. */
  readonly cacheHitTokens?: number;
  /** Cache miss tokens — prompt content that missed the provider's KV-cache. */
  readonly cacheMissTokens?: number;
  /**
   * Reasoning tokens the provider counted inside `completionTokens`.
   * Absent when the provider did not report a split.
   */
  readonly reasoningTokens?: number;
}

/** Trace payload recorded after each provider model call. */
export interface ModelCallUsageTracePayload {
  readonly model: ModelTier;
  readonly thinking: boolean;
  readonly latencyMs: number;
  readonly usage: ModelUsage | null;
  /** Call cost in USD computed from usage and the tier pricing table (issue #58). */
  readonly costUsd: number | null;
}

export interface ModelResponse {
  readonly content: string;
  /**
   * 是否就此交卷。true = 模型已给出最终答案；false = 模型还在中间推理
   * （发出了工具调用，或需要额外步骤）。为工具切片预留。
   */
  readonly stop: boolean;
  /** 模型发出的工具调用列表；M1 adapter 暂不产出，由 loop 的测试 stub 驱动。 */
  readonly toolCalls?: readonly ToolCall[];
  /** Structured final answer data for gateable, auditable responses. */
  readonly output?: TypedOutput;
  /**
   * Raw finish_reason from the model API.
   * "stop" = model finished normally; "tool_calls" = model wants to call tools;
   * "length" = token limit reached.
   */
  readonly finishReason?: string;
  /** Token usage from the provider response (issue #51). */
  readonly usage?: ModelUsage;
}

export interface ModelAdapter {
  generate(req: ModelRequest): Promise<ModelResponse>;
}

/** ReAct 循环中每一步的可观测事件。 */
export type AgentEventType = "thought" | "act" | "observe";

export interface AgentEvent {
  readonly type: AgentEventType;
  readonly step: number;
  /** thought / observe 的文本内容。 */
  readonly content?: string;
  /** act 的工具调用。 */
  readonly toolCall?: ToolCall;
  /**
   * Structured tool outcome (RFC 0002). Prefer this over toolResult for kind/gate.
   * Optional only while older producers exist; turn/loop emit it for gated observes.
   */
  readonly toolOutcome?: import("./toolOutcome").ToolOutcome;
  /**
   * Deprecated compatibility string form (RFC 0002 §2.6) — derived from toolOutcome
   * via renderToolOutcome for chat UI / role:tool messages.
   */
  readonly toolResult?: ToolResult;
}

/** ReAct 循环终止原因。 */
export const STOP_REASONS = [
  "end_turn",
  "max_steps",
  "aborted",
  "gate_blocked",
  "write_proposal",
  "crash",
] as const;

export type StopReason = (typeof STOP_REASONS)[number];

/**
 * Write-proposal payload carried in the terminal event when the turn ends
 * with stopReason "write_proposal" (issue #36 / PRD v2 §3.4 / ADD §Tools).
 *
 * Contains the resolved food entities and nutrition computed server-side,
 * representing the immutable proposal bytes the user must confirm.
 */
export interface WriteProposalData {
  readonly proposalId: string;
  readonly foodId?: string;
  readonly foodName: string;
  readonly canonicalName?: string;
  readonly portionG: number;
  readonly mealType: string;
  readonly kcal?: number;
  readonly proteinG?: number;
  readonly fatG?: number;
  readonly carbsG?: number;
  readonly nutritionSource: string;
  readonly matchType?: string;
  readonly allergenTags?: readonly string[];
  /** When "unreviewed", tags are not authoritative (confirm card must warn). */
  readonly allergenCoverage?: "reviewed" | "unreviewed";
  readonly createdAt: string;
}

/**
 * Structured commit lineage when a proposal was committed this turn
 * (RFC 0001 K3 / issue #76). Present only on successful confirm.
 */
export interface CommitLineage {
  readonly proposalId: string;
  readonly mealLogId: number;
}

/** Async generator 的最终返回。 */
export interface TerminalResult {
  readonly reply: string;
  readonly steps: number;
  readonly stopReason: StopReason;
  /** Structured final answer data, when the model returned it. */
  readonly output?: TypedOutput;
  /**
   * Write-proposal payload carried when stopReason is "write_proposal".
   * Contains the resolved entities and confirmation payload (issue #36).
   */
  readonly proposal?: WriteProposalData;
  /**
   * Structured commit lineage after a successful confirm short-circuit
   * (issue #76). Omitted on decline / not_committable / error.
   */
  readonly commit?: CommitLineage;
  /**
   * Pre-gate drug-nutrient interactions computed during the loop.
   * Carried so the turn-layer consolidated output gate can run the
   * lexical backstop without re-querying (issue #47).
   */
  readonly interactions?: readonly import("../lib/drugInteractions").DrugNutrientInteraction[];
  /**
   * Proposal-relevant safety notices projected at the turn seam
   * (RFC 0004 §6.4). Present on write_proposal terminals so every surface
   * renders the same typed notices without re-deriving relevance in the UI.
   */
  readonly safetyNotices?: readonly import("../lib/proposalSafety").ProposalSafetyNotice[];
  /**
   * Resolver miss projection when log_meal returned typed_miss (RFC 0004 §6.1).
   * Carries clickable candidates so the UI never parses toolResult prose.
   */
  readonly resolverMiss?: import("../lib/resolverMiss").ResolverMissProjection;
  /**
   * Subagent artifacts for this turn (RFC 0020 M4): a meal proposal, citations,
   * or a plan. The turn attaches every artifact the turn stored.
   */
  readonly artifacts?: readonly import("../agent/orchestration/artifacts").StoredArtifact[];
  /**
   * Procedural memory write-proposal payload carried when stopReason is
   * "write_proposal" for a routine or style preference update.
   */
  readonly proceduralProposal?: ProceduralProposalData;
}

/**
 * 工具处理器：接收 args。
 * RFC 0002 Slice C: production handlers return HandlerOutcome;
 * string remains allowed for legacy eval/test stubs (dispatch bridges via
 * normalizeLegacyToolResult).
 */
export type ToolHandler = (
  args: Readonly<Record<string, unknown>>,
) => Promise<string | import("./toolOutcome").HandlerOutcome>;

// ── Typed final output contract (ADD §Loop / §Output gate) ──

/** A catalog-validated food reference included in a recommendation. */
export interface FoodRef {
  readonly foodId: string;
  readonly foodName: string;
  readonly matchType: "exact" | "alias" | "fuzzy";
  /** FDA big-9 allergen tags; undefined means tags not yet reviewed (loggable, not recommendable). */
  readonly allergens?: readonly string[];
}

/** An advisory rule reference citing the matched safety rule. */
export interface RuleRef {
  readonly ruleId: string;
  readonly summary: string;
}

/**
 * A pointer into the evidence corpus (RFC 0011 §3.3).
 *
 * It carries the document version the model saw on purpose: an answer that cites
 * a section is making a claim about a specific revision of a specific document,
 * and the citation gate checks exactly that (registry membership, active status,
 * version match, and membership in this turn's evidence set). Nothing here
 * supplies a number, an entity or a write — ADR 0004 keeps the evidence layer out
 * of all three.
 */
export interface CitationRef {
  /** `<source_id>#<section slug>`; the citable unit. */
  readonly sectionId: string;
  /**
   * The document the section belongs to, e.g. `ods-vitamind` — its stable
   * identity, *without* the version.
   *
   * Kept separate from {@link docVersion} because the two are different facts,
   * and because a field that repeats the version inside the id is a field a model
   * will get half right: the first live turn cited `ods-vitamin-k` for a document
   * whose registry id was `ods-vitamin-k@2024`, and every citation was stripped
   * for a formatting reason rather than a substantive one.
   */
  readonly sourceId: string;
  /** Version the model was shown; a mismatch is a stripped citation, not a crash. */
  readonly docVersion: string;
  /** Optional short quotation, capped at {@link CITATION_QUOTE_MAX_CHARS}. */
  readonly quote?: string;
}

/**
 * Upper bound on a quoted span (RFC 0011 §8.3).
 *
 * A citation is a pointer with a receipt, not a copy of the document: past a
 * couple of sentences the "quote" is a reproduction, which is both a size problem
 * and the wrong claim about what a citation is for.
 */
export const CITATION_QUOTE_MAX_CHARS = 240;

/**
 * Final answer contract: prose plus structured references that gates can
 * verify without parsing free text.
 */
export interface TypedOutput {
  readonly prose: string;
  readonly foodRefs: readonly FoodRef[];
  readonly ruleRefs: readonly RuleRef[];
  /**
   * Evidence citations (RFC 0011 §3.3). Optional and additive: an answer that
   * makes no claim about why it is right needs none, and a missing field must
   * never be read as "cited nothing on purpose" by a gate that cannot tell the
   * difference.
   */
  readonly citations?: readonly CitationRef[];
}

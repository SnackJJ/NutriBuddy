// The only assembly entry for text the model is shown (RFC 0020 M2).
//
// Order: stable prefix, core memory, recalled memory, today state, prior
// conversation, this turn's user input, this turn's transcript, then a stall
// notice. The stable prefix is `assemblePinnedRegion` unchanged. Empty optional
// sections add no messages, so a turn with no memory and no overflow matches
// `assembleContext`.

import { assemblePinnedRegion, type PinnedRegion } from "../../harness/contextAssembler";
import type { ChatMessage } from "../../harness/types";
import {
  DEFAULT_CONTEXT_BUDGET,
  type ContextBudget,
  type ContextSectionReport,
} from "./budget";
import {
  createSummaryCache,
  summaryCacheKey,
  type ContextTurn,
  type Summarizer,
  type SummaryCache,
} from "./summarizer";
import { shortenStaleToolMessage } from "./toolDigest";
import { estimateTokens, truncateToTokenBudget, type TokenEstimator } from "./tokens";

export interface AssembleContextV2Input {
  readonly pinned: PinnedRegion;
  readonly history?: readonly ChatMessage[];
  readonly transcript?: readonly ChatMessage[];
  readonly userInput: string;
  /** Loop notice (stall). Placed after this turn's transcript. */
  readonly notice?: string;
  readonly coreMemory?: string;
  readonly proceduralMemory?: string;
  readonly recalledMemory?: string;
  readonly todayState?: string;
  readonly budget?: ContextBudget;
  readonly estimate?: TokenEstimator;
  /** Absent: history is not compressed, even when it exceeds the budget. */
  readonly summarizer?: Summarizer;
  readonly summaryCache?: SummaryCache;
  readonly userId?: string;
}

export interface AssembledContext {
  readonly messages: readonly ChatMessage[];
  readonly stablePrefix: string;
  readonly sections: readonly ContextSectionReport[];
}

function count(messages: readonly ChatMessage[], estimate: TokenEstimator): number {
  let total = 0;
  for (const message of messages) {
    total += estimate(message.content);
    // Tool-call arguments are provider output and the next prompt, but they
    // are not in `content`. Counting them is what makes a long brief visible.
    for (const call of message.tool_calls ?? []) total += estimate(call.function.arguments);
  }
  return total;
}

function groupTurns(messages: readonly ChatMessage[]): ContextTurn[] {
  const turns: { id: string; messages: ChatMessage[] }[] = [];
  for (const message of messages) {
    const shortened = shortenStaleToolMessage(message);
    if (turns.length === 0 || message.role === "user") {
      turns.push({
        id: message.turnId ?? `turn:${turns.length}`,
        messages: [shortened],
      });
    } else {
      turns[turns.length - 1].messages.push(shortened);
    }
  }
  return turns;
}

function labeled(label: string, text: string | undefined, budget: number, estimate: TokenEstimator): ChatMessage | undefined {
  if (!text) return undefined;
  const clipped = truncateToTokenBudget(`[${label}]\n${text}`, budget, estimate);
  if (clipped.length === 0) return undefined;
  return { role: "system", content: clipped };
}

async function loadSummary(
  covered: readonly ContextTurn[],
  summarizer: Summarizer,
  cache: SummaryCache,
  userId: string | undefined,
): Promise<string> {
  const key = summaryCacheKey(userId, covered);
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const summary = await summarizer.summarize({
    turns: covered,
    range: { startTurnId: covered[0].id, endTurnId: covered[covered.length - 1].id },
  });
  cache.set(key, summary);
  return summary;
}

async function fitHistory(
  history: readonly ChatMessage[],
  budget: number,
  estimate: TokenEstimator,
  summarizer: Summarizer | undefined,
  cache: SummaryCache,
  userId: string | undefined,
): Promise<ChatMessage[]> {
  const priorTurns = groupTurns(history);
  const priorMessages = priorTurns.flatMap((turn) => turn.messages);
  if (!summarizer || count(priorMessages, estimate) <= budget) {
    return priorMessages;
  }

  let drop = 0;
  while (
    drop < priorTurns.length &&
    count(priorTurns.slice(drop).flatMap((turn) => turn.messages), estimate) > budget
  ) {
    drop += 1;
  }
  const covered = priorTurns.slice(0, drop);
  const kept = priorTurns.slice(drop).flatMap((turn) => turn.messages);
  if (covered.length === 0) return kept;

  const summary = await loadSummary(covered, summarizer, cache, userId);
  const room = Math.max(0, budget - count(kept, estimate));
  const text = truncateToTokenBudget(`[CONVERSATION SUMMARY]\n${summary}`, room, estimate);
  const head: ChatMessage[] = text.length > 0 ? [{ role: "user", content: text }] : [];
  return [...head, ...kept];
}

/** Assemble one model request. This is the only function that may build it. */
export async function assembleContextV2(input: AssembleContextV2Input): Promise<AssembledContext> {
  const budget = input.budget ?? DEFAULT_CONTEXT_BUDGET;
  const estimate = input.estimate ?? estimateTokens;
  const cache = input.summaryCache ?? createSummaryCache();
  const stablePrefix = assemblePinnedRegion(input.pinned);
  const proceduralBudget = budget.proceduralMemory ?? DEFAULT_CONTEXT_BUDGET.proceduralMemory ?? 1024;
  const core = labeled("CORE MEMORY", input.coreMemory, budget.coreMemory, estimate);
  const procedural = labeled(
    "PROCEDURAL MEMORY",
    input.proceduralMemory,
    proceduralBudget,
    estimate,
  );
  const recalled = labeled("RECALLED MEMORY", input.recalledMemory, budget.recalledMemory, estimate);
  const today = labeled("TODAY STATE", input.todayState, budget.todayState, estimate);
  const historyMessages = await fitHistory(
    input.history ?? [],
    budget.conversation,
    estimate,
    input.summarizer,
    cache,
    input.userId,
  );
  const transcript = input.transcript ?? [];
  const turnTokens = estimate(input.userInput);
  const messages: ChatMessage[] = [
    { role: "system", content: stablePrefix },
    ...(core ? [core] : []),
    ...(procedural ? [procedural] : []),
    ...(recalled ? [recalled] : []),
    ...(today ? [today] : []),
    ...historyMessages,
    { role: "user", content: input.userInput },
    ...transcript,
    ...(input.notice ? [{ role: "system" as const, content: input.notice }] : []),
  ];
  const section = (
    name: ContextSectionReport["name"],
    tokens: number,
    limit: number,
  ): ContextSectionReport =>
    tokens > limit ? { name, tokens, budget: limit, overBudget: true } : { name, tokens, budget: limit };
  const sections: ContextSectionReport[] = [
    section("stablePrefix", estimate(stablePrefix), budget.stablePrefix),
    section("coreMemory", core ? estimate(core.content) : 0, budget.coreMemory),
    section("proceduralMemory", procedural ? estimate(procedural.content) : 0, proceduralBudget),
    section("recalledMemory", recalled ? estimate(recalled.content) : 0, budget.recalledMemory),
    section("todayState", today ? estimate(today.content) : 0, budget.todayState),
    section("conversation", count(historyMessages, estimate), budget.conversation),
    section("turnInput", turnTokens, budget.turnInput),
    section("transcript", count(transcript, estimate), budget.transcript),
  ];
  return { messages, stablePrefix, sections };
}

// The only assembly entry for text the model is shown (RFC 0020 M2).
//
// Order: stable prefix, core memory, recalled memory, today state, conversation,
// turn input. The stable prefix is `assemblePinnedRegion` unchanged. Empty
// optional sections add no messages, so a turn with no memory and no overflow
// matches `assembleContext`.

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
  /** Loop notice (stall). Placed after the transcript and before the question. */
  readonly notice?: string;
  readonly coreMemory?: string;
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
  for (const message of messages) total += estimate(message.content);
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

async function fitConversation(
  history: readonly ChatMessage[],
  transcript: readonly ChatMessage[],
  notice: string | undefined,
  budget: number,
  estimate: TokenEstimator,
  summarizer: Summarizer | undefined,
  cache: SummaryCache,
  userId: string | undefined,
): Promise<ChatMessage[]> {
  const priorTurns = groupTurns(history);
  const tail: ChatMessage[] = [
    ...transcript,
    ...(notice ? [{ role: "system" as const, content: notice }] : []),
  ];
  const priorMessages = priorTurns.flatMap((turn) => turn.messages);
  const tailTokens = count(tail, estimate);
  if (!summarizer || count(priorMessages, estimate) + tailTokens <= budget) {
    return [...priorMessages, ...tail];
  }

  let drop = 0;
  while (drop < priorTurns.length && count(priorTurns.slice(drop).flatMap((turn) => turn.messages), estimate) + tailTokens > budget) {
    drop += 1;
  }
  const covered = priorTurns.slice(0, drop);
  const kept = priorTurns.slice(drop).flatMap((turn) => turn.messages);
  if (covered.length === 0) return [...kept, ...tail];

  const summary = await loadSummary(covered, summarizer, cache, userId);
  const room = Math.max(0, budget - count(kept, estimate) - tailTokens);
  const text = truncateToTokenBudget(`[CONVERSATION SUMMARY]\n${summary}`, room, estimate);
  const head: ChatMessage[] = text.length > 0 ? [{ role: "user", content: text }] : [];
  return [...head, ...kept, ...tail];
}

/** Assemble one model request. This is the only function that may build it. */
export async function assembleContextV2(input: AssembleContextV2Input): Promise<AssembledContext> {
  const budget = input.budget ?? DEFAULT_CONTEXT_BUDGET;
  const estimate = input.estimate ?? estimateTokens;
  const cache = input.summaryCache ?? createSummaryCache();
  const stablePrefix = assemblePinnedRegion(input.pinned);
  const core = labeled("CORE MEMORY", input.coreMemory, budget.coreMemory, estimate);
  const recalled = labeled("RECALLED MEMORY", input.recalledMemory, budget.recalledMemory, estimate);
  const today = labeled("TODAY STATE", input.todayState, budget.todayState, estimate);
  const conversation = await fitConversation(
    input.history ?? [],
    input.transcript ?? [],
    input.notice,
    budget.conversation,
    estimate,
    input.summarizer,
    cache,
    input.userId,
  );
  const turnInput = truncateToTokenBudget(input.userInput, budget.turnInput, estimate);
  const messages: ChatMessage[] = [
    { role: "system", content: stablePrefix },
    ...(core ? [core] : []),
    ...(recalled ? [recalled] : []),
    ...(today ? [today] : []),
    ...conversation,
    { role: "user", content: turnInput },
  ];
  const sections: ContextSectionReport[] = [
    { name: "stablePrefix", tokens: estimate(stablePrefix), budget: budget.stablePrefix },
    { name: "coreMemory", tokens: core ? estimate(core.content) : 0, budget: budget.coreMemory },
    { name: "recalledMemory", tokens: recalled ? estimate(recalled.content) : 0, budget: budget.recalledMemory },
    { name: "todayState", tokens: today ? estimate(today.content) : 0, budget: budget.todayState },
    { name: "conversation", tokens: count(conversation, estimate), budget: budget.conversation },
    { name: "turnInput", tokens: estimate(turnInput), budget: budget.turnInput },
  ];
  return { messages, stablePrefix, sections };
}

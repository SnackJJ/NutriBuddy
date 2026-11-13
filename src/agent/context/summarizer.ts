// Summarizer port (RFC 0020 M2). The default calls the flash tier. Tests inject
// a fake. The cache key is the covered turn-id range, scoped by user so one
// process cannot replay another user's summary.

import { createHash } from "node:crypto";
import type { ModelAdapter } from "../../harness/types";
import type { ChatMessage } from "../../harness/types";

export interface ContextTurn {
  readonly id: string;
  readonly messages: readonly ChatMessage[];
}

export interface SummaryRange {
  readonly startTurnId: string;
  readonly endTurnId: string;
}

export interface SummarizeInput {
  readonly turns: readonly ContextTurn[];
  readonly range: SummaryRange;
}

export interface Summarizer {
  summarize(input: SummarizeInput): Promise<string>;
}

export interface SummaryCache {
  get(key: string): string | undefined;
  set(key: string, summary: string): void;
}

const SUMMARY_INSTRUCTION =
  "Summarize these conversation turns in one short paragraph. " +
  "Keep the foods and constraints the user stated. " +
  "Do not add numbers, doses, or nutrition values that are not already written in the turns.";

export function createSummaryCache(): SummaryCache {
  const stored = new Map<string, string>();
  return {
    get: (key) => stored.get(key),
    set: (key, summary) => {
      stored.set(key, summary);
    },
  };
}

/** Process-wide cache shared by the cloud and desktop hosts. */
export const sharedSummaryCache: SummaryCache = createSummaryCache();

export function summaryCacheKey(
  userId: string | undefined,
  turns: readonly ContextTurn[],
): string {
  const start = turns[0]?.id ?? "";
  const end = turns[turns.length - 1]?.id ?? "";
  const synthetic = turns.some((turn) => turn.id.startsWith("turn:"));
  const digest = synthetic
    ? createHash("sha256")
        .update(turns.flatMap((turn) => turn.messages.map((message) => message.content)).join("\n"))
        .digest("hex")
        .slice(0, 12)
    : "";
  return `${userId ?? ""}:${start}..${end}${digest ? `:${digest}` : ""}`;
}

/** Flash-tier summary. `thinking` stays off: a summary is not an answer. */
export function createFlashSummarizer(adapter: ModelAdapter): Summarizer {
  return {
    async summarize(input) {
      const transcript = input.turns
        .map((turn) =>
          turn.messages.map((message) => `${message.role}: ${message.content}`).join("\n"),
        )
        .join("\n\n");
      const response = await adapter.generate({
        model: "flash",
        thinking: false,
        messages: [
          { role: "system", content: SUMMARY_INSTRUCTION },
          { role: "user", content: transcript },
        ],
      });
      const text = response.content.trim();
      return text.length > 0 ? text : "(no summary)";
    },
  };
}

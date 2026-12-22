// Per-section token ceilings (RFC 0020 M2). The stable prefix is counted but
// never cut: its bytes are the prompt-cache key, so a call after the first
// pays the cached rate. The 2026-11-13 smoke measured that prefix at 9792
// against an 8192 ceiling. The ceiling is the measured size, with room for
// the placeholder instructions added after that run.

export interface ContextBudget {
  readonly stablePrefix: number;
  readonly coreMemory: number;
  readonly proceduralMemory?: number;
  readonly recalledMemory: number;
  readonly todayState: number;
  readonly conversation: number;
  readonly turnInput: number;
  /** This turn's transcript is counted and not cut. The budget only flags it. */
  readonly transcript: number;
}

export const DEFAULT_CONTEXT_BUDGET: ContextBudget = {
  stablePrefix: 12288,
  coreMemory: 1024,
  proceduralMemory: 1024,
  recalledMemory: 1536,
  todayState: 1024,
  conversation: 6144,
  turnInput: 2048,
  transcript: 32768,
};

export const CONTEXT_SECTION_NAMES = [
  "stablePrefix",
  "coreMemory",
  "proceduralMemory",
  "recalledMemory",
  "todayState",
  "conversation",
  "turnInput",
  "transcript",
] as const;

export type ContextSectionName = (typeof CONTEXT_SECTION_NAMES)[number];

export interface ContextSectionReport {
  readonly name: ContextSectionName;
  readonly tokens: number;
  readonly budget: number;
  /** Set when the section is over its budget and was kept whole. */
  readonly overBudget?: boolean;
}

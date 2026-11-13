// Prior-turn tool messages shrink to {tool, factIds, summary} (RFC 0020 M2).
// The current turn's tool messages stay intact; the model still needs them.

import type { ChatMessage } from "../../harness/types";

const SUMMARY_CHARS = 160;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function collectFactIds(value: unknown, ids: string[]): void {
  if (Array.isArray(value)) {
    for (const item of value) collectFactIds(item, ids);
    return;
  }
  if (!isRecord(value)) return;
  if (typeof value.factId === "string") ids.push(value.factId);
  if (Array.isArray(value.factIds)) {
    for (const id of value.factIds) {
      if (typeof id === "string") ids.push(id);
    }
  }
  for (const [key, child] of Object.entries(value)) {
    if (key === "factId" || key === "factIds") continue;
    collectFactIds(child, ids);
  }
}

function clip(text: string): string {
  if (text.length <= SUMMARY_CHARS) return text;
  return text.slice(0, SUMMARY_CHARS);
}

/** Replace a prior tool message with the short digest. Other roles pass through. */
export function shortenStaleToolMessage(message: ChatMessage): ChatMessage {
  if (message.role !== "tool") return message;
  let tool = "tool";
  let summary = clip(message.content);
  const factIds: string[] = [];
  try {
    const parsed: unknown = JSON.parse(message.content);
    collectFactIds(parsed, factIds);
    if (isRecord(parsed)) {
      if (typeof parsed.tool === "string") tool = parsed.tool;
      else if (typeof parsed.name === "string") tool = parsed.name;
      if (typeof parsed.summary === "string") summary = clip(parsed.summary);
    }
  } catch {
    // Prose tool results have no fact ids. The clipped text is the summary.
  }
  return {
    ...message,
    content: JSON.stringify({ tool, factIds, summary }),
  };
}

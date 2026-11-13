import type { EmbeddingPort } from "@/evidence/embedding";
import type { AnyTurnEvent, TurnResult } from "@/harness/turn";
import type { ModelAdapter } from "@/harness/types";
import { dedupeCandidates, isMemoryKind } from "./rank";
import type { AgentMemoryStore, MemoryCandidate, MemoryKind, MemoryOp } from "./types";

export interface CuratorTurn {
  readonly id: string;
  readonly user: string;
  readonly assistant: string;
}

export interface CuratorModel {
  complete(system: string, user: string): Promise<string>;
}

const SYSTEM = [
  "You extract durable user memories from a nutrition chat.",
  "Reply with JSON only: {\"candidates\":[...]}",
  "Each candidate is {op, kind, content, confidence, targetId}.",
  "op is add, merge, or archive. kind is preference, aversion, routine, goal_context, portion_alias, or other.",
  "archive and merge must set targetId to an existing memory id.",
  "Do not invent nutrition numbers. Skip one-off meals.",
].join(" ");

export function curatorModelFromAdapter(adapter: ModelAdapter): CuratorModel {
  return {
    async complete(system, user) {
      const response = await adapter.generate({
        model: "flash",
        thinking: false,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      });
      return response.content;
    },
  };
}

/**
 * Propose memories from a finished turn. Failures are logged and swallowed.
 * The same turn id is not sent to the model twice.
 */
export async function curateMemories(input: {
  readonly store: AgentMemoryStore;
  readonly model: CuratorModel;
  readonly embed?: EmbeddingPort;
  readonly turnId: string;
  readonly turns: readonly CuratorTurn[];
}): Promise<void> {
  try {
    const seen = await input.store.readWatermark();
    if (seen === input.turnId) return;
    const active = await input.store.listActive(50);
    const pending = await input.store.listPending();
    const raw = await input.model.complete(SYSTEM, renderCuratorPrompt(input.turns, active));
    const parsed = parseCuratorCandidates(raw, input.turns.map((turn) => turn.id));
    const unique = await dedupeCandidates(parsed, [...active, ...pending], input.embed);
    if (unique.length > 0) await input.store.propose(unique);
    await input.store.markCurated(input.turnId);
  } catch (error) {
    console.error("[curator] failed", error);
  }
}

export function parseCuratorCandidates(
  raw: string,
  sourceTurnIds: readonly string[],
): MemoryCandidate[] {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end < start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return [];
  }
  if (typeof parsed !== "object" || parsed === null) return [];
  const list = (parsed as { candidates?: unknown }).candidates;
  if (!Array.isArray(list)) return [];
  const turnIds = sourceTurnIds.filter(isUuid);
  const candidates: MemoryCandidate[] = [];
  for (const item of list) {
    const candidate = asCandidate(item, turnIds);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function asCandidate(value: unknown, sourceTurnIds: readonly string[]): MemoryCandidate | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (!isMemoryKind(record.kind)) return undefined;
  if (typeof record.content !== "string" || record.content.trim().length === 0) return undefined;
  const op = record.op === "merge" || record.op === "archive" || record.op === "add" ? record.op : "add";
  const targetId = typeof record.targetId === "string" ? record.targetId : undefined;
  if ((op === "merge" || op === "archive") && !targetId) return undefined;
  const confidence = typeof record.confidence === "number" ? record.confidence : undefined;
  return {
    kind: record.kind as MemoryKind,
    content: record.content,
    confidence,
    sourceTurnIds,
    structured: { op: op as MemoryOp, ...(targetId ? { targetId } : {}) },
  };
}

function renderCuratorPrompt(
  turns: readonly CuratorTurn[],
  active: readonly { id: string; kind: string; content: string }[],
): string {
  const history = turns
    .map((turn) => `turn ${turn.id}\nuser: ${turn.user}\nassistant: ${turn.assistant}`)
    .join("\n\n");
  const known = active.map((row) => `${row.id} ${row.kind}: ${row.content}`).join("\n");
  return `Active memories:\n${known || "(none)"}\n\nTranscript:\n${history || "(empty)"}`;
}

/**
 * Yield each event, then schedule when the consumer pulls the one after
 * `turn_end`. The seam's return value is forwarded so the route-level
 * terminal frame still carries it.
 */
export async function* afterTurnEnd(
  source: AsyncGenerator<AnyTurnEvent, TurnResult, undefined>,
  schedule: (event: AnyTurnEvent) => void,
): AsyncGenerator<AnyTurnEvent, TurnResult, undefined> {
  let next = await source.next();
  while (!next.done) {
    yield next.value;
    if (next.value.type === "turn_end") schedule(next.value);
    next = await source.next();
  }
  return next.value;
}

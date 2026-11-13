import type { HandlerOutcome } from "@/harness/toolOutcome";
import type { ToolHandler, ToolSchema } from "@/harness/types";
import { dedupeCandidates, isMemoryKind } from "./rank";
import type { AgentMemoryStore, MemoryCandidate, MemoryKind, MemoryOp } from "./types";

export const RECALL_MEMORY_SCHEMA: ToolSchema = {
  type: "function",
  function: {
    name: "recall_memory",
    description:
      "Read the user's confirmed memories that match a short query. " +
      "Returns sentences, not nutrition numbers.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for, in a few words." },
      },
      required: ["query"],
    },
  },
};

export const PROPOSE_MEMORY_SCHEMA: ToolSchema = {
  type: "function",
  function: {
    name: "propose_memory",
    description:
      "Propose durable memories for the user to confirm. " +
      "Nothing proposed here is active until the user confirms it.",
    parameters: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              kind: {
                type: "string",
                enum: ["preference", "aversion", "routine", "goal_context", "portion_alias", "other"],
              },
              content: { type: "string" },
              op: { type: "string", enum: ["add", "merge", "archive"] },
              targetId: { type: "string" },
            },
            required: ["kind", "content"],
          },
        },
      },
      required: ["items"],
    },
  },
};

export const MEMORY_TOOL_SCHEMAS = [RECALL_MEMORY_SCHEMA, PROPOSE_MEMORY_SCHEMA] as const;

export function createMemoryHandlers(
  store: AgentMemoryStore,
  sourceTurnId: string,
): Map<string, ToolHandler> {
  const recall: ToolHandler = async (args): Promise<HandlerOutcome> => {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) {
      return { kind: "typed_error", message: "query is required", data: { error: "query is required" } };
    }
    const hits = await store.recall(query);
    if (hits.length > 0) await store.touch(hits.map((hit) => hit.id));
    const lines = hits.map((hit) => `${hit.id} ${hit.kind}: ${hit.content}`);
    return {
      kind: "ok",
      data: {
        ids: hits.map((hit) => hit.id),
        text: lines.length > 0 ? lines.join("\n") : "No matching memories.",
      },
    };
  };

  const propose: ToolHandler = async (args): Promise<HandlerOutcome> => {
    const items = Array.isArray(args.items) ? args.items : [];
    const candidates: MemoryCandidate[] = [];
    for (const item of items) {
      const candidate = parseItem(item, sourceTurnId);
      if (!candidate) {
        return {
          kind: "typed_error",
          message: "each memory needs a kind and content",
          data: { error: "invalid memory item" },
        };
      }
      candidates.push(candidate);
    }
    const [active, pending] = await Promise.all([store.listActive(50), store.listPending()]);
    const unique = await dedupeCandidates(candidates, [...active, ...pending], undefined);
    const rows = await store.propose(unique);
    if (rows.some((row) => row.status !== "pending")) {
      return {
        kind: "typed_error",
        message: "memory proposals must stay pending",
        data: { error: "pending invariant" },
      };
    }
    return {
      kind: "ok",
      data: {
        ids: rows.map((row) => row.id),
        status: "pending",
        text:
          rows.length > 0
            ? `Proposed ${rows.length} memory item(s) for confirmation.`
            : "Nothing new to propose.",
      },
    };
  };

  return new Map([
    ["recall_memory", recall],
    ["propose_memory", propose],
  ]);
}

function parseItem(value: unknown, sourceTurnId: string): MemoryCandidate | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (!isMemoryKind(record.kind)) return undefined;
  if (typeof record.content !== "string" || record.content.trim().length === 0) return undefined;
  const op: MemoryOp =
    record.op === "merge" || record.op === "archive" || record.op === "add" ? record.op : "add";
  const targetId = typeof record.targetId === "string" ? record.targetId : undefined;
  if ((op === "merge" || op === "archive") && !targetId) return undefined;
  return {
    kind: record.kind as MemoryKind,
    content: record.content.trim(),
    sourceTurnIds: [sourceTurnId],
    structured: { op, ...(targetId ? { targetId } : {}) },
  };
}

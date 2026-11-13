import { CORE_MEMORY_LIMIT, type AgentMemoryStore, type MemoryRecord } from "./types";

export function renderCoreMemory(
  profileLine: string | undefined,
  memories: readonly MemoryRecord[],
): string | undefined {
  const lines: string[] = [];
  const profile = profileLine?.trim();
  if (profile) lines.push(profile);
  for (const memory of memories.slice(0, CORE_MEMORY_LIMIT)) {
    lines.push(`${memory.kind}: ${memory.content}`);
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

export function renderRecalled(memories: readonly MemoryRecord[]): string | undefined {
  if (memories.length === 0) return undefined;
  return memories.map((memory) => `${memory.kind}: ${memory.content}`).join("\n");
}

/**
 * Core block plus the recalled ids that will be stamped on context_assembled.
 * A store failure is the caller's to log; this function does not catch it.
 */
export async function prepareMemoryContext(input: {
  readonly store: AgentMemoryStore;
  readonly query: string;
  readonly profileLine?: string;
}): Promise<{
  readonly coreMemory?: string;
  readonly recalledMemory?: string;
  readonly memoryIds: readonly string[];
}> {
  const [active, hits] = await Promise.all([
    input.store.listActive(CORE_MEMORY_LIMIT),
    input.store.recall(input.query),
  ]);
  if (hits.length > 0) await input.store.touch(hits.map((hit) => hit.id));
  return {
    coreMemory: renderCoreMemory(input.profileLine, active),
    recalledMemory: renderRecalled(hits),
    memoryIds: hits.map((hit) => hit.id),
  };
}

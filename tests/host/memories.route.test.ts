import { describe, expect, it } from "vitest";
import { createInMemoryAgentMemoryStore } from "@/agent/memory/inMemoryStore";
import { listMemories, updateMemory } from "@/host/routes/memories";
import { createFakeHost } from "./fakePorts";

function portsWith(store: ReturnType<typeof createInMemoryAgentMemoryStore>, session: boolean) {
  const host = createFakeHost({ session: session ? { userId: "user-1" } : null });
  return {
    ...host.ports,
    createScoped: () => ({ ...host.scoped, layeredMemory: store }),
  };
}

describe("/api/memories", () => {
  it("rejects an anonymous caller", async () => {
    const store = createInMemoryAgentMemoryStore({ userId: "user-1" });
    const response = await listMemories(
      new Request("http://localhost/api/memories"),
      portsWith(store, false),
    );
    expect(response.status).toBe(401);
  });

  it("lists pending memories and confirms one", async () => {
    const store = createInMemoryAgentMemoryStore({ userId: "user-1" });
    const [row] = await store.propose([{ kind: "preference", content: "likes oats" }]);
    const ports = portsWith(store, true);

    const listed = await listMemories(
      new Request("http://localhost/api/memories?status=pending"),
      ports,
    );
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as { memories: { id: string; content: string }[] };
    expect(body.memories.map((item) => item.content)).toEqual(["likes oats"]);

    const confirmed = await updateMemory(
      new Request("http://localhost/api/memories", {
        method: "POST",
        body: JSON.stringify({ id: row!.id, action: "confirm" }),
      }),
      ports,
    );
    expect(confirmed.status).toBe(200);
    expect((await store.listPending())).toEqual([]);
    expect((await store.listActive(5)).map((item) => item.status)).toEqual(["active"]);
  });

  it("rejects an unknown action", async () => {
    const store = createInMemoryAgentMemoryStore({ userId: "user-1" });
    const response = await updateMemory(
      new Request("http://localhost/api/memories", {
        method: "POST",
        body: JSON.stringify({ id: "x", action: "delete" }),
      }),
      portsWith(store, true),
    );
    expect(response.status).toBe(400);
  });
});

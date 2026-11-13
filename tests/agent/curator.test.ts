import { describe, expect, it } from "vitest";
import { afterTurnEnd, curateMemories, parseCuratorCandidates } from "@/agent/memory/curator";
import { createDeterministicEmbedder } from "@/agent/memory/rank";
import { createInMemoryAgentMemoryStore } from "@/agent/memory/inMemoryStore";
import type { AnyTurnEvent, TurnResult } from "@/harness/turn";

const TURN = "00000000-0000-4000-8000-000000000010";
const TARGET = "00000000-0000-4000-8000-000000000011";

describe("curator", () => {
  it("proposes only pending candidates and skips a repeated turn", async () => {
    const ids = [TARGET, "00000000-0000-4000-8000-000000000012", "00000000-0000-4000-8000-000000000013"];
    let issued = 0;
    const store = createInMemoryAgentMemoryStore({
      userId: "user-1",
      embed: createDeterministicEmbedder(),
      idFactory: () => ids[issued++] ?? `extra-${issued}`,
    });
    await store.propose([{ kind: "preference", content: "likes rice" }]);
    await store.confirm(TARGET);

    let calls = 0;
    const model = {
      async complete() {
        calls += 1;
        return JSON.stringify({
          candidates: [
            { op: "add", kind: "preference", content: "likes oats", confidence: 0.8, status: "active" },
            { op: "add", kind: "preference", content: "likes oats", confidence: 0.8 },
            { op: "archive", kind: "other", content: "drop rice", targetId: TARGET },
          ],
        });
      },
    };

    await curateMemories({
      store,
      model,
      embed: createDeterministicEmbedder(),
      turnId: TURN,
      turns: [{ id: TURN, user: "I like oats", assistant: "Noted." }],
    });

    const pending = await store.listPending();
    expect(pending.every((row) => row.status === "pending")).toBe(true);
    expect(pending.map((row) => row.content).sort()).toEqual(["drop rice", "likes oats"]);
    expect((await store.listActive(5)).map((row) => row.id)).toEqual([TARGET]);

    await curateMemories({
      store,
      model,
      embed: createDeterministicEmbedder(),
      turnId: TURN,
      turns: [{ id: TURN, user: "I like oats", assistant: "Noted." }],
    });
    expect(calls).toBe(1);
  });

  it("drops a curator reply that is not JSON", () => {
    expect(parseCuratorCandidates("nope", [TURN])).toEqual([]);
  });

  it("schedules only after the consumer has taken the terminal event", async () => {
    const scheduled: string[] = [];
    async function* source(): AsyncGenerator<AnyTurnEvent, TurnResult, undefined> {
      yield { type: "turn_end", schema: "1.14.0", seq: 1, timestamp: "t", result: { reply: "", steps: 0, stopReason: "end_turn" } } as AnyTurnEvent;
      return { reply: "done", steps: 0, stopReason: "end_turn" };
    }
    const wrapped = afterTurnEnd(source(), (event) => {
      scheduled.push(event.type);
    });
    const first = await wrapped.next();
    expect(first.value).toMatchObject({ type: "turn_end" });
    expect(scheduled).toEqual([]);
    const done = await wrapped.next();
    expect(done.done).toBe(true);
    expect(scheduled).toEqual(["turn_end"]);
  });
});

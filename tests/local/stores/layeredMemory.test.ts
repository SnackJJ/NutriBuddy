import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLocalAgentMemoryStore } from "@/local/stores/layeredMemory";
import { createLocalProposalStore } from "@/local/stores/proposal";
import {
  LOCAL_SUBJECT_ID,
  openLocalDatabase,
  withRole,
  withSubject,
  type LocalDatabase,
} from "@/local/db";
import type { ProposalInput } from "@/harness/logMeal";
import type { EmbeddingPort } from "@/evidence/embedding";
import { createDeterministicEmbedder } from "@/agent/memory/rank";
import { memoryOptions, runAgentMemoryContract } from "../../agent/memoryContract";

const OTHER_SUBJECT_ID = "00000000-0000-4000-8000-000000000002";

describe("local layered memory", () => {
  let local: LocalDatabase;

  beforeAll(async () => {
    local = await openLocalDatabase();
    await local.db.query(
      "insert into auth.users (id) values ($1) on conflict (id) do nothing",
      [OTHER_SUBJECT_ID],
    );
  }, 60_000);

  afterAll(async () => {
    await local.close();
  });

  runAgentMemoryContract("pglite", async (embed: EmbeddingPort) => {
    await local.db.query("delete from public.memories");
    await local.db.query("delete from public.memory_curator_watermarks");
    return {
      embed,
      store: createLocalAgentMemoryStore({
        ...memoryOptions(LOCAL_SUBJECT_ID, embed),
        db: local.db,
      }),
      other: createLocalAgentMemoryStore({
        ...memoryOptions(OTHER_SUBJECT_ID, embed),
        db: local.db,
      }),
    };
  });

  it("replays recall_memories as invoker-rights and hides another user's rows", async () => {
    const fn = await local.db.query<{ prosecdef: boolean; provolatile: string }>(
      `select prosecdef, provolatile
         from pg_proc
        where pronamespace = 'public'::regnamespace and proname = 'recall_memories'`,
    );
    expect(fn.rows[0]).toEqual({ prosecdef: false, provolatile: "s" });

    const store = createLocalAgentMemoryStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
      embed: createDeterministicEmbedder(),
    });
    await store.propose([{ kind: "preference", content: "secret oats" }]);

    const seen = await withSubject(local.db, OTHER_SUBJECT_ID, () =>
      withRole(local.db, "authenticated", () =>
        local.db.query<{ count: number }>("select count(*)::int as count from public.memories"),
      ),
    );
    expect(seen.rows[0]?.count).toBe(0);
  });

  it("writes a portion alias in the commit transaction when the user edits grams", async () => {
    const proposals = createLocalProposalStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });
    const proposal = await proposals.store(sample(LOCAL_SUBJECT_ID));
    const committed = await proposals.commitProposalAndInsertMeal(proposal.id, {
      portionG: 250,
      alias: " 一碗 ",
    });
    expect(committed.kind).toBe("committed");

    const alias = await local.db.query<{
      alias: string;
      grams: number;
      source: string;
      confirmations: number;
    }>("select alias, grams, source, confirmations from public.portion_aliases");
    expect(alias.rows).toHaveLength(1);
    expect(alias.rows[0]?.alias).toBe("一碗");
    expect(Number(alias.rows[0]?.grams)).toBe(250);
    expect(alias.rows[0]?.source).toBe("user_edit");

    const meal = await local.db.query<{ portion_g: number; kcal: number }>(
      "select portion_g, kcal from public.meal_logs where proposal_id = $1",
      [proposal.id],
    );
    expect(Number(meal.rows[0]?.portion_g)).toBe(250);
    expect(Number(meal.rows[0]?.kcal)).toBeCloseTo(330 * (250 / 200), 3);

    const again = await proposals.store(sample(LOCAL_SUBJECT_ID));
    await proposals.commitProposalAndInsertMeal(again.id, { portionG: 300, alias: "一碗" });
    const bumped = await local.db.query<{ confirmations: number; grams: number }>(
      "select confirmations, grams from public.portion_aliases",
    );
    expect(bumped.rows).toHaveLength(1);
    expect(bumped.rows[0]?.confirmations).toBe(2);
    expect(Number(bumped.rows[0]?.grams)).toBe(300);

    const plain = await proposals.store(sample(LOCAL_SUBJECT_ID));
    await proposals.commitProposalAndInsertMeal(plain.id);
    const still = await local.db.query<{ count: number }>(
      "select count(*)::int as count from public.portion_aliases",
    );
    expect(still.rows[0]?.count).toBe(1);
  });
});

function sample(userId: string): ProposalInput {
  return {
    userId,
    foodId: "food-oats",
    foodName: "oats",
    canonicalName: "oats",
    portionG: 200,
    mealType: "breakfast",
    kcal: 330,
    proteinG: 10,
    fatG: 6,
    carbsG: 50,
    nutritionSource: "catalog",
    matchType: "exact",
    allergenTags: [],
  };
}

// D6: the five local stores that share the meal/trace/profile/evidence schema.
//
// These suites live in one file on purpose: each PGlite instance is a full
// PostgreSQL in WASM (~1 GB peak), and six independent test files booting six
// databases in parallel pushed the local suite past its 15 s budget by swapping.
// One connection plus one shared open is the same coverage at a fraction of the
// memory. The TraceStore contract keeps its own file (tests/local/stores/trace.test.ts)
// because it is a shared suite with its own truncate-between-tests discipline.
//
// Every suite keeps the ticket's three cases: normal path, idempotency/conflict,
// and an RLS negative.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleUpdateProfile } from "@/lib/profileApi";
import type { MealLogInsert, ProposalInput } from "@/harness/logMeal";
import type { AnyTurnEvent } from "@/harness/turn";
import {
  at,
  fullTurn,
  modelCall,
  turnEnd,
  turnStart,
} from "../../helpers/traceStore";
import {
  LOCAL_SUBJECT_ID,
  openLocalDatabase,
  withRole,
  withSubject,
  type LocalDatabase,
} from "@/local/db";
import {
  createLocalCitationRegistry,
  createLocalDailyUsageReader,
  createLocalEvidenceTextSource,
  createLocalMealLogStore,
  createLocalMemoryStore,
  createLocalProposalStore,
  createLocalProfileGateway,
  createLocalTraceStore,
  listLocalMealRecords,
  loadLocalPinnedEvidence,
} from "@/local/stores";

const OTHER_SUBJECT_ID = "00000000-0000-0000-0000-000000000002";

let local: LocalDatabase;

// ── shared fixtures ───────────────────────────────────────────────────────

function sampleInput(
  userId: string,
  overrides: Partial<ProposalInput> = {},
): ProposalInput {
  return {
    userId,
    foodId: "food-chicken-breast-001",
    foodName: "chicken breast",
    canonicalName: "chicken breast",
    portionG: 200,
    mealType: "lunch",
    kcal: 330,
    proteinG: 62,
    fatG: 7.2,
    carbsG: 0,
    nutritionSource: "usda-sr-legacy-2026-07-v1",
    matchType: "exact",
    allergenTags: [],
    ...overrides,
  };
}

async function proposalStatus(id: string): Promise<string | undefined> {
  const result = await local.db.query<{ status: string }>(
    "select status from public.proposals where id = $1",
    [id],
  );
  return result.rows[0]?.status;
}

async function mealCountForProposal(id: string): Promise<number> {
  const result = await local.db.query<{ count: number }>(
    "select count(*)::int as count from public.meal_logs where proposal_id = $1",
    [id],
  );
  return result.rows[0]?.count ?? 0;
}

function mealInsert(userId: string): MealLogInsert {
  return {
    userId,
    // Distinct from the proposal fixture's food, so ledger assertions cannot
    // accidentally read a row another suite wrote.
    foodName: "ledger chicken breast",
    portionG: 200,
    mealType: "lunch",
    kcal: 330,
    proteinG: 62,
    fatG: 7.2,
    carbsG: 0,
    proposalId: "proposal-abc",
    foodId: "food-chicken-breast-001",
    matchType: "exact",
    allergenTags: [],
  };
}

const DAY_START = new Date("2026-07-26T00:00:00.000Z");

async function appendTurn(
  userId: string,
  turnId: string,
  events: readonly AnyTurnEvent[],
): Promise<void> {
  const store = createLocalTraceStore({ db: local.db, userId, turnId });
  for (const event of events) await store.append(event);
}

/** Strictly increasing clock so createdAt / updatedAt are distinguishable. */
function tickingClock(): () => string {
  let tick = 0;
  return () => `2026-06-26T00:00:0${tick++}.000Z`;
}

// One clock for the whole file: versions must increase across tests too.
const clock = tickingClock();

interface ProfileDbRow {
  readonly user_id: string;
  readonly weight_kg: number | null;
  readonly valid_from: string;
  readonly valid_to: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

async function profileRows(userId: string): Promise<ProfileDbRow[]> {
  const result = await local.db.query<ProfileDbRow>(
    "select user_id, weight_kg, valid_from, valid_to, created_at, updated_at from public.user_profile where user_id = $1 order by valid_from asc",
    [userId],
  );
  return result.rows;
}

// ── evidence fixtures (migrations 0013/0017) ─────────────────────────────

const ACTIVE_SOURCE = "ods-vitamind@1.0";
const OLD_SOURCE = "ods-vitamind-old@0.9";
const ACTIVE_SECTION = `${ACTIVE_SOURCE}#sources`;
const NON_PINNED_SECTION = `${ACTIVE_SOURCE}#intro`;
const OLD_SECTION = `${OLD_SOURCE}#old`;
const ACTIVE_CHUNK = `${ACTIVE_SECTION}#c1`;
const OLD_CHUNK = `${OLD_SECTION}#c1`;
const ACTIVE_URL =
  "https://ods.od.nih.gov/factsheets/VitaminD-HealthProfessional/";

beforeAll(async () => {
  local = await openLocalDatabase();
  await local.db.query("insert into auth.users (id) values ($1)", [
    OTHER_SUBJECT_ID,
  ]);

  await local.db.query(
    `insert into public.sources
       (id, slug, title, publisher, url, license, doc_version, effective_date,
        status, authority_level, content_hash)
     values
       ($1, 'ods-vitamind', 'Vitamin D', 'NIH ODS', $3,
        'U.S. federal government work', '1.0', '2026-01-01',
        'active', 1, 'hash-active'),
       ($2, 'ods-vitamind-old', 'Vitamin D (old)', 'NIH ODS', $3,
        'U.S. federal government work', '0.9', '2025-01-01',
        'superseded', 2, 'hash-old')`,
    [ACTIVE_SOURCE, OLD_SOURCE, ACTIVE_URL],
  );

  await local.db.query(
    `insert into public.source_sections
       (id, source_id, section_path, heading, ordinal, text, anchor,
        content_hash, pinned)
     values
       ($1, $4, 'Vitamin D / Sources', 'Sources', 1,
        'Food sources of vitamin D include fatty fish and egg yolk.', 'sources',
        's1', true),
       ($2, $4, 'Vitamin D / Intro', null, 2, 'Intro text.', null, 's2', false),
       ($3, $5, 'Old / Section', 'Old', 1, 'Superseded text.', 'old', 's3', true)`,
    [
      ACTIVE_SECTION,
      NON_PINNED_SECTION,
      OLD_SECTION,
      ACTIVE_SOURCE,
      OLD_SOURCE,
    ],
  );

  await local.db.query(
    `insert into public.source_chunks
       (id, section_id, source_id, ordinal, heading_text, text, char_count,
        content_hash)
     values
       ($1, $3, $5, 1, 'Vitamin D / Sources',
        'Food sources of vitamin D include fatty fish.', 45, 'c1'),
       ($2, $4, $6, 1, 'Old / Section', 'Superseded chunk text.', 23, 'c2')`,
    [
      ACTIVE_CHUNK,
      OLD_CHUNK,
      ACTIVE_SECTION,
      OLD_SECTION,
      ACTIVE_SOURCE,
      OLD_SOURCE,
    ],
  );
}, 60_000);

afterAll(async () => {
  await local.close();
});

// ── ProposalStore ──────────────────────────────────────────────────────────
describe("LocalProposalStore.store / get", () => {
  it("persists an immutable proposed row and maps it to the port shape", async () => {
    const store = createLocalProposalStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });

    const proposal = await store.store(
      sampleInput(LOCAL_SUBJECT_ID, {
        allergenTags: ["milk"],
        allergenCoverage: "unreviewed",
      }),
    );

    expect(proposal.id).toMatch(/^proposal-[0-9a-f-]{36}$/);
    expect(proposal.status).toBe("proposed");
    expect(proposal.userId).toBe(LOCAL_SUBJECT_ID);
    expect(proposal.kcal).toBe(330);
    expect(proposal.proteinG).toBe(62);
    expect(proposal.allergenTags).toEqual(["milk"]);
    expect(proposal.allergenCoverage).toBe("unreviewed");
    expect(Number.isNaN(Date.parse(proposal.createdAt))).toBe(false);

    const fetched = await store.get(proposal.id);
    expect(fetched?.foodName).toBe("chicken breast");
    expect(fetched?.status).toBe("proposed");
    // Coverage is not a column; reads default to reviewed, as in the cloud store.
    expect(fetched?.allergenCoverage).toBe("reviewed");
  });

  it("reads another subject's proposal as absent (RLS)", async () => {
    const owner = createLocalProposalStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });
    const outsider = createLocalProposalStore({
      db: local.db,
      userId: OTHER_SUBJECT_ID,
    });

    const proposal = await owner.store(sampleInput(LOCAL_SUBJECT_ID));
    expect(await outsider.get(proposal.id)).toBeUndefined();
  });

  it("rejects a store whose input names another subject (RLS WITH CHECK)", async () => {
    const store = createLocalProposalStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });

    await expect(store.store(sampleInput(OTHER_SUBJECT_ID))).rejects.toThrow(
      /Failed to store proposal/,
    );
  });
});

describe("LocalProposalStore.commitProposalAndInsertMeal", () => {
  it("commits atomically: proposal committed and one meal row inserted", async () => {
    const store = createLocalProposalStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });
    const proposal = await store.store(sampleInput(LOCAL_SUBJECT_ID));

    const result = await store.commitProposalAndInsertMeal(proposal.id);

    expect(result.kind).toBe("committed");
    if (result.kind !== "committed") return;
    expect(result.proposalId).toBe(proposal.id);
    expect(typeof result.mealLogId).toBe("number");

    expect(await proposalStatus(proposal.id)).toBe("committed");
    expect(await mealCountForProposal(proposal.id)).toBe(1);

    const meal = await local.db.query<{
      user_id: string;
      food_name: string;
      kcal: unknown;
      food_id: string;
      match_type: string;
    }>(
      "select user_id, food_name, kcal, food_id, match_type from public.meal_logs where proposal_id = $1",
      [proposal.id],
    );
    expect(meal.rows[0]).toMatchObject({
      user_id: LOCAL_SUBJECT_ID,
      food_name: "chicken breast",
      food_id: "food-chicken-breast-001",
      match_type: "exact",
    });
    expect(Number(meal.rows[0].kcal)).toBe(330);
  });

  it("is idempotent on the proposal id: a second commit is not_committable", async () => {
    const store = createLocalProposalStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });
    const proposal = await store.store(sampleInput(LOCAL_SUBJECT_ID));

    expect((await store.commitProposalAndInsertMeal(proposal.id)).kind).toBe(
      "committed",
    );
    expect((await store.commitProposalAndInsertMeal(proposal.id)).kind).toBe(
      "not_committable",
    );
    expect(await mealCountForProposal(proposal.id)).toBe(1);
  });

  it("collapses a cross-subject commit to not_committable with no writes", async () => {
    const owner = createLocalProposalStore({
      db: local.db,
      userId: OTHER_SUBJECT_ID,
    });
    const intruder = createLocalProposalStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });

    const proposal = await owner.store(sampleInput(OTHER_SUBJECT_ID));
    expect((await intruder.commitProposalAndInsertMeal(proposal.id)).kind).toBe(
      "not_committable",
    );
    expect(await proposalStatus(proposal.id)).toBe("proposed");
    expect(await mealCountForProposal(proposal.id)).toBe(0);
  });

  it("expires a proposal older than the 30-minute TTL instead of committing", async () => {
    const store = createLocalProposalStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });
    const proposal = await store.store(sampleInput(LOCAL_SUBJECT_ID));
    // Backdate the row; the TTL check lives in 0010's plpgsql, not in this store.
    await local.db.query(
      "update public.proposals set created_at = now() - interval '31 minutes' where id = $1",
      [proposal.id],
    );

    expect((await store.commitProposalAndInsertMeal(proposal.id)).kind).toBe(
      "not_committable",
    );
    expect(await proposalStatus(proposal.id)).toBe("expired");
    expect(await mealCountForProposal(proposal.id)).toBe(0);
  });

  it("returns not_committable for an unknown proposal id", async () => {
    const store = createLocalProposalStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });
    expect(
      (await store.commitProposalAndInsertMeal("proposal-does-not-exist")).kind,
    ).toBe("not_committable");
  });
});

describe("LocalProposalStore.voidProposal", () => {
  it("voids a proposed row once and refuses the second call", async () => {
    const store = createLocalProposalStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });
    const proposal = await store.store(sampleInput(LOCAL_SUBJECT_ID));

    expect((await store.voidProposal(proposal.id)).kind).toBe("voided");
    expect(await proposalStatus(proposal.id)).toBe("voided");
    expect((await store.voidProposal(proposal.id)).kind).toBe(
      "not_committable",
    );
  });

  it("refuses to void after commit (state machine collapses)", async () => {
    const store = createLocalProposalStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });
    const proposal = await store.store(sampleInput(LOCAL_SUBJECT_ID));

    expect((await store.commitProposalAndInsertMeal(proposal.id)).kind).toBe(
      "committed",
    );
    expect((await store.voidProposal(proposal.id)).kind).toBe(
      "not_committable",
    );
    expect(await proposalStatus(proposal.id)).toBe("committed");
  });

  it("refuses a cross-subject void (ownership collapse, no state change)", async () => {
    const owner = createLocalProposalStore({
      db: local.db,
      userId: OTHER_SUBJECT_ID,
    });
    const intruder = createLocalProposalStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });

    const proposal = await owner.store(sampleInput(OTHER_SUBJECT_ID));
    expect((await intruder.voidProposal(proposal.id)).kind).toBe(
      "not_committable",
    );
    expect(await proposalStatus(proposal.id)).toBe("proposed");
  });

  it("RLS: authenticated cannot insert a proposal for another subject", async () => {
    await withSubject(local.db, LOCAL_SUBJECT_ID, () =>
      withRole(local.db, "authenticated", async () => {
        await expect(
          local.db.query(
            `insert into public.proposals (
               id, user_id, food_id, food_name, canonical_name, portion_g,
               meal_type, kcal, protein_g, fat_g, carbs_g,
               nutrition_source, match_type
             ) values ('proposal-rls-forged', $1, 'f', 'Forged', 'forged', 100,
                       'lunch', 1, 1, 1, 1, 'usda', 'exact')`,
            [OTHER_SUBJECT_ID],
          ),
        ).rejects.toMatchObject({ code: "42501" });
      }),
    );
  });
});

// ── MealLogStore ───────────────────────────────────────────────────────────
describe("LocalMealLogStore.insert", () => {
  it("inserts a ledger row and maps it to the port shape", async () => {
    const store = createLocalMealLogStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });

    const entry = await store.insert({
      ...mealInsert(LOCAL_SUBJECT_ID),
      allergenTags: ["milk"],
    });

    expect(typeof entry.id).toBe("number");
    expect(entry.id).toBeGreaterThan(0);
    expect(entry.userId).toBe(LOCAL_SUBJECT_ID);
    expect(entry.foodName).toBe("ledger chicken breast");
    expect(entry.portionG).toBe(200);
    expect(entry.kcal).toBe(330);
    expect(entry.proteinG).toBe(62);
    expect(entry.proposalId).toBe("proposal-abc");
    expect(entry.foodId).toBe("food-chicken-breast-001");
    expect(entry.matchType).toBe("exact");
    expect(entry.allergenTags).toEqual(["milk"]);
    // logged_at comes from the column default and is ISO-8601 like PostgREST.
    expect(entry.loggedAt).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
  });

  it("RLS: refuses an insert that names another subject (WITH CHECK)", async () => {
    const store = createLocalMealLogStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });

    await expect(store.insert(mealInsert(OTHER_SUBJECT_ID))).rejects.toThrow(
      /Failed to insert meal log/,
    );

    // The underlying SQLSTATE is the policy rejection, asserted directly so the
    // store's message wrapping cannot hide a different failure.
    await withSubject(local.db, LOCAL_SUBJECT_ID, () =>
      withRole(local.db, "authenticated", async () => {
        await expect(
          local.db.query(
            `insert into public.meal_logs
               (user_id, food_name, portion_g, meal_type, kcal,
                protein_g, fat_g, carbs_g, proposal_id)
             values ($1, 'forged', 100, 'lunch', 1, 1, 1, 1, 'legacy:forged')`,
            [OTHER_SUBJECT_ID],
          ),
        ).rejects.toMatchObject({ code: "42501" });
      }),
    );
  });

  it("RLS: authenticated cannot select another subject's rows", async () => {
    await withSubject(local.db, LOCAL_SUBJECT_ID, () => {
      // Ensure there is at least one of our rows to make the comparison real.
      return withRole(local.db, "authenticated", async () => {
        const own = await local.db.query<{ count: number }>(
          "select count(*)::int as count from public.meal_logs where user_id = $1",
          [LOCAL_SUBJECT_ID],
        );
        const other = await local.db.query<{ count: number }>(
          "select count(*)::int as count from public.meal_logs where user_id = $1",
          [OTHER_SUBJECT_ID],
        );
        expect(own.rows[0]?.count).toBeGreaterThan(0);
        expect(other.rows[0]?.count).toBe(0);
      });
    });
  });
});

describe("listLocalMealRecords", () => {
  it("scopes the read to the given user and maps to MealRecords", async () => {
    // A second row for the other subject, written by the admin path.
    await local.db.query(
      `insert into public.meal_logs
         (user_id, food_name, portion_g, meal_type, kcal,
          protein_g, fat_g, carbs_g, proposal_id)
       values ($1, 'shrimp', 100, 'dinner', 85, 20.4, 0.3, 0.2, 'proposal-other')`,
      [OTHER_SUBJECT_ID],
    );

    const records = await listLocalMealRecords(local.db, LOCAL_SUBJECT_ID);

    expect(records.length).toBeGreaterThan(0);
    expect(records.every((record) => record.userId === LOCAL_SUBJECT_ID)).toBe(
      true,
    );
    expect(records.map((record) => record.foodName)).not.toContain("shrimp");
    // Other suites also write meals for this user; find this store's row.
    const record = records.find(
      (candidate) => candidate.foodName === "ledger chicken breast",
    );
    expect(record).toMatchObject({
      userId: LOCAL_SUBJECT_ID,
      foodName: "ledger chicken breast",
      portionG: 200,
      mealType: "lunch",
      kcal: 330,
      proteinG: 62,
      fatG: 7.2,
      carbsG: 0,
    });
    expect(record?.loggedAt).toMatch(/Z$/);
  });

  it("returns an empty array for a user with no rows", async () => {
    const third = "00000000-0000-0000-0000-000000000003";
    await local.db.query("insert into auth.users (id) values ($1)", [third]);
    expect(await listLocalMealRecords(local.db, third)).toEqual([]);
  });

  it("reads only the other subject's own row when bound to them", async () => {
    const records = await listLocalMealRecords(local.db, OTHER_SUBJECT_ID);
    expect(records).toHaveLength(1);
    expect(records[0].foodName).toBe("shrimp");
    expect(records[0].userId).toBe(OTHER_SUBJECT_ID);
  });
});

// ── DailyUsageReader ───────────────────────────────────────────────────────
describe("createLocalDailyUsageReader", () => {
  beforeEach(async () => {
    await local.db.query("truncate public.turn_events, public.turns");

    // Finished turn today: six events, two model calls totalling $0.0015.
    await appendTurn(
      LOCAL_SUBJECT_ID,
      "00000000-0000-4000-8000-000000000001",
      fullTurn(),
    );
    // In-flight turn today: counts as one turn, contributes $0 (cost_usd is filled
    // only on turn_end).
    await appendTurn(LOCAL_SUBJECT_ID, "00000000-0000-4000-8000-000000000002", [
      turnStart(0, at(3600)),
      modelCall(1, { costUsd: 0.002, seconds: 3600 }),
    ]);
    // Finished turn yesterday: outside the day window.
    await appendTurn(LOCAL_SUBJECT_ID, "00000000-0000-4000-8000-000000000003", [
      turnStart(0, at(-39_600)),
      turnEnd(1, { seconds: -39_599 }),
    ]);
    // Another subject's finished turn today.
    await appendTurn(OTHER_SUBJECT_ID, "00000000-0000-4000-8000-000000000004", [
      ...fullTurn(),
    ]);
  });

  it("counts today's turns and sums only finalized cost (in-flight under-count)", async () => {
    const reader = createLocalDailyUsageReader({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });

    const usage = await reader.readDailyUsage(LOCAL_SUBJECT_ID, DAY_START);

    expect(usage.turns).toBe(2);
    expect(usage.costUsd).toBeCloseTo(0.0015, 6);
  });

  it("treats started_at >= dayStart as the day boundary", async () => {
    const reader = createLocalDailyUsageReader({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });

    // 11:00Z: the finished 10:00 turn drops out, the in-flight 11:00 turn stays.
    const usage = await reader.readDailyUsage(
      LOCAL_SUBJECT_ID,
      new Date("2026-07-26T11:00:00.000Z"),
    );
    expect(usage.turns).toBe(1);
    expect(usage.costUsd).toBe(0);
  });

  it("RLS: a reader bound to one subject cannot see another's usage", async () => {
    const readerForA = createLocalDailyUsageReader({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });
    const readerForB = createLocalDailyUsageReader({
      db: local.db,
      userId: OTHER_SUBJECT_ID,
    });

    // Filter points at B while the session is A: RLS hides the rows.
    expect(
      await readerForA.readDailyUsage(OTHER_SUBJECT_ID, DAY_START),
    ).toEqual({ turns: 0, costUsd: 0 });

    // And the symmetric direction.
    expect(
      await readerForB.readDailyUsage(LOCAL_SUBJECT_ID, DAY_START),
    ).toEqual({ turns: 0, costUsd: 0 });

    // Each subject still reads its own row.
    expect(
      await readerForB.readDailyUsage(OTHER_SUBJECT_ID, DAY_START),
    ).toEqual({ turns: 1, costUsd: 0.0015 });
  });
});

// ── MemoryStore (profile) ──────────────────────────────────────────────────
describe("createLocalMemoryStore", () => {
  it("returns null before the user has a profile", async () => {
    const store = createLocalMemoryStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });
    expect(await store.getProfile(LOCAL_SUBJECT_ID)).toBeNull();
  });

  it("creates the first version with array defaults and matching timestamps", async () => {
    const store = createLocalMemoryStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
      now: clock,
    });

    const profile = await store.updateProfile(LOCAL_SUBJECT_ID, {
      allergies: ["peanut"],
      proteinTargetG: 140,
    });

    expect(profile.userId).toBe(LOCAL_SUBJECT_ID);
    expect(profile.allergies).toEqual(["peanut"]);
    expect(profile.medications).toEqual([]);
    expect(profile.proteinTargetG).toBe(140);
    expect(profile.createdAt).toBe(profile.updatedAt);
    expect(profile.goalType).toBeNull();

    const rows = await profileRows(LOCAL_SUBJECT_ID);
    expect(rows).toHaveLength(1);
    expect(rows[0].valid_to).toBeNull();
  });

  it("keeps the old value as a closed history row and merges partial patches", async () => {
    const store = createLocalMemoryStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
      now: clock,
    });

    await store.updateProfile(LOCAL_SUBJECT_ID, { weightKg: 72 });
    const updated = await store.updateProfile(LOCAL_SUBJECT_ID, {
      weightKg: 70,
    });

    // The patch only touched weight; earlier values survived.
    expect(updated.weightKg).toBe(70);
    expect(updated.allergies).toEqual(["peanut"]);
    expect(updated.proteinTargetG).toBe(140);

    const rows = await profileRows(LOCAL_SUBJECT_ID);
    const open = rows.filter((row) => row.valid_to === null);
    const closed = rows.filter((row) => row.valid_to !== null);
    expect(open).toHaveLength(1);
    expect(closed.length).toBeGreaterThanOrEqual(2);
    expect(open[0].weight_kg).toBe(70);
    // The new version starts exactly when the previous one closed.
    expect(open[0].valid_from).toBe(closed[closed.length - 1].valid_to);
    // createdAt is pinned to the first version; updatedAt moves.
    expect(open[0].created_at).toBe(closed[0].created_at);
    expect(open[0].updated_at).not.toBe(closed[0].updated_at);
  });

  it("RLS: another subject's profile reads as absent", async () => {
    const outsider = createLocalMemoryStore({
      db: local.db,
      userId: OTHER_SUBJECT_ID,
    });
    expect(await outsider.getProfile(LOCAL_SUBJECT_ID)).toBeNull();
  });

  it("RLS: authenticated cannot write user_profile directly (0007 removed the policies)", async () => {
    await withSubject(local.db, LOCAL_SUBJECT_ID, () =>
      withRole(local.db, "authenticated", async () => {
        await expect(
          local.db.query(
            "insert into public.user_profile (user_id, weight_kg) values ($1, 70)",
            [LOCAL_SUBJECT_ID],
          ),
        ).rejects.toMatchObject({ code: "42501" });

        await expect(
          local.db.query(
            "update public.user_profile set weight_kg = 70 where user_id = $1",
            [LOCAL_SUBJECT_ID],
          ),
        ).rejects.toMatchObject({ code: "42501" });
      }),
    );
  });

  it("refuses a gateway bound to another subject (service-role write guard)", async () => {
    const gateway = createLocalProfileGateway(local.db, LOCAL_SUBJECT_ID);
    await expect(
      gateway.close(OTHER_SUBJECT_ID, "2026-06-26T00:00:00.000Z"),
    ).rejects.toThrow(/refusing write/);
  });
});

describe("route-level constraint validation still applies", () => {
  it("rejects an out-of-range target with 400 and writes nothing", async () => {
    const store = createLocalMemoryStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });
    const before = (await profileRows(LOCAL_SUBJECT_ID)).length;

    const response = await handleUpdateProfile(
      LOCAL_SUBJECT_ID,
      { proteinTargetG: 5000 },
      store,
    );

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toBe("Validation failed");
    expect((await profileRows(LOCAL_SUBJECT_ID)).length).toBe(before);
  });

  it("accepts a valid patch through the handler and persists it", async () => {
    const store = createLocalMemoryStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
      now: clock,
    });

    const response = await handleUpdateProfile(
      LOCAL_SUBJECT_ID,
      { medications: ["warfarin"], goalType: "maintain" },
      store,
    );

    expect(response.status).toBe(200);
    const profile = await store.getProfile(LOCAL_SUBJECT_ID);
    expect(profile?.medications).toEqual(["warfarin"]);
    expect(profile?.goalType).toBe("maintain");
    // Untouched by this patch.
    expect(profile?.weightKg).toBe(70);
  });
});

// ── evidence registry ──────────────────────────────────────────────────────
describe("createLocalCitationRegistry", () => {
  it("returns the active section and hides the superseded document's section", async () => {
    const registry = createLocalCitationRegistry(local.db);

    const entries = await registry.entries([
      ACTIVE_SECTION,
      OLD_SECTION,
      "no-such-section",
    ]);

    expect(entries).toEqual([
      {
        sectionId: ACTIVE_SECTION,
        sourceId: "ods-vitamind",
        docVersion: "1.0",
        status: "active",
      },
    ]);
  });

  it("returns [] for an empty id list without querying", async () => {
    const registry = createLocalCitationRegistry(local.db);
    expect(await registry.entries([])).toEqual([]);
  });
});

describe("loadLocalPinnedEvidence", () => {
  it("assembles the pinned, active sections and their citable index", async () => {
    const loaded = await loadLocalPinnedEvidence(local.db);

    expect(loaded.evidence.sections).toBe(1);
    expect(loaded.evidence.evidenceSet.sectionIds).toEqual([ACTIVE_SECTION]);
    expect(loaded.evidence.evidenceSet.sourceVersion).toMatch(
      /^corpus:[0-9a-f]{12}$/,
    );
    expect(loaded.evidence.text).toContain("Food sources of vitamin D");

    expect(loaded.index).toEqual([
      {
        sectionId: ACTIVE_SECTION,
        sourceId: "ods-vitamind",
        docVersion: "1.0",
        heading: "Sources",
        url: `${ACTIVE_URL}#sources`,
      },
    ]);
  });

  it("its registry verifies the pinned section it just returned", async () => {
    const loaded = await loadLocalPinnedEvidence(local.db);
    const entries = await loaded.registry.entries(
      loaded.evidence.evidenceSet.sectionIds,
    );
    expect(entries).toHaveLength(1);
    expect(entries[0].status).toBe("active");
  });
});

describe("createLocalEvidenceTextSource", () => {
  it("loads retrieved sections from active documents only", async () => {
    const source = createLocalEvidenceTextSource(local.db);

    const sections = await source.loadSections([
      ACTIVE_SECTION,
      NON_PINNED_SECTION,
      OLD_SECTION,
    ]);

    expect(sections.map((section) => section.id)).toEqual([
      ACTIVE_SECTION,
      NON_PINNED_SECTION,
    ]);
    expect(sections[0]).toMatchObject({
      sourceId: "ods-vitamind",
      docVersion: "1.0",
      sectionPath: "Vitamin D / Sources",
      anchor: "sources",
    });
  });

  it("loads retrieved chunks, hiding chunks of a superseded document", async () => {
    const source = createLocalEvidenceTextSource(local.db);

    const chunks = await source.loadChunks([ACTIVE_CHUNK, OLD_CHUNK]);

    expect(chunks).toEqual([
      {
        id: ACTIVE_CHUNK,
        sectionId: ACTIVE_SECTION,
        headingText: "Vitamin D / Sources",
        text: "Food sources of vitamin D include fatty fish.",
      },
    ]);
  });

  it("returns [] for empty id lists", async () => {
    const source = createLocalEvidenceTextSource(local.db);
    expect(await source.loadSections([])).toEqual([]);
    expect(await source.loadChunks([])).toEqual([]);
  });
});

describe("evidence RLS negatives", () => {
  it("RLS: authenticated sees only the active document", async () => {
    const counts = await withRole(local.db, "authenticated", () =>
      local.db.query<{ count: number }>(
        "select count(*)::int as count from public.sources",
      ),
    );
    expect(counts.rows[0]?.count).toBe(1);
  });

  it("RLS: anon has no path to the corpus (0013 revoked the default grant)", async () => {
    await withRole(local.db, "anon", async () => {
      await expect(
        local.db.query("select count(*) from public.source_sections"),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });
});

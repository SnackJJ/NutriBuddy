// D13 review fix: the shared PGlite connection is exclusive per role/identity
// section.
//
// These tests are adversarial: every role section deliberately yields with
// `setTimeout` between its statements and another section runs concurrently. On
// the old implementation the second request's `SET ROLE` / `SET app.user_id`
// landed in the first request's await window, so the first request's next query
// executed as `service_role` (RLS bypassed) or as the other subject.
//
// The assertion style is "checkpoint every step": a section records
// `current_user` / visible rows after each artificial delay, and the expected
// arrays must be constant for that section. A leaked switch shows up as the
// offending checkpoint, not as a vague final-state mismatch.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  currentRole,
  currentSubject,
  LOCAL_SUBJECT_ID,
  openLocalDatabase,
  withRole,
  withSubject,
  type LocalDatabase,
} from "@/local/db";

const OTHER_SUBJECT_ID = "00000000-0000-0000-0000-000000000002";

/** A deliberate yield inside a role section: this is the race window. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let local: LocalDatabase;

beforeAll(async () => {
  local = await openLocalDatabase();
  await local.db.query("insert into auth.users (id) values ($1)", [
    OTHER_SUBJECT_ID,
  ]);

  for (const [userId, food] of [
    [LOCAL_SUBJECT_ID, "oats"],
    [OTHER_SUBJECT_ID, "toast"],
  ] as const) {
    await local.db.query(
      `insert into public.meal_logs
         (user_id, food_name, portion_g, meal_type, kcal,
          protein_g, fat_g, carbs_g, proposal_id)
       values ($1, $2, 100, 'breakfast', 100, 1, 1, 1, $3)`,
      [userId, food, `legacy:concurrency-${food}`],
    );
  }

  for (const [id, userId, food] of [
    ["proposal-concurrency-a", LOCAL_SUBJECT_ID, "oats"],
    ["proposal-concurrency-b", OTHER_SUBJECT_ID, "toast"],
  ] as const) {
    await local.db.query(
      `insert into public.proposals
         (id, user_id, food_id, food_name, canonical_name, portion_g, meal_type,
          kcal, protein_g, fat_g, carbs_g, nutrition_source, match_type,
          allergen_tags, status)
       values ($1, $2, 'food-x', $3, $3, 100, 'breakfast', 100, 1, 1, 1,
               'usda', 'exact', '{}', 'proposed')`,
      [id, userId, food],
    );
  }
}, 60_000);

afterAll(async () => {
  await local.close();
});

describe("serialized role / identity sections", () => {
  it("a concurrent service_role section cannot move another section's current_user", async () => {
    const authenticatedCheckpoints: string[] = [];
    const serviceCheckpoints: string[] = [];

    const authenticated = withRole(local.db, "authenticated", async () => {
      authenticatedCheckpoints.push(await currentRole(local.db));
      await delay(40);
      authenticatedCheckpoints.push(await currentRole(local.db));
      await delay(40);
      authenticatedCheckpoints.push(await currentRole(local.db));
    });

    // Started before the first section finishes, so on the pre-fix code its
    // `SET ROLE service_role` would land inside the authenticated section.
    const service = withRole(local.db, "service_role", async () => {
      serviceCheckpoints.push(await currentRole(local.db));
      await delay(30);
      serviceCheckpoints.push(await currentRole(local.db));
      await delay(30);
      serviceCheckpoints.push(await currentRole(local.db));
    });

    await Promise.all([authenticated, service]);
    console.log(
      "[concurrency] authenticated checkpoints:",
      JSON.stringify(authenticatedCheckpoints),
      "service checkpoints:",
      JSON.stringify(serviceCheckpoints),
    );
    expect(authenticatedCheckpoints).toEqual([
      "authenticated",
      "authenticated",
      "authenticated",
    ]);
    expect(serviceCheckpoints).toEqual([
      "service_role",
      "service_role",
      "service_role",
    ]);
  });

  it("keeps cross-subject reads at zero while two identities interleave", async () => {
    const crossRowsA: number[] = [];
    const crossRowsB: number[] = [];
    const ownRowsA: number[] = [];
    const ownRowsB: number[] = [];

    await Promise.all([
      withSubject(local.db, LOCAL_SUBJECT_ID, () =>
        withRole(local.db, "authenticated", async () => {
          for (let index = 0; index < 3; index += 1) {
            await delay(20);
            const cross = await local.db.query<{ count: number }>(
              "select count(*)::int as count from public.meal_logs where user_id <> $1",
              [LOCAL_SUBJECT_ID],
            );
            const own = await local.db.query<{ count: number }>(
              "select count(*)::int as count from public.meal_logs where user_id = $1",
              [LOCAL_SUBJECT_ID],
            );
            crossRowsA.push(cross.rows[0]!.count);
            ownRowsA.push(own.rows[0]!.count);
          }
        }),
      ),
      withSubject(local.db, OTHER_SUBJECT_ID, () =>
        withRole(local.db, "authenticated", async () => {
          for (let index = 0; index < 3; index += 1) {
            await delay(15);
            const cross = await local.db.query<{ count: number }>(
              "select count(*)::int as count from public.meal_logs where user_id <> $1",
              [OTHER_SUBJECT_ID],
            );
            const own = await local.db.query<{ count: number }>(
              "select count(*)::int as count from public.meal_logs where user_id = $1",
              [OTHER_SUBJECT_ID],
            );
            crossRowsB.push(cross.rows[0]!.count);
            ownRowsB.push(own.rows[0]!.count);
          }
        }),
      ),
    ]);

    console.log(
      "[concurrency] subject A cross/own:",
      JSON.stringify(crossRowsA),
      JSON.stringify(ownRowsA),
      "subject B cross/own:",
      JSON.stringify(crossRowsB),
      JSON.stringify(ownRowsB),
    );
    // Cross-subject rows stay invisible at *every* checkpoint — if identity
    // leaked, `user_id <> me` would return the other subject's row.
    expect(crossRowsA).toEqual([0, 0, 0]);
    expect(crossRowsB).toEqual([0, 0, 0]);
    expect(ownRowsA).toEqual([1, 1, 1]);
    expect(ownRowsB).toEqual([1, 1, 1]);
  });

  it("queues a bare db.query behind an active role section", async () => {
    const inside: string[] = [];
    const roleSection = withRole(local.db, "authenticated", async () => {
      inside.push(await currentRole(local.db));
      await delay(60);
      inside.push(await currentRole(local.db));
    });

    await delay(10);
    const bare = await local.db.query<{ current_user: string }>(
      "select current_user",
    );
    await roleSection;

    console.log(
      "[concurrency] bare query saw:",
      bare.rows[0]?.current_user,
      "role section checkpoints:",
      JSON.stringify(inside),
    );
    // The bare query did not slip into the role window: by the time it ran the
    // section had restored the session user.
    expect(bare.rows[0]?.current_user).toBe("postgres");
    expect(inside).toEqual(["authenticated", "authenticated"]);
  });

  it("nests role sections without deadlocking and restores the outer role", async () => {
    const outer = await withRole(local.db, "service_role", async () => {
      const during = await withRole(local.db, "authenticated", async () => {
        await delay(10);
        return currentRole(local.db);
      });
      const after = await currentRole(local.db);
      return { during, after };
    });

    expect(outer).toEqual({ during: "authenticated", after: "service_role" });
  });

  it("commits two subjects' proposals concurrently without a 42501", async () => {
    const started = Date.now();
    const [commitA, commitB] = await Promise.all([
      withSubject(local.db, LOCAL_SUBJECT_ID, () =>
        withRole(local.db, "authenticated", async () => {
          await delay(30);
          return local.db.query<{ result: unknown }>(
            "select public.commit_proposal_and_insert_meal($1::text) as result",
            ["proposal-concurrency-a"],
          );
        }),
      ),
      withSubject(local.db, OTHER_SUBJECT_ID, () =>
        withRole(local.db, "authenticated", async () => {
          await delay(10);
          return local.db.query<{ result: unknown }>(
            "select public.commit_proposal_and_insert_meal($1::text) as result",
            ["proposal-concurrency-b"],
          );
        }),
      ),
    ]);

    const statuses = [commitA, commitB].map(
      (result) =>
        (result.rows[0]?.result as { status?: string } | undefined)?.status,
    );
    console.log(
      "[concurrency] concurrent commit statuses:",
      JSON.stringify(statuses),
      "in",
      Date.now() - started,
      "ms",
    );
    expect(statuses).toEqual(["committed", "committed"]);

    const meals = await local.db.query<{ count: number }>(
      "select count(*)::int as count from public.meal_logs where proposal_id like 'proposal-concurrency-%'",
    );
    expect(meals.rows[0]?.count).toBe(2);
  });
});

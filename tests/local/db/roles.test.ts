// D2 acceptance: RLS is real, which it is only under `SET ROLE authenticated`.
//
// A superuser silently bypasses every policy, so these tests assert the role
// actually changed (current_user) and then exercise both directions of the
// tenant boundary: cross-subject reads return zero rows, cross-subject inserts
// are rejected by the WITH CHECK policy. service_role is asserted as the
// deliberate bypass, because that is what the trace/proposal write paths use.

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

async function insertMealLog(
  local: LocalDatabase,
  userId: string,
  foodName: string,
  proposalId: string,
): Promise<void> {
  await local.db.query(
    `insert into public.meal_logs
       (user_id, food_name, portion_g, meal_type, logged_at,
        kcal, protein_g, fat_g, carbs_g, proposal_id)
     values ($1, $2, 100, 'lunch', '2026-02-10T12:00:00Z',
             520, 30.5, 18.2, 55.1, $3)`,
    [userId, foodName, proposalId],
  );
}

describe("local roles and RLS (D2)", () => {
  let local: LocalDatabase;

  beforeAll(async () => {
    local = await openLocalDatabase();
    // Admin seeding runs as the initialising superuser, as it does in tests
    // against the cloud project.
    await local.db.query("insert into auth.users (id) values ($1)", [
      OTHER_SUBJECT_ID,
    ]);
    await insertMealLog(local, LOCAL_SUBJECT_ID, "Oats", "legacy:subject-1");
    await insertMealLog(local, OTHER_SUBJECT_ID, "Toast", "legacy:subject-2");
  }, 60_000);

  afterAll(async () => {
    await local.close();
  });

  it("SET ROLE authenticated changes current_user and auth.uid()", async () => {
    expect(await currentRole(local.db)).toBe("postgres");

    await withSubject(local.db, LOCAL_SUBJECT_ID, () =>
      withRole(local.db, "authenticated", async () => {
        expect(await currentRole(local.db)).toBe("authenticated");
        expect(await currentSubject(local.db)).toBe(LOCAL_SUBJECT_ID);

        const uid = await local.db.query<{ uid: string | null }>(
          "select auth.uid() as uid",
        );
        expect(uid.rows[0]?.uid).toBe(LOCAL_SUBJECT_ID);
      }),
    );

    // The previous role is restored, not left elevated.
    expect(await currentRole(local.db)).toBe("postgres");
  });

  it("lets a subject insert its own meal log under RLS", async () => {
    await withSubject(local.db, LOCAL_SUBJECT_ID, () =>
      withRole(local.db, "authenticated", async () => {
        await local.db.query(
          `insert into public.meal_logs
             (user_id, food_name, portion_g, meal_type, logged_at,
              kcal, protein_g, fat_g, carbs_g, proposal_id)
           values ($1, 'Yoghurt', 150, 'snack', '2026-02-11T15:00:00Z',
                   90, 5.1, 2.4, 9.9, 'legacy:own-insert')`,
          [LOCAL_SUBJECT_ID],
        );

        const own = await local.db.query<{ count: number }>(
          "select count(*)::int as count from public.meal_logs where food_name = 'Yoghurt'",
        );
        expect(own.rows[0]?.count).toBe(1);
      }),
    );
  });

  it("rejects an insert that names another subject", async () => {
    await withSubject(local.db, OTHER_SUBJECT_ID, () =>
      withRole(local.db, "authenticated", async () => {
        const attempt = local.db.query(
          `insert into public.meal_logs
             (user_id, food_name, portion_g, meal_type, logged_at,
              kcal, protein_g, fat_g, carbs_g, proposal_id)
           values ($1, 'Forged', 100, 'dinner', '2026-02-12T19:00:00Z',
                   1, 1, 1, 1, 'legacy:forged')`,
          [LOCAL_SUBJECT_ID],
        );
        await expect(attempt).rejects.toMatchObject({ code: "42501" });
      }),
    );
  });

  it("returns zero rows from another subject (read side)", async () => {
    const asOther = await withSubject(local.db, OTHER_SUBJECT_ID, () =>
      withRole(local.db, "authenticated", async () => {
        const all = await local.db.query<{ count: number }>(
          "select count(*)::int as count from public.meal_logs",
        );
        const cross = await local.db.query<{ count: number }>(
          "select count(*)::int as count from public.meal_logs where user_id = $1",
          [LOCAL_SUBJECT_ID],
        );
        return { all: all.rows[0]?.count, cross: cross.rows[0]?.count };
      }),
    );

    // Only the other subject's own row is visible, and the cross-subject filter
    // sees nothing even when asked explicitly.
    expect(asOther.all).toBeGreaterThanOrEqual(1);
    expect(asOther.cross).toBe(0);
  });

  it("gives anon no path to the user tables (0014 revoked the default grant)", async () => {
    await withRole(local.db, "anon", async () => {
      expect(await currentRole(local.db)).toBe("anon");
      await expect(
        local.db.query("select count(*) from public.meal_logs"),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });

  it("service_role is the deliberate RLS bypass", async () => {
    const crossRows = await withSubject(local.db, OTHER_SUBJECT_ID, () =>
      withRole(local.db, "service_role", async () => {
        const all = await local.db.query<{ count: number }>(
          "select count(*)::int as count from public.meal_logs",
        );
        return all.rows[0]?.count;
      }),
    );
    expect(crossRows).toBeGreaterThanOrEqual(2);
  });

  it("RLS also applies to the 0008 query templates (auth.uid() binds in SQL)", async () => {
    const topFoods = async (subjectId: string) =>
      withSubject(local.db, subjectId, () =>
        withRole(local.db, "authenticated", () =>
          local.db.query(
            "select * from public.query_top_k_by_nutrient('2026-02-01', '2026-02-28', 'kcal', 10)",
          ),
        ),
      );

    const asSubject = JSON.stringify((await topFoods(LOCAL_SUBJECT_ID)).rows);
    const asOther = JSON.stringify((await topFoods(OTHER_SUBJECT_ID)).rows);

    expect(asSubject).toContain("Oats");
    expect(asSubject).not.toContain("Toast");
    expect(asOther).toContain("Toast");
    expect(asOther).not.toContain("Oats");
  });
});

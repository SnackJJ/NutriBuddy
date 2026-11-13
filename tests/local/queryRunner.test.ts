// D5 acceptance: the local runner executes migration 0008's six templates on a
// real PGlite database with the same rows, columns, row cap and `truncated`
// semantics as the cloud runner, and binds identity from `app.user_id` rather
// than from the port's userId argument.

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createCatalog,
  createInMemoryQueryRunner,
  SEED_FOODS,
  type Catalog,
  type Observation,
  type QueryRunner,
} from "@/catalog";
import {
  DAILY_AVERAGE_TEMPLATE,
  DAILY_TOTALS_TEMPLATE,
  FOOD_LOOKUP_TEMPLATE,
  MAX_OBSERVATION_ROWS,
  MEAL_SUMMARY_TEMPLATE,
  RANGE_COMPARISON_TEMPLATE,
  TOP_K_BY_NUTRIENT_TEMPLATE,
  WEEKLY_TOTALS_TEMPLATE,
  type QueryTemplate,
} from "@/catalog/queryCatalog";
import {
  LOCAL_SUBJECT_ID,
  openLocalDatabase,
  withRole,
  withSubject,
  type LocalDatabase,
} from "@/local/db";
import {
  createLocalQueryRunner,
  LOCAL_QUERY_FUNCTIONS,
} from "@/local/stores/queryRunner";

const OTHER_SUBJECT_ID = "00000000-0000-0000-0000-000000000002";

interface SeedMeal {
  readonly foodName: string;
  readonly portionG: number;
  readonly mealType: string;
  readonly loggedAt: string;
  readonly kcal: number;
  readonly proteinG: number;
  readonly fatG: number;
  readonly carbsG: number;
  readonly proposalId: string;
}

async function insertMeal(local: LocalDatabase, meal: SeedMeal): Promise<void> {
  await withRole(local.db, "authenticated", () =>
    local.db.query(
      `insert into public.meal_logs
         (user_id, food_name, portion_g, meal_type, logged_at,
          kcal, protein_g, fat_g, carbs_g, proposal_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        LOCAL_SUBJECT_ID,
        meal.foodName,
        meal.portionG,
        meal.mealType,
        meal.loggedAt,
        meal.kcal,
        meal.proteinG,
        meal.fatG,
        meal.carbsG,
        meal.proposalId,
      ],
    ),
  );
}

interface TemplateCase {
  readonly template: QueryTemplate;
  readonly params: Record<string, unknown>;
  readonly expectedRows: readonly Record<string, unknown>[];
}

const CASES: readonly TemplateCase[] = [
  {
    template: MEAL_SUMMARY_TEMPLATE,
    params: { date_from: "2026-01-05", date_to: "2026-01-06" },
    expectedRows: [
      {
        meal_type: "breakfast",
        meal_count: 1,
        total_kcal: 389,
        total_protein_g: 16.9,
        total_fat_g: 6.9,
        total_carbs_g: 66.3,
      },
      {
        meal_type: "dinner",
        meal_count: 1,
        total_kcal: 495,
        total_protein_g: 46.5,
        total_fat_g: 10.8,
        total_carbs_g: 0,
      },
    ],
  },
  {
    template: DAILY_TOTALS_TEMPLATE,
    params: { date_from: "2026-01-05", date_to: "2026-01-06" },
    expectedRows: [
      {
        date: "2026-01-05",
        total_kcal: 389,
        total_protein_g: 16.9,
        total_fat_g: 6.9,
        total_carbs_g: 66.3,
        meal_count: 1,
      },
      {
        date: "2026-01-06",
        total_kcal: 495,
        total_protein_g: 46.5,
        total_fat_g: 10.8,
        total_carbs_g: 0,
        meal_count: 1,
      },
    ],
  },
  {
    template: WEEKLY_TOTALS_TEMPLATE,
    params: { date_from: "2026-01-05", date_to: "2026-01-11" },
    expectedRows: [
      {
        week_start: "2026-01-05",
        total_kcal: 884,
        total_protein_g: 63.4,
        total_fat_g: 17.7,
        total_carbs_g: 66.3,
        meal_count: 2,
        day_count: 2,
      },
    ],
  },
  {
    template: DAILY_AVERAGE_TEMPLATE,
    params: { date_from: "2026-01-05", date_to: "2026-01-06" },
    expectedRows: [
      {
        avg_kcal: 442,
        avg_protein_g: 31.7,
        avg_fat_g: 8.9,
        avg_carbs_g: 33.2,
        days_with_meals: 2,
        total_days: 2,
      },
    ],
  },
  {
    template: RANGE_COMPARISON_TEMPLATE,
    params: {
      range1_from: "2026-01-05",
      range1_to: "2026-01-05",
      range2_from: "2026-01-06",
      range2_to: "2026-01-06",
    },
    expectedRows: [
      {
        range1_avg_kcal: 389,
        range1_avg_protein_g: 16.9,
        range1_avg_fat_g: 6.9,
        range1_avg_carbs_g: 66.3,
        range2_avg_kcal: 495,
        range2_avg_protein_g: 46.5,
        range2_avg_fat_g: 10.8,
        range2_avg_carbs_g: 0,
        diff_kcal: 106,
        diff_protein_g: 29.6,
        diff_fat_g: 3.9,
        diff_carbs_g: -66.3,
        range1_days: 1,
        range2_days: 1,
      },
    ],
  },
  {
    template: TOP_K_BY_NUTRIENT_TEMPLATE,
    params: {
      date_from: "2026-01-05",
      date_to: "2026-01-06",
      nutrient: "kcal",
      k: 10,
    },
    expectedRows: [
      {
        rank: 1,
        food_name: "Chicken breast",
        total_kcal: 495,
        total_protein_g: 46.5,
        total_fat_g: 10.8,
        total_carbs_g: 0,
        total_portion_g: 150,
        meal_count: 1,
      },
      {
        rank: 2,
        food_name: "Oats",
        total_kcal: 389,
        total_protein_g: 16.9,
        total_fat_g: 6.9,
        total_carbs_g: 66.3,
        total_portion_g: 100,
        meal_count: 1,
      },
    ],
  },
];

function rowKeys(observation: Observation): string[] {
  return Object.keys(observation.rows[0] ?? {}).sort();
}

function columnNames(template: QueryTemplate): string[] {
  return template.resultSchema.map((column) => column.name);
}

describe("createLocalQueryRunner (D5)", () => {
  let local: LocalDatabase;
  let catalog: Catalog;
  let runner: QueryRunner;

  beforeAll(async () => {
    local = await openLocalDatabase();
    catalog = createCatalog(SEED_FOODS);
    runner = createLocalQueryRunner(local.db, catalog);

    await insertMeal(local, {
      foodName: "Oats",
      portionG: 100,
      mealType: "breakfast",
      loggedAt: "2026-01-05T08:00:00Z",
      kcal: 389,
      proteinG: 16.9,
      fatG: 6.9,
      carbsG: 66.3,
      proposalId: "legacy:runner-oats",
    });
    await insertMeal(local, {
      foodName: "Chicken breast",
      portionG: 150,
      mealType: "dinner",
      loggedAt: "2026-01-06T19:00:00Z",
      kcal: 495,
      proteinG: 46.5,
      fatG: 10.8,
      carbsG: 0,
      proposalId: "legacy:runner-chicken",
    });
  }, 60_000);

  afterAll(async () => {
    await local.close();
  });

  it("calls exactly the six reviewed functions from migration 0008", () => {
    expect(new Set(LOCAL_QUERY_FUNCTIONS)).toEqual(
      new Set([
        "query_meal_summary",
        "query_daily_totals",
        "query_weekly_totals",
        "query_daily_average",
        "query_range_comparison",
        "query_top_k_by_nutrient",
      ]),
    );
  });

  for (const { template, params, expectedRows } of CASES) {
    it(`${template.id} returns the expected rows and declared columns`, async () => {
      const observation = await runner(template.id, params, LOCAL_SUBJECT_ID);

      expect(observation.templateId).toBe(template.id);
      expect(observation.columns).toEqual(template.resultSchema);
      expect(observation.rows).toEqual(expectedRows);
      expect(observation.rowCount).toBe(expectedRows.length);
      expect(observation.truncated).toBe(false);

      // Column names match the schema exactly — no extra or missing keys.
      expect(rowKeys(observation)).toEqual([...columnNames(template)].sort());
    });
  }

  it("binds identity from app.user_id, not from the userId argument", async () => {
    // Same session subject, but the port is told a different user id. A runner
    // that sent `userId` to SQL would return zero rows (or the wrong rows).
    const observation = await runner(
      DAILY_TOTALS_TEMPLATE.id,
      { date_from: "2026-01-05", date_to: "2026-01-06" },
      OTHER_SUBJECT_ID,
    );
    expect(observation.rowCount).toBe(2);
  });

  it("returns zero rows for a session bound to another subject", async () => {
    const observation = await withSubject(local.db, OTHER_SUBJECT_ID, () =>
      runner(
        DAILY_TOTALS_TEMPLATE.id,
        { date_from: "2026-01-05", date_to: "2026-01-06" },
        OTHER_SUBJECT_ID,
      ),
    );
    expect(observation.rows).toEqual([]);
    expect(observation.rowCount).toBe(0);
  });

  it("reports truncated when more than MAX_OBSERVATION_ROWS rows exist", async () => {
    // 26 days with meals: SQL returns 0008's LIMIT of MAX+1 rows, the runner
    // drops the extra row and flags the observation.
    await withRole(local.db, "authenticated", () =>
      local.db.query(
        `insert into public.meal_logs
           (user_id, food_name, portion_g, meal_type, logged_at,
            kcal, protein_g, fat_g, carbs_g, proposal_id)
         select $1, 'Bulk', 100, 'lunch',
                (date '2026-03-01' + i)::timestamptz + interval '12 hours',
                100, 1, 1, 1, 'legacy:bulk-' || i
           from generate_series(0, 25) as i`,
        [LOCAL_SUBJECT_ID],
      ),
    );

    const observation = await runner(
      DAILY_TOTALS_TEMPLATE.id,
      { date_from: "2026-03-01", date_to: "2026-03-31" },
      LOCAL_SUBJECT_ID,
    );

    expect(observation.truncated).toBe(true);
    expect(observation.rowCount).toBe(MAX_OBSERVATION_ROWS);
    expect(observation.rows).toHaveLength(MAX_OBSERVATION_ROWS);
    expect(observation.rows[0]?.date).toBe("2026-03-01");
    expect(observation.rows.at(-1)?.date).toBe("2026-03-25");
  });

  it("delegates food_lookup to the in-memory runner unchanged", async () => {
    const memory = createInMemoryQueryRunner(catalog);
    const params = { food_id: "food-chicken-breast-001", portion_g: 100 };

    const expected = await memory(
      FOOD_LOOKUP_TEMPLATE.id,
      params,
      LOCAL_SUBJECT_ID,
    );
    const actual = await runner(
      FOOD_LOOKUP_TEMPLATE.id,
      params,
      LOCAL_SUBJECT_ID,
    );

    expect(actual).toEqual(expected);
  });

  it("throws for an unknown template (handler maps this to infra_error)", async () => {
    await expect(
      runner("not_a_template", {}, LOCAL_SUBJECT_ID),
    ).rejects.toThrow("Unknown template: not_a_template");
  });
});

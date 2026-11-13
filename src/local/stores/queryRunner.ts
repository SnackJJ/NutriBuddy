// Local QueryRunner (ticket D5): the same reviewed templates as the cloud path,
// executed directly against PGlite.
//
// Parity with `src/lib/sqlQueryRunner.ts` is the contract:
//   * the six meal templates call migration 0008's functions by name — the SQL
//     is not reimplemented in TS, and no free-form SQL is built;
//   * the user id is never a parameter. `auth.uid()` reads the session's
//     `app.user_id` GUC inside the function, so identity binds below the
//     runner and the model cannot address another subject's rows;
//   * SQL caps rows at MAX_OBSERVATION_ROWS + 1; the runner detects the extra
//     row, drops it, and reports `truncated: true`;
//   * `food_lookup` reads the in-process food catalog, not Postgres, so it
//     delegates to the in-memory runner unchanged;
//   * an unknown template or a failed query throws (the `query_catalog` handler
//     maps that to `infra_error`), while `FoodNotFoundError` from the delegated
//     `food_lookup` keeps its typed-miss path.
//
// Every query runs under `SET ROLE authenticated`: the connection's session role
// is the superuser used to initialise the database, and a superuser silently
// bypasses RLS.

import type { PGlite } from "@electric-sql/pglite";
import type { Catalog } from "../../catalog";
import { createInMemoryQueryRunner } from "../../catalog";
import {
  DAILY_AVERAGE_TEMPLATE,
  DAILY_TOTALS_TEMPLATE,
  FOOD_LOOKUP_TEMPLATE,
  MAX_OBSERVATION_ROWS,
  MEAL_SUMMARY_TEMPLATE,
  RANGE_COMPARISON_TEMPLATE,
  TOP_K_BY_NUTRIENT_TEMPLATE,
  WEEKLY_TOTALS_TEMPLATE,
  type ObservationRow,
  type QueryRunner,
  type QueryTemplate,
} from "../../catalog/queryCatalog";
import { withRole } from "../db/roles";

type SqlArgs = readonly (string | number)[];

interface LocalTemplateSpec {
  /** Function name from migration 0008. */
  readonly fn: string;
  readonly template: QueryTemplate;
  /** One statement, positional params only — never a user id. */
  readonly sql: string;
  /** Validate-then-bind: maps template params onto the SQL placeholders. */
  readonly args: (params: Record<string, unknown>) => SqlArgs;
}

function dateRangeArgs(params: Record<string, unknown>): SqlArgs {
  return [String(params.date_from), String(params.date_to)];
}

const LOCAL_TEMPLATES: Readonly<Record<string, LocalTemplateSpec>> = {
  [MEAL_SUMMARY_TEMPLATE.id]: {
    fn: "query_meal_summary",
    template: MEAL_SUMMARY_TEMPLATE,
    sql: "select * from public.query_meal_summary($1::date, $2::date)",
    args: dateRangeArgs,
  },
  [DAILY_TOTALS_TEMPLATE.id]: {
    fn: "query_daily_totals",
    template: DAILY_TOTALS_TEMPLATE,
    sql: "select * from public.query_daily_totals($1::date, $2::date)",
    args: dateRangeArgs,
  },
  [WEEKLY_TOTALS_TEMPLATE.id]: {
    fn: "query_weekly_totals",
    template: WEEKLY_TOTALS_TEMPLATE,
    sql: "select * from public.query_weekly_totals($1::date, $2::date)",
    args: dateRangeArgs,
  },
  [DAILY_AVERAGE_TEMPLATE.id]: {
    fn: "query_daily_average",
    template: DAILY_AVERAGE_TEMPLATE,
    sql: "select * from public.query_daily_average($1::date, $2::date)",
    args: dateRangeArgs,
  },
  [RANGE_COMPARISON_TEMPLATE.id]: {
    fn: "query_range_comparison",
    template: RANGE_COMPARISON_TEMPLATE,
    sql:
      "select * from public.query_range_comparison(" +
      "$1::date, $2::date, $3::date, $4::date)",
    args: (params) => [
      String(params.range1_from),
      String(params.range1_to),
      String(params.range2_from),
      String(params.range2_to),
    ],
  },
  [TOP_K_BY_NUTRIENT_TEMPLATE.id]: {
    fn: "query_top_k_by_nutrient",
    template: TOP_K_BY_NUTRIENT_TEMPLATE,
    sql:
      "select * from public.query_top_k_by_nutrient(" +
      "$1::date, $2::date, $3::text, $4::integer)",
    args: (params) => [
      String(params.date_from),
      String(params.date_to),
      String(params.nutrient),
      Number(params.k),
    ],
  },
};

/** Function names this runner calls; exported so tests can pin the surface. */
export const LOCAL_QUERY_FUNCTIONS: readonly string[] = Object.values(
  LOCAL_TEMPLATES,
).map((spec) => spec.fn);

/**
 * A `setof jsonb` function returns one JSON object per row, under a column named
 * after the function. The cloud runner's RPC gives the inner object directly, so
 * unwrap it to keep observations identical across the two runners.
 */
function unwrapJsonbRow(
  templateId: string,
  row: Record<string, unknown>,
): ObservationRow {
  const values = Object.values(row);
  const value = values[0];
  if (
    values.length !== 1 ||
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    throw new Error(
      `Query template ${templateId} returned a row that is not a jsonb object`,
    );
  }
  return value as ObservationRow;
}

/**
 * Create the desktop QueryRunner.
 *
 * The `userId` argument of the port is intentionally unused: identity is the
 * `app.user_id` session setting (seeded by `openLocalDatabase`, switched by
 * `withSubject`), which is the local equivalent of the Supabase session client's
 * JWT. The port argument is still part of the interface because the harness
 * binds it — it just never becomes SQL.
 */
export function createLocalQueryRunner(
  db: PGlite,
  catalog: Catalog,
): QueryRunner {
  const memoryFallback = createInMemoryQueryRunner(catalog);

  return async (templateId, params, userId) => {
    if (templateId === FOOD_LOOKUP_TEMPLATE.id) {
      return memoryFallback(templateId, params, userId);
    }

    const spec = LOCAL_TEMPLATES[templateId];
    if (!spec) {
      throw new Error(`Unknown template: ${templateId}`);
    }

    let rawRows: Record<string, unknown>[];
    try {
      const result = await withRole(db, "authenticated", () =>
        db.query<Record<string, unknown>>(spec.sql, [...spec.args(params)]),
      );
      rawRows = result.rows;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Query template ${templateId} failed: ${detail}`, {
        cause: error,
      });
    }

    const rows = rawRows.map((row) => unwrapJsonbRow(templateId, row));
    const truncated = rows.length > MAX_OBSERVATION_ROWS;
    const capped = truncated ? rows.slice(0, MAX_OBSERVATION_ROWS) : rows;

    return {
      templateId,
      columns: spec.template.resultSchema,
      rows: capped,
      rowCount: capped.length,
      truncated,
    };
  };
}

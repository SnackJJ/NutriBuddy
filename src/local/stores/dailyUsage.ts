// Local DailyUsageReader (ticket D6): one aggregate over `turns` (migration 0011).
//
// The cloud reader (`src/lib/dailyUsage.ts`) pages because PostgREST caps a
// response at `max_rows`; the local database is one connection with one owner,
// so the same question is a single `count(*) + sum(cost_usd)` — no pagination,
// no second cost aggregation. The semantics it preserves are the ones the quota
// gate reads:
//
//   * a "turn" is a `turns` row started at or after the UTC day start, finished
//     or not (a refusal never creates a row, so it cannot feed its own counter);
//   * `cost_usd` is filled only on `turn_end`, so an in-flight turn counts as one
//     turn and zero dollars — the documented deliberate under-count;
//   * the read is user-bound: RLS hides other subjects, and the explicit
//     `user_id = $1` filter mirrors the cloud query (the reader is built with a
//     session client, not the service role).

import type { PGlite } from "@electric-sql/pglite";
import {
  DailyUsageReadError,
  type DailyUsageReader,
} from "../../lib/dailyUsage";
import type { DailyUsage } from "../../lib/quota";
import { withRole, withSubject } from "../db/roles";
import { errorMessage } from "./errors";

export interface LocalDailyUsageOptions {
  readonly db: PGlite;
  /** Bound subject — the local equivalent of the session-scoped client. */
  readonly userId: string;
}

const USAGE_SQL = `
  select count(*)::int as turns,
         coalesce(sum(cost_usd), 0) as cost_usd
    from public.turns
   where user_id = $1
     and started_at >= $2::timestamptz
`;

/** Same tolerance as the cloud reader: NULL means unpriced, never negative. */
function toCostUsd(value: unknown): number {
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.length > 0
        ? Number(value)
        : Number.NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function createLocalDailyUsageReader(
  options: LocalDailyUsageOptions,
): DailyUsageReader {
  const { db } = options;
  const boundUserId = options.userId;

  return {
    async readDailyUsage(userId: string, dayStart: Date): Promise<DailyUsage> {
      try {
        const result = await withSubject(db, boundUserId, () =>
          withRole(db, "authenticated", () =>
            db.query<{ turns: unknown; cost_usd: unknown }>(USAGE_SQL, [
              userId,
              dayStart.toISOString(),
            ]),
          ),
        );
        const row = result.rows[0];
        return {
          turns: Number(row?.turns ?? 0),
          costUsd: toCostUsd(row?.cost_usd),
        };
      } catch (error) {
        throw new DailyUsageReadError(`readDailyUsage: ${errorMessage(error)}`);
      }
    },
  };
}

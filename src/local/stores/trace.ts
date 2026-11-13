// Local TraceStore (ticket D6): the authoritative turn stream on PGlite.
//
// Parity with `src/harness/supabaseTraceStore.ts` is the contract — one write per
// event through migration 0011's `append_turn_event`, which creates the turn row
// on `turn_start`, finalizes it on `turn_end`, and is idempotent on
// `(turn_id, seq)`:
//
//   * writes run as `service_role` because the RPC's EXECUTE is granted to it
//     alone and the tables carry no insert grant for clients (0011) — the same
//     door the cloud route opens with its service client;
//   * reads run as `authenticated` with `app.user_id` bound to the store's user,
//     so RLS (and the explicit `user_id` filter, mirroring the cloud store) hides
//     another user's turn — the replay endpoint relies on that being
//     indistinguishable from "empty";
//   * the SQLSTATE is surfaced on `TraceStoreError.code`, because the contract
//     asserts on 23514 / 22P02 / 23503 rather than on message text;
//   * a local connection has no transport, so every failure is terminal: the
//     event is not in the database, `persistFailed` flips, and the error is
//     thrown (the cloud store's single retry only exists for transport faults).

import type { PGlite } from "@electric-sql/pglite";
import type { AnyTurnEvent } from "../../harness/turn";
import {
  TraceStoreError,
  type TraceStore,
  type TurnMeta,
  type TurnSummary,
} from "../../harness/traceStore";
import { TURN_COLUMNS, toTurnSummary } from "../../harness/supabaseTraceStore";
import { withRole, withSubject } from "../db/roles";
import { errorCode, errorMessage } from "./errors";

export interface LocalTraceStoreOptions {
  readonly db: PGlite;
  /** Bound subject — the local equivalent of the session user the store writes. */
  readonly userId: string;
  /** Turn id (a UUID: the column is `uuid`). */
  readonly turnId: string;
  /** Metadata the event stream does not carry (the RPC's `p_meta`). */
  readonly meta?: TurnMeta;
  /** Structured log for a given-up write; optional so tests stay silent. */
  readonly log?: (
    message: string,
    detail: Readonly<Record<string, unknown>>,
  ) => void;
}

const APPEND_RPC =
  "select public.append_turn_event($1::uuid, $2::uuid, $3::jsonb, $4::jsonb)";

/** Mirrors the cloud store: camelCase keys because the RPC reads `p_meta->>'appVersion'`. */
function metaPayload(meta: TurnMeta | undefined): Record<string, string> {
  const payload: Record<string, string> = {};
  if (meta?.appVersion) payload.appVersion = meta.appVersion;
  if (meta?.sourceVersion) payload.sourceVersion = meta.sourceVersion;
  if (meta?.skillId) payload.skillId = meta.skillId;
  if (meta?.skillVersion) payload.skillVersion = meta.skillVersion;
  return payload;
}

export class LocalTraceStore implements TraceStore {
  readonly turnId: string;

  private readonly db: PGlite;
  private readonly userId: string;
  private readonly meta: TurnMeta | undefined;
  private readonly log:
    | ((message: string, detail: Readonly<Record<string, unknown>>) => void)
    | undefined;
  private failed = false;

  constructor(options: LocalTraceStoreOptions) {
    this.db = options.db;
    this.userId = options.userId;
    this.turnId = options.turnId;
    this.meta = options.meta;
    this.log = options.log;
  }

  get persistFailed(): boolean {
    return this.failed;
  }

  async append(event: AnyTurnEvent): Promise<void> {
    try {
      await withSubject(this.db, this.userId, () =>
        withRole(this.db, "service_role", () =>
          this.db.query(APPEND_RPC, [
            this.turnId,
            this.userId,
            JSON.stringify(event),
            JSON.stringify(metaPayload(this.meta)),
          ]),
        ),
      );
    } catch (error) {
      const code = errorCode(error) ?? "XX000";
      this.failed = true;
      this.log?.("trace write given up; the event is not in the database", {
        turnId: this.turnId,
        seq: event.seq,
        code,
        message: errorMessage(error),
      });
      throw new TraceStoreError(
        code,
        `append: ${errorMessage(error)} (seq ${event.seq})`,
      );
    }
  }

  async listByTurn(turnId: string, sinceSeq?: number): Promise<AnyTurnEvent[]> {
    const params: unknown[] = [this.userId, turnId];
    let sql =
      "select payload from public.turn_events where user_id = $1 and turn_id = $2";
    if (sinceSeq !== undefined) {
      sql += " and seq > $3";
      params.push(sinceSeq);
    }
    sql += " order by seq asc";

    try {
      const result = await this.read<{ payload: unknown }>(sql, params);
      return result.rows.map((row) => row.payload as AnyTurnEvent);
    } catch (error) {
      throw this.readError(error, "listByTurn");
    }
  }

  async listTurns(limit: number): Promise<TurnSummary[]> {
    try {
      const result = await this.read<Record<string, unknown>>(
        `select ${TURN_COLUMNS}
           from public.turns
          where user_id = $1
          order by started_at desc
          limit $2`,
        [this.userId, Math.max(0, limit)],
      );
      return result.rows.map((row) => toTurnSummary(row));
    } catch (error) {
      throw this.readError(error, "listTurns");
    }
  }

  async findTurn(turnId: string): Promise<TurnSummary | undefined> {
    try {
      const result = await this.read<Record<string, unknown>>(
        `select ${TURN_COLUMNS}
           from public.turns
          where user_id = $1 and id = $2`,
        [this.userId, turnId],
      );
      const row = result.rows[0];
      return row ? toTurnSummary(row) : undefined;
    } catch (error) {
      throw this.readError(error, "findTurn");
    }
  }

  /** Reads are user-bound: authenticated + the store's subject (RLS is the rule). */
  private async read<T>(
    sql: string,
    params: readonly unknown[],
  ): Promise<{ readonly rows: T[] }> {
    return withSubject(this.db, this.userId, () =>
      withRole(this.db, "authenticated", () =>
        this.db.query<T>(sql, [...params]),
      ),
    );
  }

  private readError(error: unknown, operation: string): TraceStoreError {
    return new TraceStoreError(
      errorCode(error) ?? "XX000",
      `${operation}: ${errorMessage(error)}`,
    );
  }
}

export function createLocalTraceStore(
  options: LocalTraceStoreOptions,
): LocalTraceStore {
  return new LocalTraceStore(options);
}

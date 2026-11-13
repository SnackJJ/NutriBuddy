// D6: the local TraceStore against migration 0011.
//
// The shared contract suite in tests/helpers/traceStoreContract.ts is the hard
// acceptance and is run unmodified. It was written for the in-memory store, whose
// ids are opaque strings ("turn-1", "user-A"), while the real columns are
// `uuid`; the fixture below therefore maps labels to deterministic UUIDs at the
// boundary (and maps summaries back for assertions). That translation lives in
// the test, not in the store: production ids are already UUIDs
// (`randomUUID()` in the chat route, the auth subject here).

import { createHash } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { TraceStore } from "@/harness/traceStore";
import { turnEnd, turnStart } from "../../helpers/traceStore";
import {
  runTraceStoreContract,
  type TraceStoreFixture,
} from "../../helpers/traceStoreContract";
import {
  openLocalDatabase,
  withRole,
  withSubject,
  type LocalDatabase,
} from "@/local/db";
import { createLocalTraceStore } from "@/local/stores";

/** Deterministic UUID for a contract label (v4-shaped; PG only needs validity). */
function uuidForLabel(label: string): string {
  const hash = createHash("sha256").update(label).digest("hex");
  const variant = ((parseInt(hash[16], 16) & 0x3) | 0x8).toString(16);
  return (
    `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}` +
    `-${variant}${hash.slice(17, 20)}-${hash.slice(20, 32)}`
  );
}

let local: LocalDatabase;
const labelByUuid = new Map<string, string>();

function idForLabel(label: string): string {
  const uuid = uuidForLabel(label);
  labelByUuid.set(uuid, label);
  return uuid;
}

function labelFor(uuid: string): string {
  return labelByUuid.get(uuid) ?? uuid;
}

/**
 * A TraceStore whose public ids are contract labels, delegating to a real local
 * store whose ids are UUIDs.
 */
function labelledStore(userIdLabel: string, turnIdLabel: string): TraceStore {
  const inner = createLocalTraceStore({
    db: local.db,
    userId: idForLabel(userIdLabel),
    turnId: idForLabel(turnIdLabel),
    meta: { appVersion: "1.0.0" },
  });

  return {
    get turnId() {
      return turnIdLabel;
    },
    get persistFailed() {
      return inner.persistFailed;
    },
    append: (event) => inner.append(event),
    listByTurn: (turnId, sinceSeq) =>
      inner.listByTurn(idForLabel(turnId), sinceSeq),
    listTurns: async (limit) =>
      (await inner.listTurns(limit)).map((summary) => ({
        ...summary,
        turnId: labelFor(summary.turnId),
        userId: labelFor(summary.userId),
      })),
    findTurn: async (turnId) => {
      const summary = await inner.findTurn(idForLabel(turnId));
      return summary
        ? {
            ...summary,
            turnId: labelFor(summary.turnId),
            userId: labelFor(summary.userId),
          }
        : undefined;
    },
  };
}

function traceFixture(): TraceStoreFixture {
  return {
    store: labelledStore("user-A", "turn-1"),
    userId: "user-A",
    turnId: "turn-1",
    otherUser: (userId, turnId) => labelledStore(userId, turnId),
  };
}

beforeAll(async () => {
  local = await openLocalDatabase();
  // turns.user_id is a foreign key into auth.users (migration 0011/0016).
  for (const label of ["user-A", "user-B"]) {
    await local.db.query("insert into auth.users (id) values ($1)", [
      uuidForLabel(label),
    ]);
  }
}, 60_000);

beforeEach(async () => {
  // The in-memory contract fixture gets a fresh database per test; the local one
  // has one connection, so the same isolation is a truncate. auth.users stays,
  // because the contract reuses the same two subject labels in every test.
  await local.db.query("truncate public.turn_events, public.turns");
});

afterAll(async () => {
  await local.close();
});

// ── the shared contract (unmodified) ─────────────────────────────────────

runTraceStoreContract("LocalTraceStore", traceFixture);

// ── local-only assertions ────────────────────────────────────────────────

describe("LocalTraceStore (local specifics)", () => {
  it("stamps p_meta.appVersion onto the turn row, like the cloud RPC", async () => {
    const store = labelledStore("user-A", "turn-meta");
    await store.append(turnStart(0));
    const summary = (await store.listTurns(50)).find(
      (candidate) => candidate.turnId === "turn-meta",
    );
    expect(summary?.appVersion).toBe("1.0.0");
  });

  it("RLS: another subject cannot read the turn or its events", async () => {
    const store = labelledStore("user-A", "turn-rls");
    await store.append(turnStart(0));
    await store.append(turnEnd(1, { seconds: 1 }));

    const turnUuid = idForLabel("turn-rls");
    const outsider = idForLabel("user-B");

    const counts = await withSubject(local.db, outsider, () =>
      withRole(local.db, "authenticated", () =>
        local.db.query<{ turns: number; events: number }>(
          `select
             (select count(*)::int from public.turns where id = $1) as turns,
             (select count(*)::int from public.turn_events where turn_id = $1) as events`,
          [turnUuid],
        ),
      ),
    );
    expect(counts.rows[0]).toEqual({ turns: 0, events: 0 });
  });

  it("keeps the write door closed: authenticated cannot call append_turn_event", async () => {
    const turnUuid = idForLabel("turn-denied");
    const subject = idForLabel("user-A");
    await withSubject(local.db, subject, async () => {
      await expect(
        withRole(local.db, "authenticated", () =>
          local.db.query(
            'select public.append_turn_event($1::uuid, $2::uuid, \'{"type":"turn_start","seq":0,"schema":"1.0.0","timestamp":"2026-07-26T10:00:00.000Z","input":{"tag":"utterance"}}\'::jsonb, \'{}\'::jsonb)',
            [turnUuid, subject],
          ),
        ),
      ).rejects.toMatchObject({ code: "42501" });
    });
  });
});

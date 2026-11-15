// D10b acceptance: the host routes run end to end on the local PGlite host.
//
// These are not store tests (tests/local/stores) and not seam tests (tests/host):
// they drive the *routes* through `createLocalPorts` with a scripted model
// adapter, on a real in-memory PGlite database, and assert the things a desktop
// user would see: a proposal that becomes a meal row, a `today` payload read from
// the local ledger, a trace in the `turns` table, and a retrieval outage that
// degrades instead of failing the turn.
//
// The scripted adapter style is copied from tests/turn.test.ts and
// src/eval/stubAdapter.ts: a `ModelAdapter` whose `generate` returns a canned
// sequence. Nothing here reaches the network.
//
// Serial by construction (one PGlite instance, one `openLocalDatabase`, tests run
// in file order): the WASM Postgres peaks around a gigabyte, so a second parallel
// instance in the same file is the OOM this file must not cause.
//
// The schema itself is not replayed here. Vitest's globalSetup dumps one migrated
// data directory, and this open loads that tarball. Replaying 20 migrations in
// every file at once is what blew the 10s hook budget.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createCatalog, SEED_FOODS, type Catalog } from "@/catalog";
import type { AnyTurnEvent } from "@/harness/turn";
import type { ModelAdapter, ModelResponse } from "@/harness/types";
import { chat } from "@/host/routes/chat";
import { today } from "@/host/routes/today";
import {
  LOCAL_SUBJECT_ID,
  openLocalDatabase,
  type LocalDatabase,
} from "@/local/db";
import { createLocalPorts, type LocalPortsOptions } from "@/local/ports";
import {
  createLocalMealLogStore,
  createLocalMemoryStore,
  createLocalTraceStore,
} from "@/local/stores";

let local: LocalDatabase;
let catalog: Catalog;

/**
 * Supabase keys this process had before the suite started.
 *
 * They are removed for the whole suite and restored afterwards. Deleting rather
 * than merely asserting they are absent makes the suite prove independence even
 * on a developer machine whose shell exports a Supabase project — the desktop
 * build must not need them either way.
 */
const savedSupabaseEnv = new Map<string, string>();

function supabaseEnvKeys(): string[] {
  return Object.keys(process.env).filter((key) => /supabase/i.test(key));
}

beforeAll(async () => {
  for (const key of supabaseEnvKeys()) {
    const value = process.env[key];
    if (value !== undefined) savedSupabaseEnv.set(key, value);
    delete process.env[key];
  }
  catalog = createCatalog(SEED_FOODS);
  local = await openLocalDatabase();
});

afterAll(async () => {
  await local?.close();
  for (const [key, value] of savedSupabaseEnv) process.env[key] = value;
});

beforeEach(async () => {
  // One database, several scenarios: clear the user's rows between tests so each
  // assertion describes exactly the turn it drove. Corpus tables are untouched.
  await local.db.exec(
    "truncate table public.turn_events, public.turns, public.meal_logs, " +
      "public.proposals, public.user_profile restart identity cascade",
  );
});

// ── helpers ───────────────────────────────────────────────────────────────

function chatRequest(body: unknown): Request {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

type Frame = Record<string, unknown>;

async function framesOf(response: Response): Promise<Frame[]> {
  return (await response.text())
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Frame);
}

function frame(frames: readonly Frame[], type: string): Frame | undefined {
  return frames.find((candidate) => candidate.type === type);
}

/** Routes a meal log through meal_logger, then submits. Counts every generate. */
function loggingAdapter(): { adapter: ModelAdapter; calls: () => number } {
  let index = 0;
  return {
    calls: () => index,
    adapter: {
      async generate(request) {
        index += 1;
        const system = request.messages
          .filter((message) => message.role === "system")
          .map((message) => message.content)
          .join("\n");
        const tools = request.messages
          .filter((message) => message.role === "tool")
          .map((message) => message.content)
          .join("\n");
        const names = new Set((request.tools ?? []).map((tool) => tool.function.name));
        const tool = (name: string, args: Record<string, unknown>): ModelResponse => ({
          content: "",
          stop: false,
          toolCalls: [{ id: name, name, args }],
        });
        if (names.has("plan_turn")) {
          return tool("plan_turn", {
            mode: "delegate",
            delegates: [{ agent: "meal_logger", brief: "log 200g chicken breast for lunch" }],
          });
        }
        if (system.includes("You are the meal_logger")) {
          if (!tools.includes("proposal_id")) {
            return tool("log_meal", { food_name: "chicken breast", portion_g: 200, meal_type: "lunch" });
          }
          const proposalId = /"proposal_id":"([^"]+)"/.exec(tools)?.[1] ?? "p";
          const grams = /"factId":"(f\d+)","value":200,"unit":"g"/.exec(tools)?.[1];
          return tool("return_artifact", {
            summary: "chicken breast 200 g",
            uncertainties: [],
            proposals: [
              {
                proposalId,
                foodId: "food-chicken-001",
                foodName: "chicken breast",
                portionG: 200,
                mealType: "lunch",
                factIds: grams ? [grams] : [],
              },
            ],
          });
        }
        return tool("submit_answer", {
          prose: "Logged chicken breast.",
          foodRefs: [],
          ruleRefs: [],
        });
      },
    },
  };
}

/** A model adapter that replays `responses` in order and rejects extra calls. */
function scriptedAdapter(responses: readonly ModelResponse[]): {
  adapter: ModelAdapter;
  calls: () => number;
} {
  let index = 0;
  return {
    adapter: {
      async generate() {
        const next = responses[index];
        index += 1;
        if (!next) {
          throw new Error(`scripted adapter: unexpected model call #${index}`);
        }
        return next;
      },
    },
    calls: () => index,
  };
}

function portsFor(
  overrides: Partial<LocalPortsOptions> = {},
): ReturnType<typeof createLocalPorts> {
  return createLocalPorts({ db: local.db, catalog, ...overrides });
}

async function traceEvents(turnId: string): Promise<AnyTurnEvent[]> {
  const store = createLocalTraceStore({
    db: local.db,
    userId: LOCAL_SUBJECT_ID,
    turnId,
  });
  return store.listByTurn(turnId);
}

// ── 1. chat: utterance → write_proposal → confirm → meal_logs ─────────────

describe("chat route on the local host", () => {
  it("commits a confirmed proposal into the local meal ledger, end to end", async () => {
    const { adapter, calls } = loggingAdapter();
    const ports = portsFor({ createModelAdapter: () => adapter });

    // ── utterance: the proposal-only write path ──────────────────────────
    const utterance = await chat(
      chatRequest({ message: "log 200g chicken breast for lunch" }),
      ports,
    );
    expect(utterance.status).toBe(200);

    const utteranceFrames = await framesOf(utterance);
    const meta = frame(utteranceFrames, "turn_meta") as
      | { turnId: string }
      | undefined;
    expect(meta?.turnId).toBeTruthy();

    const terminal = utteranceFrames.at(-1)!;
    expect(terminal.type).toBe("terminal");
    expect(terminal.stopReason).toBe("write_proposal");

    const proposal = terminal.proposal as
      | {
          proposalId: string;
          foodName: string;
          portionG: number;
          kcal: number;
          status?: string;
        }
      | undefined;
    expect(proposal).toBeDefined();
    expect(proposal!.foodName).toBe("chicken breast");
    expect(proposal!.portionG).toBe(200);
    // 165 kcal / 100 g in the seed catalog, computed server-side.
    expect(proposal!.kcal).toBe(330);
    expect(calls()).toBeGreaterThanOrEqual(2);

    // The proposal exists and nothing was written to the ledger yet.
    const storedProposal = await local.db.query<{ status: string }>(
      "select status from public.proposals where id = $1",
      [proposal!.proposalId],
    );
    expect(storedProposal.rows[0]?.status).toBe("proposed");

    const mealsBeforeConfirm = await local.db.query<{ count: number }>(
      "select count(*)::int as count from public.meal_logs",
    );
    expect(mealsBeforeConfirm.rows[0]?.count).toBe(0);

    // The turn was persisted: `turns` row + its event stream, read back through
    // the local TraceStore (the desktop's trace reader).
    const utteranceEvents = await traceEvents(meta!.turnId);
    expect(utteranceEvents.length).toBeGreaterThan(0);
    expect(utteranceEvents[0]?.type).toBe("turn_start");
    expect(utteranceEvents.at(-1)?.type).toBe("turn_end");
    const reader = createLocalTraceStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
      turnId: meta!.turnId,
    });
    const summary = await reader.findTurn(meta!.turnId);
    expect(summary).toBeDefined();
    expect(summary!.userId).toBe(LOCAL_SUBJECT_ID);

    // ── proposal_confirm: the commit short-circuit ───────────────────────
    const confirm = await chat(
      chatRequest({
        tag: "proposal_confirm",
        proposalId: proposal!.proposalId,
        confirmed: true,
      }),
      ports,
    );
    expect(confirm.status).toBe(200);

    const confirmFrames = await framesOf(confirm);
    const confirmMeta = frame(confirmFrames, "turn_meta") as
      | { turnId: string }
      | undefined;
    expect(confirmMeta?.turnId).toBeTruthy();

    const confirmTerminal = confirmFrames.at(-1)!;
    expect(confirmTerminal.type).toBe("terminal");
    expect(confirmTerminal.commit).toMatchObject({
      proposalId: proposal!.proposalId,
    });
    const commit = confirmTerminal.commit as {
      proposalId: string;
      mealLogId: number;
    };
    expect(typeof commit.mealLogId).toBe("number");

    // The ledger row is in the local database, carrying the committed nutrition.
    const meals = await local.db.query<{
      user_id: string;
      food_name: string;
      portion_g: unknown;
      meal_type: string;
      kcal: unknown;
      protein_g: unknown;
      proposal_id: string;
    }>(
      "select user_id, food_name, portion_g, meal_type, kcal, protein_g, proposal_id " +
        "from public.meal_logs where proposal_id = $1",
      [proposal!.proposalId],
    );
    expect(meals.rows).toHaveLength(1);
    expect(meals.rows[0]).toMatchObject({
      user_id: LOCAL_SUBJECT_ID,
      food_name: "chicken breast",
      meal_type: "lunch",
      proposal_id: proposal!.proposalId,
    });
    expect(Number(meals.rows[0]!.portion_g)).toBe(200);
    expect(Number(meals.rows[0]!.kcal)).toBe(330);
    expect(Number(meals.rows[0]!.protein_g)).toBe(62);

    const committedProposal = await local.db.query<{ status: string }>(
      "select status from public.proposals where id = $1",
      [proposal!.proposalId],
    );
    expect(committedProposal.rows[0]?.status).toBe("committed");

    // Both turns left a trace behind.
    const confirmEvents = await traceEvents(confirmMeta!.turnId);
    expect(confirmEvents.length).toBeGreaterThan(0);
    expect(confirmEvents.at(-1)?.type).toBe("turn_end");

    const turnCount = await local.db.query<{ count: number }>(
      "select count(*)::int as count from public.turns",
    );
    expect(turnCount.rows[0]?.count).toBe(2);
  });
});

// ── 2. today: totals and targets come from the local ledger ───────────────

describe("today route on the local host", () => {
  it("answers with totals and targets read from the local database", async () => {
    // Seed through the same stores the routes use, so the fixture cannot drift
    // from the code path under test.
    const profileStore = createLocalMemoryStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });
    await profileStore.updateProfile(LOCAL_SUBJECT_ID, {
      kcalTarget: 2000,
      proteinTargetG: 150,
      fatTargetG: 60,
      carbsTargetG: 250,
    });

    const mealLogStore = createLocalMealLogStore({
      db: local.db,
      userId: LOCAL_SUBJECT_ID,
    });
    await mealLogStore.insert({
      userId: LOCAL_SUBJECT_ID,
      foodName: "oatmeal with milk",
      portionG: 250,
      mealType: "breakfast",
      kcal: 450,
      proteinG: 30,
      fatG: 10,
      carbsG: 50,
      proposalId: "proposal-today-fixture",
      foodId: "food-oatmeal-fixture",
      matchType: "exact",
      allergenTags: [],
    });

    const ports = portsFor();
    const response = await today(
      new Request("http://localhost/api/today"),
      ports,
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      date: string;
      consumed: {
        kcal: number;
        proteinG: number;
        fatG: number;
        carbsG: number;
      };
      targets: {
        kcalTarget: number | null;
        proteinTargetG: number | null;
        fatTargetG: number | null;
        carbsTargetG: number | null;
      };
      remaining: {
        kcal: number | null;
        proteinG: number | null;
        fatG: number | null;
        carbsG: number | null;
      };
      mealCount: number;
    };

    // Not the in-memory fallback and not a mock: these are the inserted row's
    // numbers, aggregated by migration 0008's query_daily_totals on PGlite.
    expect(body.consumed).toEqual({
      kcal: 450,
      proteinG: 30,
      fatG: 10,
      carbsG: 50,
    });
    expect(body.targets).toEqual({
      kcalTarget: 2000,
      proteinTargetG: 150,
      fatTargetG: 60,
      carbsTargetG: 250,
    });
    expect(body.remaining).toEqual({
      kcal: 1550,
      proteinG: 120,
      fatG: 50,
      carbsG: 200,
    });
    expect(body.mealCount).toBe(1);
  });
});

// ── 3. retrieval without an embedder is a labelled degradation ────────────

describe("retrieval without an embedder", () => {
  it("reports unavailable provenance and still completes the turn", async () => {
    const { adapter } = scriptedAdapter([
      {
        content: "",
        stop: false,
        toolCalls: [{ id: "plan", name: "plan_turn", args: { mode: "direct" } }],
      },
      {
        content: "Vitamin D is important for calcium absorption and bone health.",
        stop: true,
      },
    ]);
    // No `embed`: D9's WASM embedder is not wired on this host yet.
    const ports = portsFor({ createModelAdapter: () => adapter });

    const request = chatRequest({
      message: "Why is vitamin D important for health?",
    });
    const session = await ports.resolveSession(request);
    expect(session).toBeDefined();

    const scoped = ports.createScoped(session!);
    const retrieval = await scoped.retrieveForTurn(
      "Why is vitamin D important for health?",
      "corpus-test-version",
    );

    // Labelled, not silent: no block, no section ids, and the reason recorded.
    expect(retrieval.text).toBeUndefined();
    expect(retrieval.sectionIds).toEqual([]);
    expect(retrieval.provenance.degraded).toBe("unavailable");
    expect(retrieval.provenance.sourceVersion).toBe("corpus-test-version");
    expect(retrieval.provenance.hits).toEqual([]);

    // The turn still finishes with a terminal event and a persisted trace.
    // The route passes the *loaded* corpus version, so an empty corpus still
    // stamps its (deterministic) version rather than the empty string.
    const loaded = await ports.loadPinnedEvidence();
    const corpusVersion = loaded?.evidence.evidenceSet.sourceVersion ?? "";
    const response = await chat(request, ports);
    expect(response.status).toBe(200);
    const frames = await framesOf(response);
    expect(frames.at(-1)?.type).toBe("terminal");
    expect(frames.at(-1)?.stopReason).toBe("end_turn");

    const meta = frame(frames, "turn_meta") as { turnId: string };
    const events = await traceEvents(meta.turnId);
    const start = events.find((event) => event.type === "turn_start") as
      | { retrieval?: { degraded?: string; sourceVersion?: string } }
      | undefined;
    expect(start?.retrieval?.degraded).toBe("unavailable");
    expect(start?.retrieval?.sourceVersion).toBe(corpusVersion);
  });
});

// ── 4. no Supabase environment, fixed session, missing factory guidance ───

describe("local host independence", () => {
  it("needs no SUPABASE environment variable to serve a turn and today", async () => {
    expect(supabaseEnvKeys()).toEqual([]);

    const { adapter } = scriptedAdapter([
      { content: "A boiled egg has about 6 g of protein.", stop: true },
    ]);
    const ports = portsFor({ createModelAdapter: () => adapter });

    const session = await ports.resolveSession(
      new Request("http://localhost/api/chat"),
    );
    expect(session?.userId).toBe(LOCAL_SUBJECT_ID);
    // The local token is opaque, so the subject assert is a no-op — not a throw.
    expect(() => ports.assertSessionSubject(session!)).not.toThrow();

    const chatResponse = await chat(
      chatRequest({ message: "how much protein is in an egg?" }),
      ports,
    );
    expect(chatResponse.status).toBe(200);
    expect((await framesOf(chatResponse)).at(-1)?.type).toBe("terminal");

    const todayResponse = await today(
      new Request("http://localhost/api/today"),
      ports,
    );
    expect(todayResponse.status).toBe(200);

    // Nothing in the host or the routes reached for a Supabase variable.
    expect(supabaseEnvKeys()).toEqual([]);
  });

  it("refuses to build a model adapter without the injected factory, naming the source", () => {
    const ports = portsFor();
    expect(() => ports.createModelAdapter()).toThrow(/desktop\/secrets\.ts/);
  });
});

// ── 5. a pinned-evidence failure is retried, not cached (D13 review) ─────

describe("pinned evidence failure handling", () => {
  it("does not cache a failed pinned-evidence load", async () => {
    let attempts = 0;
    const failingDb = {
      query: async () => {
        attempts += 1;
        throw new Error("database temporarily unavailable");
      },
      exec: async () => {
        attempts += 1;
        throw new Error("database temporarily unavailable");
      },
    } as unknown as LocalDatabase["db"];

    const ports = createLocalPorts({ db: failingDb, catalog });

    expect(await ports.loadPinnedEvidence()).toBeNull();
    expect(await ports.loadPinnedEvidence()).toBeNull();

    // Two separate attempts: a cached `null` would leave attempts at 1 and
    // disable citations for the life of the process after one cold-start fault.
    expect(attempts).toBeGreaterThanOrEqual(2);
  });
});

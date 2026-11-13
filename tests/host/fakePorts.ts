// Fake HostPorts for the D10a host tests.
//
// The point of these fakes is negative: nothing here imports Supabase, a
// database client or an environment variable. If a route reaches for one of
// those instead of the port it was given, the test fails by not compiling or by
// the call never happening. `tests/host/ports.test.ts` drives chat/today/profile
// through this object; `tests/host/chat.route.test.ts` uses it for the NDJSON
// contract.

import { loadConfiguredCatalog } from "@/catalog";
import type { Catalog } from "@/catalog/catalog";
import {
  ALL_QUERY_TEMPLATES,
  createQueryCatalog,
  type Observation,
  type QueryRunner,
} from "@/catalog/queryCatalog";
import type { AnyTurnEvent, TurnRetrieval } from "@/harness/turn";
import type { TraceStore, TurnSummary } from "@/harness/traceStore";
import type {
  MealLogEntry,
  MealLogStore,
  Proposal,
  ProposalInput,
  ProposalStore,
} from "@/harness/logMeal";
import type { ModelAdapter, ModelRequest } from "@/harness/types";
import type { LoadedEvidence } from "@/evidence/registry";
import type { RetrievalEvidence } from "@/evidence/retrievalContext";
import type { DailyUsageReader } from "@/lib/dailyUsage";
import type { MemoryStore, UserProfile } from "@/lib/memoryStore";
import { QUOTA_DEFAULT_LIMITS, type QuotaLimits } from "@/lib/quota";
import { buildTurnCostBounds } from "@/lib/turnCostEstimate";
import type {
  HostPorts,
  HostSession,
  ScopedPorts,
  UserSafetyPorts,
} from "@/host/ports";

const NOW = "2026-01-01T00:00:00.000Z";

export function fakeProfile(overrides: Partial<UserProfile> = {}): UserProfile {
  return {
    userId: "user-1",
    allergies: [],
    medications: [],
    goalType: null,
    proteinTargetG: null,
    kcalTarget: null,
    fatTargetG: null,
    carbsTargetG: null,
    heightCm: null,
    weightKg: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  };
}

export function emptyObservation(templateId: string): Observation {
  return { templateId, columns: [], rows: [], rowCount: 0, truncated: false };
}

export interface FakeHostOptions {
  /** `null` simulates an unauthenticated request. Default: user-1. */
  readonly session?: HostSession | null;
  readonly profile?: UserProfile | null;
  readonly catalog?: Catalog;
  readonly quotaLimits?: QuotaLimits;
  readonly dailyUsage?: { turns: number; costUsd: number };
  /** The `daily_totals` observation `/api/today` will read. */
  readonly dailyTotals?: Observation;
  readonly model?: ModelAdapter;
  readonly pinnedEvidence?: LoadedEvidence | null;
  readonly safety?: UserSafetyPorts;
  readonly trace?: TraceStore;
  /** Run when the route calls `assertSessionSubject`; throw to simulate a bad token. */
  readonly assertSession?: (session: HostSession) => void;
}

export interface FakeTrace {
  store: TraceStore;
  events: AnyTurnEvent[];
}

export interface FakeHost {
  ports: HostPorts;
  scoped: ScopedPorts;
  trace: FakeTrace;
  state: {
    readonly session: HostSession | null;
    profile: UserProfile | null;
    proposals: Map<string, Proposal>;
  };
  calls: {
    readonly resolveSession: Request[];
    readonly modelRequests: ModelRequest[];
  };
}

function createFakeTrace(turnId = "turn-1"): FakeTrace {
  const events: AnyTurnEvent[] = [];
  const store: TraceStore = {
    turnId,
    persistFailed: false,
    async append(event) {
      events.push(event);
    },
    async listByTurn(_turnId, sinceSeq) {
      return events.filter((event) => event.seq > (sinceSeq ?? -1));
    },
    async findTurn(_turnId): Promise<TurnSummary | undefined> {
      return undefined;
    },
    async listTurns(_limit): Promise<TurnSummary[]> {
      return [];
    },
  };
  return { store, events };
}

const NO_RETRIEVAL: RetrievalEvidence = {
  sectionIds: [],
  provenance: { sourceVersion: "", hits: [], degraded: "unavailable" },
};

export function createFakeHost(options: FakeHostOptions = {}): FakeHost {
  const catalog = options.catalog ?? loadConfiguredCatalog();
  const queryCatalog = createQueryCatalog(ALL_QUERY_TEMPLATES);
  const trace = createFakeTrace();

  const state = {
    session:
      options.session === undefined ? ({ userId: "user-1" } as HostSession) : options.session,
    profile: options.profile === undefined ? fakeProfile() : options.profile,
    proposals: new Map<string, Proposal>(),
  };

  const calls = {
    resolveSession: [] as Request[],
    modelRequests: [] as ModelRequest[],
  };

  const model: ModelAdapter =
    options.model ?? {
      async generate(request: ModelRequest) {
        calls.modelRequests.push(request);
        return {
          content: "mock reply",
          stop: true,
          finishReason: "stop",
          usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
        };
      },
    };

  const profileStore: MemoryStore = {
    async getProfile(_userId) {
      return state.profile;
    },
    async updateProfile(userId, patch) {
      state.profile = {
        ...(state.profile ?? fakeProfile({ userId })),
        ...patch,
        userId,
        updatedAt: NOW,
      };
      return state.profile;
    },
  };

  const mealLogStore: MealLogStore = {
    async insert(params): Promise<MealLogEntry> {
      return { id: 1, loggedAt: NOW, ...params };
    },
  };

  const proposalStore: ProposalStore = {
    async store(input: ProposalInput): Promise<Proposal> {
      const proposal: Proposal = {
        id: `proposal-${state.proposals.size + 1}`,
        userId: input.userId,
        foodId: input.foodId,
        foodName: input.foodName,
        canonicalName: input.canonicalName,
        portionG: input.portionG,
        mealType: input.mealType,
        kcal: input.kcal,
        proteinG: input.proteinG,
        fatG: input.fatG,
        carbsG: input.carbsG,
        nutritionSource: input.nutritionSource,
        matchType: input.matchType,
        allergenTags: [...input.allergenTags],
        ...(input.allergenCoverage ? { allergenCoverage: input.allergenCoverage } : {}),
        status: "proposed",
        createdAt: NOW,
      };
      state.proposals.set(proposal.id, proposal);
      return proposal;
    },
    async get(id) {
      return state.proposals.get(id);
    },
    async commitProposalAndInsertMeal(proposalId) {
      return { kind: "committed", proposalId, mealLogId: 1 };
    },
    async voidProposal(proposalId) {
      return { kind: "voided", proposalId };
    },
  };

  const dailyUsage: DailyUsageReader = {
    async readDailyUsage() {
      return options.dailyUsage ?? { turns: 0, costUsd: 0 };
    },
  };

  const runner: QueryRunner = async (templateId) =>
    templateId === "daily_totals"
      ? (options.dailyTotals ?? emptyObservation(templateId))
      : emptyObservation(templateId);

  const scoped: ScopedPorts = {
    profileStore,
    async readProfile(_userId) {
      return state.profile;
    },
    mealLogStore,
    proposalStore,
    dailyUsage,
    async createQueryRunner() {
      return runner;
    },
    createTraceWriter() {
      return trace.store;
    },
    createTraceReader() {
      return trace.store;
    },
    async loadUserContext() {
      return options.safety;
    },
    async retrieveForTurn(): Promise<RetrievalEvidence> {
      return NO_RETRIEVAL;
    },
  };

  const ports: HostPorts = {
    catalog,
    queryCatalog,
    turnCostBounds: buildTurnCostBounds({
      pinnedText: "",
      catalogSignature: catalog.snapshot.version,
    }),
    quotaLimits: options.quotaLimits ?? QUOTA_DEFAULT_LIMITS,
    async resolveSession(request) {
      calls.resolveSession.push(request);
      return state.session ?? undefined;
    },
    assertSessionSubject(session) {
      options.assertSession?.(session);
      return undefined;
    },
    createScoped() {
      return scoped;
    },
    createModelAdapter() {
      return model;
    },
    async loadPinnedEvidence() {
      return options.pinnedEvidence ?? null;
    },
  };

  return { ports, scoped, trace, state, calls };
}

/** The default provenance a turn with no retrieval reports. */
export const FAKE_NO_RETRIEVAL: TurnRetrieval = NO_RETRIEVAL.provenance;

/** A `daily_totals` observation with one row, shaped like migration 0008's result. */
export function dailyTotalsObservation(row: Record<string, unknown>): Observation {
  return {
    templateId: "daily_totals",
    columns: [],
    rows: [row],
    rowCount: 1,
    truncated: false,
  };
}

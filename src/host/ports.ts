// Host ports (D10a, ADR 0008 / RFC 0019 §3.3).
//
// The routes under `src/host/routes/*` own the response contract — status codes,
// bodies, NDJSON framing — but no runtime: every IO decision is a port here, so
// the Next host (cloud Supabase) and the Electron host (local PGlite) can execute
// the same functions. `src/host/cloudPorts.ts` is the cloud implementation; the
// desktop composition root provides the local one.
//
// Two layers, because identity and per-user data have different lifetimes:
//
//   HostPorts         one per process. Cold-start values (catalog, cost bound,
//                     quota limits) and the host's session/model factories.
//   ScopedPorts       one per request, built from a resolved HostSession. Every
//                     store here is bound to that session's subject, so a route
//                     cannot address another user's data even by accident.

import type { Catalog } from "@/catalog/catalog";
import type { QueryRunner, QueryCatalog } from "@/catalog/queryCatalog";
import type { UserContext } from "@/harness/gate";
import type { MealLogStore, ProposalStore } from "@/harness/logMeal";
import type { TraceStore } from "@/harness/traceStore";
import type { Summarizer, SummaryCache } from "@/agent/context/summarizer";
import type { ModelAdapter } from "@/harness/types";
import type { LoadedEvidence } from "@/evidence/registry";
import type { RetrievalEvidence } from "@/evidence/retrievalContext";
import type { DailyUsageReader } from "@/lib/dailyUsage";
import type { InteractionStore } from "@/lib/drugInteractions";
import type { AgentMemoryStore } from "@/agent/memory/types";
import type { ProceduralStore } from "@/agent/procedural/types";
import type { EvidenceHit } from "@/evidence/retrievalContext";
import type { PortionLookup } from "@/agent/orchestration/portionLookup";
import type { MemoryStore, UserProfile } from "@/lib/memoryStore";
import type { QuotaLimits } from "@/lib/quota";
import type { TurnCostBounds } from "@/lib/turnCostEstimate";

/**
 * A verified caller, as the router sees it.
 *
 * `userId` is the only field the routes read. `accessToken` is opaque host
 * state a cloud host needs to build its scoped stores; a local host with a
 * fixed subject simply omits it.
 */
export interface HostSession {
  readonly userId: string;
  /**
   * Credential the host's cloud stores are scoped with. Never read by a route.
   */
  readonly accessToken?: string;
}

/** The safety context a turn needs before assembly (RFC 0004 §6.4). */
export interface UserSafetyPorts {
  readonly userContext: UserContext;
  readonly interactionStore: InteractionStore;
}

/**
 * Per-request, user-scoped ports.
 *
 * This is exactly the set of stores the five routes touch — no generic
 * "repositories" bag, because a port nothing calls is a port whose contract
 * nobody has verified. Adding a route capability means adding a method here and
 * implementing it in both hosts.
 */
export interface ScopedPorts {
  /**
   * Service-role profile store behind the validated profile API.
   *
   * Reads and writes go through the service role on purpose: migration 0007
   * removed the authenticated write policies, so this is the sole write door
   * (ADD §Memory). Identity still comes from the verified session.
   */
  readonly profileStore: MemoryStore;

  /** Session-scoped profile read — the `/api/today` target lookup. */
  readProfile(userId: string): Promise<UserProfile | null>;

  /** Session-scoped meal ledger (the turn's committed writes). */
  readonly mealLogStore: MealLogStore;

  /** Session-scoped proposal store (log_meal / custom-meal lifecycle). */
  readonly proposalStore: ProposalStore;

  /**
   * Layered memories (RFC 0020 M3). Absent only in hosts that have not opened
   * the database yet; both shipped hosts set it.
   */
  readonly layeredMemory?: AgentMemoryStore;

  /**
   * Procedural memory (population style overrides + daily routines, migration 0022).
   * Writes go through immutable proposals and `proposal_confirm` short-circuit.
   */
  readonly proceduralStore?: ProceduralStore;

  /** Household portion words (RFC 0020 M4). Absent when the host has no database. */
  readonly portionLookup?: PortionLookup;

  /**
   * Corpus sections for the evidence subagent. An outage returns an empty list
   * and must not throw — the subagent then fails closed on its own.
   */
  searchEvidence?(query: string): Promise<readonly EvidenceHit[]>;

  /** Session-scoped daily usage aggregate read by the quota preflight. */
  readonly dailyUsage: DailyUsageReader;

  /**
   * The query runner this host actually uses: the SQL executor when configured
   * (`NUTRIBUDDY_QUERY_RUNNER=sql` in the cloud host), the in-memory runner over
   * the meal ledger otherwise. The decision lives in the host, not the route.
   */
  createQueryRunner(catalog: Catalog): Promise<QueryRunner>;

  /**
   * Trace writer for one turn. `undefined` means "this host cannot persist the
   * turn", which the stream reports as `trace_persist_failed` rather than
   * pretending the write happened (RFC 0008 §3.6).
   */
  createTraceWriter(turnId: string): TraceStore | undefined;

  /**
   * Trace reader for one turn. User-scoped: the owner-only select policies are
   * the authorization, so another subject's turn is indistinguishable from one
   * that does not exist (RFC 0008 §5).
   */
  createTraceReader(turnId: string): TraceStore;

  /**
   * Load the safety context for the session user, or `undefined` when the
   * profile has nothing safety-relevant. Load errors must propagate — fail
   * closed (RFC 0004 §6.4).
   */
  loadUserContext(): Promise<UserSafetyPorts | undefined>;

  /**
   * Retrieval for one turn. Never allowed to fail the turn: a retrieval outage
   * returns `unavailable` provenance and no block (ADR 0004 §4).
   */
  retrieveForTurn(query: string, sourceVersion: string): Promise<RetrievalEvidence>;
}

/** Process-wide host services. Built once by the composition root. */
export interface HostPorts {
  /** Food catalog loaded at cold start. */
  readonly catalog: Catalog;

  /** Query template catalog (pinned-region signatures, `/api/today` guard). */
  readonly queryCatalog: QueryCatalog;

  /** Worst-case single-turn cost bound, measured once at cold start. */
  readonly turnCostBounds: TurnCostBounds;

  /** Quota limits read from the host's configuration. */
  readonly quotaLimits: QuotaLimits;

  /** Verify the request's session; `undefined` means unauthenticated. */
  resolveSession(request: Request): Promise<HostSession | undefined>;

  /**
   * Assert the session's token subject matches its `userId` (RFC 0001).
   *
   * Separate from `resolveSession` because `/api/profile` historically trusts
   * the host's session verification alone, while the chat/today/custom-meal/
   * replay routes add this check. Folding it in would change `/api/profile`
   * behaviour.
   */
  assertSessionSubject(session: HostSession): void;

  /** Build the per-request stores bound to this session. */
  createScoped(session: HostSession): ScopedPorts;

  /**
   * Construct the model adapter for one chat turn.
   *
   * A factory, not a value: the cloud adapter reads its key from the
   * environment at construction, and a desktop host has to construct it from
   * the key it keeps in the main process (`desktop/secrets`). Called after the
   * session gate, matching the existing "no model client before auth" rule.
   */
  createModelAdapter(): ModelAdapter;

  /**
   * Flash-tier summarizer for the context engine (RFC 0020 M2).
   * Absent: the chat route does not compress history.
   */
  createSummarizer?(adapter: ModelAdapter): Summarizer;

  /** Summaries already produced, keyed by covered turn ids. Shared across turns. */
  readonly summaryCache?: SummaryCache;

  /**
   * Runs after the turn's terminal event (RFC 0020 M3 curator).
   * Must not be awaited by the route. Cloud passes `waitUntil`; desktop lets
   * the promise run in the process.
   */
  scheduleBackground?(work: Promise<void>): void;

  /**
   * Resolves when every `scheduleBackground` job has settled.
   * Close the local database only after this.
   */
  whenBackgroundIdle?(): Promise<void>;

  /**
   * The pinned evidence set, loaded once per host instance (RFC 0011 §3.7).
   *
   * `null` means the registry was unavailable; the turn answers without
   * citations rather than with unverifiable ones.
   */
  loadPinnedEvidence(): Promise<LoadedEvidence | null>;
}

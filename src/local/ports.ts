// The local (Electron + PGlite) implementation of the host ports (D10b).
//
// `src/host/routes/*` decide the response; `src/host/ports.ts` says what they may
// ask of a runtime. `src/host/cloudPorts.ts` answers that with Supabase; this file
// answers it with the single local PGlite connection and the one fixed subject
// (ADR 0008 §3–§5). Everything the routes touch is wired here, so the desktop
// composition root only has to build this object once and hand it to the same
// five route functions the Next adapters call.
//
// What is deliberately different from the cloud host:
//
//   * identity — `resolveSession` always returns the fixed local session and has
//     no 401 path. The token is opaque (src/local/identity.ts), so
//     `assertSessionSubject` is a no-op for it; the real assert is still called
//     for a JWT-shaped token rather than swallowed, because the only reason this
//     host is allowed to skip the check is that its token is not a JWT.
//   * retrieval — the embedder is optional at this seam. The desktop composition
//     root (D10d) injects the WASM `createLocalEmbedder` once `/embed-assets` is
//     present; tests can omit it. Answering without retrieved evidence is the
//     designed degradation (ADR 0004 §4): a missing embedder must not be an
//     outage *and* must not look like "retrieval ran and found nothing".
//   * the model adapter — constructed from an injected factory, because the
//     desktop keeps its provider/key in the main process (desktop/secrets.ts) and
//     never reads them from the environment. No factory means no chat: the error
//     says where the credentials come from instead of silently calling nothing.
//
// Everything else is deliberately the same as the cloud host, including the
// store choices: the local stores (D6) implement the same ports, and the local
// runner (D5) / retriever (D7) are used unconditionally rather than through the
// cloud's `NUTRIBUDDY_QUERY_RUNNER` switch.

import { createBackgroundQueue } from "@/host/background";
import type { PGlite } from "@electric-sql/pglite";
import {
  ALL_QUERY_TEMPLATES,
  createQueryCatalog,
  type Catalog,
  type QueryCatalog,
  type QueryRunner,
} from "../catalog";
import { createFlashSummarizer, sharedSummaryCache } from "../agent/context/summarizer";
import type { TraceStore } from "../harness/traceStore";
import type { ModelAdapter } from "../harness/types";
import {
  assemblePinnedRegion,
  buildTemplatePromptSection,
  DEFAULT_SYSTEM_PROMPT,
} from "../harness/contextAssembler";
import {
  loadLocalPinnedEvidence,
  createLocalEvidenceTextSource,
} from "./stores/evidence";
import type { LoadedEvidence } from "../evidence/registry";
import type { EmbeddingPort } from "../evidence/embedding";
import { createConfiguredReranker, type RerankerPort } from "../evidence/reranker";
import {
  loadEvidenceHits,
  loadRetrievalEvidence,
  type RetrievalEvidence,
} from "../evidence/retrievalContext";
import { createLocalPortionLookup } from "./stores/portionLookup";
import {
  assertSessionSubject as assertVerifiedSessionSubject,
  type VerifiedSession,
} from "../lib/auth";
import type { InteractionStore, Severity } from "../lib/drugInteractions";
import { loadUserSafetyContext } from "../lib/userSafetyContext";
import type { DailyUsageReader } from "../lib/dailyUsage";
import { parseQuotaLimits, type QuotaLimits } from "../lib/quota";
import { buildTurnCostBounds } from "../lib/turnCostEstimate";
import { CHAT_TOOL_SCHEMAS } from "../host/chatTools";
import type { HostPorts, HostSession, ScopedPorts } from "../host/ports";
import { withRole } from "./db/roles";
import { createLocalSession, LOCAL_SUBJECT_ID } from "./identity";
import { createLocalRetriever } from "./retriever";
import {
  createLocalDailyUsageReader,
  createLocalMealLogStore,
  createLocalAgentMemoryStore,
  createLocalMemoryStore,
  createLocalProceduralStore,
  createLocalProposalStore,
  createLocalQueryRunner,
  createLocalTraceStore,
} from "./stores";
import { errorMessage } from "./stores/errors";

/** Composition-root inputs for the local host. */
export interface LocalPortsOptions {
  /** The one PGlite connection, already opened + migrated by `openLocalDatabase`. */
  readonly db: PGlite;

  /** Food catalog loaded at cold start by the desktop composition root. */
  readonly catalog: Catalog;

  /**
   * Builds the model adapter for one chat turn.
   *
   * A factory, not a value, for the same reason as the cloud port: it is called
   * after the session gate. The desktop supplies one closing over the provider and
   * key D9 read from `desktop/secrets.ts`. Omitted → `createModelAdapter()` throws
   * a message naming that source; nothing falls back to an environment variable,
   * because a desktop build has no environment to configure.
   */
  readonly createModelAdapter?: () => ModelAdapter;

  /**
   * Query-side embedder (D8's WASM implementation). Omitted → retrieval reports
   * the labelled `unavailable` degradation instead of querying; the desktop
   * composition root (D10d) supplies it when `/embed-assets` exists.
   */
  readonly embed?: EmbeddingPort;

  /**
   * The fixed local subject the scoped stores bind to.
   *
   * Defaults to {@link LOCAL_SUBJECT_ID}, which is what the prelude seeds and what
   * `createLocalSession()` names. A different value is only meaningful for a host
   * driven directly with a matching session (tests); the shipped desktop leaves it
   * unset so the database, the session and the binds all name the same user.
   */
  readonly subjectId?: string;

  /** Quota limits; defaults to `parseQuotaLimits()` (a soft cap on the desktop). */
  readonly quotaLimits?: QuotaLimits;

  /** Optional Stage-2 reranker override; defaults to env (`NUTRIBUDDY_RERANK_PROVIDER`). */
  readonly reranker?: RerankerPort;
}

/** The provenance a turn reports when retrieval could not run at all. */
function noRetrieval(sourceVersion: string): RetrievalEvidence {
  return {
    sectionIds: [],
    provenance: { sourceVersion, hits: [], degraded: "unavailable" },
  };
}

// ─── Drug-interaction rules (migration 0015) ──────────────────────────────
//
// The cloud adapter (`supabaseInteractionStore`) reads the same table through the
// session client; this reads it through the authenticated role, so RLS is what
// decides the row set on both surfaces. The failure is loud, matching the cloud
// store's contract: the rules are a hard-constraint data source and a silent
// empty list would let every medication through.

interface InteractionRuleRow {
  readonly drug_name: string;
  readonly nutrient: string;
  readonly food_examples: readonly string[] | null;
  readonly severity: string;
  readonly source: string;
}

const INTERACTION_RULES_SQL = `
  select drug_name, nutrient, food_examples, severity, source
    from public.drug_nutrient_interactions
`;

function createLocalInteractionStore(db: PGlite): InteractionStore {
  return {
    async all() {
      try {
        const result = await withRole(db, "authenticated", () =>
          db.query<InteractionRuleRow>(INTERACTION_RULES_SQL),
        );
        return result.rows.map((row) => ({
          drugName: row.drug_name,
          nutrient: row.nutrient,
          foodExamples: row.food_examples ?? [],
          severity: row.severity as Severity,
          source: row.source,
        }));
      } catch (error) {
        throw new Error(
          `Failed to load public.drug_nutrient_interactions: ${errorMessage(error)}. ` +
            "药物相互作用是硬约束数据源，不能静默放行。",
        );
      }
    },
  };
}

// ─── Trace logging ────────────────────────────────────────────────────────

const traceLog = (
  message: string,
  detail: Readonly<Record<string, unknown>>,
): void => console.error(`[trace] ${message}`, detail);

// ─── Host ─────────────────────────────────────────────────────────────────

/**
 * Build the process-wide local host ports.
 *
 * Called once by the desktop composition root after `openLocalDatabase()` and the
 * catalog load. Cold-start values (cost bound, quota limits, pinned evidence) are
 * fixed here for the process, exactly as in the cloud host.
 */
export function createLocalPorts(options: LocalPortsOptions): HostPorts {
  const { db, catalog } = options;
  const subjectId = options.subjectId ?? LOCAL_SUBJECT_ID;

  // Same cold-start values as the cloud host, built from the same helpers: the
  // bound is measured once because the pinned region is AOT-stable (ADD
  // §ContextAssembler), and pricing it differently on the desktop would make the
  // two surfaces disagree about what one turn may cost.
  const queryCatalog: QueryCatalog = createQueryCatalog(ALL_QUERY_TEMPLATES);
  const turnCostBounds = buildTurnCostBounds({
    pinnedText: assemblePinnedRegion({
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      sqlTemplates: buildTemplatePromptSection(queryCatalog),
      toolDefs: CHAT_TOOL_SCHEMAS.map((schema) => ({
        name: schema.function.name,
        description: `Callable tool: ${schema.function.name}`,
      })),
    }),
    toolSchemaText: JSON.stringify(CHAT_TOOL_SCHEMAS),
    catalogSignature: catalog.snapshot.version,
  });

  const quotaLimits = options.quotaLimits ?? parseQuotaLimits();
  const embed = options.embed;
  const configuredReranker = createConfiguredReranker(process.env);
  const reranker = options.reranker ?? configuredReranker.reranker;

  // The pinned set is byte-stable, so it is loaded once per host instance
  // (RFC 0011 §3.7). A registry read failure leaves the turn answering without
  // citations — the smaller failure, as on the cloud path — and the null is
  // cached so a broken database is not retried on every question.
  let evidencePromise: Promise<LoadedEvidence | null> | null = null;
  function loadPinnedEvidenceOnce(): Promise<LoadedEvidence | null> {
    if (!evidencePromise) {
      evidencePromise = loadLocalPinnedEvidence(db).catch((err: unknown) => {
        console.error(
          "[chat] evidence registry unavailable; answers will carry no citations",
          err,
        );
        // Failure is deliberately NOT cached (D13 review): a transient database
        // problem at cold start used to disable citations for the process's whole
        // life. The next call retries; success is what gets cached.
        evidencePromise = null;
        return null;
      });
    }
    return evidencePromise;
  }

  function createScoped(_session: HostSession): ScopedPorts {
    // The local host has one subject; binds are built once per request from it.
    // `_session` is still the identity the routes will pass to store calls — the
    // fixed session and the bind agree in every shipped configuration.
    const profileStore = createLocalMemoryStore({ db, userId: subjectId });
    const mealLogStore = createLocalMealLogStore({ db, userId: subjectId });
    const proposalStore = createLocalProposalStore({ db, userId: subjectId });
    const dailyUsage: DailyUsageReader = createLocalDailyUsageReader({
      db,
      userId: subjectId,
    });

    return {
      profileStore,

      readProfile(userId) {
        return profileStore.getProfile(userId);
      },

      mealLogStore,
      proposalStore,
      layeredMemory: createLocalAgentMemoryStore({
        db,
        userId: subjectId,
        embed,
      }),
      proceduralStore: createLocalProceduralStore({
        db,
        userId: subjectId,
      }),
      portionLookup: createLocalPortionLookup(db, subjectId),
      dailyUsage,

      async createQueryRunner(target: Catalog): Promise<QueryRunner> {
        // The local runner is the only executor here: the cloud's
        // `NUTRIBUDDY_QUERY_RUNNER` switch selects between an in-memory fallback
        // and SQL because a serverless instance may have no database; the desktop
        // always has one, and it is the same database the ledger lives in.
        return createLocalQueryRunner(db, target);
      },

      createTraceWriter(turnId) {
        // Always available: the local connection is already open, so the only
        // way to lose a trace here is a database fault, which the store reports
        // through `persistFailed` and the stream surfaces as
        // `trace_persist_failed` (RFC 0008 §3.6).
        return createLocalTraceStore({
          db,
          userId: subjectId,
          turnId,
          log: traceLog,
        });
      },

      createTraceReader(turnId) {
        return createLocalTraceStore({
          db,
          userId: subjectId,
          turnId,
          log: traceLog,
        });
      },

      loadUserContext() {
        // Same fail-closed loader as the cloud host: no profile or no safety
        // fields is a legitimate no-op, while a read failure propagates so the
        // route can answer 503 instead of pretending the user has no medication.
        return loadUserSafetyContext({
          userId: subjectId,
          createMemoryStore: () =>
            createLocalMemoryStore({ db, userId: subjectId }),
          createInteractionStore: () => createLocalInteractionStore(db),
        });
      },

      async searchEvidence(query) {
        if (!embed) return [];
        try {
          return await loadEvidenceHits({
            retriever: createLocalRetriever({
              db,
              embed,
              reranker,
              rerankTimeoutMs: configuredReranker.timeoutMs,
              rerankCandidates: configuredReranker.candidateLimit,
              onRerankFallback: (reason) =>
                console.warn(`[chat] rerank failed; fell back to coarse RRF (${reason})`),
            }),
            texts: createLocalEvidenceTextSource(db),
            query,
          });
        } catch (err) {
          console.error("[chat] evidence search failed", err);
          return [];
        }
      },

      async retrieveForTurn(query, sourceVersion): Promise<RetrievalEvidence> {
        // No embedder injected (assets missing, or a host built without one) →
        // labelled degradation, not an exception and not an unlabelled empty
        // block. The vector side cannot run, and reporting `no_hits` would claim
        // the corpus was searched.
        if (!embed) return noRetrieval(sourceVersion);

        try {
          const retriever = createLocalRetriever({
            db,
            embed,
            reranker,
            rerankTimeoutMs: configuredReranker.timeoutMs,
            rerankCandidates: configuredReranker.candidateLimit,
            onRerankFallback: (reason) =>
              console.warn(`[chat] rerank failed; fell back to coarse RRF (${reason})`),
            onFailure: (side, error) =>
              console.error(
                `[chat] retrieval ${side} side failed; answering without retrieved evidence`,
                error,
              ),
          });
          return await loadRetrievalEvidence({
            retriever,
            texts: createLocalEvidenceTextSource(db),
            query,
            sourceVersion,
          });
        } catch (err) {
          // Never allowed to fail the turn (ADR 0004 §4).
          console.error(
            "[chat] retrieval failed; answering without retrieved evidence",
            err,
          );
          return noRetrieval(sourceVersion);
        }
      },
    };
  }

  const background = createBackgroundQueue((error) => console.error("[background] failed", error));

  return {
    catalog,
    queryCatalog,
    turnCostBounds,
    quotaLimits,

    // One user, no remote verifier, no expiry: the local session is total. There
    // is no 401 path on this surface by design (ADR 0008 §5).
    async resolveSession(_request: Request): Promise<HostSession> {
      return createLocalSession();
    },

    assertSessionSubject(session) {
      // `createLocalSession()` uses an opaque token, and `lib/auth`'s assert
      // skips a non-JWT token — that skip *is* the local no-op. It is still the
      // real assert rather than an empty function, so a JWT-shaped token whose
      // `sub` disagrees with the session would throw here instead of passing.
      if (session.accessToken === undefined) return;
      assertVerifiedSessionSubject(session as VerifiedSession);
    },

    createScoped,

    createSummarizer: createFlashSummarizer,
    summaryCache: sharedSummaryCache,
    scheduleBackground(work) {
      background.schedule(work);
    },
    whenBackgroundIdle() {
      return background.whenIdle();
    },

    createModelAdapter() {
      if (!options.createModelAdapter) {
        throw new Error(
          "No model adapter factory configured for the local host. The desktop " +
            "builds one from the provider and API key D9 stores " +
            "(desktop/secrets.ts): pass `createModelAdapter: () => new " +
            "DeepSeekAdapter({ provider, apiKey })` from the composition root.",
        );
      }
      return options.createModelAdapter();
    },

    loadPinnedEvidence: loadPinnedEvidenceOnce,
  };
}

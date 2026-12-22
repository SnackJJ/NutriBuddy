// The cloud (Next + Supabase) implementation of the host ports (D10a).
//
// This file is the one place allowed to know about Supabase: `src/host/routes/*`
// call ports only. The code here is the wiring that used to sit inline in the
// Next routes — moved, not rewritten — so the cloud behaviour stays byte-for-byte
// what it was before the seam (tests/host/ports.test.ts proves the routes run on
// fakes; tests/chat.route.test.ts proves the cloud wiring still answers the same
// way).
//
// Lazy on purpose: `createScoped` must not open clients the route will not use.
// A missing service-role key used to fail only the trace write (fail-soft) and
// the evidence load (fail-soft); eagerly building the profile store here would
// have turned that into a 500 for every chat turn.

import type { SupabaseClient } from "@supabase/supabase-js";
import { createUserSupabase, createServerSupabase } from "@/lib/supabase";
import {
  assertSessionSubject as assertVerifiedSessionSubject,
  getSessionFromHeader,
  type VerifiedSession,
} from "@/lib/auth";
import {
  loadConfiguredCatalog,
  createInMemoryQueryRunner,
  createQueryCatalog,
  ALL_QUERY_TEMPLATES,
} from "@/catalog";
import type { Catalog } from "@/catalog/catalog";
import type { MealRecord, QueryRunner } from "@/catalog/queryCatalog";
import { createSupabaseDailyUsageReader } from "@/lib/dailyUsage";
import { supabaseInteractionStore } from "@/lib/drugInteractions";
import { createMemoryStore, createSupabaseProfileGateway } from "@/lib/memoryStore";
import { createSupabaseMealLogStore, listUserMealRecords } from "@/lib/mealLogStore";
import { createSupabaseProposalStore } from "@/lib/proposalStore";
import { createSupabaseQueryRunner } from "@/lib/sqlQueryRunner";
import { loadUserSafetyContext } from "@/lib/userSafetyContext";
import { createSupabaseTraceStore } from "@/harness/supabaseTraceStore";
import { createFlashSummarizer, sharedSummaryCache } from "@/agent/context/summarizer";
import { DeepSeekAdapter } from "@/harness/modelAdapter";
import type { TraceStore } from "@/harness/traceStore";
import {
  assemblePinnedRegion,
  buildTemplatePromptSection,
  DEFAULT_SYSTEM_PROMPT,
} from "@/harness/contextAssembler";
import {
  createSupabaseEvidenceTextSource,
  loadPinnedEvidence,
  type LoadedEvidence,
} from "@/evidence/registry";
import { createSupabaseAgentMemoryStore } from "@/agent/memory/supabaseStore";
import { createSupabaseProceduralStore } from "@/agent/procedural/supabaseStore";
import { createEdgeFunctionEmbedder } from "@/evidence/embedding";
import { createConfiguredReranker, type ConfiguredReranker } from "@/evidence/reranker";
import { createSupabaseRetriever, type RetrieverPort } from "@/evidence/retrieval";
import {
  loadEvidenceHits,
  loadRetrievalEvidence,
  type EvidenceTextSource,
  type RetrievalEvidence,
} from "@/evidence/retrievalContext";
import { createSupabasePortionLookup } from "@/agent/orchestration/supabasePortion";
import { parseQuotaLimits } from "@/lib/quota";
import { buildTurnCostBounds } from "@/lib/turnCostEstimate";
import { CHAT_TOOL_SCHEMAS } from "./chatTools";
import type { HostPorts, HostSession, ScopedPorts } from "./ports";

/** A session from the cloud host always carries its access token. */
interface CloudSession extends HostSession {
  readonly accessToken: string;
}

function asCloudSession(session: HostSession): CloudSession {
  if (session.accessToken === undefined) {
    throw new Error("cloud session is missing its access token");
  }
  return session as CloudSession;
}

/** A server-side variable the retrieval path cannot work without. */
function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const NO_RETRIEVAL: RetrievalEvidence = {
  sectionIds: [],
  provenance: { sourceVersion: "", hits: [], degraded: "unavailable" },
};

/**
 * Retrieval runs through the *session* client, not the service role.
 *
 * The corpus is public read-only data, so the service role would work — and using
 * it would add a third service-role door to this route for no gain. Reading
 * through the caller's client instead means the row level security that already
 * says "signed-in users may read chunks of active sources" is what decides what
 * is retrievable, so a superseded document is unavailable on this path for the
 * same reason it is unavailable to any other reader.
 */
function retrievalFor(
  client: SupabaseClient,
  configuredReranker: ConfiguredReranker,
): {
  retriever: RetrieverPort;
  texts: EvidenceTextSource;
} {
  return {
    retriever: createSupabaseRetriever(client, {
      embed: createEdgeFunctionEmbedder({
        baseUrl: requiredEnv("NEXT_PUBLIC_SUPABASE_URL"),
        apiKey: requiredEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY"),
      }),
      reranker: configuredReranker.reranker,
      rerankTimeoutMs: configuredReranker.timeoutMs,
      rerankCandidates: configuredReranker.candidateLimit,
      onRerankFallback: (reason) =>
        console.warn(`[chat] rerank failed; fell back to coarse RRF (${reason})`),
      onFailure: (side, error) =>
        console.error(
          `[chat] retrieval ${side} side failed; answering without retrieved evidence`,
          error,
        ),
    }),
    texts: createSupabaseEvidenceTextSource(client),
  };
}

async function retrieveForTurn(
  client: SupabaseClient,
  query: string,
  sourceVersion: string,
  configuredReranker: ConfiguredReranker,
): Promise<RetrievalEvidence> {
  try {
    const { retriever, texts } = retrievalFor(client, configuredReranker);
    return await loadRetrievalEvidence({ retriever, texts, query, sourceVersion });
  } catch (err) {
    console.error("[chat] retrieval failed; answering without retrieved evidence", err);
    return { ...NO_RETRIEVAL, provenance: { ...NO_RETRIEVAL.provenance, sourceVersion } };
  }
}

/** Fail-soft meal loading: a ledger read failure degrades queries to empty
 *  observations instead of failing the turn. */
async function loadUserMeals(
  client: Parameters<typeof listUserMealRecords>[0],
  userId: string,
): Promise<readonly MealRecord[]> {
  try {
    return await listUserMealRecords(client, userId);
  } catch {
    return [];
  }
}

const traceLog = (message: string, detail: Readonly<Record<string, unknown>>): void =>
  console.error(`[trace] ${message}`, detail);

export function createCloudPorts(): HostPorts {
  // Cold-start values. Built once per host instance, exactly where the old route
  // module built them (CATALOG_SNAPSHOT_PATH when configured, else seed data).
  const catalog = loadConfiguredCatalog();
  const queryCatalog = createQueryCatalog(ALL_QUERY_TEMPLATES);
  const toolSchemas = CHAT_TOOL_SCHEMAS;

  // Worst-case single-turn cost bound (RFC 0010 §3.3 T4 / #100).
  //
  // Measured once, not per request: the pinned region is AOT-stable by design
  // (ADD §ContextAssembler), so measuring it again on every request would be work
  // whose result cannot change. The bound covers the largest prompt a chat turn
  // can assemble — every tool, the whole template catalog — and the per-request
  // part added at the gate is only the request's own text.
  const turnCostBounds = buildTurnCostBounds({
    pinnedText: assemblePinnedRegion({
      systemPrompt: DEFAULT_SYSTEM_PROMPT,
      sqlTemplates: buildTemplatePromptSection(queryCatalog),
      toolDefs: toolSchemas.map((schema) => ({
        name: schema.function.name,
        description: `Callable tool: ${schema.function.name}`,
      })),
    }),
    toolSchemaText: JSON.stringify(toolSchemas),
    catalogSignature: catalog.snapshot.version,
  });

  const quotaLimits = parseQuotaLimits();
  const configuredReranker = createConfiguredReranker(process.env);

  /**
   * The pinned evidence set, loaded once per instance (RFC 0011 §3.7).
   *
   * Once, not per request: the set is byte-stable by design, and the whole point
   * of putting it in the pinned region is that it does not change between turns.
   * A database that cannot be read at cold start leaves the product answering
   * without citable evidence — the pre-S4 behaviour — because "no evidence" is a
   * smaller failure than "evidence nothing checked", and the citation gate fails
   * closed on the same principle.
   */
  let evidencePromise: Promise<LoadedEvidence | null> | null = null;

  function loadPinnedEvidenceOnce(): Promise<LoadedEvidence | null> {
    if (!evidencePromise) {
      evidencePromise = (async () => {
        try {
          return await loadPinnedEvidence(createServerSupabase());
        } catch (err) {
          console.error(
            "[chat] evidence registry unavailable; answers will carry no citations",
            err,
          );
          return null;
        }
      })();
    }
    return evidencePromise;
  }

  /**
   * Build the trace writer for one turn (RFC 0008 §3.2/§3.3).
   *
   * Writes go through the service role because the append RPC's EXECUTE is
   * granted to it alone. A missing service configuration does not take the turn
   * down — the answer is still worth giving — but it is *not* silent: the caller
   * passes `tracePersistFailed: () => true` when this returns undefined, so the
   * client and the report learn that nothing was recorded.
   */
  function createTraceWriter(userId: string, turnId: string): TraceStore | undefined {
    try {
      return createSupabaseTraceStore({
        client: createServerSupabase(),
        userId,
        turnId,
        log: traceLog,
      });
    } catch (err) {
      console.error(
        "[chat] trace store unavailable; this turn will not be persisted",
        err,
      );
      return undefined;
    }
  }

  function createScoped(session: HostSession): ScopedPorts {
    const cloud = asCloudSession(session);

    // One session-scoped client, created on first use. The chat path builds it
    // at the quota preflight, where the old route built it; the profile path
    // never touches it.
    let client: SupabaseClient | undefined;
    const userClient = (): SupabaseClient => {
      if (!client) client = createUserSupabase(cloud.accessToken);
      return client;
    };

    let profileStore: ReturnType<typeof createMemoryStore> | undefined;
    let mealLogStore: ReturnType<typeof createSupabaseMealLogStore> | undefined;
    let proposalStore: ReturnType<typeof createSupabaseProposalStore> | undefined;
    let dailyUsage: ReturnType<typeof createSupabaseDailyUsageReader> | undefined;
    let layeredMemory: ReturnType<typeof createSupabaseAgentMemoryStore> | undefined;
    let proceduralStore: ReturnType<typeof createSupabaseProceduralStore> | undefined;

    return {
      get profileStore() {
        return (profileStore ??= createMemoryStore({
          gateway: createSupabaseProfileGateway(createServerSupabase()),
        }));
      },

      readProfile(userId) {
        return createMemoryStore({
          gateway: createSupabaseProfileGateway(userClient()),
        }).getProfile(userId);
      },

      get mealLogStore() {
        return (mealLogStore ??= createSupabaseMealLogStore(userClient()));
      },

      get proposalStore() {
        return (proposalStore ??= createSupabaseProposalStore({ client: userClient() }));
      },

      get portionLookup() {
        if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
          return undefined;
        }
        return createSupabasePortionLookup(userClient());
      },

      async searchEvidence(query) {
        if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
          return [];
        }
        try {
          const { retriever, texts } = retrievalFor(userClient(), configuredReranker);
          return await loadEvidenceHits({ retriever, texts, query });
        } catch (err) {
          console.error("[chat] evidence search failed", err);
          return [];
        }
      },

      get layeredMemory() {
        // Embedding uses the same edge function as retrieval. A process that
        // has not been given those variables (tests, a misconfigured host)
        // keeps the turn; memory tools stay unwired.
        const baseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
        const apiKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
        if (!baseUrl || !apiKey) return undefined;
        return (layeredMemory ??= createSupabaseAgentMemoryStore({
          client: userClient(),
          userId: cloud.userId,
          embed: createEdgeFunctionEmbedder({ baseUrl, apiKey }),
        }));
      },

      get proceduralStore() {
        if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY) {
          return undefined;
        }
        return (proceduralStore ??= createSupabaseProceduralStore({
          client: userClient(),
          userId: cloud.userId,
        }));
      },

      get dailyUsage() {
        return (dailyUsage ??= createSupabaseDailyUsageReader(userClient()));
      },

      async createQueryRunner(target: Catalog): Promise<QueryRunner> {
        return process.env.NUTRIBUDDY_QUERY_RUNNER === "sql"
          ? createSupabaseQueryRunner(userClient(), target)
          : createInMemoryQueryRunner(
              target,
              await loadUserMeals(userClient(), cloud.userId),
            );
      },

      createTraceWriter(turnId) {
        return createTraceWriter(cloud.userId, turnId);
      },

      createTraceReader(turnId) {
        return createSupabaseTraceStore({
          client: userClient(),
          userId: cloud.userId,
          turnId,
          log: traceLog,
        });
      },

      loadUserContext() {
        return loadUserSafetyContext({
          userId: cloud.userId,
          createMemoryStore: () =>
            createMemoryStore({ gateway: createSupabaseProfileGateway(userClient()) }),
          createInteractionStore: () => supabaseInteractionStore(userClient()),
        });
      },

      retrieveForTurn(query, sourceVersion) {
        return retrieveForTurn(userClient(), query, sourceVersion, configuredReranker);
      },
    };
  }

  return {
    catalog,
    queryCatalog,
    turnCostBounds,
    quotaLimits,
    resolveSession: (request) => getSessionFromHeader(createUserSupabase, request),
    assertSessionSubject: (session) =>
      assertVerifiedSessionSubject(asCloudSession(session) as VerifiedSession),
    createScoped,
    createModelAdapter: () => new DeepSeekAdapter(),
    createSummarizer: createFlashSummarizer,
    summaryCache: sharedSummaryCache,
    scheduleBackground(work) {
      void work.catch((error) => console.error("[background] failed", error));
    },
    loadPinnedEvidence: loadPinnedEvidenceOnce,
  };
}

/**
 * The process-wide cloud host. Module scope on purpose: the catalog, the cost
 * bound, the quota limits and the pinned-evidence cache are cold-start values
 * that must not be rebuilt per request.
 */
export const cloudPorts: HostPorts = createCloudPorts();

import { randomUUID } from "node:crypto";
import { SCHEMA_VERSION, turn, type TurnInput } from "@/harness/turn";
import { Tracer } from "@/harness/tracer";
import { createTurnStream } from "@/lib/turnStream";
import type { UserContext } from "@/harness/gate";
import type { InteractionStore } from "@/lib/drugInteractions";
import {
  parseChatBody,
  assembleChatTurnPorts,
  type ChatRequestBody,
} from "@/lib/chatApi";
import { incompleteAssemblyResult } from "@/harness/turnAssembly";
import { createLogMealHandler, type ProposalStore } from "@/harness/logMeal";
import { createQueryCatalogHandler } from "@/harness/queryCatalog";
import type { Catalog } from "@/catalog/catalog";
import type { QueryCatalog, QueryRunner } from "@/catalog/queryCatalog";
import {
  checkQuota,
  quotaRejectionBody,
  type QuotaLogLine,
  type QuotaFailureLog,
} from "@/lib/quota";
import { estimateWorstCaseTurnCostUsd } from "@/lib/turnCostEstimate";
import {
  withRetrievedSections,
  type RetrievalEvidence,
} from "@/evidence/retrievalContext";
import type { ChatMessage, ToolHandler } from "@/harness/types";
import { afterTurnEnd, curateMemories, curatorModelFromAdapter } from "@/agent/memory/curator";
import { CURATOR_TURN_WINDOW } from "@/agent/memory/types";
import { prepareMemoryContext } from "@/agent/memory/prepare";
import { createMemoryHandlers, MEMORY_TOOL_SCHEMAS } from "@/agent/memory/tools";
import type { CuratorTurn } from "@/agent/memory/curator";
import { prepareProceduralContext } from "@/agent/procedural/policy";
import { createProceduralHandlers, PROCEDURAL_TOOL_SCHEMAS } from "@/agent/procedural/tools";
import type { TurnProceduralMeta } from "@/agent/procedural/types";
import type { UserProfile } from "@/lib/memoryStore";
import { CHAT_TOOL_SCHEMAS } from "../chatTools";
import type { HostPorts } from "../ports";
import { createArtifactStore } from "@/agent/orchestration/artifacts";
import type { DelegateDeps } from "@/agent/orchestration/delegates";
import { createFactLedger } from "@/agent/orchestration/ledger";
import { catalogPortionGrams } from "@/agent/orchestration/portionLookup";
import { readOrchestratorConfig } from "@/agent/runtime/orchestratorConfig";
import { todayDateString } from "@/lib/todayTotals";

/**
 * Host-level dependencies supplied by the calling adapter.
 *
 * The host route must not import a runtime SDK: `waitUntil` is Vercel's, and
 * the no-op default here is the behaviour it already had off Vercel.
 */
export interface ChatRouteContext {
  /** Keeps the invocation alive while the turn drains (RFC 0008 §3.5). */
  readonly keepAlive?: (work: Promise<void>) => void;
}

/** Retrieval result for a turn that is not a question (proposal_confirm / candidate_log). */
const NO_RETRIEVAL: RetrievalEvidence = {
  sectionIds: [],
  provenance: { sourceVersion: "", hits: [], degraded: "unavailable" },
};

// ─── Tool wiring ───────────────────────────────────────────────────────

function buildToolMap(
  sessionUserId: string,
  proposalStore: ProposalStore,
  queryRunner: QueryRunner,
  catalog: Catalog,
  queryCatalog: QueryCatalog,
): ReadonlyMap<string, ToolHandler> {
  const logMealHandler = createLogMealHandler({
    catalog,
    proposalStore,
    userId: sessionUserId,
  });

  const queryCatalogHandler = createQueryCatalogHandler({
    queryCatalog,
    runner: queryRunner,
    userId: sessionUserId,
  });

  return new Map([
    ["log_meal", logMealHandler],
    ["query_catalog", queryCatalogHandler],
  ]);
}

function getRequestHistory(
  body: ChatRequestBody,
  turnInput: TurnInput,
): readonly ChatMessage[] | undefined {
  if (turnInput.tag !== "utterance") {
    return undefined;
  }
  return body.tag === "utterance" || body.tag === undefined
    ? body.history
    : undefined;
}

/**
 * Characters this request adds to the prompt — the only part of the worst-case
 * cost bound the caller controls (the pinned region and the loop's ceilings are
 * fixed). History is the one unbounded field a client can grow, so it is
 * measured here rather than assumed.
 */
function requestChars(body: ChatRequestBody, turnInput: TurnInput): number {
  switch (turnInput.tag) {
    case "utterance": {
      const history = getRequestHistory(body, turnInput) ?? [];
      return (
        turnInput.content.length +
        history.reduce((sum, message) => sum + message.content.length, 0)
      );
    }
    case "proposal_confirm":
      return turnInput.proposalId.length + (turnInput.feedback?.length ?? 0);
    case "candidate_log":
      return turnInput.foodId.length + turnInput.foodName.length;
  }
}

// ─── Turn trace ────────────────────────────────────────────────────────

/**
 * Keeps the invocation alive while the turn drains (RFC 0008 §3.5).
 *
 * Injected by the host adapter: on Vercel that is `waitUntil`, which is itself a
 * no-op off Vercel. The host layer cannot import that SDK, so a runtime that
 * keeps the process alive on its own gets the no-op it effectively had anyway.
 */
const noopKeepAlive = (_work: Promise<void>): void => {};

/**
 * Crash replies (RFC 0008 §3.6): the cause stays in the server log, and the
 * client gets the harness's generic sentence for it. There is deliberately no
 * per-cause wording here — a missing model key fails in the adapter's
 * constructor, which is before the seam exists, so it never reaches a terminal
 * event to be worded.
 */
function crashReply(error: unknown): string | undefined {
  console.error("[chat] turn crashed", error);
  return undefined;
}

function curatorWindow(
  body: ChatRequestBody,
  turnInput: TurnInput,
  reply: string,
  turnId: string,
): readonly CuratorTurn[] {
  const history = getRequestHistory(body, turnInput) ?? [];
  const turns: CuratorTurn[] = [];
  for (let index = 0; index < history.length; index += 1) {
    const message = history[index];
    if (!message || message.role !== "user") continue;
    const next = history[index + 1];
    turns.push({
      id: message.turnId ?? `history-${index}`,
      user: message.content,
      assistant: next?.role === "assistant" ? next.content : "",
    });
  }
  if (turnInput.tag === "utterance") {
    turns.push({ id: turnId, user: turnInput.content, assistant: reply });
  }
  return turns.slice(-CURATOR_TURN_WINDOW);
}

// ─── Route handler ─────────────────────────────────────────────────────

/**
 * POST /api/chat — drive one turn through the Turn Seam.
 *
 * Accepts tagged inputs: either an utterance (model turn with full gate
 * pipeline) or a proposal_confirm (short-circuited confirmation turn).
 *
 * Streams typed AnyTurnEvents as NDJSON (one JSON object per line).
 *
 * Identity derives from the session the host verifies (the cloud host reads the
 * Authorization header), not from a client-asserted header. Missing or invalid
 * sessions return 401 before any model call (issue #82 / ADR 0002). The session
 * user identity is verified server-side and never enters model-fillable input.
 */
export async function chat(
  request: Request,
  ports: HostPorts,
  ctx: ChatRouteContext = {},
): Promise<Response> {
  // ── Parse body ────────────────────────────────────────────────────
  let body: ChatRequestBody;
  try {
    body = (await request.json()) as ChatRequestBody;
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  let turnInput: TurnInput;
  try {
    turnInput = parseChatBody(body);
  } catch (err) {
    return new Response(
      JSON.stringify({
        error: err instanceof Error ? err.message : "Invalid request body",
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  // ── Resolve the caller's identity through the host ports ──────────
  // ADR 0002 / issue #82: unauthenticated callers must not reach the
  // model path (public endpoint would otherwise burn API credits).
  const session = await ports.resolveSession(request);
  if (!session) {
    return new Response(JSON.stringify({ error: "unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  // RFC 0001: JWT sub must match session.userId before turn assembly.
  try {
    ports.assertSessionSubject(session);
  } catch (err) {
    return new Response(
      JSON.stringify({
        error: err instanceof Error ? err.message : "session subject mismatch",
      }),
      {
        status: 401,
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  const sessionUserId = session.userId;

  // Per-request, user-scoped ports: built once and reused by the quota
  // preflight below (issue #62: identity and every user-data read run under
  // least privilege).
  const scoped = ports.createScoped(session);

  // ── Quota preflight (RFC 0010 §3.3) ───────────────────────────────
  //
  // Before any port is assembled, on purpose: a refused request must make no
  // model call and leave no turn row, and the seam must not learn about quota at
  // all — refusal is runtime control, not agent behaviour (§3.3). This is also
  // why the counting read is the trace table the turn itself writes: a refusal
  // happens before that row exists, so it cannot feed the counter that produced
  // it (§5).
  const quotaNow = new Date();
  const usageReader = scoped.dailyUsage;
  const quota = await checkQuota({
    userId: sessionUserId,
    path: new URL(request.url).pathname,
    limits: ports.quotaLimits,
    now: quotaNow,
    worstCaseTurnCostUsd: estimateWorstCaseTurnCostUsd({
      bounds: ports.turnCostBounds,
      requestChars: requestChars(body, turnInput),
    }),
    readDailyUsage: (userId, dayStart) =>
      usageReader.readDailyUsage(userId, dayStart),
    // One line per refusal, as JSON so it is greppable and countable without a
    // log parser (§3.4 / #103). The route owns transport vocabulary: the gate
    // takes a log port and never reaches for a console itself.
    logRejection: (line: QuotaLogLine) =>
      console.warn(`[quota] ${JSON.stringify(line)}`),
    logUnavailable: (line: QuotaFailureLog) =>
      console.error(`[quota] ${JSON.stringify(line)}`),
  });

  if (quota.kind === "reject") {
    return new Response(JSON.stringify(quotaRejectionBody(quota.rejection)), {
      status: 429,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (quota.kind === "unavailable") {
    // Fail closed: a cap that opens when its counting source is down is not a
    // cap. The turn would lose its trace row in this state anyway.
    return new Response(JSON.stringify({ error: "quota_check_unavailable" }), {
      status: 503,
      headers: { "Content-Type": "application/json" },
    });
  }

  // ── Build ports ───────────────────────────────────────────────────
  const adapter = ports.createModelAdapter();
  const tracer = new Tracer();
  // Generated here (assembly layer) and bound to the store: the turn itself
  // never holds an id, because seq is allocated inside its generator (§3.2).
  const turnId = randomUUID();
  const trace = scoped.createTraceWriter(turnId);

  // ── Wire host-backed stores and tools ─────────────────────────────
  const proposalStore = scoped.proposalStore;
  const mealLogStore = scoped.mealLogStore;

  let tools: ReadonlyMap<string, ToolHandler> | undefined;
  let queryRunner: Awaited<ReturnType<typeof scoped.createQueryRunner>> | undefined;
  const memoryStore = scoped.layeredMemory;
  const proceduralStore = scoped.proceduralStore;
  if (turnInput.tag === "utterance") {
    queryRunner = await scoped.createQueryRunner(ports.catalog);

    const baseTools = buildToolMap(
      session.userId,
      proposalStore,
      queryRunner,
      ports.catalog,
      ports.queryCatalog,
    );
    const merged = new Map(baseTools);
    if (memoryStore) {
      for (const [k, v] of createMemoryHandlers(memoryStore, turnId)) merged.set(k, v);
    }
    if (proceduralStore) {
      for (const [k, v] of createProceduralHandlers(proceduralStore)) merged.set(k, v);
    }
    tools = merged;
  }

  let userContext: UserContext | undefined;
  let interactionStore: InteractionStore | undefined;
  // Utterance + candidate_log need safety context for proposal-relevant notices.
  // Confirm path only needs proposalStore + session user.
  if (turnInput.tag === "utterance" || turnInput.tag === "candidate_log") {
    try {
      const safety = await scoped.loadUserContext();
      if (safety) {
        userContext = safety.userContext;
        interactionStore = safety.interactionStore;
      }
    } catch (err) {
      // Keep Supabase/DB detail server-side; stable client code only.
      console.error("[chat] safety context load failed", err);
      return new Response(
        JSON.stringify({ error: "safety_context_unavailable" }),
        {
          status: 503,
          headers: { "Content-Type": "application/json" },
        },
      );
    }
  }

  // Evidence is loaded (once per instance) before assembly: a turn that cites
  // needs both halves — the text the model reads and the set the gate checks.
  const loaded = await ports.loadPinnedEvidence();

  // Retrieval is per turn, and only for a question: a proposal confirmation is a
  // commit short-circuit, and spending an embedding call to decorate it would be
  // cost with no reader.
  const retrieved =
    turnInput.tag === "utterance"
      ? await scoped.retrieveForTurn(
          turnInput.content,
          loaded?.evidence.evidenceSet.sourceVersion ?? "",
        )
      : NO_RETRIEVAL;

  let coreMemory: string | undefined;
  let proceduralMemory: string | undefined;
  let recalledMemory: string | undefined;
  let memoryIds: readonly string[] | undefined;
  let proceduralMeta: TurnProceduralMeta | undefined;
  let profile: UserProfile | null = null;
  if (turnInput.tag === "utterance") {
    try {
      profile = await scoped.readProfile(sessionUserId);
    } catch (error) {
      console.error("[chat] profile read failed", error);
    }

    if (memoryStore) {
      try {
        const profileLine = profile
          ? [
              profile.goalType ? `goal ${profile.goalType}` : "",
              profile.kcalTarget != null ? `kcal target ${profile.kcalTarget}` : "",
              profile.allergies.length > 0 ? `allergies ${profile.allergies.join(", ")}` : "",
            ]
              .filter((part) => part.length > 0)
              .join("; ")
          : undefined;
        const prepared = await prepareMemoryContext({
          store: memoryStore,
          query: turnInput.content,
          profileLine,
        });
        coreMemory = prepared.coreMemory;
        recalledMemory = prepared.recalledMemory;
        memoryIds = prepared.memoryIds;
      } catch (error) {
        console.error("[chat] memory recall failed", error);
      }
    }

    if (profile || proceduralStore) {
      try {
        const procedural = await prepareProceduralContext({
          profile,
          store: proceduralStore,
          utterance: turnInput.content,
        });
        if (procedural) {
          proceduralMemory = procedural.text;
          proceduralMeta = procedural.meta;
        }
      } catch (error) {
        console.error("[chat] procedural memory load failed", error);
      }
    }
  }

  const ledger = turnInput.tag === "utterance" ? createFactLedger() : undefined;
  const artifacts = turnInput.tag === "utterance" ? createArtifactStore() : undefined;
  let delegateDeps: DelegateDeps | undefined;
  if (turnInput.tag === "utterance" && tools && ledger && artifacts && queryRunner) {
    const runner = queryRunner;
    delegateDeps = {
      ctx: {
        adapter,
        ledger,
        artifacts,
        parentSpanId: turnId,
        userId: session.userId,
      },
      portionLookup: scoped.portionLookup,
      catalogPortion: (foodRef, alias) => catalogPortionGrams(ports.catalog.allFoods, foodRef, alias),
      logMeal: tools.get("log_meal"),
      queryCatalog: tools.get("query_catalog"),
      searchEvidence: scoped.searchEvidence ? (query) => scoped.searchEvidence!(query) : undefined,
      citationRegistry: loaded?.registry,
      evidenceSet: loaded?.evidence.evidenceSet,
      readToday: async () => {
        const date = todayDateString();
        const obs = await runner("daily_totals", { date_from: date, date_to: date }, session.userId);
        const row = obs.rows[0] as
          | { total_kcal?: number; total_protein_g?: number; total_fat_g?: number; total_carbs_g?: number }
          | undefined;
        return {
          kcal: Number(row?.total_kcal ?? 0),
          proteinG: Number(row?.total_protein_g ?? 0),
          fatG: Number(row?.total_fat_g ?? 0),
          carbsG: Number(row?.total_carbs_g ?? 0),
        };
      },
      readTarget: async () => {
        const profile = await scoped.readProfile(session.userId);
        return { kcalTarget: profile?.kcalTarget ?? null };
      },
    };
  }

  const orchestrator = turnInput.tag === "utterance" ? readOrchestratorConfig(process.env) : undefined;

  // Phase 6: fail-closed assembly (ConfirmPorts spirit for confirm path)
  const assembly = assembleChatTurnPorts({
    kind: turnInput.tag,
    adapter,
    tracer,
    trace,
    crashReply,
    summarizer: ports.createSummarizer?.(adapter),
    summaryCache: ports.summaryCache,
    sessionUserId,
    history: getRequestHistory(body, turnInput),
    catalog: ports.catalog,
    queryCatalog: ports.queryCatalog,
    catalogVersion: ports.catalog.snapshot.version,
    proposalStore,
    mealLogStore,
    tools,
    toolSchemas: tools
      ? [
          ...CHAT_TOOL_SCHEMAS,
          ...(memoryStore && turnInput.tag === "utterance" ? MEMORY_TOOL_SCHEMAS : []),
          ...(proceduralStore && turnInput.tag === "utterance" ? PROCEDURAL_TOOL_SCHEMAS : []),
        ]
      : undefined,
    ...(orchestrator
      ? {
          tier: orchestrator.tier,
          thinking: orchestrator.thinking,
          agent: "orchestrator" as const,
          spanId: turnId,
          ledger,
          artifacts,
          delegateDeps,
        }
      : {}),
    coreMemory,
    proceduralMemory,
    recalledMemory,
    memoryIds,
    proceduralMeta,
    layeredMemory: memoryStore,
    proceduralStore,
    userContext,
    interactionStore,
    evidenceText: loaded?.evidence.text,
    evidenceSet: withRetrievedSections(loaded?.evidence.evidenceSet, retrieved.sectionIds),
    citationRegistry: loaded?.registry,
    retrievedEvidence: retrieved.text,
    // Only for a question. A commit short-circuit was never meant to retrieve, and
    // stamping it `unavailable` would report an outage that never happened — the
    // conflation the attribution buckets exist to prevent.
    ...(turnInput.tag === "utterance" ? { retrievalProvenance: retrieved.provenance } : {}),
    requireTools: turnInput.tag === "utterance",
  });

  if (!assembly.ok) {
    const fail = incompleteAssemblyResult(
      assembly.reason,
      turnInput.tag === "proposal_confirm" ? turnInput.proposalId : undefined,
    );
    const encoder = new TextEncoder();
    return new Response(
      encoder.encode(
        JSON.stringify({ type: "terminal", ...fail }) + "\n",
      ),
      {
        headers: {
          "Content-Type": "application/x-ndjson",
          "Cache-Control": "no-cache, no-store",
        },
      },
    );
  }

  const turnPorts = assembly.ports;
  const schedule = ports.scheduleBackground ?? ctx.keepAlive ?? noopKeepAlive;
  const events =
    memoryStore && turnInput.tag === "utterance"
      ? afterTurnEnd(turn(turnInput, turnPorts), (event) => {
          if (event.type !== "turn_end") return;
          const turns = curatorWindow(body, turnInput, event.result.reply, turnId);
          schedule(
            curateMemories({
              store: memoryStore,
              model: curatorModelFromAdapter(adapter),
              turnId,
              turns,
            }),
          );
        })
      : turn(turnInput, turnPorts);

  // ── Stream ────────────────────────────────────────────────────────
  // The pump owns the disconnect rule (§3.5): losing the client stops the
  // framing, never the turn — every event still reaches `turn_events`.
  return new Response(
    createTurnStream(events, {
      // Sent before the first event so the page can remember which turn it is
      // watching: that is what makes a refresh mid-turn resumable (RFC 0008 §5).
      meta: {
        type: "turn_meta",
        turnId,
        schema: SCHEMA_VERSION,
        // The section titles and links a citation can be rendered with. Sent once
        // per turn, from the same load the evidence set came from, so the UI never
        // has to resolve an id against a second source that could disagree.
        ...(loaded ? { citations: loaded.index } : {}),
      },
      // No store at all is also a lost trace: reporting "false" here would tell
      // the client an unrecorded turn was recorded (RFC 0008 §3.6).
      tracePersistFailed: () => trace?.persistFailed ?? true,
      keepAlive: ctx.keepAlive ?? noopKeepAlive,
      onError: (err) => console.error("[chat] stream failed", err),
      // turn() reports its own failures as a crash terminal, so reaching the
      // error frame means something outside it broke (assembly, or the pump).
      // The missing-key wording lives in `crashReply`, not here.
      errorFrame: (err) => (err instanceof Error ? err.message : "Unknown error"),
    }),
    {
      headers: {
        "Content-Type": "application/x-ndjson",
        "Cache-Control": "no-cache, no-store",
        Connection: "keep-alive",
      },
    },
  );
}

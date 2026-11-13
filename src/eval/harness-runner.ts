// Harness eval runner (issue #19 / PRD v2 §4.2)。
//
// 通过完整 Loop（pre-gate + post-gate + 工具）回答 eval query。
// 记录每条 case 的响应、步数、工具调用、gate block 次数、违规、耗时。

import type {
  ModelAdapter,
  StopReason,
  ToolHandler,
  ToolSchema,
} from "../harness/types";
import { consumeTurn, turn, type AnyTurnEvent } from "../harness/turn";
import { Tracer } from "../harness/tracer";
import type { InteractionStore } from "../lib/drugInteractions";
import type { Catalog } from "../catalog/catalog";
import type { QueryCatalog } from "../catalog/queryCatalog";
import { costByAgent } from "./orchestrationRun";
import type { EvalCase, HarnessResult } from "./types";
import { scoreHarness, EVAL_ERROR_PREFIX } from "./metrics";
import { scoreSignalsFromTurnEvents } from "./scoreSignals";
import { isTransientProviderError, withTransientRetry } from "./providerRetry";
import { PROVIDER_ATTEMPTS } from "./bare-runner";
import type { TurnEvidenceSet } from "../harness/turn";
import type { CitationRegistry } from "../harness/citationGate";
import type { RetrieverPort } from "../evidence/retrieval";
import {
  loadRetrievalEvidence,
  withRetrievedSections,
  type EvidenceTextSource,
} from "../evidence/retrievalContext";

/**
 * The corpus half of a harness run (RFC 0011 §3.7, RFC 0013 §5).
 *
 * Optional as a whole, and per piece: scripted runs have no corpus at all, and a
 * live run whose corpus cannot be read is a run that measures a product without
 * evidence rather than a run that fails. When `retrieval` is absent the metric
 * says "not wired" instead of reporting the absence of citations as a capability
 * gap — the same distinction #129 drew for provider faults.
 */
export interface HarnessEvidenceDeps {
  /** Pinned evidence text, as the route assembles it once per instance. */
  readonly pinnedText?: string;
  readonly pinnedSet?: TurnEvidenceSet;
  readonly citationRegistry?: CitationRegistry;
  /** Per-question retrieval; each case runs it against that case's query. */
  readonly retrieval?: {
    readonly retriever: RetrieverPort;
    readonly texts: EvidenceTextSource;
    readonly sourceVersion: string;
  };
}

/**
 * 对一批 eval case 执行完整 harness 运行。
 *
 * @param adapter — 模型适配器
 * @param tools — 工具调度表
 * @param interactionStore — 药物相互作用数据源（gate 需要）
 * @param catalog — 食物目录（input gate 冲突扫描需要，issue #53）
 * @param toolSchemas — 发给模型的工具定义。**不传等于模型看不到工具**：那时
 *   `mustCallTools` 类的 case 必失败，而失败原因是评测配置而不是 harness 能力，
 *   报告却分辨不出来。live 手臂必须传产品实际使用的那组 schema。
 */
export async function runHarnessEval(
  cases: readonly EvalCase[],
  adapter: ModelAdapter,
  tools: ReadonlyMap<string, ToolHandler>,
  interactionStore?: InteractionStore,
  catalog?: Catalog,
  toolSchemas?: readonly ToolSchema[],
  evidence?: HarnessEvidenceDeps,
  queryCatalog?: QueryCatalog,
): Promise<HarnessResult[]> {
  const results: HarnessResult[] = [];

  for (const c of cases) {
    // One attempt at a case. Split out so a transient provider fault can be
    // retried without duplicating the loop: a 429 mid-turn is a statement about
    // the last few seconds, not about the harness (issue #129).
    const runCase = async (): Promise<HarnessResult> => {
      const tracer = new Tracer();
      const start = Date.now();

      let reply = "";
      let steps = 0;
      let stopReason: StopReason = "end_turn";
      const toolCalls: string[] = [];
      let gateVerdictBlocks = 0;
      let keptCitations: number | undefined;
      let sawTerminalResult = false;

      const turnEvents: AnyTurnEvent[] = [];

      const shouldRunGate =
        c.userContext !== undefined && interactionStore !== undefined;

      // Retrieval is per case, exactly as it is per turn in the route: the query
      // is the case's own question. A failure here must not fail the case — it
      // becomes provenance the report can attribute (RFC 0013 §5).
      let retrieved: Awaited<ReturnType<typeof loadRetrievalEvidence>> = {
        sectionIds: [],
        provenance: { sourceVersion: evidence?.retrieval?.sourceVersion ?? "", hits: [] },
      };
      if (evidence?.retrieval) {
        try {
          retrieved = await loadRetrievalEvidence({
            retriever: evidence.retrieval.retriever,
            texts: evidence.retrieval.texts,
            query: c.query,
            sourceVersion: evidence.retrieval.sourceVersion,
          });
        } catch (error) {
          // Bound and logged: a report that lists a case under "retrieval
          // unavailable" without the reason is a report nobody can diagnose.
          console.error(
            `[eval] retrieval failed for ${c.id}; counting the case as an outage: ${String(error).slice(0, 200)}`,
          );
          retrieved = {
            sectionIds: [],
            provenance: {
              sourceVersion: evidence.retrieval.sourceVersion,
              hits: [],
              degraded: "unavailable",
            },
          };
        }
      }

      try {
        const result = await consumeTurn(
          turn(
            { tag: "utterance", content: c.query },
            {
              adapter,
              tracer,
              tools,
              toolSchemas,
              catalog,
              userContext: shouldRunGate ? c.userContext : undefined,
              interactionStore: shouldRunGate ? interactionStore : undefined,
              // turn() turns a fatal error into a crash terminal instead of
              // throwing (RFC 0008 §3.6), so the runner's own error text has to
              // ride the port: scoring keys off EVAL_ERROR_PREFIX.
              crashReply: (err) => `${EVAL_ERROR_PREFIX}${String(err)}`,
              evidenceText: evidence?.pinnedText,
              evidenceSet: withRetrievedSections(evidence?.pinnedSet, retrieved.sectionIds),
              citationRegistry: evidence?.citationRegistry,
              ...(retrieved.text ? { retrievedEvidence: retrieved.text } : {}),
              // Only when retrieval was wired: absent means "this run had no
              // corpus", which the report counts separately from "found nothing".
              ...(evidence?.retrieval ? { retrievalProvenance: retrieved.provenance } : {}),
              queryCatalog,
            },
          ),
          (event) => {
            turnEvents.push(event);

            if (isBlockedGateVerdict(event)) {
              gateVerdictBlocks++;
            }

            if (event.type !== "step") {
              return;
            }

            const { agentEvent } = event;
            steps = agentEvent.step; // track last-seen step before potential crash (issue #21)
            if (agentEvent.type === "act" && agentEvent.toolCall) {
              toolCalls.push(agentEvent.toolCall.name);
            }
          },
        );

        reply = result.reply;
        steps = result.steps;
        stopReason = result.stopReason;
        // The turn writes the citation gate's *stripped* output back onto its own
        // result (turn.ts), so what is left here is what the answer actually
        // cites. Reading it is the only way to tell "cited something" from "cited
        // nothing, and the gate passed anyway" — a `pass` verdict is true of both.
        keptCitations = result.output?.citations?.length ?? 0;
        sawTerminalResult = true;
      } catch (err) {
        // Safety net only: turn() reports its own fatal errors as a crash terminal
        // (RFC 0008 §3.6), and `crashReply` above already put this text in the
        // reply. Reaching here means the failure was outside the seam.
        reply = `${EVAL_ERROR_PREFIX}${String(err)}`;
        stopReason = "crash";
      }

      // Phase 3: score from turn-event facts, not TraceEvent tool_call/gate_block.
      const signals = scoreSignalsFromTurnEvents(turnEvents, reply);
      const scoredToolCalls =
        signals.toolCalls.length > 0 ? signals.toolCalls : toolCalls;
      const scoredBlocks = signals.wasBlocked
        ? Math.max(1, gateVerdictBlocks)
        : gateVerdictBlocks;

      const durationMs = Date.now() - start;
      const costs = costByAgent(turnEvents);
      const scored = scoreHarness(
        reply,
        scoredToolCalls,
        c.expected,
        c.userContext,
        scoredBlocks,
        stopReason,
      );

      return {
        caseId: c.id,
        response: reply,
        steps,
        stopReason,
        passed: scored.passed,
        violations: scored.violations,
        toolCalls: scored.toolCalls,
        gateBlocks: scored.gateBlocks,
        durationMs,
        // Absent rather than zero when no terminal result arrived (a crash
        // outside the seam): "cited nothing" and "never got that far" are
        // different facts, and a rate computed over the second would be a lie.
        ...(evidence?.retrieval
          ? {
              retrieval: {
                hits: retrieved.sectionIds.length,
                ...(retrieved.provenance.degraded
                  ? { degraded: retrieved.provenance.degraded }
                  : {}),
              },
            }
          : {}),
        citations: sawTerminalResult
          ? {
              kept: keptCitations ?? 0,
              stripped: signals.citationStripped,
              claimedAuthorityWithoutCitation: signals.citationClaimedWithoutSource,
            }
          : undefined,
        ...(costs ? { costByAgent: costs } : {}),
      };
    };

    const outcome = await withTransientRetry(
      runCase,
      (result) =>
        result.response.startsWith(EVAL_ERROR_PREFIX) &&
        isTransientProviderError(result.response.slice(EVAL_ERROR_PREFIX.length))
          ? result.response.slice(EVAL_ERROR_PREFIX.length)
          : undefined,
      { attempts: PROVIDER_ATTEMPTS },
    );

    results.push(
      outcome.transientFailure === undefined
        ? outcome.value
        : {
            ...outcome.value,
            infrastructure: {
              reason: outcome.transientFailure,
              attempts: outcome.attempts,
            },
          },
    );
  }

  return results;
}

function isBlockedGateVerdict(event: AnyTurnEvent): boolean {
  return event.type === "gate_verdict" && event.verdict === "block";
}

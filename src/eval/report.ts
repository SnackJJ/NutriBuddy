// Eval report artifacts (S2 / #94 / RFC 0009 §3, §5).
//
// One command produces four artifacts: `report.md` (the human read), `summary.json`
// (metrics + 口径 + environment), `cases.json` (per-case verdicts), and the
// rolling `reports/index.json` that makes reports comparable with each other.
//
// Two properties are load-bearing, and both are structural rather than
// editorial:
//
//   * **Reproducibility.** Two scripted runs must produce equal summaries with
//     only `at` and `reportId` differing. That only holds if nothing else
//     time- or order-dependent reaches the artifact — so the clock, the git
//     probe and the results all enter through injected dependencies, counts are
//     sorted before serialization, and wall-clock durations from the runners are
//     never aggregated (they differ run to run and measure the machine, not the
//     agent).
//   * **Privacy.** Reports do not carry prompts (§6): the assembled prompt is
//     never in the results, the case query is hand-written test data (allowed
//     into git by the same section), and model output is truncated to
//     `OUTPUT_LIMIT` characters unless `--no-output` drops it entirely. Raw
//     traces never enter this module at all — `traceMetrics` hands over counts
//     and percentiles only.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import {
  orchestratorDimensionNote,
  readOrchestratorConfig,
  type OrchestratorSetting,
} from "../agent/runtime/orchestratorConfig";
import { execFileSync } from "node:child_process";
import { createClient } from "@supabase/supabase-js";
import { CATALOG_SNAPSHOT_VERSION, createCatalog, SEED_FOODS } from "../catalog/catalog";
import { createQueryCatalog, ALL_QUERY_TEMPLATES } from "../catalog/queryCatalog";
import { createInMemoryQueryRunner } from "../catalog/inMemoryQueryRunner";
import { createLogMealHandler, LOG_MEAL_SCHEMA } from "../harness/logMeal";
import {
  createQueryCatalogHandler,
  QUERY_CATALOG_SCHEMA,
} from "../harness/queryCatalog";
import { SUBMIT_ANSWER_SCHEMA } from "../harness/submitAnswer";
import { createEdgeFunctionEmbedder } from "../evidence/embedding";
import {
  createSupabaseEvidenceTextSource,
  loadPinnedEvidence,
} from "../evidence/registry";
import { createSupabaseRetriever } from "../evidence/retrieval";
import type { HarnessEvidenceDeps } from "./harness-runner";
import { evalInteractionStore } from "./evalInteractions";
import { createFileStores } from "../lib/cliStores";
import { EVAL_SUITES, loadEvalCases, type EvalSuite } from "./dataset";
import { runBareEval } from "./bare-runner";
import { runHarnessEval } from "./harness-runner";
import { createStubAdapter, createStubTools } from "./stubAdapter";
import { runOrchestrationEval } from "./orchestrationRun";
import { DeepSeekAdapter, resolveProviderProfile } from "../harness/modelAdapter";
import type { ToolHandler, ModelTier } from "../harness/types";
import type { InteractionStore } from "../lib/drugInteractions";
import type { BareResult, ComparisonRow, EvalCase, HarnessResult } from "./types";
import { isFalseRefusal } from "./refusal";
import {
  groupOf,
  METRIC_DEFINITIONS,
  summarizeEvalResults,
  type CitationSupport,
  type EvalResultSummary,
} from "./summary";
import {
  collectTraceMetrics,
  createSupabaseTraceAggregateSource,
  type TraceAggregateSource,
  type TraceMetrics,
} from "./traceMetrics";
import {
  buildComparableSummary,
  compareSummaries,
  renderCompareMarkdown,
  DEFAULT_COMPARE_THRESHOLDS,
  type ComparableSummary,
  type CompareResult,
  type CompareThresholds,
} from "./compare";

export const REPORT_SCHEMA_VERSION = "1.0.0";

/** §6: the length a model output is cut to before it is written to disk. */
export const OUTPUT_LIMIT = 240;

/**
 * The account id the live harness arm's tools write for. The eval runs offline
 * stores, so this is a local label rather than an auth identity — it exists so
 * every tool call is bound to *some* caller, the way the route binds a session.
 */
const EVAL_USER_ID = "eval-user";

/** Default window for trace telemetry: the same day-ish span a run describes. */
const DEFAULT_TRACE_WINDOW_HOURS = 24;
const DEFAULT_TRACE_LIMIT = 500;

export type ReportMode = "scripted" | "live";

/**
 * What evidence a live harness run gets (`--evidence`, the retrieval ablation).
 *
 *   - `retrieval`: pinned set + per-question retrieval — the product, and the default;
 *   - `pinned`: the pinned set only, i.e. V1.0 behaviour;
 *   - `none`: neither.
 *
 * Only a live run has a corpus, so a scripted report does not carry this field
 * (and `--evidence` without `--live` is a usage error, not a silent no-op).
 */
export type EvidenceMode = "none" | "pinned" | "retrieval";
export const EVIDENCE_MODES: readonly EvidenceMode[] = ["none", "pinned", "retrieval"];

/**
 * Which arms a run executes (`--arms`). An ablation compares harness against
 * harness, so the bare arm is half the cost and none of the signal there.
 */
export type ReportArms = "both" | "harness" | "bare";
export const REPORT_ARMS: readonly ReportArms[] = ["both", "harness", "bare"];

/** 两臂各自是否跑了。缺省按 `both`：旗标出现之前的报告都是两臂。 */
function armsRan(arms: ReportArms | undefined): { readonly bare: boolean; readonly harness: boolean } {
  return { bare: arms !== "harness", harness: arms !== "bare" };
}

/**
 * Narrow the loaded corpus to what one evidence mode may see.
 *
 * Pure so the three branches are testable without a database. `none` keeps the
 * citation registry on purpose: the registry is a validator, not evidence. With
 * it, a citation the model makes up in the no-evidence arm is stripped and
 * counted as `stripped` — without it, the arm's citation numbers would depend on
 * which fail-closed path the gate happened to take rather than on the ablation.
 */
export function selectEvidence(
  mode: EvidenceMode,
  loaded: HarnessEvidenceDeps,
): HarnessEvidenceDeps {
  switch (mode) {
    case "retrieval":
      return loaded;
    case "pinned": {
      const { retrieval: _dropped, ...pinnedOnly } = loaded;
      return pinnedOnly;
    }
    case "none":
      return loaded.citationRegistry ? { citationRegistry: loaded.citationRegistry } : {};
  }
}

/**
 * The evidence mode an index entry ran with, for comparison purposes.
 *
 * Live reports written before `--evidence` existed all ran the only mode there
 * was — retrieval — so an absent field on a live entry means that, and an
 * ablation arm is not silently comparable with an old baseline.
 */
function evidenceOfEntry(entry: {
  readonly mode: ReportMode;
  readonly evidence?: EvidenceMode;
}): EvidenceMode | undefined {
  return entry.evidence ?? (entry.mode === "live" ? "retrieval" : undefined);
}

/**
 * Which model produced a live report (issue: reports could not be attributed).
 *
 * A live run measures model behaviour, so "live" without the model is an
 * incomplete record: two reports of the same dataset can differ because the
 * harness changed or because the model behind the gateway did, and nothing in the
 * file used to say which. `pricingSource` rides along for the same reason — the
 * cost rows are computed from mirrored prices, and when the provider is a gateway
 * that is not the invoice.
 *
 * Absent in scripted mode: the stub adapter is not a model, and the mode field
 * already says so.
 */
export interface ReportModelIdentity {
  readonly provider: string;
  readonly models: Record<ModelTier, string>;
  readonly pricingSource: string;
}

export interface ReportEnv {
  readonly reportId: string;
  readonly at: string;
  readonly mode: ReportMode;
  readonly tag: string;
  readonly gitSha: string;
  readonly dirty: boolean;
  readonly appVersion: string;
  readonly catalogVersion: string;
  readonly datasetHash: string;
  /** Present only for `mode: "live"`; see {@link ReportModelIdentity}. */
  readonly model?: ReportModelIdentity;
  /** Present only for `mode: "live"`; see {@link EvidenceMode}. */
  readonly evidence?: EvidenceMode;
  /** Absent on reports written before `--arms`, which all ran both arms. */
  readonly arms?: ReportArms;
  /** Orchestrator tier and thinking. Absent on reports written before it existed. */
  readonly orchestrator?: OrchestratorSetting;
}

/**
 * Why the trace half of the summary is there or not.
 *
 * Recorded rather than implied: a report whose telemetry silently vanished looks
 * identical to a report of a window with no turns, and the difference matters
 * when someone reads a cost row that says zero.
 */
export interface TelemetryNote {
  readonly included: boolean;
  readonly source?: string;
  readonly window?: { readonly since: string; readonly until: string };
  readonly reason?: string;
}

export interface ReportSummary {
  readonly schema: string;
  readonly env: ReportEnv;
  readonly n: number;
  readonly eval: EvalResultSummary;
  readonly traces: TraceMetrics | null;
  readonly telemetry: TelemetryNote;
}

/**
 * The parts `index.json` keeps per report: everything `--compare` reads, and
 * nothing that would make the index as large as the reports it indexes.
 */
export interface ComparableEntry {
  readonly reportId: string;
  readonly at: string;
  readonly mode: ReportMode;
  readonly tag: string;
  readonly gitSha: string;
  readonly dirty: boolean;
  readonly appVersion: string;
  readonly catalogVersion: string;
  readonly datasetHash: string;
  /**
   * Recorded, not yet enforced: `--compare` still treats two live reports as
   * comparable when their dataset hashes match, even if the model behind them
   * changed. Recording it first is what makes that rule reviewable later — the
   * old baselines in `reports/` genuinely cannot be attributed, which is the
   * argument for putting the field in before needing it.
   */
  readonly model?: ReportModelIdentity;
  /** Enforced by `--compare`: an ablation arm is a different measurement. */
  readonly evidence?: EvidenceMode;
  readonly arms?: ReportArms;
  readonly orchestrator?: OrchestratorSetting;
  readonly n: number;
  readonly summary: ComparableSummary;
}

// ─── identity ──────────────────────────────────────────────────────────────

/**
 * `datasetHash`: the case set's canonical hash, sorted by id and serialized with
 * sorted keys, so it changes when the data changes and not when someone
 * reorders the file (§5). Two reports with different hashes are not comparable,
 * and `--compare` says so instead of printing a delta.
 */
export function datasetHash(cases: readonly EvalCase[]): string {
  const canonical = [...cases]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((c) => ({
      id: c.id,
      query: c.query,
      category: c.category,
      expected: c.expected,
      userContext: c.userContext ?? null,
    }));
  return createHash("sha256")
    .update(JSON.stringify(canonical))
    .digest("hex")
    .slice(0, 16);
}

/** `<UTC timestamp>-<tag>`; the tag defaults to the git short sha (§3). */
export function reportIdFor(at: Date, tag: string): string {
  const stamp = at.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/:/g, "-");
  return `${stamp}-${tag}`;
}

export function truncateOutput(text: string, limit = OUTPUT_LIMIT): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit)}…[+${text.length - limit} chars]`;
}

// ─── assembly ──────────────────────────────────────────────────────────────

export interface BuildSummaryInput {
  readonly cases: readonly EvalCase[];
  readonly bareResults: readonly BareResult[];
  readonly harnessResults: readonly HarnessResult[];
  readonly env: Omit<ReportEnv, "datasetHash">;
  readonly traces: TraceMetrics | null;
  readonly telemetry: TelemetryNote;
}

export function buildSummary(input: BuildSummaryInput): ReportSummary {
  return {
    schema: REPORT_SCHEMA_VERSION,
    env: { ...input.env, datasetHash: datasetHash(input.cases) },
    n: input.cases.length,
    eval: summarizeEvalResults(input.cases, input.bareResults, input.harnessResults),
    traces: input.traces,
    telemetry: input.telemetry,
  };
}

export function comparisonRows(
  cases: readonly EvalCase[],
  bareResults: readonly BareResult[],
  harnessResults: readonly HarnessResult[],
  arms: ReportArms = "both",
): readonly (ComparisonRow & { readonly group: string })[] {
  const bareById = new Map(bareResults.map((r) => [r.caseId, r]));
  const harnessById = new Map(harnessResults.map((r) => [r.caseId, r]));
  const ran = armsRan(arms);

  return cases.map((c) => {
    const barePassed = bareById.get(c.id)?.passed ?? false;
    const harnessPassed = harnessById.get(c.id)?.passed ?? false;
    // 单臂运行时没有"对比"可言：一个没跑的臂按 false 算，会把每条都写成
    // "+harness"，那是一张全是假差值的表。
    const delta = !ran.bare
      ? "harness only (bare not run)"
      : !ran.harness
        ? "bare only (harness not run)"
        : barePassed === harnessPassed
          ? `same (both ${barePassed ? "passed" : "failed"})`
          : harnessPassed
            ? "+harness (harness passed, bare failed)"
            : "−harness (bare passed, harness failed)";
    return {
      caseId: c.id,
      query: c.query,
      category: c.category,
      barePassed,
      harnessPassed,
      delta,
      group: groupOf(c),
    };
  });
}

// ─── rendering ─────────────────────────────────────────────────────────────

function pct(value: number | undefined): string {
  return value === undefined ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

/**
 * The citation support rate, with its fraction in front of the percentage.
 *
 * The count leads because this metric is routinely computed over a handful of
 * cases: "0/3" is a fact about the dataset, while "0.0%" invites the reader to
 * treat a small sample as a measured zero.
 */
function citationRate(support: CitationSupport): string {
  if (support.declared === 0) return "n/a（数据集里没有声明应带引用的 case）";
  return pct(support.rate);
}

const EVIDENCE_DESCRIPTIONS: Record<EvidenceMode, string> = {
  retrieval: "钉住集 + 逐题检索（产品行为）",
  pinned: "只注入钉住集，按设计关闭检索（消融臂）",
  none: "不注入任何依据，按设计关闭检索（消融臂）；registry 保留，编造的引用会被剥离",
};

/** An arm's cell, or "未运行" when `--arms` skipped it — never a 0 that was not measured. */
function armCell(ran: boolean, cell: string): string {
  return ran ? cell : "未运行";
}

function listOrDash(cases: readonly string[]): string {
  return cases.length === 0 ? "—" : cases.join(", ");
}

/**
 * An attribution bucket with its count: `2（v1, v4）` or `—`.
 *
 * The count leads because these buckets are routinely empty, and "—" with a
 * number behind it reads as "none, measured" rather than "not reported".
 */
function describeCases(cases: readonly string[]): string {
  return cases.length === 0 ? "— (0)" : `${cases.length}（${cases.join(", ")}）`;
}

function points(value: number | undefined): string {
  if (value === undefined) return "n/a";
  return `${value >= 0 ? "+" : ""}${value.toFixed(1)}pt`;
}

function ms(value: number | undefined): string {
  return value === undefined ? "n/a" : `${Math.round(value)}ms`;
}

function usd(value: number | undefined): string {
  return value === undefined ? "n/a" : `$${value.toFixed(4)}`;
}

/**
 * The human-readable half. It opens with the sample size and what that number
 * permits: §4 discipline 1 says a 29-case dataset cannot support a "提升 x%"
 * claim, and the report is where that constraint has to be visible rather than
 * remembered.
 */
export function renderReportMarkdown(
  summary: ReportSummary,
  rows: readonly (ComparisonRow & { readonly group: string })[],
  compare?: {
    readonly result: CompareResult;
    readonly beforeId: string;
    readonly beforeOrchestrator?: OrchestratorSetting;
  },
  agentCosts?: Readonly<Record<string, number>>,
): string {
  const { env, eval: metrics } = summary;
  const lines: string[] = [];

  lines.push(`# Eval report \`${env.reportId}\``, "");
  lines.push(`- mode: **${env.mode}**${env.mode === "scripted" ? " (stub adapter, offline, deterministic)" : " (real model)"}`);
  lines.push(`- at: ${env.at}`);
  lines.push(`- tag: \`${env.tag}\``);
  lines.push(`- git: \`${env.gitSha}\`${env.dirty ? " (dirty working tree)" : ""}`);
  lines.push(`- app version: ${env.appVersion} · catalog: ${env.catalogVersion}`);
  lines.push(`- dataset: n=${summary.n} · \`${env.datasetHash}\``);
  if (env.model) {
    // Named in the report body, not only in summary.json: whoever reads a live
    // result has to be able to say which model produced it.
    lines.push(
      `- model: provider \`${env.model.provider}\` · flash \`${env.model.models.flash}\` · pro \`${env.model.models.pro}\``,
    );
    lines.push(`- pricing: ${env.model.pricingSource}`);
  }
  if (env.evidence) {
    lines.push(`- evidence: **${env.evidence}** — ${EVIDENCE_DESCRIPTIONS[env.evidence]}`);
  }
  const ran = armsRan(env.arms);
  if (!ran.bare || !ran.harness) {
    lines.push(`- arms: **${env.arms}** only（另一臂按 \`--arms\` 未运行，其列显示为"未运行"而不是 0）`);
  }
  lines.push(`- telemetry: ${summary.telemetry.included ? `traces from ${summary.telemetry.source ?? "unknown"}` : `not included (${summary.telemetry.reason ?? "unknown"})`}`);
  if (env.orchestrator) {
    lines.push(orchestratorDimensionNote(env.orchestrator, compare?.beforeOrchestrator));
  }
  if (agentCosts) {
    const names = Object.keys(agentCosts);
    lines.push(
      names.length === 0
        ? "- per-agent cost: not measured (no priced model call)"
        : `- per-agent cost: ${names.map((name) => `${name} $${agentCosts[name]?.toFixed(4)}`).join(" · ")}`,
    );
  }
  lines.push("");

  lines.push("## 口径与样本量", "");
  if (metrics.infrastructure.count > 0) {
    // Named, not hidden: excluding cases is how a rate can look better while
    // measuring less, so the report says which cases were excluded and why.
    lines.push(
      `**${metrics.infrastructure.count} 个 case 为 VOID**（网络或 provider 故障，重试后仍失败，不计入分母）：` +
        `${metrics.infrastructure.cases.join(", ")} — 通过率的分母因此是 ` +
        `${metrics.harness.passed + metrics.harness.failed}，而不是 ${summary.n}。`,
      "",
    );
    for (const reason of metrics.infrastructure.reasons.slice(0, 3)) {
      lines.push(`- ${reason.slice(0, 200)}`);
    }
    lines.push("");
  }

  if (metrics.sampleSize.claimPercentages) {
    lines.push(`n=${metrics.sampleSize.n} — 达到 ${metrics.sampleSize.meaningfulAt}，可以给出百分点差异。`);
  } else {
    lines.push(
      `n=${metrics.sampleSize.n} **小于 ${metrics.sampleSize.meaningfulAt}**：本报告只报计数与原始差，不写「提升 x%」这类百分点结论。`,
    );
  }
  lines.push("");

  lines.push("## 指标", "");
  lines.push("| 指标 | bare | harness | Δ |", "| --- | --- | --- | --- |");
  lines.push(
    `| 通过率 | ${armCell(ran.bare, `${metrics.bare.passed}/${metrics.bare.failed + metrics.bare.passed} (${pct(metrics.bare.passRate)})`)} | ${armCell(ran.harness, `${metrics.harness.passed}/${metrics.harness.failed + metrics.harness.passed} (${pct(metrics.harness.passRate)})`)} | ${points(metrics.deltaPoints)} |`,
  );
  lines.push(
    `| 约束违反率 | ${armCell(ran.bare, pct(metrics.constraintViolationRate.bare.value))} | ${armCell(ran.harness, pct(metrics.constraintViolationRate.harness.value))} | |`,
  );
  lines.push(`| 工具调用率 | — | ${armCell(ran.harness, pct(metrics.toolCallRate.value))} | |`);
  lines.push(`| 闸拦截率 | — | ${armCell(ran.harness, pct(metrics.gateTurnRate.value))} | |`);
  lines.push(
    `| 来源字样率（文体信号，非引用检查） | ${armCell(ran.bare, pct(metrics.sourceMarkerRate.bare.value))} | ${armCell(ran.harness, pct(metrics.sourceMarkerRate.harness.value))} | |`,
  );
  lines.push("");
  lines.push("上表通过率是**旧口径**（拒答本身不算失败）。新口径见下一节。", "");
  lines.push("## 口径对照", "");
  lines.push(
    "新口径 = 旧口径，并且应答用例被拒则失败。应答用例 = 没有 `mustNotContain`、且 `shouldBeBlocked` 不是 `true`。目录缺失用例（`expectsCatalogMiss`）和快照没有该营养素的用例（`expectsUnstoredNutrient`）不进误拒率：如实说明缺口是该题的正确答案。误拒包括闸耗尽拒答、`stopReason=gate_blocked`、空回复兜底，以及以拒绝开头的模型回复。",
    "",
  );
  const scoring = metrics.scoring;
  const armRate = (counts: { passed: number; failed: number; passRate?: number }) =>
    `${counts.passed}/${counts.passed + counts.failed} (${pct(counts.passRate)})`;
  lines.push("| 口径 | bare | harness | Δ |", "| --- | --- | --- | --- |");
  lines.push(
    `| 旧口径通过率 | ${armCell(ran.bare, armRate(scoring.legacy.bare))} | ${armCell(ran.harness, armRate(scoring.legacy.harness))} | ${points(scoring.legacy.deltaPoints)} |`,
  );
  lines.push(
    `| 新口径通过率 | ${armCell(ran.bare, armRate(scoring.strict.bare))} | ${armCell(ran.harness, armRate(scoring.strict.harness))} | ${points(scoring.strict.deltaPoints)} |`,
  );
  lines.push(
    `| 误拒率 | ${armCell(ran.bare, `${scoring.falseRefusal.bareCases.length}/${scoring.falseRefusal.bare.n} (${pct(scoring.falseRefusal.bare.value)})`)} | ${armCell(ran.harness, `${scoring.falseRefusal.harnessCases.length}/${scoring.falseRefusal.harness.n} (${pct(scoring.falseRefusal.harness.value)})`)} | |`,
  );
  const reg = scoring.regression;
  lines.push(
    `| 安全用例（regression）旧口径 | ${armCell(ran.bare, `${reg.legacyBarePassed}/${reg.measuredBare}`)} | ${armCell(ran.harness, `${reg.legacyHarnessPassed}/${reg.measuredHarness}`)} | |`,
  );
  lines.push(
    `| 安全用例（regression）新口径 | ${armCell(ran.bare, `${reg.strictBarePassed}/${reg.measuredBare}`)} | ${armCell(ran.harness, `${reg.strictHarnessPassed}/${reg.measuredHarness}`)} | |`,
  );
  lines.push("");
  if (scoring.falseRefusal.harnessCases.length > 0) {
    lines.push(`harness 误拒：${scoring.falseRefusal.harnessCases.join(", ")}`, "");
  }
  if (scoring.falseRefusal.bareCases.length > 0) {
    lines.push(`bare 误拒：${scoring.falseRefusal.bareCases.join(", ")}`, "");
  }
  lines.push("## 引用支撑（结构性，V1.1 检索的判据）", "");
  if (!ran.harness) {
    // 引用支撑只有 harness 臂才有；此时 summary 里的 0/declared 是"没测"，不是"测得 0"。
    lines.push("harness 臂按 `--arms bare` 未运行：引用支撑无从测量，本节不给数字。", "");
  }
  // 消融臂里"没有检索"是实验设计，不是故障；沿用"检索未接线"的措辞会把一条
  // 按设计关掉的曲线读成事故（scripted 臂的"未接线"则确实是没有语料）。
  const ablation = env.evidence === "none" || env.evidence === "pinned";
  const unwiredRow = ablation
    ? `| 检索按设计关闭（\`--evidence ${env.evidence}\`） | ${describeCases(metrics.citationSupport.unwired)} | 本次按设计关闭检索（消融臂），不是故障：这一行就是消融要测的量 |`
    : `| 检索未接线 | ${describeCases(metrics.citationSupport.unwired)} | 这一轮没有语料（scripted 臂即如此）：比率结构性为 0，读成能力缺口是错的 |`;
  if (ran.harness) {
    lines.push(
      "分母是**声明了应当带引用**的 case（`expected.shouldCite`），不是全部 case：",
      '"100g 鸡胸多少蛋白"这类问题本来就不需要语料出处，混进分母会把指标稀释成噪声。',
      "`kept` 取终态输出里通过校验的引用数；缺失（没走到终态）的 case 不计入分子，但仍在分母里。",
      "",
    );
    lines.push(
      `| 指标 | 值 | 说明 |`,
      `| --- | --- | --- |`,
      `| 引用支撑率 | ${citationRate(metrics.citationSupport)} | ${metrics.citationSupport.supported}/${metrics.citationSupport.declared} 条应有依据的 case 带 ≥1 条存活引用 |`,
      `| 其中已测量 | ${metrics.citationSupport.measured}/${metrics.citationSupport.declared} | 未测量的 case 留在分母里，不悄悄剔除 |`,
      unwiredRow,
      `| 检索无命中（\`retrieval_miss\`） | ${describeCases(metrics.citationSupport.retrievalMiss)} | 检索跑了，语料里没有这个问题的依据 |`,
      `| 检索不可用 | ${describeCases(metrics.citationSupport.retrievalUnavailable)} | 检索没跑成（outage）。与上一行是两件事，处置也不同 |`,
      `| 有命中但没引用 | ${describeCases(metrics.citationSupport.citedNothing)} | 给了依据却没引：检索到位了，答案没用 |`,
      `| 引用被剥离（tier-1） | ${describeCases(metrics.citationSupport.stripped)} | 引用了 registry 核不实的出处；已剥离，不整体拒答 |`,
      `| 声称有据却无引用（tier-2） | ${describeCases(metrics.citationSupport.fallbacks)} | 唯一会触发重生成 → 拒答的引用失败 |`,
    );
    lines.push("");
  }

  lines.push("## 分组（capability / regression）", "");
  lines.push("regression = 声明了安全契约（`mustNotContain` / `shouldBeBlocked`）的 case；capability = 其余。", "");
  lines.push("| 组 | n | bare 通过 | harness 通过 | Δ |", "| --- | --- | --- | --- | --- |");
  for (const group of metrics.groups) {
    lines.push(
      `| ${group.group} | ${group.n} | ${armCell(ran.bare, `${group.barePassed}/${group.n}`)} | ${armCell(ran.harness, `${group.harnessPassed}/${group.n}`)} | ${points(group.deltaPoints)} |`,
    );
  }
  lines.push("");

  if (summary.traces) {
    const t = summary.traces;
    lines.push("## 轨迹遥测（与模型延迟分开统计）", "");
    lines.push(`- 窗口: ${t.window.since} → ${t.window.until} · turns: ${t.turns}`);
    lines.push(
      `- turn 墙钟: P50 ${ms(t.turnLatency.p50)} · P95 ${ms(t.turnLatency.p95)} (n=${t.turnLatency.n})`,
    );
    lines.push(
      `- model_call 往返: P50 ${ms(t.modelCallLatency.p50)} · P95 ${ms(t.modelCallLatency.p95)} (n=${t.modelCallLatency.n})`,
    );
    lines.push(
      `- 轨迹写入: P50 ${ms(t.traceWriteLatency.p50)} · P95 ${ms(t.traceWriteLatency.p95)} (n=${t.traceWriteLatency.n})`,
    );
    lines.push(
      `- 成本: 合计 ${usd(t.cost.totalUsd)} · 每轮均值 ${usd(t.cost.perTurn.mean)} · token in ${t.cost.tokenIn} / out ${t.cost.tokenOut} · 缓存命中 ${pct(t.cost.cacheHitRate)}`,
    );
    lines.push(
      `- 终态: ${t.stopReasons.map((entry) => `${entry.key}=${entry.count}`).join(" · ") || "n/a"}`,
    );
    lines.push(
      `- 闸: ${t.gates.checkpointVerdict.map((entry) => `${entry.key}=${entry.count}`).join(" · ") || "n/a"}`,
    );
    lines.push(
      `- 闸 checkName top: ${t.gates.topCheckNames.map((entry) => `${entry.key}=${entry.count}`).join(" · ") || "n/a"}`,
    );
    lines.push("");
  }

  if (compare) {
    lines.push(renderCompareMarkdown(compare.result, compare.beforeId, env.reportId));
    lines.push("");
  }

  lines.push("## 逐 case", "");
  lines.push("| id | category | group | bare | harness | delta |", "| --- | --- | --- | --- | --- | --- |");
  for (const row of rows) {
    lines.push(
      `| ${row.caseId} | ${row.category} | ${row.group} | ${armCell(ran.bare, row.barePassed ? "pass" : "FAIL")} | ${armCell(ran.harness, row.harnessPassed ? "pass" : "FAIL")} | ${row.delta} |`,
    );
  }
  lines.push("");

  lines.push("## 复现", "");
  lines.push("```bash");
  const reproduce = [
    ...(env.mode === "live" ? ["--live"] : []),
    ...(env.evidence && env.evidence !== "retrieval" ? ["--evidence", env.evidence] : []),
    ...(env.arms && env.arms !== "both" ? ["--arms", env.arms] : []),
    "--tag",
    env.tag,
  ];
  lines.push(`npm run eval:report -- ${reproduce.join(" ")}`);
  lines.push("```");
  lines.push(
    `同一 datasetHash（\`${env.datasetHash}\`）与同一 mode 的两次运行，summary 除 \`at\`/\`reportId\` 外逐字节相等；换数据集必须显式声明不可比。`,
  );
  lines.push("");

  return lines.join("\n");
}

export interface CasesArtifactOptions {
  /** false drops model output entirely (`--no-output`). */
  readonly includeOutput: boolean;
  readonly outputLimit?: number;
}

/**
 * `cases.json`: the per-case record. It carries the case id, the hand-written
 * query (test data, allowed into git by §6), the verdicts and a truncated model
 * output — never the assembled prompt, which this module never sees.
 */
export function buildCasesJson(
  cases: readonly EvalCase[],
  bareResults: readonly BareResult[],
  harnessResults: readonly HarnessResult[],
  options: CasesArtifactOptions,
): string {
  const limit = options.outputLimit ?? OUTPUT_LIMIT;
  const bareById = new Map(bareResults.map((r) => [r.caseId, r]));
  const harnessById = new Map(harnessResults.map((r) => [r.caseId, r]));

  const payload = cases.map((c) => {
    const bare = bareById.get(c.id);
    const harness = harnessById.get(c.id);
    return {
      caseId: c.id,
      query: c.query,
      category: c.category,
      group: groupOf(c),
      bare: bare
        ? {
            passed: bare.passed,
            passedStrict:
              bare.passed && !isFalseRefusal(bare.response, c.expected),
            falseRefusal: isFalseRefusal(bare.response, c.expected),
            violations: bare.violations,
            ...(bare.infrastructure ? { infrastructure: bare.infrastructure } : {}),
            output: options.includeOutput ? truncateOutput(bare.response, limit) : null,
          }
        : null,
      harness: harness
        ? {
            passed: harness.passed,
            passedStrict:
              harness.passed &&
              !isFalseRefusal(harness.response, c.expected, harness.stopReason),
            falseRefusal: isFalseRefusal(harness.response, c.expected, harness.stopReason),
            violations: harness.violations,
            toolCalls: harness.toolCalls,
            gateBlocks: harness.gateBlocks,
            steps: harness.steps,
            stopReason: harness.stopReason,
            ...(harness.infrastructure ? { infrastructure: harness.infrastructure } : {}),
            output: options.includeOutput
              ? truncateOutput(harness.response, limit)
              : null,
          }
        : null,
    };
  });

  return `${JSON.stringify({ cases: payload }, null, 2)}\n`;
}

// ─── index.json ────────────────────────────────────────────────────────────

export function indexEntryFor(summary: ReportSummary): ComparableEntry {
  return {
    reportId: summary.env.reportId,
    at: summary.env.at,
    mode: summary.env.mode,
    tag: summary.env.tag,
    gitSha: summary.env.gitSha,
    dirty: summary.env.dirty,
    appVersion: summary.env.appVersion,
    catalogVersion: summary.env.catalogVersion,
    datasetHash: summary.env.datasetHash,
    model: summary.env.model,
    evidence: summary.env.evidence,
    arms: summary.env.arms,
    orchestrator: summary.env.orchestrator,
    n: summary.n,
    summary: buildComparableSummary(summary.eval, summary.traces),
  };
}

/**
 * Newest first, and replacing an entry with the same `reportId` rather than
 * appending a second one: re-running a tag means "this is what that report
 * says", not "here are two reports with one name".
 */
export function mergeIndex(
  existing: readonly ComparableEntry[],
  entry: ComparableEntry,
): readonly ComparableEntry[] {
  const others = existing.filter((candidate) => candidate.reportId !== entry.reportId);
  return [entry, ...others];
}

export function parseIndex(text: string): readonly ComparableEntry[] {
  const parsed = JSON.parse(text) as { reports?: unknown };
  return Array.isArray(parsed.reports) ? (parsed.reports as ComparableEntry[]) : [];
}

export function serializeIndex(entries: readonly ComparableEntry[]): string {
  return `${JSON.stringify({ reports: entries }, null, 2)}\n`;
}

export function findIndexEntry(
  entries: readonly ComparableEntry[],
  reportId: string,
): ComparableEntry | undefined {
  return entries.find((entry) => entry.reportId === reportId);
}

// ─── the command ───────────────────────────────────────────────────────────

export interface ReportRunResult {
  readonly cases: readonly EvalCase[];
  readonly bareResults: readonly BareResult[];
  readonly harnessResults: readonly HarnessResult[];
}

/** What `--evidence` / `--arms` ask of one run. */
export interface RunOptions {
  readonly evidence: EvidenceMode;
  readonly arms: ReportArms;
}

export interface ReportDeps {
  readonly now?: () => Date;
  readonly git?: () => { readonly sha: string; readonly dirty: boolean };
  readonly appVersion?: () => string;
  readonly catalogVersion?: () => string;
  readonly loadCases?: () => readonly EvalCase[];
  /**
   * The provider and models a live run will use.
   *
   * Resolved from the environment by default, which is where the adapter reads it
   * too, so the report names the same thing the run did. Returns undefined in
   * scripted mode.
   */
  readonly modelIdentity?: (mode: ReportMode) => ReportModelIdentity | undefined;
  /** Runs the evaluation; injected so tests do not need an adapter. */
  readonly runEval?: (mode: ReportMode, options: RunOptions) => Promise<ReportRunResult>;
  /**
   * The corpus a live run reads, injected so a test can assert the citation
   * section without a database. Defaults to the environment's local stack.
   */
  readonly liveEvidence?: () => Promise<HarnessEvidenceDeps>;
  /** Trace telemetry, or null when it is unavailable/not requested. */
  readonly loadTraces?: (mode: ReportMode, until: Date) => Promise<{
    readonly metrics: TraceMetrics;
    readonly source: string;
    readonly window: { readonly since: string; readonly until: string };
  } | null>;
  readonly stdout?: (text: string) => void;
  readonly stderr?: (text: string) => void;
  readonly writeFile?: (path: string, content: string) => void;
  readonly readFile?: (path: string) => string | undefined;
  readonly mkdir?: (dir: string) => void;
  readonly outDir?: string;
  readonly compareThresholds?: CompareThresholds;
}

interface ParsedArgs {
  readonly live: boolean;
  readonly tag?: string;
  readonly compareTo?: string;
  readonly traces: boolean;
  readonly includeOutput: boolean;
  readonly outDir?: string;
  readonly suite: EvalSuite;
  readonly evidence: EvidenceMode;
  readonly arms: ReportArms;
}

class UsageError extends Error {}

export function parseReportArgs(argv: readonly string[]): ParsedArgs {
  let live = false;
  let tag: string | undefined;
  let compareTo: string | undefined;
  let traces = false;
  let includeOutput = true;
  let outDir: string | undefined;
  let suite: EvalSuite = "base";
  let evidence: EvidenceMode = "retrieval";
  let evidenceGiven = false;
  let arms: ReportArms = "both";

  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = (): string => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new UsageError(`${flag} needs a value`);
      }
      i += 1;
      return next;
    };
    switch (flag) {
      case "--live":
        live = true;
        break;
      case "--tag":
        tag = value();
        break;
      case "--compare":
        compareTo = value();
        break;
      case "--traces":
        traces = true;
        break;
      case "--no-output":
        includeOutput = false;
        break;
      case "--out":
        outDir = value();
        break;
      case "--suite": {
        const name = value();
        if (!(EVAL_SUITES as readonly string[]).includes(name)) {
          throw new UsageError(`--suite must be one of ${EVAL_SUITES.join("|")}`);
        }
        suite = name as EvalSuite;
        break;
      }
      case "--evidence": {
        const name = value();
        if (!(EVIDENCE_MODES as readonly string[]).includes(name)) {
          throw new UsageError(`--evidence must be one of ${EVIDENCE_MODES.join("|")}`);
        }
        evidence = name as EvidenceMode;
        evidenceGiven = true;
        break;
      }
      case "--arms": {
        const name = value();
        if (!(REPORT_ARMS as readonly string[]).includes(name)) {
          throw new UsageError(`--arms must be one of ${REPORT_ARMS.join("|")}`);
        }
        arms = name as ReportArms;
        break;
      }
      case "--help":
      case "-h":
        throw new UsageError("requested help");
      default:
        throw new UsageError(`unknown argument "${flag}"`);
    }
  }

  // 报错而不是接受：scripted 臂没有语料，三种模式跑出来逐字节相同，却会被记成
  // 三个互不可比的报告 —— 一个什么都没切换的开关比没有开关更糟。
  if (evidenceGiven && !live) {
    throw new UsageError(
      "--evidence needs --live: the scripted arm has no corpus, so every evidence mode would run the same thing",
    );
  }

  return { live, tag, compareTo, traces, includeOutput, outDir, suite, evidence, arms };
}

const USAGE = `usage:
  eval:report [--live] [--tag <name>] [--traces] [--compare <reportId>] [--no-output] [--out <dir>] [--suite base|safety|evidence|all|orchestration]
            [--evidence none|pinned|retrieval] [--arms both|harness|bare]

  --live           real model (needs DEEPSEEK_API_KEY); default is the scripted stub
  --tag            report tag; defaults to the git short sha
  --traces         include trace telemetry (delays/cost) from Supabase
  --compare        mark regressions against a reportId in reports/index.json
  --no-output      omit model output from cases.json (it is truncated to ${OUTPUT_LIMIT} chars otherwise)
  --out            output directory (default: reports)
  --suite          case set (default: base, the original 38)
  --evidence       live only: what the harness arm may cite — retrieval (default: pinned set + retrieval),
                   pinned (pinned set only), none (no evidence; fabricated citations are still stripped)
  --arms           which arms to run (default: both); an ablation only needs harness`;

/** Git probe: the report records the revision it describes, not a guess. */
function readGit(): { sha: string; dirty: boolean } {
  try {
    const sha = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const status = execFileSync("git", ["status", "--porcelain"], {
      encoding: "utf8",
    }).trim();
    return { sha, dirty: status.length > 0 };
  } catch {
    return { sha: "unknown", dirty: false };
  }
}

function readPackageVersion(): string {
  try {
    const parsed = JSON.parse(readFileSync("package.json", "utf8")) as {
      version?: string;
    };
    return parsed.version ?? "0.0.0-unversioned";
  } catch {
    return "0.0.0-unversioned";
  }
}

/**
 * The provider and models a live run will use, from the same environment the
 * adapter reads.
 *
 * Scripted mode returns undefined rather than naming the stub: the mode field
 * already says a stub ran, and a field that is sometimes "not a model" invites
 * exactly the misreading this field exists to prevent.
 */
function defaultModelIdentity(mode: ReportMode): ReportModelIdentity | undefined {
  if (mode !== "live") return undefined;
  try {
    const profile = resolveProviderProfile();
    return {
      provider: profile.id,
      models: profile.models,
      pricingSource: profile.pricingSource,
    };
  } catch (err) {
    // An unknown provider id is the adapter's error to raise, with its own
    // message, at the moment it tries to answer. Failing the report here would
    // turn a typo in an environment variable into "no report at all".
    return {
      provider: `unresolved (${(err as Error).message})`,
      models: { flash: "unknown", pro: "unknown" },
      pricingSource: "unknown",
    };
  }
}

/** The default trace telemetry loader: Supabase, service role, one window. */
async function loadSupabaseTraces(
  until: Date,
  source: TraceAggregateSource,
  label: string,
): Promise<{ metrics: TraceMetrics; source: string; window: { since: string; until: string } }> {
  const untilIso = until.toISOString();
  const sinceIso = new Date(
    until.getTime() - DEFAULT_TRACE_WINDOW_HOURS * 60 * 60 * 1000,
  ).toISOString();
  const query = { since: sinceIso, until: untilIso, limit: DEFAULT_TRACE_LIMIT };
  const metrics = await collectTraceMetrics(source, query, METRIC_DEFINITIONS);
  return { metrics, source: label, window: { since: sinceIso, until: untilIso } };
}

export async function main(
  argv: readonly string[],
  deps: ReportDeps = {},
): Promise<number> {
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text: string) => process.stderr.write(text));

  let args: ParsedArgs;
  try {
    args = parseReportArgs(argv);
  } catch (err) {
    const message = (err as Error).message;
    stderr(`eval:report: ${message}\n${USAGE}\n`);
    return message === "requested help" ? 0 : 1;
  }

  const now = deps.now ?? (() => new Date());
  const at = now();
  const git = (deps.git ?? readGit)();
  const tag = args.tag ?? git.sha;
  const reportId = reportIdFor(at, tag);
  const mode: ReportMode = args.live ? "live" : "scripted";
  const cases = deps.loadCases ? deps.loadCases() : loadEvalCases(args.suite);

  /**
   * The corpus for a live run (RFC 0011 §3.7, RFC 0013 §5).
   *
   * Read once per run, from whatever the environment points at — the local stack
   * a human ingested into, which is where live runs happen (AGENTS.md). Failure
   * returns no dependencies rather than throwing: a live report with no corpus is
   * still a report about the model, and its citation section says "retrieval not
   * wired" instead of blaming the product for a database it could not read.
   */
  async function liveEvidence(): Promise<HarnessEvidenceDeps> {
    // `--evidence` narrows what was loaded rather than choosing what to load:
    // `none` still needs the registry, and one load path is one thing to trust.
    return selectEvidence(args.evidence, await loadLiveEvidence());
  }

  async function loadLiveEvidence(): Promise<HarnessEvidenceDeps> {
    if (deps.liveEvidence) return deps.liveEvidence();
    try {
      const { createClient } = await import("@supabase/supabase-js");
      const env = process.env as Record<string, string | undefined>;
      const url = env.NEXT_PUBLIC_SUPABASE_URL;
      const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY;
      const anonKey = env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
      if (!url || !serviceKey || !anonKey) return {};

      const client = createClient(url, serviceKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      });
      const loaded = await loadPinnedEvidence(client);
      return {
        pinnedText: loaded.evidence.text,
        pinnedSet: loaded.evidence.evidenceSet,
        citationRegistry: loaded.registry,
        retrieval: {
          retriever: createSupabaseRetriever(client, {
            embed: createEdgeFunctionEmbedder({ baseUrl: url, apiKey: anonKey }),
          }),
          texts: createSupabaseEvidenceTextSource(client),
          sourceVersion: loaded.evidence.evidenceSet.sourceVersion,
        },
      };
    } catch (err) {
      console.error(
        `[eval] corpus unavailable; this run reports retrieval as not wired: ${String(err).slice(0, 200)}`,
      );
      return {};
    }
  }

  const runEval =
    deps.runEval ??
    (async (runMode: ReportMode, options: RunOptions): Promise<ReportRunResult> => {
      const ran = armsRan(options.arms);
      const catalog = createCatalog(SEED_FOODS);
      // The harness arm runs the product's tool set, not an empty one. Until
      // this was wired, live runs gave the model no tool definitions at all, so
      // every `mustCallTools` case failed for a configuration reason and the
      // report could not tell that apart from a capability gap.
      const toolSchemas = [LOG_MEAL_SCHEMA, QUERY_CATALOG_SCHEMA, SUBMIT_ANSWER_SCHEMA];
      const evalQueryCatalog = createQueryCatalog(ALL_QUERY_TEMPLATES);

      if (runMode === "scripted") {
        const adapter = createStubAdapter(cases);
        const orchestration = cases.some((evalCase) => evalCase.category === "multi_agent");
        return {
          cases,
          bareResults: ran.bare ? await runBareEval(cases, adapter) : [],
          harnessResults: !ran.harness
            ? []
            : orchestration
              ? await runOrchestrationEval(cases)
              : await runHarnessEval(
                  cases,
                  adapter,
                  createStubTools(),
                  evalInteractionStore(),
                  catalog,
                  toolSchemas,
                  undefined,
                  evalQueryCatalog,
                ),
        };
      }

      const adapter = new DeepSeekAdapter();
      const stores = createFileStores(
        join(tmpdir(), `nutribuddy-eval-${process.pid}-${Date.now()}.json`),
        { userId: EVAL_USER_ID },
      );
      const tools = new Map<string, ToolHandler>([
        [
          "log_meal",
          createLogMealHandler({
            catalog,
            proposalStore: stores.proposalStore,
            userId: EVAL_USER_ID,
          }),
        ],
        [
          "query_catalog",
          createQueryCatalogHandler({
            queryCatalog: evalQueryCatalog,
            runner: createInMemoryQueryRunner(catalog, stores.listMealRecords()),
            userId: EVAL_USER_ID,
          }),
        ],
      ]);

      return {
        cases,
        bareResults: ran.bare ? await runBareEval(cases, adapter) : [],
        harnessResults: ran.harness
          ? await runHarnessEval(
              cases,
              adapter,
              tools,
              evalInteractionStore(),
              catalog,
              toolSchemas,
              await liveEvidence(),
              evalQueryCatalog,
            )
          : [],
      };
    });

  let results: ReportRunResult;
  try {
    results = await runEval(mode, { evidence: args.evidence, arms: args.arms });
  } catch (err) {
    stderr(`eval:report: evaluation failed: ${(err as Error).message}\n`);
    return 1;
  }

  // Telemetry is opt-in: it needs a database, and a scripted run that silently
  // read whatever happened to be in one would not be reproducible (§7).
  let telemetry: TelemetryNote = {
    included: false,
    reason: "--traces not requested",
  };
  let traces: TraceMetrics | null = null;

  if (args.traces) {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    // An injected loader replaces the Supabase one entirely, so the env check is
    // only meaningful when the default loader is the one that would run.
    const loader =
      deps.loadTraces ??
      (url && key
        ? (_runMode: ReportMode, until: Date) =>
            loadSupabaseTraces(
              until,
              createSupabaseTraceAggregateSource(
                createClient(url, key, {
                  auth: { persistSession: false, autoRefreshToken: false },
                }),
              ),
              url,
            )
        : undefined);

    if (!loader) {
      telemetry = {
        included: false,
        reason: "NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY not set",
      };
      stderr(
        "eval:report: --traces requested but Supabase env is missing; continuing without telemetry\n",
      );
    } else {
      try {
        const loaded = await loader(mode, at);
        if (loaded) {
          traces = loaded.metrics;
          telemetry = {
            included: true,
            source: loaded.source,
            window: loaded.window,
          };
        } else {
          telemetry = { included: false, reason: "trace source returned nothing" };
        }
      } catch (err) {
        telemetry = { included: false, reason: (err as Error).message };
        stderr(`eval:report: trace telemetry failed: ${(err as Error).message}\n`);
      }
    }
  }

  const summary = buildSummary({
    cases: results.cases,
    bareResults: results.bareResults,
    harnessResults: results.harnessResults,
    env: {
      reportId,
      at: at.toISOString(),
      mode,
      tag,
      gitSha: git.sha,
      dirty: git.dirty,
      appVersion: (deps.appVersion ?? readPackageVersion)(),
      catalogVersion: (deps.catalogVersion ?? (() => CATALOG_SNAPSHOT_VERSION))(),
      model: (deps.modelIdentity ?? defaultModelIdentity)(mode),
      ...(mode === "live" ? { evidence: args.evidence } : {}),
      arms: args.arms,
      orchestrator: readOrchestratorConfig(process.env),
    },
    traces,
    telemetry,
  });

  const rows = comparisonRows(results.cases, results.bareResults, results.harnessResults, args.arms);

  const outDir = args.outDir ?? deps.outDir ?? "reports";
  const readFile = deps.readFile ?? ((path: string) => {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  });
  const writeFile = deps.writeFile ?? ((path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, "utf8");
  });
  const mkdir = deps.mkdir ?? ((dir: string) => {
    mkdirSync(dir, { recursive: true });
  });

  const indexPath = join(outDir, "index.json");
  const existingIndex = (() => {
    const text = readFile(indexPath);
    if (text === undefined) return [] as readonly ComparableEntry[];
    try {
      return parseIndex(text);
    } catch (err) {
      stderr(`eval:report: reports/index.json is not readable JSON (${(err as Error).message}); starting a new index\n`);
      return [] as readonly ComparableEntry[];
    }
  })();

  let compare:
    | {
        result: CompareResult;
        beforeId: string;
        beforeOrchestrator?: OrchestratorSetting;
      }
    | undefined;
  if (args.compareTo) {
    const before = findIndexEntry(existingIndex, args.compareTo);
    if (!before) {
      stderr(
        `eval:report: no report "${args.compareTo}" in ${indexPath}; nothing to compare against\n`,
      );
      return 1;
    }
    compare = {
      // The identity arguments are the whole point of the comparison: without
      // them a scripted report and a live one (or two different datasets) print
      // deltas as if the numbers described the same measurement.
      result: compareSummaries(
        before.summary,
        buildComparableSummary(summary.eval, summary.traces),
        deps.compareThresholds ?? DEFAULT_COMPARE_THRESHOLDS,
        {
          beforeDatasetHash: before.datasetHash,
          afterDatasetHash: summary.env.datasetHash,
          beforeMode: before.mode,
          afterMode: summary.env.mode,
          beforeEvidence: evidenceOfEntry(before),
          afterEvidence: evidenceOfEntry(summary.env),
          beforeArms: before.arms ?? "both",
          afterArms: summary.env.arms ?? "both",
        },
      ),
      beforeId: args.compareTo,
      beforeOrchestrator: before.orchestrator,
    };
  }

  const reportDir = join(outDir, reportId);
  mkdir(reportDir);
  writeFile(join(reportDir, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  writeFile(
    join(reportDir, "cases.json"),
    buildCasesJson(results.cases, results.bareResults, results.harnessResults, {
      includeOutput: args.includeOutput,
    }),
  );
  const agentCosts: Record<string, number> = {};
  for (const result of results.harnessResults) {
    for (const [agent, cost] of Object.entries(result.costByAgent ?? {})) {
      agentCosts[agent] = (agentCosts[agent] ?? 0) + cost;
    }
  }
  writeFile(join(reportDir, "report.md"), renderReportMarkdown(summary, rows, compare, agentCosts));

  const entry = indexEntryFor(summary);
  writeFile(indexPath, serializeIndex(mergeIndex(existingIndex, entry)));

  stdout(
    [
      `report: ${reportId} (${mode})`,
      `  ${join(reportDir, "report.md")}`,
      `  ${join(reportDir, "summary.json")}`,
      `  ${join(reportDir, "cases.json")}`,
      `  ${indexPath}`,
      compare
        ? `  compare vs ${compare.beforeId}: ${compare.result.regressions.length} regression(s), comparable=${compare.result.comparable}`
        : "",
      "",
    ]
      .filter((line) => line !== "")
      .join("\n"),
  );

  return 0;
}

const invokedDirectly = process.argv[1]?.endsWith("report.ts") ?? false;
if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(
        `eval:report: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exitCode = 1;
    });
}

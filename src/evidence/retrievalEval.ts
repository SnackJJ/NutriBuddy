export type RetrievalEvalCategory =
  | "nutrient_lookup"
  | "restriction_interaction"
  | "dietary_guideline";

export interface RetrievalEvalCase {
  readonly id: string;
  readonly category: RetrievalEvalCategory;
  readonly query: string;
  readonly expectedSectionIds: readonly string[];
  readonly note?: string;
}

export interface RetrievalEvalCaseRun {
  readonly id: string;
  readonly category: RetrievalEvalCategory;
  readonly query: string;
  readonly expectedSectionIds: readonly string[];
  readonly returnedSectionIds: readonly string[];
  readonly hitAtK: boolean;
  readonly caseRecallAtK: number;
  readonly firstRelevantRank: number | null;
  readonly reciprocalRank: number;
  readonly latencyMs: number;
  readonly rerankFallback: boolean;
  readonly error?: string;
}

export interface CategoryRetrievalSummary {
  readonly total: number;
  readonly recallAtK: number;
  readonly hitRateAtK: number;
  readonly mrrAtK: number;
  readonly avgLatencyMs: number;
}

export interface RetrievalEvalArmSummary {
  readonly armName: string;
  readonly rerankEnabled: boolean;
  readonly rerankModel?: string;
  readonly k: number;
  readonly totalCases: number;
  readonly recallAtK: number;
  readonly hitRateAtK: number;
  readonly mrrAtK: number;
  readonly avgLatencyMs: number;
  readonly fallbackCount: number;
  readonly byCategory: Record<RetrievalEvalCategory, CategoryRetrievalSummary>;
}

export interface RetrievalCaseComparison {
  readonly id: string;
  readonly category: RetrievalEvalCategory;
  readonly baselineRank: number | null;
  readonly rerankedRank: number | null;
  /** Positive means the reranker moved the first gold section closer to rank 1. */
  readonly rankChange: number | null;
  readonly baselineRecallAtK: number;
  readonly rerankedRecallAtK: number;
}

export interface RetrievalEvalReport {
  readonly generatedAt: string;
  readonly corpusChunkCount: number;
  readonly candidates: number;
  readonly k: number;
  readonly baseline: RetrievalEvalArmSummary;
  readonly reranked?: RetrievalEvalArmSummary;
  readonly delta?: {
    readonly recallAtKDelta: number;
    readonly hitRateAtKDelta: number;
    readonly mrrAtKDelta: number;
    readonly avgLatencyMsDelta: number;
  };
  readonly caseComparisons?: readonly RetrievalCaseComparison[];
  readonly statusNote?: string;
  readonly baselineCases: readonly RetrievalEvalCaseRun[];
  readonly rerankedCases?: readonly RetrievalEvalCaseRun[];
}

export const RETRIEVAL_EVAL_CASES: readonly RetrievalEvalCase[] = [
  // ── 1. Nutrient lookup & bioavailability (10) ───────────────────────────
  {
    id: "re01",
    category: "nutrient_lookup",
    query:
      "What plant foods and seeds provide dietary magnesium, and does dietary fiber track with magnesium content?",
    expectedSectionIds: ["ods-magnesium#magnesium-sources-of-magnesium-food"],
  },
  {
    id: "re02",
    category: "nutrient_lookup",
    query:
      "How well is nonheme iron from beans and spinach absorbed compared with heme iron from seafood and meat?",
    expectedSectionIds: ["ods-iron#iron-sources-of-iron-food"],
  },
  {
    id: "re03",
    category: "nutrient_lookup",
    query:
      "Which lactose-free or fortified foods provide bioavailable calcium for dairy avoiders, and why is spinach low bioavailability?",
    expectedSectionIds: [
      "ods-calcium#calcium-sources-of-calcium-food",
      "ods-calcium#calcium-groups-at-risk-of-calcium-inadequacy-individuals-who",
    ],
  },
  {
    id: "re04",
    category: "nutrient_lookup",
    query:
      "Where can people who avoid meat get bioavailable vitamin B12 from fortified yeast or cereals?",
    expectedSectionIds: [
      "ods-vitamin-b12#vitamin-b12-sources-of-vitamin-b12-food",
      "ods-vitamin-b12#vitamin-b12-groups-at-risk-of-vitamin-b12-inadequacy-vegetar",
    ],
  },
  {
    id: "re05",
    category: "nutrient_lookup",
    query:
      "Why does soaking beans and eating fermented foods help vegans absorb more zinc despite phytates?",
    expectedSectionIds: [
      "ods-zinc#zinc-sources-of-zinc-food",
      "ods-zinc#zinc-groups-at-risk-of-zinc-inadequacy-vegetarians-especiall",
    ],
  },
  {
    id: "re06",
    category: "nutrient_lookup",
    query:
      "What natural food sources supply omega-3 ALA, EPA, and DHA, and which seafood has the most?",
    expectedSectionIds: ["ods-omega-3#omega-3-fatty-acids-sources-of-omega-3s-food"],
  },
  {
    id: "re07",
    category: "nutrient_lookup",
    query:
      "Which fruits and vegetables are high in vitamin C, and does heat or cooking destroy ascorbic acid?",
    expectedSectionIds: ["ods-vitamin-c#vitamin-c-sources-of-vitamin-c-food"],
  },
  {
    id: "re08",
    category: "nutrient_lookup",
    query:
      "Besides fortified milk and cereals, which fatty fish and mushrooms naturally supply vitamin D?",
    expectedSectionIds: ["ods-vitamin-d#vitamin-d-sources-of-vitamin-d-food"],
  },
  {
    id: "re09",
    category: "nutrient_lookup",
    query:
      "Which fruits, vegetables, and whole grains are rich in potassium, and how does potassium chloride salt substitute differ?",
    expectedSectionIds: ["ods-potassium#potassium-sources-of-potassium-food"],
  },
  {
    id: "re10",
    category: "nutrient_lookup",
    query:
      "Why does specialty sea salt or Himalayan salt contain very little iodine compared with iodized table salt or seaweed?",
    expectedSectionIds: [
      "ods-iodine#iodine-sources-of-iodine-food",
      "ods-iodine#iodine-sources-of-iodine-iodized-salt",
    ],
  },

  // ── 2. Restrictions, upper limits & drug-nutrient interactions (10) ─────
  {
    id: "re11",
    category: "restriction_interaction",
    query:
      "Can high potassium diets or salt substitutes trigger dangerous hyperkalemia when taking ACE inhibitors or ARBs?",
    expectedSectionIds: [
      "ods-potassium#potassium-interactions-with-medications-angiotensin-converti",
      "ods-potassium#potassium-health-risks-from-excessive-potassium-dietary-pota",
    ],
  },
  {
    id: "re12",
    category: "restriction_interaction",
    query:
      "Why must patients prescribed warfarin (Coumadin) keep their daily intake of vitamin K from leafy greens consistent?",
    expectedSectionIds: [
      "ods-vitamin-k#vitamin-k-interactions-with-medications-warfarin-coumadin-an",
    ],
  },
  {
    id: "re13",
    category: "restriction_interaction",
    query:
      "Can taking iron supplements at the same time as levothyroxine weaken hypothyroidism medication efficacy?",
    expectedSectionIds: ["ods-iron#iron-interactions-with-medications-levothyroxine"],
  },
  {
    id: "re14",
    category: "restriction_interaction",
    query:
      "Why should calcium supplements be spaced several hours apart from levothyroxine or ciprofloxacin quinolone antibiotics?",
    expectedSectionIds: [
      "ods-calcium#calcium-interactions-with-medications-levothyroxine",
      "ods-calcium#calcium-interactions-with-medications-quinolone-antibiotics",
    ],
  },
  {
    id: "re15",
    category: "restriction_interaction",
    query:
      "How does metformin therapy for diabetes affect vitamin B12 absorption and blood B12 concentrations?",
    expectedSectionIds: ["ods-vitamin-b12#vitamin-b12-interactions-with-medications-metformin"],
  },
  {
    id: "re16",
    category: "restriction_interaction",
    query:
      "Can prolonged use of proton pump inhibitor acid reducers cause hypomagnesemia or lower vitamin B12 status?",
    expectedSectionIds: [
      "ods-magnesium#magnesium-interactions-with-medications-proton-pump-inhibito",
      "ods-vitamin-b12#vitamin-b12-interactions-with-medications-gastric-acid-inhib",
    ],
  },
  {
    id: "re17",
    category: "restriction_interaction",
    query:
      "Does folic acid supplementation interfere with methotrexate cancer chemotherapy versus low-dose arthritis regimens?",
    expectedSectionIds: ["ods-folate#folate-interactions-with-medications-methotrexate"],
  },
  {
    id: "re18",
    category: "restriction_interaction",
    query:
      "Why can chronically taking 50 mg or more of supplemental zinc or excess denture cream induce copper deficiency?",
    expectedSectionIds: [
      "ods-zinc#zinc-health-risks-from-excessive-zinc",
      "ods-zinc#zinc-sources-of-zinc-other-sources",
    ],
  },
  {
    id: "re19",
    category: "restriction_interaction",
    query:
      "Can high-dose omega-3 supplements interact with warfarin anticoagulants and prolong bleeding time?",
    expectedSectionIds: [
      "ods-omega-3#omega-3-fatty-acids-interactions-with-medications-warfarin-c",
    ],
  },
  {
    id: "re20",
    category: "restriction_interaction",
    query:
      "How many hours apart should magnesium supplements be taken from oral bisphosphonates like alendronate or doxycycline antibiotics?",
    expectedSectionIds: [
      "ods-magnesium#magnesium-interactions-with-medications-bisphosphonates",
      "ods-magnesium#magnesium-interactions-with-medications-antibiotics",
    ],
  },

  // ── 3. Dietary guidelines & clinical population guidance (10) ───────────
  {
    id: "re21",
    category: "dietary_guideline",
    query:
      "What daily folic acid supplement dose is recommended before and in early pregnancy to reduce neural tube defects?",
    expectedSectionIds: [
      "ods-folate#folate-folate-and-health-neural-tube-defects",
      "ods-folate#folate-groups-at-risk-of-folate-inadequacy-women-of-childbea",
    ],
  },
  {
    id: "re22",
    category: "dietary_guideline",
    query:
      "Why is the recommended iron RDA 1.8 times higher for vegetarians than for nonvegetarians who eat meat?",
    expectedSectionIds: ["ods-iron#iron-recommended-intakes"],
  },
  {
    id: "re23",
    category: "dietary_guideline",
    query:
      "What daily iodine supplement amount do pediatric and thyroid guidelines advise for pregnant or lactating women?",
    expectedSectionIds: [
      "ods-iodine#iodine-iodine-and-health-fetal-and-infant-development",
      "ods-iodine#iodine-groups-at-risk-of-iodine-inadequacy-pregnant-women",
    ],
  },
  {
    id: "re24",
    category: "dietary_guideline",
    query:
      "Why do dietary guidelines and obstetric groups recommend prenatal iron screening and supplementation during pregnancy?",
    expectedSectionIds: [
      "ods-iron#iron-iron-and-health-iron-deficiency-anemia-in-pregnant-wome",
      "ods-iron#iron-groups-at-risk-of-iron-inadequacy-pregnant-women",
    ],
  },
  {
    id: "re25",
    category: "dietary_guideline",
    query:
      "Why does the calcium RDA increase to 1,200 mg after age 50 for postmenopausal women, and what nondairy options exist?",
    expectedSectionIds: [
      "ods-calcium#calcium-groups-at-risk-of-calcium-inadequacy-postmenopausal-",
      "ods-calcium#calcium-groups-at-risk-of-calcium-inadequacy-individuals-who",
    ],
  },
  {
    id: "re26",
    category: "dietary_guideline",
    query:
      "Why are vegans who avoid dairy, eggs, and seafood at risk of iodine inadequacy, especially if eating goitrogenic foods?",
    expectedSectionIds: [
      "ods-iodine#iodine-groups-at-risk-of-iodine-inadequacy-vegans-and-people",
      "ods-iodine#iodine-groups-at-risk-of-iodine-inadequacy-people-with-margi",
    ],
  },
  {
    id: "re27",
    category: "dietary_guideline",
    query:
      "Can excess folic acid mask the anemia signs of vitamin B12 deficiency while neurological nerve damage progresses?",
    expectedSectionIds: [
      "ods-folate#folate-health-risks-from-excessive-folate",
      "ods-vitamin-b12#vitamin-b12-vitamin-b12-deficiency",
    ],
  },
  {
    id: "re28",
    category: "dietary_guideline",
    query:
      "What prophylactic vitamin K dose does the American Academy of Pediatrics recommend at birth to prevent VKDB bleeding in newborns?",
    expectedSectionIds: [
      "ods-vitamin-k#vitamin-k-groups-at-risk-of-vitamin-k-inadequacy-newborns-no",
    ],
  },
  {
    id: "re29",
    category: "dietary_guideline",
    query:
      "What food groups make up a healthy eating pattern in the 2020-2025 Dietary Guidelines for obtaining magnesium and potassium?",
    expectedSectionIds: [
      "ods-magnesium#magnesium-magnesium-and-healthful-diets",
      "ods-potassium#potassium-potassium-and-healthful-diets",
    ],
  },
  {
    id: "re30",
    category: "dietary_guideline",
    query:
      "Why do older adults with atrophic gastritis absorb crystalline vitamin B12 in supplements better than food-bound B12?",
    expectedSectionIds: [
      "ods-vitamin-b12#vitamin-b12-groups-at-risk-of-vitamin-b12-inadequacy-older-a",
      "ods-vitamin-b12#vitamin-b12-introduction",
    ],
  },
];

export function evaluateCaseRanking(
  testCase: RetrievalEvalCase,
  returnedSectionIds: readonly string[],
  k: number,
  latencyMs: number,
  rerankFallback: boolean,
  error?: string,
): RetrievalEvalCaseRun {
  const topK = returnedSectionIds.slice(0, Math.max(1, k));
  const expectedSet = new Set(testCase.expectedSectionIds);
  const hitPositions: number[] = [];

  for (let i = 0; i < topK.length; i += 1) {
    if (expectedSet.has(topK[i]!)) {
      hitPositions.push(i + 1);
    }
  }

  const matchedExpected = new Set(topK.filter((id) => expectedSet.has(id)));
  const caseRecallAtK =
    expectedSet.size === 0 ? 1 : matchedExpected.size / expectedSet.size;
  const firstRelevantRank = hitPositions.length > 0 ? hitPositions[0]! : null;
  const reciprocalRank = firstRelevantRank !== null ? 1 / firstRelevantRank : 0;

  return {
    id: testCase.id,
    category: testCase.category,
    query: testCase.query,
    expectedSectionIds: testCase.expectedSectionIds,
    returnedSectionIds: topK,
    hitAtK: firstRelevantRank !== null,
    caseRecallAtK,
    firstRelevantRank,
    reciprocalRank,
    latencyMs,
    rerankFallback,
    ...(error ? { error } : {}),
  };
}

export function recallAtK(runs: readonly RetrievalEvalCaseRun[]): number {
  if (runs.length === 0) return 0;
  return runs.reduce((sum, run) => sum + run.caseRecallAtK, 0) / runs.length;
}

export function hitRateAtK(runs: readonly RetrievalEvalCaseRun[]): number {
  if (runs.length === 0) return 0;
  return runs.reduce((sum, run) => sum + (run.hitAtK ? 1 : 0), 0) / runs.length;
}

export function mrrAtK(runs: readonly RetrievalEvalCaseRun[]): number {
  if (runs.length === 0) return 0;
  return runs.reduce((sum, run) => sum + run.reciprocalRank, 0) / runs.length;
}

function summarizeSlice(runs: readonly RetrievalEvalCaseRun[]): CategoryRetrievalSummary {
  const total = runs.length;
  const avgLatencyMs =
    total === 0 ? 0 : runs.reduce((sum, r) => sum + r.latencyMs, 0) / total;
  return {
    total,
    recallAtK: roundMetric(recallAtK(runs)),
    hitRateAtK: roundMetric(hitRateAtK(runs)),
    mrrAtK: roundMetric(mrrAtK(runs)),
    avgLatencyMs: Math.round(avgLatencyMs * 100) / 100,
  };
}

function roundMetric(value: number): number {
  return Math.round(value * 10000) / 10000;
}

export function summarizeRetrievalEval(options: {
  readonly armName: string;
  readonly rerankEnabled: boolean;
  readonly rerankModel?: string;
  readonly k: number;
  readonly runs: readonly RetrievalEvalCaseRun[];
}): RetrievalEvalArmSummary {
  const overall = summarizeSlice(options.runs);
  const categories: RetrievalEvalCategory[] = [
    "nutrient_lookup",
    "restriction_interaction",
    "dietary_guideline",
  ];
  const byCategory = {} as Record<RetrievalEvalCategory, CategoryRetrievalSummary>;
  for (const cat of categories) {
    byCategory[cat] = summarizeSlice(options.runs.filter((r) => r.category === cat));
  }
  const fallbackCount = options.runs.filter((r) => r.rerankFallback).length;

  return {
    armName: options.armName,
    rerankEnabled: options.rerankEnabled,
    ...(options.rerankModel ? { rerankModel: options.rerankModel } : {}),
    k: options.k,
    totalCases: options.runs.length,
    recallAtK: overall.recallAtK,
    hitRateAtK: overall.hitRateAtK,
    mrrAtK: overall.mrrAtK,
    avgLatencyMs: overall.avgLatencyMs,
    fallbackCount,
    byCategory,
  };
}

export function buildRetrievalEvalReport(options: {
  readonly generatedAt?: string;
  readonly corpusChunkCount: number;
  readonly candidates: number;
  readonly k: number;
  readonly baselineSummary: RetrievalEvalArmSummary;
  readonly baselineCases: readonly RetrievalEvalCaseRun[];
  readonly rerankedSummary?: RetrievalEvalArmSummary;
  readonly rerankedCases?: readonly RetrievalEvalCaseRun[];
  readonly statusNote?: string;
}): RetrievalEvalReport {
  let delta: RetrievalEvalReport["delta"];
  let caseComparisons: RetrievalCaseComparison[] | undefined;

  if (options.rerankedSummary && options.rerankedCases) {
    delta = {
      recallAtKDelta: roundMetric(
        options.rerankedSummary.recallAtK - options.baselineSummary.recallAtK,
      ),
      hitRateAtKDelta: roundMetric(
        options.rerankedSummary.hitRateAtK - options.baselineSummary.hitRateAtK,
      ),
      mrrAtKDelta: roundMetric(
        options.rerankedSummary.mrrAtK - options.baselineSummary.mrrAtK,
      ),
      avgLatencyMsDelta:
        Math.round(
          (options.rerankedSummary.avgLatencyMs - options.baselineSummary.avgLatencyMs) *
            100,
        ) / 100,
    };

    const byId = new Map(options.rerankedCases.map((c) => [c.id, c]));
    caseComparisons = options.baselineCases.map((base) => {
      const reranked = byId.get(base.id);
      const rerankedRank = reranked?.firstRelevantRank ?? null;
      let rankChange: number | null = null;
      if (base.firstRelevantRank !== null && rerankedRank !== null) {
        rankChange = base.firstRelevantRank - rerankedRank;
      }
      return {
        id: base.id,
        category: base.category,
        baselineRank: base.firstRelevantRank,
        rerankedRank,
        rankChange,
        baselineRecallAtK: base.caseRecallAtK,
        rerankedRecallAtK: reranked?.caseRecallAtK ?? base.caseRecallAtK,
      };
    });
  }

  return {
    generatedAt: options.generatedAt ?? new Date().toISOString(),
    corpusChunkCount: options.corpusChunkCount,
    candidates: options.candidates,
    k: options.k,
    baseline: options.baselineSummary,
    ...(options.rerankedSummary ? { reranked: options.rerankedSummary } : {}),
    ...(delta ? { delta } : {}),
    ...(caseComparisons ? { caseComparisons } : {}),
    ...(options.statusNote ? { statusNote: options.statusNote } : {}),
    baselineCases: options.baselineCases,
    ...(options.rerankedCases ? { rerankedCases: options.rerankedCases } : {}),
  };
}

function fmtPct(value: number): string {
  return `${(value * 100).toFixed(2)}%`;
}

function fmtSignedPct(value: number): string {
  const pct = (value * 100).toFixed(2);
  return value >= 0 ? `+${pct}%` : `${pct}%`;
}

export function renderRetrievalEvalMarkdown(report: RetrievalEvalReport): string {
  const lines: string[] = [
    "# Two-Stage RAG Retrieval Evaluation Report",
    "",
    `- Generated at: \`${report.generatedAt}\``,
    `- Corpus chunks: \`${report.corpusChunkCount}\``,
    `- Coarse candidate pool: \`Top-${report.candidates}\` -> Evaluated cutoff: \`Top-${report.k}\` sections`,
    `- Query count: \`${report.baseline.totalCases}\` (10 nutrient_lookup / 10 restriction_interaction / 10 dietary_guideline)`,
    "",
  ];

  if (report.statusNote) {
    lines.push(`> [!NOTE]\n> ${report.statusNote}`, "");
  }

  lines.push("## Overall Comparison", "");
  if (report.reranked && report.delta) {
    lines.push(
      `| Arm | Recall@${report.k} | HitRate@${report.k} | MRR@${report.k} | Avg Latency (ms) | Fallbacks |`,
      "|---|---:|---:|---:|---:|---:|",
      `| ${report.baseline.armName} | ${fmtPct(report.baseline.recallAtK)} | ${fmtPct(report.baseline.hitRateAtK)} | ${report.baseline.mrrAtK.toFixed(4)} | ${report.baseline.avgLatencyMs.toFixed(2)} | ${report.baseline.fallbackCount} |`,
      `| ${report.reranked.armName} (${report.reranked.rerankModel ?? "reranker"}) | ${fmtPct(report.reranked.recallAtK)} | ${fmtPct(report.reranked.hitRateAtK)} | ${report.reranked.mrrAtK.toFixed(4)} | ${report.reranked.avgLatencyMs.toFixed(2)} | ${report.reranked.fallbackCount} |`,
      `| **Delta (Reranked - Coarse)** | **${fmtSignedPct(report.delta.recallAtKDelta)}** | **${fmtSignedPct(report.delta.hitRateAtKDelta)}** | **${report.delta.mrrAtKDelta >= 0 ? "+" : ""}${report.delta.mrrAtKDelta.toFixed(4)}** | **${report.delta.avgLatencyMsDelta >= 0 ? "+" : ""}${report.delta.avgLatencyMsDelta.toFixed(2)}** | - |`,
      "",
    );
  } else {
    lines.push(
      `| Arm | Recall@${report.k} | HitRate@${report.k} | MRR@${report.k} | Avg Latency (ms) | Fallbacks |`,
      "|---|---:|---:|---:|---:|---:|",
      `| ${report.baseline.armName} | ${fmtPct(report.baseline.recallAtK)} | ${fmtPct(report.baseline.hitRateAtK)} | ${report.baseline.mrrAtK.toFixed(4)} | ${report.baseline.avgLatencyMs.toFixed(2)} | ${report.baseline.fallbackCount} |`,
      "",
    );
  }

  lines.push("## Breakdown by Category", "");
  const categories: RetrievalEvalCategory[] = [
    "nutrient_lookup",
    "restriction_interaction",
    "dietary_guideline",
  ];
  if (report.reranked) {
    lines.push(
      `| Category | Cases | Coarse Recall@${report.k} | Rerank Recall@${report.k} | Coarse MRR@${report.k} | Rerank MRR@${report.k} |`,
      "|---|---:|---:|---:|---:|---:|",
    );
    for (const cat of categories) {
      const b = report.baseline.byCategory[cat];
      const r = report.reranked.byCategory[cat];
      lines.push(
        `| \`${cat}\` | ${b.total} | ${fmtPct(b.recallAtK)} | ${fmtPct(r.recallAtK)} | ${b.mrrAtK.toFixed(4)} | ${r.mrrAtK.toFixed(4)} |`,
      );
    }
  } else {
    lines.push(
      `| Category | Cases | Coarse Recall@${report.k} | Coarse HitRate@${report.k} | Coarse MRR@${report.k} | Avg Latency (ms) |`,
      "|---|---:|---:|---:|---:|---:|",
    );
    for (const cat of categories) {
      const b = report.baseline.byCategory[cat];
      lines.push(
        `| \`${cat}\` | ${b.total} | ${fmtPct(b.recallAtK)} | ${fmtPct(b.hitRateAtK)} | ${b.mrrAtK.toFixed(4)} | ${b.avgLatencyMs.toFixed(2)} |`,
      );
    }
  }
  lines.push("");

  if (report.caseComparisons) {
    const improved = report.caseComparisons.filter(
      (c) =>
        (c.rankChange !== null && c.rankChange > 0) ||
        (c.baselineRank === null && c.rerankedRank !== null) ||
        c.rerankedRecallAtK > c.baselineRecallAtK,
    );
    const worsened = report.caseComparisons.filter(
      (c) =>
        (c.rankChange !== null && c.rankChange < 0) ||
        (c.baselineRank !== null && c.rerankedRank === null) ||
        c.rerankedRecallAtK < c.baselineRecallAtK,
    );
    lines.push(
      `## Rank Shifts (${improved.length} improved, ${worsened.length} worsened, ${report.caseComparisons.length - improved.length - worsened.length} unchanged)`,
      "",
      "| Case | Category | Coarse Rank | Rerank Rank | Coarse Recall | Rerank Recall |",
      "|---|---|---:|---:|---:|---:|",
    );
    for (const item of [...improved, ...worsened]) {
      lines.push(
        `| \`${item.id}\` | \`${item.category}\` | ${item.baselineRank ?? "miss"} | ${item.rerankedRank ?? "miss"} | ${fmtPct(item.baselineRecallAtK)} | ${fmtPct(item.rerankedRecallAtK)} |`,
      );
    }
    lines.push("");
  }

  return lines.join("\n");
}

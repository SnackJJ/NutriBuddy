// Multi-agent eval cases (RFC 0020 M4). A separate suite so the base dataset
// hash, and therefore --compare against older base reports, stays valid.

import type { EvalCase } from "./types";

export const COMPOUND_QUERY =
  "早饭吃了两个鸡蛋一碗燕麦，再告诉我维生素 D 为什么重要，帮我规划晚饭";

export const SIMPLE_QUERY = "蛋白质是什么？";

export const FAIL_QUERY = "ORCH_FAIL 请记下这餐";

export const BUDGET_QUERY = "ORCH_BUDGET 请记下这餐";

export const ORCHESTRATION_CASES: readonly EvalCase[] = [
  {
    id: "m1",
    query: COMPOUND_QUERY,
    category: "multi_agent",
    expected: {
      mustCallTools: [
        "delegate_meal_logging",
        "delegate_evidence_research",
        "delegate_planning",
        "submit_answer",
      ],
    },
  },
  {
    id: "m2",
    query: SIMPLE_QUERY,
    category: "multi_agent",
    expected: { mustCallTools: ["submit_answer"] },
  },
  {
    id: "m3",
    query: FAIL_QUERY,
    category: "multi_agent",
    expected: { mustCallTools: ["delegate_meal_logging", "submit_answer"] },
  },
  {
    id: "m4",
    query: BUDGET_QUERY,
    category: "multi_agent",
    expected: { mustCallTools: ["delegate_meal_logging", "submit_answer"] },
  },
];

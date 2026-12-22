# Two-Stage RAG Retrieval Evaluation Report

- Generated at: `2026-11-19T20:11:16.881Z`
- Corpus chunks: `707`
- Coarse candidate pool: `Top-20` -> Evaluated cutoff: `Top-5` sections
- Query count: `30` (10 nutrient_lookup / 10 restriction_interaction / 10 dietary_guideline)

## Overall Comparison

| Arm | Recall@5 | HitRate@5 | MRR@5 | Avg Latency (ms) | Fallbacks |
|---|---:|---:|---:|---:|---:|
| Coarse Dual-Path (Vector + FTS RRF) | 96.67% | 100.00% | 1.0000 | 9.75 | 0 |
| Coarse + Rerank (onnx) (Xenova/ms-marco-MiniLM-L-6-v2) | 96.67% | 100.00% | 0.9833 | 5087.38 | 0 |
| **Delta (Reranked - Coarse)** | **+0.00%** | **+0.00%** | **-0.0167** | **+5077.63** | - |

## Breakdown by Category

| Category | Cases | Coarse Recall@5 | Rerank Recall@5 | Coarse MRR@5 | Rerank MRR@5 |
|---|---:|---:|---:|---:|---:|
| `nutrient_lookup` | 10 | 100.00% | 100.00% | 1.0000 | 1.0000 |
| `restriction_interaction` | 10 | 95.00% | 100.00% | 1.0000 | 0.9500 |
| `dietary_guideline` | 10 | 95.00% | 90.00% | 1.0000 | 1.0000 |

## Rank Shifts (1 improved, 2 worsened, 27 unchanged)

| Case | Category | Coarse Rank | Rerank Rank | Coarse Recall | Rerank Recall |
|---|---|---:|---:|---:|---:|
| `re16` | `restriction_interaction` | 1 | 1 | 50.00% | 100.00% |
| `re11` | `restriction_interaction` | 1 | 2 | 100.00% | 100.00% |
| `re30` | `dietary_guideline` | 1 | 1 | 100.00% | 50.00% |


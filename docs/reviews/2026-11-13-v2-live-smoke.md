# v2 live orchestration smoke

2026-11-13. Command: `npm run smoke:orchestration`. Query is the RFC 0020 compound sentence (breakfast of two eggs and a bowl of oats, why vitamin D matters, plan dinner). The local subject was given a synthetic calorie target of 1900 so the planner had a number to subtract. Corpus import was the desktop embed assets: 13 sources, 372 sections, 707 chunks.

Two runs, then stop.

1. Default provider `commandcode`. The gateway rejected the call with HTTP 401. The turn still ended in exactly one terminal event, `stopReason: crash`. No subagent was delegated. The key is not copied here.
2. `NUTRIBUDDY_MODEL_PROVIDER=deepseek`. HTTP 200. Exactly one `turn_end`, `stopReason: end_turn`. The orchestrator delegated `delegate_meal_logging`, `delegate_evidence_research`, and `delegate_planning`, then did the same three again after the output gate asked for a rewrite.

| agent | calls | input tokens | output tokens | cost (USD) | latency (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| orchestrator | 4 | 51344 | 9978 | 0.033348 | 144852 |
| meal_logger | 2 | 1574 | 173 | 0.000352 | 2302 |
| evidence_researcher | 2 | 788 | 163 | 0.000225 | 2376 |
| planner | 10 | 9522 | 1516 | 0.001561 | 16567 |

The first numeric-gate verdict blocked two IU figures (`0 IU`, `800 IU`) that were not on the fact ledger. The retry passed: "All numeric facts trace to the fact ledger". The reply was 919 characters and is not pasted here.

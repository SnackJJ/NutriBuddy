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

## After M6

One more deepseek run of the same command, attempt 1, exit 0. `NUTRIBUDDY_ORCHESTRATOR_TIER` and `NUTRIBUDDY_ORCHESTRATOR_THINKING` were unset, so both deepseek rows are pro with thinking on. HTTP 200. Exactly one terminal event, `stopReason: write_proposal`. The reply was 843 characters and is not pasted here.

Delegates ran again, on different task text, so the per-turn brief cache did not hit (`cached delegates: 0`): `delegate_meal_logging`, `delegate_evidence_research`, `delegate_meal_logging`, `delegate_evidence_research`, `delegate_planning`, `delegate_meal_logging`, `delegate_evidence_research`.

| agent | calls | input tokens | output tokens | cost (USD) | latency (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| orchestrator | 13 | 219610 | 34074 | 0.086397 | 371515 |
| meal_logger | 18 | 24815 | 5523 | 0.004720 | 33773 |
| evidence_researcher | 10 | 40610 | 5407 | 0.011642 | 33281 |
| planner | 6 | 7842 | 1458 | 0.001260 | 12531 |

The numeric gate blocked twice, then passed. The first block listed `332.5 kcal`, `0 IU`, `800 IU`, `466 kcal`, `53 g`, `799 kcal`, `1900 kcal`, and `1101 kcal`. The second block was still `0 IU` and `800 IU`. The third verdict was "All numeric facts trace to the fact ledger". `800 IU` appears in the ODS vitamin D sections as a parenthetical (`20 mcg (800 IU)`) or inside a range, and this run did not ledger it before the orchestrator wrote it. The pass came after those figures left the prose.

Provider input tokens are the sum across orchestrator calls. Each `context_assembled` step reports `stablePrefix=9792` over the 8192 budget (pinned region, not cut) and `turnInput=1453`. The earlier 51344 is about four calls of that prefix plus the turn input, the growing transcript, and the tool schemas the provider counts. After the digest, the transcript on the second step of the first attempt is 93 tokens, so child artifacts are no longer the bulk of a call. Thirteen calls still resend the 9792-token prefix (about 127k of 219610). Transcript tokens then grow inside an attempt (up to 2293, 811, and 2409) from later tool chatter. Cost and latency are worse on the same tier and thinking setting: orchestrator 4 calls / 51344 in / 9978 out / $0.033348 / 145 s, versus 13 / 219610 / 34074 / $0.086397 / 372 s.

## M7

One deepseek run after the placeholder render, rewrite-only retry, day-budget tool, range matching, and thinking defaulting to off. Attempt 1, exit 0. HTTP 200. One terminal, `stopReason: write_proposal`. Reply 710 characters, not pasted. `stablePrefix=9817`, inside the 12288 ceiling (the prefix is the cache key and is not cut). No numeric-gate block. Delegates once each: `delegate_meal_logging`, `delegate_evidence_research`, `delegate_planning`. `cached delegates: 0`.

| | M5 | M6 | M7 | M8 | M9 | M10 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| orchestrator calls | 4 | 13 | 6 | 7 | 4 | 2 |
| input tokens | 51344 | 219610 | 111336 | 117085 | 26827 | 8471 |
| output tokens | 9978 | 34074 | 18484 | 35834 | 4108 | 742 |
| of which reasoning | — | — | — | 33052 | 0 | 0 |
| cost (USD) | 0.033348 | 0.086397 | 0.046236 | 0.087572 | 0.007334 | 0.000684 |
| latency (ms) | 144852 | 371515 | 177090 | 331388 | 23436 | 6359 |
| 整轮延迟 (ms) | — | — | — | — | — | 35517 |
| delegate list | meal, evidence, plan, then the same three | meal ×3, evidence ×3, plan ×1 | meal, evidence, plan, once each | meal, evidence, plan, once each | meal, evidence, plan, once each | meal, evidence, plan, once each |
| numeric gate | 1 block, then pass | 2 blocks, then pass | pass, no rewrite | 1 block (2000 IU, 800 IU), then pass | 1 block (500 kcal, 600 kcal), then pass | pass, no rewrite |
| thinking | on | on | off | off, plus reasoning_effort none | off, flash | off, flash |

`整轮延迟` is `turn_end.timings.wallClockMs` (`turn_start` to `turn_end`). M5–M9 did not record it. The latency row is the sum of the orchestrator's model-call time.

| agent | calls | input tokens | output tokens | cost (USD) | latency (ms) |
| --- | ---: | ---: | ---: | ---: | ---: |
| orchestrator | 6 | 111336 | 18484 | 0.046236 | 177090 |
| meal_logger | 5 | 7380 | 1573 | 0.001340 | 10508 |
| evidence_researcher | 4 | 19632 | 2093 | 0.004570 | 10988 |
| planner | 6 | 7513 | 1149 | 0.001296 | 9505 |

The gate did not send the model back, and the three delegates were not repeated. Two acceptance checks missed: orchestrator calls were 6, not ≤5, and 177 s is above M5's 145 s. The six `context_assembled` steps are six model rounds. The transcript is 21 tokens on step 2 and 1912 on step 6, so the extra rounds are the model taking the three delegates in separate steps and then writing, not a second delegation and not a gate rewrite. Output tokens stayed at 18484 with thinking off, which is most of that latency. The prefix itself is no longer over budget.

## Where the 18484 output tokens went

The M7 log does not contain the brief text or a reasoning split. What it does contain is enough to rule one place out.

The transcript section counts `message.content` only. After the first orchestrator call it was 21 tokens, and after five tool rounds it was 1912. The reply was 710 characters. A 3k-token `content` field, or six copies of `submit_answer`, would have moved that counter. Flash subagents on the same turn billed a few hundred completion tokens per call (meal 1573/5, evidence 2093/4, planner 1149/6), so the anomaly is the pro orchestrator, about 3081 completion tokens per call.

Two stores sit outside that counter. Tool-call `arguments` are provider output and are resent on the next call, but they were not part of `content`, so a long `task` would not show up as transcript tokens. DeepSeek also folds `completion_tokens_details.reasoning_tokens` into `completion_tokens`, and the M7 `model_call` events did not keep that field. Thinking was requested off. The log cannot say which of those two held the 18484.

The brief is now one sentence, capped at 400 characters, and a longer task is rejected before the subagent runs. Direct DeepSeek calls with thinking off also send `reasoning_effort: "none"`. Usage keeps `reasoningTokens` when the provider reports it, and the transcript section counts tool-call arguments, so the next smoke can split a long brief from reasoning.

## M8

One deepseek run after the brief cap, the reasoning split, the same-response delegation prompt, and delegate progress on the chat stream. Attempt 1, exit 0. HTTP 200. One terminal, `stopReason: end_turn`. Reply 500 characters, not pasted. `stablePrefix=9892`, inside the 12288 ceiling. Delegates once each. Briefs were short: meal 30 characters, evidence 46, planning 83. `cached delegates: 0`.

| agent | calls | input tokens | output tokens | reasoning | cost (USD) | latency (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| orchestrator | 7 | 117085 | 35834 | 33052 | 0.087572 | 331388 |
| meal_logger | 6 | 7020 | 1350 | 0 | 0.001242 | 9263 |
| evidence_researcher | 4 | 20331 | 2875 | 0 | 0.004868 | 12810 |
| planner | 6 | 6622 | 1460 | 0 | 0.001371 | 11721 |

The acceptance checks missed. Orchestrator calls were 7, not ≤3, and 331 s is above M5's 145 s. The briefs are not the output-token pile: 33052 of the 35834 completion tokens are `reasoning_tokens`. Flash subagents on the same turn reported reasoning 0 with thinking off. Pro was asked for `thinking: {type: disabled}` and `reasoning_effort: none`, and still billed that reasoning. That is most of the latency. The numeric gate blocked once (`2,000 IU`, `800 IU`) and then passed. The three delegates were not repeated. Five context steps used the full prefix (9892); two later steps used prefix 7839. Context steps are not labeled by agent, so those two are not counted as a second rewrite.

## M9

One deepseek run after the deterministic route, execute, and compose path. `NUTRIBUDDY_ORCHESTRATOR_TIER` was unset, so the orchestrator was flash with thinking off. Attempt 1, exit 0. HTTP 200. One terminal, `stopReason: end_turn`. Reply 1418 characters, not pasted. `stablePrefix=7715`. Delegates once each. Briefs: meal 48 characters, evidence 41, planning 70. `cached delegates: 0`.

| agent | calls | input tokens | output tokens | reasoning | cost (USD) | latency (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| orchestrator | 4 | 26827 | 4108 | 0 | 0.007334 | 23436 |
| meal_logger | 6 | 7094 | 1486 | 0 | 0.001256 | 10540 |
| evidence_researcher | 3 | 7535 | 1279 | 0 | 0.002486 | 7170 |
| planner | 5 | 8480 | 1242 | 0 | 0.001412 | 10606 |

Orchestrator calls were 4, not 2. Latency 23436 ms is under 60 s. Cost $0.007334 is under M5's $0.033348. The numeric gate blocked `500 kcal` and `600 kcal`, then passed. Three context steps share prefix 7715, and the conversation section grows from 0 to 1367 to 1705 tokens. Those are the compose call and two rewrite rounds. With the route call, that is 4 orchestrator calls. The delegates were not run again. Reasoning tokens were 0 on every agent.

Scripted `npm run eval:report -- --compare 2026-11-13T03-13-06Z-35f236f` was comparable, with 0 regressions. `datasetHash` stayed `ef349b5016e4aaa6`.

## M10

One deepseek run after the fact list sat next to the `submit_answer` instruction and a blocked number was named back to a fact id. Attempt 1, exit 0. HTTP 200. One terminal, `stopReason: end_turn`. Reply 955 characters, not pasted. `stablePrefix=7715`. Delegates once each. Briefs: meal 48 characters, evidence 63, planning 88. `cached delegates: 0`.

| agent | calls | input tokens | output tokens | reasoning | cost (USD) | latency (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| orchestrator | 2 | 8471 | 742 | 0 | 0.000684 | 6359 |
| meal_logger | 6 | 7767 | 1946 | 0 | 0.001605 | 10665 |
| evidence_researcher | 4 | 15879 | 2878 | 0 | 0.003978 | 14526 |
| planner | 6 | 8708 | 2459 | 0 | 0.001987 | 14213 |

Rewrites were 0, inside the target of ≤1. The numeric gate passed on the first compose. Orchestrator calls were 2: one route and one compose. One context step used prefix 7715 and conversation 0; the route call does not emit `context_assembled`. Model-call latency was 6359 ms. Whole-turn wall clock was 35517 ms (`routeMs` 1687, `executeMs` 29080, `composeMs` 4721). Cost was $0.000684. Reasoning tokens were 0 on every agent.

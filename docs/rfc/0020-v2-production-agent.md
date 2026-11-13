# RFC 0020 — v2 生产级 agent：pi-agent-core、上下文引擎、分层记忆、多 agent 编排

> 状态：**Implemented**（2026-11-13）。决策见 `docs/adr/0009`。分支：`v2/production-agent`。
> M1–M10 已落地。与原稿的差别列在文末「偏差」。

## 偏差

相对上面各节原稿，落地时改了这些：

- 循环只保留 pi。`src/harness/loop.ts` 的 ReAct 体在 `archive/legacy-loop/`，`turn()` 不再切换 legacy。
- 上下文在 `streamFn` 入口装配（`assembleContextV2`），没有走 pi 的 `transformContext`。顺序是稳定前缀、核心记忆、召回、今日、历史、本轮用户输入、本轮工具记录、notice。用户原文超预算时保留全文，并在该区段标 `overBudget`。
- 记忆的 pending 行就是提案，不另造一张 meal 形的 proposal。确认把 `pending` 改成 `active`。迁移 0021 的触发器禁止直接插入 `active`；合法的状态变化只有 pending→active、pending→archived、active→archived。
- Fact ledger 按工具结果登记 `{factId, value, unit, source, agent, spanId}`。数字闸在拿到 facts 时只对照这本账，编排者终稿和 planner artifact 都走这条。被闸拦住的那次 `log_meal` 会在下一次尝试开始时从账本去掉，避免旧提案给新答案提供数字。
- 聊天路由把编排者默认设为 flash（`NUTRIBUDDY_ORCHESTRATOR_TIER=pro` 可改回），thinking 默认关。子 agent 的 spec 是 flash。`runWithPi` 的默认档仍是 flash。配额的最坏成本仍按 flash 估。
- 多 agent 评测用例在 `orchestration` suite，不进 base，所以 base 的 `datasetHash` 还能和旧报告比较。
- 第一张 meal artifact 提升成现有的 `write_proposal` 确认卡。其余提案用只读卡片。
- OTel 的 SDK 和 OTLP exporter 只在设置了 `OTEL_EXPORTER_OTLP_ENDPOINT` 时动态加载。钉死的组合是 `@opentelemetry/api@1.9.0`、`@opentelemetry/sdk-trace-base@2.8.0`、`@opentelemetry/exporter-trace-otlp-http@0.219.0`。更新的 exporter 要求 api 1.10，而 sdk-trace-base 2.12 的 peer 仍是 `<1.10`。
- 测试里的内存 PGlite 从 vitest `globalSetup` 打好的 tarball 克隆（`dumpDataDir` / `loadDataDir`）。迁移重放测试显式 `openLocalDatabase({ fresh: true })`。`tests/local/ports.test.ts` 的 hook 超时因此不再靠加超时。
- M6 曾按 brief 文本做本轮委派缓存。live 冒烟里任务文本一变就未命中。M9 删掉了这份缓存和模型可见的 `delegate_*` 工具。
- M7 起，compose 把数量写成 `{{fact:id}}`，代码渲染后再过数字闸。闸打回只重写答案（只留 `submit_answer`，最多两次），route 和 execute 不重跑。编排者 thinking 默认关。
- M8 实测：pro 在 thinking 关闭、`reasoning_effort: none` 时仍计 reasoning tokens，所以默认档是 flash。
- M9 把编排收成确定性三步：route 只提交 `plan_turn`；execute 不调用编排者模型，按 `dependsOn` 分层，同一层并行；compose 一次。简单问答是 direct，不跑子 agent。
- M10 把可用 fact 列表放在 `submit_answer` 指令紧邻处，格式 `[f7] 500 kcal — 含义`。闸打回时，值与单位相同就点名 `用 {{fact:f7}}`，没有候选就写明删掉该数字或说明无法给出。`turn_end.timings` 记录整轮 `wallClockMs` 以及 route、execute、compose 各自耗时。

## 0. 工作规矩（所有里程碑通用）

- 每个里程碑一个或多个提交，提交作者用仓库配置（Zeqing Jiang），**不加任何 Claude/Grok/AI 署名或 Co-Authored-By**。
- 不改无关代码；不 fork/patch 上游包；依赖版本钉死（无 `^`）。
- 新代码放 `src/agent/**`（运行时、编排、上下文、记忆），领域纯逻辑仍在 `src/harness`、`src/catalog`、`src/evidence`。
- 新的 store 方法必须同时有 Supabase 与 PGlite（`src/local`）两套实现 + 一条共用 contract 测试（ADR 0008）。
- 新迁移从 `0019` 起编号，必须能在 `src/local/db` 的 PGlite 上重放（加进对应测试）。
- 测试只用注入的假模型（`stubAdapter` / pi 的 faux provider），不打真网络。
- 退役代码移到 `archive/<名字>/`（加进 `tsconfig` 与 `vitest` 的 exclude），并在 `archive/README.md` 记一行为什么。

## M1 — pi-agent-core 作为 loop（`src/agent/runtime/`）

1. 依赖：`@earendil-works/pi-agent-core@1.5.2`、`@earendil-works/pi-ai@1.5.2`（钉死）。
2. `src/agent/runtime/piLoop.ts`：实现与 `src/harness/loop.ts` 的 `run()` **同签名同事件**的 `runWithPi()`，内部用 pi `Agent`：
   - 把 `ModelAdapter` 包成 pi 的 `streamFn`（这样现有 stub 适配器和 DeepSeek/commandcode 适配器都能直接用，eval 可比）；
   - 工具：把 `ToolHandler` + `ToolSchema` 包成 pi `AgentTool`；`submit_answer` 保持为终止工具（`terminate: true`）；
   - `beforeToolCall`：未注册工具、身份参数注入、写类工具只能产 proposal；
   - `afterToolCall`：`normalizeLegacyToolResult` / `ToolOutcome`；
   - 停滞检测（`STALE_STEPS_BEFORE_NUDGE`、`MAX_TOOL_CALLS`、重复失败短路）、`MAX_STEPS` 在 `finishTurn` / 计数器里实现；
   - abort signal 透传。
3. `turn()` 选 loop：`TurnPorts.loop?: "pi" | "legacy"`，默认读 `NUTRIBUDDY_LOOP`，**默认值 `pi`**。
4. 验收：`tests/` 中所有经 `turn()` 的测试在两种 loop 下都通过（用 `describe.each` 或环境变量跑两遍关键套件：chat、turn、gate、citation、numeric provenance、stall）；`npm run eval:report`（scripted）对比 legacy 基线 `--compare` 无倒退。
5. 全部通过后：`src/harness/loop.ts` 的 ReAct 体移入 `archive/legacy-loop/`，`turn()` 只留 pi；`loop.ts` 只保留仍被引用的类型/常量（或迁到 `types.ts`）。

## M2 — 上下文引擎（`src/agent/context/`）

1. `ContextBudget`：按区段（`stablePrefix`、`coreMemory`、`recalledMemory`、`todayState`、`conversation`、`turnInput`）的 token 预算；token 估算用纯函数（字符启发式，CJK 按 1 char≈1 token，其他 4 char≈1 token），可替换。
2. `assembleContextV2()`：替代 `assembleContext` 的装配顺序；**稳定前缀字节不变**（已有测试断言 pinned region byte-stable，必须继续成立）。
3. 对话压缩：历史超出 `conversation` 预算时，最旧的若干轮被替换为一条摘要消息；摘要由注入的 `Summarizer` 端口生成（默认用 flash 档模型，测试用假实现）；摘要缓存，按被覆盖的 turn id 范围作键，不重复生成。
4. 陈旧工具结果清除：本轮之前的 tool 消息只保留 `{tool, factIds, summary}` 的短形式。
5. 轨迹：`turn_start` 或新事件 `context_assembled` 带每区段 token 数（升 `SCHEMA_VERSION` minor）。
6. 验收：单测覆盖预算截断、压缩触发与缓存命中、工具结果清除、前缀稳定；`turn()` 测试全绿。

## M3 — 分层记忆（`src/agent/memory/` + 迁移 0019/0020）

1. 迁移 `0019_memories.sql`：`memories(id, user_id, kind enum('preference','aversion','routine','goal_context','portion_alias','other'), content text, structured jsonb, confidence real, status enum('pending','active','archived'), source_turn_ids uuid[], embedding vector(同语料维度), created_at, updated_at, last_used_at)` + RLS（本人读写）+ hnsw/tsvector 索引 + `recall_memories(query_embedding, query_text, k)` invoker-rights 函数。
2. 迁移 `0020_portion_dictionary.sql`：`portion_aliases(user_id, alias, food_ref, grams, source enum('user_edit','user_stated'), confirmations int)`；proposal 被用户改份量后确认时，`commit` 路径写/更新一条别名（同一事务）。
3. `MemoryStore` 端口（Supabase + PGlite 两实现）：`recall(query, k)`、`listPending()`、`propose(candidates)`、`confirm(id)`、`reject(id)`、`archive(id)`、`touch(ids)`。
4. 记忆写入走 proposal：`kind='memory'` 的 proposal 复用现有 proposal/confirm 管道（`ProposalConfirmInput` 扩展），确认后 `status: pending→active`。
5. 编排者工具：`recall_memory(query)`（读）；`propose_memory(items)`（只产 pending）。核心记忆块 = 画像 + top-N active 记忆的压缩摘要，进 `coreMemory` 区段。
6. 记忆整理 agent `src/agent/memory/curator.ts`：输入 = 最近 N 轮转写 + 现有 active 记忆；输出 = 类型化候选（新增 / 合并 / 归档建议）；只调用 `MemoryStore.propose`；去重靠向量相似度阈值 + 规范化文本；在 turn 结束后异步触发（不阻塞终止事件），桌面与云都通过注入的 `scheduleBackground` 端口。
7. 份量词典进入 `meal_logger` 的份量解析（M4）。
8. API：`GET/POST /api/memories`（列出 pending/active，确认/拒绝/归档）走 `src/host/routes/*` 宿主无关路由；UI 最小化：设置页或今日面板一个"待确认记忆"列表。
9. 验收：两种 store 的 contract 测试；RLS 跨用户 0 行；curator 用假模型的单测（产出只能是 pending）；迁移在 PGlite 重放通过。

## M4 — 多 agent 编排（`src/agent/orchestration/`）

1. `SubagentSpec<Brief, Artifact>`：`name`、`briefSchema`、`artifactSchema`（zod）、`systemPrompt`、`tools`、`tier`、`budget{maxSteps,maxTokens}`。
2. `runSubagent(spec, brief, ctx)`：新建 pi `Agent`（**全新上下文**，不带编排者历史），跑到它调用终止工具 `return_artifact`（参数按 `artifactSchema` 校验，失败带反馈重试，超预算 fail-closed 返回 `{status:'failed', reason}`）；产物写入本轮 `ArtifactStore`（内存，随轨迹持久化），返回 `{artifactId, summary}`。
3. 编排不把子 agent 暴露成模型工具。第一次调用只提交 `plan_turn`。runtime 按 `dependsOn` 分层执行，进度事件名为 `delegate_meal_logging`、`delegate_evidence_research`、`delegate_planning`。结果写入本轮 artifact store 和 fact ledger。compose 只开放 `submit_answer`；direct 额外开放 `query_catalog` 和 `recall_memory`。`submit_answer` 可引用 artifactId，由 turn 层展开。
4. 子 agent：
   - `meal_logger`：工具 = catalog 搜索/解析、份量词典查询、`log_meal`（只产 proposal）；artifact = proposal 引用 + 解析不确定项。
   - `evidence_researcher`：工具 = 混合检索；artifact = `{claims[], citations: CitationRef[]}`，引用经 registry 校验。
   - `planner`：工具 = 今日摄入、目标/缺口（确定性计算）、catalog 查询；artifact = 计划条目，**所有数字来自工具结果的 fact id**（numeric provenance gate 对 artifact 同样生效）。
5. fact ledger 跨 agent：子 agent 工具产出的数字登记在本轮共享 ledger，编排者最终答案的 numeric provenance 校验可以引用它们。
6. 层级轨迹：事件带 `spanId`/`parentSpanId`/`agent`；每个子 agent 的 token、成本、延迟单独记账；eval 报告按 agent 分列成本。
7. 简单问答走 direct，不跑子 agent。复合请求是 route 一次加 compose 一次。
8. 验收：假模型驱动的端到端测试——"早饭吃了两个鸡蛋一碗燕麦，再告诉我维生素 D 为什么重要，帮我规划晚饭" 一轮内触发三个委派、产出 proposal + 带引用说明 + 计划，终止事件恰好一个，所有数字有出处；子 agent 预算耗尽 / artifact 校验失败的 fail-closed 测试；eval 新增多 agent 用例。

## M5 — 可观测性与生产化

1. OTel：`src/agent/telemetry/otel.ts` 把层级轨迹映射为 GenAI 语义约定 span（`gen_ai.operation.name`、`gen_ai.request.model`、`gen_ai.usage.input_tokens` 等），`OTEL_EXPORTER_OTLP_ENDPOINT` 设置时才导出（`@opentelemetry/api` + `sdk-trace-base` + `exporter-trace-otlp-http`，钉死版本）；未设置时零开销。
2. CI：`.github/workflows/ci.yml` 跑 `npm ci`、`typecheck`、`npm test`（无密钥）。
3. 修复 `tests/local/ports.test.ts` 在全量并行下的 hook 超时（定位原因，不是简单加大超时，除非证明只是冷启动 PGlite 慢）。
4. README 重写：架构图（mermaid：编排者 / 子 agent / 上下文区段 / 记忆层 / gate 钩子）、"为什么这样设计"、eval 结果、运行方式；AGENTS.md 同步原则与 Next。
5. 验收：全部绿；`npm run eval:report` 产出带每 agent 成本列的报告。

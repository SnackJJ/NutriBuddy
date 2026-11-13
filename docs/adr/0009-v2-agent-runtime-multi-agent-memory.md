# v2 agent 运行时：pi-agent-core 作 loop，编排者 + 隔离上下文子 agent，分层记忆

> 状态：**Accepted**（2026-11-13）。**修订** `AGENTS.md` 的两条原则：
> "Harness first: own loop" → loop 由 `@earendil-works/pi-agent-core` 提供，harness 自有的是 **context / memory / verification / trace / 编排**；
> "Topology: single agent" → **一个编排者 + 若干隔离上下文的子 agent**（ADR 0001 的检索子 agent 推广为通用机制）。
> 兑现 ADR 0007 决定 2 里"`pi-agent-core` 作同一端口的候选实现"，并把它升为默认实现。实施计划见 `docs/rfc/0020-v2-production-agent.md`。

## 不变的东西（第一性原则，v2 不得削弱）

1. **数字只来自 deterministic code**：catalog 查询、目标/缺口计算、份量换算。模型不做营养算术。
2. **写入只经用户确认的不可变 proposal**（餐食、画像、**记忆**一律如此）。
3. **安全约束（过敏、药物相互作用）由确定性 gate 执行**，模型无法绕过。
4. **依据层只供证据不供数字**，引用必须经 registry 校验。
5. **一个 `turn` 测试接缝**：tagged input + 注入端口 → schema-versioned 事件流 → 恰好一个终止事件。

## 决定

1. **Loop = pi-agent-core。** 自写的 ReAct 循环（`src/harness/loop.ts`）退役归档。gate 挂在 pi 的钩子上：
   - `beforeToolCall`：工具前置 gate（身份注入、写入只能产 proposal、过敏/用药前置检查、配额）；
   - `afterToolCall`：`ToolOutcome` 规范化 + 把工具返回的数字登记进本轮 **fact ledger**；
   - `finishTurn`：统一输出 gate（numeric provenance / citation / advisory），失败则带反馈 `continue`，超限即 fail-closed 拒答；
   - `transformContext` / `prepareRequest`：上下文引擎（决定 3）。
   模型调用走 `@earendil-works/pi-ai`（OpenAI 兼容 / DeepSeek），停滞检测与步数上限保留为 harness 策略。
2. **编排者-工作者拓扑，子 agent 是"带隔离上下文的工具"。** 编排者只持有对话、核心记忆和今日摘要；重活交给子 agent，每个子 agent 是一个**全新上下文**的 pi `Agent` 实例：
   - 输入是**类型化 brief**（zod schema），不是转写的对话；
   - 输出是**类型化 artifact**，写入本轮 **artifact store**，编排者只拿到 `artifactId` + 摘要（引用传递，不搬运全文）；
   - 每个子 agent 有自己的工具白名单、模型档位、token/步数预算；
   - 首批：`meal_logger`（自然语言 → catalog 解析 → 份量 → proposal）、`evidence_researcher`（检索 + 引用，ADR 0001 正式化）、`planner`（按确定性缺口计算出餐单 / 一日计划）。
   不做 agent swarm、不做子 agent 之间直接对话：所有交接都经编排者和 artifact store，可审计、可重放。
3. **上下文引擎（context engineering）作为一等模块。** 上下文按区段装配并有显式 token 预算：稳定前缀（system + 工具 + 钉住依据，命中 prompt cache）→ 核心记忆块 → 按需召回的记忆 → 今日状态摘要 → 对话窗口（超预算时滚动摘要压缩）→ 当前输入。陈旧工具结果按规则清除（只保留其 fact ledger 引用）。每区段 token 数进轨迹。
4. **分层记忆。**
   - **核心记忆**（画像块：目标、过敏、用药、偏好摘要）——每轮钉住，体积受限；
   - **情景记忆**（餐食、体重等结构化表）——已存在，靠 typed query 读；
   - **语义记忆**（`memories` 表：偏好 / 厌恶 / 作息 / 目标背景 / 份量别名，带来源 turn、置信度、状态 pending/active/archived、向量）——混合检索按需召回；
   - **个人份量词典**（"我那个碗" = 350 g），从 proposal 被用户修改的差值中学；
   - **记忆整理 agent（sleep-time）**：轮后异步运行，从对话里抽候选记忆、去重合并、衰减；**产出只是 pending 记忆 proposal**，用户确认才生效。
5. **可观测性**：轨迹升级为层级 span（turn → 子 agent run → 模型调用 / 工具调用），对齐 OpenTelemetry GenAI 语义约定，可选 OTLP 导出；现有 TraceStore / 重放 / eval `--compare` 保留。
6. **复用而不造轮子**：loop（pi-agent-core）、provider（pi-ai）、schema（zod）、向量（pgvector / PGlite）、embedding（transformers.js）都用现成件；自研只限于营养领域核心与上面五条编排/上下文/记忆/验证/轨迹机制。

## 为什么

- 自写 loop 已证明了不变量可以靠钩子守住（gate 都在 turn 边界），loop 本身不是差异化所在；pi-agent-core 提供流式、并行工具、steering/abort、消息队列，且它的钩子正好对应 gate 的四个检查点。
- 单 agent 的上下文在"记一餐 + 查依据 + 做计划"的复合请求里被 catalog 搜索噪声和检索段落挤满；隔离上下文的子 agent 让每个上下文只装它需要的东西（与 Anthropic 多 agent 研究系统、Claude Code subagent 的做法一致），并让 token 成本可按 agent 归因。
- 记忆走 proposal 是把已有的写入不变量推广到记忆，避免"模型悄悄记住错误事实"。

## 代价与风险

- pi-agent-core 是 1.x，API 仍在变：只在 `src/agent/runtime/` 一层依赖它，版本钉死，升级走 eval `--compare`。
- 子 agent 增加延迟与调用数：编排者只在需要时委派；简单问答不委派；子 agent 默认 flash 档。
- 记忆召回可能引入无关上下文：召回有相关度阈值和条数上限，并进 eval。

## 明确不做

LangGraph / CrewAI 式图编排框架；子 agent 互相直接通信；运行时自改 system prompt；不经确认的记忆写入；照片识别；设备端推理。

## 修订记录

2026-11-13（M9）。编排者的 route 与 compose 默认 flash，thinking 关。`NUTRIBUDDY_ORCHESTRATOR_TIER=pro` 仍可改回 pro。

M8 的 deepseek 冒烟里，编排者是 pro，请求已带 thinking disabled 和 `reasoning_effort: none`。7 次调用、331 s，35834 个输出 token 里 33052 是 reasoning，并按输出计费。同一次 turn 的 flash 子 agent reasoning 为 0。pro 在这组请求参数下仍会生成并计费推理，所以默认不用它。

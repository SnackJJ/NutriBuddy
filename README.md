# NutriBuddy

个人营养助手。用户用一句话记下吃了什么、问一句为什么、再要一份计划时，编排者把这三件事交给隔离上下文的子 agent，数字、实体和写入仍由确定性代码守住。

技术栈是 TypeScript、Next.js、Supabase，桌面端是 Electron + 本机 PGlite。循环用 `@earendil-works/pi-agent-core`。自有的是上下文、记忆、校验、轨迹和编排。

## 架构

```mermaid
flowchart TB
  user[用户] --> route[route：plan_turn]
  route -->|direct| compose
  route -->|delegate| execute[execute：依赖分层并行]
  execute --> meal[meal_logger]
  execute --> evidence[evidence_researcher]
  execute --> planner[planner]
  meal --> ledger[fact ledger 与 artifact store]
  evidence --> ledger
  planner --> ledger
  ledger --> compose[compose：submit_answer]
  compose --> render["数量写成 fact 占位符，代码渲染"]
  render --> gate[数字闸：只改写，最多两次]
  gate --> answer[一个终止事件]
```

一次用户话走三步。route 只让编排者提交 `plan_turn`：简单问答是 direct，复合请求是一组带 `dependsOn` 的委派。execute 不再调用编排者模型，按依赖分层，同一层并行。子 agent 各用空历史和自己的工具白名单，结果写入 artifact store 和 fact ledger。compose 读摘要和紧挨 `submit_answer` 的 fact 列表，数量写成 `{{fact:id}}`。代码把占位符渲染成账本上的数字，再过数字闸。闸打回时只重写答案，route 和 execute 不重跑，最多两次。餐食提案、引用和计划由 turn 层展开成卡片。

编排者默认 flash，thinking 关。`NUTRIBUDDY_ORCHESTRATOR_TIER=pro` 改回 pro。

同一句复合请求的 deepseek 冒烟（编排者）。`latency` 是编排者各次模型调用耗时之和。整轮延迟是 `turn_start` 到 `turn_end`，M5–M9 没有这条记录。M10 那一列不是成功结果：当时的上限把每次调用的 `totalTokens` 加在一起，三个子 agent 都超过了 8000（meal 7767+1946=9713，evidence 输入 15879，planner 8708+2459=11167 且用满 6 步）。M11 是修复后三次 deepseek 的中位数，其中一次答案被输出闸拦住、没有挂上提案。M12 是再修 compose 之后五次 deepseek 的中位数：五次都记下了餐，改写次数都是 0。明细在 [`docs/reviews/2026-11-13-v2-live-smoke.md`](docs/reviews/2026-11-13-v2-live-smoke.md)。

| | M5 | M6 | M7 | M8 | M9 | M10（未成功） | M11 中位数 | M12 中位数 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| orchestrator calls | 4 | 13 | 6 | 7 | 4 | 2 | 4 | 2 |
| latency (ms) | 144852 | 371515 | 177090 | 331388 | 23436 | 6359 | 18890 | 6858 |
| 整轮延迟 (ms) | — | — | — | — | — | 35517 | 34248 | 19481 |
| cost (USD) | 0.033348 | 0.086397 | 0.046236 | 0.087572 | 0.007334 | 0.000684 | 0.004040 | 0.000983 |

Gate 仍挂在 pi 的钩子上。`beforeToolCall` 拒绝未注册工具，写操作只产 proposal。`afterToolCall` 把工具结果里的数字登记进本轮 fact ledger。输出闸对照渲染后的文本和这本账。预算超限或 artifact 校验失败时子 agent 返回 `status: failed`，回复里写明原因。

## 五条不变量

1. **数字只来自确定性代码。** 目录查询、份量换算、目标缺口都在工具里算完。模型不做营养算术。
2. **写入只来自用户确认过的不可变 proposal。** 餐食、画像、记忆都一样。`log_meal` 不直接写账本。
3. **过敏和药物相互作用由确定性 gate 执行。** 模型绕不过去。
4. **依据层不发明数字。** 引用必须过 registry：section 存在、状态 active、版本一致、而且在本轮的证据集里。claim 里的数只有和引用段落原文的数值、单位一致时，才由代码登记进 fact ledger。
5. **一个 `turn` 测试接缝。** 带标签的输入加注入的端口，产出带 schema 版本的事件流，恰好一个终止事件。

架构的源文件是 [`docs/ADD.md`](docs/ADD.md) 和 [`docs/adr/`](docs/adr/)。上面的图只标运行时部件，不复述那两处。

## 数字从哪来

对外引用的通过率来自评测产物，不来自这次改动的手算：

- 两个手臂：`bare`（纯模型，没有工具和闸）和 `harness`（真实 `turn()`）。**两臂拿到相同的用户档案**，差别只有工具、闸和轨迹。
- `datasetHash` 变了，`--compare` 判定**不可比**，不打一个看起来像倒退的 delta。

## 为什么这样设计

自写的 ReAct 循环已经证明不变量可以挂在 turn 边界上，循环本身不是差异点。pi-agent-core 提供流式、中止和工具钩子，钩子正好对上四道闸。复合请求如果全塞进一个上下文，目录搜索和检索段落会把计划挤掉，所以每个子 agent 用自己的 system prompt 和工具白名单，从一份空历史开始。委派的先后由 `dependsOn` 分层决定。简单问答不委派。记忆沿用 proposal：pending 行就是提案，用户确认后才变成 active，模型不能悄悄记住一句错话。

决策记录是 `docs/adr/0009`。实施记录是 `docs/rfc/0020`（Implemented）。

## 评测与测试

`npm test`：114 个文件、1809 个测试，零网络。内存库从一次迁移好的 PGlite 快照克隆，不再在每个文件里重放 20 个迁移。

Scripted base（38 条，`reports/2026-11-13T03-13-06Z-35f236f`）：harness 26/38，regression 组 13/14。多 agent 用例在单独的 `orchestration` suite（4/4，`reports/2026-11-13T03-30-46Z-d6fd84a`），报告里有按 agent 分列的成本。base 的 datasetHash 因此还能和以前的报告比较。

Live 评测只在人的机器上跑：`npm run eval:report -- --live`。GitHub 不保管模型密钥。

## 怎么跑

```bash
npm install
cp .env.local.example .env.local
npx supabase start
npm run verify:migrations
npx tsx scripts/ingest-sources.mts
npm run dev
```

没有密钥也能跑 `npm test` 和 `npm run eval`。

| 命令 | 作用 |
| --- | --- |
| `npm test` | vitest |
| `npm run typecheck` | `tsc --noEmit` |
| `npm run eval:report` | scripted 报告；`--compare <reportId>` 标倒退；`--suite orchestration` 看每个 agent 的成本 |
| `npm run smoke:orchestration` | 真模型跑 RFC 里的复合句；没有密钥就跳过 |
| `npm run smoke:confirm` / `smoke:trace` / `smoke:delete` / `smoke:retrieval` | 对着本地 Supabase 的冒烟 |
| `npm run desktop:dev` / `desktop:smoke` / `desktop:dist` | 本机桌面版 |

桌面版数据在本机（Windows 的 `%APPDATA%\NutriBuddy`，Linux 的 `~/.config/NutriBuddy`）。每个 PGlite 实例大约 1 GB，不要同时开两套全量测试。

CI 在 `.github/workflows/ci.yml`：npm 11.6.2、`npm ci`、typecheck、`npm test`，不读密钥。

## 依据与边界

语料是美国联邦政府作品。抓取和导入见 `sources/README.md`。

本项目提供营养信息和记录工具，不构成医疗建议。隐私、90 天轨迹保留和删号范围见 [`docs/privacy.md`](docs/privacy.md)。

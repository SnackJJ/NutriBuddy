# NutriBuddy

个人营养助手。用户用一句话记下吃了什么、问一句为什么、再要一份计划时，编排者把这三件事交给隔离上下文的子 agent，数字、实体和写入仍由确定性代码守住。

技术栈是 TypeScript、Next.js、Supabase，桌面端是 Electron + 本机 PGlite。循环用 `@earendil-works/pi-agent-core`。自有的是上下文、记忆、校验、轨迹和编排。

## 架构

```mermaid
flowchart TB
  user[用户] --> orch[编排者 pro]
  orch --> ctx[上下文区段]
  ctx --> prefix[稳定前缀]
  ctx --> core[核心记忆]
  ctx --> recall[召回记忆]
  ctx --> today[今日状态]
  ctx --> history[对话窗口]
  orch --> meal[meal_logger flash]
  orch --> evidence[evidence_researcher flash]
  orch --> plan[planner flash]
  meal --> ledger[fact ledger]
  evidence --> ledger
  plan --> ledger
  meal --> store[artifact store]
  evidence --> store
  plan --> store
  orch --> gates[gate 钩子]
  gates --> answer[一个终止事件]
  mem[(memories pending 至确认)] --> core
  mem --> recall
```

编排者只看到 brief 的结果：artifact id、摘要、fact id。餐食提案、引用和计划由 turn 层展开成现有的卡片。子 agent 不互相说话。

Gate 挂在 pi 的钩子上。`beforeToolCall` 拒绝未注册工具，写操作只产 proposal。`afterToolCall` 把工具结果里的数字登记进本轮 fact ledger。输出闸对照这本账，而不是在散文里碰运气。预算超限或 artifact 校验失败时子 agent 返回 `status: failed`，回复里写明原因。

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

自写的 ReAct 循环已经证明不变量可以挂在 turn 边界上，循环本身不是差异点。pi-agent-core 提供流式、中止和工具钩子，钩子正好对上四道闸。复合请求如果全塞进一个上下文，目录搜索和检索段落会把计划挤掉，所以每个子 agent 用自己的 system prompt 和工具白名单，从一份空历史开始。简单问答不委派。记忆沿用 proposal：pending 行就是提案，用户确认后才变成 active，模型不能悄悄记住一句错话。

决策记录是 `docs/adr/0009`。实施记录是 `docs/rfc/0020`（Implemented）。

## 评测与测试

`npm test`：106 个文件、1781 个测试，零网络。2026-11-13 全量连跑 3 次都通过。内存库从一次迁移好的 PGlite 快照克隆，不再在每个文件里重放 20 个迁移。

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

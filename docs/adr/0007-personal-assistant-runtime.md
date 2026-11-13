# 个人长程助手：领域核心独立，部署按四条硬性要求选择，默认沿用 Vercel + Supabase

> 状态：Proposed（2026-10-09）。若接受，**修订 ADR 0002**：Vercel + Supabase 继续使用，但产品从多用户 Web 应用改为单用户个人助手，并新增 Telegram 入口与定时触发。同时需同步更新 `docs/ADD.md` 的 Surfaces and tenancy 一节与 `AGENTS.md` 的 Out of scope。
>
> 本 ADR 只确定一件事：**单用户、长程运行的个人营养助手**。其余选择都写明了重新评估的条件。调研依据见文末，凡属推断都标注【推断】。

## 背景

产品定位从"多用户 Web 应用里的问答式营养助手"转为"**一个人长期使用的营养助手**"。它需要长期状态（画像、个人份量词典、体重趋势、待确认的记忆条目，见 `docs/research/self-evolving-personal-nutrition-agent.md`）、主动提醒、多个入口（PWA 和 Telegram，以后可能加 MCP），并且要轻量。原有不变量全部保留：数字只来自 catalog；写入须经过用户确认的不可变 proposal；安全约束由确定性代码执行。

本 ADR 回答两个问题：**代码怎么组织**（决定 1–4）和**部署在哪里**（决定 5–7）。

## 决定

### 代码组织

1. **营养领域核心是一个不依赖任何运行时的纯 TypeScript 包（`nutri-core`）。** 它包含 catalog 查询、份量解析与个人份量词典、proposal/确认、四道 gate、TDEE 与体重趋势、引用校验、主动提醒策略（打扰预算）。它**不 import** Next.js、Supabase、Pi 或任何 agent 框架，只通过端口（接口）与外部交互。这是本 ADR 中唯一不随部署方式变化的部分。

2. **agent loop 是端口后面的一个适配器。** 第一个实现就是现有的 `src/harness/loop.ts` 与 turn 层，包括停滞检测、重复失败短路、统一输出 gate 和带反馈重试。`pi-agent-core` 作为同一端口的候选实现，以对照实验的形式接入，用同一套 eval 和 `--compare` 来比较。

3. **"插件"是开发时的边界，不是运行时的开关。** 营养代码集中在 `nutri-core` 和各个适配器里，固定组合，不做可选启用的插件系统。不修改任何上游代码（不 fork、不改 `node_modules`、不用 patch-package）。

4. **入口都是薄适配器**：PWA（对话 + 今日面板）、Telegram 先做，MCP 后做。确认操作在每个入口都对应同一个 proposal，以 `proposalId` 作为幂等键。主动消息只走一个渠道。

### 部署

5. **部署方式按四条硬性要求选择，不绑定某个平台：**
   1. 始终可以访问的 HTTPS 地址（PWA 和 Telegram webhook；Telegram 只接受 443/80/88/8443 端口和 TLS 1.2 及以上）；
   2. 用户不在线时也会触发的定时器（分钟级，每天若干次）；
   3. 持久化状态（只有一个写入方就够）；
   4. 运维负担小。

6. **默认方案：继续用 Vercel Hobby + Supabase，定时触发交给 Supabase。**
   - Vercel 负责 HTTPS、PWA、Telegram webhook 和全部业务逻辑；
   - Supabase `pg_cron` + `pg_net` 每分钟调用一个受密钥保护的 Vercel 路由（例如 `/api/cron/tick`），由这个路由调用 `nutri-core` 判断有没有到期且值得发送的提醒，然后通过 Web Push 或 Telegram 发出去；
   - 状态继续放在 Supabase Postgres；现有的 `TraceStore`、重放、配额（作为费用上限）、迁移和测试都保留。
   - tick 路由**必须是幂等的**：`pg_net` 是异步的，不确认对方是否收到，所以每条已发送的提醒都要记录，避免重复发送。用户的时区存在画像里，由代码负责换算。

7. **Supabase 免费项目会因不活跃被暂停，必须处理。** 免费项目一周内数据库用户活动不足就会被自动暂停，暂停后 `pg_cron` 也停了。默认的处理办法是**升级到 Supabase 付费档**（付费项目不会因不活跃暂停）。如果暂时不付费，就靠日常使用加上 tick 路由对数据库的外部访问来保持活跃，但文档没有说明这种访问算不算活跃【推断】，所以这只能是过渡办法。

## 为什么（权衡）

### 代码组织：五种架构的比较（第一轮调研）

| 架构 | 结论 | 理由 |
|---|---|---|
| ① 营养逻辑作为插件层叠在 Pi Durable 上 | 不当地基 | 技术上可行（extension 就是 `{ name, tools, sections }`；Cloudflare 提供 `PiHarness`）。但官方原话是 "beta"、"API will likely change"，工具调用 "no approval or permission step yet"。而且 Pi Durable 要求"同一时间只有一个进程拥有存储"，**和 serverless 部署不兼容**。它最擅长的"一轮跑到一半崩了能接着跑"，对一轮只有几秒、写入走 proposal 的本产品价值有限 |
| ② 通用 durable 引擎（Restate / DBOS / Inngest / Temporal） | 不采用 | 人工确认能力相当（awakeable、`recv`、`waitForEvent`），但每个都要多运行一个服务，对单用户来说太重；Temporal 那部分【推断】 |
| ③ 自带状态的 agent 框架（Mastra / Letta / LangGraph.js 等） | 不采用 | 要把 loop、上下文和记忆交给框架，与 "Harness first: own loop / context / memory" 原则相反；Letta 的记忆整理按 agent 步数触发，不按时钟 |
| ④ 只做 MCP server | 只作为附加入口 | 保证不了主动提醒和写入确认的交互方式【推断】 |
| ⑤ 自建极简 loop + 独立领域核心 | **采纳**（决定 1–2） | 延续现有实现和测试资产；loop 和部署都可以替换 |

作者最初"在上游之上追加、不做破坏性修改"的想法，本质上是**开闭原则 + 端口与适配器**。本 ADR 保留了这个思想，只是把边界放在"领域核心和运行时之间"，而不是"Pi 的 extension"。

### 部署：按四条要求比较（第二轮调研）

| 方案 | 要求 1：HTTPS | 要求 2：定时器 | 要求 3：状态 | 要求 4：运维 | 迁移成本 |
|---|---|---|---|---|---|
| **A. Vercel Hobby + Supabase + pg_cron**（采纳） | ✓ | ✓ 由 Supabase 负责，每分钟一次。**Vercel Hobby 自带的 Cron 每天最多一次、误差 ±59 分钟，不能用** | ✓ Postgres | 低；但免费档有暂停风险（决定 7） | **几乎为零** |
| A′. 改用 Vercel Pro 自带的 Cron | ✓ | ✓ 每分钟一次 | ✓ | 低 | 几乎为零，但要付 Vercel 的钱，而且没有解决 Supabase 暂停的问题 |
| C. Cloudflare Workers + Durable Objects | ✓ | ✓ Agents SDK `schedule` / DO alarm，持久化、至少执行一次，cron 按 UTC 计算 | ✓ DO SQLite，免费档也能用（每天 10 万次请求、10 万行写入，单用户远用不完） | 低；**免费档每个请求 CPU 上限 10ms**，JSON 解析和工具逻辑可能超限；付费档最长 5 分钟 | **高**：Next.js 与 Postgres 都要迁走 |
| B. 小型 VPS（Node + SQLite + cron） | 需要自己配（例如 Caddy 自动证书） | ✓ 系统 cron | ✓ | 中：TLS、更新、备份都要自己管 | 中【推断：本轮价格与运维事实均未核实】 |
| D. 家里的常开设备 + Tunnel/Funnel | 通过 Tunnel 提供 | ✓ | ✓ | 稳定性取决于家里的电和网络（ADR 0002 曾因此否决） | 中【推断：未核实】 |
| E. Fly.io / Railway / Render / Deno Deploy | — | — | — | — | 本轮没有核实到论断，不参与比较 |

**选择 A 的理由**：在单用户、轻量、少迁移这三个条件下，A 满足四条要求，迁移成本几乎为零，唯一的硬风险（Supabase 暂停）可以用付费消除。C 是很好的平台，但为了"空闲时零成本"要付出整体迁移和 10ms CPU 限制的代价，对一个先要验证产品方向的项目来说不划算。

**部署方式对 Pi 的影响**：选了 A 以后，`PiHarness` / Pi Durable 已经不是可以直接拿来用的选项，因为 serverless 不满足它"单进程独占存储"的前提。可以替换的 loop 候选是**无状态的 `pi-agent-core`**（决定 2）。

## 后果与已知风险

- **Supabase 暂停**：见决定 7。不付费时这是一个真实的单点风险。
- **定时任务的触发保证比较弱**：`pg_net` 是异步的，`pg_cron` 不知道请求有没有成功。漏掉某一分钟并不要紧，因为下一次 tick 会补发到期的提醒；但 tick 路由必须做到幂等，并记录发送结果。Supabase 文档建议并发的定时任务不超过 8 个、每个不超过 10 分钟，本产品只需要 1 个。
- **iOS 推送的前提**：需要 iOS/iPadOS 16.4 及以上，PWA 要**先添加到主屏幕**，订阅必须由用户点击触发；服务端走标准 Web Push，不需要 Apple 开发者账号。在这些条件满足之前，Telegram 是更可靠的主动提醒渠道。
- **放弃的多用户能力**：开放注册、RLS 多租户隔离的扩展、白名单流程（RFC 0010 的注册部分）不再演进，代码保留。**配额保留**，作为费用上限。
- **仍然依赖两家服务**（Vercel 和 Supabase）。这是用"少迁移"换来的代价。

## 迁移顺序

（大重构做法：每一步都可以停下、可以回滚，主干始终可用。）

0. 本 ADR 加一页产品说明（三个核心场景、能力边界、明确不做的事）。
1. **抽出 `nutri-core`**：现有应用改为依赖它，行为不变，`npm test` 与 `eval:report --compare` 持平。
2. 定时触发：`pg_cron` → `/api/cron/tick`（受密钥保护、幂等），先只做一条"晚饭前提醒"，通过 Telegram 发送。
3. 接入 Telegram（`chatId` 与唯一用户绑定）。
4. PWA 改版：对话 + 今日面板；接入 Web Push。
5. proposal 编辑链 + 个人份量词典（研究文档里路线的第 1、2 步）。
6. 每周复盘、空闲整理、打扰预算。
7. 可选：`pi-agent-core` 对照实验；MCP 入口；离线 prompt 优化。

## 明确不做

- 可在运行时启用或停用的插件系统；修改或 fork 任何上游代码；
- Agent Swarm；跨 agent 推送提醒；
- 让 agent 在运行时改写自己的 system prompt；
- "静默记录、事后撤销"式的写入（如果要做，单独写 ADR）；
- 原生 App、照片识别、WhatsApp；
- **现在**迁移到 Cloudflare 或 VPS（等触发条件出现）。

## 重新评估的条件

- **迁到 C（Cloudflare）或 B（VPS）**：不想同时付 Vercel 和 Supabase 的钱；或者 Supabase 暂停、`pg_cron` 不可靠的问题实际发生；或者需要 Pi Durable 这类要求单进程独占存储的运行时。因为领域核心是独立的，迁移只涉及部署适配器。
- **采用 `pi-agent-core`**：对照实验的 eval 持平或更好，并且它带来的流式输出、并行工具等改进确实需要。
- **重新开放多用户**：另写 ADR。

## 调研依据（2026-10-09）

两轮 deep research，论断都经过三票对抗验证；另有补充核实。

- 部署：Vercel Cron 限制 <https://vercel.com/docs/cron-jobs/usage-and-pricing>；Vercel 函数时长 <https://vercel.com/docs/functions/limitations>；Supabase 定时调用 <https://supabase.com/docs/guides/functions/schedule-functions>、<https://supabase.com/docs/guides/cron>；Supabase 免费项目暂停 <https://supabase.com/docs/guides/platform/free-project-pausing>（暂停政策 3-0；pg_cron 是否算活跃 2-1，未定）；Cloudflare DO 定价与限制 <https://developers.cloudflare.com/durable-objects/platform/pricing/>、<https://developers.cloudflare.com/durable-objects/platform/limits/>；Agents SDK 调度 <https://developers.cloudflare.com/agents/runtime/execution/schedule-tasks/>；Workers 限制 <https://developers.cloudflare.com/workers/platform/limits/>；Telegram webhook <https://core.telegram.org/bots/webhooks>
- iOS Web Push（补充核实）：<https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/>
- 架构：Cloudflare PiHarness <https://developers.cloudflare.com/agents/harnesses/pi/>、<https://developers.cloudflare.com/agents/harnesses/pi/extensions/>；Restate <https://docs.restate.dev/ai/patterns/human-in-the-loop.md>；DBOS <https://docs.dbos.dev/ai/hitl>；Inngest AgentKit <https://agentkit.inngest.com/advanced-patterns/human-in-the-loop>；Mastra <https://mastra.ai/docs/workflows/suspend-and-resume>；Letta <https://docs.letta.com/guides/agents/architectures/sleeptime>；Pi Durable 包 README（`@earendil-works/pi-durable` 1.0.4）

**覆盖缺口**：VPS（价格、Caddy、Litestream）、家用设备 + Tunnel/Funnel、Fly.io / Railway / Render / Deno Deploy，以及 Temporal、Vercel AI SDK、OpenAI Agents SDK、LangGraph.js、MCP-first，都没有核实到论断，正文中标为【推断】或没有参与比较。Supabase 付费档的价格没有核实。所有来源都是厂商文档。

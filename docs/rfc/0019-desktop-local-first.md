# RFC 0019 — 本地优先桌面版设计与工单

> 状态：**Active**（2026-11-06；2026-11-07 实现已落地，待 Windows 实机确认后转 **Implemented**）。上游决定见 `docs/adr/0008`；可行性分析与取舍见 `docs/research/2026-11-06-electron-desktop-feasibility.html`。
>
> 本文是执行文档：架构、已验证的环境事实、工单（含写作用域与验收）、风险与实施顺序。状态以工单完成情况为准。

## 1. 目标与非目标

**目标**：Windows 上可日常使用的 NutriBuddy 桌面版。harness、数据、检索在本机；只有模型调用联网；`npm test` 与 `npm run typecheck` 始终绿。

**非目标**（首个桌面版）：多设备同步、与云库互通、设备端模型推理、签名/公证/自动更新、NSIS 安装器、macOS 打包、桌面专属新功能（托盘/热键/提醒在第一版之后再议）。

## 2. 已验证的环境事实（本次 spike 实测）

| 事实 | 结论 |
|---|---|
| PGlite 0.5.15 = PostgreSQL 18.6（wasm3） | 可用 |
| `@electric-sql/pglite-pgvector@0.0.16` = pgvector 0.8.7 | `create extension vector`、`vector(3)`、`<=>`、HNSW/IVFFlat DDL 全部通过 |
| `tsvector` / `ts_rank` / `websearch_to_tsquery` | 通过 |
| `plpgsql`、`SECURITY DEFINER`、`SET ROLE` | 通过；security definer 函数能看到全部行（预期） |
| RLS | `SET ROLE <非超级用户>` 后生效：本 user 行可见、跨 user 写入被拒；superuser 静默绕过 |
| `create schema auth` + 假 `auth.uid()` | 通过 |
| `pg_cron` / `pg_net` | **不存在，且 17 个迁移里零引用** → 无成本 |
| gte-small 本地推理（transformers.js，Node） | 首次加载 33 s（含下载），fp32 缓存 128 MB，384 维、余弦可比 |
| Electron 45.x | 可安装；WSL 无显示，需 `DISPLAY=:0`（WSLg 的 X0 socket 存在）或 Windows 侧运行 |

## 3. 架构

### 3.1 进程与模块

```
Electron main（composition root）
├─ protocol.handle("nutribuddy://app/*") ──► src/host/router.ts
│        │ /api/chat /api/today /api/profile /api/custom-meal /api/turns/:id/events
│        ▼
│   src/host/routes/*.ts   ← 与 Next route 共用同一批函数
├─ BrowserWindow（next export 的静态 UI）
│        └─ fetch("/api/…") ── NDJSON 流
├─ PGlite（首发在主进程；>500 ms/查询或明显卡顿再迁 utilityProcess）
│        └─ migrations + prelude（roles / auth / extensions / search_path / SET ROLE）
└─ secrets（safeStorage）· 本地 identity · 目录生命周期
```

### 3.2 目录

```
desktop/
  main.ts            Electron 入口：窗口、菜单、协议、单实例、生命周期
  preload.ts         暴露 window.__NUTRIBUDDY_LOCAL__（只读会话壳）
  router.ts          protocol → src/host/routes 分发
  scripts/stage-ui.mjs   next export 的 staging（排除 app/api、注入 desktop 配置）
  electron-builder.yml
src/host/
  routes/{chat,today,profile,customMeal,turnEvents}.ts   Request→Response
  router.ts
src/local/
  db/{client,migrate,prelude,roles}.ts
  identity.ts
  stores/{trace,proposal,mealLedger,dailyUsage,profile,evidence,queryRunner}.ts
  embedder.ts
  retriever.ts
```

### 3.3 端口替换映射

| 现有（云） | 本地实现 |
|---|---|
| `app/api/*/route.ts` 内联逻辑 | `src/host/routes/*`，Next 与 Electron 共用 |
| `src/lib/supabase.ts` 三客户端 | `src/local/db/client.ts`（单 PGlite + `withRole()`） |
| `src/lib/auth.ts` / `assertSessionSubject` | `src/local/identity.ts`（固定 subject） |
| `proposalStore` / `mealLogStore` | `src/local/stores/{proposal,mealLedger}.ts`（调用 0009 函数） |
| `supabaseTraceStore` | `src/local/stores/trace.ts`（`append_turn_event`） |
| `dailyUsage` | `src/local/stores/dailyUsage.ts`（单条聚合） |
| `sqlQueryRunner`（RPC） | `src/local/stores/queryRunner.ts`（直接 `query()`，角色 `authenticated`） |
| `createSupabaseRetriever` | `src/local/retriever.ts`（融合逻辑不变） |
| `createEdgeFunctionEmbedder` | `src/local/embedder.ts`（WASM 后端） |
| `memoryStore` gateway | `src/local/stores/profile.ts` |
| `quota.ts` | 不改（纯函数） |

### 3.4 迁移前奏（唯一新增的 SQL）

```sql
create role authenticated nologin;      -- 运行期角色，RLS 生效
create role anon nologin;
create role service_role nologin bypassrls;
create schema if not exists auth;
create table if not exists auth.users(id uuid primary key);
create or replace function auth.uid() returns uuid language sql stable
  as $$ select nullif(current_setting('app.user_id', true), '')::uuid $$;
create schema if not exists extensions;  -- 0017 用 extensions.vector(384)
-- 固定 subject 一行；search_path = public, extensions；每次运行期查询 SET ROLE authenticated
```

## 4. 工单

> 写作用域是建议边界；跨域改动先改票再动。每张票完成时 `npm test` + `npm run typecheck` 必须绿。

| # | 工单 | 写作用域 | 依赖 | 验收 | 估 |
|---|---|---|---|---|---|
| D1 | 桌面工作区 + Electron 骨架 + 脚本 | `desktop/`, `package.json` | — | `npm run desktop:dev` 能开窗（WSL 用 `DISPLAY=:0`）；`npm test` 绿 | 1 |
| D2 | PGlite 重放 17 个迁移 + 前奏 + 角色 | `src/local/db/**`, `tests/local/db/**` | — | 空目录重放 17/17；`SET ROLE` 后跨 subject 读 0 行；重开幂等；<10 s | 3 |
| D3 | 静态导出 staging + 协议路由 + NDJSON 流 | `desktop/scripts/**`, `desktop/router.ts` | D1 | 导出产物不含 `app/api`；`nutribuddy://app/api/chat` 逐帧返回 | 2 |
| D4 | 宿主无关 router 抽取（Next 退化为适配器） | `src/host/**`, `app/api/**` | D1 | 现有 `tests/chat.route.test.ts` 不改即绿 | 3 |
| D5 | 本地 query runner（6 个模板） | `src/local/stores/queryRunner.ts` | D2 | 6 个模板返回行；`truncated`/行上限生效 | 2 |
| D6 | 本地 stores（trace/proposal/meal/usage/profile） | `src/local/stores/**` | D2, D5 | 复用 store contract 测试；RLS 负例 | 4 |
| D7 | 本地检索 + 引用 registry + 钉住集 | `src/local/{retriever,stores/evidence}.ts` | D6 | 词法+向量两路；引用经 registry 校验送达 | 3 |
| D8 | WASM embedder + 发布期语料向量 | `src/local/embedder.ts`, `scripts/embed-corpus.mts` | D7 | 查询向量 384 维；`via:["lexical","vector"]`；无 native 依赖 | 3 |
| D9 | 身份 + 密钥 + 首启（provider/key/数据目录） | `src/local/identity.ts`, `desktop/secrets.ts`, `desktop/setup/**` | D1 | key 只在主进程；未配置时输入禁用并有引导 | 3 |
| D10 | 桌面演示闭环（一句 → 提案 → 确认 → 今日同步） | `desktop/**` | D3,D4,D6,D9 | Windows 手动验收清单前 6 条 | 2 |
| D11 | 打包（Linux 产 Windows zip/dir） | `desktop/electron-builder.yml`, `desktop/scripts/**` | D8 | `electron-builder --win zip` 成功；asarUnpack 校验 | 2 |
| D12 | 文档：ADR 0002 修订记录、ADD、AGENTS、README、隐私 | `docs/**`, `AGENTS.md`, `README.md` | D11 | 命令与 out-of-scope 一致 | 1 |

合计约 26 人日。**D2 与 D3 先做**（风险最高），D4 可与 D2/D3 并行。

## 4.1 实施进展（2026-11-07 00:16）

D1–D10c 已落地并逐票验收：Electron 骨架、PGlite 重放 17 个迁移、静态导出 + `nutribuddy://` 协议逐帧流、宿主无关路由、本地 query runner、6 个本地 store、混合检索 + RRF、WASM embedder + 707 条语料向量、身份/密钥/首启、本地 HostPorts、桌面切本地 host。实测：`npm test` 96 files / 1703 tests、typecheck 0、`desktop:smoke` 五段全过；离线脚本模型跑通「一句话 → 提案 → 确认 → 入账 → 今日数字」。检查点：`docs/research/2026-11-07-desktop-build-checkpoint.html`。

剩余：D10d（embedder 注入 + 首启导入 chunks）、D11（打包）、D12（文档 + 复审）。

**2026-11-07 01:20 更新**：D10d/D11/D13/D14/D12 全部完成。`dist-electron/NutriBuddy-1.0.0-win-x64.zip`（193 MiB）已产出；打包产物在 Linux 上实测
（17 迁移 3.2s、707 chunks 导入 1.4s、检索 5 hits、16 帧 NDJSON、meal 1 行、turns 2 行）。Claude Code 独立复审 PASS-WITH-NOTE，
三条 major（PGlite 并发 `SET ROLE` 串台导致的 RLS 绕过、packaged 语料分支无校验、打包漏 `chunks.json`）已修复并有回归测试
（`tests/local/db/concurrency.test.ts` 等）。`npm test` 99 files / 1729 tests、typecheck 0。
**未闭合**：Windows 实机启动确认（本环境无 Windows；已用 Wine 11.21 执行打包的 `NutriBuddy.exe` 作为代理证据：
setup 报 `os-keychain`、密钥无明文、二次启动跳过 setup、17 迁移、707 chunks、5 hits、16 帧、meal 1 行；真机仍需人确认 SmartScreen/DPAPI/GPU）；
多请求并发需 utilityProcess（单用户桌面可接受，已列退路）。弥合手段：`desktop/scripts/windows-verify.ps1` 与 `.github/workflows/desktop-windows.yml`（windows-latest 上跑同一套 smoke）。

## 5. 实施顺序（每轮结束都可运行）

1. **Round 1**：D1 + D2 + D3（并行）→ 桌面能开窗、库能建、协议能转发。
2. **Round 2**：D4 + D5 → Next 适配器化，本地 runner 可用。
3. **Round 3**：D6 + D7/D8 → 本地读写与检索闭环。
4. **Round 4**：D9 + D10 → 首次运行与演示闭环。
5. **Round 5**：D11 + D12 → 可打包、文档收口。

## 6. 风险

| 风险 | 缓解 |
|---|---|
| PGlite 与 Supabase 漂移 | 单一 prelude 文件 + 双库 schema/函数清单一致性测试（D2 内建） |
| RLS 戏法（superuser 绕过） | 所有 store 查询走 `withRole('authenticated')`；测试断言 `current_user` 与跨 subject 零行 |
| 静态导出与 Next 14 限制 | staging 脚本删除 `app/api`；导出失败则回退 loopback + 每次启动随机 token（仍属 ADR 0008 轴） |
| WASM/模型体积与首启耗时 | 预计算向量随包；首启界面给进度；模型用 q8 量化 |
| 主进程被 PGlite/embedding 卡住 | 查询预算 500 ms；超预算再迁 utilityProcess |
| 双 host 逻辑漂移 | 适配器只做转发（D4 测试断言无内联逻辑） |

## 7. 否决项

- 用 `next start` 起本地服务器（多监听面、150 MB、启动慢）。
- 用 IPC 重写 2149 行 UI（换传输层，收益低）。
- 用 SQLite 重写 SQL 函数（第二套规则实现）。
- 发 `onnxruntime-node`（win32 二进制无法在 Linux 产出，打包死路）。

# 桌面版实现复审（Claude Code，2026-11-07）

> 复审在独立上下文里进行（只读仓库），对象是 `docs/adr/0008` + `docs/rfc/0019` 的本地优先 Electron 实现。
> 判定：**PASS-WITH-NOTE**。三条 major 全部修复并回归，无 blocker。

## 复审范围

`src/local/db/{prelude,migrate,roles}.ts`、`src/local/{ports,corpusImport,retriever}.ts`、
`desktop/{main,router,secrets}.ts`、`desktop/electron-builder.yml`、`desktop/scripts/pack.mjs`、
`tests/local/{ports,corpusImport}.test.ts`。

## 发现与处置

| # | 严重度 | 发现 | 处置 |
|---|---|---|---|
| 1 | major | `withRole`/`withSubject` 在共享 PGlite 连接上非原子：`SET ROLE` 是连接级状态，`await` 期间并发请求可把角色切走，导致先前请求的后续查询以 `service_role` 执行——**RLS 被绕过**。协议面 `/api/chat`、`/api/today`、`/api/turns/:id/events` 本就并发。 | 新增 `src/local/db/access.ts`：单连接全局 mutex + `AsyncLocalStorage` 重入；`withRole` 全程持锁，裸 `db.query` 也排队。回归：`tests/local/db/concurrency.test.ts`（5 条，交错 checkpoint 全为 `authenticated`；两 subject 各 3 轮 cross=0 / own=1；并发 commit 均成功、无 42501）。 |
| 2 | major | packaged 分支（无 `sources/`，走 `registry.json`）零测试且无校验：缺 embedding 的 chunk 会以 NULL 静默入库、永久不可检索。 | `corpusImport.ts` 增加 `assertArtifactIntegrity` + `assertRegistrySnapshot`（version、计数、维度、长度、唯一性、content_hash）；新增「无 sources/ 的打包布局」测试（707 行、可检索、二次导入幂等）+ 5 条负例。 |
| 3 | major | `pack.mjs` 必需资产漏 `chunks.json`：缺它时打包成功但检索静默 `unavailable`（Windows 无控制台）。 | required 加 `chunks.json` 并校验 `manifest.chunkCount`；缺失直接失败不产包（负例实测 exit 1）。`verify-dist` 增加 asar/unpacked 断言（embed-assets 含 registry、17 个迁移、0 个 `.node`）。 |
| 4 | minor | `prelude.ts` 头注释未提 Supabase 默认 ACL（`alter default privileges`）缺口。 | 注释补明：故意不复现，依赖它的迁移会 42501 大声失败。 |
| 5 | minor | `migrations.ts` 优先 `process.cwd()`，packaged 从任意目录启动可能重放错误迁移。 | 改为 env → 模块相对查找 → cwd 兜底；新增 3 条测试。 |
| 6 | minor | `ports.ts` pinned evidence 失败后 `null` 永久缓存。 | 失败不缓存，下次重试；测试断言两次调用 attempts≥2。 |

## 无法在仓库内验证的部分

- **Windows 实机启动**：本环境无 Windows。补充证据：用 Wine 11.21 执行打包的 `NutriBuddy.exe`，
  window / setup / local 三段 smoke 全过——`storage.encryption="os-keychain"`、密钥文件无明文、
  二次启动跳过 setup、17 迁移、707 chunks、检索 5 hits、16 帧、meal 1 行。
  Wine 不是 Windows（SmartScreen、真实 DPAPI 行为、GPU 后端仍可能有差异），真机确认仍是最后一步：
  `powershell -ExecutionPolicy Bypass -File desktop/scripts/windows-verify.ps1`。
- **多请求并发**：当前串行化是单连接全局锁，单用户桌面可接受；若将来需要真并发，按 RFC 0019 §6 迁 `utilityProcess`。

## 复审时已核实的正向证据

- 打包产物 0 个 `.node`、`onnxruntime-node`/`sharp` 仅 stub、`app.asar.unpacked` 含
  `embed-assets/{chunks,registry,manifest,model,ort}` 与 17 个迁移。
- packaged Linux 实跑：17 迁移 3.2s、707 chunks 导入 1.4s、检索 5 hits（`firstVia=vector`）、
  16 帧 NDJSON、meal 1 行、turns 2 行、零 Supabase 环境变量。
- `npm test` 99 files / 1729 tests；`npm run typecheck` 0。

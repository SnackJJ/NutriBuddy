# 桌面形态：本地优先 Electron（Windows 目标），与云 PWA 并行

> 状态：**Accepted**（2026-11-06）。本 ADR **修订** `docs/adr/0002`（交付形态：云端 PWA），不推翻它：云 PWA 继续作为可部署 surface 保留，新增桌面 surface 作为第二个实现。
>
> 触发：用户要在 Windows 上日常使用 NutriBuddy，且接受「数据只在本机、放弃手机场景」。可行性分析见 `docs/research/2026-11-06-electron-desktop-feasibility.html`；设计与工单见 `docs/rfc/0019-desktop-local-first.md`。
>
> 本 ADR 只确定**不可逆**的部分：surface 组合、数据边界、进程拓扑、原生模块策略。其余（UI 细节、打包通道顺序）写在 RFC。

## 决定

1. **Surface**：在云 PWA 之外新增 **本地优先 Electron 桌面**，Windows x64 为使用目标、WSL2 Linux 为开发环境。桌面不是云端壳：harness、数据、检索全部在本机运行，只有模型调用联网。
2. **拓扑 = 宿主无关路由 + 自定义协议**：把 `app/api/{chat,today,profile,custom-meal,turns/[id]/events}` 的**响应逻辑**抽到 `src/host/routes/*`（普通 `Request → Response`），Next route 文件退化为三行适配器；Electron 用 `protocol.handle("nutribuddy://app/…")` 分发同一批函数，UI 仍走 `fetch("/api/…")`。
   - **不用** `next start`/本地端口：多一个监听面、多 ~150 MB、启动 1–3 s，且端口本身就是需要鉴权的信任边界。
   - **不用** 纯 IPC 重写 UI：`app/chat/page.tsx` 2149 行只依赖 `fetch`，重写等于换一套传输层。
3. **数据 = PGlite 重放同一套迁移**（`@electric-sql/pglite`，PostgreSQL 18 WASM），加一个**兼容前奏**：预建角色 `authenticated`/`anon`/`service_role`、schema `auth`（`auth.users(id uuid)` + `auth.uid() = current_setting('app.user_id')::uuid`）、schema `extensions`（pgvector 走 `@electric-sql/pglite-pgvector`）；固定本地 subject 作为 `auth.users` 唯一行；运行时 `search_path = public, extensions`；**所有运行期查询在 `SET ROLE authenticated` 下执行**（superuser 会静默绕过 RLS，已实测）。
   - 理由：6 个 `security definer` 查询函数、2 个 plpgsql 原子写入、RLS、`ts_rank`、`<=>`/HNSW 就是产品的正确性核心（`0008/0009/0017/0018`）。SQLite 等于把同一套规则重写第二遍。
   - 代价：WASM 体积、单连接、与 Supabase 的漂移风险 → 用一个前奏文件 + 双库重放一致性测试兜住。
4. **Embedding = WASM，向量随包**：查询侧用 `@huggingface/transformers` 的 WASM 后端（`onnxruntime-web`），语料向量在发布时用现有 Node 管线预计算并随包发布。**不发 native 模块**（`onnxruntime-node` 的 win32 二进制无法在 Linux 上产出，是打包死路）。
5. **身份与密钥**：单用户固定 subject（形同 `CLI_USER_ID`），无 JWT、无 Supabase Auth；模型 key 经 `safeStorage` 加密存 `app.getPath('userData')`，只在主进程使用；渲染进程永远拿不到 key。
6. **打包**：`electron-builder` 的 `dir` / `zip` target 在 Linux 上产出 Windows 包（不需要 wine）；NSIS 安装器、代码签名、公证、自动更新**首发不做**，留给 Windows runner。
7. **保留云适配器**：`src/lib/*` 的 Supabase 实现对云 PWA 继续有效；桌面实现放 `src/local/*`，两者通过同一批端口（`TurnPorts`）接入同一个 `turn()`。

## 为什么（权衡）

- **为什么不是「Electron 套云端」**：那样桌面买到的只有托盘与全局热键，却引入第二套发布面（可行性分析 §01）。用户明确要「本地优先」，因此走完整形态。
- **为什么不是 Tauri**：harness 是 TypeScript；Tauri 要带 Node sidecar（40–80 MB + 单独签名 + IPC），体积优势被抵消，还要多一个进程边界。Electron 里 Node 就在主进程。
- **为什么不先抽 `nutri-core`**：`nutri-core` 的价值是「同一份领域核心服务多 runtime」，但本 ADR 的实际边界是**路由层与存储层**，领域核心（`src/harness`、`src/catalog`、`src/evidence` 的纯逻辑）已经与运行时解耦到端口级。先做 PGlite 重放（D2）比先做包抽取（5–10 人日）更快暴露真风险；抽取可在 D13 之后单独评估。
- **为什么 PWA 与桌面可以并存**：两者共享 `src/harness`、`src/catalog`、`src/evidence` 的纯逻辑与 81 个测试；分裂只发生在路由适配与 store 实现，且由一致性测试约束。

## 后果与已知风险

- **两套 store 实现**（Supabase / PGlite）：漂移风险由「双库重放一致性测试」+ 共用 contract 测试兜住；新增 store 方法必须同时进两套。
- **RLS 在本地是真实的，但只在 `SET ROLE` 下成立**：任何以 superuser 身份跑的运行期查询都是安全戏法。测试必须断言 `current_user` 与跨 subject 读为 0 行。
- **WASM 与包体**：PGlite + ONNX WASM + 模型 + 语料，安装包预计 150–250 MB；首次启动建库 + 加载模型需数秒，必须在首启界面给进度。
- **放弃的能力**：多设备同步、手机场景、云端多租户（ADR 0007 已接受）。配额从强制降为自律（`src/lib/quota.ts` 本身是纯函数，可继续用）。
- **打包链路**：Linux 产 Windows 包只到 zip/dir；真正可分发需要 Windows runner + 签名证书。首发按「自用便携版」交付。

## 明确不做

- 多设备同步、云库与本地库互相同步、桌面端登录 Supabase 账号。
- 设备端模型推理（模型仍是远程调用，只有 embedding 本地）。
- 自动更新、NSIS 安装器、代码签名、公证（首发不做，触发条件：需要给第二个人装）。
- 在桌面端保留匿名/多用户通道。

## 需要同步修改的文档

- `AGENTS.md`：Out of scope 的「native app」改为「native app（除 `docs/adr/0008` 的本地优先桌面线）」；Commands 增加桌面脚本。
- `docs/adr/0002`：加一段「修订记录：surface 增至三个，见 ADR 0008」，不改其原有论证。
- `docs/ADD.md`：Surfaces and tenancy 一节补一句桌面 surface 的定位（数据边界不同，不是同一份 harness 的第三个入口）。

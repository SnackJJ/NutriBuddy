# desktop/

Local-first Electron surface (ADR 0008, work tickets in `docs/rfc/0019`).

This directory is a **separate TypeScript project**. It is not included by the
root `tsconfig.json`, so `npm run typecheck` stays focused on the Next app and
tests. The Electron processes — and the host-route graph they dispatch to — are
checked and compiled by `npm run desktop:build`.

Implemented tickets: **D1** (workspace, window, preload, scripts), **D3**
(static export staging, `nutribuddy://` protocol, NDJSON streaming), **D9**
(local identity, `safeStorage` credentials, first-run setup window), **D10c**
(local PGlite host ports, end-to-end turn through the protocol), **D10d**
(packaged-path resolution + WASM embedder + first-run corpus import), **D11**
(Windows zip / Linux dir packaging, asarUnpack, native-module stubs), **D13**
(local corpus import + connection concurrency hardening, implemented in
`src/local/` by the DB track) and **D14** (packaging hardening: required embed
assets fail the build, `verify-dist` asserts the shipped layout).

## Files

| Path                          | Role                                                                                     |
| ----------------------------- | ---------------------------------------------------------------------------------------- |
| `main.ts`                     | Electron entry: single-instance lock, window, lifecycle, dev URL override, smoke modes   |
| `preload.ts`                  | Sandboxed preload; exposes the frozen `window.__NUTRIBUDDY_DESKTOP__ = { version }`      |
| `router.ts`                   | Privileged `nutribuddy` scheme, API dispatch to `src/host/routes/*`, static file serving |
| `secrets.ts`                  | Model-credential storage: safeStorage encryption or documented plaintext-0600 fallback   |
| `smoke.ts`                    | Main-process assertions for every smoke mode (window, protocol, setup/credentials)       |
| `setup/`                      | First-run window: `index.html` + `setup.css` + `setup.js` + sandboxed `preload.ts`       |
| `placeholder.html`            | Fallback page when `ui-out/` has not been staged yet                                     |
| `tsconfig.desktop.json`       | Compiler project run over `.build-main/` (see build pipeline below)                      |
| `scripts/build-main.mjs`      | Stages entry files + `src/`, rewrites `@/` imports, runs `tsc` → `desktop/dist/`         |
| `scripts/stage-ui.mjs`        | Stages `app/` without `app/api`, runs the static export → `desktop/ui-out/`              |
| `scripts/smoke.mjs`           | Headless: window + preload bridge                                                        |
| `scripts/smoke-protocol.mjs`  | Headless: export served over protocol, API dispatch, NDJSON frames                       |
| `scripts/smoke-setup.mjs`     | Headless: setup window on first run, credential file, both storage paths, relaunch       |
| `scripts/smoke-local.mjs`     | Headless: full local turn through the protocol, ledger/turns rows, failure path          |
| `scripts/pack.mjs`            | Packaging entry: freeze app inputs, generate builder config, build win zip / linux dir   |
| `scripts/verify-dist.mjs`     | Asserts asar + asar.unpacked layout of the built artifacts (embed assets, migrations)    |
| `scripts/verify-packaged.mjs` | Runs the packaged Linux binary (window/setup/local smokes + embed assets probe)          |
| `stubs/onnxruntime-node/`     | Packaging stub: transformers requires it unconditionally; the WASM backend is used       |
| `stubs/sharp/`                | Packaging stub: image pipeline unused; avoids shipping WSL linux native binaries         |
| `electron-builder.yml`        | Human-readable reference config; **`pack.mjs` generates the config actually used**       |

## Windows binary smoke under Wine (D15 evidence)

There was no Windows host in the development environment, so the packaged PE was
also executed under Wine 11.21 (`wine cmd /c "NutriBuddy.exe ... > log"`):

- setup smoke: `encryption:"os-keychain"`, no plaintext in the credential file, setup closed then main window;
- relaunch smoke: setup skipped, `os-keychain` again;
- local smoke: 17 migrations, 707 chunks imported, 5 retrieval hits, 16 NDJSON frames, 1 meal row, 2 turn rows.

Wine is not Windows (SmartScreen, real DPAPI and GPU backends differ), so this is
supporting evidence, not a substitute for the real-machine run below.

## Verifying on Windows (D15)

The WSL environment cannot start the Windows binary. Two ways to close that gap:

1. **On a Windows machine**, from the repo root:

   ```
   powershell -ExecutionPolicy Bypass -File desktop/scripts/windows-verify.ps1
   ```

   It runs the dev smoke (window / protocol / local turn / first-run setup) and,
   if `dist-electron\win-unpacked\NutriBuddy.exe` exists, the packaged local-turn
   smoke as well. Everything is offline (scripted model adapter), exit code 0 means
   the packaged Windows build starts, replays the 17 migrations, imports the corpus
   and commits a meal.

2. **In CI**: `.github/workflows/desktop-windows.yml` runs the same smoke on
   `windows-latest` and uploads the zip artifact.

Manual checks that remain human-only: SmartScreen on the unsigned exe, the
`os-keychain` (DPAPI) credential backend, and one real-model turn.

## Build pipeline

Electron 45 embeds Node 22 and does **not** run TypeScript entry points without a
loader. We deliberately avoid `ts-node` (extra dependency, fights Electron's
module resolution) and avoid adding a bundler: `tsc` emits CommonJS.

A plain `tsc -p` cannot compile `router.ts` because it imports `@/host/routes/*`,
whose modules import `@/harness/*` / `@/lib/*`. TypeScript resolves the `@/*`
alias from `paths` for checking, but **does not rewrite emitted `require("@/…")`**
specifiers, and Node has no notion of the Next alias. So `build-main.mjs`:

1. copies `main.ts`, `preload.ts`, `router.ts`, `smoke.ts`, `secrets.ts`,
   `setup/preload.ts` plus the whole `src/` tree into `desktop/.build-main/`
   (inside the repo, so Node finds `node_modules` by walking up — no symlinks,
   which need Developer Mode on Windows);
2. rewrites every `from "@/x"`, `import("@/x")`, `require("@/x")` to a relative
   path (`./src/x`), preserving the output layout;
3. runs `tsc -p desktop/tsconfig.desktop.json` over that tree into
   `desktop/dist/` (`main.js`, `router.js`, `preload.js`, `smoke.js`,
   `secrets.js`, `setup/preload.js`, `src/…`) and copies the setup window's
   HTML/CSS/JS next to `dist/setup/preload.js`.

`desktop/.build-main/` is generated and gitignored.

## Commands

```bash
npm run desktop:build   # stage entry files + src/, rewrite aliases, tsc → desktop/dist/
npm run desktop:stage   # static export of the UI (without app/api) → desktop/ui-out/
npm run desktop:dev     # build, then electron --no-sandbox desktop/dist/main.js
npm run desktop:smoke        # build + stage + window/protocol/local/setup smokes, exit 0
npm run desktop:dist         # Windows zip → dist-electron/NutriBuddy-<version>-win-x64.zip
npm run desktop:dist:linux   # Linux dir → dist-electron/linux-unpacked (packaged runtime check)
npm run desktop:dist:verify  # assert asar/unpacked layout + run the packaged Linux smokes
```

`desktop:dev` needs a display. On WSL2 with WSLg:

```bash
DISPLAY=:0 npm run desktop:dev
```

The window loads `nutribuddy://app/index.html` when `desktop/ui-out/` exists, and
falls back to `desktop/placeholder.html` with a warning when it does not. Set
`ELECTRON_RENDERER_URL` (e.g. `http://localhost:3000/chat`) to point the window
at a `next dev` renderer instead.

## Custom protocol

The scheme is registered as privileged **before** `app.whenReady()`:

```ts
{ scheme: "nutribuddy", privileges: { standard: true, secure: true,
  supportFetchAPI: true, corsEnabled: true, stream: true } }
```

`supportFetchAPI` makes `fetch("nutribuddy://app/…")` possible; `stream` is what
keeps NDJSON responses streaming instead of being buffered (verified: see smoke
evidence below). `standard` gives the page a real origin, so the exported UI's
absolute `/_next/…` references resolve to `nutribuddy://app/_next/…`.

`protocol.handle` dispatches:

| Request                          | Handler                                                                      |
| -------------------------------- | ---------------------------------------------------------------------------- |
| `POST /api/chat`                 | `src/host/routes/chat.ts` → `chat(request, localPorts, { keepAlive: noop })` |
| `GET /api/today`                 | `today(request, localPorts)`                                                 |
| `GET`/`PUT /api/profile`         | `getProfile` / `updateProfile`                                               |
| `POST /api/custom-meal`          | `customMeal(request, localPorts)`                                            |
| `GET /api/turns/:id/events`      | `turnEvents(request, localPorts, { params: { id } })`                        |
| `POST /api/desktop/stream-probe` | diagnostic NDJSON endpoint, only when `NUTRIBUDDY_DESKTOP_STREAM_PROBE=1`    |
| `/api/account`                   | `501 desktop_route_not_implemented` (desktop account deletion is not wired)  |
| anything else under `/api/*`     | `404`                                                                        |
| non-API paths                    | files under `desktop/ui-out/`                                                |

> **Ports:** routes are host-neutral and take `HostPorts` (D10a). The desktop
> composition root builds the local implementation (D10b/D10c) and injects it with
> `setHostPorts()`; no route edits were needed to switch hosts. The cloud
> implementation is never imported by the desktop build.

Static resolution maps directory-style exports (`trailingSlash: true`):
`/` → `index.html`, `/chat/` → `chat/index.html`, `/chat` → `chat/index.html`,
`/_next/…` → exact file. App Router navigations request `chat/index.txt?_rsc=…`;
those `.txt` payloads are served with the **exact** content type
`text/x-component` (Next compares it for exact equality in export mode, and a
charset suffix silently downgrades navigation to a full page load). Path
traversal is rejected before touching the filesystem, and the exported tree
contains no `api/` path — `stage-ui.mjs` asserts both.

`ui-out/` is located, in order: `NUTRIBUDDY_UI_DIR`, `<app path>/desktop/ui-out`
(packaged asar), `<__dirname>/../ui-out` (dev), and
`<resources>/app.asar.unpacked/desktop/ui-out` (D11 asarUnpack).

## First run and model credentials (D9)

The desktop gate is: **a stored model key or the setup window**. On launch,
`main.ts` calls `loadModelKey()`; without a usable credential the only window is
`setup/` (580×700), and saving a key replaces it with the main window. Later
launches go straight to the main window.

```
setup renderer ──(preload: getConfig/saveConfig)──► ipcMain handlers
                                                        │
                                              desktop/secrets.ts
                                                        │
                        <userData>/model-credentials.json (0600)
```

- **IPC contract** — `getConfig()` returns `{ provider, hasApiKey, storage: {
encryption, warning? } }`; `saveConfig({ provider, apiKey })` returns
  `{ ok, provider, storage }`. The key crosses into the main process exactly
  once per save; the form input is cleared on submit and the window closes.
- **Providers** — `deepseek` and `commandcode` (ids match
  `src/harness/modelAdapter.ts`).
- **Storage classes** (`desktop/secrets.ts`):
  - `os-keychain` — `safeStorage.isAsyncEncryptionAvailable()` and a real OS
    backend (Windows DPAPI, macOS Keychain, Linux libsecret/kwallet): the file
    holds ciphertext only.
  - `weak-ciphertext` (warning `encrypted-storage-weak`) — Electron reports
    available but Linux selected the `basic_text` backend, i.e. Chromium's
    hardcoded store rather than an OS secret service. Still ciphertext at rest,
    but it is not a keychain and the UI says so.
  - `plaintext-0600` (warning `encrypted-storage-unavailable`) — no usable
    safeStorage backend at all; the file is written 0600 and the warning is
    surfaced. This is the only path where the key is recoverable from the file.
- **Never leaked** — no key in logs, error messages, IPC responses, markers or
  the main-window renderer. Errors are replaced with fixed sentences because an
  underlying native error can embed the plaintext.
- **Linux note** — Electron 45's _deprecated sync_ `isEncryptionAvailable()`
  returns `false` on WSL, but the _async_ API (`isAsyncEncryptionAvailable()`)
  returns `true` with backend `basic_text` (measured). This module uses the
  async API and classifies `basic_text` as weak-ciphertext instead of either
  silently trusting it or degrading to plaintext.

`userData` is `app.getPath("userData")`; `NUTRIBUDDY_DESKTOP_USER_DATA_DIR`
overrides it (used by the smokes to isolate credentials).

## Local host composition root (D10c)

`main.ts` is the desktop composition root:

```
app ready
  └─ D9 gate: no stored key → setup window (main window never opens)
  └─ startLocalHost()
       ├─ openLocalDatabase({ dataDir: <userData>/db })   // 17 migrations on first run
       ├─ loadConfiguredCatalog()
       └─ createLocalPorts({ db, catalog, createModelAdapter })
              createModelAdapter = () => new DeepSeekAdapter({ provider, apiKey })
                                                // provider → baseUrl/model ids via PROVIDER_PROFILES
  └─ setHostPorts(ports) → open main window (splash visible while the DB opens)
```

- **Splash** — a small data-URL window with an indeterminate progress bar is
  shown while the database opens, so the first run is not a blank screen. The
  main process also logs `database open in <n> ms (N migrations applied)`.
- **Failure** — an unreadable/occupied data directory produces an actionable
  sentence (e.g. `无法打开本地数据库：… 请确认数据目录可写且未被另一个实例占用…`),
  a native error dialog in normal launches, and a non-zero exit code. Smoke modes
  print `NUTRIBUDDY_LOCAL_DB_FAIL {message, dataDir}` instead of the dialog.
- **Shutdown** — `before-quit` awaits `PGlite.close()` once.
- **No network and no cloud** — the local smoke asserts `process.env` contains
  zero `*SUPABASE*` variables; the model key comes from `desktop/secrets`. D10d
  wires the local WASM embedder, whose model/ORT files and 707 precomputed chunk
  vectors ship as `desktop/embed-assets` (see Packaging).
- **Migrations source** — `defaultMigrationsDir()` finds `<repo>/supabase/migrations`
  (or `NUTRIBUDDY_MIGRATIONS_DIR`). A packaged build must ship that directory
  (D11); the compiled build rewrites `import.meta` path anchors to `__dirname`
  so the upward walk works from inside `app.asar`.

## Packaging (D11/D14)

```bash
npm run desktop:build        # refresh desktop/dist
npm run desktop:stage        # refresh desktop/ui-out (if UI changed)
npm run desktop:dist         # → dist-electron/NutriBuddy-<version>-win-x64.zip
npm run desktop:dist:linux   # → dist-electron/linux-unpacked (packaged runtime check)
npm run desktop:dist:verify  # layout assertions + packaged Linux smokes
```

**Authoritative config:** the builder config actually used is generated by
`desktop/scripts/pack.mjs` (`dist-electron/.pack/builder.json`). The checked-in
`desktop/electron-builder.yml` is a human-readable reference of the same settings;
it is not read by `npm run desktop:dist`. Keeping one generated config avoids the
alternative failure mode where a snapshot build and a direct build drift apart.

**Why a snapshot:** `desktop/dist`, `desktop/ui-out` and `desktop/embed-assets`
are regenerated by the build/stage scripts (which start with `rm -rf`). Packaging
reads them for about a minute, so a concurrent rebuild can leave an app.asar
missing `desktop/dist` or a half-copied asset tree. `pack.mjs` copies the mutable
inputs to `dist-electron/.pack/` with retry/validation, then runs electron-builder
with the real repository as `projectDir` (production dependency resolution must
still see the real `node_modules`; a symlink there loses transitive deps).

Layout shared by the Windows zip and the Linux dir:

| Path                                                                                        | Contents                                                                                                    |
| ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `resources/app.asar`                                                                        | compiled main/router/smoke/secrets/setup, exported UI (`desktop/ui-out`), package.json                      |
| `resources/app.asar.unpacked/desktop/embed-assets/**`                                       | `manifest.json`, **`chunks.json`** (707 vectors), **`registry.json`**, gte-small q8 model, ORT `mjs`+`wasm` |
| `resources/app.asar.unpacked/supabase/migrations/**`                                        | all 17 SQL migrations replayed by the local PGlite DB                                                       |
| `resources/app.asar.unpacked/node_modules/@electric-sql/pglite/dist/*`                      | `pglite.wasm`, `initdb.wasm`, `pglite.data`                                                                 |
| `resources/app.asar.unpacked/node_modules/@electric-sql/pglite-pgvector/dist/vector.tar.gz` | pgvector extension                                                                                          |

- **Required assets fail the build.** `pack.mjs` refuses to produce a package
  when `manifest.json`, `chunks.json`, `registry.json`, the model/ORT files or the
  17 migrations are missing, or when `manifest.chunkCount !== chunks.length`.
  Without `chunks.json` the app would start but retrieval would silently report
  `unavailable`, which is exactly the failure this check prevents.
- **Native module stubs.** `@huggingface/transformers` unconditionally does
  `require("onnxruntime-node")` and `require("sharp")`. Shipping them would add
  548 MB of platform-specific binaries (and WSL linux `.node` files inside a
  Windows package), so both are replaced by tiny stubs
  (`desktop/stubs/{onnxruntime-node,sharp}`). The node ONNX backend is never
  selected: the local embedder points `Symbol.for("onnxruntime")` at
  `onnxruntime-web` before importing transformers.
- **No wine needed** for the Windows zip: `signAndEditExecutable: false` skips
  native resource editing/signing (self-use, unsigned build). Custom icons,
  version resources and signing need a Windows runner.
- **Sizes (measured 2026-11-07):** zip **193.2 MiB**; `win-unpacked` 493 MiB
  (`NutriBuddy.exe` ≈ 238 MiB Electron runtime, `app.asar` 35.4 MiB,
  `app.asar.unpacked` 99.9 MiB). The zip is dominated by the Electron runtime;
  the app payload is only what the local host needs (next/react and cloud-only
  production deps are excluded).

`verify-dist.mjs` asserts the shipped layout for both `win-unpacked` and
`linux-unpacked` (and the zip listing): UI + main in the asar; embed assets
including `chunks.json`/`registry.json` and the model/ORT files under
`.asar.unpacked`; 17 migrations; `onnxruntime-node` only as a 3-file stub with
zero `.node` binaries anywhere; manifest/chunks counts agree.
`verify-packaged.mjs` then runs `dist-electron/linux-unpacked/nutribuddy` with
`--no-sandbox` and checks the packaged runtime end to end.

## Security posture

- `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`
- Main window preload exposes exactly one frozen object:
  `window.__NUTRIBUDDY_DESKTOP__ = { version }`; it has no IPC channels
- The setup window has its own preload, exposing exactly `getConfig()` and
  `saveConfig({ provider, apiKey })`; both IPC handlers reject any sender other
  than the setup window's `webContents`
- The API key never enters the main window, never enters `getConfig()`, and is
  never logged (the only log line is `{ provider, encryption, warning }`)
- No listening port: the renderer talks to the main process over the custom
  protocol only (ADR 0008 §2 chose this over a localhost server)
- Single-instance lock: a second launch focuses the existing window (a second
  copy would open a second local database directory)

## Smoke tests

`desktop:smoke` runs the real Electron binary, hidden, once per smoke mode. The
main process prints a machine-readable marker and calls `app.exit(0)`; the
scripts require both that marker **and** exit code 0.

- `smoke.mjs` → one window, preload bridge present/frozen/version matches
  `package.json`, page origin is `nutribuddy://app/`.
- `smoke-protocol.mjs` → exported UI served over the protocol, a static chunk and
  an RSC payload fetched, the local host routes reached (`/api/chat` with an
  invalid body → 400 before any model call; `/api/today` → 200 from the local
  ledger), a traversal attempt refused (404), client-side navigation to `/chat/`
  mounted the chat shell, and the NDJSON probe's chunks arrived one at a time.
- `smoke-local.mjs` → **success**: fresh userData, real PGlite (17 migrations in
  ~3.1 s on WSL), real local ports, scripted offline model. The renderer drives
  `utterance → write_proposal → proposal_confirm → /api/today` over
  `nutribuddy://app/api/chat`, reading NDJSON frame by frame (16 frames, arrival
  spread ~650 ms because the scripted model takes 300 ms per call). Asserts
  `meal_logs` 1 row (200 g / 330 kcal / 62 g protein), `turns` 2 rows, proposal
  `committed`, `/api/today` kcal 330 / mealCount 1, and zero Supabase env vars.
  **failure**: `<userData>/db` pre-created as a file → non-zero exit plus a
  readable `NUTRIBUDDY_LOCAL_DB_FAIL` message.
- `smoke-setup.mjs` → **two** isolated profiles, each with two launches:
  - host profile: setup window appears (`getConfig` has no `apiKey`), the real
    form is filled and submitted, the credential file is mode `600` and contains
    no plaintext key, the main window replaces setup, and the second launch skips
    setup;
  - forced-plaintext profile (`NUTRIBUDDY_DESKTOP_SMOKE_FORCE_PLAINTEXT=1`
    injects an unavailable safeStorage — smoke mode only) proves the documented
    fallback: `plaintext-0600`, warning `encrypted-storage-unavailable`, mode
    `600`, key present by contract, relaunch still skips setup.
    Both runs assert the fake key never appears in the launcher output.

Measured on WSL2/WSLg (`DISPLAY=:0`): probe chunk arrival times
`[20, 255, 506, 757] ms` for four frames 250 ms apart — a buffered implementation
would deliver them together. The setup smoke measured
`host-storage=weak-ciphertext (plaintext=false, mode=600)` and
`forced-plaintext=plaintext-0600 (plaintext=true, mode=600)`, with both
relaunches skipping setup. The scripts pass `--no-sandbox` (required in
WSL/container) and auto-select `DISPLAY=:0` when WSLg's X0 socket exists.

`desktop:dev` on WSLg additionally needs software compositing; `main.ts` appends
`--disable-gpu-compositing` when `os.release()` contains `microsoft`. Without it
Chromium's GPU process fails and showing the window kills the process. Windows
builds keep hardware compositing.

## Windows / asar manual checks (D11/D12)

This ticket was verified on Linux/WSL2. Before trusting the Windows package,
confirm by hand:

1. `npm run desktop:dist` on Windows (or use the zip built on Linux), extract the
   zip, launch `NutriBuddy.exe`: setup window first, then the exported UI from
   inside `app.asar` (unsigned build → SmartScreen prompt is expected).
2. `npm run desktop:smoke` on Windows (no `DISPLAY` needed; the script tolerates
   a missing X socket).
3. First run on Windows: delete `%APPDATA%/NutriBuddy/` (or at least
   `model-credentials.json` and `db/`), launch `NutriBuddy.exe` → setup window;
   save a key → `safeStorage` should report `os-keychain` (DPAPI) and the file
   must contain no plaintext key; the splash must be visible during the first
   PGlite migration.
4. `resources/app.asar.unpacked` must contain `desktop/embed-assets` (incl.
   `chunks.json` and `registry.json`), `supabase/migrations` (17 files), PGlite
   wasm/data and the pgvector tarball; the packaged launch must open the DB
   without `NUTRIBUDDY_MIGRATIONS_DIR`.
5. Chat streaming is now end-to-end local (D10c) but still uses the scripted
   adapter in smokes; a real key live run is a manual check (`desktop:dev`).

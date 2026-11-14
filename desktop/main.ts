// Electron main process entry for the local-first desktop surface (ADR 0008,
// RFC 0019). Compiles to CommonJS via desktop/scripts/build-main.mjs — see
// desktop/README.md for why the main process is compiled rather than run through
// ts-node, and why the host-route graph is staged before compiling.
//
// Startup order (normal launch):
//   1. D9 gate — no stored model key → setup window, nothing else.
//   2. D10c composition root — open the local PGlite database (20 migrations on
//      first run), build the local HostPorts with a DeepSeek adapter closing over
//      the stored provider/key, inject them into the protocol router.
//   3. Show the main window. A splash window is visible while the database opens
//      so the wait is never an unexplained blank screen.
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  safeStorage,
  shell,
} from "electron";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { loadConfiguredCatalog } from "@/catalog";
import { DeepSeekAdapter } from "@/harness/modelAdapter";
import { closeAfterBackground } from "@/host/background";
import type { ModelAdapter } from "@/harness/types";
import type { HostPorts } from "@/host/ports";
import { openLocalDatabase, type LocalDatabase } from "@/local/db";
import { createLocalEmbedder } from "@/local/embedder";
import {
  corpusAssetsPresent,
  describeImportFailure,
  importCorpusIfNeeded,
} from "@/local/corpusImport";
import { createLocalPorts } from "@/local/ports";
import { loadLocalPinnedEvidence } from "@/local/stores/evidence";

import {
  APP_ORIGIN,
  registerNutribuddyProtocol,
  registerNutribuddyScheme,
  resolveUiDir,
  getHostPorts,
  setHostPorts,
} from "./router";
import {
  describeSecretSummary,
  describeStoredConfig,
  isSetupProvider,
  loadModelKey,
  resolveSecretFilePath,
  saveModelKey,
  type LoadedSecret,
  type SafeStorageAdapter,
  type SecretStoreDeps,
} from "./secrets";
import {
  createScriptedModelFactory,
  runLocalSmoke,
  runProtocolSmoke,
  runSetupRelaunchSmoke,
  runSetupSmoke,
  runWindowSmoke,
} from "./smoke";

/** Set by desktop/scripts/smoke.mjs: create the window headlessly, assert, exit. */
const SMOKE_MODE = process.env.NUTRIBUDDY_DESKTOP_SMOKE === "1";
/** Set by desktop/scripts/smoke-protocol.mjs: exercise the custom protocol. */
const PROTOCOL_SMOKE_MODE =
  process.env.NUTRIBUDDY_DESKTOP_SMOKE_PROTOCOL === "1";
/** Set by desktop/scripts/smoke-setup.mjs: first-run gate, save a fake key, assert. */
const SETUP_SMOKE_MODE = process.env.NUTRIBUDDY_DESKTOP_SMOKE_SETUP === "1";
/** Set by desktop/scripts/smoke-setup.mjs: second launch must skip setup. */
const SETUP_RELAUNCH_SMOKE_MODE =
  process.env.NUTRIBUDDY_DESKTOP_SMOKE_SETUP_RELAUNCH === "1";
/** Set by desktop/scripts/smoke-local.mjs: full local turn, scripted model. */
const LOCAL_SMOKE_MODE = process.env.NUTRIBUDDY_DESKTOP_SMOKE_LOCAL === "1";
const SMOKE =
  SMOKE_MODE ||
  PROTOCOL_SMOKE_MODE ||
  SETUP_SMOKE_MODE ||
  SETUP_RELAUNCH_SMOKE_MODE ||
  LOCAL_SMOKE_MODE;

// Smoke tests isolate their credentials/database by moving userData; this must
// happen before app ready and before requestSingleInstanceLock() makes its lock.
const USER_DATA_DIR = process.env.NUTRIBUDDY_DESKTOP_USER_DATA_DIR;
if (USER_DATA_DIR) {
  app.setPath("userData", path.resolve(USER_DATA_DIR));
}

// WSLg exposes an X display but Chromium cannot launch its GPU process there:
// showing a window dies with "GPU process isn't usable. Goodbye." Software
// compositing keeps the dev window alive. Scoped to WSL so the Windows target
// (and macOS) keep hardware compositing.
if (/microsoft/i.test(os.release())) {
  app.commandLine.appendSwitch("disable-gpu-compositing");
}

// Must happen before app ready, and before the first BrowserWindow is created.
registerNutribuddyScheme();

/** Optional dev override: load an arbitrary renderer URL instead of the exported UI. */
const RENDERER_URL = process.env.ELECTRON_RENDERER_URL;

const SPLASH_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8" /><title>NutriBuddy</title>
<style>
  :root{color-scheme:light}*{box-sizing:border-box}
  body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f7f5f0;color:#1f2937;font-family:ui-serif,Georgia,"Times New Roman",serif}
  main{width:min(460px,90vw);background:#fffdf8;border:1px solid #e5e0d5;border-radius:14px;padding:34px 36px}
  .kicker{margin:0 0 10px;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;letter-spacing:.12em;text-transform:uppercase;color:#2563eb}
  h1{margin:0 0 10px;font-size:23px;letter-spacing:-.01em}
  p{margin:0;font-size:14px;line-height:1.65;color:#6b7280}
  .bar{margin-top:22px;height:3px;border-radius:2px;background:#eee7da;overflow:hidden}
  .bar::after{content:"";display:block;width:40%;height:100%;background:#2563eb;animation:slide 1.4s ease-in-out infinite}
  @keyframes slide{0%{transform:translateX(-110%)}100%{transform:translateX(360%)}}
</style></head>
<body><main>
  <p class="kicker">NutriBuddy Desktop</p>
  <h1>正在准备本地数据</h1>
  <p id="status">首次启动会重放 17 个数据库迁移，通常需要几秒钟。</p>
  <div class="bar" aria-hidden="true"></div>
</main></body></html>`;

let mainWindow: BrowserWindow | null = null;
let setupWindow: BrowserWindow | null = null;
let splashWindow: BrowserWindow | null = null;
let uiDirectory: string | undefined;
let secretDeps: SecretStoreDeps | null = null;
let localDatabase: LocalDatabase | null = null;
let hostStarted = false;
/** True while the surface is being built, so closing setup does not quit the app. */
let surfaceStarting = false;
let quitting = false;

/**
 * Smoke-only capture of what the setup form submitted, so the smoke can compare
 * it against the on-disk file without putting the key in argv/env or in the
 * marker. Lives in main-process memory and is never logged.
 */
let lastSavedKeyForSmoke: string | null = null;

/**
 * The version the renderer sees. `app.getVersion()` returns Electron's own
 * version when the entry point is a bare file (dev: `electron desktop/dist/main.js`),
 * so prefer the packaged/repository package.json and fall back to the app API.
 */
function resolveAppVersion(): string {
  try {
    const packageJson = path.join(__dirname, "..", "..", "package.json");
    const parsed = JSON.parse(readFileSync(packageJson, "utf8")) as {
      version?: unknown;
    };
    if (typeof parsed.version === "string" && parsed.version.length > 0) {
      return parsed.version;
    }
  } catch {
    // Packaged layouts may not ship a readable root package.json; fall through.
  }
  return app.getVersion();
}

function localDataDir(): string {
  return path.join(app.getPath("userData"), "db");
}

function readableError(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null) {
    // PGlite rejects with its own ErrnoError class, whose String() is
    // "[object Object]" even though it carries a useful message/code.
    const candidate = error as {
      message?: unknown;
      code?: unknown;
      name?: unknown;
      errno?: unknown;
    };
    if (typeof candidate.message === "string" && candidate.message.length > 0) {
      return typeof candidate.code === "string"
        ? `${candidate.message} (${candidate.code})`
        : candidate.message;
    }
    const parts: string[] = [];
    if (typeof candidate.name === "string" && candidate.name.length > 0) {
      parts.push(candidate.name);
    }
    if (typeof candidate.code === "string" && candidate.code.length > 0) {
      parts.push(candidate.code);
    } else if (typeof candidate.errno === "number") {
      parts.push(`errno ${String(candidate.errno)}`);
    }
    if (parts.length > 0) return parts.join(" ");
    try {
      const json = JSON.stringify(error);
      if (json && json !== "{}") return json;
    } catch {
      // Fall through to String().
    }
  }
  return String(error);
}

/** Actionable startup-failure sentence: what failed, where, and what to try. */
function describeDatabaseFailure(error: unknown): string {
  return (
    `无法打开本地数据库：${readableError(error)}。` +
    "请确认数据目录可写且未被另一个 NutriBuddy 实例占用；必要时备份后删除该数据目录再启动。"
  );
}

/**
 * Fail with something a person can act on, and a non-zero exit code.
 * In smoke modes the marker lets the launcher assert the failure path; in a real
 * launch a native dialog is the only thing visible if the window system exists.
 */
function startupFailure(error: unknown): never {
  const message = describeDatabaseFailure(error);
  console.error(`[desktop] local host failed to start: ${message}`);
  if (SMOKE) {
    console.error(
      `NUTRIBUDDY_LOCAL_DB_FAIL ${JSON.stringify({ message, dataDir: localDataDir() })}`,
    );
    // app.exit() is not enough: throwing after it leaves an unhandled rejection
    // in the log, which reads like a crash instead of a handled startup failure.
    process.exit(1);
  } else {
    dialog.showErrorBox(
      "NutriBuddy — 无法启动本地数据库",
      `${message}\n\n数据目录：${localDataDir()}`,
    );
    process.exit(1);
  }
}

function baseWebPreferences(preload: string): Electron.WebPreferences {
  return {
    preload,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
  };
}

function createMainWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: "NutriBuddy",
    backgroundColor: "#f7f5f0",
    // In smoke mode the window is never mapped; loading still completes.
    show: !SMOKE,
    webPreferences: {
      ...baseWebPreferences(path.join(__dirname, "preload.js")),
      // The preload script reads the app version from argv so the renderer never
      // needs an IPC round trip (and never gets Node access).
      additionalArguments: [`--nutribuddy-app-version=${resolveAppVersion()}`],
    },
  });

  // Keep the surface self-contained: external links open in the system browser,
  // in-window navigation away from our own content is refused.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://") || url.startsWith("http://")) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  if (RENDERER_URL) {
    void win.loadURL(RENDERER_URL);
  } else if (uiDirectory) {
    // The exported Next UI, served through the app scheme (RFC 0019 D3).
    void win.loadURL(`${APP_ORIGIN}/index.html`);
  } else {
    console.warn(
      "[desktop] desktop/ui-out is missing; loading the placeholder page. Run `npm run desktop:stage` to build the exported UI.",
    );
    void win.loadFile(path.join(__dirname, "..", "placeholder.html"));
  }

  win.on("closed", () => {
    if (mainWindow === win) mainWindow = null;
  });

  return win;
}

function createSetupWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 580,
    height: 700,
    resizable: false,
    maximizable: false,
    fullscreenable: false,
    title: "NutriBuddy — 首次运行",
    backgroundColor: "#f7f5f0",
    show: !SMOKE,
    webPreferences: baseWebPreferences(
      path.join(__dirname, "setup", "preload.js"),
    ),
  });
  win.removeMenu();
  // The setup window is local-only: no popups, no navigation to remote content.
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith("file://")) event.preventDefault();
  });
  void win.loadFile(path.join(__dirname, "setup", "index.html"));
  win.on("closed", () => {
    if (setupWindow === win) setupWindow = null;
  });
  return win;
}

function createSplashWindow(): BrowserWindow {
  const win = new BrowserWindow({
    width: 480,
    height: 320,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    title: "NutriBuddy",
    backgroundColor: "#f7f5f0",
    show: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.removeMenu();
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event) => event.preventDefault());
  void win.loadURL(
    `data:text/html;charset=utf-8,${encodeURIComponent(SPLASH_HTML)}`,
  );
  win.on("closed", () => {
    if (splashWindow === win) splashWindow = null;
  });
  return win;
}

function updateSplash(status: string): void {
  const splash = splashWindow;
  if (!splash || splash.isDestroyed()) return;
  void splash.webContents
    .executeJavaScript(
      `(() => { const el = document.getElementById("status"); if (el) el.textContent = ${JSON.stringify(status)}; })()`,
    )
    .catch(() => {
      // The window can disappear while the database is opening; not an error.
    });
}

function openMainWindow(): BrowserWindow {
  mainWindow = createMainWindow();
  if (!SMOKE) {
    mainWindow.once("ready-to-show", () => mainWindow?.show());
  }
  return mainWindow;
}

/**
 * Locate the release artifact produced by `scripts/embed-corpus.mts`.
 *
 * Checked in this order so the dev layout (electron desktop/dist/main.js), a
 * directory launch, and a packaged build all resolve without hard-coding a
 * platform path — same pattern as `resolveUiDir` in router.ts:
 *   1. NUTRIBUDDY_EMBED_ASSETS — explicit override for tests/debugging
 *   2. <app path>/desktop/embed-assets — dev directory launch and asar
 *   3. <__dirname>/../embed-assets     — dev: desktop/dist → desktop/embed-assets
 *   4. <resources>/embed-assets        — packaged extraResources
 *   5. <resources>/app.asar.unpacked/embed-assets — packaged asarUnpack
 *
 * Returns undefined (not an error) when the build has no assets: retrieval then
 * keeps its labelled `unavailable` degradation.
 */
function resolveEmbedAssetsDir(): string | undefined {
  const candidates = [
    process.env.NUTRIBUDDY_EMBED_ASSETS,
    path.join(app.getAppPath(), "desktop", "embed-assets"),
    path.join(__dirname, "..", "embed-assets"),
    path.join(process.resourcesPath, "embed-assets"),
    path.join(process.resourcesPath, "app.asar.unpacked", "embed-assets"),
  ];
  for (const candidate of candidates) {
    if (candidate && corpusAssetsPresent(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Report a corpus/retrieval problem to a human (D13 review).
 *
 * Windows GUI builds have no console to read, so a missing or broken
 * `embed-assets` and a failed import must surface as a dialog rather than a
 * `console.error` nobody sees. The app still starts: retrieval degrades to its
 * labelled `unavailable` state and the rest of the product works.
 */
function reportCorpusProblem(title: string, message: string): void {
  console.error(`[desktop] ${title}: ${message}`);
  if (SMOKE) return;
  // Non-blocking: startup proceeds while the dialog is up, and a user who closes
  // the window still gets the app.
  void dialog
    .showMessageBox({
      type: "warning",
      title: `NutriBuddy — ${title}`,
      message,
      buttons: ["继续运行"],
      defaultId: 0,
    })
    .catch(() => undefined);
}

/**
 * Smoke-only proof that retrieval is wired to the imported corpus (D10d).
 *
 * Runs one real retrieval with the WASM query embedder and prints a marker line
 * the report/smoke log can quote: pinned evidenceSet size, hit count, the first
 * section ids, and whether the result degraded. Normal launches pay none of this
 * cost (the model would load on the first real turn anyway).
 */
async function logRetrievalProof(ports: HostPorts): Promise<void> {
  try {
    const session = await ports.resolveSession(
      new Request("http://localhost/api/chat"),
    );
    if (!session) {
      console.error("[desktop] retrieval proof: no local session");
      return;
    }
    const scoped = ports.createScoped(session);
    const pinned = await ports.loadPinnedEvidence();
    const sourceVersion = pinned?.evidence.evidenceSet.sourceVersion ?? "";
    const retrievalStarted = Date.now();
    const retrieval = await scoped.retrieveForTurn("vitamin D", sourceVersion);
    console.log(
      `NUTRIBUDDY_RETRIEVAL_PROOF ${JSON.stringify({
        pinnedSections: pinned?.evidence.sections ?? 0,
        evidenceSet: pinned?.evidence.evidenceSet.sectionIds.length ?? 0,
        sourceVersion,
        hits: retrieval.provenance.hits.length,
        // The WASM query vector is what makes this "vector" (and not only
        // "lexical"); it is the proof that the embedder injection worked.
        firstVia: retrieval.provenance.hits[0]?.via ?? null,
        vias: retrieval.provenance.hits.map((hit) => hit.via),
        sectionIds: retrieval.sectionIds.slice(0, 3),
        degraded: retrieval.provenance.degraded ?? null,
        retrievalMs: Date.now() - retrievalStarted,
      })}`,
    );
  } catch (error) {
    console.error("[desktop] retrieval proof failed", error);
  }
}

/**
 * Build the local host: PGlite (migrations on first run), catalog, and the
 * local `HostPorts`. The adapter factory closes over the credential D9 stored;
 * `DeepSeekAdapter` resolves base URL/models from PROVIDER_PROFILES, so the
 * provider choice is data, not a branch here.
 */
async function startLocalHost(
  adapterFactory?: () => ModelAdapter,
): Promise<HostPorts> {
  const started = Date.now();
  console.log(`[desktop] opening local database at ${localDataDir()}`);
  const local = await openLocalDatabase({ dataDir: localDataDir() });
  localDatabase = local;
  console.log(
    `[desktop] database open in ${Date.now() - started} ms (${local.appliedVersions.length} migration(s) applied this launch)`,
  );

  // ── first-run corpus import + WASM query embedder (D10d) ──────────────
  //
  // `desktop/embed-assets` (D8) carries chunk rows with precomputed q8 vectors.
  // Importing it is what turns retrieval from `unavailable` into real hits; the
  // embedder is created lazily (the model loads on the first query, not here).
  const assetsDir = resolveEmbedAssetsDir();
  let embed: ReturnType<typeof createLocalEmbedder> | undefined;
  if (assetsDir) {
    updateSplash("正在导入本地语料（首次启动约两秒）…");
    try {
      const imported = await importCorpusIfNeeded({
        db: local.db,
        assetsDir,
        log: (message) => console.log(`[desktop] corpus: ${message}`),
      });
      console.log(
        `[desktop] corpus ${imported.reason} in ${imported.durationMs} ms ` +
          `(${imported.chunks} chunks, ${imported.sections} sections) from ${assetsDir}`,
      );
      embed = createLocalEmbedder({ assetsDir });

      // EvidenceSet visibility at startup: the pinned set is what a turn may
      // cite without retrieval, and seeing it non-zero is how a human confirms
      // the import produced a registry rather than just rows.
      try {
        const pinned = await loadLocalPinnedEvidence(local.db);
        console.log(
          `[desktop] pinned evidence: ${pinned.evidence.sections} sections ` +
            `(${pinned.evidence.evidenceSet.sourceVersion})`,
        );
      } catch (error) {
        console.error("[desktop] pinned evidence unavailable", error);
      }
    } catch (error) {
      // Retrieval degrades to `unavailable`; the rest of the desktop still works.
      reportCorpusProblem("本地检索资料导入失败", describeImportFailure(error));
    }
  } else {
    reportCorpusProblem(
      "本地检索资料缺失",
      "没有找到 embed-assets，检索将保持不可用（回答不带引用）；其余功能不受影响。" +
        "请重新安装，或在发布机上运行 scripts/embed-corpus.mts 后重新打包。",
    );
  }
  updateSplash("正在准备本地模型…");

  const catalog = loadConfiguredCatalog();
  const ports = createLocalPorts({
    db: local.db,
    catalog,
    ...(embed ? { embed } : {}),
    ...(adapterFactory ? { createModelAdapter: adapterFactory } : {}),
  });
  setHostPorts(ports);
  hostStarted = true;
  console.log(
    `[desktop] local host ready in ${Date.now() - started} ms (catalog ${catalog.snapshot.version})`,
  );
  return ports;
}

/** Open the database, then the main window, with a splash in between. */
async function startMainSurface(secret: LoadedSecret | null): Promise<void> {
  surfaceStarting = true;
  const splash = SMOKE ? null : createSplashWindow();
  splashWindow = splash;
  updateSplash("正在打开本地数据库（首次启动需要几秒）…");
  try {
    await startLocalHost(
      secret
        ? () =>
            new DeepSeekAdapter({
              // PROVIDER_PROFILES owns baseUrl/model ids per provider.
              provider: secret.provider,
              apiKey: secret.apiKey,
            })
        : undefined,
    );
    updateSplash("正在打开界面…");
    openMainWindow();
    if (splash && !splash.isDestroyed()) splash.close();
    splashWindow = null;
  } catch (error) {
    if (splash && !splash.isDestroyed()) splash.close();
    splashWindow = null;
    surfaceStarting = false;
    startupFailure(error);
  } finally {
    surfaceStarting = false;
  }
}

/** Replace setup with the main surface. Setup closes only once a window exists. */
function completeSetup(secret: LoadedSecret): Promise<void> {
  const setup = setupWindow;
  setupWindow = null;
  surfaceStarting = true;
  const started = startMainSurface(secret);
  if (setup && !setup.isDestroyed()) setup.close();
  return started;
}

/** IPC contract exposed to the setup renderer (desktop/setup/preload.ts). */
function registerSetupIpc(): void {
  const assertSetupSender = (sender: Electron.WebContents): void => {
    if (
      !setupWindow ||
      setupWindow.isDestroyed() ||
      sender !== setupWindow.webContents
    ) {
      throw new Error("setup IPC is only available to the setup window");
    }
  };

  ipcMain.handle("nutribuddy:setup:get-config", async (event) => {
    assertSetupSender(event.sender);
    if (!secretDeps) throw new Error("credential storage is not initialised");
    // No key, no ciphertext: provider + presence + storage strength only.
    return describeStoredConfig(secretDeps);
  });

  ipcMain.handle(
    "nutribuddy:setup:save-config",
    async (event, input: unknown) => {
      assertSetupSender(event.sender);
      if (!secretDeps) throw new Error("credential storage is not initialised");
      if (typeof input !== "object" || input === null) {
        throw new Error("invalid setup payload");
      }
      const { provider, apiKey } = input as {
        provider?: unknown;
        apiKey?: unknown;
      };
      if (!isSetupProvider(provider)) {
        throw new Error("unsupported model provider");
      }
      if (typeof apiKey !== "string" || apiKey.trim().length === 0) {
        throw new Error("API key is required");
      }

      const saved = await saveModelKey(secretDeps, { provider, apiKey });
      const loaded: LoadedSecret = { ...saved, apiKey: apiKey.trim() };
      if (SETUP_SMOKE_MODE) lastSavedKeyForSmoke = apiKey.trim();
      // Safe summary only — describeSecretSummary drops the key by construction.
      console.log(
        `[desktop] model credentials saved (${JSON.stringify(describeSecretSummary(saved))})`,
      );
      void completeSetup(loaded);
      return {
        ok: true as const,
        provider: saved.provider,
        storage: {
          encryption: saved.encryption,
          ...(saved.warning ? { warning: saved.warning } : {}),
        },
      };
    },
  );
}

async function boot(): Promise<void> {
  await app.whenReady();

  uiDirectory = resolveUiDir();
  if (uiDirectory) {
    registerNutribuddyProtocol(uiDirectory);
  } else {
    console.warn(
      "[desktop] desktop/ui-out missing: protocol handler not registered and the placeholder page will load.",
    );
  }

  // The forced-fallback branch exists only for the setup smoke: it makes the
  // documented "no usable safeStorage backend" path runnable on a machine whose
  // real backend is available. Normal launches always use the real safeStorage.
  const forcePlaintextSmoke =
    SETUP_SMOKE_MODE &&
    process.env.NUTRIBUDDY_DESKTOP_SMOKE_FORCE_PLAINTEXT === "1";
  const safeStorageAdapter: SafeStorageAdapter = forcePlaintextSmoke
    ? {
        isAsyncEncryptionAvailable: async () => false,
        encryptStringAsync: async () => {
          throw new Error("encryption must not run in the unavailable smoke");
        },
        decryptStringAsync: async () => {
          throw new Error("decryption must not run in the unavailable smoke");
        },
      }
    : safeStorage;

  const deps: SecretStoreDeps = {
    safeStorage: safeStorageAdapter,
    filePath: resolveSecretFilePath(app.getPath("userData")),
  };
  secretDeps = deps;
  registerSetupIpc();

  // ── smoke modes ──────────────────────────────────────────────────────
  if (LOCAL_SMOKE_MODE) {
    surfaceStarting = true;
    try {
      const started = Date.now();
      const scripted = createScriptedModelFactory();
      const ports = await startLocalHost(scripted.factory);
      await logRetrievalProof(ports);
      const win = openMainWindow();
      void runLocalSmoke(win, {
        localDatabase: localDatabase!,
        dataDir: localDataDir(),
        migrationMs: Date.now() - started,
        appliedVersions: localDatabase!.appliedVersions,
        modelCalls: scripted.calls,
      });
    } catch (error) {
      surfaceStarting = false;
      startupFailure(error);
    }
    return;
  }

  if (SETUP_SMOKE_MODE) {
    const win = createSetupWindow();
    setupWindow = win;
    void runSetupSmoke(win, {
      secretFilePath: deps.filePath,
      secretDeps: deps,
      getMainWindow: () => mainWindow,
      getSetupWindow: () => setupWindow,
      getLastSavedKey: () => lastSavedKeyForSmoke,
      uiOrigin: APP_ORIGIN,
    });
    return;
  }

  if (SETUP_RELAUNCH_SMOKE_MODE) {
    const stored = await loadModelKey(deps);
    try {
      await startLocalHost(
        stored
          ? () =>
              new DeepSeekAdapter({
                provider: stored.provider,
                apiKey: stored.apiKey,
              })
          : undefined,
      );
    } catch (error) {
      startupFailure(error);
    }
    const win = openMainWindow();
    void runSetupRelaunchSmoke(win, {
      hasStoredKey: stored !== null,
      storage: stored
        ? {
            encryption: stored.encryption,
            ...(stored.warning ? { warning: stored.warning } : {}),
          }
        : null,
      setupWindowPresent: () => setupWindow !== null,
      uiOrigin: APP_ORIGIN,
    });
    return;
  }

  if (SMOKE_MODE) {
    // D1 transport smoke: window/preload only, no database.
    const win = openMainWindow();
    void runWindowSmoke(win, resolveAppVersion());
    return;
  }

  if (PROTOCOL_SMOKE_MODE) {
    try {
      await startLocalHost(createScriptedModelFactory().factory);
    } catch (error) {
      startupFailure(error);
    }
    const win = openMainWindow();
    void runProtocolSmoke(win, uiDirectory);
    return;
  }

  // ── normal first-run gate ────────────────────────────────────────────
  const stored = await loadModelKey(deps);
  if (stored) {
    console.log(
      `[desktop] stored model credentials found (${JSON.stringify(describeSecretSummary(stored))})`,
    );
    void startMainSurface(stored);
  } else {
    setupWindow = createSetupWindow();
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length !== 0) return;
    if (hostStarted) {
      openMainWindow();
      return;
    }
    setupWindow = createSetupWindow();
  });
}

// Single-instance lock: a second launch focuses the existing window instead of
// opening a second copy (which would open a second PGlite data directory).
const hasLock = app.requestSingleInstanceLock();
if (!hasLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const target = mainWindow ?? splashWindow ?? setupWindow;
    if (!target) return;
    if (target.isMinimized()) target.restore();
    target.focus();
  });

  void boot();
}

app.on("window-all-closed", () => {
  // The surface may legitimately have zero windows while the database is opening
  // (first run: setup closes, splash/main opens a moment later).
  if (surfaceStarting) return;
  // Desktop target is Windows; closing the last window ends the process.
  // macOS keep-alive behaviour is not a target for v1.
  app.quit();
});

app.on("before-quit", (event) => {
  if (!localDatabase || quitting) return;
  event.preventDefault();
  quitting = true;
  const database = localDatabase;
  localDatabase = null;
  void closeAfterBackground(
    () => getHostPorts()?.whenBackgroundIdle?.() ?? Promise.resolve(),
    () => database.close(),
  )
    .catch((error) => {
      console.error("[desktop] failed to close the local database", error);
    })
    .finally(() => app.quit());
});

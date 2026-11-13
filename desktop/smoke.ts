// Main-process side of the desktop smoke tests (RFC 0019 D1 + D3 + D9).
//
// Every smoke mode reuses the real main entry point: the launcher scripts only set
// an env var, and these functions assert on the windows that were actually
// created.
//   NUTRIBUDDY_DESKTOP_SMOKE=1          → window created, preload bridge correct
//   NUTRIBUDDY_DESKTOP_SMOKE_PROTOCOL=1 → same, plus the nutribuddy:// transport:
//                                         static export, API dispatch, NDJSON frames
//   NUTRIBUDDY_DESKTOP_SMOKE_SETUP=1    → first-run gate: setup window → save a
//                                         fake key → main window + credential file
//   ..._SMOKE_SETUP_RELAUNCH=1          → second launch goes straight to the main
//                                         window because the key is stored
//   ..._SMOKE_LOCAL=1                   → full local turn through the protocol:
//                                         utterance → proposal → confirm → today,
//                                         with a scripted (offline) model adapter
import { app, BrowserWindow } from "electron";
import { existsSync, readFileSync } from "node:fs";

import type { ModelAdapter, ModelResponse } from "@/harness/types";
import { LOCAL_SUBJECT_ID, type LocalDatabase } from "@/local/db";
import {
  loadModelKey,
  secretFileMode,
  type SecretEncryption,
  type SecretStoreDeps,
  type SecretWarning,
} from "./secrets";

export const SMOKE_OK = "NUTRIBUDDY_SMOKE_OK";
export const SMOKE_FAIL = "NUTRIBUDDY_SMOKE_FAIL";
export const PROTOCOL_SMOKE_OK = "NUTRIBUDDY_PROTOCOL_SMOKE_OK";
export const PROTOCOL_SMOKE_FAIL = "NUTRIBUDDY_PROTOCOL_SMOKE_FAIL";
export const SETUP_SMOKE_OK = "NUTRIBUDDY_SETUP_SMOKE_OK";
export const SETUP_SMOKE_FAIL = "NUTRIBUDDY_SETUP_SMOKE_FAIL";
export const SETUP_RELAUNCH_OK = "NUTRIBUDDY_SETUP_RELAUNCH_OK";
export const SETUP_RELAUNCH_FAIL = "NUTRIBUDDY_SETUP_RELAUNCH_FAIL";

interface BridgeProbe {
  readonly present: boolean;
  readonly version?: unknown;
  readonly frozen?: boolean;
}

function fail(marker: string, error: unknown): never {
  const message =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  console.error(`${marker} ${message}`);
  app.exit(1);
  // `app.exit` ends the process synchronously; this return only satisfies TS.
  throw error;
}

function waitForLoad(win: BrowserWindow, timeoutMs = 20_000): Promise<void> {
  if (
    !win.isDestroyed() &&
    win.webContents.getURL() !== "" &&
    !win.webContents.isLoading()
  ) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () =>
        reject(
          new Error(`renderer did not finish loading within ${timeoutMs}ms`),
        ),
      timeoutMs,
    );
    win.webContents.once("did-finish-load", () => {
      clearTimeout(timer);
      resolve();
    });
    win.webContents.once("did-fail-load", (_event, code, description, url) => {
      clearTimeout(timer);
      reject(new Error(`did-fail-load ${code} ${description} ${url}`));
    });
  });
}

async function readBridge(win: BrowserWindow): Promise<BridgeProbe> {
  return (await win.webContents.executeJavaScript(
    "(() => { const b = window.__NUTRIBUDDY_DESKTOP__; return b ? { present: true, version: b.version, frozen: Object.isFrozen(b) } : { present: false }; })()",
  )) as BridgeProbe;
}

function assertSingleWindow(): void {
  const windows = BrowserWindow.getAllWindows();
  if (windows.length !== 1) {
    throw new Error(`expected exactly 1 BrowserWindow, got ${windows.length}`);
  }
}

// ─── D1: window + preload bridge ───────────────────────────────────────

export async function runWindowSmoke(
  win: BrowserWindow,
  expectedVersion: string,
): Promise<void> {
  try {
    await waitForLoad(win);
    const bridge = await readBridge(win);
    assertSingleWindow();
    const location = (await win.webContents.executeJavaScript(
      "window.location.href",
    )) as string;
    if (
      !location.startsWith("nutribuddy://app/") &&
      !process.env.ELECTRON_RENDERER_URL
    ) {
      // Not fatal for the placeholder fallback, but the D3 layout should never
      // silently fall back to desktop/placeholder.html once ui-out exists.
      console.warn(`[desktop:smoke] page is not the exported UI (${location})`);
    }

    if (!bridge.present)
      throw new Error(
        "preload bridge window.__NUTRIBUDDY_DESKTOP__ is missing",
      );
    if (typeof bridge.version !== "string" || bridge.version.length === 0) {
      throw new Error("bridge version is not a non-empty string");
    }
    if (bridge.frozen !== true) throw new Error("bridge object is not frozen");
    if (bridge.version !== expectedVersion) {
      throw new Error(
        `bridge version "${bridge.version}" !== package.json version "${expectedVersion}"`,
      );
    }

    console.log(
      `${SMOKE_OK} ${JSON.stringify({
        windows: 1,
        bridgeVersion: bridge.version,
        display: process.env.DISPLAY ?? null,
        location,
      })}`,
    );
    app.exit(0);
  } catch (error) {
    fail(SMOKE_FAIL, error);
  }
}

// ─── D3: protocol transport ────────────────────────────────────────────

interface ProbeFrame {
  readonly t: number;
  readonly text: string;
}

interface ProtocolChecks {
  readonly location: string;
  readonly title: string;
  readonly bridge: boolean;
  readonly stylesheets: number;
  readonly stylesheetRules: number;
  readonly scripts: number;
  readonly asset: {
    readonly status: number;
    readonly contentType: string | null;
    readonly bytes: number;
  };
  readonly rsc: {
    readonly status: number;
    readonly contentType: string | null;
    readonly bytes: number;
  };
  readonly probe: {
    readonly status: number;
    readonly contentType: string | null;
    readonly frames: readonly ProbeFrame[];
  };
  readonly chat: { readonly status: number; readonly body: string };
  readonly today: { readonly status: number; readonly body: string };
  readonly traversal: { readonly status: number; readonly body: string };
}

interface NavigationCheck {
  readonly ok: boolean;
  readonly href: string;
  readonly pathname: string;
  readonly hasTextarea: boolean;
  readonly mode?: "spa" | "document" | "unknown";
  readonly error?: string;
}

/**
 * Runs inside the renderer. Kept as one self-contained function because
 * executeJavaScript serializes it — it must not reference module scope.
 */
async function rendererProtocolChecks(): Promise<ProtocolChecks> {
  const asText = async (response: Response) => ({
    status: response.status,
    body: await response.text(),
  });

  let stylesheetRules = 0;
  try {
    stylesheetRules = document.styleSheets[0]?.cssRules?.length ?? 0;
  } catch {
    stylesheetRules = -1;
  }

  const script = document.querySelector<HTMLScriptElement>("script[src]");
  const assetSrc =
    script?.getAttribute("src") ?? "/_next/static/chunks/missing.js";
  const assetResponse = await fetch(assetSrc);
  const assetBytes = (await assetResponse.arrayBuffer()).byteLength;

  const rscResponse = await fetch("/chat/index.txt", { headers: { RSC: "1" } });
  const rscBytes = (await rscResponse.arrayBuffer()).byteLength;

  const probeStarted = performance.now();
  const probeResponse = await fetch("/api/desktop/stream-probe", {
    method: "POST",
    body: "{}",
  });
  const probeReader = probeResponse.body!.getReader();
  const decoder = new TextDecoder();
  const frames: ProbeFrame[] = [];
  for (;;) {
    const { done, value } = await probeReader.read();
    if (done) break;
    frames.push({
      t: Math.round(performance.now() - probeStarted),
      text: decoder.decode(value),
    });
  }

  // Invalid body: reaches the route and is refused before any model call, so it
  // proves dispatch without driving a turn (the local host has no 401 path).
  const chat = await asText(
    await fetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    }),
  );
  const today = await asText(await fetch("/api/today"));

  let traversal: { status: number; body: string };
  try {
    traversal = await asText(await fetch("/%2e%2e/%2e%2e/package.json"));
  } catch (error) {
    traversal = { status: -1, body: String(error) };
  }

  return {
    location: window.location.href,
    title: document.title,
    bridge: Boolean(
      (window as unknown as { __NUTRIBUDDY_DESKTOP__?: unknown })
        .__NUTRIBUDDY_DESKTOP__,
    ),
    stylesheets: document.styleSheets.length,
    stylesheetRules,
    scripts: document.querySelectorAll("script[src]").length,
    asset: {
      status: assetResponse.status,
      contentType: assetResponse.headers.get("content-type"),
      bytes: assetBytes,
    },
    rsc: {
      status: rscResponse.status,
      contentType: rscResponse.headers.get("content-type"),
      bytes: rscBytes,
    },
    probe: {
      status: probeResponse.status,
      contentType: probeResponse.headers.get("content-type"),
      frames,
    },
    chat,
    today,
    traversal,
  };
}

/**
 * Navigate to /chat/ and wait for the chat shell. Kept in the main process
 * because a failed RSC fetch makes the Next router fall back to a full document
 * navigation, which destroys the executing frame; polling with fresh
 * executeJavaScript calls survives both the SPA and the document fallback.
 */
async function navigateToChat(win: BrowserWindow): Promise<NavigationCheck> {
  let mode: "spa" | "document" | "unknown" = "unknown";
  let frameNavigated = false;
  const onDidNavigate = (): void => {
    frameNavigated = true;
  };
  win.webContents.on("did-navigate", onDidNavigate);

  try {
    await win.webContents.executeJavaScript(
      `(() => {
        const link = document.querySelector('a[href="/chat/"], a[href="/chat"]');
        if (!link) throw new Error("chat link missing on the home page");
        link.click();
        return true;
      })()`,
    );
  } catch (error) {
    const message = String(error);
    if (
      !message.includes("WebFrame was removed") &&
      !message.includes("frame was destroyed")
    ) {
      win.webContents.off("did-navigate", onDidNavigate);
      return {
        ok: false,
        href: "",
        pathname: "",
        hasTextarea: false,
        mode,
        error: message,
      };
    }
  }

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    try {
      const state = (await win.webContents.executeJavaScript(
        "({ href: location.href, pathname: location.pathname, hasTextarea: Boolean(document.querySelector('textarea')) })",
      )) as Omit<NavigationCheck, "ok" | "mode">;
      mode = frameNavigated ? "document" : "spa";
      if (
        (state.pathname === "/chat/" || state.pathname === "/chat") &&
        state.hasTextarea
      ) {
        win.webContents.off("did-navigate", onDidNavigate);
        return { ok: true, ...state, mode };
      }
    } catch {
      // The frame is being swapped by a document navigation; retry.
    }
  }

  win.webContents.off("did-navigate", onDidNavigate);
  return {
    ok: false,
    href: "",
    pathname: "",
    hasTextarea: false,
    mode,
    error: "navigation did not reach /chat/ within 10s",
  };
}

function validateProtocolChecks(checks: ProtocolChecks): string[] {
  const failures: string[] = [];
  const expect = (condition: boolean, message: string): void => {
    if (!condition) failures.push(message);
  };

  expect(
    checks.location.startsWith("nutribuddy://app/"),
    `page origin is ${checks.location}`,
  );
  expect(checks.bridge, "preload bridge missing on the exported page");
  expect(
    checks.stylesheets >= 1,
    `no stylesheets loaded (${checks.stylesheets})`,
  );
  // NOTE: Chromium does not emit Resource Timing entries for custom schemes, so
  // subresource delivery is asserted through the stylesheet rules and script tags
  // instead of performance.getEntriesByType("resource").
  expect(checks.scripts >= 3, `too few scripts loaded (${checks.scripts})`);
  expect(
    checks.stylesheetRules > 0,
    `stylesheet has no rules (${checks.stylesheetRules})`,
  );

  expect(
    checks.asset.status === 200,
    `static chunk fetch returned ${checks.asset.status}`,
  );
  expect(
    (checks.asset.contentType ?? "").startsWith("text/javascript"),
    `static chunk content-type is ${checks.asset.contentType}`,
  );
  expect(checks.asset.bytes > 0, "static chunk was empty");

  expect(
    checks.rsc.status === 200,
    `RSC payload fetch returned ${checks.rsc.status}`,
  );
  expect(
    (checks.rsc.contentType ?? "") === "text/x-component",
    `RSC payload content-type is ${checks.rsc.contentType}`,
  );
  expect(checks.rsc.bytes > 0, "RSC payload was empty");

  expect(
    checks.probe.status === 200,
    `stream probe returned ${checks.probe.status}`,
  );
  expect(
    (checks.probe.contentType ?? "").includes("application/x-ndjson"),
    `stream probe content-type is ${checks.probe.contentType}`,
  );
  expect(
    checks.probe.frames.length >= 3,
    `expected >=3 NDJSON chunks, got ${checks.probe.frames.length}`,
  );
  if (checks.probe.frames.length >= 2) {
    const first = checks.probe.frames[0];
    const last = checks.probe.frames[checks.probe.frames.length - 1];
    // Buffered responses deliver every chunk in one read at the end (~750 ms).
    expect(
      (first?.t ?? Number.POSITIVE_INFINITY) < 300,
      `first frame arrived at ${first?.t}ms (looks buffered)`,
    );
    expect(
      (last?.t ?? 0) - (first?.t ?? 0) >= 300,
      "frames arrived together; response was buffered",
    );
  }

  expect(
    checks.chat.status === 400,
    `/api/chat with an invalid body returned ${checks.chat.status}`,
  );
  expect(
    checks.chat.body.includes("message is required"),
    `/api/chat body was ${checks.chat.body.slice(0, 120)}`,
  );
  expect(
    checks.today.status === 200,
    `/api/today on the local host returned ${checks.today.status}`,
  );
  try {
    const today = JSON.parse(checks.today.body) as {
      consumed?: { kcal?: number };
      mealCount?: number;
    };
    expect(
      today.consumed?.kcal === 0,
      `today consumed kcal is ${String(today.consumed?.kcal)}`,
    );
    expect(
      today.mealCount === 0,
      `today mealCount is ${String(today.mealCount)}`,
    );
  } catch {
    failures.push(
      `/api/today body is not JSON: ${checks.today.body.slice(0, 120)}`,
    );
  }

  expect(
    checks.traversal.status >= 400,
    `path traversal returned ${checks.traversal.status}`,
  );
  expect(
    !checks.traversal.body.includes('"version"'),
    "path traversal leaked package.json",
  );

  return failures;
}

export async function runProtocolSmoke(
  win: BrowserWindow,
  uiDir: string | undefined,
): Promise<void> {
  try {
    if (!uiDir)
      throw new Error(
        "desktop/ui-out is missing; run `npm run desktop:stage` first",
      );
    await waitForLoad(win);
    assertSingleWindow();

    const checks = (await win.webContents.executeJavaScript(
      `(${rendererProtocolChecks.toString()})()`,
    )) as ProtocolChecks;
    const failures = validateProtocolChecks(checks);

    let navigation: NavigationCheck = {
      ok: false,
      href: "",
      pathname: "",
      hasTextarea: false,
      error: "skipped",
    };
    if (failures.length === 0) {
      navigation = await navigateToChat(win);
      if (!navigation.ok)
        failures.push(
          navigation.error ?? `navigation failed at ${navigation.href}`,
        );
    }

    if (failures.length > 0) {
      console.error(
        `${PROTOCOL_SMOKE_FAIL} ${JSON.stringify({ failures, checks, navigation })}`,
      );
      app.exit(1);
      return;
    }

    console.log(
      `${PROTOCOL_SMOKE_OK} ${JSON.stringify({
        origin: checks.location,
        title: checks.title,
        scripts: checks.scripts,
        stylesheetRules: checks.stylesheetRules,
        frames: checks.probe.frames.map((frame) => frame.t),
        contentType: checks.probe.contentType,
        api: {
          chat: checks.chat.status,
          today: checks.today.status,
          todayFlash: (() => {
            try {
              const body = JSON.parse(checks.today.body) as {
                consumed?: { kcal?: number };
                mealCount?: number;
              };
              return {
                consumedKcal: body.consumed?.kcal ?? null,
                mealCount: body.mealCount ?? null,
              };
            } catch {
              return null;
            }
          })(),
        },
        traversalStatus: checks.traversal.status,
        navigation,
      })}`,
    );
    app.exit(0);
  } catch (error) {
    fail(PROTOCOL_SMOKE_FAIL, error);
  }
}

// ─── D9: first-run setup + credential storage ─────────────────────────

/**
 * Fake credential typed into the setup form. It must never appear in a log line,
 * an error message or the marker; the smoke asserts that on the raw file and on
 * the launcher's captured output.
 */
const SETUP_SMOKE_API_KEY = "sk-smoke-FAKE-0123456789-DO-NOT-LOG";

export interface SetupSmokeContext {
  readonly secretFilePath: string;
  readonly secretDeps: SecretStoreDeps;
  readonly getMainWindow: () => BrowserWindow | null;
  readonly getSetupWindow: () => BrowserWindow | null;
  readonly getLastSavedKey: () => string | null;
  readonly uiOrigin: string;
}

export interface SetupRelaunchSmokeContext {
  readonly hasStoredKey: boolean;
  readonly storage: { encryption: string; warning?: string } | null;
  readonly setupWindowPresent: () => boolean;
  readonly uiOrigin: string;
}

interface SetupSmokeView {
  readonly bridge: boolean;
  readonly frozen: boolean;
  readonly title: string;
  readonly location: string;
  readonly hasForm: boolean;
  readonly exposesKey: boolean;
  readonly config: {
    readonly provider: string | null;
    readonly hasApiKey: boolean;
    readonly storage: { encryption: string; warning?: string };
  } | null;
}

function waitFor<T>(
  probe: () => T | null | undefined,
  timeoutMs: number,
  description: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const tick = (): void => {
      const value = probe();
      if (value !== null && value !== undefined) {
        resolve(value);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`timed out waiting for ${description}`));
        return;
      }
      setTimeout(tick, 50);
    };
    tick();
  });
}

function fileModeLabel(mode: number | undefined): string | null {
  return mode === undefined ? null : mode.toString(8).padStart(3, "0");
}

function warningFor(encryption: SecretEncryption): SecretWarning | undefined {
  if (encryption === "plaintext-0600") return "encrypted-storage-unavailable";
  if (encryption === "weak-ciphertext") return "encrypted-storage-weak";
  return undefined;
}

export async function runSetupSmoke(
  setupWin: BrowserWindow,
  ctx: SetupSmokeContext,
): Promise<void> {
  try {
    await waitForLoad(setupWin);

    const setupView = (await setupWin.webContents
      .executeJavaScript(`(async () => {
      const bridge = window.__NUTRIBUDDY_SETUP__;
      const config = bridge ? await bridge.getConfig() : null;
      return {
        bridge: Boolean(bridge),
        frozen: bridge ? Object.isFrozen(bridge) : false,
        title: document.title,
        location: window.location.href,
        hasForm: Boolean(document.getElementById("provider") && document.getElementById("api-key") && document.getElementById("save")),
        exposesKey: config ? Object.prototype.hasOwnProperty.call(config, "apiKey") : true,
        config,
      };
    })()`)) as SetupSmokeView;

    const failures: string[] = [];
    const expect = (condition: boolean, message: string): void => {
      if (!condition) failures.push(message);
    };

    expect(setupView.bridge, "setup preload bridge is missing");
    expect(setupView.frozen, "setup bridge is not frozen");
    expect(setupView.hasForm, "setup form controls are missing");
    expect(
      setupView.location.includes("/setup/index.html"),
      `setup window loaded ${setupView.location}`,
    );
    expect(setupView.config !== null, "getConfig() returned nothing");
    expect(
      setupView.config?.hasApiKey === false,
      "a key already existed before first run",
    );
    expect(
      setupView.exposesKey === false,
      "getConfig() exposed an apiKey field",
    );

    if (failures.length > 0) {
      console.error(
        `${SETUP_SMOKE_FAIL} ${JSON.stringify({ phase: "setup-window", failures, setupView })}`,
      );
      app.exit(1);
      return;
    }

    // Drive the real form, not the IPC channel directly: the select + password
    // input + submit button are what a user touches.
    await setupWin.webContents.executeJavaScript(`(async () => {
      const provider = document.getElementById("provider");
      const key = document.getElementById("api-key");
      provider.value = "commandcode";
      provider.dispatchEvent(new Event("change", { bubbles: true }));
      key.value = ${JSON.stringify(SETUP_SMOKE_API_KEY)};
      key.dispatchEvent(new Event("input", { bubbles: true }));
      document.getElementById("setup-form").requestSubmit();
      return true;
    })()`);

    const main = await waitFor(
      () => {
        const win = ctx.getMainWindow();
        return win && !win.isDestroyed() ? win : null;
      },
      20_000,
      "main window to open after saving the key",
    );
    await waitForLoad(main);
    await waitFor(
      () => (ctx.getSetupWindow() === null ? true : null),
      5_000,
      "setup window to close",
    );

    const mainState = (await main.webContents.executeJavaScript(
      `({
        href: window.location.href,
        desktopBridge: Boolean(window.__NUTRIBUDDY_DESKTOP__),
        setupBridge: typeof window.__NUTRIBUDDY_SETUP__,
      })`,
    )) as { href: string; desktopBridge: boolean; setupBridge: string };

    const submittedKey = ctx.getLastSavedKey();
    const fileText = readFileSync(ctx.secretFilePath, "utf8");
    const fileMode = secretFileMode(ctx.secretDeps);
    const loaded = await loadModelKey(ctx.secretDeps);
    const containsPlaintext =
      submittedKey === null ? null : fileText.includes(submittedKey);
    const windows = BrowserWindow.getAllWindows().length;

    expect(
      submittedKey === SETUP_SMOKE_API_KEY,
      "save handler did not receive the submitted key",
    );
    expect(loaded !== null, "stored credential could not be read back");
    expect(
      loaded?.provider === "commandcode",
      `stored provider is ${loaded?.provider ?? "null"}`,
    );
    expect(
      loaded?.apiKey === SETUP_SMOKE_API_KEY,
      "round-tripped key does not match",
    );
    expect(windows === 1, `expected 1 window after setup, got ${windows}`);
    expect(
      mainState.href.startsWith(`${ctx.uiOrigin}/`),
      `main window loaded ${mainState.href}`,
    );
    expect(
      mainState.desktopBridge,
      "main window is missing the desktop bridge",
    );
    expect(
      mainState.setupBridge === "undefined",
      "setup IPC bridge is exposed to the main window",
    );
    if (process.platform !== "win32") {
      expect(
        fileMode === 0o600,
        `credential file mode is ${fileModeLabel(fileMode) ?? "missing"}, expected 600`,
      );
    }

    const encryption = loaded?.encryption ?? "plaintext-0600";
    if (encryption === "plaintext-0600") {
      // Documented degradation: only when safeStorage has no usable backend at
      // all. The file is plaintext by contract, so assert the warning instead.
      expect(
        containsPlaintext === true,
        "plaintext fallback file does not contain the key",
      );
      expect(
        loaded?.warning === "encrypted-storage-unavailable",
        `plaintext fallback warning is ${loaded?.warning ?? "missing"}`,
      );
    } else {
      expect(
        containsPlaintext === false,
        "credential file contains the plaintext API key",
      );
      expect(
        loaded?.warning === warningFor(encryption),
        `unexpected warning ${loaded?.warning ?? "none"} for ${encryption}`,
      );
    }

    if (failures.length > 0) {
      console.error(
        `${SETUP_SMOKE_FAIL} ${JSON.stringify({
          phase: "after-save",
          failures,
          storage: { encryption, warning: loaded?.warning ?? null },
          file: { mode: fileModeLabel(fileMode), containsPlaintext },
          main: mainState,
        })}`,
      );
      app.exit(1);
      return;
    }

    console.log(
      `${SETUP_SMOKE_OK} ${JSON.stringify({
        setup: {
          shown: true,
          closed: true,
          title: setupView.title,
          location: setupView.location,
          configExposesKey: setupView.exposesKey,
        },
        main: {
          windows,
          location: mainState.href,
          setupBridge: mainState.setupBridge,
          desktopBridge: mainState.desktopBridge,
        },
        storage: { encryption, warning: loaded?.warning ?? null },
        file: {
          exists: true,
          mode: fileModeLabel(fileMode),
          containsPlaintext,
        },
        roundtrip: { provider: loaded?.provider ?? null, keyMatches: true },
      })}`,
    );
    app.exit(0);
  } catch (error) {
    fail(SETUP_SMOKE_FAIL, error);
  }
}

export async function runSetupRelaunchSmoke(
  win: BrowserWindow,
  ctx: SetupRelaunchSmokeContext,
): Promise<void> {
  try {
    await waitForLoad(win);
    assertSingleWindow();

    const state = (await win.webContents.executeJavaScript(
      `({
        href: window.location.href,
        desktopBridge: Boolean(window.__NUTRIBUDDY_DESKTOP__),
        setupBridge: typeof window.__NUTRIBUDDY_SETUP__,
      })`,
    )) as { href: string; desktopBridge: boolean; setupBridge: string };

    const failures: string[] = [];
    if (!ctx.hasStoredKey)
      failures.push("relaunch did not find the stored key");
    if (!state.href.startsWith(`${ctx.uiOrigin}/`)) {
      failures.push(`relaunch loaded ${state.href} instead of the exported UI`);
    }
    if (ctx.setupWindowPresent())
      failures.push("setup window was created on relaunch");
    if (!state.desktopBridge)
      failures.push("desktop bridge missing on relaunch");
    if (state.setupBridge !== "undefined")
      failures.push("setup bridge exposed to the main window");

    if (failures.length > 0) {
      console.error(
        `${SETUP_RELAUNCH_FAIL} ${JSON.stringify({ failures, state, storage: ctx.storage })}`,
      );
      app.exit(1);
      return;
    }

    console.log(
      `${SETUP_RELAUNCH_OK} ${JSON.stringify({
        setupShown: false,
        windows: 1,
        location: state.href,
        desktopBridge: state.desktopBridge,
        storage: ctx.storage,
      })}`,
    );
    app.exit(0);
  } catch (error) {
    fail(SETUP_RELAUNCH_FAIL, error);
  }
}

// ─── D10c: local host end to end ────────────────────────────────────────

export const LOCAL_SMOKE_OK = "NUTRIBUDDY_LOCAL_SMOKE_OK";
export const LOCAL_SMOKE_FAIL = "NUTRIBUDDY_LOCAL_SMOKE_FAIL";

/**
 * Offline model stand-in for the local smoke: one `log_meal` tool call, then a
 * final answer. Mirrors tests/local/ports.test.ts, so the desktop smoke drives
 * exactly the turn shape D10b proved end to end. Nothing here touches a network.
 */
export function createScriptedModelFactory(): {
  factory: () => ModelAdapter;
  calls: () => number;
} {
  let calls = 0;
  const factory = (): ModelAdapter => ({
    async generate(): Promise<ModelResponse> {
      calls += 1;
      // A real model streams an answer over time; an instant stub would let the
      // browser coalesce every NDJSON frame into one read, which would not show
      // that the chat path itself is incremental. 300 ms per call is enough to
      // observe frame arrival spread without slowing the smoke meaningfully.
      await new Promise((resolve) => setTimeout(resolve, 300));
      if (calls === 1) {
        return {
          content: "Let me put that together for you.",
          stop: false,
          toolCalls: [
            {
              id: "call-1",
              name: "log_meal",
              args: {
                food_name: "chicken breast",
                portion_g: 200,
                meal_type: "lunch",
              },
            },
          ],
        };
      }
      return { content: "That is ready to log.", stop: true };
    },
  });
  return { factory, calls: () => calls };
}

export interface LocalSmokeContext {
  readonly localDatabase: LocalDatabase;
  readonly dataDir: string;
  readonly migrationMs: number;
  readonly appliedVersions: readonly string[];
  readonly modelCalls: () => number;
}

interface TurnFrames {
  readonly status: number;
  readonly contentType: string | null;
  readonly frames: readonly Record<string, unknown>[];
  readonly arrivals: readonly number[];
}

interface LocalTurnResult {
  readonly utterance: TurnFrames;
  readonly utteranceTerminal: Record<string, unknown> | null;
  readonly confirm: TurnFrames | null;
  readonly today: { readonly status: number; readonly body: unknown };
}

/**
 * Runs inside the renderer: drives a real turn through nutribuddy://app/api/chat
 * and reads the NDJSON response frame by frame.
 */
async function rendererLocalTurn(): Promise<LocalTurnResult> {
  const readNdjson = async (body: unknown): Promise<TurnFrames> => {
    const started = performance.now();
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    const frames: Record<string, unknown>[] = [];
    const arrivals: number[] = [];
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.length > 0) {
          frames.push(JSON.parse(line) as Record<string, unknown>);
          arrivals.push(Math.round(performance.now() - started));
        }
        newline = buffer.indexOf("\n");
      }
    }
    return {
      status: response.status,
      contentType: response.headers.get("content-type"),
      frames,
      arrivals,
    };
  };

  const utterance = await readNdjson({
    message: "log 200g chicken breast for lunch",
  });
  const utteranceTerminal =
    utterance.frames[utterance.frames.length - 1] ?? null;
  const proposal =
    utteranceTerminal && typeof utteranceTerminal.proposal === "object"
      ? (utteranceTerminal.proposal as { proposalId?: unknown })
      : null;
  const confirm =
    proposal && typeof proposal.proposalId === "string"
      ? await readNdjson({
          tag: "proposal_confirm",
          proposalId: proposal.proposalId,
          confirmed: true,
        })
      : null;

  const todayResponse = await fetch("/api/today");
  const todayBody: unknown = await todayResponse.json();
  return {
    utterance,
    utteranceTerminal,
    confirm,
    today: { status: todayResponse.status, body: todayBody },
  };
}

export async function runLocalSmoke(
  win: BrowserWindow,
  ctx: LocalSmokeContext,
): Promise<void> {
  try {
    await waitForLoad(win);
    assertSingleWindow();

    const supabaseEnvKeys = Object.keys(process.env).filter((key) =>
      /supabase/i.test(key),
    );

    const result = (await win.webContents.executeJavaScript(
      `(${rendererLocalTurn.toString()})()`,
    )) as LocalTurnResult;

    const failures: string[] = [];
    const expect = (condition: boolean, message: string): void => {
      if (!condition) failures.push(message);
    };

    // ── utterance: the NDJSON stream and the proposal ────────────────
    expect(
      result.utterance.status === 200,
      `utterance status ${result.utterance.status}`,
    );
    expect(
      (result.utterance.contentType ?? "").includes("application/x-ndjson"),
      `utterance content-type ${String(result.utterance.contentType)}`,
    );
    expect(
      result.utterance.frames.length >= 3,
      `expected >=3 NDJSON frames, got ${result.utterance.frames.length}`,
    );
    expect(
      result.utterance.arrivals.length === result.utterance.frames.length,
      "frame arrival timestamps do not match frames",
    );
    const firstArrival = result.utterance.arrivals[0];
    const lastArrival =
      result.utterance.arrivals[result.utterance.arrivals.length - 1];
    const frameSpreadMs =
      firstArrival === undefined || lastArrival === undefined
        ? 0
        : lastArrival - firstArrival;
    // Two scripted model calls 300 ms apart ⇒ the stream cannot arrive in one
    // buffered burst; the renderer must be reading frames while the turn runs.
    expect(
      frameSpreadMs >= 250,
      `NDJSON frames arrived within ${frameSpreadMs}ms (looks buffered)`,
    );
    const utteranceTerminal = result.utteranceTerminal ?? {};
    expect(
      utteranceTerminal.type === "terminal",
      `utterance terminal type ${String(utteranceTerminal.type)}`,
    );
    expect(
      utteranceTerminal.stopReason === "write_proposal",
      `utterance stopReason ${String(utteranceTerminal.stopReason)}`,
    );
    const proposal = (utteranceTerminal.proposal ?? {}) as {
      proposalId?: string;
      foodName?: string;
      portionG?: number;
      kcal?: number;
    };
    expect(typeof proposal.proposalId === "string", "proposal id missing");
    expect(
      proposal.portionG === 200,
      `proposal portionG ${String(proposal.portionG)}`,
    );
    expect(proposal.kcal === 330, `proposal kcal ${String(proposal.kcal)}`);

    // ── confirm: commit short-circuit ────────────────────────────────
    expect(result.confirm !== null, "confirm turn was not driven");
    const confirmTerminal =
      result.confirm &&
      (result.confirm.frames[result.confirm.frames.length - 1] as Record<
        string,
        unknown
      >);
    expect(confirmTerminal?.type === "terminal", "confirm terminal missing");
    const commit = (confirmTerminal?.commit ?? {}) as {
      proposalId?: string;
      mealLogId?: unknown;
    };
    expect(typeof commit.mealLogId === "number", "commit mealLogId missing");
    expect(
      commit.proposalId === proposal.proposalId,
      "commit proposalId does not match",
    );

    // ── today: numbers changed on the local ledger ───────────────────
    expect(result.today.status === 200, `today status ${result.today.status}`);
    const today = (result.today.body ?? {}) as {
      consumed?: { kcal?: number; proteinG?: number };
      mealCount?: number;
    };
    expect(
      today.consumed?.kcal === 330,
      `today kcal ${String(today.consumed?.kcal)}`,
    );
    expect(
      today.consumed?.proteinG === 62,
      `today protein ${String(today.consumed?.proteinG)}`,
    );
    expect(today.mealCount === 1, `today mealCount ${String(today.mealCount)}`);

    // ── database rows (asserted from the main process, not the renderer) ──
    const db = ctx.localDatabase.db;
    const meals = await db.query<{
      user_id: string;
      food_name: string;
      portion_g: unknown;
      kcal: unknown;
      protein_g: unknown;
      meal_type: string;
      proposal_id: string;
    }>(
      "select user_id, food_name, portion_g, kcal, protein_g, meal_type, proposal_id from public.meal_logs",
    );
    expect(meals.rows.length === 1, `meal_logs has ${meals.rows.length} rows`);
    const meal = meals.rows[0];
    expect(
      meal?.user_id === LOCAL_SUBJECT_ID,
      `meal user_id ${String(meal?.user_id)}`,
    );
    expect(
      Number(meal?.portion_g) === 200,
      `meal portion_g ${String(meal?.portion_g)}`,
    );
    expect(Number(meal?.kcal) === 330, `meal kcal ${String(meal?.kcal)}`);
    expect(
      Number(meal?.protein_g) === 62,
      `meal protein_g ${String(meal?.protein_g)}`,
    );
    expect(meal?.meal_type === "lunch", `meal type ${String(meal?.meal_type)}`);
    expect(
      typeof proposal.proposalId === "string" &&
        meal?.proposal_id === proposal.proposalId,
      "meal proposal_id does not match the proposal",
    );

    const turns = await db.query<{ count: number }>(
      "select count(*)::int as count from public.turns",
    );
    const turnCount = Number(turns.rows[0]?.count ?? 0);
    expect(turnCount >= 2, `turns has ${turnCount} rows`);
    const events = await db.query<{ count: number }>(
      "select count(*)::int as count from public.turn_events",
    );
    expect(Number(events.rows[0]?.count ?? 0) > 0, "turn_events is empty");
    const proposals = await db.query<{ status: string }>(
      "select status from public.proposals where id = $1",
      [proposal.proposalId ?? ""],
    );
    expect(
      proposals.rows[0]?.status === "committed",
      `proposal status ${String(proposals.rows[0]?.status)}`,
    );

    // ── independence from the cloud host ─────────────────────────────
    expect(
      supabaseEnvKeys.length === 0,
      `Supabase env vars are set: ${supabaseEnvKeys.join(", ")}`,
    );
    expect(
      ctx.appliedVersions.length > 0 || existsSync(ctx.dataDir),
      "database directory missing",
    );
    expect(
      ctx.modelCalls() >= 2,
      `scripted model called ${ctx.modelCalls()} times`,
    );

    if (failures.length > 0) {
      console.error(
        `${LOCAL_SMOKE_FAIL} ${JSON.stringify({
          failures,
          utterance: {
            frames: result.utterance.frames.length,
            arrivals: result.utterance.arrivals,
          },
          confirm: result.confirm
            ? { frames: result.confirm.frames.length }
            : null,
          today: result.today.body,
          db: { meals: meals.rows.length, turns: turnCount },
          supabaseEnvKeys,
        })}`,
      );
      app.exit(1);
      return;
    }

    console.log(
      `${LOCAL_SMOKE_OK} ${JSON.stringify({
        migrationMs: ctx.migrationMs,
        migrationsApplied: ctx.appliedVersions.length,
        dataDir: ctx.dataDir,
        modelCalls: ctx.modelCalls(),
        utterance: {
          status: result.utterance.status,
          contentType: result.utterance.contentType,
          frames: result.utterance.frames.length,
          frameTypes: result.utterance.frames.map(
            (frame) => frame.type ?? null,
          ),
          arrivals: result.utterance.arrivals,
          frameSpreadMs,
        },
        proposal: {
          foodName: proposal.foodName ?? null,
          portionG: proposal.portionG ?? null,
          kcal: proposal.kcal ?? null,
        },
        commit: { mealLogId: commit.mealLogId },
        today: {
          consumedKcal: today.consumed?.kcal ?? null,
          mealCount: today.mealCount ?? null,
        },
        db: {
          mealRows: meals.rows.length,
          turnRows: turnCount,
          proposalStatus: proposals.rows[0]?.status ?? null,
        },
        supabaseEnvKeys,
      })}`,
    );
    app.exit(0);
  } catch (error) {
    fail(LOCAL_SMOKE_FAIL, error);
  }
}

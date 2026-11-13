#!/usr/bin/env node
// First-run / credential-storage smoke test for the desktop surface (RFC 0019 D9).
//
// Runs the same two-launch scenario twice, against two isolated userData
// directories, so BOTH storage classes are exercised in the real Electron
// process:
//
//   default            — whatever safeStorage reports on this machine. On WSL the
//                        async API reports available via the weak Linux
//                        `basic_text` backend, so the file is ciphertext +
//                        `encrypted-storage-weak`.
//   forced plaintext   — NUTRIBUDDY_DESKTOP_SMOKE_FORCE_PLAINTEXT=1 injects an
//                        unavailable safeStorage, making the documented
//                        0600-plaintext fallback runnable deterministically.
//
// Each profile: launch 1 (no key → setup window shown; the main process drives
// the real form) then launch 2 (same profile → setup skipped, main window loads).
// The fake key is handed to the renderer by the main process's smoke code, never
// through argv/env, and this script asserts it never appears in the output.
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, "..", "..");
const MAIN = path.join(ROOT, "desktop", "dist", "main.js");
const UI_DIR = path.join(ROOT, "desktop", "ui-out");
const TIMEOUT_MS = 90_000;

const SETUP_OK = "NUTRIBUDDY_SETUP_SMOKE_OK";
const SETUP_FAIL = "NUTRIBUDDY_SETUP_SMOKE_FAIL";
const RELAUNCH_OK = "NUTRIBUDDY_SETUP_RELAUNCH_OK";
const RELAUNCH_FAIL = "NUTRIBUDDY_SETUP_RELAUNCH_FAIL";

// Must match SETUP_SMOKE_API_KEY in desktop/smoke.ts.
const FAKE_KEY = "sk-smoke-FAKE-0123456789-DO-NOT-LOG";

function fail(message) {
  console.error(`desktop:smoke:setup: FAIL — ${message}`);
  process.exitCode = 1;
}

if (!existsSync(MAIN)) {
  fail(
    `${path.relative(ROOT, MAIN)} is missing; run "npm run desktop:build" first.`,
  );
  process.exit(1);
}
if (!existsSync(path.join(UI_DIR, "index.html"))) {
  fail(`desktop/ui-out is missing; run "npm run desktop:stage" first.`);
  process.exit(1);
}

const electronPath = require("electron");
if (typeof electronPath !== "string" || !existsSync(electronPath)) {
  fail(`Electron binary not found (resolved: ${String(electronPath)}).`);
  process.exit(1);
}

const display =
  process.env.DISPLAY || (existsSync("/tmp/.X11-unix/X0") ? ":0" : undefined);
if (!display) {
  console.warn(
    "desktop:smoke:setup: no DISPLAY found and /tmp/.X11-unix/X0 is missing.",
  );
} else {
  console.log(`desktop:smoke:setup: using DISPLAY=${display}`);
}

function runElectron(env, markerName, failMarker) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, ...env };
    if (display) childEnv.DISPLAY = display;
    delete childEnv.ELECTRON_RUN_AS_NODE;

    const args = [
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      MAIN,
    ];
    const child = spawn(electronPath, args, {
      cwd: ROOT,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      console.error(
        `desktop:smoke:setup: timed out after ${TIMEOUT_MS} ms, terminating Electron.`,
      );
      child.kill("SIGKILL");
    }, TIMEOUT_MS);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`failed to spawn Electron: ${error.message}`));
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut)
        return reject(new Error("Electron did not exit within the timeout."));
      if (code !== 0) {
        return reject(
          new Error(
            `Electron exited with code ${code}${signal ? ` (signal ${signal})` : ""}.`,
          ),
        );
      }
      if (stdout.includes(failMarker) || stderr.includes(failMarker)) {
        return reject(
          new Error("main process reported a setup smoke failure (see above)."),
        );
      }
      const line = stdout
        .split("\n")
        .find((value) => value.includes(markerName));
      if (!line)
        return reject(
          new Error(`exit code 0 but ${markerName} was never printed.`),
        );
      try {
        const payload = JSON.parse(
          line.slice(line.indexOf(markerName) + markerName.length).trim(),
        );
        resolve({ marker: payload, output: stdout + stderr });
      } catch {
        reject(
          new Error(
            `could not parse the ${markerName} payload: ${line.trim()}`,
          ),
        );
      }
    });
  });
}

function readCredentialFile(filePath) {
  if (!existsSync(filePath)) return { exists: false, raw: "", mode: null };
  const raw = readFileSync(filePath, "utf8");
  const mode =
    process.platform === "win32"
      ? null
      : (statSync(filePath).mode & 0o777).toString(8).padStart(3, "0");
  return { exists: true, raw, mode };
}

/**
 * One complete first-run → relaunch cycle against a fresh userData directory.
 * `forcePlaintext` is passed only as an env flag to the main process's smoke code.
 */
async function runProfile({ label, forcePlaintext }) {
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), `nutribuddy-setup-${label}-`),
  );
  const secretFile = path.join(userDataDir, "model-credentials.json");
  const baseEnv = forcePlaintext
    ? { NUTRIBUDDY_DESKTOP_SMOKE_FORCE_PLAINTEXT: "1" }
    : {};
  console.log(
    `desktop:smoke:setup: [${label}] isolated userData = ${userDataDir}`,
  );

  try {
    const first = await runElectron(
      {
        ...baseEnv,
        NUTRIBUDDY_DESKTOP_USER_DATA_DIR: userDataDir,
        NUTRIBUDDY_DESKTOP_SMOKE_SETUP: "1",
      },
      SETUP_OK,
      SETUP_FAIL,
    );
    const setupMarker = first.marker;
    const file = readCredentialFile(secretFile);
    const failures = [];

    if (!setupMarker.setup?.shown)
      failures.push("setup window was not shown on first run");
    if (!setupMarker.setup?.closed)
      failures.push("setup window stayed open after saving");
    if (setupMarker.setup?.configExposesKey !== false)
      failures.push("getConfig exposed the key to the renderer");
    if (setupMarker.main?.windows !== 1)
      failures.push(`expected 1 main window, got ${setupMarker.main?.windows}`);
    if (!file.exists) failures.push(`credential file missing at ${secretFile}`);
    if (file.exists && file.mode !== null && file.mode !== "600") {
      failures.push(`credential file mode is ${file.mode}, expected 600`);
    }
    if (first.output.includes(FAKE_KEY))
      failures.push("launch output contained the plaintext API key");
    if (
      setupMarker.file?.containsPlaintext !== undefined &&
      setupMarker.file.containsPlaintext !== file.raw.includes(FAKE_KEY)
    ) {
      failures.push(
        "main-process plaintext check disagrees with the on-disk file",
      );
    }

    const encryption = setupMarker.storage?.encryption;
    const expectPlaintext = encryption === "plaintext-0600";
    if (forcePlaintext) {
      if (encryption !== "plaintext-0600") {
        failures.push(`forced fallback reported storage=${String(encryption)}`);
      }
      if (setupMarker.storage?.warning !== "encrypted-storage-unavailable") {
        failures.push(
          `forced fallback warning is ${String(setupMarker.storage?.warning)}`,
        );
      }
      if (!file.raw.includes(FAKE_KEY))
        failures.push(
          "forced fallback file does not contain the plaintext key",
        );
    } else if (!expectPlaintext && file.raw.includes(FAKE_KEY)) {
      failures.push("encrypted credential file contains the plaintext API key");
    }

    if (failures.length > 0) {
      fail(
        JSON.stringify({
          label,
          phase: "first-run",
          failures,
          setupMarker,
          file: {
            exists: file.exists,
            mode: file.mode,
            containsPlaintext: file.raw.includes(FAKE_KEY),
          },
        }),
      );
      return null;
    }
    console.log(
      `desktop:smoke:setup: [${label}] first run OK — storage=${encryption} warning=${setupMarker.storage?.warning ?? "none"} ` +
        `fileMode=${file.mode ?? "n/a"} containsPlaintext=${file.raw.includes(FAKE_KEY)}`,
    );

    const second = await runElectron(
      {
        ...baseEnv,
        NUTRIBUDDY_DESKTOP_USER_DATA_DIR: userDataDir,
        NUTRIBUDDY_DESKTOP_SMOKE_SETUP_RELAUNCH: "1",
      },
      RELAUNCH_OK,
      RELAUNCH_FAIL,
    );
    const relaunchMarker = second.marker;
    if (relaunchMarker.setupShown !== false)
      failures.push("relaunch showed the setup window");
    if (!relaunchMarker.location?.startsWith("nutribuddy://app/")) {
      failures.push(`relaunch loaded ${relaunchMarker.location}`);
    }
    if (second.output.includes(FAKE_KEY))
      failures.push("relaunch output contained the plaintext API key");
    if (failures.length > 0) {
      fail(
        JSON.stringify({ label, phase: "relaunch", failures, relaunchMarker }),
      );
      return null;
    }

    return {
      label,
      encryption,
      warning: setupMarker.storage?.warning ?? null,
      fileMode: file.mode,
      containsPlaintext: file.raw.includes(FAKE_KEY),
      relaunchLocation: relaunchMarker.location,
    };
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
}

async function main() {
  // Phase 1: whatever the host safeStorage reports (WSL: weak basic_text
  // ciphertext). Phase 2: the documented plaintext fallback, forced via the
  // smoke-only unavailable adapter in desktop/main.ts.
  const normal = await runProfile({
    label: "host-storage",
    forcePlaintext: false,
  });
  if (!normal) return;
  const fallback = await runProfile({
    label: "forced-plaintext",
    forcePlaintext: true,
  });
  if (!fallback) return;

  console.log(
    `desktop:smoke:setup: PASS — host-storage=${normal.encryption} (plaintext=${normal.containsPlaintext}, mode=${normal.fileMode}) · ` +
      `forced-plaintext=${fallback.encryption} (plaintext=${fallback.containsPlaintext}, mode=${fallback.fileMode}) · ` +
      `both relaunches skipped setup`,
  );
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});

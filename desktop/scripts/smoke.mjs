#!/usr/bin/env node
// Headless smoke test for the Electron skeleton (RFC 0019 D1).
//
// Launches the real desktop main process in smoke mode, asserts that exactly one
// BrowserWindow is created, the preload bridge exists and is frozen, and that
// the process exits 0. WSL2 has no physical display; WSLg provides X0, so the
// script falls back to DISPLAY=:0 when the caller did not set one.
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, "..", "..");
const MAIN = path.join(ROOT, "desktop", "dist", "main.js");
const TIMEOUT_MS = 90_000;
const OK_MARKER = "NUTRIBUDDY_SMOKE_OK";
const FAIL_MARKER = "NUTRIBUDDY_SMOKE_FAIL";
const EXPECTED_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"))
      .version;
  } catch {
    return undefined;
  }
})();

function fail(message) {
  console.error(`desktop:smoke: FAIL — ${message}`);
  process.exitCode = 1;
}

if (!existsSync(MAIN)) {
  fail(
    `${path.relative(ROOT, MAIN)} is missing; run "npm run desktop:build" first.`,
  );
  process.exit(1);
}

const electronPath = require("electron");
if (typeof electronPath !== "string" || !existsSync(electronPath)) {
  fail(
    `Electron binary not found (resolved: ${String(electronPath)}). Is the "electron" devDependency installed?`,
  );
  process.exit(1);
}

// WSL2 + WSLg: X0 socket exists but DISPLAY is usually unset in non-login shells.
const display =
  process.env.DISPLAY || (existsSync("/tmp/.X11-unix/X0") ? ":0" : undefined);
if (!display) {
  console.warn(
    "desktop:smoke: no DISPLAY found and /tmp/.X11-unix/X0 is missing; attempting Electron anyway.",
  );
} else {
  console.log(`desktop:smoke: using DISPLAY=${display}`);
}

const env = { ...process.env };
if (display) env.DISPLAY = display;
env.NUTRIBUDDY_DESKTOP_SMOKE = "1";
// Never let an inherited ELECTRON_RUN_AS_NODE turn the app into a plain Node process.
delete env.ELECTRON_RUN_AS_NODE;

const args = ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", MAIN];
console.log(`desktop:smoke: ${electronPath} ${args.join(" ")}`);

const child = spawn(electronPath, args, {
  cwd: ROOT,
  env,
  stdio: ["ignore", "pipe", "pipe"],
});

let sawOk = false;
let sawFail = false;
let timedOut = false;
let stdout = "";
let stderr = "";

const timer = setTimeout(() => {
  timedOut = true;
  console.error(
    `desktop:smoke: timed out after ${TIMEOUT_MS} ms, terminating Electron.`,
  );
  child.kill("SIGKILL");
}, TIMEOUT_MS);

child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  stdout += chunk;
  process.stdout.write(chunk);
  if (stdout.includes(OK_MARKER)) sawOk = true;
});

child.stderr.setEncoding("utf8");
child.stderr.on("data", (chunk) => {
  stderr += chunk;
  process.stderr.write(chunk);
  if (stderr.includes(FAIL_MARKER)) sawFail = true;
});

child.on("error", (error) => {
  clearTimeout(timer);
  fail(`failed to spawn Electron: ${error.message}`);
  process.exit(1);
});

child.on("close", (code, signal) => {
  clearTimeout(timer);

  if (timedOut) {
    fail("Electron did not exit within the timeout.");
    return;
  }
  if (sawFail || stdout.includes(FAIL_MARKER)) {
    fail(
      "main process reported a smoke failure (see NUTRIBUDDY_SMOKE_FAIL above).",
    );
    return;
  }
  if (code !== 0) {
    fail(
      `Electron exited with code ${code}${signal ? ` (signal ${signal})` : ""}.`,
    );
    return;
  }
  if (!sawOk) {
    fail(`exit code was 0 but ${OK_MARKER} was never printed.`);
    return;
  }

  const line =
    stdout.split("\n").find((value) => value.includes(OK_MARKER)) ?? OK_MARKER;
  let marker;
  try {
    marker = JSON.parse(
      line.slice(line.indexOf(OK_MARKER) + OK_MARKER.length).trim(),
    );
  } catch {
    fail(`could not parse the ${OK_MARKER} payload: ${line.trim()}`);
    return;
  }

  if (marker.windows !== 1) {
    fail(`expected 1 window in marker, got ${String(marker.windows)}.`);
    return;
  }
  if (EXPECTED_VERSION && marker.bridgeVersion !== EXPECTED_VERSION) {
    fail(
      `bridge version "${String(marker.bridgeVersion)}" !== package.json version "${EXPECTED_VERSION}".`,
    );
    return;
  }

  console.log(`desktop:smoke: PASS — ${line.trim()}`);
});

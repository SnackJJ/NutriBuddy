#!/usr/bin/env node
// Protocol/streaming smoke test for the desktop surface (RFC 0019 D3).
//
// Launches the real Electron main process in protocol-smoke mode and asks the
// renderer (via webContents.executeJavaScript) to:
//   1. load the exported UI from nutribuddy://app/index.html,
//   2. fetch static assets and an App Router RSC payload through the protocol,
//   3. fetch the NDJSON stream probe and record when each chunk arrives,
//   4. reach the real host routes through the protocol (/api/chat, /api/today → 401),
//   5. attempt a path traversal (must not leak package.json),
//   6. client-navigate to /chat/ and confirm the chat page mounted.
// A buffered stream would deliver every probe chunk in one read at the end; the
// timings printed below are the evidence that they do not.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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
const OK_MARKER = "NUTRIBUDDY_PROTOCOL_SMOKE_OK";
const FAIL_MARKER = "NUTRIBUDDY_PROTOCOL_SMOKE_FAIL";

function fail(message) {
  console.error(`desktop:smoke:protocol: FAIL — ${message}`);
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
    "desktop:smoke:protocol: no DISPLAY found and /tmp/.X11-unix/X0 is missing.",
  );
} else {
  console.log(`desktop:smoke:protocol: using DISPLAY=${display}`);
}

// The protocol smoke opens the real local database (D10c), so it must not touch
// the developer's own profile: run it against a throwaway userData directory.
const userDataDir = mkdtempSync(
  path.join(os.tmpdir(), "nutribuddy-protocol-smoke-"),
);
const env = {
  ...process.env,
  NUTRIBUDDY_DESKTOP_USER_DATA_DIR: userDataDir,
  NUTRIBUDDY_DESKTOP_SMOKE_PROTOCOL: "1",
  // Enables the diagnostic NDJSON endpoint in desktop/router.ts. A shipped build
  // has no such endpoint because this variable is not set there.
  NUTRIBUDDY_DESKTOP_STREAM_PROBE: "1",
};
process.on("exit", () => {
  rmSync(userDataDir, { recursive: true, force: true });
});
if (display) env.DISPLAY = display;
delete env.ELECTRON_RUN_AS_NODE;

const args = ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage", MAIN];
console.log(`desktop:smoke:protocol: ${electronPath} ${args.join(" ")}`);

const child = spawn(electronPath, args, {
  cwd: ROOT,
  env,
  stdio: ["ignore", "pipe", "pipe"],
});

let stdout = "";
let stderr = "";
let sawFail = false;
let timedOut = false;

const timer = setTimeout(() => {
  timedOut = true;
  console.error(
    `desktop:smoke:protocol: timed out after ${TIMEOUT_MS} ms, terminating Electron.`,
  );
  child.kill("SIGKILL");
}, TIMEOUT_MS);

child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  stdout += chunk;
  process.stdout.write(chunk);
  if (stdout.includes(FAIL_MARKER)) sawFail = true;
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
  if (timedOut) return fail("Electron did not exit within the timeout.");
  if (sawFail)
    return fail("main process reported a protocol smoke failure (see above).");
  if (code !== 0) {
    return fail(
      `Electron exited with code ${code}${signal ? ` (signal ${signal})` : ""}.`,
    );
  }

  const okLine = stdout.split("\n").find((line) => line.includes(OK_MARKER));
  if (!okLine)
    return fail(`exit code was 0 but ${OK_MARKER} was never printed.`);

  let marker;
  try {
    marker = JSON.parse(
      okLine.slice(okLine.indexOf(OK_MARKER) + OK_MARKER.length).trim(),
    );
  } catch {
    return fail(`could not parse the ${OK_MARKER} payload: ${okLine.trim()}`);
  }

  const frames = Array.isArray(marker.frames) ? marker.frames : [];
  if (frames.length < 3) {
    return fail(`expected >=3 NDJSON chunks, got ${frames.length}.`);
  }
  const first = frames[0];
  const last = frames[frames.length - 1];
  if (!(first < 300) || !(last - first >= 300)) {
    return fail(
      `stream looked buffered: frame times ${JSON.stringify(frames)}.`,
    );
  }

  console.log(
    `desktop:smoke:protocol: PASS — origin=${marker.origin} title="${marker.title}" scripts=${marker.scripts} cssRules=${marker.stylesheetRules} frames(ms)=${JSON.stringify(frames)} ` +
      `content-type=${marker.contentType} api.chat=${marker.api?.chat} api.today=${marker.api?.today} ` +
      `today=${JSON.stringify(marker.api?.todayFlash)} traversal=${marker.traversalStatus} nav=${marker.navigation?.pathname}`,
  );
});

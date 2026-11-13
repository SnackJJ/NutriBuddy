#!/usr/bin/env node
// Local-host end-to-end smoke for the desktop surface (RFC 0019 D10c).
//
// Phase 1 (success): a fresh userData directory, the real Electron main process,
// the real PGlite database (17 migrations), the real local HostPorts, and a
// scripted offline model adapter. The renderer drives:
//   utterance → write_proposal → proposal_confirm → /api/today
// through nutribuddy://app/api/chat, reading NDJSON frame by frame; the main
// process then asserts the local rows and that no Supabase env var is set.
//
// Phase 2 (failure): the same launch with `<userData>/db` pre-created as a regular
// file. Opening PGlite must fail with a readable message and a non-zero exit code.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(SCRIPT_DIR, "..", "..");
const MAIN = path.join(ROOT, "desktop", "dist", "main.js");
const UI_DIR = path.join(ROOT, "desktop", "ui-out");
const TIMEOUT_MS = 120_000;

const OK_MARKER = "NUTRIBUDDY_LOCAL_SMOKE_OK";
const FAIL_MARKER = "NUTRIBUDDY_LOCAL_SMOKE_FAIL";
const DB_FAIL_MARKER = "NUTRIBUDDY_LOCAL_DB_FAIL";

function fail(message) {
  console.error(`desktop:smoke:local: FAIL — ${message}`);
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
    "desktop:smoke:local: no DISPLAY found and /tmp/.X11-unix/X0 is missing.",
  );
} else {
  console.log(`desktop:smoke:local: using DISPLAY=${display}`);
}

function runElectron(userDataDir) {
  return new Promise((resolve, reject) => {
    const env = {
      ...process.env,
      NUTRIBUDDY_DESKTOP_USER_DATA_DIR: userDataDir,
      NUTRIBUDDY_DESKTOP_SMOKE_LOCAL: "1",
    };
    if (display) env.DISPLAY = display;
    delete env.ELECTRON_RUN_AS_NODE;

    const args = [
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      MAIN,
    ];
    const child = spawn(electronPath, args, {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      console.error(
        `desktop:smoke:local: timed out after ${TIMEOUT_MS} ms, terminating Electron.`,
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
      resolve({ code, signal, output: stdout + stderr });
    });
  });
}

function parseMarker(output, marker) {
  const line = output.split("\n").find((value) => value.includes(marker));
  if (!line) return null;
  try {
    return JSON.parse(line.slice(line.indexOf(marker) + marker.length).trim());
  } catch {
    return null;
  }
}

async function runSuccessPhase() {
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), "nutribuddy-local-smoke-"),
  );
  console.log(
    `desktop:smoke:local: [success] isolated userData = ${userDataDir}`,
  );
  try {
    const result = await runElectron(userDataDir);
    const failures = [];
    if (result.code !== 0) {
      failures.push(
        `Electron exited with code ${result.code}${result.signal ? ` (${result.signal})` : ""}`,
      );
    }
    if (result.output.includes(FAIL_MARKER))
      failures.push("main process reported a local smoke failure");
    if (
      /supabase/i.test(result.output) &&
      !result.output.includes('"supabaseEnvKeys":[]')
    ) {
      // Only the marker's own field may mention it; any real env leakage is a fail.
      const line =
        result.output.split("\n").find((value) => value.includes(OK_MARKER)) ??
        "";
      if (!line.includes('"supabaseEnvKeys":[]'))
        failures.push("Supabase-related output detected");
    }

    const marker = parseMarker(result.output, OK_MARKER);
    if (!marker) failures.push(`no ${OK_MARKER} marker`);
    if (marker) {
      if (typeof marker.migrationMs !== "number" || marker.migrationMs < 0) {
        failures.push("migrationMs missing");
      }
      if (!(marker.utterance?.frames >= 3)) {
        failures.push(
          `expected >=3 NDJSON frames, got ${String(marker.utterance?.frames)}`,
        );
      }
      if (!Array.isArray(marker.utterance?.arrivals))
        failures.push("frame arrivals missing");
      if (!(marker.utterance?.frameSpreadMs >= 250)) {
        failures.push(
          `frames arrived within ${String(marker.utterance?.frameSpreadMs)}ms (looks buffered)`,
        );
      }
      if (marker.proposal?.kcal !== 330)
        failures.push(`proposal kcal ${String(marker.proposal?.kcal)}`);
      if (marker.today?.consumedKcal !== 330)
        failures.push(`today kcal ${String(marker.today?.consumedKcal)}`);
      if (marker.today?.mealCount !== 1)
        failures.push(`today mealCount ${String(marker.today?.mealCount)}`);
      if (marker.db?.mealRows !== 1)
        failures.push(`meal_logs rows ${String(marker.db?.mealRows)}`);
      if (!(marker.db?.turnRows >= 2))
        failures.push(`turns rows ${String(marker.db?.turnRows)}`);
      if (marker.db?.proposalStatus !== "committed") {
        failures.push(`proposal status ${String(marker.db?.proposalStatus)}`);
      }
      if (
        !Array.isArray(marker.supabaseEnvKeys) ||
        marker.supabaseEnvKeys.length !== 0
      ) {
        failures.push(
          `Supabase env vars set: ${JSON.stringify(marker.supabaseEnvKeys)}`,
        );
      }
      if (!(marker.modelCalls >= 2))
        failures.push(`scripted model calls ${String(marker.modelCalls)}`);
    }
    if (!existsSync(path.join(userDataDir, "db")))
      failures.push("database directory missing");

    if (failures.length > 0) {
      fail(JSON.stringify({ phase: "success", failures, marker }));
      return null;
    }
    console.log(
      `desktop:smoke:local: success run OK — migrations=${String(marker.migrationsApplied)} ` +
        `dbOpenMs=${String(marker.migrationMs)} frames=${String(marker.utterance.frames)} ` +
        `spreadMs=${String(marker.utterance.frameSpreadMs)} arrivals=${JSON.stringify(marker.utterance.arrivals)} mealRows=${String(marker.db.mealRows)} ` +
        `turnRows=${String(marker.db.turnRows)} supabaseEnv=${marker.supabaseEnvKeys.length}`,
    );
    return marker;
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
}

async function runFailurePhase() {
  const userDataDir = mkdtempSync(
    path.join(os.tmpdir(), "nutribuddy-local-broken-"),
  );
  console.log(
    `desktop:smoke:local: [failure] isolated userData = ${userDataDir}`,
  );
  try {
    // A regular file where the PGlite data directory should be: open must fail.
    writeFileSync(path.join(userDataDir, "db"), "not a database directory");
    const result = await runElectron(userDataDir);
    const failures = [];
    if (result.code === 0)
      failures.push("broken database should exit non-zero");
    if (!result.output.includes(DB_FAIL_MARKER))
      failures.push(`missing ${DB_FAIL_MARKER} marker`);

    const line = result.output
      .split("\n")
      .find((value) => value.includes(DB_FAIL_MARKER));
    let message = null;
    if (line) {
      try {
        message = JSON.parse(
          line
            .slice(line.indexOf(DB_FAIL_MARKER) + DB_FAIL_MARKER.length)
            .trim(),
        ).message;
      } catch {
        failures.push("could not parse the DB failure payload");
      }
    }
    if (typeof message !== "string" || message.trim().length === 0) {
      failures.push("database failure message is empty");
    } else if (message === "[object Object]") {
      failures.push(
        "database failure message is not readable ([object Object])",
      );
    } else if (!message.includes("无法打开本地数据库")) {
      failures.push(
        "database failure message is missing the actionable sentence",
      );
    }

    if (failures.length > 0) {
      fail(
        JSON.stringify({
          phase: "failure",
          failures,
          exitCode: result.code,
          message,
        }),
      );
      return null;
    }
    console.log(
      `desktop:smoke:local: failure run OK — exit=${result.code} message="${String(message).slice(0, 120)}"`,
    );
    return { message };
  } finally {
    rmSync(userDataDir, { recursive: true, force: true });
  }
}

async function main() {
  const success = await runSuccessPhase();
  if (!success) return;
  const failure = await runFailurePhase();
  if (!failure) return;
  console.log(
    `desktop:smoke:local: PASS — full local turn (frame-by-frame NDJSON, meal+turns committed, no Supabase env) ` +
      `and readable migration failure path`,
  );
}

main().catch((error) => {
  fail(error instanceof Error ? error.message : String(error));
});

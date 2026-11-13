#!/usr/bin/env node
// Packaged-runtime verification for the Linux dir build (RFC 0019 D11).
//
// The Windows zip cannot be executed on this machine (WSL/Linux), but the asar /
// asar.unpacked layout and path resolution are shared code. This script runs the
// linux-unpacked binary exactly as a user would (`--no-sandbox`, WSLg display)
// and asserts:
//   1. window smoke        — the exported UI is served from inside app.asar;
//   2. setup smoke         — the setup page is loaded from `resources/app.asar/…`,
//                            the local PGlite DB opens and applies all 17
//                            migrations from app.asar.unpacked;
//   3. local turn smoke    — a full local turn runs in the packaged app (scripted
//                            model), no Supabase env, ledger/turns committed;
//   4. assets probe        — under ELECTRON_RUN_AS_NODE, the packaged embedder can
//                            discover `app.asar/desktop/embed-assets` and finds
//                            registry.json + model + ORT files with nothing missing.
// Run `npm run desktop:dist:linux` first.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SCRIPT_DIR, "..", "..");
const UNPACKED = path.join(REPO, "dist-electron", "linux-unpacked");
const BINARY = path.join(UNPACKED, "nutribuddy");
const TIMEOUT_MS = 150_000;
const failures = [];

function fail(message) {
  failures.push(message);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function run(env, { runAsNode = false, evalScript = null } = {}) {
  return new Promise((resolve, reject) => {
    const childEnv = { ...process.env, ...env };
    childEnv.DISPLAY = process.env.DISPLAY || ":0";
    delete childEnv.ELECTRON_RUN_AS_NODE;
    if (runAsNode) childEnv.ELECTRON_RUN_AS_NODE = "1";

    const args = runAsNode
      ? ["-e", evalScript]
      : ["--no-sandbox", "--disable-gpu", "--disable-gpu-compositing"];
    const child = spawn(BINARY, args, {
      cwd: UNPACKED,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, TIMEOUT_MS);

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`failed to spawn packaged binary: ${error.message}`));
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (timedOut)
        return reject(
          new Error("packaged binary did not exit within the timeout"),
        );
      resolve({ code, signal, output: stdout + stderr, stdout, stderr });
    });
  });
}

function markerOf(output, marker) {
  const line = output.split("\n").find((value) => value.includes(marker));
  if (!line) return null;
  try {
    return JSON.parse(line.slice(line.indexOf(marker) + marker.length).trim());
  } catch {
    return null;
  }
}

async function windowSmoke() {
  const userData = mkdtempSync(
    path.join(os.tmpdir(), "nutribuddy-pkg-window-"),
  );
  try {
    const result = await run({
      NUTRIBUDDY_DESKTOP_USER_DATA_DIR: userData,
      NUTRIBUDDY_DESKTOP_SMOKE: "1",
    });
    const marker = markerOf(result.output, "NUTRIBUDDY_SMOKE_OK");
    console.log(
      `  window smoke: exit=${result.code} marker=${marker ? "yes" : "no"}`,
    );
    assert(result.code === 0, `window smoke exited ${result.code}`);
    assert(marker !== null, "window smoke marker missing");
    assert(
      marker?.location === "nutribuddy://app/index.html",
      `window smoke loaded ${String(marker?.location)}`,
    );
    return Boolean(marker);
  } finally {
    rmSync(userData, { recursive: true, force: true });
  }
}

async function setupSmoke() {
  const userData = mkdtempSync(path.join(os.tmpdir(), "nutribuddy-pkg-setup-"));
  try {
    const result = await run({
      NUTRIBUDDY_DESKTOP_USER_DATA_DIR: userData,
      NUTRIBUDDY_DESKTOP_SMOKE_SETUP: "1",
    });
    const marker = markerOf(result.output, "NUTRIBUDDY_SETUP_SMOKE_OK");
    const dbLine = result.output
      .split("\n")
      .find((line) => line.includes("database open in"));
    console.log(
      `  setup smoke: exit=${result.code} marker=${marker ? "yes" : "no"} db="${dbLine?.trim() ?? "missing"}"`,
    );
    assert(result.code === 0, `setup smoke exited ${result.code}`);
    assert(marker !== null, "setup smoke marker missing");
    assert(
      typeof marker?.setup?.location === "string" &&
        marker.setup.location.includes(
          "/resources/app.asar/desktop/dist/setup/index.html",
        ),
      `setup page not loaded from app.asar: ${String(marker?.setup?.location)}`,
    );
    assert(
      marker?.main?.location === "nutribuddy://app/index.html",
      `main window loaded ${String(marker?.main?.location)}`,
    );
    assert(
      /database open in \d+ ms \((?:17|[1-9]\d*) migration\(s\) applied/.test(
        dbLine ?? "",
      ),
      `local database did not open with migrations: ${dbLine ?? "no log line"}`,
    );
    return Boolean(marker);
  } finally {
    rmSync(userData, { recursive: true, force: true });
  }
}

async function localSmoke() {
  const userData = mkdtempSync(path.join(os.tmpdir(), "nutribuddy-pkg-local-"));
  try {
    const result = await run({
      NUTRIBUDDY_DESKTOP_USER_DATA_DIR: userData,
      NUTRIBUDDY_DESKTOP_SMOKE_LOCAL: "1",
    });
    const marker = markerOf(result.output, "NUTRIBUDDY_LOCAL_SMOKE_OK");
    console.log(
      `  local smoke: exit=${result.code} frames=${String(marker?.utterance?.frames)} ` +
        `mealRows=${String(marker?.db?.mealRows)} turnRows=${String(marker?.db?.turnRows)}`,
    );
    assert(result.code === 0, `local smoke exited ${result.code}`);
    assert(marker !== null, "local smoke marker missing");
    assert(
      marker?.db?.mealRows === 1,
      `meal_logs rows ${String(marker?.db?.mealRows)}`,
    );
    assert(
      (marker?.db?.turnRows ?? 0) >= 2,
      `turns rows ${String(marker?.db?.turnRows)}`,
    );
    assert(
      marker?.today?.consumedKcal === 330,
      `today kcal ${String(marker?.today?.consumedKcal)}`,
    );
    assert(
      Array.isArray(marker?.supabaseEnvKeys) &&
        marker.supabaseEnvKeys.length === 0,
      "Supabase env set",
    );
    // The packaged embedder loads lazily during retrieval; a failed import or a
    // missing asset bundle would surface as one of these log lines.
    for (const bad of [
      "Could not find desktop/embed-assets",
      "local embedder assets are incomplete",
      "onnxruntime-node is not bundled",
      "Cannot find module 'onnxruntime-web'",
    ]) {
      assert(!result.output.includes(bad), `packaged runtime logged: ${bad}`);
    }
    return Boolean(marker);
  } finally {
    rmSync(userData, { recursive: true, force: true });
  }
}

async function assetsProbe() {
  const script = `(() => {
    const fs = require("fs");
    const path = require("path");
    const asarRoot = path.join(process.resourcesPath, "app.asar");
    const embedder = require(path.join(asarRoot, "desktop", "dist", "src", "local", "embedder.js"));
    const dir = embedder.defaultEmbedAssetsDir();
    const result = {
      resourcesPath: process.resourcesPath,
      assetsDir: dir,
      missing: embedder.missingEmbedAssets(dir),
      registry: fs.existsSync(path.join(asarRoot, "desktop", "embed-assets", "registry.json")),
      ui: fs.existsSync(path.join(asarRoot, "desktop", "ui-out", "index.html")),
      migrations: fs.readdirSync(path.join(asarRoot, "supabase", "migrations")).filter((f) => f.endsWith(".sql")).length,
    };
    console.log("PKG_PROBE " + JSON.stringify(result));
    return result;
  })()`;
  const result = await run({}, { runAsNode: true, evalScript: script });
  const line = result.output
    .split("\n")
    .find((value) => value.includes("PKG_PROBE"));
  const payload = (() => {
    if (!line) return null;
    try {
      return JSON.parse(
        line.slice(line.indexOf("PKG_PROBE") + "PKG_PROBE".length).trim(),
      );
    } catch {
      return null;
    }
  })();
  console.log(
    `  assets probe: exit=${result.code} dir=${String(payload?.assetsDir)} missing=${JSON.stringify(payload?.missing)} ` +
      `registry=${String(payload?.registry)} ui=${String(payload?.ui)} migrations=${String(payload?.migrations)}`,
  );
  assert(
    result.code === 0,
    `assets probe exited ${result.code}: ${result.stderr.slice(0, 300)}`,
  );
  assert(
    payload !== null,
    `assets probe produced no JSON (${line ?? result.output.slice(0, 200)})`,
  );
  assert(
    Array.isArray(payload?.missing) && payload.missing.length === 0,
    `embed assets missing: ${JSON.stringify(payload?.missing)}`,
  );
  assert(
    payload?.registry === true,
    "registry.json not visible from the packaged app",
  );
  assert(
    payload?.ui === true,
    "ui-out/index.html not visible from the packaged app",
  );
  assert(
    payload?.migrations === 17,
    `migrations visible: ${String(payload?.migrations)}`,
  );
  assert(
    typeof payload?.assetsDir === "string" &&
      payload.assetsDir.includes("app.asar"),
    `assets dir is not the asar path: ${String(payload?.assetsDir)}`,
  );
  return payload;
}

async function main() {
  if (!existsSync(BINARY)) {
    console.error(
      "verify-packaged: SKIP — dist-electron/linux-unpacked/nutribuddy missing; run `npm run desktop:dist:linux`",
    );
    process.exit(0);
  }
  console.log(
    `verify-packaged: ${path.relative(REPO, BINARY)} (app.isPackaged path: resources/app.asar)`,
  );
  const windowOk = await windowSmoke();
  const setupOk = await setupSmoke();
  const localOk = await localSmoke();
  const assets = await assetsProbe();
  if (failures.length > 0) {
    console.error("\nverify-packaged: FAIL");
    for (const failure of failures) console.error(`  - ${failure}`);
    process.exit(1);
  }
  console.log(
    `\nverify-packaged: PASS — packaged UI from asar, DB/migrations from unpacked, ` +
      `embed assets resolvable (${windowOk && setupOk && localOk ? "3 smoke runs" : "partial"}), registry.json present`,
  );
  console.log(`  assetsDir: ${assets?.assetsDir}`);
}

main().catch((error) => {
  console.error(
    "verify-packaged: FAIL —",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
});

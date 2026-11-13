#!/usr/bin/env node
// Build the static renderer for the desktop surface (RFC 0019 D3).
//
// The Next app under app/ cannot be exported as-is: app/api/* are route handlers
// and `output: "export"` refuses them. This script stages a copy of the UI
// sources inside the repo, deletes app/api, builds with next.desktop.config.mjs
// (copied in as next.config.mjs so the root config is untouched), and publishes
// the exported tree to desktop/ui-out.
//
// The stage must live inside the repo: Node/webpack resolve node_modules by
// walking up from the project directory, so desktop/.ui-stage finds the repo's
// node_modules without a symlink (which needs Developer Mode on Windows).
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(SCRIPT_DIR, "..");
const ROOT = path.resolve(DESKTOP, "..");
const STAGE = path.join(DESKTOP, ".ui-stage");
const OUT = path.join(STAGE, "out");
const UI_OUT = path.join(DESKTOP, "ui-out");
const KEEP_STAGE = process.argv.includes("--keep");

const COPY = [
  "app",
  "src",
  "public",
  "tsconfig.json",
  "next-env.d.ts",
  "tailwind.config.ts",
  "postcss.config.mjs",
  "package.json",
];

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files;
}

function fail(message) {
  console.error(`desktop:stage: FAIL — ${message}`);
  console.error(`desktop:stage: staging tree kept for inspection: ${STAGE}`);
  process.exit(1);
}

function prepareStage() {
  rmSync(STAGE, { recursive: true, force: true });
  mkdirSync(STAGE, { recursive: true });

  for (const entry of COPY) {
    const source = path.join(ROOT, entry);
    if (!existsSync(source)) fail(`missing source entry "${entry}"`);
    cpSync(source, path.join(STAGE, entry), { recursive: true });
  }

  // `next build` reads next.config.mjs from the project directory.
  cpSync(
    path.join(ROOT, "next.desktop.config.mjs"),
    path.join(STAGE, "next.config.mjs"),
  );

  // The whole point of staging: route handlers cannot be statically exported.
  rmSync(path.join(STAGE, "app", "api"), { recursive: true, force: true });
  if (existsSync(path.join(STAGE, "app", "api")))
    fail("app/api survived staging removal");
}

function runNextBuild() {
  const nextBin = path.join(
    ROOT,
    "node_modules",
    "next",
    "dist",
    "bin",
    "next",
  );
  if (!existsSync(nextBin))
    fail("next is not installed (node_modules/next missing)");

  const started = Date.now();
  const result = spawnSync(process.execPath, [nextBin, "build"], {
    cwd: STAGE,
    stdio: "inherit",
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" },
  });
  if (result.error) fail(`could not start next build: ${result.error.message}`);
  if (result.status !== 0) fail(`next build exited with ${result.status}`);
  if (!existsSync(path.join(OUT, "index.html")))
    fail("next build produced no out/index.html");
  console.log(
    `desktop:stage: next build finished in ${((Date.now() - started) / 1000).toFixed(1)}s`,
  );
}

function assertNoApiRoutes() {
  const exported = walk(OUT);
  const apiEntries = exported.filter((file) => {
    const relative = path.relative(OUT, file).split(path.sep);
    return relative.includes("api");
  });
  if (apiEntries.length > 0) {
    fail(
      `exported tree still contains ${apiEntries.length} api path(s), e.g. ${path.relative(OUT, apiEntries[0])}`,
    );
  }
  console.log(
    `desktop:stage: verified exported tree has no api/ path (${exported.length} files)`,
  );
}

function publish() {
  rmSync(UI_OUT, { recursive: true, force: true });
  // rename() is atomic and cheap while both paths are on the same filesystem;
  // fall back to a copy when a Windows volume boundary forces it.
  try {
    renameSync(OUT, UI_OUT);
  } catch {
    cpSync(OUT, UI_OUT, { recursive: true });
  }
  const files = walk(UI_OUT).length;
  const bytes = walk(UI_OUT).reduce(
    (sum, file) => sum + statSync(file).size,
    0,
  );
  console.log(
    `desktop:stage: published ${files} files (${(bytes / 1024 / 1024).toFixed(2)} MiB) → ${path.relative(ROOT, UI_OUT)}`,
  );
}

try {
  prepareStage();
  runNextBuild();
  assertNoApiRoutes();
  publish();
  if (!KEEP_STAGE) rmSync(STAGE, { recursive: true, force: true });
} catch (error) {
  console.error(
    "desktop:stage: failed —",
    error instanceof Error ? error.message : error,
  );
  console.error(`desktop:stage: staging tree kept for inspection: ${STAGE}`);
  process.exit(1);
}

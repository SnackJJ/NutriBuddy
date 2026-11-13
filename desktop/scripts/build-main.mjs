#!/usr/bin/env node
// Compile the Electron main/preload processes and the host-route graph they use.
//
// Why a staging copy instead of a plain `tsc -p`:
//   router.ts imports `@/host/routes/*` (the same functions the Next adapters
//   call), and those modules import `@/harness/*`, `@/lib/*`. TypeScript resolves
//   the `@/*` alias for type checking but does NOT rewrite the emitted
//   `require("@/…")` specifiers; Node has no notion of the Next alias. So this
//   script copies the source graph into desktop/.build-main, rewrites every
//   `@/x` specifier to a relative path, and compiles that tree to desktop/dist.
//
// Why the stage lives inside the repo: Node resolves `node_modules` by walking up
// from the importing file, so desktop/.build-main/src/… still finds
// <repo>/node_modules. No symlinks, which matters on Windows where creating them
// needs Developer Mode.
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(SCRIPT_DIR, "..");
const ROOT = path.resolve(DESKTOP, "..");
const STAGE = path.join(DESKTOP, ".build-main");
const DIST = path.join(DESKTOP, "dist");
const ENTRY_FILES = [
  "main.ts",
  "router.ts",
  "smoke.ts",
  "secrets.ts",
  "preload.ts",
  "setup/preload.ts",
];
/** Non-TypeScript files the setup window loads from dist/setup/. */
const SETUP_ASSETS = ["index.html", "setup.css", "setup.js"];

/** `from "@/x"`, `import("@/x")`, `require("@/x")` — keeps the quote style. */
const ALIAS_SPECIFIER =
  /(\bfrom\s+|import\s*\(\s*|require\s*\(\s*)(["'])@\/([^"']+)\2/g;

/**
 * `import.meta` is legal in the ESM sources but not in the CommonJS build.
 * The two uses in the compiled graph are path anchors:
 *   dirname(fileURLToPath(import.meta.url))  → __dirname
 *   import.meta.dirname                      → __dirname
 * Rewriting the anchor keeps `defaultMigrationsDir()`'s upward walk working
 * from desktop/dist/src/local/db (dev) and from the packaged asar (D11 packs
 * supabase/migrations alongside dist).
 */
function rewriteImportMeta(source) {
  return source
    .replace(
      /dirname\(\s*fileURLToPath\(\s*import\.meta\.url\s*\)\s*\)/g,
      "__dirname",
    )
    .replace(/import\.meta\.dirname/g, "__dirname")
    .replace(/import\.meta\.url/g, "__filename");
}

function walk(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else files.push(full);
  }
  return files;
}

function rewriteAliases(file) {
  const source = readFileSync(file, "utf8");
  const dir = path.dirname(file);
  const rewritten = rewriteImportMeta(source).replace(
    ALIAS_SPECIFIER,
    (_match, prefix, _quote, specifier) => {
      let relative = path.relative(dir, path.join(STAGE, "src", specifier));
      relative = relative.split(path.sep).join("/");
      if (!relative.startsWith(".")) relative = "./" + relative;
      return `${prefix}"${relative}"`;
    },
  );
  if (rewritten !== source) writeFileSync(file, rewritten);
  return rewritten !== source;
}

function prepareStage() {
  rmSync(STAGE, { recursive: true, force: true });
  mkdirSync(STAGE, { recursive: true });

  for (const entry of ENTRY_FILES) {
    const destination = path.join(STAGE, entry);
    mkdirSync(path.dirname(destination), { recursive: true });
    cpSync(path.join(DESKTOP, entry), destination);
  }

  // The source graph only needs executable modules; test files would drag in
  // vitest types that are not part of this compiler project.
  cpSync(path.join(ROOT, "src"), path.join(STAGE, "src"), {
    recursive: true,
    filter: (source) => !/\.(test|spec)\.tsx?$/.test(source),
  });

  let rewritten = 0;
  for (const file of walk(STAGE)) {
    if (file.endsWith(".ts") || file.endsWith(".tsx")) {
      if (rewriteAliases(file)) rewritten += 1;
    }
  }
  console.log(
    `desktop:build: staged ${ENTRY_FILES.length} entry files + src/ (${rewritten} alias rewrites) → ${path.relative(ROOT, STAGE)}`,
  );
}

function compile() {
  rmSync(DIST, { recursive: true, force: true });
  const tsc = path.join(ROOT, "node_modules", "typescript", "bin", "tsc");
  if (!existsSync(tsc)) {
    console.error(
      "desktop:build: typescript is not installed (node_modules/typescript missing).",
    );
    process.exit(1);
  }
  const result = spawnSync(
    process.execPath,
    [tsc, "-p", path.join(DESKTOP, "tsconfig.desktop.json")],
    { cwd: ROOT, stdio: "inherit" },
  );
  if (result.error) {
    console.error(
      `desktop:build: failed to start tsc: ${result.error.message}`,
    );
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(
      "desktop:build: tsc failed; the staging tree was kept for inspection at " +
        path.relative(ROOT, STAGE),
    );
    process.exit(result.status ?? 1);
  }
  // tsc emits modules only; the setup window is a plain HTML/CSS/JS page, so its
  // assets are copied next to the compiled setup/preload.js.
  const setupDist = path.join(DIST, "setup");
  mkdirSync(setupDist, { recursive: true });
  for (const asset of SETUP_ASSETS) {
    cpSync(path.join(DESKTOP, "setup", asset), path.join(setupDist, asset));
  }

  const entry = path.join(DIST, "main.js");
  if (!existsSync(entry)) {
    console.error(
      `desktop:build: tsc produced no ${path.relative(ROOT, entry)}.`,
    );
    process.exit(1);
  }
  const emitted = walk(DIST).length;
  const totalBytes = walk(DIST).reduce(
    (sum, file) => sum + statSync(file).size,
    0,
  );
  console.log(
    `desktop:build: tsc emitted ${emitted} files (${Math.round(totalBytes / 1024)} KiB) → ${path.relative(ROOT, DIST)}`,
  );
}

try {
  prepareStage();
  compile();
} catch (error) {
  console.error(
    "desktop:build: failed —",
    error instanceof Error ? error.message : error,
  );
  process.exit(1);
}

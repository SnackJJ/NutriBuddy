#!/usr/bin/env node
// Verify the packaged desktop layout (RFC 0019 D11).
//
// Reads dist-electron/ after `desktop:dist` / `desktop:dist:linux` and asserts:
//   * app.asar contains the compiled main, exported UI, setup assets and stubs;
//   * onnxruntime-node is a 3-file stub — no native `.node`, no 548 MB tree;
//   * sharp is stubbed too (WSL-installed native binaries must not ship);
//   * desktop/embed-assets (incl. registry.json) and supabase/migrations are in
//     app.asar.unpacked, together with PGlite wasm/data and the pgvector tarball;
//   * next/react and other cloud-only production deps are absent;
//   * the win zip contains app.asar and no onnxruntime-node package.
// Also prints sizes and a `unzip -l` summary.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const asar = require("@electron/asar");

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(SCRIPT_DIR, "..", "..");
const OUT = path.join(REPO, "dist-electron");
const failures = [];

function version() {
  try {
    return JSON.parse(readFileSync(path.join(REPO, "package.json"), "utf8"))
      .version;
  } catch {
    return "1.0.0";
  }
}

const ZIP = path.join(OUT, `NutriBuddy-${version()}-win-x64.zip`);

function fail(message) {
  failures.push(message);
}

function assert(condition, message) {
  if (!condition) fail(message);
}

function dirSize(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(full);
    else total += statSync(full).size;
  }
  return total;
}

function mib(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

function asarEntries(asarPath) {
  return asar
    .listPackage(asarPath)
    .map((entry) => entry.replace(/\\/g, "/").replace(/^\/+/, ""));
}

function verifyUnpacked(label, unpackedDir) {
  const asarPath = path.join(unpackedDir, "resources", "app.asar");
  const unpacked = path.join(unpackedDir, "resources", "app.asar.unpacked");
  console.log(`\n── ${label} ─────────────────────────────────────────────`);
  if (!existsSync(asarPath)) {
    fail(`${label}: missing resources/app.asar`);
    return;
  }
  const entries = asarEntries(asarPath);
  const has = (target) =>
    entries.some((entry) => entry === target || entry.startsWith(`${target}/`));

  assert(
    has("desktop/dist/main.js"),
    `${label}: app.asar missing desktop/dist/main.js`,
  );
  assert(
    has("desktop/dist/setup/index.html"),
    `${label}: app.asar missing setup assets`,
  );
  assert(
    has("desktop/ui-out/index.html"),
    `${label}: app.asar missing exported UI`,
  );
  assert(has("package.json"), `${label}: app.asar missing package.json`);

  const onnxEntries = entries.filter((entry) =>
    entry.startsWith("node_modules/onnxruntime-node"),
  );
  assert(onnxEntries.length > 0, `${label}: onnxruntime-node stub missing`);
  assert(
    onnxEntries.length <= 4,
    `${label}: onnxruntime-node has ${onnxEntries.length} entries (stub expected)`,
  );
  assert(
    !onnxEntries.some((entry) => entry.endsWith(".node")),
    `${label}: native .node file packaged under onnxruntime-node`,
  );
  assert(
    !entries.some((entry) =>
      entry.startsWith("node_modules/onnxruntime-node/bin/"),
    ),
    `${label}: onnxruntime-node bin/ directory packaged`,
  );
  const sharpEntries = entries.filter((entry) =>
    entry.startsWith("node_modules/sharp"),
  );
  assert(sharpEntries.length > 0, `${label}: sharp stub missing`);
  assert(
    sharpEntries.length <= 4,
    `${label}: sharp has ${sharpEntries.length} entries (stub expected)`,
  );

  for (const banned of [
    "node_modules/next/",
    "node_modules/@next/",
    "node_modules/react/",
    "node_modules/react-dom/",
    "node_modules/onnxruntime-node/bin/",
    "node_modules/onnxruntime-node/build/",
    "node_modules/sharp/build/",
    "node_modules/@img/",
    "node_modules/@huggingface/transformers/.cache/",
  ]) {
    assert(
      !entries.some((entry) => entry.startsWith(banned)),
      `${label}: packaged ${banned}`,
    );
  }
  assert(
    entries.some((entry) =>
      entry.startsWith("node_modules/onnxruntime-web/dist/"),
    ),
    `${label}: onnxruntime-web JS missing (embedder needs it)`,
  );

  const requiredUnpacked = [
    "desktop/embed-assets/manifest.json",
    "desktop/embed-assets/chunks.json",
    // D10d's evidence registry: without it the packaged pinned set / citation
    // registry cannot be built.
    "desktop/embed-assets/registry.json",
    "desktop/embed-assets/model/Supabase/gte-small/config.json",
    "desktop/embed-assets/model/Supabase/gte-small/tokenizer.json",
    "desktop/embed-assets/model/Supabase/gte-small/tokenizer_config.json",
    "desktop/embed-assets/model/Supabase/gte-small/onnx/model_quantized.onnx",
    "desktop/embed-assets/ort/ort-wasm-simd-threaded.mjs",
    "desktop/embed-assets/ort/ort-wasm-simd-threaded.wasm",
    "supabase/migrations/0001_user_profile.sql",
    "node_modules/@electric-sql/pglite/dist/pglite.wasm",
    "node_modules/@electric-sql/pglite/dist/initdb.wasm",
    "node_modules/@electric-sql/pglite/dist/pglite.data",
    "node_modules/@electric-sql/pglite-pgvector/dist/vector.tar.gz",
  ];
  for (const relative of requiredUnpacked) {
    assert(
      existsSync(path.join(unpacked, relative)),
      `${label}: app.asar.unpacked missing ${relative}`,
    );
  }
  const migrationCount = readdirSync(
    path.join(unpacked, "supabase/migrations"),
  ).filter((name) => name.endsWith(".sql")).length;
  assert(
    migrationCount === 17,
    `${label}: ${migrationCount} migrations unpacked, expected 17`,
  );

  // chunks.json is the vector payload the manifest describes. Both are required,
  // and a count mismatch means the release assets came from different runs.
  const embedManifest = JSON.parse(
    readFileSync(
      path.join(unpacked, "desktop/embed-assets/manifest.json"),
      "utf8",
    ),
  );
  const embedChunks = JSON.parse(
    readFileSync(
      path.join(unpacked, "desktop/embed-assets/chunks.json"),
      "utf8",
    ),
  );
  assert(Array.isArray(embedChunks), `${label}: chunks.json is not an array`);
  assert(embedChunks.length > 0, `${label}: chunks.json is empty`);
  assert(
    Number.isInteger(embedManifest.chunkCount) &&
      embedManifest.chunkCount === embedChunks.length,
    `${label}: manifest.chunkCount=${String(embedManifest.chunkCount)} != chunks.length=${String(embedChunks.length)}`,
  );
  assert(
    embedManifest.dimensions === 384,
    `${label}: manifest.dimensions=${String(embedManifest.dimensions)}, expected 384`,
  );

  // No native addon may ship at all: the desktop runtime uses PGlite WASM and
  // onnxruntime-web, and a `.node` binary would also be platform-specific.
  const nativeBinaries = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".node")) nativeBinaries.push(full);
    }
  };
  walk(unpacked);
  assert(
    nativeBinaries.length === 0,
    `${label}: native .node binary in unpacked tree: ${nativeBinaries.slice(0, 3).join(", ")}`,
  );
  assert(
    !entries.some((entry) => entry.endsWith(".node")),
    `${label}: app.asar contains a .node native module`,
  );

  const asarBytes = statSync(asarPath).size;
  const unpackedBytes = dirSize(unpacked);
  console.log(
    `  app.asar              ${mib(asarBytes)} (${entries.length} entries)`,
  );
  console.log(`  app.asar.unpacked     ${mib(unpackedBytes)}`);
  console.log(
    `  embed-assets          ${mib(dirSize(path.join(unpacked, "desktop/embed-assets")))} ` +
      `(chunks=${embedChunks.length}/manifest=${String(embedManifest.chunkCount)}, registry.json, model, ort)`,
  );
  console.log(
    `  migrations            ${migrationCount} files, ${mib(dirSize(path.join(unpacked, "supabase/migrations")))}`,
  );
  console.log(
    `  onnxruntime-node      ${onnxEntries.length} stub entries, 0 native binaries`,
  );
  console.log(`  sharp                 ${sharpEntries.length} stub entries`);
  console.log(
    `  electron runtime      ${mib(dirSize(unpackedDir) - asarBytes - unpackedBytes)}`,
  );
}

const unpackedLabels = ["win-unpacked", "linux-unpacked"];
for (const label of unpackedLabels) {
  const dir = path.join(OUT, label);
  if (existsSync(dir)) verifyUnpacked(label, dir);
  else if (label === "win-unpacked")
    fail("dist-electron/win-unpacked is missing; run `npm run desktop:dist`");
  else
    console.log(
      "\n(linux-unpacked absent; run `npm run desktop:dist:linux` for the packaged startup check)",
    );
}

if (existsSync(ZIP)) {
  const zipBytes = statSync(ZIP).size;
  const listing = execFileSync("unzip", ["-l", ZIP], { encoding: "utf8" });
  const lines = listing.split("\n").filter((line) => line.trim().length > 0);
  const onnx = lines.filter((line) => /onnxruntime-node/.test(line));
  const native = lines
    .map((line) => line.trim().split(/\s+/).at(-1) ?? "")
    .filter((name) => name.endsWith(".node"));
  assert(
    onnx.length === 0,
    `win zip contains onnxruntime-node files: ${onnx.slice(0, 3).join(" | ")}`,
  );
  assert(
    native.length === 0,
    `win zip contains native .node binaries: ${native.slice(0, 3).join(" | ")}`,
  );
  for (const required of [
    "resources/app.asar",
    "resources/app.asar.unpacked/desktop/embed-assets/manifest.json",
    "resources/app.asar.unpacked/desktop/embed-assets/registry.json",
    "resources/app.asar.unpacked/desktop/embed-assets/chunks.json",
    "resources/app.asar.unpacked/desktop/embed-assets/model/Supabase/gte-small/onnx/model_quantized.onnx",
    "resources/app.asar.unpacked/desktop/embed-assets/ort/ort-wasm-simd-threaded.wasm",
    "resources/app.asar.unpacked/supabase/migrations/0001_user_profile.sql",
    "resources/app.asar.unpacked/node_modules/@electric-sql/pglite/dist/pglite.wasm",
  ]) {
    assert(
      lines.some((line) => line.includes(required)),
      `win zip missing ${required}`,
    );
  }
  console.log(`\nwin zip: ${path.relative(REPO, ZIP)} (${mib(zipBytes)})`);
  for (const line of lines
    .filter((line) =>
      /resources\/app\.asar$|app\.asar\.unpacked\/(desktop\/embed-assets\/(manifest|registry)|supabase\/migrations\/0001)|pglite\/dist\/pglite\.wasm|NutriBuddy\.exe/.test(
        line,
      ),
    )
    .slice(0, 12)) {
    console.log(`  ${line.trim()}`);
  }
} else {
  fail(`missing ${path.relative(REPO, ZIP)}; run \`npm run desktop:dist\``);
}

if (failures.length > 0) {
  console.error("\nverify-dist: FAIL");
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}
console.log(
  "\nverify-dist: PASS — asar + unpacked layout matches the runtime contract",
);

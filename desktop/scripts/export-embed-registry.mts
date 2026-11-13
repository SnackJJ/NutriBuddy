// Write the registry snapshot the desktop import needs when the committed
// corpus is not shipped with the app (packaged builds).
//
// `chunks.json` (D8) carries chunk rows + vectors; it does not carry document
// and section metadata, which `source_sections` (pinned set, citation registry)
// needs. This script derives that metadata from the same corpus with the same
// rules and writes `registry.json` next to the chunks.
//
// Usage: npx tsx desktop/scripts/export-embed-registry.mts [assetsDir]
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildRegistrySnapshot,
  REGISTRY_FILE,
} from "../../src/local/corpusImport";

const assetsDir = resolve(process.argv[2] ?? join("desktop", "embed-assets"));
const snapshot = buildRegistrySnapshot();

mkdirSync(assetsDir, { recursive: true });
writeFileSync(
  join(assetsDir, REGISTRY_FILE),
  `${JSON.stringify(snapshot)}\n`,
  "utf8",
);

console.log(
  `[embed-registry] ${snapshot.corpus.documents} documents, ` +
    `${snapshot.sections.length} sections, ${snapshot.corpus.chunks} chunks → ` +
    join(assetsDir, REGISTRY_FILE),
);

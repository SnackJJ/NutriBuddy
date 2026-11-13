// One migrated PGlite data directory, dumped once and cloned by later opens.
//
// A fresh `openLocalDatabase()` replays the prelude and every migration. Under
// a full vitest run many files do that at once, and the WASM startup plus the
// replay misses the 10s hook budget (`tests/local/ports.test.ts`). Building the
// schema once and loading the tarball skips the replay. The ledger still has
// to match the files on disk: a changed migration changes the path, so a stale
// tarball is never loaded.

import { createHash } from "node:crypto";
import { access, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadLocalMigrations } from "./migrations";

export function schemaSnapshotPath(migrationsDir?: string): string {
  const migrations = loadLocalMigrations(migrationsDir);
  const digest = createHash("sha256")
    .update(migrations.map((migration) => `${migration.version}:${migration.checksum}`).join("\n"))
    .digest("hex")
    .slice(0, 16);
  return join(tmpdir(), "nutribuddy-pglite-schema", `${digest}.tar`);
}

export async function loadSchemaSnapshotBlob(migrationsDir?: string): Promise<Blob | undefined> {
  try {
    const bytes = await readFile(schemaSnapshotPath(migrationsDir));
    return new Blob([new Uint8Array(bytes)]);
  } catch {
    return undefined;
  }
}

/** Dump a freshly migrated database. No-op when that digest is already on disk. */
export async function ensureSchemaSnapshot(): Promise<string> {
  const path = schemaSnapshotPath();
  try {
    await access(path);
    return path;
  } catch {
    // Built below.
  }
  const { openLocalDatabase } = await import("./client");
  const local = await openLocalDatabase({ fresh: true });
  try {
    const blob = await local.db.dumpDataDir();
    const bytes = Buffer.from(await blob.arrayBuffer());
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.tmp-${process.pid}`;
    await writeFile(temporary, bytes);
    await rename(temporary, path);
  } finally {
    await local.close();
  }
  return path;
}

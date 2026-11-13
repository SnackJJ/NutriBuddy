// Migration discovery for the local PGlite replay.
//
// The files under `supabase/migrations/` are the schema authority for both the
// cloud project and the desktop database. This module only *reads* them: order
// is the filename order, contents are checksummed so a changed file is refused
// instead of silently applied on top of the old schema.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** One migration file, loaded and fingerprinted. */
export interface LocalMigration {
  /** Filename without `.sql`; also the ledger primary key. */
  readonly version: string;
  readonly filename: string;
  readonly sql: string;
  /** sha256 of the file bytes, used to detect edits after application. */
  readonly checksum: string;
}

const MIGRATION_FILE_RE = /^\d{4}_[a-z0-9_]+\.sql$/;

/**
 * The replay order is lexicographic, which works because every file is
 * `NNNN_name.sql` (0012 was never created — the gap is deliberate, see
 * AGENTS.md).
 */
export function loadLocalMigrations(
  migrationsDir: string = defaultMigrationsDir(),
): LocalMigration[] {
  const filenames = readdirSync(migrationsDir)
    .filter((name) => MIGRATION_FILE_RE.test(name))
    .sort();

  if (filenames.length === 0) {
    throw new Error(`No migrations found in ${migrationsDir}`);
  }

  const seen = new Set<string>();
  return filenames.map((filename) => {
    const version = filename.slice(0, -".sql".length);
    if (seen.has(version)) {
      throw new Error(`Duplicate migration version: ${version}`);
    }
    seen.add(version);

    const sql = readFileSync(resolve(migrationsDir, filename), "utf8");
    return {
      version,
      filename,
      sql,
      checksum: createHash("sha256").update(sql, "utf8").digest("hex"),
    };
  });
}

/**
 * Locate `supabase/migrations`.
 *
 * Resolution order, because the same module runs from vitest, from the Electron
 * main process, and from a packaged app:
 *   1. `NUTRIBUDDY_MIGRATIONS_DIR` — explicit override (packaged desktop passes
 *      a path inside `resources/`).
 *   2. Walk up from *this module* looking for `supabase/migrations`. This is the
 *      authoritative layout anchor: a packaged app can be launched from any
 *      working directory (Start menu, a shortcut with a different cwd), and a
 *      cwd-based lookup would then replay some other `supabase/migrations` — or
 *      none. The desktop build rewrites `import.meta.dirname` to `__dirname`, so
 *      this walk works from `desktop/dist/src/local/db` too.
 *   3. `<cwd>/supabase/migrations` — dev convenience only, tried last: running
 *      from a checkout whose module-relative walk failed (e.g. a copied build
 *      tree) still works, and it can no longer shadow the module anchor.
 */
export function defaultMigrationsDir(): string {
  const override = process.env.NUTRIBUDDY_MIGRATIONS_DIR;
  if (override) {
    if (!existsSync(override)) {
      throw new Error(`NUTRIBUDDY_MIGRATIONS_DIR does not exist: ${override}`);
    }
    return override;
  }

  const moduleCandidates: string[] = [];
  let dir = dirname(fileURLToPath(import.meta.url));
  for (let depth = 0; depth < 8; depth += 1) {
    moduleCandidates.push(resolve(dir, "supabase/migrations"));
    dir = dirname(dir);
  }

  const devFallback = resolve(process.cwd(), "supabase/migrations");
  for (const candidate of [...moduleCandidates, devFallback]) {
    if (existsSync(candidate)) return candidate;
  }

  throw new Error(
    "Could not find supabase/migrations; pass migrationsDir explicitly",
  );
}

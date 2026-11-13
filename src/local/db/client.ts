// Open + initialise the local PGlite database (desktop composition root).
//
// One connection, one data directory. The session is left as the initialising
// superuser role: schema work and test seeding need it, and *runtime* queries
// must enter `withRole(db, "authenticated", …)` explicitly (see roles.ts). The
// baseline session settings — `search_path` and the fixed local subject — are
// applied here so a query that forgets them still fails closed (auth.uid() null
// → zero rows) rather than reading whatever was left behind.

import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { installSerializedAccess, withExclusiveAccess } from "./access";
import { applyLocalSchema, type ApplyLocalSchemaOptions } from "./migrate";
import { assertUuid, LOCAL_SUBJECT_ID } from "./prelude";
import { loadSchemaSnapshotBlob } from "./snapshot";

export interface OpenLocalDatabaseOptions extends ApplyLocalSchemaOptions {
  /**
   * Directory for the database files. Omit (or pass `"memory://"`) for an
   * in-memory database used by tests. A real directory is created by PGlite when
   * missing; re-opening an initialised directory applies no migrations.
   */
  readonly dataDir?: string;
  /**
   * Ignore the prebuilt schema tarball and replay migrations into an empty
   * database. The migration-replay test needs this; every other in-memory open
   * clones the tarball vitest's globalSetup wrote.
   */
  readonly fresh?: boolean;
}

/** Handle returned by `openLocalDatabase`. */
export interface LocalDatabase {
  readonly db: PGlite;
  /** Fixed local subject seeded into `auth.users`. */
  readonly subjectId: string;
  /** Migration versions applied by this `open` call; `[]` when already current. */
  readonly appliedVersions: readonly string[];
  readonly closed: boolean;
  close(): Promise<void>;
}

/** PGlite extension registry: pgvector is the only extension the schema uses. */
const EXTENSIONS = { vector } as const;

/**
 * Value parsing that matches what PostgREST returns to the cloud stores.
 *
 * PGlite's defaults turn `timestamptz` into `Date` and `date` into a `Date` too.
 * The local stores are ports with the cloud shape as their contract (ISO-8601
 * timestamp strings, `YYYY-MM-DD` dates), so the translation is fixed once on
 * the connection instead of repeated — and potentially missed — in every store.
 * OIDs: 1082 = date, 1184 = timestamptz, 1700 = numeric (PGlite leaves it a
 * string; PostgREST emits a JSON number, and the store mappers assume the latter).
 */
const PGLITE_PARSERS = {
  1082: (value: string) => value,
  1184: (value: string) => new Date(value).toISOString(),
  1700: (value: string) => Number(value),
} as const;

/**
 * Open (or create) the local database and bring its schema up to the shipped
 * migrations.
 *
 * Filesystem mode: `openLocalDatabase({ dataDir: "/path/to/state" })`.
 * Memory mode: `openLocalDatabase()` — clones the schema snapshot when one
 * exists, otherwise replays migrations into an empty database.
 */
export async function openLocalDatabase(
  options: OpenLocalDatabaseOptions = {},
): Promise<LocalDatabase> {
  const snapshot =
    options.dataDir || options.fresh ? undefined : await loadSchemaSnapshotBlob(options.migrationsDir);
  // `"memory://"` is PGlite's in-memory marker and is the default, so it is
  // passed through rather than special-cased.
  const db = snapshot
    ? new PGlite({
        extensions: EXTENSIONS,
        parsers: PGLITE_PARSERS,
        loadDataDir: snapshot,
      })
    : options.dataDir
      ? new PGlite(options.dataDir, {
          extensions: EXTENSIONS,
          parsers: PGLITE_PARSERS,
        })
      : new PGlite({
          extensions: EXTENSIONS,
          parsers: PGLITE_PARSERS,
        });

  await db.waitReady;
  // One connection, connection-level role/GUC state: every statement from here
  // on is serialized (D13 review). Must be installed before the first runtime
  // query; migrations below simply run as the first holder of the mutex.
  installSerializedAccess(db);

  try {
    const schema = await applyLocalSchema(db, {
      migrationsDir: options.migrationsDir,
      subjectId: options.subjectId ?? LOCAL_SUBJECT_ID,
    });
    await applyRuntimeSettings(db, schema.subjectId);

    let closed = false;
    return {
      db,
      subjectId: schema.subjectId,
      appliedVersions: schema.applied,
      get closed() {
        return closed;
      },
      async close() {
        if (closed) return;
        closed = true;
        // Closing waits for in-flight statements instead of pulling the
        // connection out from under a concurrent request.
        await withExclusiveAccess(() => db.close());
      },
    };
  } catch (error) {
    await db.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Session baseline for runtime queries: pgvector operators resolve through
 * `search_path`, and `auth.uid()` reads `app.user_id`.
 *
 * Idempotent; safe to call after opening a database that was already current.
 */
export async function applyRuntimeSettings(
  db: PGlite,
  subjectId: string = LOCAL_SUBJECT_ID,
): Promise<void> {
  const subject = assertUuid(subjectId);
  await db.exec("set search_path = public, extensions");
  await db.query("select set_config('app.user_id', $1, false)", [subject]);
}

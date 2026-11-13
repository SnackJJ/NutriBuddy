// Local PGlite schema application: prelude → 17 migrations → ledger.
//
// Design constraints (docs/rfc/0019 §3.4, ticket D2):
//   * The replay must start from an empty data directory and end with the same
//     schema as Supabase's `supabase db reset`.
//   * Re-opening an already-initialised directory must not re-run migrations —
//     several of them (0016's `alter table ... add constraint`) are not
//     idempotent — and must not fail on `create role` either.
//   * A migration file that changed after application is a hard error, not a
//     silent no-op: the local database would otherwise run a schema neither the
//     repository nor the cloud has.
//
// Idempotency is a ledger table, not `if not exists` in every file (we do not
// edit the migrations). The ledger lives in `public` and is owned by the
// initialising (superuser) role, so no runtime role can reach it.

import type { PGlite } from "@electric-sql/pglite";
import { loadLocalMigrations, type LocalMigration } from "./migrations";
import { assertUuid, buildPreludeSql, LOCAL_SUBJECT_ID } from "./prelude";

/** Ledger of migration files applied to this data directory. */
export const MIGRATION_LEDGER = "public.local_schema_migrations";

export interface ApplyLocalSchemaOptions {
  /** Defaults to `defaultMigrationsDir()`. */
  readonly migrationsDir?: string;
  /** Fixed local subject; defaults to `LOCAL_SUBJECT_ID`. */
  readonly subjectId?: string;
}

export interface ApplyLocalSchemaResult {
  readonly subjectId: string;
  /** Versions applied by this call (empty when the directory was current). */
  readonly applied: readonly string[];
  /** Every version shipped by this build, in replay order. */
  readonly available: readonly string[];
}

/** The on-disk schema and the shipped migrations do not agree. */
export class LocalSchemaMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LocalSchemaMismatchError";
  }
}

interface LedgerRow {
  readonly version: string;
  readonly checksum: string;
}

/**
 * Make `db` match the migrations in this build.
 *
 * Always runs the (idempotent) prelude first, then applies missing migrations in
 * filename order inside a transaction each. Re-running on a current directory
 * applies nothing and returns `applied: []`.
 */
export async function applyLocalSchema(
  db: PGlite,
  options: ApplyLocalSchemaOptions = {},
): Promise<ApplyLocalSchemaResult> {
  const subjectId = assertUuid(options.subjectId ?? LOCAL_SUBJECT_ID);
  const migrations = loadLocalMigrations(options.migrationsDir);

  await db.exec(buildPreludeSql(subjectId));
  await db.exec(`
    create table if not exists ${MIGRATION_LEDGER} (
      version    text primary key,
      checksum   text not null,
      applied_at timestamptz not null default now()
    )
  `);

  const ledger = await readLedger(db);
  assertLedgerMatches(migrations, ledger);

  const applied: string[] = [];
  for (const migration of migrations) {
    if (ledger.has(migration.version)) continue;
    await applyMigration(db, migration);
    applied.push(migration.version);
  }

  return {
    subjectId,
    applied,
    available: migrations.map((migration) => migration.version),
  };
}

async function readLedger(db: PGlite): Promise<Map<string, LedgerRow>> {
  const result = await db.query<LedgerRow>(
    `select version, checksum from ${MIGRATION_LEDGER} order by version`,
  );
  return new Map(result.rows.map((row) => [row.version, row]));
}

/**
 * Ledger and files must describe the same set. A file edited after application
 * (`checksum` differs) or a database carrying a version this build does not
 * ship (a downgrade) is refused with an actionable message instead of a
 * half-migration.
 */
function assertLedgerMatches(
  migrations: readonly LocalMigration[],
  ledger: ReadonlyMap<string, LedgerRow>,
): void {
  const shipped = new Map(
    migrations.map((migration) => [migration.version, migration]),
  );

  for (const [version, row] of ledger) {
    const migration = shipped.get(version);
    if (!migration) {
      throw new LocalSchemaMismatchError(
        `Local database has migration ${version}, which this build does not ship. ` +
          `Delete the local data directory and let it be rebuilt, or run the matching build.`,
      );
    }
    if (migration.checksum !== row.checksum) {
      throw new LocalSchemaMismatchError(
        `Migration ${version} changed after it was applied (checksum mismatch). ` +
          `Delete the local data directory and rebuild it with the new schema.`,
      );
    }
  }
}

async function applyMigration(
  db: PGlite,
  migration: LocalMigration,
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await tx.exec(migration.sql);
      await tx.query(
        `insert into ${MIGRATION_LEDGER} (version, checksum) values ($1, $2)`,
        [migration.version, migration.checksum],
      );
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Failed to apply migration ${migration.filename}: ${detail}`,
      { cause: error },
    );
  }
}

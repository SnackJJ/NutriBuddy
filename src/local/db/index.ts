// Local database layer (docs/rfc/0019 §3.2, ticket D2).
//
// Public surface: open the PGlite database, the compatibility prelude constants,
// and the role/identity helpers runtime stores use. Migration replay is internal
// to `openLocalDatabase` but exported for tests and the packaged app.

export {
  openLocalDatabase,
  applyRuntimeSettings,
  type LocalDatabase,
  type OpenLocalDatabaseOptions,
} from "./client";

export {
  applyLocalSchema,
  LocalSchemaMismatchError,
  MIGRATION_LEDGER,
  type ApplyLocalSchemaOptions,
  type ApplyLocalSchemaResult,
} from "./migrate";

export { LOCAL_SUBJECT_ID, assertUuid, buildPreludeSql } from "./prelude";

export {
  holdsExclusiveAccess,
  installSerializedAccess,
  withExclusiveAccess,
} from "./access";

export {
  currentRole,
  currentSubject,
  withRole,
  withSubject,
  type LocalRole,
} from "./roles";

export {
  defaultMigrationsDir,
  loadLocalMigrations,
  type LocalMigration,
} from "./migrations";

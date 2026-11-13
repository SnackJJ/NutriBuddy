import { ensureSchemaSnapshot } from "../src/local/db/snapshot";

/** One migrated PGlite tarball, shared by every in-memory open in this run. */
export async function setup(): Promise<void> {
  await ensureSchemaSnapshot();
}

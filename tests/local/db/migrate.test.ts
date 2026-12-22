// D2 acceptance: an empty PGlite database replays all 20 migrations, exposes the
// objects the product depends on, and re-opening the same directory is a no-op.
//
// The important assertions are the ones that would have caught real replay bugs:
// the security-definer functions and their owner, the RLS policy machinery, the
// pgvector column/index, and 0016's cascade foreign keys.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  applyLocalSchema,
  loadLocalMigrations,
  LOCAL_SUBJECT_ID,
  LocalSchemaMismatchError,
  openLocalDatabase,
  withRole,
  withSubject,
  type LocalDatabase,
} from "@/local/db";

/** The 21 shipped migrations, in replay order (0012 deliberately does not exist). */
const EXPECTED_VERSIONS = [
  "0001_user_profile",
  "0002_meal_logs",
  "0003_meal_log_proposal_lineage",
  "0004_proposals",
  "0005_rls_policies",
  "0006_meal_log_entity_lineage",
  "0007_tighten_user_profile_writes",
  "0008_query_templates_sql",
  "0009_commit_proposal_and_void",
  "0010_proposal_ttl",
  "0011_turns_trace",
  "0013_source_registry",
  "0014_legacy_table_grants_and_policies",
  "0015_drug_nutrient_interactions",
  "0016_account_deletion_cascade",
  "0017_source_chunks",
  "0018_retrieval_ranking_functions",
  "0019_memories",
  "0020_portion_dictionary",
  "0021_memory_status_guard",
  "0022_procedural_memory",
] as const;

const QUERY_FUNCTIONS = [
  "query_meal_summary",
  "query_daily_totals",
  "query_weekly_totals",
  "query_daily_average",
  "query_range_comparison",
  "query_top_k_by_nutrient",
] as const;

interface Row {
  readonly [column: string]: unknown;
}

describe("local PGlite migration replay (D2)", () => {
  let local: LocalDatabase;

  beforeAll(async () => {
    local = await openLocalDatabase({ fresh: true });
  }, 60_000);

  afterAll(async () => {
    await local.close();
  });

  it("loads exactly the 21 shipped migrations in filename order", () => {
    const migrations = loadLocalMigrations();
    expect(migrations.map((migration) => migration.version)).toEqual(
      EXPECTED_VERSIONS,
    );
    expect(migrations).toHaveLength(21);
    for (const migration of migrations) {
      expect(migration.checksum).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("applies 21/21 migrations and records them in the ledger", async () => {
    expect(local.appliedVersions).toEqual(EXPECTED_VERSIONS);

    const ledger = await local.db.query<Row>(
      "select version from public.local_schema_migrations order by version",
    );
    expect(ledger.rows.map((row) => row.version)).toEqual(EXPECTED_VERSIONS);
  });

  it("creates the tables the product reads and writes", async () => {
    const tables = await local.db.query<{ tablename: string }>(
      "select tablename from pg_tables where schemaname = 'public' order by 1",
    );
    const names = tables.rows.map((row) => row.tablename);

    for (const table of [
      "user_profile",
      "meal_logs",
      "proposals",
      "turns",
      "turn_events",
      "sources",
      "source_sections",
      "source_chunks",
      "drug_nutrient_interactions",
      "memories",
      "memory_curator_watermarks",
      "portion_aliases",
      "procedural_proposals",
      "procedural_routines",
      "procedural_style_preferences",
    ]) {
      expect(names).toContain(table);
    }
  });

  it("creates the six query templates, commit/void and retrieval functions", async () => {
    const functions = await local.db.query<{ proname: string }>(
      "select proname from pg_proc where pronamespace = 'public'::regnamespace",
    );
    const names = functions.rows.map((row) => row.proname);

    for (const name of [
      ...QUERY_FUNCTIONS,
      "commit_proposal_and_insert_meal",
      "void_proposal",
      "append_turn_event",
      "match_source_chunks_by_text",
      "match_source_chunks_by_embedding",
      "recall_memories",
      "memories_status_guard",
      "commit_procedural_proposal",
      "void_procedural_proposal",
      "procedural_proposals_guard",
      "procedural_write_requires_committed_proposal",
    ]) {
      expect(names).toContain(name);
    }
  });

  it("keeps 0008's executor role as the owner of the query functions", async () => {
    const owners = await local.db.query<{ proname: string; owner: string }>(
      `select p.proname, pg_get_userbyid(p.proowner) as owner
         from pg_proc p
        where p.pronamespace = 'public'::regnamespace
          and p.proname = any($1::text[])`,
      [[...QUERY_FUNCTIONS]],
    );
    expect(owners.rows).toHaveLength(QUERY_FUNCTIONS.length);
    for (const row of owners.rows) {
      expect(row.owner).toBe("nutribuddy_query_ro");
    }
  });

  it("installs pgvector in the extensions schema with the 384-dim embedding column", async () => {
    const extension = await local.db.query<{ nspname: string }>(
      `select n.nspname
         from pg_extension e
         join pg_namespace n on n.oid = e.extnamespace
        where e.extname = 'vector'`,
    );
    expect(extension.rows).toEqual([{ nspname: "extensions" }]);

    const columns = await local.db.query<{
      attname: string;
      formatted: string;
      attgenerated: string;
      type_schema: string;
    }>(
      `select a.attname,
              format_type(a.atttypid, a.atttypmod) as formatted,
              a.attgenerated,
              tn.nspname as type_schema
         from pg_attribute a
         join pg_type t on t.oid = a.atttypid
         join pg_namespace tn on tn.oid = t.typnamespace
        where a.attrelid = 'public.source_chunks'::regclass
          and a.attname = any($1::text[])`,
      [["embedding", "tsv"]],
    );

    const embedding = columns.rows.find((row) => row.attname === "embedding");
    // `format_type` omits the schema while `extensions` is on search_path, so
    // the namespace is asserted separately.
    expect(embedding?.formatted).toBe("vector(384)");
    expect(embedding?.type_schema).toBe("extensions");

    const tsv = columns.rows.find((row) => row.attname === "tsv");
    expect(tsv?.formatted).toBe("tsvector");
    // 's' = stored generated column (0017 builds it from heading_text + text).
    expect(tsv?.attgenerated).toBe("s");
  });

  it("adds 0016's on-delete-cascade foreign keys to auth.users", async () => {
    const constraints = await local.db.query<{
      conrelid: string;
      confdeltype: string;
    }>(
      `select conrelid::regclass::text as conrelid, confdeltype
         from pg_constraint
        where contype = 'f'
          and conrelid in (
            'public.proposals'::regclass,
            'public.meal_logs'::regclass,
            'public.user_profile'::regclass
          )
        order by 1`,
    );

    expect(constraints.rows).toHaveLength(3);
    for (const row of constraints.rows) {
      expect(row.confdeltype).toBe("c");
    }
  });

  it("seeds 0015's interaction rules", async () => {
    const rules = await local.db.query<{ count: number }>(
      "select count(*)::int as count from public.drug_nutrient_interactions",
    );
    expect(rules.rows[0]?.count).toBe(8);
  });

  it("refuses a build that ships fewer migrations than the database has", async () => {
    const olderBuildDir = await mkdtemp(
      join(tmpdir(), "nutribuddy-old-build-"),
    );
    try {
      await writeFile(
        join(olderBuildDir, "0001_trivial.sql"),
        "create table public.trivial (id int);\n",
        "utf8",
      );
      await expect(
        applyLocalSchema(local.db, { migrationsDir: olderBuildDir }),
      ).rejects.toBeInstanceOf(LocalSchemaMismatchError);
    } finally {
      await rm(olderBuildDir, { recursive: true, force: true });
    }
  });

  it("opens with search_path = public, extensions and access to extensions.vector", async () => {
    const path = await local.db.query<{ search_path: string }>(
      "show search_path",
    );
    expect(path.rows[0]?.search_path).toBe("public, extensions");

    const distance = await local.db.query<{ distance: number }>(
      "select '[1,2,3]'::extensions.vector <=> '[1,2,3]'::extensions.vector as distance",
    );
    expect(distance.rows[0]?.distance).toBe(0);
  });
});

describe("local PGlite reopen idempotency (D2)", () => {
  it("reopening the same data directory applies nothing and keeps data usable", async () => {
    const dataDir = await mkdtemp(join(tmpdir(), "nutribuddy-pglite-"));
    try {
      const first = await openLocalDatabase({ dataDir });
      expect(first.appliedVersions).toEqual(EXPECTED_VERSIONS);
      await first.db.query(
        `insert into public.meal_logs
             (user_id, food_name, portion_g, meal_type, logged_at,
              kcal, protein_g, fat_g, carbs_g, proposal_id)
           values ($1, 'Oats', 100, 'breakfast', '2026-01-05T08:00:00Z',
                   389, 16.9, 6.9, 66.3, 'legacy:local-open-test')`,
        [LOCAL_SUBJECT_ID],
      );
      const before = await first.db.query<{
        version: string;
        applied_at: string;
      }>(
        "select version, applied_at::text as applied_at from public.local_schema_migrations order by version",
      );
      await first.close();

      const second = await openLocalDatabase({ dataDir });
      expect(second.appliedVersions).toEqual([]);

      const after = await second.db.query<{
        version: string;
        applied_at: string;
      }>(
        "select version, applied_at::text as applied_at from public.local_schema_migrations order by version",
      );
      // Identical timestamps prove the files were not replayed.
      expect(after.rows).toEqual(before.rows);

      const meals = await withSubject(second.db, LOCAL_SUBJECT_ID, () =>
        withRole(second.db, "authenticated", () =>
          second.db.query<{ count: number }>(
            "select count(*)::int as count from public.meal_logs",
          ),
        ),
      );
      expect(meals.rows[0]?.count).toBe(1);

      await second.close();
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

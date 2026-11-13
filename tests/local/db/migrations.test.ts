// D13 review fix: migration discovery is anchored to the module, not the cwd.
//
// A packaged desktop can be launched from any working directory. Before this
// fix the first candidate was `<cwd>/supabase/migrations`, so a stray checkout
// (or any directory that happened to contain one) could be replayed instead of
// the migrations shipped with the build.

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  defaultMigrationsDir,
  loadLocalMigrations,
} from "@/local/db/migrations";

const ORIGINAL_CWD = process.cwd();
const ORIGINAL_ENV = process.env.NUTRIBUDDY_MIGRATIONS_DIR;

afterEach(() => {
  process.chdir(ORIGINAL_CWD);
  if (ORIGINAL_ENV === undefined) {
    delete process.env.NUTRIBUDDY_MIGRATIONS_DIR;
  } else {
    process.env.NUTRIBUDDY_MIGRATIONS_DIR = ORIGINAL_ENV;
  }
});

describe("defaultMigrationsDir", () => {
  it("finds the module-relative migrations even when the cwd has none", async () => {
    const elsewhere = await mkdtemp(join(tmpdir(), "nutribuddy-cwd-"));
    try {
      process.chdir(elsewhere);

      const migrationsDir = defaultMigrationsDir();

      // Anchored to the repository that contains this module, not to `elsewhere`.
      expect(migrationsDir).toBe(
        resolve(ORIGINAL_CWD, "supabase", "migrations"),
      );
      expect(loadLocalMigrations(migrationsDir)).toHaveLength(19);
    } finally {
      process.chdir(ORIGINAL_CWD);
      await rm(elsewhere, { recursive: true, force: true });
    }
  });

  it("honours NUTRIBUDDY_MIGRATIONS_DIR as the explicit override", async () => {
    const fixture = await mkdtemp(join(tmpdir(), "nutribuddy-migrations-"));
    try {
      await writeFile(
        join(fixture, "9999_fixture.sql"),
        "create table if not exists public.fixture (id int);\n",
        "utf8",
      );
      process.env.NUTRIBUDDY_MIGRATIONS_DIR = fixture;

      expect(defaultMigrationsDir()).toBe(fixture);
      expect(loadLocalMigrations(fixture).map((m) => m.version)).toEqual([
        "9999_fixture",
      ]);
    } finally {
      await rm(fixture, { recursive: true, force: true });
    }
  });

  it("rejects an override path that does not exist, rather than silently falling back", () => {
    process.env.NUTRIBUDDY_MIGRATIONS_DIR = join(
      tmpdir(),
      "nutribuddy-definitely-missing-migrations",
    );
    expect(() => defaultMigrationsDir()).toThrow(
      /NUTRIBUDDY_MIGRATIONS_DIR does not exist/,
    );
  });
});

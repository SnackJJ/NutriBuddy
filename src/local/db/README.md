# `src/local/db` — PGlite replay of the Supabase schema

The desktop build runs the **same** migrations as the cloud project. This
directory is the machinery that replays them onto
[`@electric-sql/pglite`](https://pglite.dev) (PostgreSQL 18 compiled to WASM)
plus pgvector, and the one small compatibility layer Supabase's platform would
otherwise provide.

```
prelude.ts     the compatibility layer (roles, auth schema, auth.uid(), grants)
migrations.ts  reads + checksums supabase/migrations/*.sql (never writes them)
migrate.ts     prelude → migrations, ledger, reopen idempotency
roles.ts       withRole() / withSubject() — SET ROLE + app.user_id
client.ts      openLocalDatabase(): one PGlite, filesystem or memory
```

## The prelude is the only compatibility layer

`supabase/migrations/**` is the single schema authority and is replayed
verbatim. It is **never edited for the desktop path**. What the migration files
assume but do not create is exactly what `prelude.ts` supplies:

| Missing on PGlite                                      | Used by                                                                                                                     |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| roles `authenticated`, `anon`, `service_role`          | every `create policy … to authenticated` and `grant … to authenticated` (0005, 0013–0018)                                   |
| schema `auth`, table `auth.users`                      | `auth.uid()` in every RLS policy; 0016's `on delete cascade` foreign keys                                                   |
| `auth.uid()` reading `app.user_id`                     | all RLS policies                                                                                                            |
| schema `extensions`                                    | 0017 `create extension vector with schema extensions`, 0018 `extensions.vector` / `<=>`                                     |
| USAGE on `auth` and `extensions` for the runtime roles | SECURITY DEFINER bodies from 0008 (run as `nutribuddy_query_ro`) and 0018's vector operators under `SET ROLE authenticated` |
| one fixed local subject row                            | 0016 foreign keys; desktop identity is a single user                                                                        |

The `nutribuddy_query_ro` role is also pre-created there (0008's own
`create role` is guarded by `if not exists`, so the prelude stays authoritative
on the grants). If a future migration needs another platform object, add it to
`prelude.ts` with a comment saying which migration it unblocks — do not fork the
SQL.

## Runtime rules

1. Schema work and test seeding run as the session superuser.
2. **Every runtime query runs inside `withRole(db, "authenticated", …)`** —
   a superuser silently bypasses RLS, so an unwrapped query is not a security
   check.
3. `service_role` is the explicit bypass, mirroring Supabase's service client.
4. `search_path` is `public, extensions`; `auth.uid()` is
   `current_setting('app.user_id')`, switched by `withSubject()`.

## Idempotency

Re-opening a data directory does not re-run migrations. A ledger
(`public.local_schema_migrations`) records version + sha256; a directory that is
already current applies nothing, an edited migration file or a database from a
newer build is refused with `LocalSchemaMismatchError` instead of being
half-applied. Delete the data directory to rebuild from scratch.

## Tests

`tests/local/db/` asserts 17/17 migrations, key objects (functions, tables,
`embedding`/`tsv` columns, cascade FKs, 0008 function ownership), reopen
idempotency, `SET ROLE` identity, and the cross-subject read/write RLS negative.

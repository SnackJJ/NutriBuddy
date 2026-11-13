// Local PGlite compatibility prelude — the ONLY compatibility layer.
//
// `supabase/migrations/**` stays the single schema authority and is replayed
// verbatim by `src/local/db/migrate.ts`; nothing here edits it. What those
// migrations cannot supply is the Supabase *platform* around them:
//
//   * the roles `authenticated`, `anon` and `service_role` that every
//     `create policy ... to authenticated` and `grant ... to authenticated`
//     names (0005, 0013–0018);
//   * the `auth` schema, its `users` table (0016 adds foreign keys to it) and
//     `auth.uid()` (every RLS policy in 0005/0011/0013/0014/0015/0017 evaluates
//     it);
//   * the `extensions` schema that 0017 installs pgvector into and whose
//     `<=>` operator 0018's SQL functions resolve.
//
// Plus the two grants Supabase's cluster carries by default but a local replay
// does not:
//
//   * USAGE on `auth` for the replay-only `nutribuddy_query_ro` role. The six
//     SECURITY DEFINER functions from 0008 run their bodies as that role and
//     call `auth.uid()`, and 0018's invoker-rights functions are called by
//     `authenticated`; both need to reach the `auth` schema at execution time.
//   * USAGE on `extensions` for the same roles: `search_path` silently skips a
//     schema the current role cannot USAGE, which turns `<=>` into "operator
//     does not exist".
//
// Default privileges are the other half of that platform gap: Supabase's cluster
// also attaches default ACLs granting table access to the runtime roles, so a
// migration can create a table and rely on the role seeing it without a `grant`.
// This replay does not reproduce those ACLs, and deliberately does not install
// `alter default privileges` to fake them: the migrations that matter spell their
// grants out (0008, 0011, 0013, 0014, 0017), and any future migration that leans
// on the Supabase default ACL will fail here loudly (42501) instead of quietly
// behaving differently from production. The roles below therefore need explicit
// schema USAGE, which is exactly the grant supplied here.
//
// This is the compatibility layer. Anything that is not one of those platform
// gaps belongs in a migration, not here. (`scripts/verify-migrations.sh` and
// `tests/local/db/` are what keep the two replays honest.)
//
// pgvector note: resolving `create extension vector with schema extensions` in
// 0017 is enough — PGlite's pgvector registers the extension and the migration
// then owns it, so no pre-created extension is needed here. The `extensions`
// schema must merely exist first.

/** The single local user (a fixed subject, like a CLI user id). */
export const LOCAL_SUBJECT_ID = "00000000-0000-0000-0000-000000000001";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Throws unless `value` is a canonical UUID. Guards the one interpolated value. */
export function assertUuid(value: string): string {
  if (!UUID_RE.test(value)) {
    throw new Error(`Not a UUID: ${JSON.stringify(value)}`);
  }
  return value;
}

function quoteLiteral(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * SQL for everything Supabase provides outside the migration files.
 *
 * Idempotent by construction: every guard is `if not exists` / `or replace` /
 * `on conflict do nothing`, so opening an existing data directory re-runs it
 * without touching applied schema or user rows.
 */
export function buildPreludeSql(subjectId: string = LOCAL_SUBJECT_ID): string {
  const subject = quoteLiteral(assertUuid(subjectId));

  return `
-- ── roles Supabase creates for a project ──────────────────────────────────
-- "nutribuddy_query_ro" is 0008's own role; it is created here so the auth
-- schema grant below can be attached before the migration runs (0008's role
-- block is guarded by "if not exists" and stays a no-op).
do $prelude$
begin
  if not exists (select 1 from pg_roles where rolname = 'authenticated') then
    create role authenticated nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'anon') then
    create role anon nologin;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'service_role') then
    create role service_role nologin bypassrls;
  end if;
  if not exists (select 1 from pg_roles where rolname = 'nutribuddy_query_ro') then
    create role nutribuddy_query_ro nologin;
  end if;
end
$prelude$;

-- ── platform schemas ──────────────────────────────────────────────────────
create schema if not exists auth;
create schema if not exists extensions;

-- ── auth.users + auth.uid() ───────────────────────────────────────────────
-- Identity is a session GUC, not a JWT: the desktop app has one user, and
-- "withSubject()" is the only thing that changes it.
create table if not exists auth.users (id uuid primary key);

create or replace function auth.uid() returns uuid
language sql
stable
as $$
  select nullif(current_setting('app.user_id', true), '')::uuid
$$;

-- Supabase's cluster grants USAGE on both schemas to the runtime roles; the
-- local replay has to spell them out or RLS policies (auth) and 0018's vector
-- operators (extensions) become inexecutable. See the header.
grant usage on schema auth
  to authenticated, anon, service_role, nutribuddy_query_ro;
grant usage on schema extensions
  to authenticated, anon, service_role, nutribuddy_query_ro;
grant execute on function auth.uid()
  to authenticated, anon, service_role, nutribuddy_query_ro;

-- ── the fixed local subject ───────────────────────────────────────────────
-- 0016 links proposals/meal_logs/user_profile to this row with on-delete
-- cascade, so the row must exist before the migrations add the constraints.
insert into auth.users (id) values (${subject}) on conflict (id) do nothing;

-- ── runtime session baseline ──────────────────────────────────────────────
-- 0018's functions resolve "<=>" through search_path; every connection that
-- executes runtime SQL starts from here. Role switching is separate: runtime
-- queries still have to enter "SET ROLE authenticated" (see withRole).
set search_path = public, extensions;
`;
}

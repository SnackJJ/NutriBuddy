-- 0022: procedural memory — daily routines & structured style preferences.
--
-- Procedural memory controls HOW the assistant structures steps and communicates
-- (population style packs + user-defined daily routines). It NEVER weakens or
-- overrides deterministic safety gates (allergens, drug-nutrient interactions,
-- catalog numeric provenance, citation verification) and NEVER writes live rows
-- without an explicit user confirmation via commit_procedural_proposal().
--
-- Write invariant:
--   * procedural_proposals rows can only be inserted as 'proposed' and transition
--     once along proposed -> committed | voided (with immutable payload/summary).
--   * procedural_routines and procedural_style_preferences require a matching
--     'committed' procedural_proposals row belonging to the same user_id.
--   * commit_procedural_proposal / void_procedural_proposal are SECURITY INVOKER
--     so RLS enforces auth.uid() = user_id end-to-end.

create table public.procedural_proposals (
  id            text primary key,
  user_id       uuid not null references auth.users (id) on delete cascade,
  proposal_kind text not null check (proposal_kind in ('routine_upsert', 'routine_toggle', 'style_update')),
  payload       jsonb not null,
  summary       text not null check (length(btrim(summary)) > 0),
  status        text not null default 'proposed' check (status in ('proposed', 'committed', 'voided')),
  created_at    timestamptz not null default now(),
  decided_at    timestamptz
);

create index procedural_proposals_user_status_idx
  on public.procedural_proposals (user_id, status, created_at desc);

create table public.procedural_routines (
  id                 uuid primary key default gen_random_uuid(),
  user_id            uuid not null references auth.users (id) on delete cascade,
  slug               text not null check (length(btrim(slug)) > 0),
  name               text not null check (length(btrim(name)) > 0),
  trigger_scene      text not null check (length(btrim(trigger_scene)) > 0),
  trigger_keywords   text[] not null default '{}',
  steps              text[] not null check (cardinality(steps) > 0),
  allowed_tools      text[] not null default '{}'
    check (allowed_tools <@ array['query_catalog', 'log_meal', 'recall_memory', 'search_evidence', 'compute_day_budget']::text[]),
  enabled            boolean not null default true,
  version            int not null default 1 check (version >= 1),
  source_proposal_id text not null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

create unique index procedural_routines_user_slug_uidx
  on public.procedural_routines (user_id, slug);

create index procedural_routines_user_enabled_idx
  on public.procedural_routines (user_id, enabled, updated_at desc);

create table public.procedural_style_preferences (
  user_id            uuid primary key references auth.users (id) on delete cascade,
  tone               text check (tone is null or tone in ('concise_data', 'encouraging', 'balanced', 'educational')),
  response_format    text check (response_format is null or response_format in ('compact_bullets', 'step_by_step', 'structured_summary')),
  verbosity          text check (verbosity is null or verbosity in ('brief', 'standard', 'detailed')),
  emphasis           text[] not null default '{}'
    check (emphasis <@ array['protein_macro', 'training_day_split', 'micro_steps', 'satiety_habits', 'balanced_variety', 'calorie_budget', 'evidence_first']::text[]),
  version            int not null default 1 check (version >= 1),
  source_proposal_id text not null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now()
);

-- ── RLS & explicit privileges (no default ACL reliance) ───────────────────

alter table public.procedural_proposals enable row level security;
alter table public.procedural_routines enable row level security;
alter table public.procedural_style_preferences enable row level security;

create policy procedural_proposals_select on public.procedural_proposals
  for select to authenticated
  using ((select auth.uid()) = user_id);

create policy procedural_proposals_insert on public.procedural_proposals
  for insert to authenticated
  with check (
    (select auth.uid()) = user_id
    and status = 'proposed'
  );

create policy procedural_proposals_update on public.procedural_proposals
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy procedural_routines_select on public.procedural_routines
  for select to authenticated
  using ((select auth.uid()) = user_id);

create policy procedural_routines_insert on public.procedural_routines
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

create policy procedural_routines_update on public.procedural_routines
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy procedural_style_select on public.procedural_style_preferences
  for select to authenticated
  using ((select auth.uid()) = user_id);

create policy procedural_style_insert on public.procedural_style_preferences
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

create policy procedural_style_update on public.procedural_style_preferences
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

revoke all on public.procedural_proposals, public.procedural_routines, public.procedural_style_preferences
  from public, anon, authenticated;

grant select, insert, update on public.procedural_proposals to authenticated;
grant select, insert, update on public.procedural_routines to authenticated;
grant select, insert, update on public.procedural_style_preferences to authenticated;

grant select, insert, update, delete
  on public.procedural_proposals, public.procedural_routines, public.procedural_style_preferences
  to service_role;

-- ── Immutability & proposal-backed write guards ───────────────────────────

create or replace function public.procedural_proposals_guard()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'INSERT' then
    if new.status is distinct from 'proposed' then
      raise exception 'procedural proposals must be inserted as proposed'
        using errcode = '23514';
    end if;
    return new;
  end if;

  if new.id is distinct from old.id
     or new.user_id is distinct from old.user_id
     or new.proposal_kind is distinct from old.proposal_kind
     or new.payload is distinct from old.payload
     or new.summary is distinct from old.summary
     or new.created_at is distinct from old.created_at then
    raise exception 'procedural proposal content is immutable'
      using errcode = '23514';
  end if;

  if new.status is distinct from old.status
     and not (old.status = 'proposed' and new.status in ('committed', 'voided')) then
    raise exception 'illegal procedural proposal status transition from % to %', old.status, new.status
      using errcode = '23514';
  end if;

  return new;
end;
$$;

drop trigger if exists procedural_proposals_guard on public.procedural_proposals;
create trigger procedural_proposals_guard
  before insert or update on public.procedural_proposals
  for each row
  execute function public.procedural_proposals_guard();

revoke all on function public.procedural_proposals_guard() from public, anon, authenticated;

create or replace function public.procedural_write_requires_committed_proposal()
returns trigger
language plpgsql
as $$
declare
  v_prop public.procedural_proposals%rowtype;
begin
  if new.source_proposal_id is null or length(btrim(new.source_proposal_id)) = 0 then
    raise exception 'procedural memory writes require a committed proposal'
      using errcode = '23514';
  end if;

  select * into v_prop
    from public.procedural_proposals p
   where p.id = new.source_proposal_id
     and p.user_id = new.user_id
     and p.status = 'committed';

  if not found then
    raise exception 'procedural memory writes require a committed proposal for the same user'
      using errcode = '23514';
  end if;

  if tg_table_name = 'procedural_routines' then
    if v_prop.proposal_kind = 'routine_upsert' then
      if new.slug is distinct from btrim(v_prop.payload->>'slug')
         or new.name is distinct from btrim(v_prop.payload->>'name') then
        raise exception 'routine write does not match committed proposal payload'
          using errcode = '23514';
      end if;
    elsif v_prop.proposal_kind = 'routine_toggle' then
      if new.enabled is distinct from (v_prop.payload->>'enabled')::boolean then
        raise exception 'routine toggle does not match committed proposal payload'
          using errcode = '23514';
      end if;
    else
      raise exception 'proposal kind % cannot write procedural_routines', v_prop.proposal_kind
        using errcode = '23514';
    end if;
  elsif tg_table_name = 'procedural_style_preferences' then
    if v_prop.proposal_kind is distinct from 'style_update' then
      raise exception 'proposal kind % cannot write procedural_style_preferences', v_prop.proposal_kind
        using errcode = '23514';
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists procedural_routines_proposal_guard on public.procedural_routines;
create trigger procedural_routines_proposal_guard
  before insert or update on public.procedural_routines
  for each row
  execute function public.procedural_write_requires_committed_proposal();

drop trigger if exists procedural_style_proposal_guard on public.procedural_style_preferences;
create trigger procedural_style_proposal_guard
  before insert or update on public.procedural_style_preferences
  for each row
  execute function public.procedural_write_requires_committed_proposal();

revoke all on function public.procedural_write_requires_committed_proposal() from public, anon, authenticated;

-- ── Invoker-rights commit & void RPCs ─────────────────────────────────────

create or replace function public.commit_procedural_proposal(
  p_proposal_id text
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_uid              uuid := auth.uid();
  v_prop             public.procedural_proposals%rowtype;
  v_routine          public.procedural_routines%rowtype;
  v_updated          int;
  v_slug             text;
  v_name             text;
  v_trigger_scene    text;
  v_trigger_keywords text[];
  v_steps            text[];
  v_allowed_tools    text[];
  v_enabled          boolean;
  v_routine_id       uuid;
  v_version          int;
  v_target_id_text   text;
  v_tone             text;
  v_response_format  text;
  v_verbosity        text;
  v_emphasis         text[];
begin
  if v_uid is null then
    raise exception 'unauthenticated';
  end if;

  select * into v_prop
    from public.procedural_proposals
   where id = p_proposal_id
     and user_id = v_uid
     and status = 'proposed'
   for update;

  if not found then
    return jsonb_build_object('status', 'not_committable');
  end if;

  if v_prop.proposal_kind = 'routine_toggle' then
    v_target_id_text := nullif(btrim(coalesce(v_prop.payload->>'routine_id', '')), '');
    v_slug := nullif(btrim(coalesce(v_prop.payload->>'slug', '')), '');
    if v_target_id_text is not null
       and v_target_id_text ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
      select * into v_routine
        from public.procedural_routines
       where id = v_target_id_text::uuid
         and user_id = v_uid
       for update;
    elsif v_slug is not null then
      select * into v_routine
        from public.procedural_routines
       where slug = v_slug
         and user_id = v_uid
       for update;
    end if;

    if not found then
      return jsonb_build_object('status', 'not_committable');
    end if;
  end if;

  update public.procedural_proposals
     set status = 'committed',
         decided_at = now()
   where id = v_prop.id
     and status = 'proposed';

  get diagnostics v_updated = row_count;
  if v_updated = 0 then
    raise exception 'invariant: locked procedural proposal changed status';
  end if;

  if v_prop.proposal_kind = 'routine_upsert' then
    v_slug := btrim(coalesce(v_prop.payload->>'slug', ''));
    v_name := btrim(coalesce(v_prop.payload->>'name', ''));
    v_trigger_scene := btrim(coalesce(v_prop.payload->>'trigger_scene', ''));
    v_enabled := coalesce((v_prop.payload->>'enabled')::boolean, true);

    if jsonb_typeof(v_prop.payload->'trigger_keywords') = 'array' then
      select coalesce(array(select jsonb_array_elements_text(v_prop.payload->'trigger_keywords')), '{}'::text[])
        into v_trigger_keywords;
    else
      v_trigger_keywords := '{}'::text[];
    end if;

    if jsonb_typeof(v_prop.payload->'steps') = 'array' then
      select coalesce(array(select jsonb_array_elements_text(v_prop.payload->'steps')), '{}'::text[])
        into v_steps;
    else
      v_steps := '{}'::text[];
    end if;

    if jsonb_typeof(v_prop.payload->'allowed_tools') = 'array' then
      select coalesce(array(select jsonb_array_elements_text(v_prop.payload->'allowed_tools')), '{}'::text[])
        into v_allowed_tools;
    else
      v_allowed_tools := '{}'::text[];
    end if;

    insert into public.procedural_routines (
      user_id, slug, name, trigger_scene, trigger_keywords, steps, allowed_tools,
      enabled, version, source_proposal_id, created_at, updated_at
    ) values (
      v_uid, v_slug, v_name, v_trigger_scene, v_trigger_keywords, v_steps, v_allowed_tools,
      v_enabled, 1, v_prop.id, now(), now()
    )
    on conflict (user_id, slug) do update
      set name = excluded.name,
          trigger_scene = excluded.trigger_scene,
          trigger_keywords = excluded.trigger_keywords,
          steps = excluded.steps,
          allowed_tools = excluded.allowed_tools,
          enabled = excluded.enabled,
          version = public.procedural_routines.version + 1,
          source_proposal_id = excluded.source_proposal_id,
          updated_at = now()
    returning id, version into v_routine_id, v_version;

    return jsonb_build_object(
      'status', 'committed',
      'proposal_id', v_prop.id,
      'target_kind', 'routine',
      'target_id', v_routine_id::text,
      'version', v_version
    );
  elsif v_prop.proposal_kind = 'routine_toggle' then
    v_enabled := (v_prop.payload->>'enabled')::boolean;

    update public.procedural_routines
       set enabled = v_enabled,
           version = version + 1,
           source_proposal_id = v_prop.id,
           updated_at = now()
     where id = v_routine.id
       and user_id = v_uid
    returning id, version into v_routine_id, v_version;

    return jsonb_build_object(
      'status', 'committed',
      'proposal_id', v_prop.id,
      'target_kind', 'routine',
      'target_id', v_routine_id::text,
      'version', v_version
    );
  elsif v_prop.proposal_kind = 'style_update' then
    v_tone := nullif(btrim(coalesce(v_prop.payload->>'tone', '')), '');
    v_response_format := nullif(btrim(coalesce(v_prop.payload->>'response_format', '')), '');
    v_verbosity := nullif(btrim(coalesce(v_prop.payload->>'verbosity', '')), '');

    if jsonb_typeof(v_prop.payload->'emphasis') = 'array' then
      select coalesce(array(select jsonb_array_elements_text(v_prop.payload->'emphasis')), '{}'::text[])
        into v_emphasis;
    else
      v_emphasis := '{}'::text[];
    end if;

    insert into public.procedural_style_preferences (
      user_id, tone, response_format, verbosity, emphasis,
      version, source_proposal_id, created_at, updated_at
    ) values (
      v_uid, v_tone, v_response_format, v_verbosity, v_emphasis,
      1, v_prop.id, now(), now()
    )
    on conflict (user_id) do update
      set tone = excluded.tone,
          response_format = excluded.response_format,
          verbosity = excluded.verbosity,
          emphasis = excluded.emphasis,
          version = public.procedural_style_preferences.version + 1,
          source_proposal_id = excluded.source_proposal_id,
          updated_at = now()
    returning version into v_version;

    return jsonb_build_object(
      'status', 'committed',
      'proposal_id', v_prop.id,
      'target_kind', 'style_preference',
      'target_id', v_uid::text,
      'version', v_version
    );
  end if;

  raise exception 'unknown procedural proposal kind: %', v_prop.proposal_kind;
end;
$$;

revoke all on function public.commit_procedural_proposal(text) from public, anon;
grant execute on function public.commit_procedural_proposal(text) to authenticated;

create or replace function public.void_procedural_proposal(
  p_proposal_id text
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_uid   uuid := auth.uid();
  v_count int;
begin
  if v_uid is null then
    raise exception 'unauthenticated';
  end if;

  update public.procedural_proposals
     set status = 'voided',
         decided_at = now()
   where id = p_proposal_id
     and user_id = v_uid
     and status = 'proposed';

  get diagnostics v_count = row_count;
  if v_count = 0 then
    return jsonb_build_object('status', 'not_committable');
  end if;

  return jsonb_build_object(
    'status', 'voided',
    'proposal_id', p_proposal_id
  );
end;
$$;

revoke all on function public.void_procedural_proposal(text) from public, anon;
grant execute on function public.void_procedural_proposal(text) to authenticated;

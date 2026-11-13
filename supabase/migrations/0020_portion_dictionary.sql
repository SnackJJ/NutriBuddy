-- 0020: portion dictionary (RFC 0020 M3).
--
-- When the user changes a proposal's grams and then confirms, the commit
-- function records that word → grams mapping in the same transaction as the
-- meal insert. meal_logger reads the table in M4; this migration only writes.
--
-- commit_proposal_and_insert_meal gains two optional arguments. Omitting them
-- is the previous commit: no alias row, nutrition unchanged.

create type public.portion_alias_source as enum ('user_edit', 'user_stated');

create table public.portion_aliases (
  user_id       uuid not null references auth.users (id) on delete cascade,
  alias         text not null check (length(btrim(alias)) > 0),
  food_ref      text not null,
  grams         numeric not null check (grams > 0),
  source        public.portion_alias_source not null,
  confirmations int not null default 1 check (confirmations > 0),
  primary key (user_id, alias, food_ref)
);

create index portion_aliases_food_idx
  on public.portion_aliases (user_id, food_ref);

alter table public.portion_aliases enable row level security;

create policy portion_aliases_select on public.portion_aliases
  for select to authenticated
  using ((select auth.uid()) = user_id);

create policy portion_aliases_insert on public.portion_aliases
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

create policy portion_aliases_update on public.portion_aliases
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

revoke all on public.portion_aliases from public, anon, authenticated;
grant select, insert, update on public.portion_aliases to authenticated;
grant select, insert, update, delete on public.portion_aliases to service_role;

drop function if exists public.commit_proposal_and_insert_meal(text);

create or replace function public.commit_proposal_and_insert_meal(
  p_proposal_id text,
  p_user_portion_g numeric default null,
  p_portion_alias text default null
)
returns jsonb
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_uid uuid := auth.uid();
  v_prop public.proposals%rowtype;
  v_meal_id bigint;
  v_updated int;
  v_grams numeric;
  v_ratio numeric;
  v_kcal numeric;
  v_protein numeric;
  v_fat numeric;
  v_carbs numeric;
  v_alias text;
begin
  if v_uid is null then
    raise exception 'unauthenticated';
  end if;

  select * into v_prop
  from public.proposals
  where id = p_proposal_id
    and user_id = v_uid
    and status = 'proposed'
  for update;

  if not found then
    return jsonb_build_object('status', 'not_committable');
  end if;

  -- TTL: 30 minutes from created_at (0010).
  if v_prop.created_at < (now() - interval '30 minutes') then
    update public.proposals
    set status = 'expired'
    where id = v_prop.id and status = 'proposed';
    return jsonb_build_object(
      'status', 'not_committable',
      'reason', 'expired'
    );
  end if;

  update public.proposals
  set status = 'committed'
  where id = v_prop.id and status = 'proposed';

  get diagnostics v_updated = row_count;
  if v_updated = 0 then
    raise exception 'invariant: locked proposal changed status';
  end if;

  v_grams := v_prop.portion_g;
  v_kcal := v_prop.kcal;
  v_protein := v_prop.protein_g;
  v_fat := v_prop.fat_g;
  v_carbs := v_prop.carbs_g;

  -- A different gram amount is the user's edit. Nutrition scales by the same
  -- ratio (catalog per-100g values are already baked into the proposal).
  if p_user_portion_g is not null
     and p_user_portion_g > 0
     and p_user_portion_g is distinct from v_prop.portion_g then
    v_grams := p_user_portion_g;
    v_ratio := v_grams / v_prop.portion_g;
    v_kcal := round(v_prop.kcal * v_ratio, 4);
    v_protein := round(v_prop.protein_g * v_ratio, 4);
    v_fat := round(v_prop.fat_g * v_ratio, 4);
    v_carbs := round(v_prop.carbs_g * v_ratio, 4);

    v_alias := nullif(lower(btrim(coalesce(p_portion_alias, ''))), '');
    if v_alias is not null then
      insert into public.portion_aliases (
        user_id, alias, food_ref, grams, source, confirmations
      ) values (
        v_prop.user_id, v_alias, v_prop.food_id, v_grams, 'user_edit', 1
      )
      on conflict (user_id, alias, food_ref) do update
        set grams = excluded.grams,
            source = 'user_edit',
            confirmations = public.portion_aliases.confirmations + 1;
    end if;
  end if;

  insert into public.meal_logs (
    user_id,
    food_name,
    portion_g,
    meal_type,
    kcal,
    protein_g,
    fat_g,
    carbs_g,
    proposal_id,
    food_id,
    match_type,
    allergen_tags
  ) values (
    v_prop.user_id,
    v_prop.food_name,
    v_grams,
    v_prop.meal_type,
    v_kcal,
    v_protein,
    v_fat,
    v_carbs,
    v_prop.id,
    v_prop.food_id,
    v_prop.match_type,
    v_prop.allergen_tags
  )
  returning id into v_meal_id;

  return jsonb_build_object(
    'status', 'committed',
    'proposal_id', v_prop.id,
    'meal_log_id', v_meal_id
  );
end;
$$;

revoke all on function public.commit_proposal_and_insert_meal(text, numeric, text) from public;
grant execute on function public.commit_proposal_and_insert_meal(text, numeric, text) to authenticated;

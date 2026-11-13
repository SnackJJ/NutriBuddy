-- 0021: a memory cannot be born active, and it cannot skip a state.
--
-- Insert policy: authenticated callers may only insert status = pending.
-- Trigger: the same rule for every role (RLS is bypassed by the table owner
-- and by service_role), plus the only legal updates:
--   pending → active, pending → archived, active → archived.
-- A field change that leaves status alone is allowed (merge onto an active row).

drop policy if exists memories_insert on public.memories;

create policy memories_insert on public.memories
  for insert to authenticated
  with check (
    (select auth.uid()) = user_id
    and status = 'pending'
  );

create or replace function public.memories_status_guard()
returns trigger
language plpgsql
as $$
begin
  if tg_op = 'INSERT' then
    if new.status is distinct from 'pending'::public.memory_status then
      raise exception 'memories must be inserted as pending'
        using errcode = '23514';
    end if;
    return new;
  end if;

  if new.status is distinct from old.status
     and not (
       (old.status = 'pending' and new.status in ('active', 'archived'))
       or (old.status = 'active' and new.status = 'archived')
     )
  then
    raise exception 'illegal memory status transition from % to %', old.status, new.status
      using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists memories_status_guard on public.memories;

create trigger memories_status_guard
  before insert or update on public.memories
  for each row
  execute function public.memories_status_guard();

revoke all on function public.memories_status_guard() from public, anon, authenticated;

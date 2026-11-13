-- 0019: layered memory (RFC 0020 M3).
--
-- A memory is a user-owned sentence the model may recall. It is not a number
-- source and not a meal write. New rows are pending until the user confirms
-- them; recall only sees active rows.
--
-- The embedding is gte-small, 384 dimensions, the same type as source_chunks
-- (0017). recall_memories is invoker-rights, so the policies below are what a
-- signed-in caller can read.

create type public.memory_kind as enum (
  'preference',
  'aversion',
  'routine',
  'goal_context',
  'portion_alias',
  'other'
);

create type public.memory_status as enum ('pending', 'active', 'archived');

create table public.memories (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references auth.users (id) on delete cascade,
  kind            public.memory_kind not null,
  content         text not null check (length(btrim(content)) > 0),
  structured      jsonb not null default '{}'::jsonb,
  confidence      real not null default 0.6 check (confidence >= 0 and confidence <= 1),
  status          public.memory_status not null default 'pending',
  source_turn_ids uuid[] not null default '{}',
  embedding       extensions.vector(384),
  content_tsv     tsvector generated always as (to_tsvector('simple', content)) stored,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  last_used_at    timestamptz
);

create index memories_user_status_idx
  on public.memories (user_id, status, updated_at desc);

create index memories_tsv_idx
  on public.memories using gin (content_tsv);

create index memories_embedding_idx
  on public.memories using hnsw (embedding extensions.vector_cosine_ops);

-- Curator watermark: the last turn id of a batch already proposed from.
-- A repeat of that batch does not call the model again.
create table public.memory_curator_watermarks (
  user_id          uuid primary key references auth.users (id) on delete cascade,
  through_turn_id  uuid not null,
  updated_at       timestamptz not null default now()
);

alter table public.memories enable row level security;
alter table public.memory_curator_watermarks enable row level security;

create policy memories_select on public.memories
  for select to authenticated
  using ((select auth.uid()) = user_id);

create policy memories_insert on public.memories
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

create policy memories_update on public.memories
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create policy memory_watermarks_select on public.memory_curator_watermarks
  for select to authenticated
  using ((select auth.uid()) = user_id);

create policy memory_watermarks_insert on public.memory_curator_watermarks
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

create policy memory_watermarks_update on public.memory_curator_watermarks
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

revoke all on public.memories, public.memory_curator_watermarks
  from public, anon, authenticated;

grant select, insert, update on public.memories to authenticated;
grant select, insert, update on public.memory_curator_watermarks to authenticated;

grant select, insert, update, delete
  on public.memories, public.memory_curator_watermarks
  to service_role;

-- Lexical-only hits use this similarity so they can pass the application
-- threshold when a row has no embedding. Vector hits return the cosine.
create or replace function public.recall_memories(
  query_embedding extensions.vector(384),
  query_text text,
  k int
)
returns table (
  id uuid,
  kind public.memory_kind,
  content text,
  structured jsonb,
  confidence real,
  similarity real,
  lexical boolean
)
language sql
stable
as $$
  select m.id,
         m.kind,
         m.content,
         m.structured,
         m.confidence,
         case
           when query_embedding is not null and m.embedding is not null
             then (1 - (m.embedding <=> query_embedding))::real
           else 0::real
         end as similarity,
         (
           query_text is not null
           and length(btrim(query_text)) > 0
           and m.content_tsv @@ plainto_tsquery('simple', query_text)
         ) as lexical
    from public.memories m
   where m.status = 'active'
     and (
       (query_embedding is not null and m.embedding is not null)
       or (
         query_text is not null
         and length(btrim(query_text)) > 0
         and m.content_tsv @@ plainto_tsquery('simple', query_text)
       )
     )
   order by 6 desc, m.updated_at desc
   limit least(greatest(coalesce(k, 0), 0), 50);
$$;

revoke all on function public.recall_memories(extensions.vector, text, int)
  from public, anon;
grant execute on function public.recall_memories(extensions.vector, text, int)
  to authenticated, service_role;

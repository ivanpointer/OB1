-- Project-scoped thoughts migration for existing Open Brain deployments.
-- Safe to run on a fresh install or an existing deployment.

create table if not exists public.projects (
  id text primary key,
  name text not null,
  description text,
  source_repo_url text,
  source_repo_host text,
  source_repo_owner text,
  source_repo_name text,
  default_branch text,
  metadata jsonb default '{}'::jsonb,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);

insert into public.projects (id, name, description)
values (
  'general',
  'General',
  'Cross-project personal knowledge, preferences, reusable facts, and non-project-specific context.'
)
on conflict (id) do nothing;

alter table public.thoughts
  add column if not exists project_id text;

update public.thoughts
set project_id = coalesce(nullif(metadata->>'project_id', ''), 'general')
where project_id is null;

insert into public.projects (id, name)
select distinct project_id, project_id
from public.thoughts
where project_id is not null
on conflict (id) do nothing;

alter table public.thoughts
  alter column project_id set default 'general',
  alter column project_id set not null;

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'thoughts_project_id_fkey'
      and conrelid = 'public.thoughts'::regclass
  ) then
    alter table public.thoughts
      add constraint thoughts_project_id_fkey
      foreign key (project_id)
      references public.projects(id);
  end if;
end;
$$;

create index if not exists idx_thoughts_project_created
  on public.thoughts (project_id, created_at desc);

create index if not exists idx_projects_repo
  on public.projects (source_repo_host, source_repo_owner, source_repo_name);

-- Replace global dedupe with project-scoped dedupe so the same note can exist
-- in two project memories without merging metadata across contexts.
drop index if exists public.idx_thoughts_fingerprint;

create unique index if not exists idx_thoughts_project_fingerprint
  on public.thoughts (project_id, content_fingerprint)
  where content_fingerprint is not null;

drop function if exists public.match_thoughts(vector, float, int, jsonb);

create or replace function public.match_thoughts(
  query_embedding vector(1536),
  match_threshold float default 0.7,
  match_count int default 10,
  filter jsonb default '{}'::jsonb,
  p_project_id text default 'general',
  p_search_scope text default 'project'
)
returns table (
  id uuid,
  content text,
  metadata jsonb,
  project_id text,
  similarity float,
  created_at timestamptz
)
language plpgsql
as $$
begin
  return query
  select
    t.id,
    t.content,
    t.metadata,
    t.project_id,
    1 - (t.embedding <=> query_embedding) as similarity,
    t.created_at
  from public.thoughts t
  where 1 - (t.embedding <=> query_embedding) > match_threshold
    and (filter = '{}'::jsonb or t.metadata @> filter)
    and (
      p_search_scope = 'global'
      or t.project_id = coalesce(nullif(p_project_id, ''), 'general')
    )
  order by t.embedding <=> query_embedding
  limit match_count;
end;
$$;

drop function if exists public.upsert_thought(text, jsonb);

create or replace function public.upsert_thought(
  p_content text,
  p_payload jsonb default '{}',
  p_project_id text default 'general'
)
returns jsonb as $$
declare
  v_fingerprint text;
  v_result jsonb;
  v_id uuid;
  v_project_id text;
begin
  v_project_id := coalesce(nullif(p_project_id, ''), nullif(p_payload->>'project_id', ''), nullif(p_payload->'metadata'->>'project_id', ''), 'general');

  insert into public.projects (id, name)
  values (v_project_id, v_project_id)
  on conflict (id) do nothing;

  v_fingerprint := encode(sha256(convert_to(
    lower(trim(regexp_replace(p_content, '\s+', ' ', 'g'))),
    'UTF8'
  )), 'hex');

  insert into public.thoughts (content, content_fingerprint, metadata, project_id)
  values (
    p_content,
    v_fingerprint,
    coalesce(p_payload->'metadata', '{}'::jsonb) || jsonb_build_object('project_id', v_project_id),
    v_project_id
  )
  on conflict (project_id, content_fingerprint) where content_fingerprint is not null do update
  set updated_at = now(),
      metadata = public.thoughts.metadata || coalesce(excluded.metadata, '{}'::jsonb)
  returning id into v_id;

  v_result := jsonb_build_object('id', v_id, 'fingerprint', v_fingerprint, 'project_id', v_project_id);
  return v_result;
end;
$$ language plpgsql;

grant select, insert, update, delete on table public.projects to service_role;
grant select, insert, update, delete on table public.thoughts to service_role;
grant execute on function public.match_thoughts(vector, float, int, jsonb, text, text) to service_role;
grant execute on function public.upsert_thought(text, jsonb, text) to service_role;

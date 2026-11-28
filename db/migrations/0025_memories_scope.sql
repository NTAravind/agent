-- Phase 2: memory scope (user | bot | task).
--
-- Existing rows stay user-scoped: the new columns default to that, so no
-- backfill is needed and no current caller changes behaviour. Retrieval is
-- filtered by scope in the service layer (see the 14 access paths listed in
-- docs/bots/phase-1/migration-plan.md §3a) — this migration gives the RPCs a
-- scope parameter and makes malformed rows impossible.
--
-- Apply with the other migrations (supabase db push | Supabase SQL editor).
--
-- ROLLBACK:
--   drop function if exists search_memories(uuid, vector, integer, text, uuid, uuid);
--   drop function if exists search_notes(uuid, vector, text, integer, text, uuid, uuid);
--   drop function if exists search_memories(uuid, vector, integer);
--   drop function if exists search_notes(uuid, vector, text, integer);
--   alter table memories drop constraint if exists memories_scope_shape;
--   alter table memories drop constraint if exists memories_scope_values;
--   drop index if exists idx_memories_bot_scope;
--   drop index if exists idx_memories_task_scope;
--   alter table memories drop column if exists scope;
--   alter table memories drop column if exists agent_id;
--   alter table memories drop column if exists work_task_id;

-- ---------------------------------------------------------------------------
-- Previous definitions, kept here so the rollback can restore them.
--
-- create or replace function search_notes(
--   p_user_id uuid,
--   query_embedding vector(768),
--   query_text text,
--   k int default 8
-- )
-- returns table (
--   chunk_id uuid, note_id uuid, path text, heading text, content text, score float
-- )
-- language sql stable
-- as $$ ... original body from 0003_notes.sql ... $$;
--
-- create or replace function search_memories(
--   p_user_id uuid,
--   query_embedding vector(768),
--   k int default 8
-- )
-- returns table (id uuid, kind text, content text, score float)
-- language sql stable
-- as $$ ... original body from 0003_notes.sql ... $$;
-- ---------------------------------------------------------------------------

BEGIN;

ALTER TABLE memories
    ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'user';

ALTER TABLE memories
    ADD COLUMN IF NOT EXISTS agent_id uuid REFERENCES agents(id) ON DELETE CASCADE;

ALTER TABLE memories
    ADD COLUMN IF NOT EXISTS work_task_id uuid REFERENCES work_tasks(id) ON DELETE CASCADE;

-- A memory's shape must match its scope:
--   user  → no owner columns (the shared level)
--   bot   → exactly one owning Bot, no task
--   task  → exactly one owning task (the Bot may also be recorded)
ALTER TABLE memories DROP CONSTRAINT IF EXISTS memories_scope_values;
ALTER TABLE memories
    ADD CONSTRAINT memories_scope_values
    CHECK (scope IN ('user','bot','task'));

ALTER TABLE memories DROP CONSTRAINT IF EXISTS memories_scope_shape;
ALTER TABLE memories
    ADD CONSTRAINT memories_scope_shape
    CHECK (
        (scope = 'user'  AND agent_id IS NULL     AND work_task_id IS NULL)
     OR (scope = 'bot'   AND agent_id IS NOT NULL AND work_task_id IS NULL)
     OR (scope = 'task'  AND work_task_id IS NOT NULL)
    );

CREATE INDEX IF NOT EXISTS idx_memories_bot_scope
    ON memories (agent_id, created_at DESC) WHERE scope = 'bot';
CREATE INDEX IF NOT EXISTS idx_memories_task_scope
    ON memories (work_task_id, created_at DESC) WHERE scope = 'task';

-- The old signatures are dropped first: a changed parameter list would
-- otherwise leave an overload behind, and a call matching both signatures
-- fails as ambiguous.
DROP FUNCTION IF EXISTS search_notes(uuid, vector, text, integer);
DROP FUNCTION IF EXISTS search_memories(uuid, vector, integer);

-- Scope semantics:
--   p_scope = 'user' → user-shared rows only.
--   p_scope = 'bot'  → rows of exactly one Bot; without p_scope_agent_id the
--                       function returns nothing (never another Bot's rows).
--   p_scope = 'task' → rows of exactly one task; without p_scope_task_id the
--                       function returns nothing.
-- The new parameters have defaults, so every existing named call keeps
-- working unchanged.
CREATE OR REPLACE FUNCTION search_memories(
  p_user_id uuid,
  query_embedding vector(768),
  k int default 8,
  p_scope text default 'user',
  p_scope_agent_id uuid default null,
  p_scope_task_id uuid default null
)
returns table (
  id uuid,
  kind text,
  content text,
  score float
)
language sql stable
as $$
select
  m.id,
  m.kind,
  m.content,
  (1 - (m.embedding <=> query_embedding))::float as score
from memories m
where m.user_id = p_user_id
  and m.scope = p_scope
  and (
    (p_scope = 'user')
    or (p_scope = 'bot' and m.agent_id = p_scope_agent_id)
    or (p_scope = 'task' and m.work_task_id = p_scope_task_id)
  )
  and query_embedding is not null and m.embedding is not null
order by m.embedding <=> query_embedding
limit greatest(k, 1);
$$;

-- Notes are the user's shared vault: they have no scope column and stay
-- visible from every scope (the "user shared" level of the memory hierarchy).
-- The scope parameters are accepted for a uniform call signature and never
-- widen the result set.
CREATE OR REPLACE FUNCTION search_notes(
  p_user_id uuid,
  query_embedding vector(768),
  query_text text,
  k int default 8,
  p_scope text default 'user',
  p_scope_agent_id uuid default null,
  p_scope_task_id uuid default null
)
returns table (
  chunk_id uuid,
  note_id uuid,
  path text,
  heading text,
  content text,
  score float
)
language sql stable
as $$
with semantic as (
  select
    nc.id as chunk_id,
    n.id as note_id,
    n.path,
    nc.heading,
    nc.content,
    row_number() over (order by nc.embedding <=> query_embedding) as rank
  from note_chunks nc
  join notes n on n.id = nc.note_id
  where n.user_id = p_user_id
    and query_embedding is not null and nc.embedding is not null
  order by nc.embedding <=> query_embedding
  limit greatest(k * 3, 10)
),
lexical as (
  select
    nc.id as chunk_id,
    n.id as note_id,
    n.path,
    nc.heading,
    nc.content,
    row_number() over (
      order by ts_rank_cd(nc.tsv, websearch_to_tsquery('english', query_text)) desc
    ) as rank
  from note_chunks nc
  join notes n on n.id = nc.note_id
  where n.user_id = p_user_id
    and query_text is not null
    and length(query_text) > 0
    and nc.tsv @@ websearch_to_tsquery('english', query_text)
  order by ts_rank_cd(nc.tsv, websearch_to_tsquery('english', query_text)) desc
  limit greatest(k * 3, 10)
),
combined as (
  select s.chunk_id, s.note_id, s.path, s.heading, s.content, 1.0 / (60 + s.rank) as rrf
  from semantic s
  union all
  select l.chunk_id, l.note_id, l.path, l.heading, l.content, 1.0 / (60 + l.rank) as rrf
  from lexical l
)
select
  c.chunk_id,
  c.note_id,
  c.path,
  c.heading,
  c.content,
  sum(c.rrf)::float as score
from combined c
group by c.chunk_id, c.note_id, c.path, c.heading, c.content
order by score desc
limit greatest(k, 1);
$$;

COMMIT;

notify pgrst, 'reload schema';

# Database Schema (Supabase Postgres)

Keep the DB small (free cap 500 MB): files go to Storage, notes live in GitHub, DB holds metadata, chunks and embeddings. Vector dimension below assumes 768; **set it to your embedding model's real dimension**. Supabase Auth users are limited to one by `db/migrations/20261122132549_single_account_auth.sql`; the trigger serializes concurrent sign-ups and rejects later account creation.

```sql
create extension if not exists vector;
create extension if not exists pgcrypto;

-- Conversations
create table threads (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id),
  agent_id uuid,
  title text,
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
create table messages (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null references threads(id) on delete cascade,
  user_id uuid not null,
  role text not null check (role in ('user','assistant','system','tool')),
  agent_id uuid,                   -- agent that authored the message, when applicable
  model text,                      -- registry id that produced it
  parts jsonb not null,            -- AI SDK UI message parts
  run_id uuid references agent_runs(id) on delete set null, -- links task-mode/group transcript rows to runs (migration 0018)
  created_at timestamptz default now()
);
create index idx_messages_run_id on messages (run_id);
create index on messages (thread_id, created_at);

-- Memory
create table memories (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  kind text check (kind in ('fact','preference','decision','task')),
  content text not null,
  source_thread_id uuid,
  embedding vector(768),
  created_at timestamptz default now(),
  updated_at timestamptz default now()
);
create index on memories using hnsw (embedding vector_cosine_ops);

-- Second brain (index of the GitHub vault)
create table notes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  path text not null,              -- e.g. "Projects/Idea.md"
  title text,
  frontmatter jsonb,
  content_hash text not null,
  git_sha text,
  updated_at timestamptz default now(),
  unique (user_id, path)
);
create table note_chunks (
  id uuid primary key default gen_random_uuid(),
  note_id uuid not null references notes(id) on delete cascade,
  idx int not null,
  heading text,
  content text not null,
  embedding vector(768),
  tsv tsvector generated always as (to_tsvector('english', content)) stored
);
create index on note_chunks using hnsw (embedding vector_cosine_ops);
create index on note_chunks using gin (tsv);
create table note_links (
  from_note uuid references notes(id) on delete cascade,
  to_path text not null,           -- target by path/title; may be unresolved
  primary key (from_note, to_path)
);

-- Uploaded documents (files in Storage)
create table documents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  storage_path text not null,
  mime text, name text, size_bytes bigint,
  status text default 'uploaded' check (status in ('uploaded','processing','ready','failed')),
  created_at timestamptz default now()
);

-- Agents & MCP
create table agents (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  name text not null,
  avatar jsonb not null default '{"type":"emoji","value":"🤖","color":"#7F9DFF"}'::jsonb, -- type: emoji|icon|image; image value is a Storage path
  role text,
  system_prompt text,
  model text,                        -- registry id "provider:modelId"; NULL = app default (migration 0010)
  fallback_models text[] default '{}',        -- ordered registry ids
  config jsonb default '{}',
  is_supervisor boolean default false,
  sleeping boolean default false,           -- asleep: active runs paused, new tasks rejected (migration 0014)
  created_at timestamptz default now()
);
-- Storage buckets: `attachments` (chat files) and `avatars` (agent identity
-- images, private — migration 0011; signed upload via POST /api/agents/:id/avatar,
-- signed read URLs minted by the API). Migration 0011 also backfills
-- threads.agent_id with each user's oldest agent for pre-agent threads.
create table mcp_servers (            -- registry (global, seeded)
  id uuid primary key default gen_random_uuid(),
  slug text unique not null,
  name text not null,
  description text,
  url text not null,                   -- streamable HTTP endpoint
  auth_type text check (auth_type in ('none','api_key','oauth')),
  icon_url text,
  default_requires_approval boolean default true
);
create table mcp_connections (        -- per user credentials
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  server_id uuid not null references mcp_servers(id),
  credentials_enc bytea,               -- AES-256-GCM ciphertext (app-level)
  credentials_iv bytea,
  status text default 'active',
  created_at timestamptz default now(),
  unique (user_id, server_id)
);
create table agent_mcp_tools (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references agents(id) on delete cascade,
  connection_id uuid not null references mcp_connections(id) on delete cascade,
  tool_name text,                      -- null = all tools of the server
  requires_approval boolean default true
);
create unique index on agent_mcp_tools (agent_id, connection_id, coalesce(tool_name,''));

-- Runs, events, approvals
create table agent_runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  agent_id uuid, thread_id uuid,
  group_id uuid references agent_groups(id) on delete set null,
  parent_run_id uuid references agent_runs(id),
  routine_id uuid references routines(id) on delete set null,
  work_task_id uuid references work_tasks(id) on delete set null, -- migration 0024 (nullable, indexed)
  idempotency_key text,                        -- migration 0021; unique per user when present
  thread_context jsonb not null default '{}'::jsonb, -- migration 0022; bounded pre-run thread snapshot
  group_depth int not null default 0,          -- migration 0018
  group_context jsonb not null default '{}'::jsonb, -- migration 0018
  goal text not null,
  status text default 'queued' check (status in
    ('queued','running','awaiting_approval','paused','succeeded','failed','cancelled')), -- 'paused' via migration 0014
  result jsonb, error text,
  model text,
  tokens_used int default 0,
  created_at timestamptz default now(), finished_at timestamptz
);
create unique index on agent_runs (user_id, idempotency_key) where idempotency_key is not null;
create index idx_agent_runs_work_task on agent_runs (work_task_id, created_at) where work_task_id is not null;
create table run_events (
  id bigint generated always as identity primary key,
  run_id uuid not null references agent_runs(id) on delete cascade,
  type text not null,                  -- node_start|node_end|tool_call|tool_result|message|error|perf
  payload jsonb,
  created_at timestamptz default now()
);
-- `perf` rows are content-free Phase 0 timings and are emitted only when PERF_TRACE=1.
create index on run_events (run_id, id);
create table approvals (
  id uuid primary key default gen_random_uuid(),
  run_id uuid not null references agent_runs(id) on delete cascade,
  user_id uuid not null,
  tool_name text, args jsonb, reason text,
  -- exact-call binding (migration 0026): canonical SHA-256 of args; consumed_at marks single execution
  args_digest text,
  consumed_at timestamptz,
  -- batch approvals (migration 0028): one round shares batch_id
  batch_id uuid,
  -- safeguard/verifier flags (migrations 0029/0030): typed flags drive decisions; legacy reason marker still read
  flagged boolean not null default false,
  flags jsonb not null default '[]'::jsonb,
  status text default 'pending' check (status in ('pending','approved','denied','expired')),
  decided_at timestamptz, expires_at timestamptz
);
create index idx_approvals_run_tool_digest on approvals (run_id, tool_name, args_digest);
create unique index idx_approvals_pending_unique on approvals (run_id, tool_name, args_digest)
  where status = 'pending' and args_digest is not null;
create index idx_approvals_batch on approvals (batch_id);
-- approval execution idempotency ledger exists in migrations for exactly-once side effects.

-- Canvas
create table canvases (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  title text not null,
  spec jsonb not null,                 -- validated against shared zod Canvas schema
  data_sources jsonb default '[]',     -- refreshable queries
  version int default 1,
  created_by_run uuid,
  created_at timestamptz default now(), updated_at timestamptz default now()
);

-- Persistent dashboards (Phase 13): separate user-owned dashboard workspaces (distinct from Phase 5A task workspace files), widget rows and immutable revisions.
create table dashboards (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  description text,
  created_by_agent_id uuid references agents(id) on delete set null,
  layout jsonb not null default '{"columns":12,"rowHeight":96,"gap":12}'::jsonb,
  version int not null default 1 check (version > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index dashboards_user_updated on dashboards (user_id, updated_at desc, id desc);

create table dashboard_widgets (
  id uuid primary key default gen_random_uuid(),
  dashboard_id uuid not null references dashboards(id) on delete cascade,
  type text not null check (type in ('stat','chart','table','list','markdown','image')),
  title text not null,
  config jsonb not null,
  data_source jsonb,
  position jsonb not null default '{"x":0,"y":0}'::jsonb,
  size jsonb not null default '{"width":3,"height":2}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index dashboard_widgets_order on dashboard_widgets (dashboard_id, created_at, id);

create table dashboard_versions (
  id uuid primary key default gen_random_uuid(),
  dashboard_id uuid not null references dashboards(id) on delete cascade,
  version int not null check (version > 0),
  snapshot jsonb not null,
  created_at timestamptz not null default now(),
  created_by_agent_id uuid references agents(id) on delete set null,
  unique (dashboard_id, version)
);
create index dashboard_versions_recent on dashboard_versions (dashboard_id, version desc);

-- Phase 13.2: durable refresh requests and bounded per-widget outcomes.
create table dashboard_refresh_runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  dashboard_id uuid not null references dashboards(id) on delete cascade,
  requested_by_agent_id uuid references agents(id) on delete set null,
  status text not null default 'queued'
    check (status in ('queued','running','succeeded','partial_failed','failed','no_op')),
  widget_results jsonb not null default '[]'::jsonb,
  error text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);
create index dashboard_refresh_runs_recent on dashboard_refresh_runs (dashboard_id, created_at desc);
create index dashboard_refresh_runs_user_recent on dashboard_refresh_runs (user_id, created_at desc);

-- Provider model catalog and user-controlled mobile availability
create table provider_models (
  provider text not null check (provider in ('google','groq','openrouter','mistral','deepseek','huggingface','cohere')),
  model_id text not null,
  app_id text not null unique,
  label text not null,
  capabilities jsonb not null default '{}'::jsonb,
  context_window int,
  tier text not null default 'paid' check (tier in ('free','paid')),
  metadata jsonb not null default '{}'::jsonb,
  mobile_enabled boolean not null default false,
  fetched_at timestamptz not null default now(),
  primary key (provider, model_id)
);
alter table provider_models enable row level security;
-- Service role only; dashboard API authenticates the single app account.

-- Provider usage (drives usage meter and fallback decisions)
create table provider_usage (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  provider text not null,              -- google|groq|openrouter|mistral|deepseek|huggingface|cohere
  model text not null,
  run_id uuid,
  input_tokens int, output_tokens int,
  status text,                         -- ok|rate_limited|error|fallback_from
  latency_ms int,
  created_at timestamptz default now()
);
create index on provider_usage (user_id, provider, created_at);

-- Monitors (website change tracking)
create table monitors (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  url text not null, selector text,
  schedule text default '0 * * * *',
  last_hash text, last_checked timestamptz, active boolean default true
);
create table monitor_snapshots (
  id uuid primary key default gen_random_uuid(),
  monitor_id uuid references monitors(id) on delete cascade,
  hash text, summary_of_change text,
  created_at timestamptz default now()
);

-- Skills (Phase 8): progressive-disclosure instruction bundles.
-- The GitHub vault (`skills/<slug>/SKILL.md`) is the source of truth; this
-- table is the searchable index.
create table skills (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  slug text not null,
  name text not null,
  description text not null,            -- one line, used for discovery
  body text not null default '',         -- full markdown, loaded on demand
  tools text[] default '{}',            -- allowlist that can only NARROW tools
  vault_path text not null,
  git_sha text,
  enabled boolean default true,
  created_at timestamptz default now(), updated_at timestamptz default now(),
  unique (user_id, slug)
);
create table agent_skills (
  agent_id uuid not null references agents(id) on delete cascade,
  skill_id uuid not null references skills(id) on delete cascade,
  enabled boolean default true,
  primary key (agent_id, skill_id)
);

-- Productivity (Phase 9): tasks, calendar, reminders.
-- The database is snake_case; the API is camelCase (mappers in
-- apps/api/lib/productivity.ts).
create table task_lists (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  name text not null,
  sort int default 0,
  created_at timestamptz default now(), updated_at timestamptz default now()
);
create table tasks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  list_id uuid not null references task_lists(id) on delete cascade,
  parent_id uuid references tasks(id) on delete cascade,   -- subtasks
  title text not null,
  notes text,
  status text default 'open' check (status in ('open','done','cancelled')),
  priority int default 0,
  due_at timestamptz,
  due_all_day boolean default false,
  remind_at timestamptz,
  rrule text,                          -- stored, expanded on read
  reminded_at timestamptz,             -- last delivery (quick inspection)
  completed_at timestamptz,
  created_by text default 'user' check (created_by in ('user','agent','suggested')),
  source_run_id uuid,                  -- set for agent-created rows
  deleted_at timestamptz,              -- soft delete everywhere
  created_at timestamptz default now(), updated_at timestamptz default now()
);
create index on tasks (user_id, status, due_at);
create index on tasks (user_id, remind_at) where remind_at is not null;

create table calendar_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  title text not null,
  description text,
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  all_day boolean default false,
  tz text default 'Asia/Kolkata',
  location text,
  rrule text,                          -- stored, expanded on read
  exdates timestamptz[] default '{}',
  reminders jsonb default '[]',        -- [{ minutesBefore, method }]
  created_by text default 'user' check (created_by in ('user','agent','suggested')),
  source_run_id uuid,
  ical_uid text,
  deleted_at timestamptz,
  created_at timestamptz default now(), updated_at timestamptz default now()
);
create index on calendar_events (user_id, starts_at);

create table push_tokens (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  expo_token text not null unique,
  platform text not null check (platform in ('ios','android')),
  last_seen timestamptz default now(),
  created_at timestamptz default now()
);

-- Idempotent reminder delivery: one row per (item, scheduled instant).
create table reminder_log (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  item_type text not null check (item_type in ('task','event')),
  item_id uuid not null,
  remind_at timestamptz not null,
  sent_at timestamptz default now(),
  unique (item_type, item_id, remind_at)
);
```


## Work tasks (Phase 2+)

Durable goal records behind runs. A work task is the goal/brief/plan/status/result; `agent_runs` rows are execution attempts (`agent_runs.work_task_id`).

```sql
create table work_tasks (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  agent_id uuid references agents(id) on delete set null,      -- deleting a Bot keeps history
  root_task_id uuid references work_tasks(id) on delete set null, -- denormalized root (NULL = root)
  parent_task_id uuid references work_tasks(id) on delete set null,
  stage smallint not null default 0 check (stage >= 0),
  depends_on uuid[] not null default '{}'::uuid[],
  idempotency_key text,                 -- sha256(user|agent|thread|client_request_id), unique per user when present
  conversation_id uuid references threads(id) on delete set null,
  routine_id uuid references routines(id) on delete set null,
  objective text not null,
  brief jsonb not null default '{}'::jsonb,
  plan jsonb not null default '[]'::jsonb,
  status text not null default 'pending'
    check (status in ('pending','running','awaiting_approval','awaiting_review','completed','failed','cancelled','skipped')),
  result jsonb,
  completion_criteria jsonb not null default '{}'::jsonb,
  revision_count int not null default 0 check (revision_count >= 0),
  started_at timestamptz,
  finished_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index idx_work_tasks_user_status_updated on work_tasks (user_id, status, updated_at desc);
create index idx_work_tasks_agent_live on work_tasks (agent_id, status)
  where agent_id is not null and status in ('pending','running','awaiting_approval','awaiting_review');
create index idx_work_tasks_parent on work_tasks (parent_task_id) where parent_task_id is not null;
create index idx_work_tasks_root on work_tasks (root_task_id) where root_task_id is not null;
create index idx_work_tasks_stage on work_tasks (parent_task_id, stage) where parent_task_id is not null;
create index idx_work_tasks_depends_on on work_tasks using gin (depends_on);
create index idx_work_tasks_conversation on work_tasks (conversation_id) where conversation_id is not null;
create index idx_work_tasks_routine on work_tasks (routine_id) where routine_id is not null;
create index idx_work_tasks_routine_created on work_tasks (routine_id, created_at desc) where routine_id is not null;
create unique index idx_work_tasks_idempotency on work_tasks (user_id, idempotency_key) where idempotency_key is not null;
-- RLS: select-own only; INSERT/UPDATE/DELETE revoked from authenticated/anon (server/service-role writes).
```

## Workspace files (Phase 5A)

Private Supabase Storage bucket `workspace` + metadata rows. Paths are server-derived: `{user_id}/{root_id}/.temp/<relative>` or `.../artifacts/<relative>`.

```sql
-- storage bucket: workspace (private)
-- storage.objects policy: select only when bucket_id='workspace' and owner folder == auth.uid()

create table workspace_files (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  path text not null,
  created_by_agent uuid references agents(id) on delete set null,
  work_task_id uuid references work_tasks(id) on delete set null,
  group_run_id uuid references agent_runs(id) on delete set null,
  run_id uuid references agent_runs(id) on delete set null,
  mime text not null default 'text/plain',
  size bigint not null default 0 check (size >= 0),
  content_hash text not null default '',
  status text not null default 'temp'
    check (status in ('temp','pending_review','kept','discarded')),
  description text,
  source text not null default 'agent'
    check (source in ('agent','user_upload','system')),
  deliverable boolean not null default false,
  review_batch_id uuid,
  expires_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint workspace_files_path_unique unique (user_id, path)
);
create index idx_workspace_files_root on workspace_files (user_id, group_run_id, work_task_id);
create index idx_workspace_files_run on workspace_files (run_id) where run_id is not null;
create index idx_workspace_files_expiry on workspace_files (expires_at) where status = 'temp';
create index idx_workspace_files_status on workspace_files (user_id, status);
-- RLS: select-own only; INSERT/UPDATE/DELETE revoked from authenticated/anon (server/service-role writes).
```

## Approvals & permissions (additions)

```sql
-- Ordinary-chat MCP approval grants (migration 0020): one signed inline approval -> one atomic execution.
create table chat_approval_grants (
  id uuid primary key default gen_random_uuid(),
  tool_call_id text not null unique,
  user_id uuid not null,
  thread_id uuid not null references threads(id) on delete cascade,
  agent_id uuid references agents(id) on delete set null,
  connection_id uuid references user_mcp_connections(id) on delete set null,
  tool_name text not null,
  input_digest text not null,
  status text not null default 'pending' check (status in ('pending','denied','expired','consumed')),
  expires_at timestamptz not null,
  decided_at timestamptz,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);

-- Persistent native-tool permissions (migration 0035): "once is enough" for agent native tools.
create table agent_tool_permissions (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references agents(id) on delete cascade,
  tool_name text not null,
  approval_requires boolean not null default true,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  unique (agent_id, tool_name)
);
```

Notes: durable approvals also use an execution idempotency ledger (migration-era addition) so approved side effects are not replayed on retries. `approvals.flags` is typed JSON (`[{code: ...}]`); legacy reason markers are still read for old rows.
## Routines (Phase 10)

A routine is a scheduled prompt bound to an agent and a thread. The model proposes a
**structured** schedule; the server derives the RRULE and computes the concrete instants in the
user's timezone — model-supplied dates are never stored.

```sql
create table routines (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  agent_id uuid references agents(id) on delete cascade,
  thread_id uuid not null references threads(id) on delete cascade,
  name text not null,
  prompt text not null,
  schedule jsonb not null,              -- { frequency, days_of_week?, day_of_month?, time, run_at? }
  rrule text,                           -- RRULE for recurring routines (null for one-shot)
  tz text not null default 'Asia/Kolkata',
  source_text text,                     -- the user's original wording
  status text not null default 'draft'
    check (status in ('draft','active','paused','completed')),
  approval_mode text not null default 'queue'
    check (approval_mode in ('queue','deny')),
  next_run_at timestamptz,              -- null until the user confirms (activate)
  last_run_at timestamptz,
  consecutive_failures int not null default 0,
  created_at timestamptz default now(), updated_at timestamptz default now()
);
create index on routines (user_id, status, next_run_at);

-- A routine-fired run: the unique key makes one occurrence create one run.
alter table agent_runs add column routine_id uuid references routines(id) on delete set null;
alter table agent_runs add column scheduled_for timestamptz;
alter table agent_runs add column tz text not null default 'Asia/Kolkata';
create unique index idx_agent_runs_routine_occurrence
  on agent_runs (routine_id, scheduled_for) where routine_id is not null;

-- Agents are chats: the first thread opened for an agent becomes its primary thread.
alter table agents add column primary_thread_id uuid references threads(id) on delete set null;
```

## Agent groups and handoff (Phase 11)

A group is a user-owned collection of agents and a durable chat context. The group parent run
routes between members; each member turn is a child run of the existing single-agent graph.

```sql
create table agent_groups (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  description text,
  lead_agent_id uuid references agents(id) on delete set null,
  mode text not null default 'handoff' check (mode in ('handoff', 'roundtable')),
  max_hops int not null default 8 check (max_hops > 0),
  token_budget int not null default 50000 check (token_budget > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table group_members (
  group_id uuid not null references agent_groups(id) on delete cascade,
  agent_id uuid not null references agents(id) on delete cascade,
  role text not null default 'member' check (role in ('lead', 'member')),
  created_at timestamptz not null default now(),
  primary key (group_id, agent_id)
);

alter table threads
  add column group_id uuid references agent_groups(id) on delete set null;

alter table messages
  add column from_agent_id uuid references agents(id) on delete set null,
  add column to_agent_id uuid references agents(id) on delete set null,
  add column handoff jsonb,
  add column run_id uuid references agent_runs(id) on delete set null;

alter table agent_runs
  add column group_id uuid references agent_groups(id) on delete set null,
  add column group_context jsonb not null default '{}'::jsonb,
  add column group_depth int not null default 0 check (group_depth >= 0);
```

`messages.handoff` stores `{ from, to, task }`. `agent_runs.group_context` stores the bounded
handoff brief, rolling group summary, membership snapshot, and privacy policy needed to
reconstruct a member turn after an approval resume. On the **parent** run it also stores the
durable `summary` and `tokensUsed` of the group, so a follow-up run in the same conversation
continues from it. The child relationship continues to use `agent_runs.parent_run_id`;
`group_depth` distinguishes a normal member turn from a nested ask.

The membership snapshot in `group_context` is a convenience, never a source of truth: an approval
resume re-reads the live group and re-derives the acting member from the run row's `agent_id`.

Indexes cover `(user_id, updated_at desc)` for groups, membership by agent and role,
`threads.group_id`, message agent/run references, and `(group_id, group_depth)` for runs.

**Atomic membership replacement.** Replacing a group's membership deletes and re-inserts every
row, so it runs in one transaction through the `replace_group_members` RPC: it checks that the
caller owns the group and every member agent, that the lead is one of the members, then swaps the
rows and the `lead_agent_id` column together. A concurrent reader never observes a group with
missing members or with a lead column that disagrees with the rows.

```sql
create or replace function replace_group_members(
  p_group_id uuid,
  p_user_id uuid,
  p_lead_agent_id uuid,
  p_members jsonb
) returns void language plpgsql as $$ ... $$;
```

## Ordinary-chat approval grants (Phase 6/7)

The durable Task Mode gate keeps its decisions in `approvals`. Ordinary chat uses the AI SDK's
inline approval flow, so it needs its own, server-side record of what was approved:

```sql
create table chat_approval_grants (
  id uuid primary key default gen_random_uuid(),
  tool_call_id text not null unique,           -- bound by the AI SDK approval signature
  user_id uuid not null,
  thread_id uuid not null references threads(id) on delete cascade,
  agent_id uuid references agents(id) on delete set null,
  connection_id uuid references user_mcp_connections(id) on delete set null,
  tool_name text not null,
  input_digest text not null,                  -- canonicalized input digest
  status text not null default 'pending'
    check (status in ('pending','denied','expired','consumed')),
  expires_at timestamptz not null,
  decided_at timestamptz,
  consumed_at timestamptz,
  created_at timestamptz not null default now()
);
```

The row is written when the approval is issued and consumed atomically (`pending → consumed`,
guarded by `status = 'pending'`) before the MCP call runs. `tool_call_id` is unique, so one signed
approval is one execution: it cannot be replayed, transplanted to another thread/agent, reused
after the MCP connection changed, or used after `expires_at`. A denial flips the row to `denied`.

## Task Mode run columns (Phase 7)

```sql
alter table agent_runs
  add column idempotency_key text,
  add column thread_context jsonb not null default '{}'::jsonb;

create unique index agent_runs_user_idempotency_key
  on agent_runs (user_id, idempotency_key) where idempotency_key is not null;
```

`idempotency_key` is the client-supplied UUID from the `idempotency-key` header. It is unique per
user, so a retried start request resolves to the run that was already created instead of starting
a second task. `thread_context` stores the bounded snapshot of the earlier turns of the
conversation a task continues (`{ "turns": [{ "role", "text" }] }`).

## Search function (hybrid)
Expose an RPC `search_notes(query_embedding, query_text, k)` that combines cosine distance on `note_chunks.embedding` with `ts_rank` on `tsv` (reciprocal-rank fusion) and returns chunk, note path, heading, score.

## Worker jobs table (Phase 0 - Inngest removal)

Durable job table for the self-hosted Postgres-driven worker. Replaces Inngest with NOTIFY/LISTEN
wake-up pattern and 60s safety poll fallback.

```sql
create table jobs (
  id uuid primary key default gen_random_uuid(),
  type text not null check (type in (
    'agent_run',           -- Execute agent run (agentRunRequested event)
    'approval_resume',     -- Resume after approval (approvalDecided event)
    'run_resume',          -- Resume suspended run (runResumed event)
    'chat_completed',      -- Post-chat processing (chatCompleted event)
    'vault_changed',       -- Vault sync trigger (vaultChanged event)
    'dashboard_refresh',   -- Dashboard widget refresh (dashboardRefreshRequested event)
    'routine_tick',        -- Routine scheduling (routineTick cron)
    'reminder_tick',       -- Reminder delivery (reminderTick cron)
    'approval_sweep'       -- Expired approval sweep (approvalSweep cron)
  )),
  payload jsonb not null default '{}'::jsonb,
  user_id uuid references auth.users(id) on delete cascade,
  status text not null default 'pending' 
    check (status in ('pending', 'running', 'completed', 'failed', 'cancelled')),
  run_at timestamptz not null,
  created_at timestamptz default now(),
  updated_at timestamptz default now(),
  attempt_count int not null default 0,
  max_attempts int not null default 3,
  last_error text,
  -- Idempotency key for deduplication; unique constraint enforces single execution
  unique_key text unique,
  -- Last job's run_at + interval for worker sleep calculation
  next_wake_at timestamptz,
  -- Reference to the run if this job was triggered by one
  run_id uuid references agent_runs(id) on delete set null
);

-- Index for worker efficiency: drain due jobs by status
create index idx_jobs_status_run_at on jobs (status, run_at);

-- Index for worker to sleep until nextWakeAt
create index idx_jobs_next_wake_at on jobs (next_wake_at);

-- Index for job type lookups
create index idx_jobs_type_status_run_at on jobs (type, status, run_at);

-- Index for run lookup (cancel all jobs for a run)
create index idx_jobs_run_id on jobs (run_id) where run_id is not null;

-- Index for user-specific job queries
create index idx_jobs_user_status on jobs (user_id, status);

-- Index for idempotency
create index idx_jobs_unique_key on jobs (unique_key);
```

**Worker architecture:** The `apps/api/lib/worker.ts` process:
1. LISTENs on `jobs_wake` notifications from triggers (or falls back to 60s polling)
2. Drains due jobs: `SELECT ... WHERE status='pending' AND run_at <= now()`
3. Claims job: `UPDATE jobs SET status='running' WHERE id=... AND status='pending'`
4. Dispatches to handler based on `type`
5. Updates status to `completed` or `failed`
6. Calculates `next_wake_at` from remaining pending jobs
7. Sleeps until `next_wake_at` or 60s for safety

**Idempotency keys:** Each job type uses a unique key pattern:
- `agent_run`: `routine_id:scheduled_for` 
- `approval_resume`: `approval_id`
- `run_resume`: `run_id`
- `chat_completed`: `run_id:timestamp`
- `vault_changed`: `user_id:ref_hash`
- `dashboard_refresh`: `dashboard_id:refresh_run_id`

## LangGraph tables
Created by the checkpointer's `setup()` on the same database; don't hand-write them.

## Row Level Security
Enable RLS on every table above. The normal policy pattern is `using (user_id = auth.uid())`; child tables join through the parent. Phase 11 additionally replaces the `threads`, `messages`, and `agent_runs` insert/update policies with ownership-aware checks, so a direct authenticated database client cannot attach another user's group, agent, thread, or run. `group_members` joins through both the owned group and the owned agent. `mcp_servers` is read-only for authenticated users. Server code using the service role bypasses RLS, so always filter by `user_id` explicitly in server queries.

For Phase 13 dashboards, enable RLS on dashboard, widget, version and refresh-run tables. The dashboard policy scopes `user_id` to `auth.uid()` for select/insert/update/delete. Widget and version policies use an `exists` check against the owning dashboard (`dashboard_id` and `user_id = auth.uid()`). Refresh-run policies require both the row `user_id` and the owning dashboard to match `auth.uid()`. Revoke Data API access from `anon` and `authenticated` because dashboard access goes through authenticated server routes; grant server-side service access explicitly. Server APIs still authenticate first and filter every service-role query by the caller's `user_id`. Version history keeps the latest 50 snapshots per dashboard. Refresh requests are limited to 10 per dashboard per hour and their per-widget outcomes are bounded to the dashboard's widget cap.

## Memory kinds (Phase 9)
`memories.kind` still accepts `'task'` for historical rows, but extraction no longer writes it: a detected task becomes a row in `tasks` with `created_by = 'suggested'`, which the app shows as a suggestion to accept or dismiss. This keeps one todo store instead of two.

## Routine triggers (Phase 10)
A routine inserts a **trigger message** into its thread with `role = 'user'` and a part marked
`{ type: 'routine-trigger', source: 'routine', routine_id, routine_name }`. The app renders it as a
chip, not a normal user bubble, and memory extraction skips it — the routine's prompt is not
something the user said.

## Retention (protect the 500 MB cap)
Prune `run_events` and `provider_usage` older than 30 days; keep `agent_runs` summaries. Group context is bounded before persistence and group message/run rows follow the same run retention policy. Truncate large tool outputs before storing. Store files only in Storage.

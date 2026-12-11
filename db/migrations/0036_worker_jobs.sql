-- Phase 0: Jobs table for self-hosted Postgres-driven worker.
--
-- This table replaces Inngest for durable job scheduling with NOTIFY/LISTEN
-- wake-up pattern and 60s safety poll fallback.
--
-- Job execution flow:
--   1. Worker drains due jobs (status='pending' AND run_at <= now)
--   2. Claims job (UPDATE SET status='running' WHERE...)
--   3. Executes job handler based on type
--   4. Updates job status, records result or error
--   5. Calculates nextWakeAt from remaining jobs
--   6. Sleeps until nextWakeAt OR 60s for safety
--
-- The worker is a standalone process (apps/api/lib/worker.ts) that:
--   - LISTENs on 'jobs_wake' notifications from triggers
--   - Falls back to polling every 60s for safety
--   - Calls pure handler functions directly (no Inngest)
--
-- Apply with: supabase db push
--
-- ROLLBACK:
--   drop table if exists jobs;

create extension if not exists pgcrypto;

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

-- RLS ----------------------------------------------------------------
-- Jobs are ephemeral server-side records. Service role writes; auth reads.
-- Client should never read jobs directly, so revoke all access from
-- authenticated/anon and let server access via service role.

-- Enable RLS on jobs table
alter table jobs enable row level security;

-- Revoke all direct access from authenticated/anon
revoke all on table jobs from authenticated;
revoke all on table jobs from anon;

-- Grant service role full access
grant all privileges on table jobs to service_role;

-- Updated-at trigger
drop trigger if exists jobs_set_updated_at on jobs;
create trigger jobs_set_updated_at
  before update on jobs
  for each row execute function update_updated_at_column();


-- NOTIFY/LISTEN support function ----------------------------------------------------------------
-- Worker uses this to wake up when new jobs are enqueued.
-- The notification payload is the job id (UUID text).

create or replace function notify_jobs_wake(p_job_id uuid)
returns void language plpgsql as $$
begin
  perform pg_notify('jobs_wake', p_job_id::text);
end;
$$;


-- Helper: enqueue a job with common defaults
-- Usage: select * from enqueue_job('agent_run', '{"runId": ...}'::jsonb, 'user-id', now());
create or replace function enqueue_job(
  p_type text,
  p_payload jsonb default '{}'::jsonb,
  p_user_id uuid default null,
  p_run_at timestamptz default now(),
  p_unique_key text default null,
  p_run_id uuid default null,
  p_max_attempts int default 3
) returns uuid language plpgsql as $$
declare
  v_id uuid;
  v_next_wake timestamptz;
begin
  v_id := gen_random_uuid();
  -- Calculate next wake from remaining pending jobs
  select min(run_at) into v_next_wake from jobs where status = 'pending';
  v_next_wake := coalesce(v_next_wake, p_run_at);

  insert into jobs (
    id, type, payload, user_id, run_at, unique_key, run_id, max_attempts, next_wake_at
  ) values (
    v_id, p_type, p_payload, p_user_id, p_run_at,
    p_unique_key, p_run_id, p_max_attempts, v_next_wake
  );

  -- Wake the worker if this job is due sooner than current next_wake
  perform pg_notify('jobs_wake', v_id::text);

  return v_id;
end;
$$;